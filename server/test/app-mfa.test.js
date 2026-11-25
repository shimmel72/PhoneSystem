import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

import { totp } from '../src/lib/totp.js';

/**
 * A second factor on the softphone doors.
 *
 * These doors took a password alone until now, and the argument for leaving
 * them that way was real: a handset that cannot answer a challenge cannot
 * register, and what a phone does then is miss calls. The answer turns out to
 * be a challenge the app can complete rather than no challenge.
 *
 * ---------------------------------------------------------------------------
 * The thing that makes this real rather than decorative
 * ---------------------------------------------------------------------------
 *
 * **SIP registration does not go through this API.** The sign-in response
 * carries `config`, and inside it a SIP username and password; once the app
 * holds those, the handset registers straight with Asterisk and rings, and no
 * amount of refusing API calls afterwards takes that back.
 *
 * So a challenge that still handed over `config` at step one would be a screen
 * somebody clicks past while the phone works regardless -- and it would look
 * exactly like a working second factor from every angle except the one that
 * matters. Most of this file is about that one property.
 *
 * The second, quieter property: nothing is *minted* at the password step
 * either. deviceForInstall() creates a SIP credential and evicts this person's
 * oldest install to stay under the cap, so running it before the factor would
 * let somebody holding a stolen password deregister a colleague's working
 * handset without ever getting past the code box.
 */

const ROOT = path.join(import.meta.dirname, '..');
const PASSWORD = 'test-password-1234';

let dir;
let dbPath;
let proc;
let BASE;

