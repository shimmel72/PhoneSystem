import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * Platform and reseller staff are their own table, separate from the people
 * at a customer.
 *
 * They were one table with a role column, and every screen had to remember
 * which kind it was looking at: a reseller admin appeared in customer lists,
 * could be handed an extension, and occupied an address in a namespace shared
 * with every customer on the platform -- so one person could not be a reseller
 * here and a phone user there.
 *
 * The hazard the split introduces is the one these tests are mostly about:
 * both tables number from 1, so id 3 exists in each and means different
 * people. Anything that resolves an id without knowing its table will
 * eventually resolve it to the wrong person, and that failure is silent.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let proc;
let BASE;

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

const login = async (email, password = 'test-password-1234') => {
  const res = await api('/auth/login', { method: 'POST', body: { email, password } });
  return res;
};

describe('staff and customer accounts are separate', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'staff-'));
    const dbPath = path.join(dir, 'test.db');

    // Seeded the *old* way -- staff in `users` -- so the migration is what
    // produces the split, which is the case every existing install hits.
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         const pw = bcrypt.hashSync('test-password-1234', 4);
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'Northwind','northwind')").run();
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
         const mk = db.prepare(\`INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id)
                                VALUES (?,?,?,?,?,?)\`);
         mk.run('super@x.com','Sam Ops',pw,'super_admin',null,null);
         mk.run('rs@x.com','Rhea Solberg',pw,'reseller_admin',1,null);
         mk.run('admin@acme.com','Talia Moreau',pw,'customer_admin',1,1);
         mk.run('user@acme.com','Dana Whitfield',pw,'customer_user',1,1);
         // A reseller admin holding a line, which the split no longer allows.
         const rid = db.prepare("SELECT id FROM users WHERE email='rs@x.com'").get().id;
         db.prepare("INSERT INTO endpoint_users (tenant_id,user_id) VALUES (1,?)").run(rid);
         db.prepare("INSERT INTO extensions (tenant_id,user_id,number,display_name) VALUES (1,?,'1900','Rhea')").run(rid);
         // Now split them.
         migrate();`,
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
        // These tests sign the same address in more often in a few seconds
        // than a person does in a minute.
        LOGIN_ACCOUNT_RATE_LIMIT: '200',
        AUTH_RATE_LIMIT: '200',
      },
    });
    BASE = proc.base;
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the migration moves staff across and leaves customers alone', async () => {
    const staff = await login('super@x.com');
    assert.equal(staff.status, 200, staff.body.error);
    assert.equal(staff.body.user.is_staff, true);

    const customer = await login('admin@acme.com');
    assert.equal(customer.status, 200, customer.body.error);
    assert.equal(customer.body.user.is_staff, false);
    assert.equal(customer.body.user.tenant_id, 1);
  });

  test('a reseller no longer appears in a customer directory', async () => {
    // The whole reason for the split: staff sell and provision accounts, and
    // have no business showing up among the people who answer phones.
    const admin = await login('admin@acme.com');
    const users = await api('/users?tenantId=1', { token: admin.body.token });
    assert.equal(users.status, 200);
    assert.equal(
      users.body.data.filter((u) => u.email === 'rs@x.com').length,
      0,
      'a reseller admin is still listed among the customer’s people',
    );
  });

  test('a line a reseller held is released, not deleted', async () => {
    // Their extension keeps its number, its voicemail and its devices and
    // becomes a shared line somebody can reassign. Deleting it would take a
    // working number out of service during an upgrade.
    const admin = await login('admin@acme.com');
    const lines = await api('/extensions?tenantId=1', { token: admin.body.token });
    const line = lines.body.data.find((e) => e.number === '1900');
    assert.ok(line, 'the line was deleted rather than released');
    assert.equal(line.user_id, null);
  });

  test('the same address can be staff here and a phone user there', async () => {
    // Impossible while one table held both, and an ordinary thing to want:
    // somebody who resells the service and also has a desk phone at one of
    // their own customers.
    const staff = await login('super@x.com');
    const made = await api('/users', {
      method: 'POST',
      token: staff.body.token,
      body: {
        name: 'Rhea at Acme',
        email: 'rs@x.com',
        password: 'test-password-1234',
        role: 'customer_user',
        tenant_id: 1,
      },
    });
    assert.equal(made.status, 201, made.body.error);
  });

  test('an address that is both signs in to whichever account the password belongs to', async () => {
    // The operator who made themselves the administrator of their own
    // company's account. The portal looked the address up among staff and
    // stopped, so the customer account's password was compared with the
    // staff login's and refused as incorrect -- and resetting it did not
    // help, because the reset was of the account that was never looked at.
    const staff = await login('super@x.com');
    const made = await api('/users', {
      method: 'POST',
      token: staff.body.token,
      body: { name: 'Sam at Acme', email: 'super@x.com', password: 'acme-admin-password-77', role: 'customer_admin', tenant_id: 1 },
    });
    assert.equal(made.status, 201, made.body.error);

    // The customer account's own password opens the customer account.
    const asCustomer = await login('super@x.com', 'acme-admin-password-77');
    assert.equal(asCustomer.status, 200, JSON.stringify(asCustomer.body));
    assert.equal(asCustomer.body.user.role, 'customer_admin');
    assert.equal(asCustomer.body.user.tenant_id, 1);
    assert.equal(asCustomer.body.user.id, made.body.data.id);
    // And the session is that account's: it sees its own company, not the platform.
    const me = await api('/auth/me', { token: asCustomer.body.token });
    assert.equal(me.status, 200);
    assert.equal((me.body.user ?? me.body.data ?? me.body).role, 'customer_admin');
    assert.equal((await api('/resellers', { token: asCustomer.body.token })).status, 403);

    // The staff password still opens the staff login, and nothing else does.
    const asStaff = await login('super@x.com');
    assert.equal(asStaff.status, 200);
    assert.equal(asStaff.body.user.role, 'super_admin');
    assert.equal((await login('super@x.com', 'neither-of-them-1234')).status, 401);
    // Letter case in the address makes no difference to which is found.
    assert.equal((await login('SUPER@X.COM', 'acme-admin-password-77')).body.user?.role, 'customer_admin');

    // Each sign-in is recorded against the account that signed in.
    const Database = (await import('better-sqlite3')).default;
    const d = new Database(path.join(dir, 'test.db'), { readonly: true });
    try {
      const last = d.prepare("SELECT last_login_at FROM users WHERE id = ?").get(made.body.data.id);
      assert.ok(last.last_login_at, 'the customer account\'s sign-in was not recorded on it');
    } finally {
      d.close();
    }
  });

  test('where one password opens both, the portal signs in the staff login', async () => {
    // 'rs@x.com' is a reseller login and, from the test above, a phone user
    // at Acme with the same password. The portal is the staff login's door.
    const res = await login('rs@x.com');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.user.role, 'reseller_admin');
  });

  test('a token cannot be resolved against the wrong table', async () => {
    // Both tables number from 1. A token carrying only an id would resolve to
    // whichever table was looked in first, which is how somebody signs in as
    // a person they are not.
    const staff = await login('super@x.com');
    const me = await api('/auth/me', { token: staff.body.token });
    assert.equal(me.body.user.email, 'super@x.com');
    assert.equal(me.body.user.is_staff, true);
  });

  test('a session issued before the split is refused rather than guessed', async () => {
    // It carries an id with no table. Signing it out is a re-login after an
    // upgrade; honouring it could authenticate a reseller's token as an
    // unrelated customer who happens to hold the same id.
    const jwt = (await import('jsonwebtoken')).default;
    const old = jwt.sign(
      { sub: 1, email: 'super@x.com', role: 'super_admin', aud_kind: 'portal' },
      'a'.repeat(48),
      { expiresIn: '1h' },
    );
    const res = await api('/auth/me', { token: old });
    assert.equal(res.status, 401);
    assert.match(res.body.error, /sign in again/i);
  });

  test('changing a staff password does not touch the customer with that id', async () => {
    // UPDATE users ... WHERE id = <staff id> would set an unrelated person's
    // password and leave the staff member's unchanged. Both halves silent.
    const staff = await login('rs@x.com');
    assert.equal(staff.status, 200, staff.body.error);

    const changed = await api('/auth/change-password', {
      method: 'POST',
      token: staff.body.token,
      body: { current_password: 'test-password-1234', new_password: 'a-new-password-9876' },
    });
    assert.equal(changed.status, 200, changed.body.error);

    // The staff login moved.
    assert.equal((await login('rs@x.com', 'a-new-password-9876')).status, 200);
    // And every customer login still works.
    assert.equal((await login('admin@acme.com')).status, 200);
    assert.equal((await login('user@acme.com')).status, 403); // phone account, wrong door
  });

  /**
   * The login created alongside a reseller was still written to `users`
   * after staff moved out of it, so it authenticated and landed in the
   * customer portal -- and the staff migration moved it on the next
   * restart, so it half-worked in a way that changed under you.
   */
  test('the login lands in staff and can sign in', async () => {
    const staff = await login('super@x.com');
    const made = await api('/resellers', {
      method: 'POST',
      token: staff.body.token,
      body: {
        name: 'Eastwind',
        admin_email: 'owner@eastwind.com',
        admin_name: 'Ines Okafor',
        admin_password: 'test-password-1234',
      },
    });
    assert.equal(made.status, 201, made.body.error);

    const theirs = await login('owner@eastwind.com');
    assert.equal(theirs.status, 200, theirs.body.error);
    assert.equal(theirs.body.user.is_staff, true, 'the reseller login went to the wrong table');
    assert.equal(theirs.body.user.role, 'reseller_admin');
    assert.equal(theirs.body.user.reseller.name, 'Eastwind');
  });

  test('an address with no password is refused, not given a known one', async () => {
    // It used to default to the literal string "changeme123" -- a credential
    // that administers a book of customers, created by leaving a field blank
    // and never told to anybody.
    const staff = await login('super@x.com');
    const res = await api('/resellers', {
      method: 'POST',
      token: staff.body.token,
      body: { name: 'Southwind', admin_email: 'owner@southwind.com' },
    });
    assert.equal(res.status, 422);
    assert.equal((await login('owner@southwind.com', 'changeme123')).status, 401);
  });

  // -------------------------------------------- the reseller's own sign-in ---

  test('a reseller carries its logins, so they can be edited where it is', async () => {
    // A reseller is an account and is set up like one, which means its
    // sign-in belongs on its own screen. Before this the only way to see
    // whether a reseller even had a login was a staff directory somewhere
    // else -- and a reseller with none is a company that cannot sign in,
    // which nothing said out loud.
    const staff = await login('super@x.com');
    const T = staff.body.token;

    const one = await api('/resellers/1', { token: T });
    assert.equal(one.status, 200);
    assert.ok(Array.isArray(one.body.data.logins), 'a reseller should carry its logins');
    assert.ok(
      one.body.data.logins.some((l) => l.email === 'rs@x.com'),
      'the reseller admin moved across by the split should be listed on the reseller',
    );

    // Never the hash. It is a credential, and this payload is fetched by
    // anybody who can look at the reseller.
    assert.ok(
      !JSON.stringify(one.body.data.logins).includes('password_hash'),
      'the reseller payload is carrying a password hash',
    );
  });

  test('the platform can change a reseller login and set its password', async () => {
    const staff = await login('super@x.com');
    const T = staff.body.token;
    const before = await api('/resellers/1', { token: T });
    const login_id = before.body.data.logins.find((l) => l.email === 'rs@x.com').id;

    const renamed = await api(`/staff/${login_id}`, {
      method: 'PATCH',
      token: T,
      body: { email: 'rhea@northwind.com' },
    });
    assert.equal(renamed.status, 200, renamed.body.error);

    const after = await api('/resellers/1', { token: T });
    assert.ok(
      after.body.data.logins.some((l) => l.email === 'rhea@northwind.com'),
      'the new address should show on the reseller',
    );

    const pw = await api(`/staff/${login_id}/reset-password`, {
      method: 'POST',
      token: T,
      body: { password: 'a-brand-new-password' },
    });
    assert.equal(pw.status, 200);

    // The point of all of it: they can get in with what was just set, and
    // not with what it replaced.
    assert.equal((await login('rhea@northwind.com', 'a-brand-new-password')).status, 200);
    // Not `=== 401`: several sign-ins this close together trip the login
    // throttle, and a 429 is a refusal too. The claim is that the old
    // password does not get anybody in, which is what this says.
    assert.notEqual(
      (await login('rhea@northwind.com', 'test-password-1234')).status,
      200,
      'the password it replaced still works',
    );
  });
});
