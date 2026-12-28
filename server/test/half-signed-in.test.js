import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { startServer } from './helpers/server.js';
import { newSecret, totp } from '../src/lib/totp.js';

/**
 * What a password alone, a mailbox alone, and a page left open are not
 * enough for. On a server with the default settings, where every login needs
 * an authenticator.
 *
 * Every id is used twice on purpose: staff 1 and user 1 are two people.
 */

const PASSWORD = 'a-long-password-1234';
const NEXT = 'gravel-oboe-lantern-1';
let dir;
let server;
let db;
let setupToken;
let encrypt;
const secret = newSecret();

const api = async (p, { method = 'GET', token, body, headers = {} } = {}) => {
  const res = await fetch(`${server.base}${p}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};
const post = (p, token, body = {}) => api(p, { method: 'POST', token, body });

/** Three of each: with an authenticator, with none yet, and with one that was taken off. */
const PEOPLE = [];
const KINDS = ['enrolled', 'none', 'reset'];

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-half-'));
  process.env.DB_PATH = path.join(dir, 'p.db');
  process.env.JWT_SECRET = 'a'.repeat(48);
  const d = await import('../src/db/index.js');
  ({ encrypt } = await import('../src/lib/secrets.js'));
  ({ setupToken } = await import('../src/lib/setup-token.js'));
  d.migrate();
  db = d.db;
  db.exec(`INSERT INTO resellers (id, name, slug) VALUES (1, 'R', 'r');
    INSERT INTO tenants (id, reseller_id, name, slug, sip_domain, phi_mode) VALUES
      (1, 1, 'Acme', 'acme', 'acme.example.com', 0), (2, 1, 'Clinic', 'clinic', 'clinic.example.com', 1)`);
  const hash = bcrypt.hashSync(PASSWORD, 4);
  const factor = { enrolled: [encrypt(secret), 1, 0], none: ['', 0, 0], reset: ['', 0, 1] };
  KINDS.forEach((kind, i) => {
    db.prepare("INSERT INTO staff (id, name, email, password_hash, role, mfa_secret, mfa_enabled, mfa_must_enrol) VALUES (?,?,?,?,'super_admin',?,?,?)")
      .run(i + 1, kind, `${kind}@platform.test`, hash, ...factor[kind]);
    PEOPLE.push({ kind, table: 'staff', id: i + 1, email: `${kind}@platform.test`, door: '/auth/login', reach: '/staff' });
    for (const [n, what, door, reach, account] of [
      [i + 1, 'admin', '/auth/login', '/users', 'portal'],
      [i + 11, 'phone', '/auth/app/login', '/auth/sessions', 'phone'],
      [i + 21, 'mobile', '/auth/mobile/login', '/mobile/config', 'phone'],
    ]) {
      const email = `${kind}.${what}@acme.test`;
      db.prepare('INSERT INTO users (id, tenant_id, reseller_id, name, email, password_hash, role, account_kind, mfa_secret, mfa_enabled, mfa_must_enrol) VALUES (?,1,1,?,?,?,?,?,?,?,?)')
        .run(n, kind, email, hash, account === 'phone' ? 'customer_user' : 'customer_admin', account, ...factor[kind]);
      db.prepare("INSERT INTO extensions (tenant_id, user_id, number, display_name) VALUES (1, ?, ?, 'X')").run(n, String(1000 + n));
      PEOPLE.push({ kind, table: 'users', id: n, email, door, reach });
    }
  });
  db.prepare("INSERT INTO users (id, tenant_id, reseller_id, name, email, password_hash, role) VALUES (50, 2, 1, 'Nurse', 'nurse@clinic.test', ?, 'customer_admin')").run(hash);
  server = await startServer({
    cwd: path.join(import.meta.dirname, '..'),
    env: {
      ...process.env, DEMO_MODE: 'false', SKIP_WEB_BUILD: '1', AUDIT_LOG_FILE: 'off',
      LOGIN_ACCOUNT_RATE_LIMIT: '500', AUTH_RATE_LIMIT: '900',
    },
  });
});
after(() => {
  server?.stop();
  db?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a password alone does not change itself into a signed-in session, at any door', async () => {
  for (const who of PEOPLE) {
    const half = await post(who.door, '', { email: who.email, password: PASSWORD });
    assert.equal(half.body.mfa, who.kind === 'enrolled' ? 'required' : 'enrol', `${who.email}: ${JSON.stringify(half.body)}`);
    assert.equal((await api(who.reach, { token: half.body.token })).status, 401, who.email);
    const changed = await post('/auth/change-password', half.body.token, { current_password: PASSWORD, new_password: NEXT });
    assert.equal(changed.status, 401, `${who.email} got past the second step`);
    assert.equal(changed.body.token, undefined);
    assert.ok(bcrypt.compareSync(PASSWORD, db.prepare(`SELECT password_hash AS h FROM ${who.table} WHERE id = ?`).get(who.id).h), 'and the password is as it was');
  }
});

test('somebody who is signed in changes it, and stays signed in', async () => {
  for (const email of ['enrolled@platform.test', 'enrolled.admin@acme.test']) {
    const who = PEOPLE.find((p) => p.email === email);
    const { token } = (await post('/auth/login', '', { email, password: PASSWORD })).body;
    assert.equal((await post('/auth/mfa/verify', token, { code: totp(secret) })).status, 200);
    const changed = await post('/auth/change-password', token, { current_password: PASSWORD, new_password: NEXT });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal((await api(who.reach, { token: changed.body.token })).status, 200);
    assert.equal((await api(who.reach, { token })).status, 401);
  }
});

test('a welcome link sent again sets the password and does not sign anybody in', async () => {
  for (const who of PEOPLE.filter((p) => p.door !== '/auth/mobile/login')) {
    const token = setupToken(who.table === 'staff' ? 'staff' : 'user', who.id);
    const set = await post('/auth/set-password', '', { token, password: 'kettle-marble-quilt-9' });
    assert.equal(set.status, 200, `${who.email}: ${JSON.stringify(set.body)}`);
    assert.deepEqual(set.body.data, { token: null, signin: true, email: who.email, portal: who.door === '/auth/login' }, who.email);
    const half = await post(who.door, '', { email: who.email, password: 'kettle-marble-quilt-9' });
    assert.equal(half.body.mfa, who.kind === 'enrolled' ? 'required' : 'enrol', who.email);
  }
});

test('what a page asks by itself does not keep it signed in', async () => {
  const sessionOf = (id) => db.prepare("SELECT * FROM sessions WHERE actor = 'user' AND actor_id = ? ORDER BY rowid DESC LIMIT 1").get(id);
  const age = (row, minutes) => db.prepare("UPDATE sessions SET last_seen_at = datetime('now', ?) WHERE id = ?").run(`-${minutes} minutes`, row.id);
  const background = { 'x-background': '1' };
  // A health-information account ends after 15 minutes, any other after 60.
  for (const [email, id, limit] of [['nurse@clinic.test', 50, 15], ['none.admin@acme.test', 2, 60]]) {
    const { token } = (await post('/auth/login', '', { email, password: id === 50 ? PASSWORD : 'kettle-marble-quilt-9' })).body;
    db.prepare('UPDATE sessions SET mfa_ok = 1 WHERE id = ?').run(sessionOf(id).id);
    const row = sessionOf(id);
    age(row, limit - 2);
    const before = sessionOf(id).last_seen_at;
    for (const p of ['/maintenance/current', '/softphone']) assert.equal((await api(p, { token, headers: background })).status, 200, p);
    assert.equal(sessionOf(id).last_seen_at, before, 'a timer counted as somebody using the portal');
    assert.equal((await api('/users', { token })).status, 200);
    assert.notEqual(sessionOf(id).last_seen_at, before, 'and a person did not');
    age(row, limit + 1);
    const over = await api('/maintenance/current', { token, headers: background });
    assert.equal(over.status, 401);
    assert.match(over.body.error, /inactivity/);
    assert.equal((await api('/users', { token })).status, 401);
  }
});

test('the pages that ask on a timer of this kind say so', () => {
  const web = (f) => fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'web', 'src', f), 'utf8');
  assert.match(web('lib/api.ts'), /'x-background': '1'/);
  for (const [file, call] of [
    ['components/maintenance.tsx', /api<Notice\[\]>\(from, \{ background: true \}\)/],
    ['components/softphone.tsx', /api<SoftphoneStatus>\('\/softphone', \{ background: true \}\)/],
    ['components/log-shipping.tsx', /api<Shipping>\('\/platform\/log-shipping', \{ background: true \}\)/],
  ]) assert.match(web(file), call, file);
});

test('a refusal says what became of the session, and a wrong code is not the end of one', async () => {
  const signIn = async () => (await post('/auth/login', '', { email: 'enrolled@platform.test', password: 'kettle-marble-quilt-9' })).body.token;
  const why = async (token) => {
    const res = await api('/auth/me', { token, headers: { 'x-background': '1' } });
    assert.equal(res.status, 401);
    return res.body.session;
  };
  const whole = async () => {
    const token = await signIn();
    db.prepare("UPDATE sessions SET mfa_ok = 1 WHERE rowid = (SELECT MAX(rowid) FROM sessions)").run();
    return token;
  };

  const half = await signIn();
  const wrong = await post('/auth/mfa/verify', half, { code: '000000' });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.session, 'kept');
  assert.match(wrong.body.error, /That code is not right/);
  assert.equal((await post('/auth/mfa/verify', half, { code: totp(secret) })).status, 200);
  const password = await post('/auth/mfa/disable', half, { password: 'not this one' });
  assert.deepEqual([password.status, password.body.session], [401, 'kept']);

  const out = await whole();
  await post('/auth/logout', out);
  assert.equal(await why(out), 'signed_out');
  const [first, second] = [await whole(), await whole()];
  assert.equal((await post('/auth/sessions/end-others', second)).status, 200);
  assert.equal(await why(first), 'revoked');
  db.prepare("UPDATE sessions SET last_seen_at = datetime('now', '-61 minutes') WHERE rowid = (SELECT MAX(rowid) FROM sessions)").run();
  assert.equal(await why(second), 'idle');
  // Ended by somebody after it ran out: a page still open on it is told that,
  // because a browser phone stays connected for the one and not for the other.
  const third = await whole();
  assert.equal((await post('/auth/sessions/end-others', third)).status, 200);
  assert.equal(await why(second), 'revoked');
  assert.equal(await why(out), 'signed_out');
  assert.equal(await why(''), 'none');
  assert.equal(await why('not.a.token'), 'expired');
});

test('a login or an account that was switched off says so to an open page, and to nobody else', async () => {
  const { token } = (await post('/auth/login', '', { email: 'nurse@clinic.test', password: PASSWORD })).body;
  db.prepare("UPDATE sessions SET mfa_ok = 1 WHERE actor = 'user' AND actor_id = 50").run();
  const refused = async () => {
    const res = await api('/auth/me', { token, headers: { 'x-background': '1' } });
    return [res.status, res.body.session, res.body.error];
  };
  db.prepare("UPDATE users SET status = 'disabled' WHERE id = 50").run();
  assert.deepEqual(await refused(), [403, 'disabled', 'This account is disabled']);
  db.prepare("UPDATE users SET status = 'active' WHERE id = 50").run();
  db.prepare("UPDATE tenants SET status = 'cancelled' WHERE id = 2").run();
  const closed = await refused();
  assert.deepEqual(closed.slice(0, 2), [403, 'closed']);
  assert.match(closed[2], /closed/);
  db.prepare("UPDATE tenants SET status = 'active' WHERE id = 2").run();
  // Something this person may not do ends nothing.
  const other = await api('/staff', { token });
  assert.equal(other.status, 403);
  assert.ok(!('session' in other.body));
});
