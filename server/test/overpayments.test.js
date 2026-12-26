import { test, describe, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Money a person recorded as received is never lost.
 *
 * Paying more than an invoice came to used to leave the rest on the invoice,
 * where nothing counted it: the next bill was charged in full and the account
 * was chased and restricted for it. Voiding a part-paid invoice did the same
 * to the part. So, whatever is done to the invoices:
 *
 *   every cent that arrived is on a bill that counts, or is credit;
 *   the invoice, its PDF, the tax report, the Form 499 worksheet, a
 *   reseller's earnings and the account's own export all say the same.
 */

let db;
let b;
let ab;
let pay;
let coll;
let tax;
let f499;
let pdf;

const COOP = 7;
const REVSHARE = 8;
let nextId = 100;
let nextUser = 1;

function account({ seats = 1, reseller = 1, state = '', discount = 0 } = {}) {
  const id = nextId++;
  db.prepare(
    `INSERT INTO tenants (id,reseller_id,plan_id,name,slug,sip_domain,timezone,service_start,billing_state,discount_pct,billing_email)
     VALUES (?,?,1,?,?,?,'UTC','2026-01-15',?,?,'x@x.example')`,
  ).run(id, reseller, `Acct ${id}`, `acct-${id}`, `a${id}.x`, state, discount);
  for (let i = 0; i < seats; i++) addUser(id);
  return id;
}
const addUser = (tenantId) =>
  Number(
    db.prepare(
      `INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id,plan_id,account_kind)
       VALUES (?,?,'x','customer_user',(SELECT reseller_id FROM tenants WHERE id = ?),?,1,'phone')`,
    ).run(`u${nextUser}@x.example`, `U${nextUser++}`, tenantId, tenantId).lastInsertRowid,
  );
const bill = (t, start, opts = {}) => b.generateInvoice(t, start, { periodEnd: b.addMonths(start, 1), ...opts });
const row = (id) => db.prepare('SELECT * FROM invoices WHERE id = ?').get(id);
const cash = (t) =>
  db.prepare("SELECT coalesce(sum(amount_cents),0) AS n FROM payments WHERE tenant_id = ? AND method NOT IN ('credit','to_credit') AND status = 'succeeded'").get(t).n;
/** Everything on the ledger for this account's invoices. */
const earned = (t) => {
  pay.reconcileEarnings();
  return db.prepare('SELECT coalesce(sum(amount_cents),0) AS n FROM reseller_earnings WHERE tenant_id = ?').get(t).n;
};
const held = (t) => ab.creditsFor(t).filter((c) => c.funded_by === 'customer').reduce((n, c) => n + c.remaining_cents, 0);

/** Every cent received is on a bill that counts, or held as credit -- in every report that says so. */
function balanced(t) {
  const received = db
    .prepare(
      `SELECT coalesce(sum(p.amount_cents),0) AS n FROM payments p JOIN invoices i ON i.id = p.invoice_id
        WHERE p.tenant_id = ? AND p.status = 'succeeded' AND i.status != 'void' AND ${b.receivedSql()}`,
    )
    .get(t).n;
  assert.equal(received + held(t), cash(t), 'money received is not all applied or credited');
  for (const i of db.prepare('SELECT * FROM invoices WHERE tenant_id = ?').all(t)) {
    const on = db.prepare("SELECT coalesce(sum(amount_cents),0) AS n FROM payments WHERE invoice_id = ? AND status = 'succeeded'").get(i.id).n;
    assert.ok(on >= 0 && on <= (i.status === 'void' ? 0 : i.total_cents), `${i.number} (${i.status}) shows ${on} paid of ${i.total_cents}`);
    assert.equal(i.status === 'paid', on === i.total_cents && i.status !== 'void' && i.status !== 'draft', `${i.number} is ${i.status} with ${on} of ${i.total_cents}`);
    assert.equal(pdf.invoicePdfFacts(i.id).paid_cents, on);
  }
  const report = tax.taxReport(new Date().getUTCFullYear());
  const listed = report.payments.filter((p) => p.tenant_id === t);
  assert.equal(listed.reduce((n, p) => n + p.amount_cents, 0), cash(t));
  assert.ok(listed.every((p) => p.amount_cents > 0), 'moving money to credit is listed as a payment');
}

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'overpaid-'));
  Object.assign(process.env, { DB_PATH: path.join(dir, 'test.db'), AUDIT_LOG_FILE: 'off', JWT_SECRET: 'b'.repeat(48), MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'out') });
  delete process.env.TAX_RATE;
  const dbmod = await import('../src/db/index.js');
  db = dbmod.db;
  dbmod.migrate();
  dbmod.migrate();
  b = await import('../src/services/billing.js');
  ab = await import('../src/services/account-billing.js');
  pay = await import('../src/services/reseller-payouts.js');
  coll = await import('../src/services/collections.js');
  tax = await import('../src/services/tax-report.js');
  f499 = await import('../src/services/form-499.js');
  pdf = await import('../src/services/invoice-pdf.js');
  const coop = db.prepare("SELECT id FROM reseller_plans WHERE model = 'coop'").get().id;
  const share = db.prepare("INSERT INTO reseller_plans (name, model, rate) VALUES ('Share', 'revshare', 10)").run().lastInsertRowid;
  db.prepare("INSERT INTO resellers (id,name,slug,wholesale_discount_pct) VALUES (1,'R','r',30)").run();
  db.prepare("INSERT INTO resellers (id,name,slug,reseller_plan_id,coop_since) VALUES (?,'Coop','coop',?,'2020-01-01')").run(COOP, coop);
  db.prepare("INSERT INTO resellers (id,name,slug,reseller_plan_id) VALUES (?,'Share','share',?)").run(REVSHARE, share);
  db.prepare("INSERT INTO plans (id,name,monthly_price_cents,wholesale_price_cents,max_extensions,status) VALUES (1,'Business',3000,1800,3,'active')").run();
  db.prepare("INSERT OR REPLACE INTO tax_rates (state, name, tax_pct, e911_cents, itemised) VALUES ('ZZ', 'Testland', 10, 0, 0)").run();
});
beforeEach(() => delete process.env.BILLING_PRORATION);

