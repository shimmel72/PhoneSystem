import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import jwt from 'jsonwebtoken';

import { startServer } from './helpers/server.js';

import { totp } from '../src/lib/totp.js';

/**
 * A phone signed out by its session ending is signed out here too.
 *
 * /mobile/logout signs an app install out: switched off on the switch, its
 * push token deleted, its SIP password replaced. It was the only thing that
 * did. Every other way a handset's session ends -- somebody ending it, the
 * login being switched off, a password change, the idle clock, the session's
 * ceiling, the token running out -- left the install switched on and its push
 * token registered. The app, refused, signed itself out, and its goodbye to
 * /mobile/logout was refused as well, because it carried the token that had
 * stopped working. So the portal went on waking a signed-out phone for every
 * call to the line.
 *
 * Now the install records the session it is signed in by, and is signed out
 * when that session ends. What has to hold:
 *
 *   each way a session ends signs out the install it held, and only that
 *   install -- not the same person's other phone, and not one whose holder
 *   has signed in on it again since, which a fresh session now holds.
 *
 *   a session that is merely unknown, or a token that is not ours, signs
 *   nothing out. An install is signed out because its session is over, never
 *   because something went wrong finding out.
 *
 *   an administrator's switch-off survives it, and a signed-out install comes
 *   back by signing in, as one signed out at /mobile/logout always did.
 *
 *   a session nobody asks about is still ended when it runs out, by the
 *   hourly sweep, and so is its install.
 */

const ROOT = path.join(import.meta.dirname, '..');
const PASSWORD = 'test-password-1234';
const JWT_SECRET = 'a'.repeat(48);
const IDLE_MINUTES = 30;

/** What an app from 1.2.0 sends with every request. */
const CURRENT_APP = { 'x-skyway-version': '1.2.0+abc1234' };

let dir;
let dbPath;
let proc;
let BASE;
let admin;

const api = async (p, { method = 'GET', body, token, headers = {} } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

const run = (source, env = {}) =>
  execFileSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: ROOT,
    env: { ...process.env, DB_PATH: dbPath, ...env },
    stdio: 'pipe',
    encoding: 'utf8',
  });

/** Reads or changes something the routes do not expose. */
const query = (source) => {
  const out = run(
    `const { db } = await import('./src/db/index.js');
     const { decrypt } = await import('./src/lib/secrets.js');
     process.stdout.write('@@' + JSON.stringify((() => { ${source} })()));`,
  );
  return JSON.parse(out.slice(out.indexOf('@@') + 2));
};

const login = (installId, email = 'dana@acme.com') =>
  api('/auth/mobile/login', { method: 'POST', body: { email, password: PASSWORD, install_id: installId, platform: 'android' } });

/** The session a token names: its jti. */
const jtiOf = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).jti;

/** Everything about an install that signing out changes. */
const install = (installId) =>
  query(`const d = db.prepare("SELECT * FROM devices WHERE install_id = '${installId}'").get();
         if (!d) return null;
         return { id: d.id, status: d.status, disabled_by: d.disabled_by, session_id: d.session_id,
                  sip_password: decrypt(d.sip_password),
                  push_tokens: db.prepare('SELECT count(*) AS n FROM push_tokens WHERE device_id = ?').get(d.id).n };`);

const session = (id) => query(`return db.prepare("SELECT ended_at, ended_reason FROM sessions WHERE id = '${id}'").get() ?? null;`);

const config = (token, installId) => api(`/mobile/config?install_id=${installId}`, { token, headers: CURRENT_APP });

/** Signs in on an install and registers a push token for it, as the app does. */
async function signedIn(installId, email) {
  const res = await login(installId, email);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const push = await api('/mobile/push-token', {
    method: 'POST',
    token: res.body.token,
    body: { token: `fcm-token-for-${installId}-${Date.now()}`, platform: 'android', install_id: installId },
  });
  assert.equal(push.status, 200, JSON.stringify(push.body));
  assert.equal(install(installId).push_tokens, 1);
  return res.body.token;
}

