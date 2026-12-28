import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { startServer } from './helpers/server.js';
import { hashBackupCode, newSecret, totp } from '../src/lib/totp.js';

/**
 * A lost authenticator: a new set of one's own backup codes, and an
 * administrator taking the authenticator off somebody else's login
 * (services/authenticator-reset.js).
 *
 * Every id used twice is used on purpose: staff 1 and user 1 are two people.
 */

const PASSWORD = 'a-long-password-1234';
const CARD = 'ABCDE-FGHJK';
let dir;
let outbox;
let server;
let db;
let encrypt;
const secrets = {};
const tokens = {};

const api = async (p, { method = 'GET', token, body } = {}) => {
  const res = await fetch(`${server.base}${p}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};
const post = (p, token, body = {}) => api(p, { method: 'POST', token, body });
const row = (table, id) => db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
const codeOf = (email) => totp(secrets[email]);
const signIn = async (email) => {
  const first = await post('/auth/login', '', { email, password: PASSWORD });
  assert.equal(first.body.mfa, 'required', `${email}: ${JSON.stringify(first.body)}`);
  assert.equal((await post('/auth/mfa/verify', first.body.token, { code: codeOf(email) })).status, 200);
  return first.body.token;
};
/** Everybody the outbox has a message for, with the subject, since it was last asked. */
const mail = async (atLeast = 1) => {
  for (let i = 0; i < 60; i += 1) {
    if (fs.existsSync(outbox) && fs.readdirSync(outbox).length >= atLeast) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const all = (fs.existsSync(outbox) ? fs.readdirSync(outbox) : []).map((f) => {
    const text = fs.readFileSync(path.join(outbox, f), 'utf8').replace(/=\r?\n/g, '');
    fs.rmSync(path.join(outbox, f));
    return { to: /^To: .*?([\w.+-]+@[\w.-]+)/m.exec(text)[1], text };
  });
  return all.sort((a, b) => a.to.localeCompare(b.to));
};
const said = { asked_by: 'Dana Reeves', identified_by: 'Called back on the number on the account' };

const PEOPLE = {
  // users
  'dana@acme.test': ['users', 1, 1, 'customer_admin'],
  'sam@acme.test': ['users', 2, 1, 'customer_admin'],
  'pat@acme.test': ['users', 3, 1, 'customer_user'],
  'only@other.test': ['users', 4, 2, 'customer_admin'],
  // staff
  'root@platform.test': ['staff', 1, null, 'super_admin'],
  'second@platform.test': ['staff', 2, null, 'super_admin'],
  'boss@reseller.test': ['staff', 3, 1, 'reseller_admin'],
  'tech@reseller.test': ['staff', 4, 1, 'reseller_tech'],
  'boss@elsewhere.test': ['staff', 5, 2, 'reseller_admin'],
};

const enrol = (email) => {
  const [table, id] = PEOPLE[email];
  secrets[email] = newSecret();
  db.prepare(`UPDATE ${table} SET mfa_secret = ?, mfa_enabled = 1, mfa_must_enrol = 0, mfa_backup_codes = ?, mfa_sms_number = '', mfa_sms_enabled = 0 WHERE id = ?`)
    .run(encrypt(secrets[email]), JSON.stringify([hashBackupCode(CARD), hashBackupCode('LMNPQ-RSTUV')]), id);
};

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-mfa-reset-'));
  outbox = path.join(dir, 'outbox');
  process.env.DB_PATH = path.join(dir, 'p.db');
  process.env.JWT_SECRET = 'a'.repeat(48);
  const d = await import('../src/db/index.js');
  ({ encrypt } = await import('../src/lib/secrets.js'));
  d.migrate();
  db = d.db;
  db.exec(`INSERT INTO resellers (id, name, slug) VALUES (1, 'R', 'r'), (2, 'E', 'e');
    INSERT INTO tenants (id, reseller_id, name, slug, sip_domain, billing_email) VALUES
      (1, 1, 'Acme', 'acme', 'acme.example.com', 'bills@acme.test'), (2, 1, 'Other', 'other', 'other.example.com', 'bills@other.test')`);
  const hash = bcrypt.hashSync(PASSWORD, 4);
  for (const [email, [table, id, of, role]] of Object.entries(PEOPLE)) {
    if (table === 'users') {
      db.prepare('INSERT INTO users (id, tenant_id, reseller_id, name, email, password_hash, role, account_kind) VALUES (?,?,1,?,?,?,?,?)')
        .run(id, of, email.split('@')[0], email, hash, role, role === 'customer_user' ? 'phone' : 'portal');
    } else {
      db.prepare('INSERT INTO staff (id, reseller_id, name, email, password_hash, role) VALUES (?,?,?,?,?,?)').run(id, of, email.split('@')[0], email, hash, role);
    }
    enrol(email);
  }
  server = await startServer({
    cwd: path.join(import.meta.dirname, '..'),
    env: {
      ...process.env, DEMO_MODE: 'false', SKIP_WEB_BUILD: '1', AUDIT_LOG_FILE: 'off',
      // Off, so that "has to set up a new one" is seen to hold by itself.
      MFA_REQUIRED: 'false', MAIL_DRIVER: 'file', MAIL_OUTBOX: outbox, MAIL_FROM: 'portal@example.com',
      LOGIN_ACCOUNT_RATE_LIMIT: '500', AUTH_RATE_LIMIT: '900',
    },
  });
  for (const email of Object.keys(PEOPLE)) if (email !== 'pat@acme.test') tokens[email] = await signIn(email);
});
after(() => {
  server?.stop();
  db?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const lastAudit = () => {
  const r = db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 1').get();
  return { ...r, detail: JSON.parse(r.detail || '{}') };
};

test('new backup codes take the password and a code from the app, and the old ones stop', async () => {
  const token = tokens['dana@acme.test'];
  assert.equal((await api('/auth/mfa/backup-codes', { token })).body.data.left, 2);
  const wrong = await post('/auth/mfa/backup-codes', token, { password: 'not-it-not-it', code: codeOf('dana@acme.test') });
  assert.equal(wrong.status, 422, 'and not a 401, which would sign the browser out');
  assert.match(wrong.body.error, /password is not right/);
  const card = await post('/auth/mfa/backup-codes', token, { password: PASSWORD, code: CARD });
  assert.equal(card.status, 422, 'a backup code does not make more of itself');
  assert.equal(lastAudit().action, 'auth.confirm_failed');
  assert.equal((await api('/auth/mfa/backup-codes', { token })).body.data.left, 2, 'and is not used up by trying');

  const made = await post('/auth/mfa/backup-codes', token, { password: PASSWORD, code: codeOf('dana@acme.test') });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.equal(made.body.data.backup_codes.length, 10);
  assert.equal(lastAudit().action, 'auth.backup_codes_made');
  assert.doesNotMatch(JSON.stringify(lastAudit()), new RegExp(made.body.data.backup_codes[0]));
  // The staff login with the same id has kept its own.
  assert.equal(JSON.parse(row('staff', 1).mfa_backup_codes).length, 2);
  const [told] = await mail();
  assert.equal(told.to, 'dana@acme.test');
  assert.match(told.text, /New backup codes were made/);
  assert.doesNotMatch(told.text, new RegExp(made.body.data.backup_codes[0]));

  const half = await post('/auth/login', '', { email: 'dana@acme.test', password: PASSWORD });
  assert.equal((await post('/auth/mfa/verify', half.body.token, { code: CARD })).status, 401);
  assert.equal((await post('/auth/mfa/verify', half.body.token, { code: made.body.data.backup_codes[3] })).status, 200);
});

test('a password alone does not put another authenticator, or another phone, on a login that has one', async () => {
  for (const email of ['sam@acme.test', 'root@platform.test']) {
    const half = await post('/auth/login', '', { email, password: PASSWORD });
    const mine = newSecret();
    const swapped = await post('/auth/mfa/enable', half.body.token, { secret: mine, code: totp(mine) });
    assert.ok(swapped.status >= 400, 'the authenticator was replaced with a password alone');
    assert.equal((await api('/users', { token: half.body.token })).status, 401);
    assert.equal((await post('/auth/mfa/sms/start', half.body.token, { number: '+12165550100' })).status, 401);
    assert.equal((await post('/auth/mfa/sms/confirm', half.body.token, { code: '123456' })).status, 401);
    // Nor does a browser that was left signed in.
    assert.equal((await post('/auth/mfa/enable', tokens[email], { secret: mine, code: totp(mine) })).status, 409);
  }
});

test('who may reset whose', async () => {
  const send = async (who, p) => (await post(p, tokens[who], { password: PASSWORD, code: codeOf(who), ...said })).status;
  // Themselves, by either address with that number in it.
  assert.equal(await send('dana@acme.test', '/users/1/authenticator-reset'), 409);
  assert.equal(await send('root@platform.test', '/staff/1/authenticator-reset'), 409);
  // Another account's people, and another reseller's.
  assert.equal(await send('dana@acme.test', '/users/4/authenticator-reset'), 404);
  assert.equal(await send('boss@elsewhere.test', '/users/1/authenticator-reset'), 404);
  // A technician; and staff, by anybody but the platform.
  assert.equal(await send('tech@reseller.test', '/users/1/authenticator-reset'), 403);
  assert.equal(await send('boss@reseller.test', '/staff/4/authenticator-reset'), 403);
  assert.equal(await send('dana@acme.test', '/staff/4/authenticator-reset'), 403);
  assert.equal((await api('/staff/4/authenticator-reset', { token: tokens['boss@reseller.test'] })).status, 403);
  // Nobody signed in.
  assert.equal((await post('/users/2/authenticator-reset', '', {})).status, 401);
  for (const [email, [table, id]] of Object.entries(PEOPLE)) assert.equal(row(table, id).mfa_enabled, 1, email);
  assert.deepEqual(await mail(0), []);
});

test('an administrator resets a colleague: their password and code are needed, sessions end, everybody is told', async () => {
  const token = tokens['dana@acme.test'];
  const about = await api('/users/2/authenticator-reset', { token });
  assert.deepEqual(about.body.data, {
    name: 'sam', email: 'sam@acme.test', has_authenticator: true, yourself: false, outside: false,
    only_administrator: false, others_told: 1, confirm_by: 'totp',
  });
  assert.equal((await post('/users/2/authenticator-reset', token, { password: 'wrong-password-1', code: codeOf('dana@acme.test') })).status, 422);
  assert.equal((await post('/users/2/authenticator-reset', token, { password: PASSWORD, code: '000000' })).status, 422);
  assert.equal(row('users', 2).mfa_enabled, 1);

  const staffTwo = row('staff', 2);
  db.prepare("INSERT INTO trusted_devices (id, secret_hash, actor, actor_id, expires_at) VALUES ('d1','x','user',2,'2099-01-01'),('d2','x','staff',2,'2099-01-01')").run();
  db.prepare("UPDATE users SET mfa_sms_number = '+12165550100', mfa_sms_enabled = 1 WHERE id = 2").run();
  const done = await post('/users/2/authenticator-reset', token, { password: PASSWORD, code: codeOf('dana@acme.test') });
  assert.equal(done.status, 200, JSON.stringify(done.body));

  const sam = row('users', 2);
  assert.deepEqual([sam.mfa_secret, sam.mfa_enabled, sam.mfa_backup_codes, sam.mfa_sms_number, sam.mfa_sms_enabled], ['', 0, '', '', 0]);
  assert.deepEqual(row('staff', 2), staffTwo, 'the staff login with the same id is untouched');
  assert.deepEqual(db.prepare('SELECT id FROM trusted_devices WHERE revoked_at IS NULL').all(), [{ id: 'd2' }]);
  const out = await api('/users', { token: tokens['sam@acme.test'] });
  assert.equal(out.status, 401);
  assert.match(out.body.error, /two-step sign-in was reset/);
  assert.equal((await api('/users', { token: tokens['second@platform.test'] })).status, 200);

  const seen = lastAudit();
  assert.deepEqual([seen.action, seen.entity, String(seen.entity_id), seen.tenant_id], ['user.authenticator_reset', 'user', '2', 1]);
  assert.doesNotMatch(JSON.stringify(seen), new RegExp(PASSWORD));
  const letters = await mail(2);
  assert.deepEqual(letters.map((m) => m.to), ['dana@acme.test', 'sam@acme.test']);
  assert.match(letters[0].text, /sam \(sam@acme\.test\)/);
  assert.match(letters[1].text, /Two-step sign-in was reset for your sign-in/);

  // In again: the password gets no further than setting up a new one, on a
  // server that does not ask it of everybody.
  const back = await post('/auth/login', '', { email: 'sam@acme.test', password: PASSWORD });
  assert.equal(back.body.mfa, 'enrol');
  assert.match(back.body.mfa_reason, /was reset by an administrator/);
  assert.equal((await api('/users', { token: back.body.token })).status, 401);
  const setup = await post('/auth/mfa/setup', back.body.token);
  const on = await post('/auth/mfa/enable', back.body.token, { secret: setup.body.secret, code: totp(setup.body.secret) });
  assert.equal(on.status, 200);
  assert.equal(on.body.backup_codes.length, 10);
  assert.equal((await api('/users', { token: back.body.token })).status, 200);
  assert.equal(row('users', 2).mfa_must_enrol, 0);
  enrol('sam@acme.test');
  await mail();
});

test('from outside the account it is written down who asked, and the only administrator takes the emergency procedure', async () => {
  const who = 'boss@reseller.test';
  const proof = () => ({ password: PASSWORD, code: codeOf(who) });
  // One of two administrators.
  const bare = await post('/users/1/authenticator-reset', tokens[who], proof());
  assert.equal(bare.status, 422);
  assert.deepEqual(Object.keys(bare.body.details).sort(), ['asked_by', 'identified_by']);
  // The only one.
  const about = await api('/users/4/authenticator-reset', { token: tokens[who] });
  assert.equal(about.body.data.only_administrator, true);
  const without = await post('/users/4/authenticator-reset', tokens[who], { ...proof(), ...said });
  assert.equal(without.status, 422);
  assert.ok(without.body.details.procedure_followed);
  assert.equal(row('users', 4).mfa_enabled, 1);
  assert.deepEqual(await mail(0), []);

  const done = await post('/users/4/authenticator-reset', tokens[who], { ...proof(), ...said, procedure_followed: true });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const seen = lastAudit();
  assert.equal(seen.tenant_id, 2, 'the account sees it in its own activity log');
  assert.equal(seen.detail.asked_by, 'Dana Reeves');
  assert.equal(seen.detail.emergency_procedure_followed, true);
  const letters = await mail(4);
  assert.deepEqual(letters.map((m) => m.to), ['bills@other.test', 'only@other.test', 'root@platform.test', 'second@platform.test']);
  assert.match(letters[1].text, /your provider.*support staff/);
  assert.equal((await post('/users/4/authenticator-reset', tokens[who], { ...proof(), ...said, procedure_followed: true })).status, 409, 'nothing left to reset');
  enrol('only@other.test');
});

test('a staff login, by a platform administrator; and a user with the same id as whoever does it', async () => {
  const who = 'root@platform.test';
  const done = await post('/staff/3/authenticator-reset', tokens[who], { password: PASSWORD, code: codeOf(who) });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(row('staff', 3).mfa_enabled, 0);
  assert.equal(row('users', 3).mfa_enabled, 1);
  assert.deepEqual((await mail(3)).map((m) => m.to), ['boss@reseller.test', 'root@platform.test', 'second@platform.test']);
  enrol('boss@reseller.test');
  // Staff 1 resets user 1, who is somebody else.
  assert.equal((await post('/users/1/authenticator-reset', tokens[who], { password: PASSWORD, code: codeOf(who), ...said })).status, 200);
  assert.equal(row('users', 1).mfa_enabled, 0);
  assert.equal(row('staff', 1).mfa_enabled, 1);
  enrol('dana@acme.test');
  await mail(2);
});

test('the lists say who has two-step sign-in, and nothing that could be used to get past it', async () => {
  for (const [who, p] of [['tech@reseller.test', '/staff'], ['root@platform.test', '/staff'], ['root@platform.test', '/users']]) {
    const list = await api(p, { token: tokens[who] });
    assert.equal(list.status, 200);
    assert.ok(list.body.data.every((x) => x.two_step === 1));
    assert.doesNotMatch(JSON.stringify(list.body), /mfa_secret|mfa_backup_codes|password_hash/);
  }
});

test('a person who signs in on the phone app sets up a new one there', async () => {
  const token = await signIn('dana@acme.test');
  assert.equal((await post('/users/3/authenticator-reset', token, { password: PASSWORD, code: codeOf('dana@acme.test') })).status, 200);
  const back = await post('/auth/mobile/login', '', { email: 'pat@acme.test', password: PASSWORD, device_id: 'handset-1', platform: 'ios' });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal(back.body.mfa, 'enrol');
  const setup = await post('/auth/mfa/setup', back.body.token);
  assert.equal((await post('/auth/mfa/enable', back.body.token, { secret: setup.body.secret, code: totp(setup.body.secret) })).status, 200);
  await mail();
});

test('guessing is stopped', async () => {
  let last;
  for (let i = 0; i < 11; i += 1) last = await post('/users/2/authenticator-reset', tokens['second@platform.test'], { password: 'x', code: '000000', ...said });
  assert.equal(last.status, 429);
});