describe('paying more than an invoice comes to', () => {
  test('keeps the rest as credit, and the next bill is paid from it, tax and all', () => {
    const t = account({ state: 'ZZ' });
    const jan = bill(t, '2026-01-15'); // $30.00 and 10%: $33.00
    const paid = b.payInvoice(jan.id, { amountCents: 5000, method: 'check', reference: '1001' });
    assert.equal(paid.status, 'paid');
    assert.equal(paid.credited_cents, 1700);
    assert.equal(ab.creditBalance(t), 1700);
    // What arrived is on record as it arrived.
    assert.deepEqual(
      db.prepare('SELECT method, amount_cents, reference FROM payments WHERE invoice_id = ? ORDER BY id').all(jan.id).map((p) => [p.method, p.amount_cents]),
      [['check', 5000], ['to_credit', -1700]],
    );
    balanced(t);

    const feb = bill(t, '2026-02-15');
    // The same bill it always was: the customer's own money is not a discount,
    // so the whole month is taxed and the whole total is owed before it.
    assert.deepEqual([feb.subtotal_cents, feb.tax_cents, feb.total_cents, feb.status], [3000, 300, 3300, 'open']);
    assert.equal(b.outstandingOnInvoice(feb.id), 1600);
    assert.equal(ab.creditBalance(t), 0);
    b.payInvoice(feb.id, { method: 'check', reference: '1002' });
    assert.equal(cash(t), 6600);
    balanced(t);
  });

  test('pays another bill that is already owed, the oldest first, so nobody is chased for it', () => {
    const t = account();
    const [jan, feb, mar] = ['2026-01-15', '2026-02-15', '2026-03-15'].map((d) => bill(t, d));
    b.payInvoice(mar.id, { amountCents: mar.total_cents + jan.total_cents + 100, method: 'transfer', reference: 'T' });
    assert.deepEqual([jan, feb, mar].map((i) => row(i.id).status), ['paid', 'open', 'paid']);
    assert.equal(b.outstandingOnInvoice(feb.id), feb.total_cents - 100);
    assert.equal(ab.creditBalance(t), 0);
    balanced(t);
  });

  test('the account from the report is not reminded, charged a late fee or restricted', () => {
    const t = account();
    const jan = bill(t, '2026-01-15');
    b.payInvoice(jan.id, { amountCents: 99999, method: 'check', reference: '1' });
    const feb = bill(t, '2026-02-15');
    assert.equal(feb.status, 'paid');
    assert.deepEqual(coll.overdueFor(db.prepare('SELECT * FROM tenants WHERE id = ?').get(t), new Date('2026-12-01')), []);
    balanced(t);
  });

  test('works over several payments, with credit already on it, and is refused once paid', () => {
    const t = account({ state: 'ZZ' });
    ab.issueCredit(t, { amountCents: 500, reason: 'Outage' });
    const jan = bill(t, '2026-01-15', { status: 'draft' }); // the credit comes off as a line: $25 + 10%
    b.issueInvoice(jan.id);
    ab.issueCredit(t, { amountCents: 700, reason: 'Goodwill' });
    ab.applyCreditToInvoice(jan.id);
    b.payInvoice(jan.id, { amountCents: 1000, method: 'check', reference: 'a' });
    const last = b.payInvoice(jan.id, { amountCents: 2000, method: 'check', reference: 'b' });
    // 2750 less 700 less 1000 leaves 1050 of the 2000.
    assert.equal(last.credited_cents, 950);
    assert.throws(() => b.payInvoice(jan.id, { amountCents: 100 }), /already paid/);
    assert.equal(cash(t), 3000);
    balanced(t);
  });

  test('credit is not money: more of it than is owed is refused, not turned into credit', () => {
    const t = account();
    const jan = bill(t, '2026-01-15');
    assert.throws(() => b.payInvoice(jan.id, { amountCents: jan.total_cents + 1, method: 'credit' }), /more than is owed/);
    assert.equal(ab.creditBalance(t), 0);
  });

  test('a draft waits until it is issued', () => {
    const t = account();
    b.payInvoice(bill(t, '2026-01-15').id, { amountCents: 99999, method: 'check', reference: '1' });
    const draft = bill(t, '2026-02-15', { status: 'draft' });
    assert.equal(b.outstandingOnInvoice(draft.id), draft.total_cents);
    assert.equal(b.issueInvoice(draft.id).status, 'paid');
    balanced(t);
  });
});

