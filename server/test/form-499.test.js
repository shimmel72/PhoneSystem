import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { startServer } from './helpers/server.js';

/**
 * The Form 499-A revenue worksheet.
 *
 *   it adds up        the platform's revenue, what wholesale resellers kept
 *                     and the taxes left out come to exactly what was
 *                     invoiced in the range, to the cent
 *   who               a Co-Op reseller's customer is the platform's end
 *                     user; a wholesale reseller's customer makes revenue
 *                     from a reseller, at what the reseller owes
 *   where             from the call records, by the far end's area code
 *                     against the account's state; or the safe harbor,
 *                     64.9% interstate, applied to each figure whole
 *   what it says      "not a filing", on screen and on the CSV's first line
 *   who sees it       the platform operator alone
 */

const ROOT = path.join(import.meta.dirname, '..');

let db;
let billing;
let f;
let npa;
const made = {};

/** Calls for an account, answered, in January 2027. */
function calls(tenantId, list) {
  const insert = db.prepare(
    `INSERT INTO cdrs (tenant_id, uniqueid, calldate, src, dst, direction, disposition, duration, billsec)
     VALUES (?,?,?,?,?,?,'ANSWERED',?,?)`,
  );
  list.forEach(([direction, far, seconds], i) => {
    const [src, dst] = direction === 'inbound' ? [far, '6145550000'] : ['6145550000', far];
    insert.run(tenantId, `u-${tenantId}-${i}`, `2027-01-1${i % 10} 10:00:00`, src, dst, direction, seconds, seconds);
  });
}

function invoiceFor(tenantId, issued, period = '2027-01-05') {
  const inv = billing.generateInvoice(tenantId, period, { now: new Date(`${issued}T12:00:00Z`) });
  db.prepare('UPDATE invoices SET issued_at = ? WHERE id = ?').run(`${issued} 12:00:00`, inv.id);
  return db.prepare('SELECT * FROM invoices WHERE id = ?').get(inv.id);
}

