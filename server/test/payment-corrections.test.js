import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Putting money right: what was sent back to a customer, and a payment that
 * should not have been recorded.
 *
 * After every one of them the books are added up the long way:
 *
 *   what arrived, less what went back, is what is on bills that count plus
 *   what is held as credit;
 *   no invoice shows less than nothing paid or more than it came to, and one
 *   says "paid" exactly when it is;
 *   nothing that was written down has gone.
 */

let db;
let b;
let ab;
let pc;
let pay;
let tax;
let pdf;

const COOP = 7;
let nextId = 100;
let nextUser = 1;

function account({ seats = 1, reseller = 1 } = {}) {
  const id = nextId++;
  db.prepare(
    `INSERT INTO tenants (id,reseller_id,plan_id,name,slug,sip_domain,timezone,service_start) VALUES (?,?,1,?,?,?,'UTC','2026-01-15')`,
  ).run(id, reseller, `Acct ${id}`, `acct-${id}`, `a${id}.x`);
  for (let i = 0; i < seats; i++) {
    db.prepare(
      `INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id,plan_id,account_kind) VALUES (?,'U','x','customer_user',?,?,1,'phone')`,
    ).run(`u${nextUser++}@x.example`, reseller, id);
  }
  return id;
}
const bill = (t, start, opts = {}) => b.generateInvoice(t, start, { periodEnd: b.addMonths(start, 1), ...opts });
const inv = (id) => db.prepare('SELECT * FROM invoices WHERE id = ?').get(id);
const one = (sql, ...p) => db.prepare(sql).get(...p).n;
const paidOn = (id) => one("SELECT coalesce(sum(amount_cents),0) AS n FROM payments WHERE invoice_id = ? AND status = 'succeeded'", id);
const latest = (t) => db.prepare("SELECT * FROM payments WHERE tenant_id = ? AND method NOT IN ('credit','to_credit','undone') ORDER BY id DESC LIMIT 1").get(t);
const pays = (i, amountCents, method = 'check', reference = 'r') => b.payInvoice(i.id, { amountCents, method, reference });
const earned = (t) => {
  pay.reconcileEarnings();
  return one('SELECT coalesce(sum(amount_cents),0) AS n FROM reseller_earnings WHERE tenant_id = ?', t);
};

const seen = new Map();
function balanced(t) {
  const arrived = one("SELECT coalesce(sum(amount_cents),0) AS n FROM payments WHERE tenant_id = ? AND method NOT IN ('credit','to_credit') AND status = 'succeeded'", t);
  const back = one("SELECT coalesce(sum(amount_cents),0) AS n FROM credit_returns WHERE tenant_id = ? AND kind = 'returned'", t);
  const onBills = one(
    `SELECT coalesce(sum(p.amount_cents),0) AS n FROM payments p JOIN invoices i ON i.id = p.invoice_id
      WHERE p.tenant_id = ? AND p.status = 'succeeded' AND i.status != 'void' AND ${b.receivedSql()}`, t,
  );
  const credits = ab.creditsFor(t);
  const held = credits.filter((c) => c.funded_by === 'customer').reduce((n, c) => n + c.remaining_cents, 0);
  assert.equal(onBills + held, arrived - back, `on bills ${onBills} + held ${held} is not arrived ${arrived} - returned ${back}`);
  for (const c of credits) {
    assert.ok(c.remaining_cents >= 0 && c.used_cents >= 0);
    assert.equal(c.used_cents + c.remaining_cents + c.returned_cents + c.undone_cents, c.amount_cents, `credit ${c.id} does not add up`);
  }
  for (const i of db.prepare('SELECT * FROM invoices WHERE tenant_id = ?').all(t)) {
    const on = paidOn(i.id);
    assert.ok(on >= 0 && on <= (i.status === 'void' ? 0 : i.total_cents), `${i.number} (${i.status}) shows ${on} of ${i.total_cents}`);
    assert.equal(i.status === 'paid', on === i.total_cents && i.status !== 'void' && i.status !== 'draft', `${i.number} is ${i.status} with ${on} of ${i.total_cents}`);
    assert.equal(i.status === 'paid', Boolean(i.paid_at), `${i.number} paid_at`);
    assert.equal(pdf.invoicePdfFacts(i.id).paid_cents, on);
  }
  const listed = tax.taxReport(new Date().getUTCFullYear()).payments.filter((p) => p.tenant_id === t);
  assert.equal(listed.reduce((n, p) => n + p.amount_cents, 0), arrived, 'the tax report collected something else');
  // Never fewer rows than before, and the amounts of the old ones as they were.
  const rows = db.prepare('SELECT id, amount_cents FROM payments WHERE tenant_id = ? ORDER BY id').all(t);
  const old = seen.get(t) ?? [];
  assert.deepEqual(rows.slice(0, old.length), old, 'a payment that was recorded has changed or gone');
  seen.set(t, rows);
}

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corrections-'));
  Object.assign(process.env, { DB_PATH: path.join(dir, 'test.db'), AUDIT_LOG_FILE: 'off', JWT_SECRET: 'b'.repeat(48), MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'out') });
  process.env.TAX_RATE = '0'; // so the sums can be checked by eye
  delete process.env.BILLING_PRORATION;
  const dbmod = await import('../src/db/index.js');
  db = dbmod.db;
  dbmod.migrate();
  dbmod.migrate();
  b = await import('../src/services/billing.js');
  ab = await import('../src/services/account-billing.js');
  pc = await import('../src/services/payment-corrections.js');
  pay = await import('../src/services/reseller-payouts.js');
  tax = await import('../src/services/tax-report.js');
  pdf = await import('../src/services/invoice-pdf.js');
  const coop = db.prepare("SELECT id FROM reseller_plans WHERE model = 'coop'").get().id;
  db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
  db.prepare("INSERT INTO resellers (id,name,slug,reseller_plan_id,coop_since) VALUES (?,'Coop','coop',?,'2020-01-01')").run(COOP, coop);
  db.prepare("INSERT INTO plans (id,name,monthly_price_cents,wholesale_price_cents,max_extensions,status) VALUES (1,'Business',3000,1800,3,'active')").run();
});

