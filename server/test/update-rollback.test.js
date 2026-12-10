import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

/**
 * An update takes a copy of the database first, waits for the portal to
 * answer, and can be undone.
 *
 * scripts/update.sh used to pull, build and restart, and then ask systemd
 * two seconds later whether the unit was active. It took no copy of the
 * database, wrote down nowhere what it had come from, and had no way back.
 *
 * Run here as it is, from a clone of a fixture origin, with the steps that
 * install things on the host (the certificate hook, fail2ban, the timers --
 * each tested in its own file) left out, so that nothing here can touch this
 * machine. scripts/release.mjs is the real one, run by the real node behind
 * a stand-in that writes down that it was asked, against a database in a
 * scratch directory named by DB_PATH and a server/.env named by
 * PHONESYSTEM_ENV_FILE. sudo, id, npm, systemctl, journalctl and curl are
 * stood in for; git is the real one behind a stand-in that writes down what
 * it was asked. Everything any stand-in is asked lands, in order, in one
 * events file, which is how "before the pull" is told from "after".
 */

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const UPDATE = fs.readFileSync(path.join(ROOT, 'scripts/update.sh'), 'utf8');
const HOST_STEPS = UPDATE.indexOf("\n# ---- Asterisk's copy of the certificate\n");
const PUSH = UPDATE.indexOf('\n# ---- push to the switch\n');
// The update without the steps that install things on the host.
const SCRIPT = UPDATE.slice(0, HOST_STEPS + 1) + UPDATE.slice(PUSH + 1);
const COPY = /^phonesystem-\d{8}T\d{6}Z-([0-9a-f]{4,64}|unknown)\.db$/;

let dir;
let bin;

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const which = (cmd) => spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).stdout.trim();

const gitEnv = () => ({
  PATH: process.env.PATH,
  HOME: path.join(dir, 'home'),
  GIT_CONFIG_NOSYSTEM: '1',
  LC_ALL: 'C',
});

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8', env: gitEnv() });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/** Opens the database, does `work`, and closes it. */
function withDb(file, work) {
  const db = new Database(file);
  try {
    return work(db);
  } finally {
    db.close();
  }
}

const notes = (file) => withDb(file, (db) => db.prepare('SELECT text FROM notes ORDER BY rowid').all().map((r) => r.text));
const addNote = (file, text) => withDb(file, (db) => db.prepare('INSERT INTO notes (text) VALUES (?)').run(text));

/**
 * An origin, a deployment cloned from it, and a database for it.
 *
 * `script` is the deployment's update.sh; `release` whether its first commit
 * has scripts/release.mjs (a link to this repository's, so that it runs with
 * this repository's dependencies); `database` whether there is a database
 * yet.
 */
function deployment(name, { script = SCRIPT, release = true, database = true } = {}) {
  const t = path.join(dir, name);
  const origin = path.join(t, 'origin.git');
  const seed = path.join(t, 'seed');
  const app = path.join(t, 'app');
  const data = path.join(t, 'data');
  const dbFile = path.join(data, 'phonesystem.db');
  fs.mkdirSync(path.join(seed, 'scripts'), { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  git(t, 'init', '-q', '--bare', origin);
  git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  git(seed, 'init', '-q');
  git(seed, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  git(seed, 'config', 'user.name', 'Fixture');
  git(seed, 'config', 'user.email', 'fixture@example.test');
  fs.writeFileSync(path.join(seed, 'scripts/update.sh'), script, { mode: 0o755 });
  if (release) fs.symlinkSync(path.join(ROOT, 'scripts/release.mjs'), path.join(seed, 'scripts/release.mjs'));
  fs.writeFileSync(path.join(seed, 'README'), 'The deployment.\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-q', '-m', 'The deployment as it is');
  git(seed, 'remote', 'add', 'origin', origin);
  git(seed, 'push', '-q', 'origin', 'main');
  git(t, 'clone', '-q', origin, app);
  git(app, 'config', 'user.name', 'Fixture');
  git(app, 'config', 'user.email', 'fixture@example.test');

  const envFile = path.join(t, 'server.env');
  // What a real one holds that matters here, and a credential that must
  // never be printed.
  fs.writeFileSync(envFile, 'PORT=4999\nJWT_SECRET=never-printed-Zq7-0001\n', { mode: 0o600 });
  if (database) {
    withDb(dbFile, (db) => {
      db.pragma('journal_mode = WAL');
      db.exec('CREATE TABLE notes (text TEXT); CREATE TABLE tenants (id INTEGER PRIMARY KEY)');
      db.prepare('INSERT INTO tenants DEFAULT VALUES').run();
    });
    addNote(dbFile, 'there before the update');
  }

  const events = path.join(t, 'events');
  let commits = 0;
  return {
    t,
    app,
    seed,
    dbFile,
    data,
    log: path.join(data, 'releases.log'),
    copies: path.join(data, 'pre-update'),
    head: () => git(app, 'rev-parse', '--short', 'HEAD'),
    branch: () => git(app, 'rev-parse', '--abbrev-ref', 'HEAD'),
    /** A commit on the origin: a README change, or `files` ({ path: text }). Its short hash. */
    push(message, files = { README: `The deployment, change ${++commits}.\n` }) {
      for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(seed, file), text);
      git(seed, 'add', '-A');
      git(seed, 'commit', '-q', '-m', message);
      git(seed, 'push', '-q', 'origin', 'main');
      return git(seed, 'rev-parse', '--short=7', 'HEAD');
    },
    /** A tag on the origin, on `commit` (the newest on main if none). */
    tag(tagName, commit = 'HEAD') {
      git(seed, 'tag', tagName, commit);
      git(seed, 'push', '-q', 'origin', tagName);
    },
    /** The releases log, as rows of fields. */
    releases() {
      if (!fs.existsSync(path.join(data, 'releases.log'))) return [];
      return fs.readFileSync(path.join(data, 'releases.log'), 'utf8').trim().split('\n').map((l) => l.split('\t'));
    },
    /** The copies taken before updates, oldest first. */
    snapshots: () => (fs.existsSync(path.join(data, 'pre-update')) ? fs.readdirSync(path.join(data, 'pre-update')).sort() : []),
    /** The deployment's update.sh, as `sudo ./scripts/update.sh ...`. */
    run(args = [], { env = {} } = {}) {
      fs.rmSync(events, { force: true });
      fs.rmSync(path.join(t, 'curl-count'), { force: true });
      const r = spawnSync(path.join(app, 'scripts/update.sh'), args, {
        cwd: t,
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          ...gitEnv(),
          PATH: `${bin}:${process.env.PATH}`,
          EVENTS: events,
          CURL_COUNT: path.join(t, 'curl-count'),
          PHONESYSTEM_ENV_FILE: envFile,
          DB_PATH: dbFile,
          // The scratch disk may have less free than the real floor.
          BACKUP_MIN_FREE_MB: '0',
          UPDATE_HEALTH_WAIT: '5',
          HEALTHY_AFTER: '0',
          ...env,
        },
      });
      assert.equal(r.error, undefined, String(r.error));
      const said = fs.existsSync(events) ? fs.readFileSync(events, 'utf8').trim().split('\n') : [];
      return { ...r, out: r.stdout + r.stderr, events: said };
    },
  };
}

const at = (events, re) => events.findIndex((e) => re.test(e));

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-update-rollback-'));
  bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(dir, 'home'));
  const stand = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const note = (what) => `printf '%s\\n' "${what}" >> "$EVENTS"`;
  stand('id', `if [ "$#" -eq 1 ] && [ "$1" = -u ]; then echo 0; exit 0; fi\nexec ${q(which('id'))} "$@"`);
  stand('sudo', [
    'if [ "$1" != -u ] || [ "$3" != -H ]; then echo "sudo stand-in: not asowner: $*" >&2; exit 99; fi',
    'shift 3',
    'exec "$@"',
  ].join('\n'));
  // npm fails on the command NPM_FAIL names (ci, say), and on no other.
  stand('npm', `${note('npm $*')}\ncase " $* " in *" \${NPM_FAIL:-none} "*) echo "npm stand-in: \${NPM_FAIL} failed" >&2; exit 1 ;; esac\nexit 0`);
  // cp and mv are the real ones, except where a test stops the update the
  // way a dropped connection or Ctrl-C would, in the middle of putting the
  // database back: KILL_IN_CP kills it outright as the copy is laid out
  // beside the database, HUP_AT_SWAP hangs it up just before the copy is
  // moved into the database's place.
  stand('cp', [
    'case "$*" in *.restoring) [ -z "${KILL_IN_CP:-}" ] || kill -KILL "$PPID" ;; esac',
    `exec ${q(which('cp'))} "$@"`,
  ].join('\n'));
  stand('mv', [
    'if [ -n "${HUP_AT_SWAP:-}" ] && [ "$1" = "$DB_PATH.restoring" ]; then kill -HUP "$PPID"; exit 1; fi',
    `exec ${q(which('mv'))} "$@"`,
  ].join('\n'));
  stand('git', `${note('git $*')}\nexec ${q(which('git'))} "$@"`);
  // The real node, so that release.mjs really runs: only noted on the way.
  stand('node', `${note('node $*')}\nexec ${q(process.execPath)} "$@"`);
  stand('systemctl', [
    note('systemctl $*'),
    'case "$*" in',
    // A portal on this machine, unless the test says there is none; never a sync.
    '  "list-unit-files phonesystem.service") [ -z "${NO_PORTAL:-}" ] ;;',
    '  "list-unit-files "*) exit 1 ;;',
    '  "is-active --quiet phonesystem-sync.timer") [ -n "${SYNC_TIMER_ON:-}" ] ;;',
    '  "is-active phonesystem") echo "${PORTAL_STATE:-activating}" ;;',
    '  "stop phonesystem.service") [ -z "${PORTAL_WONT_STOP:-}" ] ;;',
    '  *) exit 0 ;;',
    'esac',
  ].join('\n'));
  stand('journalctl', `${note('journalctl $*')}\necho 'Error: the portal could not start (a stand-in line from its log)'`);
  // The portal's health check: no answer for the first HEALTHY_AFTER asks,
  // then the answer the portal gives -- or never, for HEALTHY_AFTER=never.
  stand('curl', [
    note('curl $*'),
    // As the real curl does: with a proxy in the environment, a request goes
    // to the proxy unless it is told not to.
    'if [ -n "${http_proxy:-}" ]; then case " $* " in *" --noproxy 127.0.0.1 "*) ;; *)',
    '  echo "curl: (7) Failed to connect to 10.255.255.1 port 9 after 0 ms: Could not connect to server" >&2; exit 7 ;; esac',
    'fi',
    'n=$(cat "$CURL_COUNT" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$CURL_COUNT"',
    'if [ "$HEALTHY_AFTER" = never ] || [ "$n" -le "$HEALTHY_AFTER" ]; then',
    '  echo "curl: (7) Failed to connect to 127.0.0.1 port 4999: Connection refused" >&2; exit 7',
    'fi',
    `echo '{"ok":true,"service":"phonesystem-api","web":{"present":true,"stale":'"\${STALE:-false}"'},"uptime_seconds":'"\${UPTIME:-1}"'}'`,
  ].join('\n'));
  stand('restorecon', note('restorecon $*'));
});

