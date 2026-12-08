import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

import { totp } from '../src/lib/totp.js';

/**
 * A phone an administrator switched off stays switched off.
 *
 * An app install is switched off two ways, and they used to be one: its
 * holder signs out, or somebody switches it off on the Devices page. Signing
 * in turned either back on, because signing in is how a signed-out phone
 * comes back -- so an administrator who switched a phone off had switched it
 * off until its holder next opened the app, and nothing on either screen said
 * so.
 *
 * Now the row records which it was, and sign-in refuses the second with a
 * sentence the app shows on its sign-in screen. What has to hold:
 *
 *   signing out and back in still works, as it always did.
 *
 *   the refusal changes nothing -- not the row, not the switch, and no
 *   session is left behind for a sign-in that was refused. On an account with
 *   a second factor that last one is easy to get wrong: the code is what
 *   turns a half-signed-in token into a working one.
 *
 *   nothing the app does on its own undoes it: signing out of a phone that
 *   is already switched off, or re-enrolling, or the install cap retiring it.
 *
 *   a row switched off before anybody recorded why keeps the old behaviour,
 *   because nobody knows which kind it was.
 */

const ROOT = path.join(import.meta.dirname, '..');
const PASSWORD = 'test-password-1234';
const REFUSAL =
  'This phone was switched off on the phone system by an administrator. ' +
  'Ask them to switch it back on, then sign in again.';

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

const sql = (source) =>
  execFileSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: ROOT,
    env: { ...process.env, DB_PATH: dbPath },
    stdio: 'pipe',
    encoding: 'utf8',
  });

/** Reads something the routes do not expose. */
const query = (source) => {
  const out = sql(
    `const { db } = await import('./src/db/index.js');
     process.stdout.write('@@' + JSON.stringify((() => { ${source} })()));`,
  );
  return JSON.parse(out.slice(out.indexOf('@@') + 2));
};

/** The secret an account is enrolled with, so a real code can be produced. */
const secretOf = (id) =>
  sql(`const { db } = await import('./src/db/index.js');
       const { decrypt } = await import('./src/lib/secrets.js');
       const u = db.prepare('SELECT mfa_secret FROM users WHERE id = ?').get(${id});
       process.stdout.write('@@' + decrypt(u.mfa_secret));`).split('@@')[1];

const login = (extra = {}, email = 'dana@acme.com') =>
  api('/auth/mobile/login', { method: 'POST', body: { email, password: PASSWORD, ...extra } });

/** Everything sign-in could change on an install, to compare before and after. */
const install = (installId) =>
  query(`return db.prepare(\`SELECT id, status, disabled_by, sip_password, extension_id, transport,
                                    user_id, app_seen_at
                               FROM devices WHERE install_id = '${installId}'\`).get() ?? null;`);

/** Every session this person has ever had, ended or not. */
const sessions = (userId) =>
  query(`return db.prepare("SELECT id FROM sessions WHERE actor = 'user' AND actor_id = ${userId}").all();`);

/** The session a token names. Its id is the token's jti. */
const sessionOf = (token) => {
  const { jti } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  return query(`return db.prepare('SELECT mfa_ok, ended_at FROM sessions WHERE id = ?').get('${jti}');`);
};

/** What an administrator on the Devices page does, through the route that page calls. */
const switchTo = (deviceId, status, extra = {}) =>
  api(`/devices/${deviceId}`, { method: 'PATCH', token: admin, body: { status, ...extra } });

