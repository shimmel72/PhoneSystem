import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { demoPortal, SUPER, ADMIN } from './helpers/demo.js';

/**
 * A call trace asked for in the portal: the button, the request folder, the
 * program that runs as root, and the report that comes back. The switch is a
 * stand-in that writes down every command it is given and one short call; the
 * same thing on a real one is in the package's own checks.
 */

const ROOT = path.join(import.meta.dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'call-trace.mjs');
const RESELLER = 'admin@beacon.demo.com';

let dir;
let portal;
let spool;
let env;
let quiet;
const commands = () => (fs.existsSync(path.join(dir, 'commands')) ? fs.readFileSync(path.join(dir, 'commands'), 'utf8').trim().split('\n') : []);

/** What "logger show channels" answers on 22.8.2, names cut short and all, with these logs besides messages.log. */
const otherLogs = (...more) => fs.writeFileSync(path.join(dir, 'channels'), [
  'Logger queue limit: 1000', '',
  'Channel                             Type     Formatter  Status    Configuration',
  '-------                             ----     ---------  ------    -------------',
  ...more,
  '/var/log/asterisk/messages.log      File     default    Enabled    - NOTICE WARNING ERROR ',
  '                                    Console  default    Enabled    - NOTICE WARNING ERROR VERBOSE ', '', '',
].join('\n'));

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-trace-'));
  spool = path.join(dir, 'spool');
  const bin = path.join(dir, 'bin');
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(bin);
  fs.mkdirSync(logs);
  fs.writeFileSync(path.join(bin, 'asterisk'), `#!${process.execPath}
const fs = require('fs');
const c = process.argv[3];
fs.appendFileSync(${JSON.stringify(path.join(dir, 'commands'))}, c + '\\n');
if (c === 'core show version') console.log('Asterisk 22.8.2');
if (c === 'core show settings') console.log('  Log directory:               ${logs}\\n  PID file:                    ${path.join(dir, 'pid')}');
if (c === 'core show channels count') console.log('2 active channels');
if (c === 'logger show channels') console.log(fs.readFileSync(${JSON.stringify(path.join(dir, 'channels'))}, 'utf8'));
const pcap = /^pjsip set logger pcap (.*)/.exec(c);
if (pcap) { console.log('PJSIP Logging Enabled to pcap file ' + pcap[1]); }
const log = /^logger add channel (\\S+)/.exec(c);
if (log) {
  console.log('Success.');
  fs.writeFileSync(log[1], [
    '[Nov  6 10:00:01] VERBOSE[1][C-00000001] pbx.c: Executing [1002@tenant-1:1] Dial("PJSIP/acme-1001-00000001", "PJSIP/acme-1002,20") in new stack',
    '[Nov  6 10:00:01] VERBOSE[1] res_pjsip_logger.c: <--- Received SIP request (500 bytes) from UDP:192.0.2.7:5062 --->',
    'INVITE sip:1002@pbx SIP/2.0', 'Call-ID: one@x', 'CSeq: 1 INVITE', 'From: <sip:acme-1001@pbx>;tag=a', 'To: <sip:1002@pbx>',
    'Authorization: Digest username="acme-1001", nonce="n", response="feedfacefeedface"', '', '',
  ].join('\\n'));
}
`, { mode: 0o755 });
  otherLogs();
  // The switch, printing to nowhere, as the unit it ships with has it.
  quiet = spawn('sleep', ['600'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'pid'), `${quiet.pid}\n`);
  env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, TRACE_SPOOL: spool, TRACE_LOCK: path.join(dir, 'lock'), DB_PATH: path.join(dir, 'none.db') };
  delete env.NODE_PATH;
  portal = await demoPortal({ prefix: 'phonesys-trace-db-', env: { TRACE_SPOOL: spool, TRACE_HELPER_MS: '1500' } });
});
after(() => {
  quiet?.kill();
  portal?.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

const start = async (body = {}) => portal.call('/platform/call-traces', { token: await portal.login(SUPER), method: 'POST', body: { seconds: 10, ...body } });
const list = async () => (await portal.call('/platform/call-traces', { token: await portal.login(SUPER) })).body.data.traces;
const until = async (ok, ms = 20_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) {
    const [row] = await list();
    if (ok(row)) return row;
  }
  throw new Error(`never: ${JSON.stringify(await list())}`);
};
/** What the path unit does when a request appears. */
const unit = () => new Promise((resolve) => {
  const child = spawn(process.execPath, [SCRIPT, '--requests'], { env, stdio: 'pipe' });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  child.on('exit', (code) => resolve({ code, out }));
});

test('nobody but a platform super administrator can start, list or read one', async () => {
  for (const email of [RESELLER, ADMIN]) {
    const token = await portal.login(email);
    for (const [method, at] of [['GET', ''], ['POST', ''], ['GET', '/1'], ['POST', '/1/stop'], ['DELETE', '/1']]) {
      const r = await portal.call(`/platform/call-traces${at}`, { token, method, ...(method === 'POST' ? { body: { seconds: 10 } } : {}) });
      assert.equal(r.status, 403, `${email} ${method} ${at}`);
    }
  }
  assert.equal((await portal.call('/platform/call-traces')).status, 401);
  assert.equal(fs.existsSync(spool), false, 'nothing was asked for');
});

test('three minutes at most, and nothing but a number or an address to look for', async () => {
  assert.equal((await start({ seconds: 181 })).status, 422);
  assert.equal((await start({ match: '1001; reboot' })).status, 422);
});

test('a server without the unit says so, and the request does not wait there for one', async () => {
  const r = await start();
  assert.equal(r.status, 201, r.text);
  assert.equal(fs.statSync(spool).mode & 0o777, 0o700);
  const row = await until((t) => t.status === 'no_helper');
  assert.equal(row.id, r.body.data.id);
  assert.deepEqual(fs.readdirSync(spool), []);
});

test('one at a time; stopped early; the report comes back encrypted, without credentials, and reading it is recorded', async () => {
  const first = await start({ match: 'acme-1001' });
  assert.equal(first.status, 201, first.text);
  assert.equal((await start()).status, 409);
  const ran = unit();
  await until((t) => t.status === 'recording');
  const id = first.body.data.id;
  const token = await portal.login(SUPER);
  assert.equal((await portal.call(`/platform/call-traces/${id}/stop`, { token, method: 'POST' })).status, 200);
  const done = await until((t) => t.status === 'done');
  assert.equal((await ran).code, 0);
  assert.equal(done.calls, 1);
  assert.equal(done.report, undefined, 'the list has no reports in it');

  const read = await portal.call(`/platform/call-traces/${id}`, { token });
  assert.match(read.body.data.report, /1002@tenant-1:1 Dial\(PJSIP\/acme-1002,20\)/);
  assert.match(read.body.data.report, /INVITE sip:1002@pbx/);
  assert.doesNotMatch(read.body.data.report, /Authorization|feedface|nonce/);
  const [row] = portal.inDb(`return db.prepare('SELECT report FROM call_traces WHERE id = ${id}').all()`);
  assert.match(row.report, /^enc:v1:/);
  const actions = portal.inDb("return db.prepare(\"SELECT action FROM audit_log WHERE entity = 'call_trace' ORDER BY id\").all()").map((a) => a.action);
  assert.deepEqual(actions.slice(-3), ['call_trace.started', 'call_trace.stopped', 'call_trace.read']);

  // Everything that was turned on is off, and nothing is left on the disk.
  const said = commands();
  for (const off of ['pjsip set logger off', 'pjsip set logger verbose off']) assert.ok(said.includes(off), off);
  assert.ok(said.some((c) => c.startsWith('logger remove channel ')));
  assert.ok(!said.includes('rtp set debug on'), 'packets only when asked for');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'logs')), []);
  assert.deepEqual(fs.readdirSync(spool), []);
  assert.equal(fs.existsSync(env.TRACE_LOCK), false);
  assert.equal((await portal.call(`/platform/call-traces/${id}`, { token, method: 'DELETE' })).status, 200);
  assert.equal((await portal.call(`/platform/call-traces/${id}`, { token })).status, 404);
});