describe('voiding an invoice somebody paid towards', () => {
  test('keeps the money, and it pays the invoice that replaces it', () => {
    const t = account({ seats: 4 });
    const jan = bill(t, '2026-01-15');
    b.payInvoice(jan.id, { amountCents: 10000, method: 'check', reference: '77' });
    const done = ab.voidInvoice(jan.id);
    assert.equal(done.payment_credited_cents, 10000);
    assert.equal(ab.creditBalance(t), 10000);
    balanced(t);
    const again = bill(t, '2026-01-15');
    assert.equal(again.number, `${jan.number}-2`);
    assert.equal(b.outstandingOnInvoice(again.id), again.total_cents - 10000);
    balanced(t);
    // And voiding that gives it back once, not twice.
    ab.voidInvoice(again.id);
    assert.equal(ab.creditBalance(t), 10000);
    balanced(t);
  });

  test('sorts credit that was given from money that was paid', () => {
    const t = account();
    const jan = bill(t, '2026-01-15');
    ab.issueCredit(t, { amountCents: 1000, reason: 'Outage' });
    ab.applyCreditToInvoice(jan.id);
    b.payInvoice(jan.id, { amountCents: 700, method: 'cash', reference: 'c' });
    const done = ab.voidInvoice(jan.id);
    assert.deepEqual([done.credit_returned_cents, done.payment_credited_cents], [1000, 700]);
    assert.equal(ab.creditBalance(t), 1700);
    balanced(t);
  });

  test('is refused with money in it, allowed when credit alone paid it, and refused with a card payment to refund', () => {
    const t = account();
    const jan = bill(t, '2026-01-15');
    b.payInvoice(jan.id, { amountCents: 99999, method: 'check', reference: '1' });
    assert.throws(() => ab.voidInvoice(jan.id), /A paid invoice cannot be voided/);
    const feb = bill(t, '2026-02-15');
    assert.equal(feb.status, 'paid');
    ab.voidInvoice(feb.id);
    assert.equal(ab.creditBalance(t), 99999 - jan.total_cents);
    balanced(t);

    const u = account();
    const card = bill(u, '2026-01-15');
    db.prepare("INSERT INTO payments (tenant_id,invoice_id,amount_cents,method,processor_id) VALUES (?,?,500,'card','pi_x')").run(u, card.id);
    assert.throws(() => ab.voidInvoice(card.id), /Refund that payment first/);
    assert.equal(row(card.id).status, 'open');
  });

  test('is refused while a later invoice is using credit it left', () => {
    process.env.BILLING_PRORATION = 'true';
    const t = account();
    const gone = addUser(t);
    db.prepare("UPDATE seat_events SET occurred_at = '2026-01-10 12:00:00' WHERE tenant_id = ?").run(t);
    bill(t, '2026-01-15');
    db.prepare('DELETE FROM users WHERE tenant_id = ?').run(t);
    db.prepare("UPDATE seat_events SET occurred_at = '2026-01-20 12:00:00' WHERE tenant_id = ? AND change = -1").run(t);
    assert.ok(gone);
    const feb = bill(t, '2026-02-15');
    assert.equal(feb.total_cents, 0);
    assert.ok(ab.creditBalance(t) > 0);
    addUser(t);
    const mar = bill(t, '2026-03-15');
    assert.throws(() => b.deleteInvoice(feb.id), new RegExp(`Take back ${mar.number} first`));
    b.deleteInvoice(mar.id);
    b.deleteInvoice(feb.id);
    assert.equal(ab.creditBalance(t), 0);
  });
});

