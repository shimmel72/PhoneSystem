import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer } from './helpers/server.js';
import { contactsText, makeBox, phones } from './helpers/watchdog-box.js';
import { isOwnTone, toneFrame, encode, decode } from '../src/lib/phone-audio.js';
import { checkTestCalls, plannedCalls, switchDoors } from '../../scripts/lib/test-calls.mjs';
import { checkPhonesBack, phonesMissing, rememberPhones, updateFinished } from '../../scripts/lib/phones-back.mjs';
import { advance, parseContacts } from '../../scripts/lib/watchdog.mjs';

/**
 * The platform's own test calls: when the watchdog makes one, what it says of
 * it, and what the operator can and cannot choose. The calls themselves are
 * made in test-calls-switch.test.js.
 *
 * Two things matter more than the rest. No call that costs money is made that
 * was not agreed to, and 911 can never be one of them. And nobody is woken by
 * a test that has never worked on their server.
 *
 * And the phones an update lost, by name (scripts/lib/phones-back.mjs).
 */

const SERVER = path.join(import.meta.dirname, '..');
const ROOT = path.join(SERVER, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-calls-unit-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe('its own sound', () => {
  const frames = (make) => Array.from({ length: 100 }, (_, i) => isOwnTone(make(i))).filter(Boolean).length;
  const wave = (hz, loud = 0.2) => (n) => Int16Array.from({ length: 160 }, (_, i) => 32767 * loud * Math.sin((2 * Math.PI * hz * (n * 160 + i)) / 8000));
  test('is known when it comes back, through the codecs an ordinary call goes through', () => {
    for (const codec of ['ulaw', 'alaw']) assert.ok(frames((n) => decode(codec, encode(codec, toneFrame(n)))) >= 25, codec);
  });
  test('and is not ringing, a dial tone, a menu, silence, or a faint reflection of it', () => {
    const add = (...waves) => (n) => Int16Array.from({ length: 160 }, (_, i) => waves.reduce((sum, w) => sum + w(n)[i], 0));
    for (const [what, make] of Object.entries({
      ringing: add(wave(440), wave(480)), 'dial tone': add(wave(350), wave(440)), busy: add(wave(480), wave(620)), 'test tone': wave(1004), silence: () => new Int16Array(160),
      noise: () => Int16Array.from({ length: 160 }, () => (Math.random() - 0.5) * 12_000), faint: wave(554, 0.02),
    })) assert.equal(frames(make), 0, what);
  });
});

/** A switch that has been given the test calls. */
const etc = path.join(dir, 'etc');
const give = ({ inside = 'on', outside = 'off', asked = '' } = {}) => {
  for (const d of ['pjsip.d', 'extensions.d']) fs.mkdirSync(path.join(etc, d), { recursive: true });
  fs.writeFileSync(path.join(etc, 'pjsip.d/portal-probe.conf'), `[portal-probe]\ntype=endpoint\n\n[portal-probe]\ntype=auth\nusername=portal-probe\npassword=${'ab'.repeat(20)}\n\n[portal-probe-remote]\ntype=auth\npassword=${'cd'.repeat(20)}\n`);
  fs.writeFileSync(path.join(etc, 'extensions.d/portal-probe.conf'), `; inside: ${inside}\n; outside: ${outside}\n${asked && `; outside asked: ${asked}\n`}`);
};
const TRANSPORTS = `
Transport:  <TransportId........>  <Type>  <cos>  <tos>  <BindAddress....................>
==========================================================================================

Transport:  transport-tls             tls      0      0  0.0.0.0:5061
Transport:  transport-udp             udp      3     96  0.0.0.0:5060
Transport:  transport-wss             wss      0      0  0.0.0.0:5060

Objects found: 3
`;
const T0 = new Date('2026-12-27T00:30:00Z');
const at = (ms) => new Date(T0.getTime() + ms);

/** The watchdog, a run every five minutes. `answer(number)` is what a call comes to. */
function watch(answer, { channels = () => '', busy = () => '' } = {}) {
  const calls = [];
  let memory = {};
  const w = {
    calls,
    results: [],
    async run(ms, more = {}) {
      const now = at(ms);
      const got = await checkTestCalls({
        run: (_c, [, command]) => ({ stdout: /transports/.test(command) ? TRANSPORTS : /channels/.test(command) ? channels(ms) : ' Endpoint:  portal-probe   Not in use    0 of inf\n' }),
        etc, now, memory, busy: busy(ms),
        place: async (c) => {
          calls.push({ ms, ...c });
          const why = answer(c.number, ms);
          return { ok: !why, why: why || 'fine', tookMs: 1200, answered: !why || /was answered/.test(why) };
        },
        ...more,
      });
      memory = got.memory;
      w.results = Object.fromEntries(got.results.map((r) => [r.id, r]));
      return w.results;
    },
    get memory() { return memory; },
    set memory(m) { memory = m; },
  };
  return w;
}

describe('the watchdog making them', () => {
  test('what to call comes from the switch’s own files; nothing there is nothing said', async () => {
    fs.rmSync(etc, { recursive: true, force: true });
    assert.equal(plannedCalls(etc), null);
    assert.deepEqual(await watch(() => '').run(0), {});
    give({ outside: '2 a day to +12165550100' });
    assert.deepEqual(plannedCalls(etc), { password: 'ab'.repeat(20), inside: true, outside: { perDay: 2, number: '+12165550100', asked: '' } });
    for (const odd of ['2 a day to 911', '9 to +12165550100', '2 a day to +442071234567']) {
      give({ outside: odd });
      assert.equal(plannedCalls(etc).outside, null, odd);
    }
    assert.deepEqual(switchDoors(TRANSPORTS).map((d) => [d.transport, d.host, d.port]), [['udp', '127.0.0.1', 5060]]);
    assert.deepEqual(switchDoors(TRANSPORTS, 'sip.example.com').map((d) => d.transport), ['udp', 'tls'], 'a certificate needs a name');
  });

  test('inside: every quarter of an hour; on the next run after one that failed; never the outside one', async () => {
    give();
    let why = '';
    const w = watch(() => why);
    for (let m = 0; m <= 60; m += 5) await w.run(m * MINUTE);
    assert.deepEqual(w.calls.map((c) => c.ms / MINUTE), [0, 15, 30, 45, 60]);
    assert.deepEqual(new Set(w.calls.map((c) => c.number)), new Set(['1']));
    assert.equal(w.results['test-call'].level, 'ok');
    why = 'the call was answered, and no sound came back';
    await w.run(75 * MINUTE);
    assert.equal(w.results['test-call'].level, 'fail');
    assert.match(w.results['test-call'].detail, /no sound came back/);
    await w.run(80 * MINUTE);
    why = '';
    await w.run(85 * MINUTE);
    assert.equal(w.results['test-call'].level, 'ok');
    assert.deepEqual(w.calls.slice(-3).map((c) => c.ms / MINUTE), [75, 80, 85]);
  });

  test('one that has never worked on this server wakes nobody, for as long as it does not', async () => {
    give();
    const w = watch(() => 'the call was not answered (404 Not Found)');
    let open = {};
    for (let m = 0; m < 26 * 60; m += 5) {
      const results = Object.values(await w.run(m * MINUTE));
      assert.ok(results.every((r) => r.level === 'skip'), JSON.stringify(results));
      const step = advance({ open, results, now: at(m * MINUTE) });
      open = step.open;
      assert.equal(step.notify.fresh.length, 0);
    }
    assert.match(w.results['test-call'].detail, /has not worked on this server yet, so nobody is told/);
  });

  test('outside: as many a day as was chosen, and one that fails is tried once more before anybody is told', async () => {
    give({ inside: 'off', outside: '1 a day to +12165550100' });
    let why = '';
    const w = watch(() => why);
    for (let m = 0; m < 72 * 60; m += 5) await w.run(m * MINUTE);
    assert.deepEqual(w.calls.map((c) => c.number), ['2', '2', '2']);
    why = 'the call was not answered (503 Service Unavailable)';
    await w.run(72 * HOUR);
    assert.equal(w.results['outside-call'].level, 'skip');
    assert.match(w.results['outside-call'].detail, /tried once more before anybody is told/);
    why = '';
    await w.run(72 * HOUR + 5 * MINUTE);
    assert.equal(w.results['outside-call'].level, 'ok', 'a single one lost tells nobody');
    assert.equal(w.calls.length, 5);
  });

  /** Days of it, from `from` hours on: how many calls were made, and how often somebody was told. */
  const days = async (w, from, to) => {
    const before = w.calls.length;
    let told = 0;
    let open = {};
    for (let m = from * 60; m < to * 60; m += 5) {
      const step = advance({ open, results: Object.values(await w.run(m * MINUTE)), now: at(m * MINUTE) });
      open = step.open;
      told += step.notify.fresh.length;
    }
    return { made: w.calls.length - before, told };
  };
  const NO_ANSWER = 'the call was not answered (480 Temporarily Unavailable)';
  const NO_SOUND = 'the call was answered, and no sound came back';

  test('outside: one that has never come back is made once, said, and left until somebody asks for another', async () => {
    for (const why of [NO_ANSWER, NO_SOUND]) {
      const outside = '3 a day to +12165550100';
      give({ inside: 'off', outside, asked: 1 });
      const w = watch(() => why);
      assert.deepEqual(await days(w, 0, 72), { made: 1, told: 1 }, why);
      const said = w.results['outside-call'];
      assert.deepEqual([said.level, said.stopped], ['warn', true]);
      assert.match(said.detail, /may have rung the phones of the business.*until you press Try again/);
      give({ inside: 'off', outside, asked: 2 });
      assert.equal((await days(w, 72, 96)).made, 1, 'asked for once, made once');
    }
  });

  test('outside, where it has worked: stopped at once by one that was answered, and by two that were not', async () => {
    for (const [why, made] of [[NO_SOUND, 1], [NO_ANSWER, 2]]) {
      give({ inside: 'off', outside: '3 a day to +12165550100' });
      let now = '';
      const w = watch(() => now);
      await days(w, 0, 1);
      now = why;
      assert.deepEqual(await days(w, 1, 120), { made, told: 1 }, why);
      assert.deepEqual([w.results['outside-call'].level, w.results['outside-call'].stopped], ['fail', true]);
      assert.match(w.results['outside-call'].detail, /It last worked at .*press Try again/);
      now = '';
      give({ inside: 'off', outside: '3 a day to +12165550100', asked: 5 });
      assert.equal((await days(w, 120, 144)).made, 3, 'and it goes on once one has come back');
      assert.equal(w.results['outside-call'].level, 'ok');
    }
  });

  test('outside: never more than four in a day, however often somebody asks; and one the switch could not take is none', async () => {
    give({ inside: 'off', outside: '1 a day to +12165550100' });
    const w = watch(() => NO_ANSWER);
    for (let i = 1; i <= 9; i++) {
      give({ inside: 'off', outside: '1 a day to +12165550100', asked: i });
      await w.run(i * 5 * MINUTE);
    }
    assert.equal(w.calls.length, 4);
    const early = watch(() => '');
    await early.run(0, { run: () => ({ stdout: '' }) });
    assert.match(early.results['outside-call'].detail, /^not made: the switch has not read/);
    await early.run(5 * MINUTE);
    assert.deepEqual([early.calls.length, early.results['outside-call'].level], [1, 'ok']);
  });

  test('outside: not while somebody is on an emergency call, not with something else broken, not by a look by hand', async () => {
    give({ inside: 'off', outside: '1 a day to +12165550100' });
    for (const [what, set, more] of [
      ['911', { channels: () => 'PJSIP/acme-1-0000001!tenant-1!911!3!Up!Dial!PJSIP/911@telnyx-emergency\n' }, {}],
      ['+1933', { channels: () => 'PJSIP/acme-1-0000001!outbound-tenant-1!+1933!3!Up!Dial!x\n' }, {}],
      ['trunk', { busy: () => 'something else is broken' }, {}],
      ['look', {}, { looking: true }],
    ]) {
      const w = watch(() => '', set);
      await w.run(0, more);
      assert.equal(w.calls.length, 0, what);
      assert.equal(w.results['outside-call'].level, 'skip', what);
    }
    const w = watch(() => '', { channels: () => 'PJSIP/acme-1-0000001!tenant-1!9115550123!3!Up!Dial!x\n' });
    await w.run(0);
    assert.equal(w.calls.length, 1, 'an ordinary call that begins with the same digits is an ordinary call');
  });

  test('another number starts afresh, and keeps the day’s count', async () => {
    give({ inside: 'off', outside: '1 a day to +12165550100' });
    const w = watch(() => '');
    await w.run(0);
    give({ inside: 'off', outside: '1 a day to +12165550101' });
    await w.run(5 * MINUTE);
    assert.equal(w.calls.length, 2);
    assert.equal(w.memory.outside.made, 2);
  });
});

describe('the phones an update lost', () => {
  const file = path.join(dir, 'state', 'phones.json');
  const dbPath = path.join(dir, 'phones.db');
  let there = [];
  const run = () => ({ stdout: there === null ? '' : contactsText(there) });
  const ask = (now, more = {}) => checkPhonesBack({ file, run, contacts: parseContacts, now, ...more });
  before(() => {
    const db = new Database(dbPath);
    db.exec(`CREATE TABLE tenants (id, name); CREATE TABLE extensions (id, number, display_name);
      CREATE TABLE devices (sip_username, label, kind, status, tenant_id, extension_id);
      INSERT INTO tenants VALUES (1, 'Acme'), (2, 'Calm');
      INSERT INTO extensions VALUES (1, '1001', 'Dana Reyes'), (2, '1001', 'Lee');
      INSERT INTO devices VALUES ('acme-1', 'Front desk', 'desk_phone', 'active', 1, 1), ('acme-app', 'Phone', 'mobile', 'active', 1, 1), ('acme-web', 'Browser', 'webrtc', 'active', 1, 1),
        ('acme-test', 'Test', 'test_phone', 'active', 1, 1), ('calm-1', 'Kitchen', 'desk_phone', 'active', 2, 2), ('calm-2', 'Cupboard', 'ata', 'active', 2, NULL), ('calm-off', 'Never on', 'desk_phone', 'active', 2, NULL);`);
    db.close();
  });
  const remember = (now) => rememberPhones({ Database, dbPath, file, run, contacts: parseContacts, now });

  test('desk phones only, of those that are registered; the list is for root', () => {
    there = [...['acme-1', 'acme-app', 'acme-web', 'acme-test', 'calm-1', 'calm-2'].map((aor) => ({ aor })), { aor: 'calm-off', status: 'Unavail' }];
    assert.equal(remember(at(0)), 3);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)).phones.map((p) => p.id), ['acme-1', 'calm-2', 'calm-1']);
  });

  test('ten minutes after it has finished, the ones that did not come back are named by account and phone', () => {
    assert.equal(updateFinished({ file, now: at(4 * MINUTE) }), 3);
    assert.equal(updateFinished({ file, now: at(5 * MINUTE) }), null, 'it finished once');
    there = [{ aor: 'calm-2' }, { aor: 'calm-1', status: 'Unavail' }];
    assert.equal(ask(at(9 * MINUTE)).level, 'skip');
    const r = ask(at(15 * MINUTE));
    assert.equal(r.level, 'warn', 'said, and not what stops the outside check being visited');
    assert.equal(r.title, '2 phones have not come back since the update');
    assert.match(r.detail, /Acme: Front desk, extension 1001 \(Dana Reyes\); Calm: Kitchen, extension 1001 \(Lee\)$/);
    assert.match(r.impact, /911 included/);
    // One is back; and the one that was never lost goes home.
    there = [{ aor: 'acme-1' }];
    assert.match(ask(at(20 * MINUTE)).detail, /Not registered since: Calm: Kitchen/);
    there = [{ aor: 'calm-1' }];
    const all = ask(at(25 * MINUTE));
    assert.equal(all.level, 'ok', all.detail);
    there = [];
    assert.equal(ask(at(3 * HOUR)).level, 'ok', 'gone home since is not lost by the update');
    assert.equal(ask(at(25 * HOUR)), null);
    assert.ok(!fs.existsSync(file));
  });

  test('a look by hand changes nothing; a switch that says nothing is not every phone gone', () => {
    there = [{ aor: 'acme-1' }];
    remember(at(0));
    updateFinished({ file, now: at(0) });
    there = [];
    const before = fs.readFileSync(file, 'utf8');
    assert.equal(phonesMissing({ file, run, contacts: parseContacts, now: at(HOUR), keep: false }).missing.length, 1);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    there = null;
    assert.equal(ask(at(HOUR)).level, 'skip');
    assert.equal(ask(at(HOUR), { asterisk: 'fail' }), null);
    assert.equal(remember(at(2 * HOUR)), null);
    assert.ok(!fs.existsSync(file), 'the last update’s list does not answer for this one');
  });

  test('an update that never finished is not waited for for ever', () => {
    there = [{ aor: 'acme-1' }];
    remember(at(0));
    there = [];
    assert.equal(ask(at(30 * MINUTE)).level, 'skip');
    assert.equal(ask(at(56 * MINUTE)).level, 'warn');
  });

  test('through the scripts: remembered, finished, and told by the watchdog in one email that names them', async () => {
    const box = makeBox(path.join(dir, 'box'));
    await box.startPortal();
    box.settings({});
    box.healthy({ phoneCount: 3 });
    box.scene('asterisk/pjsip-show-contacts', contactsText([...phones(3), { aor: 'acme-1' }, { aor: 'calm-1' }]));
    fs.copyFileSync(dbPath, path.join(box.dir, 'data', 'phonesystem.db'));
    const script = (...args) => execFileSync(process.execPath, [path.join(ROOT, 'scripts/phones-back.mjs'), ...args], {
      env: { PATH: box.bin, HOME: box.dir, PHONESYSTEM_ENV_FILE: box.envFile, PHONESYSTEM_HOST_ROOT: box.root }, encoding: 'utf8',
    });
    assert.match(script('--before'), /^2 desk phones registered now/);
    assert.match(script('--finished'), /In ten minutes the watchdog looks for the 2 desk phones/);
    box.scene('asterisk/pjsip-show-contacts', contactsText([...phones(3), { aor: 'acme-1' }]));
    assert.match(script(), /Not registered now:\n {2}Calm: Kitchen, extension 1001 \(Lee\)\n$/);
    const list = path.join(box.root, 'var/lib/phonesystem/phones-before-update.json');
    const kept = JSON.parse(fs.readFileSync(list));
    fs.writeFileSync(list, JSON.stringify({ ...kept, at: new Date(Date.now() - 20 * MINUTE).toISOString(), finished: new Date(Date.now() - 11 * MINUTE).toISOString() }));
    await box.run();
    assert.deepEqual(box.mail(), []);
    await box.run();
    assert.equal(box.mail().length, 1);
    assert.match(box.mail()[0].replace(/=\r?\n/g, ''), /1 phone has not come back since the update[\s\S]*Calm: Kitchen, extension 1001/);
    await box.stopPortal();
  });
});

