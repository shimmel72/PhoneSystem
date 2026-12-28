import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { startServer } from './helpers/server.js';

/**
 * Charges, credits, usage and payment references over the API: who may put
 * money on a bill or take it off, and what everybody else is told.
 *
 *   adding a charge or a credit   whoever bills the account, with pricing
 *                                 access -- never the account itself, never
 *                                 another reseller's customer, and not a
 *                                 Co-Op reseller, whose customers the
 *                                 platform bills
 *   removing a charge             while it waits, and not once it is billed
 *   reading them                  the account too: it is its bill
 *   usage                         set on a plan by the platform alone; its
 *                                 detail is a CSV whoever reads the invoice
 *                                 can download
 *   recording a payment           with the cheque number or transfer id the
 *                                 person typed, and as before without one
 */

const ROOT = path.join(import.meta.dirname, '..');
let proc;
let BASE;
let dbPath;
const tokens = {};
let firstInvoice;

const api = async (p, { token, method = 'GET', body } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = {};
  try {
    json = JSON.parse(text);
  } catch {
    json = { text };
  }
  return { status: res.status, body: json, type: res.headers.get('content-type') ?? '', text };
};
const peek = (sql, ...args) => {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare(sql).all(...args);
  } finally {
    db.close();
  }
};

describe('charges, credits and usage over the API', () => {
  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acctbillapi-'));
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
    };
    delete env.BILLING_PRORATION;
    delete env.PAYMENT_PROVIDER;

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
                            (3,3,1,'Coop Customer','coopc','coopc.x','billing@coopc.example','2027-01-05','UTC'),
                            (4,1,1,'Gone','gone','gone.x','billing@gone.example','2027-01-05','UTC')\`).run();
         db.prepare("UPDATE tenants SET status = 'cancelled', cancelled_on = '2027-01-01' WHERE id = 4").run();
         const user = db.prepare(\`INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id,plan_id,can_price)
                                  VALUES (?,?,?,?,?,?,?,?)\`);
         user.run('super@x.com','S',hash,'super_admin',null,null,null,0);
         user.run('r1@x.com','R1',hash,'reseller_admin',1,null,null,0);
         user.run('tech@x.com','T1',hash,'reseller_tech',1,null,null,0);
         user.run('r2@x.com','R2',hash,'reseller_admin',2,null,null,0);
         user.run('r3@x.com','R3',hash,'reseller_admin',3,null,null,0);
         user.run('admin@acme.example','A',hash,'customer_admin',1,1,1,0);
         user.run('admin@other.example','O',hash,'customer_admin',2,2,1,0);
         user.run('admin@coopc.example','C',hash,'customer_admin',3,3,1,0);
         // A call in the period the March invoice bills usage for.
         db.prepare("INSERT INTO cdrs (tenant_id,uniqueid,calldate,src,dst,direction,billsec,cost_cents) VALUES (1,'c1','2027-02-20 10:00:00','100','12125550100','outbound',120,80)").run();
         const b = await import('./src/services/billing.js');
         console.log(JSON.stringify({ first: b.generateInvoice(1, '2027-01-05').id }));`,
      ],
      { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] },
    ).toString();
    firstInvoice = JSON.parse(out.trim().split('\n').at(-1)).first;

    proc = await startServer({ cwd: ROOT, env });
    BASE = proc.base;
    for (const [name, email] of Object.entries({
      super: 'super@x.com', r1: 'r1@x.com', tech: 'tech@x.com', r2: 'r2@x.com', r3: 'r3@x.com',
      acme: 'admin@acme.example', other: 'admin@other.example', coopc: 'admin@coopc.example',
    })) {
      const res = await api('/auth/login', { method: 'POST', body: { email, password: 'test-password-1234' } });
      tokens[name] = res.body.token;
      assert.ok(tokens[name], `${email} could not sign in: ${JSON.stringify(res.body)}`);
    }
  });

  after(() => proc?.stop());

  const charge = { tenant_id: 1, description: 'Installation', unit_cents: 15000 };

  test('a customer cannot put a charge or a credit on its own bill, and a technician without pricing cannot either', async () => {
    for (const who of ['acme', 'tech']) {
      assert.equal((await api('/billing/charges', { token: tokens[who], method: 'POST', body: charge })).status, 403, who);
      assert.equal((await api('/billing/credits', { token: tokens[who], method: 'POST', body: { tenant_id: 1, amount_cents: 500, reason: 'Please' } })).status, 403, who);
      assert.equal((await api(`/billing/invoices/${firstInvoice}/apply-credit`, { token: tokens[who], method: 'POST', body: {} })).status, 403, who);
    }
    assert.equal(peek('SELECT count(*) AS n FROM billing_charges')[0].n, 0);
    assert.equal(peek('SELECT count(*) AS n FROM account_credits')[0].n, 0);
  });

  test('another reseller\u2019s customer is not found, a Co-Op customer is the platform\u2019s to bill, and a cancelled one is not billed again', async () => {
    assert.equal((await api('/billing/charges', { token: tokens.r2, method: 'POST', body: charge })).status, 404);
    const coop = await api('/billing/charges', { token: tokens.r3, method: 'POST', body: { ...charge, tenant_id: 3 } });
    assert.equal(coop.status, 403);
    assert.match(coop.body.error, /Co-Op/);
    const gone = await api('/billing/charges', { token: tokens.r1, method: 'POST', body: { ...charge, tenant_id: 4 } });
    assert.equal(gone.status, 409);
    assert.match(gone.body.error, /cancelled/);
    // The platform bills the Co-Op customer, and says what of it is the platform's.
    const platform = await api('/billing/charges', { token: tokens.super, method: 'POST', body: { ...charge, tenant_id: 3, wholesale_cents: 6000 } });
    assert.equal(platform.status, 201, JSON.stringify(platform.body));
    assert.equal(platform.body.data.wholesale_cents, 6000);
    const tooMuch = await api('/billing/charges', { token: tokens.super, method: 'POST', body: { ...charge, tenant_id: 3, wholesale_cents: 99999 } });
    assert.equal(tooMuch.status, 422);
  });

  test('a reseller charges its own customer, keeps all of it, and cannot say otherwise', async () => {
    const refused = await api('/billing/charges', { token: tokens.r1, method: 'POST', body: { ...charge, wholesale_cents: 100 } });
    assert.equal(refused.status, 403);
    const bad = await api('/billing/charges', { token: tokens.r1, method: 'POST', body: { tenant_id: 1, description: '', unit_cents: 0 } });
    assert.equal(bad.status, 422);

    const made = await api('/billing/charges', { token: tokens.r1, method: 'POST', body: { ...charge, quantity: 1, taxable: false } });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.data.wholesale_cents, 0);
    assert.equal(made.body.data.taxable, false);
    assert.equal(made.body.data.pending, true);
    const audit = peek("SELECT * FROM audit_log WHERE action = 'charge.added' AND tenant_id = 1");
    assert.equal(audit.length, 1);

    // The account reads it: it is on its next bill.
    const mine = await api('/billing/charges', { token: tokens.acme });
    assert.equal(mine.status, 200);
    assert.deepEqual(mine.body.data.map((c) => [c.description, c.amount_cents, c.pending]), [['Installation', 15000, true]]);
    // What it is worth to the platform is the reseller's business, not theirs.
    assert.equal('wholesale_cents' in mine.body.data[0], false);
    assert.equal('wholesale_cents' in (await api('/billing/charges?tenantId=1', { token: tokens.r1 })).body.data[0], true);
    const usage = await api('/billing/usage', { token: tokens.acme });
    assert.equal(usage.body.data.pending_charges_cents, 15000);
    assert.equal(usage.body.data.credit_cents, 0);
    // And another account does not.
    assert.equal((await api('/billing/charges?tenantId=1', { token: tokens.other })).body.data.length, 0);
  });

  test('a waiting charge can be removed; once billed it stays', async () => {
    const extra = await api('/billing/charges', { token: tokens.r1, method: 'POST', body: { tenant_id: 1, description: 'Typed twice', unit_cents: 500 } });
    assert.equal((await api(`/billing/charges/${extra.body.data.id}`, { token: tokens.r2, method: 'DELETE' })).status, 404);
    assert.equal((await api(`/billing/charges/${extra.body.data.id}`, { token: tokens.acme, method: 'DELETE' })).status, 403);
    assert.equal((await api(`/billing/charges/${extra.body.data.id}`, { token: tokens.r1, method: 'DELETE' })).status, 200);
    assert.equal(peek("SELECT count(*) AS n FROM audit_log WHERE action = 'charge.removed'")[0].n, 1);

    const run = await api('/billing/invoices/generate', { token: tokens.r1, method: 'POST', body: { tenant_id: 1, period_start: '2027-02-05' } });
    assert.equal(run.status, 200, JSON.stringify(run.body));
    const [inv] = run.body.data.created;
    const detail = (await api(`/billing/invoices/${inv.id}`, { token: tokens.acme })).body.data;
    assert.deepEqual(detail.items.map((i) => [i.kind, i.description]), [['recurring', 'Standard - 1 user, all inclusive'], ['onetime', 'Installation']]);

    const [billed] = (await api('/billing/charges?tenantId=1', { token: tokens.r1 })).body.data;
    assert.equal(billed.pending, false);
    assert.equal(billed.invoice_number, inv.number);
    const refused = await api(`/billing/charges/${billed.id}`, { token: tokens.r1, method: 'DELETE' });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /Void that invoice/);
  });

  test('an invoice tells the account what it owes, not what it costs its provider', async () => {
    const mine = (await api(`/billing/invoices/${firstInvoice}`, { token: tokens.acme })).body.data;
    assert.doesNotMatch(JSON.stringify(mine), /wholesale|margin|discount_pct|provisioning|processor_customer|telnyx/);
    assert.equal(mine.tenant.name, 'Acme');
    assert.equal(mine.reseller.name, 'R1');
    assert.equal(mine.items[0].amount_cents, 2500);
    const theirs = (await api(`/billing/invoices/${firstInvoice}`, { token: tokens.r1 })).body.data;
    assert.equal(theirs.items[0].wholesale_cents, 1500);
    const tech = (await api(`/billing/invoices/${firstInvoice}`, { token: tokens.tech })).body.data;
    assert.equal('wholesale_cents' in tech.items[0], false, 'nor to staff without the pricing permission');
  });

  test('credit: issued by whoever bills, read by the account, applied to an issued invoice like a payment', async () => {
    const issued = await api('/billing/credits', { token: tokens.super, method: 'POST', body: { tenant_id: 1, amount_cents: 1000, reason: 'Outage on Feb 2' } });
    assert.equal(issued.status, 201, JSON.stringify(issued.body));
    assert.equal(issued.body.data.funded_by, 'platform');
    const theirs = await api('/billing/credits', { token: tokens.r1, method: 'POST', body: { tenant_id: 1, amount_cents: 250, reason: 'Sorry for the wait' } });
    assert.equal(theirs.body.data.funded_by, 'reseller');
    assert.equal((await api('/billing/credits', { token: tokens.r1, method: 'POST', body: { tenant_id: 1, amount_cents: 250, reason: '' } })).status, 422);

    const mine = (await api('/billing/credits', { token: tokens.acme })).body.data;
    assert.equal(mine.balance_cents, 1250);
    // Who paid for it, and what it takes off the buy price, are between the
    // platform and the reseller. Named one by one, so a figure added to a
    // credit later is not handed to the account by default.
    for (const c of mine.credits) {
      assert.deepEqual(Object.keys(c).sort(), ['amount_cents', 'created_at', 'id', 'reason', 'remaining_cents', 'used_cents']);
    }
    for (const body of [issued.body, theirs.body, (await api('/billing/credits?tenantId=1', { token: tokens.tech })).body]) {
      assert.doesNotMatch(JSON.stringify(body), /buy_cents/);
    }
    assert.equal((await api('/billing/credits?tenantId=1', { token: tokens.other })).body.data.balance_cents, 0);

    const before = (await api(`/billing/invoices/${firstInvoice}`, { token: tokens.r1 })).body.data;
    assert.equal(before.credit_cents, 1250);
    const applied = await api(`/billing/invoices/${firstInvoice}/apply-credit`, { token: tokens.r1, method: 'POST', body: {} });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    const after = (await api(`/billing/invoices/${firstInvoice}`, { token: tokens.acme })).body.data;
    assert.deepEqual(after.payments.map((p) => [p.method, p.amount_cents]), [['credit', 1000], ['credit', 250]]);
    assert.equal(after.credit_cents, 0);
    assert.equal(peek("SELECT count(*) AS n FROM audit_log WHERE action = 'credit.applied'")[0].n, 1);
    assert.equal(peek("SELECT count(*) AS n FROM audit_log WHERE action = 'credit.issued'")[0].n, 2);
  });

  test('a recorded payment keeps the reference and method typed, and without one is recorded as before', async () => {
    const typed = await api(`/billing/invoices/${firstInvoice}/pay`, {
      token: tokens.r1, method: 'POST', body: { amount_cents: 100, method: 'check', reference: 'Cheque 1042' },
    });
    assert.equal(typed.status, 200, JSON.stringify(typed.body));
    const plain = await api(`/billing/invoices/${firstInvoice}/pay`, { token: tokens.r1, method: 'POST', body: { amount_cents: 100 } });
    assert.equal(plain.status, 200);
    const rows = peek("SELECT method, reference FROM payments WHERE invoice_id = ? AND method != 'credit' ORDER BY id", firstInvoice);
    assert.deepEqual(rows[0], { method: 'check', reference: 'Cheque 1042' });
    assert.equal(rows[1].method, 'card');
    assert.match(rows[1].reference, /^ch_/);
    const audit = peek("SELECT detail FROM audit_log WHERE action = 'invoice.paid' ORDER BY id")[0];
    assert.match(audit.detail, /Cheque 1042/);
    assert.equal((await api(`/billing/invoices/${firstInvoice}/pay`, { token: tokens.r1, method: 'POST', body: { method: 'bitcoin' } })).status, 422);
  });

  test('usage is set on a plan by the platform alone; when billed its detail downloads as a CSV', async () => {
    const reseller = await api('/billing/plans/1', { token: tokens.r1, method: 'PATCH', body: { usage_billed: true } });
    assert.ok([403, 404].includes(reseller.status), String(reseller.status));
    const set = await api('/billing/plans/1', { token: tokens.super, method: 'PATCH', body: { usage_billed: true, call_markup_pct: 25 } });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.equal(set.body.data.usage_billed, 1);

    const run = await api('/billing/invoices/generate', { token: tokens.r1, method: 'POST', body: { tenant_id: 1, period_start: '2027-03-05' } });
    const [inv] = run.body.data.created;
    const detail = (await api(`/billing/invoices/${inv.id}`, { token: tokens.acme })).body.data;
    const usage = detail.items.find((i) => i.kind === 'usage');
    assert.equal(usage.description, 'Calls - 1 call, 2 minutes: Feb 5, 2027 – Mar 5, 2027');
    assert.equal(usage.amount_cents, 100);
    assert.equal(detail.usage_records, 1);

    const csv = await api(`/billing/invoices/${inv.id}/usage.csv`, { token: tokens.acme });
    assert.equal(csv.status, 200);
    assert.match(csv.type, /text\/csv/);
    const rows = csv.text.trim().split('\r\n');
    assert.equal(rows.length, 2);
    assert.equal(rows[1], `${inv.number},Call,2027-02-20 10:00:00,12125550100,120,1.0000`);
    assert.equal((await api(`/billing/invoices/${inv.id}/usage.csv`, { token: tokens.other })).status, 404);

    // Turned off again, nothing more is billed.
    await api('/billing/plans/1', { token: tokens.super, method: 'PATCH', body: { usage_billed: false } });
    assert.equal(peek('SELECT usage_billed FROM plans WHERE id = 1')[0].usage_billed, 0);
  });

  test('voiding an invoice gives back the credit applied to it, and keeps the money that was paid', async () => {
    const before = (await api('/billing/credits?tenantId=1', { token: tokens.r1 })).body.data.balance_cents;
    const voided = await api(`/billing/invoices/${firstInvoice}/void`, { token: tokens.r1, method: 'POST' });
    assert.equal(voided.status, 200, JSON.stringify(voided.body));
    assert.equal(voided.body.data.status, 'void');
    const rows = peek('SELECT method, amount_cents, status FROM payments WHERE invoice_id = ? ORDER BY id', firstInvoice);
    assert.deepEqual(
      rows.map((p) => [p.method, p.amount_cents, p.status]),
      [
        ['credit', 1000, 'reversed'], ['credit', 250, 'reversed'], ['check', 100, 'succeeded'], ['card', 100, 'succeeded'],
        // The $2.00 that really arrived is not left on a bill nobody owes.
        ['to_credit', -200, 'succeeded'],
      ],
    );
    const after = (await api('/billing/credits?tenantId=1', { token: tokens.r1 })).body.data.balance_cents;
    assert.equal(after, before + 1250);
    // The account still owes its March bill, so the $2.00 went straight to it.
    const moved = peek("SELECT p.amount_cents, i.status FROM payments p JOIN invoices i ON i.id = p.invoice_id WHERE p.method = 'credit' AND p.status = 'succeeded' AND p.tenant_id = 1");
    assert.deepEqual(moved.map((p) => [p.amount_cents, p.status]), [[200, 'open']]);
    const audit = peek("SELECT detail FROM audit_log WHERE action = 'invoice.voided' ORDER BY id DESC")[0];
    assert.match(audit.detail, /"credit_returned_cents":1250/);
    assert.match(audit.detail, /"payment_credited_cents":200/);
  });

  test('paying more than is owed says what was kept, and records what arrived', async () => {
    const made = await api('/billing/invoices/generate', { token: tokens.r2, method: 'POST', body: { tenant_id: 2, period_start: '2027-05-05' } });
    const inv = made.body.data.created[0];
    const paid = await api(`/billing/invoices/${inv.id}/pay`, { token: tokens.r2, method: 'POST', body: { amount_cents: 99999, method: 'check', reference: '88' } });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.data.status, 'paid');
    assert.equal(paid.body.data.credited_cents, 99999 - inv.total_cents);
    const credits = (await api('/billing/credits?tenantId=2', { token: tokens.r2 })).body.data;
    assert.equal(credits.balance_cents, 99999 - inv.total_cents);
    assert.equal(credits.credits[0].funded_by, 'customer');
    const shown = (await api(`/billing/invoices/${inv.id}`, { token: tokens.r2 })).body.data;
    assert.deepEqual(shown.payments.map((p) => [p.method, p.amount_cents]), [['check', 99999], ['to_credit', inv.total_cents - 99999]]);
    assert.equal(shown.stranded_cents, 0);
    const audit = peek("SELECT detail FROM audit_log WHERE action = 'invoice.paid' ORDER BY id DESC")[0];
    assert.match(audit.detail, new RegExp(`"credited_cents":${99999 - inv.total_cents}`));

    // Twice is refused, and so is keeping what was already kept, a part of a
    // cent, and anybody else asking.
    assert.equal((await api(`/billing/invoices/${inv.id}/pay`, { token: tokens.r2, method: 'POST', body: { amount_cents: 99999 } })).status, 409);
    assert.equal((await api(`/billing/invoices/${inv.id}/keep-as-credit`, { token: tokens.r2, method: 'POST', body: {} })).status, 409);
    assert.equal((await api(`/billing/invoices/${inv.id}/keep-as-credit`, { token: tokens.r1, method: 'POST', body: {} })).status, 404);
    assert.equal((await api(`/billing/invoices/${inv.id}/keep-as-credit`, { token: tokens.other, method: 'POST', body: {} })).status, 403);
    assert.equal((await api(`/billing/invoices/${inv.id}/pay`, { token: tokens.r2, method: 'POST', body: { amount_cents: 10.5 } })).status, 422);

    // The next bill is paid from it, without anybody pressing anything.
    const next = (await api('/billing/invoices/generate', { token: tokens.r2, method: 'POST', body: { tenant_id: 2, period_start: '2027-06-05' } })).body.data.created[0];
    assert.equal(next.status, 'paid');
  });

  test('money returned and a payment undone: by whoever bills the account, and nobody else', async () => {
    const post = (p, token, body = {}) => api(p, { token: tokens[token], method: 'POST', body });
    const make = async (token, tenant, period) =>
      (await post('/billing/invoices/generate', token, { tenant_id: tenant, period_start: period })).body.data.created[0];
    const inv = await make('r1', 1, '2027-08-05');
    const paid = await post(`/billing/invoices/${inv.id}/pay`, 'r1', { amount_cents: 50000, method: 'check', reference: '9' });
    assert.equal(paid.body.data.status, 'paid', JSON.stringify(paid.body));
    const list = (await api('/billing/credits?tenantId=1', { token: tokens.r1 })).body.data;
    const credit = list.credits.find((c) => c.funded_by === 'customer' && c.remaining_cents > 1000);
    assert.deepEqual(list.returns, []);

    const back = { amount_cents: 1000, returned_on: '2026-12-01', method: 'check', reference: 'chq 12' };
    const url = `/billing/credits/${credit.id}/return`;
    for (const [who, want] of [['r2', 404], ['r3', 404], ['acme', 403], ['other', 403], ['tech', 403]]) {
      assert.equal((await post(url, who, back)).status, want, who);
    }
    for (const bad of [{ amount_cents: 0 }, { amount_cents: 1.5 }, { amount_cents: 9_999_999 }, { returned_on: '2026-02-30' }, { returned_on: '2026-13-45' }, { returned_on: '2999-01-01' }, { method: 'bitcoin' }]) {
      assert.equal((await post(url, 'r1', { ...back, ...bad })).status, 422, JSON.stringify(bad));
    }
    const made = await post(url, 'r1', back);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    // The account reads that some was returned, not who wrote it down or how.
    const own = (await api('/billing/credits', { token: tokens.acme })).body.data;
    assert.equal(own.credits.find((c) => c.id === credit.id).returned_cents, 1000);
    assert.ok(!('returns' in own));

    const payment = peek("SELECT id FROM payments WHERE invoice_id = ? AND method = 'check'", inv.id)[0].id;
    const undo = `/billing/payments/${payment}/undo`;
    for (const [who, want] of [['r2', 404], ['r3', 404], ['acme', 403]]) {
      assert.equal((await post(undo, who, { reason: 'wrong' })).status, want, who);
    }
    assert.equal((await post(undo, 'r1', {})).status, 422, 'it has to say why');
    const refused = await post(undo, 'r1', { reason: 'Typed wrongly' });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error.message ?? refused.body.error, /recorded as returned to the customer/);

    const wrongCredit = await post(`/billing/credits/${credit.id + 1000}/returns/${made.body.data.id}/undo`, 'r1');
    assert.equal(wrongCredit.status, 404);
    assert.equal((await post(`/billing/credits/${credit.id}/returns/${made.body.data.id}/undo`, 'r2')).status, 404);
    assert.equal((await post(`/billing/credits/${credit.id}/returns/${made.body.data.id}/undo`, 'r1')).status, 200);
    const undone = await post(undo, 'r1', { reason: 'Typed wrongly' });
    assert.equal(undone.status, 200, JSON.stringify(undone.body));
    assert.ok(undone.body.data.owed.some((i) => i.number === inv.number && i.owed_cents === inv.total_cents));
    assert.equal((await post(undo, 'r1', { reason: 'Again' })).status, 409);
    for (const action of ['credit.returned', 'credit.return_undone', 'payment.undone']) {
      assert.equal(peek('SELECT count(*) AS n FROM audit_log WHERE action = ? AND tenant_id = 1', action)[0].n, 1, action);
    }

    // Under Co-Op the platform keeps the books: the reseller reads them.
    const coop = await make('super', 3, '2027-08-05');
    await post(`/billing/invoices/${coop.id}/pay`, 'super', { method: 'transfer', reference: 'T1' });
    const theirs = peek('SELECT id FROM payments WHERE invoice_id = ?', coop.id)[0].id;
    assert.equal((await post(`/billing/payments/${theirs}/undo`, 'r3', { reason: 'wrong' })).status, 403);
    assert.equal((await post(`/billing/payments/${theirs}/undo`, 'super', { reason: 'wrong' })).status, 200);
  });

  test('part months are the platform’s to turn on, and it is recorded', async () => {
    const put = (token, body) => api('/billing/proration', { token: tokens[token], method: 'PUT', body });
    for (const who of ['r1', 'tech', 'acme']) {
      assert.equal((await api('/billing/proration', { token: tokens[who] })).status, 403, who);
      assert.equal((await api('/billing/proration/preview', { token: tokens[who] })).status, 403, who);
      assert.equal((await put(who, { on: true })).status, 403, who);
    }
    assert.deepEqual((await api('/billing/proration', { token: tokens.super })).body.data, { on: false, decided_by: 'portal', since: null });
    const invoices = peek('SELECT count(*) AS n FROM invoices')[0].n;
    const seen = (await api('/billing/proration/preview', { token: tokens.super })).body.data;
    assert.ok(seen.accounts.some((a) => a.name === 'Acme') && !seen.accounts.some((a) => a.name === 'Gone'));
    assert.equal(peek('SELECT count(*) AS n FROM invoices')[0].n, invoices);
    assert.equal((await put('super', { on: 'yes' })).status, 422);
    const on = (await put('super', { on: true })).body.data;
    assert.equal(on.on, true);
    assert.ok(on.since);
    assert.equal((await put('super', { on: true })).body.data.since, on.since);
    assert.equal((await put('super', { on: false })).body.data.on, false);
    assert.deepEqual(peek("SELECT action FROM audit_log WHERE action IN ('billing.proration_on', 'billing.proration_off') ORDER BY id").map((r) => r.action), ['billing.proration_on', 'billing.proration_off']);
  });
});
