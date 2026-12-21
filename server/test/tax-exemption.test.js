import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { startServer } from './helpers/server.js';
import { allMail } from './helpers/mail.js';

/**
 * Tax-exempt accounts.
 *
 *   on the invoice      each kind of tax is exempted on its own, only in the
 *                       state that issued the certificate, only while it is
 *                       in date on the day the invoice is made -- and an
 *                       account without one is billed exactly as before
 *   the certificate     a PDF, PNG or JPEG of at most 5 MB; read by the
 *                       platform, the account's reseller and the account's
 *                       administrators, and by nobody else
 *   who sets it         the platform and the reseller with pricing access;
 *                       never the account itself
 *   the warning         once, 30 days before the certificate runs out
 */

const ROOT = path.join(import.meta.dirname, '..');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n', 'latin1');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);

let db;
let billing;
let tax;
let ex;
let pdf;
let outbox;
let nextId = 100;

const codes = (invoiceId) =>
  db.prepare('SELECT code FROM invoice_surcharges WHERE invoice_id = ? ORDER BY id').all(invoiceId).map((r) => r.code);
const at = (iso) => new Date(`${iso}T15:00:00Z`);

/** An Ohio account, billed line by line, with two people on a $25 plan. */
function account({ state = 'OH', county = 'Jefferson' } = {}) {
  const id = nextId++;
  db.prepare(
    `INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,timezone,service_start,billing_state,billing_county)
     VALUES (?,1,?,?,?,'UTC','2027-01-05',?,?)`,
  ).run(id, `Acct ${id}`, `acct-${id}`, `a${id}.x`, state, county);
  for (let i = 0; i < 2; i++) {
    db.prepare(
      `INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id,plan_id,account_kind)
       VALUES (?,?,'x','customer_user',1,?,1,'phone')`,
    ).run(`u${i}@a${id}.x`, `U${i}`, id);
  }
  return id;
}
const exempt = (id, body) =>
  ex.saveExemption(id, { certificate_number: 'EX-123', issuing_state: 'OH', ...body }, { by: 'test' });
const invoice = (id, now = at('2027-01-05')) => billing.generateInvoice(id, '2027-01-05', { now });