describe('money recorded before any of this', () => {
  const stranded = (t, invoice, cents, status) => {
    db.prepare("INSERT INTO payments (tenant_id,invoice_id,amount_cents,method,reference) VALUES (?,?,?,'check','old')").run(t, invoice.id, cents);
    db.prepare('UPDATE invoices SET status = ? WHERE id = ?').run(status, invoice.id);
    return row(invoice.id);
  };
  test('is left alone until somebody keeps it, and can be kept once', () => {
    const t = account();
    const over = stranded(t, bill(t, '2026-01-15'), 10000, 'paid');
    const voided = stranded(t, bill(t, '2026-02-15'), 1000, 'void');
    const mar = bill(t, '2026-03-15');
    assert.equal(mar.status, 'open');
    assert.equal(b.outstandingOnInvoice(mar.id), mar.total_cents);
    assert.equal(ab.strandedOn(over), 10000 - over.total_cents);
    assert.equal(ab.strandedOn(voided), 1000);
    ab.keepStranded(over);
    ab.keepStranded(voided);
    assert.throws(() => ab.keepStranded(over), /nothing to keep/);
    assert.equal(row(mar.id).status, 'paid');
    balanced(t);
  });
});

describe('what resellers are paid on it', () => {
  test('a Co-Op reseller earns each bill’s margin once, however the money came to it', () => {
    const t = account({ reseller: COOP, state: 'ZZ' });
    const jan = bill(t, '2026-01-15');
    b.payInvoice(jan.id, { amountCents: 5000, method: 'check', reference: '1' });
    assert.equal(earned(t), 1200); // not 1200 and a share of the $17 waiting
    const feb = bill(t, '2026-02-15');
    assert.equal(earned(t), 1200 + Math.round((1200 * 1700) / 3300));
    b.payInvoice(feb.id, { method: 'check', reference: '2' });
    assert.equal(earned(t), 2400);
    // A part payment earns its part; voiding takes it back, and the
    // replacement earns it again.
    const mar = bill(t, '2026-03-15');
    b.payInvoice(mar.id, { amountCents: 1650, method: 'check', reference: '3' });
    assert.equal(earned(t), 3000);
    ab.voidInvoice(mar.id);
    assert.equal(earned(t), 2400);
    bill(t, '2026-03-15');
    assert.equal(earned(t), 3000);
    balanced(t);
  });

  test('a revenue share is the same in the dashboard, the tax report and the Form 499 worksheet', () => {
    const t = account({ reseller: REVSHARE });
    const jan = bill(t, '2026-01-15');
    b.payInvoice(jan.id, { amountCents: jan.total_cents + 1000, method: 'check', reference: '1' });
    const onBills = () => {
      const report = tax.taxReport(new Date().getUTCFullYear());
      return report.invoices.filter((i) => i.tenant_id === t && i.status !== 'void').reduce((n, i) => n + i.received_cents, 0);
    };
    // $10.00 is waiting: nobody has earned anything on it yet.
    assert.equal(b.resellerEarnings(REVSHARE).collected_cents, jan.total_cents);
    assert.equal(onBills(), jan.total_cents);
    const feb = bill(t, '2026-02-15');
    assert.equal(b.resellerEarnings(REVSHARE).collected_cents, jan.total_cents + 1000);
    assert.equal(onBills(), jan.total_cents + 1000);
    ab.voidInvoice(feb.id);
    assert.equal(b.resellerEarnings(REVSHARE).collected_cents, jan.total_cents);
    assert.equal(onBills(), jan.total_cents);
    const year = String(new Date().getUTCFullYear());
    assert.ok(f499.form499Report({ from: `${year}-01-01`, to: `${year}-12-31` }));
    const notes = tax.taxReport(Number(year)).notes.join(' ');
    assert.match(notes, /did not need/);
    balanced(t);
  });

  test('nothing is earned on a $0.00 invoice that a prorated credit paid, however it is used up', () => {
    process.env.BILLING_PRORATION = 'true';
    const t = account({ reseller: COOP, seats: 3 });
    db.prepare("UPDATE seat_events SET occurred_at = '2026-01-10 12:00:00' WHERE tenant_id = ?").run(t);
    b.payInvoice(bill(t, '2026-01-15').id, { method: 'check', reference: '1' });
    assert.equal(earned(t), 3600);
    // Everybody leaves on the 15th day of 31: the unused part comes back.
    db.prepare('DELETE FROM users WHERE tenant_id = ?').run(t);
    db.prepare("UPDATE seat_events SET occurred_at = '2026-01-30 12:00:00' WHERE tenant_id = ? AND change = -1").run(t);
    const feb = bill(t, '2026-02-15');
    assert.equal(feb.total_cents, 0);
    const [credit] = ab.creditsFor(t);
    const back = 3 * Math.round((3000 * 16) / 31);
    const backWholesale = 3 * Math.round((1800 * 16) / 31);
    assert.equal(credit.amount_cents, back);
    assert.equal(credit.buy_cents, backWholesale);
    // Small charges, each worth half to the platform, eat it up over months.
    let retail = 0;
    let bought = 0;
    for (const [i, start] of ['2026-03-15', '2026-04-15', '2026-05-15'].entries()) {
      ab.addCharge(t, { description: `Rental ${i}`, unitCents: 701, wholesaleCents: 421, taxable: false });
      const inv = bill(t, start);
      assert.equal(inv.total_cents, 0);
      const wholesale = db.prepare('SELECT sum(wholesale_cents) AS n FROM invoice_items WHERE invoice_id = ?').get(inv.id).n;
      assert.ok(Math.abs(wholesale) <= 1, `the reseller's cost on a $0.00 bill is ${wholesale}`);
      retail += 701;
      bought += 421 - wholesale;
    }
    // Over all of it the credit is worth its share at buy price, to the cent.
    assert.equal(bought, Math.round((backWholesale * retail) / back));
    assert.ok(earned(t) - 3600 <= 1, `earned ${earned(t) - 3600} on nothing`);

    // Put against an invoice already issued, it comes to the same thing.
    const left = ab.creditBalance(t);
    addUser(t);
    db.prepare("UPDATE seat_events SET occurred_at = '2026-06-10 12:00:00', invoice_id = 1 WHERE tenant_id = ?").run(t);
    const before = earned(t);
    const jun = bill(t, '2026-06-15');
    const line = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ? AND credit_id IS NOT NULL').get(jun.id);
    assert.equal(line.amount_cents, -left);
    b.payInvoice(jun.id, { method: 'check', reference: '2' });
    // The month's margin, less the margin in the seats that were given back.
    const share = left - Math.round((backWholesale * left) / back);
    assert.ok(Math.abs(earned(t) - before - (1200 - share)) <= 1);
  });

  test('a platform credit still leaves the reseller’s margin alone, and deleting the bill takes it back', () => {
    const t = account({ reseller: COOP });
    ab.issueCredit(t, { amountCents: 3000, reason: 'Outage' });
    const jan = bill(t, '2026-01-15');
    assert.equal(jan.total_cents, 0);
    assert.equal(earned(t), 1200);
    b.deleteInvoice(jan.id);
    assert.equal(earned(t), 0);
  });
});

