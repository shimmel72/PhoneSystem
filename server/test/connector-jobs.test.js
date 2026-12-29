import { after, before, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { sameNumbers } from './helpers/same-numbers.js';
import { slackStandIn } from './helpers/slack-stand-in.js';

/**
 * What a connected service is told, and the queue it is told from.
 *
 * What has to hold. Each thing is told once, to the account it is about, and
 * only what was ticked, for the lines that were ticked. 911, 933, 988, 711 and
 * a dispatcher ringing back are never told. A caller's name cannot become a
 * link or call a whole channel. Nothing leaves an account that holds health
 * information, not even what was waiting when it began to. A service that is
 * slow, busy or gone costs nobody else anything and loses nothing without
 * saying so. And an account's webhook goes on getting what it got.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'connector-jobs-'));
const slack = await slackStandIn();
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'voicemail'), FAX_DIR: path.join(dir, 'fax'),
  CDR_BACKFILL_FILE: 'off', ASTERISK_DRIVER: 'mock', PUBLIC_BASE_URL: 'https://portal.example.com', MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'mail'), ...slack.env,
});
const { db, migrate } = await import('../src/db/index.js');
const hooks = await import('../src/services/webhooks.js');
const services = await import('../src/services/connectors/index.js');
const jobs = await import('../src/services/connectors/jobs.js');
const { noticesSettled } = await import('../src/services/account-notices.js');
const slackProvider = services.PROVIDERS.slack;

const [OURS, NEXT] = [1, 11];
migrate();
const made = sameNumbers(db, { accounts: [OURS, NEXT] });
const MAIN = '+12165550100';
const CALLER = '+13105550100';
const run = (sql, ...a) => db.prepare(sql).run(...a);
const one = (sql, ...a) => db.prepare(sql).get(...a);
const stamp = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const pathOf = (hook) => hook.replace('https://hooks.slack.com', '');

let serial = 100;
function connect(tenantId = OURS, settings = {}) {
  const credential = slack.hook({ id: `C${(serial += 1)}`, team: 'T0001' });
  const { connection: c } = services.connect({ tenantId, provider: 'slack', name: `#c${serial}`, externalId: `x${serial}`, credential, by: 'boss' });
  run("UPDATE connections SET settings = ?, told_since = datetime('now', '-1 day') WHERE id = ?", JSON.stringify({ events: services.KINDS, lines: null, ...settings }), c.id);
  return { id: c.id, path: pathOf(credential) };
}
const phone = (n) => `PJSIP/same-1-p${n}-00000001`;
/** A call from outside that rang these lines and that nobody took. */
function missed({ tenant = OURS, from = CALLER, to = MAIN, clid = '', lines = ['1001'], answered = false } = {}) {
  const key = `1798489.${(serial += 1)}`;
  const at = Date.now() - 120_000;
  const put = (disposition, line, seconds, billsec, reached) =>
    run(
      `INSERT INTO cdrs (tenant_id, uniqueid, linkedid, calldate, src, dst, direction, disposition, line_extension, duration, billsec, clid, cdr_key) VALUES (?, ?, ?, ?, ?, ?, 'inbound', ?, ?, ?, ?, ?, ?)`,
      tenant, key, key, stamp(at), from, to, disposition, line, seconds, billsec, clid, `${key}|${stamp(at)}|${line}|${reached}`,
    );
  for (const l of lines) put(answered ? 'ANSWERED' : 'NO ANSWER', l, 20, answered ? 15 : 0, phone(l));
  put('ANSWERED', '', 0, 0, '');
  return key;
}
const boxOf = (tenant, mailbox = '1001') => one('SELECT id FROM voicemail_boxes WHERE tenant_id = ? AND mailbox = ?', tenant, mailbox).id;
const voicemail = ({ tenant = OURS, from = '3105550100', name = 'DANA REEVES', to = MAIN, mailbox = '1001', seconds = 42, more = {} } = {}) => {
  const row = {
    tenant_id: tenant, box_id: boxOf(tenant, mailbox), folder: 'INBOX', caller_id_num: from, caller_id_name: name, called_number: to, duration: seconds, transcript: 'my private words',
    path: `v${(serial += 1)}`, received_at: new Date(Date.now() - 60_000).toISOString(), created_at: stamp(Date.now() - 45_000), ...more,
  };
  return run(`INSERT INTO voicemail_messages (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`, ...Object.values(row)).lastInsertRowid;
};
const text = ({ tenant = OURS, peer = CALLER, to = MAIN, direction = 'in', media = 0 } = {}) =>
  run("INSERT INTO sms_messages (tenant_id, purpose, to_number, from_number, body, direction, peer_number, status, media_count) VALUES (?, 'texting', ?, ?, 'my private words', ?, ?, 'received', ?)", tenant, to, peer, direction, peer, media);
const fax = ({ tenant = OURS, to = MAIN, pages = 3 } = {}) =>
  run("INSERT INTO fax_messages (tenant_id, direction, from_number, to_number, pages, status, path) VALUES (?, 'inbound', '+13125550188', ?, ?, 'received', ?)", tenant, to, pages, `f${(serial += 1)}`);

/** Finds what happened, waits until a call without an answer is one, finds again, and sends. */
async function tell() {
  hooks.collect();
  mock.timers.enable({ apis: ['Date'], now: Date.now() + 100_000 });
  try {
    hooks.collect();
  } finally {
    mock.timers.reset();
  }
  await jobs.sendDue();
}
const toldTo = (c) => slack.got.filter((g) => g.path === c.path).map(slack.words);
const jobsOf = (c) => db.prepare('SELECT * FROM connector_jobs WHERE connection_id = ? ORDER BY id').all(c.id);
const connection = (c) => one('SELECT * FROM connections WHERE id = ?', c.id);
const again = (c) => run('UPDATE connections SET blocked_until = 0 WHERE id = ?', c.id);

before(() => {
  slackProvider.gapMs = 0;
  services.saveApp('slack', { enabled: true, client_id: slack.clientId, client_secret: slack.clientSecret }, 'owner');
  run("INSERT INTO dids (reseller_id, tenant_id, e164, label, status) VALUES (1, 1, ?, 'Main line', 'active')", MAIN);
  run("UPDATE tenants SET timezone = 'America/New_York'");
});
after(() => {
  slack.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  await noticesSettled();
  fs.rmSync(process.env.MAIL_OUTBOX, { recursive: true, force: true });
  for (const t of ['connections', 'connector_jobs', 'webhook_endpoints', 'webhook_deliveries', 'connector_calls', 'emergency_calls', 'cdrs', 'voicemail_messages', 'sms_messages', 'fax_messages']) run(`DELETE FROM ${t}`);
  run("DELETE FROM platform_settings WHERE key LIKE 'webhook_cursor%' OR key LIKE 'connector_cursor%'");
  run("UPDATE tenants SET phi_mode = 0, status = 'active', calling_restricted = 0, restricted_by = ''");
  run("UPDATE connector_apps SET enabled = 1");
  hooks.collect();
  slack.got.length = 0;
  slack.next.length = 0;
  slack.gone.clear();
});

describe('what is told', () => {
  test('a missed call, a voicemail, a text and a fax: who, where, when, and never the words', async () => {
    const c = connect();
    missed({ clid: '"Dana Reeves" <+13105550100>', lines: ['1001', '1002'] });
    missed({ answered: true });
    voicemail();
    text({ media: 1 });
    text({ direction: 'out' });
    fax();
    await tell();
    const [call, vm, sms, paper] = ['Missed call', 'New voicemail', 'New text', 'New fax'].map((w) => toldTo(c).filter((t) => t.startsWith(w)));
    assert.equal(toldTo(c).length, 4, toldTo(c).join('\n---\n'));
    assert.match(call[0], /^Missed call from Dana Reeves, \(310\) 555-0100\nTo \(216\) 555-0100, Main line\. Rang 1001 Line 1001, 1002 Line 1002\n\w{3}, \w{3} \d+, \d+:\d\d [AP]M E[SD]T\n<https:\/\/portal\.example\.com\/calls\|Open in the portal>$/);
    assert.match(vm[0], /^New voicemail from DANA REEVES, \(310\) 555-0100, 42 seconds\nTo \(216\) 555-0100, Main line\. Mailbox 1001 Box 1001\n/);
    assert.match(sms[0], /^New text from \(310\) 555-0100, with a picture\nTo \(216\) 555-0100, Main line\n/);
    assert.match(paper[0], /^New fax from \(312\) 555-0188, 3 pages\n/);
    assert.ok(!JSON.stringify(slack.got).includes('private words'));
    assert.deepEqual(jobsOf(c).map((j) => [j.status, j.data, j.attempts]), Array(4).fill(['done', '', 1]), 'and nothing of it is kept once it is sent');
    await tell();
    assert.equal(slack.got.length, 4, 'once');
  });

  test('a missed call that was sent on to a mobile: the caller’s name, and not the account’s own', async () => {
    const c = connect();
    for (const name of ['REEVES DANA', '']) {
      // The switch writes the call to the mobile down first, with what the mobile was shown.
      const key = `1798489.${serial + 1}`;
      const out = run(
        `INSERT INTO cdrs (tenant_id, uniqueid, linkedid, calldate, clid, src, dst, direction, disposition, duration, cdr_key) VALUES (1, ?, ?, ?, '"ACME" <${MAIN}>', ?, '+13105550177', 'outbound', 'NO ANSWER', 8, ?)`,
        `${key}0`, key, stamp(Date.now() - 119_000), MAIN, `${key}0|||`,
      );
      assert.equal(out.changes, 1);
      assert.equal(missed({ clid: `"${name}" <${CALLER}>`, lines: ['1001'] }), key);
    }
    await tell();
    assert.deepEqual(toldTo(c).map((t) => t.split('\n')[0]).sort(), ['Missed call from (310) 555-0100', 'Missed call from REEVES DANA, (310) 555-0100']);
  });

  test('a caller who names himself an instruction to Slack is letters', async () => {
    const c = connect();
    voicemail({ name: '<!channel> <https://bad.example|Your bank> & co\n@here' });
    await tell();
    const { body } = slack.got.find((g) => g.path === c.path);
    assert.equal(body.blocks[0].text.type, 'plain_text');
    assert.match(body.blocks[0].text.text, /^New voicemail from <!channel> <https:\/\/bad\.example\|Your bank> & co @here, \(310\)/);
    assert.match(body.text, /^New voicemail from &lt;!channel&gt; &lt;https:\/\/bad\.example\|Your bank&gt; &amp; co @here/);
    assert.equal(body.mrkdwn, false);
    assert.equal(body.blocks[1].elements[0].text, '<https://portal.example.com/voicemail|Open in the portal>', 'the only link is ours');
  });

  test('only what is ticked, and only for the numbers and lines that are ticked', async () => {
    const line = made[OURS].line;
    const did = one('SELECT id FROM dids WHERE e164 = ?', MAIN).id;
    const theirs = made[NEXT].line[1001];
    const [calls, first, byNumber, foreign] = [
      connect(OURS, { events: ['missed'] }),
      connect(OURS, { lines: { dids: [], extensions: [line[1001]] } }),
      connect(OURS, { lines: { dids: [did], extensions: [] } }),
      connect(OURS, { lines: { dids: [], extensions: [theirs] } }),
    ];
    missed({ lines: ['1001'], to: '+12165550199' });
    missed({ lines: ['1002'] });
    voicemail({ mailbox: '1002', to: '+12165550199' });
    voicemail({ mailbox: '1001', to: '+12165550199' });
    text();
    await tell();
    const kinds = (c) => jobsOf(c).map((j) => j.kind).sort();
    assert.deepEqual(kinds(calls), ['missed', 'missed']);
    assert.deepEqual(kinds(first), ['missed', 'voicemail']);
    assert.deepEqual(kinds(byNumber), ['missed', 'text']);
    assert.deepEqual(kinds(foreign), [], 'the same number on another account is another line');
  });

  test('a voicemail reaches the channel for the number that was rung, and for a line that rang', async () => {
    const other = run("INSERT INTO dids (reseller_id, tenant_id, e164, status) VALUES (1, 1, '+12165550188', 'active')").lastInsertRowid;
    const [byNumber, byOther, byLine] = [
      { dids: [one('SELECT id FROM dids WHERE e164 = ?', MAIN).id], extensions: [] },
      { dids: [other], extensions: [] },
      { dids: [], extensions: [made[OURS].line[1002]] },
    ].map((lines) => connect(OURS, { lines }));
    // As the switch leaves it: no number beside the message, only in the records of the call.
    missed({ lines: ['1002'] });
    voicemail({ to: '', mailbox: '1003', more: { received_at: new Date(Date.now() - 105_000).toISOString() } });
    await tell();
    assert.deepEqual([byNumber, byOther, byLine].map((c) => jobsOf(c).map((j) => j.kind)), [['voicemail'], [], ['voicemail']]);
    assert.match(toldTo(byNumber)[0], /\nTo \(216\) 555-0100, Main line\. Mailbox 1003 Box 1003\n/);
  });

  test('each account its own, and a webhook beside it gets what it got', async () => {
    const [ours, theirs] = [connect(OURS), connect(NEXT)];
    const received = [];
    const receiver = http.createServer((req, res) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => { received.push(JSON.parse(b)); res.end(); }); });
    await new Promise((r) => receiver.listen(0, '127.0.0.1', r));
    const e = hooks.createEndpoint({ tenantId: NEXT, url: `http://127.0.0.1:${receiver.address().port}`, events: ['call.ended', 'voicemail.received'], by: 't' });
    run("UPDATE webhook_endpoints SET created_at = datetime('now', '-1 day') WHERE id = ?", e.id);
    missed();
    voicemail({ tenant: NEXT });
    const key = missed({ tenant: NEXT, from: '+13105550177' });
    await tell();
    await hooks.deliver();
    receiver.close();
    assert.deepEqual(toldTo(ours).map((t) => t.split('\n')[0]), ['Missed call from (310) 555-0100']);
    assert.deepEqual(toldTo(theirs).map((t) => t.split('\n')[0]).sort(), ['Missed call from (310) 555-0177', 'New voicemail from DANA REEVES, (310) 555-0100, 42 seconds']);
    assert.deepEqual(received.map((r) => r.event).sort(), ['call.ended', 'voicemail.received']);
    const call = received.find((r) => r.event === 'call.ended');
    assert.deepEqual(Object.keys(call.data), ['call_id', 'direction', 'from', 'to', 'result', 'line', 'answered_by', 'started_at', 'talk_seconds', 'recording_id']);
    assert.equal(call.data.call_id, key);
  });

  test('911, 933, 988, 711 and a dispatcher ringing back: nothing, not even their voicemail', async () => {
    const c = connect();
    for (const n of ['911', '+1911', '933', '988', '711']) {
      missed({ from: n });
      voicemail({ from: n });
      text({ peer: n });
    }
    const device = one('SELECT id, sip_username FROM devices WHERE id = ?', made[OURS].phone[1001]);
    run("INSERT INTO emergency_calls (tenant_id, kind, endpoint, device_id, callback_number, uniqueid, at) VALUES (1, '911', ?, ?, ?, 'u-911', datetime('now', '-5 minutes'))", device.sip_username, device.id, MAIN);
    missed({ from: '+12165550911' });
    voicemail({ from: '2165550911' });
    voicemail({ from: '2165550911', to: '' }); // the line that rang 911 itself
    await tell();
    assert.deepEqual(toldTo(c), []);
    assert.deepEqual(jobsOf(c), []);
  });

  test('one that cannot be made sense of is left out, and holds up nobody', async () => {
    const c = connect();
    const e = hooks.createEndpoint({ tenantId: NEXT, url: 'https://hooks.example.com/x', events: ['text.received'], by: 't' });
    run("UPDATE webhook_endpoints SET created_at = datetime('now', '-1 day') WHERE id = ?", e.id);
    const { lastInsertRowid } = text();
    run("UPDATE sms_messages SET created_at = 'no time at all' WHERE id = ?", lastInsertRowid);
    text({ tenant: NEXT });
    text({ peer: '+13105550188' });
    hooks.collect();
    assert.equal(jobsOf(c).length, 1);
    assert.equal(one('SELECT COUNT(*) AS n FROM webhook_deliveries').n, 1);
  });

  test('nothing from before it was connected, and nothing of what was missed while it was stopped', async () => {
    voicemail({ more: { created_at: stamp(Date.now() - 3 * 3_600_000) } });
    const c = connect();
    run("UPDATE connections SET told_since = datetime('now', '-1 hour') WHERE id = ?", c.id);
    hooks.collect();
    assert.deepEqual(jobsOf(c), []);
    services.stopConnection(c.id, 'gone');
    voicemail();
    await tell();
    await jobs.sendTest(connection(c));
    await tell();
    assert.deepEqual(toldTo(c).length, 1, 'only the test');
    assert.equal(connection(c).status, 'ok');
  });
});

