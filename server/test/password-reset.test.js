import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';
import { totp } from '../src/lib/totp.js';

/**
 * "Forgot password?", and being told when sign-in details change.
 *
 * Two halves that meet at the same rule: an email is sent, and nothing that
 * matters may depend on it. The reset half has to be useless to anybody
 * fishing for which addresses are accounts, has to leave two-step sign-in
 * exactly where it was, and has to end the sessions an administrator's reset
 * ends. The notice half has to reach the right inboxes -- the old address as
 * well as the new one, when the address is what changed -- with no secret in
 * it, and has to never be the reason a change fails.
 *
 * Mail goes to the file driver's outbox, which writes exactly what SMTP would
 * have sent, so these read real messages rather than a stub's idea of one.
 */

const ROOT = path.join(import.meta.dirname, '..');
const OLD = 'old-password-1234';
const NEW = 'gravel-lantern-oboe-5678';
const BASE_URL = 'https://portal.example.test';

let dir;
let dbPath;
let outbox;
let server;
let BASE;

/** Runs a statement against the same database the server is using. */
const sql = (source) =>
  execFileSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: ROOT,
    env: { ...process.env, DB_PATH: dbPath, SECRET_KEY: 'b'.repeat(64), JWT_SECRET: 'r'.repeat(48) },
    stdio: 'pipe',
    encoding: 'utf8',
  });

const query = (statement, ...args) =>
  JSON.parse(
    sql(`const { db } = await import('./src/db/index.js');
         process.stdout.write('@@' + JSON.stringify(db.prepare(${JSON.stringify(statement)}).all(...${JSON.stringify(args)})));`)
      .split('@@')[1],
  );

let ipCounter = 0;
/** A fresh sending address per test, so the per-address limiter is the one being tested. */
const freshIp = () => `198.51.100.${++ipCounter}`;

const api = async (p, { method = 'GET', token, body, ip } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(ip ? { 'x-forwarded-for': ip } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed = {};
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = {};
  }
  return { status: res.status, body: parsed, text };
};

// ------------------------------------------------------------- the outbox ---

/** Quoted-printable undone, so a link broken across lines reads as one. */
const unQp = (s) => {
  const joined = s.replace(/=\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < joined.length; i++) {
    const hex = joined[i] === '=' ? joined.slice(i + 1, i + 3) : '';
    if (/^[0-9A-F]{2}$/.test(hex)) {
      bytes.push(parseInt(hex, 16));
      i += 2;
    } else {
      bytes.push(...Buffer.from(joined[i], 'utf8'));
    }
  }
  return Buffer.from(bytes).toString('utf8');
};

/** Every message written so far: who to, the subject, and the decoded text. */
function readOutbox() {
  if (!fs.existsSync(outbox)) return [];
  return fs
    .readdirSync(outbox)
    .sort()
    .map((name) => {
      const raw = fs.readFileSync(path.join(outbox, name), 'utf8');
      const header = raw.split(/\r?\n\r?\n/)[0].replace(/\r?\n[ \t]+/g, ' ');
      const to = (header.match(/^To: (.*)$/im)?.[1] ?? '').trim();
      const subject = (header.match(/^Subject: (.*)$/im)?.[1] ?? '').trim();
      return { name, to, subject, raw, body: unQp(raw) };
    });
}