after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('a copy of the database before the pull', () => {
  test('taken before anything is pulled, named with the commit it was taken at, and written down with the update', () => {
    const d = deployment('first');
    const before = d.head();
    const after = d.push('A change');
    const r = d.run();
    assert.equal(r.status, 0, r.out);
    assert.equal(d.head(), after);

    const copies = d.snapshots();
    assert.equal(copies.length, 1, copies.join(' '));
    assert.match(copies[0], COPY);
    assert.ok(copies[0].endsWith(`-${before}.db`), copies[0]);
    // Before the pull, not after it.
    const took = at(r.events, /^node .*release\.mjs snapshot /);
    assert.ok(took >= 0, r.events.join('\n'));
    assert.ok(took < at(r.events, /^git .* pull /), r.events.join('\n'));
    // A database, as it was, that opens.
    assert.deepEqual(notes(path.join(d.copies, copies[0])), ['there before the update']);
    assert.equal(fs.statSync(path.join(d.copies, copies[0])).mode & 0o777, 0o600);
    assert.equal(fs.statSync(d.copies).mode & 0o777, 0o700);
    assert.match(r.stdout, new RegExp(`^Took a copy of the database before changing anything: ${d.copies.replace(/[.]/g, '\\.')}/${copies[0].replace(/[.]/g, '\\.')} `, 'm'));

    // The commit before and after, and the copy.
    const rows = d.releases();
    assert.equal(rows.length, 1);
    assert.match(rows[0][0], /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.deepEqual(rows[0].slice(1), ['update', before, after, copies[0]]);
    assert.match(r.stdout, new RegExp(`^To go back to ${before}: sudo ${d.app.replace(/[.]/g, '\\.')}/scripts/update\\.sh --rollback$`, 'm'));
    assert.doesNotMatch(r.out, /never-printed/);
  });

  test('only the newest five are kept, and nothing else in the directory is touched', () => {
    const d = deployment('five');
    fs.mkdirSync(d.copies, { recursive: true });
    const old = ['20260101T000000Z', '20260102T000000Z', '20260103T000000Z', '20260104T000000Z', '20260105T000000Z', '20260106T000000Z']
      .map((stamp) => `phonesystem-${stamp}-abc1234.db`);
    for (const name of old) fs.writeFileSync(path.join(d.copies, name), 'an older copy');
    fs.writeFileSync(path.join(d.copies, 'somebody-elses.txt'), 'kept');
    d.push('A change');
    const r = d.run();
    assert.equal(r.status, 0, r.out);
    const left = d.snapshots().filter((n) => COPY.test(n));
    assert.equal(left.length, 5);
    assert.deepEqual(left.slice(0, 4), old.slice(2), 'the oldest are the ones removed');
    assert.ok(left[4].endsWith(`.db`) && !old.includes(left[4]), 'the new one is kept');
    assert.ok(fs.existsSync(path.join(d.copies, 'somebody-elses.txt')));
    assert.match(r.stdout, /The newest 5 copies are kept; 2 older one\(s\) removed\./);

    // And five updates later, still five.
    for (let i = 0; i < 5; i++) {
      d.push(`Change ${i}`);
      assert.equal(d.run().status, 0);
    }
    assert.equal(d.snapshots().filter((n) => COPY.test(n)).length, 5);
    assert.ok(d.snapshots().every((n) => !old.includes(n) || n === 'somebody-elses.txt'));
  });

  test('the copy the last update took is kept, however many updates with nothing new come after it', () => {
    const d = deployment('kept');
    d.push('A change');
    assert.equal(d.run().status, 0);
    const taken = d.releases()[0][4];
    // Five copies newer than it, from updates that found nothing new -- named
    // as if from the future, so that by name they are all newer than the
    // copy the next update takes as well.
    const later = [1, 2, 3, 4, 5, 6].map((n) => `phonesystem-2099010${n}T000000Z-${d.head()}.db`);
    for (const name of later) fs.copyFileSync(path.join(d.copies, taken), path.join(d.copies, name));
    const r1 = d.run();
    assert.equal(r1.status, 0, r1.out);
    const left = d.snapshots();
    const now = d.releases().at(-1)[4];
    assert.ok(left.includes(taken), 'the copy the last update took was removed');
    assert.ok(left.includes(now), 'the copy just taken was removed');
    assert.deepEqual(left.filter((n) => later.includes(n)), later.slice(1), 'the oldest of the others goes');
    assert.equal(left.length, 7);
    // And it is still the one that goes back.
    const r = d.run(['--rollback', '--with-database']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, /^ {2}Done\. The database as it was until now is /m);
  });

  test('no database yet, no room, or nothing to take it with: the update goes on without one, and says so', () => {
    const cases = [
      ['no-database', { database: false }, {}, /^No copy of the database was taken first:\n {2}There is no database at .* yet, so there is nothing to take a copy of\.\nThe update goes on without one\.$/m],
      ['no-room', {}, { BACKUP_MIN_FREE_MB: '999999999' }, /^No copy of the database was taken first:\n {2}There is .* free where .* is\. A copy of the database needs up to .* so none was taken\. Free some space, or set BACKUP_MIN_FREE_MB/m],
      ['no-tool', { release: false }, {}, /^No copy of the database was taken first: this checkout has no scripts\/release\.mjs, which is what takes the copy\. The update goes on without one\.$/m],
    ];
    for (const [name, shape, env, says] of cases) {
      const d = deployment(name, shape);
      const after = d.push('A change');
      const r = d.run([], { env });
      assert.equal(r.status, 0, `${name}: ${r.out}`);
      assert.equal(d.head(), after, name);
      assert.match(r.stdout, says, name);
      assert.deepEqual(d.snapshots().filter((n) => COPY.test(n)), [], name);
      assert.ok(r.events.some((e) => /^npm .* run build/.test(e)), `${name}: it went on to build`);
      // With nothing to read where the portal answers, what the update did before.
      assert.match(r.stdout, name === 'no-tool'
        ? /^ {2}running [0-9a-f]+ \(its health check was not asked: where it answers could not be read\)$/m
        : /^ {2}running [0-9a-f]+, and answering its health check/m, name);
    }
    // Written down all the same, with no copy, where there is a log to write.
    const d = deployment('no-room-log');
    const before = d.head();
    const after = d.push('A change');
    assert.equal(d.run([], { env: { BACKUP_MIN_FREE_MB: '999999999' } }).status, 0);
    assert.deepEqual(d.releases().map((row) => row.slice(1)), [['update', before, after, '-']]);
  });
});

describe('after the restart, the portal has to answer', () => {
  test('its health check is asked until it answers, and what it found is said', () => {
    const d = deployment('health');
    const after = d.push('A change');
    const r = d.run([], { env: { HEALTHY_AFTER: '2' } });
    assert.equal(r.status, 0, r.out);
    assert.equal(r.events.filter((e) => e.startsWith('curl ')).length, 3);
    assert.ok(r.events.every((e) => !e.startsWith('curl ') || e.includes('http://127.0.0.1:4999/api/health')), 'asked where server/.env says');
    assert.ok(at(r.events, /^systemctl restart phonesystem$/) < at(r.events, /^curl /));
    assert.match(r.stdout, new RegExp(`^Restarting the portal\\.\\.\\.\\n {2}running ${after}, and answering its health check at http://127\\.0\\.0\\.1:4999/api/health \\(after \\d+s\\)$`, 'm'));
    assert.doesNotMatch(r.out, /journalctl|FAILED/);
  });

  test('a proxy in the environment is not asked: the health check is the portal on this machine', () => {
    // A root shell whose profile sets http_proxy sent the health check to the
    // proxy, and a healthy update was reported FAILED and stopped before the
    // push.
    const d = deployment('proxy');
    const after = d.push('A change');
    const r = d.run([], { env: { http_proxy: 'http://10.255.255.1:9', HTTPS_PROXY: 'http://10.255.255.1:9' } });
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, new RegExp(`^ {2}running ${after}, and answering its health check`, 'm'));
    assert.ok(r.events.filter((e) => e.startsWith('curl ')).every((e) => / --noproxy 127\.0\.0\.1 /.test(e)), r.events.join('\n'));
  });

  test('an interface older than its code is said, though the portal answers', () => {
    const d = deployment('stale');
    d.push('A change');
    const r = d.run([], { env: { STALE: 'true' } });
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, /But the interface it hands out is OLDER than its code/);
  });

  test('one that never answers: the log, and the one command that goes back -- and nothing undone', () => {
    const d = deployment('never');
    const before = d.head();
    const after = d.push('A broken change');
    const started = Date.now();
    const r = d.run([], { env: { HEALTHY_AFTER: 'never', UPDATE_HEALTH_WAIT: '2' } });
    assert.equal(r.status, 1, r.out);
    assert.ok(Date.now() - started < 30_000);
    assert.match(r.stdout, /^ {2}FAILED: the portal did not answer its health check at http:\/\/127\.0\.0\.1:4999\/api\/health within 2s\n {2}\(curl: \(7\) Failed to connect/m);
    assert.match(r.stdout, /^ {4}Error: the portal could not start \(a stand-in line from its log\)$/m);
    assert.match(r.stdout, new RegExp(
      `^Nothing has been undone\\. To go back to the code from before this update \\(${before}\\), leaving the\\ndatabase as it is:\\n {2}sudo ${d.app.replace(/[.]/g, '\\.')}/scripts/update\\.sh --rollback$`, 'm'));
    assert.equal(d.head(), after, 'it went back by itself');
    assert.ok(!r.events.some((e) => / reset /.test(` ${e} `)));

    // The command it gives works.
    const back = d.run(['--rollback']);
    assert.equal(back.status, 0, back.out);
    assert.equal(d.head(), before);
  });

  test('a portal that has stopped is not waited on for the whole of the wait', () => {
    const d = deployment('stopped');
    d.push('A broken change');
    const started = Date.now();
    const r = d.run([], { env: { HEALTHY_AFTER: 'never', UPDATE_HEALTH_WAIT: '600', PORTAL_STATE: 'failed' } });
    assert.equal(r.status, 1, r.out);
    assert.ok(Date.now() - started < 30_000);
    assert.match(r.stdout, /within 600s\n {2}\(the service is failed\)/);
    assert.match(r.stdout, /update\.sh --rollback$/m);
  });

  test('an answer from a portal that was already running is not taken for the one just started', () => {
    const d = deployment('hand-started');
    d.push('A change');
    const r = d.run([], { env: { UPTIME: '86400' } });
    assert.equal(r.status, 1, r.out);
    assert.match(r.stdout, /what answers there has been running for 86400s, so it is not the portal just restarted -- one started by hand\?/);
    assert.match(r.stdout, /update\.sh --rollback$/m);
  });

  test('an update that changed nothing has nothing to undo, and says so', () => {
    const d = deployment('nothing-new');
    const r = d.run([], { env: { HEALTHY_AFTER: 'never', UPDATE_HEALTH_WAIT: '1' } });
    assert.equal(r.status, 1, r.out);
    assert.match(r.stdout, /This update changed no code, so there is nothing to undo/);
    assert.doesNotMatch(r.stdout, /--rollback/);
  });
});

