import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { sameNumbers, slugOf } from './helpers/same-numbers.js';
import { AMI_SECRET, NO_SWITCH, startSwitch, until } from './helpers/real-switch.js';
import { makeCertificate } from './helpers/certificates.js';
import { sdp } from './helpers/sip-handset.js';

/**
 * The platform's own test calls, made: on a real switch, and out through a
 * second real switch that stands in for the carrier and sends the call back
 * in, as a carrier does when it has the number itself.
 *
 * What has to hold is not only that they work. The outside one comes in on a
 * customer's number, and must not ring them, be on their call history, or be
 * missed by anybody else who rings that number at the same moment. And what is
 * signed in as the test phone must not be able to call anything else at all.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-calls-'));
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'spool', 'voicemail'),
  CDR_BACKFILL_FILE: 'off', MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'outbox'), AUTO_APPLY: 'off', SWITCH_TIMEZONE: '', ASTERISK_ETC: path.join(dir, 'pbx', 'etc'),
  ASTERISK_SOUNDS_DIR: path.join(dir, 'no-sounds'),
});
for (const name of ['AMI_HOST', 'OUTBOUND_DIAL_FORMAT', 'SIP_REGISTRAR_HOST']) delete process.env[name];

const { db, migrate } = await import('../src/db/index.js');
const render = await import('../src/services/asterisk.js');
const { setPlatformSetting } = await import('../src/lib/platform-settings.js');
const { PROBE, REMOTE, outsideNumbers, probePassword, renderProbeDialplan, renderProbePjsip } = await import('../src/services/test-calls.js');
const { probeCall } = await import('../src/services/probe-call.js');
const { checkTestCalls, plannedCalls, switchDoors } = await import('../../scripts/lib/test-calls.mjs');

const [OURS, NEXT] = [1, 11];
const ACCOUNTS = [OURS, NEXT];
const CARRIER = '127.0.0.2';
migrate();
sameNumbers(db, { accounts: ACCOUNTS, trunkHost: (t) => (t === OURS ? CARRIER : '127.0.0.3') });
for (const table of ['business_hours', 'holidays', 'schedule_hours', 'schedule_holidays', 'recording_settings', 'call_blocks', 'spam_settings', 'dids']) db.prepare(`DELETE FROM ${table}`).run();
const lines = Object.fromEntries(ACCOUNTS.map((t) => [t, db.prepare("SELECT id FROM extensions WHERE tenant_id = ? AND number = '1003'").get(t).id]));
const did = (t, e164) => Number(db.prepare("INSERT INTO dids (reseller_id, tenant_id, e164, destination_type, destination_id) VALUES (1, ?, ?, 'extension', ?)").run(t, e164, lines[t]).lastInsertRowid);
const TESTED = '+12125561001';
const tested = did(OURS, TESTED);
did(OURS, '+12125561002');
did(NEXT, '+12125561003');

after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('test calls on a real switch', { skip: NO_SWITCH }, () => {
  let pbx;
  let carrier;
  let portal;
  let phone;
  const rang = [];
  const run = (_c, [, command]) => ({ stdout: pbx.cli(command), stderr: '', status: 0 });
  const check = (memory, more = {}) => checkTestCalls({ run, etc: pbx.etc, memory, ...more });
  const write = (put) => {
    put('extensions.conf', [...ACCOUNTS.map((t) => render.renderDialplan(t)), render.renderOutbound(), render.renderFromPstn()].join('\n').replaceAll('TrySystem(', 'NoOp(') + '\n#include "extensions.d/*.conf"\n');
    put('extensions.d/portal-probe.conf', renderProbeDialplan());
    put('pjsip.d/portal-probe.conf', renderProbePjsip());
  };
  const apply = () => {
    write(pbx.put);
    pbx.cli('module reload res_pjsip.so');
    pbx.cli('dialplan reload');
  };
  const records = () => db.prepare('SELECT COUNT(DISTINCT uniqueid) n FROM cdrs').get().n;
  /** Somebody on a mobile rings a number: from the carrier's side. */
  const ringIn = (number, from) => carrier.cli(`channel originate Local/${number}@mobile-${from} application Wait 3`);
  const quiet = () => until('the calls to end', () => !pbx.cli('core show channels concise').trim());

  const certs = path.join(dir, 'certs');
  makeCertificate(certs, { names: ['localhost'] });

  before(async () => {
    carrier = await startSwitch({
      dir: path.join(dir, 'carrier'),
      write: (put, { port }) => {
        put('pjsip.conf', `[transport-udp]\ntype=transport\nprotocol=udp\nbind=${CARRIER}:${port}\n[pbx]\ntype=endpoint\ncontext=fromcustomer\ndisallow=all\nallow=ulaw\naors=pbx\ndirect_media=no\n[pbx]\ntype=identify\nendpoint=pbx\nmatch=127.0.0.1\n[pbx]\ntype=aor\ncontact=sip:127.0.0.1:9\n`);
        put('extensions.conf', ['[fromcustomer]', 'exten => _+1NXXNXXXXXX,1,NoOp(carrier takes ${EXTEN} from ${CALLERID(num)})', ' same => n,Dial(PJSIP/${EXTEN}@pbx,20)', ' same => n,Hangup(${HANGUPCAUSE})',
          '[mobile-13035550100]', 'exten => _+X.,1,Set(CALLERID(num)=+13035550100)', ' same => n,Dial(PJSIP/${EXTEN}@pbx,3)',
          '[mobile-12125561002]', 'exten => _+X.,1,Set(CALLERID(num)=+12125561002)', ' same => n,Dial(PJSIP/${EXTEN}@pbx,3)', ''].join('\n'));
      },
    });
    db.prepare('UPDATE trunks SET port = ?').run(carrier.port);
    pbx = await startSwitch({
      dir: path.join(dir, 'pbx'),
      write: (put, { transport }) => {
        put('pjsip.conf', [transport, `[transport-tls]\ntype=transport\nprotocol=tls\nbind=127.0.0.1:0\ncert_file=${certs}/fullchain.pem\npriv_key_file=${certs}/privkey.pem\nmethod=tlsv1_2\n`, ...ACCOUNTS.map((t) => render.renderPjsipConf(t)), render.renderTrunks(), '#include "pjsip.d/*.conf"', ''].join('\n').replaceAll('transport-wss', 'transport-udp'));
        write(put);
        put('voicemail.conf', render.renderVoicemailConf());
        for (const name of ['cdr.conf', 'cdr_manager.conf']) put(name, fs.readFileSync(path.join(import.meta.dirname, '../../deploy/asterisk', name), 'utf8'));
      },
    });
    carrier.put('pjsip.conf', fs.readFileSync(path.join(carrier.etc, 'pjsip.conf'), 'utf8').replace('127.0.0.1:9', `127.0.0.1:${pbx.port}`));
    carrier.cli('module reload res_pjsip.so');
    portal = new render.AmiDriver({ host: '127.0.0.1', port: pbx.amiPort, username: 'portal', password: AMI_SECRET });
    await portal.ready;
    phone = await pbx.phone({ user: `${slugOf(OURS)}-p1003`, password: 'scratch-Secret-1', domain: `${slugOf(OURS)}.example.com`, reply: (m) => { rang.push(m.uri); return { status: 200, reason: 'OK', body: sdp('127.0.0.1') }; } });
  });
  after(async () => {
    portal?.client.close();
    await pbx?.stop();
    await carrier?.stop();
  });

  test('the one inside: answered, its own sound heard, and nothing kept of it', async () => {
    const seen = [];
    const watching = setInterval(() => seen.push(...[...portal.live.values()].map((c) => c.channel)), 5);
    const { results, memory } = await check({});
    clearInterval(watching);
    assert.deepEqual(results.map((r) => [r.id, r.level]), [['test-call', 'ok']], results[0].detail);
    assert.match(results[0].detail, /just now, was answered and its own sound came back/);
    await quiet();
    assert.deepEqual(seen, [], 'it is on nobody’s list of calls');
    assert.equal(records(), 0);
    // Not again until a quarter of an hour has gone by.
    const before = pbx.log().length;
    assert.equal((await check(memory)).results[0].level, 'ok');
    assert.doesNotMatch(pbx.log().slice(before), /Echo/);
  });

  test('what signs in as the test phone can call the echo, and nothing else on the switch or off it', async () => {
    const before = pbx.log().length;
    const { password } = plannedCalls(pbx.etc);
    const to = { host: '127.0.0.1', port: pbx.port, transport: 'udp', media: '127.0.0.1' };
    for (const number of ['911', '933', '988', '711', '1003', '1001', '*97', '2']) {
      const made = await probeCall({ user: PROBE, password, to, number, ringMs: 3000, hearMs: 500 });
      assert.equal(made.answered, false, number);
      assert.match(made.why, /404/, number);
    }
    assert.equal((await probeCall({ user: PROBE, password: 'f'.repeat(40), to, ringMs: 3000 })).ok, false);
    assert.equal((await probeCall({ user: REMOTE, password: probePassword(REMOTE), to, ringMs: 3000 })).ok, false, 'the other machine’s account is not there until it is set up');
    assert.doesNotMatch(pbx.log().slice(before), /Executing.*Dial\(/);
    assert.equal(rang.length, 0);
  });

  test('from any address but the switch’s own it is refused', async () => {
    const { password } = plannedCalls(pbx.etc);
    const stranger = await pbx.sip({ address: '127.0.0.77', user: PROBE, password, domain: '127.0.0.1' });
    const got = await stranger.dial('1');
    assert.notEqual(got?.status ?? got, 200);
    assert.match(pbx.log(), /not match ACL|failed for '127\.0\.0\.77|ACL/);
  });

  test('the switch says where it can be called', () => {
    assert.deepEqual(switchDoors(pbx.cli('pjsip show transports')).slice(0, 1), [{ transport: 'udp', port: pbx.port, host: '127.0.0.1' }]);
  });

  test('the one outside: out by the carrier, back in on the number, to the echo and not to the business', async () => {
    assert.deepEqual(outsideNumbers().map((d) => d.e164), ['+12125561001', '+12125561002', '+12125561003']);
    setPlatformSetting('probe_outside_did', tested);
    setPlatformSetting('probe_outside_per_day', '1');
    apply();
    const { results, memory } = await check({ inside: { at: new Date().toISOString(), okAt: 'x' } });
    const outside = results.find((r) => r.id === 'outside-call');
    assert.equal(outside.level, 'ok', outside.detail);
    assert.match(carrier.log(), /carrier takes \+12125561001 from \+12125561002/);
    assert.equal(memory.outside.made, 1);
    await quiet();
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(rang.length, 0, 'nobody’s phone rang');
    assert.equal(records(), 0, 'no record of it, on the account’s history or anywhere');
  });

  test('anybody else who rings that number reaches the business as before, that caller ID included', async () => {
    for (const from of ['13035550100', '12125561002']) {
      const before = rang.length;
      ringIn(TESTED, from);
      await until(`the phone to ring for ${from}`, () => rang.length > before);
      await quiet();
    }
    await until('both calls to be filed', () => records() === 2);
    // And while a test is out.
    const before = rang.length;
    const test2 = check({ inside: { at: new Date().toISOString() }, outside: {} });
    ringIn(TESTED, '13035550100');
    const { results } = await test2;
    assert.equal(results.at(-1).level, 'ok', results.at(-1).detail);
    await until('the phone to ring', () => rang.length > before);
    await quiet();
    await until('that call to be filed, and not the test', () => records() === 3);
  });

  test('never more than four a day, whatever asks', async () => {
    const { password } = plannedCalls(pbx.etc);
    const to = { host: '127.0.0.1', port: pbx.port, transport: 'udp', media: '127.0.0.1' };
    const dialled = () => carrier.log().match(/carrier takes \+12125561001 from/g).length;
    assert.equal(dialled(), 2);
    for (let i = 0; i < 4; i++) {
      await probeCall({ user: PROBE, password, to, number: '2', ringMs: 8000 });
      await quiet();
    }
    assert.equal(dialled(), 4);
    // The switch’s own count is what stops it. Yesterday’s does not.
    pbx.cli('database put portal-probe outside 20200101-4');
    assert.equal((await probeCall({ user: PROBE, password, to, number: '2', ringMs: 8000 })).ok, true);
    assert.equal(dialled(), 5);
  });

  test('a carrier that changes the caller ID: their phone rings once, and that is the end of it until somebody asks', async () => {
    const plan = fs.readFileSync(path.join(carrier.etc, 'extensions.conf'), 'utf8');
    const say = (text) => { carrier.put('extensions.conf', text); carrier.cli('dialplan reload'); };
    say(plan.replace(' same => n,Dial(PJSIP/${EXTEN}@pbx,20)', ' same => n,Set(CALLERID(num)=+18005550199)\n same => n,Dial(PJSIP/${EXTEN}@pbx,20)'));
    try {
      const before = rang.length;
      const HOUR = 3_600_000;
      let memory = { outside: { number: TESTED } };
      let results = [];
      for (let h = 0; h < 72; h++) {
        const now = new Date(Date.now() + h * HOUR);
        ({ results, memory } = await check({ ...memory, inside: { at: now.toISOString() } }, { now }));
        if (!h) await quiet();
      }
      assert.equal(rang.length - before, 1);
      const said = results.find((r) => r.id === 'outside-call');
      assert.deepEqual([said.level, said.stopped], ['warn', true], said.detail);
      assert.match(said.detail, /may have rung/);
    } finally {
      say(plan);
      pbx.cli('database deltree portal-probe');
    }
  });

  test('from another machine: its own account, only from its address, and only the echo', async () => {
    setPlatformSetting('probe_remote_from', '127.0.0.1');
    setPlatformSetting('probe_remote_word', 'abc');
    apply();
    const script = path.join(import.meta.dirname, '../../scripts/outside-probe.mjs');
    const go = (password, more = {}) => new Promise((resolve) => {
      const child = spawn(process.execPath, [script], { env: { PATH: '/nonexistent', PROBE_SERVER: '127.0.0.1', PROBE_PORT: String(pbx.port), PROBE_TRANSPORT: 'udp', PROBE_PASSWORD: password, ...more }, cwd: '/' });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      child.on('exit', (code) => resolve({ code, out }));
    });
    const good = await go(probePassword(REMOTE));
    assert.equal(good.code, 0, good.out);
    assert.match(good.out, /its sound came back/);
    // As phones are set up: encrypted, and the certificate has to be good for the name.
    const tls = switchDoors(pbx.cli('pjsip show transports'), 'localhost').find((d) => d.transport === 'tls');
    const secure = { PROBE_SERVER: 'localhost', PROBE_TRANSPORT: 'tls', PROBE_PORT: String(tls.port) };
    const encrypted = await go(probePassword(REMOTE), { ...secure, NODE_EXTRA_CA_CERTS: path.join(certs, 'fullchain.pem') });
    assert.equal(encrypted.code, 0, encrypted.out);
    const unknown = await go(probePassword(REMOTE), secure);
    assert.equal(unknown.code, 1);
    assert.match(unknown.out, /certificate/i);
    const bad = await go('0'.repeat(40));
    assert.equal(bad.code, 1, bad.out);
    assert.ok(!bad.out.includes('0'.repeat(40)));
    const made = await probeCall({ user: REMOTE, password: probePassword(REMOTE), to: { host: '127.0.0.1', port: pbx.port, transport: 'udp' }, number: '2', ringMs: 3000 });
    assert.match(made.why, /404/, 'it has no way out');
    setPlatformSetting('probe_remote_word', 'def');
    apply();
    assert.equal((await go(good && (await import('node:crypto')).createHmac('sha256', 'x').digest('hex').slice(0, 40))).code, 1);
    assert.equal((await go(probePassword(REMOTE))).code, 0);
  });

  test('a call that is answered with no sound is found out, tried again, and then said', async () => {
    // What a firewall in front of the sound does.
    pbx.put('extensions.d/portal-probe.conf', fs.readFileSync(path.join(pbx.etc, 'extensions.d/portal-probe.conf'), 'utf8').replaceAll('Echo()', 'Wait(8)'));
    pbx.cli('dialplan reload');
    const never = await check({});
    assert.equal(never.results[0].level, 'skip');
    assert.match(never.results[0].detail, /has not worked on this server yet, so nobody is told: the call was answered, and no sound came back/);
    const at = new Date(Date.now() - 20 * 60_000).toISOString();
    const once = await check({ inside: { at, okAt: at }, outside: { number: TESTED, okAt: at, at } });
    assert.equal(once.results[0].level, 'fail');
    assert.match(once.results[0].detail, /no sound came back/);
    // Something that answers and talks is no pass either.
    pbx.put('extensions.d/portal-probe.conf', fs.readFileSync(path.join(pbx.etc, 'extensions.d/portal-probe.conf'), 'utf8').replaceAll('Wait(8)', 'Milliwatt()'));
    pbx.cli('dialplan reload');
    const other = await check({ inside: { at, okAt: at }, outside: { number: TESTED, at: new Date().toISOString() } });
    assert.match(other.results[0].detail, /was not the sound it sent/);
  });

  test('switched off, the line in front of the number is gone and so are the accounts', () => {
    for (const key of ['probe_outside_did', 'probe_remote_from']) setPlatformSetting(key, '');
    assert.doesNotMatch(render.renderDialplan(OURS), /portal-?probe/);
    setPlatformSetting('probe_inside', 'off');
    assert.equal(renderProbeDialplan(), '');
    assert.equal(renderProbePjsip(), '');
    pbx.put('pjsip.d/portal-probe.conf', renderProbePjsip());
    assert.equal(plannedCalls(pbx.etc), null);
    assert.ok(phone);
  });
});