describe('the Form 499 worksheet', () => {
  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f499-'));
    Object.assign(process.env, {
      DB_PATH: path.join(dir, 'test.db'),
      MAIL_DRIVER: 'file',
      MAIL_OUTBOX: path.join(dir, 'outbox'),
      AUDIT_LOG_FILE: 'off',
      AUTO_APPLY: 'off',
    });
    delete process.env.PAYMENT_PROVIDER;
    const dbmod = await import('../src/db/index.js');
    db = dbmod.db;
    dbmod.migrate();
    billing = await import('../src/services/billing.js');
    f = await import('../src/services/form-499.js');
    npa = await import('../src/lib/npa-states.js');

    const coop = db.prepare("SELECT id FROM reseller_plans WHERE model = 'coop'").get().id;
    const markup = db.prepare("INSERT INTO reseller_plans (name, model, rate) VALUES ('Markup', 'markup', 0)").run().lastInsertRowid;
    db.prepare("INSERT INTO resellers (id,name,slug,reseller_plan_id,coop_since) VALUES (1,'Coop','coop',?,'2020-01-01')").run(coop);
    db.prepare("INSERT INTO resellers (id,name,slug,reseller_plan_id) VALUES (2,'Wholesale','wholesale',?)").run(markup);
    db.prepare("INSERT INTO plans (id,name,monthly_price_cents,wholesale_price_cents,max_extensions) VALUES (1,'Standard',2500,1500,25)").run();
    const tenant = db.prepare(
      `INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,timezone,service_start,billing_state)
       VALUES (?,?,?,?,?,'UTC','2027-01-05',?)`,
    );
    tenant.run(1, 1, 'Buckeye', 'buckeye', 'b.x', 'OH');
    tenant.run(2, 2, 'Lone Star', 'lonestar', 'l.x', 'TX');
    tenant.run(3, 1, 'Quiet', 'quiet', 'q.x', 'OH');
    for (const [id, seats] of [[1, 3], [2, 2], [3, 1]]) {
      for (let i = 0; i < seats; i++) {
        db.prepare(
          `INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id,plan_id,account_kind)
           VALUES (?,?,'x','customer_user',?,?,1,'phone')`,
        ).run(`u${i}@t${id}.x`, `U${i}`, id === 2 ? 2 : 1, id);
      }
    }
    // Buckeye: 600 s in Ohio, 300 s to New York, 100 s to London.
    calls(1, [['outbound', '6145551234', 600], ['inbound', '+12125550100', 300], ['outbound', '+442071234567', 100]]);
    // Lone Star: everything to New York.
    calls(2, [['outbound', '2125550100', 300]]);
    // Quiet makes no calls: its revenue cannot be placed from records.

    made.buckeye = invoiceFor(1, '2027-01-05');
    made.lonestar = invoiceFor(2, '2027-01-05');
    made.quiet = invoiceFor(3, '2027-01-06');
    // Outside the range, and a voided one inside it: neither counts.
    made.later = invoiceFor(1, '2027-02-05', '2027-02-05');
    const voided = invoiceFor(3, '2027-01-20', '2027-02-05');
    db.prepare("UPDATE invoices SET status = 'void' WHERE id = ?").run(voided.id);
  });

  const range = { from: '2027-01-01', to: '2027-01-31' };
  const counted = () => [made.buckeye, made.lonestar, made.quiet];
  const sum = (list, key) => list.reduce((t, i) => t + i[key], 0);

  test('the figures add up to the invoices in the range, less their taxes, to the cent', () => {
    const r = f.form499Report({ ...range, method: 'records' });
    const rec = r.reconciliation;
    assert.equal(rec.invoices, 3);
    assert.equal(rec.invoiced_total_cents, sum(counted(), 'total_cents'));
    assert.equal(rec.taxes_excluded_cents, sum(counted(), 'tax_cents'));
    assert.equal(rec.service_cents, sum(counted(), 'subtotal_cents'));
    assert.equal(rec.service_cents + rec.taxes_excluded_cents, rec.invoiced_total_cents);
    assert.equal(rec.platform_revenue_cents + rec.retained_by_resellers_cents, rec.service_cents);
    assert.equal(r.total.total_cents, rec.platform_revenue_cents, 'the table is the platform’s revenue');
    assert.equal(rec.adds_up, true);
    // Every row's places add up to its total.
    for (const row of r.rows) {
      assert.equal(row.interstate_cents + row.intrastate_cents + row.international_cents + row.undetermined_cents, row.total_cents);
    }
  });

  test('a Co-Op customer is an end user; a wholesale reseller’s customer is revenue from that reseller, at what it owes', () => {
    const r = f.form499Report({ ...range, method: 'records' });
    assert.equal(r.reconciliation.end_user_cents, made.buckeye.subtotal_cents + made.quiet.subtotal_cents);
    // Two seats at $15.00 wholesale: what the reseller owes; the $10.00 a
    // seat markup is the reseller's own.
    assert.equal(made.lonestar.subtotal_cents, 5000);
    assert.equal(r.reconciliation.reseller_cents, 3000);
    assert.equal(r.reconciliation.retained_by_resellers_cents, 2000);
    assert.equal(r.totals_by_customer.reseller.total_cents, 3000);
    assert.equal(r.totals_by_customer.end_user.total_cents, r.reconciliation.end_user_cents);
  });

  test('from the records: each account’s revenue split by where its calls went', () => {
    const r = f.form499Report({ ...range, method: 'records' });
    const recurring = (who) => r.rows.find((x) => x.customer === who && x.service === 'recurring');
    const b = made.buckeye.subtotal_cents; // 7500: 600/300/100 of 1000 s
    assert.equal(b, 7500);
    const end = recurring('end_user');
    assert.equal(end.intrastate_cents, 4500);
    assert.equal(end.interstate_cents, 2250);
    assert.equal(end.international_cents, 750);
    assert.equal(end.undetermined_cents, made.quiet.subtotal_cents, 'an account with no calls is not guessed at');
    assert.deepEqual(r.coverage.accounts_not_placed.map((a) => a.id), [3]);
    const res = recurring('reseller');
    assert.equal(res.interstate_cents, 3000, 'Texas to New York is interstate');
    assert.equal(res.intrastate_cents, 0);
  });

  test('the safe harbor is 64.9% of each figure, labelled as such, with the totals unchanged', () => {
    const records = f.form499Report({ ...range, method: 'records' });
    const r = f.form499Report({ ...range, method: 'safe_harbor' });
    assert.equal(r.safe_harbor_pct, 64.9);
    assert.match(r.method_label, /^Safe harbor: 64\.9% interstate/);
    assert.equal(r.total.total_cents, records.total.total_cents);
    for (const row of r.rows) {
      if (row.service === 'other_usage' || !row.total_cents) continue;
      assert.equal(row.interstate_cents, Math.round(row.total_cents * 0.649), row.service);
      assert.equal(row.intrastate_cents, row.total_cents - row.interstate_cents);
      assert.equal(row.international_cents, 0);
      assert.equal(row.undetermined_cents, 0);
    }
    const end = r.rows.find((x) => x.customer === 'end_user' && x.service === 'recurring');
    assert.equal(end.total_cents, 10000);
    assert.equal(end.interstate_cents, 6490);
    assert.equal(end.intrastate_cents, 3510);
    assert.deepEqual(f.safeHarbor(1), { interstate: 1, intrastate: 0, international: 0, undetermined: 0 });
    assert.deepEqual(f.safeHarbor(-1000), { interstate: -649, intrastate: -351, international: 0, undetermined: 0 });
  });

  test('a split is exact to the cent, credits included, and nothing to weigh by is not placed', () => {
    const three = f.apportion(100, { interstate: 1, intrastate: 1, international: 1 });
    assert.equal(three.interstate + three.intrastate + three.international, 100);
    assert.deepEqual(f.apportion(-100, { interstate: 1, intrastate: 1, international: 1 }), { interstate: -34, intrastate: -33, international: -33, undetermined: 0 });
    assert.deepEqual(f.apportion(999, {}), { interstate: 0, intrastate: 0, international: 0, undetermined: 999 });
    assert.deepEqual(f.apportion(0, { interstate: 5 }), { interstate: 0, intrastate: 0, international: 0, undetermined: 0 });
  });

  test('where a call went, from its far end against the account’s state', () => {
    assert.equal(npa.jurisdictionOf('OH', '6145551234'), 'intrastate');
    assert.equal(npa.jurisdictionOf('OH', '+1 (212) 555-0100'), 'interstate');
    assert.equal(npa.jurisdictionOf('OH', '+442071234567'), 'international');
    assert.equal(npa.jurisdictionOf('OH', '011442071234567'), 'international');
    assert.equal(npa.jurisdictionOf('OH', '4165550100'), 'international', 'Toronto is abroad');
    assert.equal(npa.jurisdictionOf('OH', '8005551212'), 'interstate', 'toll free is in no state');
    assert.equal(npa.jurisdictionOf('', '6145551234'), null, 'no state on file is not guessed');
    assert.equal(npa.jurisdictionOf('OH', '1001'), null, 'an extension is not a place');
  });

  test('a bad range or method is refused in words', () => {
    assert.throws(() => f.form499Report({ from: '2027-02-01', to: '2027-01-01' }), (e) => e.status === 422);
    assert.throws(() => f.form499Report({ from: 'last year', to: '2027-01-01' }), (e) => e.status === 422);
    assert.throws(() => f.form499Report({ from: '2020-01-01', to: '2027-01-01' }), (e) => e.status === 422);
    assert.throws(() => f.form499Report({ ...range, method: 'guess' }), (e) => e.status === 422);
  });

  test('the CSV says it is not a filing, first, and carries the reconciliation', () => {
    const csv = f.form499Csv(f.form499Report({ ...range, method: 'safe_harbor' }));
    const lines = csv.split(/\r?\n/);
    assert.match(lines.slice(0, 3).join('\n'), /For your accountant; not a filing\./);
    assert.match(csv, /Safe harbor: 64\.9% interstate/);
    assert.match(csv, /How it adds up/);
    assert.match(csv, /carrier's carrier|carrier’s carrier/);
  });

  test('an exempt account’s untaxed invoice still adds up', () => {
    const ex = db.prepare(
      `INSERT INTO tax_exemptions (tenant_id, exempt_sales, certificate_number, issuing_state) VALUES (3, 1, 'X-1', 'OH')`,
    );
    ex.run();
    const inv = invoiceFor(3, '2027-01-25', '2027-03-05');
    const r = f.form499Report({ ...range, method: 'records' });
    assert.equal(r.reconciliation.adds_up, true);
    assert.equal(r.reconciliation.tax_exempt_cents, inv.tax_exempt_cents);
    assert.ok(inv.tax_exempt_cents > 0);
  });
});

