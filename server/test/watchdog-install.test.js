import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CHECK_IDS, askHealth, checkManagerLink, watchdogChecks, watchdogSettings } from '../../scripts/lib/watchdog.mjs';
import { parseEnv } from '../../scripts/lib/load-env.mjs';
import { WATCHDOG_STALE_AFTER_MS, watchdogPaths, watchdogView } from '../src/lib/watchdog-state.js';
import { startServer } from './helpers/server.js';

/**
 * How the watchdog gets onto a server, and what is shown of it.
 *
 * server/test/watchdog.test.js runs the watchdog itself. This is the rest:
 * the timer scripts/update.sh installs, which has to be put in once, left
 * alone afterwards and never be why an update stopped; what the portal shows
 * the platform administrator, where "the watchdog has stopped" is the
 * finding that matters most and the one the watchdog cannot send; the
 * doctor's Watchdog section, which is how the owner learns that alerts go
 * nowhere; and the two things the portal had to change for it -- saying
 * whether its link to the switch is up, and a mail module that loads without
 * the database.
 */

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SERVER = path.join(ROOT, 'server');
const text = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const MINUTE = 60_000;

let dir;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-watchdog-install-'));
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
/** Where a command really is: looked for in the system's own directories, not on PATH. */
const real = (cmd) => ['/usr/bin', '/bin', '/usr/local/bin'].map((d) => path.join(d, cmd)).find((file) => fs.existsSync(file)) ?? '';

describe('the units', () => {
  const service = text('deploy/systemd/phonesystem-watchdog.service');
  const timer = text('deploy/systemd/phonesystem-watchdog.timer');

  test('the timer runs it every five minutes, and not in the minutes after a boot', () => {
    assert.match(timer, /^OnUnitActiveSec=5min$/m);
    assert.match(timer, /^OnBootSec=3min$/m);
    assert.match(timer, /^\[Install\]\nWantedBy=timers\.target$/m);
  });

  test('the service is one run of the script, as root, from the checkout', () => {
    assert.match(service, /^Type=oneshot$/m);
    assert.match(service, /^WorkingDirectory=\/opt\/phonesystem\/app$/m);
    assert.match(service, /^ExecStart=\/usr\/bin\/node scripts\/watchdog\.mjs$/m);
    assert.doesNotMatch(service, /^User=/m, 'root: Asterisk\'s console and fail2ban\'s socket answer nobody else');
    // It is the timer that is enabled.
    assert.doesNotMatch(service, /^\[Install\]/m);
  });

  test('it does not wait for what it watches, and it can reach a mail server', () => {
    // After= or Requires= on the portal or Asterisk would stop the watchdog
    // on exactly the day one of them is down.
    assert.doesNotMatch(service, /^(After|Requires|Wants|BindsTo|PartOf)=/m);
    assert.doesNotMatch(service, /^(PrivateNetwork|RestrictAddressFamilies|IPAddressDeny)=/m);
    // Where it keeps its one file has to be writable.
    assert.doesNotMatch(service, /^ProtectSystem=strict$/m);
  });

  test('a run that hangs cannot hold up the ones after it', () => {
    const limit = /^TimeoutStartSec=(\d+)$/m.exec(service);
    assert.ok(limit && Number(limit[1]) <= 240, 'shorter than the five minutes between runs');
  });

  test('no setting and no credential is handed to it: the script reads server/.env itself', () => {
    assert.doesNotMatch(service, /EnvironmentFile|^Environment=|SECRET|PASSWORD|TOKEN/m);
  });
});

