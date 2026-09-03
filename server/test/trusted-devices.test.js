import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import Database from 'better-sqlite3';
import { newSecret, totp } from '../src/lib/totp.js';

/**
 * "Don't ask for a code on this browser again."
 *
 * The feature is easy to build and easy to build badly, and the bad version is
 * worse than not having a second factor: a long-lived token that *is* a login.
 * So the properties worth testing are mostly about what the token cannot do --
 * it is not a bearer credential, it does not survive a password change, it
 * does not work for another account, and it cannot stand in for enrolling.
 *
 * The two that were asked for specifically are the last pair here. Expiry is
 * read at sign-in and nowhere else, so a session running when the thirty days
 * elapse is not torn down mid-afternoon; and issuing a new trust token never
 * touches the sessions table, so remembering a second browser does not sign
 * anybody out of the first.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let dbPath;
let proc;
let BASE;

const api = async (p, { method = 'GET', body, as } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'content-type': 'application/json', ...(as ? { authorization: `Bearer ${as}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

const PW = 'test-password-1234';
/** The authenticator secret each test account ended up with. */
const SECRETS = new Map();
const login = (email, deviceToken) =>
  api('/auth/login', { method: 'POST', body: { email, password: PW, device_token: deviceToken } });

/** Enrols an authenticator through the API, the way a person would. */
async function enrol(email) {
  const first = await login(email);
  const token = first.body.token;
  const secret = newSecret();
  const enabled = await api('/auth/mfa/enable', {
    method: 'POST',
    body: { secret, code: totp(secret) },
    as: token,
  });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  SECRETS.set(email, secret);
  return { secret, token, backupCodes: enabled.body.backup_codes };
}

