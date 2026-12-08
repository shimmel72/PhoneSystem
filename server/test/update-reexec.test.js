import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * The rest of an update is done by the copy of update.sh the pull brought.
 *
 * git writes a new scripts/update.sh in place of the old one when a pull
 * changes it, and bash goes on reading the old one, which it has open. So a
 * step added to the update ran only on the update after the one that brought
 * it, and nothing said so: the update that installs the certbot hook was run
 * on a switch, by its old copy, and the switch's copy of its certificate
 * expired anyway.
 *
 * Run here as it is -- everything in scripts/update.sh before the build --
 * from a clone of a fixture origin, with the rest of the update replaced by
 * a line that writes down which copy got there. sudo, id and npm are stood
 * in for, so nothing here needs root; git is the real one, behind a stand-in
 * that writes down what it was asked.
 */

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const UPDATE = fs.readFileSync(path.join(ROOT, 'scripts/update.sh'), 'utf8');
const BUILD = UPDATE.indexOf('\n# ---- build\n');
// The checks, the pull and the hand-over: all of it, up to the build.
const UP_TO_BUILD = UPDATE.slice(0, BUILD + 1);

let dir;
let bin;

/** A word for the shell, quoted. */
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

const which = (cmd) => spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).stdout.trim();

/**
 * scripts/update.sh as the copy called `name`: the real one up to the build,
 * and in place of the rest, a record of which copy got there, from and to
 * what, on which branch, with what left of the hand-over in its environment,
 * and with which arguments -- NUL-separated, as arguments can hold anything.
 */
function copy(name, { head = UP_TO_BUILD, tail = '' } = {}) {
  return head + [
    '# ---- build',
    `printf '%s\\0' ${q(name)} "$BEFORE" "$AFTER" "$BRANCH" "\${PHONESYSTEM_UPDATE_PULLED-unset}" "$#" "$@" >> "$APP/../runs"`,
    `say ${q(`The rest of the update, from the ${name} copy.`)}`,
    tail,
    '',
  ].join('\n');
}

/** A copy whose part up to the build has `from` (there once) replaced by `to`. */
function changed(from, to) {
  assert.equal(UP_TO_BUILD.split(from).length, 2, `the update no longer has ${from}`);
  return UP_TO_BUILD.replace(from, to);
}

/** Every git run here: real git, and no configuration but the repository's. */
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

/**
 * An origin whose scripts/update.sh is `script`, and a deployment cloned
 * from it. push() puts a commit on the origin for the update to pull, and
 * run() runs the deployment's update.sh. `mode` is the file's, in git and so
 * in every commit pushed after it.
 */
function fixture(name, script, { mode = 0o755 } = {}) {
  const t = path.join(dir, name);
  const origin = path.join(t, 'origin.git');
  const seed = path.join(t, 'seed');
  const app = path.join(t, 'app');
  fs.mkdirSync(path.join(seed, 'scripts'), { recursive: true });
  git(t, 'init', '-q', '--bare', origin);
  git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  git(seed, 'init', '-q');
  git(seed, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  git(seed, 'config', 'user.name', 'Fixture');
  git(seed, 'config', 'user.email', 'fixture@example.test');
  fs.writeFileSync(path.join(seed, 'scripts/update.sh'), script, { mode });
  fs.writeFileSync(path.join(seed, 'README'), 'The deployment.\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-q', '-m', 'The deployment as it is');
  git(seed, 'remote', 'add', 'origin', origin);
  git(seed, 'push', '-q', 'origin', 'main');
  git(t, 'clone', '-q', origin, app);
  git(app, 'config', 'user.name', 'Fixture');
  git(app, 'config', 'user.email', 'fixture@example.test');

  const runs = path.join(t, 'runs');
  const calls = path.join(t, 'git-calls');
  return {
    t,
    app,
    /** Where the deployment is, as update.sh reports it. */
    head: () => git(app, 'rev-parse', '--short', 'HEAD'),
    /** A commit on the origin with `files` ({ path: text }) in it; its full hash. */
    push(files, message) {
      for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(seed, file), text);
      git(seed, 'commit', '-q', '-am', message);
      git(seed, 'push', '-q', 'origin', 'main');
      return git(seed, 'rev-parse', 'HEAD');
    },
    /**
     * The deployment's update.sh, run `how`: by absolute path from
     * elsewhere, as ./scripts/update.sh from the checkout, as
     * `bash scripts/update.sh` from the checkout, or from a shell that sets
     * PHONESYSTEM_UPDATE_PULLED to its own process number and `handoff`, and
     * then execs it. With `headUnread`, the first rev-parse fails, as when
     * where the checkout was before the pull cannot be read. Returns what it
     * said, the copies that got to the build, and how many times git was
     * asked to pull.
     */
    run(args = [], { env = {}, how = 'absolute', handoff, headUnread = false } = {}) {
      const [cmd, argv, cwd] = {
        absolute: [path.join(app, 'scripts/update.sh'), args, t],
        dotslash: ['sh', ['-c', 'exec ./scripts/update.sh "$@"', 'sh', ...args], app],
        bash: ['bash', ['scripts/update.sh', ...args], app],
        'exec with handoff': ['bash', ['-c', 'export PHONESYSTEM_UPDATE_PULLED="$$:$1"; shift; exec bash scripts/update.sh "$@"',
          'bash', handoff, ...args], app],
      }[how];
      fs.rmSync(calls, { force: true });
      const unread = path.join(t, 'rev-parse-failed');
      fs.rmSync(unread, { force: true });
      const r = spawnSync(cmd, argv, {
        cwd,
        encoding: 'utf8',
        // Handing over for ever would never finish.
        timeout: 30_000,
        env: {
          ...gitEnv(), PATH: `${bin}:${process.env.PATH}`, GIT_CALLS: calls, ...(headUnread ? { GIT_REV_PARSE_FAILS: unread } : {}), ...env,
        },
      });
      assert.equal(r.error, undefined, String(r.error));
      const asked = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : [];
      return { ...r, runs: readRuns(runs), pulls: asked.filter((c) => / pull /.test(` ${c} `)).length };
    },
  };
}

