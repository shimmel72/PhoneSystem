import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

/**
 * A reseller's technical staff: the same job, without the commercial side.
 *
 * The distinction is not rank. A technician provisions the same customers,
 * numbers and devices as the administrator they work for -- putting them a
 * rung lower would take that away too. What they do not get is quotes,
 * margin, and what a plan costs, and a reseller administrator can grant it
 * per person because in a small shop it is the same person doing both.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let proc;
let BASE;
const tokens = {};

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

const api = async (p, { method = 'GET', token, body } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

const login = async (email) =>
  (await api('/auth/login', { method: 'POST', body: { email, password: 'test-password-1234' } })).body.token;

describe('reseller technical accounts', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tech-'));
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
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'Northwind','northwind')").run();
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
         db.prepare("INSERT INTO plans (id,reseller_id,name,monthly_price_cents,wholesale_price_cents,max_extensions) VALUES (1,NULL,'Business',2995,1800,3)").run();
         const mk = db.prepare(\`INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id,can_price)
                                VALUES (?,?,?,?,?,?,?)\`);
         mk.run('super@x.com','S',pw,'super_admin',null,null,0);
         mk.run('admin@x.com','A',pw,'reseller_admin',1,null,0);
         mk.run('tech@x.com','T',pw,'reseller_tech',1,null,0);
         mk.run('techpricing@x.com','TP',pw,'reseller_tech',1,null,1);`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );

    const port = await freePort();
    BASE = `http://127.0.0.1:${port}/api`;
    proc = spawn(process.execPath, ['src/index.js'], {
      cwd: ROOT,
      env: { ...process.env, DB_PATH: dbPath, PORT: String(port), JWT_SECRET: 'a'.repeat(48), DEMO_MODE: 'false', SKIP_WEB_BUILD: '1', MFA_REQUIRED: 'false' },
      stdio: 'ignore',
    });
    for (let i = 0; i < 80; i++) {
      try { await fetch(`${BASE}/health`); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
    }
    tokens.super = await login('super@x.com');
    tokens.admin = await login('admin@x.com');
    tokens.tech = await login('tech@x.com');
    tokens.techPricing = await login('techpricing@x.com');
  });

  after(() => {
    proc?.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a technician does the technical work', async () => {
    // The point of the role. Same customers, same numbers, same devices.
    for (const p of ['/tenants', '/dids', '/extensions?tenantId=1', '/devices?tenantId=1']) {
      const res = await api(p, { token: tokens.tech });
      assert.equal(res.status, 200, `${p} was refused to a technician`);
    }
  });

  test('a technician sees no quotes, margin or cost', async () => {
    for (const p of ['/quotes', '/billing/reseller-earnings']) {
      assert.equal((await api(p, { token: tokens.tech })).status, 403, `${p} was readable`);
    }
    // Plans are readable -- assigning somebody a seat means knowing which --
    // but what the reseller pays for one is not in the answer.
    const plans = await api('/billing/plans', { token: tokens.tech });
    assert.equal(plans.status, 200);
    for (const p of plans.body.data) {
      assert.ok(!('wholesale_price_cents' in p), 'a technician was shown the wholesale price');
    }
  });

  test('a technician cannot price or quote', async () => {
    const made = await api('/billing/plans', {
      method: 'POST',
      token: tokens.tech,
      body: { name: 'Mine', monthly_price_cents: 1000, max_extensions: 2, source_plan_id: 1 },
    });
    assert.equal(made.status, 403);
    const quoted = await api('/quotes', { method: 'POST', token: tokens.tech, body: { customer_name: 'X' } });
    assert.equal(quoted.status, 403);
  });

  test('a reseller administrator can grant pricing, and then it works', async () => {
    const granted = await api('/billing/plans', { token: tokens.techPricing });
    assert.equal(granted.status, 200);
    assert.ok(
      granted.body.data.some((p) => 'wholesale_price_cents' in p),
      'a technician with pricing should see what a plan costs',
    );
    assert.equal((await api('/quotes', { token: tokens.techPricing })).status, 200);
  });

  test('a technician cannot make logins, or grant themselves pricing', async () => {
    // A login that can grant itself a capability does not really lack it.
    // Staff live in their own table now, so this is /staff rather than /users.
    const made = await api('/staff', {
      method: 'POST',
      token: tokens.tech,
      body: { name: 'X', email: 'x@x.com', password: 'test-password-1234', role: 'reseller_tech', reseller_id: 1 },
    });
    assert.equal(made.status, 403);

    const me = (await api('/staff', { token: tokens.admin })).body.data.find((u) => u.email === 'tech@x.com');
    const self = await api(`/staff/${me.id}`, { method: 'PATCH', token: tokens.tech, body: { can_price: true } });
    assert.equal(self.status, 403);
    const after = (await api('/staff', { token: tokens.admin })).body.data.find((u) => u.email === 'tech@x.com');
    assert.ok(!after.can_price, 'a technician granted themselves pricing');
  });

  test('a reseller administrator sees and manages their technicians', async () => {
    const staff = (await api('/staff', { token: tokens.admin })).body.data;
    const tech = staff.find((u) => u.email === 'tech@x.com');
    assert.ok(tech, 'a reseller administrator should see their technical staff');

    const granted = await api(`/staff/${tech.id}`, { method: 'PATCH', token: tokens.admin, body: { can_price: true } });
    assert.equal(granted.status, 200);
    assert.equal(granted.body.data.can_price, 1);

    await api(`/staff/${tech.id}`, { method: 'PATCH', token: tokens.admin, body: { can_price: false } });
  });

  test('neither a technician nor a reseller can reach trunks or rate decks', async () => {
    for (const token of [tokens.tech, tokens.admin]) {
      for (const p of ['/platform/trunks', '/platform/rate-decks']) {
        assert.equal((await api(p, { token })).status, 403, `${p} was readable`);
      }
    }
    // The platform still can.
    for (const p of ['/platform/trunks', '/platform/rate-decks']) {
      assert.equal((await api(p, { token: tokens.super })).status, 200);
    }
  });

  test('the security view is the platform operator\'s alone', async () => {
    // One jail protects every account on the switch, and the banned list is a
    // running account of who is attacking the platform. Neither belongs to a
    // reseller, and a technician provisioning phones has no use for it.
    for (const token of [tokens.tech, tokens.admin, tokens.techPricing]) {
      assert.equal(
        (await api('/system/security/bans', { token })).status,
        403,
        'the ban list was readable below the platform',
      );
    }
    const res = await api('/system/security/bans', { token: tokens.super });
    assert.equal(res.status, 200);
    // Reachable is not the same as readable: fail2ban is not installed here,
    // so the answer has to be an honest "cannot see it" rather than an empty
    // list, which would read as "nothing is being blocked".
    assert.equal(typeof res.body.data.available, 'boolean');
    if (!res.body.data.available) {
      assert.match(res.body.data.reason, /fail2ban/i);
      assert.ok(res.body.data.fix, 'an unavailable answer must say what to do about it');
    }
  });
});
