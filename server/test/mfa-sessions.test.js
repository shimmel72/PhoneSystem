import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { totp, verifyTotp, newSecret, newBackupCodes, hashBackupCode, spendBackupCode, base32Encode }
  from '../src/lib/totp.js';

/**
 * A second factor, and sessions that can actually be ended.
 *
 * Two halves of the same gap. A bearer token is a signature with an expiry and
 * nothing else: pressing "sign out" throws it away at the client while the
 * server honours it for another twelve hours, and "automatic logoff" -- the
 * control 45 CFR 164.312(a)(2)(iii) names -- cannot be built against it at
 * all, because nothing on the server knows when the browser was last touched.
 * So a token names a session row, and the row carries the idle clock.
 *
 * The failure worth guarding against in the MFA half is the one where it looks
 * like it works: the token issued after the password is a working token, and
 * if anything on the platform accepts it before the code is presented then the
 * second factor is decoration. That is what the last test here is about.
 */

// ---------------------------------------------------------------- the maths ---

describe('the codes themselves', () => {
  test('it agrees with RFC 6238, which is the only real check available', () => {
    // The published vector: the ASCII secret "12345678901234567890", SHA-1, at
    // T=59 seconds. RFC 6238 gives 94287082 for eight digits, so the six-digit
    // code is its last six. If this passes, every authenticator app in
    // existence will agree with this implementation.
    const secret = base32Encode(Buffer.from('12345678901234567890', 'ascii'));
    assert.equal(totp(secret, 59 * 1000), '287082');
    // And the next published step, to show the counter advances the way the
    // spec says rather than by luck.
    assert.equal(totp(secret, 1111111109 * 1000), '081804');
  });

  test('a code from the step either side is allowed, and further out is not', () => {
    // Phone clocks drift and people type slowly. Wider than one step starts to
    // matter: every extra step is another thirty seconds in which a code read
    // over somebody's shoulder still works.
    const secret = newSecret();
    const now = Date.now();
    assert.ok(verifyTotp(secret, totp(secret, now - 30_000), { at: now }));
    assert.ok(verifyTotp(secret, totp(secret, now + 30_000), { at: now }));
    assert.equal(verifyTotp(secret, totp(secret, now - 120_000), { at: now }), null);
  });

  test('rubbish is refused rather than throwing', () => {
    const secret = newSecret();
    for (const bad of ['', '12345', 'abcdef', null, undefined, '1234567']) {
      assert.equal(verifyTotp(secret, bad), null);
    }
  });

  test('a backup code works once and then does not', () => {
    // A code written on a card in a drawer that goes on working is a password
    // with extra steps.
    const codes = newBackupCodes(4);
    const hashes = codes.map(hashBackupCode);

    const first = spendBackupCode(hashes, codes[1]);
    assert.equal(first.found, true);
    assert.equal(first.remaining.length, 3);

    const again = spendBackupCode(first.remaining, codes[1]);
    assert.equal(again.found, false);
    assert.equal(again.remaining.length, 3);
  });

  test('a backup code is read the way somebody would type it', () => {
    // Read off a card and typed back in lower case, or without the dash.
    const [code] = newBackupCodes(1);
    assert.equal(hashBackupCode(code.toLowerCase()), hashBackupCode(code));
    assert.equal(hashBackupCode(code.replace('-', '')), hashBackupCode(code));
  });
});

// ------------------------------------------------------------- the sessions ---

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let dbPath;
let proc;
let BASE;

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

const api = async (p, { method = 'GET', token, body } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

/** Runs a statement against the same database the server is using. */
const sql = (source) =>
  execFileSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: ROOT,
    env: { ...process.env, DB_PATH: dbPath },
    stdio: 'pipe',
    encoding: 'utf8',
  });

