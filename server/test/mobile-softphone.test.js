import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { startServer } from './helpers/server.js';

/**
 * Carrying the desk phone in your pocket.
 *
 * The app is one more device on the person's own line, so most of "it rings
 * when my desk phone rings" is free. What is not free is everything around it,
 * and every way of getting those wrong is silent:
 *
 *   a credential per *installation*. Share one between a phone and a tablet
 *   and the second registration evicts the first -- so signing in on the
 *   tablet stops the phone ringing, and nothing reports it.
 *
 *   the same install gets the same credential back. Otherwise every sign-in
 *   leaves another endpoint behind, they all ring forever, and nobody can tell
 *   which of them is the handset somebody just lost.
 *
 *   refusals that name the problem. A login with no line is not a wrong
 *   password, and somebody told "incorrect password" will type it again all
 *   afternoon.
 *
 *   revoking means revoked. A signed-out or wiped install must stop working
 *   as a credential, not merely stop being shown.
 *
 *   the app is woken before the call is dialled at it. A suspended app has no
 *   registration, Dial() fails at once, and the caller hears it ring out while
 *   the handset stays dark.
 *
 *   the push token is encrypted at rest. Whoever holds it can ring that
 *   handset.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let proc;
let BASE;
let dbPath;

const PASSWORD = 'test-password-1234';

/** What an app from 1.2.0 sends with every request. */
const CURRENT_APP = { 'x-skyway-version': '1.2.0+abc1234' };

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

const login = (extra = {}) =>
  api('/auth/mobile/login', {
    method: 'POST',
    body: { email: 'dana@acme.com', password: PASSWORD, ...extra },
  });

