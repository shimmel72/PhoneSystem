import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * No credential may be committed.
 *
 * This exists because telling people not to commit secrets does not work. It
 * has happened twice on this repository: once as a default parameter in
 * services/porting.js, and once in server/.env.example -- the file whose own
 * first paragraph says never to put a real value in it. Both times the key had
 * to be rotated, because deleting the line does not remove it from history.
 *
 * A rule nothing enforces is not a rule. `npm test` runs in CI on every push
 * and every pull request, so this is the point where the third attempt stops
 * being mergeable instead of becoming another rotation.
 *
 * It scans the *tracked* files -- what git would publish -- rather than the
 * working tree, so an ignored server/.env holding the real key is correctly
 * none of its business.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');

/**
 * Patterns are built from pieces so this file does not match itself. A
 * secret-scanner that trips on its own source is a scanner people delete.
 */
const K = 'KEY';
const SK = 'sk';
const AKIA = 'AKIA';

const PATTERNS = [
  // Telnyx: KEY + 32 hex + _ + secret. The one that has actually happened.
  { name: 'Telnyx API key', re: new RegExp(`${K}[0-9A-F]{16,}_[A-Za-z0-9]{16,}`) },
  // OpenAI and friends.
  { name: 'sk- style API key', re: new RegExp(`\\b${SK}-[A-Za-z0-9_-]{20,}`) },
  // Stripe: a secret or restricted key, for the sandbox or for real money,
  // and a webhook signing secret. Long enough to be the real thing; the
  // stand-ins the payment tests use (sk_test_stubkey) are not.
  { name: 'Stripe API key', re: new RegExp(`\\b(${SK}|rk)_(live|test)_[A-Za-z0-9]{16,}`) },
  { name: 'Stripe webhook signing secret', re: new RegExp(`\\bwh${'sec'}_[A-Za-z0-9]{20,}`) },
  // AWS access key id.
  { name: 'AWS access key', re: new RegExp(`\\b${AKIA}[0-9A-Z]{16}\\b`) },
  // Any PEM private key.
  { name: 'private key block', re: /-----BEGIN (RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
  // A JWT with a real signature. Three base64url segments, the last non-empty.
  { name: 'signed JWT', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
];

/**
 * Files that legitimately contain key-shaped text.
 *
 * Deliberately short, and each entry is a file whose whole purpose is to talk
 * about credentials. Adding to this list should feel like a decision.
 */
const ALLOWED = new Set([
  'server/test/secrets.test.js', // this file: the patterns themselves
]);

/**
 * Exact strings that are documentation, not credentials.
 *
 * By exact match, and only for values a vendor publishes in their own docs.
 * The alternative was exempting a whole file, which stops it being scanned
 * for the real thing -- and the file in question is the one that handles AWS
 * signing, so it is close to the last file worth going blind on.
 *
 * These two are AWS's canonical example pair, used in their published
 * Signature Version 4 test vectors. The signing test needs the exact secret
 * or it cannot check its answer against theirs.
 */
const EXAMPLES = new Set([
  'AKIAIOSFODNN7EXAMPLE',
  'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
]);

const BINARY = /\.(png|jpe?g|gif|ico|woff2?|ttf|eot|pdf|zip|gz|mp3|wav|db)$/i;

const trackedFiles = () =>
  execFileSync('git', ['ls-files', '-z'], { cwd: repo, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean)
    .filter((f) => !BINARY.test(f) && !ALLOWED.has(f));

describe('no credential is committed', () => {
  test('no tracked file contains something shaped like a secret', () => {
    const found = [];
    for (const file of trackedFiles()) {
      const full = path.join(repo, file);
      let text;
      try {
        text = fs.readFileSync(full, 'utf8');
      } catch {
        continue; // deleted in the index, or unreadable
      }
      if (text.includes('\0')) continue; // binary that slipped the extension list

      text.split('\n').forEach((line, i) => {
        for (const { name, re } of PATTERNS) {
          const hit = re.exec(line);
          // The matched text, not the line: a real key on the same line as an
          // example is still a real key.
          if (hit && !EXAMPLES.has(hit[0])) found.push(`${file}:${i + 1}  ${name}`);
        }
      });
    }

    assert.deepEqual(
      found,
      [],
      `A credential appears to be committed:\n  ${found.join('\n  ')}\n\n` +
        'Rotate it at the provider -- removing the line does not take it out of\n' +
        'git history. Put the real value in server/.env, which is gitignored.',
    );
  });

  test('the env template is a template, with no values filled in', () => {
    // The specific mistake that has happened: filling in the tracked example
    // file rather than copying it to the gitignored server/.env. Every secret
    // there must be an empty assignment.
    const file = path.join(repo, 'server', '.env.example');
    const secretish = /^([A-Z0-9_]*(KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL)[A-Z0-9_]*)=(.*)$/;
    // Names that match the pattern and are not secrets. Each is here for a
    // stated reason rather than to quieten the test.
    const NOT_SECRET = new Set([
      'TOKEN_TTL', // a duration, "12h"
      'APP_TOKEN_TTL', // the same, for handsets: "180d"
      'DEMO_PASSWORD', // the published demo login; it is in the README
      'PARK_KEY_START', // a line key number on a desk phone, "2"
    ]);
    const filled = [];

    for (const [i, line] of fs.readFileSync(file, 'utf8').split('\n').entries()) {
      if (line.trimStart().startsWith('#')) continue;
      const m = secretish.exec(line.trim());
      if (!m || NOT_SECRET.has(m[1])) continue;
      const value = m[3].trim();
      // A placeholder is fine and useful; a value that looks real is not.
      if (!value || /^(change-me|your-|<|\.\.\.)/i.test(value)) continue;
      filled.push(`${i + 1}: ${m[1]}`);
    }

    assert.deepEqual(
      filled,
      [],
      `server/.env.example has real-looking values:\n  ${filled.join('\n  ')}\n\n` +
        'That file is tracked by git. The real values belong in server/.env,\n' +
        'which is not.',
    );
  });

  test('no file that could hold real values is tracked', () => {
    // server/env.example -- a copy of the template one character away from the
    // gitignored name -- was committed with a live key in it. The near-miss
    // filename is the trap, so the check is on the shape of the name.
    //
    // Source files are exempt from the *name* check and only from that: a
    // module legitimately called env.js reads configuration, it does not hold
    // it, and matching it here fired on the code that loads .env rather than
    // on any credential. What it might contain is not waved through -- the
    // test above scans the contents of every tracked file, which is the check
    // that would catch a secret pasted into one.
    const SOURCE = /\.(js|mjs|cjs|jsx|ts|tsx)$/;
    const bad = trackedFiles().filter((f) => {
      const base = path.basename(f);
      if (base === '.env.example') return false; // the one tracked template
      if (SOURCE.test(base)) return false;
      // env, .env, env.example, .env.local -- and .envrc, which is direnv's
      // and routinely holds `export SECRET=...`.
      return /^\.?env(\.|rc$|$)/.test(base);
    });
    assert.deepEqual(bad, [], `These look like real env files and are tracked: ${bad.join(', ')}`);
  });
});

describe('credentials come from a cryptographic source', () => {
  // Math.random is V8's xorshift128+: uniform, fast, and recoverable from a
  // handful of outputs. These are SIP passwords on a switch whose 5060 faces
  // the internet, and any customer administrator can read their own devices'
  // credentials through the portal -- so a few of their own is enough to
  // predict the ones issued next, which belong to other tenants.
  test('nothing that issues a credential calls Math.random', () => {
    const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
    const offenders = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.name.endsWith('.js')) continue;
        // The simulated switch invents call traffic and the seed invents a
        // demo platform. Neither issues anything anybody authenticates with.
        if (/services\/asterisk\.js$|db\/seed\.js$|services\/number-provider\.js$|services\/mailer\.js$/.test(full)) {
          continue;
        }
        for (const line of fs.readFileSync(full, 'utf8').split('\n')) {
          const code = line.trim();
          // Comments explaining why not to use it are not uses of it.
          if (code.startsWith('*') || code.startsWith('//') || code.startsWith('/*')) continue;
          if (code.includes('Math.random')) offenders.push(`${path.relative(root, full)}: ${code}`);
        }
      }
    };
    walk(root);
    assert.deepEqual(offenders, [], `Math.random in a credential path:\n${offenders.join('\n')}`);
  });

  test('sipSecret is long, unpredictable and free of ambiguous characters', async () => {
    const { sipSecret, randomPin } = await import('../src/lib/slug.js');
    const seen = new Set();
    for (let i = 0; i < 500; i++) {
      const s = sipSecret();
      assert.equal(s.length, 24);
      // 0/O and 1/l/I are left out: these get read down a phone line.
      assert.doesNotMatch(s, /[0O1lI]/);
      seen.add(s);
    }
    assert.equal(seen.size, 500, 'sipSecret repeated itself');
    assert.match(randomPin(), /^\d{4}$/);
    assert.equal(new Set(Array.from({ length: 200 }, () => randomPin(8))).size, 200);
  });
});

/**
 * The key file itself, which is the one secret that cannot be rotated.
 *
 * Every stored SIP password, voicemail PIN, trunk password and carrier PIN is
 * encrypted with it. Replacing it does not lock somebody out of one thing --
 * it makes all of them permanently unreadable, and the deployment goes on
 * looking healthy until a phone tries to register.
 */
describe('the encryption key on disk', () => {
  const run = (dir, body) => {
    const env = { ...process.env, DB_PATH: path.join(dir, 'data', 'test.db') };
    delete env.SECRET_KEY;
    return execFileSync(
      process.execPath,
      ['--input-type=module', '-e', `const { secretKey } = await import('./src/lib/secrets.js');\n${body}`],
      { cwd: path.join(repo, 'server'), env, encoding: 'utf8', stdio: 'pipe' },
    );
  };

  const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'secret-key-'));

  test('a key that is already there is used, not replaced', () => {
    const dir = scratch();
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
    const file = path.join(dir, 'data', 'secret.key');
    const key = 'a'.repeat(64);
    fs.writeFileSync(file, key);

    const out = run(dir, 'console.log(secretKey().toString("hex"));');
    assert.equal(out.trim(), key);
    assert.equal(fs.readFileSync(file, 'utf8'), key);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a key file that cannot be read is refused, never overwritten', () => {
    // Buffer.from(s, 'hex') stops at the first character it cannot read rather
    // than throwing, so a key restored as base64, wrapped by an editor, kept
    // with its variable-name prefix, or short by one character all arrive
    // looking like a short key. Generating over the top of any of them
    // destroys every credential in the database, irreversibly -- and the old
    // code did exactly that, printing the ordinary first-run message.
    for (const bad of ['not-hex-at-all', 'SECRET_KEY=' + 'a'.repeat(64), 'a'.repeat(63), '']) {
      const dir = scratch();
      fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
      const file = path.join(dir, 'data', 'secret.key');
      fs.writeFileSync(file, bad);

      assert.throws(
        () => run(dir, 'secretKey();'),
        /is not a 32-byte hex key|Refusing to generate/,
        `a key file containing ${JSON.stringify(bad)} was not refused`,
      );
      assert.equal(fs.readFileSync(file, 'utf8'), bad, 'the unreadable key file was overwritten');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a genuine first install still generates one', () => {
    const dir = scratch();
    // The last line: generating one also prints the back-it-up notice, which
    // is the point of that message and worth asserting is still there.
    const out = run(dir, 'console.log(secretKey().length);');
    assert.match(out, /generated an encryption key/);
    assert.equal(out.trim().split('\n').pop(), '32');
    const file = path.join(dir, 'data', 'secret.key');
    assert.match(fs.readFileSync(file, 'utf8').trim(), /^[0-9a-f]{64}$/);
    // 0600: the whole point of keeping it out of the database is that it is
    // not readable by everything that can read the directory.
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
