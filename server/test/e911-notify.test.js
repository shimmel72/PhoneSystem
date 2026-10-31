import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * The on-site notification, set from the Emergency page.
 *
 * Kari's Law: somebody at the site is told the moment 911 is dialled, so
 * they can meet the responders. The value is one place the switch's
 * notify-911.sh can deliver to -- an email address, or an extension to ring
 * with the spoken alert -- and it is checked on the way in, because a typo
 * here is a 911 call nobody was told about.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let proc;
let BASE;
const tokens = {};

const api = async (p, { token, method = 'GET', body } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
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

describe('the on-site 911 notification', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e911-notify-'));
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
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
         const mk = db.prepare('INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id,account_kind) VALUES (?,?,?,?,?,?,?)');
         mk.run('c@x.com','C',pw,'customer_admin',1,1,'portal');`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );
    proc = await startServer({
      cwd: ROOT,
      env: { ...process.env, DB_PATH: dbPath, JWT_SECRET: 'a'.repeat(48), DEMO_MODE: 'false', SKIP_WEB_BUILD: '1', MFA_REQUIRED: 'false' },
    });
    BASE = proc.base;
    for (const [who, email] of [['admin', 'c@x.com']]) {
      const res = await fetch(`${BASE}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password: 'test-password-1234' }),
      });
      tokens[who] = (await res.json()).token;
    }
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('starts unset, and the coverage says so', async () => {
    const cov = await api('/e911/coverage', { token: tokens.admin });
    assert.equal(cov.status, 200, cov.text);
    assert.equal(cov.body.data.emergency_notify, '');
  });

  test('an account administrator sets an email address, and the page sees it', async () => {
    const r = await api('/tenants/1', { token: tokens.admin, method: 'PATCH', body: { emergency_notify: 'frontdesk@acme.example' } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.data.emergency_notify, 'frontdesk@acme.example');
    const cov = await api('/e911/coverage', { token: tokens.admin });
    assert.equal(cov.body.data.emergency_notify, 'frontdesk@acme.example');
  });

  test('or an extension to ring', async () => {
    const r = await api('/tenants/1', { token: tokens.admin, method: 'PATCH', body: { emergency_notify: '100' } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.data.emergency_notify, '100');
  });

  test('anything else is refused by name, now rather than on the day', async () => {
    // The last three have an @ in them and used to pass. The value is put on
    // a command line on the switch, so a backtick or $( ) in it was a command.
    for (const bad of ['front desk', 'frontdesk@acme', '+12165550123', 'a@b.c, d@e.f', 'x`id`@acme.example', 'a$(id)@acme.example', 'a@acme.example;id']) {
      const r = await api('/tenants/1', { token: tokens.admin, method: 'PATCH', body: { emergency_notify: bad } });
      assert.equal(r.status, 422, `${bad}: ${r.text}`);
      assert.match(JSON.stringify(r.body), /emergency_notify/);
    }
  });

  test('blank switches it off', async () => {
    const r = await api('/tenants/1', { token: tokens.admin, method: 'PATCH', body: { emergency_notify: '' } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.data.emergency_notify, '');
  });
});