describe('--rollback', () => {
  test('puts the code back to the commit before the last update, and leaves the database alone', () => {
    const d = deployment('rollback');
    const before = d.head();
    // The update changes update.sh too, so the copy that rolls back is not
    // the one it goes back to.
    const after = d.push('A change', { 'scripts/update.sh': `${SCRIPT}# a newer copy\n` });
    assert.equal(d.run().status, 0);
    assert.equal(d.head(), after);
    addNote(d.dbFile, 'entered after the update');
    const copiesBefore = d.snapshots();

    const r = d.run(['--rollback']);
    assert.equal(r.status, 0, r.out);
    assert.equal(d.head(), before);
    assert.equal(d.branch(), 'main', 'the checkout is still on its branch');
    assert.equal(git(d.app, 'status', '--porcelain'), '');
    assert.equal(fs.readFileSync(path.join(d.app, 'scripts/update.sh'), 'utf8'), SCRIPT);
    // The database, untouched.
    assert.deepEqual(notes(d.dbFile), ['there before the update', 'entered after the update']);
    assert.deepEqual(fs.readdirSync(d.data).filter((n) => /before-rollback/.test(n)), []);
    assert.ok(!r.events.some((e) => /^systemctl stop /.test(e)));
    // Rebuilt, restarted, and waited for.
    assert.ok(at(r.events, /^git .* reset -q --keep /) < at(r.events, /^npm .* ci/));
    assert.ok(at(r.events, /^npm .* run build/) < at(r.events, /^systemctl restart phonesystem$/));
    assert.ok(at(r.events, /^systemctl restart phonesystem$/) < at(r.events, /^curl /));
    assert.ok(!r.events.some((e) => / pull /.test(` ${e} `)), 'a rollback does not pull');
    // Finished by the copy that started it.
    assert.doesNotMatch(r.stdout, /That pull changed|Continuing the update/);

    assert.match(r.stdout, /^undoing: the last update$/m);
    assert.match(r.stdout, new RegExp(`^Going back from ${after} to ${before}, where the checkout was before the update at \\S+\\.$`, 'm'));
    assert.match(r.stdout, /^The database is left as it is/m);
    assert.match(r.stdout, new RegExp(`^Went back ${after} -> ${before}\\. No longer running:\\n {2}[0-9a-f]+ A change$`, 'm'));
    assert.match(r.stdout, new RegExp(`^ {2}running ${before}, and answering its health check`, 'm'));
    assert.match(r.stdout, /^This was a rollback: the next update, run as usual, brings the newest code back\.$/m);
    assert.deepEqual(d.releases().map((row) => row.slice(1, 4)), [['update', before, after], ['rollback', after, before]]);
    // A plain rollback takes a copy first, like any update.
    assert.equal(d.snapshots().length, copiesBefore.length + 1);
  });

  test('--with-database puts back the copy taken before that update, and moves the one there aside', () => {
    const d = deployment('with-database');
    const before = d.head();
    d.push('A change');
    assert.equal(d.run().status, 0);
    const taken = d.releases()[0][4];
    addNote(d.dbFile, 'entered after the update');

    const r = d.run(['--rollback', '--with-database'], { env: { SYNC_TIMER_ON: '1' } });
    assert.equal(r.status, 0, r.out);
    assert.equal(d.head(), before);
    assert.deepEqual(notes(d.dbFile), ['there before the update']);
    const aside = fs.readdirSync(d.data).filter((n) => /^phonesystem\.db\.before-rollback-\d{8}T\d{6}Z$/.test(n));
    assert.equal(aside.length, 1, fs.readdirSync(d.data).join(' '));
    assert.deepEqual(notes(path.join(d.data, aside[0])), ['there before the update', 'entered after the update']);
    // Its log went with it, so nothing of it is replayed into the copy.
    assert.ok(!fs.existsSync(`${d.dbFile}-wal`) || fs.statSync(`${d.dbFile}-wal`).size === 0);
    // The copy it was put back from is still there.
    assert.ok(fs.existsSync(path.join(d.copies, taken)));

    // Stopped before, started after, the sync's timer too, and no copy taken.
    const stop = at(r.events, /^systemctl stop phonesystem\.service$/);
    assert.ok(stop > at(r.events, /^npm .* run build/), 'stopped after the build, not for the length of it');
    assert.ok(at(r.events, /^systemctl stop phonesystem-sync\.timer phonesystem-sync\.service$/) > stop);
    assert.ok(at(r.events, /^systemctl restart phonesystem$/) > stop);
    assert.ok(at(r.events, /^systemctl start phonesystem-sync\.timer$/) > at(r.events, /^systemctl restart phonesystem$/));
    assert.ok(!r.events.some((e) => /release\.mjs snapshot/.test(e)));
    assert.ok(r.events.some((e) => e.startsWith('restorecon -F ') && e.endsWith(d.dbFile)));

    assert.match(r.stdout, /^undoing: the last update, and the database with it$/m);
    assert.match(r.stdout, /^The copy taken \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC passes SQLite's integrity check and holds 1 account\(s\), 0 line\(s\), 0 number\(s\), 0 invoice\(s\)\.$/m);
    assert.match(r.stdout, /^THE DATABASE GOES BACK TO THAT COPY\. Everything entered in the portal since that update/m);
    assert.match(r.stdout, /is LOST from it\./);
    assert.match(r.stdout, new RegExp(`^ {2}Done\\. The database as it was until now is ${d.data.replace(/[.]/g, '\\.')}/phonesystem\\.db\\.before-rollback-\\d{8}T\\d{6}Z: moved aside, not deleted\\.$`, 'm'));
  });

  test('--with-database with the timer off leaves it off', () => {
    const d = deployment('timer-off');
    d.push('A change');
    assert.equal(d.run().status, 0);
    const r = d.run(['--rollback', '--with-database']);
    assert.equal(r.status, 0, r.out);
    assert.ok(!r.events.some((e) => /^systemctl start phonesystem-sync\.timer$/.test(e)));
  });

  test('stopped while the copy is laid out, the database is where it was, and the same command finishes it', () => {
    // The copy used to be made only once the portal was stopped and the
    // database moved aside: stopped there, the server had no database, and
    // the portal -- or a reboot -- made an empty one and took every phone off
    // the switch.
    const d = deployment('killed-in-cp');
    const before = d.head();
    d.push('A change');
    assert.equal(d.run().status, 0);
    addNote(d.dbFile, 'entered after the update');
    const r = d.run(['--rollback', '--with-database'], { env: { KILL_IN_CP: '1', SYNC_TIMER_ON: '1' } });
    assert.equal(r.signal, 'SIGKILL', r.out);
    assert.deepEqual(notes(d.dbFile), ['there before the update', 'entered after the update']);
    assert.deepEqual(fs.readdirSync(d.data).filter((n) => /before-rollback/.test(n)), []);
    assert.ok(!r.events.some((e) => /^systemctl stop /.test(e)), 'something was stopped before the copy was ready');
    assert.deepEqual(d.releases().map((row) => row[1]), ['update'], 'the rollback was written down as done');

    const again = d.run(['--rollback', '--with-database']);
    assert.equal(again.status, 0, again.out);
    assert.match(again.stdout, new RegExp(`^The checkout is already at ${before}: a rollback from [0-9a-f]+ was started and did not finish\\. This finishes it\\.$`, 'm'));
    assert.equal(d.head(), before);
    assert.deepEqual(notes(d.dbFile), ['there before the update']);
    assert.ok(!fs.existsSync(`${d.dbFile}.restoring`));
    assert.deepEqual(d.releases().map((row) => row[1]), ['update', 'rollback']);
    // Done now, so not done again.
    assert.equal(d.run(['--rollback', '--with-database']).status, 1);
    assert.deepEqual(notes(d.dbFile), ['there before the update']);
  });

  test('hung up in the middle of the swap, the database is put back where it was and the portal started again', () => {
    const d = deployment('hup-in-swap');
    const before = d.head();
    d.push('A change');
    assert.equal(d.run().status, 0);
    addNote(d.dbFile, 'entered after the update');
    const r = d.run(['--rollback', '--with-database'], { env: { HUP_AT_SWAP: '1', SYNC_TIMER_ON: '1' } });
    assert.equal(r.status, 129, r.out);
    assert.deepEqual(notes(d.dbFile), ['there before the update', 'entered after the update']);
    assert.deepEqual(fs.readdirSync(d.data).filter((n) => /before-rollback|restoring/.test(n)), []);
    const stop = at(r.events, /^systemctl stop phonesystem\.service$/);
    assert.ok(stop >= 0, r.events.join('\n'));
    assert.ok(at(r.events, /^systemctl start phonesystem$/) > stop, 'the portal was left stopped');
    assert.ok(at(r.events, /^systemctl start phonesystem-sync\.timer$/) > stop, 'the sync was left stopped');
    assert.match(r.stdout, /^The rollback was stopped before the database was put back\. The database is as it was\./m);
    assert.match(r.stdout, /^ {2}sudo .*\/scripts\/update\.sh --rollback --with-database$/m);
    assert.deepEqual(d.releases().map((row) => row[1]), ['update']);

    const again = d.run(['--rollback', '--with-database']);
    assert.equal(again.status, 0, again.out);
    assert.equal(d.head(), before);
    assert.deepEqual(notes(d.dbFile), ['there before the update']);
  });

  test('no database, and one moved aside by a rollback beside it: nothing is pulled or started, and how to put it back is said', () => {
    // What a rollback stopped with no chance to tidy up (the power going, a
    // kill -9) between moving the database aside and putting the copy in
    // would leave. Started on that, the portal makes a new, empty database.
    const d = deployment('left-aside');
    d.push('A change');
    assert.equal(d.run().status, 0);
    const aside = `${d.dbFile}.before-rollback-20261210T101010Z`;
    fs.renameSync(d.dbFile, aside);
    fs.writeFileSync(`${aside}-wal`, '');
    const after = d.push('Another change');
    const here = d.head();
    for (const args of [[], ['--rollback'], ['--rollback', '--with-database']]) {
      const r = d.run(args);
      assert.equal(r.status, 1, r.out);
      assert.match(r.stdout, new RegExp(`^There is no database at ${d.dbFile.replace(/[.]/g, '\\.')}, but ${aside.replace(/[.]/g, '\\.')} is beside it:`, 'm'));
      assert.ok(r.stdout.includes(`\n  sudo mv ${aside} ${d.dbFile}\n  sudo mv ${aside}-wal ${d.dbFile}-wal\n`), r.stdout);
      assert.ok(!r.events.some((e) => / (pull|fetch|reset) |^npm |^systemctl (restart|start|stop) |release\.mjs snapshot/.test(` ${e}`)), r.events.join('\n'));
      assert.equal(d.head(), here);
      assert.ok(!fs.existsSync(d.dbFile));
    }
    // Doing what it says, the update goes on.
    fs.renameSync(aside, d.dbFile);
    fs.renameSync(`${aside}-wal`, `${d.dbFile}-wal`);
    const r = d.run();
    assert.equal(r.status, 0, r.out);
    assert.equal(d.head(), after);
    assert.deepEqual(notes(d.dbFile), ['there before the update']);
  });

  test('a rollback whose build fails is not written down as done, and the same command finishes it', () => {
    const d = deployment('rollback-build-fails');
    const before = d.head();
    const after = d.push('A change');
    assert.equal(d.run().status, 0);
    addNote(d.dbFile, 'entered after the update');
    const r = d.run(['--rollback', '--with-database'], { env: { NPM_FAIL: 'ci' } });
    assert.equal(r.status, 1, r.out);
    assert.match(r.stderr, /^error: npm ci failed$/m);
    assert.match(r.stdout, new RegExp(`^The checkout is at ${before}, the commit the rollback goes back to, but it is not built:`, 'm'));
    assert.match(r.stdout, /^ {2}sudo .*\/scripts\/update\.sh --rollback --with-database$/m);
    assert.ok(!r.events.some((e) => /^systemctl (stop|restart) /.test(e)), r.events.join('\n'));
    assert.deepEqual(notes(d.dbFile), ['there before the update', 'entered after the update']);
    assert.deepEqual(d.releases().map((row) => row[1]), ['update']);

    const again = d.run(['--rollback', '--with-database']);
    assert.equal(again.status, 0, again.out);
    assert.equal(d.head(), before);
    assert.match(again.stdout, new RegExp(`^Already at ${before}, where the update at \\S+ started\\.$`, 'm'));
    assert.deepEqual(notes(d.dbFile), ['there before the update']);
    assert.deepEqual(d.releases().map((row) => row.slice(1, 4)), [['update', before, after], ['rollback', after, before]]);

    // A plain rollback is finished the same way.
    const p = deployment('plain-build-fails');
    const pBefore = p.head();
    p.push('A change');
    assert.equal(p.run().status, 0);
    const failed = p.run(['--rollback'], { env: { NPM_FAIL: 'build' } });
    assert.equal(failed.status, 1, failed.out);
    assert.match(failed.stdout, /^ {2}sudo .*\/scripts\/update\.sh --rollback$/m);
    const done = p.run(['--rollback']);
    assert.equal(done.status, 0, done.out);
    assert.equal(p.head(), pBefore);
    assert.deepEqual(p.releases().map((row) => row[1]), ['update', 'rollback']);
  });

  test('a database that could not be put back is not written down as put back, and the same command tries again', () => {
    const d = deployment('wont-stop');
    const before = d.head();
    d.push('A change');
    assert.equal(d.run().status, 0);
    addNote(d.dbFile, 'entered after the update');
    const r = d.run(['--rollback', '--with-database'], { env: { PORTAL_WONT_STOP: '1' } });
    assert.equal(r.status, 1, r.out);
    assert.match(r.stdout, /^ {2}The portal would not stop, so the database was NOT put back\. It is as it was\.$/m);
    assert.match(r.stdout, new RegExp(`^The code went back to ${before}, but the database did NOT: it is the one from before the rollback`, 'm'));
    assert.match(r.stdout, /^ {2}sudo .*\/scripts\/update\.sh --rollback --with-database$/m);
    assert.equal(d.head(), before);
    assert.deepEqual(notes(d.dbFile), ['there before the update', 'entered after the update']);
    assert.ok(!fs.existsSync(`${d.dbFile}.restoring`));
    assert.deepEqual(d.releases().map((row) => row[1]), ['update']);

    const again = d.run(['--rollback', '--with-database']);
    assert.equal(again.status, 0, again.out);
    assert.deepEqual(notes(d.dbFile), ['there before the update']);
    assert.deepEqual(d.releases().map((row) => row[1]), ['update', 'rollback']);
  });

  test('refuses, having changed nothing, when nothing is written down to go back to', () => {
    const d = deployment('nothing-recorded');
    const here = d.head();
    d.push('Not pulled yet');
    const r = d.run(['--rollback']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.stdout, /^There is nothing to roll back to: no update has been written down on this server \(.*releases\.log is not there\)\.\nNothing has been changed\.$/m);
    assert.equal(d.head(), here);
    assert.ok(!r.events.some((e) => /^npm |^systemctl restart| pull | reset /.test(` ${e}`)), r.events.join('\n'));
    assert.deepEqual(d.snapshots(), []);

    // An update that found nothing new is no update to go back from.
    const quiet = deployment('only-quiet');
    assert.equal(quiet.run().status, 0);
    const q2 = quiet.run(['--rollback']);
    assert.equal(q2.status, 1, q2.out);
    assert.match(q2.stdout, /no update that changed the code is written down/);
  });

  test('refuses a second time: after a rollback there is nothing further back written down', () => {
    const d = deployment('twice');
    d.push('A change');
    assert.equal(d.run().status, 0);
    assert.equal(d.run(['--rollback']).status, 0);
    const here = d.head();
    const r = d.run(['--rollback']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.stdout, /^The last change written down in .*releases\.log is a rollback, from [0-9a-f]+ to [0-9a-f]+, at \S+:$/m);
    assert.match(r.stdout, /^ {2}sudo .*\/scripts\/update\.sh$/m);
    assert.equal(d.head(), here);
  });

  test('refuses --with-database when no copy was taken before that update, or it is gone', () => {
    const d = deployment('no-copy');
    d.push('A change');
    assert.equal(d.run([], { env: { BACKUP_MIN_FREE_MB: '999999999' } }).status, 0);
    const here = d.head();
    const r = d.run(['--rollback', '--with-database']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.stdout, /^No copy of the database was taken before that update, so there is none to put back\./m);
    assert.match(r.stdout, /^ {2}sudo .*\/scripts\/update\.sh --rollback$/m);
    assert.equal(d.head(), here);
    assert.deepEqual(notes(d.dbFile), ['there before the update']);

    const gone = deployment('copy-gone');
    gone.push('A change');
    assert.equal(gone.run().status, 0);
    for (const name of gone.snapshots()) fs.rmSync(path.join(gone.copies, name));
    const g = gone.run(['--rollback', '--with-database']);
    assert.equal(g.status, 1, g.out);
    assert.match(g.stdout, /is not there any more \(only the newest 5 are kept\)\.\nNothing has been changed\./);
    assert.ok(!g.events.some((e) => /^systemctl stop/.test(e)));
  });

  test('refuses when the checkout has moved since the last update, and says how to go there anyway', () => {
    const d = deployment('moved');
    const before = d.head();
    d.push('A change');
    assert.equal(d.run().status, 0);
    d.push('Pulled by hand');
    git(d.app, 'pull', '-q', '--ff-only', 'origin', 'main');
    const here = d.head();
    const r = d.run(['--rollback']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.stdout, new RegExp(`^ {2}sudo REF=${before} .*/scripts/update\\.sh$`, 'm'));
    assert.equal(d.head(), here);
  });

  test('the update after a rollback is an ordinary one, and can be rolled back in its turn', () => {
    const d = deployment('after-rollback');
    const first = d.head();
    const second = d.push('A change');
    assert.equal(d.run().status, 0);
    assert.equal(d.run(['--rollback']).status, 0);
    assert.equal(d.head(), first);

    const third = d.push('The fix');
    const r = d.run();
    assert.equal(r.status, 0, r.out);
    assert.equal(d.head(), third);
    assert.match(r.stdout, new RegExp(`^Updated ${first} -> ${third}\\n {2}[0-9a-f]+ The fix\\n {2}[0-9a-f]+ A change$`, 'm'));
    assert.deepEqual(d.releases().map((row) => row.slice(1, 4)), [
      ['update', first, second], ['rollback', second, first], ['update', first, third],
    ]);

    const again = d.run(['--rollback']);
    assert.equal(again.status, 0, again.out);
    assert.equal(d.head(), first);
  });

  test('a copy from before there were rollbacks, given --rollback, pulls -- and the copy it hands over to undoes that pull', () => {
    // As on a server whose update.sh is from before this, or after a
    // rollback to a commit that old. The older copy here is this one with
    // --rollback and the releases log taken out of it.
    const older = SCRIPT
      .replace('    --rollback) ROLLBACK=1 ;;\n', '    --rollback-unknown) ROLLBACK=1 ;;\n')
      .replace('  record_release update "$BEFORE" "$AFTER" "$SNAPSHOT"\n', '  :\n');
    assert.notEqual(older, SCRIPT);
    const d = deployment('older-copy', { script: older });
    const before = d.head();
    d.push('The newer update.sh', { 'scripts/update.sh': SCRIPT });
    const r = d.run(['--rollback']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.stdout, /^--rollback was given to a copy of .*update\.sh from before there were rollbacks, and it pulled the newest code instead\.$/m);
    assert.match(r.stdout, new RegExp(`^That pull is undone: the checkout is back at ${before}, and nothing was built or restarted\\.$`, 'm'));
    assert.equal(d.head(), before);
    assert.equal(fs.readFileSync(path.join(d.app, 'scripts/update.sh'), 'utf8'), older);
    assert.ok(!r.events.some((e) => /^npm |^systemctl restart/.test(e)), r.events.join('\n'));
  });

  test('an update pulled by a copy that writes nothing down is written down by the copy it hands over to, once', () => {
    // The first update with this in it is pulled by the copy from before.
    const older = SCRIPT.replace('  record_release update "$BEFORE" "$AFTER" "$SNAPSHOT"\n', '  :\n');
    const d = deployment('first-written', { script: older });
    const before = d.head();
    const after = d.push('The update that brings the log', { 'scripts/update.sh': SCRIPT });
    const r = d.run();
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, /^Continuing the update with the new copy/m);
    assert.deepEqual(d.releases().map((row) => row.slice(1)), [['update', before, after, '-']]);
    // So it can be undone.
    const back = d.run(['--rollback']);
    assert.equal(back.status, 0, back.out);
    assert.equal(d.head(), before);

    // And a copy that writes it down, handing over, is not written down twice.
    const d2 = deployment('written-once');
    const b2 = d2.head();
    const a2 = d2.push('update.sh changes', { 'scripts/update.sh': `${SCRIPT}# changed\n` });
    const r2 = d2.run();
    assert.equal(r2.status, 0, r2.out);
    assert.match(r2.stdout, /^Continuing the update with the new copy/m);
    assert.deepEqual(d2.releases().map((row) => row.slice(1, 4)), [['update', b2, a2]]);
    assert.match(d2.releases()[0][4], COPY);
  });

  test('a copy from before there was REF, given one, pulls the newest code -- and that pull is undone too', () => {
    const older = SCRIPT.replace(/\bREF\b/g, 'NOREF').replace('  record_release update "$BEFORE" "$AFTER" "$SNAPSHOT"\n', '  :\n');
    const d = deployment('older-ref', { script: older });
    const before = d.head();
    d.tag('v1');
    d.push('The newer update.sh', { 'scripts/update.sh': SCRIPT });
    const r = d.run([], { env: { REF: 'v1' } });
    assert.equal(r.status, 1, r.out);
    assert.match(r.stdout, /^REF=v1 was given to a copy of .*update\.sh from before there was REF, and it pulled the newest code on origin\/main instead\.$/m);
    assert.match(r.stdout, /^Nothing was updated\./m);
    assert.equal(d.head(), before);
    assert.ok(!r.events.some((e) => /^npm |^systemctl restart/.test(e)), r.events.join('\n'));
  });
});