/** What each copy that got to the build wrote down, in order. */
function readRuns(file) {
  if (!fs.existsSync(file)) return [];
  const fields = fs.readFileSync(file, 'utf8').split('\0');
  fields.pop();
  const out = [];
  while (fields.length) {
    const [name, before, after, branch, handoff, argc] = fields.splice(0, 6);
    out.push({ name, before, after, branch, handoff, args: fields.splice(0, Number(argc)) });
  }
  return out;
}

const count = (text, re) => (text.match(new RegExp(re, 'gm')) || []).length;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-update-reexec-'));
  bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(dir, 'home'));
  const stand = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  // update.sh checks it is root. Nothing it does here needs to be.
  stand('id', `if [ "$#" -eq 1 ] && [ "$1" = -u ]; then echo 0; exit 0; fi\nexec ${q(which('id'))} "$@"`);
  // asowner(): sudo -u OWNER -H command... -- the command, as whoever this is.
  stand('sudo', [
    'if [ "$1" != -u ] || [ "$3" != -H ]; then echo "sudo stand-in: not asowner: $*" >&2; exit 99; fi',
    'shift 3',
    'exec "$@"',
  ].join('\n'));
  stand('npm', 'exit 0');
  stand('git', [
    'printf \'%s\\n\' "$*" >> "$GIT_CALLS"',
    // Once, when asked to, rev-parse fails, as if HEAD could not be read.
    'if [ -n "${GIT_REV_PARSE_FAILS-}" ] && [ ! -e "$GIT_REV_PARSE_FAILS" ]; then',
    '  case " $* " in *" rev-parse "*) : > "$GIT_REV_PARSE_FAILS"; echo "fatal: stand-in" >&2; exit 128 ;; esac',
    'fi',
    // And GIT_REFUSES, when set, is a command it will not do.
    'case " $* " in *" ${GIT_REFUSES:-} "*) [ -z "${GIT_REFUSES:-}" ] || { echo "fatal: the stand-in refuses $GIT_REFUSES" >&2; exit 128; } ;; esac',
    `exec ${q(which('git'))} "$@"`,
  ].join('\n'));
});