const api = async (p, { method = 'GET', body, token } = {}) => {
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

const mobileLogin = (extra = {}) =>
  api('/auth/mobile/login', {
    method: 'POST',
    body: { email: 'dana@acme.com', password: PASSWORD, ...extra },
  });

const installs = () =>
  query("return db.prepare(\"SELECT count(*) AS n FROM devices WHERE kind='mobile'\").get().n");

describe('the app asks for a code too', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'appmfa-'));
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
         // A phone account: no portal to enrol from, which is why the app has
         // to be able to do it.
         db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,
                                        plan_id,account_kind,mfa_secret,mfa_enabled)
                     VALUES (10,'dana@acme.com','Dana Reyes',?,'customer_user',1,1,1,'phone',?,1)\`)
           .run(h, encrypt(newSecret()));
         // One with nothing enrolled, for the settings that must not lock a
         // telephone out of existence.
         db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,
                                        plan_id,account_kind)
                     VALUES (11,'chris@acme.com','Chris Lane',?,'customer_user',1,1,1,'phone')\`)
           .run(h);
         db.prepare('INSERT INTO endpoint_users (tenant_id,user_id) VALUES (1,10),(1,11)').run();
         db.prepare(\`INSERT INTO extensions (id,tenant_id,user_id,number,display_name)
                     VALUES (1,1,10,'1001','Dana Reyes'),(2,1,11,'1002','Chris Lane')\`).run();`);

    proc = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        ASTERISK_DRIVER: 'mock',
        // Deliberately NOT set: this suite runs on the real defaults, which is
        // the whole point of it.
        LOGIN_ACCOUNT_RATE_LIMIT: '200',
        AUTH_RATE_LIMIT: '500',
      },
    });
    BASE = proc.base;
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // ------------------------------------------------- the credential itself ---

  test('the password alone does not get the SIP credential', async () => {
    // The assertion this file exists for. `config` carries the SIP username
    // and password; handing it over before the factor means the handset
    // registers and rings whatever the API does afterwards.
    const res = await mobileLogin({ install_id: 'phone-1' });
    assert.equal(res.status, 200);
    assert.equal(res.body.mfa, 'required');
    assert.equal(res.body.config, null, 'the SIP credential was handed out before the factor');
    assert.ok(res.body.token, 'no token to complete the challenge with');
  });

  test('and nothing is minted by the attempt either', async () => {
    // The quieter half. deviceForInstall() creates a credential and evicts the
    // oldest install to stay under the per-person cap -- so calling it on a
    // password alone would let a stolen password deregister a colleague's
    // working handset without ever answering the code box.
    assert.equal(installs(), 0, 'a challenged sign-in created an install anyway');
  });

  test('the half-signed-in token reaches nothing, including the config route', async () => {
    const { body } = await mobileLogin({ install_id: 'phone-1' });
    const blocked = await api('/mobile/config?install_id=phone-1', { token: body.token });
    assert.equal(blocked.status, 401, 'the config could be fetched without the factor');
  });

  test('a wrong code is refused, and still hands over nothing', async () => {
    const { body } = await mobileLogin({ install_id: 'phone-1' });
    const bad = await api('/auth/mobile/verify', {
      method: 'POST',
      token: body.token,
      body: { code: '000000', install_id: 'phone-1' },
    });
    assert.equal(bad.status, 401);
    assert.equal(bad.body.config, undefined);
    assert.equal(installs(), 0);
  });

  test('the code completes it, and the configuration comes back with it', async () => {
    // One response, not two. An app that has to make a second call to become
    // usable can be signed in and unregistered, and that state is
    // indistinguishable from a phone that is broken.
    const { body } = await mobileLogin({ install_id: 'phone-1', label: "Dana's iPhone" });
    const done = await api('/auth/mobile/verify', {
      method: 'POST',
      token: body.token,
      body: { code: totp(secretOf(10)), install_id: 'phone-1', label: "Dana's iPhone" },
    });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.ok(done.body.config?.sip?.username, 'no SIP username in the response');
    assert.ok(done.body.config?.sip?.password, 'no SIP password in the response');
    assert.equal(installs(), 1, 'the install was not created at the verify step');
  });

  test('and the token now reaches the rest of the app API', async () => {
    const { body } = await mobileLogin({ install_id: 'phone-1' });
    await api('/auth/mobile/verify', {
      method: 'POST',
      token: body.token,
      body: { code: totp(secretOf(10)), install_id: 'phone-1' },
    });
    const config = await api('/mobile/config?install_id=phone-1', { token: body.token });
    assert.equal(config.status, 200);
  });

  test('signing in again on the same install returns the same credential', async () => {
    // The property the whole install_id scheme exists for, checked across the
    // new two-step shape: a second credential per sign-in would leave
    // endpoints behind that all ring forever.
    const before = query(
      "return db.prepare(\"SELECT sip_username FROM devices WHERE install_id='phone-1'\").get().sip_username",
    );
    const { body } = await mobileLogin({ install_id: 'phone-1' });
    const done = await api('/auth/mobile/verify', {
      method: 'POST',
      token: body.token,
      body: { code: totp(secretOf(10)), install_id: 'phone-1' },
    });
    assert.equal(done.body.config.sip.username, before);
    assert.equal(installs(), 1);
  });

  // ------------------------------------------------------ the desktop door ---

  test('the desktop app is challenged as well', async () => {
    const res = await api('/auth/app/login', {
      method: 'POST',
      body: { email: 'dana@acme.com', password: PASSWORD },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.mfa, 'required');
    // It has no config to withhold; what matters is that the token it gets is
    // the half-signed-in kind and reaches nothing.
    const blocked = await api('/mobile/config?install_id=phone-1', { token: res.body.token });
    assert.equal(blocked.status, 401);
  });

  // ------------------------------------------- a phone account with no app ---

  test('somebody with no authenticator is told to enrol, not refused', async () => {
    // A phone account cannot sign in to the portal at all, so if the app did
    // not offer enrolment there would be no way for this person to ever have
    // a factor -- and the requirement would be a locked door with no key.
    const res = await api('/auth/mobile/login', {
      method: 'POST',
      body: { email: 'chris@acme.com', password: PASSWORD, install_id: 'phone-2' },
    });
    assert.equal(res.body.mfa, 'enrol');
    assert.equal(res.body.config, null);
    assert.match(res.body.mfa_reason, /authenticator app/);
  });

  test('and posting a code for an account with none says so, rather than "wrong code"', async () => {
    /*
     * The dead end this exists to close. An account with nothing enrolled has
     * nothing to check a code against, and saying "That code is not right"
     * about it is both untrue and unactionable: the person reads a fresh code
     * off a working authenticator, is told the same thing, and there is no way
     * out of the screen. It was reported exactly that way -- "it says my
     * authentication code is incorrect when it is in fact correct".
     *
     * The portal's own /auth/mfa/verify has always answered this properly and
     * this door did not, which is the whole of the difference.
     */
    const first = await api('/auth/mobile/login', {
      method: 'POST',
      body: { email: 'chris@acme.com', password: PASSWORD, install_id: 'phone-2' },
    });
    const res = await api('/auth/mobile/verify', {
      method: 'POST',
      token: first.body.token,
      body: { code: '123456', install_id: 'phone-2' },
    });
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.match(res.body.error, /no authenticator set up/i);
    assert.doesNotMatch(res.body.error, /not right/i);
    // And still nothing minted, which is the property the 401 path also has.
    assert.equal(installs(), 1, 'a refused verify created an install');
  });

  test('a code from a phone whose clock disagrees is told which clock', async () => {
    /*
     * The other way a correct code is refused, and the one nobody can diagnose
     * from the outside: TOTP is two clocks agreeing, the window is thirty
     * seconds either side, and past that every code a person types is refused
     * with the same sentence a typo gets. Their authenticator is working and
     * says so on screen, so the only reading left is that the system is lying.
     *
     * Minted five minutes ahead here, which is indistinguishable from a server
     * five minutes behind -- the direction of the drift is the whole content
     * of the message.
     */
    const { body } = await mobileLogin({ install_id: 'phone-1' });
    const secret = secretOf(10);
    const res = await api('/auth/mobile/verify', {
      method: 'POST',
      token: body.token,
      body: { code: totp(secret, Date.now() + 5 * 60_000), install_id: 'phone-1' },
    });
    assert.equal(res.status, 401, 'a code outside the window was accepted');
    assert.match(res.body.error, /clock/i);
    assert.match(res.body.error, /5 minutes behind/);
    assert.match(res.body.error, /nothing is wrong with your authenticator/i);
  });

  test('and an ordinary wrong code still gets the plain sentence', async () => {
    // The counterweight. The clock message must be reachable only by somebody
    // holding the real secret, or it is a way to find out whether a guess was
    // close.
    const { body } = await mobileLogin({ install_id: 'phone-1' });
    const res = await api('/auth/mobile/verify', {
      method: 'POST',
      token: body.token,
      body: { code: '000000', install_id: 'phone-1' },
    });
    assert.equal(res.status, 401);
    assert.equal(res.body.error, 'That code is not right.');
  });

  test('and can enrol one through the app door, then finish signing in', async () => {
    const first = await api('/auth/mobile/login', {
      method: 'POST',
      body: { email: 'chris@acme.com', password: PASSWORD, install_id: 'phone-2' },
    });
    const token = first.body.token;

    // The portal's enrolment routes, reached with an app token. They are the
    // only authenticated routes without requireMfaComplete, which is what
    // makes the half-signed-in state usable for exactly this.
    const setup = await api('/auth/mfa/setup', { method: 'POST', token });
    assert.equal(setup.status, 200);
    const on = await api('/auth/mfa/enable', {
      method: 'POST',
      token,
      body: { secret: setup.body.secret, code: totp(setup.body.secret) },
    });
    assert.equal(on.status, 200);
    assert.equal(on.body.backup_codes.length, 10);

    // Enrolling marks the session, so the config can be claimed without a
    // second code -- the person has just proved the factor by using it.
    const done = await api('/auth/mobile/verify', {
      method: 'POST',
      token,
      body: { code: totp(setup.body.secret), install_id: 'phone-2' },
    });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.ok(done.body.config?.sip?.password);
  });

  /**
   * What the password step says, and how long it takes to say it.
   *
   * The app's door looks an address up twice -- as a person on a customer
   * account, and as staff -- and used to compare once for an address nobody
   * has and twice for a person who typed the wrong password. The wait said
   * which addresses were accounts. It compares twice now, whoever it finds.
   */
  describe('the password step at the app door', () => {
    before(() => {
      sql(`const { db } = await import('./src/db/index.js');
           const bcrypt = (await import('bcryptjs')).default;
           // The same address twice: a person with a line, and a staff login.
           db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,
                                          plan_id,account_kind)
                       VALUES (20,'pat@acme.com','Pat Both',?,'customer_user',1,1,1,'phone')\`)
             .run(bcrypt.hashSync('the-person-password', 4));
           db.prepare(\`INSERT INTO staff (email,name,password_hash,role,reseller_id)
                       VALUES ('pat@acme.com','Pat Both',?,'reseller_admin',1)\`)
             .run(bcrypt.hashSync('the-staff-password', 4));
           // Staff and nothing else.
           db.prepare(\`INSERT INTO staff (email,name,password_hash,role,reseller_id)
                       VALUES ('staffonly@acme.com','Sam Staff',?,'reseller_admin',1)\`)
             .run(bcrypt.hashSync('the-staff-password', 4));
           // A password with a line break in it, set when that was allowed.
           db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,
                                          plan_id,account_kind)
                       VALUES (21,'lee@acme.com','Lee Lines',?,'customer_user',1,1,1,'phone')\`)
             .run(bcrypt.hashSync('correct\\nhorse9', 4));
           db.prepare('INSERT INTO endpoint_users (tenant_id,user_id) VALUES (1,20),(1,21)').run();
           db.prepare(\`INSERT INTO extensions (id,tenant_id,user_id,number,display_name)
                       VALUES (20,1,20,'1020','Pat Both'),(21,1,21,'1021','Lee Lines')\`).run();`);
    });

    const signIn = (email, password) => api('/auth/mobile/login', { method: 'POST', body: { email, password, install_id: 'pw-step' } });

    test('a wrong password and an address nobody has get the same answer', async () => {
      const wrong = await signIn('pat@acme.com', 'not-the-password');
      const nobody = await signIn('nobody-at-all@acme.com', 'not-the-password');
      const staffWrong = await signIn('staffonly@acme.com', 'not-the-password');
      for (const res of [wrong, nobody, staffWrong]) {
        assert.equal(res.status, 401);
        assert.deepEqual(res.body, wrong.body);
      }
    });

    test('where a person and a staff login share an address, the person\'s password signs the person in', async () => {
      const res = await signIn('pat@acme.com', 'the-person-password');
      assert.equal(res.status, 200);
      // Past the password: asked to enrol a factor, as a phone account is.
      assert.equal(res.body.mfa, 'enrol');
    });

    test('and the staff password is recognised, and told it has no line', async () => {
      for (const email of ['pat@acme.com', 'staffonly@acme.com']) {
        const res = await signIn(email, 'the-staff-password');
        assert.equal(res.status, 403, email);
        assert.match(res.body.error, /staff login/);
      }
    });

    test('a password with a line break in it still signs in', async () => {
      // It was a valid password when it was set. The one-line rule is for
      // names, and must not reach a field that is only ever hashed.
      const res = await signIn('lee@acme.com', 'correct\nhorse9');
      assert.equal(res.status, 200);
      assert.equal(res.body.mfa, 'enrol');
      const wrong = await signIn('lee@acme.com', 'correct horse9');
      assert.equal(wrong.status, 401);
    });

    test('the door compares twice whoever it finds, and nowhere else', () => {
      const source = fs.readFileSync(path.join(ROOT, 'src/routes/auth.js'), 'utf8');
      const from = source.indexOf("'/mobile/login'");
      const door = source.slice(from, source.indexOf('router.post(', from));
      assert.ok(from > 0 && door.length > 200);
      assert.equal((door.match(/passwordMatches\(/g) ?? []).length, 2);
      assert.doesNotMatch(door, /bcrypt\.compare/);
    });
  });
});