let seen = new Set();
/** Messages written since the last call, waiting up to a few seconds for `count` of them. */
async function newMail(count = 1, { waitMs = 4000 } = {}) {
  const deadline = Date.now() + waitMs;
  let fresh = [];
  while (Date.now() < deadline) {
    fresh = readOutbox().filter((m) => !seen.has(m.name));
    if (fresh.length >= count) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  // A moment more, so a message that should not have been sent has the
  // chance to show up and be counted.
  await new Promise((r) => setTimeout(r, count ? 150 : 600));
  fresh = readOutbox().filter((m) => !seen.has(m.name));
  for (const m of fresh) seen.add(m.name);
  return fresh;
}

const linkIn = (mail) => {
  const m = mail.body.match(/https:\/\/portal\.example\.test\/set-password\?token=([A-Za-z0-9%._-]+)/);
  return m ? decodeURIComponent(m[1]) : null;
};

// ---------------------------------------------------------------- set up ---

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reset-'));
  dbPath = path.join(dir, 'test.db');
  outbox = path.join(dir, 'outbox');
  sql(`const { db, migrate } = await import('./src/db/index.js');
       const bcrypt = (await import('bcryptjs')).default;
       migrate();
       const hash = bcrypt.hashSync(${JSON.stringify(OLD)}, 4);
       db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'Northwind','nw')").run();
       db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,billing_email,timezone)
                   VALUES (1,1,'Acme','acme','acme.example.com','billing@acme.test','America/Chicago')\`).run();
       const u = db.prepare(\`INSERT INTO users (id,tenant_id,reseller_id,name,email,password_hash,role,status,account_kind)
                              VALUES (?,1,1,?,?,?,?,?,?)\`);
       u.run(1, 'Dana Reeves', 'dana@acme.test', hash, 'customer_admin', 'active', 'portal');
       u.run(2, 'Gone Person', 'off@acme.test', hash, 'customer_admin', 'disabled', 'portal');
       u.run(3, 'Pat Phone', 'pat@acme.test', hash, 'customer_user', 'active', 'phone');
       u.run(4, 'Erin Admin', 'erin@acme.test', hash, 'customer_admin', 'active', 'portal');
       u.run(5, 'Sam Both', 'both@acme.test', hash, 'customer_admin', 'active', 'portal');
       u.run(6, 'Lee Mover', 'lee@acme.test', hash, 'customer_admin', 'active', 'portal');
       u.run(7, 'Kim Session', 'kim@acme.test', hash, 'customer_admin', 'active', 'portal');
       u.run(9, 'Wren Welcome', 'wren@acme.test', hash, 'customer_admin', 'active', 'portal');
       u.run(10, 'Sol Phone', 'sol@acme.test', hash, 'customer_user', 'active', 'phone');
       u.run(11, 'Max Moved', 'max@acme.test', hash, 'customer_admin', 'active', 'portal');
       // A phone account on no customer account: every door refuses it, so
       // it is sent no link either.
       db.prepare(\`INSERT INTO users (id,tenant_id,reseller_id,name,email,password_hash,role,status,account_kind)
                   VALUES (8,NULL,1,'Lone Phone','lone@acme.test',?,'customer_user','active','phone')\`).run(hash);
       const s = db.prepare(\`INSERT INTO staff (id,name,email,password_hash,role,reseller_id,status) VALUES (?,?,?,?,?,?,?)\`);
       s.run(1, 'Ops', 'ops@platform.test', hash, 'super_admin', null, 'active');
       s.run(2, 'Sam Both', 'both@acme.test', hash, 'reseller_admin', 1, 'active');
       s.run(3, 'Old Staff', 'gone@platform.test', hash, 'reseller_admin', 1, 'disabled');
       s.run(4, 'Nia Reseller', 'nia@northwind.test', hash, 'reseller_admin', 1, 'active');
       s.run(5, 'Ray Reseller', 'ray@northwind.test', hash, 'reseller_tech', 1, 'active');
       s.run(6, 'Tia Moved', 'tia@northwind.test', hash, 'reseller_admin', 1, 'active');`);

  server = await startServer({
    cwd: ROOT,
    env: {
      ...process.env,
      DB_PATH: dbPath,
      JWT_SECRET: 'r'.repeat(48),
      SECRET_KEY: 'b'.repeat(64),
      DEMO_MODE: 'false',
      SKIP_WEB_BUILD: '1',
      MAIL_DRIVER: 'file',
      MAIL_OUTBOX: outbox,
      PUBLIC_BASE_URL: BASE_URL,
      // Two-step sign-in is turned on per login below, where a test needs it,
      // rather than demanded of every login this rig signs in.
      MFA_REQUIRED: 'false',
      AUTH_RATE_LIMIT: '2000',
      LOGIN_ACCOUNT_RATE_LIMIT: '500',
    },
  });
  BASE = server.base;
});

