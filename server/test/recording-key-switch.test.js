import { after, afterEach, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { sameNumbers, slugOf } from './helpers/same-numbers.js';
import { AMI_SECRET, NO_SWITCH, startSwitch, until } from './helpers/real-switch.js';
import { sdp, sipHandset } from './helpers/sip-handset.js';
import { startServer } from './helpers/server.js';

/**
 * The key on a phone that pauses the call recording, pressed on a real switch
 * with a real portal behind it.
 *
 * What is played has to be what happened, because a card number is read out on
 * the strength of it; the file has to be silent in that stretch and nowhere
 * else; only the account's own phones may have the key, whichever end of the
 * call they are, and never the outside party or a phone rung about a 911 call.
 *
 * Every call that leaves goes to a pretend carrier on this machine.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pause-key-'));
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'spool', 'voicemail'), FAX_DIR: path.join(dir, 'fax'),
  JWT_SECRET: 'pause-key-test-secret-0123456789abcdefghijkl', CDR_BACKFILL_FILE: 'off', MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'outbox'), SWITCH_TIMEZONE: '',
  PUSH_PROVIDER: 'simulated', MOBILE_WAKE_SECONDS: '3',
});
for (const name of ['AMI_HOST', 'OUTBOUND_DIAL_FORMAT', 'RECORDING_TOUCH_CODE']) delete process.env[name];

const { db, migrate } = await import('../src/db/index.js');
const render = await import('../src/services/asterisk.js');
const { renderQueuesConf } = await import('../src/services/queue-config.js');
const { pauseCode, pauseCodeProblem } = await import('../src/services/recording.js');
const { setRecordingPaused } = await import('../src/services/recording-key.js');
const { shellEscapes } = await import('../src/lib/config-tripwire.js');

const T = 1;
const OTHER = 11;
const CARRIER = '127.0.0.72';
migrate();
sameNumbers(db, { accounts: [T, OTHER], trunkHost: (t) => (t === T ? CARRIER : '127.0.0.73') });
for (const table of ['business_hours', 'holidays', 'spam_settings', 'call_blocks']) db.prepare(`DELETE FROM ${table}`).run();
db.prepare("UPDATE recording_settings SET mode = 'all', announcement = 0").run();
const pw = bcrypt.hashSync('demo1234', 4);
db.prepare('UPDATE users SET password_hash = ?').run(pw);
db.prepare("INSERT INTO staff (email, name, password_hash, role) VALUES ('owner@example.com', 'Owner', ?, 'super_admin')").run(pw);
const boss = (t = T) => `boss@${slugOf(t)}.example.com`;
const files = () => [render.renderDialplan(T), render.renderDialplan(OTHER), render.renderOutbound(), render.renderFromPstn(), render.renderFeatures(), render.renderPjsipConf(T), render.renderPjsipConf(OTHER)];
const key = (t, code, more = {}) => {
  const row = { pause_allowed: 1, pause_code: code, ...more };
  db.prepare(`UPDATE recording_settings SET ${Object.keys(row).map((k) => `${k} = ?`).join(', ')} WHERE tenant_id = ?`).run(...Object.values(row), t);
};

after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('the key itself', () => {
  test('an account that has not picked one has nothing about it in any file', () => {
    assert.doesNotMatch(files().join('\n'), /recpause|RECPAUSE|recpre-/);
    // Picked, and pausing switched off again.
    key(T, '*7', { pause_allowed: 0 });
    assert.doesNotMatch(files().join('\n'), /recpause|RECPAUSE|recpre-/);
  });

  test('which keys will do, against the others the switch listens for', () => {
    for (const good of ['', '*7', '*55', '*999']) assert.equal(pauseCodeProblem(good), null, good);
    for (const bad of ['7', '#7', '**', '*', '*7777', '*7#', '*0', '*1', '*25', '*3', '*31', '*7\nx']) assert.ok(pauseCodeProblem(bad), bad);
    assert.match(pauseCodeProblem('*7', { on_demand: 'on', on_demand_code: '*77' }), /begin the same/);
    assert.match(pauseCodeProblem('*77', { on_demand: 'on', on_demand_code: '*7' }), /begin the same/);
    assert.equal(pauseCodeProblem('*7', { on_demand: 'off', on_demand_code: '*7' }), null, 'nobody can press the other one');
    // One stored that clashes is no key, rather than one that does the wrong thing.
    assert.equal(pauseCode({ pause_allowed: 1, pause_code: '*7', on_demand: 'on', on_demand_code: '*7' }), '');
    assert.equal(pauseCode({ pause_allowed: 0, pause_code: '*7' }), '');
  });

  test('the last check on the files lets this one line through and nothing like it', () => {
    key(T, '*7');
    key(OTHER, '*9');
    for (const text of files()) assert.deepEqual(shellEscapes(text), []);
    const line = 'recpause1 => *7,self,Gosub(recpause,s,1)';
    assert.ok(render.renderFeatures().includes(`\n${line}\n`));
    assert.equal(render.renderFeatures().match(/^\[applicationmap\]$/gm).length, 1);
    const near = [
      line.replace('self', 'peer'), line.replace('recpause,s,1', 'outbound,s,1'), line.replace('Gosub', 'Goto'), line.replace('*7', '7'),
      line.replace('recpause1', 'recpause'), line.replace('(recpause,s,1)', '(recpause,s,1(x))'), `${line},x`, line.replace('*7', '#'),
    ];
    for (const other of near) assert.equal(shellEscapes(`[applicationmap]\n${other}\n`).length, 1, other);
  });

  test('where one of two recordings cannot be paused, neither is, and nobody is told that one was', async () => {
    const muted = { a: false, b: false };
    let stuck = 'b';
    const driver = {
      recordingsOn: async () => ['a', 'b'].map((id) => ({ uniqueid: id, channel: `PJSIP/${id}`, path: `${id}.wav` })),
      pauseRecordChannel: async ({ uniqueid, paused }) => {
        if (uniqueid === stuck) return { success: false, message: 'No such channel' };
        muted[uniqueid] = paused;
        return { success: true };
      },
    };
    const press = (more) => setRecordingPaused({ driver, tenantId: T, channel: 'PJSIP/a', by: 'x', ...more });
    const rows = () => db.prepare('SELECT * FROM recording_pauses WHERE resumed_at IS NULL ORDER BY id').all();
    assert.equal((await press()).success, false);
    assert.deepEqual([muted, rows()], [{ a: false, b: false }, []]);
    stuck = '';
    // Taken back because the phone had stopped waiting: both of them.
    assert.equal((await press({ inTime: async () => false })).success, false);
    assert.deepEqual([muted, rows()], [{ a: false, b: false }, []]);
    // Two presses together are a pause and then a resume, and not half of each.
    assert.deepEqual((await Promise.all([press(), press()])).map((x) => x.paused), [true, false]);
    assert.deepEqual([muted, rows()], [{ a: false, b: false }, []]);
    // One paused before the calls were joined starts again with the other, not before it.
    key(T, '*7', { pause_resume_minutes: 5 });
    await press({ now: () => 1_000 });
    db.prepare("UPDATE recording_pauses SET resumed_at = 'x' WHERE uniqueid = 'b'").run();
    assert.equal((await press({ now: () => 120_000 })).paused, true);
    assert.deepEqual(rows().map((x) => [x.uniqueid, x.resume_due]), ['a', 'b'].map((id) => [id, new Date(420_000).toISOString()]));
    stuck = 'a';
    assert.equal((await press()).success, false);
    assert.deepEqual([muted, rows().length], [{ a: true, b: true }, 2]);
    db.prepare('DELETE FROM recording_pauses').run();
    key(T, '*7', { pause_resume_minutes: 0 });
  });

  test('no line that takes a call to 911, 933, 988 or 711 changes', () => {
    const emergency = (t) => render.renderDialplan(t).split(/\n(?=exten => |\[)/).filter((b) => /^exten => (\+1?)?(911|9911|933|988|711),|^\[(emergency|e911)/.test(b)).join('\n');
    const withKey = emergency(T);
    assert.match(withKey, /911/);
    db.prepare("UPDATE recording_settings SET pause_code = '' WHERE tenant_id = ?").run(T);
    assert.equal(emergency(T), withKey);
    key(T, '*7');
  });
});

describe('pressed on a real switch', { skip: NO_SWITCH }, () => {
  let pbx;
  let carrier;
  let portal;
  let ami;
  const tokens = {};
  const sets = {};
  const yes = (address = '127.0.0.1') => () => ({ status: 200, reason: 'OK', body: sdp(address) });
  const busy = () => ({ status: 486, reason: 'Busy Here' });
  const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms));
  const phone = async (name, reply = busy, t = T) => {
    const id = `${slugOf(t)}-${name}`;
    const set = (sets[id] ??= { says: reply, ready: pbx.phone({ user: id, password: 'scratch-Secret-1', domain: `${slugOf(t)}.example.com`, reply: (m) => sets[id].says(m) }) });
    set.says = reply;
    return set.ready;
  };
  const startPortal = async () => {
    portal = await startServer({
      cwd: path.join(import.meta.dirname, '..'),
      env: {
        ...process.env, MFA_REQUIRED: 'false', AUTH_RATE_LIMIT: '1000', API_RATE_LIMIT: '100000',
        ASTERISK_DRIVER: 'ami', AMI_HOST: '127.0.0.1', AMI_PORT: String(pbx.amiPort), AMI_USER: 'portal', AMI_PASSWORD: AMI_SECRET,
        SIP_PORT_UDP: String(pbx.port), ASTERISK_ETC: '/nonexistent/asterisk', APPLY_SPOOL: '/dev/null/apply', NUMBER_SWEEP_MINUTES: '0', PUBLIC_BASE_URL: 'https://portal.example.test',
      },
    });
    await until('it to have read what is up', () => /switch state read/.test(portal.output.join('')));
  };
  const api = async (who, where, method = 'GET', body = undefined) => {
    const ask = async (p, m, b, token) => {
      const r = await fetch(portal.base + p, { method: m, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: b && JSON.stringify(b) });
      return { status: r.status, body: await r.json() };
    };
    tokens[who] ??= (await ask('/auth/login', 'POST', { email: who, password: 'demo1234' })).body.token;
    return ask(where, method, body, tokens[who]);
  };
  const calls = async (who = boss()) => (await api(who, '/system/channels')).body.data;
  const clear = async () => {
    pbx.cli('channel request hangup all');
    await until('everything to end', () => /^0 active channels/m.test(pbx.cli('core show channels')));
  };
  const open = () => db.prepare('SELECT * FROM recording_pauses WHERE resumed_at IS NULL AND ended_at IS NULL').all();
  const all = () => db.prepare('SELECT * FROM recording_pauses ORDER BY id').all();
  /** How often each tone has been played since `from`, a length of the log. */
  const tones = (from) => {
    const said = pbx.log().slice(from);
    return ['descending-2tone', 'ascending-2tone', 'beeperr'].map((s) => said.split(`<PJSIP`).filter((l) => l.includes(`Playing '${s}`)).length);
  };
  /** Presses the key and answers with the one tone it brought: paused, resumed or no. */
  const press = async (call, code = '*7') => {
    const from = pbx.log().length;
    const pressing = call.press(code);
    const heard = await until(`a tone for ${code}`, () => {
      const t = tones(from);
      return t.some(Boolean) && ['paused', 'resumed', 'no'][t.findIndex(Boolean)];
    });
    await pressing;
    // Until it has been played: a key pressed over it is not a key.
    await settle(900);
    return heard;
  };
  const audited = () => db.prepare("SELECT * FROM audit_log WHERE action IN ('recording.paused', 'recording.resumed') ORDER BY id").all();
  /** The seconds of the file that have sound in them, true or false for each half second. */
  const loud = (file) => {
    const data = fs.readFileSync(file).subarray(44);
    const out = [];
    for (let i = 0; i + 8000 <= data.length; i += 8000) {
      let peak = 0;
      for (let j = i; j < i + 8000; j += 2) peak = Math.max(peak, Math.abs(data.readInt16LE(j)));
      out.push(peak > 500);
    }
    return out;
  };

  before(async () => {
    key(T, '*7');
    key(OTHER, '*9');
    carrier = await sipHandset({ port: 0, address: CARRIER, reply: yes(CARRIER) });
    db.prepare('UPDATE trunks SET port = ?').run(carrier.port);
    fs.mkdirSync(path.join(dir, 'recordings'), { recursive: true });
    pbx = await startSwitch({
      dir,
      write: (put, { transport }) => {
        const [one, two, out, inn, features, phones, others] = files();
        put('pjsip.conf', [transport, phones, others, render.renderTrunks()].join('\n').replaceAll('transport-wss', 'transport-udp'));
        put('extensions.conf', [one, two, out, inn].join('\n').replaceAll('TrySystem(', 'NoOp('));
        put('features.conf', features);
        put('queues.conf', renderQueuesConf());
        put('voicemail.conf', render.renderVoicemailConf());
        put('res_parking.conf', render.renderParkingConf());
        for (const name of ['cdr.conf', 'cdr_manager.conf', 'confbridge.conf', 'pjsip_notify.conf']) put(name, fs.readFileSync(path.join(import.meta.dirname, '../../deploy/asterisk', name), 'utf8'));
      },
    });
    await startPortal();
    ami = new render.AmiDriver({ host: '127.0.0.1', port: pbx.amiPort, username: 'portal', password: AMI_SECRET, reconnect: false }, {});
    // Ours only asks. The portal is the one that answers phones.
    ami.client.removeAllListeners('event');
    await ami.ready;
  });
  after(async () => {
    ami?.client.close();
    portal?.stop();
    await pbx?.stop();
    carrier?.close();
  });
  afterEach(async () => {
    if (pbx) await clear();
    db.prepare('DELETE FROM recording_pauses').run();
  });

  test('on a call out: silent from one press to the next, shown live, on the recording and in the activity log', async () => {
    const p = await phone('p1002');
    const { status, call } = await p.dial('3105550100');
    assert.equal(status, 200);
    await until('the carrier to have it', () => carrier.taken.length);
    // All the way through, as somebody who does not know would.
    const talking = carrier.taken.at(-1).talk(10);
    await settle(2000);
    assert.equal((await calls()).every((c) => c.recording_paused === null), true, 'never paused');

    const noted = audited().length;
    assert.equal(await press(call), 'paused');
    assert.ok((await calls()).filter((c) => c.tenant_id === T).every((c) => c.recording_paused), 'shown on every leg of the call');
    await settle(2000);
    assert.equal(await press(call), 'resumed');
    assert.ok((await calls()).every((c) => c.recording_paused === false));
    await settle(1500);
    await call.bye();
    await talking;

    const rec = await until('the recording to be filed', () => db.prepare('SELECT * FROM recordings ORDER BY id DESC').get());
    const heard = loud(path.join(dir, 'recordings', rec.path));
    const text = heard.map((l) => (l ? '#' : '.')).join('');
    // Sound, at least two and a half seconds of nothing, and sound again.
    assert.match(text, /^\.{0,2}#{3,5}\.{5,}#{3,5}\.*$/, text);

    const { pauses, ...shown } = (await api(boss(), `/recordings/${rec.id}`)).body.data;
    assert.equal(shown.id, rec.id);
    assert.equal(pauses.length, 1);
    assert.deepEqual([pauses[0].by, pauses[0].resumed_by, pauses[0].resumed], ['line 1002 (phone key)', 'line 1002 (phone key)', true]);
    // Where the silence is in the file, to within a second and a half.
    const quiet = text.lastIndexOf('#.....') / 2 + 0.5;
    assert.ok(Math.abs(pauses[0].from - quiet) <= 1.5, `${pauses[0].from}, and it is quiet from ${quiet}: ${text}`);
    assert.ok(Math.abs(pauses[0].to - (text.search(/\.{5,}#/) + /\.{5,}/.exec(text)[0].length) / 2) <= 1.5, `${pauses[0].to}: ${text}`);

    const log = audited().slice(noted);
    assert.deepEqual(log.map((a) => [a.action, a.actor_email, a.tenant_id]), ['recording.paused', 'recording.resumed'].map((a) => [a, `person1002@${slugOf(T)}.example.com`, T]));
    assert.match(log[0].detail, /phone key/);
    assert.equal((await api(boss(OTHER), `/recordings/${rec.id}`)).status, 404);
  });

  test('on a call that came in, by the phone that answered; and the outside party has no key', async () => {
    const p = await phone('p1001', yes());
    await phone('app', () => ({ status: 180, reason: 'Ringing' }));
    const outside = await pbx.sip({ address: CARRIER, user: '+13105550100' });
    const { status, call } = await outside.dial('+12125551001');
    assert.equal(status, 200);
    await settle();
    await call.press('*7');
    await settle(800);
    assert.deepEqual(all(), [], 'nothing for the caller');
    // Record, pressed on either end of a call that is being recorded: one recording of it, not two.
    const ends = (await calls()).filter((c) => c.tenant_id === T);
    assert.equal(ends.length, 2);
    for (const c of ends) {
      const again = await api(boss(), `/system/channels/${c.uniqueid}/record`, 'POST');
      assert.deepEqual([again.status, again.body.error], [409, 'This call is already being recorded'], c.channel);
    }
    assert.equal(await press(p.taken.at(-1)), 'paused');
    assert.equal(open()[0].paused_by, 'line 1001 (phone key)');
    // Hung up while it is paused: it is over, and says so.
    await call.bye();
    await until('the pause to be closed', () => open().length === 0 && all()[0].ended_at);
  });

  test('by the phone app beside a desk phone, which the switch reaches in a roundabout way', async () => {
    await phone('p1001', () => ({ status: 180, reason: 'Ringing' }));
    const app = await phone('app', yes());
    const { status } = await (await pbx.sip({ address: CARRIER, user: '+13105550101' })).dial('+12125551001');
    assert.equal(status, 200);
    await settle();
    assert.match(pbx.cli('core show channels concise'), /Local\/\d+@/, 'the pair of channels in between');
    assert.equal(await press(app.taken.at(-1)), 'paused');
    assert.equal(await press(app.taken.at(-1)), 'resumed');
  });

  test('by an agent on a call from a queue', async () => {
    const p = await phone('p1002', yes());
    await phone('p1001');
    await phone('app');
    const { status } = await (await pbx.sip({ address: CARRIER, user: '+13105550102' })).dial('+12125551001');
    void status; // 1001 is engaged: the mailbox. The queue is asked for by a phone.
    await clear();
    const caller = await phone('p1003');
    const { call } = await caller.dial('710');
    await until('the agent to have it', () => p.taken.length);
    await until('it to be recorded', async () => {
      const leg = (await calls()).find((c) => c.channel.includes('p1002'));
      return leg && (await ami.recordingsOn({ channel: leg.channel, uniqueid: leg.uniqueid })).length;
    });
    await settle(600);
    assert.equal(await press(p.taken.at(-1)), 'paused');
    assert.equal(await press(call), 'resumed', 'the caller here is one of our phones as well, and it is the same recording');
  });

  test('after an attended transfer, by whoever has the call now', async () => {
    const first = await phone('p1001', yes());
    await phone('app', () => ({ status: 180, reason: 'Ringing' }));
    const second = await phone('p1003', yes());
    const { status, call: outside } = await (await pbx.sip({ address: CARRIER, user: '+13105550103' })).dial('+12125551001');
    assert.equal(status, 200);
    await settle();
    const kept = first.taken.at(-1);
    const { call: consult } = await first.dial('1003');
    await settle();
    assert.equal(await kept.join(consult), 202);
    await until('the first phone to be out of it', async () => !(await calls()).some((c) => c.channel.includes('p1001')));
    await settle();
    assert.equal(await press(second.taken.at(-1)), 'paused');
    assert.equal(all().length, 1);
    await outside.press('*7');
    await settle(800);
    assert.equal(open().length, 1, 'and the outside party still has none');
  });

  test('two recorded calls joined by a transfer: both files are silent', async () => {
    const had = new Set(db.prepare('SELECT path FROM recordings').all().map((x) => x.path));
    // A file is named after the moment its call started. On a busy machine the
    // last test's recording can be filed after `had` is read, so only calls
    // that started once this test had begun are this test's.
    const since = new Date().toISOString().slice(0, 19).replace(/:/g, '-');
    const ours = (rec) => path.basename(rec.path).slice(0, 19) >= since;
    const first = await phone('p1001', yes());
    await phone('app', () => ({ status: 180, reason: 'Ringing' }));
    const third = await phone('p1003');
    const { status, call: outside } = await (await pbx.sip({ address: CARRIER, user: '+13105550104' })).dial('+12125551001');
    assert.equal(status, 200);
    await settle();
    const kept = first.taken.at(-1);
    const { call } = await third.dial('1001');
    await settle();
    // Paused before the two are one: that is one of the recordings, and not the other.
    assert.equal(await press(kept), 'paused');
    assert.equal(await first.taken.at(-1).join(kept), 202);
    await until('the first phone to be out of it', async () => !(await calls()).some((c) => c.channel.includes('p1001')));
    const talking = outside.talk(9);
    assert.ok((await calls()).every((c) => c.recording_paused === false), 'one of the two is recording, so the page does not say paused');
    await settle(1800);
    assert.equal(await press(call), 'paused', 'a press is a pause for as long as anything records');
    assert.equal(open().length, 2);
    assert.ok((await calls()).every((c) => c.recording_paused));
    await settle(1500);
    assert.equal(await press(call), 'resumed');
    assert.equal(open().length, 0);
    await settle(1200);
    await call.bye();
    await talking;
    const filed = () => db.prepare('SELECT * FROM recordings').all().filter((x) => !had.has(x.path) && ours(x));
    await until('both to be filed', () => filed().length >= 2);
    await settle(800);
    const files = filed();
    assert.deepEqual(files.map((rec) => rec.status), ['stored', 'stored'], files.map((rec) => rec.path).join(' '));
    for (const rec of files) {
      const text = loud(path.join(dir, 'recordings', rec.path)).map((l) => (l ? '#' : '.')).join('');
      assert.match(text, /\.{4,}#{1,10}\.*$/, `${rec.path}: ${text}`);
      assert.equal((await api(boss(), `/recordings/${rec.id}`)).body.data.pauses.length, 1, rec.path);
    }
    assert.match(files.map((rec) => loud(path.join(dir, 'recordings', rec.path)).map((l) => (l ? '#' : '.')).join('')).join(' '), /#{3,}\.{4,}#/, 'and the one not paused before had sound until the press');
  });

  test('a caller passed on while it is paused stays paused, in the new recording as well', async () => {
    const first = await phone('p1001', yes());
    await phone('app', () => ({ status: 180, reason: 'Ringing' }));
    const second = await phone('p1003', yes());
    const { call: outside } = await (await pbx.sip({ address: CARRIER, user: '+13105550105' })).dial('+12125551001');
    await settle();
    assert.equal(await press(first.taken.at(-1)), 'paused');
    const had = second.taken.length;
    assert.equal(await first.taken.at(-1).transfer('1003'), 202);
    await until('the other phone to have it', () => second.taken.length > had);
    await until('the new recording to be paused too', () => open().length === 2);
    const talking = outside.talk(4);
    assert.ok((await calls()).filter((c) => !c.channel.includes('p1001')).every((c) => c.recording_paused));
    await settle(1800);
    assert.equal(await press(second.taken.at(-1)), 'resumed');
    assert.equal(open().length, 0);
    await settle(1200);
    await outside.bye();
    await talking;
    const rec = await until('it to be filed', () => db.prepare('SELECT * FROM recordings WHERE path = ?').get(all().at(-1).path));
    const text = loud(path.join(dir, 'recordings', rec.path)).map((l) => (l ? '#' : '.')).join('');
    assert.match(text, /^\.{2,}#+\.*$/, text);
  });

  test('pressed slowly, one key after the other', async () => {
    const p = await phone('p1002');
    const { call } = await p.dial('3105550100');
    await settle();
    const from = pbx.log().length;
    await call.press('*7', 1400);
    await until('the tone', () => tones(from)[0]);
    assert.equal(open().length, 1);
  });

  test('the button and the key are one thing, and stay so across a restart of the portal', async () => {
    const p = await phone('p1002');
    const { call } = await p.dial('3105550100');
    await settle();
    const leg = (await calls()).find((c) => c.channel.includes('p1002')) ?? (await calls())[0];
    const said = await api(boss(), `/system/channels/${leg.uniqueid}/record/pause`, 'POST');
    assert.deepEqual([said.status, Object.keys(said.body.data).sort()], [200, ['paused', 'success']]);
    assert.equal((await api(boss(OTHER), `/system/channels/${leg.uniqueid}/record/resume`, 'POST')).status, 404);
    portal.stop();
    // Nobody there to do it: the phone is told so, and it is still paused.
    assert.equal(await press(call), 'no');
    await startPortal();
    assert.equal((await calls()).find((c) => c.uniqueid === leg.uniqueid).recording_paused, true);
    assert.equal(open()[0].paused_by, boss());
    assert.equal(await press(call), 'resumed');
    assert.equal(open().length, 0);
  });

  test('a call that ends while the portal is away is not left paused', async () => {
    const p = await phone('p1002');
    const { call } = await p.dial('3105550100');
    await settle();
    assert.equal(await press(call), 'paused');
    portal.stop();
    await call.bye();
    await startPortal();
    await until('it to be closed', () => open().length === 0);
    assert.equal(all()[0].end_unheard, 1);
  });

  test('a recording nobody is making is never said to be paused, one stopped a moment ago included', async () => {
    db.prepare("UPDATE recording_settings SET mode = 'off' WHERE tenant_id = ?").run(T);
    pbx.put('extensions.conf', files().slice(0, 4).join('\n').replaceAll('TrySystem(', 'NoOp('));
    pbx.cli('dialplan reload');
    try {
      const p = await phone('p1002');
      const { call } = await p.dial('3105550100');
      await settle();
      assert.equal(await press(call), 'no');
      const leg = (await calls()).find((c) => /p1002/.test(c.channel)) ?? (await calls())[0];
      const act = async (what) => (await api(boss(), `/system/channels/${leg.uniqueid}/${what}`, 'POST')).status;
      assert.equal(await act('record'), 200);
      assert.equal(await press(call), 'paused');
      assert.equal(await act('record/stop'), 200);
      await until('the pause to be over', () => open().length === 0);
      assert.equal(await press(call), 'no');
      assert.equal(await act('record'), 200, 'and it can be recorded again');
      assert.equal(await press(call), 'paused');
      assert.equal(await press(call), 'resumed');
      await call.bye();
      await until('it to be filed', () => db.prepare("SELECT 1 FROM recordings WHERE trigger_type = 'on_demand' AND status = 'stored'").get());
    } finally {
      db.prepare("UPDATE recording_settings SET mode = 'all' WHERE tenant_id = ?").run(T);
      pbx.put('extensions.conf', files().slice(0, 4).join('\n').replaceAll('TrySystem(', 'NoOp('));
      pbx.cli('dialplan reload');
    }
  });

  test('starts again by itself where the account asked for that', async () => {
    key(T, '*7', { pause_resume_minutes: 1 });
    try {
      const p = await phone('p1002');
      const { call } = await p.dial('3105550100');
      await settle();
      assert.equal(await press(call), 'paused');
      const row = open()[0];
      assert.equal(Math.round((Date.parse(row.resume_due) - Date.parse(row.paused_at)) / 1000), 60);
      db.prepare('UPDATE recording_pauses SET resume_due = paused_at').run();
      await until('it to be recording again', () => open().length === 0, 25_000);
      assert.equal(all()[0].resumed_by, 'by itself');
      // And a press now pauses, rather than starting what is started.
      assert.equal(await press(call), 'paused');
    } finally {
      key(T, '*7', { pause_resume_minutes: 0 });
    }
  });

  test("another account's phones have their own key and not this one", async () => {
    const p = await phone('p1002', busy, OTHER);
    await phone('p1003', yes(), OTHER);
    const { status, call } = await p.dial('1003');
    assert.equal(status, 200);
    await settle();
    await call.press('*7');
    await settle(800);
    assert.deepEqual(all(), []);
    assert.equal(await press(call, '*9'), 'paused');
    assert.equal(all()[0].tenant_id, OTHER);
    assert.ok((await calls()).every((c) => c.tenant_id !== OTHER), 'and nothing of it is on the first account’s page');
  });

  test('nobody on a 911 call has the key, nor the phone rung to say so', async () => {
    const desk = await phone('desk');
    const guard = await phone('p1002', yes());
    const rung = guard.rung.length;
    const { status, call } = await desk.dial('911');
    assert.equal(status, 200);
    await until('the alert to be answered', () => guard.rung.length > rung);
    await settle();
    const has = async (channel) => (await ami.client.action({ Action: 'Getvar', Channel: channel, Variable: 'DYNAMIC_FEATURES' })).Value ?? '';
    const channels = (await ami.client.action({ Action: 'CoreShowChannels' })).rows.map((r) => r.Channel).filter(Boolean);
    assert.ok(channels.some((c) => c.includes('desk')) && channels.some((c) => c.includes('p1002')) && channels.some((c) => c.includes('trunk')), channels.join(' '));
    for (const c of channels) assert.equal(await has(c), '', c);
    await call.press('*7');
    await guard.taken.at(-1).press('*7');
    await settle(800);
    assert.deepEqual(all(), []);
  });
});