describe('scripts/release.mjs on its own', () => {
  const release = (d, ...args) => spawnSync(process.execPath, [path.join(ROOT, 'scripts/release.mjs'), ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, PHONESYSTEM_ENV_FILE: path.join(d.t, 'server.env'), DB_PATH: d.dbFile, BACKUP_MIN_FREE_MB: '0' },
  });

  test('where: the paths beside the database, and the health check on the port server/.env names', () => {
    const d = deployment('where');
    const r = release(d, 'where');
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stdout.trim().split('\n'), [
      `db=${d.dbFile}`, `data=${d.data}`, `snapshots=${d.copies}`, `log=${d.log}`, 'health=http://127.0.0.1:4999/api/health',
    ]);
    assert.doesNotMatch(r.stdout + r.stderr, /never-printed/);
  });

  test('a copy taken as root leaves the database\'s log and index its owner\'s, so the portal can still open it', { skip: process.getuid() !== 0 }, () => {
    const d = deployment('owners');
    // The portal's database, as on the server: not root's, and closed, so
    // SQLite has to make its log and index again to read it.
    for (const side of ['-wal', '-shm']) fs.rmSync(d.dbFile + side, { force: true });
    fs.chownSync(d.data, 4321, 4321);
    fs.chownSync(d.dbFile, 4321, 4321);
    const r = release(d, 'snapshot', 'abc1234');
    assert.equal(r.status, 0, r.stderr);
    for (const side of ['-wal', '-shm']) {
      if (!fs.existsSync(d.dbFile + side)) continue;
      const st = fs.statSync(d.dbFile + side);
      assert.deepEqual([st.uid, st.gid], [4321, 4321], side);
    }
    assert.match(r.stdout.trim(), COPY);
  });

  test('anything but its three commands, or a commit that is not one, is refused', () => {
    const d = deployment('usage');
    for (const args of [[], ['nonsense'], ['snapshot'], ['snapshot', 'HEAD'], ['snapshot', '--x'], ['check', '../../etc/passwd'], ['check', 'x.db']]) {
      const r = release(d, ...args);
      assert.equal(r.status, 2, args.join(' '));
      assert.match(r.stderr, /^Usage:/, args.join(' '));
    }
    assert.deepEqual(d.snapshots(), []);
  });
});

