import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { databasePath } from '../src/lib/db-path.js';

/**
 * Two servers and one phone system, with both servers on this machine.
 *
 * Each is a directory: its own database, settings, run directory, and a
 * stand-in for systemctl that keeps its units' state and asks the same
 * question before a start that the real drop-in asks. The shared directory
 * and the replicated copy are directories too. The guard, the promotion, the
 * notify hook and the health check are the real ones, as processes.
 *
 * What has to hold above everything: at no moment is the portal running on
 * both. A watcher looks every few milliseconds, through every test here.
 *
 * What this cannot show is a real network: keepalived moving an address,
 * phones registering again, a mount that hangs.
 */
const ROOT = path.join(import.meta.dirname, '..', '..');
const HA = path.join(ROOT, 'scripts', 'ha.mjs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-pair-'));
const bucket = path.join(dir, 'bucket.db');
const mount = path.join(dir, 'shared');
// The real thing is 5, 30 and 45 seconds.
const TIMING = { beatMs: 200, staleMs: 2_000, settleMs: 2_500 };
const KEY = crypto.randomBytes(32).toString('hex');
const base = Object.fromEntries(['PATH', 'HOME', 'TMPDIR'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));

const active = (n) => fs.existsSync(path.join(n.units, 'phonesystem.service'));
const copying = (n) => fs.existsSync(path.join(n.units, 'litestream.service'));

function makeNode(name) {
  const at = path.join(dir, name);
  const n = { name, at, units: path.join(at, 'units'), db: path.join(at, 'data', 'phonesystem.db'), config: path.join(at, 'etc', 'ha.json'), run: path.join(at, 'run'), guard: null };
  for (const d of [n.units, path.dirname(n.db), path.join(at, 'bin'), n.run]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(at, 'env'), `DB_PATH=${n.db}\nSECRET_KEY=${KEY}\n`);
  n.env = {
    ...base, PATH: `${path.join(at, 'bin')}:${base.PATH}`, PHONESYSTEM_HA_CONFIG: n.config, PHONESYSTEM_HA_RUN_DIR: n.run,
    PHONESYSTEM_ENV_FILE: path.join(at, 'env'), LITESTREAM_CONFIG: path.join(at, 'litestream.yml'),
  };
  const sets = Object.entries(n.env).map(([k, v]) => `export ${k}='${v}'`).join('\n');
  const script = (file, body) => fs.writeFileSync(path.join(at, 'bin', file), `#!/bin/bash\n${sets}\n${body}\n`, { mode: 0o755 });
  // Starting the copier sends the database; so does stopping it, which is
  // what litestream does on its way out.
  script('systemctl', `
U='${n.units}'
send() { [ -f "$U/broken-copier" ] || cp '${n.db}' '${bucket}.tmp-${name}' 2>/dev/null && mv '${bucket}.tmp-${name}' '${bucket}'; }
verb="$1"; shift; [ "$1" = --no-block ] && shift
[ "$verb" = is-active ] && { [ -e "$U/$1" ] && echo active || { echo inactive; exit 3; }; exit 0; }
[ "$verb" = cat ] && exit 0
case "$verb $1" in
  "start phonesystem.service"|"start litestream.service")
    '${process.execPath}' '${HA}' may-run >> "$U/log" || exit 0
    touch "$U/$1"; [ "$1" = litestream.service ] && send ;;
  "stop litestream.service") [ -e "$U/$1" ] && send; rm -f "$U/$1" ;;
  "stop phonesystem.service") [ -e "$U/slow" ] && sleep "$(cat "$U/slow")"; [ -e "$U/hang" ] || rm -f "$U/$1" ;;
  "start phonesystem-ha-promote.service") ( '${process.execPath}' '${HA}' promote >> "$U/log" 2>&1 & ) ;;
esac
exit 0`);
  script('litestream', `[ "$1" = restore ] && { [ -f '${bucket}' ] && cp '${bucket}' "$5" || { echo 'no matching backups found' >&2; exit 1; }; }`);
  return n;
}