describe('remembering a browser', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trusted-devices-'));
    dbPath = path.join(dir, 'test.db');

    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         const pw = bcrypt.hashSync('${PW}', 4);
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain)
                     VALUES (1,1,'Acme','acme','acme.example.com')\`).run();
         db.prepare(\`INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id)
                     VALUES ('a@x.com','A',?,'customer_admin',1,1)\`).run(pw);
         db.prepare(\`INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id)
                     VALUES ('b@x.com','B',?,'customer_admin',1,1)\`).run(pw);
         db.prepare(\`INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id)
                     VALUES ('c@x.com','C',?,'customer_admin',1,1)\`).run(pw);`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );

    const port = await new Promise((resolve) => {
      const s = net.createServer();
      s.listen(0, () => {
        const { port: p } = s.address();
        s.close(() => resolve(p));
      });
    });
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
        // This file is about what a remembered browser is worth, and one of
        // its cases has to be able to remove an authenticator to prove the
        // trust goes with it. Enrolment is required platform-wide by default
        // now, which refuses removal -- correctly, and that refusal has its
        // own test in mfa-sessions.test.js.
        MFA_REQUIRED: 'false',
        MFA_TRUST_DAYS: '30',
        // This test signs the same account in dozens of times, which is what
        // the per-account throttle exists to stop a human doing. Raised rather
        // than removed, so a 429 here would still be a real finding.
        LOGIN_ACCOUNT_RATE_LIMIT: '500',
        AUTH_RATE_LIMIT: '500',
      },
      stdio: 'ignore',
    });
    for (let i = 0; i < 60; i++) {
      try {
        await fetch(`${BASE}/health`);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    const probe = await fetch(`${BASE}/health`);
    assert.ok(probe.ok, 'the test server did not start');
  });

  after(() => {
    proc?.kill();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  test('without a token, a second factor is still demanded', async () => {
    await enrol('a@x.com');
    const again = await login('a@x.com');
    assert.equal(again.body.mfa, 'required');
    assert.ok(again.body.token, 'the challenge session should still be issued');
  });

  test('ticking the box lets the next sign-in skip the code', async () => {
    const { secret, token } = await enrol('b@x.com');
    const verified = await api('/auth/mfa/verify', {
      method: 'POST',
      body: { code: totp(secret), remember: true },
      as: token,
    });
    assert.equal(verified.status, 200, JSON.stringify(verified.body));
    const device = verified.body.device_token;
    assert.ok(device, 'no device token came back');
    assert.equal(verified.body.device_days, 30);

    const next = await login('b@x.com', device);
    assert.equal(next.body.mfa, undefined, 'the code was demanded on a remembered browser');
    // And the session it hands back is a real one, not the half-signed-in kind.
    const me = await api('/auth/me', { as: next.body.token });
    assert.equal(me.status, 200, JSON.stringify(me.body));
  });

  test('not ticking it leaves the browser un-remembered', async () => {
    const { secret, token } = await enrol('c@x.com');
    const verified = await api('/auth/mfa/verify', {
      method: 'POST',
      body: { code: totp(secret) },
      as: token,
    });
    assert.equal(verified.status, 200);
    assert.equal(verified.body.device_token, undefined);
    assert.equal((await login('c@x.com')).body.mfa, 'required');
  });

  // ---------------------------------------------- what the token cannot do ---

  test('the device token is not a credential on its own', async () => {
    const device = await remember('b@x.com');
    // Offered as a bearer token it must open nothing. If this ever passes, the
    // feature has become a permanent login sitting in localStorage.
    const asBearer = await api('/auth/me', { as: device });
    assert.equal(asBearer.status, 401);
    // And it is no use without the password either.
    const noPassword = await api('/auth/login', {
      method: 'POST',
      body: { email: 'b@x.com', password: 'wrong-password', device_token: device },
    });
    assert.equal(noPassword.status, 401);
  });

  test("one person's token does nothing for another", async () => {
    const device = await remember('b@x.com');
    assert.equal((await login('c@x.com', device)).body.mfa, 'required');
  });

  test('a garbled token asks for a code rather than erroring', async () => {
    for (const bad of ['', 'nonsense', 'aaaa.bbbb', 'a'.repeat(500)]) {
      const res = await login('b@x.com', bad);
      assert.equal(res.status, 200, `${bad} produced ${res.status}`);
      assert.equal(res.body.mfa, 'required');
    }
  });

  // ------------------------------------------------- the thirty-day clock ---

  test('an expired token asks for a code, and does not end a live session', async () => {
    const device = await remember('b@x.com');
    const signedIn = await login('b@x.com', device);
    const session = signedIn.body.token;
    assert.equal(signedIn.body.mfa, undefined);

    // Thirty days pass while that session is still open.
    const raw = new Database(dbPath);
    raw.prepare(`UPDATE trusted_devices SET expires_at = datetime('now', '-1 day')`).run();
    raw.close();

    // The session carries on. This is the half that is easy to get wrong: a
    // trust token answers a question about authentication, which happened
    // once, and expiring it must not reach in and end a session somebody is
    // working in.
    const still = await api('/auth/me', { as: session });
    assert.equal(still.status, 200, 'the live session was ended by the trust token expiring');

    // The next sign-in asks for a code.
    assert.equal((await login('b@x.com', device)).body.mfa, 'required');
  });

  test('issuing a new token does not sign out the sessions already running', async () => {
    const device = await remember('b@x.com');
    const first = await login('b@x.com', device);
    assert.equal(first.body.mfa, undefined);
    const running = first.body.token;

    // A second browser is remembered, which mints another token.
    const second = await remember('b@x.com');
    assert.notEqual(second, device);

    // Neither session is disturbed, and both remembered browsers still work.
    assert.equal((await api('/auth/me', { as: running })).status, 200);
    assert.equal((await login('b@x.com', device)).body.mfa, undefined);
    assert.equal((await login('b@x.com', second)).body.mfa, undefined);
  });

  // ------------------------------------------------------ forgetting them ---

  test('a browser can be listed and forgotten from the account', async () => {
    const device = await remember('b@x.com');
    const session = (await login('b@x.com', device)).body.token;

    const list = await api('/auth/devices', { as: session });
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.equal(list.body.days, 30);
    const mine = list.body.data.find((d) => d.expires_at);
    assert.ok(mine, 'nothing in the list');

    const gone = await api(`/auth/devices/${mine.id}`, { method: 'DELETE', as: session });
    assert.equal(gone.status, 200);
    assert.ok(!list.body.data.some((d) => d.secret_hash), 'the secret must never be listed');

    // The session used to forget it is untouched -- forgetting a browser is
    // not signing out.
    assert.equal((await api('/auth/me', { as: session })).status, 200);
  });

  test('changing the password forgets every remembered browser', async () => {
    const device = await remember('c@x.com');
    assert.equal((await login('c@x.com', device)).body.mfa, undefined);

    const session = (await login('c@x.com', device)).body.token;
    const changed = await api('/auth/change-password', {
      method: 'POST',
      body: { current_password: PW, new_password: 'a-different-password-99' },
      as: session,
    });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.ok(changed.body.devices_forgotten >= 1, 'nothing was forgotten');

    // Somebody changing their password because they were phished expects the
    // other machine shut out. A remembered browser is exactly a machine that
    // would not be asked for a code, so it has to go with the password.
    const after = await api('/auth/login', {
      method: 'POST',
      body: { email: 'c@x.com', password: 'a-different-password-99', device_token: device },
    });
    assert.equal(after.body.mfa, 'required');
  });

  test('removing the authenticator forgets them too', async () => {
    const device = await remember('b@x.com');
    const session = (await login('b@x.com', device)).body.token;
    const off = await api('/auth/mfa/disable', { method: 'POST', body: { password: PW }, as: session });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.ok(off.body.devices_forgotten >= 1);

    // Turning it back on tomorrow must not silently re-honour trust that was
    // granted against the secret just deleted.
    const { secret, token } = await enrol('b@x.com');
    await api('/auth/mfa/verify', { method: 'POST', body: { code: totp(secret) }, as: token });
    assert.equal((await login('b@x.com', device)).body.mfa, 'required');
  });
});

/**
 * Signs in, presents a code, ticks the box, and returns the device token.
 *
 * Goes through the API rather than writing a row, so what is tested is the
 * path a person actually takes -- including that the token is only ever minted
 * on the way out of a successful check.
 */
async function remember(email, password = PW) {
  const secret = SECRETS.get(email);
  assert.ok(secret, `${email} has no authenticator enrolled in this test`);
  const first = await api('/auth/login', { method: 'POST', body: { email, password } });
  assert.equal(first.status, 200, `signing ${email} in returned ${first.status}`);
  assert.equal(first.body.mfa, 'required', `${email} was not asked for a code`);
  const verified = await api('/auth/mfa/verify', {
    method: 'POST',
    body: { code: totp(secret), remember: true },
    as: first.body.token,
  });
  assert.ok(verified.body.device_token, `could not remember ${email}: ${JSON.stringify(verified.body)}`);
  return verified.body.device_token;
}