describe('what must not leave', () => {
  test('an account that began to hold health information, or was closed, while things waited', async () => {
    for (const [change, why] of [["phi_mode = 1", 'health'], ["status = 'cancelled'", 'closed'], ["status = 'suspended'", 'closed'], ["calling_restricted = 1, restricted_by = 'signup'", 'unchecked']]) {
      run("UPDATE tenants SET phi_mode = 0, status = 'active', calling_restricted = 0, restricted_by = ''");
      const c = connect();
      voicemail();
      hooks.collect();
      assert.equal(jobsOf(c).length, 1);
      run(`UPDATE tenants SET ${change} WHERE id = 1`);
      voicemail();
      await tell();
      assert.deepEqual(jobsOf(c).map((j) => [j.status, j.reason, j.data]), [['skipped', why, '']], change);
      run('DELETE FROM connections');
      run('DELETE FROM voicemail_messages');
    }
    assert.equal(slack.got.length, 0);
  });

  test('switched off by the owner: kept, not sent, and sent when it is on again unless it is old', async () => {
    const c = connect();
    voicemail();
    voicemail({ seconds: 7 });
    hooks.collect();
    run('UPDATE connector_apps SET enabled = 0');
    await jobs.sendDue();
    assert.equal(slack.got.length, 0);
    run("UPDATE connector_jobs SET created_at = datetime('now', '-73 hours') WHERE id = ?", jobsOf(c)[0].id);
    run('UPDATE connector_apps SET enabled = 1');
    await jobs.sendDue();
    assert.deepEqual(jobsOf(c).map((j) => j.reason), ['too_old', '']);
    assert.equal(slack.got.length, 1);
  });

  test('unticked while it waited', async () => {
    const c = connect();
    voicemail();
    hooks.collect();
    run("UPDATE connections SET settings = '{\"events\":[\"fax\"]}' WHERE id = ?", c.id);
    await jobs.sendDue();
    assert.deepEqual(jobsOf(c).map((j) => [j.status, j.reason]), [['skipped', 'not_wanted']]);
  });
});