describe('choosing them', () => {
  const dbPath = path.join(dir, 'api.db');
  const env = { ...process.env, DB_PATH: dbPath, SECRET_KEY: 'scratch-key', JWT_SECRET: 'f'.repeat(48), DEMO_MODE: 'false', SKIP_WEB_BUILD: '1', ASTERISK_DRIVER: 'mock', MFA_REQUIRED: 'false', AUTO_APPLY: 'off', SIP_REGISTRAR_HOST: 'sip.phones.test',
    AUTH_RATE_LIMIT: '1000', RECORDINGS_DIR: path.join(dir, 'rec'), FAX_DIR: path.join(dir, 'fax'), VOICEMAIL_DIR: path.join(dir, 'vm'), WATCHDOG_STATE_FILE: path.join(dir, 'none.json'), PHONESYSTEM_HOST_ROOT: dir, ASTERISK_ETC: path.join(dir, 'sync') };
  let proc;
  const tokens = {};
  const inDb = (source) => {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', `const { db, migrate } = await import('./src/db/index.js'); const say = (v) => process.stdout.write('@@' + JSON.stringify(v ?? null)); ${source}`], { cwd: SERVER, env, encoding: 'utf8', stdio: 'pipe' });
    return out.includes('@@') ? JSON.parse(out.slice(out.indexOf('@@') + 2)) : null;
  };
  const files = () => {
    execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'sync-asterisk.mjs'), '--no-reload'], { cwd: ROOT, env, stdio: 'pipe' });
    const all = {};
    for (const d of ['', 'pjsip.d', 'extensions.d']) {
      for (const name of fs.readdirSync(path.join(env.ASTERISK_ETC, d))) if (name.endsWith('.conf')) all[path.join(d, name)] = fs.readFileSync(path.join(env.ASTERISK_ETC, d, name), 'utf8').replace(/^;.*\d{4}-\d\d-\d\dT.*$/gm, '');
    }
    return all;
  };
  const api = async (method, body, { token = tokens.ops, at: where = '' } = {}) => {
    const res = await fetch(`${proc.base}/test-calls${where}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  before(async () => {
    fs.mkdirSync(env.ASTERISK_ETC, { recursive: true });
    inDb(`migrate();
      const h = (await import('bcryptjs')).default.hashSync('test-password-1234', 4);
      const { wholesaleDeck } = await import('./src/services/rating.js');
      db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R1','r1')").run();
      const staff = db.prepare('INSERT INTO staff (email,name,password_hash,role,reseller_id) VALUES (?,?,?,?,?)');
      staff.run('ops@x.com','Ops',h,'super_admin',null); staff.run('r1@x.com','R',h,'reseller_admin',1); staff.run('tech@x.com','T',h,'reseller_tech',1);
      db.exec(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,status) VALUES (1,1,'Acme','acme','acme.example','active'),(2,1,'Calm','calm','calm.example','active'),(3,1,'No trunk','none','none.example','active'),(4,1,'Closed','closed','closed.example','cancelled');
        INSERT INTO trunks (owner_type,owner_id,name,provider,host,username,password) VALUES ('tenant',1,'a','telnyx','sip.telnyx.com','u1','p'),('tenant',2,'b','telnyx','sip.telnyx.com','u2','p'),('tenant',4,'c','telnyx','sip.telnyx.com','u4','p');
        INSERT INTO dids (id,reseller_id,tenant_id,e164,status) VALUES (1,1,1,'+12165550100','active'),(2,1,1,'+18005550100','active'),(3,1,1,'+442071234567','active'),(4,1,2,'+12165550104','active'),(5,1,3,'+12165550105','active'),(6,1,4,'+12165550106','active'),(7,1,1,'+12165550107','released'),(8,1,NULL,'+12165550108','active'),(9,1,1,'911','active');\`);
      db.prepare("INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id) VALUES ('admin@acme.example','Ada',?,'customer_admin',1,1)").run(h);
      db.prepare("DELETE FROM rates").run();
      db.prepare("INSERT INTO rates (deck_id, prefix, millicents_per_min, increment_sec) VALUES (?, '1216555010', 6000, 60)").run(wholesaleDeck().id);`);
    proc = await startServer({ cwd: SERVER, env });
    for (const [k, email] of [['ops', 'ops@x.com'], ['r1', 'r1@x.com'], ['tech', 'tech@x.com'], ['admin', 'admin@acme.example']]) {
      const res = await fetch(`${proc.base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: 'test-password-1234' }) });
      tokens[k] = (await res.json()).token;
      assert.ok(tokens[k], email);
    }
  });
  after(() => proc?.stop());

  let quiet;
  test('as it comes: the one inside is on, and nothing any account has is different for it', () => {
    quiet = files();
    assert.match(quiet['extensions.d/portal-probe.conf'], /inside: on\n; outside: off/);
    for (const [name, text] of Object.entries(quiet)) if (!name.includes('portal-probe')) assert.doesNotMatch(text, /portal-?probe/, name);
    assert.doesNotMatch(quiet['extensions.d/portal-probe.conf'], /Dial\(|Goto\(|\b911\b/);
    assert.deepEqual([...quiet['pjsip.d/portal-probe.conf'].matchAll(/^(?:deny|permit)=.*$/gm)].map((m) => m[0]), ['deny=0.0.0.0/0', 'deny=::/0', 'permit=127.0.0.1/32', 'permit=::1/128']);
    assert.doesNotMatch(quiet['pjsip.d/portal-probe.conf'], /type=aor|aors=/, 'it is not a phone to be counted');
  });

  test('the doctor knows them for the platform’s own, and still warns of one somebody added', () => {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'asterisk'), `#!/bin/sh
case "$2" in
  "pjsip show endpoints") printf ' Endpoint:  portal-probe    Not in use    0 of inf\\n Endpoint:  portal-probe-remote    Not in use    0 of inf\\n Endpoint:  by-hand    Not in use    0 of inf\\n' ;;
  "pjsip show endpoint "*) printf ' dtmf_mode : rfc4733\\n' ;;
esac
`, { mode: 0o755 });
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts/asterisk-doctor.mjs')], { env: { ...env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8', timeout: 90_000 });
    const line = r.stdout.split('\n').find((l) => l.includes('DTMF inbound'));
    assert.match(line ?? r.stdout.slice(-2000), /by-hand/);
    assert.doesNotMatch(line, /portal-probe/);
  });

  test('only the platform sees it or changes it', async () => {
    for (const who of ['r1', 'tech', 'admin']) {
      for (const [method, where] of [['GET', ''], ['PUT', ''], ['POST', '/remote-password'], ['POST', '/try-again']]) {
        assert.equal((await api(method, method === 'GET' ? null : { inside: false }, { token: tokens[who], at: where })).status, 403, `${who} ${method}`);
      }
    }
    assert.equal((await api('GET', null, { token: 'x' })).status, 401);
  });

  test('only active, ordinary numbers on accounts whose calls go out are offered, with the price', async () => {
    const { body } = await api('GET');
    assert.deepEqual(body.data.numbers.map((n) => [n.id, n.e164, n.cost_cents]), [[1, '+12165550100', 6], [4, '+12165550104', 6]]);
    assert.equal(body.data.outside.did_id, null);
  });

  test('911 cannot be entered: nothing is typed, and a number is taken only from that list', async () => {
    const ok = { did_id: 1, per_day: 1, agreed_cost_cents: 6 };
    for (const id of [2, 3, 5, 6, 7, 8, 9, 911, 933, 988, 711]) assert.equal((await api('PUT', { outside: { ...ok, did_id: id } })).status, 422, String(id));
    for (const id of ['911', '+12165550100', null, -1]) assert.ok((await api('PUT', { outside: { ...ok, did_id: id } })).status >= 400);
    for (const number of ['911', '+1911']) {
      const r = await api('PUT', { outside: { ...ok, did_id: 911, number, e164: number } });
      assert.equal(r.status, 422);
    }
    assert.deepEqual(files(), quiet);
  });

  test('not without the price that was shown, not more than three a day', async () => {
    assert.equal((await api('PUT', { outside: { did_id: 1, per_day: 1 } })).status, 422);
    const stale = await api('PUT', { outside: { did_id: 1, per_day: 1, agreed_cost_cents: 1 } });
    assert.equal(stale.status, 409);
    assert.match(stale.body.error?.message ?? stale.body.error ?? JSON.stringify(stale.body), /price of the call has changed/);
    assert.equal((await api('PUT', { outside: { did_id: 1, per_day: 4, agreed_cost_cents: 6 } })).status, 422);
    inDb("db.prepare(\"UPDATE rates SET prefix = '44'\").run()");
    assert.equal((await api('PUT', { outside: { did_id: 1, per_day: 1, agreed_cost_cents: 0 } })).status, 422);
    inDb("db.prepare(\"UPDATE rates SET prefix = '1216555010'\").run()");
    assert.deepEqual(files(), quiet);
  });

  test('turned on: one line in front of that number, and not a character anywhere else', async () => {
    const { status, body } = await api('PUT', { outside: { did_id: 1, per_day: 2, agreed_cost_cents: 6 } });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual([body.data.outside.did_id, body.data.outside.per_day, body.data.outside.from], [1, 2, '+12165550100']);
    const on = files();
    for (const name of Object.keys(quiet)) if (!/portal-probe|tenant-1/.test(name)) assert.equal(on[name], quiet[name], name);
    const added = on['extensions.d/tenant-1.conf'].split('\n').filter((l) => /portal-?probe/.test(l));
    assert.equal(added.length, 1);
    assert.equal(on['extensions.d/tenant-1.conf'].replace(`${added[0]}\n`, ''), quiet['extensions.d/tenant-1.conf']);
    assert.deepEqual([...on['extensions.d/portal-probe.conf'].matchAll(/Dial\((.*)\)/g)].map((m) => m[1]), ['PJSIP/+12165550100@trunk-1,20']);
  });

  test('Try again: the file says when, and what was said before is no longer the answer', async () => {
    const asked = () => Number(/^; outside asked: (\d+)$/m.exec(files()['extensions.d/portal-probe.conf'])[1]);
    const first = asked();
    assert.ok(first > 0, 'picking the number asks for one');
    const { status, body } = await api('POST', {}, { at: '/try-again' });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.data.outside.last, null);
    assert.ok(asked() > first);
  });

  test('the number leaves, or its account stops: no more calls, and the page says so', async () => {
    for (const [change, back] of [
      ["UPDATE dids SET tenant_id = NULL WHERE id = 1", "UPDATE dids SET tenant_id = 1 WHERE id = 1"],
      ["UPDATE dids SET status = 'released' WHERE id = 1", "UPDATE dids SET status = 'active' WHERE id = 1"],
      ["UPDATE tenants SET calling_restricted = 1 WHERE id = 1", "UPDATE tenants SET calling_restricted = 0 WHERE id = 1"],
      ["UPDATE trunks SET status = 'disabled' WHERE owner_id = 1", "UPDATE trunks SET status = 'registered' WHERE owner_id = 1"],
    ]) {
      inDb(`db.prepare(${JSON.stringify(change)}).run()`);
      const now = files();
      assert.doesNotMatch(Object.values(now).join('\n'), /portal-probe-back|\/\+12165550100@/, change);
      assert.match(now['extensions.d/portal-probe.conf'], /outside: off/);
      assert.match((await api('GET')).body.data.outside.why, /can no longer be used/);
      inDb(`db.prepare(${JSON.stringify(back)}).run()`);
    }
    assert.equal((await api('PUT', { outside: null })).status, 200);
    assert.deepEqual(files(), quiet);
    assert.equal((await api('POST', {}, { at: '/try-again' })).status, 409);
  });

  test('the other machine: an address, a password only after it, and a new one each time it is set up', async () => {
    assert.equal((await api('POST', {}, { at: '/remote-password' })).status, 409);
    for (const bad of ['probe.example.com', '0.0.0.0', '1.2.3.4/0', '203.0.113.9\npermit=0.0.0.0/0', 'fe80::1%eth0', '::']) {
      assert.equal((await api('PUT', { remote: { addresses: [bad] } })).status, 422, bad);
    }
    const shown = async () => (await api('POST', {}, { at: '/remote-password' })).body.data;
    assert.equal((await api('PUT', { remote: { addresses: ['203.0.113.9'] } })).status, 200);
    const first = await shown();
    const on = files();
    const its = on['pjsip.d/portal-probe.conf'].slice(on['pjsip.d/portal-probe.conf'].indexOf('[portal-probe-remote]'));
    assert.ok(its.includes(`password=${first.password}`));
    assert.match(its, /deny=0\.0\.0\.0\/0\ndeny=::\/0\npermit=203\.0\.113\.9\/32\n/);
    await api('PUT', { remote: { addresses: ['203.0.113.10'] } });
    assert.equal((await shown()).password, first.password, 'the machine moved');
    await api('PUT', { remote: { addresses: [] } });
    assert.deepEqual(files(), quiet);
    await api('PUT', { remote: { addresses: ['203.0.113.9'] } });
    assert.notEqual((await shown()).password, first.password);
    await api('PUT', { remote: { addresses: [] } });
    const log = JSON.stringify(inDb("say(db.prepare(\"SELECT * FROM audit_log WHERE action LIKE 'test_calls%'\").all())"));
    assert.match(log, /test_calls\.changed/);
    assert.match(log, /test_calls\.password_shown/);
    assert.ok(!log.includes(first.password));
  });

  test('all of it off: the switch’s files are emptied, not left', async () => {
    assert.equal((await api('PUT', { inside: false })).status, 200);
    const off = files();
    assert.equal(off['extensions.d/portal-probe.conf'], '; no test calls are switched on\n');
    assert.equal(off['pjsip.d/portal-probe.conf'], '; no test calls are switched on\n');
    await api('PUT', { inside: true });
    assert.deepEqual(files(), quiet);
  });
});