describe('the update installs the timer', () => {
  const update = text('scripts/update.sh');
  const start = update.indexOf('# ---- being told when it breaks');
  const end = update.indexOf('# ---- a backup every night');

  test('before the configuration is pushed to the switch, and without moving the backup\'s own step', () => {
    assert.ok(start > 0 && end > start);
    assert.ok(update.indexOf('# ---- push to the switch') > end);
  });
  const block = update.slice(start, end);

  /** One update, on a server whose /etc/systemd/system is `units`. */
  function runUpdate(name, { units, portal = true, systemctl = 'exit 0', install, app, node = true } = {}) {
    const t = path.join(dir, name);
    const etc = units ?? path.join(t, 'units');
    const appDir = app ?? ROOT;
    const bin = path.join(t, 'bin');
    fs.rmSync(bin, { recursive: true, force: true });
    fs.mkdirSync(bin, { recursive: true });
    fs.mkdirSync(etc, { recursive: true });
    const log = path.join(t, 'systemctl.log');
    const write = (cmd, body) => fs.writeFileSync(path.join(bin, cmd), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    write('systemctl', [
      `printf '%s\\n' "$*" >> ${q(log)}`,
      `if [ "$1" = list-unit-files ]; then exit ${portal ? 0 : 1}; fi`,
      systemctl,
    ].join('\n'));
    // install, without the -o and -g that only root can give.
    write('install', install ?? [
      'n=$#',
      'while [ "$n" -gt 0 ]; do',
      '  a=$1; shift; n=$((n - 1))',
      '  case $a in',
      '    -o|-g) shift; n=$((n - 1)) ;;',
      '    *) set -- "$@" "$a" ;;',
      '  esac',
      'done',
      `exec ${q(real('install'))} "$@"`,
    ].join('\n'));
    write('restorecon', `printf 'restorecon %s\\n' "$*" >> ${q(log)}`);
    for (const cmd of ['sed', 'cmp', 'mktemp', 'rm', 'grep', 'dirname']) {
      assert.ok(real(cmd), `${cmd} is on this machine`);
      fs.symlinkSync(real(cmd), path.join(bin, cmd));
    }
    // A node that would say so if the update ran the watchdog: it must not.
    if (node) write('node', `printf 'node %s\\n' "$*" >> ${q(log)}`);

    assert.equal(block.split('\nWATCHDOG_UNITS=/etc/systemd/system\n').length, 2, 'the update no longer sets WATCHDOG_UNITS');
    const script = block.replace('\nWATCHDOG_UNITS=/etc/systemd/system\n', `\nWATCHDOG_UNITS=${q(etc)}\n`);
    const r = spawnSync(real('bash'), ['-c', [
      'set -euo pipefail',
      `say() { printf '%s\\n' "$*"; }`,
      `APP=${q(appDir)}`,
      `NPM=${q(path.join(t, 'nowhere', 'npm'))}`,
      script,
      'echo "the update carried on"',
    ].join('\n')], { encoding: 'utf8', env: { PATH: bin } });
    return {
      status: r.status,
      out: `${r.stdout}${r.stderr}`,
      calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [],
      etc,
      bin,
      unit: (file) => fs.readFileSync(path.join(etc, file), 'utf8'),
    };
  }
  const carriedOn = (r) => {
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /the update carried on$/m);
  };

  test('the first time: both units, with where this checkout and node really are, and the timer switched on', () => {
    const r = runUpdate('first');
    carriedOn(r);
    assert.deepEqual(fs.readdirSync(r.etc).sort(), ['phonesystem-watchdog.service', 'phonesystem-watchdog.timer']);
    const service = r.unit('phonesystem-watchdog.service');
    assert.match(service, new RegExp(`^WorkingDirectory=${ROOT.replace(/[.]/g, '\\.')}$`, 'm'));
    assert.match(service, new RegExp(`^ExecStart=${path.join(r.bin, 'node').replace(/[.]/g, '\\.')} scripts/watchdog\\.mjs$`, 'm'));
    assert.doesNotMatch(service, /\/opt\/phonesystem\/app|\/usr\/bin\/node/, 'nothing still names the path it was written with');
    assert.equal(fs.statSync(path.join(r.etc, 'phonesystem-watchdog.timer')).mode & 0o777, 0o644);

    assert.ok(r.calls.includes('daemon-reload'));
    assert.ok(r.calls.includes('enable --now phonesystem-watchdog.timer'));
    assert.ok(r.calls.indexOf('daemon-reload') < r.calls.indexOf('enable --now phonesystem-watchdog.timer'));
    assert.ok(r.calls.some((c) => c.startsWith('restorecon -F ')), 'SELinux\'s labels are put right on the new units');
    // The update sends nothing and runs no check itself: an alert in the
    // middle of an update, about a portal it has just restarted, is noise.
    assert.ok(!r.calls.some((c) => /^(start|restart|node) /.test(c)), r.calls.join(' | '));
    // What the owner is told: what it is, and the one thing to do about it.
    assert.match(r.out, /Installed a watchdog \(phonesystem-watchdog\.timer\)/);
    assert.match(r.out, /ALERT_EMAIL/);
    assert.match(r.out, new RegExp(`^  sudo node ${ROOT.replace(/[.]/g, '\\.')}/scripts/watchdog\\.mjs --test-alert$`, 'm'));
    assert.match(r.out, /It cannot tell you when this whole server is gone/);
  });

  test('every time after: nothing is written, nothing is reloaded, nothing is said', () => {
    const first = runUpdate('again');
    const before_ = fs.statSync(path.join(first.etc, 'phonesystem-watchdog.timer')).mtimeMs;
    const r = runUpdate('again', { units: first.etc });
    carriedOn(r);
    assert.equal(r.out.trim(), 'the update carried on');
    assert.deepEqual(r.calls.slice(first.calls.length), ['list-unit-files phonesystem.service']);
    // "It has never run" is counted from when the timer was installed, by
    // this file's date: an update that rewrote it would start the count again.
    assert.equal(fs.statSync(path.join(first.etc, 'phonesystem-watchdog.timer')).mtimeMs, before_);
  });

  test('a timer somebody switched off stays off, and a unit that has drifted is put back without switching it on', () => {
    const first = runUpdate('drifted');
    fs.appendFileSync(path.join(first.etc, 'phonesystem-watchdog.service'), '# edited by hand\n');
    const r = runUpdate('drifted', { units: first.etc });
    carriedOn(r);
    const calls = r.calls.slice(first.calls.length);
    assert.doesNotMatch(r.unit('phonesystem-watchdog.service'), /edited by hand/);
    assert.ok(calls.includes('daemon-reload'));
    assert.ok(!calls.some((c) => c.startsWith('enable')), 'switching it on is done once, when it is first installed');
    assert.doesNotMatch(r.out, /Installed a watchdog/);
  });

  test('a drop-in of the owner\'s own is never touched', () => {
    const first = runUpdate('dropin');
    const dropin = path.join(first.etc, 'phonesystem-watchdog.timer.d');
    fs.mkdirSync(dropin);
    fs.writeFileSync(path.join(dropin, 'override.conf'), '[Timer]\nOnUnitActiveSec=\nOnUnitActiveSec=2min\n');
    carriedOn(runUpdate('dropin', { units: first.etc }));
    assert.equal(fs.readFileSync(path.join(dropin, 'override.conf'), 'utf8'), '[Timer]\nOnUnitActiveSec=\nOnUnitActiveSec=2min\n');
  });

  test('a machine with no portal service -- a laptop, a build box -- gets no timer', () => {
    const r = runUpdate('no-portal', { portal: false });
    carriedOn(r);
    assert.deepEqual(fs.readdirSync(r.etc), []);
    assert.deepEqual(r.calls, ['list-unit-files phonesystem.service']);
  });

  test('a unit that cannot be written does not stop the update, and says nothing will tell them', () => {
    const r = runUpdate('cannot-write', { install: 'exit 1' });
    carriedOn(r);
    assert.match(r.out, /The watchdog's timer could NOT be installed, so nothing will tell you when the service breaks\./);
    assert.match(r.out, /phonesystem-watchdog\.service says how to install it by hand/);
    assert.ok(!r.calls.some((c) => c.startsWith('enable')), 'a timer with no unit behind it is not switched on');
  });

  test('a timer that will not start does not stop the update, and says what to type', () => {
    const r = runUpdate('cannot-start', { systemctl: 'if [ "$1" = enable ]; then exit 1; fi\nexit 0' });
    carriedOn(r);
    assert.match(r.out, /the timer did not start\. Nothing will tell you when the service breaks until it does:/);
    assert.match(r.out, /sudo systemctl enable --now phonesystem-watchdog\.timer$/m);
  });

  test('systemd refusing everything does not stop the update', () => {
    carriedOn(runUpdate('systemd-refuses', { systemctl: 'exit 1' }));
  });

  test('no node to be found, or a checkout somewhere a unit file cannot name: not installed, and the update goes on', () => {
    const none = runUpdate('no-node', { node: false });
    carriedOn(none);
    assert.match(none.out, /could NOT be installed/);
    assert.deepEqual(fs.readdirSync(none.etc), []);

    const odd = path.join(dir, 'odd path', 'app|x');
    fs.mkdirSync(path.join(odd, 'deploy'), { recursive: true });
    fs.mkdirSync(path.join(odd, 'scripts'));
    fs.cpSync(path.join(ROOT, 'deploy', 'systemd'), path.join(odd, 'deploy', 'systemd'), { recursive: true });
    fs.writeFileSync(path.join(odd, 'scripts', 'watchdog.mjs'), '');
    const r = runUpdate('odd-app', { app: odd });
    carriedOn(r);
    assert.match(r.out, /could NOT be installed/);
    assert.deepEqual(fs.readdirSync(r.etc), []);
  });

  test('a checkout from before the watchdog -- no script, no units -- is skipped without a word', () => {
    const old = path.join(dir, 'old-app');
    fs.mkdirSync(path.join(old, 'deploy', 'systemd'), { recursive: true });
    fs.mkdirSync(path.join(old, 'scripts'));
    const r = runUpdate('old-checkout', { app: old });
    carriedOn(r);
    assert.equal(r.out.trim(), 'the update carried on');
    assert.deepEqual(r.calls, []);
  });
});

// ------------------------------------------------- what the portal shows ---

describe('what the portal shows of it', () => {
  const now = new Date('2026-03-10T15:00:00Z');
  const ago = (ms) => new Date(now.getTime() - ms).toISOString();
  let n = 0;
  /** A server root with (or without) the timer installed and a state file holding `state`. */
  const server = ({ installed = true, state, raw, fallback } = {}) => {
    const root = path.join(dir, `view-${++n}`);
    const env = { PHONESYSTEM_HOST_ROOT: root };
    const paths = watchdogPaths(env, SERVER);
    fs.mkdirSync(path.dirname(paths.timerFile), { recursive: true });
    if (installed) fs.writeFileSync(paths.timerFile, '[Timer]\n');
    const put = (file, body) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, body);
    };
    if (state) put(paths.stateFile, JSON.stringify(state));
    if (raw !== undefined) put(paths.stateFile, raw);
    if (fallback) put(paths.fallbackFile, JSON.stringify(fallback));
    return { env, paths, view: () => watchdogView({ now, env, serverDir: SERVER }) };
  };
  const ok = (id, name) => ({ id, name, level: 'ok', detail: `${name} is fine` });
  const trunk = { id: 'trunks', name: 'The carrier trunk', level: 'fail', title: 'The carrier trunk is down', detail: 'trunk-1-reg is Rejected', impact: 'No outside calls.', fix: 'sudo asterisk -rx "pjsip show registrations"' };
  const ran = (change = {}) => ({
    version: 1, host: 'pbx1', ranAt: ago(2 * MINUTE),
    checks: [ok('portal', 'The portal'), ok('asterisk', 'Asterisk'), { id: 'certificates', name: 'Certificates', level: 'skip', detail: 'not checked: no TLS' }],
    open: {}, memory: {}, outbox: [], sent: [],
    routes: { email: { configured: true, to: 'owner@phones.test', why: '', lastOkAt: null, lastError: '', lastErrorAt: null }, ping: { configured: false, to: '', why: '' } },
    ...change,
  });

  test('a recent run with nothing wrong: working', () => {
    const v = server({ state: ran() }).view();
    assert.equal(v.status, 'working');
    assert.equal(v.installed, true);
    assert.deepEqual(v.summary, { ok: 2, warn: 0, fail: 0, skip: 1 });
    assert.equal(v.age_seconds, 120);
    assert.equal(v.host, 'pbx1');
    assert.match(v.headline, /Everything the watchdog checked 2 minutes ago is working/);
    assert.deepEqual(v.routes.map((r) => [r.route, r.configured, r.to]), [['email', true, 'owner@phones.test'], ['ping', false, '']]);
  });

  test('something wrong: what, since when, whether anybody was told, and the command', () => {
    const v = server({ state: ran({ checks: [ok('portal', 'The portal'), trunk], open: { trunks: { since: ago(40 * MINUTE), runs: 8, alertedAt: ago(35 * MINUTE) } } }) }).view();
    assert.equal(v.status, 'problems');
    assert.match(v.headline, /^One thing is wrong: The carrier trunk is down\.$/);
    assert.equal(v.fix, trunk.fix);
    const shown = v.checks.find((c) => c.id === 'trunks');
    assert.deepEqual([shown.level, shown.title, shown.impact, shown.fix, shown.since, shown.alerted], ['fail', trunk.title, trunk.impact, trunk.fix, ago(40 * MINUTE), true]);
    assert.equal(v.checks.find((c) => c.id === 'portal').since, null);
    assert.equal(shown.ignored, false);
  });

  test('what WATCHDOG_IGNORE names is still shown, marked as never sent', () => {
    const v = server({ state: ran({ checks: [ok('portal', 'The portal'), { ...trunk, ignored: true }] }) }).view();
    const shown = v.checks.find((c) => c.id === 'trunks');
    assert.deepEqual([shown.level, shown.ignored, shown.alerted], ['fail', true, false]);
    // Anything but true is not "ignored": the file is read, not believed.
    assert.equal(server({ state: ran({ checks: [{ ...trunk, ignored: 'yes' }] }) }).view().checks[0].ignored, false);
    assert.match(text('web/src/pages/Security.tsx'), /c\.ignored \? ' · never alerted \(WATCHDOG_IGNORE\)'/);
  });

  test('the watchdog has not run, once installed, is itself a problem', () => {
    const v = server({ installed: true }).view();
    assert.equal(v.status, 'never');
    assert.match(v.headline, /The watchdog has not run/);
    assert.match(v.headline, /nothing tells anybody when the service breaks/);
    assert.match(v.fix, /^sudo systemctl enable --now phonesystem-watchdog\.timer/);
  });

  test('not installed yet says that, and that the update installs it', () => {
    const v = server({ installed: false }).view();
    assert.equal(v.status, 'not_installed');
    assert.equal(v.installed, false);
    assert.match(v.headline, /not installed on this server yet/);
    assert.match(v.fix, /update\.sh/);
  });

  test('an old file is "the watchdog has stopped", not a list of things that were fine then', () => {
    assert.equal(WATCHDOG_STALE_AFTER_MS, 16 * MINUTE);
    assert.equal(server({ state: ran({ ranAt: ago(15 * MINUTE) }) }).view().status, 'working', 'one late run is not "stopped"');
    const v = server({ state: ran({ ranAt: ago(3 * 60 * MINUTE) }) }).view();
    assert.equal(v.status, 'stale');
    assert.match(v.headline, /The watchdog has stopped: its last run was 3 hours ago/);
    assert.match(v.headline, /nobody is being told about anything since/);
    assert.match(v.fix, /systemctl status phonesystem-watchdog\.timer/);
    // What it found then is still shown, as what it found then.
    assert.equal(v.checks.length, 3);
    // And a file with no time in it at all is not "just now".
    assert.equal(server({ state: ran({ ranAt: 'recently' }) }).view().status, 'stale');
  });

  test('a file that cannot be understood or opened is said, and is not an error', () => {
    for (const raw of ['{"version":1,"checks":[{"id":"por', '\u0000\u0001garbage', '', '[]', 'null', '7']) {
      const v = server({ raw }).view();
      assert.equal(v.status, 'unreadable', JSON.stringify(raw));
      assert.match(v.headline, /could not be understood/);
      assert.ok(v.fix);
      assert.deepEqual(v.checks, []);
    }
    // Something at that name that is not a file to be read.
    const s = server({});
    fs.mkdirSync(s.paths.stateFile, { recursive: true });
    const v = s.view();
    assert.equal(v.status, 'unreadable');
    assert.match(v.headline, /not allowed to read/);
    assert.match(v.fix, /chmod 0644/);
  });

  test('a file of the wrong things shows what it can and throws at nothing', () => {
    const v = server({ state: {
      version: 1, ranAt: ago(MINUTE), host: 42,
      checks: [null, 7, 'x', { id: 'a', level: 'catastrophic' }, { id: 5, name: null, level: 'fail', title: ['x'], detail: { a: 1 }, fix: 9 }, ok('portal', 'The portal')],
      open: 'none', routes: { email: 'yes', sms: null, webhook: { configured: 'true', lastErrorAt: 'then' }, extra: { configured: true } }, outbox: 'full',
    } }).view();
    assert.equal(v.status, 'problems');
    assert.equal(v.host, '');
    assert.equal(v.checks.length, 2);
    assert.deepEqual(v.routes.map((r) => [r.route, r.configured]), [['webhook', false]]);
    assert.equal(v.waiting_to_send, 0);
  });

  test('what is shown is copied out and bounded: a huge or hostile file does not reach the page whole', () => {
    const long = 'x'.repeat(50_000);
    const v = server({ state: ran({ host: long, checks: Array.from({ length: 500 }, (_, i) => ({ id: `c${i}`, name: long, level: 'fail', title: long, detail: long, impact: long, fix: long, secret: 'do not show' })) }) }).view();
    assert.ok(v.checks.length <= 40);
    assert.ok(JSON.stringify(v).length < 200_000);
    assert.ok(!JSON.stringify(v).includes('do not show'), 'fields the page does not show are not passed through');
    assert.equal(server({ raw: `{"version":1,"pad":"${'x'.repeat(3 * 1024 * 1024)}"}` }).view().status, 'unreadable');
  });

  test('a route that failed is shown until it next works', () => {
    const failing = server({ state: ran({ outbox: [{ route: 'email' }, { route: 'email' }], routes: { email: { configured: true, to: 'owner@phones.test', lastOkAt: ago(60 * MINUTE), lastError: 'connection refused', lastErrorAt: ago(2 * MINUTE) } } }) }).view();
    assert.equal(failing.routes[0].last_error, 'connection refused');
    assert.equal(failing.waiting_to_send, 2);
    const mended = server({ state: ran({ routes: { email: { configured: true, to: 'owner@phones.test', lastOkAt: ago(2 * MINUTE), lastError: 'connection refused', lastErrorAt: ago(60 * MINUTE) } } }) }).view();
    assert.equal(mended.routes[0].last_error, '');
    assert.equal(mended.routes[0].last_error_at, null);
  });

  test('on the day the disk is full its notes are in memory, and that is what is shown', () => {
    const v = server({ state: ran({ ranAt: ago(2 * 60 * MINUTE) }), fallback: ran({ ranAt: ago(MINUTE), checks: [trunk] }) }).view();
    assert.equal(v.status, 'problems');
    assert.equal(v.age_seconds, 60);
  });

  test('where the file is can be moved, and a relative path is relative to server/', () => {
    assert.equal(watchdogPaths({}, SERVER).stateFile, '/var/lib/phonesystem/watchdog-state.json');
    assert.equal(watchdogPaths({ WATCHDOG_STATE_FILE: '/srv/state/w.json' }, SERVER).stateFile, '/srv/state/w.json');
    assert.equal(watchdogPaths({ WATCHDOG_STATE_FILE: 'data/w.json' }, SERVER).stateFile, path.join(SERVER, 'data', 'w.json'));
  });
});