/** Reads the test database directly, for the things no route exposes. */
const query = (source) => {
  const out = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const { db } = await import('./src/db/index.js');
       process.stdout.write('@@' + JSON.stringify((() => { ${source} })()));`,
    ],
    { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe', encoding: 'utf8' },
  );
  return JSON.parse(out.slice(out.indexOf('@@') + 2));
};

describe('the mobile softphone', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-'));
    dbPath = path.join(dir, 'test.db');

    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         const h = bcrypt.hashSync('${PASSWORD}', 4);
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,timezone)
                     VALUES (1,1,'Acme','acme','acme.example.com','America/Chicago')\`).run();
         db.prepare(\`INSERT INTO plans (id,reseller_id,name,monthly_price_cents,max_extensions)
                     VALUES (1,1,'Std',2500,25)\`).run();

         // A plain phone user with a line -- the commonest app user, and the
         // one the portal refuses to let sign in at all.
         db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,
                                        plan_id,account_kind)
                     VALUES (10,'dana@acme.com','Dana Reyes',?,'customer_user',1,1,1,'phone')\`).run(h);
         // An administrator who is not on the phone system: has a login, has
         // no line.
         db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,
                                        plan_id,account_kind)
                     VALUES (11,'boss@acme.com','Sam Boss',?,'customer_admin',1,1,1,'portal')\`).run(h);
         db.prepare("INSERT INTO staff (id,email,name,password_hash,role) VALUES (1,'super@x.com','Alex',?,'super_admin')")
           .run(h);
         db.prepare('INSERT INTO endpoint_users (tenant_id,user_id) VALUES (1,10)').run();
         // The operator's own address, twice: the staff login above, and a
         // customer admin with a line under their own company, on a
         // password of its own.
         db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,
                                        plan_id,account_kind)
                     VALUES (13,'super@x.com','Alex at Acme',?,'customer_admin',1,1,1,'portal')\`)
           .run(bcrypt.hashSync('line-password-1234', 4));
         db.prepare('INSERT INTO endpoint_users (tenant_id,user_id) VALUES (1,13)').run();
         db.prepare(\`INSERT INTO extensions (id,tenant_id,user_id,number,display_name)
                     VALUES (2,1,13,'1002','Alex at Acme')\`).run();
         // Given service before the listing existed: a line, and no row in
         // endpoint_users. Service includes the app, so this one is in too.
         db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,
                                        plan_id,account_kind)
                     VALUES (14,'line-only@acme.com','Lee Line',?,'customer_admin',1,1,1,'portal')\`).run(h);
         db.prepare(\`INSERT INTO extensions (id,tenant_id,user_id,number,display_name)
                     VALUES (3,1,14,'1003','Lee Line')\`).run();
         db.prepare(\`INSERT INTO extensions (id,tenant_id,user_id,number,display_name)
                     VALUES (1,1,10,'1001','Dana Reyes')\`).run();
         // The desk phone, so "rings with the desk phone" is a real claim
         // about a line that has one.
         db.prepare(\`INSERT INTO devices (id,tenant_id,user_id,extension_id,label,kind,
                                          sip_username,sip_password,transport,codecs)
                     VALUES (1,1,10,1,'Dana desk','desk_phone','acme-1001','x','transport-udp','ulaw')\`)
           .run();`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );

    proc = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        // Not a test about the second factor. Enrolment is required platform-wide
        // by default now, and it would hold every sign-in below at the enrol
        // step -- see mfaRequirement() in middleware/auth.js.
        MFA_REQUIRED: 'false',
        SIP_REGISTRAR_HOST: 'pbx.example.com',
        // Nothing is sent; the point is that the chain runs end to end.
        PUSH_PROVIDER: 'simulated',
        // These tests sign the same account in dozens of times in seconds.
        // Both limiters exist to stop a stranger doing exactly that -- one
        // counts per address, the other per account -- so both have to be
        // lifted here rather than the tests covering less.
        LOGIN_ACCOUNT_RATE_LIMIT: '500',
        AUTH_RATE_LIMIT: '500',
        // Where requests to sync the switch are left, so a test can see one.
        APPLY_SPOOL: path.join(dir, 'spool'),
        AUTO_APPLY_DEBOUNCE_MS: '100',
      },
    });
    BASE = proc.base;
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a phone user signs in with the password on their Users row', async () => {
    const res = await login({ install_id: 'iphone-1', label: "Dana's iPhone", platform: 'ios' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(res.body.token);
    const sip = res.body.config.sip;
    // Everything needed to register, in the sign-in response. An app that has
    // to make a second call to become usable can be signed in and
    // unregistered, and that looks exactly like a phone that is broken.
    assert.ok(sip.username && sip.password);
    assert.equal(sip.server, 'pbx.example.com');
    assert.equal(sip.extension, '1001');
    assert.equal(sip.display_name, 'Dana Reyes');
  });

  test('the same installation gets the same credential back', async () => {
    // Otherwise every sign-in leaves another endpoint behind, all of them
    // ringing, and nobody can tell which is the handset that was lost.
    const first = await login({ install_id: 'iphone-1' });
    const again = await login({ install_id: 'iphone-1' });
    assert.equal(again.body.config.sip.username, first.body.config.sip.username);
    assert.equal(again.body.config.sip.password, first.body.config.sip.password);
  });

  test('a second handset gets its own', async () => {
    // Two things that register need two endpoints. Sharing one means the
    // second registration evicts the first, so signing in on the tablet
    // silently stops the phone ringing.
    const phone = await login({ install_id: 'iphone-1' });
    const tablet = await login({ install_id: 'ipad-1', label: "Dana's iPad", platform: 'ios' });
    assert.notEqual(tablet.body.config.sip.username, phone.body.config.sip.username);
    assert.notEqual(tablet.body.config.sip.password, phone.body.config.sip.password);
  });

  test('the app rings the same line as the desk phone', async () => {
    const res = await login({ install_id: 'iphone-1' });
    const rows = query(`return db.prepare(
      "SELECT kind, extension_id FROM devices WHERE tenant_id = 1 AND user_id = 10").all();`);
    // Every device this person holds is on line 1. That is the whole of "as
    // if it were the desk phone" -- not a setting, a consequence.
    assert.ok(rows.length >= 2);
    assert.ok(rows.every((r) => r.extension_id === 1));
    assert.equal(res.body.config.sip.extension, '1001');
  });

  test('an app is issued TLS, not whatever handsets get', async () => {
    // Two different questions. A desk phone is on the office LAN, which is why
    // SIP_DEFAULT_TRANSPORT can reasonably be UDP; the app is on hotel wifi and
    // a mobile carrier, where plain SIP puts the digest exchange, the numbers
    // dialled and the caller id in front of everybody on the path. The server
    // under test has no SIP_DEFAULT_TRANSPORT set, so the handset default is
    // UDP -- and the app must not follow it.
    const res = await login({ install_id: 'iphone-1' });
    assert.equal(res.body.config.sip.transport, 'tls');
    assert.equal(res.body.config.sip.port, 5061);
  });

  test('an install already issued something else moves onto it', async () => {
    // Unlike a handset -- provisioned once and left -- the app re-fetches its
    // configuration on every launch, so the platform's current answer is the
    // one that should apply. Without this, moving apps to TLS would move only
    // the installs made after the change and leave the phones already in
    // people's pockets in clear, with nothing on any screen saying so.
    query(`db.prepare("UPDATE devices SET transport = 'transport-udp' WHERE install_id = 'iphone-1'").run();
           return 1;`);
    const res = await login({ install_id: 'iphone-1' });
    assert.equal(res.body.config.sip.transport, 'tls');
    const stored = query(`return db.prepare(
      "SELECT transport FROM devices WHERE install_id = 'iphone-1'").get().transport;`);
    // The stored column too, not just the payload: pjsip.conf is generated
    // from the row, so a payload that said TLS over a row that said UDP would
    // be an app configured for a transport its own endpoint does not use.
    assert.equal(stored, 'transport-tls');
  });

  test('the app is told the audio must be encrypted, not that it may be', async () => {
    // TLS covers who called whom and the digest exchange. The audio travels
    // beside it as plain RTP unless the client offers SRTP -- and this used to
    // answer 'preferred', which is the switch's optimistic mode: a client that
    // does not offer SRTP still connects. The call is up, the app shows a
    // padlock for its registration, and the conversation is in clear. Nothing
    // logs it and nothing on the handset says so.
    //
    // 'required' is what makes that impossible rather than unlikely. The cost
    // is a client that cannot do SRTP failing to negotiate media instead of
    // quietly running without it, which is the right way round: a phone with
    // no audio is reported in a minute, a call in the clear is never reported.
    const res = await login({ install_id: 'iphone-1' });
    assert.equal(res.body.config.sip.srtp, 'required');
  });

  test('the credential is encrypted at rest', async () => {
    await login({ install_id: 'iphone-1' });
    const stored = query(`return db.prepare(
      "SELECT sip_password FROM devices WHERE install_id = 'iphone-1'").get().sip_password;`);
    assert.ok(stored.startsWith('enc:v1:'), 'the SIP password is in clear in the database');
  });

  test('a staff login is refused, and told it has no phone', async () => {
    // Not a credential failure. The password was right, and a reseller
    // administrator told "incorrect password" will type it again all
    // afternoon.
    const res = await api('/auth/mobile/login', {
      method: 'POST',
      body: { email: 'super@x.com', password: PASSWORD },
    });
    assert.equal(res.status, 403);
    assert.match(res.body.error, /staff login/i);
  });

  test('an address that is both a staff login and a customer admin with a line signs in as the line', async () => {
    // The app is for the line. The staff password still gets the staff
    // refusal; the customer-account password gets the phone.
    const res = await api('/auth/mobile/login', {
      method: 'POST',
      body: { email: 'super@x.com', password: 'line-password-1234', install_id: 'alex-phone' },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data?.user?.id ?? res.body.user?.id, 13);
  });

  test('a line is service, and service includes the app: a holder who was never listed is in', async () => {
    const res = await api('/auth/mobile/login', {
      method: 'POST',
      body: { email: 'line-only@acme.com', password: PASSWORD, install_id: 'lee-phone' },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  });

  test('an administrator with no line is refused, and told the fix', async () => {
    const res = await api('/auth/mobile/login', {
      method: 'POST',
      body: { email: 'boss@acme.com', password: PASSWORD },
    });
    assert.equal(res.status, 403);
    // The message names the two clicks that fix it rather than the rule that
    // was broken.
    assert.match(res.body.error, /Endpoint users/);
  });

  test('a wrong password is still a wrong password', async () => {
    const res = await api('/auth/mobile/login', {
      method: 'POST',
      body: { email: 'dana@acme.com', password: 'not-the-password' },
    });
    assert.equal(res.status, 401);
    // And says nothing about whether the address exists.
    assert.match(res.body.error, /Email or password is incorrect/);
  });

  test('the push token is stored encrypted and never echoed back', async () => {
    const { body } = await login({ install_id: 'iphone-1' });
    const res = await api('/mobile/push-token', {
      method: 'POST',
      token: body.token,
      body: {
        token: 'b'.repeat(64),
        platform: 'ios',
        install_id: 'iphone-1',
        bundle_id: 'com.example.phone',
      },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.deliverable, true);
    // Whoever holds a push token can make that handset ring, so it is not in
    // the response and not in clear in the database.
    assert.ok(!JSON.stringify(res.body).includes('b'.repeat(64)), 'the token was echoed back');
    const stored = query(`return db.prepare(
      "SELECT token, confirmed_at FROM push_tokens ORDER BY id DESC LIMIT 1").get();`);
    assert.ok(stored.token.startsWith('enc:v1:'), 'the push token is in clear in the database');
    // The app said so itself, just now: the heartbeat the doctor reads.
    assert.ok(stored.confirmed_at, 'the app handing its token over is not recorded as such');
  });

  test('a token that moves to another install leaves the first', async () => {
    // An operating system reissues a token to exactly one install, so the
    // same one arriving twice means the first install is gone. Two rows would
    // push twice at one handset and ring a device that cannot answer.
    const phone = await login({ install_id: 'iphone-1' });
    const tablet = await login({ install_id: 'ipad-1' });
    const shared = 'c'.repeat(64);
    await api('/mobile/push-token', {
      method: 'POST',
      token: phone.body.token,
      body: { token: shared, platform: 'ios', install_id: 'iphone-1' },
    });
    await api('/mobile/push-token', {
      method: 'POST',
      token: tablet.body.token,
      body: { token: shared, platform: 'ios', install_id: 'ipad-1' },
    });
    const n = query(`return db.prepare("SELECT count(*) AS n FROM push_tokens").get().n;`);
    assert.equal(n, 1, 'the same token is registered against two installs');
  });

  test('a push test reports what actually happened', async () => {
    const { body } = await login({ install_id: 'iphone-1' });
    await api('/mobile/push-token', {
      method: 'POST',
      token: body.token,
      body: { token: 'd'.repeat(64), platform: 'ios', install_id: 'iphone-1' },
    });
    const res = await api('/mobile/push-test', {
      method: 'POST',
      token: body.token,
      body: { install_id: 'iphone-1' },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    // A test that always passes is worse than none.
    assert.equal(res.body.data.woken, 1);
    assert.equal(res.body.data.failed, 0);
  });

  test('a push that is failing is said on the phone, with what it means, until one gets through', async () => {
    // Pushes to a phone could fail for weeks with the reason recorded only
    // where the doctor reads it. The configuration carries it now, and the
    // Settings screen shows it under "Needs attention".
    const { body } = await login({ install_id: 'iphone-1' });
    await api('/mobile/push-token', {
      method: 'POST',
      token: body.token,
      body: { token: 'f'.repeat(64), platform: 'ios', install_id: 'iphone-1' },
    });
    const failing = (warnings) => warnings.find((w) => /pushes to this phone are failing|retired this phone's push token/.test(w));
    const config = async () => (await api('/mobile/config?install_id=iphone-1', { token: body.token })).body.data;
    assert.equal(failing((await config()).warnings), undefined, 'a healthy token says nothing');

    query(`db.prepare(\`UPDATE push_tokens SET last_error = 'Google refused the push: SenderId mismatch'
                 WHERE device_id = (SELECT id FROM devices WHERE install_id = 'iphone-1')\`).run(); return 1;`);
    assert.match(failing((await config()).warnings) ?? '', /failing: Google refused the push: SenderId mismatch\..*different Firebase project/s);

    query(`db.prepare(\`UPDATE push_tokens SET status = 'rejected', last_error = 'Google refused the push: Requested entity was not found.'
                 WHERE device_id = (SELECT id FROM devices WHERE install_id = 'iphone-1')\`).run(); return 1;`);
    assert.match(failing((await config()).warnings) ?? '', /retired this phone's push token.*Open the app/s);

    // A push that gets through clears it: the test button sends one.
    await api('/mobile/push-token', {
      method: 'POST',
      token: body.token,
      body: { token: 'f'.repeat(64), platform: 'ios', install_id: 'iphone-1' },
    });
    const sent = await api('/mobile/push-test', { method: 'POST', token: body.token, body: { install_id: 'iphone-1' } });
    assert.equal(sent.body.data.woken, 1, JSON.stringify(sent.body));
    assert.equal(failing((await config()).warnings), undefined);
  });

  test('signing out silences the install, and its push token with it', async () => {
    const { body } = await login({ install_id: 'iphone-1' });
    await api('/mobile/push-token', {
      method: 'POST',
      token: body.token,
      body: { token: 'e'.repeat(64), platform: 'ios', install_id: 'iphone-1' },
    });
    const before = body.config.sip.password;

    const out = await api('/mobile/logout', {
      method: 'POST',
      token: body.token,
      body: { install_id: 'iphone-1' },
    });
    assert.equal(out.status, 200);

    const hash = crypto.createHash('sha256').update('e'.repeat(64)).digest('hex');
    const left = query(`return {
      row: db.prepare("SELECT status, sip_password FROM devices WHERE install_id = 'iphone-1'").get(),
      tokens: db.prepare("SELECT count(*) AS n FROM push_tokens WHERE token_hash = '${hash}'").get().n,
    };`);

    // The row survives -- that is what makes signing back in the same device
    // rather than a second one -- so every part of what the old delete was
    // protecting has to be checked for explicitly instead.
    assert.ok(left.row, 'the install was forgotten, not signed out');
    // This is the part that actually stops it ringing: the pjsip and dialplan
    // renderers build endpoints only for active devices.
    assert.equal(left.row.status, 'disabled', 'a signed-out install could still register');
    // A token that outlived its credential would keep ringing a handset that
    // can no longer answer. Checked for *this* install's token rather than for
    // an empty table: the tablet is signed in too, and it should be untouched.
    assert.equal(left.tokens, 0, 'the push token outlived the install');

    // Whatever the app cached is now wrong. Without this, keeping the row
    // would keep a working credential on a handset somebody has handed back.
    const nowConfig = await api(`/mobile/config?install_id=iphone-1`, { token: body.token });
    assert.equal(nowConfig.status, 401, 'the discarded session token still worked');
    const after = await login({ install_id: 'iphone-1' });
    assert.notEqual(after.body.config.sip.password, before, 'the SIP password was not rotated');
  });

  test('logging out and back in is the same install, not a second one', async () => {
    // The bug this covers: sign-out used to delete the device row, so the next
    // sign-in from the same handset found nothing to reuse and minted a new
    // device -- new id, new credential, another row on the Devices page. Doing
    // it a few times filled somebody's install list with ghosts of one phone,
    // and no screen anywhere said which was the real one.
    const first = await login({ install_id: 'iphone-cycle', label: "Dana's iPhone" });
    assert.equal(first.status, 200, JSON.stringify(first.body));

    for (let i = 0; i < 3; i++) {
      await api('/mobile/logout', {
        method: 'POST',
        token: (await login({ install_id: 'iphone-cycle' })).body.token,
        body: { install_id: 'iphone-cycle' },
      });
    }
    const back = await login({ install_id: 'iphone-cycle', label: "Dana's iPhone" });

    assert.equal(back.body.config.install.device_id, first.body.config.install.device_id);
    // The SIP username is globally unique and is what the switch knows this
    // handset by, so a changed one is a new endpoint however the row is
    // counted.
    assert.equal(back.body.config.sip.username, first.body.config.sip.username);
    assert.equal(back.body.config.sip.extension, first.body.config.sip.extension);

    const rows = query(
      `return db.prepare("SELECT status FROM devices WHERE install_id = 'iphone-cycle'").all();`,
    );
    assert.equal(rows.length, 1, 'logging out and back in left a duplicate install behind');
    assert.equal(rows[0].status, 'active', 'signing back in did not bring the install back');
  });

  test('a signed-out install does not crowd out a live one', async () => {
    // Keeping rows instead of deleting them means they now compete for the
    // per-person cap. A handset somebody signed out of must be retired before
    // one they are holding, or the cap would evict working phones in favour of
    // put-down ones.
    const kept = await login({ install_id: 'cap-live' });
    const idle = await login({ install_id: 'cap-idle' });
    await api('/mobile/logout', {
      method: 'POST',
      token: idle.body.token,
      body: { install_id: 'cap-idle' },
    });

    // MOBILE_MAX_INSTALLS is 5, and 'cap-idle' was the most recently used of
    // the lot -- by last-use alone it would be the last to go.
    for (const id of ['cap-a', 'cap-b', 'cap-c', 'cap-d']) await login({ install_id: id });

    const left = query(
      `return db.prepare("SELECT install_id FROM devices WHERE kind='mobile'").all().map((r) => r.install_id);`,
    );
    assert.ok(!left.includes('cap-idle'), 'the signed-out install outlived a live one');
    assert.ok(left.includes('cap-live'), 'a live install was retired while a signed-out one stayed');
  });

  test('signing in on the app asks the switch for the line at once', async () => {
    // The app registers the moment sign-in answers. Until this, the switch
    // learned of a new install only on its one-minute timer, refusing every
    // REGISTER in between -- each one counted by the SIP jail against the
    // phone's address.
    const spool = path.join(dir, 'spool');
    const requests = () => (fs.existsSync(spool) ? fs.readdirSync(spool).filter((n) => n.endsWith('.req')) : []);
    const clear = () => {
      for (const n of requests()) fs.unlinkSync(path.join(spool, n));
    };
    const settle = () => new Promise((r) => setTimeout(r, 400));

    await settle();
    clear();
    const first = await login({ install_id: 'sync-me' });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    await settle();
    assert.equal(requests().length, 1, 'a new install should ask for one sync');

    // Signing out takes it off the switch with a new password; signing in
    // again has to put it back just as promptly.
    const out = await api('/mobile/logout', { method: 'POST', token: first.body.token, body: { install_id: 'sync-me' } });
    assert.ok(out.status < 300, JSON.stringify(out.body));
    await settle();
    clear();
    const again = await login({ install_id: 'sync-me' });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    await settle();
    assert.equal(requests().length, 1, 'signing in again should ask for one sync');
    clear();
  });

  test('the address the app came from is kept for the SIP jail, as far as the proxy is trusted', async () => {
    // The app's first REGISTER after signing in can reach the switch before
    // the switch has its endpoint, and fail exactly like a scanner's. So the
    // address it signed in from is listed as one of ours from the sign-in
    // itself (lib/known-addresses.js), and again on every launch. This test
    // talks to the portal over loopback, which the default TRUST_PROXY
    // believes, so X-Forwarded-For stands in for nginx's.
    const seen = () =>
      query(`return db.prepare("SELECT app_seen_ip FROM devices WHERE install_id = 'seen-ip'").get().app_seen_ip;`);

    // The proxy appends the address it saw; whatever the client wrote before
    // that is the client's claim, and req.ip does not take it.
    const first = await api('/auth/mobile/login', {
      method: 'POST',
      body: { email: 'dana@acme.com', password: PASSWORD, install_id: 'seen-ip' },
      headers: { 'x-forwarded-for': '198.51.100.250, 203.0.113.44' },
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(seen(), '203.0.113.44');

    // Every launch asks for its configuration, from wherever the phone is
    // now -- written the way fail2ban writes an IPv6 address.
    const config = await api('/mobile/config?install_id=seen-ip', {
      token: first.body.token,
      headers: { 'x-forwarded-for': '2001:DB8:0::44' },
    });
    assert.equal(config.status, 200, JSON.stringify(config.body));
    assert.equal(seen(), '2001:db8::44');

    // With nothing forwarded it is the connection's own address: loopback
    // here, as IPv4 rather than the ::ffff: form a dual-stack socket reports.
    await api('/mobile/config?install_id=seen-ip', { token: first.body.token });
    assert.equal(seen(), '127.0.0.1');
  });

  test('an install switched off is told so, not handed credentials that will not work', async () => {
    const { body } = await login({ install_id: 'switched-off' });
    query(`db.prepare("UPDATE devices SET status = 'disabled' WHERE install_id = 'switched-off'").run(); return 1;`);
    const res = await api('/mobile/config?install_id=switched-off', { token: body.token, headers: CURRENT_APP });
    assert.equal(res.status, 410);
    assert.match(res.body.error, /switched off/);
    assert.equal(res.body.data, undefined, 'no credentials with the refusal');

    // Signing in on it is what turns it back on, as it always was.
    const back = await login({ install_id: 'switched-off' });
    assert.equal(back.status, 200, JSON.stringify(back.body));
    const config = await api('/mobile/config?install_id=switched-off', { token: back.body.token });
    assert.equal(config.status, 200, JSON.stringify(config.body));
  });

  test('a build that does not say its version is told to sign out in the one way it understands', async () => {
    // Builds before 1.2.0 ignore a 410 here and go on registering with an
    // account the switch has dropped, until the SIP jail bans the office. A
    // 401 is what they sign out on, with the same sentence.
    const off = await login({ install_id: 'old-build-off' });
    query(`db.prepare("UPDATE devices SET status = 'disabled' WHERE install_id = 'old-build-off'").run(); return 1;`);
    const switchedOff = await api('/mobile/config?install_id=old-build-off', { token: off.body.token });
    assert.equal(switchedOff.status, 401);
    assert.match(switchedOff.body.error, /switched off/);

    const gone = await login({ install_id: 'old-build-gone' });
    query(`db.prepare("DELETE FROM devices WHERE install_id = 'old-build-gone'").run(); return 1;`);
    const revoked = await api('/mobile/config?install_id=old-build-gone', { token: gone.body.token });
    assert.equal(revoked.status, 401);
    assert.match(revoked.body.error, /no longer registered/);

    // And a working install is a working install, whichever build asks.
    const fine = await login({ install_id: 'old-build-fine' });
    const config = await api('/mobile/config?install_id=old-build-fine', { token: fine.body.token });
    assert.equal(config.status, 200, JSON.stringify(config.body));
  });

  test('a disabled login signs the phone out, not just refuses it', async () => {
    const { body } = await login({ install_id: 'disabled-login' });
    query(`db.prepare("UPDATE users SET status = 'disabled' WHERE id = 10").run(); return 1;`);
    try {
      const res = await api('/mobile/config?install_id=disabled-login', { token: body.token });
      assert.equal(res.status, 401, 'every build of the app signs out on a 401, and only some on a 403');
      assert.match(res.body.error, /disabled/);
    } finally {
      query(`db.prepare("UPDATE users SET status = 'active' WHERE id = 10").run(); return 1;`);
    }
  });

  test('a revoked install is told to enrol, not sent round a sign-in loop', async () => {
    // The session token is still valid -- it is a signed JWT -- so a 401 here
    // would send the app to a sign-in screen that succeeds and lands it back
    // in the same state.
    const { body } = await login({ install_id: 'iphone-2' });
    query(`db.prepare("DELETE FROM devices WHERE install_id = 'iphone-2'").run(); return 1;`);
    const res = await api('/mobile/config?install_id=iphone-2', { token: body.token, headers: CURRENT_APP });
    assert.equal(res.status, 410);

    const back = await api('/mobile/enroll', {
      method: 'POST',
      token: body.token,
      body: { install_id: 'iphone-2', label: 'Dana again', platform: 'ios' },
    });
    assert.equal(back.status, 201, JSON.stringify(back.body));
    assert.ok(back.body.data.sip.username);
  });

  test('an app cannot claim an installation that is not its own', async () => {
    // Only reachable by guessing another install's identifier. The answer is
    // a refusal rather than a re-assignment.
    const other = query(`
      db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,account_kind)
                  VALUES (12,'kim@acme.com','Kim',' ','customer_user',1,1,'phone')\`).run();
      db.prepare('INSERT INTO endpoint_users (tenant_id,user_id) VALUES (1,12)').run();
      db.prepare(\`INSERT INTO devices (tenant_id,user_id,label,kind,sip_username,sip_password,install_id)
                  VALUES (1,12,'Kim phone','mobile','acme-app-kim','x','kim-install')\`).run();
      return 'kim-install';`);

    const res = await login({ install_id: other });
    assert.equal(res.status, 409);
  });

  test('installs are capped, and the least recently used is the one retired', async () => {
    // The identifier comes from the app, so a reinstall that forgets it makes
    // a new one -- repeatedly, if it keeps forgetting. Refusing would lock
    // somebody out of their own phone over installs they cannot see.
    query(`db.prepare("DELETE FROM devices WHERE kind = 'mobile' AND user_id = 10").run(); return 1;`);
    for (let i = 0; i < 8; i++) {
      const res = await login({ install_id: `burner-${i}` });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    }
    const kept = query(`return db.prepare(
      "SELECT install_id FROM devices WHERE kind = 'mobile' AND user_id = 10 ORDER BY install_id").all()
      .map((r) => r.install_id);`);
    assert.equal(kept.length, 5, `expected 5 installs, got ${kept.join(', ')}`);
    // The most recent five, not the first five.
    assert.ok(kept.includes('burner-7'), 'the newest install was retired');
    assert.ok(!kept.includes('burner-0'), 'the oldest install survived the cap');
  });

  test('an install the switch still hears from is not the one retired for not being opened', async () => {
    // A tablet answering calls from the lock screen registers all day and is
    // rarely opened. "Last used" is the later of the two.
    query(`db.prepare("DELETE FROM devices WHERE kind = 'mobile' AND user_id = 10").run(); return 1;`);
    for (let i = 0; i < 5; i++) {
      const res = await login({ install_id: `kept-${i}` });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    }
    query(`
      db.prepare(\`UPDATE devices SET created_at = datetime('now','-60 days'), app_seen_at = datetime('now','-1 day')
                  WHERE install_id LIKE 'kept-%'\`).run();
      db.prepare(\`UPDATE devices SET app_seen_at = datetime('now','-30 days'), last_seen_at = datetime('now')
                  WHERE install_id = 'kept-0'\`).run();
      return 1;`);
    const res = await login({ install_id: 'kept-new' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const kept = query(`return db.prepare(
      "SELECT install_id FROM devices WHERE kind = 'mobile' AND user_id = 10").all().map((r) => r.install_id);`);
    assert.equal(kept.length, 5);
    assert.ok(kept.includes('kept-0'), 'the install still registering was retired');
    assert.ok(kept.includes('kept-new'));
  });

  test('the app\'s Do Not Disturb silences that phone alone, and the line\'s own is said on the phone', async () => {
    // Dana's line has a desk phone. Her app rings with it, and its Do Not
    // Disturb is the phone's own: it does not touch the line, so the desk
    // phone goes on ringing.
    const first = await login({ install_id: 'dnd-1', label: 'Dana phone', platform: 'android' });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.config.settings.dnd, false, 'a new install rings');
    assert.equal('call_controller' in first.body.config.settings, false, 'the controller switch is gone');

    const on = await api('/mobile/settings', {
      method: 'PATCH',
      token: first.body.token,
      body: { install_id: 'dnd-1', dnd: true },
    });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.equal(on.body.data.dnd, true);
    const rows = query(`return {
      app: db.prepare("SELECT dnd FROM devices WHERE install_id = 'dnd-1'").get().dnd,
      line: db.prepare('SELECT dnd FROM extensions WHERE id = 1').get().dnd,
    };`);
    assert.deepEqual(rows, { app: 1, line: 0 }, 'the phone, not the line');

    // A second install is its own phone, with its own switch.
    const other = await login({ install_id: 'dnd-2', label: 'Dana tablet', platform: 'android' });
    assert.equal(other.body.config.settings.dnd, false);

    // The line's own Do Not Disturb -- the Extensions page's -- sends every
    // call to voicemail, desk phone included, and the app's switch cannot
    // reach it. Said on the phone, so it does not look like a broken app.
    query(`db.prepare('UPDATE extensions SET dnd = 1 WHERE id = 1').run(); return 1;`);
    try {
      const config = await api('/mobile/config?install_id=dnd-2', { token: other.body.token });
      assert.match(
        config.body.data.warnings.find((w) => /Do not disturb is on for your whole line/.test(w)) ?? '',
        /whole line \(1001\), so every call goes straight to voicemail.*Turn off the moon in this app to clear it/s,
        JSON.stringify(config.body.data.warnings),
      );
      // The moon reads as on while the line's is -- this phone is not ringing
      // either way -- and turning it off clears the line's too: a phone
      // account has no way into the portal to clear it there.
      assert.equal(config.body.data.settings.dnd, true);
      const off = await api('/mobile/settings', {
        method: 'PATCH',
        token: other.body.token,
        body: { install_id: 'dnd-2', dnd: false },
      });
      assert.equal(off.status, 200, JSON.stringify(off.body));
      assert.equal(off.body.data.dnd, false);
      assert.equal(query(`return db.prepare('SELECT dnd FROM extensions WHERE id = 1').get().dnd;`), 0);
      // Turning it on again is this phone's alone.
      await api('/mobile/settings', { method: 'PATCH', token: other.body.token, body: { install_id: 'dnd-2', dnd: true } });
      assert.equal(query(`return db.prepare('SELECT dnd FROM extensions WHERE id = 1').get().dnd;`), 0);
    } finally {
      query(`db.prepare('UPDATE extensions SET dnd = 0 WHERE id = 1').run(); return 1;`);
    }
    // An older app names no install: its switch reaches every install this
    // login has on the line, rather than whichever was opened last.
    const older = await api('/mobile/settings', { method: 'PATCH', token: first.body.token, body: { dnd: false } });
    assert.equal(older.status, 200, JSON.stringify(older.body));
    assert.deepEqual(
      query(`return db.prepare("SELECT install_id, dnd FROM devices WHERE install_id IN ('dnd-1','dnd-2') ORDER BY install_id").all();`),
      [{ install_id: 'dnd-1', dnd: 0 }, { install_id: 'dnd-2', dnd: 0 }],
    );
  });

  test('an install whose login was removed is taken up by the login that signs in on it, and can hand its token over', async () => {
    // The login an install signed in as is deleted, or moved to the staff
    // table at an upgrade: devices.user_id goes empty and the token goes with
    // the login. Signing in again on that handset used to adopt the install
    // without binding it, and every request after that was refused as "no
    // longer registered" -- the token was never saved, and nothing could wake
    // the phone.
    const before = await login({ install_id: 'orphan-1', label: 'Dana phone', platform: 'android' });
    assert.equal(before.status, 200, JSON.stringify(before.body));
    query(`db.prepare("UPDATE devices SET user_id = NULL WHERE install_id = 'orphan-1'").run(); return 1;`);

    const back = await login({ install_id: 'orphan-1', platform: 'android' });
    assert.equal(back.status, 200, JSON.stringify(back.body));
    const held = query(`return db.prepare("SELECT user_id FROM devices WHERE install_id = 'orphan-1'").get();`);
    assert.equal(held.user_id, 10, 'the install is bound to the login that signed in on it');
    const config = await api('/mobile/config?install_id=orphan-1', { token: back.body.token });
    assert.equal(config.status, 200, JSON.stringify(config.body));
    const saved = await api('/mobile/push-token', {
      method: 'POST',
      token: back.body.token,
      body: { token: 'fcm-token-orphan-1-cccccccc', platform: 'android', install_id: 'orphan-1', voip: false },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));

    // And an app already in that state -- signed in, unbound -- recovers on
    // its next request rather than waiting to be signed in again.
    query(`db.prepare("UPDATE devices SET user_id = NULL WHERE install_id = 'orphan-1'").run(); return 1;`);
    const healed = await api('/mobile/config?install_id=orphan-1', { token: back.body.token });
    assert.equal(healed.status, 200, JSON.stringify(healed.body));
    const rebound = query(`return db.prepare("SELECT user_id FROM devices WHERE install_id = 'orphan-1'").get();`);
    assert.equal(rebound.user_id, 10);

    // Another person's install is still not theirs to take.
    query(`
      db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,account_kind)
                  VALUES (93,'lee@acme.com','Lee',' ','customer_user',1,1,'phone')\`).run();
      db.prepare("UPDATE devices SET user_id = 93 WHERE install_id = 'orphan-1'").run();
      return 1;`);
    const theirs = await api('/mobile/config?install_id=orphan-1', { token: back.body.token, headers: CURRENT_APP });
    assert.equal(theirs.status, 410);
    // A build that does not say its version is signed out instead: it would
    // otherwise go on registering with a credential that is now Lee's.
    const old = await api('/mobile/config?install_id=orphan-1', { token: back.body.token });
    assert.equal(old.status, 401);
  });
});

describe('waking an app before the call is dialled at it', () => {
  let dir2;
  let db2;

  /** Renders the dialplan for the seeded account, under a given environment. */
  const dialplan = (env = {}) => {
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { renderDialplan } = await import('./src/services/asterisk.js');
         process.stdout.write('@@' + JSON.stringify(renderDialplan(1)));`,
      ],
      {
        cwd: ROOT,
        env: { ...process.env, DB_PATH: db2, SIP_REGISTRAR_HOST: 'pbx.example.com', ...env },
        stdio: 'pipe',
        encoding: 'utf8',
      },
    );
    return JSON.parse(out.slice(out.indexOf('@@') + 2));
  };

  /** Runs one statement against the seeded database. */
  const sql = (statement) =>
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db } = await import('./src/db/index.js'); db.prepare(${JSON.stringify(statement)}).run();`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: db2 }, stdio: 'pipe' },
    );

  before(() => {
    dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'mobwake-'));
    db2 = path.join(dir2, 'test.db');
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain)
                     VALUES (1,1,'Acme','acme','acme.example.com')\`).run();
         db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,account_kind)
                     VALUES (10,'dana@acme.com','Dana',' ','customer_user',1,1,'phone')\`).run();
         db.prepare(\`INSERT INTO extensions (id,tenant_id,user_id,number,display_name)
                     VALUES (1,1,10,'1001','Dana')\`).run();
         db.prepare(\`INSERT INTO extensions (id,tenant_id,number,display_name)
                     VALUES (2,1,'1002','Reception')\`).run();
         // A desk phone that has registered, so it is one the line can ring.
         db.prepare(\`INSERT INTO devices (id,tenant_id,user_id,extension_id,label,kind,
                                          sip_username,sip_password,transport,codecs,last_seen_at)
                     VALUES (1,1,10,1,'desk','desk_phone','acme-1001','x','transport-udp','ulaw',
                             datetime('now'))\`).run();
         // The app on the same line, with its push token. It rings with the
         // desk phone unless its own Do Not Disturb is on -- see the last test
         // in this block.
         db.prepare(\`INSERT INTO devices (id,tenant_id,user_id,extension_id,label,kind,
                                          sip_username,sip_password,transport,codecs,install_id)
                     VALUES (2,1,10,1,'app','mobile','acme-app-one','x','transport-udp','opus','i-1')\`).run();
         db.prepare(\`INSERT INTO push_tokens (tenant_id,user_id,device_id,platform,token,token_hash,status)
                     VALUES (1,10,2,'android','tok-one','hash-one','active')\`).run();
         // A line with no app on it at all, to check it is left alone.
         db.prepare(\`INSERT INTO devices (id,tenant_id,extension_id,label,kind,
                                          sip_username,sip_password,transport,codecs)
                     VALUES (3,1,2,'lobby','desk_phone','acme-1002','x','transport-udp','ulaw')\`).run();`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: db2 }, stdio: 'pipe' },
    );
  });

  after(() => fs.rmSync(dir2, { recursive: true, force: true }));

  test('the line with an app on it is woken before it is dialled', () => {
    const dp = dialplan({ PUSH_PROVIDER: 'simulated' });
    const line = dp.slice(dp.indexOf('exten => 1001,1,'));
    const wake = line.indexOf('Gosub(mobwake-1,${EXTEN},1)');
    const dial = line.indexOf('Dial(');
    assert.ok(wake > -1, 'the app is never woken');
    // Order is the whole of it. Dialling an endpoint with no contact fails at
    // once, so waking after the Dial would achieve nothing at all.
    assert.ok(wake < dial, 'the call is dialled before the app is woken');
  });

  test('the wait ends the moment the app registers', () => {
    // Not a fixed sleep. A warm app costs a fraction of a second; the full
    // timeout is only spent when nothing is coming.
    const dp = dialplan({ PUSH_PROVIDER: 'simulated' });
    const ctx = dp.slice(dp.indexOf('[mobwake-1]'));
    assert.match(ctx, /DEVICE_STATE\(PJSIP\/acme-app-one\)/);
    // The check leaves the loop rather than falling through it: the endpoint
    // being anything but UNAVAILABLE jumps past the Wait, and the label it
    // jumps to reaches Return without another tick.
    const [, label] = /DEVICE_STATE\(PJSIP\/acme-app-one\)}"!="UNAVAILABLE"\]\?(\w+)/.exec(ctx) ?? [];
    assert.ok(label, 'the wait does not watch the endpoint at all');
    // Walked as the switch would: from the label to the first jump out of it.
    const lines = ctx.slice(ctx.indexOf(`(${label}),`)).split('\n');
    const path = [];
    for (const l of lines) {
      path.push(l);
      if (/Goto\(|Return\(\)/.test(l)) break;
    }
    assert.match(path.at(-1), /Goto\(ready\)|Return\(\)/);
    assert.ok(!path.some((l) => /Wait\(/.test(l)), 'a registered app is still made to wait');
  });

  /**
   * The wait is long enough now that silence would be a fault in itself: the
   * app holds no foreground service, so every call to it pays a cold start and
   * MOBILE_WAKE_SECONDS was raised to match. A caller hearing nothing for eight
   * seconds hangs up before the phone has finished waking.
   */
  test('the caller hears ringback while the app is woken, not silence', () => {
    // A line that is nothing but the app waits for it -- there is nothing
    // else to ring -- so the wait is what the caller hears. The desk phone is
    // taken out of service here to make it one.
    sql("UPDATE devices SET status = 'disabled' WHERE id = 1");
    try {
      const dp = dialplan({ PUSH_PROVIDER: 'simulated' });
      const ctx = dp.slice(dp.indexOf('[mobwake-1]'));
      const ring = ctx.indexOf('Ringing()');
      const poll = ctx.indexOf('(poll)');
      assert.ok(ring !== -1, 'nothing tells the caller the phone is being woken');
      assert.ok(ring < poll, 'ringback starts after the wait it is meant to cover');
    } finally {
      sql("UPDATE devices SET status = 'active' WHERE id = 1");
    }
  });

  test('beside a desk phone the call does not wait for the app: the desk phone rings at once, the app joins when it wakes', () => {
    const dp = dialplan({ PUSH_PROVIDER: 'simulated' });
    // The line's wake raises the push and returns without waiting.
    const ctx = dp.slice(dp.indexOf('[mobwake-1]'));
    const entry = ctx.slice(ctx.indexOf('exten => 1001,1,'), ctx.indexOf('\nexten => ', ctx.indexOf('exten => 1001,1,') + 1));
    assert.match(entry, /UserEvent\(PushWake,PTenant: 1,PExtId: 1,PExten: 1001/);
    assert.doesNotMatch(entry, /\(poll\)|Ringing\(\)/, 'the caller is not held for the app');
    // One Dial: the desk phone directly, the app through its own leg.
    const dial = dp.split('\n').find((l) => l.includes('Dial(PJSIP/acme-1001'));
    assert.match(dial, /Dial\(PJSIP\/acme-1001&Local\/2@mobleg-1,/);
    // The leg waits for the app to register, then rings it; a wait that runs
    // out says so and ends the leg, and the desk phone is still ringing.
    const leg = dp.slice(dp.indexOf('[mobleg-1]'));
    assert.ok(dp.includes('[mobleg-1]'), 'the app has a leg of its own');
    assert.match(leg, /exten => 2,1,NoOp\(1001: ringing acme-app-one once it has registered\)/);
    assert.match(leg, /n\(poll\),GotoIf\(\$\["\$\{DEVICE_STATE\(PJSIP\/acme-app-one\)\}"!="UNAVAILABLE"\]\?up\)/);
    assert.match(leg, /n\(gaveup\),UserEvent\(PushWakeMissed,PTenant: 1,PExtId: 1,PExten: 1001\)\n same => n,Hangup\(\)/);
    assert.match(leg, /n\(up\),Dial\(PJSIP\/acme-app-one,,b\(qospre-1\^s\^1\)\)/);
  });

  test('the event carries what the handset needs to show a caller', () => {
    const dp = dialplan({ PUSH_PROVIDER: 'simulated' });
    const ctx = dp.slice(dp.indexOf('[mobwake-1]'));
    assert.match(ctx, /UserEvent\(PushWake,/);
    // The extension id, not just the number: unique across the platform, so
    // the handler needs no second lookup to know whose line this is.
    assert.match(ctx, /PExtId: 1/);
    assert.match(ctx, /PCaller: \$\{CALLERID\(num\)\}/);
  });

  test('every generated priority carries an application', () => {
    // A bare `same => n(label)` is not a priority Asterisk will load. It
    // rejects the whole extension, and a rejected extension is a line nobody
    // can call -- so this is worth checking on the generated file rather than
    // by eye.
    const dp = dialplan({ PUSH_PROVIDER: 'simulated' });
    const empty = dp.split('\n').filter((l) => /^\s*same => n(\([^)]*\))?\s*$/.test(l));
    assert.deepEqual(empty, []);
  });

  test('a line with no app is not made to wait', () => {
    const dp = dialplan({ PUSH_PROVIDER: 'simulated' });
    const line = dp.slice(dp.indexOf('exten => 1002,1,'), dp.indexOf('; ----', dp.indexOf('exten => 1002,1,')));
    assert.ok(!line.includes('mobwake'), 'a line with no app was sent through the wake');
  });

  test('a stale generated file cannot make a line uncallable', () => {
    // A Gosub into an extension that does not exist fails the call. Without
    // the catch-all, an account that removed its last app between one sync
    // and the next would turn "nobody has the app" into "nobody can be
    // called".
    const dp = dialplan({ PUSH_PROVIDER: 'simulated' });
    const ctx = dp.slice(dp.indexOf('[mobwake-1]'));
    assert.match(ctx, /exten => _\.,1,/);
  });

  test('with no push configured, nothing is made to wait at all', () => {
    // There would be nothing to wake the app *with*, so every call to that
    // line would spend the timeout achieving nothing.
    const dp = dialplan({
      PUSH_PROVIDER: '',
      APNS_KEY: '',
      APNS_KEY_ID: '',
      APNS_TEAM_ID: '',
      FCM_SERVICE_ACCOUNT: '',
    });
    assert.ok(!dp.includes('mobwake-1'), 'the wake was generated with nothing able to send a push');
  });

  test('the mechanism can be switched off outright', () => {
    const dp = dialplan({ PUSH_PROVIDER: 'simulated', MOBILE_WAKE_SECONDS: '0' });
    assert.ok(!dp.includes('mobwake-1'));
  });

  test('a wake nobody answered is reported back, per line, before the call goes on', () => {
    // The wait ran out. The switch says so with a second event, one per line
    // whose app never registered, so the portal can stamp the install and
    // the Settings screen can tell the person their phone slept through a
    // call -- the app itself never ran, so nothing on the phone could. On a
    // line that is nothing but the app; beside a desk phone the app's own leg
    // says it (see the test above).
    sql("UPDATE devices SET status = 'disabled' WHERE id = 1");
    let dp;
    try {
      dp = dialplan({ PUSH_PROVIDER: 'simulated' });
    } finally {
      sql("UPDATE devices SET status = 'active' WHERE id = 1");
    }
    const ctx = dp.slice(dp.indexOf('[mobwake-1]'));
    const entry = ctx.slice(ctx.indexOf('exten => 1001,1,'), ctx.indexOf('\nexten => ', ctx.indexOf('exten => 1001,1,') + 1));
    assert.match(entry, /GotoIf\(\$\[\$\{PWTRY\} >= \d+\]\?gaveup\)/);
    assert.match(entry, /n\(gaveup\),NoOp/);
    // Only for an app that is still unavailable: a line that registered late
    // is not a missed wake.
    assert.match(entry, /DEVICE_STATE\(PJSIP\/acme-app-one\)\}"!="UNAVAILABLE"\]\?woke0\)\n same => n,UserEvent\(PushWakeMissed,PTenant: 1,PExtId: 1,PExten: 1001\)/);
    // And the call goes on to the Dial either way.
    assert.match(entry, /n\(ready\),StopPlaytones\(\)\n same => n,Return\(\)/);
  });

  test('the app rings with the desk phone, and on Do Not Disturb it is neither dialled nor woken', () => {
    // Both at once, by default: the desk phone and the app are one person.
    let dp = dialplan({ PUSH_PROVIDER: 'simulated' });
    let dial = dp.split('\n').find((l) => l.includes('Dial(PJSIP/acme-1001'));
    assert.ok(dial, 'the desk phone is dialled');
    assert.match(dial, /PJSIP\/acme-1001&Local\/2@mobleg-1/, 'and the app with it, through its own leg');
    assert.ok(dp.includes('mobwake'), 'the app is woken first');

    // The app's Do Not Disturb: not in the Dial, and not in the wake either --
    // holding the caller for a handset that was asked to stay quiet is the
    // full window spent on nothing, and a phone lit up in a pocket for a call
    // the desk is already taking.
    sql('UPDATE devices SET dnd = 1 WHERE id = 2');
    try {
      dp = dialplan({ PUSH_PROVIDER: 'simulated' });
      dial = dp.split('\n').find((l) => l.includes('Dial(PJSIP/acme-1001'));
      assert.ok(dial, 'the desk phone still rings');
      assert.doesNotMatch(dial, /acme-app-one|mobleg/, 'the app is quiet');
      assert.ok(!dp.includes('mobwake'), 'a wake for an app the line does not ring');
    } finally {
      sql('UPDATE devices SET dnd = 0 WHERE id = 2');
    }
  });
});

describe('the TLS transport an app is given has to exist on the switch', () => {
  /**
   * A client handed a transport nothing is listening on does not get an error.
   * It retries into a void, and nothing appears in Asterisk's log because the
   * packets never reach a port anybody is bound to. So the portal reads the
   * transports on disk and says so -- and, just as importantly, keeps quiet
   * when it cannot tell.
   */
  let etc;

  const check = (dir) => {
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { switchHasTls } = await import('./src/lib/sip.js');
         process.stdout.write('@@' + JSON.stringify(switchHasTls()));`,
      ],
      { cwd: ROOT, env: { ...process.env, ASTERISK_ETC: dir }, stdio: 'pipe', encoding: 'utf8' },
    );
    return JSON.parse(out.slice(out.indexOf('@@') + 2));
  };

  before(() => {
    etc = fs.mkdtempSync(path.join(os.tmpdir(), 'ast-etc-'));
    fs.mkdirSync(path.join(etc, 'pjsip.d'));
  });

  after(() => fs.rmSync(etc, { recursive: true, force: true }));

  test('the transports file this project ships counts as configured', () => {
    fs.copyFileSync(
      path.join(ROOT, '..', 'deploy', 'asterisk', 'pjsip-transports.conf'),
      path.join(etc, 'pjsip.d', '00-transports.conf'),
    );
    assert.equal(check(etc), true);
  });

  test('a commented-out transport does not count', () => {
    // The shipped file has a live [transport-tls] and a commented
    // [transport-tcp] beside it, so a naive search would find either -- and
    // reporting a transport that is switched off is worse than finding none.
    fs.writeFileSync(
      path.join(etc, 'pjsip.d', '00-transports.conf'),
      '[transport-tls]\ntype = transport\n;protocol = tls\nbind = 0.0.0.0:5061\n',
    );
    assert.equal(check(etc), false);
  });

  test('a directory that cannot be read is unknown, not a missing transport', () => {
    // A split deployment, a container, a laptop. Reporting "no TLS transport"
    // on a machine that is simply not the switch is a warning that fires on
    // every boot, and a warning nobody believes is worse than none.
    assert.equal(check(path.join(etc, 'does-not-exist')), null);
  });
});