describe('exemptions on the invoice', () => {
  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taxex-'));
    outbox = path.join(dir, 'outbox');
    Object.assign(process.env, {
      DB_PATH: path.join(dir, 'test.db'),
      MAIL_DRIVER: 'file',
      MAIL_OUTBOX: outbox,
      AUDIT_LOG_FILE: 'off',
      AUTO_APPLY: 'off',
      ALERT_EMAIL: 'ops@platform.test',
    });
    delete process.env.PAYMENT_PROVIDER;
    delete process.env.INVOICE_EMAILS;
    const dbmod = await import('../src/db/index.js');
    db = dbmod.db;
    dbmod.migrate();
    billing = await import('../src/services/billing.js');
    tax = await import('../src/services/tax.js');
    ex = await import('../src/services/tax-exemptions.js');
    pdf = await import('../src/services/invoice-pdf.js');
    db.prepare("INSERT INTO resellers (id,name,slug,support_email) VALUES (1,'R1','r1','help@r1.example')").run();
    db.prepare("INSERT INTO plans (id,name,monthly_price_cents,max_extensions) VALUES (1,'Standard',2500,25)").run();
  });

  test('an account with no exemption is billed exactly what the tax table says, with nothing new on it', () => {
    const id = account();
    const inv = invoice(id);
    const rated = tax.taxOn({ state: 'OH', county: 'Jefferson', subtotalCents: inv.subtotal_cents, seats: 2 });
    assert.equal(inv.tax_cents, rated.total_cents);
    assert.equal(inv.total_cents, inv.subtotal_cents + rated.total_cents);
    assert.deepEqual(codes(inv.id), rated.lines.map((l) => l.code));
    const row = db.prepare('SELECT tax_exempt_cents, tax_exemption FROM invoices WHERE id = ?').get(inv.id);
    assert.deepEqual({ ...row }, { tax_exempt_cents: 0, tax_exemption: '' });
    // An exemption record with nothing ticked changes nothing either.
    const twin = account();
    exempt(twin, { exempt_sales: false });
    const same = invoice(twin);
    assert.equal(same.tax_cents, inv.tax_cents);
    assert.deepEqual(codes(same.id), codes(inv.id));
  });

  test('each kind is exempted on its own, and only that kind', () => {
    const plain = invoice(account());
    const lines = Object.fromEntries(
      db.prepare('SELECT code, amount_cents FROM invoice_surcharges WHERE invoice_id = ?').all(plain.id).map((l) => [l.code, l.amount_cents]),
    );
    const cases = [
      [{ exempt_sales: true }, ['OH:sales', 'OH:county:Jefferson'], /Exempt from sales and communications tax under certificate EX-123 \(OH\)/],
      [{ exempt_e911: true }, ['OH:e911'], /Exempt from 911 fees/],
      [{ exempt_usf: true }, ['US:fusf'], /Exempt from universal service funds/],
      [{ exempt_sales: true, exempt_e911: true, exempt_usf: true }, Object.keys(lines), /sales and communications tax, 911 fees and universal service funds/],
    ];
    for (const [body, gone, note] of cases) {
      const id = account();
      exempt(id, body);
      const inv = invoice(id);
      const off = gone.reduce((t, c) => t + lines[c], 0);
      assert.equal(inv.subtotal_cents, plain.subtotal_cents, 'service is never touched');
      assert.equal(inv.tax_cents, plain.tax_cents - off, JSON.stringify(body));
      assert.equal(inv.total_cents, inv.subtotal_cents + inv.tax_cents);
      assert.deepEqual(codes(inv.id), Object.keys(lines).filter((c) => !gone.includes(c)), JSON.stringify(body));
      const row = db.prepare('SELECT tax_exempt_cents, tax_exemption FROM invoices WHERE id = ?').get(inv.id);
      assert.equal(row.tax_exempt_cents, off);
      assert.match(row.tax_exemption, note);
    }
  });

  test('911 and USF start off, and a certificate from another state exempts nothing of this one', () => {
    const id = account();
    exempt(id, { exempt_sales: true });
    const row = ex.exemptionRow(id);
    assert.equal(row.exempt_e911, 0);
    assert.equal(row.exempt_usf, 0);

    const elsewhere = account();
    exempt(elsewhere, { exempt_sales: true, exempt_e911: true, issuing_state: 'TX' });
    const plain = invoice(account());
    const inv = invoice(elsewhere);
    assert.equal(inv.tax_cents, plain.tax_cents);
    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(elsewhere);
    assert.ok(ex.describeExemption(tenant, at('2027-01-05')).warnings.some((w) => /from TX but the account is billed in OH/.test(w)));
  });

  test('exempting anything needs the certificate number and its state', () => {
    const id = account();
    assert.throws(() => ex.saveExemption(id, { exempt_sales: true, issuing_state: 'OH' }), (e) => e.status === 422 && /certificate number/.test(e.message));
    assert.throws(() => ex.saveExemption(id, { exempt_sales: true, certificate_number: 'X' }), (e) => e.status === 422 && /state/.test(e.message));
    assert.ok(!ex.exemptionRow(id), 'nothing saved');
  });

  test('a save changes only what it was sent; a field left out keeps what is stored', () => {
    const id = account();
    exempt(id, { exempt_sales: true, expires_on: '2028-06-30', note: 'blanket' });
    const plain = invoice(account());
    // A note on its own is not a request to end the exemption.
    ex.saveExemption(id, { note: 'renewal asked for' }, { by: 'test' });
    let row = ex.exemptionRow(id);
    assert.equal(row.exempt_sales, 1);
    assert.equal(row.certificate_number, 'EX-123');
    assert.equal(row.issuing_state, 'OH');
    assert.equal(row.expires_on, '2028-06-30');
    assert.equal(row.note, 'renewal asked for');
    assert.ok(invoice(id).tax_cents < plain.tax_cents, 'still exempt on the next invoice');
    // Adding a kind leaves the others as they were.
    ex.saveExemption(id, { exempt_usf: true });
    row = ex.exemptionRow(id);
    assert.deepEqual([row.exempt_sales, row.exempt_e911, row.exempt_usf], [1, 0, 1]);
    // An expiry date sent as null or empty is cleared; sent as nothing, it stays.
    ex.saveExemption(id, { expires_on: null });
    assert.equal(ex.exemptionRow(id).expires_on, null);
    ex.saveExemption(id, { expires_on: '2029-01-31' });
    ex.saveExemption(id, { expires_on: '' });
    assert.equal(ex.exemptionRow(id).expires_on, null);
    // Ending it is still a matter of saying so, and the certificate is kept.
    ex.saveExemption(id, { exempt_sales: false, exempt_usf: false });
    row = ex.exemptionRow(id);
    assert.deepEqual([row.exempt_sales, row.exempt_e911, row.exempt_usf], [0, 0, 0]);
    assert.equal(row.certificate_number, 'EX-123');
    // Clearing the certificate number of a live exemption is still refused.
    exempt(id, { exempt_sales: true });
    assert.throws(() => ex.saveExemption(id, { certificate_number: '' }), (e) => e.status === 422 && /certificate number/.test(e.message));
    assert.equal(ex.exemptionRow(id).certificate_number, 'EX-123');
  });

  test('an expired certificate stops the exemption on invoices made after it ran out, and not before', () => {
    const id = account();
    exempt(id, { exempt_sales: true, expires_on: '2027-01-31' });
    const plain = invoice(account());
    const before = billing.generateInvoice(id, '2027-01-05', { now: at('2027-01-31') });
    assert.ok(before.tax_cents < plain.tax_cents, 'still in force on its last day');
    billing.deleteInvoice(before.id);
    const afterwards = billing.generateInvoice(id, '2027-01-05', { now: at('2027-02-01') });
    assert.equal(afterwards.tax_cents, plain.tax_cents);
    assert.equal(db.prepare('SELECT tax_exemption FROM invoices WHERE id = ?').get(afterwards.id).tax_exemption, '');
    // And an invoice already made keeps what it was made with.
    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(id);
    assert.equal(ex.describeExemption(tenant, at('2027-02-01')).status, 'expired');
    assert.equal(ex.describeExemption(tenant, at('2027-01-10')).status, 'expiring');
  });

  test('where the state has no rates on file, a sales exemption from that state takes off the flat fallback', () => {
    const id = account({ state: 'ZZ', county: '' });
    const plain = billing.usageSummary(account({ state: 'ZZ', county: '' }));
    exempt(id, { exempt_sales: true, issuing_state: 'ZZ' });
    const summary = billing.usageSummary(id);
    assert.ok(plain.tax_cents > 0);
    assert.equal(summary.tax_cents, 0);
    assert.equal(summary.tax_exempt_cents, plain.tax_cents);
    assert.match(summary.tax_exemption, /EX-123 \(ZZ\)/);
    assert.equal(plain.tax_exemption, '');
  });

  test('the invoice PDF says what was not charged, and only on an exempt invoice', () => {
    const id = account();
    exempt(id, { exempt_sales: true, expires_on: '2028-06-30' });
    const raw = pdf.invoicePdf(invoice(id).id).content.toString('latin1');
    assert.ok(raw.includes('Exempt from sales and communications tax under certificate EX-123 \\(OH\\), valid to 2028-06-30.'));
    const plainRaw = pdf.invoicePdf(invoice(account()).id).content.toString('latin1');
    assert.ok(!plainRaw.includes('Exempt from'));
  });

  test('the certificate: a PDF, PNG or JPEG of at most 5 MB, each upload kept', () => {
    const id = account();
    assert.throws(() => ex.storeCertificate(id, { buffer: Buffer.alloc(0) }), (e) => e.status === 422);
    assert.throws(
      () => ex.storeCertificate(id, { buffer: Buffer.concat([PDF, Buffer.alloc(ex.CERTIFICATE_MAX_BYTES)]) }),
      (e) => e.status === 413 && /over 5 MB/.test(e.message),
    );
    assert.throws(() => ex.storeCertificate(id, { buffer: Buffer.from('<html>not a certificate</html>'), filename: 'c.pdf' }), (e) => e.status === 422);
    const first = ex.storeCertificate(id, { buffer: PDF, filename: '../../etc/Cert "2027".pdf', by: 'test' });
    assert.equal(first.content_type, 'application/pdf');
    assert.equal(first.filename, 'Cert 2027.pdf');
    const second = ex.storeCertificate(id, { buffer: PNG, filename: 'scan.jpg' });
    assert.equal(second.content_type, 'image/png');
    assert.equal(second.filename, 'scan.png', 'named for what it is, not what it was called');
    assert.equal(ex.currentCertificate(id).id, second.id);
    assert.equal(db.prepare('SELECT count(*) AS n FROM tax_exemption_certificates WHERE tenant_id = ?').get(id).n, 2);
  });

  test('the owner is warned once, 30 days before the certificate runs out', async () => {
    db.prepare('UPDATE tax_exemptions SET expires_on = NULL').run();
    const id = account();
    exempt(id, { exempt_sales: true, expires_on: '2027-03-31' });
    const early = await ex.runExemptionWarnings({ now: at('2027-02-15') });
    assert.equal(early.warned.length, 0, '44 days out is too early');
    const due = await ex.runExemptionWarnings({ now: at('2027-03-05') });
    assert.deepEqual(due.warned.map((w) => w.tenant_id), [id]);
    assert.deepEqual(due.warned[0].to, ['help@r1.example', 'ops@platform.test']);
    const again = await ex.runExemptionWarnings({ now: at('2027-03-06') });
    assert.equal(again.warned.length, 0, 'once per certificate');
    const mail = allMail(outbox).filter((m) => m.text.includes('EX-123') && /expir/i.test(m.subject));
    assert.equal(mail.length, 1);
    // A renewed certificate is warned about in its own turn.
    exempt(id, { exempt_sales: true, expires_on: '2028-03-31' });
    assert.equal((await ex.runExemptionWarnings({ now: at('2028-03-10') })).warned.length, 1);
  });
});