describe('signing in, and staying signed in', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mfa-'));
    dbPath = path.join(dir, 'test.db');
    sql(`const { db, migrate } = await import('./src/db/index.js');
         const bcrypt = (await import('bcryptjs')).default;
         migrate();
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         // One account that carries health information and one that does not.
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,phi_mode)
                     VALUES (1,1,'Clinic','clinic','clinic.example.com',1),
                            (2,1,'Garage','garage','garage.example.com',0)\`).run();
         const hash = bcrypt.hashSync('test-password-1234', 10);
         db.prepare(\`INSERT INTO users (id,tenant_id,name,email,password_hash,role,status)
                     VALUES (1,1,'Clinic admin','clinic@example.com',?,'customer_admin','active'),
                            (2,2,'Garage admin','garage@example.com',?,'customer_admin','active')\`)
           .run(hash, hash);`);

    const port = await freePort();
    BASE = `http://127.0.0.1:${port}/api`;
    proc = spawn(process.execPath, ['src/index.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        PORT: String(port),
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        // This rig signs the same two accounts in a dozen times in a few
        // seconds, which is a credential-stuffing run as far as the limiter
        // is concerned. Raised rather than worked around by testing less --
        // see the note on `perAccount` in routes/auth.js.
        LOGIN_ACCOUNT_RATE_LIMIT: '200',
        AUTH_RATE_LIMIT: '500',
      },
      stdio: 'ignore',
    });
    for (let i = 0; i < 80; i++) {
      try {
        await fetch(`${BASE}/health`);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
  });

  after(() => {
    proc?.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const login = (email) =>
    api('/auth/login', { method: 'POST', body: { email, password: 'test-password-1234' } });

  /** The secret an account is actually enrolled with, read out of the database. */
  const secretOf = (id) =>
    sql(`const { db } = await import('./src/db/index.js');
         const { decrypt } = await import('./src/lib/secrets.js');
         const u = db.prepare('SELECT mfa_secret FROM users WHERE id = ?').get(${id});
         process.stdout.write('@@' + decrypt(u.mfa_secret));`).split('@@')[1];

  /**
   * All the way in: password, then the code.
   *
   * The session tests below are about sessions and want a token that works.
   * Now that enrolment is required of everybody, getting one means going
   * through the second step -- so this does, rather than the tests reaching
   * around the requirement they are not testing. It also means the sign-in
   * path is exercised on every one of them for free.
   */
  const signIn = async (email) => {
    const res = await login(email);
    if (!res.body.mfa) return res.body.token;
    if (res.body.mfa === 'enrol') {
      const setup = await api('/auth/mfa/setup', { method: 'POST', token: res.body.token });
      await api('/auth/mfa/enable', {
        method: 'POST',
        token: res.body.token,
        body: { secret: setup.body.secret, code: totp(setup.body.secret) },
      });
      return res.body.token;
    }
    const id = email.startsWith('clinic') ? 1 : 2;
    await api('/auth/mfa/verify', {
      method: 'POST',
      token: res.body.token,
      body: { code: totp(secretOf(id)) },
    });
    return res.body.token;
  };

  test('every account is made to enrol, not only the ones reaching health data', async () => {
    // This is the change, and it is the whole reason the second factor was
    // doing nothing: the requirement fired for PHI accounts and optionally
    // staff, so an ordinary login was never once asked to enrol. The control
    // existed, worked perfectly, and guarded only the people who had gone
    // looking for it in Settings -- who were not the risk.
    const res = await login('garage@example.com');
    assert.equal(res.status, 200);
    assert.ok(res.body.token, 'no half-signed-in token to enrol with');
    assert.equal(res.body.mfa, 'enrol');
    // And it says which rule, in the server's words. The reason used to be a
    // sentence hardcoded on the route about health information, which is not
    // why this account is being asked.
    assert.match(res.body.mfa_reason, /Every login on this platform/);
    assert.ok(
      !/health information/.test(res.body.mfa_reason),
      'an ordinary account was told it reaches health information',
    );
  });

  test('and that token still reaches nothing until it has enrolled', async () => {
    const { body } = await login('garage@example.com');
    const blocked = await api('/dashboard', { token: body.token });
    assert.equal(blocked.status, 401);
  });

  test('a required authenticator cannot be removed', async () => {
    // The other half of a requirement. Enforcing it at sign-in and letting
    // somebody switch it off from their profile afterwards is not a
    // requirement, it is a suggestion with an extra step.
    const token = await signIn('garage@example.com');
    const off = await api('/auth/mfa/disable', {
      method: 'POST',
      token,
      body: { password: 'test-password-1234' },
    });
    assert.equal(off.status, 403);
    assert.match(off.body.error ?? '', /cannot be removed/);
  });

  test('an account that can reach health information is told to enrol', async () => {
    const res = await login('clinic@example.com');
    assert.equal(res.status, 200);
    assert.equal(res.body.mfa, 'enrol');
    assert.match(res.body.mfa_reason, /health information/);
  });

  test('and its token reaches nothing until the code is presented', async () => {
    // The failure this exists to prevent. The token handed back at step one is
    // a real, signed, unexpired token; if anything on the platform accepts it
    // then the "second" factor is a screen somebody clicks through.
    const { body } = await login('clinic@example.com');
    const blocked = await api('/dashboard', { token: body.token });
    assert.equal(blocked.status, 401);
    assert.match(blocked.body.error ?? blocked.body.message ?? '', /authenticator/i);

    // It does reach the enrolment routes, which is the whole point of it.
    const setup = await api('/auth/mfa/setup', { method: 'POST', token: body.token });
    assert.equal(setup.status, 200);
    assert.match(setup.body.uri, /^otpauth:\/\/totp\//);
  });

  test('enrolling completes the sign-in and hands over the backup codes', async () => {
    const { body } = await login('clinic@example.com');
    const setup = await api('/auth/mfa/setup', { method: 'POST', token: body.token });

    const enable = await api('/auth/mfa/enable', {
      method: 'POST',
      token: body.token,
      body: { secret: setup.body.secret, code: totp(setup.body.secret) },
    });
    assert.equal(enable.status, 200);
    assert.equal(enable.body.backup_codes.length, 10);

    // The same token now works, because the session behind it has been marked
    // rather than replaced -- a new token here would sign somebody out of the
    // tab they were enrolling in.
    const after = await api('/dashboard', { token: body.token });
    assert.equal(after.status, 200);
  });

  test('the next sign-in asks for the code, and takes it', async () => {
    const secret = sql(`const { db } = await import('./src/db/index.js');
                        const { decrypt } = await import('./src/lib/secrets.js');
                        const u = db.prepare('SELECT mfa_secret FROM users WHERE id = 1').get();
                        process.stdout.write('@@' + decrypt(u.mfa_secret));`).split('@@')[1];

    const { body } = await login('clinic@example.com');
    assert.equal(body.mfa, 'required');
    assert.equal((await api('/dashboard', { token: body.token })).status, 401);

    const wrong = await api('/auth/mfa/verify', { method: 'POST', token: body.token, body: { code: '000000' } });
    assert.equal(wrong.status, 401);

    const right = await api('/auth/mfa/verify', { method: 'POST', token: body.token, body: { code: totp(secret) } });
    assert.equal(right.status, 200);
    assert.equal((await api('/dashboard', { token: body.token })).status, 200);
  });

  test('it cannot be turned off where it is required', async () => {
    const secret = sql(`const { db } = await import('./src/db/index.js');
                        const { decrypt } = await import('./src/lib/secrets.js');
                        const u = db.prepare('SELECT mfa_secret FROM users WHERE id = 1').get();
                        process.stdout.write('@@' + decrypt(u.mfa_secret));`).split('@@')[1];
    const { body } = await login('clinic@example.com');
    await api('/auth/mfa/verify', { method: 'POST', token: body.token, body: { code: totp(secret) } });

    const off = await api('/auth/mfa/disable', {
      method: 'POST',
      token: body.token,
      body: { password: 'test-password-1234' },
    });
    assert.equal(off.status, 403);
    assert.match(off.body.error ?? off.body.message ?? '', /health information/);
  });

  // ------------------------------------------------------------- idle time ---

  test('signing out ends the session rather than forgetting the token', async () => {
    const token = await signIn('garage@example.com');
    assert.equal((await api('/dashboard', { token })).status, 200);

    await api('/auth/logout', { method: 'POST', token });

    // The token is still signed and still unexpired. It is the session that is
    // over, which is the thing a bearer token cannot express on its own.
    const after = await api('/dashboard', { token });
    assert.equal(after.status, 401);
  });

  test('an ordinary session survives a coffee break', async () => {
    const token = await signIn('garage@example.com');
    assert.equal((await api('/dashboard', { token })).status, 200);

    // Wound back rather than waited out: the clock is the point, not the
    // patience of whoever runs the tests.
    sql(`const { db } = await import('./src/db/index.js');
         db.prepare("UPDATE sessions SET last_seen_at = datetime('now','-40 minutes') WHERE ended_at IS NULL").run();`);

    // Forty minutes is inside the hour. This half matters as much as the
    // other: a timeout tight enough to catch somebody who stepped away from
    // their desk is one that gets switched off.
    assert.equal((await api('/dashboard', { token })).status, 200);
  });

  test('and does not survive an afternoon of nothing', async () => {
    // This is the change. It used to be off for ordinary accounts, and these
    // consoles sit on shared desks -- a signed-in one is every extension,
    // every recording and every invoice.
    const token = await signIn('garage@example.com');
    assert.equal((await api('/dashboard', { token })).status, 200);

    sql(`const { db } = await import('./src/db/index.js');
         db.prepare("UPDATE sessions SET last_seen_at = datetime('now','-70 minutes') WHERE ended_at IS NULL").run();`);

    const after = await api('/dashboard', { token });
    assert.equal(after.status, 401);
    assert.match(after.body.error ?? after.body.message ?? '', /inactivity/i);
  });

  // ------------------------------------------------------ the absolute cap ---

  test('a session that is used constantly still ends eventually', async () => {
    // The one the idle clock cannot catch. A console clicked once an hour is
    // never idle, so without a ceiling that session never ends -- and it was
    // the token's expiry holding the line, which is a side effect rather than
    // a decision: raise TOKEN_TTL for any reason and the ceiling moves with
    // it, silently.
    const token = await signIn('garage@example.com');
    assert.equal((await api('/dashboard', { token })).status, 200);

    // Old, but touched a moment ago -- which is exactly the state the idle
    // clock has nothing to say about.
    sql(`const { db } = await import('./src/db/index.js');
         db.prepare(\`UPDATE sessions SET created_at = datetime('now','-13 hours'),
                                          last_seen_at = datetime('now')
                      WHERE ended_at IS NULL\`).run();`);

    const after = await api('/dashboard', { token });
    assert.equal(after.status, 401);
    // Not reported as inactivity, because it was not: saying "you were away"
    // to somebody who was working all afternoon is the kind of wrong message
    // that produces a support ticket.
    assert.match(after.body.error ?? after.body.message ?? '', /signed in for a while/i);
  });

  test('a session inside the ceiling is left alone', async () => {
    const token = await signIn('garage@example.com');
    sql(`const { db } = await import('./src/db/index.js');
         db.prepare(\`UPDATE sessions SET created_at = datetime('now','-11 hours'),
                                          last_seen_at = datetime('now')
                      WHERE ended_at IS NULL\`).run();`);
    assert.equal((await api('/dashboard', { token })).status, 200);
  });

  test('the limits are reported, so the screen can state them', async () => {
    // A timeout nobody was told about is indistinguishable from a bug: being
    // signed out at four o'clock reads as the portal having dropped you.
    const token = await signIn('garage@example.com');
    const res = await api('/auth/sessions', { token });
    assert.equal(res.status, 200);
    assert.equal(res.body.limits.idle_minutes, 60);
    assert.equal(res.body.limits.max_hours, 12);
  });

  test('and for an account that reaches health information, it does bite', async () => {
    const secret = sql(`const { db } = await import('./src/db/index.js');
                        const { decrypt } = await import('./src/lib/secrets.js');
                        const u = db.prepare('SELECT mfa_secret FROM users WHERE id = 1').get();
                        process.stdout.write('@@' + decrypt(u.mfa_secret));`).split('@@')[1];
    const { body } = await login('clinic@example.com');
    await api('/auth/mfa/verify', { method: 'POST', token: body.token, body: { code: totp(secret) } });
    assert.equal((await api('/dashboard', { token: body.token })).status, 200);

    sql(`const { db } = await import('./src/db/index.js');
         db.prepare("UPDATE sessions SET last_seen_at = datetime('now','-40 minutes') WHERE ended_at IS NULL").run();`);

    const after = await api('/dashboard', { token: body.token });
    assert.equal(after.status, 401);
    assert.match(after.body.error ?? after.body.message ?? '', /inactivity/i);
  });
});
