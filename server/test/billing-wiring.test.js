import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Billing, as a thing that actually runs.
 *
 * The arithmetic was already right and already covered: items sum to the
 * subtotal, tax is per state, the screen a customer reads agrees with the
 * invoice they get. What had no tests, and turned out to have no code either,
 * was everything around it -- and each gap was invisible in exactly the way
 * that matters, because an account with no invoice looks identical to an
 * account with nothing to bill.
 *
 *   nothing generated invoices    every other sweep in index.js had a timer;
 *                                 billing had none, so a month nobody pressed
 *                                 Generate was a month nobody was billed
 *   nothing marked them overdue   `overdue` was a status the schema allowed,
 *                                 the dashboard counted and only the seed ever
 *                                 set
 *   arrears ignored part payments a bill paid down to ten dollars was still
 *                                 reported at its full value
 *   balance_cents counted wrong   credited on payment, never debited, so a
 *                                 settled account read as being in credit by
 *                                 exactly what it had paid
 *   earnings used list price      a discount the reseller granted was still
 *                                 paid out on the undiscounted figure
 *   customers could "pay"         with no processor behind the button, that
 *                                 marked their own invoice settled
 */

const ROOT = path.join(import.meta.dirname, '..');
let b;
let db;

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'billwire-'));
  process.env.DB_PATH = path.join(dir, 'test.db');
  const dbmod = await import('../src/db/index.js');
  db = dbmod.db;
  dbmod.migrate();
  b = await import('../src/services/billing.js');

  db.prepare("INSERT INTO resellers (id,name,slug,wholesale_discount_pct) VALUES (1,'NW','nw',30)").run();
  db.prepare("UPDATE tax_rates SET tax_pct=8.5, e911_cents=150 WHERE state='NY'").run();
  db.prepare(
    `INSERT INTO plans (id,name,description,monthly_price_cents,wholesale_price_cents,max_extensions,status)
     VALUES (1,'Business','',2995,1800,3,'active')`,
  ).run();

  // Discounted, and undiscounted, so a rule that only holds for one shows up.
  db.prepare(
    `INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,discount_pct,billing_state)
     VALUES (1,1,'Acme','acme','a.x',10,'NY')`,
  ).run();
  db.prepare(
    `INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,discount_pct)
     VALUES (2,1,'Initech','initech','i.x',0)`,
  ).run();
  // Active, and with nobody on a plan: the monthly run must skip it rather
  // than fail the whole pass on it.
  db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (3,1,'Empty','empty','e.x')").run();

  const user = db.prepare(
    `INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id,plan_id,account_kind)
     VALUES (?,?,'x','customer_user',1,?,1,'phone')`,
  );
  for (let i = 1; i <= 4; i++) user.run(`a${i}@a.x`, `A${i}`, 1);
  user.run('i1@i.x', 'I1', 2);
});

const period = () => b.monthStart();

describe('the monthly run', () => {
  test('drafts an invoice for every account that has one to draft', () => {
    const { created, skipped } = b.runMonthlyBilling({ period: period() });
    assert.equal(created.length, 2);
    // Not a failure -- an account being set up has nobody on a plan yet, and
    // one of those must not stop the run for everybody else.
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0].name, 'Empty');
  });

  test('drafts rather than issues', () => {
    // A job that issued and sent real demands for money with nobody looking is
    // a different thing from one that fills a queue.
    const rows = db.prepare('SELECT status FROM invoices WHERE period_start = ?').all(period());
    assert.ok(rows.length);
    for (const r of rows) assert.equal(r.status, 'draft');
  });

  test('running it again creates nothing', () => {
    const before = db.prepare('SELECT count(*) AS n FROM invoices').get().n;
    const { created } = b.runMonthlyBilling({ period: period() });
    assert.equal(created.length, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM invoices').get().n, before);
  });

  test('and neither does a hand-run generate for the same period', () => {
    const before = db.prepare('SELECT count(*) AS n FROM invoices').get().n;
    b.generateInvoice(1, period());
    assert.equal(db.prepare('SELECT count(*) AS n FROM invoices').get().n, before);
  });
});