describe('the route, on a running portal', () => {
  let work;
  let root;
  let api;
  let outage;
  const tokens = {};
  const state = () => watchdogPaths({ PHONESYSTEM_HOST_ROOT: root }, SERVER);

  const call = async (base, pathname, { token, method = 'GET', body } = {}) => {
    const res = await fetch(base + pathname, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const raw = await res.text();
    let json = null;
    try {
      json = JSON.parse(raw);
    } catch {}
    return { status: res.status, body: json, text: raw };
  };

  before(async () => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-watchdog-route-'));
    root = path.join(work, 'root');
    fs.mkdirSync(path.join(root, 'etc/systemd/system'), { recursive: true });
    const env = {
      ...process.env,
      DB_PATH: path.join(work, 'd.db'),
      JWT_SECRET: 'watchdog-route-test-secret-0123456789abcdef',
      MFA_REQUIRED: 'false',
      ASTERISK_DRIVER: 'mock',
      AUTH_RATE_LIMIT: '500',
      AUDIT_LOG_FILE: path.join(work, 'audit.log'),
      APPLY_SPOOL: '/dev/null/apply',
      KNOWN_ADDRESSES_FILE: '/dev/null/known-addresses',
      NUMBER_SWEEP_MINUTES: '0',
      SKIP_WEB_BUILD: '1',
      PHONESYSTEM_HOST_ROOT: root,
    };
    delete env.NODE_PATH;
    delete env.WATCHDOG_STATE_FILE;
    await new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [path.join(SERVER, 'src/db/seed.js'), '--force'], { env, stdio: 'ignore' });
      p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`seed exited ${code}`))));
    });
    api = await startServer({ cwd: SERVER, env });
    const login = async (name, email, route = '/auth/login') => {
      const res = await call(api.base, route, { method: 'POST', body: { email, password: 'demo1234' } });
      assert.equal(res.status, 200, `login failed for ${email}: ${res.text}`);
      tokens[name] = res.body.token;
    };
    await login('platform', 'super@platform.demo.com');
    await login('reseller', 'admin@northwind.demo.com');
    await login('customer', 'admin@acme.demo.com');
    await login('user', 'user@acme.demo.com', '/auth/app/login');

    // A second portal, told to talk to a switch that is not there.
    const deadPort = await new Promise((resolve) => {
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => {
        const { port } = s.address();
        s.close(() => resolve(port));
      });
    });
    outage = await startServer({ cwd: SERVER, env: { ...env, ASTERISK_DRIVER: 'ami', AMI_PORT: String(deadPort) } });
  });
  after(() => {
    api?.stop();
    outage?.stop();
    fs.rmSync(work, { recursive: true, force: true });
  });

  test('the platform administrator is shown it; a reseller, a customer and a user are refused; nobody signed out gets anything', async () => {
    assert.equal((await call(api.base, '/system/watchdog', { token: tokens.platform })).status, 200);
    for (const who of ['reseller', 'customer', 'user']) {
      const res = await call(api.base, '/system/watchdog', { token: tokens[who] });
      assert.equal(res.status, 403, `${who} got ${res.status}: ${res.text}`);
      assert.doesNotMatch(res.text, /headline|checks|routes/, `${who} was shown part of it`);
    }
    assert.equal((await call(api.base, '/system/watchdog')).status, 401);
    assert.equal((await call(api.base, '/system/watchdog', { token: 'not.a.token' })).status, 401);
  });

  test('not installed, then installed and never run, then run, then stopped, then damaged: each is an answer, none an error', async () => {
    const get = async () => {
      const res = await call(api.base, '/system/watchdog', { token: tokens.platform });
      assert.equal(res.status, 200, res.text);
      return res.body.data;
    };
    const paths = state();
    assert.equal((await get()).status, 'not_installed');

    fs.writeFileSync(paths.timerFile, '[Timer]\n');
    const never = await get();
    assert.equal(never.status, 'never');
    assert.match(never.headline, /The watchdog has not run/);

    fs.mkdirSync(path.dirname(paths.stateFile), { recursive: true });
    const write = (change = {}) => fs.writeFileSync(paths.stateFile, JSON.stringify({
      version: 1, host: 'pbx1', ranAt: new Date().toISOString(),
      checks: [{ id: 'portal', name: 'The portal', level: 'ok', detail: 'answering' },
        { id: 'trunks', name: 'The carrier trunk', level: 'fail', title: 'The carrier trunk is down', detail: 'trunk-1-reg is Rejected', impact: 'No outside calls.', fix: 'sudo asterisk -rx "pjsip show registrations"' }],
      open: { trunks: { since: new Date(Date.now() - 20 * MINUTE).toISOString(), runs: 4, alertedAt: new Date(Date.now() - 15 * MINUTE).toISOString() } },
      routes: { email: { configured: true, to: 'owner@phones.test' } }, outbox: [], sent: [], memory: {},
      ...change,
    }));
    write();
    const found = await get();
    assert.equal(found.status, 'problems');
    assert.deepEqual(Object.keys(found).sort(), ['age_seconds', 'checks', 'fix', 'headline', 'host', 'installed', 'ran_at', 'routes', 'status', 'summary', 'waiting_to_send']);
    assert.deepEqual(found.summary, { ok: 1, warn: 0, fail: 1, skip: 0 });
    assert.equal(found.checks[1].alerted, true);
    assert.equal(found.checks[1].fix, 'sudo asterisk -rx "pjsip show registrations"');

    write({ ranAt: new Date(Date.now() - 2 * 3600_000).toISOString() });
    const stale = await get();
    assert.equal(stale.status, 'stale');
    assert.match(stale.headline, /The watchdog has stopped/);

    fs.writeFileSync(paths.stateFile, '{"version":1,"checks":[{');
    assert.equal((await get()).status, 'unreadable');

    fs.rmSync(paths.stateFile);
    fs.mkdirSync(paths.stateFile);
    assert.equal((await get()).status, 'unreadable');
    fs.rmSync(paths.stateFile, { recursive: true });
  });

  test('the commands it gives are whole, with where this checkout is', async () => {
    fs.rmSync(state().timerFile, { force: true });
    const absent = (await call(api.base, '/system/watchdog', { token: tokens.platform })).body.data;
    assert.equal(absent.status, 'not_installed');
    assert.equal(absent.fix.startsWith(`cd ${ROOT} && sudo ./scripts/update.sh`), true, absent.fix);
  });

  test('health says whether the link to the switch is up -- to the server itself only', async () => {
    const up = await (await fetch(`${api.base}/health`)).json();
    assert.equal(up.asterisk_connected, true);
    // Everything that was there before is still there, as it was.
    for (const key of ['ok', 'service', 'database', 'asterisk_driver', 'demo_mode', 'cluster', 'providers', 'config', 'web', 'uptime_seconds']) {
      assert.ok(key in up, `health lost ${key}`);
    }
    // From the internet, health still says only that the portal is up.
    const outside = await (await fetch(`${api.base}/health`, { headers: { 'x-forwarded-for': '203.0.113.7' } })).json();
    assert.equal(outside.ok, true);
    assert.ok(!('asterisk_connected' in outside), 'the state of the switch is not the internet\'s business');
    assert.ok(!('asterisk_driver' in outside));
  });

  test('a portal that has lost the switch says so, and the watchdog reads that as a failure', async () => {
    const health = await askHealth({ url: `${outage.base}/health` });
    assert.equal(health.ok, true);
    assert.equal(health.body.asterisk_driver, 'ami');
    assert.equal(health.body.asterisk_connected, false);
    const result = checkManagerLink({ health });
    assert.equal(result.level, 'fail');
    assert.equal(result.title, 'The portal has lost its link to Asterisk');
    // And against the portal with a switch, the same check passes or is not made.
    const fine = checkManagerLink({ health: await askHealth({ url: `${api.base}/health` }) });
    assert.notEqual(fine.level, 'fail');
  });
});