const run = (n, ...args) =>
  new Promise((resolve) => {
    execFile(process.execPath, [HA, ...args], { env: n.env, encoding: 'utf8' }, (err, stdout, stderr) => resolve({ code: err ? err.code ?? 1 : 0, out: stdout + stderr }));
  });

function startGuard(n) {
  // A process group of its own, so that the whole server can be switched off.
  n.guard = spawn(process.execPath, [HA, 'guard'], { env: n.env, detached: true, stdio: ['ignore', fs.openSync(path.join(n.units, 'log'), 'a'), 'inherit'] });
  fs.writeFileSync(path.join(n.units, 'phonesystem-ha.service'), '');
}
/** The guard ending takes the portal and the copier with it, as BindsTo does. */
async function stopGuard(n, signal = 'SIGTERM') {
  if (!n.guard) return;
  if (n.guard.exitCode === null && n.guard.signalCode === null) {
    const gone = new Promise((r) => n.guard.once('exit', r));
    n.guard.kill(signal);
    n.guard.kill('SIGCONT'); // one a test has frozen
    await gone;
  }
  n.guard = null;
  for (const u of ['phonesystem-ha', 'phonesystem', 'litestream']) fs.rmSync(path.join(n.units, `${u}.service`), { force: true });
}
/**
 * The whole machine off, and what is in /run gone with it. Everything the
 * guard had started goes too: a `systemctl start` left behind by a server
 * that is off used to finish a moment later, and "start" its copier there.
 */
async function powerOff(n) {
  const group = n.guard?.pid;
  if (group) process.kill(-group, 'SIGKILL');
  await stopGuard(n, 'SIGKILL');
  fs.rmSync(n.run, { recursive: true, force: true });
  fs.mkdirSync(n.run);
}

const until = async (what, fn, ms = 25_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await sleep(25);
  }
  assert.fail(`never happened: ${what}\n${[a, b].map((n) => `--- ${n.name}\n${fs.readFileSync(path.join(n.units, 'log'), 'utf8')}`).join('\n')}`);
};
const change = (n, what) => {
  const db = new Database(n.db);
  db.prepare('INSERT INTO audit_log (action) VALUES (?)').run(what);
  db.close();
};
const changes = (file) => {
  const db = new Database(file, { readonly: true });
  try {
    return db.prepare('SELECT action FROM audit_log ORDER BY id').all().map((r) => r.action);
  } finally {
    db.close();
  }
};
// The hook with the paths put into it that the installer puts into it.
const vrrp = (n, state) => {
  const hook = path.join(n.at, 'notify');
  const text = fs.readFileSync(path.join(ROOT, 'deploy', 'ha', 'ha-notify.sh'), 'utf8');
  fs.writeFileSync(hook, text.replaceAll('/opt/phonesystem/app', ROOT).replaceAll('/usr/bin/node', process.execPath));
  execFileSync('sh', [hook, 'INSTANCE', 'PHONESYSTEM', state, '100'], { env: n.env });
};

let a;
let b;
let watcher;
const both = [];

before(async () => {
  fs.mkdirSync(mount);
  a = makeNode('alpha');
  b = makeNode('bravo');
  fs.writeFileSync(path.join(a.units, 'log'), '');
  fs.writeFileSync(path.join(b.units, 'log'), '');
  const db = new Database(a.db);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT); CREATE TABLE trunks (password TEXT)');
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', Buffer.from(KEY, 'hex'), iv);
  const body = Buffer.concat([c.update('secret'), c.final()]);
  db.prepare('INSERT INTO trunks VALUES (?)').run(`enc:v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${body.toString('base64')}`);
  db.close();
  change(a, 'first');
  // The portal is already running on alpha, as it is on the day this is set up.
  fs.writeFileSync(path.join(a.units, 'phonesystem.service'), '');
  fs.writeFileSync(path.join(a.units, 'litestream.service'), '');
  watcher = setInterval(() => {
    if ((active(a) && active(b)) || (copying(a) && copying(b))) both.push(new Date().toISOString());
  }, 5);
});
after(async () => {
  clearInterval(watcher);
  await stopGuard(a, 'SIGKILL');
  await stopGuard(b, 'SIGKILL');
  fs.rmSync(dir, { recursive: true, force: true });
});

