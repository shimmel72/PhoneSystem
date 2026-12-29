import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { sameNumbers } from './helpers/same-numbers.js';

/**
 * What a webhook can be told of beyond the first two events: a whole call once,
 * a ringing and an answered line, texts, faxes and recordings.
 *
 * What has to hold. A webhook from before gets what it got, to the letter. A
 * call is told once however many records it left, and rightly. Nothing is told
 * of 911, 988 and 711 or of a dispatcher ringing back. The words of a text go
 * only where somebody ticked that, and lie nowhere in the clear on their way.
 * A ringing phone that could not be told of in time is not told of late. The
 * records are as Asterisk 22 wrote them for these calls.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webhook-events-'));
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'voicemail'), FAX_DIR: path.join(dir, 'fax'),
  CDR_BACKFILL_FILE: 'off', PUSH_PROVIDER: 'simulated', ASTERISK_DRIVER: 'mock', WEBHOOK_ALLOW_PRIVATE_FOR_TESTS: '1', PUBLIC_BASE_URL: 'https://portal.example.com',
});
const { db, migrate } = await import('../src/db/index.js');
const hooks = await import('../src/services/webhooks.js');
const calls = await import('../src/services/connectors/calls.js');
const { CallWatch } = await import('../src/services/call-watch.js');

const [OURS, NEXT] = [1, 11];
migrate();
const made = sameNumbers(db, { accounts: [OURS, NEXT] });
const MAIN = '+12165550100';
const CALLER = '+13105550100';

let receiver;
let url;
let answer = 200;
const got = [];
before(async () => {
  receiver = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      got.push({ path: req.url, ...JSON.parse(body) });
      res.writeHead(answer).end();
    });
  });
  await new Promise((r) => receiver.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${receiver.address().port}`;
});
after(() => {
  receiver.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const LATER = Object.keys(hooks.EVENTS).filter((e) => !hooks.DEFAULT_EVENTS.includes(e));
const hook = (tenantId, events, more = {}) => {
  const e = hooks.createEndpoint({ tenantId, url: `${url}/${tenantId}`, events, by: 'test', ...more });
  db.prepare("UPDATE webhook_endpoints SET created_at = datetime('now', '-1 day') WHERE id = ?").run(e.id);
  return e;
};
beforeEach(() => {
  for (const t of ['webhook_endpoints', 'webhook_deliveries', 'connector_calls', 'emergency_calls', 'cdrs', 'voicemail_messages', 'recordings', 'sms_messages', 'fax_messages']) db.prepare(`DELETE FROM ${t}`).run();
  db.prepare("DELETE FROM platform_settings WHERE key LIKE 'webhook_cursor%' OR key LIKE 'connector_cursor%'").run();
  hooks.collect(); // everything begins at now
  got.length = 0;
  answer = 200;
});

const stamp = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
let serial = 100;
/** The records of one call: [disposition, line, seconds, billsec, reached, more]. */
function records(rows, { tenant = OURS, from = CALLER, to = MAIN, direction = 'inbound', at = Date.now() - 120_000 } = {}) {
  const key = `1798489.${(serial += 1)}`;
  const put = db.prepare(
    `INSERT INTO cdrs (tenant_id, uniqueid, linkedid, calldate, src, dst, direction, disposition, line_extension, duration, billsec, cdr_key)
     VALUES (@tenant, @uniqueid, @key, @calldate, @src, @dst, @direction, @disposition, @line, @duration, @billsec, @cdr_key)`,
  );
  for (const [disposition, line, duration, billsec, reached, more = {}] of rows) {
    const begin = at + (more.after ?? 0) * 1000;
    const uniqueid = more.uniqueid ?? key;
    put.run({
      tenant, key, uniqueid, calldate: stamp(begin), src: more.src ?? from, dst: more.dst ?? to, direction: more.direction ?? direction,
      disposition, line, duration, billsec, cdr_key: `${uniqueid}|${stamp(begin)}|${stamp(begin + duration * 1000)}|${reached}`,
    });
  }
  return key;
}
/** Every call told of, once the last record is this old. */
function ended({ later = 100_000, watch = new CallWatch(), tenants = [OURS] } = {}) {
  const told = [];
  calls.endedCalls(tenants, () => assert.fail('told before it was over'), { watch });
  calls.endedCalls(tenants, (tenantId, call) => told.push({ tenantId, ...call }), { watch, now: Date.now() + later });
  return told;
}
const phone = (n) => `PJSIP/same-1-p${n}-00000001`;
const WHOLE = ['ANSWERED', '', 0, 0, ''];

