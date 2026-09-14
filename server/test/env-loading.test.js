import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

/**
 * Configuration must not depend on where the process was started.
 *
 * `import 'dotenv/config'` reads `.env` from the working directory, which
 * silently made the launch command part of the configuration. Started from
 * `server/` the portal was configured; started from the repository root --
 * which is exactly what `WorkingDirectory=/opt/phonesystem/app` with
 * `ExecStart=node server/src/index.js` does -- it found no file, loaded
 * nothing, and ran on defaults.
 *
 * That failure is invisible. The database falls back to a second file, so
 * migrations run and seed into a database nobody is looking at while the real
 * one appears frozen; mail is absent; every provider reads simulated; and the
 * production refusal to boot names a JWT_SECRET that is plainly set in the
 * file being ignored.
 *
 * Nothing here writes to server/.env, deliberately. An earlier version did,
 * and `node --test` runs files in parallel -- so for the moment that file
 * existed it was the configuration every other suite's spawned server read,
 * and four unrelated tests failed with symptoms nowhere near the cause.
 */

const SERVER = path.join(import.meta.dirname, '..');
const clean = { PATH: process.env.PATH, HOME: process.env.HOME };

/** Asks a fresh process, started in `cwd`, what it resolved. */
function resolvedFrom(cwd, env = {}) {
  const out = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const { ENV_FILE } = await import(${JSON.stringify(path.join(SERVER, 'src/lib/env.js'))});
       const { DB_PATH } = await import(${JSON.stringify(path.join(SERVER, 'src/db/index.js'))});
       console.log(JSON.stringify({ ENV_FILE, DB_PATH }));`,
    ],
    { cwd, env: { ...clean, ...env }, encoding: 'utf8' },
  );
  return JSON.parse(out.trim().split('\n').pop());
}

// The repository root (systemd), server/ (a shell), and somewhere unrelated
// (a cron entry with no directory of its own).
const PLACES = [path.join(SERVER, '..'), SERVER, os.tmpdir()];

describe('finding server/.env', () => {
  test('the same file is looked for from any working directory', () => {
    const expected = path.join(SERVER, '.env');
    for (const cwd of PLACES) {
      assert.equal(resolvedFrom(cwd).ENV_FILE, expected, `looked elsewhere when started from ${cwd}`);
    }
  });

  test('a relative DB_PATH names one file, not one per caller', () => {
    // This is what made two databases: `./data/phonesystem.db` resolved
    // against the caller, so systemd and a shell each had their own, and both
    // looked perfectly healthy to whoever opened them.
    const expected = path.join(SERVER, 'data', 'phonesystem.db');
    for (const cwd of PLACES) {
      const { DB_PATH } = resolvedFrom(cwd, { DB_PATH: './data/phonesystem.db' });
      assert.equal(DB_PATH, expected, `a different database when started from ${cwd}`);
    }
  });

  test('an absolute DB_PATH is used exactly as given', () => {
    const absolute = path.join(os.tmpdir(), 'somewhere', 'chosen.db');
    for (const cwd of PLACES) {
      assert.equal(resolvedFrom(cwd, { DB_PATH: absolute }).DB_PATH, absolute);
    }
  });

  test('with no DB_PATH at all, the fallback is still one fixed file', () => {
    const expected = path.join(SERVER, 'data', 'phonesystem.db');
    for (const cwd of PLACES) {
      assert.equal(resolvedFrom(cwd).DB_PATH, expected);
    }
  });
});

/**
 * Settings that are in the file and did not survive being read.
 *
 * `.env` is not a format that fails loudly. One unterminated quote makes
 * dotenv fold every following line into that value -- correctly, by the
 * syntax -- and the portal then starts cleanly with settings that are plainly
 * present and plainly not in effect. Nothing downstream can tell that apart
 * from a deliberate choice of the defaults.
 *
 * Seen in the field exactly this way: SIP_REGISTRAR_HOST sitting in the file
 * and undefined in the process, so handsets were told to use an account name
 * with no DNS behind it, and the diagnostics reported that as a DNS problem.
 *
 * Tested against strings rather than a file, for the reason at the top of
 * this suite: writing server/.env would make it the configuration every other
 * suite's spawned server reads.
 */
describe('a .env that silently loses settings', () => {
  test('names what was lost and what ate it', async () => {
    const { analyzeEnvText } = await import('../src/lib/env.js');
    const { lost, culprit } = analyzeEnvText(
      [
        'JWT_SECRET=' + 'a'.repeat(48),
        'MAIL_FROM="Skyway <no-reply@example.com>',
        'SIP_REGISTRAR_HOST=pbx.example.com',
        'SECRET_KEY=deadbeef',
        'TELNYX_API_KEY=abc123"',
        'PUBLIC_BASE_URL=https://portal.example.com',
      ].join('\n'),
    );

    assert.deepEqual(lost, ['SIP_REGISTRAR_HOST', 'SECRET_KEY', 'TELNYX_API_KEY']);
    // Naming the culprit is most of the value: the lost settings are spread
    // down the file and the fault is one character on a line above them all.
    assert.equal(culprit, 'MAIL_FROM');
    // The quote closes on TELNYX_API_KEY's line, so what follows survives.
    assert.ok(!lost.includes('PUBLIC_BASE_URL'));
  });

  test('an ordinary file loses nothing', async () => {
    const { analyzeEnvText } = await import('../src/lib/env.js');
    const { lost, culprit } = analyzeEnvText(
      [
        '# A comment, and a commented-out setting that is not lost, it is absent.',
        '# SIP_REGISTRAR_HOST=old.example.com',
        'JWT_SECRET=secret',
        'MAIL_FROM="Skyway <no-reply@example.com>"',
        'export SIP_PORT_UDP=5060',
        '',
        'EMPTY=',
      ].join('\n'),
    );
    assert.deepEqual(lost, []);
    assert.equal(culprit, null);
  });

  test('a deliberate multiline value is not mistaken for a fault', async () => {
    const { analyzeEnvText } = await import('../src/lib/env.js');
    // A private key in a .env is a real thing people do. The newline alone is
    // not the signal -- what matters is whether a *setting* disappeared into
    // the value.
    for (const value of [
      '"-----BEGIN KEY-----\nabc\n-----END KEY-----"',
      // Base64 padding is the trap: `d29ybGQ=` is a perfectly good match for
      // "a line that looks like KEY=", and is not a setting at all. The first
      // version of this check reported it as one.
      '"aGVsbG8=\nd29ybGQ=\n"',
    ]) {
      const { lost, culprit } = analyzeEnvText(`TLS_KEY=${value}\nJWT_SECRET=secret\n`);
      assert.deepEqual(lost, [], `${value} should not look like a fault`);
      assert.equal(culprit, null);
    }
  });

  test('a quote that never closes takes everything after it', async () => {
    const { analyzeEnvText } = await import('../src/lib/env.js');
    const { lost, culprit } = analyzeEnvText('JWT_SECRET=aaa\nMAIL_FROM="oops\nSIP_REGISTRAR_HOST=pbx.example.com\n');
    assert.deepEqual(lost, ['SIP_REGISTRAR_HOST']);
    assert.equal(culprit, 'MAIL_FROM');
  });

  test('a character that does not show up is named by its codepoint', async () => {
    const { analyzeEnvText } = await import('../src/lib/env.js');
    // A zero-width space inside the key. The line is correct in every editor
    // and parses as nothing, so it is not "lost" -- it was never a setting.
    // Printing it would show nothing, which is the whole problem, so the
    // codepoint is the message.
    const { lost, odd } = analyzeEnvText('JWT_SECRET=x\nSIP_REGISTRAR​_HOST=sip.example.com\n');
    assert.deepEqual(lost, []);
    assert.equal(odd.length, 1);
    assert.equal(odd[0].line, 2);
    assert.match(odd[0].characters, /U\+200B/);
  });

  test('a setting written twice with different values names both lines and the winner', async () => {
    const { analyzeEnvText } = await import('../src/lib/env.js');
    // The exact shape of the trap: the example file's empty placeholder,
    // with the real value added above it. dotenv keeps the later line, so
    // the real value is silently ignored and the file reads as correct.
    const { shadowed } = analyzeEnvText('MAIL_DRIVER=telnyx\nJWT_SECRET=x\nMAIL_DRIVER=\n');
    assert.deepEqual(shadowed, [
      { key: 'MAIL_DRIVER', ignored: 1, ignoredValue: 'telnyx', wins: 3, value: '' },
    ]);
    // Reported in the direction the file is read: the later line wins even
    // when it is the one with the value.
    const other = analyzeEnvText('MAIL_DRIVER=\nMAIL_DRIVER=telnyx\n').shadowed;
    assert.equal(other[0].value, 'telnyx');
    assert.equal(other[0].ignoredValue, '');
  });

  test('two identical lines are not reported, and a comment is not a line', async () => {
    const { analyzeEnvText } = await import('../src/lib/env.js');
    assert.deepEqual(analyzeEnvText('MAIL_DRIVER=telnyx\n# MAIL_DRIVER=ses\nMAIL_DRIVER=telnyx\n').shadowed, []);
  });

  test('a non-breaking space around the key is tolerated, because dotenv tolerates it', async () => {
    const { analyzeEnvText } = await import('../src/lib/env.js');
    // Reporting this would be a false alarm: the setting does load. The check
    // has to agree with the parser, not with an idea of what is tidy.
    const { lost, odd } = analyzeEnvText('JWT_SECRET=x\n SIP_REGISTRAR_HOST=sip.example.com\n');
    assert.deepEqual(lost, []);
    assert.deepEqual(odd, []);
  });
});
