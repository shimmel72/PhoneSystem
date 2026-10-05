import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';
import { allMail } from './helpers/mail.js';

/**
 * The phone-ready email carries the password the apps sign in with.
 *
 * The email address and password are what the mobile and desktop apps are
 * signed in to with, so the message that says "your phone is ready" has to
 * carry them -- and the server holds only a hash. So the temporary password
 * an administrator types is kept sealed on the account until the person
 * first signs in or chooses their own, and the phone-ready email carries it
 * while it is still the one they have. Afterwards it says to use the one
 * they know, because nothing here knows it any more.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let proc;
let BASE;
let token;
let outbox;

const api = async (p, { method = 'GET', body, tok = token } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'content-type': 'application/json', ...(tok ? { authorization: `Bearer ${tok}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

describe('the phone-ready email and the password', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-ready-'));
    const dbPath = path.join(dir, 'test.db');
    outbox = path.join(dir, 'outbox');
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         const pw = bcrypt.hashSync('test-password-1234', 4);
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'N','n')").run();
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
         db.prepare("INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id) VALUES (1,'admin@acme.com','Talia',?,'customer_admin',1,1)").run(pw);
         db.prepare("INSERT INTO plans (id,name,monthly_price_cents,max_extensions,status) VALUES (1,'Seat',1500,5,'active')").run();
         db.prepare("INSERT INTO dids (reseller_id,tenant_id,e164,status,destination_type) VALUES (1,1,'+12125550100','active','unrouted')").run();
         db.prepare("INSERT INTO dids (reseller_id,tenant_id,e164,status,destination_type) VALUES (1,1,'+12125550101','active','unrouted')").run();`,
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
        MFA_REQUIRED: 'false',
        MAIL_DRIVER: 'file',
        MAIL_OUTBOX: outbox,
        PUBLIC_BASE_URL: 'https://portal.example.com',
      },
    });
    BASE = proc.base;
    const login = await fetch(`${BASE}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@acme.com', password: 'test-password-1234' }),
    });
    token = (await login.json()).token;
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const mailsTo = (email) => allMail(outbox).filter((m) => (m.headers.to ?? '').includes(email));

  test('somebody who has not signed in yet gets the password they were given', async () => {
    const made = await api('/users', {
      method: 'POST',
      body: { name: 'Dana Whitfield', email: 'dana@acme.com', password: 'Welcome-to-Acme-1', role: 'customer_user', tenant_id: 1 },
    });
    assert.equal(made.status, 201, made.body.error);
    const welcome = mailsTo('dana@acme.com');
    assert.equal(welcome.length, 1);
    assert.match(welcome[0].text, /Welcome-to-Acme-1/);

    const did = (await api('/dids?tenantId=1')).body.data.find((d) => d.e164 === '+12125550100');
    const res = await api(`/people/${made.body.data.id}/service`, {
      method: 'POST',
      body: { extension: '1001', did_id: did.id, plan_id: 1 },
    });
    assert.equal(res.status, 201, res.body.error);

    const ready = mailsTo('dana@acme.com').find((m) => /phone is ready/i.test(m.subject));
    assert.ok(ready, 'a phone-ready email went out');
    assert.match(ready.text, /Password: +Welcome-to-Acme-1/);
    assert.match(ready.text, /mobile and desktop apps/);
    assert.match(ready.html, /Welcome-to-Acme-1/);
  });

  test('once they have signed in, the email says to use the password they know', async () => {
    const made = await api('/users', {
      method: 'POST',
      body: { name: 'Sam Vance', email: 'sam@acme.com', password: 'Welcome-to-Acme-2', role: 'customer_user', tenant_id: 1 },
    });
    assert.equal(made.status, 201, made.body.error);

    // Signing in is what spends the temporary password. A customer user is a
    // phone account, so it is the desktop app's door they sign in through.
    const login = await fetch(`${BASE}/auth/app/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'sam@acme.com', password: 'Welcome-to-Acme-2' }),
    });
    assert.equal(login.status, 200, await login.text());

    const did = (await api('/dids?tenantId=1')).body.data.find((d) => d.e164 === '+12125550101');
    const res = await api(`/people/${made.body.data.id}/service`, {
      method: 'POST',
      body: { extension: '1002', did_id: did.id, plan_id: 1 },
    });
    assert.equal(res.status, 201, res.body.error);

    const ready = mailsTo('sam@acme.com').find((m) => /phone is ready/i.test(m.subject));
    assert.ok(ready, 'a phone-ready email went out');
    assert.doesNotMatch(ready.text, /Welcome-to-Acme-2/, 'a password already used is nobody’s to repeat');
    assert.match(ready.text, /Password: +the one from your welcome email/);
  });

  test('the sealed password never leaves the account over the API', async () => {
    const people = (await api('/users?tenantId=1')).body.data ?? [];
    assert.ok(people.length >= 2);
    assert.doesNotMatch(JSON.stringify(people), /temp_password|Welcome-to-Acme/);
    const one = (await api('/users/1')).body;
    assert.doesNotMatch(JSON.stringify(one), /temp_password/);
  });
});