describe('the mail module without the database', () => {
  test('loading it, and sending through it, opens no database: an alert has to go out on the day the database is what broke', () => {
    const work = path.join(dir, 'mail-no-db');
    fs.mkdirSync(path.join(work, 'outbox'), { recursive: true });
    const db = path.join(work, 'data', 'phonesystem.db');
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
      const { mailer } = await import(${JSON.stringify(path.join(SERVER, 'src/services/mailer.js'))});
      const driver = mailer();
      const sent = await driver.send({ to: ['owner@phones.test'], subject: 'a test', text: 'hello' });
      console.log(JSON.stringify({ name: driver.name, configured: driver.configured, ok: Boolean(sent) }));
    `], {
      cwd: SERVER,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, DB_PATH: db, MAIL_DRIVER: 'file', MAIL_FROM: 'Phones <no-reply@phones.test>', MAIL_OUTBOX: path.join(work, 'outbox') },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout.trim().split('\n').at(-1)), { name: 'file', configured: true, ok: true });
    assert.equal(fs.existsSync(path.dirname(db)), false, 'the database (or its directory) was created by importing the mail module');
    assert.equal(fs.readdirSync(path.join(work, 'outbox')).length, 1);
  });

  test('the outbox is still beside the recordings, where it always was', async () => {
    const { outboxRoot } = await import('../src/services/mailer.js');
    const { storageRoot } = await import('../src/services/recording.js');
    const { recordingsRoot } = await import('../src/lib/storage-root.js');
    assert.equal(storageRoot(), recordingsRoot());
    if (!process.env.MAIL_OUTBOX) assert.equal(outboxRoot(), path.join(storageRoot(), '..', 'outbox'));
    const before_ = process.env.RECORDINGS_DIR;
    process.env.RECORDINGS_DIR = '/var/spool/asterisk/monitor';
    try {
      assert.equal(storageRoot(), '/var/spool/asterisk/monitor');
    } finally {
      if (before_ === undefined) delete process.env.RECORDINGS_DIR;
      else process.env.RECORDINGS_DIR = before_;
    }
  });
});

// --------------------------------------------------------------- the doctor ---

describe('the doctor: Watchdog', () => {
  const now = new Date('2026-03-10T15:00:00Z');
  const ago = (ms) => new Date(now.getTime() - ms).toISOString();
  const cmd = {
    watchdog: '/opt/phonesystem/app/scripts/watchdog.mjs',
    update: 'sudo /opt/phonesystem/app/scripts/update.sh',
    doc: '/opt/phonesystem/app/docs/deploy-centos10.md ("Being told when it breaks")',
  };
  const running = { installed: true, active: true, state: 'active', since: new Date(ago(30 * 24 * 60 * MINUTE)) };
  const smtp = { configured: true, name: 'smtp', describe: 'smtp.example.test:587' };
  const view = (change = {}) => ({
    status: 'working', installed: true, headline: '', fix: null, ran_at: ago(2 * MINUTE), age_seconds: 120, host: 'pbx1',
    summary: { ok: 9, warn: 0, fail: 0, skip: 1 }, checks: [], routes: [], waiting_to_send: 0, ...change,
  });
  const SET = { ALERT_EMAIL: 'owner@phones.test', MAIL_FROM: 'Skyway <no-reply@phones.test>', WATCHDOG_PING_URL: 'https://hc-ping.test/abc-123-def' };

  function lines({ timer = running, v = view(), env = SET, mail = smtp, systemd = true } = {}) {
    const out = watchdogChecks({ now, systemd, timer, view: v, settings: watchdogSettings({ env, serverDir: '/opt/phonesystem/app/server' }), mail, cmd });
    for (const line of out) {
      assert.ok(['ok', 'warn', 'bad'].includes(line.level), line.name);
      if (line.level !== 'ok') assert.ok(line.fix && line.fix.length > 10, `${line.name} says what to type next`);
    }
    return Object.fromEntries(out.map((line) => [line.name, line]));
  }

  test('everything set and running: four lines, all fine', () => {
    const all = lines();
    assert.deepEqual(Object.keys(all), ['Watchdog timer', 'Watchdog last run', 'Watchdog alerts', 'Watchdog outside check']);
    assert.deepEqual(Object.values(all).map((l) => l.level), ['ok', 'ok', 'ok', 'ok']);
    assert.match(all['Watchdog last run'].detail, /2 minutes ago: 9 working/);
    assert.match(all['Watchdog alerts'].detail, /email to owner@phones\.test \(through smtp\.example\.test:587\)/);
    assert.match(all['Watchdog outside check'].detail, /hc-ping\.test is visited after every run that finds nothing broken/);
    assert.doesNotMatch(JSON.stringify(all), /abc-123-def/, 'the outside check\'s address is a credential');
  });

  test('the timer: not installed is something the update puts right; switched off is a fault', () => {
    const none = lines({ timer: { installed: false }, v: view({ status: 'not_installed', installed: false, ran_at: null, age_seconds: null }) });
    assert.equal(none['Watchdog timer'].level, 'warn');
    assert.match(none['Watchdog timer'].fix, /update\.sh installs it/);
    const off = lines({ timer: { installed: true, active: false, state: 'switched off' } });
    assert.equal(off['Watchdog timer'].level, 'bad');
    assert.match(off['Watchdog timer'].detail, /switched off -- nothing is being checked/);
    assert.equal(off['Watchdog timer'].fix, 'sudo systemctl enable --now phonesystem-watchdog.timer');
    assert.equal(lines({ systemd: false, timer: {} })['Watchdog timer'].level, 'warn');
  });

  test('the last run: never, in the first minutes, is not yet a fault; never after that is', () => {
    const never = view({ status: 'never', ran_at: null, age_seconds: null });
    const young = lines({ timer: { ...running, since: new Date(ago(3 * MINUTE)) }, v: never });
    assert.equal(young['Watchdog last run'].level, 'warn');
    assert.match(young['Watchdog last run'].detail, /has not run yet/);
    const old = lines({ v: never });
    assert.equal(old['Watchdog last run'].level, 'bad');
    assert.match(old['Watchdog last run'].detail, /never run/);
    assert.match(old['Watchdog last run'].fix, /^sudo systemctl start phonesystem-watchdog/);
  });

  test('the last run: stopped is a fault, and one it is reporting on is said', () => {
    const stale = lines({ v: view({ status: 'stale', age_seconds: 3 * 3600 }) });
    assert.equal(stale['Watchdog last run'].level, 'bad');
    assert.match(stale['Watchdog last run'].detail, /3 hours ago, and it should run every five minutes/);
    const reporting = lines({ v: view({ status: 'problems', summary: { ok: 8, warn: 0, fail: 1, skip: 1 }, checks: [{ level: 'fail', title: 'The carrier trunk is down', name: 'The carrier trunk' }] }) });
    assert.equal(reporting['Watchdog last run'].level, 'ok', 'that it found something is the watchdog working');
    assert.match(reporting['Watchdog last run'].detail, /it is reporting: The carrier trunk is down/);
    assert.equal(lines({ v: view({ status: 'unreadable', headline: 'could not be understood', fix: 'x'.repeat(20) }) })['Watchdog last run'].level, 'warn');
  });

  test('NO ADDRESS SET AT ALL is a failure in plain words, with what to type', () => {
    for (const env of [{}, { MAIL_FROM: 'Skyway <no-reply@example.com>' }, { ALERT_EMAIL: 'you@example.com' }, { ALERT_EMAIL: 'the owner' }]) {
      const line = lines({ env })['Watchdog alerts'];
      assert.equal(line.level, 'bad', JSON.stringify(env));
      assert.match(line.detail, /NO ADDRESS IS SET FOR ALERTS/);
      assert.match(line.detail, /nobody will be told/);
      assert.match(line.fix, /Set ALERT_EMAIL=you@yourdomain in server\/\.env/);
      assert.match(line.fix, /sudo node \/opt\/phonesystem\/app\/scripts\/watchdog\.mjs --test-alert/);
    }
  });

  test('an address with no way to send to it is a failure too', () => {
    const none = lines({ mail: { configured: false, name: 'none' } })['Watchdog alerts'];
    assert.equal(none.level, 'bad');
    assert.match(none.detail, /addressed to owner@phones\.test, but the portal has no mail transport set up/);
    const file = lines({ mail: { configured: true, name: 'file', describe: '/opt/phonesystem/data/outbox' } })['Watchdog alerts'];
    assert.equal(file.level, 'bad');
    assert.match(file.detail, /only written to a file on this server \(MAIL_DRIVER=file\)/);
    // The mail module could not even be loaded.
    assert.equal(lines({ mail: {} })['Watchdog alerts'].level, 'bad');
  });

  test('only the address the portal sends from is a warning: it works, and probably nobody reads it', () => {
    const line = lines({ env: { MAIL_FROM: 'Skyway <no-reply@phones.test>', WATCHDOG_PING_URL: SET.WATCHDOG_PING_URL } })['Watchdog alerts'];
    assert.equal(line.level, 'warn');
    assert.match(line.detail, /no-reply@phones\.test only because that is MAIL_FROM/);
    assert.match(line.fix, /Set ALERT_EMAIL=/);
  });

  test('a webhook is a route by itself; a setting that is wrong and a send that failed are warnings', () => {
    const hook = lines({ env: { ALERT_WEBHOOK_URL: 'https://hooks.slack.test/services/T0/B0/tokentoken', WATCHDOG_PING_URL: SET.WATCHDOG_PING_URL }, mail: {} })['Watchdog alerts'];
    assert.equal(hook.level, 'ok');
    assert.match(hook.detail, /a webhook at hooks\.slack\.test/);
    assert.doesNotMatch(hook.detail, /tokentoken/);
    const plain = lines({ env: { ...SET, ALERT_WEBHOOK_URL: 'http://hooks.example.test/x' } })['Watchdog alerts'];
    assert.equal(plain.level, 'warn');
    assert.match(plain.detail, /ALERT_WEBHOOK_URL/);
    const text_ = lines({ env: { ...SET, ALERT_SMS: '+14155550123' } })['Watchdog alerts'];
    assert.equal(text_.level, 'warn');
    assert.match(text_.detail, /ALERT_SMS is set, but the portal's texting provider is "simulated"/);
    const failed = lines({ v: view({ routes: [{ route: 'email', configured: true, last_error: '535 authentication failed' }] }) })['Watchdog alerts'];
    assert.equal(failed.level, 'warn');
    assert.match(failed.detail, /the last email could not be sent: 535 authentication failed/);
  });

  test('no outside check is a warning that says what it means', () => {
    const line = lines({ env: { ALERT_EMAIL: 'owner@phones.test' } })['Watchdog outside check'];
    assert.equal(line.level, 'warn');
    assert.match(line.detail, /if this server dies -- no power, no network -- nothing will tell you/);
    assert.match(line.fix, /WATCHDOG_PING_URL in server\/\.env/);
    const wrong = lines({ env: { ...SET, WATCHDOG_PING_URL: 'hc-ping.test/abc' } })['Watchdog outside check'];
    assert.equal(wrong.level, 'bad');
    const down = lines({ v: view({ routes: [{ route: 'ping', configured: true, last_error: 'hc-ping.test answered 404' }] }) })['Watchdog outside check'];
    assert.equal(down.level, 'warn');
    assert.match(down.detail, /answered 404/);
  });

  test('what WATCHDOG_IGNORE leaves alone is a warning, said only when set, and a name it does not know is said too', () => {
    assert.equal(lines()['Watchdog ignored checks'], undefined);
    const set = lines({ env: { ...SET, WATCHDOG_IGNORE: 'backups,trunk-7' } });
    const line = set['Watchdog ignored checks'];
    assert.equal(line.level, 'warn');
    assert.match(line.detail, /WATCHDOG_IGNORE says never to send anything about backups, trunk-7: when one of those breaks, it is shown on the Security page and nobody is told/);
    assert.match(line.fix, /Take it out of WATCHDOG_IGNORE in server\/\.env/);
    assert.equal(set['Watchdog alerts'].level, 'ok', 'where alerts go is not what is wrong');
    const typo = lines({ env: { ...SET, WATCHDOG_IGNORE: 'backup' } });
    assert.match(typo['Watchdog ignored checks'].detail, /WATCHDOG_IGNORE names "backup", which is not something the watchdog checks/);
    assert.match(typo['Watchdog ignored checks'].fix, /Correct WATCHDOG_IGNORE/);
    assert.equal(typo['Watchdog alerts'].level, 'ok');
    // What it is reporting says which of it is left alone.
    const reporting = lines({ env: { ...SET, WATCHDOG_IGNORE: 'trunks' }, v: view({ status: 'problems', checks: [{ level: 'fail', title: 'The carrier trunk is down', ignored: true }] }) });
    assert.match(reporting['Watchdog last run'].detail, /it is reporting: The carrier trunk is down \(left alone: WATCHDOG_IGNORE\)/);
  });

  test('the doctor has the section, after Backups, asking systemd about the right unit', () => {
    const doctor = text('scripts/asterisk-doctor.mjs');
    const at = doctor.indexOf('// The watchdog: whether anything is watching');
    assert.ok(at > doctor.indexOf('// Backups: whether there is a copy of any of this anywhere'));
    const section = doctor.slice(at, doctor.indexOf('// Handsets on an unencrypted transport', at));
    assert.match(section, /systemctl\('is-enabled', 'phonesystem-watchdog\.timer'\)/);
    assert.match(section, /systemctl\('is-active', 'phonesystem-watchdog\.timer'\)/);
    assert.match(section, /watchdogChecks\(\{/);
    assert.match(section, /watchdogView\(\{/);
    assert.match(section, /say\[r\.level\]\(r\.name, r\.detail, r\.fix\)/);
  });
});

// -------------------------------------------------------------- documents ---

describe('the documents', () => {
  test('server/.env.example has every setting, each commented out: none has to be set', () => {
    const example = text('server/.env.example');
    for (const name of ['ALERT_EMAIL', 'ALERT_SMS', 'ALERT_WEBHOOK_URL', 'WATCHDOG_PING_URL', 'WATCHDOG_IGNORE', 'WATCHDOG_STATE_FILE']) {
      assert.match(example, new RegExp(`^#${name}=`, 'm'), `${name} is not in server/.env.example`);
    }
    // Copied as it is, the example sets none of them: an example address
    // must not become where a real server's alerts go.
    const parsed = parseEnv(example);
    for (const name of ['ALERT_EMAIL', 'ALERT_SMS', 'ALERT_WEBHOOK_URL', 'WATCHDOG_PING_URL', 'WATCHDOG_IGNORE', 'WATCHDOG_STATE_FILE']) assert.equal(parsed[name], undefined, name);
    const settings = watchdogSettings({ env: parsed, serverDir: SERVER });
    assert.deepEqual(settings.email.to, [], 'the example\'s own MAIL_FROM is not somebody to alert');
    assert.deepEqual(settings.problems, []);
    assert.match(example, /sudo node scripts\/watchdog\.mjs --test-alert/);
  });

  test('the deploy guide says what is watched, how to set where alerts go, how to test, and what it cannot do', () => {
    const guide = text('docs/deploy-centos10.md');
    const at = guide.indexOf('## 9.5 Being told when it breaks');
    assert.ok(at > 0);
    const section = guide.slice(at, guide.indexOf('## 10. Upgrades'));
    for (const watched of ['The portal', 'Asterisk', 'The carrier trunk', 'Registered phones', 'Disk space', 'Certificates', 'Configuration sync', 'Backups', 'fail2ban']) {
      assert.ok(section.includes(`| ${watched} |`), `${watched} is not in the table of what is watched`);
    }
    for (const setting of ['ALERT_EMAIL', 'ALERT_SMS', 'ALERT_WEBHOOK_URL', 'WATCHDOG_PING_URL', 'WATCHDOG_IGNORE']) assert.ok(section.includes(`\`${setting}\``), setting);
    // Every name WATCHDOG_IGNORE takes is in the guide.
    for (const id of CHECK_IDS) assert.ok(section.includes(`\`${id}\``), `${id} is not named in the guide`);
    assert.match(section, /sudo node \/opt\/phonesystem\/app\/scripts\/watchdog\.mjs --test-alert/);
    assert.match(section, /sudo node \/opt\/phonesystem\/app\/scripts\/watchdog\.mjs --once --verbose/);
    assert.match(section, /You still need a\ncheck from outside/);
    assert.match(section, /two runs in a row/);
    assert.match(section, /every six hours/);
    // The thresholds in the guide are the ones in the code.
    assert.match(section, /below 15% free and broken below 7%/);
    assert.match(section, /under 21 days \(warning\) or 7 \(broken\)/);
    // And the pre-flight list sends the owner there.
    assert.match(guide.slice(guide.indexOf('## 9. Before you take real calls'), at), /watchdog\.mjs --test-alert/);
  });
});