describe('a webhook from before', () => {
  test('gets the same two events with the same in them, whatever else happens', async () => {
    hook(OURS, hooks.DEFAULT_EVENTS);
    const key = records([['NO ANSWER', '1001', 5, 5, phone(1001)], ['ANSWERED', '1002', 42, 40, phone(1002)], WHOLE]);
    text({});
    fax({});
    recording({});
    hooks.collect();
    await hooks.deliver();
    assert.deepEqual(got.map((g) => g.event), ['call.completed', 'call.completed', 'call.completed']);
    assert.deepEqual(Object.keys(got[1]), ['path', 'id', 'event', 'created_at', 'account_id', 'data']);
    assert.match(got[1].id, /^evt_call_\d+$/);
    const { id, started_at, ...rest } = got[1].data;
    assert.ok(id && started_at);
    assert.deepEqual(rest, { call_id: key, direction: 'inbound', from: CALLER, to: MAIN, caller_id: '', result: 'ANSWERED', duration_seconds: 42, talk_seconds: 40 });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM connector_calls').get().n, 0);
  });
});

test('a voicemail is told whichever way its time is written: real ones have a T and a Z', async () => {
  hook(OURS, ['voicemail.received']);
  const box = db.prepare('SELECT id FROM voicemail_boxes WHERE tenant_id = ? LIMIT 1').get(OURS).id;
  const put = db.prepare("INSERT INTO voicemail_messages (tenant_id, box_id, folder, caller_id_num, path, received_at, created_at) VALUES (?, ?, 'INBOX', ?, ?, ?, datetime('now', '-40 seconds'))");
  const at = Date.now() - 60_000;
  put.run(OURS, box, '3105550101', 'a', stamp(at));
  put.run(OURS, box, '3105550102', 'b', new Date(at).toISOString());
  put.run(OURS, box, '988', 'd', new Date(at).toISOString());
  put.run(OURS, box, '3105550103', 'c', new Date(at - 7 * 3600_000).toISOString());
  hooks.collect();
  await hooks.deliver();
  assert.deepEqual(got.map((g) => g.data.from), ['3105550101', '3105550102']);
});