describe('REF= updates to a named release', () => {
  test('a name that is not a tag or a commit name is refused before git is asked anything', () => {
    const d = deployment('ref-names');
    for (const ref of ['--upload-pack=touch /tmp/x', '-', 'v1 2', 'v1;id', '$(id)', 'v1\n', 'HEAD~1', 'v1^', 'a:b', 'main@{1}']) {
      const r = d.run([], { env: { REF: ref } });
      assert.notEqual(r.status, 0, JSON.stringify(ref));
      assert.match(r.stderr, /is not the name of a tag or a commit/, JSON.stringify(ref));
      assert.deepEqual(r.events, [], JSON.stringify(ref));
    }
  });

  test('with --rollback, or --with-database alone, is refused', () => {
    const d = deployment('ref-and-rollback');
    const both = d.run(['--rollback'], { env: { REF: 'v1' } });
    assert.notEqual(both.status, 0);
    assert.match(both.stderr, /give one or the other/);
    const alone = d.run(['--with-database']);
    assert.notEqual(alone.status, 0);
    assert.match(alone.stderr, /--with-database goes with --rollback/);
    assert.deepEqual(alone.events, []);
  });

  test('a tag that is not there, or not on origin/main, changes nothing', () => {
    const d = deployment('ref-missing');
    const here = d.head();
    d.push('On main');
    const r = d.run([], { env: { REF: 'v9.9.9' } });
    assert.equal(r.status, 1, r.out);
    assert.match(r.stdout, /^REF=v9\.9\.9 is not a tag or a commit on origin\. Nothing has been changed\./m);
    assert.equal(d.head(), here);

    git(d.seed, 'checkout', '-q', '-b', 'side');
    fs.writeFileSync(path.join(d.seed, 'README'), 'Somewhere else.\n');
    git(d.seed, 'commit', '-q', '-am', 'Off main');
    d.tag('v-side');
    git(d.seed, 'checkout', '-q', 'main');
    const s = d.run([], { env: { REF: 'v-side' } });
    assert.equal(s.status, 1, s.out);
    assert.match(s.stdout, /^v-side is not on origin\/main, so the update after this one could not pull forward from it\./m);
    assert.equal(d.head(), here);
    assert.ok(!s.events.some((e) => /^npm /.test(e)));
  });

  test('goes to the release, back or forward, and the next ordinary update pulls forward from it', () => {
    const d = deployment('ref-release');
    const v1 = d.head();
    d.tag('v1');
    const v2 = d.push('Release two');
    d.tag('v2');
    const tip = d.push('Not released yet');

    // Forward, to a release that is not the newest commit.
    const r = d.run([], { env: { REF: 'v2' } });
    assert.equal(r.status, 0, r.out);
    assert.equal(d.head(), v2);
    assert.match(r.stdout, /^release: v2$/m);
    assert.match(r.stdout, new RegExp(`^Updated ${v1} -> ${v2}\\n {2}[0-9a-f]+ Release two$`, 'm'));
    assert.ok(!r.events.some((e) => / pull /.test(` ${e} `)));
    assert.ok(at(r.events, /release\.mjs snapshot/) < at(r.events, /^git .* fetch /));

    // Back, to an older one, by tag -- and by commit.
    const back = d.run([], { env: { REF: 'v1' } });
    assert.equal(back.status, 0, back.out);
    assert.equal(d.head(), v1);
    assert.match(back.stdout, new RegExp(`^Went back ${v2} -> ${v1}\\. No longer running:`, 'm'));
    const byCommit = d.run([], { env: { REF: v2 } });
    assert.equal(byCommit.status, 0, byCommit.out);
    assert.equal(d.head(), v2);
    const same = d.run([], { env: { REF: v2 } });
    assert.match(same.stdout, new RegExp(`^Already at ${v2}, which is ${v2}\\.$`, 'm'));

    assert.equal(d.branch(), 'main');
    const plain = d.run();
    assert.equal(plain.status, 0, plain.out);
    assert.equal(d.head(), tip);
    assert.deepEqual(d.releases().map((row) => row.slice(1, 4)), [
      ['update', v1, v2], ['update', v2, v1], ['update', v1, v2], ['update', v2, v2], ['update', v2, tip],
    ]);
  });
});

