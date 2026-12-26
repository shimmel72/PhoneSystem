import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { startServer } from './helpers/server.js';

/**
 * Collections over the API: who may change the settings, download an
 * invoice as a PDF, and restrict an account's calling -- and what the
 * account itself is told.
 *
 *   the settings          the platform's alone; they all start off, and a
 *                         late fee switched on at nothing is refused
 *   the PDF               whoever can read the invoice, the account's own
 *                         people included; nobody else
 *   restricting calling   whoever bills the account, with pricing access --
 *                         never the account itself, never another reseller's
 *                         customer, not a Co-Op reseller -- recorded each
 *                         time; the account sees that it is restricted, not
 *                         the provider's note on why
 */

const ROOT = path.join(import.meta.dirname, '..');
let proc;
let BASE;
let dbPath;
const tokens = {};
let invoices;

const api = async (p, { token, method = 'GET', body } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const buffer = Buffer.from(await res.arrayBuffer());
  let json = {};
  try {
    json = JSON.parse(buffer.toString('utf8'));
  } catch {
    json = {};
  }
  return { status: res.status, body: json, buffer, headers: res.headers };
};
const peek = (sql, ...args) => {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare(sql).all(...args);
  } finally {
    db.close();
  }
};

describe('collections over the API', () => {
  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collapi-'));
    dbPath = path.join(dir, 'test.db');
    const env = {
      ...process.env,
      DB_PATH: dbPath,
      JWT_SECRET: 'a'.repeat(48),
      DEMO_MODE: 'false',
      SKIP_WEB_BUILD: '1',
      MFA_REQUIRED: 'false',
      MAIL_DRIVER: 'file',
      MAIL_OUTBOX: path.join(dir, 'outbox'),
      AUDIT_LOG_FILE: 'off',
      BILLING_AUTO: 'false',
      AUTO_APPLY: 'off',
    };
    delete env.PAYMENT_PROVIDER;
    delete env.INVOICE_EMAILS;

    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         const hash = bcrypt.hashSync('test-password-1234', 4);
         const coop = db.prepare("SELECT id FROM reseller_plans WHERE model = 'coop'").get().id;
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R1','r1'),(2,'R2','r2')").run();
         db.prepare("INSERT INTO resellers (id,name,slug,reseller_plan_id,coop_since) VALUES (3,'R3','r3',?,'2020-01-01')").run(coop);
         db.prepare("INSERT INTO plans (id,name,monthly_price_cents,wholesale_price_cents,max_extensions) VALUES (1,'Standard',2500,1500,25)").run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,plan_id,name,slug,sip_domain,billing_email,service_start,timezone)
                     VALUES (1,1,1,'Acme','acme','acme.x','billing@acme.example','2027-01-05','UTC'),
                            (2,2,1,'Other','other','other.x','billing@other.example','2027-01-05','UTC'),
                            (3,3,1,'Coop Customer','coopc','coopc.x','billing@coopc.example','2027-01-05','UTC')\`).run();
         const user = db.prepare(\`INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id,plan_id,can_price)
                                  VALUES (?,?,?,?,?,?,?,?)\`);
         user.run('super@x.com','S',hash,'super_admin',null,null,null,0);
         user.run('r1@x.com','R1',hash,'reseller_admin',1,null,null,0);
         user.run('tech@x.com','T1',hash,'reseller_tech',1,null,null,0);
         user.run('r2@x.com','R2',hash,'reseller_admin',2,null,null,0);
         user.run('r3@x.com','R3',hash,'reseller_admin',3,null,null,0);
         user.run('admin@acme.example','A',hash,'customer_admin',1,1,1,0);
         user.run('admin@other.example','O',hash,'customer_admin',2,2,1,0);
         const b = await import('./src/services/billing.js');
         console.log(JSON.stringify({ acme: b.generateInvoice(1, '2027-01-05').id, other: b.generateInvoice(2, '2027-01-05').id }));`,
      ],
      { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] },
    ).toString();
    invoices = JSON.parse(out.trim().split('\n').at(-1));

    proc = await startServer({ cwd: ROOT, env });
    BASE = proc.base;
    for (const [name, email] of Object.entries({
      super: 'super@x.com', r1: 'r1@x.com', tech: 'tech@x.com', r2: 'r2@x.com', r3: 'r3@x.com',
      acme: 'admin@acme.example', other: 'admin@other.example',
    })) {
      const res = await api('/auth/login', { method: 'POST', body: { email, password: 'test-password-1234' } });
      tokens[name] = res.body.token;
      assert.ok(tokens[name], `${email} could not sign in: ${JSON.stringify(res.body)}`);
    }
  });

  after(() => proc?.stop());

  test('the settings are the platform’s: they start off, and only it may read or change them', async () => {
    for (const who of ['r1', 'tech', 'acme']) {
      assert.equal((await api('/billing/collections/settings', { token: tokens[who] })).status, 403, who);
      assert.equal((await api('/billing/collections/settings', { token: tokens[who], method: 'PUT', body: { reminders: true } })).status, 403, who);
    }
    const got = await api('/billing/collections/settings', { token: tokens.super });
    assert.equal(got.status, 200);
    for (const key of ['invoice_emails', 'reminders', 'late_fee', 'auto_restrict']) assert.equal(got.body.data[key], false, key);
    assert.deepEqual(got.body.data.reminder_days, [3, 10, 20]);
    assert.equal(got.body.data.mail.configured, true);
    assert.equal(got.body.data.invoice_emails_effective, false);
  });

  test('a late fee switched on at nothing is refused, saying what to do; a good change is saved and recorded', async () => {
    const bad = await api('/billing/collections/settings', { token: tokens.super, method: 'PUT', body: { late_fee: true } });
    assert.equal(bad.status, 422);
    assert.match(bad.body.error, /Enter the late fee/);
    assert.equal((await api('/billing/collections/settings', { token: tokens.super, method: 'PUT', body: { reminder_days: [0] } })).status, 422);
    const good = await api('/billing/collections/settings', {
      token: tokens.super,
      method: 'PUT',
      body: { reminders: true, reminder_days: [20, 5, 5], remittance: '  Pay by transfer.  ' },
    });
    assert.equal(good.status, 200, JSON.stringify(good.body));
    assert.equal(good.body.data.reminders, true);
    assert.deepEqual(good.body.data.reminder_days, [5, 20]);
    assert.equal(good.body.data.remittance, 'Pay by transfer.');
    assert.ok(good.body.data.reminders_since);
    const [row] = peek("SELECT * FROM audit_log WHERE action = 'billing.collections_settings_changed' ORDER BY id DESC LIMIT 1");
    assert.ok(row);
    // Back off, as it ships, for the rest of the file.
    await api('/billing/collections/settings', { token: tokens.super, method: 'PUT', body: { reminders: false, remittance: '' } });
  });

  test('how to pay can be an address of several lines, and none of them reaches the phone system’s files', async () => {
    const put = (body) => api('/billing/collections/settings', { token: tokens.super, method: 'PUT', body });
    const saved = await put({ remittance: 'Example LLC\r\n123 Main St\rSuite 4\nexten => 911,1,Hangup()' });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.data.remittance, 'Example LLC\n123 Main St\nSuite 4\nexten => 911,1,Hangup()');
    // Only a line break is let in, and only there.
    assert.equal((await put({ remittance: 'a\u0000b' })).status, 422);
    assert.equal((await api('/tenants/1', { token: tokens.super, method: 'PATCH', body: { name: 'Acme\nexten => 1' } })).status, 422);

    // Every generated file, made from this database with those words in it.
    const etc = path.join(path.dirname(dbPath), 'etc');
    fs.mkdirSync(etc);
    execFileSync(process.execPath, [path.join(ROOT, '..', 'scripts', 'sync-asterisk.mjs'), '--no-reload'], {
      cwd: path.join(ROOT, '..'),
      env: { ...process.env, DB_PATH: dbPath, ASTERISK_ETC: etc, AUDIT_LOG_FILE: 'off' },
      stdio: 'pipe',
    });
    const files = fs.readdirSync(etc, { recursive: true }).map((f) => path.join(etc, String(f))).filter((f) => fs.statSync(f).isFile());
    assert.ok(files.length > 3);
    for (const f of files) assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /Main St|911,1,Hangup\(\)/, f);
    // And read while a file is being made, as anything that is ever pointed
    // at it from there would, it is one line.
    const { whileGenerating, guardConfigReads } = await import('../src/lib/config-safe.js');
    const own = new Database(':memory:');
    guardConfigReads(own);
    const read = whileGenerating(() => own.prepare("SELECT 'a' || char(10) || 'b' AS remittance").get().remittance);
    assert.doesNotMatch(read(), /[\r\n]/);
    await put({ remittance: '' });
  });

  test('the invoice PDF downloads for whoever can read the invoice, and nobody else', async () => {
    for (const who of ['acme', 'r1', 'tech', 'super']) {
      const res = await api(`/billing/invoices/${invoices.acme}/pdf`, { token: tokens[who] });
      assert.equal(res.status, 200, who);
      assert.equal(res.headers.get('content-type'), 'application/pdf');
      assert.match(res.headers.get('content-disposition'), /attachment; filename="INV-.*\.pdf"/);
      assert.equal(res.buffer.subarray(0, 8).toString('latin1'), '%PDF-1.4');
    }
    for (const who of ['other', 'r2']) {
      assert.equal((await api(`/billing/invoices/${invoices.acme}/pdf`, { token: tokens[who] })).status, 404, who);
    }
    assert.equal((await api(`/billing/invoices/${invoices.acme}/pdf`)).status, 401);
  });

  test('the account and other resellers cannot restrict its calling; a Co-Op reseller cannot either', async () => {
    const body = { restricted: true };
    for (const who of ['acme', 'tech']) {
      assert.equal((await api('/billing/collections/account/1/restriction', { token: tokens[who], method: 'PUT', body })).status, 403, who);
    }
    assert.equal((await api('/billing/collections/account/1/restriction', { token: tokens.r2, method: 'PUT', body })).status, 404);
    assert.equal((await api('/billing/collections/account/3/restriction', { token: tokens.r3, method: 'PUT', body })).status, 403);
    assert.equal(peek('SELECT count(*) AS n FROM tenants WHERE calling_restricted = 1')[0].n, 0);
  });

  test('restricting and lifting by hand: recorded, and the account sees that it is restricted but not the note', async () => {
    const on = await api('/billing/collections/account/1/restriction', {
      token: tokens.r1,
      method: 'PUT',
      body: { restricted: true, reason: 'Three months behind', notify: true },
    });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.equal(on.body.data.restricted, true);
    assert.equal(on.body.data.restricted_reason, 'Three months behind');
    assert.equal(on.body.data.notified.sent, true);
    const [tenant] = peek('SELECT * FROM tenants WHERE id = 1');
    assert.equal(tenant.calling_restricted, 1);
    assert.equal(tenant.restricted_by, 'r1@x.com');
    assert.equal(tenant.status, 'active', 'restricting is not suspending');
    assert.equal(peek("SELECT count(*) AS n FROM audit_log WHERE action = 'tenant.calling_restricted' AND tenant_id = 1")[0].n, 1);
    // Again: nothing changes, nothing more is recorded.
    await api('/billing/collections/account/1/restriction', { token: tokens.r1, method: 'PUT', body: { restricted: true } });
    assert.equal(peek("SELECT count(*) AS n FROM audit_log WHERE action = 'tenant.calling_restricted' AND tenant_id = 1")[0].n, 1);

    const seen = await api('/billing/collections/account', { token: tokens.acme });
    assert.equal(seen.status, 200);
    assert.equal(seen.body.data.restricted, true);
    assert.equal(seen.body.data.restricted_reason, undefined);
    assert.equal(seen.body.data.restricted_by, undefined);
    const self = await api('/tenants/1', { token: tokens.acme });
    if (self.status === 200) {
      const t = self.body.data ?? self.body;
      assert.equal(t.restricted_reason, undefined);
    }
    const staff = await api('/billing/collections/account?tenantId=1', { token: tokens.r1 });
    assert.equal(staff.body.data.restricted_reason, 'Three months behind');
    // Another account cannot look.
    assert.equal((await api('/billing/collections/account?tenantId=1', { token: tokens.r2 })).status, 404);

    const off = await api('/billing/collections/account/1/restriction', { token: tokens.r1, method: 'PUT', body: { restricted: false } });
    assert.equal(off.status, 200);
    assert.equal(off.body.data.restricted, false);
    assert.equal(peek('SELECT calling_restricted FROM tenants WHERE id = 1')[0].calling_restricted, 0);
    assert.equal(peek("SELECT count(*) AS n FROM audit_log WHERE action = 'tenant.calling_unrestricted' AND tenant_id = 1")[0].n, 1);
  });

  test('recording the payment lifts a restriction straight away', async () => {
    await api('/billing/collections/account/1/restriction', { token: tokens.r1, method: 'PUT', body: { restricted: true } });
    const paid = await api(`/billing/invoices/${invoices.acme}/pay`, { token: tokens.r1, method: 'POST', body: { method: 'check', reference: '1001' } });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(peek('SELECT calling_restricted FROM tenants WHERE id = 1')[0].calling_restricted, 0);
  });
});