after(() => {
  server?.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

const signIn = async (email, password = OLD) => {
  const res = await api('/auth/login', { method: 'POST', body: { email, password }, ip: freshIp() });
  assert.equal(res.status, 200, res.text);
  return res.body;
};

const forgot = (email, ip = freshIp()) =>
  api('/auth/forgot-password', { method: 'POST', body: { email }, ip });

// ------------------------------------------------------------ the request ---

describe('asking for a reset link', () => {
  test('the sign-in page is told the link can be offered', async () => {
    const res = await api('/auth/demo-accounts');
    assert.equal(res.status, 200);
    assert.equal(res.body.forgot_password, true);
    // What it answered before is all still there.
    assert.equal(res.body.enabled, false);
    assert.deepEqual(res.body.accounts, []);
  });

  test('a known address and an unknown one get the same answer, and only one gets mail', async () => {
    await newMail(0);
    const known = await forgot('dana@acme.test');
    const unknown = await forgot('nobody-here@acme.test');
    assert.equal(known.status, 200);
    assert.equal(unknown.status, 200);
    assert.equal(known.text, unknown.text, 'the answer must not say which address is an account');

    const mail = await newMail(1);
    assert.equal(mail.length, 1);
    assert.equal(mail[0].to, 'dana@acme.test');
    assert.equal(mail[0].subject, 'Reset your password');
    assert.ok(linkIn(mail[0]), 'the email carries the link');
    assert.match(mail[0].body, /expires in 30 minutes/);
  });

  test('the address is matched however it is capitalised', async () => {
    await newMail(0);
    await forgot('DANA@Acme.Test');
    const mail = await newMail(1);
    assert.equal(mail.length, 1);
    assert.equal(mail[0].to, 'dana@acme.test');
  });

  test('a disabled login gets the same answer and no email', async () => {
    await newMail(0);
    const off = await forgot('off@acme.test');
    const nobody = await forgot('nobody-else@acme.test');
    assert.equal(off.text, nobody.text);
    const staffOff = await forgot('gone@platform.test');
    assert.equal(staffOff.text, nobody.text);
    const lone = await forgot('lone@acme.test');
    assert.equal(lone.text, nobody.text);
    assert.deepEqual(await newMail(0), [], 'a login that cannot sign in is not sent a way to');
  });

  test('a malformed address is a form error, which says nothing about anybody', async () => {
    const res = await forgot('not an address');
    assert.equal(res.status, 422);
  });

  test('the same address asked for too often still gets the same answer, and no more mail', async () => {
    await newMail(0);
    const answers = [];
    // Each from a different sender, so it is the per-address budget that runs out.
    for (let i = 0; i < 5; i++) answers.push(await forgot('erin@acme.test'));
    for (const a of answers) {
      assert.equal(a.status, 200);
      assert.equal(a.text, answers[0].text);
    }
    const mail = await newMail(3);
    assert.equal(mail.length, 3, 'three a quarter of an hour, then quiet');
    assert.ok(mail.every((m) => m.to === 'erin@acme.test'));
  });

  test('one sender asking about many addresses is quietly limited too', async () => {
    await newMail(0);
    const ip = freshIp();
    for (let i = 0; i < 10; i++) await forgot(`stranger${i}@acme.test`, ip);
    const limited = await forgot('kim@acme.test', ip);
    assert.equal(limited.status, 200);
    assert.deepEqual(await newMail(0), [], 'the eleventh request from one sender sends nothing');
  });

  test('an address that is both staff and a customer login gets one link for each', async () => {
    await newMail(0);
    await forgot('both@acme.test');
    const mail = await newMail(2);
    assert.equal(mail.length, 2);
    assert.ok(mail.every((m) => m.to === 'both@acme.test'));
    const kinds = mail.map((m) => linkIn(m).split('.')[0]).sort();
    assert.deepEqual(kinds, ['staff', 'user']);
    assert.ok(mail.some((m) => /staff sign-in/.test(m.body)), 'the staff one says which it is');
  });

  test('a phone account is sent a link too, because it signs in to the apps', async () => {
    await newMail(0);
    await forgot('pat@acme.test');
    const mail = await newMail(1);
    assert.equal(mail.length, 1);
    const token = linkIn(mail[0]);
    const set = await api('/auth/set-password', { method: 'POST', body: { token, password: NEW } });
    assert.equal(set.status, 200, set.text);
    assert.equal(set.body.data.portal, false, 'told to use the app, not sent to the portal');
    assert.equal(set.body.data.token, null);
    const app = await api('/auth/app/login', { method: 'POST', body: { email: 'pat@acme.test', password: NEW }, ip: freshIp() });
    assert.equal(app.status, 200, app.text);
  });

  test('the request is in the audit log, with no link in it', async () => {
    const rows = query("SELECT * FROM audit_log WHERE action = 'auth.password_reset_requested'");
    assert.ok(rows.length >= 1);
    assert.ok(rows.every((r) => !/set-password|token/i.test(r.detail)));
  });
});

// --------------------------------------------------------------- the link ---

describe('using the link', () => {
  test('a newer request cancels the older link', async () => {
    await newMail(0);
    await forgot('lee@acme.test');
    const [first] = await newMail(1);
    await forgot('lee@acme.test');
    const [second] = await newMail(1);
    const older = linkIn(first);
    const newer = linkIn(second);
    assert.notEqual(older, newer);

    const check = await api(`/auth/set-password/${encodeURIComponent(older)}`);
    assert.equal(check.body.data.valid, false);
    assert.match(check.body.data.reason, /newer one/);
    const refused = await api('/auth/set-password', { method: 'POST', body: { token: older, password: NEW } });
    assert.equal(refused.status, 410);

    const fine = await api(`/auth/set-password/${encodeURIComponent(newer)}`);
    assert.equal(fine.body.data.valid, true);
    assert.equal(fine.body.data.reset, true);
  });

  test('it sets the password, works once, and does not get past two-step sign-in', async () => {
    // Dana turns on an authenticator, and is told.
    const first = await signIn('dana@acme.test');
    assert.equal(first.mfa, undefined);
    const setup = await api('/auth/mfa/setup', { method: 'POST', token: first.token });
    const enabled = await api('/auth/mfa/enable', {
      method: 'POST',
      token: first.token,
      body: { secret: setup.body.secret, code: totp(setup.body.secret) },
    });
    assert.equal(enabled.status, 200, enabled.text);
    const on = await newMail(1);
    assert.equal(on.length, 1);
    assert.equal(on[0].subject, 'Two-step sign-in was turned on');
    assert.match(on[0].body, /Changed by:\s+you/);
    assert.ok(!on[0].body.includes(setup.body.secret), 'never the secret');

    const devicesBefore = query("SELECT count(*) AS n FROM trusted_devices WHERE actor = 'user' AND actor_id = 1")[0].n;

    await forgot('dana@acme.test');
    const [mail] = await newMail(1);
    const token = linkIn(mail);
    const set = await api('/auth/set-password', { method: 'POST', body: { token, password: NEW } });
    assert.equal(set.status, 200, set.text);
    assert.equal(set.body.data.token, null, 'a reset link is not a sign-in');
    assert.equal(set.body.data.signin, true);
    assert.equal(set.body.data.portal, true);
    assert.equal(set.body.data.device_token, undefined, 'and remembers no browser');
    assert.equal(
      query("SELECT count(*) AS n FROM trusted_devices WHERE actor = 'user' AND actor_id = 1")[0].n,
      devicesBefore,
    );

    // Single use.
    const again = await api('/auth/set-password', { method: 'POST', body: { token, password: 'gravel-oboe-lantern-999' } });
    assert.equal(again.status, 410);

    // The old password is gone and the new one works -- as far as the code box.
    const oldTry = await api('/auth/login', { method: 'POST', body: { email: 'dana@acme.test', password: OLD }, ip: freshIp() });
    assert.equal(oldTry.status, 401);
    const after = await signIn('dana@acme.test', NEW);
    assert.equal(after.mfa, 'required', 'the second factor is still asked for');
    const blocked = await api('/auth/sessions', { token: after.token });
    assert.equal(blocked.status, 401, 'the half-signed-in token reaches nothing');

    // And the person is told, in general terms, with nothing to sign in with.
    const notices = await newMail(1);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].subject, 'Your password was changed');
    assert.equal(notices[0].to, 'dana@acme.test');
    assert.match(notices[0].body, /someone using a link emailed to this address/);
    assert.ok(!notices[0].body.includes(NEW));
    assert.ok(!notices[0].body.includes(token));
  });

  test('every other session on that login ends', async () => {
    const before = await signIn('kim@acme.test');
    const other = await signIn('kim@acme.test');
    assert.equal((await api('/auth/me', { token: before.token })).status, 200);

    await newMail(0);
    await forgot('kim@acme.test');
    const [mail] = await newMail(1);
    const set = await api('/auth/set-password', { method: 'POST', body: { token: linkIn(mail), password: NEW } });
    assert.equal(set.status, 200, set.text);
    await newMail(1);

    for (const t of [before.token, other.token]) {
      assert.equal((await api('/auth/me', { token: t })).status, 401, 'an old session does not survive a reset');
    }
    const open = query("SELECT count(*) AS n FROM sessions WHERE actor = 'user' AND actor_id = 7 AND ended_at IS NULL")[0].n;
    assert.equal(open, 0, 'and none is left listed as signed in');
  });

  test('moving the login to another address cancels a link sent to the old one', async () => {
    // A lost or taken-over mailbox is a common reason to move somebody's
    // address. A link already sitting in it must not still set the password,
    // nor show whoever holds it the address the login moved to.
    const ops = await signIn('ops@platform.test');
    await newMail(0);
    await forgot('max@acme.test');
    const [mail] = await newMail(1);
    const link = linkIn(mail);
    assert.equal((await api(`/auth/set-password/${encodeURIComponent(link)}`)).body.data.valid, true);

    const moved = await api('/users/11', { method: 'PATCH', token: ops.token, body: { email: 'max.new@elsewhere.test' } });
    assert.equal(moved.status, 200, moved.text);
    await newMail(2);

    const check = await api(`/auth/set-password/${encodeURIComponent(link)}`);
    assert.equal(check.body.data.valid, false);
    assert.ok(!check.text.includes('max.new@elsewhere.test'), 'the old link does not reveal the new address');
    const refused = await api('/auth/set-password', { method: 'POST', body: { token: link, password: NEW } });
    assert.equal(refused.status, 410);
    assert.ok(!refused.text.includes('max.new@elsewhere.test'));
    assert.equal(query('SELECT password_changed_at FROM users WHERE id = 11')[0].password_changed_at, null);

    // The person at the new address can still ask for, and use, a fresh one.
    await forgot('max.new@elsewhere.test');
    const [fresh] = await newMail(1);
    assert.equal(fresh.to, 'max.new@elsewhere.test');
    const set = await api('/auth/set-password', { method: 'POST', body: { token: linkIn(fresh), password: NEW } });
    assert.equal(set.status, 200, set.text);
    await newMail(1);
  });

  test('saving the same address in other capitals leaves a live link alone', async () => {
    const ops = await signIn('ops@platform.test');
    await newMail(0);
    await forgot('max.new@elsewhere.test');
    const [mail] = await newMail(1);
    const res = await api('/users/11', { method: 'PATCH', token: ops.token, body: { email: 'MAX.NEW@elsewhere.test' } });
    assert.equal(res.status, 200, res.text);
    assert.equal((await api(`/auth/set-password/${encodeURIComponent(linkIn(mail))}`)).body.data.valid, true);
  });

  test('moving a staff login to another address cancels a link sent to the old one', async () => {
    const ops = await signIn('ops@platform.test');
    await newMail(0);
    await forgot('tia@northwind.test');
    const [mail] = await newMail(1);
    const link = linkIn(mail);
    const moved = await api('/staff/6', { method: 'PATCH', token: ops.token, body: { email: 'tia.new@northwind.test' } });
    assert.equal(moved.status, 200, moved.text);
    await newMail(2);
    const check = await api(`/auth/set-password/${encodeURIComponent(link)}`);
    assert.equal(check.body.data.valid, false);
    assert.ok(!check.text.includes('tia.new@northwind.test'));
    const refused = await api('/auth/set-password', { method: 'POST', body: { token: link, password: NEW } });
    assert.equal(refused.status, 410);
  });
});