describe('REF= back to a release whose update.sh is older', () => {
  // An update.sh from before the hand-over: it pulls, whatever it is told,
  // and does the rest itself.
  const PRE_HANDOVER = [
    '#!/usr/bin/env bash',
    'set -eu',
    'APP="$(cd "$(dirname "$0")/.." && pwd)"',
    'printf "%s\\n" "the older update.sh ran" >> "$EVENTS"',
    'sudo -u "$(stat -c %U "$APP")" -H git -C "$APP" pull -q --ff-only origin "${BRANCH:-main}"',
    '',
  ].join('\n');

  test('is finished by the copy that went back, and stays there', () => {
    const d = deployment('ref-pre-handover', { script: PRE_HANDOVER });
    const old = d.head();
    d.tag('v-old');
    const tip = d.push('The update.sh that hands over', { 'scripts/update.sh': SCRIPT });
    git(d.app, 'pull', '-q', '--ff-only', 'origin', 'main');
    const r = d.run([], { env: { REF: 'v-old' } });
    assert.equal(r.status, 0, r.out);
    assert.equal(d.head(), old, 'the older copy pulled the newest code back');
    assert.ok(!r.events.includes('the older update.sh ran'), r.events.join('\n'));
    assert.doesNotMatch(r.stdout, /That pull changed|Continuing the update/);
    assert.match(r.stdout, new RegExp(`^Went back ${tip} -> ${old}\\. No longer running:`, 'm'));
    assert.ok(at(r.events, /^npm .* run build/) > at(r.events, /^git .* reset -q --keep /));
    assert.match(r.stdout, new RegExp(`^ {2}running ${old}, and answering its health check`, 'm'));
    assert.deepEqual(d.releases().map((row) => row.slice(1, 4)), [['update', tip, old]]);
    // The copy now there knows no --rollback, so it is not offered.
    assert.doesNotMatch(r.stdout, /--rollback/);
    assert.match(r.stdout, /^The update\.sh now in the checkout is from before there were rollbacks\. To go forward again, to the newest\ncode on origin\/main:\n {2}sudo .*\/scripts\/update\.sh$/m);

    // And where the release does not come up, the same.
    const f = deployment('ref-pre-handover-fails', { script: PRE_HANDOVER });
    f.tag('v-old');
    f.push('The update.sh that hands over', { 'scripts/update.sh': SCRIPT });
    git(f.app, 'pull', '-q', '--ff-only', 'origin', 'main');
    const failed = f.run([], { env: { REF: 'v-old', HEALTHY_AFTER: 'never', UPDATE_HEALTH_WAIT: '1' } });
    assert.equal(failed.status, 1, failed.out);
    assert.match(failed.stdout, /^Nothing has been undone\.\nThe update\.sh now in the checkout is from before there were rollbacks\./m);
    assert.doesNotMatch(failed.stdout, /--rollback|REF=/);
  });

  test('going forward to a release, the copy it brings still does the rest', () => {
    const d = deployment('ref-forward');
    const v2 = d.push('Release two', { 'scripts/update.sh': `${SCRIPT}# release two\n` });
    d.tag('v2');
    d.push('Not released yet');
    const r = d.run([], { env: { REF: 'v2' } });
    assert.equal(r.status, 0, r.out);
    assert.equal(d.head(), v2);
    assert.match(r.stdout, /^Continuing the update with the new copy/m);
  });
});