// ===========================================================================
// The settings that decide how hard this pushes
// ===========================================================================

describe('how hard the app door pushes', () => {
  let dir2;
  let db2;
  let proc2;
  let BASE2;

  const start = async (env) => {
    proc2 = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: db2,
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        ASTERISK_DRIVER: 'mock',
        LOGIN_ACCOUNT_RATE_LIMIT: '200',
        AUTH_RATE_LIMIT: '500',
        ...env,
      },
    });
    BASE2 = proc2.base;
  };

  /**
   * Idempotent on purpose.
   *
   * Each test stops its own server so the next one starts clean, and `after`
   * stops it again in case a test failed before getting there. Waiting on
   * 'exit' from a process that has already exited waits forever -- which the
   * runner reports as "the event loop has already resolved" and blames on the
   * suite rather than on the hook, so it is worth not doing.
   */
  const stop = () => {
    const p = proc2?.proc;
    proc2 = null;
    if (!p || p.exitCode !== null || p.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      p.once('exit', resolve);
      p.kill();
    });
  };

  const signIn = () =>
    fetch(`${BASE2}/auth/mobile/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'chris@acme.com', password: PASSWORD, install_id: 'p' }),
    }).then((r) => r.json());

  before(() => {
    dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'appmfa2-'));
    db2 = path.join(dir2, 'test.db');
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         const bcrypt = (await import('bcryptjs')).default;
         migrate();
         const h = bcrypt.hashSync('${PASSWORD}', 4);
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain)
                     VALUES (1,1,'Acme','acme','acme.example.com')\`).run();
         db.prepare(\`INSERT INTO plans (id,reseller_id,name,monthly_price_cents,max_extensions)
                     VALUES (1,1,'Std',2500,25)\`).run();
         db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,
                                        plan_id,account_kind)
                     VALUES (11,'chris@acme.com','Chris Lane',?,'customer_user',1,1,1,'phone')\`)
           .run(h);
         db.prepare('INSERT INTO endpoint_users (tenant_id,user_id) VALUES (1,11)').run();
         db.prepare(\`INSERT INTO extensions (id,tenant_id,user_id,number,display_name)
                     VALUES (2,1,11,'1002','Chris Lane')\`).run();`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: db2 }, stdio: 'pipe' },
    );
  });

  after(async () => {
    await stop();
    fs.rmSync(dir2, { recursive: true, force: true });
  });

  test('challenge never blocks somebody who has no authenticator', async () => {
    // The setting a live estate needs on the day this ships. Somebody with no
    // factor signs in exactly as before, so no phone goes dark while apps are
    // being updated -- and anybody who *does* have a factor is still asked.
    await start({ MFA_APP: 'challenge' });
    const res = await signIn();
    assert.equal(res.mfa, undefined, 'a person with no factor was blocked under `challenge`');
    assert.ok(res.config?.sip?.password, 'no config for an unchallenged sign-in');
    await stop();
  });

  test('off is the behaviour this had before, exactly', async () => {
    await start({ MFA_APP: 'off' });
    const res = await signIn();
    assert.equal(res.mfa, undefined);
    assert.ok(res.config?.sip?.password);
    await stop();
  });

  test('required makes the same person enrol', async () => {
    // The default. Checked last so the two above cannot pass by leaving state
    // behind that makes this one true for the wrong reason.
    await start({ MFA_APP: 'required' });
    const res = await signIn();
    assert.equal(res.mfa, 'enrol');
    assert.equal(res.config, null);
    await stop();
  });
});