const join = (n, as) => {
  // Timing is not an option anybody is offered; the tests set it in the file.
  const go = `const { join } = await import('${path.join(ROOT, 'scripts', 'lib', 'ha.mjs')}');
    await join({ as: '${as}', sharedDir: '${mount}', node: '${n.name}', dbPath: '${n.db}', notNetwork: true, timing: ${JSON.stringify(TIMING)} });`;
  return new Promise((resolve) => {
    execFile(process.execPath, ['--input-type=module', '-e', go], { env: n.env, encoding: 'utf8' }, (err, stdout, stderr) => resolve({ code: err ? 1 : 0, out: stdout + stderr }));
  });
};

describe('one rule for where the database is', () => {
  test('the failover tools, the backup and the server agree, DB_PATH set or not', async () => {
    const { backupSettings } = await import('../../scripts/lib/backup.mjs');
    const server = path.join(ROOT, 'server');
    const ask = (env) => execFileSync(process.execPath, [HA, 'db-path'], { env: { ...base, PHONESYSTEM_ENV_FILE: '/nonexistent', ...env }, encoding: 'utf8' }).trim();
    for (const [set, want] of [['', path.join(server, 'data', 'phonesystem.db')], ['./data/x.db', path.join(server, 'data', 'x.db')], ['/srv/p.db', '/srv/p.db']]) {
      assert.equal(databasePath({ DB_PATH: set }), want);
      assert.equal(ask({ DB_PATH: set }), want);
      assert.equal(backupSettings({ env: { DB_PATH: set }, serverDir: server }).dbPath, want);
    }
    const check = await new Promise((r) => execFile(process.execPath, [path.join(ROOT, 'scripts', 'ha-check.mjs')], { env: a.env, encoding: 'utf8' }, (_e, out) => r(out)));
    assert.match(check, new RegExp(`ok.*database\\s+${a.db}`, 's'));
    assert.doesNotMatch(check, /app\.db/);
  });

  test('no failover file names a database the server does not use', () => {
    for (const f of ['deploy/ha/litestream.yml', 'deploy/ha/install-ha.sh', 'scripts/ha-check.mjs']) {
      assert.doesNotMatch(fs.readFileSync(path.join(ROOT, f), 'utf8'), /data\/app\.db/, f);
    }
  });
});

describe('a single server', () => {
  test('every command does nothing and says so, and everything may run', async () => {
    const single = makeNode('single');
    fs.writeFileSync(path.join(single.units, 'log'), '');
    for (const verb of ['promote', 'release', 'pause', 'status', 'guard', 'leave']) {
      const r = await run(single, verb);
      assert.equal(r.code, 0, `${verb}: ${r.out}`);
      assert.match(r.out, /single server/, verb);
    }
    assert.equal((await run(single, 'may-run')).code, 0);
    vrrp(single, 'MASTER');
    assert.deepEqual(fs.readdirSync(single.run), [], 'the hook left something behind');
    assert.deepEqual(fs.readdirSync(single.units), ['log'], 'something was started');
  });

  test('a damaged configuration is not taken for a single server', async () => {
    const broken = makeNode('broken');
    fs.mkdirSync(path.dirname(broken.config), { recursive: true });
    fs.writeFileSync(broken.config, '{');
    const r = await run(broken, 'may-run');
    assert.equal(r.code, 1);
    assert.match(r.out, /damaged/);
  });
});