test('packets are left out while another log would keep them, and the report says which', async () => {
  const traced = async () => {
    const before = commands().length;
    const child = spawn(process.execPath, [SCRIPT, '--seconds', '10'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    for (let i = 0; i < 100 && !commands().slice(before).includes('pjsip set logger on'); i++) await sleep(50);
    await sleep(300);
    child.kill('SIGTERM');
    await new Promise((r) => child.on('exit', r));
    return commands().slice(before).includes('rtp set debug on');
  };
  assert.equal(await traced(), true, 'on a switch as it comes');
  for (const line of [
    '/var/log/asterisk/full              File     default    Enabled    - NOTICE WARNING ERROR VERBOSE DTMF ',
    '/var/log/asterisk/a-very-long-name- File     default    Enabled    - * ',
    'syslog:local0                       Syslog   default    Enabled    - VERBOSE ',
  ]) {
    otherLogs(line);
    assert.equal(await traced(), false, line);
  }
  // One that cannot be read is not taken for none.
  fs.writeFileSync(path.join(dir, 'channels'), 'No such command');
  assert.equal(await traced(), false);
  // And what the switch prints, when that is kept.
  otherLogs();
  const kept = spawn('sleep', ['60'], { stdio: ['ignore', 'pipe', 'ignore'] });
  fs.writeFileSync(path.join(dir, 'pid'), `${kept.pid}\n`);
  assert.equal(await traced(), false, 'the journal');
  kept.kill();
  // A process that cannot be found is not taken for one that prints to nowhere.
  fs.rmSync(path.join(dir, 'pid'));
  assert.equal(await traced(), false, 'no process to look at');
  fs.writeFileSync(path.join(dir, 'pid'), `${quiet.pid}\n`);

  otherLogs('/var/log/asterisk/full              File     default    Enabled    - VERBOSE ');
  const asked = await start({ packets: true });
  const ran = unit();
  await until((t) => t.status === 'recording');
  const token = await portal.login(SUPER);
  await portal.call(`/platform/call-traces/${asked.body.data.id}/stop`, { token, method: 'POST' });
  await until((t) => t.status === 'done');
  await ran;
  const read = await portal.call(`/platform/call-traces/${asked.body.data.id}`, { token });
  assert.match(read.body.data.report, /packets were left out: this switch also writes them to \/var\/log\/asterisk\/full/);
  otherLogs();
});

test('a trace that was killed is turned off by the unit afterwards, and the page does not wait for ever', async () => {
  assert.equal((await start({ packets: true })).status, 201);
  const child = spawn(process.execPath, [SCRIPT, '--requests'], { env, stdio: 'ignore' });
  await until((t) => t.status === 'recording');
  child.kill('SIGKILL');
  await sleep(300);
  assert.equal(fs.readdirSync(path.join(dir, 'logs')).length, 1);
  const before_ = commands().length;
  const off = spawnSync(process.execPath, [SCRIPT, '--off'], { env, encoding: 'utf8' });
  assert.equal(off.status, 0, off.stderr);
  const said = commands().slice(before_);
  assert.ok(said.includes('pjsip set logger off') && said.includes('rtp set debug off') && said.some((c) => c.startsWith('logger remove channel')));
  assert.deepEqual(fs.readdirSync(path.join(dir, 'logs')), []);
  // Its end, and the time allowed for reading it, have both passed.
  portal.inDb("db.prepare(\"UPDATE call_traces SET ends_at = datetime('now', '-5 minutes') WHERE status = 'recording'\").run()");
  const row = await until((t) => t.status === 'failed');
  assert.match(row.error, /ended without a report/);
});

test('it ends by itself when the portal\'s folder goes away under it', async () => {
  assert.equal((await start()).status, 201);
  const ran = unit();
  await until((t) => t.status === 'recording');
  fs.rmSync(spool, { recursive: true });
  const { code, out } = await ran;
  assert.equal(code, 0, out);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'logs')), []);
  portal.inDb("db.prepare(\"DELETE FROM call_traces WHERE status = 'recording'\").run()");
});