describe('overdue', () => {
  test('an issued invoice past its due date becomes overdue', () => {
    const old = b.generateInvoice(2, b.addMonths(period(), -6), { status: 'open' });
    assert.equal(old.status, 'open');
    assert.ok(b.markOverdueInvoices() >= 1);
    assert.equal(db.prepare('SELECT status FROM invoices WHERE id=?').get(old.id).status, 'overdue');
  });

  test('a draft never does', () => {
    // It has not been issued, so it cannot be late. Sweeping drafts into
    // overdue would put invoices nobody has approved onto an arrears report.
    const draft = b.generateInvoice(1, b.addMonths(period(), -6), { status: 'draft' });
    b.markOverdueInvoices();
    assert.equal(db.prepare('SELECT status FROM invoices WHERE id=?').get(draft.id).status, 'draft');
  });

  test('and neither does one that is already paid', () => {
    const inv = b.generateInvoice(2, b.addMonths(period(), -8), { status: 'open' });
    b.payInvoice(inv.id, {});
    b.markOverdueInvoices();
    assert.equal(db.prepare('SELECT status FROM invoices WHERE id=?').get(inv.id).status, 'paid');
  });
});

describe('what is actually owed', () => {
  let invoice;

  before(() => {
    invoice = b.generateInvoice(1, b.addMonths(period(), -2), { status: 'open' });
  });

  test('a part payment leaves the invoice open', () => {
    b.payInvoice(invoice.id, { amountCents: 1000 });
    assert.equal(db.prepare('SELECT status FROM invoices WHERE id=?').get(invoice.id).status, 'open');
  });

  test('and is subtracted from what is outstanding', () => {
    // The bug: arrears summed total_cents, so an account that had paid all but
    // ten dollars was reported as owing the whole bill.
    assert.equal(b.outstandingOnInvoice(invoice.id), invoice.total_cents - 1000);
  });

  test('an account owes the sum of what is left on its issued invoices', () => {
    const byHand = db
      .prepare(
        `SELECT coalesce(sum(i.total_cents),0) AS billed,
                coalesce((SELECT sum(p.amount_cents) FROM payments p
                           JOIN invoices j ON j.id = p.invoice_id
                          WHERE j.tenant_id = 1 AND j.status IN ('open','overdue')
                            AND p.status='succeeded'), 0) AS paid
           FROM invoices i WHERE i.tenant_id = 1 AND i.status IN ('open','overdue')`,
      )
      .get();
    assert.equal(b.outstandingForTenant(1), byHand.billed - byHand.paid);
  });

  test('a paid invoice is owed nothing', () => {
    b.payInvoice(invoice.id, {});
    assert.equal(b.outstandingOnInvoice(invoice.id), 0);
  });

  test('paying in full leaves the account square, not in credit', () => {
    // balance_cents was credited on every payment and never debited for an
    // invoice, so it counted money received and called it a balance -- an
    // account that had paid its bill in full read as being that much in
    // credit. Nothing maintains it now; the invoices are the record.
    const t = db.prepare('SELECT balance_cents FROM tenants WHERE id=1').get();
    assert.equal(t.balance_cents, 0);
  });
});

describe('what a reseller is paid on', () => {
  test('MRR is what the accounts are invoiced, not plan list price', () => {
    const earn = b.resellerEarnings(1);
    // Acme: 4 x $29.95 less its 10%. Initech: 1 x $29.95, no discount.
    const acme = Math.round(4 * 2995 * 0.9);
    assert.equal(earn.mrr_cents, acme + 2995);
    assert.ok(earn.mrr_cents < 5 * 2995, 'list price was used');
  });

  test('so a discount comes out of the margin of whoever granted it', () => {
    const before = b.resellerEarnings(1).earnings_cents;
    db.prepare('UPDATE tenants SET discount_pct = 20 WHERE id = 1').run();
    const after = b.resellerEarnings(1).earnings_cents;
    assert.ok(after < before, 'deepening the discount did not reduce earnings');
    db.prepare('UPDATE tenants SET discount_pct = 10 WHERE id = 1').run();
  });

  test('the discount model still pays its rate on that figure', () => {
    const earn = b.resellerEarnings(1);
    assert.equal(earn.earnings_cents, Math.round((earn.mrr_cents * 30) / 100));
  });

  test('earnings are never negative', () => {
    // A reseller pricing below wholesale eats the difference; it should not be
    // reported to them as income, and it must not be reported as a loss the
    // platform owes them either.
    assert.equal(
      b.earningsOn({ model: 'markup', rate: 0 }, { retailCents: 100, wholesaleCents: 900 }),
      0,
    );
  });
});