// --------------------------------------------------------------- the API ---

describe('the Form 499 worksheet over the API', () => {
  let proc;
  let dbPath;
  const tokens = {};
  const get = async (p, token) => {
    const res = await fetch(`${proc.base}${p}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    const text = await res.text();
    return { status: res.status, text, headers: res.headers };
  };

  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f499api-'));
    dbPath = path.join(dir, 'test.db');
    const env = {
      ...process.env,
      DB_PATH: dbPath,
      JWT_SECRET: 'b'.repeat(48),
      DEMO_MODE: 'false',
      SKIP_WEB_BUILD: '1',
      MFA_REQUIRED: 'false',
      MAIL_DRIVER: 'file',
      MAIL_OUTBOX: path.join(dir, 'outbox'),
      AUDIT_LOG_FILE: 'off',
      BILLING_AUTO: 'false',
      AUTO_APPLY: 'off',
    };
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         const hash = bcrypt.hashSync('test-password-1234', 4);
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R1','r1')").run();
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','acme.x')").run();
         const user = db.prepare('INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id) VALUES (?,?,?,?,?,?)');
         user.run('super@x.com','S',hash,'super_admin',null,null);
         user.run('r1@x.com','R1',hash,'reseller_admin',1,null);
         user.run('admin@acme.example','A',hash,'customer_admin',1,1);`,
      ],
      { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    proc = await startServer({ cwd: ROOT, env });
    for (const [name, email] of Object.entries({ super: 'super@x.com', r1: 'r1@x.com', acme: 'admin@acme.example' })) {
      const res = await fetch(`${proc.base}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password: 'test-password-1234' }),
      });
      tokens[name] = (await res.json()).token;
      assert.ok(tokens[name], email);
    }
  });

  after(() => proc?.stop());

  test('the platform operator’s alone', async () => {
    for (const who of ['r1', 'acme']) {
      assert.equal((await get('/platform/form-499', tokens[who])).status, 403, who);
      assert.equal((await get('/platform/form-499.csv', tokens[who])).status, 403, who);
    }
    assert.equal((await get('/platform/form-499')).status, 401);
  });

  test('the report, and its CSV, recorded when downloaded', async () => {
    const json = await get('/platform/form-499?from=2027-01-01&to=2027-12-31&method=safe_harbor', tokens.super);
    assert.equal(json.status, 200);
    const report = JSON.parse(json.text).data;
    assert.equal(report.not_a_filing, 'For your accountant; not a filing.');
    assert.equal(report.method, 'safe_harbor');
    assert.equal(report.reconciliation.adds_up, true);
    assert.equal((await get('/platform/form-499?from=2027-13-01&to=2027-12-31', tokens.super)).status, 422);
    // Left out, it is last calendar year, from the records.
    const fallback = JSON.parse((await get('/platform/form-499', tokens.super)).text).data;
    assert.equal(fallback.method, 'records');
    assert.match(fallback.from, /^\d{4}-01-01$/);

    const csv = await get('/platform/form-499.csv?from=2027-01-01&to=2027-12-31', tokens.super);
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-type'), /^text\/csv/);
    assert.match(csv.headers.get('content-disposition'), /attachment; filename="form-499-worksheet-2027-01-01-to-2027-12-31\.csv"/);
    assert.match(csv.text, /For your accountant; not a filing\./);
    const handle = new Database(dbPath, { readonly: true });
    try {
      assert.equal(handle.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'form_499.exported'").get().n, 1);
    } finally {
      handle.close();
    }
  });
});