test('reports are gone after seven days', () => {
  const left = portal.inDb(`
    db.prepare("INSERT INTO call_traces (token, status, seconds, created_at) VALUES ('old', 'done', 60, datetime('now', '-8 days')), ('new', 'done', 60, datetime('now', '-6 days'))").run();
    const { expireTraces } = await import('./src/services/call-trace.js');
    expireTraces();
    return db.prepare("SELECT token FROM call_traces WHERE token IN ('old', 'new')").all().map((r) => r.token);`);
  assert.deepEqual(left, ['new']);
});

describe('the units', () => {
  const text = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const service = text('deploy/systemd/phonesystem-trace.service');

  test('a request starts it and an answer does not; however it ends, the logging is turned off', () => {
    assert.match(text('deploy/systemd/phonesystem-trace.path'), /^PathExistsGlob=\/run\/phonesystem\/trace\/\*\.req$/m);
    assert.match(service, /^ExecStart=\/usr\/bin\/node scripts\/call-trace\.mjs --requests$/m);
    assert.match(service, /^ExecStopPost=\/usr\/bin\/node scripts\/call-trace\.mjs --off$/m);
    assert.ok(Number(/^TimeoutStartSec=(\d+)$/m.exec(service)[1]) > 180 + 60);
    assert.doesNotMatch(service, /^\[Install\]/m);
  });

  test('an update installs them once, and carries on when it cannot', () => {
    const update = text('scripts/update.sh');
    const block = update.slice(update.indexOf('# ---- a call trace, when the portal asks for one'), update.indexOf('# ---- being told when it breaks'));
    const units = path.join(dir, 'units');
    const bin = path.join(dir, 'ubin');
    fs.mkdirSync(units);
    fs.mkdirSync(bin);
    const log = path.join(dir, 'systemctl');
    fs.writeFileSync(path.join(bin, 'systemctl'), `#!/bin/sh\necho "$*" >> '${log}'\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'install'), '#!/bin/sh\nfor a; do from=$to; to=$a; done\n[ ! -f "$FAIL" ] && cp "$from" "$to"\n', { mode: 0o755 });
    const run = (extra = {}) => spawnSync('bash', ['-c', [
      'set -euo pipefail', 'say() { echo "$*"; }', `APP='${ROOT}'`, 'NPM=/nowhere/npm',
      block.replace('TRACE_UNITS=/etc/systemd/system', `TRACE_UNITS='${units}'`), 'echo carried on',
    ].join('\n')], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAIL: '/none', ...extra } });
    const broken = run({ FAIL: SCRIPT });
    assert.equal(broken.stdout.trim(), 'carried on', broken.stderr);
    const first = run();
    assert.match(first.stdout, /traced from the portal[\s\S]*carried on/, first.stderr);
    assert.match(fs.readFileSync(path.join(units, 'phonesystem-trace.service'), 'utf8'), new RegExp(`^WorkingDirectory=${ROOT}$`, 'm'));
    assert.match(fs.readFileSync(log, 'utf8'), /daemon-reload\nenable --now phonesystem-trace\.path/);
    fs.rmSync(log);
    assert.equal(run().stdout.trim(), 'carried on');
    assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /enable|reload/);
  });
});