describe('a service that does not take it', () => {
  test('asked to wait, it waits as long as it was told, and that counts for nothing', async () => {
    const c = connect();
    voicemail();
    voicemail({ seconds: 5 });
    slack.next.push({ status: 429, headers: { 'retry-after': '30' } });
    await tell();
    assert.equal(slack.got.length, 1);
    const wait = connection(c).blocked_until - Date.now();
    assert.ok(wait > 25_000 && wait <= 30_000, String(wait));
    assert.deepEqual(jobsOf(c).map((j) => [j.status, j.attempts]), [['pending', 0], ['pending', 0]]);
    assert.equal(connection(c).failures, 0);
    await jobs.sendDue();
    assert.equal(slack.got.length, 1, 'not before');
    again(c);
    await jobs.sendDue();
    assert.deepEqual(toldTo(c).slice(1).map((t) => /(\d+) seconds/.exec(t)[1]), ['42', '5'], 'in the order it happened');
  });

  test('not answering, everything waits, longer each time, and arrives when it is back', async () => {
    const [down, fine] = [connect(OURS), connect(NEXT)];
    voicemail();
    voicemail({ seconds: 5 });
    slack.next.push({ status: 503 });
    await tell();
    const first = connection(down).blocked_until - Date.now();
    assert.ok(first > 50_000 && first <= 60_000);
    again(down);
    slack.next.push({ status: 500 });
    await jobs.sendDue();
    const second = connection(down).blocked_until - Date.now();
    assert.ok(second > 290_000 && second <= 300_000);
    voicemail({ tenant: NEXT });
    hooks.collect();
    await jobs.sendDue();
    assert.equal(toldTo(fine).length, 1, 'another account’s goes on');
    assert.equal(services.shownConnection(connection(down)).not_answering, true);
    again(down);
    await jobs.sendDue();
    assert.deepEqual(jobsOf(down).map((j) => j.status), ['done', 'done']);
    assert.equal(connection(down).failures, 0);
  });

  test('gone: it stops, says so once to the administrators, and tells no more', async () => {
    const c = connect();
    slack.gone.add(c.path);
    voicemail();
    voicemail({ seconds: 5 });
    await tell();
    voicemail({ seconds: 6 });
    await tell();
    await noticesSettled();
    assert.equal(slack.got.length, 1);
    assert.deepEqual([connection(c).status, connection(c).status_reason], ['stopped', 'gone']);
    assert.deepEqual(jobsOf(c).map((j) => [j.status, j.reason]), [['failed', 'gone'], ['failed', 'stopped']]);
    const mails = fs.readdirSync(process.env.MAIL_OUTBOX).map((f) => fs.readFileSync(path.join(process.env.MAIL_OUTBOX, f), 'utf8')).filter((m) => m.includes('Notices to Slack have stopped'));
    assert.equal(mails.length, 1);
    assert.match(mails[0], /boss@same-1\.example\.com/);
    assert.ok(!mails[0].includes('hooks.slack.com') && !mails[0].includes(c.path));
  });

  test('one message it will not take is that message; twenty are the connection', async () => {
    const c = connect();
    voicemail();
    voicemail({ seconds: 5 });
    slack.next.push({ status: 400, body: 'invalid_payload' });
    await tell();
    assert.deepEqual(jobsOf(c).map((j) => [j.status, j.reason]), [['failed', 'refused'], ['done', '']]);
    const [bad] = jobsOf(c);
    assert.equal(jobs.retryJob(c.id, bad.id).status, 'pending');
    assert.equal(jobs.retryJob(c.id + 1, bad.id), null);
    await jobs.sendDue();
    assert.equal(jobsOf(c)[0].status, 'done');
    for (let i = 0; i < 20; i++) {
      voicemail({ seconds: i });
      slack.next.push({ status: 400 });
    }
    await tell();
    await tell();
    assert.equal(connection(c).status, 'stopped');
  });

  test('a pile that grows too high is cut, and says by how many', () => {
    const c = connect();
    const put = db.prepare("INSERT INTO connector_jobs (connection_id, tenant_id, kind, dedupe) VALUES (?, 1, 'fax', ?)");
    db.transaction(() => { for (let i = 0; i < jobs.MOST_WAITING; i++) put.run(c.id, `x${i}`); })();
    voicemail();
    hooks.collect();
    assert.equal(jobsOf(c).length, jobs.MOST_WAITING);
    assert.equal(services.shownConnection(connection(c)).dropped, 1);
  });

  test('what a run that died was sending goes again, and old results are thrown away', async () => {
    const c = connect();
    voicemail();
    hooks.collect();
    run("UPDATE connector_jobs SET status = 'sending', started_at = ?", Date.now() - 60_000);
    await jobs.sendDue();
    assert.equal(slack.got.length, 0, 'it may still be at it');
    run('UPDATE connector_jobs SET started_at = ?', Date.now() - 180_000);
    await jobs.sendDue();
    assert.equal(slack.got.length, 1);
    run("UPDATE connector_jobs SET finished_at = datetime('now', '-15 days')");
    jobs.sweepConnectors();
    assert.deepEqual(jobsOf(c), []);
  });

  test('disconnected in the middle of a message: no error, and nothing left', async () => {
    const c = connect();
    voicemail();
    voicemail({ seconds: 5 });
    hooks.collect();
    const going = jobs.sendDue();
    run('DELETE FROM connections WHERE id = ?', c.id);
    await going;
    assert.equal(slack.got.length, 1);
    assert.equal(one('SELECT COUNT(*) AS n FROM connector_jobs').n, 0);
  });
});