describe('what the owner reads, and what CI checks', () => {
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

  test('the deploy guide\'s Upgrades says what an update does, how to undo one, and when to use --with-database', () => {
    const guide = read('docs/deploy-centos10.md');
    const section = guide.slice(guide.indexOf('## 10. Upgrades'));
    for (const said of [
      'Took a copy of the database before changing anything', 'releases.log', 'answering its health check',
      'sudo ./scripts/update.sh --rollback', '**The\ndatabase is left as it is.**', 'sudo ./scripts/update.sh --rollback --with-database',
      '**Everything entered in the portal since that update is lost from it**', 'sudo REF=v2026.12.1 ./scripts/update.sh',
      'git tag -a', 'restore.mjs verify --latest', 'UPDATE_HEALTH_WAIT',
      'is\nnot written down as done', 'prints the `sudo mv` commands that put it back',
    ]) assert.ok(section.includes(said), said);
    // What it quotes is what the update says.
    for (const line of ['Took a copy of the database before changing anything', 'No copy of the database was taken first:',
      'Nothing has been undone. To go back to the code from before this update']) {
      assert.ok(UPDATE.includes(line) || read('scripts/release.mjs').includes(line), line);
    }
  });

  test('CI runs the type check as a step of its own, and an audit of production packages that cannot fail the build', () => {
    const ci = read('.github/workflows/ci.yml');
    const steps = ci.split(/\n(?= {6}- )/);
    const typecheck = steps.find((step) => /run: npm run typecheck$/m.test(step));
    assert.ok(typecheck, 'no type check step');
    assert.doesNotMatch(typecheck, /continue-on-error/);
    const audit = steps.find((step) => /run: npm audit --omit=dev$/m.test(step));
    assert.ok(audit, 'no audit step');
    assert.match(audit, /^ {8}continue-on-error: true$/m);
    assert.ok(ci.indexOf('npm run typecheck') < ci.indexOf('- run: npm test'));
  });
});
