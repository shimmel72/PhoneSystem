import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { startServer } from './helpers/server.js';
import { hashBackupCode, newSecret, totp } from '../src/lib/totp.js';

/**
 * A password is not enough to get into a login that has a second step, and
 * neither is a mailbox.
 *
 * Both halves matter equally. The first is every way that was open round the
 * second step. The second is everybody who must still get in with what they
 * have: closing a door on a phone system's only administrator is a fault too.
 *
 * Ids repeat between the two tables on purpose: staff 1 and user 1 are two
 * people.
 */

const ROOT = path.join(import.meta.dirname, '..');
const PASSWORD = 'a-long-password-1234';
const NEXT = 'gravel-oboe-lantern-1';
const SPARE = 'ABCDE-FGHJK';
const NUMBER = '+14155550123';
const secret = newSecret();

const DOORS = [
  { door: '/auth/login', table: 'staff', portal: true },
  { door: '/auth/login', table: 'users', portal: true },
  { door: '/auth/app/login', table: 'users', portal: false },
  { door: '/auth/mobile/login', table: 'users', portal: false },
];

let dir;
let db;
let encrypt;
let setupToken;
let resetToken;
let signToken;
const next = { staff: 0, users: 0 };

/** A login nobody else in this file uses, with the second step it is asked to have. */
function login({ table, portal = true }, { app = false, sms = false, spare = false, fresh = false } = {}) {
  const id = (next[table] += 1);
  const email = `${table}${id}@example.test`;
  const factor = [
    app ? encrypt(secret) : '', app ? 1 : 0, sms ? NUMBER : '', sms ? 1 : 0,
    spare ? JSON.stringify([hashBackupCode(SPARE)]) : '',
  ];
  const hash = fresh ? bcrypt.hashSync('nobody-has-been-told-this', 4) : HASH;
  if (table === 'staff') {
    db.prepare(`INSERT INTO staff (id, name, email, password_hash, role, mfa_secret, mfa_enabled, mfa_sms_number, mfa_sms_enabled, mfa_backup_codes)
                VALUES (?, 'S', ?, ?, 'super_admin', ?, ?, ?, ?, ?)`).run(id, email, hash, ...factor);
  } else {
    db.prepare(`INSERT INTO users (id, tenant_id, reseller_id, name, email, password_hash, role, account_kind, mfa_secret, mfa_enabled, mfa_sms_number, mfa_sms_enabled, mfa_backup_codes)
                VALUES (?, 1, 1, 'U', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, email, hash, portal ? 'customer_admin' : 'customer_user', portal ? 'portal' : 'phone', ...factor);
    db.prepare("INSERT INTO extensions (tenant_id, user_id, number, display_name) VALUES (1, ?, ?, 'X')").run(id, String(1000 + id));
  }
  return { id, table, email, kind: table === 'staff' ? 'staff' : 'user' };
}
const HASH = bcrypt.hashSync(PASSWORD, 4);
const row = (who) => db.prepare(`SELECT * FROM ${who.table} WHERE id = ?`).get(who.id);

/** A server on the shared database, with the few things a test does to it. */
async function serve(env = {}) {
  const out = [];
  const server = await startServer({
    cwd: ROOT,
    env: {
      ...process.env, DEMO_MODE: 'false', SKIP_WEB_BUILD: '1', AUDIT_LOG_FILE: 'off',
      SMS_PROVIDER: 'simulated', MFA_SMS_RESEND_SECONDS: '0', MFA_SMS_DAILY_LIMIT: '500', MFA_SMS_RATE_LIMIT: '500',
      LOGIN_ACCOUNT_RATE_LIMIT: '500', AUTH_RATE_LIMIT: '900', ...env,
    },
    onOutput: (b) => out.push(...String(b).split('\n')),
  });
  const api = async (p, { token, body, method = body ? 'POST' : 'GET' } = {}) => {
    const res = await fetch(`${server.base}${p}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const post = (p, token, body = {}) => api(p, { token, body });
  return {
    stop: () => server.stop(),
    api,
    post,
    signIn: async (door, who, more = {}) => (await post(door, '', { email: who.email, password: PASSWORD, ...more })).body,
    signedIn: async (token) => Boolean(token) && (await api('/auth/sessions', { token })).status === 200,
    /** Asks for a code by text, and reads it off the pretend carrier. */
    texted: async (p, token, body) => {
      out.length = 0;
      const sent = await post(p, token, body);
      assert.equal(sent.status, 200, JSON.stringify(sent.body));
      for (let i = 0; i < 60; i += 1) {
        const code = out.find((l) => /verification code/.test(l))?.match(/\b(\d{6})\b/)?.[1];
        if (code) return code;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error('no code was texted');
    },
  };
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-ways-'));
  process.env.DB_PATH = path.join(dir, 'p.db');
  process.env.JWT_SECRET = 'a'.repeat(48);
  delete process.env.MFA_REQUIRED;
  const mod = await import('../src/db/index.js');
  ({ encrypt } = await import('../src/lib/secrets.js'));
  ({ setupToken, resetToken } = await import('../src/lib/setup-token.js'));
  ({ signToken } = await import('../src/middleware/auth.js'));
  mod.migrate();
  db = mod.db;
  db.exec(`INSERT INTO resellers (id, name, slug) VALUES (1, 'R', 'r');
    INSERT INTO tenants (id, reseller_id, name, slug, sip_domain) VALUES (1, 1, 'Acme', 'acme', 'acme.example.com')`);
});
after(() => {
  db?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

for (const required of ['true', 'false']) {
  describe(`what is not enough, with MFA_REQUIRED=${required}`, () => {
    let s;
    before(async () => { s = await serve({ MFA_REQUIRED: required }); });
    after(() => s?.stop());

    for (const at of DOORS) {
      for (const has of ['app', 'sms']) {
        const make = () => login(at, { [has]: true, spare: true });
        test(`${at.table} at ${at.door} with ${has === 'app' ? 'an app' : 'a texted code'}`, async () => {
          // Changing the password, which answered with a signed-in session.
          let who = make();
          let half = await s.signIn(at.door, who);
          assert.equal(half.mfa, 'required', JSON.stringify(half));
          assert.deepEqual(half.mfa_methods, [has === 'app' ? 'totp' : 'sms']);
          assert.equal(await s.signedIn(half.token), false);
          const changed = await s.post('/auth/change-password', half.token, { current_password: PASSWORD, new_password: NEXT });
          assert.equal(changed.status, 401);
          assert.equal(changed.body.token, undefined);
          assert.ok(bcrypt.compareSync(PASSWORD, row(who).password_hash), 'and the password is as it was');

          // An authenticator of one's own, in place of the real second step.
          const mine = newSecret();
          assert.equal((await s.post('/auth/mfa/enable', half.token, { secret: mine, code: totp(mine) })).status, 401);
          // And a phone of one's own.
          assert.equal((await s.post('/auth/mfa/sms/start', half.token, { number: '4155550177' })).status, 401);
          assert.equal((await s.post('/auth/mfa/sms/confirm', half.token, { code: '123456' })).status, 401);
          assert.equal(await s.signedIn(half.token), false);
          const after = row(who);
          assert.equal(after.mfa_enabled, has === 'app' ? 1 : 0);
          assert.equal(after.mfa_sms_number, has === 'sms' ? NUMBER : '');

          // A welcome link sent again: the password is set, and that is all.
          who = make();
          const set = await s.post('/auth/set-password', '', { token: setupToken(who.kind, who.id), password: NEXT });
          assert.equal(set.status, 200, JSON.stringify(set.body));
          assert.deepEqual(set.body.data, { token: null, signin: true, email: who.email, portal: at.portal });
          half = (await s.post(at.door, '', { email: who.email, password: NEXT })).body;
          assert.equal(half.mfa, 'required');
          assert.equal(await s.signedIn(half.token), false);
        });
      }
    }

    test('nor a phone of one’s own, started before the real second step was there', async () => {
      const who = login(DOORS[1]);
      const half = (await s.signIn('/auth/login', who)).token;
      if (required === 'false') return assert.equal(await s.signedIn(half), true, 'a password is all this login has');
      const code = await s.texted('/auth/mfa/sms/start', half, { number: '4155550177' });
      db.prepare('UPDATE users SET mfa_enabled = 1, mfa_secret = ? WHERE id = ?').run(encrypt(secret), who.id);
      assert.equal((await s.post('/auth/mfa/sms/confirm', half, { code })).status, 401);
      assert.equal(row(who).mfa_sms_enabled, 0);
    });
  });
}

describe('everybody still gets in with what they have', () => {
  let s;
  before(async () => { s = await serve(); });
  after(() => s?.stop());

  /** Sets up an app from a half-signed-in token, as the pages and the apps do. */
  const setUpApp = async (token) => {
    const setup = await s.post('/auth/mfa/setup', token);
    assert.equal(setup.status, 200, JSON.stringify(setup.body));
    const on = await s.post('/auth/mfa/enable', token, { secret: setup.body.secret, code: totp(setup.body.secret) });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.equal(on.body.backup_codes.length, 10);
    return setup.body.secret;
  };

  for (const at of DOORS.filter((d) => d.door !== '/auth/mobile/login')) {
    const where = `${at.table} at ${at.door}`;
    test(`${where}: the app, or the last backup code`, async () => {
      for (const code of [totp(secret), SPARE]) {
        const { token } = await s.signIn(at.door, login(at, { app: true, spare: true }));
        const verified = await s.post('/auth/mfa/verify', token, { code });
        assert.equal(verified.status, 200, JSON.stringify(verified.body));
        assert.equal(verified.body.mfa, undefined);
        assert.equal(await s.signedIn(token), true);
      }
    });

    test(`${where}: a mistyped code, then the right one`, async () => {
      const { token } = await s.signIn(at.door, login(at, { app: true }));
      const wrong = await s.post('/auth/mfa/verify', token, { code: '000000' });
      // What the page does with 'kept' is in session-end-web.test.js.
      assert.deepEqual([wrong.status, wrong.body.session], [401, 'kept'], JSON.stringify(wrong.body));
      assert.equal(await s.signedIn(token), false);
      assert.equal((await s.post('/auth/mfa/verify', token, { code: totp(secret) })).status, 200);
      assert.equal(await s.signedIn(token), true);
    });

    test(`${where}: nothing yet, and told to set one up`, async () => {
      const half = await s.signIn(at.door, login(at));
      assert.equal(half.mfa, 'enrol');
      await setUpApp(half.token);
      assert.equal(await s.signedIn(half.token), true);
    });

    test(`${where}: a texted code and no app`, async () => {
      for (const how of ['text', 'backup']) {
        const who = login(at, { sms: true, spare: true });
        const { token } = await s.signIn(at.door, who);
        const code = how === 'text' ? await s.texted('/auth/mfa/sms/send', token) : SPARE;
        const verified = await s.post('/auth/mfa/verify', token, { code, remember: true });
        assert.equal(verified.status, 200, JSON.stringify(verified.body));
        if (!at.portal) {
          // The phone apps ask for one second step of either kind.
          assert.equal(verified.body.mfa, undefined);
          assert.equal(await s.signedIn(token), true);
          continue;
        }
        assert.equal(verified.body.mfa, 'enrol', 'a texted code satisfied a requirement it must not');
        assert.match(verified.body.mfa_reason, /authenticator app/);
        assert.equal(verified.body.device_token, undefined, 'a sign-in that is not finished was remembered');
        assert.equal(await s.signedIn(token), false);
        await setUpApp(token);
        assert.equal(await s.signedIn(token), true);
        assert.equal(row(who).mfa_sms_number, NUMBER, 'the number is kept beside the app');
      }
    });
  }

  test('the mobile app, whichever second step it has', async () => {
    const at = DOORS[3];
    for (const factor of [{ app: true }, { sms: true }, { sms: true, spare: true }, {}]) {
      const who = login(at, factor);
      const install_id = `phone-${who.id}`;
      const half = await s.signIn(at.door, who, { install_id });
      assert.equal(half.config, null);
      let code = factor.app ? totp(secret) : SPARE;
      if (half.mfa === 'enrol') code = totp(await setUpApp(half.token));
      else if (factor.sms && !factor.spare) code = await s.texted('/auth/mfa/sms/send', half.token);
      const done = await s.post('/auth/mobile/verify', half.token, { code, install_id });
      assert.equal(done.status, 200, `${JSON.stringify(factor)}: ${JSON.stringify(done.body)}`);
      assert.ok(done.body.config?.sip?.password);
      assert.equal((await s.api(`/mobile/config?install_id=${install_id}`, { token: half.token })).status, 200);
    }
  });

  test('a phone account whose app adds a number instead of an authenticator', async () => {
    const { token } = await s.signIn('/auth/app/login', login(DOORS[2]));
    const code = await s.texted('/auth/mfa/sms/start', token, { number: '4155550177' });
    const added = await s.post('/auth/mfa/sms/confirm', token, { code });
    assert.equal(added.status, 200);
    assert.equal(added.body.mfa, undefined);
    assert.equal(await s.signedIn(token), true);
  });

  test('a remembered computer is not asked again', async () => {
    for (const at of DOORS.slice(0, 2)) {
      const who = login(at, { app: true });
      const { token } = await s.signIn(at.door, who);
      const { device_token } = (await s.post('/auth/mfa/verify', token, { code: totp(secret), remember: true })).body;
      assert.ok(device_token);
      const again = await s.signIn(at.door, who, { device_token });
      assert.equal(again.mfa, undefined);
      assert.equal(await s.signedIn(again.token), true);
    }
  });

  test('a first sign-in from a welcome link, an invited administrator included', async () => {
    for (const at of DOORS) {
      const who = login(at, { fresh: true });
      const set = await s.post('/auth/set-password', '', { token: setupToken(who.kind, who.id), password: NEXT });
      assert.deepEqual(set.body.data, { token: null, signin: true, email: who.email, portal: at.portal });
      const half = await s.signIn(at.door, who, { password: NEXT });
      assert.equal(half.mfa, 'enrol');
      await setUpApp(half.token);
      assert.equal(await s.signedIn(half.token), true);
    }
  });

  test('a forgotten password', async () => {
    for (const at of DOORS.slice(0, 3)) {
      const who = login(at, { app: true, fresh: true });
      const set = await s.post('/auth/set-password', '', { token: resetToken(who.kind, who.id), password: NEXT });
      assert.equal(set.body.data.signin, true);
      const { token } = await s.signIn(at.door, who, { password: NEXT });
      assert.equal((await s.post('/auth/mfa/verify', token, { code: totp(secret) })).status, 200);
      assert.equal(await s.signedIn(token), true);
    }
  });

  test('somebody signed in changes their password, and stays signed in', async () => {
    for (const at of DOORS.slice(0, 3)) {
      const { token } = await s.signIn(at.door, login(at, { app: true }));
      await s.post('/auth/mfa/verify', token, { code: totp(secret) });
      const changed = await s.post('/auth/change-password', token, { current_password: PASSWORD, new_password: NEXT });
      assert.equal(changed.status, 200, JSON.stringify(changed.body));
      assert.equal(await s.signedIn(changed.body.token), true);
      assert.equal(await s.signedIn(token), false);
    }
  });

  test('a signed-in session does not swap the app, and may add a number', async () => {
    const who = login(DOORS[1], { app: true });
    const { token } = await s.signIn('/auth/login', who);
    await s.post('/auth/mfa/verify', token, { code: totp(secret) });
    const mine = newSecret();
    assert.equal((await s.post('/auth/mfa/enable', token, { secret: mine, code: totp(mine) })).status, 409);
    const code = await s.texted('/auth/mfa/sms/start', token, { number: '4155550177' });
    const added = await s.post('/auth/mfa/sms/confirm', token, { code });
    assert.equal(added.status, 200);
    assert.equal(added.body.mfa, undefined);
    assert.equal(await s.signedIn(token), true);
  });

  test('the staff list says nothing of anybody’s second step that could be used', async () => {
    const { token } = await s.signIn('/auth/login', login(DOORS[0], { app: true, spare: true }));
    await s.post('/auth/mfa/verify', token, { code: totp(secret) });
    const made = await s.post('/staff', token, { name: 'New', email: 'new@platform.test', password: 'kettle-marble-quilt-9', role: 'super_admin' });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    next.staff = Math.max(next.staff, made.body.data.id);
    const changed = await s.api(`/staff/${made.body.data.id}`, { token, method: 'PATCH', body: { name: 'Newer' } });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    const { data } = (await s.api('/staff', { token })).body;
    assert.ok(data.length > 1);
    for (const shown of [...data, made.body.data, changed.body.data]) {
      for (const key of ['password_hash', 'mfa_secret', 'mfa_backup_codes']) assert.ok(!(key in shown), key);
      assert.ok(shown.email);
    }
  });
});

describe('where an app is not asked for', () => {
  let s;
  before(async () => { s = await serve({ MFA_REQUIRED: 'false' }); });
  after(() => s?.stop());

  test('a texted code, or a backup code, is all of the sign-in', async () => {
    for (const at of DOORS.slice(0, 3)) {
      for (const how of ['text', 'backup']) {
        const who = login(at, { sms: true, spare: true });
        const { token } = await s.signIn(at.door, who);
        const code = how === 'text' ? await s.texted('/auth/mfa/sms/send', token) : SPARE;
        const verified = await s.post('/auth/mfa/verify', token, { code, remember: true });
        assert.equal(verified.body.mfa, undefined);
        assert.equal(await s.signedIn(token), true);
        if (at.portal) {
          const again = await s.signIn(at.door, who, { device_token: verified.body.device_token });
          assert.equal(await s.signedIn(again.token), true, 'the remembered computer');
        }
      }
    }
  });

  test('a login with no second step signs in, and its welcome link signs it in', async () => {
    for (const at of DOORS.slice(0, 3)) {
      assert.equal(await s.signedIn((await s.signIn(at.door, login(at))).token), true);
      const who = login(at, { fresh: true });
      const set = await s.post('/auth/set-password', '', { token: setupToken(who.kind, who.id), password: NEXT });
      assert.equal(await s.signedIn(set.body.data.token), true, JSON.stringify(set.body));
    }
  });
});

describe('a server that can no longer text a code', () => {
  let s;
  before(async () => { s = await serve({ MFA_SMS: 'false' }); });
  after(() => s?.stop());

  test('asks for a backup code while there is one, and only then for a new app', async () => {
    for (const at of DOORS.slice(0, 2)) {
      const who = login(at, { sms: true, spare: true });
      let half = await s.signIn(at.door, who);
      assert.equal(half.mfa, 'required');
      assert.deepEqual(half.mfa_methods, []);
      const mine = newSecret();
      const enable = () => s.post('/auth/mfa/enable', half.token, { secret: mine, code: totp(mine) });
      assert.equal((await enable()).status, 401);
      assert.equal((await s.post('/auth/mfa/verify', half.token, { code: SPARE })).body.mfa, 'enrol');
      // The page was closed there. The code is spent and there is no other,
      // and nobody else on this version can take the number off for them.
      half = await s.signIn(at.door, who);
      assert.equal(half.mfa, 'enrol');
      assert.equal((await enable()).status, 200);
      assert.equal(await s.signedIn(half.token), true);
    }
  });
});

test('a token says it is signed in only when its caller says so', () => {
  const who = login(DOORS[1]);
  signToken(row(who));
  assert.equal(db.prepare("SELECT mfa_ok FROM sessions WHERE actor = 'user' AND actor_id = ?").get(who.id).mfa_ok, 0);
});

test('the routes a half-signed-in session reaches are these, and a new one is a decision', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src/routes/auth.js'), 'utf8');
  const open = source
    .split(/^router\./m)
    .slice(1)
    .filter((r) => /^ {2}authenticate,$/m.test(r) && !/^ {2}requireMfaComplete,$/m.test(r))
    .map((r) => /'([^']+)'/.exec(r)[1]);
  assert.deepEqual(open.sort(), [
    '/logout', '/me', '/mfa/enable', '/mfa/setup', '/mfa/sms/confirm', '/mfa/sms/send', '/mfa/sms/start',
    '/mfa/verify', '/mobile/verify', '/timezone',
  ]);
});