// ------------------------------------------------------------ the notices ---

describe('notices when sign-in details change', () => {
  test('changing your own password tells you, and says it was you', async () => {
    const me = await signIn('erin@acme.test');
    await newMail(0);
    const res = await api('/auth/change-password', {
      method: 'POST',
      token: me.token,
      body: { current_password: OLD, new_password: NEW },
    });
    assert.equal(res.status, 200, res.text);
    assert.ok(res.body.token, 'the answer has the shape it always had');
    const [mail, extra] = await newMail(1);
    assert.equal(extra, undefined);
    assert.equal(mail.to, 'erin@acme.test');
    assert.equal(mail.subject, 'Your password was changed');
    assert.match(mail.body, /Changed by:\s+you/);
    assert.match(mail.body, /CST|CDT/, 'the time is in the account’s zone');
    assert.ok(!mail.body.includes(NEW) && !mail.body.includes(OLD));
  });

  test('an administrator resetting somebody tells them who in general terms', async () => {
    const admin = await signIn('erin@acme.test', NEW);
    await newMail(0);
    const res = await api('/users/6/reset-password', { method: 'POST', token: admin.token, body: { password: 'lantern-kettle-1' } });
    assert.equal(res.status, 200, res.text);
    const [mail] = await newMail(1);
    assert.equal(mail.to, 'lee@acme.test');
    assert.match(mail.body, /Changed by:\s+an administrator of your account/);
    assert.ok(!mail.body.includes('Erin'), 'never the name of who did it');
    assert.ok(!mail.body.includes('lantern-kettle-1'), 'never the new password');
  });

  test('support staff resetting a customer login is named as the provider’s staff', async () => {
    const ops = await signIn('ops@platform.test');
    await newMail(0);
    const res = await api('/users/6/reset-password', { method: 'POST', token: ops.token, body: { password: 'lantern-kettle-2' } });
    assert.equal(res.status, 200, res.text);
    const [mail] = await newMail(1);
    assert.match(mail.body, /Changed by:\s+your provider’s support staff/);
  });

  test('staff resetting a staff login tells that login', async () => {
    const ops = await signIn('ops@platform.test');
    await newMail(0);
    const res = await api('/staff/2/reset-password', { method: 'POST', token: ops.token, body: { password: 'lantern-kettle-3' } });
    assert.equal(res.status, 200, res.text);
    const [mail] = await newMail(1);
    assert.equal(mail.to, 'both@acme.test');
    assert.equal(mail.subject, 'Your password was changed');
    // The platform's own staff are the reseller's provider, whatever their role.
    assert.match(mail.body, /Changed by:\s+your provider’s support staff/);
    assert.ok(!mail.body.includes('Ops'), 'never the name of who did it');
  });

  test('a reseller administrator resetting a colleague is an administrator of the account', async () => {
    const nia = await signIn('nia@northwind.test');
    await newMail(0);
    const res = await api('/staff/5/reset-password', { method: 'POST', token: nia.token, body: { password: 'lantern-kettle-4' } });
    assert.equal(res.status, 200, res.text);
    const [mail] = await newMail(1);
    assert.equal(mail.to, 'ray@northwind.test');
    assert.match(mail.body, /Changed by:\s+an administrator of your account/);
  });

  test('taking off the phone for sign-in codes tells the person, without the number', async () => {
    const kim = await signIn('kim@acme.test', NEW);
    // Put on directly: proving a number needs a text message, which this rig
    // cannot send. Taking it off is what is being tested.
    sql(`const { db } = await import('./src/db/index.js');
         db.prepare("UPDATE users SET mfa_sms_number = '+12165550199', mfa_sms_enabled = 1 WHERE id = 7").run();`);
    await newMail(0);
    const res = await api('/auth/mfa/sms/remove', { method: 'POST', token: kim.token, body: { password: NEW } });
    assert.equal(res.status, 200, res.text);
    const [mail] = await newMail(1);
    assert.equal(mail.to, 'kim@acme.test');
    assert.equal(mail.subject, 'A phone for sign-in codes was removed');
    assert.match(mail.body, /Changed by:\s+you/);
    assert.ok(!mail.body.includes('0199'), 'never the number, not even its last digits');
  });

  test('setting a first password from a welcome link is told as a password being set', async () => {
    const out = sql(`const { setupToken } = await import('./src/lib/setup-token.js');
                     process.stdout.write('@@' + setupToken('user', 9));`);
    const token = out.split('@@')[1];
    await newMail(0);
    const set = await api('/auth/set-password', { method: 'POST', body: { token, password: 'gravel-oboe-lantern-1' } });
    assert.equal(set.status, 200, set.text);
    assert.ok(set.body.data.token, 'a welcome link still signs the person in, as it always has');
    const [mail, extra] = await newMail(1);
    assert.equal(extra, undefined);
    assert.equal(mail.to, 'wren@acme.test');
    assert.equal(mail.subject, 'A password was set for your sign-in');
    assert.ok(!mail.body.includes('gravel-oboe-lantern-1'));
    assert.ok(!mail.body.includes(token));
  });

  test('turning two-step sign-in off tells the person', async () => {
    const lee = await signIn('lee@acme.test', 'lantern-kettle-2');
    const setup = await api('/auth/mfa/setup', { method: 'POST', token: lee.token });
    await api('/auth/mfa/enable', { method: 'POST', token: lee.token, body: { secret: setup.body.secret, code: totp(setup.body.secret) } });
    await newMail(1);
    const off = await api('/auth/mfa/disable', { method: 'POST', token: lee.token, body: { password: 'lantern-kettle-2' } });
    assert.equal(off.status, 200, off.text);
    const [mail] = await newMail(1);
    assert.equal(mail.subject, 'Two-step sign-in was turned off');
    assert.equal(mail.to, 'lee@acme.test');
  });

  test('moving the sign-in address tells the old address and the new one, and neither learns the other', async () => {
    const admin = await signIn('erin@acme.test', NEW);
    await newMail(0);
    const res = await api('/users/6', { method: 'PATCH', token: admin.token, body: { email: 'lee.new@elsewhere.test' } });
    assert.equal(res.status, 200, res.text);
    const mail = await newMail(2);
    assert.deepEqual(mail.map((m) => m.to).sort(), ['lee.new@elsewhere.test', 'lee@acme.test']);
    for (const m of mail) {
      assert.equal(m.subject, 'Your sign-in email address was changed');
      const text = m.body.split(/\r?\n\r?\n/).slice(1).join('\n');
      const other = m.to === 'lee@acme.test' ? 'lee.new@elsewhere.test' : 'lee@acme.test';
      assert.ok(!text.includes(other), `${m.to} is not told the other address`);
    }
  });

  test('saving the same address again tells nobody', async () => {
    const admin = await signIn('erin@acme.test', NEW);
    await newMail(0);
    const res = await api('/users/6', { method: 'PATCH', token: admin.token, body: { email: 'LEE.NEW@elsewhere.test', name: 'Lee Mover' } });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(await newMail(0), []);
  });

  test('a staff login’s address moving tells both addresses', async () => {
    const ops = await signIn('ops@platform.test');
    await newMail(0);
    const res = await api('/staff/2', { method: 'PATCH', token: ops.token, body: { email: 'sam.staff@northwind.test' } });
    assert.equal(res.status, 200, res.text);
    const mail = await newMail(2);
    assert.deepEqual(mail.map((m) => m.to).sort(), ['both@acme.test', 'sam.staff@northwind.test']);
  });

  test('the account’s billing address moving tells the old one and the new one', async () => {
    const admin = await signIn('erin@acme.test', NEW);
    await newMail(0);
    const res = await api('/tenants/1', { method: 'PATCH', token: admin.token, body: { billing_email: 'accounts@acme.test' } });
    assert.equal(res.status, 200, res.text);
    const mail = await newMail(2);
    assert.deepEqual(mail.map((m) => m.to).sort(), ['accounts@acme.test', 'billing@acme.test']);
    for (const m of mail) {
      assert.equal(m.subject, 'The billing email address was changed');
      assert.match(m.body, /Changed by:\s+an administrator of your account/);
    }
  });

  test('a billing address given where there was none is told to the administrators as well', async () => {
    const admin = await signIn('erin@acme.test', NEW);
    const cleared = await api('/tenants/1', { method: 'PATCH', token: admin.token, body: { billing_email: '' } });
    assert.equal(cleared.status, 200, cleared.text);
    const told = await newMail(1);
    assert.deepEqual(told.map((m) => m.to), ['accounts@acme.test'], 'the address taken away is told');

    const res = await api('/tenants/1', { method: 'PATCH', token: admin.token, body: { billing_email: 'fresh@acme.test' } });
    assert.equal(res.status, 200, res.text);
    const mail = await newMail(3);
    const to = mail.map((m) => m.to);
    assert.ok(to.includes('fresh@acme.test'));
    assert.ok(to.includes('erin@acme.test'), 'not to the new address alone');
    assert.ok(!to.includes('off@acme.test'), 'a disabled administrator is not told');
    assert.ok(!to.includes('pat@acme.test'), 'nor somebody who is not an administrator');
    for (const m of mail) {
      const text = m.body.split(/\r?\n\r?\n/).slice(1).join('\n');
      if (m.to !== 'fresh@acme.test') assert.ok(!text.includes('fresh@acme.test'), 'the new address is not repeated');
    }
  });

  test('the account’s postal address changing tells the billing contact, without the address', async () => {
    const admin = await signIn('erin@acme.test', NEW);
    await newMail(0);
    const res = await api('/tenants/1', { method: 'PATCH', token: admin.token, body: { address: '12 Lake Road, Cleveland OH 44101' } });
    assert.equal(res.status, 200, res.text);
    const [mail, extra] = await newMail(1);
    assert.equal(extra, undefined);
    assert.equal(mail.to, 'fresh@acme.test');
    assert.equal(mail.subject, 'The postal address on the account was changed');
    assert.ok(!mail.body.includes('Lake Road'));

    // The settings form sends the whole record back; the same address, spaced
    // differently, beside another change, tells nobody.
    const again = await api('/tenants/1', {
      method: 'PATCH',
      token: admin.token,
      body: { address: '12 Lake Road,  Cleveland OH 44101 ', timezone: 'America/Chicago' },
    });
    assert.equal(again.status, 200, again.text);
    assert.deepEqual(await newMail(0), []);
  });

  test('no email carries a session token or a password, and the log carries neither', async () => {
    const all = readOutbox();
    assert.ok(all.length > 10);
    for (const m of all) {
      assert.doesNotMatch(m.body, /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, `${m.subject} carries a session token`);
      for (const secret of [OLD, NEW, 'lantern-kettle-1', 'lantern-kettle-2', 'lantern-kettle-3', 'lantern-kettle-4', 'gravel-oboe-lantern-1']) {
        assert.ok(!m.body.includes(secret), `${m.subject} to ${m.to} carries a password`);
      }
      // The only token in any message is the reset link's, and only in the reset email.
      if (m.subject !== 'Reset your password') assert.equal(linkIn(m), null, `${m.subject} carries a link token`);
    }
    const log = server.output.join('');
    for (const m of all.filter((x) => x.subject === 'Reset your password')) {
      const token = linkIn(m);
      assert.ok(!log.includes(token), 'a reset token is never logged');
      assert.ok(!log.includes(token.split('.')[2]), 'nor its signature');
    }
    for (const secret of [OLD, NEW]) assert.ok(!log.includes(secret), 'nor a password');
  });
});