describe('a voicemail as the switch leaves it, which does not say what number was rung', () => {
  const at = Date.now() - 60_000;
  /** A call that rang those lines and then left a message: what the switch writes of both. */
  const left = ({ from = CALLER, to = MAIN, rang = ['1001'], mailbox = '1001', shared = false, recorded = true, began = at - 20_000, name = from, tenant = OURS } = {}) => {
    if (recorded) records([...rang.map((n) => ['NO ANSWER', n, 15, 15, phone(n)]), ['ANSWERED', '', 25, 0, '', { after: 15 }]], { from, to, at: began, tenant });
    const box = shared
      ? db.prepare("INSERT INTO voicemail_boxes (tenant_id, mailbox, name) VALUES (?, ?, 'Sales Team')").run(tenant, `6${(serial += 1)}`).lastInsertRowid
      : db.prepare('SELECT id FROM voicemail_boxes WHERE tenant_id = ? AND mailbox = ?').get(tenant, mailbox).id;
    const id = db.prepare("INSERT INTO voicemail_messages (tenant_id, box_id, folder, caller_id_num, path, sha256, received_at, created_at) VALUES (?, ?, 'INBOX', ?, ?, ?, ?, datetime('now', '-40 seconds'))").run(tenant, box, name, `m${(serial += 1)}`, `sha${serial}`, new Date(at).toISOString()).lastInsertRowid;
    return { id, tenant };
  };
  /** What the portal writes when a colleague passes a message on: a copy, dated now. */
  const passOn = ({ id, tenant }) => {
    const to = db.prepare("SELECT id FROM voicemail_boxes WHERE tenant_id = ? AND mailbox = '1002'").get(tenant).id;
    const copy = db.prepare(`INSERT INTO voicemail_messages (tenant_id, box_id, folder, caller_id_num, path, sha256, forwarded_by, received_at, created_at)
      SELECT tenant_id, ?, 'INBOX', caller_id_num, ?, sha256, 'A colleague', ?, datetime('now', '-40 seconds') FROM voicemail_messages WHERE id = ?`).run(to, `m${(serial += 1)}`, new Date(at).toISOString(), id).lastInsertRowid;
    return { id: copy, tenant };
  };
  /** All that has happened, so many hours ago instead. */
  const earlier = (hours) => {
    db.prepare('UPDATE emergency_calls SET at = datetime(at, ?)').run(`-${hours} hours`);
    db.prepare('UPDATE cdrs SET calldate = datetime(calldate, ?)').run(`-${hours} hours`);
    for (const m of db.prepare('SELECT id, received_at FROM voicemail_messages').all()) {
      db.prepare('UPDATE voicemail_messages SET received_at = ? WHERE id = ?').run(new Date(Date.parse(m.received_at) - hours * 3600_000).toISOString(), m.id);
    }
  };
  const told = async () => {
    got.length = 0;
    hooks.collect();
    await hooks.deliver();
    return got.map((g) => [g.data.from, g.data.called_number]);
  };
  const called911 = (callback = MAIN) => {
    const device = db.prepare("SELECT id, sip_username FROM devices WHERE sip_username = 'same-1-p1001'").get();
    db.prepare("INSERT INTO emergency_calls (tenant_id, kind, endpoint, device_id, callback_number, uniqueid, at) VALUES (1, '911', ?, ?, ?, 'u-911', datetime('now', '-10 minutes'))").run(device.sip_username, device.id, callback);
  };

  test('is told with it, from the records of the call', async () => {
    hook(OURS, ['voicemail.received']);
    left({ from: '+13105550101', to: '+12165550199', shared: true });
    left({ from: '', to: MAIN, name: 'Unknown' });
    left({ from: '+13105550102', recorded: false });
    // Two calls of one caller at once: which of the two is not known.
    left({ from: '+13105550103', to: MAIN });
    records([['NO ANSWER', '1002', 60, 60, phone(1002)]], { from: '+13105550103', to: '+12165550199', at: at - 20_000 });
    // The same caller earlier, somebody else at the same time, and the next account.
    left({ from: '+13105550104', to: MAIN });
    records([['NO ANSWER', '1002', 5, 5, phone(1002)]], { from: '+13105550104', to: '+12165550199', at: at - 600_000 });
    records([['NO ANSWER', '1002', 60, 60, phone(1002)]], { from: '+13105550104', to: '+12165550199', at: at - 20_000, tenant: NEXT });
    assert.deepEqual(await told(), [
      ['+13105550101', '+12165550199'], ['Unknown', MAIN], ['+13105550102', ''], ['+13105550103', ''], ['+13105550104', MAIN],
    ]);
  });

  test('from a dispatcher who may be ringing back is not told, whosever mailbox it is in', async () => {
    hook(OURS, ['voicemail.received']);
    called911();
    left({ shared: true, rang: ['1002', '1003'] }); // to the number it gave, into the group's
    left({ mailbox: '1003', rang: ['1003'] }); // and into another line's
    left({ to: '+12165550199', mailbox: '1003', rang: ['1001', '1003'] }); // to another number, which rang the phone that called
    assert.deepEqual(await told(), []);
    // What is certainly not it goes on being told.
    left({ from: '+13105550105', to: '+12165550199', mailbox: '1003', rang: ['1003'] });
    assert.deepEqual(await told(), [['+13105550105', '+12165550199']]);
  });

  test('of the hour after a 911 call is not told where nobody can say whose it is', async () => {
    hook(OURS, ['voicemail.received']);
    hook(NEXT, ['voicemail.received']);
    called911('+12165559393');
    left({ shared: true, recorded: false });
    left({ mailbox: '1003', rang: ['1003'], from: '', name: 'Unknown' });
    left({ mailbox: '1003', recorded: false, tenant: NEXT });
    assert.deepEqual(await told(), [[CALLER, '']], 'only of the account next door');
    db.prepare("UPDATE emergency_calls SET at = datetime('now', '-3 hours')").run();
    left({ shared: true, recorded: false });
    assert.deepEqual(await told(), [[CALLER, '']]);
  });

  test('that came from a dispatcher is not told when a colleague passes it on, hours or days later', async () => {
    hook(OURS, ['voicemail.received']);
    for (const hours of [2, 72]) {
      called911();
      const theirs = left({ shared: true, rang: ['1002', '1003'] });
      const unsure = left({ from: '+13105550106', mailbox: '1003', recorded: false });
      const customers = left({ from: '+13105550105', to: '+12165550199', mailbox: '1003', rang: ['1003'] });
      assert.deepEqual(await told(), [['+13105550105', '+12165550199']]);
      earlier(hours);
      passOn(passOn(theirs));
      passOn(unsure);
      passOn(customers);
      assert.deepEqual(await told(), [['+13105550105', '']], `${hours} hours later`);
    }
  });

  test('passed on after the mailbox it came to is gone is told only where nobody ever called 911', async () => {
    hook(OURS, ['voicemail.received']);
    hook(NEXT, ['voicemail.received']);
    called911();
    const copies = [OURS, NEXT].map((tenant) => {
      const first = left({ tenant });
      const copy = passOn(first);
      db.prepare('DELETE FROM voicemail_messages WHERE id = ?').run(first.id);
      return copy;
    });
    await told();
    earlier(72);
    copies.forEach(passOn);
    assert.deepEqual(await told(), [[CALLER, '']]);
    assert.deepEqual(got.map((g) => g.account_id), [NEXT]);
  });

  test('left on a call that a dispatcher was joined to is not told', async () => {
    hook(OURS, ['voicemail.received']);
    called911();
    const began = at - 40 * 60_000; // before the 911 call
    records([['ANSWERED', '1003', 2440, 2440, phone(1003), { direction: 'internal', src: '1002', dst: '1003' }], ['ANSWERED', '', 25, 0, '', { after: 2380, uniqueid: `1798489.${serial}9` }]], { at: began });
    left({ mailbox: '1003', recorded: false });
    assert.deepEqual(await told(), []);
  });
});

