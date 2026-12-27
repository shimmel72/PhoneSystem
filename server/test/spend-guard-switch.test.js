import { after, afterEach, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sameNumbers, slugOf } from './helpers/same-numbers.js';
import { AMI_SECRET, NO_SWITCH, startSwitch, until } from './helpers/real-switch.js';
import { sdp, sipHandset } from './helpers/sip-handset.js';

/**
 * The daily limit on every outside call, from the phone being picked up to the
 * phone being refused: calls are made on a real switch with the portal
 * connected to it, and what is counted is what the switch itself reported.
 *
 * Each road outside has to be counted once. A forward writes two records, a
 * phone and a mobile rung together write three, and a menu writes one that says
 * it was an inbound call; which of them is the call that is paid for could only
 * be found by making one.
 *
 * Then the account passes its limit and is stopped, and the calls that must
 * still go through are made: 911, 933, 988, 711, toll-free, a colleague, and
 * somebody ringing in.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spend-guard-switch-'));
const outbox = path.join(dir, 'outbox');
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'spool', 'voicemail'),
  CDR_BACKFILL_FILE: 'off', MAIL_DRIVER: 'file', MAIL_OUTBOX: outbox, ALERT_EMAIL: 'alerts@platform.example', SWITCH_TIMEZONE: '', AUTO_APPLY: 'off',
  ASTERISK_SOUNDS_DIR: path.join(dir, 'no-sounds'),
});
for (const name of ['AMI_HOST', 'OUTBOUND_DIAL_FORMAT', 'DIAL_988_AS', 'DIAL_711_AS', 'SPEND_AUTO_BLOCK', 'SPEND_DAILY_LIMIT_DOLLARS', 'SPEND_DAILY_LIMIT_MINUTES']) delete process.env[name];

const { db, migrate } = await import('../src/db/index.js');
const render = await import('../src/services/asterisk.js');
const { renderQueuesConf } = await import('../src/services/queue-config.js');
const { wholesaleDeck, rateCall } = await import('../src/services/rating.js');
const { totalToday } = await import('../src/services/spend-guard.js');

// OURS passes its limit. NEXT has the same of everything and must notice nothing.
const [OURS, NEXT] = [1, 11];
const ACCOUNTS = [OURS, NEXT];
migrate();
sameNumbers(db, { accounts: ACCOUNTS, trunkHost: (t) => `127.0.0.${40 + t}` });
// Open around the clock, with nothing that answers or refuses a caller first.
for (const table of ['business_hours', 'holidays', 'schedule_hours', 'schedule_holidays', 'recording_settings', 'call_blocks', 'spam_settings']) db.prepare(`DELETE FROM ${table}`).run();
db.prepare("INSERT INTO rates (deck_id, prefix, millicents_per_min, increment_sec) VALUES (?, '1', 6000, 60)").run(wholesaleDeck().id);

const put = (table, row) => Number(db.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row)).lastInsertRowid);
const SECRET = 'scratch-Secret-1';
for (const t of ACCOUNTS) {
  const both = put('extensions', { tenant_id: t, number: '1101', display_name: 'Desk and mobile', simring_to: '+12125550111' });
  put('devices', { tenant_id: t, extension_id: both, label: 'p1101', kind: 'desk_phone', sip_username: `${slugOf(t)}-p1101`, sip_password: SECRET, transport: 'transport-udp', status: 'active' });
  put('extensions', { tenant_id: t, number: '1103', display_name: 'Outside', assigned_type: 'external', assigned_value: '+12125550113' });
  const id = (table, number) => db.prepare(`SELECT id FROM ${table} WHERE tenant_id = ? AND number = ?`).get(t, number).id;
  // The same with nobody to take a message, and a mailbox for the one above.
  put('extensions', { tenant_id: t, number: '1104', display_name: 'Outside, no mailbox', assigned_type: 'external', assigned_value: '+12125550114' });
  put('voicemail_boxes', { tenant_id: t, extension_id: id('extensions', '1103'), mailbox: '1103', name: 'Outside', pin: '80515', status: 'active' });
  for (const [n, type, to] of [[4, 'extension', id('extensions', '1103')], [5, 'extension', id('extensions', '1104')], [1, 'extension', id('extensions', '1008')], [2, 'extension', both], [3, 'ivr', id('ivrs', '700')]]) {
    put('dids', { reseller_id: 1, tenant_id: t, e164: `+1212556${1000 * n + t}`, destination_type: type, destination_id: to });
  }
}

after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('the daily limit on outside calls, on a real switch', { skip: NO_SWITCH }, () => {
  let pbx;
  let portal;
  let writePlan;
  const carriers = {};
  const outside = {};
  const phones = {};
  let got = [];
  const uri = (m) => decodeURIComponent(m.uri.replace(/^sip:/, '').replace(/@.*/, ''));
  const phone = (t, name, more = {}) => pbx.phone({ user: `${slugOf(t)}-${name}`, password: SECRET, domain: `${slugOf(t)}.example.com`, ...more });
  const quiet = () => until('the calls to end', () => !pbx.cli('core show channels concise').trim());
  const left = (n, t = OURS) => until(`${n} to leave account ${t}: ${JSON.stringify(got)}`, () => got.some(([by, to]) => by === t && to === n), 6_000);
  const today = (t = OURS) => totalToday(db.prepare('SELECT * FROM tenants WHERE id = ?').get(t));
  const account = (t = OURS) => db.prepare('SELECT * FROM tenants WHERE id = ?').get(t);
  const apply = () => {
    writePlan(pbx.put);
    pbx.cli('dialplan reload');
  };
  const mails = () => (fs.existsSync(outbox) ? fs.readdirSync(outbox).map((f) => fs.readFileSync(path.join(outbox, f), 'utf8')) : []);
  /** Somebody outside rings a number of the account's, which arrives on its trunk. */
  const ringIn = (n, t = OURS) => outside[t].dial(`+1212556${1000 * n + t}`);

  before(async () => {
    const carrier = async (name, address) => {
      carriers[name] = await sipHandset({ port: 0, address, reply: (m) => { got.push([name, uri(m)]); return { status: 200, reason: 'OK', body: sdp(address) }; } });
      return carriers[name];
    };
    for (const t of ACCOUNTS) db.prepare("UPDATE trunks SET port = ? WHERE owner_type = 'tenant' AND owner_id = ?").run((await carrier(t, `127.0.0.${40 + t}`)).port, t);
    await carrier('emergency', '127.0.0.40');
    writePlan = (file) => file('extensions.conf', [...ACCOUNTS.map((t) => render.renderDialplan(t)), render.renderOutbound(), render.renderFromPstn()].join('\n').replaceAll('TrySystem(', 'NoOp('));
    pbx = await startSwitch({
      dir,
      write: (file, { transport }) => {
        file('pjsip.conf', [
          transport, ...ACCOUNTS.map((t) => render.renderPjsipConf(t)), render.renderTrunks(),
          `[telnyx-emergency]\ntype=aor\ncontact=sip:127.0.0.40:${carriers.emergency.port}\n[telnyx-emergency]\ntype=endpoint\naors=telnyx-emergency\ndisallow=all\nallow=ulaw\ncontext=nowhere\n`,
        ].join('\n').replaceAll('transport-wss', 'transport-udp'));
        writePlan(file);
        file('queues.conf', renderQueuesConf());
        file('voicemail.conf', render.renderVoicemailConf());
        for (const name of ['cdr.conf', 'cdr_manager.conf']) file(name, fs.readFileSync(path.join(import.meta.dirname, '../../deploy/asterisk', name), 'utf8'));
      },
    });
    // The outside caller: the same address as the carrier, and a port of its own.
    for (const t of ACCOUNTS) outside[t] = await pbx.sip({ address: `127.0.0.${40 + t}`, user: '+13035550100', domain: '127.0.0.1' });
    portal = new render.AmiDriver({ host: '127.0.0.1', port: pbx.amiPort, username: 'portal', password: AMI_SECRET });
    await portal.ready;
    for (const t of ACCOUNTS) {
      phones[t] = await phone(t, 'p1002');
      phones[`${t}-1003`] = await phone(t, 'p1003', { reply: () => ({ status: 200, reason: 'OK', body: sdp('127.0.0.1') }) });
      phones[`${t}-1101`] = await phone(t, 'p1101', { reply: () => ({ status: 180, reason: 'Ringing' }) });
    }
  });
  // One that failed half way must not leave its call up for the next.
  afterEach(() => pbx.cli('channel request hangup all'));
  after(async () => {
    portal?.client.close();
    await pbx?.stop();
    Object.values(carriers).forEach((c) => c.close());
  });

  /** A key at a menu, once the menu is listening. */
  const key = async (call, keys) => {
    await new Promise((r) => setTimeout(r, 1_500));
    await call.press(keys);
  };

  /** Makes a call, lets it run for a second and a bit, ends it, and says what the day's total gained. */
  const make = async (dial, to, keys = '') => {
    const was = today();
    got = [];
    const { status, call } = await dial();
    assert.equal(status, 200);
    if (keys) await key(call, keys);
    if (to) await left(to);
    await new Promise((r) => setTimeout(r, 1_200));
    if (!call.ended) await call.bye();
    await quiet();
    await until('the record of the call', () => db.prepare('SELECT 1 FROM cdrs WHERE id > ?').get(make.last ?? 0), 6_000);
    // Every record of it: the switch writes them together.
    await new Promise((r) => setTimeout(r, 400));
    make.last = db.prepare('SELECT max(id) AS id FROM cdrs').get().id;
    const now = today();
    return { calls: now.calls - was.calls, sent_on: now.sent_on - was.sent_on, seconds: now.seconds - was.seconds, cents: Math.round((now.cost_cents - was.cost_cents) * 100) / 100 };
  };

  const ROADS = {
    'a number dialled': [() => phones[OURS].dial('2125550123'), '+12125550123'],
    'an extension that forwards outside': [() => phones[OURS].dial('1008'), '+12125550100'],
    'a desk phone and a mobile rung together': [() => phones[OURS].dial('1101'), '+12125550111'],
    'an extension that is an outside number': [() => phones[OURS].dial('1103'), '+12125550113'],
    'a menu rung from inside': [() => phones[OURS].dial('700'), '+12125550103', '8'],
    'a caller from outside, forwarded': [() => ringIn(1), '+12125550100'],
    'a caller from outside, on somebody’s mobile': [() => ringIn(2), '+12125550111'],
    'a caller from outside, sent on by a menu': [() => ringIn(3), '+12125550103', '8'],
  };
  for (const [road, [dial, to, keys]] of Object.entries(ROADS)) {
    test(`${road} is one outside call, with what it cost`, async () => {
      const gained = await make(dial, to, keys);
      assert.equal(gained.calls, 1, JSON.stringify(db.prepare('SELECT direction, dst, billsec, sent_out FROM cdrs ORDER BY id DESC LIMIT 4').all()));
      assert.equal(gained.sent_on, road.endsWith('sent on by a menu') ? 1 : 0);
      assert.ok(gained.seconds >= 1, `${gained.seconds} seconds`);
      // Six cents a minute, by the whole minute, and once however many records.
      assert.equal(gained.cents, rateCall({ deckId: wholesaleDeck().id, dialed: to, billsec: 1 }).costCents);
      assert.equal(gained.cents, 6);
    });
  }

  test('the record of a caller sent on by a menu is still an inbound call, and costs the customer nothing', () => {
    const row = db.prepare("SELECT * FROM cdrs WHERE sent_out != '' AND direction = 'inbound'").get();
    assert.deepEqual([row.dst, row.cost_cents, row.sent_out_cents], [`+1212556${3000 + OURS}`, 0, 6]);
  });

  test('a colleague, a toll-free number and a call nobody took are not outside calls', async () => {
    assert.equal((await make(() => phones[OURS].dial('1003'))).calls, 0);
    assert.equal((await make(() => phones[OURS].dial('8005550123'), '+18005550123')).calls, 0);
    assert.equal(today(NEXT).calls, 0);
  });

  test('past a figure somebody chose, the portal stops the account by itself and says so', async () => {
    assert.equal(account().spend_blocked_at, null);
    // Eight calls at six cents: the next one passes it.
    db.prepare('UPDATE tenants SET spend_limit_cents = 50, spend_auto_block = 1 WHERE id = ?').run(OURS);
    await make(() => phones[OURS].dial('2125550124'), '+12125550124');
    await until('the account to be stopped', () => account().spend_blocked_at, 6_000);
    await until('the emails', () => mails().length >= 2, 6_000);
    assert.match(account().spend_blocked_reason, /\$0\.54/);
    assert.equal(account(NEXT).spend_blocked_at, null);
    apply();
  });

  test('then nothing leaves by any road, and the refusals are not counted as calls', async () => {
    const was = today();
    for (const [road, [dial, , keys]] of Object.entries(ROADS)) {
      got = [];
      const answer = await dial().catch((err) => ({ err }));
      if (keys && answer.call) await key(answer.call, keys);
      await new Promise((r) => setTimeout(r, 900));
      assert.deepEqual(got, [], road);
      if (answer.call && !answer.call.ended) await answer.call.bye();
      await quiet();
    }
    const { status, seen } = await phones[OURS].dial('2125550123');
    assert.ok(status >= 400 && seen.includes(183), `not told why: ${status} ${seen}`);
    await quiet();
    await until('the refusal in the call history', () => db.prepare("SELECT 1 FROM cdrs WHERE dst = '+12125550123' AND disposition = 'FAILED' AND billsec = 0").get(), 6_000);
    await until('the refusal in the activity log', () => db.prepare("SELECT 1 FROM audit_log WHERE action = 'call.refused' AND tenant_id = ? AND detail LIKE '%daily limit%'").get(OURS), 6_000);
    assert.deepEqual(today(), was);
  });

  test('911, 933, 988, 711, toll-free numbers, colleagues and people ringing in are as they were', async () => {
    for (const n of ['911', '933', '988', '711', '+911', '9911']) {
      got = [];
      const { status, call } = await phones[OURS].dial(n);
      assert.equal(status, 200, n);
      const plain = n.replace(/^(\+|9(?=911))/, '');
      assert.ok(got.some(([, to]) => to === plain), `${n}: ${JSON.stringify(got)}`);
      if (!call.ended) await call.bye();
      await quiet();
    }
    await make(() => phones[OURS].dial('8005550123'), '+18005550123');
    await make(() => phones[OURS].dial('1003'));
    // Rung from outside: the desk phone rings, and only the mobile is left out.
    got = [];
    const from = phones[`${OURS}-1101`].rung.length;
    const coming = ringIn(2).catch(() => null);
    await until('the desk phone to ring', () => phones[`${OURS}-1101`].rung.length > from, 6_000);
    pbx.cli('channel request hangup all');
    await coming;
    await quiet();
    assert.deepEqual(got, []);
  });

  // It was refused with "cannot be completed as dialled": the line has no phone
  // of its own, and nothing took the call instead.
  test('somebody who rings a number that is only somebody’s mobile can leave a message', async () => {
    got = [];
    const { status, call } = await ringIn(4);
    assert.equal(status, 200);
    await until('the mailbox', () => /VoiceMail\S*1103@tenant-1\b/.test(pbx.cli('core show channels concise').replaceAll('!', ' ').replace('VoiceMail ', 'VoiceMail')), 6_000);
    await call.bye();
    await quiet();
    assert.deepEqual(got, []);
    // The account beside it has the same number, and there it rings the mobile.
    const other = await ringIn(4, NEXT);
    await left('+12125550113', NEXT);
    if (!other.call.ended) await other.call.bye();
    await quiet();
    // With no mailbox there is nothing to put them through to.
    got = [];
    const refused = await ringIn(5);
    assert.ok(refused.status >= 400, String(refused.status));
    await quiet();
    assert.deepEqual(got, []);
  });

  // The form refuses such a line, so this one was written some other way. The
  // mailbox took the call instead of the service, on a stopped account only.
  test('a line that leads to 911 or 988 is still connected, mailbox or not', async () => {
    const lead = (to) => db.prepare("UPDATE extensions SET assigned_value = ? WHERE tenant_id = ? AND number = '1103'").run(to, OURS);
    for (const restricted of [0, 1]) {
      db.prepare('UPDATE tenants SET calling_restricted = ? WHERE id = ?').run(restricted, OURS);
      for (const to of ['988', '+1911']) {
        lead(to);
        apply();
        got = [];
        const { status, call } = await ringIn(4);
        assert.equal(status, 200);
        await left(to);
        if (!call.ended) await call.bye();
        await quiet();
      }
    }
    db.prepare('UPDATE tenants SET calling_restricted = 0 WHERE id = ?').run(OURS);
    lead('+12125550113');
    apply();
  });

  test('the account beside it calls out as before', async () => {
    got = [];
    const { status, call } = await phones[NEXT].dial('2125550123');
    assert.equal(status, 200);
    await left('+12125550123', NEXT);
    if (!call.ended) await call.bye();
    await quiet();
  });

  test('let go on, it calls out again at once and is not stopped a second time that day', async () => {
    db.prepare("UPDATE tenants SET spend_blocked_at = NULL, spend_blocked_reason = '', spend_unblocked_on = ? WHERE id = ?").run(today().day, OURS);
    apply();
    assert.equal((await make(() => phones[OURS].dial('2125550123'), '+12125550123')).calls, 1);
    await new Promise((r) => setTimeout(r, 2_000));
    assert.equal(account().spend_blocked_at, null);
  });

  test('and the switch could read every line it was given', () => {
    const wrong = /Malformed input|regular expression|No such label|No closing parenthesis|Error in extension logic|trailing parenthesis|Function .* not registered/;
    assert.deepEqual(pbx.log().split('\n').filter((l) => wrong.test(l)), []);
  });
});