describe('the pages', () => {
  const web = (p) => fs.readFileSync(path.join(ROOT, '..', 'web', 'src', 'pages', p), 'utf8');

  test('the sign-in page offers the link only when the server says it can send it', () => {
    const login = web('Login.tsx');
    assert.match(login, /demo\?\.forgot_password && \(/);
    assert.match(login, /Forgot password\?/);
    assert.match(login, /'\/auth\/forgot-password'/);
  });

  test('the set-password page sends somebody with a reset link to sign in, rather than signing them in', () => {
    const page = web('SetPassword.tsx');
    assert.match(page, /res\.signin \|\| !res\.token/);
    assert.match(page, /setReset\(/);
  });
});

describe('the wording of every notice', () => {
  test('each kind of change has its own words, and none can carry a value', async () => {
    // Read straight from the templates, so a kind added to the list without
    // words -- or with a hole where a value would go -- fails here.
    const { ACCOUNT_CHANGES, accountChangeEmail } = await import('../src/services/email-templates.js');
    for (const kind of ['password', 'password_set', 'address', 'mfa_on', 'mfa_off', 'mfa_reset', 'sms_added', 'sms_removed', 'backup_codes', 'email', 'billing_email']) {
      assert.ok(ACCOUNT_CHANGES[kind], `${kind} has words`);
      const mail = accountChangeEmail({ to: 'x@y.test', name: 'X', change: kind, when: 'now', by: 'you' });
      assert.equal(mail.subject, ACCOUNT_CHANGES[kind].subject);
      assert.match(mail.text, /If this was you, there is nothing more to do\./);
      assert.match(mail.text, /straight away/);
      assert.doesNotMatch(mail.html, /undefined|\[object Object\]|NaN/, kind);
    }
  });
});

// ------------------------------------------------- when mail cannot be sent ---

describe('when mail cannot be sent', () => {
  let broken;
  let brokenBase;

  before(async () => {
    // An outbox under a file cannot be created, so every send throws -- the
    // shape of a mail server that is refusing everything.
    broken = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        JWT_SECRET: 'r'.repeat(48),
        SECRET_KEY: 'b'.repeat(64),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        MAIL_DRIVER: 'file',
        MAIL_OUTBOX: '/dev/null/outbox',
        PUBLIC_BASE_URL: BASE_URL,
        MFA_REQUIRED: 'false',
        AUTH_RATE_LIMIT: '2000',
        LOGIN_ACCOUNT_RATE_LIMIT: '500',
      },
    });
    brokenBase = broken.base;
  });

  after(() => broken?.stop());

  const call = async (p, opts = {}) => {
    const saved = BASE;
    BASE = brokenBase;
    try {
      return await api(p, opts);
    } finally {
      BASE = saved;
    }
  };

  test('a change still succeeds, and the failure is logged without the message', async () => {
    const login = await call('/auth/login', { method: 'POST', body: { email: 'ops@platform.test', password: OLD }, ip: freshIp() });
    assert.equal(login.status, 200, login.text);
    const res = await call('/auth/change-password', {
      method: 'POST',
      token: login.body.token,
      body: { current_password: OLD, new_password: 'gravel-oboe-4412' },
    });
    assert.equal(res.status, 200, res.text);
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && !broken.output.join('').includes('[notice] password on staff 1')) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const log = broken.output.join('');
    assert.match(log, /\[notice\] password on staff 1 could not be emailed/);
    assert.ok(!log.includes('gravel-oboe-4412'));
  });

  test('"forgot password" answers the same when the email cannot go', async () => {
    const res = await call('/auth/forgot-password', { method: 'POST', body: { email: 'erin@acme.test' }, ip: freshIp() });
    assert.equal(res.status, 200);
    const unknown = await call('/auth/forgot-password', { method: 'POST', body: { email: 'nobody9@acme.test' }, ip: freshIp() });
    assert.equal(res.text, unknown.text);
  });
});

describe('a portal with no mail configured', () => {
  let quiet;
  before(async () => {
    quiet = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        JWT_SECRET: 'r'.repeat(48),
        SECRET_KEY: 'b'.repeat(64),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        MAIL_DRIVER: 'none',
        PUBLIC_BASE_URL: BASE_URL,
        MFA_REQUIRED: 'false',
      },
    });
  });
  after(() => quiet?.stop());

  test('does not offer the link, and still answers the request the same way', async () => {
    const config = await (await fetch(`${quiet.base}/auth/demo-accounts`)).json();
    assert.equal(config.forgot_password, false);
    const res = await fetch(`${quiet.base}/auth/forgot-password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'erin@acme.test' }),
    });
    assert.equal(res.status, 200);
  });
});
