import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

/**
 * Co-Op: the platform is the customer's provider, and the reseller is paid
 * the difference between what the customer paid and their buy price.
 *
 * The rules these hold to are the operator's own decisions:
 *
 *   the platform's name is on the customer's invoices and emails;
 *   the reseller sets the price, anywhere at or above their buy price;
 *   they are paid on money collected, with no waiting period;
 *   on the last day of the month, once at least $100 is owed;
 *   and every reseller went onto it the day it arrived.
 */

const ROOT = path.join(import.meta.dirname, '..');
let db;
let b;
let pay;
let brand;
let quotes;
let coopPlan;
let markupPlan;

const at = (iso) => new Date(iso);
const today = () => new Date().toISOString().slice(0, 10);
const earningsOf = (invoiceId) => db.prepare('SELECT * FROM reseller_earnings WHERE invoice_id = ? ORDER BY id').all(invoiceId);
const sum = (rows) => rows.reduce((t, r) => t + r.amount_cents, 0);

let nextReseller = 10;
function reseller({ model = 'coop', since = '2020-01-01' } = {}) {
  const id = nextReseller++;
  db.prepare('INSERT INTO resellers (id,name,slug,brand_name,reseller_plan_id,coop_since) VALUES (?,?,?,?,?,?)').run(
    id, `Reseller ${id}`, `r-${id}`, `Brand ${id}`, model === 'coop' ? coopPlan : markupPlan, model === 'coop' ? since : null,
  );
  return id;
}
let nextTenant = 100;
function account(resellerId, { seats = 2 } = {}) {
  const id = nextTenant++;
  db.prepare(
    `INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,timezone,service_start,billing_email)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run(id, resellerId, `Acct ${id}`, `acct-${id}`, `a${id}.x`, 'America/New_York', '2027-01-05', `billing@a${id}.example`);
  for (let i = 0; i < seats; i++) {
    db.prepare(
      `INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id,plan_id,account_kind)
       VALUES (?,?,'x','customer_user',?,?,1,'phone')`,
    ).run(`u${i}@a${id}.example`, `U${i}`, resellerId, id);
  }
  return id;
}
/** Money back to the customer, written the way a refund is: a payment of a negative amount. */
const refund = (invoice, cents) =>
  db.prepare(`INSERT INTO payments (tenant_id, invoice_id, amount_cents, method, reference) VALUES (?,?,?,'refund','r')`).run(invoice.tenant_id, invoice.id, -cents);

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coop-'));
  Object.assign(process.env, { DB_PATH: path.join(dir, 'test.db'), AUDIT_LOG_FILE: 'off', JWT_SECRET: 'c'.repeat(48), PLATFORM_TIMEZONE: 'America/New_York' });
  delete process.env.PAYOUT_MINIMUM_CENTS;
  const dbmod = await import('../src/db/index.js');
  db = dbmod.db;
  dbmod.migrate();
  b = await import('../src/services/billing.js');
  pay = await import('../src/services/reseller-payouts.js');
  brand = await import('../src/services/branding.js');
  quotes = await import('../src/services/quotes.js');
  coopPlan = db.prepare("SELECT id FROM reseller_plans WHERE model = 'coop'").get().id;
  markupPlan = db.prepare("SELECT id FROM reseller_plans WHERE model = 'markup'").get().id;
  // One plan: $29.95 to the customer, $18.00 to the reseller. Two seats is
  // $59.90 before tax, $36.00 at buy price, and $23.90 between them.
  db.prepare(
    `INSERT INTO plans (id,name,description,monthly_price_cents,wholesale_price_cents,max_extensions,status)
     VALUES (1,'Business','',2995,1800,3,'active')`,
  ).run();
});

describe('the agreement', () => {
  test('is one of the platform\'s, and the first offered', () => {
    const coop = db.prepare("SELECT * FROM reseller_plans WHERE model = 'coop'").get();
    assert.equal(coop.name, 'Co-Op');
    assert.equal(b.resellerAgreement({ reseller_plan_id: coop.id }).model, 'coop');
  });

  test('pays what the customer is charged less the buy price', () => {
    assert.equal(b.earningsOn({ model: 'coop' }, { retailCents: 5990, wholesaleCents: 3600 }), 2390);
    // Never a negative: an account priced under buy price earns nothing.
    assert.equal(b.earningsOn({ model: 'coop' }, { retailCents: 3000, wholesaleCents: 3600 }), 0);
  });

  test('makes the platform the customer\'s provider: its name, not the reseller\'s', () => {
    const coop = reseller();
    const wholesale = reseller({ model: 'markup' });
    assert.equal(brand.isWholesale(db.prepare('SELECT * FROM resellers WHERE id = ?').get(coop)), false);
    assert.equal(brand.isWholesale(db.prepare('SELECT * FROM resellers WHERE id = ?').get(wholesale)), true);
    assert.equal(brand.brandForTenant(account(coop)).brand.platform, true);
    assert.equal(brand.brandForTenant(account(wholesale)).brand.name, `Brand ${wholesale}`);
    // And the reseller's own staff work under the platform's name too.
    assert.equal(brand.brandForReseller(coop).platform, true);
  });

  test('every reseller goes onto it the day it arrives, once', () => {
    // A deployment from before Co-Op existed: resellers on other terms, and
    // no such agreement in the list.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coop-upgrade-'));
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const plan = (m) => db.prepare('SELECT id FROM reseller_plans WHERE model = ?').get(m).id;
         db.prepare("INSERT INTO resellers (id,name,slug,reseller_plan_id) VALUES (1,'A','a',?),(2,'B','b',?),(3,'C','c',NULL)").run(plan('markup'), plan('revshare'));
         db.prepare("DELETE FROM reseller_plans WHERE model = 'coop'").run();
         migrate();
         const read = () => db.prepare('SELECT r.id, p.model, r.coop_since FROM resellers r LEFT JOIN reseller_plans p ON p.id = r.reseller_plan_id ORDER BY r.id').all();
         const first = read();
         // Afterwards the operator moves one back, by hand.
         db.prepare('UPDATE resellers SET reseller_plan_id = ? WHERE id = 2').run(plan('revshare'));
         migrate();
         console.log(JSON.stringify({ first, second: read() }));`,
      ],
      { cwd: ROOT, env: { PATH: process.env.PATH, DB_PATH: path.join(dir, 'old.db'), AUDIT_LOG_FILE: 'off' } },
    ).toString();
    const { first, second } = JSON.parse(out.trim().split('\n').at(-1));
    assert.deepEqual(first.map((r) => r.model), ['coop', 'coop', 'coop']);
    // The day is kept: it is the line between what they may have collected
    // themselves and what the platform collects and pays a share of.
    for (const r of first) assert.equal(r.coop_since, today());
    // And a start does not put back what the operator changed.
    assert.deepEqual(second.map((r) => r.model), ['coop', 'revshare', 'coop']);
  });
});