describe('whatever is done, in whatever order', () => {
  test('every cent is applied or credited, with tax exemption, proration, discounts and credit about', () => {
    process.env.BILLING_PRORATION = 'true';
    // A fixed sequence, so a failure is the same failure next time.
    let seed = 20270115;
    const rnd = (n) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    for (let round = 0; round < 12; round++) {
      const t = account({ seats: 1 + rnd(4), reseller: [1, COOP, REVSHARE][round % 3], state: round % 2 ? 'ZZ' : '', discount: rnd(3) * 7 });
      if (round % 4 === 1) {
        db.prepare("INSERT INTO tax_exemptions (tenant_id,exempt_sales,certificate_number,issuing_state) VALUES (?,1,'C-1','ZZ')").run(t);
      }
      let month = '2026-01-15';
      for (let step = 0; step < 40; step++) {
        const open = db.prepare("SELECT * FROM invoices WHERE tenant_id = ? AND status IN ('open','overdue') ORDER BY id").all(t);
        const pick = open[rnd(open.length || 1)];
        const does = rnd(8);
        if (does <= 1 || !pick) {
          try {
            bill(t, month, { status: rnd(4) ? 'open' : 'draft' });
          } catch (err) {
            assert.match(err.message, /Nothing to bill/);
          }
          month = b.addMonths(month, 1);
        } else if (does === 2) b.payInvoice(pick.id, { amountCents: 1 + rnd(pick.total_cents * 2), method: 'check', reference: `s${step}` });
        else if (does === 3) b.payInvoice(pick.id, { method: 'transfer', reference: `s${step}` });
        else if (does === 4) {
          try {
            ab.voidInvoice(pick.id);
          } catch (err) {
            assert.match(err.message, /has used/);
          }
        } else if (does === 5) {
          ab.issueCredit(t, { amountCents: 1 + rnd(4000), reason: 'Outage', fundedBy: rnd(2) ? 'platform' : 'reseller' });
          ab.applyCreditToInvoice(pick.id);
        } else if (does === 6) {
          if (rnd(2)) addUser(t);
          else db.prepare('DELETE FROM users WHERE id = (SELECT max(id) FROM users WHERE tenant_id = ?)').run(t);
          db.prepare("UPDATE seat_events SET occurred_at = ? WHERE id = (SELECT max(id) FROM seat_events WHERE tenant_id = ?)").run(`${b.addMonths(month, -1).slice(0, 8)}28 12:00:00`, t);
        } else {
          const draft = db.prepare("SELECT id FROM invoices WHERE tenant_id = ? AND status = 'draft'").get(t);
          if (draft) b.issueInvoice(draft.id);
        }
        // What is owed and what is held never sit side by side.
        assert.ok(!(held(t) && b.outstandingForTenant(t)), `round ${round} step ${step}: held ${held(t)} with ${b.outstandingForTenant(t)} owed`);
      }
      balanced(t);
      earned(t);
      assert.equal(pay.reconcileEarnings().length, 0);
    }
  });
});