describe('money returned to a customer', () => {
  const back = (t, amountCents, extra = {}) =>
    pc.returnCredit(ab.creditsFor(t)[0].id, { amountCents, on: '2026-03-01', method: 'check', reference: '2001', by: 'x@x', ...extra });

  test('comes out of the credit it was held as, so the next bill does not use it too', () => {
    const t = account();
    pays(bill(t, '2026-01-15'), 10000); // 70.00 over
    back(t, 5000);
    assert.equal(ab.creditBalance(t), 2000);
    balanced(t);
    const feb = bill(t, '2026-02-15');
    assert.equal(b.outstandingOnInvoice(feb.id), 1000);
    assert.throws(() => back(t, 1), /\$0\.00 of this credit is left/);
    balanced(t);
    const report = tax.taxReport(2026);
    assert.ok(report.notes.some((n) => /\$50\.00 that customers had paid beyond/.test(n)));
  });

  test('is refused for more than is held, for credit somebody gave, and for a day to come', () => {
    const t = account();
    pays(bill(t, '2026-01-15'), 4000);
    assert.throws(() => back(t, 1001), /\$10\.00 of this credit is left/);
    assert.throws(() => back(t, 500, { on: '2999-01-01' }), /once the money has gone back/);
    // Already tomorrow where the person recording it is.
    back(t, 100, { on: '2026-03-02', now: new Date('2026-03-01T14:00:00Z') });
    assert.throws(() => back(t, 100, { on: '2026-03-03', now: new Date('2026-03-01T23:00:00Z') }), /once the money/);
    const u = account();
    ab.issueCredit(u, { amountCents: 500, reason: 'Outage' });
    assert.throws(() => back(u, 500), /no money of theirs/);
    assert.throws(() => pc.returnCredit(999999, { amountCents: 1, on: '2026-01-01', method: 'cash' }), /not found/);
    balanced(t);
    balanced(u);
  });

  test('recorded by mistake is taken back once, by a second entry, and pays what has come due since', () => {
    const t = account();
    pays(bill(t, '2026-01-15'), 5000);
    const r = back(t, 2000);
    const feb = bill(t, '2026-02-15');
    assert.equal(b.outstandingOnInvoice(feb.id), 3000);
    pc.undoReturn(r.id, { by: 'y@y' });
    assert.equal(b.outstandingOnInvoice(feb.id), 1000);
    assert.throws(() => pc.undoReturn(r.id), /already been undone/);
    const list = pc.returnsFor(t);
    assert.deepEqual(list.map((x) => [x.amount_cents, x.undone]), [[-2000, false], [2000, true]]);
    assert.throws(() => pc.undoReturn(list[0].id), /no record/, 'the correction is not itself a return');
    balanced(t);
  });
});