describe('what a reseller earns', () => {
  let r;
  let t;
  before(() => {
    r = reseller();
    t = account(r);
  });

  test('nothing on an invoice nobody has paid', () => {
    const inv = b.generateInvoice(t, '2027-02-05');
    assert.deepEqual(pay.reconcileEarnings({ resellerId: r }), []);
    assert.deepEqual(earningsOf(inv.id), []);
  });

  test('the margin, once it is paid: before tax, less the buy price', () => {
    const inv = db.prepare('SELECT * FROM invoices WHERE tenant_id = ?').get(t);
    assert.equal(inv.subtotal_cents, 5990);
    b.payInvoice(inv.id, { method: 'check' });
    pay.reconcileEarnings({ resellerId: r });
    const [line] = earningsOf(inv.id);
    assert.equal(line.amount_cents, 2390);
    assert.equal(line.kind, 'margin');
    assert.deepEqual(
      { retail: line.retail_cents, wholesale: line.wholesale_cents, total: line.total_cents, collected: line.collected_cents },
      { retail: 5990, wholesale: 3600, total: inv.total_cents, collected: inv.total_cents },
    );
    // Named, not only pointed at: an account that closes takes its invoices.
    assert.equal(line.invoice_number, inv.number);
    assert.equal(line.tenant_name, `Acct ${t}`);
  });

  test('asking again writes nothing', () => {
    const before = db.prepare('SELECT count(*) AS n FROM reseller_earnings').get().n;
    assert.deepEqual(pay.reconcileEarnings(), []);
    assert.deepEqual(pay.reconcileEarnings({ resellerId: r }), []);
    assert.equal(db.prepare('SELECT count(*) AS n FROM reseller_earnings').get().n, before);
  });

  test('part of the margin on a part payment, and the rest when the rest comes in', () => {
    const inv = b.generateInvoice(t, '2027-03-05');
    b.payInvoice(inv.id, { amountCents: Math.round(inv.total_cents / 4), method: 'check' });
    pay.reconcileEarnings({ resellerId: r });
    const quarter = Math.round((2390 * Math.round(inv.total_cents / 4)) / inv.total_cents);
    assert.equal(sum(earningsOf(inv.id)), quarter);
    b.payInvoice(inv.id, { method: 'check' });
    pay.reconcileEarnings({ resellerId: r });
    // Two lines that come to the whole margin, to the cent.
    assert.equal(earningsOf(inv.id).length, 2);
    assert.equal(sum(earningsOf(inv.id)), 2390);
  });

  test('money that goes back takes its share of the margin back with it', () => {
    const inv = b.generateInvoice(t, '2027-04-05');
    b.payInvoice(inv.id, { method: 'check' });
    pay.reconcileEarnings({ resellerId: r });
    refund(inv, inv.total_cents);
    pay.reconcileEarnings({ resellerId: r });
    const lines = earningsOf(inv.id);
    assert.deepEqual(lines.map((l) => [l.kind, l.amount_cents]), [['margin', 2390], ['reversal', -2390]]);
    // The first line is still there as it was written. Nothing is edited.
    assert.equal(lines[0].collected_cents, inv.total_cents);
  });

  test('an overpayment earns no more than the margin', () => {
    const inv = b.generateInvoice(t, '2027-05-05');
    db.prepare(`INSERT INTO payments (tenant_id, invoice_id, amount_cents, method) VALUES (?,?,?,'check')`).run(t, inv.id, inv.total_cents * 2);
    pay.reconcileEarnings({ resellerId: r });
    assert.equal(sum(earningsOf(inv.id)), 2390);
  });

  test('nothing on a draft, and nothing on an account priced under buy price', () => {
    const draft = b.generateInvoice(t, '2027-06-05', { status: 'draft' });
    db.prepare(`INSERT INTO payments (tenant_id, invoice_id, amount_cents, method) VALUES (?,?,?,'check')`).run(t, draft.id, draft.total_cents);
    const cheap = account(r);
    db.prepare('UPDATE tenants SET discount_pct = 60 WHERE id = ?').run(cheap);
    const under = b.generateInvoice(cheap, '2027-02-05');
    assert.ok(under.subtotal_cents < 3600);
    b.payInvoice(under.id, { method: 'check' });
    pay.reconcileEarnings({ resellerId: r });
    assert.deepEqual(earningsOf(draft.id), []);
    assert.deepEqual(earningsOf(under.id), []);
  });

  test('nothing on an invoice from before they went onto Co-Op', () => {
    // It was billed under the old terms, and they may have collected it themselves.
    const late = reseller({ since: '2027-06-01' });
    const acct = account(late);
    const old = b.generateInvoice(acct, '2027-02-05');
    db.prepare("UPDATE invoices SET issued_at = '2027-05-31 23:00:00' WHERE id = ?").run(old.id);
    const fresh = b.generateInvoice(acct, '2027-03-05');
    db.prepare("UPDATE invoices SET issued_at = '2027-06-01 00:10:00' WHERE id = ?").run(fresh.id);
    b.payInvoice(old.id, { method: 'check' });
    b.payInvoice(fresh.id, { method: 'check' });
    pay.reconcileEarnings({ resellerId: late });
    assert.deepEqual(earningsOf(old.id), []);
    assert.equal(sum(earningsOf(fresh.id)), 2390);
  });

  test('nothing in the ledger for a reseller on other terms', () => {
    const wholesale = reseller({ model: 'markup' });
    const inv = b.generateInvoice(account(wholesale), '2027-02-05');
    b.payInvoice(inv.id, { method: 'check' });
    pay.reconcileEarnings();
    assert.deepEqual(earningsOf(inv.id), []);
  });

  test('what was earned on an account stays earned when the account closes', () => {
    const closing = account(r);
    const inv = b.generateInvoice(closing, '2027-02-05');
    b.payInvoice(inv.id, { method: 'check' });
    pay.reconcileEarnings({ resellerId: r });
    db.prepare('DELETE FROM tenants WHERE id = ?').run(closing);
    assert.equal(db.prepare('SELECT count(*) AS n FROM invoices WHERE id = ?').get(inv.id).n, 0);
    pay.reconcileEarnings({ resellerId: r });
    const [line] = earningsOf(inv.id);
    assert.equal(line.amount_cents, 2390);
    assert.equal(line.tenant_name, `Acct ${closing}`);
  });
});

