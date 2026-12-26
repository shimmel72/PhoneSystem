import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * What the replication installer says, and whether it is so.
 *
 * It used to unpack a program with no service to run it, throw away the error
 * from starting that service, and point the program at a database file the
 * portal does not use.
 *
 * The script is the real one with /etc moved into a scratch directory, and
 * the commands that would touch this machine replaced by stand-ins.
 */
const ROOT = path.join(import.meta.dirname, '..', '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-install-'));
const etc = path.join(dir, 'etc');
const state = path.join(dir, 'state');
const db = path.join(dir, 'data', 'portal.db');
const unit = path.join(etc, 'systemd', 'system', 'litestream.service');
const script = path.join(dir, 'install-ha.sh');
const has = (name) => fs.existsSync(path.join(state, name));
const set = (name) => fs.writeFileSync(path.join(state, name), '');

before(async () => {
  for (const d of ['bin', 'data']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  const { default: Database } = await import('better-sqlite3');
  const made = new Database(db);
  made.pragma('journal_mode = WAL');
  made.exec('CREATE TABLE t (x)');
  made.close();
  fs.writeFileSync(path.join(dir, 'env'), `DB_PATH="${db}"\n`);
  fs.writeFileSync(
    script,
    fs.readFileSync(path.join(ROOT, 'deploy', 'ha', 'install-ha.sh'), 'utf8')
      .replace(/^REPO=.*$/m, `REPO='${ROOT}'`)
      .replaceAll('/etc/', `${etc}/`)
      .replaceAll('/run/systemd/system', dir)
      .replaceAll('/.dockerenv', '/nonexistent').replaceAll('/run/.containerenv', '/nonexistent').replaceAll('/proc/1/cgroup', '/nonexistent')
      .replaceAll(' -o root -g root', ''),
  );
  const bin = (name, body) => fs.writeFileSync(path.join(dir, 'bin', name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  bin('id', 'echo 0');
  bin('sleep', 'exit 0');
  bin('systemd-detect-virt', 'exit 1');
  bin('journalctl', 'echo "the reason, from the journal"');
  bin('systemctl', `cd '${state}'; v="$1"; shift; [ "$1" = --quiet ] && shift; [ "$1" = --now ] && shift
case "$v" in
  --version) echo 'systemd 255 (255.4)' ;;
  cat) [ -f '${unit}' ] ;;
  enable) [ -f '${unit}' ] || { echo 'Failed to enable unit: Unit file litestream.service does not exist.' >&2; exit 1; }
    touch started; [ -f dies ] || touch running ;;
  is-active) [ -f running ] ;;
esac`);
  bin('litestream', `cd '${state}'
[ "$1" = version ] && echo v0.3.13
[ "$1" = snapshots ] && { echo 'replica generation index size created'; { [ -f theirs ] || { [ -f running ] && [ ! -f badbucket ]; }; } && echo 's3 1 0 1 now'; }
exit 0`);
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));
beforeEach(() => {
  fs.rmSync(state, { recursive: true, force: true });
  fs.rmSync(etc, { recursive: true, force: true });
  fs.mkdirSync(state);
  fs.mkdirSync(etc);
});

const env = { PATH: `${path.join(dir, 'bin')}:${path.dirname(process.execPath)}:${process.env.PATH}`, HOME: dir, PHONESYSTEM_ENV_FILE: path.join(dir, 'env'), PHONESYSTEM_HA_CONFIG: path.join(etc, 'phonesystem', 'ha.json') };
const install = (...args) => {
  const r = spawnSync('bash', [script, ...args], { env, encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr };
};
const configured = () => {
  install('--litestream');
  const conf = path.join(etc, 'litestream.yml');
  fs.writeFileSync(conf, fs.readFileSync(conf, 'utf8').replaceAll('YOUR-BUCKET', 'a-bucket'));
};

describe('setting up replication', () => {
  test('the settings it writes name the database the server uses', () => {
    const r = install('--litestream');
    assert.equal(r.code, 1);
    assert.match(r.out, /still says YOUR-BUCKET/);
    assert.match(fs.readFileSync(path.join(etc, 'litestream.yml'), 'utf8'), new RegExp(`- path: ${db}$`, 'm'));
  });

  test('installs a service, starts it, and says so once a copy is there', () => {
    configured();
    const r = install('--litestream');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /bucket holds a copy/);
    const text = fs.readFileSync(unit, 'utf8');

    assert.ok(text.includes(`${ROOT}/scripts/ha.mjs may-run`));
    assert.ok(text.includes(`ExecStart=${path.join(dir, 'bin', 'litestream')} replicate`));
  });

  test('a service that does not stay up is a failure, with the reason', () => {
    configured();
    set('dies');
    const r = install('--litestream');
    assert.equal(r.code, 1);
    assert.match(r.out, /NOTHING is being replicated/);
    assert.match(r.out, /the reason, from the journal/);
  });

  test('one that runs and copies nothing is a failure too', () => {
    configured();
    set('badbucket');
    const r = install('--litestream');
    assert.equal(r.code, 1);
    assert.match(r.out, /has copied nothing yet/);
  });

  test('a service somebody else installed is left as it is', () => {
    configured();
    fs.mkdirSync(path.dirname(unit), { recursive: true });
    fs.writeFileSync(unit, 'theirs\n');
    assert.equal(install('--litestream').code, 0);
    assert.equal(fs.readFileSync(unit, 'utf8'), 'theirs\n');
  });

  test('never started over another server\'s copy, nor on a standby', () => {
    configured();
    set('theirs');
    const r = install('--litestream');
    assert.equal(r.code, 1);
    assert.match(r.out, /a copy that this server did not make/);
    assert.ok(!has('started'));
    const standby = install('--litestream', '--standby');
    assert.equal(standby.code, 0, standby.out);
    assert.ok(!has('started'));
    assert.ok(fs.existsSync(unit));
  });
});

test('a single server is not made one of a pair by anything but --failover', () => {
  configured();
  install('--litestream');
  assert.ok(!fs.existsSync(path.join(etc, 'phonesystem')));
  assert.ok(!fs.existsSync(path.join(etc, 'systemd', 'system', 'phonesystem.service.d')));
});