describe('a phone switched off by an administrator', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switch-off-'));
    dbPath = path.join(dir, 'test.db');

    sql(`const { db, migrate } = await import('./src/db/index.js');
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
         // A plain phone user with no second factor.
         db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,
                                        plan_id,account_kind)
                     VALUES (10,'dana@acme.com','Dana Reyes',?,'customer_user',1,1,1,'phone')\`).run(h);
         // One with an authenticator, whose sign-in takes two steps.
         db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,
                                        plan_id,account_kind,mfa_secret,mfa_enabled)
                     VALUES (11,'kim@acme.com','Kim Lane',?,'customer_user',1,1,1,'phone',?,1)\`)
           .run(h, encrypt(newSecret()));
         // The administrator who switches phones off.
         db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,
                                        plan_id,account_kind)
                     VALUES (20,'boss@acme.com','Sam Boss',?,'customer_admin',1,1,1,'portal')\`).run(h);
         db.prepare('INSERT INTO endpoint_users (tenant_id,user_id) VALUES (1,10),(1,11)').run();
         db.prepare(\`INSERT INTO extensions (id,tenant_id,user_id,number,display_name)
                     VALUES (1,1,10,'1001','Dana Reyes'),(2,1,11,'1002','Kim Lane')\`).run();`);

    proc = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        ASTERISK_DRIVER: 'mock',
        // Enrolment is not what this is about; Kim's challenge comes from the
        // authenticator she has, whatever this says.
        MFA_REQUIRED: 'false',
        SIP_REGISTRAR_HOST: 'pbx.example.com',
        PUSH_PROVIDER: 'simulated',
        LOGIN_ACCOUNT_RATE_LIMIT: '500',
        AUTH_RATE_LIMIT: '500',
        // Where requests to sync the switch are left, so a test can see that
        // a refused sign-in did not ask for one.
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

  test('signing out and back in still turns the phone back on', async () => {
    const first = await login({ install_id: 'out-and-in' });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const out = await api('/mobile/logout', { method: 'POST', token: first.body.token, body: { install_id: 'out-and-in' } });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(install('out-and-in').disabled_by, 'signed_out');

    const back = await login({ install_id: 'out-and-in' });
    assert.equal(back.status, 200, JSON.stringify(back.body));
    const row = install('out-and-in');
    assert.equal(row.status, 'active');
    assert.equal(row.disabled_by, '', 'a phone that is on still says who switched it off');
  });

  test('is refused at sign-in, and nothing about it changes', async () => {
    const first = await login({ install_id: 'switched-off' });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const id = first.body.config.install.device_id;

    const off = await switchTo(id, 'disabled');
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal(off.body.data.disabled_by, 'admin', 'the Devices page cannot tell who switched it off');

    // Let the sync the switch-off itself asked for go by, so any request left
    // after the refusal is the refusal's.
    const spool = path.join(dir, 'spool');
    const requests = () => (fs.existsSync(spool) ? fs.readdirSync(spool).filter((n) => n.endsWith('.req')) : []);
    const settle = () => new Promise((r) => setTimeout(r, 400));
    await settle();
    for (const n of requests()) fs.unlinkSync(path.join(spool, n));

    const before = install('switched-off');
    const sessionsBefore = sessions(10).length;

    const again = await login({ install_id: 'switched-off' });
    assert.equal(again.status, 403, JSON.stringify(again.body));
    assert.equal(again.body.error, REFUSAL);
    assert.equal(again.body.token, undefined, 'a refused sign-in was handed a token');
    assert.equal(again.body.config, undefined, 'a refused sign-in was handed the SIP credential');

    // Not switched back on, not re-credentialled, not moved, not even stamped
    // as used.
    assert.deepEqual(install('switched-off'), before);
    assert.equal(sessions(10).length, sessionsBefore, 'a refused sign-in opened a session');
    await settle();
    assert.equal(requests().length, 0, 'a refused sign-in asked the switch to sync');
  });

  test('the app is told who switched it off, not just that it is off', async () => {
    const first = await login({ install_id: 'told-who' });
    await switchTo(first.body.config.install.device_id, 'disabled');
    const res = await api('/mobile/config?install_id=told-who', { token: first.body.token, headers: CURRENT_APP });
    assert.equal(res.status, 410, JSON.stringify(res.body));
    assert.match(res.body.error, /switched off on the phone system by an administrator/);
    assert.equal(res.body.data, undefined, 'no credentials with the refusal');
  });

  test('nothing the app does by itself switches it back on', async () => {
    // The app's session from before the switch-off is still good: the person
    // was not signed out, the phone was switched off.
    const first = await login({ install_id: 'app-tries' });
    const id = first.body.config.install.device_id;
    await switchTo(id, 'disabled');
    const before = install('app-tries');

    // Re-enrolling is a sign-in by another door.
    const enroll = await api('/mobile/enroll', {
      method: 'POST',
      token: first.body.token,
      body: { install_id: 'app-tries', platform: 'ios' },
    });
    assert.equal(enroll.status, 403, JSON.stringify(enroll.body));
    assert.equal(enroll.body.error, REFUSAL);
    assert.deepEqual(install('app-tries'), before);

    // And an app told it is no longer signed in here signs itself out. That
    // must not turn the administrator's decision into the person's own.
    const out = await api('/mobile/logout', { method: 'POST', token: first.body.token, body: { install_id: 'app-tries' } });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(install('app-tries').disabled_by, 'admin', 'signing out undid the switch-off');

    const again = await login({ install_id: 'app-tries' });
    assert.equal(again.status, 403, JSON.stringify(again.body));
    assert.equal(install('app-tries').status, 'disabled');
  });

  test('switched back on by an administrator, it signs in', async () => {
    const first = await login({ install_id: 'back-on' });
    const id = first.body.config.install.device_id;
    await switchTo(id, 'disabled');
    assert.equal((await login({ install_id: 'back-on' })).status, 403);

    const on = await switchTo(id, 'active');
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.equal(on.body.data.disabled_by, '');

    const again = await login({ install_id: 'back-on' });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.config.install.device_id, id, 'switching back on made a second install');
    assert.equal(install('back-on').status, 'active');
  });

  test('an edit that leaves it off does not turn a sign-out into a switch-off', async () => {
    // The edit dialog sends the whole record back, so renaming a phone its
    // holder signed out of arrives carrying status 'disabled'. Read as a
    // decision, that would lock the person out of a phone nobody switched off.
    const first = await login({ install_id: 'renamed' });
    const id = first.body.config.install.device_id;
    await api('/mobile/logout', { method: 'POST', token: first.body.token, body: { install_id: 'renamed' } });

    const edit = await switchTo(id, 'disabled', { label: "Dana's old phone" });
    assert.equal(edit.status, 200, JSON.stringify(edit.body));
    assert.equal(edit.body.data.disabled_by, 'signed_out');

    const back = await login({ install_id: 'renamed' });
    assert.equal(back.status, 200, JSON.stringify(back.body));
  });

  test('a phone switched off before anybody recorded why still comes back on sign-in', async () => {
    // Nobody knows whether these were signed out or switched off, so they
    // keep the behaviour every one of them always had.
    const first = await login({ install_id: 'from-before' });
    query(`db.prepare("UPDATE devices SET status = 'disabled', disabled_by = '' WHERE install_id = 'from-before'").run(); return 1;`);
    const back = await login({ install_id: 'from-before' });
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.equal(back.body.config.install.device_id, first.body.config.install.device_id);
    assert.equal(install('from-before').status, 'active');
  });

  test('the install cap does not retire it, so it cannot come back as a new install', async () => {
    // Retiring the row would erase the decision: the same handset would then
    // sign in as an install nobody had switched off.
    query(`db.prepare("DELETE FROM devices WHERE kind = 'mobile' AND user_id = 10").run(); return 1;`);
    const first = await login({ install_id: 'capped-off' });
    await switchTo(first.body.config.install.device_id, 'disabled');
    for (let i = 0; i < 6; i++) {
      const res = await login({ install_id: `cap-${i}` });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    }
    const row = install('capped-off');
    assert.ok(row, 'the cap retired a phone an administrator had switched off');
    assert.equal(row.disabled_by, 'admin');
    // And it does not count against the five: the five newest are all kept.
    const live = query(`return db.prepare(
      "SELECT install_id FROM devices WHERE kind = 'mobile' AND user_id = 10 AND status = 'active'").all()
      .map((r) => r.install_id).sort();`);
    assert.deepEqual(live, ['cap-1', 'cap-2', 'cap-3', 'cap-4', 'cap-5']);
    assert.equal((await login({ install_id: 'capped-off' })).status, 403);
  });

  describe('with a second factor', () => {
    const step = (installId) => login({ install_id: installId }, 'kim@acme.com');
    const verify = (token, installId) =>
      api('/auth/mobile/verify', { method: 'POST', token, body: { code: totp(secretOf(11)), install_id: installId } });

    test('is refused at the password, before a session is opened for the code', async () => {
      const first = await step('kim-phone');
      assert.equal(first.body.mfa, 'required');
      const done = await verify(first.body.token, 'kim-phone');
      assert.equal(done.status, 200, JSON.stringify(done.body));
      await switchTo(done.body.config.install.device_id, 'disabled');

      const before = install('kim-phone');
      const sessionsBefore = sessions(11).length;
      const again = await step('kim-phone');
      assert.equal(again.status, 403, JSON.stringify(again.body));
      assert.equal(again.body.error, REFUSAL);
      assert.equal(again.body.token, undefined, 'a refused sign-in was handed a token');
      assert.equal(sessions(11).length, sessionsBefore, 'a refused sign-in opened a session');
      assert.deepEqual(install('kim-phone'), before);
    });

    test('switched off between the password and the code, the code is refused the same way', async () => {
      const first = await step('kim-tablet');
      const done = await verify(first.body.token, 'kim-tablet');
      assert.equal(done.status, 200, JSON.stringify(done.body));
      const id = done.body.config.install.device_id;

      // The password step answers while the tablet is still on...
      const half = await step('kim-tablet');
      assert.equal(half.status, 200, JSON.stringify(half.body));
      assert.equal(half.body.mfa, 'required');
      // ...and an administrator switches it off before the code is typed.
      await switchTo(id, 'disabled');
      const before = install('kim-tablet');

      const refused = await verify(half.body.token, 'kim-tablet');
      assert.equal(refused.status, 403, JSON.stringify(refused.body));
      assert.equal(refused.body.error, REFUSAL);
      assert.equal(refused.body.config, undefined, 'a refused sign-in was handed the SIP credential');
      assert.deepEqual(install('kim-tablet'), before);

      // The half-signed-in session was never let through, and is over: the
      // token it was issued reaches nothing, the second-factor routes included.
      const session = sessionOf(half.body.token);
      assert.equal(session.mfa_ok, 0, 'the refused sign-in marked its session as through the second factor');
      assert.ok(session.ended_at, 'the refused sign-in left its session open');
      const reuse = await api('/mobile/config?install_id=kim-tablet', { token: half.body.token, headers: CURRENT_APP });
      assert.equal(reuse.status, 401, JSON.stringify(reuse.body));
    });

    test('switched back on, the two steps work again', async () => {
      const id = install('kim-tablet').id;
      await switchTo(id, 'active');
      const first = await step('kim-tablet');
      assert.equal(first.status, 200, JSON.stringify(first.body));
      const done = await verify(first.body.token, 'kim-tablet');
      assert.equal(done.status, 200, JSON.stringify(done.body));
      assert.equal(done.body.config.install.device_id, id);
      assert.equal(install('kim-tablet').status, 'active');
    });
  });
});
