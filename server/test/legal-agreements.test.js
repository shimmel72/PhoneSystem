import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * The agreements in docs/legal, served to the platform operator and to
 * nobody else. They are the operator's contracts with resellers and the
 * terms it puts to customers; a reseller reading the other reseller
 * agreement, or a customer reading the wholesale one, learns the
 * operator's terms of trade.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let proc;
let BASE;
const tokens = {};

const api = async (p, { token, method = 'GET' } = {}) => {
  const res = await fetch(`${BASE}${p}`, { method, headers: { authorization: `Bearer ${token}` } });
  const text = await res.text();
  let body = {};
  try {
    body = JSON.parse(text);
  } catch {
    body = {};
  }
  return { status: res.status, body, text, headers: res.headers };
};

describe('the agreements', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agreements-'));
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
         const mk = db.prepare('INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id) VALUES (?,?,?,?,?,?)');
         mk.run('s@x.com','S',pw,'super_admin',null,null);
         mk.run('r@x.com','R',pw,'reseller_admin',1,null);
         mk.run('c@x.com','C',pw,'customer_admin',1,1);`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );
    proc = await startServer({
      cwd: ROOT,
      env: { ...process.env, DB_PATH: dbPath, JWT_SECRET: 'a'.repeat(48), DEMO_MODE: 'false', SKIP_WEB_BUILD: '1', MFA_REQUIRED: 'false' },
    });
    BASE = proc.base;
    for (const [who, email] of [['super', 's@x.com'], ['reseller', 'r@x.com'], ['customer', 'c@x.com']]) {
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

  test('the platform operator sees every one, each present on disk', async () => {
    const r = await api('/platform/agreements', { token: tokens.super });
    assert.equal(r.status, 200, r.text);
    const slugs = r.body.data.map((a) => a.slug);
    assert.deepEqual(slugs, [
      'master-service-agreement',
      'customer-service-agreement',
      'reseller-agreement-co-op',
      'reseller-agreement-revenue-share',
      'reseller-agreement-wholesale',
      'privacy-policy',
      'acceptable-use-policy',
      'business-associate-agreement',
    ]);
    assert.ok(r.body.data.every((a) => a.available && a.updated_at && a.bytes > 1000), JSON.stringify(r.body.data));
  });

  test('a reseller or a customer is refused, list and document alike', async () => {
    for (const who of ['reseller', 'customer']) {
      assert.equal((await api('/platform/agreements', { token: tokens[who] })).status, 403, who);
      assert.equal((await api('/platform/agreements/reseller-agreement-wholesale', { token: tokens[who] })).status, 403, who);
      assert.equal((await api('/platform/agreements/reseller-agreement-wholesale.md', { token: tokens[who] })).status, 403, who);
    }
    assert.equal((await api('/platform/agreements')).status, 401);
  });

  test('a document comes back as its text, and downloads as a file', async () => {
    const r = await api('/platform/agreements/reseller-agreement-wholesale', { token: tokens.super });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.data.title, 'Reseller Agreement: Wholesale');
    assert.match(r.body.data.markdown, /^# Reseller Agreement: Wholesale/);
    assert.match(r.body.data.markdown, /FCC and state regulatory compliance/);

    const dl = await api('/platform/agreements/reseller-agreement-wholesale.md', { token: tokens.super });
    assert.equal(dl.status, 200);
    assert.match(dl.headers.get('content-type'), /text\/markdown/);
    assert.match(dl.headers.get('content-disposition'), /attachment; filename="reseller-agreement-wholesale\.md"/);
    assert.equal(dl.text, r.body.data.markdown);
  });

  test('only the named agreements are served: no other file in the folder, and nothing outside it', async () => {
    for (const slug of ['README', '..%2F..%2Fpackage.json', '../../package.json', 'x', 'customer-service-agreement.txt']) {
      const r = await api(`/platform/agreements/${slug}`, { token: tokens.super });
      assert.equal(r.status, 404, `${slug} -> ${r.status}`);
    }
  });
});