describe('being paid', () => {
  // One paid invoice here earns $23.90, so a reseller needs five accounts
  // paying to pass $100.
  const earn = (r, accounts, period) => {
    for (let i = 0; i < accounts; i++) {
      const inv = b.generateInvoice(account(r), period);
      b.payInvoice(inv.id, { method: 'check' });
    }
  };
  const statementsOf = (r) => db.prepare('SELECT * FROM reseller_statements WHERE reseller_id = ? ORDER BY id').all(r);

  test('the last day of the month is worked out, February and leap years included', () => {
    for (const day of ['2027-01-31', '2027-02-28', '2028-02-29', '2027-04-30', '2027-12-31']) assert.equal(pay.isLastDayOfMonth(day), true, day);
    for (const day of ['2027-01-30', '2028-02-28', '2027-04-29', '2027-03-01']) assert.equal(pay.isLastDayOfMonth(day), false, day);
    // By the platform's calendar: late evening in New York on the 30th is
    // already the 31st in UTC, and it is not yet the day.
    assert.equal(pay.nextPayoutDate(at('2027-07-31T01:00:00Z')), '2027-07-31');
    assert.deepEqual(pay.cutStatements({ now: at('2027-07-31T01:00:00Z') }), []);
  });

  test('no statement before the last day, however much is owed', () => {
    const r = reseller();
    earn(r, 5, '2027-02-05');
    assert.deepEqual(pay.cutStatements({ now: at('2027-02-27T15:00:00Z'), resellerId: r }), []);
    // Owed and payable, and waiting for the day.
    const view = pay.payoutsFor(r, { now: at('2027-02-27T15:00:00Z') });
    assert.equal(view.pending.total_cents, 5 * 2390);
    assert.equal(view.pending.payable, true);
    assert.equal(view.next_payout_date, '2027-02-28');
    assert.deepEqual(statementsOf(r), []);
  });

  test('on the last day, one statement for everything owed, due that day', () => {
    const r = reseller();
    earn(r, 5, '2027-02-05');
    const [s] = pay.cutStatements({ now: at('2027-02-28T15:00:00Z'), resellerId: r });
    assert.equal(s.total_cents, 5 * 2390);
    assert.equal(s.status, 'due');
    assert.equal(s.due_date, '2027-02-28');
    assert.equal(s.period, '2027-02');
    assert.equal(s.number, `PAY-202702-${String(r).padStart(4, '0')}`);
    // Its lines are the ones it paid, and nothing is left waiting.
    assert.equal(pay.statementWithLines(s.id).lines.length, 5);
    assert.equal(pay.pendingFor(r).total_cents, 0);
    // Later the same day: nothing more to cut.
    assert.deepEqual(pay.cutStatements({ now: at('2027-02-28T20:00:00Z'), resellerId: r }), []);
  });

  test('under $100 nothing is cut, and it rolls into the month it gets there', () => {
    const r = reseller();
    earn(r, 4, '2027-02-05'); // $95.60
    assert.deepEqual(pay.cutStatements({ now: at('2027-02-28T15:00:00Z'), resellerId: r }), []);
    assert.equal(pay.pendingFor(r).total_cents, 4 * 2390);
    assert.equal(pay.payoutsFor(r).pending.payable, false);

    earn(r, 1, '2027-03-05');
    const [s] = pay.cutStatements({ now: at('2027-03-31T15:00:00Z'), resellerId: r });
    assert.equal(s.total_cents, 5 * 2390);
    assert.equal(s.period, '2027-03');
  });

  test('the minimum is the operator\'s to set', () => {
    const r = reseller();
    earn(r, 1, '2027-02-05');
    process.env.PAYOUT_MINIMUM_CENTS = '2000';
    try {
      assert.equal(pay.payoutMinimum(), 2000);
      assert.equal(pay.cutStatements({ now: at('2027-02-28T15:00:00Z'), resellerId: r }).length, 1);
    } finally {
      delete process.env.PAYOUT_MINIMUM_CENTS;
    }
    assert.equal(pay.payoutMinimum(), 10_000);
  });

  test('money that went back after a payout comes off the next one', () => {
    const r = reseller();
    const acct = account(r);
    const first = b.generateInvoice(acct, '2027-02-05');
    b.payInvoice(first.id, { method: 'check' });
    earn(r, 4, '2027-02-05');
    const [paidOut] = pay.cutStatements({ now: at('2027-02-28T15:00:00Z'), resellerId: r });
    assert.equal(paidOut.total_cents, 5 * 2390);

    refund(first, first.total_cents);
    earn(r, 5, '2027-03-05');
    // Owed for March: five new margins, less the one that was taken back.
    assert.equal(pay.payoutsFor(r).pending.total_cents, 4 * 2390);
    assert.deepEqual(pay.cutStatements({ now: at('2027-03-31T15:00:00Z'), resellerId: r }), [], 'under the minimum once the refund is taken off');
    earn(r, 1, '2027-04-05');
    const [next] = pay.cutStatements({ now: at('2027-04-30T15:00:00Z'), resellerId: r });
    assert.equal(next.total_cents, 5 * 2390);
    assert.ok(pay.statementWithLines(next.id).lines.some((l) => l.kind === 'reversal' && l.amount_cents === -2390));
    // What was already paid is not reopened.
    assert.equal(db.prepare('SELECT total_cents FROM reseller_statements WHERE id = ?').get(paidOut.id).total_cents, 5 * 2390);
  });

  test('the operator can pay early, and still not under the minimum', () => {
    const r = reseller();
    earn(r, 2, '2027-02-05');
    assert.deepEqual(pay.cutStatements({ now: at('2027-02-10T15:00:00Z'), force: true, resellerId: r }), []);
    earn(r, 3, '2027-02-05');
    const [early] = pay.cutStatements({ now: at('2027-02-10T15:00:00Z'), force: true, resellerId: r });
    assert.equal(early.total_cents, 5 * 2390);
    // A second one in the same month takes the next number.
    earn(r, 5, '2027-02-05');
    const [second] = pay.cutStatements({ now: at('2027-02-20T15:00:00Z'), force: true, resellerId: r });
    assert.equal(second.number, `${early.number}-2`);
    // And the automatic run at month end does not cut a third for the same month.
    earn(r, 5, '2027-02-05');
    assert.deepEqual(pay.cutStatements({ now: at('2027-02-28T15:00:00Z'), resellerId: r }), []);
  });

  test('a statement is marked paid once, with how', () => {
    const r = reseller();
    earn(r, 5, '2027-02-05');
    const [s] = pay.cutStatements({ now: at('2027-02-28T15:00:00Z'), resellerId: r });
    const paid = pay.markStatementPaid(s.id, { reference: 'ACH 4417', by: 'Operator' });
    assert.deepEqual({ status: paid.status, ref: paid.paid_reference, by: paid.paid_by }, { status: 'paid', ref: 'ACH 4417', by: 'Operator' });
    assert.ok(paid.paid_at);
    assert.throws(() => pay.markStatementPaid(s.id, {}), /already marked paid/);
    assert.throws(() => pay.markStatementPaid(999999, {}), /not found/);
    const view = pay.payoutsFor(r);
    assert.equal(view.paid_cents, 5 * 2390);
    assert.equal(view.due_cents, 0);
  });

  test('the platform sees everybody: what is waiting, what is due, what was paid', () => {
    const r = reseller();
    earn(r, 5, '2027-02-05');
    pay.cutStatements({ now: at('2027-02-28T15:00:00Z'), resellerId: r });
    earn(r, 1, '2027-03-05');
    const overview = pay.payoutsOverview();
    const row = overview.resellers.find((x) => x.reseller_id === r);
    assert.deepEqual({ coop: row.coop, pending: row.pending_cents, due: row.due_cents }, { coop: true, pending: 2390, due: 5 * 2390 });
    assert.ok(overview.due.some((s) => s.reseller_id === r));
    assert.equal(overview.minimum_cents, 10_000);
  });
});

