import { after, afterEach, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sameNumbers, slugOf } from './helpers/same-numbers.js';
import { AMI_SECRET, NO_SWITCH, startSwitch, until } from './helpers/real-switch.js';
import { sdp, sipHandset } from './helpers/sip-handset.js';
import { header } from '../src/lib/sip-message.js';

/**
 * A lobby phone on a leaver's line, from the day before the login is switched
 * off to the day after it is switched on again, on a real switch.
 *
 * What has to be true cannot be read off a file. The phone must reach 911 as
 * it did the day before, by the same road and saying the same things to the
 * carrier; the dispatcher who is cut off must be able to ring it back, on a
 * line that tells everybody else it is not in service; and nothing else it
 * dials may go anywhere. The account has everything that could get in the way
 * switched on: opening hours that are shut, a blocked-caller list that refuses
 * callers who hide their number, a spam filter.
 *
 * The other account has the same of everything and must notice nothing.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'emergency-only-switch-'));
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'spool', 'voicemail'),
  CDR_BACKFILL_FILE: 'off', MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'outbox'), SWITCH_TIMEZONE: '', AUTO_APPLY: 'off',
  ASTERISK_DRIVER: 'mock', ASTERISK_SOUNDS_DIR: path.join(dir, 'no-sounds'), AUDIT_LOG_FILE: 'off',
});
for (const name of ['AMI_HOST', 'OUTBOUND_DIAL_FORMAT', 'DIAL_988_AS', 'DIAL_711_AS', 'E911_TRUNK_HOST']) delete process.env[name];

const { db, migrate } = await import('../src/db/index.js');
const render = await import('../src/services/asterisk.js');
const { renderQueuesConf } = await import('../src/services/queue-config.js');
const { linesSwitchedOff, restorePerson, suspendPerson } = await import('../src/lib/leaver.js');

const [OURS, NEXT] = [1, 11];
const ACCOUNTS = [OURS, NEXT];
const SECRET = 'scratch-Secret-1';
migrate();
sameNumbers(db, { accounts: ACCOUNTS, trunkHost: (t) => `127.0.0.${40 + t}` });

const put = (table, row) => Number(db.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row)).lastInsertRowid);
const one = (sql, ...args) => db.prepare(sql).get(...args);
const lineOf = (t, n) => one('SELECT * FROM extensions WHERE tenant_id = ? AND number = ?', t, n);
const NUMBER = (t) => `+1212556${2000 + t}`;
const SHARED = (t) => `+1212556${3000 + t}`;
for (const t of ACCOUNTS) {
  // Open one minute of one day: shut, whenever this is run.
  db.prepare('DELETE FROM business_hours WHERE tenant_id = ?').run(t);
  const day = (new Date().getUTCDay() + 3) % 7;
  put('business_hours', { tenant_id: t, weekday: day, open_time: '03:00', close_time: '03:01' });
  for (const [label, n] of [['lobby', '1002'], ['hall', '1003']]) {
    const id = put('devices', { tenant_id: t, extension_id: lineOf(t, n).id, label, kind: 'desk_phone', sip_username: `${slugOf(t)}-${label}`, sip_password: SECRET, transport: 'transport-udp', status: 'active' });
    if (label === 'lobby') {
      put('e911_locations', {
        tenant_id: t, device_id: id, caller_name: 'Lobby', company_name: 'Same Name Ltd', street: `${t} Main St`, unit: 'Lobby', city: 'New York', state: 'NY', postal_code: '10001',
        status: 'verified', callback_number: NUMBER(t), registered_callback: NUMBER(t), sip_from_id: `lobby-${t}`, sip_geolocation_id: `geo-lobby-${t}`, provider: 'telnyx', provider_endpoint_id: `ep-lobby-${t}`,
      });
    }
  }
  for (const [e164, n] of [[NUMBER(t), '1002'], [SHARED(t), '1003']]) put('dids', { reseller_id: 1, tenant_id: t, e164, destination_type: 'extension', destination_id: lineOf(t, n).id });
}
// The notice for people on site goes by email here: rung, it would ring the phones this is about.
db.prepare("UPDATE tenants SET emergency_notify = 'front@same.example.com'").run();
const dana = one('SELECT * FROM users WHERE id = ?', lineOf(OURS, '1002').user_id);
const boss = one("SELECT * FROM users WHERE tenant_id = ? AND role = 'customer_admin'", OURS);
const req = { user: { ...boss, is_staff: false }, ip: '' };
const statusOf = (label, t = OURS) => one('SELECT status FROM devices WHERE tenant_id = ? AND label = ?', t, label).status;

after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('a phone kept for emergency calls, on a real switch', { skip: NO_SWITCH }, () => {
  let pbx;
  let portal;
  let write;
  const carriers = {};
  const outside = {};
  const phones = {};
  let got = [];
  const answers = () => ({ status: 200, reason: 'OK', body: sdp('127.0.0.1') });
  const rings = () => ({ status: 180, reason: 'Ringing' });
  let lobbyDoes = rings;
  const uri = (m) => decodeURIComponent(m.uri.replace(/^sip:/, '').replace(/@.*/, ''));
  const user = (value) => /sips?:([^@>]*)@/.exec(value ?? '')?.[1] ?? '';
  /** What the carrier is told about who is calling and from where. */
  const told = (m) => ({
    to: uri(m), from: user(header(m, 'from')), asserted: user(header(m, 'p-asserted-identity')), where: header(m, 'geolocation') ?? '',
  });
  const quiet = () => until('the calls to end', () => !pbx.cli('core show channels concise').trim());
  const apply = async () => {
    write(pbx.put);
    pbx.cli('dialplan reload');
    pbx.cli('module reload res_pjsip.so');
    await new Promise((r) => setTimeout(r, 700));
  };
  /** Dials, and says what the carrier was told; hangs up again. */
  const emergency = async (phone, number) => {
    got = [];
    const { status, call } = await phone.dial(number);
    assert.equal(status, 200, number);
    if (!call.ended) await call.bye();
    await quiet();
    return got.map(({ t, m }) => ({ t, ...told(m) }));
  };
  /** Somebody outside rings a number, hiding theirs, and gives up once it has rung. */
  const ringBack = async (number, phone, t = OURS) => {
    const was = phone.rung.length;
    const coming = outside[t].dial(number).catch((err) => ({ err }));
    let rang = true;
    try {
      await until('the phone to ring', () => phone.rung.length > was, 5_000);
    } catch {
      rang = false;
    }
    pbx.cli('channel request hangup all');
    const { status, seen } = await coming;
    await quiet();
    return { rang, status, seen };
  };
  const windowOf = (label, t = OURS) => Number(/Value: (\d+)/.exec(pbx.cli(`database get e911back/${t} ${slugOf(t)}-${label}`))?.[1] ?? 0);

  before(async () => {
    for (const t of ACCOUNTS) {
      const address = `127.0.0.${40 + t}`;
      carriers[t] = await sipHandset({ port: 0, address, reply: (m) => { got.push({ t, m }); return { status: 200, reason: 'OK', body: sdp(address) }; } });
      db.prepare("UPDATE trunks SET port = ? WHERE owner_type = 'tenant' AND owner_id = ?").run(carriers[t].port, t);
    }
    // No emergency endpoint: 911 leaves by the account's own trunk, the way it
    // does on the first server this ran on.
    let transport = '';
    write = (file) => {
      file('pjsip.conf', [transport, ...ACCOUNTS.map((t) => render.renderPjsipConf(t)), render.renderTrunks()].join('\n').replaceAll('transport-wss', 'transport-udp'));
      file('extensions.conf', [...ACCOUNTS.map((t) => render.renderDialplan(t)), render.renderOutbound(), render.renderFromPstn()].join('\n').replaceAll('TrySystem(', 'NoOp('));
      file('voicemail.conf', render.renderVoicemailConf());
    };
    pbx = await startSwitch({
      dir,
      write: (file, about) => {
        transport = about.transport;
        write(file);
        file('queues.conf', renderQueuesConf());
        for (const name of ['cdr.conf', 'cdr_manager.conf']) file(name, fs.readFileSync(path.join(import.meta.dirname, '../../deploy/asterisk', name), 'utf8'));
      },
    });
    for (const t of ACCOUNTS) outside[t] = await pbx.sip({ address: `127.0.0.${40 + t}`, user: 'anonymous', shows: 'Anonymous', domain: 'anonymous.invalid' });
    portal = new render.AmiDriver({ host: '127.0.0.1', port: pbx.amiPort, username: 'portal', password: AMI_SECRET });
    await portal.ready;
    for (const t of ACCOUNTS) {
      for (const [name, reply] of [['lobby', () => lobbyDoes()], ['hall', rings], ['p1002', rings], ['p1003', answers]]) {
        phones[`${name}${t}`] = await pbx.phone({ user: `${slugOf(t)}-${name}`, password: SECRET, domain: `${slugOf(t)}.example.com`, reply });
      }
    }
  });
  afterEach(() => pbx.cli('channel request hangup all'));
  after(async () => {
    portal?.client.close();
    await pbx?.stop();
    Object.values(carriers).forEach((c) => c.close());
  });

  const before911 = {};
  const NUMBERS = ['911', '+911', '+1911', '9911', '933', '988', '+988', '711'];

  test('the day before: it reaches 911, colleagues and outside numbers', async () => {
    for (const n of NUMBERS) before911[n] = await emergency(phones[`lobby${OURS}`], n);
    assert.equal(before911['911'].length, 1);
    assert.deepEqual([before911['911'][0].to, before911['911'][0].from, before911['911'][0].asserted], ['911', NUMBER(OURS), `lobby-${OURS}`]);
    assert.match(before911['911'][0].where, new RegExp(`geo-lobby-${OURS}`));
    const { status, call } = await phones[`lobby${OURS}`].dial('1003');
    assert.equal(status, 200);
    await call.bye();
    await quiet();
    assert.equal(windowOf('lobby'), 0, 'an ordinary phone opens nothing');
  });

  test('the login is switched off while the phone is on a call, and the call goes on', async () => {
    const { status, call } = await phones[`lobby${OURS}`].dial('1003');
    assert.equal(status, 200);
    db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(dana.id);
    await suspendPerson(req, dana);
    assert.equal(statusOf('lobby'), 'emergency_only');
    assert.equal(statusOf('lobby', NEXT), 'active');
    await apply();
    await new Promise((r) => setTimeout(r, 1_000));
    assert.equal(call.ended, false);
    assert.equal(await call.bye(), 200);
    await quiet();
  });

  test('it still reaches 911, 933, 988 and 711, saying to the carrier exactly what it said before', async () => {
    for (const n of NUMBERS) assert.deepEqual(await emergency(phones[`lobby${OURS}`], n), before911[n], n);
    // And the portal has the call, from that phone, with its address.
    const listed = await until('the 911 call on the Emergency page', () =>
      one("SELECT * FROM emergency_calls WHERE tenant_id = ? AND kind = '911' ORDER BY id DESC", OURS), 6_000);
    assert.equal(listed.device_label, 'lobby');
    assert.match(listed.location, /Lobby/);
  });

  test('and nothing else: every other number is refused, aloud, and goes nowhere', async () => {
    const { rung } = phones[`p1003${OURS}`];
    const was = rung.length;
    got = [];
    // All at once: each is a recording some seconds long.
    const answers = await Promise.all(['1003', '1002', '2125550123', '12125550123', '92125550123', '+12125550123', '011442071234567', '*98', '*97', '*981002', '*8', '700', '600', '710', '720', '70', '71', '411', '211', '9110', '1911', '#1']
      .map(async (n) => ({ n, ...(await phones[`lobby${OURS}`].dial(n)) })));
    for (const { n, status, seen } of answers) {
      assert.ok(status >= 400, `${n}: ${status}`);
      if (n.length > 2) assert.ok(seen.includes(183), `${n} was not told why: ${seen}`);
    }
    assert.deepEqual([got.length, rung.length], [0, was]);
    await quiet();
    await until('the refusal in the activity log', () => one("SELECT 1 FROM audit_log WHERE action = 'call.refused' AND tenant_id = ? AND detail LIKE '%emergency calls only%'", OURS), 6_000);
    await until('the number in the call history', () => one("SELECT 1 FROM cdrs WHERE tenant_id = ? AND dst = '2125550123' AND billsec = 0", OURS), 6_000);
  });

  test('a dispatcher who was cut off rings it back, past the hours, the blocked callers and a line that is out of service', async () => {
    await emergency(phones[`lobby${OURS}`], '911');
    const left = windowOf('lobby') - Date.now() / 1000;
    assert.ok(left > 7_000 && left < 7_300, `open for ${left} seconds`);
    const { rang, seen } = await ringBack(NUMBER(OURS), phones[`lobby${OURS}`]);
    assert.ok(rang);
    assert.ok(seen.includes(180), `the dispatcher does not hear it ring: ${seen}`);
  });

  test('and can talk to whoever picks it up', async () => {
    lobbyDoes = answers;
    const { status, call } = await outside[OURS].dial(NUMBER(OURS));
    assert.equal(status, 200);
    await new Promise((r) => setTimeout(r, 1_000));
    assert.equal(call.ended, false);
    assert.match(pbx.cli('core show channels verbose'), new RegExp(`${slugOf(OURS)}-lobby`));
    await call.bye();
    await quiet();
  });

  test('written again, with the portal having restarted, it is the same', async () => {
    await apply();
    assert.ok((await ringBack(NUMBER(OURS), phones[`lobby${OURS}`])).rang);
  });

  test('the same number on the account beside it rings nobody it did not ring before', async () => {
    const was = phones[`lobby${OURS}`].rung.length;
    // Shut, and the caller hides their number: refused, as it always was.
    assert.equal((await ringBack(NUMBER(NEXT), phones[`lobby${NEXT}`], NEXT)).rang, false);
    assert.equal(phones[`lobby${OURS}`].rung.length, was);
    const { status, call } = await phones[`lobby${NEXT}`].dial('1003');
    assert.equal(status, 200);
    await call.bye();
    await quiet();
  });

  test('two hours later the number is out of service again, and a time from a wrong clock is not believed', async () => {
    for (const at of [Math.floor(Date.now() / 1000) - 1, Math.floor(Date.now() / 1000) + 30_000_000]) {
      pbx.cli(`database put e911back/${OURS} ${slugOf(OURS)}-lobby ${at}`);
      assert.equal((await ringBack(NUMBER(OURS), phones[`lobby${OURS}`])).rang, false);
    }
  });

  test('a 933 test opens it for a quarter of an hour, so an administrator can try the call back', async () => {
    await emergency(phones[`lobby${OURS}`], '933');
    const left = windowOf('lobby') - Date.now() / 1000;
    assert.ok(left > 800 && left < 1_000, `open for ${left} seconds`);
    assert.ok((await ringBack(NUMBER(OURS), phones[`lobby${OURS}`])).rang);
  });

  test('it cannot send a call anywhere else, by transferring it or by answering with another number', async () => {
    const { status, call } = await outside[OURS].dial(NUMBER(OURS));
    assert.equal(status, 200);
    await call.bye();
    await quiet();
    const placed = await phones[`lobby${OURS}`].dial('911');
    got = [];
    assert.ok((await placed.call.transfer('2125550123')) >= 400);
    await new Promise((r) => setTimeout(r, 500));
    assert.deepEqual(got, []);
    if (!placed.call.ended) await placed.call.bye();
    await quiet();
    lobbyDoes = () => ({ status: 302, reason: 'Moved', contact: '<sip:2125550123@127.0.0.1>' });
    await ringBack(NUMBER(OURS), phones[`lobby${OURS}`]);
    assert.deepEqual(got, []);
  });

  test('a phone chosen by hand, on a line that is in service, is rung back beside the phones of the line', async () => {
    db.prepare("UPDATE devices SET status = 'emergency_only', disabled_by = 'admin' WHERE tenant_id = ? AND label = 'hall'").run(OURS);
    await apply();
    // Before it has made an emergency call the number is an ordinary number.
    assert.equal((await ringBack(SHARED(OURS), phones[`hall${OURS}`])).rang, false);
    await emergency(phones[`hall${OURS}`], '911');
    const was = phones[`p1003${OURS}`].rung.length;
    const { status, call } = await outside[OURS].dial(SHARED(OURS));
    assert.equal(status, 200);
    await until('the phone in the hall', () => phones[`hall${OURS}`].rung.length > 0, 3_000);
    assert.ok(phones[`p1003${OURS}`].rung.length > was);
    await call.bye();
    await quiet();
  });

  test('switched on again, the login brings the phone back, and not the one chosen by hand', async () => {
    db.prepare("UPDATE users SET status = 'active' WHERE id = ?").run(dana.id);
    await restorePerson(req, dana);
    assert.deepEqual([statusOf('lobby'), statusOf('hall')], ['active', 'emergency_only']);
    await apply();
    const { status, call } = await phones[`lobby${OURS}`].dial('1003');
    assert.equal(status, 200);
    await call.bye();
    await quiet();
    assert.deepEqual(await emergency(phones[`lobby${OURS}`], '911'), before911['911']);
  });

  test('a line switched off does the same to a phone somebody holds', async () => {
    db.prepare("UPDATE extensions SET status = 'disabled' WHERE id = ?").run(lineOf(OURS, '1002').id);
    linesSwitchedOff(req, { tenantId: OURS, lines: [lineOf(OURS, '1002')], entityId: lineOf(OURS, '1002').id });
    await apply();
    assert.ok((await phones[`p1002${OURS}`].dial('2125550123')).status >= 400);
    assert.equal((await emergency(phones[`p1002${OURS}`], '911'))[0].to, '911');
    assert.ok((await ringBack(NUMBER(OURS), phones[`p1002${OURS}`])).rang);
  });

  test('and the switch could read every line it was given', () => {
    const wrong = /Malformed input|regular expression|No such label|No closing parenthesis|Error in extension logic|trailing parenthesis|Function .* not registered|syntax error/;
    assert.deepEqual(pbx.log().split('\n').filter((l) => wrong.test(l)), []);
  });
});