test('nothing is looked up about a voicemail of an account that did not ask', (t) => {
  hook(OURS, ['voicemail.received']);
  const box = db.prepare('SELECT id FROM voicemail_boxes WHERE tenant_id = ? LIMIT 1').get(NEXT).id;
  db.prepare("INSERT INTO voicemail_messages (tenant_id, box_id, folder, caller_id_num, path, received_at, created_at) VALUES (?, ?, 'INBOX', ?, 'n', ?, datetime('now', '-40 seconds'))").run(NEXT, box, CALLER, new Date().toISOString());
  const asked = [];
  const prepare = db.prepare.bind(db);
  t.mock.method(db, 'prepare', (sql) => (asked.push(sql), prepare(sql)));
  hooks.collect();
  assert.deepEqual(asked.filter((sql) => /emergency_calls|FROM voicemail_boxes/.test(sql)), []);
});

describe('a whole call, once', () => {
  test('a group of phones: who answered, and the talk of that phone only', () => {
    const key = records([
      ['ANSWERED', '', 0, 0, '', { uniqueid: 'leg.1', direction: 'internal', src: '1002', dst: '' }],
      ['NO ANSWER', '1001', 6, 6, phone(1001)],
      ['ANSWERED', '1002', 46, 40, phone(1002)],
      WHOLE,
    ]);
    const [call, ...more] = ended();
    assert.equal(more.length, 0);
    assert.equal(call.call_id, key);
    assert.deepEqual([call.direction, call.from, call.to, call.result, call.answered_by, call.talk_seconds, call.recording_id], ['inbound', CALLER, MAIN, 'answered', '1002', 40, null]);
    assert.match(call.started_at, /^\d{4}-.*T.*Z$/);
    assert.deepEqual(ended(), [], 'told twice');
  });

  test('the switch says ANSWERED of a call nobody took, and it is missed', () => {
    records([['BUSY', '1001', 0, 0, phone(1001)], WHOLE]);
    records([['NO ANSWER', '1001', 6, 6, phone(1001)], WHOLE]);
    records([['ANSWERED', '', 9, 9, 'PJSIP/ai-agent-00000004'], WHOLE]);
    assert.deepEqual(ended().map((c) => [c.result, c.answered_by, c.talk_seconds]), [['missed', '', 0], ['missed', '', 0], ['missed', '', 0]]);
  });

  test('a message left on it is voicemail, and one from somebody else is not', () => {
    const at = Date.now() - 120_000;
    records([['NO ANSWER', '1001', 20, 20, phone(1001)], ['ANSWERED', '', 15, 0, '', { after: 20 }]], { at });
    records([['NO ANSWER', '1001', 20, 20, phone(1001)], ['ANSWERED', '', 15, 0, '', { after: 20 }]], { at, from: '+13105550177' });
    const box = db.prepare('SELECT id FROM voicemail_boxes WHERE tenant_id = ? LIMIT 1').get(OURS).id;
    db.prepare('INSERT INTO voicemail_messages (tenant_id, box_id, folder, caller_id_num, path, received_at) VALUES (?, ?, ?, ?, ?, ?)').run(OURS, box, 'INBOX', '3105550100', 'x', stamp(at + 25_000));
    assert.deepEqual(ended().map((c) => c.result), ['voicemail', 'missed']);
  });

  test('passed on, and taken on a mobile: the talk is counted once', () => {
    records([['ANSWERED', '1001', 3, 3, phone(1001)], ['ANSWERED', '1005', 6, 6, phone(1005), { after: 3 }], WHOLE]);
    records([
      ['ANSWERED', '', 8, 5, 'PJSIP/trunk-1-00000033', { uniqueid: 'leg.2', direction: 'outbound', src: MAIN, dst: '+12125550143' }],
      ['ANSWERED', '', 8, 5, 'Local/+12125550143@fwdout-1-00000001;1'],
      WHOLE,
    ]);
    assert.deepEqual(ended().map((c) => [c.direction, c.to, c.result, c.answered_by, c.talk_seconds]), [
      ['inbound', MAIN, 'answered', '1005', 9],
      ['inbound', MAIN, 'answered', '', 5],
    ]);
  });

  test('a call out says who made it, and one between colleagues is not told', () => {
    records([['ANSWERED', '1002', 30, 25, 'PJSIP/trunk-1-00000009']], { direction: 'outbound', from: MAIN, to: '+12125550143' });
    records([['BUSY', '1002', 3, 0, 'PJSIP/trunk-1-0000000a'], ['ANSWERED', '1002', 0, 0, '']], { direction: 'outbound', from: MAIN, to: '+12125550143' });
    records([['ANSWERED', '1001', 30, 25, phone(1001)]], { direction: 'internal', from: '1002', to: '1001' });
    assert.deepEqual(ended().map((c) => [c.direction, c.result, c.line, c.answered_by]), [['outbound', 'answered', '1002', ''], ['outbound', 'not_answered', '1002', '']]);
  });

  test('waits while the call is up, for a voicemail to be found, and after the switch was lost', () => {
    const key = records([['BUSY', '1001', 0, 0, phone(1001)]]);
    const watch = new CallWatch();
    const root = { Channel: 'PJSIP/trunk-1-0000000a', Uniqueid: key, Linkedid: key, CallerIDNum: CALLER, Context: 'tenant-1', Exten: MAIN };
    watch.event({ Event: 'Newchannel', ...root, ChannelStateDesc: 'Ring' });
    assert.deepEqual(ended({ watch }), []);
    watch.forget();
    assert.deepEqual(ended({ watch }), [], 'the connection was lost, not the call');
    watch.prime([]);
    // The switch has it no longer, but the record of the whole call has not come.
    assert.deepEqual(ended({ watch }), []);
    db.prepare(`INSERT INTO cdrs (tenant_id, uniqueid, linkedid, calldate, src, dst, direction, disposition, cdr_key) VALUES (1, ?, ?, datetime('now'), ?, ?, 'inbound', 'ANSWERED', ?)`).run(key, key, CALLER, MAIN, `${key}|a|b|`);
    assert.deepEqual(ended({ watch, later: 45_000 }), [], 'a voicemail may still be found');
    assert.equal(ended({ watch }).length, 1);
  });

  test('nothing of 911, 933, 988 or 711, nor of a dispatcher ringing back', () => {
    for (const n of ['911', '+1911', '9911', '933', '988', '711']) records([['ANSWERED', '1001', 9, 9, 'PJSIP/telnyx-emergency-00000001']], { direction: 'outbound', from: MAIN, to: n });
    records([['ANSWERED', '1001', 9, 9, phone(1001)], WHOLE], { from: '911' });
    assert.deepEqual(ended(), []);
    const device = db.prepare("SELECT id, sip_username FROM devices WHERE sip_username = 'same-1-p1001'").get();
    db.prepare("INSERT INTO emergency_calls (tenant_id, kind, endpoint, device_id, callback_number, uniqueid, at) VALUES (1, '911', ?, ?, '+12165559393', 'u-911', datetime('now', '-5 minutes'))").run(device.sip_username, device.id);
    records([['ANSWERED', '1001', 9, 9, phone(1001)], WHOLE]); // to the line that called
    records([['NO ANSWER', '1003', 9, 9, phone(1003)], WHOLE], { to: '+12165559393' }); // to the number it gave
    records([['ANSWERED', '1003', 9, 9, phone(1003)], WHOLE]); // neither
    assert.deepEqual(ended().map((c) => c.answered_by), ['1003']);
  });

  test('told of each account to itself, and of none that switched it off meanwhile', async (t) => {
    hook(OURS, ['call.ended']);
    hook(NEXT, ['call.completed']);
    records([['ANSWERED', '1001', 9, 9, phone(1001)], WHOLE]);
    records([['ANSWERED', '1001', 9, 9, phone(1001)], WHOLE], { tenant: NEXT });
    hooks.collect();
    assert.deepEqual(db.prepare('SELECT DISTINCT tenant_id FROM connector_calls').all(), [{ tenant_id: OURS }]);
    const now = Date.now;
    const later = t.mock.method(Date, 'now', () => now() + 100_000);
    hooks.collect();
    later.mock.restore();
    await hooks.deliver();
    assert.deepEqual(got.filter((g) => g.path === '/1').map((g) => [g.event, g.account_id, g.data.answered_by]), [['call.ended', 1, '1001']]);
    assert.ok(got.filter((g) => g.path === '/11').every((g) => g.event === 'call.completed' && g.account_id === NEXT));
    records([['ANSWERED', '1001', 9, 9, phone(1001)], WHOLE]);
    hooks.collect();
    db.prepare('UPDATE webhook_endpoints SET enabled = 0').run();
    hooks.collect();
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM connector_calls WHERE done = 0').get().n, 0);
  });
});