describe('a payment recorded by mistake', () => {
  test('is taken back by a second entry, and the invoice is owed again', () => {
    const t = account();
    const jan = bill(t, '2026-01-15');
    pays(jan, undefined);
    assert.equal(inv(jan.id).status, 'paid');
    const p = latest(t);
    const done = pc.undoPayment(p.id, { reason: 'Wrong account' });
    assert.deepEqual(done.owed.map((i) => [i.number, i.owed_cents]), [[jan.number, 3000]]);
    assert.equal(inv(jan.id).status, 'overdue', 'its due date has passed');
    balanced(t);
    assert.throws(() => pc.undoPayment(p.id, {}), /already been undone/);
    assert.throws(() => pc.undoPayment(done.undo_id, {}), /itself a correction/);
    pays(jan, 3000);
    assert.equal(inv(jan.id).status, 'paid');
    balanced(t);
  });

  test('one that is not late yet is open, not overdue', () => {
    const t = account();
    const soon = bill(t, new Date().toISOString().slice(0, 10));
    pays(soon, undefined);
    pc.undoPayment(latest(t).id, {});
    assert.equal(inv(soon.id).status, 'open');
  });

  test('$1,000 typed for $100: the credit it made, and the bills that credit paid, go back too', () => {
    const t = account();
    const [jan, feb, mar] = ['2026-01-15', '2026-02-15', '2026-03-15'].map((d) => bill(t, d));
    pays(feb, 500);
    pays(jan, 7000); // 40.00 over: 25.00 finishes February, 15.00 goes on March
    assert.deepEqual([jan, feb].map((i) => inv(i.id).status), ['paid', 'paid']);
    assert.equal(paidOn(mar.id), 1500);
    balanced(t);
    const wrong = db.prepare('SELECT * FROM payments WHERE tenant_id = ? AND amount_cents = 7000').get(t);
    const done = pc.undoPayment(wrong.id, { reason: 'It was $70.00' });
    assert.equal(done.credit_taken_back_cents, 4000);
    assert.deepEqual([jan, feb, mar].map((i) => paidOn(i.id)), [0, 500, 0]);
    assert.equal(ab.creditBalance(t), 0);
    balanced(t);
    pays(jan, 700);
    assert.equal(paidOn(jan.id), 700);
    balanced(t);
  });

  test('takes back only what it made: another payment and a credit somebody gave stay', () => {
    const t = account({ seats: 2 }); // 60.00
    const jan = bill(t, '2026-01-15');
    ab.issueCredit(t, { amountCents: 1000, reason: 'Outage' });
    ab.applyCreditToInvoice(jan.id);
    pays(jan, 2000);
    pays(jan, 4000); // 10.00 over
    const [first, second] = db.prepare("SELECT * FROM payments WHERE tenant_id = ? AND method = 'check' ORDER BY id").all(t);
    assert.equal(ab.creditBalance(t), 1000);
    // Without the 20.00: 10 of credit and 40 of the 60, so its 10.00 over is needed here.
    pc.undoPayment(first.id, {});
    assert.equal(paidOn(jan.id), 5000);
    assert.equal(ab.creditBalance(t), 0);
    balanced(t);
    pc.undoPayment(second.id, {});
    assert.equal(paidOn(jan.id), 1000);
    balanced(t);
  });

  test('on an invoice since voided takes back the credit, and what that paid', () => {
    const t = account();
    const jan = bill(t, '2026-01-15');
    pays(jan, 1000);
    ab.voidInvoice(jan.id);
    const again = bill(t, '2026-01-15');
    assert.equal(paidOn(again.id), 1000);
    pc.undoPayment(latest(t).id, {});
    assert.equal(paidOn(again.id), 0);
    assert.equal(ab.creditBalance(t), 0);
    assert.equal(inv(jan.id).status, 'void');
    balanced(t);
  });

  test('credit left from other money pays what this one leaves owed', () => {
    const t = account();
    const [jan, feb] = ['2026-01-15', '2026-02-15'].map((d) => bill(t, d));
    pays(jan, 3000);
    const janPayment = latest(t);
    pays(feb, 5000); // 20.00 held
    pc.undoPayment(janPayment.id, {});
    assert.equal(paidOn(jan.id), 2000, 'the 20.00 is used on what is owed again');
    balanced(t);
  });

  test('one that ends up covered says paid, however many were undone before it', () => {
    const t = account();
    const [first, second, third, fourth] = ['2026-01-15', '2026-02-15', '2026-03-15', '2026-04-15'].map((d) => bill(t, d));
    pays(second, 500);
    const small = latest(t);
    pays(first, 4000); // 10.00 over, to the second
    const large = latest(t);
    pays(second, 5000); // the rest to the third and the fourth
    pc.undoPayment(large.id, {});
    balanced(t);
    const done = pc.undoPayment(small.id, {});
    assert.equal(paidOn(second.id), 3000);
    assert.equal(inv(second.id).status, 'paid');
    assert.ok(!done.owed.some((i) => i.id === second.id || i.owed_cents <= 0), JSON.stringify(done.owed));
    assert.ok([first, third, fourth].some((i) => inv(i.id).status === 'overdue'));
    balanced(t);
  });

  test('undone in a later year, both years of the tax report say so', () => {
    const t = account();
    const year = new Date().getUTCFullYear();
    const jan = bill(t, '2026-01-15');
    pays(jan, undefined);
    const p = latest(t);
    const about = (y) => tax.taxReport(y).notes.filter((n) => /recorded by mistake/.test(n));
    pc.undoPayment(p.id, {});
    assert.deepEqual([...about(year), ...about(year - 1)], [], 'within one year there is nothing to say');
    db.prepare("UPDATE payments SET created_at = ? WHERE id = ?").run(`${year - 1}-12-30 10:00:00`, p.id);
    seen.delete(t);
    assert.equal(about(year - 1).length, 1);
    assert.match(about(year - 1)[0], /\$30\.00/);
    assert.match(about(year - 1)[0], new RegExp(`${year - 1}`));
    assert.equal(about(year).length, 1);
    assert.match(about(year)[0], new RegExp(`\\$30\\.00.*${year - 1}`));
    db.prepare('UPDATE payments SET created_at = ? WHERE id = ?').run(`${year}-01-01 10:00:00`, p.id);
    seen.delete(t);
  });

  test('is refused while what it made is recorded as returned, and nothing is half done', () => {
    const t = account();
    const jan = bill(t, '2026-01-15');
    pays(jan, 5000);
    const r = pc.returnCredit(ab.creditsFor(t)[0].id, { amountCents: 500, on: '2026-03-01', method: 'cash' });
    const before = db.prepare('SELECT * FROM payments WHERE tenant_id = ?').all(t);
    assert.throws(() => pc.undoPayment(latest(t).id, {}), /\$5\.00 of this payment is recorded as returned/);
    assert.deepEqual(db.prepare('SELECT * FROM payments WHERE tenant_id = ?').all(t), before);
    assert.equal(inv(jan.id).status, 'paid');
    balanced(t);
    pc.undoReturn(r.id);
    pc.undoPayment(latest(t).id, {});
    assert.equal(ab.creditBalance(t), 0);
    balanced(t);
  });

  test('a card payment, a refund and credit moved are not undone here', () => {
    const t = account();
    const jan = bill(t, '2026-01-15');
    const put = db.prepare('INSERT INTO payments (tenant_id,invoice_id,amount_cents,method,processor_id,refunds_payment_id) VALUES (?,?,?,?,?,?)');
    const card = put.run(t, jan.id, 500, 'card', 'pi_1', null).lastInsertRowid;
    const refund = put.run(t, jan.id, -500, 'refund', 're_1', card).lastInsertRowid;
    assert.throws(() => pc.undoPayment(card, {}), /Refund it to the card/);
    assert.throws(() => pc.undoPayment(refund, {}), /cannot be undone/);
    ab.issueCredit(t, { amountCents: 100, reason: 'Outage' });
    ab.applyCreditToInvoice(jan.id);
    assert.throws(() => pc.undoPayment(db.prepare("SELECT id FROM payments WHERE tenant_id = ? AND method = 'credit'").get(t).id, {}), /moved credit/);
    assert.throws(() => pc.undoPayment(987654, {}), /not found/);
    assert.equal(paidOn(jan.id), 100);
  });

  test('a Co-Op reseller gives back what they earned on it, and earns it again when it is really paid', () => {
    const t = account({ reseller: COOP });
    const [jan, feb] = ['2026-01-15', '2026-02-15'].map((d) => bill(t, d));
    pays(jan, 6000);
    assert.equal(earned(t), 2400); // 12.00 on each of the two it paid
    pc.undoPayment(latest(t).id, {});
    assert.equal(earned(t), 0);
    pays(feb, 3000);
    assert.equal(earned(t), 1200);
    balanced(t);
  });
});