/** What /mobile/logout leaves behind, said of an install. */
function assertSignedOut(installId, before, why) {
  const row = install(installId);
  assert.equal(row.status, 'disabled', `${why}: the install is still switched on`);
  assert.equal(row.disabled_by, 'signed_out', `${why}: the install was not recorded as signed out`);
  assert.equal(row.push_tokens, 0, `${why}: the push token is still registered, so the phone is still woken`);
  assert.notEqual(row.sip_password, before.sip_password, `${why}: the SIP password the app held still works`);
  assert.equal(row.session_id, '', `${why}: a signed-out install is still held by a session`);
}

/** The same install, unchanged in everything signing out would have changed. */
function assertStillSignedIn(installId, before, why) {
  const row = install(installId);
  assert.equal(row.status, 'active', `${why}: the install was switched off`);
  assert.equal(row.push_tokens, 1, `${why}: the push token was taken away`);
  assert.equal(row.sip_password, before.sip_password, `${why}: the SIP password was replaced`);
}

/** A token for a session that has run out, signed as this portal signs them. */
const runOut = (token, secret = JWT_SECRET) => {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign({ ...jwt.decode(token), iat: now - 3600, exp: now - 60 }, secret, { algorithm: 'HS256' });
};

describe('a handset session that ends', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handset-session-end-'));
    dbPath = path.join(dir, 'test.db');

    run(`const { db, migrate } = await import('./src/db/index.js');
         const bcrypt = (await import('bcryptjs')).default;
         const { encrypt } = await import('./src/lib/secrets.js');
         const { newSecret } = await import('./src/lib/totp.js');
         migrate();
         const h = bcrypt.hashSync('${PASSWORD}', 4);
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,timezone)
                     VALUES (1,1,'Acme','acme','acme.example.com','America/Chicago')\`).run();
         db.prepare(\`INSERT INTO plans (id,reseller_id,name,monthly_price_cents,max_extensions)
                     VALUES (1,1,'Std',2500,25)\`).run();
         // Plain phone users with no second factor.
         for (const [id, email, name] of [[10, 'dana@acme.com', 'Dana Reyes'], [12, 'lee@acme.com', 'Lee Park']]) {
           db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,plan_id,account_kind)
                       VALUES (?,?,?,?,'customer_user',1,1,1,'phone')\`).run(id, email, name, h);
         }
         // One with an authenticator, whose sign-in takes two steps.
         db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,
                                        plan_id,account_kind,mfa_secret,mfa_enabled)
                     VALUES (11,'kim@acme.com','Kim Lane',?,'customer_user',1,1,1,'phone',?,1)\`)
           .run(h, encrypt(newSecret()));
         // The administrator.
         db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,
                                        plan_id,account_kind)
                     VALUES (20,'boss@acme.com','Sam Boss',?,'customer_admin',1,1,1,'portal')\`).run(h);
         db.prepare('INSERT INTO endpoint_users (tenant_id,user_id) VALUES (1,10),(1,11),(1,12)').run();
         db.prepare(\`INSERT INTO extensions (id,tenant_id,user_id,number,display_name)
                     VALUES (1,1,10,'1001','Dana Reyes'),(2,1,11,'1002','Kim Lane'),(3,1,12,'1003','Lee Park')\`).run();`);

    proc = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        JWT_SECRET,
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        ASTERISK_DRIVER: 'mock',
        MFA_REQUIRED: 'false',
        SIP_REGISTRAR_HOST: 'pbx.example.com',
        PUSH_PROVIDER: 'simulated',
        LOGIN_ACCOUNT_RATE_LIMIT: '500',
        AUTH_RATE_LIMIT: '500',
        // Off by default for handsets. On here, so the idle clock can be
        // shown to sign an install out like every other ending.
        APP_IDLE_MINUTES: String(IDLE_MINUTES),
        // Where requests to sync the switch are left.
        APPLY_SPOOL: path.join(dir, 'spool'),
        AUTO_APPLY_DEBOUNCE_MS: '100',
      },
    });
    BASE = proc.base;
    admin = (await api('/auth/login', { method: 'POST', body: { email: 'boss@acme.com', password: PASSWORD } }))
      .body.token;
    assert.ok(admin, 'the administrator could not sign in');
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Five installs a person at most; each case starts from none, so the cap
  // never retires one a case is looking at.
  beforeEach(() => {
    query(`db.prepare("DELETE FROM devices WHERE kind = 'mobile'").run(); return 1;`);
  });

  test('sign-in names the session the install is held by, and signing in again moves it', async () => {
    const first = await login('held');
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(install('held').session_id, jtiOf(first.body.token));

    const again = await login('held');
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(install('held').session_id, jtiOf(again.body.token));
  });

  test('re-enrolling names the session it was done on', async () => {
    const first = await login('enrolled');
    assert.equal(first.status, 200, JSON.stringify(first.body));
    // The install identifier changed under the app -- a restore, say -- and it
    // enrols the new one on the session it already has.
    const res = await api('/mobile/enroll', {
      method: 'POST',
      token: first.body.token,
      body: { install_id: 'enrolled-again', platform: 'android' },
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(install('enrolled-again').session_id, jtiOf(first.body.token));
  });

  test('the two-step sign-in names the session the code was given on', async () => {
    const first = await login('kim-held', 'kim@acme.com');
    assert.equal(first.body.mfa, 'required');
    const secret = query(`return decrypt(db.prepare('SELECT mfa_secret FROM users WHERE id = 11').get().mfa_secret);`);
    const done = await api('/auth/mobile/verify', {
      method: 'POST',
      token: first.body.token,
      body: { code: totp(secret), install_id: 'kim-held' },
    });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(install('kim-held').session_id, jtiOf(first.body.token));
  });

  test('ended by the person from another of their sessions: the install is signed out', async () => {
    const phone = await signedIn('ended-elsewhere');
    const before = install('ended-elsewhere');
    // The desktop app, signed in as the same person, ends every other session.
    const desk = await api('/auth/app/login', { method: 'POST', body: { email: 'dana@acme.com', password: PASSWORD } });
    assert.equal(desk.status, 200, JSON.stringify(desk.body));
    const ended = await api('/auth/sessions/end-others', { method: 'POST', token: desk.body.token });
    assert.equal(ended.status, 200, JSON.stringify(ended.body));

    assert.equal(session(jtiOf(phone)).ended_reason, 'revoked');
    assertSignedOut('ended-elsewhere', before, 'ending the session');
    // And the phone is told it is signed out, as it always was.
    assert.equal((await config(phone, 'ended-elsewhere')).status, 401);
  });

  test('ended by an administrator switching the login off: the install is signed out, and comes back by signing in', async () => {
    const phone = await signedIn('login-off');
    const before = install('login-off');
    const off = await api('/users/10', { method: 'PATCH', token: admin, body: { name: 'Dana Reyes', status: 'disabled' } });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal(session(jtiOf(phone)).ended_reason, 'revoked');
    assertSignedOut('login-off', before, 'switching the login off');

    // Switched on again, the login is what it was -- and the phone, whose
    // session is over, is back when its holder signs in on it.
    const on = await api('/users/10', { method: 'PATCH', token: admin, body: { name: 'Dana Reyes', status: 'active' } });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.equal(install('login-off').status, 'disabled', 'an install nobody is signed in on came back by itself');
    const back = await login('login-off');
    assert.equal(back.status, 200, JSON.stringify(back.body));
    const row = install('login-off');
    assert.equal(row.status, 'active');
    assert.equal(row.disabled_by, '');
    assert.equal(row.session_id, jtiOf(back.body.token));
    assert.equal(back.body.config.sip.password, row.sip_password, 'signing back in did not hand over the new password');
  });

  test('left idle past the limit: found at the next request, and the install goes with it', async () => {
    const phone = await signedIn('idle');
    const before = install('idle');
    query(`db.prepare("UPDATE sessions SET last_seen_at = datetime('now', '-${IDLE_MINUTES + 1} minutes') WHERE id = '${jtiOf(phone)}'").run(); return 1;`);

    const res = await config(phone, 'idle');
    assert.equal(res.status, 401, JSON.stringify(res.body));
    assert.equal(session(jtiOf(phone)).ended_reason, 'idle');
    assertSignedOut('idle', before, 'the idle clock');
  });

  test('past its ceiling: found at the next request, and the install goes with it -- and the switch is told', async () => {
    const phone = await signedIn('ceiling');
    const before = install('ceiling');
    query(`db.prepare("UPDATE sessions SET created_at = datetime('now', '-181 days') WHERE id = '${jtiOf(phone)}'").run(); return 1;`);

    // Let any sync already asked for go by, so what is left is this one's.
    const spool = path.join(dir, 'spool');
    const requests = () => (fs.existsSync(spool) ? fs.readdirSync(spool).filter((n) => n.endsWith('.req')) : []);
    const settle = () => new Promise((r) => setTimeout(r, 400));
    await settle();
    for (const n of requests()) fs.unlinkSync(path.join(spool, n));

    // A read, which asks the switch for nothing by itself.
    const res = await config(phone, 'ceiling');
    assert.equal(res.status, 401, JSON.stringify(res.body));
    assert.equal(session(jtiOf(phone)).ended_reason, 'expired');
    assertSignedOut('ceiling', before, 'the ceiling');
    await settle();
    assert.ok(requests().length > 0, 'the install was signed out and the switch was not asked to take it off');
  });

  test('a token that ran out ends its session, and the install with it', async () => {
    const phone = await signedIn('ran-out');
    const before = install('ran-out');
    const res = await config(runOut(phone), 'ran-out');
    assert.equal(res.status, 401, JSON.stringify(res.body));
    assert.equal(session(jtiOf(phone)).ended_reason, 'expired');
    assertSignedOut('ran-out', before, 'a token that ran out');
  });

  test('not on a token that is not ours, nor a session nobody knows', async () => {
    const phone = await signedIn('not-ours');
    const before = install('not-ours');

    // The same session, run out -- but signed by somebody else.
    const forged = await config(runOut(phone, 'b'.repeat(48)), 'not-ours');
    assert.equal(forged.status, 401);
    assert.equal(session(jtiOf(phone)).ended_at, null, 'a token we did not sign ended a session');
    assertStillSignedIn('not-ours', before, 'a forged token');

    // A session with no row behind it is refused, and it is nobody's install.
    const now = Math.floor(Date.now() / 1000);
    const stranger = jwt.sign({ ...jwt.decode(phone), jti: 'f'.repeat(64), iat: now, exp: now + 3600 }, JWT_SECRET, {
      algorithm: 'HS256',
    });
    assert.equal((await config(stranger, 'not-ours')).status, 401);
    assertStillSignedIn('not-ours', before, 'an unknown session');

    // And the phone itself carries on.
    assert.equal((await config(phone, 'not-ours')).status, 200);
  });

  test('signed in again since: the session it replaced can end without touching the phone', async () => {
    const old = await signedIn('again');
    const fresh = await login('again');
    assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
    const before = install('again');
    assert.equal(before.session_id, jtiOf(fresh.body.token));

    // The old token runs out and is used once more -- by a background task
    // that had not caught up, say.
    assert.equal((await config(runOut(old), 'again')).status, 401);
    assert.equal(session(jtiOf(old)).ended_reason, 'expired');
    assertStillSignedIn('again', before, 'the replaced session ending');
    assert.equal(install('again').session_id, jtiOf(fresh.body.token));
    assert.equal((await config(fresh.body.token, 'again')).status, 200);
  });

  test("only the install the session held, not the same person's other phone", async () => {
    const phone = await signedIn('phone');
    const tablet = await signedIn('tablet');
    const tabletBefore = install('tablet');
    const phoneBefore = install('phone');
    assert.equal((await config(runOut(phone), 'phone')).status, 401);
    assertSignedOut('phone', phoneBefore, 'the phone');
    assertStillSignedIn('tablet', tabletBefore, "the same person's tablet");
    assert.equal((await config(tablet, 'tablet')).status, 200);
  });

  test('switched off by an administrator first, it stays switched off by them', async () => {
    const phone = await signedIn('admin-off');
    const id = install('admin-off').id;
    const off = await api(`/devices/${id}`, { method: 'PATCH', token: admin, body: { status: 'disabled' } });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    const before = install('admin-off');

    assert.equal((await config(runOut(phone), 'admin-off')).status, 401);
    const row = install('admin-off');
    assert.equal(row.disabled_by, 'admin', 'the session ending turned the switch-off into a sign-out');
    assert.equal(row.push_tokens, 0);
    assert.notEqual(row.sip_password, before.sip_password);
    assert.equal((await login('admin-off')).status, 403, 'signing in undid the switch-off');
  });

  test('/mobile/logout signs it out as before, and leaves no session holding it', async () => {
    const phone = await signedIn('logout');
    const before = install('logout');
    const out = await api('/mobile/logout', { method: 'POST', token: phone, body: { install_id: 'logout' } });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(session(jtiOf(phone)).ended_reason, 'signed_out');
    assertSignedOut('logout', before, '/mobile/logout');
  });

  test('an install signed in before sessions held installs is taken up by the session its app uses', async () => {
    const phone = await signedIn('from-before');
    query(`db.prepare("UPDATE devices SET session_id = '' WHERE install_id = 'from-before'").run(); return 1;`);

    // Not by a request that does not say which install it is.
    assert.equal((await api('/mobile/config', { token: phone, headers: CURRENT_APP })).status, 200);
    assert.equal(install('from-before').session_id, '', 'an install was taken up on a guess');

    assert.equal((await config(phone, 'from-before')).status, 200);
    assert.equal(install('from-before').session_id, jtiOf(phone));

    // And from then on it goes with that session like any other.
    const before = install('from-before');
    assert.equal((await config(runOut(phone), 'from-before')).status, 401);
    assertSignedOut('from-before', before, 'a taken-up install');
  });

  test('changing the password on the phone hands the install to the session that replaces it', async () => {
    const phone = await signedIn('new-password', 'lee@acme.com');
    const before = install('new-password');
    const res = await api('/auth/change-password', {
      method: 'POST',
      token: phone,
      body: { current_password: PASSWORD, new_password: 'Correct-Horse-Battery-93!' },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(session(jtiOf(phone)).ended_reason, 'password_changed');
    assertStillSignedIn('new-password', before, 'a password change on the phone');
    assert.equal(install('new-password').session_id, jtiOf(res.body.token));
    assert.equal(session(jtiOf(res.body.token)).ended_at, null, 'the fresh session was ended with the old ones');
    assert.equal((await config(res.body.token, 'new-password')).status, 200);
  });

  describe('that nobody asks about', () => {
    const sweep = () => {
      const out = run(
        `const { sweepHandsetSessions } = await import('./src/lib/sessions.js');
         process.stdout.write('@@' + JSON.stringify(sweepHandsetSessions()));`,
        { APP_IDLE_MINUTES: String(IDLE_MINUTES), APPLY_SPOOL: path.join(dir, 'spool'), AUTO_APPLY_DEBOUNCE_MS: '100' },
      );
      return JSON.parse(out.slice(out.indexOf('@@') + 2));
    };

    test('the hourly sweep ends a handset session past its ceiling, and signs its install out', async () => {
      const phone = await signedIn('swept');
      const kept = await signedIn('not-swept');
      const before = install('swept');
      const keptBefore = install('not-swept');
      query(`db.prepare("UPDATE sessions SET created_at = datetime('now', '-181 days') WHERE id = '${jtiOf(phone)}'").run(); return 1;`);

      const result = sweep();
      assert.ok(result.ended >= 1, JSON.stringify(result));
      assert.equal(session(jtiOf(phone)).ended_reason, 'expired');
      assertSignedOut('swept', before, 'the sweep');
      assertStillSignedIn('not-swept', keptBefore, 'a session within its limits');
      assert.equal(session(jtiOf(kept)).ended_at, null, 'the sweep ended a session within its limits');
    });

    test('and signs out an install whose session ended without it', async () => {
      const phone = await signedIn('left-behind');
      const before = install('left-behind');
      // As a failure at the time would have left it: the session over, the
      // install still on.
      query(`db.prepare("UPDATE sessions SET ended_at = datetime('now'), ended_reason = 'revoked' WHERE id = '${jtiOf(phone)}'").run(); return 1;`);
      assertStillSignedIn('left-behind', before, 'before the sweep');

      const result = sweep();
      assert.ok(result.released >= 1, JSON.stringify(result));
      assertSignedOut('left-behind', before, 'the sweep');
    });

    /*
     * The phones this was written for, as the upgrade finds them: switched on,
     * a push token registered, no session recorded -- and their holder's
     * sessions ended long ago, the portal never told.
     */
    const fromBefore = (installId, { seen = '-2 hours' } = {}) =>
      query(`db.prepare("UPDATE devices SET session_id = '', app_seen_at = datetime('now', '${seen}') WHERE install_id = '${installId}'").run(); return 1;`);
    const endEveryHandsetSession = (userId) =>
      query(`db.prepare("UPDATE sessions SET ended_at = datetime('now'), ended_reason = 'revoked' WHERE actor = 'user' AND actor_id = ${userId} AND audience IN ('app', 'mobile') AND ended_at IS NULL").run(); return 1;`);

    test('an install from before, whose holder is signed in on no handset, is signed out', async () => {
      await signedIn('zombie');
      const before = install('zombie');
      fromBefore('zombie');
      endEveryHandsetSession(10);

      const result = sweep();
      assert.ok(result.released >= 1, JSON.stringify(result));
      assertSignedOut('zombie', before, 'an install nobody is signed in on');
      // And it comes back the usual way.
      assert.equal((await login('zombie')).status, 200);
      assert.equal(install('zombie').status, 'active');
    });

    test('but not while its holder is signed in on a handset, nor in the hour after it was last seen', async () => {
      await signedIn('not-yet');
      const before = install('not-yet');

      // Dana is signed in on a handset, so this install is one for her app to
      // take up at its next request, not one to sign out.
      fromBefore('not-yet');
      sweep();
      assertStillSignedIn('not-yet', before, 'an install whose holder is signed in');

      // Signed in nowhere, but seen minutes ago: it could be being signed in
      // on right now, before its session exists.
      endEveryHandsetSession(10);
      fromBefore('not-yet', { seen: '-5 minutes' });
      sweep();
      assertStillSignedIn('not-yet', before, 'an install seen minutes ago');

      // An hour on, it is what it looks like.
      fromBefore('not-yet');
      sweep();
      assertSignedOut('not-yet', before, 'an install nobody is signed in on, an hour on');
    });

    test("a browser's session is not the sweep's to end", async () => {
      const browser = (await api('/auth/login', { method: 'POST', body: { email: 'boss@acme.com', password: PASSWORD } }))
        .body.token;
      query(`db.prepare("UPDATE sessions SET created_at = datetime('now', '-30 days'), last_seen_at = datetime('now', '-30 days') WHERE id = '${jtiOf(browser)}'").run(); return 1;`);
      sweep();
      assert.equal(session(jtiOf(browser)).ended_at, null, 'the sweep ended a portal session');
    });
  });
});