describe('becoming a pair', () => {
  test('a directory that is not on shared storage is refused', async () => {
    const r = await run(a, 'join', '--active', '--shared', mount);
    assert.equal(r.code, 1);
    assert.match(r.out, /filesystem of this server's own/);
    assert.ok(!fs.existsSync(a.config));
  });

  test('the standby is refused until it sees the active one\'s claim moving', async () => {
    assert.match((await join(b, 'standby')).out, /holds no claim/);
    assert.equal((await join(a, 'active')).code, 0);
    const early = await join(b, 'standby');
    assert.equal(early.code, 1);
    assert.match(early.out, /not being renewed/);
    startGuard(a);
    await until('alpha confirms', async () => (await run(a, 'may-run')).code === 0);
    assert.ok(active(a), 'the running portal was never stopped');
    const ok = await join(b, 'standby');
    assert.equal(ok.code, 0, ok.out);
    startGuard(b);
    await until('bravo stands by', () => fs.existsSync(path.join(b.run, 'role')));
    assert.equal(fs.readFileSync(path.join(b.run, 'role'), 'utf8').trim(), 'standby');
  });

  test('nothing can be started on the standby, by hand or at boot', () => {
    execFileSync(path.join(b.at, 'bin', 'systemctl'), ['start', 'phonesystem.service']);
    execFileSync(path.join(b.at, 'bin', 'systemctl'), ['start', 'litestream.service']);
    assert.ok(!active(b) && !copying(b));
  });
});

describe('the health check', () => {
  const healthy = (n) => {
    // Asterisk answers; whether the portal does is for the check to ask or not.
    fs.writeFileSync(path.join(n.at, 'bin', 'asterisk'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(n.at, 'bin', 'curl'), `#!/bin/sh\n[ -e '${n.units}/phonesystem.service' ]\n`, { mode: 0o755 });
    try {
      execFileSync('sh', [path.join(ROOT, 'deploy', 'ha', 'ha-check.sh')], { env: n.env });
      return true;
    } catch {
      return false;
    }
  };

  test('a standby is healthy without a portal, and the active server is not', async () => {
    assert.ok(healthy(b), 'or the address could never move to it');
    assert.ok(healthy(a));
    fs.rmSync(path.join(a.units, 'phonesystem.service'));
    assert.ok(!healthy(a));
    await run(a, 'pause');
    assert.ok(healthy(a), 'unless somebody is working on it');
    await run(a, 'resume');
    fs.writeFileSync(path.join(a.units, 'phonesystem.service'), '');
    // One that was refused lets the address go, and is a candidate again later.
    const role = path.join(b.run, 'role');
    fs.writeFileSync(role, `refused ${Date.now()}\n`);
    assert.ok(!healthy(b));
    fs.writeFileSync(role, `refused ${Date.now() - 61_000}\n`);
    assert.ok(healthy(b));
    fs.writeFileSync(role, 'standby\n');
  });

  test('on a single server it asks for both, as it always has', () => {
    const single = { ...a, env: { ...a.env, PHONESYSTEM_HA_CONFIG: '/nonexistent' } };
    assert.ok(healthy(single));
    const other = makeNode('lonely');
    assert.ok(!healthy(other));
  });
});

describe('failing over', () => {
  test('refused while the active server is alive and has the address', async () => {
    vrrp(a, 'MASTER');
    vrrp(b, 'MASTER'); // the two cannot see each other, and each thinks it is alone
    await until('bravo gives up', () => fs.readFileSync(path.join(b.run, 'role'), 'utf8').startsWith('refused'));
    assert.ok(active(a) && !active(b));
    // Said after the role is written: on a busy machine the test is here first.
    await until('it says why', () => /alpha is running and has not handed over/.test(fs.readFileSync(path.join(b.units, 'log'), 'utf8')));
  });

  test('handed over with every change when the active server has lost the address', async () => {
    change(a, 'just before');
    // Its portal takes longer to stop than bravo waits before it calls a
    // silent server dead. It is not silent while it does.
    fs.writeFileSync(path.join(a.units, 'slow'), String(1.5 * TIMING.staleMs / 1000));
    vrrp(a, 'FAULT');
    vrrp(b, 'MASTER');
    await until('bravo serves', () => active(b));
    fs.rmSync(path.join(a.units, 'slow'));
    assert.ok(!active(a) && !copying(a));
    assert.deepEqual(changes(b.db), ['first', 'just before']);
    assert.match(fs.readFileSync(path.join(b.units, 'log'), 'utf8'), /alpha has stopped and handed over/);
  });

  test('taken over when the active server dies, and the dead one does not serve when it comes back', async () => {
    change(b, 'on bravo');
    execFileSync(path.join(b.at, 'bin', 'systemctl'), ['stop', 'litestream.service']); // the bucket has it
    fs.writeFileSync(path.join(b.units, 'litestream.service'), '');
    await sleep(3 * TIMING.beatMs);
    await powerOff(b);
    vrrp(a, 'MASTER');
    await until('alpha serves', () => active(a));
    assert.deepEqual(changes(a.db), ['first', 'just before', 'on bravo']);
    assert.ok(fs.readdirSync(path.dirname(a.db)).some((f) => f.includes('.before-')), 'the old database was kept');

    // Bravo boots with its old database, and its units enabled.
    startGuard(b);
    execFileSync(path.join(b.at, 'bin', 'systemctl'), ['start', 'phonesystem.service']);
    await sleep(6 * TIMING.beatMs);
    assert.ok(!active(b));
    assert.ok(active(a));
  });

  test('a server that froze and wakes after the other took over stops itself', async () => {
    vrrp(b, 'BACKUP');
    a.guard.kill('SIGSTOP');
    // Its portal is frozen with it, as the whole machine is.
    fs.rmSync(path.join(a.units, 'phonesystem.service'));
    fs.rmSync(path.join(a.units, 'litestream.service'));
    fs.rmSync(path.join(b.units, 'log'));
    fs.writeFileSync(path.join(b.units, 'log'), '');
    const r = await run(b, 'promote');
    assert.equal(r.code, 0, r.out);
    await until('bravo serves', () => active(b));
    a.guard.kill('SIGCONT');
    await until('alpha knows', () => fs.readFileSync(path.join(a.run, 'role'), 'utf8').trim() === 'standby');
    assert.ok(!fs.existsSync(path.join(a.run, 'active')));
    assert.ok(!active(a));
  });
});

describe('when it is not certain, nothing starts', () => {
  test('a copy that is behind is refused, and taken only when told to', async () => {
    fs.copyFileSync(bucket, `${bucket}.keep`);
    fs.writeFileSync(path.join(b.units, 'broken-copier'), ''); // replication has silently stopped
    change(b, 'never copied');
    await sleep(3 * TIMING.beatMs);
    await powerOff(b);
    let r = await run(a, 'promote');
    assert.equal(r.code, 1);
    assert.match(r.out, /at least 1 recorded change\(s\) are not in it/);
    assert.ok(!active(a));
    r = await run(a, 'promote', '--accept-older-copy');
    assert.equal(r.code, 0, r.out);
    await until('alpha serves', () => active(a));
    fs.rmSync(path.join(b.units, 'broken-copier'));
  });

  test('a copy the key here does not open is refused, and the server that served last can have it back', async () => {
    startGuard(b);
    await until('bravo stands by', () => fs.existsSync(path.join(b.run, 'role')));
    fs.writeFileSync(path.join(b.at, 'env'), `DB_PATH=${b.db}\nSECRET_KEY=${'0'.repeat(64)}\n`);
    change(a, 'before a bad handover');
    assert.equal((await run(a, 'release')).code, 0);
    assert.ok(!active(a));
    const r = await run(b, 'promote');
    assert.equal(r.code, 1);
    assert.match(r.out, /encryption key on this server does not open/);
    assert.ok(!active(b));
    fs.writeFileSync(path.join(b.at, 'env'), `DB_PATH=${b.db}\nSECRET_KEY=${KEY}\n`);

    fs.rmSync(bucket); // and the bucket cannot be reached either
    const back = await run(a, 'promote');
    assert.equal(back.code, 0, back.out);
    assert.match(back.out, /its own database is the newest/);
    await until('alpha serves again', () => active(a));
    assert.equal(changes(a.db).at(-1), 'before a bad handover');
  });

  test('without the shared directory, no promotion; and the active server stops itself', async () => {
    fs.renameSync(mount, `${mount}.gone`);
    const r = await run(b, 'promote', '--other-server-is-off');
    assert.equal(r.code, 1);
    assert.match(r.out, /holds no claim.*mounted/s);
    // An empty directory where the mount was is what alpha sees: no claim.
    await until('alpha stops', () => !active(a));
    fs.renameSync(`${mount}.gone`, mount);
    await until('and starts again when it is back', () => active(a));
  });

  test('a shared directory that gives errors is waited for a little, and then the same', async () => {
    const real = path.join(mount, 'phonesystem-ha');
    fs.renameSync(real, `${real}.gone`);
    fs.writeFileSync(real, ''); // every read under it now fails, and says nothing about the claim
    await sleep(TIMING.staleMs / 3);
    assert.ok(active(a), 'a moment without storage is not a failure');
    // Before the other side would call it dead.
    await until('alpha stops', () => !active(a), TIMING.staleMs);
    await until('and says why', () => fs.readFileSync(path.join(a.run, 'role'), 'utf8').trim() === 'storage');
    fs.rmSync(real);
    fs.renameSync(`${real}.gone`, real);
    await until('and starts again', () => active(a));
  });

  test('a portal that will not stop is never handed over from', async () => {
    fs.writeFileSync(path.join(a.units, 'hang'), '');
    vrrp(a, 'FAULT');
    const r = await run(b, 'promote');
    assert.equal(r.code, 1, r.out);
    assert.ok(active(a) && !active(b));
    // Nor when each try takes longer than the wait for a silent server.
    fs.writeFileSync(path.join(a.units, 'slow'), String(1.5 * TIMING.staleMs / 1000));
    const slow = await run(b, 'promote');
    assert.equal(slow.code, 1, slow.out);
    assert.match(slow.out, /alpha is running and has not handed over/);
    assert.ok(active(a) && !active(b));
    fs.rmSync(path.join(a.units, 'slow'));
    vrrp(a, 'MASTER');
  });

  test('nor from one that froze, woke to find the claim gone, and cannot stop', async () => {
    await until('alpha is itself again', async () => (await run(a, 'may-run')).code === 0);
    // It can be read half-written, so what it says is looked for in the text.
    const claim = () => fs.readFileSync(path.join(mount, 'phonesystem-ha', 'claim.json'), 'utf8');
    a.guard.kill('SIGSTOP');
    const promotion = run(b, 'promote');
    await until('bravo has the claim', () => claim().includes('"node":"bravo"'));
    a.guard.kill('SIGCONT');
    const r = await promotion;
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /the other server is still running and has not stopped/);
    assert.ok(active(a) && !active(b));
    // Once it can stop it does, and it is the one to have the claim back.
    fs.rmSync(path.join(a.units, 'hang'));
    await until('alpha stops', () => !active(a));
    const back = await run(a, 'promote');
    assert.equal(back.code, 0, back.out);
    await until('alpha serves', () => active(a));
  });

  test('the override takes over at once, on the operator\'s word', async () => {
    await powerOff(a);
    execFileSync('cp', [a.db, bucket]);
    fs.rmSync(path.join(a.units, 'phonesystem.service'), { force: true });
    const r = await run(b, 'promote', '--other-server-is-off', '--accept-older-copy');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /OVERRIDE/);
    await until('bravo serves', () => active(b));
  });

  test('going back to a single server needs the same word', async () => {
    assert.equal((await run(b, 'leave')).code, 1);
    assert.ok(fs.existsSync(b.config));
    assert.equal((await run(b, 'leave', '--other-server-is-off')).code, 0);
    assert.equal((await run(b, 'may-run')).code, 0);
  });
});

test('at no moment in any of this were two portals, or two copiers, running', () => {
  assert.deepEqual(both, []);
});