describe('the price is the reseller\'s, down to their buy price', () => {
  test('at or above it is theirs to set; below it is refused, and only under Co-Op', () => {
    const coop = reseller();
    const wholesale = reseller({ model: 'markup' });
    assert.doesNotThrow(() => pay.assertAtOrAboveBuyPrice(coop, 1800, 1800, 'Business'));
    assert.doesNotThrow(() => pay.assertAtOrAboveBuyPrice(coop, 9900, 1800, 'Business'));
    assert.doesNotThrow(() => pay.assertAtOrAboveBuyPrice(coop, undefined, 1800, 'Business'));
    assert.throws(
      () => pay.assertAtOrAboveBuyPrice(coop, 1799, 1800, 'Business'),
      (err) => err.status === 422 && /Business cannot be priced at \$17\.99: it costs you \$18\.00/.test(err.message) && err.details.monthly_price_cents === 'At least $18.00',
    );
    // A reseller who buys at wholesale sells for what they like.
    assert.doesNotThrow(() => pay.assertAtOrAboveBuyPrice(wholesale, 100, 1800, 'Business'));
  });

  test('a quote discounted to below what the deal costs is refused, and left as it was', () => {
    const coop = reseller();
    const item = [{ kind: 'seat', plan_id: 1, quantity: 2 }];
    const quote = quotes.createQuote({ resellerId: coop, prospectName: 'Prospect', discountPct: 10, items: item, createdBy: 't' });
    assert.ok(quote.totals.monthly_cents >= quote.totals.wholesale_monthly_cents);

    assert.throws(
      () => quotes.createQuote({ resellerId: coop, prospectName: 'Too cheap', discountPct: 50, items: item, createdBy: 't' }),
      (err) => err.status === 422 && /costs you \$36\.00/.test(err.message),
    );
    assert.equal(db.prepare("SELECT count(*) AS n FROM quotes WHERE prospect_name = 'Too cheap'").get().n, 0);

    assert.throws(() => quotes.updateQuote(quote.id, { discount_pct: 50 }), /at or above your buy price/);
    assert.equal(db.prepare('SELECT discount_pct FROM quotes WHERE id = ?').get(quote.id).discount_pct, 10);

    // The platform may quote as it likes, and so may a reseller on other terms.
    assert.doesNotThrow(() => quotes.updateQuote(quote.id, { discount_pct: 50 }, undefined, { byPlatform: true }));
    const wholesale = reseller({ model: 'markup' });
    assert.doesNotThrow(() => quotes.createQuote({ resellerId: wholesale, prospectName: 'Theirs', discountPct: 50, items: item, createdBy: 't' }));
  });
});

describe('who keeps the books', () => {
  test('a Co-Op reseller may not bill their customers; the platform may, and other resellers still do', () => {
    const coop = reseller();
    const wholesale = reseller({ model: 'markup' });
    const theirs = account(coop);
    const own = account(wholesale);
    const asReseller = { scope: { isSuper: false } };
    const asPlatform = { scope: { isSuper: true } };
    assert.throws(() => pay.assertMayBill(asReseller, theirs), (err) => err.status === 403 && /done by the platform under the Co-Op agreement/.test(err.message));
    assert.doesNotThrow(() => pay.assertMayBill(asPlatform, theirs));
    assert.doesNotThrow(() => pay.assertMayBill(asReseller, own));
    assert.equal(pay.coopResellerFor(theirs).id, coop);
    assert.equal(pay.coopResellerFor(own), null);
  });
});