// ------------------------------------------------- texts, faxes, recordings ---

function text({ tenant = OURS, direction = 'in', status = direction === 'in' ? 'received' : 'delivered', body = 'Is it ready?', purpose = 'texting', peer = '+13125550188', media = 0 }) {
  const [to, from] = direction === 'in' ? [MAIN, peer] : [peer, MAIN];
  return db
    .prepare('INSERT INTO sms_messages (tenant_id, purpose, to_number, from_number, body, direction, peer_number, status, media_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(tenant, purpose, to, from, body, direction, peer, status, media).lastInsertRowid;
}
const fax = ({ direction = 'inbound', status = 'received' }) =>
  db.prepare("INSERT INTO fax_messages (tenant_id, direction, from_number, to_number, pages, status, path, created_at) VALUES (1, ?, '+13125550188', ?, 3, ?, ?, datetime('now'))").run(direction, MAIN, status, `f${(serial += 1)}`).lastInsertRowid;
const recording = ({ duration = 12, dst = MAIN, status = 'stored' }) =>
  db
    .prepare("INSERT INTO recordings (tenant_id, uniqueid, direction, src, dst, started_at, duration, path, status, created_at) VALUES (1, ?, 'inbound', ?, ?, datetime('now', '-2 minutes'), ?, ?, ?, datetime('now', '-1 minute'))")
    .run(`rec.${(serial += 1)}`, CALLER, dst, duration, `r${serial}`, status).lastInsertRowid;

describe('texts, faxes and recordings', () => {
  test('each is told with what its page promises and no more', async () => {
    hook(OURS, LATER);
    const ids = [text({ media: 1 }), text({ direction: 'out', body: 'Yes it is.' })];
    text({ direction: 'out', status: 'failed' });
    text({ direction: 'out', status: 'sent', purpose: 'mfa', body: 'Your code is 123456' });
    text({ peer: '988' });
    text({ tenant: NEXT });
    const f = fax({});
    fax({ status: 'failed' });
    fax({ direction: 'outbound', status: 'sent' });
    const r = recording({});
    recording({ duration: 0 });
    recording({ dst: '911' });
    hooks.collect();
    await hooks.deliver();
    assert.deepEqual(got.map((g) => [g.event, g.data.id]), [['text.received', ids[0]], ['text.sent', ids[1]], ['fax.received', f], ['recording.ready', r]]);
    assert.deepEqual(Object.keys(got[0].data), ['id', 'number', 'peer', 'at', 'has_media']);
    assert.deepEqual([got[0].data.number, got[0].data.peer, got[0].data.has_media, got[1].data.number, got[1].data.peer], [MAIN, '+13125550188', true, MAIN, '+13125550188']);
    assert.equal(got[3].data.link, `https://portal.example.com/recordings?id=${r}`);
    assert.doesNotMatch(JSON.stringify(got), /Is it ready|Yes it is|123456/);
  });

  test('a text on its way waits until it is known to have gone', () => {
    hook(OURS, ['text.sent']);
    const id = text({ direction: 'out', status: 'queued' });
    assert.equal(hooks.collect(), 0);
    db.prepare("UPDATE sms_messages SET status = 'sent' WHERE id = ?").run(id);
    assert.equal(hooks.collect(), 1);
  });

  test('the words go only where that is ticked, and lie encrypted until they have gone', async () => {
    hook(OURS, ['text.received'], { includeWords: true });
    db.prepare('UPDATE webhook_endpoints SET url = ?').run(`${url}/words`);
    hook(OURS, ['text.received']);
    text({ body: 'A private matter' });
    hooks.collect();
    const waiting = db.prepare('SELECT payload, sealed FROM webhook_deliveries ORDER BY id').all();
    assert.deepEqual(waiting.map((w) => w.sealed), [1, 0]);
    assert.match(waiting[0].payload, /^enc:v1:/);
    assert.doesNotMatch(JSON.stringify(waiting), /private matter/);
    await hooks.deliver();
    assert.deepEqual(got.map((g) => [g.path, g.data.body]).sort(), [['/1', undefined], ['/words', 'A private matter']]);
    assert.equal(db.prepare('SELECT payload FROM webhook_deliveries WHERE sealed = 1').get().payload, '');
  });

  test('words that wait are not sent once they are switched off, wherever it leads by then', async () => {
    const e = hook(OURS, ['text.received'], { includeWords: true });
    text({ body: 'A private matter' });
    hooks.collect();
    db.prepare('UPDATE webhook_endpoints SET include_words = 0, url = ? WHERE id = ?').run(`${url}/elsewhere`, e.id);
    await hooks.deliver();
    assert.deepEqual(got, []);
    assert.deepEqual(db.prepare('SELECT status, payload FROM webhook_deliveries').get(), { status: 'failed', payload: '' });
  });

  test('words nobody took are removed when the webhook is switched off', async () => {
    const e = hook(OURS, ['text.received'], { includeWords: true });
    answer = 500;
    text({});
    hooks.collect();
    await hooks.deliver();
    assert.equal(db.prepare('SELECT status FROM webhook_deliveries').get().status, 'pending');
    hooks.switchOff(e.id);
    assert.deepEqual(db.prepare('SELECT status, payload FROM webhook_deliveries').get(), { status: 'failed', payload: '' });
  });
});

// ------------------------------------------------------------ as it rings ---

const until = async (fn) => {
  for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(fn());
};
const ring = (more = {}) => ({
  what: 'ringing', call: '1798.1', tenantId: OURS, lineId: made[OURS].line[1001], line: '1001',
  personId: db.prepare('SELECT user_id FROM extensions WHERE id = ?').get(made[OURS].line[1001]).user_id,
  fromNumber: CALLER, fromName: 'Pat', to: MAIN, direction: 'inbound', at: new Date().toISOString(), ...more,
});

describe('a line that rings', () => {
  test('is told once however many phones it has, and again when it is answered', () => {
    const watch = new CallWatch();
    const told = [];
    watch.onLine((t) => told.push(t));
    watch.onLine(() => {
      throw new Error('a listener that fails');
    });
    const root = { Channel: 'PJSIP/trunk-1-0000000a', Uniqueid: '5.1', Linkedid: '5.1', CallerIDNum: CALLER, CallerIDName: 'Pat', Context: 'tenant-1', Exten: MAIN };
    const leg = (name, n) => ({ Channel: `PJSIP/${name}-0000000${n}`, Uniqueid: `5.${n}`, Linkedid: '5.1' });
    const legs = [leg('same-1-p1002', 2), leg('same-1-p1003', 3)];
    watch.event({ Event: 'Newchannel', ...root, ChannelStateDesc: 'Ring' });
    // The menu sends it on: what they dialled is still the number to tell.
    watch.event({ Event: 'Newexten', ...root, Exten: '600' });
    for (const l of legs) watch.event({ Event: 'Newchannel', ...l, ChannelStateDesc: 'Down', Exten: 's' });
    const dial = (l, Event = 'DialBegin', more = {}) => watch.event({ Event, ...root, DestChannel: l.Channel, DestUniqueid: l.Uniqueid, DestLinkedid: l.Linkedid, ...more });
    for (const l of [...legs, legs[0]]) dial(l);
    watch.event({ Event: 'Newstate', ...legs[1], ChannelStateDesc: 'Up' });
    dial(legs[1], 'DialEnd', { DialStatus: 'ANSWER' });
    assert.deepEqual(told.map((t) => [t.what, t.line]), [['ringing', '1002'], ['ringing', '1003'], ['answered', '1003']]);
    assert.deepEqual([told[0].call, told[0].tenantId, told[0].fromNumber, told[0].fromName, told[0].to, told[0].direction], ['5.1', OURS, CALLER, 'Pat', MAIN, 'inbound']);
  });

  test('is told of at once, to its own account, and not where nobody asked', async () => {
    hook(OURS, ['call.ringing']);
    hook(NEXT, ['call.ringing', 'call.answered']);
    assert.equal(hooks.tellLine(ring()).length, 1);
    assert.equal(hooks.tellLine(ring({ what: 'answered' })).length, 0);
    await until(() => got.length === 1);
    assert.deepEqual([got[0].path, got[0].event], ['/1', 'call.ringing']);
    const { at, ...data } = got[0].data;
    assert.deepEqual(data, { call_id: '1798.1', line: '1001', person: 'boss Same', direction: 'inbound', from: CALLER, from_name: 'Pat', to: MAIN });
  });

  test('that could not be told of in time is dropped, and not held against the webhook', async () => {
    const e = hook(OURS, ['call.ringing']);
    answer = 500;
    hooks.tellLine(ring());
    await until(() => db.prepare('SELECT attempts FROM webhook_deliveries').get().attempts === 1);
    // The queue leaves it alone while it is fresh, and says so when it is not.
    db.prepare("UPDATE webhook_deliveries SET next_attempt_at = datetime('now')").run();
    await hooks.deliver();
    assert.equal(got.length, 1);
    db.prepare("UPDATE webhook_deliveries SET expires_at = datetime('now', '-1 minute')").run();
    answer = 200;
    await hooks.deliver();
    assert.equal(got.length, 1, 'sent late');
    assert.match(db.prepare('SELECT error FROM webhook_deliveries').get().error, /too late/);
    assert.equal(db.prepare('SELECT failures FROM webhook_endpoints WHERE id = ?').get(e.id).failures, 0);
  });

  test('may be the dispatcher, and an account that holds health information is told nothing', () => {
    hook(OURS, ['call.ringing']);
    const device = db.prepare("SELECT id, sip_username FROM devices WHERE sip_username = 'same-1-p1001'").get();
    db.prepare("INSERT INTO emergency_calls (tenant_id, kind, endpoint, device_id, callback_number, uniqueid, at) VALUES (1, '911', ?, ?, '+12165559393', 'u-911', datetime('now', '-5 minutes'))").run(device.sip_username, device.id);
    assert.equal(hooks.tellLine(ring()).length, 0);
    assert.equal(hooks.tellLine(ring({ line: '1003', lineId: made[OURS].line[1003] })).length, 1);
    db.prepare('DELETE FROM emergency_calls').run();
    db.prepare('UPDATE tenants SET phi_mode = 1 WHERE id = 1').run();
    try {
      assert.equal(hooks.tellLine(ring()).length, 0);
    } finally {
      db.prepare('UPDATE tenants SET phi_mode = 0 WHERE id = 1').run();
    }
  });
});

test('the recording of an answered call keeps its length when the last record of the call comes', async () => {
  const { record } = await import('../src/services/recording-store.js');
  const file = path.join(dir, 'recordings', '1', 'a.wav');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(4000, 1));
  const base = { tenantId: 1, uniqueid: 'len.1', relativePath: '1/a.wav', src: CALLER, dst: MAIN, direction: 'inbound', startedAt: stamp(Date.now()) };
  record({ ...base, duration: 40 });
  record({ ...base, duration: 0 });
  assert.equal(db.prepare("SELECT duration FROM recordings WHERE uniqueid = 'len.1'").get()?.duration, 40);
});
