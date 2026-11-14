import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * The tax tool: every dollar in and out of the portal in a year, laid out
 * for whoever prepares the platform's taxes.
 *
 * The fixture is small enough to add up by hand, and the assertions do:
 * one account in New York with a discount, one in Texas, one with no state
 * at all; two resellers on two agreements; a paid invoice, a part-paid one,
 * a voided one, and one made before the invoice kept its tax split.
 */

const ROOT = path.join(import.meta.dirname, '..');
const YEAR = new Date().getUTCFullYear();
let dir;
let proc;
let BASE;
let superToken;
let resellerToken;

const call = async (token, p, { method = 'GET', raw = false } = {}) => {
  const res = await fetch(`${BASE}${p}`, { method, headers: { authorization: `Bearer ${token}` } });
  if (raw) return { status: res.status, headers: res.headers, buffer: Buffer.from(await res.arrayBuffer()) };
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

describe('the tax tool', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taxtool-'));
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
         db.prepare("INSERT INTO staff (email,name,password_hash,role) VALUES ('super@x.com','Alex',?,'super_admin')").run(pw);
         db.prepare("INSERT INTO resellers (id,name,slug,wholesale_discount_pct) VALUES (1,'Northwind','nw',30)").run();
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (2,'Beacon','beacon')").run();
         db.prepare("INSERT INTO staff (email,name,password_hash,role,reseller_id) VALUES ('rs@x.com','Robin',?,'reseller_admin',1)").run(pw);
         // Beacon is on a markup agreement: they keep retail minus wholesale.
         let markup = db.prepare("SELECT id FROM reseller_plans WHERE model='markup'").get();
         if (!markup) {
           db.prepare("INSERT INTO reseller_plans (name,model,rate) VALUES ('Markup','markup',0)").run();
           markup = db.prepare("SELECT id FROM reseller_plans WHERE model='markup'").get();
         }
         db.prepare("UPDATE resellers SET reseller_plan_id = ? WHERE id = 2").run(markup.id);
         db.prepare("UPDATE tax_rates SET tax_pct=8.5, e911_cents=150 WHERE state='NY'").run();
         db.prepare("UPDATE tax_rates SET tax_pct=6, e911_cents=50 WHERE state='TX'").run();
         db.prepare("INSERT INTO plans (id,name,monthly_price_cents,wholesale_price_cents,max_extensions,status) VALUES (1,'Business',2995,1800,3,'active')").run();
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,discount_pct,billing_state) VALUES (1,1,'Acme','acme','a.x',10,'NY')").run();
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,billing_state) VALUES (2,2,'Initech','initech','i.x','TX')").run();
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (3,1,'Nowhere','nowhere','n.x')").run();
         const user = db.prepare("INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id,plan_id,account_kind) VALUES (?,?,'x','customer_user',?,?,1,'phone')");
         for (let i = 1; i <= 4; i++) user.run('a' + i + '@a.x', 'A' + i, 1, 1);
         user.run('i1@i.x', 'I1', 2, 2);
         user.run('n1@n.x', 'N1', 1, 3);
         db.prepare("INSERT INTO dids (reseller_id,tenant_id,e164,status,destination_type,monthly_price_cents,wholesale_price_cents) VALUES (1,1,'+12125550100','active','unrouted',200,100)").run();

         const b = await import('./src/services/billing.js');
         const y = ${YEAR};
         // January: everybody. February: Acme again.
         const acmeJan = b.generateInvoice(1, y + '-01-01');
         const initechJan = b.generateInvoice(2, y + '-01-01');
         const nowhereJan = b.generateInvoice(3, y + '-01-01');
         const acmeFeb = b.generateInvoice(1, y + '-02-01');
         db.prepare("UPDATE invoices SET issued_at = ? WHERE id = ?").run(y + '-01-05', acmeJan.id);
         db.prepare("UPDATE invoices SET issued_at = ? WHERE id = ?").run(y + '-01-05', initechJan.id);
         db.prepare("UPDATE invoices SET issued_at = ? WHERE id = ?").run(y + '-01-05', nowhereJan.id);
         db.prepare("UPDATE invoices SET issued_at = ? WHERE id = ?").run(y + '-02-05', acmeFeb.id);
         // Nowhere's was a mistake and was voided.
         db.prepare("UPDATE invoices SET status='void' WHERE id = ?").run(nowhereJan.id);
         // Acme paid January in full and half of February.
         b.payInvoice(acmeJan.id, { method: 'card', reference: 'jan-full' });
         b.payInvoice(acmeFeb.id, { amountCents: 5000, method: 'check', reference: 'feb-part' });
         db.prepare("UPDATE payments SET created_at = ? WHERE reference = 'jan-full'").run(y + '-01-20 10:00:00');
         db.prepare("UPDATE payments SET created_at = ? WHERE reference = 'feb-part'").run(y + '-03-02 10:00:00');
         // An invoice from before the split was kept: Initech, March, by hand.
         db.prepare(\`INSERT INTO invoices (id,tenant_id,reseller_id,number,period_start,period_end,status,subtotal_cents,tax_cents,total_cents,issued_at,due_date)
                     VALUES (900,2,2,'INV-OLD-0002',?,?,'open',2995,230,3225,?,?)\`).run(y + '-03-01', y + '-04-01', y + '-03-05', y + '-04-05');
         db.prepare("INSERT INTO invoice_items (invoice_id,kind,description,quantity,unit_cents,amount_cents) VALUES (900,'recurring','Business - 1 user, all inclusive',1,2995,2995)").run();
         // Calls Acme made, at wholesale, with the state tax on that cost.
         const cdr = db.prepare(\`INSERT INTO cdrs (tenant_id,uniqueid,calldate,src,dst,direction,disposition,duration,billsec,cost_cents,tax_cents)
                                  VALUES (1,?,?,'1001','+12165550199','outbound','ANSWERED',60,60,?,?)\`);
         cdr.run('c1', y + '-01-10 09:00:00', 12.5, 1.0625);
         cdr.run('c2', y + '-02-10 09:00:00', 7.5, 0.6375);
         // Last year's call must not count.
         cdr.run('c3', (y - 1) + '-12-31 09:00:00', 100, 8.5);`,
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
      },
    });
    BASE = proc.base;
    const login = async (email) => {
      const res = await fetch(`${BASE}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password: 'test-password-1234' }),
      });
      return (await res.json()).token;
    };
    superToken = await login('super@x.com');
    resellerToken = await login('rs@x.com');
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Acme, January: 4 seats at 29.95 plus one number at 2.00 is 121.80 list,
  // less the agreed 10% is 109.62; NY tax 8.5% of that is 9.32, and 911 is
  // 1.50 a line for 4 lines, 6.00. Total 124.94.
  const ACME = { subtotal: 10962, stateTax: 932, e911: 600, total: 12494, wholesale: 4 * 1800 + 100 };

  test('the platform operator sees the year, and a reseller does not', async () => {
    const refused = await call(resellerToken, `/platform/tax-report?year=${YEAR}`);
    assert.equal(refused.status, 403);
    const res = await call(superToken, `/platform/tax-report?year=${YEAR}`);
    assert.equal(res.status, 200, res.body.error);
    assert.equal(res.body.data.year, YEAR);
    assert.ok(res.body.data.years.includes(YEAR));
  });

  test('an invoice is split into service, state tax and 911 fees, and the split is kept exactly', async () => {
    const { invoices } = (await call(superToken, `/platform/tax-report?year=${YEAR}`)).body.data;
    const jan = invoices.find((i) => i.tenant_name === 'Acme' && i.month === `${YEAR}-01`);
    assert.ok(jan, 'Acme\'s January invoice should be in the year');
    assert.equal(jan.state, 'NY');
    assert.equal(jan.seats, 4);
    assert.equal(jan.subtotal_cents, ACME.subtotal);
    assert.equal(jan.discount_cents, 1218);
    assert.equal(jan.state_tax_cents, ACME.stateTax);
    assert.equal(jan.e911_cents, ACME.e911);
    assert.equal(jan.total_cents, ACME.total);
    assert.equal(jan.wholesale_cents, ACME.wholesale, 'the wholesale value of the lines was not kept');
    assert.equal(jan.estimated, false);
    assert.equal(jan.paid_cents, ACME.total);
    assert.equal(jan.outstanding_cents, 0);
  });

  test('the year adds up: invoiced, collected, outstanding, voided, and the tax held for the states', async () => {
    const { summary, months, quarters } = (await call(superToken, `/platform/tax-report?year=${YEAR}`)).body.data;
    // Three counted invoices: Acme January, Initech January, Acme February,
    // plus the old hand-made Initech one. Nowhere's is void.
    assert.equal(summary.invoices, 4);
    assert.equal(summary.voided, 1);
    assert.equal(summary.subtotal_cents, ACME.subtotal * 2 + 2995 + 2995);
    // Tax held: Acme twice, Initech January (6% of 29.95 = 1.80, plus one
    // line at 0.50), and the old invoice's 2.30 split by estimate below.
    assert.equal(summary.state_tax_cents, ACME.stateTax * 2 + 180 + 180);
    assert.equal(summary.e911_cents, ACME.e911 * 2 + 50 + 50);
    assert.equal(summary.tax_cents, summary.state_tax_cents + summary.e911_cents);
    // Cash: January paid in full, fifty dollars against February.
    assert.equal(summary.payments, 2);
    assert.equal(summary.collected_cents, ACME.total + 5000);
    assert.equal(summary.outstanding_cents, (ACME.total - 5000) + 3225 + 2995 + 180 + 50 - 0);
    // Calls: this year's two, not last year's.
    assert.equal(summary.calls, 2);
    assert.equal(summary.carrier_cost_cents, 20);
    assert.equal(summary.carrier_tax_cents, 2);
    // Every month is present, and the months add up to the year.
    assert.equal(months.length, 12);
    assert.equal(months.reduce((t, m) => t + m.total_cents, 0), summary.total_cents);
    assert.equal(months.find((m) => m.month === `${YEAR}-03`).collected_cents, 5000);
    assert.equal(quarters.length, 4);
    assert.equal(quarters[0].invoices, 4, 'January, January, February and March all fall in Q1');
    assert.equal(quarters.reduce((t, q) => t + q.net_cents, 0), summary.net_cents);
    assert.equal(summary.net_cents, summary.subtotal_cents - summary.costs_cents);
  });

  test('by state: what each state is owed, and where the account said nothing', async () => {
    const { by_state } = (await call(superToken, `/platform/tax-report?year=${YEAR}`)).body.data;
    const ny = by_state.find((s) => s.state === 'NY');
    const tx = by_state.find((s) => s.state === 'TX');
    assert.equal(ny.invoices, 2);
    assert.equal(ny.seats, 8);
    assert.equal(ny.state_tax_cents, ACME.stateTax * 2);
    assert.equal(ny.e911_cents, ACME.e911 * 2);
    assert.equal(ny.tax_pct_now, 8.5);
    assert.equal(ny.collected_cents, ACME.total + 5000);
    assert.equal(tx.invoices, 2);
    // The voided invoice went to the account with no state, and counts in nothing.
    const none = by_state.find((s) => s.state === '');
    assert.ok(none);
    assert.equal(none.invoices, 0);
    assert.equal(none.voided, 1);
  });

  test('what the resellers earned, each under their own agreement', async () => {
    const { by_reseller, summary } = (await call(superToken, `/platform/tax-report?year=${YEAR}`)).body.data;
    const northwind = by_reseller.find((r) => r.name === 'Northwind');
    const beacon = by_reseller.find((r) => r.name === 'Beacon');
    // Legacy discount terms: they keep 30% of retail.
    assert.equal(northwind.model, 'discount');
    assert.equal(northwind.reseller_payout_cents, Math.round(ACME.subtotal * 0.3) * 2);
    // Markup: retail minus wholesale on the invoice that kept its wholesale
    // value; the old invoice had none, so nothing is paid on it.
    assert.equal(beacon.model, 'markup');
    assert.equal(beacon.reseller_payout_cents, (2995 - 1800) + (2995 - 0));
    assert.equal(summary.reseller_payout_cents, northwind.reseller_payout_cents + beacon.reseller_payout_cents);
    assert.equal(summary.costs_cents, summary.reseller_payout_cents + summary.carrier_cost_cents + summary.carrier_tax_cents);
  });

  test('an invoice from before the split was kept is estimated, and says so', async () => {
    const { invoices, summary, notes } = (await call(superToken, `/platform/tax-report?year=${YEAR}`)).body.data;
    const old = invoices.find((i) => i.number === 'INV-OLD-0002');
    assert.equal(old.estimated, true);
    assert.equal(old.state, 'TX', 'worked back from the account');
    assert.equal(old.seats, 1, 'worked back from the recurring line');
    assert.equal(old.e911_cents, 50, 'one line at today\'s 911 rate');
    assert.equal(old.state_tax_cents, 180);
    assert.equal(old.wholesale_cents, null, 'unknown, and not invented');
    assert.equal(summary.estimated, 1);
    assert.ok(notes.some((n) => /estimated/.test(n)), 'the notes should say one invoice is estimated');
  });

  test('every section downloads as CSV, and the whole year as one archive', async () => {
    const csv = await call(superToken, `/platform/tax-report.csv?year=${YEAR}&section=invoices`, { raw: true });
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-type'), /text\/csv/);
    assert.match(csv.headers.get('content-disposition'), new RegExp(`tax-${YEAR}-invoices\\.csv`));
    const lines = csv.buffer.toString('utf8').trim().split('\n');
    assert.equal(lines.length, 1 + 5, 'a header and one line per invoice, voided included');
    assert.match(lines[0], /^Invoice,Issued,/);
    assert.match(lines[0], /Tax and surcharges \(USD\),911 fees \(USD\)/);
    assert.ok(lines.some((l) => l.includes('124.94')), 'amounts are in dollars');

    const bad = await call(superToken, `/platform/tax-report.csv?year=${YEAR}&section=secrets`);
    assert.equal(bad.status, 422);

    const all = await call(superToken, `/platform/tax-report.tar?year=${YEAR}`, { raw: true });
    assert.equal(all.status, 200);
    assert.match(all.headers.get('content-type'), /x-tar/);
    const text = all.buffer.toString('latin1');
    for (const name of ['summary.csv', 'states.csv', 'resellers.csv', 'payments.csv', 'README.txt']) {
      assert.ok(text.includes(`tax-${YEAR}/${name}`), `${name} should be in the archive`);
    }
    const refused = await call(resellerToken, `/platform/tax-report.tar?year=${YEAR}`, { raw: true });
    assert.equal(refused.status, 403);
  });

  test('a year with nothing in it is twelve empty months, not an error', async () => {
    const res = await call(superToken, '/platform/tax-report?year=2019');
    assert.equal(res.status, 200, res.body.error);
    assert.equal(res.body.data.summary.invoices, 0);
    assert.equal(res.body.data.months.length, 12);
    const junk = await call(superToken, '/platform/tax-report?year=abc');
    assert.equal(junk.status, 422);
  });
});