after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('a pull that changes update.sh hands the rest of the update to the new copy', () => {
  test('the new copy carries on, once, and does not pull again', () => {
    const f = fixture('changed', copy('old'));
    const before = f.head();
    const after = f.push({ 'scripts/update.sh': copy('new') }, 'The update gains a step');
    const r = f.run();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(after.startsWith(f.head()), 'the deployment was not pulled');

    assert.deepEqual(r.runs.map((x) => x.name), ['new']);
    assert.equal(r.pulls, 1);
    assert.equal(count(r.stdout, '^The rest of the update'), 1);
    // The commit before and after, said once, by the copy that pulled, and
    // handed to the one that carried on.
    assert.equal(r.runs[0].before, before);
    assert.equal(r.runs[0].after, f.head());
    assert.equal(count(r.stdout, '^Updated '), 1);
    assert.match(r.stdout, new RegExp(`^Updated ${before} -> ${f.head()}\\n {2}[0-9a-f]+ The update gains a step$`, 'm'));
    assert.equal(count(r.stdout, '^(Already at|Now at) '), 0);
    // The header once, and the hand-over said where it happens.
    assert.equal(count(r.stdout, '^app: '), 1);
    assert.equal(count(r.stdout, '^Pulling\\.\\.\\.$'), 1);
    assert.match(r.stdout, new RegExp([
      `^Updated ${before} -> ${f.head()}`,
      '  [0-9a-f]+ The update gains a step',
      '',
      'That pull changed /.*/app/scripts/update\\.sh, and the copy running is the one from before it\\.',
      'Continuing the update with the new copy of /.*/app/scripts/update\\.sh, without pulling again\\.',
      '',
      'The rest of the update, from the new copy\\.$',
    ].join('\n'), 'm'));
    // Nothing after the hand-over finds it in its environment.
    assert.equal(r.runs[0].handoff, 'unset');
  });

  test('a new copy whose own file changes under it still does not hand over again', () => {
    // It does not look: the copy before it has pulled, and said so. Were it
    // to look, it would find its file changed, hand over to itself, and do so
    // for as long as there was a run.
    const restless = changed(
      '\nSELF_SUM="$(sha256sum 2>/dev/null < "$SELF" || true)"\n',
      '\nSELF_SUM="$(sha256sum 2>/dev/null < "$SELF" || true)"\nprintf \'# again\\n\' >> "$SELF"\n',
    );
    const f = fixture('restless', copy('old'));
    f.push({ 'scripts/update.sh': copy('new', { head: restless }) }, 'An update that changes itself');
    const r = f.run();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(r.runs.map((x) => x.name), ['new']);
    assert.equal(r.pulls, 1);
  });

  test('a pull that leaves update.sh as it was carries on in the copy running', () => {
    const f = fixture('unchanged', copy('old'));
    const before = f.head();
    f.push({ README: 'The deployment, described.\n' }, 'Only the README');
    const r = f.run([], { how: 'dotslash' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(r.runs.map((x) => x.name), ['old']);
    assert.equal(r.pulls, 1);
    assert.match(r.stdout, new RegExp(`^Updated ${before} -> ${f.head()}$`, 'm'));
    assert.doesNotMatch(r.stdout, /That pull changed|Continuing/);

    // And nothing new on the origin at all.
    const again = f.run([], { how: 'dotslash' });
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.deepEqual(again.runs.map((x) => x.name), ['old', 'old']);
    assert.match(again.stdout, new RegExp(`^Already at ${f.head()} -- nothing new on origin/main\\.$`, 'm'));
    assert.doesNotMatch(again.stdout, /That pull changed|Continuing/);
  });

  test('the arguments reach the new copy as they were given, however it was started', () => {
    const args = ['--first', 'two words', '', '$(touch run-by-the-shell)', '*', 'a\nb', '-'];
    for (const how of ['absolute', 'dotslash', 'bash']) {
      const f = fixture(`args-${how}`, copy('old'));
      f.push({ 'scripts/update.sh': copy('new') }, 'The update gains a step');
      const r = f.run(args, { how });
      assert.equal(r.status, 0, `${how}: ${r.stdout}${r.stderr}`);
      assert.deepEqual(r.runs.map((x) => x.name), ['new'], how);
      assert.deepEqual(r.runs[0].args, args, how);
      assert.ok(!fs.existsSync(path.join(f.app, 'run-by-the-shell')), how);
      assert.ok(!fs.existsSync(path.join(f.t, 'run-by-the-shell')), how);
    }
  });

  test('under `bash scripts/update.sh`, a file that is not executable is handed over all the same', () => {
    // The new copy is started by the bash running the old one, not by its
    // first line, which needs the file executable. Here it is not, in either
    // commit, as on a checkout whose modes were lost or a mount that is
    // noexec -- and as root too, which may run no file without an x bit.
    const args = ['one', 'two words'];
    const f = fixture('not-executable', copy('old'), { mode: 0o644 });
    f.push({ 'scripts/update.sh': copy('new') }, 'The update gains a step');
    assert.match(git(path.join(f.t, 'origin.git'), 'ls-tree', 'main', 'scripts/update.sh'), /^100644 /);
    const r = f.run(args, { how: 'bash' });
    assert.equal(fs.statSync(path.join(f.app, 'scripts/update.sh')).mode & 0o111, 0, 'the new copy is executable');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(r.runs.map((x) => [x.name, x.args]), [['new', args]]);
    assert.equal(r.pulls, 1);
  });

  test('the new copy works on the branch the old one pulled, whatever its own default', () => {
    const f = fixture('branch', copy('old'));
    f.push({
      'scripts/update.sh': copy('new', { head: changed('\nBRANCH="${BRANCH:-main}"\n', '\nBRANCH="${BRANCH:-elsewhere}"\n') }),
    }, 'A different default');
    const r = f.run();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(r.runs.map((x) => [x.name, x.branch]), [['new', 'main']]);
  });

  test('what the pull brought is said by the copy that pulled, whatever the copy it hands over to says', () => {
    // A copy from before there were hand-overs -- as when update.sh is put
    // back to one -- knows nothing of PHONESYSTEM_UPDATE_PULLED: it says
    // what it says, pulls again, and finds nothing new. That is not what
    // this pull brought, so it has been said before the hand-over.
    const older = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'APP="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"',
      'BRANCH="${BRANCH:-main}"',
      "say() { printf '%s\\n' \"$*\"; }",
      'BEFORE="$(git -C "$APP" rev-parse --short HEAD)"',
      'git -C "$APP" pull -q --ff-only origin "$BRANCH"',
      'AFTER="$(git -C "$APP" rev-parse --short HEAD)"',
      '[ "$BEFORE" != "$AFTER" ] || say "Already at $AFTER -- nothing new on origin/$BRANCH."',
      '',
    ].join('\n');
    const f = fixture('older', copy('old'));
    const before = f.head();
    f.push({ 'scripts/update.sh': copy('older', { head: older }) }, 'The update as it was');
    const r = f.run();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(r.runs.map((x) => x.name), ['older']);
    assert.equal(count(r.stdout, '^Updated '), 1);
    assert.match(r.stdout, new RegExp(`^Updated ${before} -> ${f.head()}\\n {2}[0-9a-f]+ The update as it was\\n\\nThat pull changed `, 'm'));
  });

  test('a new copy bash cannot read stops the update, loudly, before anything is built, and the pull is undone', () => {
    // The mistake is at the end, so bash running the file would have got
    // through the pull and the build before it found it.
    const f = fixture('unreadable', copy('old'));
    const before = f.head();
    const after = f.push({ 'scripts/update.sh': copy('new', { tail: 'if [ -n "$AFTER" ]; then' }) }, 'A mistake');
    const r = f.run();
    assert.notEqual(r.status, 0, r.stdout);
    assert.match(r.stdout, new RegExp(`^Updated ${before} -> ${after.slice(0, 7)}[0-9a-f]*\\n {2}[0-9a-f]+ A mistake$`, 'm'));
    assert.deepEqual(r.runs, [], 'a copy went on to build');
    assert.equal(r.pulls, 1);
    assert.match(r.stdout, /^bash cannot read \/.*\/app\/scripts\/update\.sh:\n {2}.*syntax error/m);
    assert.match(r.stdout, /^So the update stops here, with nothing built or restarted/m);
    assert.equal(count(r.stdout, '^Updated '), 1);
    assert.doesNotMatch(r.stdout, /That pull changed|Continuing/);

    // Put back, with the copy that ran: left there, the one that does not
    // parse would be the next update.
    assert.match(r.stdout, new RegExp(`^The pull is undone, and the checkout back at ${before}:`, 'm'));
    assert.equal(f.head(), before);
    assert.equal(fs.readFileSync(path.join(f.app, 'scripts/update.sh'), 'utf8'), copy('old'));
    assert.equal(git(f.app, 'status', '--porcelain'), '');

    // So the update run again stops in the same place...
    const again = f.run();
    assert.notEqual(again.status, 0, again.stdout);
    assert.deepEqual(again.runs, []);
    assert.equal(again.pulls, 1);
    assert.equal(f.head(), before);

    // ...until the copy on the origin is mended, and then hands over to it.
    const mended = f.push({ 'scripts/update.sh': copy('mended') }, 'The mistake mended');
    const last = f.run();
    assert.equal(last.status, 0, last.stdout + last.stderr);
    assert.deepEqual(last.runs.map((x) => [x.name, x.before]), [['mended', before]]);
    assert.ok(mended.startsWith(f.head()));
  });

  test('a new copy that could not get as far as the pull is undone, so that the update can pull its mending', () => {
    // Left in the checkout, it would stop every update before the pull --
    // including the one that would have brought the copy that mends it.
    const f = fixture('unreadable-early', copy('old'));
    const before = f.head();
    f.push({ 'scripts/update.sh': copy('new', { head: changed('\nesac\n', '\nesca\n') }) }, 'A mistake near the top');
    const r = f.run();
    assert.notEqual(r.status, 0, r.stdout);
    assert.deepEqual(r.runs, []);
    assert.equal(f.head(), before);

    f.push({ 'scripts/update.sh': copy('mended') }, 'The mistake mended');
    const again = f.run();
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.equal(again.pulls, 1);
    assert.deepEqual(again.runs.map((x) => x.name), ['mended']);
  });

  test('a copy bash cannot read that cannot be undone, or is already there, stops before the build, and says how to go on', () => {
    const byHand = (f, r) => {
      assert.notEqual(r.status, 0, r.stdout);
      assert.deepEqual(r.runs, [], 'a copy went on to build');
      assert.match(r.stdout, /^bash cannot read \/.*\/app\/scripts\/update\.sh:\n {2}.*syntax error/m);
      assert.match(r.stdout, new RegExp(`^The checkout is at ${f.head()}, and the copy bash cannot read is the one the next\\nupdate would run`, 'm'));
      assert.match(r.stdout, /^ {2}sudo -u \S+ git -C \S+ pull --ff-only origin main$/m);
      assert.ok(r.stdout.includes(` git -C ${f.app} pull --ff-only origin main\n`), r.stdout);
    };
    const mistake = { tail: 'if [ -n "$AFTER" ]; then' };

    // Where the checkout was before the pull could not be read, so there is
    // nowhere to put it back to.
    const unread = fixture('unreadable-unread', copy('old'));
    const after = unread.push({ 'scripts/update.sh': copy('new', mistake) }, 'A mistake');
    const r = unread.run([], { headUnread: true });
    byHand(unread, r);
    assert.ok(after.startsWith(unread.head()));

    // Putting it back failed, and the update says what git said.
    const refused = fixture('unreadable-refused', copy('old'));
    refused.push({ 'scripts/update.sh': copy('new', mistake) }, 'A mistake');
    const rr = refused.run([], { env: { GIT_REFUSES: 'reset' } });
    byHand(refused, rr);
    assert.match(rr.stdout, /^Putting the checkout back at [0-9a-f]+ failed:\n {2}fatal: the stand-in refuses reset$/m);

    // One already there, that did not come through here -- pulled by hand,
    // say. With nothing new to pull, it would go on into the build and stop
    // at its mistake partway through.
    const there = fixture('unreadable-there', copy('there', mistake));
    const rt = there.run();
    byHand(there, rt);
    assert.equal(rt.pulls, 1);
  });

  test('a new copy that cannot be started stops the update, saying so, rather than on bash\'s word alone', () => {
    // Under set -e bash leaves on a failed exec whatever follows it. The bash
    // that would start the new copy is made one that is not there.
    const f = fixture('no-exec', copy('old', { head: changed(' exec "$BASH" "$SELF" "$@"\n', ' exec /nonexistent/bash "$SELF" "$@"\n') }));
    const before = f.head();
    f.push({ 'scripts/update.sh': copy('new') }, 'The update gains a step');
    const r = f.run();
    assert.equal(r.status, 1, r.stdout + r.stderr);
    // What the pull brought has been said: the update run again finds
    // nothing new, and would not say it.
    assert.match(r.stdout, new RegExp(`^Updated ${before} -> ${f.head()}\\n {2}[0-9a-f]+ The update gains a step$`, 'm'));
    assert.match(r.stderr, /^error: could not start the new copy of .*update\.sh\. Nothing has been built or restarted; run the update again/m);
    assert.deepEqual(r.runs, []);
    assert.equal(r.pulls, 1);
  });
});

describe('the hand-over is taken only from the copy that pulled', () => {
  test('a stray PHONESYSTEM_UPDATE_PULLED is refused, and nothing is pulled', () => {
    // From the environment, it names some other process: the one that set
    // it, or none.
    for (const value of ['', 'abc1234', 'unknown', '1:abc1234', '1:unknown', ':abc1234', 'abc1234:1']) {
      const f = fixture(`stray-${Buffer.from(value).toString('hex')}`, copy('old'));
      const before = f.head();
      f.push({ 'scripts/update.sh': copy('new') }, 'The update gains a step');
      const r = f.run([], { env: { PHONESYSTEM_UPDATE_PULLED: value } });
      assert.notEqual(r.status, 0, `${JSON.stringify(value)}: ${r.stdout}`);
      assert.match(r.stderr, /^error: PHONESYSTEM_UPDATE_PULLED=.* was not set by the copy of this script that pulled, and would skip the pull\. Nothing has been changed/, JSON.stringify(value));
      assert.equal(r.pulls, 0, JSON.stringify(value));
      assert.deepEqual(r.runs, [], JSON.stringify(value));
      assert.equal(f.head(), before, JSON.stringify(value));
      assert.equal(r.stdout, '', JSON.stringify(value));
    }
  });

  test('from this very process, only a commit or "unknown" is taken: never anything git would read otherwise', () => {
    for (const commit of ['--output=/tmp/x', 'abc1234 --all', 'abc1234;id', 'HEAD', 'HEAD~3', 'ABC1234',
      'abc', 'abc1234\n', '\nabc1234', 'abc1234..', '', 'unknown ', ' unknown', 'g123456', 'a'.repeat(65)]) {
      const f = fixture(`bogus-${Buffer.from(commit).toString('hex').slice(0, 24)}`, copy('old'));
      const before = f.head();
      f.push({ 'scripts/update.sh': copy('new') }, 'The update gains a step');
      const r = f.run([], { how: 'exec with handoff', handoff: commit });
      assert.notEqual(r.status, 0, `${JSON.stringify(commit)}: ${r.stdout}`);
      assert.match(r.stderr, /^error: PHONESYSTEM_UPDATE_PULLED=/, JSON.stringify(commit));
      assert.equal(r.pulls, 0, JSON.stringify(commit));
      assert.deepEqual(r.runs, [], JSON.stringify(commit));
      assert.equal(f.head(), before, JSON.stringify(commit));
    }
  });

  test('set by hand to this process and a commit, the pull is skipped, and the update says so first', () => {
    // Somebody who goes as far as exec'ing the update from a shell that names
    // itself gets what they asked for -- and it is not silent: the first
    // thing said is that this copy is carrying on without a pull.
    const f = fixture('by-hand', copy('old'));
    const before = f.head();
    f.push({ 'scripts/update.sh': copy('new') }, 'The update gains a step');
    const r = f.run(['x'], { how: 'exec with handoff', handoff: before });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.pulls, 0);
    assert.match(r.stdout, /^Continuing the update with the new copy of .*, without pulling again\.\n\nThe rest of the update/);
    assert.doesNotMatch(r.stdout, /^(Already at|Updated|Now at) /m);
    assert.deepEqual(r.runs.map((x) => [x.name, x.before, x.handoff, x.args]), [['old', before, 'unset', ['x']]]);
  });

  test('where the checkout was before cannot be read, the update says so, rather than asking git for a log from it', () => {
    // "unknown..abc1234" is not a range git can list, and a failed log would
    // stop the update between the pull and the build. The new copy is handed
    // "unknown" too, and takes it.
    const f = fixture('unknown', copy('old'));
    f.push({ 'scripts/update.sh': copy('new') }, 'The update gains a step');
    const r = f.run([], { headUnread: true });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.pulls, 1);
    assert.equal(count(r.stdout, '^Now at '), 1);
    assert.match(r.stdout, new RegExp(`^Now at ${f.head()}\\. Where the checkout was before could not be read, so what changed is not listed\\.\\n\\nThat pull changed `, 'm'));
    assert.doesNotMatch(r.stdout, /^Updated /m);
    assert.deepEqual(r.runs.map((x) => [x.name, x.before, x.after]), [['new', 'unknown', f.head()]]);
  });

  test('a branch that is not a branch name is refused before anything is asked of git', () => {
    for (const branch of ['--upload-pack=touch /tmp/x', '-', 'main dev', 'main;id', '$(id)', 'main\n']) {
      const f = fixture(`branch-${Buffer.from(branch).toString('hex')}`, copy('old'));
      const r = f.run([], { env: { BRANCH: branch } });
      assert.notEqual(r.status, 0, JSON.stringify(branch));
      assert.match(r.stderr, /is not a branch name/, JSON.stringify(branch));
      assert.equal(r.pulls, 0, JSON.stringify(branch));
      assert.deepEqual(r.runs, [], JSON.stringify(branch));
    }
  });
});
