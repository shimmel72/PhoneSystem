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
 * The same lobby phone as in emergency-only-switch.test.js, but the leaver is
 * switched off by the account's staff directory rather than by an
 * administrator: the directory goes through the same leaver path, and also
 * puts the person's seat and line aside, which must not change what the
 * phone says to the carrier when it dials 911.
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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scim-switch-'));
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'spool', 'voicemail'),
  CDR_BACKFILL_FILE: 'off', MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'outbox'), SWITCH_TIMEZONE: '', AUTO_APPLY: 'off',
  ASTERISK_DRIVER: 'mock', ASTERISK_SOUNDS_DIR: path.join(dir, 'no-sounds'), AUDIT_LOG_FILE: 'off',
});
for (const name of ['AMI_HOST', 'OUTBOUND_DIAL_FORMAT', 'DIAL_988_AS', 'DIAL_711_AS', 'E911_TRUNK_HOST']) delete process.env[name];

const { db, migrate } = await import('../src/db/index.js');
const render = await import('../src/services/asterisk.js');
const { renderQueuesConf } = await import('../src/services/queue-config.js');
const directory = await import('../src/services/directory.js');
const { readOperations } = await import('../src/lib/scim-filter.js');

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
const statusOf = (label, t = OURS) => one('SELECT status FROM devices WHERE tenant_id = ? AND label = ?', t, label).status;

after(() => fs.rmSync(dir, { recursive: true, force: true }));

db.prepare('INSERT INTO scim_settings (tenant_id, enabled) VALUES (?, 1)').run(OURS);
directory.ensureListed(OURS);
/** What the directory's PATCH /Users/:id with { active } does. */
async function directorySays(active) {
  const tenant = one('SELECT * FROM tenants WHERE id = ?', OURS);
  const ctx = directory.contextFor({ tenant, settings: directory.settingsFor(OURS), token: { id: 0, name: 'Entra' } });
  const { public_id } = one("SELECT public_id FROM scim_people WHERE user_id = ? AND state != 'removed'", dana.id);
  await directory.patchPerson(ctx, directory.personById(OURS, public_id), readOperations({ Operations: [{ op: 'Replace', path: 'active', value: active ? 'True' : 'False' }] }));
}

describe('a leaver switched off by the staff directory, on a real switch', { skip: NO_SWITCH }, () => {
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

  test('the day before: it reaches 911 and colleagues', async () => {
    for (const n of NUMBERS) before911[n] = await emergency(phones[`lobby${OURS}`], n);
    assert.equal(before911['911'].length, 1);
    assert.deepEqual([before911['911'][0].to, before911['911'][0].from, before911['911'][0].asserted], ['911', NUMBER(OURS), `lobby-${OURS}`]);
    const { status, call } = await phones[`lobby${OURS}`].dial('1003');
    assert.equal(status, 200);
    await call.bye();
    await quiet();
  });

  test('the directory switches the login off: the lobby phone is kept for emergency calls, the line is out of service, not gone', async () => {
    await directorySays(false);
    assert.equal(one('SELECT status FROM users WHERE id = ?', dana.id).status, 'disabled');
    assert.equal(statusOf('lobby'), 'emergency_only');
    assert.equal(statusOf('lobby', NEXT), 'active');
    assert.equal(lineOf(OURS, '1002').status, 'disabled');
    assert.ok(one("SELECT 1 FROM dids WHERE e164 = ? AND destination_type = 'extension' AND destination_id = ?", NUMBER(OURS), lineOf(OURS, '1002').id), 'the number was taken away');
    await apply();
  });

  test('it still reaches 911, 933, 988 and 711, saying to the carrier exactly what it said before', async () => {
    for (const n of NUMBERS) assert.deepEqual(await emergency(phones[`lobby${OURS}`], n), before911[n], n);
  });

  test('and nothing else', async () => {
    got = [];
    for (const n of ['1003', '2125550123', '+12125550123', '*97']) {
      const { status } = await phones[`lobby${OURS}`].dial(n);
      assert.ok(status >= 400, `${n}: ${status}`);
    }
    assert.equal(got.length, 0);
    await quiet();
  });

  test('a dispatcher who was cut off rings it back on the line that is out of service', async () => {
    await emergency(phones[`lobby${OURS}`], '911');
    assert.ok((await ringBack(NUMBER(OURS), phones[`lobby${OURS}`])).rang);
  });

  test('the account beside it is as it was', async () => {
    const { status, call } = await phones[`lobby${NEXT}`].dial('1003');
    assert.equal(status, 200);
    await call.bye();
    await quiet();
  });

  test('back from the directory, the login is on; the line waits for an administrator, and 911 is as it was', async () => {
    await directorySays(true);
    assert.equal(one('SELECT status FROM users WHERE id = ?', dana.id).status, 'active');
    await apply();
    assert.deepEqual(await emergency(phones[`lobby${OURS}`], '911'), before911['911']);
  });

  test('and the switch could read every line it was given', () => {
    const wrong = /Malformed input|regular expression|No such label|No closing parenthesis|Error in extension logic|trailing parenthesis|Function .* not registered|syntax error/;
    assert.deepEqual(pbx.log().split('\n').filter((l) => wrong.test(l)), []);
  });
});
