import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

/**
 * The people behind an account, as distinct from the logins on it.
 *
 * The whole reason this is a separate table is that the two overlap much less
 * than a portal usually assumes -- the person who pays has never signed in,
 * and the IT company managing the handsets is not an employee. So the tests
 * that matter are the ones that keep the two apart: a contact with no login is
 * ordinary, and having a login is not evidence of authority.
 *
 * The other one is the callback rule. A contact who can authorise a port-out
 * with no email and no phone is an authority nobody can check, which is worse
 * than no record at all -- it looks like diligence.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let proc;
let BASE;
let token;

const api = async (p, { method = 'GET', body } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

describe('account contacts', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'contacts-'));
    const dbPath = path.join(dir, 'test.db');

    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         const pw = bcrypt.hashSync('test-password-1234', 4);
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO users (email,name,password_hash,role)
                     VALUES ('s@x.com','S',?,'super_admin')\`).run(pw);
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain)
                     VALUES (1,1,'Acme','acme','acme.example.com')\`).run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain)
                     VALUES (2,1,'Other','other','other.example.com')\`).run();
         db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id)
                     VALUES (50,'c@acme.com','Cara',?,'customer_admin',1,1)\`).run(pw);
         db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id)
                     VALUES (51,'d@other.com','Dev',?,'customer_admin',1,2)\`).run(pw);`,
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
        // Not a test about the second factor. Enrolment is required platform-wide
        // by default now, and it would hold every sign-in below at the enrol
        // step -- see mfaRequirement() in middleware/auth.js.
        MFA_REQUIRED: 'false',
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
    token = (
      await api('/auth/login', { method: 'POST', body: { email: 's@x.com', password: 'test-password-1234' } })
    ).body.token;
  });

  after(() => {
    proc?.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a contact with no login is ordinary', async () => {
    // The person who pays the bill has usually never signed in. Requiring a
    // login would either give them access they do not need or lose them.
    const made = await api('/contacts?tenantId=1', {
      method: 'POST',
      body: {
        name: 'Pat Accounts',
        title: 'Bookkeeper',
        email: 'pat@acme.com',
        roles: ['billing'],
        authority: 'info',
      },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.data.user_id, null);
    assert.deepEqual(made.body.data.roles, ['billing']);
  });

  test('one person can be several things', async () => {
    // Forcing a single role means the same name entered three times.
    const made = await api('/contacts?tenantId=1', {
      method: 'POST',
      body: {
        name: 'Sam Facilities',
        phone: '+13035551212',
        roles: ['technical', 'emergency'],
        authority: 'changes',
      },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.deepEqual(made.body.data.roles.sort(), ['emergency', 'technical']);
  });

  test('authority to change things needs a way to check it came from them', async () => {
    // An authority nobody can call back to verify is worse than no record --
    // it looks like diligence.
    const bad = await api('/contacts?tenantId=1', {
      method: 'POST',
      body: { name: 'Anonymous Authoriser', authority: 'contract' },
    });
    assert.equal(bad.status, 422);
    assert.match(bad.body.error ?? '', /email address or a phone number/);

    // The same person with no authority is fine -- a name on file is allowed
    // to be just a name.
    const ok = await api('/contacts?tenantId=1', {
      method: 'POST',
      body: { name: 'Just A Name', authority: 'none' },
    });
    assert.equal(ok.status, 201);
  });

  test('a login can be linked, and only to one contact', async () => {
    const first = await api('/contacts?tenantId=1', {
      method: 'POST',
      body: { name: 'Cara', email: 'c@acme.com', user_id: 50, authority: 'contract' },
    });
    assert.equal(first.status, 201, JSON.stringify(first.body));

    const dup = await api('/contacts?tenantId=1', {
      method: 'POST',
      body: { name: 'Cara again', email: 'c2@acme.com', user_id: 50, authority: 'info' },
    });
    assert.equal(dup.status, 409);
  });

  test("another account's login cannot be linked", async () => {
    const bad = await api('/contacts?tenantId=1', {
      method: 'POST',
      body: { name: 'Wrong company', email: 'd@other.com', user_id: 51 },
    });
    assert.equal(bad.status, 422);
    assert.match(bad.body.error ?? '', /not on this account/);
  });

  test('only one contact is primary, and moving it is one act', async () => {
    const list = (await api('/contacts?tenantId=1')).body.data;
    const a = list.find((c) => c.name === 'Pat Accounts');
    const b = list.find((c) => c.name === 'Sam Facilities');

    await api(`/contacts/${a.id}`, { method: 'PATCH', body: { is_primary: true } });
    let now = (await api('/contacts?tenantId=1')).body.data;
    assert.equal(now.filter((c) => c.is_primary).length, 1);
    assert.ok(now.find((c) => c.id === a.id).is_primary);

    // Setting somebody else primary clears the first, rather than refusing
    // because two would be primary for an instant.
    await api(`/contacts/${b.id}`, { method: 'PATCH', body: { is_primary: true } });
    now = (await api('/contacts?tenantId=1')).body.data;
    assert.equal(now.filter((c) => c.is_primary).length, 1);
    assert.ok(now.find((c) => c.id === b.id).is_primary);
  });

  test('the primary is listed first', async () => {
    // Support reads the top of this list under time pressure.
    const list = (await api('/contacts?tenantId=1')).body.data;
    assert.ok(list[0].is_primary, 'the primary contact is not first');
  });

  test('contacts belong to their account and nobody else', async () => {
    const mine = (await api('/contacts?tenantId=1')).body.data;
    const theirs = (await api('/contacts?tenantId=2')).body.data;
    assert.ok(mine.length > 0);
    assert.equal(theirs.length, 0, "another account's contacts leaked");
  });

  test('removing a contact leaves the login alone', async () => {
    // A contact record is not the person's access. Deleting the note that
    // Cara may authorise a port-out must not delete Cara's ability to sign in.
    const list = (await api('/contacts?tenantId=1')).body.data;
    const linked = list.find((c) => c.user_id === 50);
    const gone = await api(`/contacts/${linked.id}`, { method: 'DELETE' });
    assert.equal(gone.status, 200);

    const users = (await api('/users?tenantId=1')).body.data;
    assert.ok(
      users.some((u) => u.id === 50),
      'deleting a contact removed the login',
    );
  });
});