// --------------------------------------------------------------- the API ---

let proc;
let BASE;
let dbPath;
const tokens = {};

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
  const handle = new Database(dbPath, { readonly: true });
  try {
    return handle.prepare(sql).all(...args);
  } finally {
    handle.close();
  }
};

describe('exemptions over the API', () => {
  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taxexapi-'));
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
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         const hash = bcrypt.hashSync('test-password-1234', 4);
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R1','r1'),(2,'R2','r2')").run();
         db.prepare("INSERT INTO plans (id,name,monthly_price_cents,max_extensions) VALUES (1,'Standard',2500,25)").run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,plan_id,name,slug,sip_domain,billing_state,timezone)
                     VALUES (1,1,1,'Acme','acme','acme.x','OH','UTC'),(2,2,1,'Other','other','other.x','TX','UTC')\`).run();
         const user = db.prepare(\`INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id,plan_id,can_price)
                                  VALUES (?,?,?,?,?,?,?,?)\`);
         user.run('super@x.com','S',hash,'super_admin',null,null,null,0);
         user.run('r1@x.com','R1',hash,'reseller_admin',1,null,null,0);
         user.run('tech@x.com','T1',hash,'reseller_tech',1,null,null,0);
         user.run('r2@x.com','R2',hash,'reseller_admin',2,null,null,0);
         user.run('admin@acme.example','A',hash,'customer_admin',1,1,1,0);
         user.run('admin@other.example','O',hash,'customer_admin',2,2,1,0);`,
      ],
      { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    proc = await startServer({ cwd: ROOT, env });
    BASE = proc.base;
    for (const [name, email] of Object.entries({
      super: 'super@x.com', r1: 'r1@x.com', tech: 'tech@x.com', r2: 'r2@x.com',
      acme: 'admin@acme.example', other: 'admin@other.example',
    })) {
      const res = await api('/auth/login', { method: 'POST', body: { email, password: 'test-password-1234' } });
      tokens[name] = res.body.token;
      assert.ok(tokens[name], `${email} could not sign in: ${JSON.stringify(res.body)}`);
    }
  });

  after(() => proc?.stop());

  test('an account starts with no exemption, and other resellers and accounts may not look', async () => {
    const got = await api('/tenants/1/tax-exemption', { token: tokens.super });
    assert.equal(got.status, 200);
    assert.equal(got.body.data.status, 'none');
    assert.equal(got.body.data.exempt_e911, false);
    assert.equal(got.body.data.exempt_usf, false);
    assert.equal((await api('/tenants/1/tax-exemption', { token: tokens.r2 })).status, 404);
    assert.equal((await api('/tenants/1/tax-exemption', { token: tokens.other })).status, 404);
  });

  test('only the platform and the account’s reseller with pricing access may set it; never the account', async () => {
    const body = { exempt_sales: true, certificate_number: 'OH-5501', issuing_state: 'oh', expires_on: '2099-12-31', note: 'blanket' };
    for (const who of ['acme', 'tech']) {
      assert.equal((await api('/tenants/1/tax-exemption', { token: tokens[who], method: 'PUT', body })).status, 403, who);
    }
    assert.equal((await api('/tenants/1/tax-exemption', { token: tokens.r2, method: 'PUT', body })).status, 404);
    const bad = await api('/tenants/1/tax-exemption', { token: tokens.r1, method: 'PUT', body: { exempt_sales: true } });
    assert.equal(bad.status, 422);
    assert.match(bad.body.error, /certificate number/);
    const saved = await api('/tenants/1/tax-exemption', { token: tokens.r1, method: 'PUT', body });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.data.issuing_state, 'OH');
    assert.equal(saved.body.data.applies, true);
    const [row] = peek("SELECT * FROM audit_log WHERE action = 'tenant.tax_exemption_saved' AND tenant_id = 1");
    assert.ok(row, 'recorded');
    assert.deepEqual(JSON.parse(row.detail).exempt, ['sales']);
  });

  test('the account’s administrator sees what it is exempt from, without the provider’s note', async () => {
    const got = await api('/tenants/1/tax-exemption', { token: tokens.acme });
    assert.equal(got.status, 200);
    assert.equal(got.body.data.certificate_number, 'OH-5501');
    assert.equal(got.body.data.note, undefined);
    assert.equal(got.body.data.updated_by, undefined);
    assert.equal(got.body.data.warnings, undefined);
    assert.equal((await api('/tenants/1/tax-exemption', { token: tokens.super })).body.data.note, 'blanket');
  });

  test('uploading the certificate: limited in size and kind, and only by those who may set the exemption', async () => {
    const document = PDF.toString('base64');
    for (const who of ['acme', 'tech']) {
      assert.equal((await api('/tenants/1/tax-exemption/certificate', { token: tokens[who], method: 'POST', body: { document } })).status, 403, who);
    }
    assert.equal((await api('/tenants/1/tax-exemption/certificate', { token: tokens.r2, method: 'POST', body: { document } })).status, 404);
    const big = Buffer.concat([PDF, Buffer.alloc(5 * 1024 * 1024)]).toString('base64');
    const tooBig = await api('/tenants/1/tax-exemption/certificate', { token: tokens.r1, method: 'POST', body: { document: big } });
    assert.equal(tooBig.status, 413);
    assert.match(tooBig.body.error, /over 5 MB/);
    const wrong = await api('/tenants/1/tax-exemption/certificate', {
      token: tokens.r1, method: 'POST', body: { document: Buffer.from('MZ not a pdf at all').toString('base64'), filename: 'cert.pdf' },
    });
    assert.equal(wrong.status, 422);
    assert.equal(peek('SELECT count(*) AS n FROM tax_exemption_certificates')[0].n, 0);
    const good = await api('/tenants/1/tax-exemption/certificate', {
      token: tokens.r1, method: 'POST', body: { document, filename: 'Acme exemption.pdf' },
    });
    assert.equal(good.status, 201, JSON.stringify(good.body));
    assert.equal(good.body.data.certificate.filename, 'Acme exemption.pdf');
    assert.equal(good.body.data.certificate.content, undefined, 'the file is never in the JSON');
    assert.equal(peek("SELECT count(*) AS n FROM audit_log WHERE action = 'tenant.tax_certificate_uploaded'")[0].n, 1);
  });

  test('the certificate is read by the platform, the reseller and the account’s administrators; nobody else', async () => {
    for (const who of ['super', 'r1', 'tech', 'acme']) {
      const res = await api('/tenants/1/tax-exemption/certificate', { token: tokens[who] });
      assert.equal(res.status, 200, who);
      assert.equal(res.headers.get('content-type'), 'application/pdf');
      assert.match(res.headers.get('content-disposition'), /^attachment; filename="Acme exemption\.pdf"$/);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.match(res.headers.get('cache-control'), /no-store/);
      assert.deepEqual(res.buffer, PDF);
    }
    for (const who of ['r2', 'other']) {
      assert.equal((await api('/tenants/1/tax-exemption/certificate', { token: tokens[who] })).status, 404, who);
    }
    assert.equal((await api('/tenants/1/tax-exemption/certificate')).status, 401);
    assert.equal((await api('/tenants/2/tax-exemption/certificate', { token: tokens.super })).status, 404, 'none uploaded');
  });

  test('the account’s billing estimate shows the exemption', async () => {
    const usage = await api('/billing/usage', { token: tokens.acme });
    assert.equal(usage.status, 200);
    assert.match(usage.body.data?.tax_exemption ?? usage.body.tax_exemption, /certificate OH-5501 \(OH\)/);
  });

  test('a PUT with only some fields changes only those, and leaves the exemption in force', async () => {
    const res = await api('/tenants/1/tax-exemption', { token: tokens.super, method: 'PUT', body: { note: 'just a note' } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.exempt_sales, true);
    assert.equal(res.body.data.certificate_number, 'OH-5501');
    assert.equal(res.body.data.issuing_state, 'OH');
    assert.equal(res.body.data.expires_on, '2099-12-31');
    assert.equal(res.body.data.note, 'just a note');
    assert.equal(res.body.data.applies, true);
    const [row] = peek("SELECT detail FROM audit_log WHERE action = 'tenant.tax_exemption_saved' AND tenant_id = 1 ORDER BY id DESC LIMIT 1");
    assert.deepEqual(JSON.parse(row.detail).exempt, ['sales']);
    const usage = await api('/billing/usage', { token: tokens.acme });
    assert.match(usage.body.data?.tax_exemption ?? usage.body.tax_exemption, /certificate OH-5501 \(OH\)/);
  });
});
