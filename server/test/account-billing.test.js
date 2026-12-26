import { test, describe, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * What an invoice carries besides the month's service: one-time charges,
 * proration, account credit and usage.
 *
 * The rule over all of it is the live server's: an account nobody has used
 * any of this on is billed exactly what it was billed before. So the first
 * thing pinned is an untouched account's invoice, line for line, with every
 * feature switched on around it; then each feature, including the ways it
 * could go wrong -- a charge billed twice, a billed charge removed, a credit
 * taking a bill below zero, usage billed by default, a reseller's margin
 * moved by money that is not theirs.
 */

let db;
let b;
let ab;
let pay;
let quotes;

const items = (invoiceId) =>
  db.prepare('SELECT kind, description, quantity, unit_cents, amount_cents, wholesale_cents, credit_id FROM invoice_items WHERE invoice_id = ? ORDER BY id').all(invoiceId);
const invoiceRow = (id) => db.prepare('SELECT * FROM invoices WHERE id = ?').get(id);

/** An account with `seats` people on plan 1, billed in UTC from `start`. */
function account({ seats = 1, start = '2027-01-15', state = '', discount = 0, reseller = 1, plan = 1 } = {}) {
  const id = db.prepare('SELECT coalesce(max(id), 99) + 1 AS n FROM tenants').get().n;
  db.prepare(
    `INSERT INTO tenants (id,reseller_id,plan_id,name,slug,sip_domain,timezone,service_start,billing_state,discount_pct)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  ).run(id, reseller, plan, `Acct ${id}`, `acct-${id}`, `a${id}.x`, 'UTC', start, state, discount);
  for (let i = 0; i < seats; i++) addUser(id, plan);
  return id;
}
let nextUser = 1;
function addUser(tenantId, plan = 1) {
  const n = nextUser++;
  return Number(
    db.prepare(
      `INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id,plan_id,account_kind)
       VALUES (?,?,'x','customer_user',(SELECT reseller_id FROM tenants WHERE id = ?),?,?,'phone')`,
    ).run(`u${n}@x.example`, `U${n}`, tenantId, tenantId, plan).lastInsertRowid,
  );
}
/** Moves the newest seat change on an account to a given moment (UTC). */
const backdateLastSeatChange = (tenantId, at) =>
  db.prepare('UPDATE seat_events SET occurred_at = ? WHERE id = (SELECT max(id) FROM seat_events WHERE tenant_id = ?)').run(at, tenantId);
const bill = (tenantId, start, opts = {}) => b.generateInvoice(tenantId, start, { periodEnd: b.addMonths(start, 1), ...opts });

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acctbill-'));
  Object.assign(process.env, { DB_PATH: path.join(dir, 'test.db'), AUDIT_LOG_FILE: 'off', JWT_SECRET: 'b'.repeat(48) });
  delete process.env.BILLING_PRORATION;
  delete process.env.TAX_RATE;
  const dbmod = await import('../src/db/index.js');
  db = dbmod.db;
  dbmod.migrate();
  // Twice: everything this adds must be there once, however often it runs.
  dbmod.migrate();
  b = await import('../src/services/billing.js');
  ab = await import('../src/services/account-billing.js');
  pay = await import('../src/services/reseller-payouts.js');
  quotes = await import('../src/services/quotes.js');

  db.prepare("INSERT INTO resellers (id,name,slug,wholesale_discount_pct) VALUES (1,'R','r',30)").run();
  db.prepare(
    `INSERT INTO plans (id,name,description,monthly_price_cents,wholesale_price_cents,max_extensions,status)
     VALUES (1,'Business','',3000,1800,3,'active'), (2,'Metered','',3000,1800,3,'active')`,
  ).run();
  // A state with a plain 10% and no per-line fee, so tax is easy to read.
  db.prepare(
    `INSERT OR REPLACE INTO tax_rates (state, name, tax_pct, e911_cents, itemised) VALUES ('ZZ', 'Testland', 10, 0, 0)`,
  ).run();
});

beforeEach(() => {
  delete process.env.BILLING_PRORATION;
});

describe('an account nobody has used any of this on', () => {
  test('is billed exactly what it was before, with every feature switched on around it', () => {
    const t = account({ seats: 2, state: 'ZZ', discount: 10 });
    db.prepare(
      "INSERT INTO dids (reseller_id,tenant_id,e164,monthly_price_cents,wholesale_price_cents,status) VALUES (1,?,'+12165550100',100,60,'active')",
    ).run(t);
    // What the code before this produced for such an account: the seats, the
    // number, the discount, and 10% on the net. Pinned by hand.
    const first = bill(t, '2027-02-15');
    const expected = [
      { kind: 'recurring', description: 'Business - 2 users, all inclusive', quantity: 2, unit_cents: 3000, amount_cents: 6000, wholesale_cents: 3600, credit_id: null },
      { kind: 'recurring', description: 'Phone number (216) 555-0100', quantity: 1, unit_cents: 100, amount_cents: 100, wholesale_cents: 60, credit_id: null },
      { kind: 'credit', description: 'Agreed discount (10%)', quantity: 1, unit_cents: -610, amount_cents: -610, wholesale_cents: 0, credit_id: null },
    ];
    assert.deepEqual(items(first.id), expected);
    assert.equal(first.subtotal_cents, 5490);
    assert.equal(first.tax_cents, 549);
    assert.equal(first.total_cents, 6039);
    assert.equal(first.status, 'open');

    // Now everything is on: proration, a plan that bills usage elsewhere, and
    // other accounts with charges and credit. Taken back and made again, the
    // untouched account's invoice is the same, line for line.
    process.env.BILLING_PRORATION = 'true';
    const other = account({ seats: 1, plan: 2 });
    ab.addCharge(other, { description: 'Installation', unitCents: 5000 });
    ab.issueCredit(other, { amountCents: 700, reason: 'Goodwill' });
    db.prepare('UPDATE plans SET usage_billed = 1, call_markup_pct = 20, ai_minute_cents = 10 WHERE id = 2').run();
    b.deleteInvoice(first.id);
    const again = bill(t, '2027-02-15');
    assert.deepEqual(items(again.id), expected);
    for (const k of ['subtotal_cents', 'tax_cents', 'total_cents', 'status', 'seats', 'tax_state', 'number']) {
      assert.equal(again[k], first[k], k);
    }
  });

  test('has no usage billed: a plan bills usage only when the platform says so', () => {
    const t = account({ seats: 1 });
    db.prepare("INSERT INTO cdrs (tenant_id,uniqueid,calldate,src,dst,direction,billsec,cost_cents) VALUES (?,'u1','2027-01-20 10:00:00','100','12125550100','outbound',600,90)").run(t);
    ab.recordUsage({ tenantId: t, kind: 'ai_receptionist', seconds: 300, ref: 'cdr:test-1', at: '2027-01-21 10:00:00' });
    bill(t, '2027-01-15');
    const second = bill(t, '2027-02-15');
    assert.deepEqual(items(second.id).map((i) => i.kind), ['recurring']);
    assert.equal(db.prepare('SELECT count(*) AS n FROM invoice_usage WHERE invoice_id = ?').get(second.id).n, 0);
    const plan = db.prepare('SELECT usage_billed, call_markup_pct, ai_minute_cents, transcription_minute_cents FROM plans WHERE id = 1').get();
    assert.deepEqual(plan, { usage_billed: 0, call_markup_pct: 0, ai_minute_cents: 0, transcription_minute_cents: 0 });
  });
});

describe('one-time charges', () => {
  test('are billed on the next invoice and only once, taxed only where taxable', () => {
    const t = account({ seats: 1, state: 'ZZ' });
    const install = ab.addCharge(t, { description: 'Installation', unitCents: 15000, taxable: false });
    const handsets = ab.addCharge(t, { description: 'Handset', quantity: 2, unitCents: 8000, taxable: true, wholesaleCents: 9000 });

    const first = bill(t, '2027-01-15');
    assert.deepEqual(
      items(first.id).map(({ kind, description, quantity, unit_cents, wholesale_cents }) => ({ kind, description, quantity, unit_cents, wholesale_cents })),
      [
        { kind: 'recurring', description: 'Business - 1 user, all inclusive', quantity: 1, unit_cents: 3000, wholesale_cents: 1800 },
        { kind: 'onetime', description: 'Installation', quantity: 1, unit_cents: 15000, wholesale_cents: 0 },
        { kind: 'onetime', description: 'Handset', quantity: 2, unit_cents: 8000, wholesale_cents: 9000 },
      ],
    );
    assert.equal(first.subtotal_cents, 3000 + 15000 + 16000);
    // 10% of the seat and the handsets; the installation is not taxed.
    assert.equal(first.tax_cents, 1900);
    assert.equal(first.total_cents, 34000 + 1900);
    for (const c of [install, handsets]) {
      assert.equal(db.prepare('SELECT invoice_id FROM billing_charges WHERE id = ?').get(c.id).invoice_id, first.id);
    }

    const second = bill(t, '2027-02-15');
    assert.deepEqual(items(second.id).map((i) => i.kind), ['recurring']);
    assert.equal(second.subtotal_cents, 3000);
    assert.equal(ab.pendingCharges(t).length, 0);
  });

  test('the agreed discount is off the service, not off a charge', () => {
    const t = account({ seats: 1, discount: 10 });
    ab.addCharge(t, { description: 'Installation', unitCents: 10000 });
    const inv = bill(t, '2027-01-15');
    assert.equal(items(inv.id).find((i) => i.kind === 'credit').unit_cents, -300);
    assert.equal(inv.subtotal_cents, 3000 - 300 + 10000);
  });

  test('can be removed while they wait, never once billed; voiding or deleting the invoice puts them back', () => {
    const t = account({ seats: 1 });
    const keep = ab.addCharge(t, { description: 'Handset', unitCents: 8000 });
    const drop = ab.addCharge(t, { description: 'Typed twice', unitCents: 8000 });
    ab.removeCharge(drop.id);
    assert.deepEqual(ab.pendingCharges(t).map((c) => c.id), [keep.id]);

    const inv = bill(t, '2027-01-15');
    assert.throws(() => ab.removeCharge(keep.id), (err) => err.status === 409 && /already on invoice/.test(err.message));

    // Voided: the bill is taken back, so the charge is waiting again and can
    // be removed -- or billed on the invoice that replaces it.
    db.prepare("UPDATE invoices SET status = 'void' WHERE id = ?").run(inv.id);
    assert.deepEqual(ab.pendingCharges(t).map((c) => c.id), [keep.id]);
    const replacement = bill(t, '2027-01-15');
    assert.ok(items(replacement.id).some((i) => i.description === 'Handset'));
    assert.equal(db.prepare('SELECT invoice_id FROM billing_charges WHERE id = ?').get(keep.id).invoice_id, replacement.id);

    // Deleted: as if it had never been made.
    b.deleteInvoice(replacement.id);
    assert.deepEqual(ab.pendingCharges(t).map((c) => c.id), [keep.id]);
    ab.removeCharge(keep.id);
    assert.equal(ab.pendingCharges(t).length, 0);
  });

  test('a charge alone is a bill, for an account with nobody on a plan yet', () => {
    const t = account({ seats: 0 });
    assert.throws(() => bill(t, '2027-01-15'), /Nothing to bill/);
    ab.addCharge(t, { description: 'Site survey', unitCents: 25000 });
    const inv = bill(t, '2027-01-15');
    assert.equal(inv.subtotal_cents, 25000);
  });

  test('a quote\u2019s one-time lines become charges on the account it opens, and its credit the account\u2019s credit', () => {
    db.prepare(
      `INSERT INTO quotes (id, reference, reseller_id, prospect_name, prospect_email, status, decided_at)
       VALUES (900, 'Q-900', 1, 'Quoted Co', 'billing@quoted.example', 'accepted', '2027-01-10')`,
    ).run();
    const item = db.prepare(
      `INSERT INTO quote_items (quote_id, kind, plan_id, description, quantity, unit_cents, wholesale_unit_cents, recurring)
       VALUES (900,?,?,?,?,?,?,?)`,
    );
    item.run('seat', 1, 'Business', 3, 3000, 1800, 1);
    item.run('number', null, 'Local number', 2, 100, 60, 1);
    item.run('onetime', null, 'Installation', 1, 45000, 20000, 0);
    item.run('onetime', null, 'Handset', 3, 9900, 7000, 0);
    item.run('credit', null, 'First month on us', 1, 2500, 0, 0);

    const out = quotes.convertQuote(900, { by: 'seller@x.example' });
    assert.equal(out.one_time_charges, 2);
    assert.equal(out.credits, 1);
    const charges = ab.pendingCharges(out.tenant_id);
    assert.deepEqual(
      charges.map(({ description, quantity, unit_cents, taxable, wholesale_cents, quote_id }) => ({ description, quantity, unit_cents, taxable, wholesale_cents, quote_id })),
      [
        // Untaxed, as on the quote, which taxes only what recurs.
        { description: 'Installation', quantity: 1, unit_cents: 45000, taxable: 0, wholesale_cents: 20000, quote_id: 900 },
        { description: 'Handset', quantity: 3, unit_cents: 9900, taxable: 0, wholesale_cents: 21000, quote_id: 900 },
      ],
    );
    const [credit] = ab.creditsFor(out.tenant_id);
    assert.equal(credit.amount_cents, 2500);
    assert.equal(credit.funded_by, 'reseller');
    assert.match(credit.reason, /Q-900/);
  });
});

describe('proration', () => {
  test('is off unless BILLING_PRORATION is set: a seat added mid-period starts on the next bill', () => {
    const t = account({ seats: 1 });
    bill(t, '2027-01-15');
    addUser(t);
    backdateLastSeatChange(t, '2027-01-25 12:00:00');
    const next = bill(t, '2027-02-15');
    assert.deepEqual(items(next.id).map((i) => i.kind), ['recurring']);
    assert.equal(next.subtotal_cents, 6000);
  });

  test('charges an added seat and credits a removed one by the day, across a month end, with the dates on the line', () => {
    process.env.BILLING_PRORATION = 'true';
    const t = account({ seats: 2 });
    const [first] = db.prepare('SELECT id FROM users WHERE tenant_id = ? ORDER BY id').all(t);
    bill(t, '2027-01-15'); // counts the two it began with

    addUser(t);
    backdateLastSeatChange(t, '2027-01-25 12:00:00'); // 21 of the 31 days to Feb 15
    db.prepare("UPDATE users SET status = 'suspended' WHERE id = ?").run(first.id);
    backdateLastSeatChange(t, '2027-02-05 09:00:00'); // 10 of 31
    // A change on the day the new period starts is in its own count already.
    addUser(t);
    backdateLastSeatChange(t, '2027-02-15 08:00:00');

    const inv = bill(t, '2027-02-15');
    const lines = items(inv.id);
    assert.deepEqual(lines.map((i) => i.kind), ['recurring', 'prorated', 'prorated']);
    assert.equal(lines[0].quantity, 3);
    assert.deepEqual(
      { description: lines[1].description, quantity: lines[1].quantity, unit_cents: lines[1].unit_cents, wholesale_cents: lines[1].wholesale_cents },
      {
        description: 'Business - 1 user added Jan 25, 2027: Jan 25, 2027 – Feb 15, 2027, 21 of 31 days',
        quantity: 1,
        unit_cents: Math.round((3000 * 21) / 31),
        wholesale_cents: Math.round((1800 * 21) / 31),
      },
    );
    assert.deepEqual(
      { description: lines[2].description, unit_cents: lines[2].unit_cents, wholesale_cents: lines[2].wholesale_cents },
      {
        description: 'Business - 1 user removed Feb 5, 2027: Feb 5, 2027 – Feb 15, 2027, 10 of 31 days',
        unit_cents: -Math.round((3000 * 10) / 31),
        wholesale_cents: -Math.round((1800 * 10) / 31),
      },
    );
    assert.equal(inv.subtotal_cents, 9000 + 2032 - 968);

    // Looked at once: the bill after has nothing to even up.
    const after = bill(t, '2027-03-15');
    assert.deepEqual(items(after.id).map((i) => i.kind), ['recurring']);
  });

  test('a period nobody was billed for has nothing to even up', () => {
    process.env.BILLING_PRORATION = 'true';
    const t = account({ seats: 1 });
    addUser(t);
    backdateLastSeatChange(t, '2027-01-25 12:00:00');
    const inv = bill(t, '2027-02-15');
    assert.deepEqual(items(inv.id).map((i) => i.kind), ['recurring']);
  });

  test('credits beyond the bill stop it at zero and carry to the next one', () => {
    process.env.BILLING_PRORATION = 'true';
    const t = account({ seats: 1 });
    const [only] = db.prepare('SELECT id FROM users WHERE tenant_id = ?').all(t);
    bill(t, '2027-01-15');
    db.prepare("UPDATE users SET status = 'suspended' WHERE id = ?").run(only.id);
    backdateLastSeatChange(t, '2027-01-16 12:00:00'); // 30 of 31 days unused
    // Something else is on the bill, or there would be no bill at all.
    ab.addCharge(t, { description: 'Number port', unitCents: 1000 });
    const inv = bill(t, '2027-02-15');
    assert.equal(inv.subtotal_cents, 0);
    assert.equal(inv.total_cents, 0);
    assert.equal(inv.status, 'paid');
    const unused = Math.round((3000 * 30) / 31);
    assert.equal(ab.creditBalance(t), unused - 1000);
    // And taking that invoice back takes the carried credit with it.
    b.deleteInvoice(inv.id);
    assert.equal(ab.creditBalance(t), 0);
  });
});

describe('account credit', () => {
  test('comes off before tax, never below zero, and what is left carries forward', () => {
    const t = account({ seats: 1, state: 'ZZ' });
    const credit = ab.issueCredit(t, { amountCents: 5000, reason: 'Outage on March 3', fundedBy: 'platform' });
    const first = bill(t, '2027-01-15');
    assert.deepEqual(items(first.id).at(-1), {
      kind: 'credit', description: 'Account credit: Outage on March 3', quantity: 1, unit_cents: -3000, amount_cents: -3000, wholesale_cents: -3000, credit_id: credit.id,
    });
    assert.equal(first.subtotal_cents, 0);
    assert.equal(first.tax_cents, 0);
    assert.equal(first.status, 'paid');
    assert.equal(ab.creditBalance(t), 2000);

    const second = bill(t, '2027-02-15');
    assert.equal(items(second.id).at(-1).unit_cents, -2000);
    assert.equal(second.subtotal_cents, 1000);
    assert.equal(second.tax_cents, 100);
    assert.equal(second.status, 'open');
    assert.equal(ab.creditBalance(t), 0);

    // Voiding the bill it went on gives it back.
    db.prepare("UPDATE invoices SET status = 'void' WHERE id = ?").run(second.id);
    assert.equal(ab.creditBalance(t), 2000);
  });

  test('can be applied to an invoice already issued, like a payment, as far as what is owed', () => {
    const t = account({ seats: 1 });
    const inv = bill(t, '2027-01-15');
    assert.equal(inv.total_cents, 3210); // 7% when the account names no state
    assert.throws(() => ab.applyCreditToInvoice(inv.id), (err) => err.status === 409 && /no credit/.test(err.message));
    const credit = ab.issueCredit(t, { amountCents: 1000, reason: 'Billing error' });
    const done = ab.applyCreditToInvoice(inv.id);
    assert.equal(done.applied_cents, 1000);
    assert.equal(b.outstandingOnInvoice(inv.id), 2210);
    const payment = db.prepare('SELECT * FROM payments WHERE invoice_id = ?').get(inv.id);
    assert.equal(payment.method, 'credit');
    assert.equal(payment.credit_id, credit.id);
    assert.equal(ab.creditBalance(t), 0);

    // More credit than is owed settles the bill and keeps the rest.
    ab.issueCredit(t, { amountCents: 5000, reason: 'Goodwill' });
    const settled = ab.applyCreditToInvoice(inv.id);
    assert.equal(settled.applied_cents, 2210);
    assert.equal(invoiceRow(inv.id).status, 'paid');
    assert.equal(ab.creditBalance(t), 2790);
    assert.throws(() => ab.applyCreditToInvoice(inv.id), (err) => err.status === 409);
    // And it is not also taken off the next invoice.
    const next = bill(t, '2027-02-15');
    assert.equal(items(next.id).at(-1).unit_cents, -2790);
  });
});

describe('usage', () => {
  test('when the plan bills it: one line per kind, billed once, from the period before', () => {
    const t = account({ seats: 1, plan: 2, start: '2027-01-15' });
    db.prepare('UPDATE plans SET usage_billed = 1, call_markup_pct = 50, ai_minute_cents = 10, transcription_minute_cents = 5 WHERE id = 2').run();
    const first = bill(t, '2027-01-15');
    assert.ok(!items(first.id).some((i) => i.kind === 'usage'), 'nothing before the first period');

    const cdr = db.prepare(
      "INSERT INTO cdrs (tenant_id,uniqueid,calldate,src,dst,direction,billsec,cost_cents) VALUES (?,?,?,'100',?,?,?,?)",
    );
    cdr.run(t, 'c1', '2027-01-20 10:00:00', '12125550100', 'outbound', 125, 12.5);
    cdr.run(t, 'c2', '2027-02-01 10:00:00', '12125550101', 'outbound', 61, 7.25);
    cdr.run(t, 'c3', '2027-02-02 10:00:00', '200', 'inbound', 300, 0); // costs nothing, billed nothing
    cdr.run(t, 'c4', '2027-02-16 10:00:00', '12125550102', 'outbound', 60, 9); // next period's
    ab.recordUsage({ tenantId: t, kind: 'ai_receptionist', seconds: 90, ref: 'cdr:a1', at: '2027-01-22 10:00:00' });
    ab.recordUsage({ tenantId: t, kind: 'ai_receptionist', seconds: 45, ref: 'cdr:a2', at: '2027-02-03 10:00:00' });
    // The same record twice is kept once.
    assert.equal(ab.recordUsage({ tenantId: t, kind: 'ai_receptionist', seconds: 45, ref: 'cdr:a2', at: '2027-02-03 10:00:00' }), false);
    ab.recordUsage({ tenantId: t, kind: 'transcription', seconds: 30, ref: 'voicemail:1', at: '2027-02-04 10:00:00' });

    const inv = bill(t, '2027-02-15');
    const usage = items(inv.id).filter((i) => i.kind === 'usage');
    assert.deepEqual(
      usage.map(({ description, quantity, unit_cents, wholesale_cents }) => ({ description, quantity, unit_cents, wholesale_cents })),
      [
        { description: 'Calls - 2 calls, 4 minutes: Jan 15, 2027 – Feb 15, 2027', quantity: 1, unit_cents: 30, wholesale_cents: 30 },
        { description: 'AI receptionist - 3 minutes at $0.10 a minute: Jan 15, 2027 – Feb 15, 2027', quantity: 3, unit_cents: 10, wholesale_cents: 30 },
        { description: 'Voicemail transcription - 1 minute at $0.05 a minute: Jan 15, 2027 – Feb 15, 2027', quantity: 1, unit_cents: 5, wholesale_cents: 5 },
      ],
    );
    assert.equal(db.prepare('SELECT count(*) AS n FROM invoice_usage WHERE invoice_id = ?').get(inv.id).n, 5);
    // Not discounted, and taxed as service.
    assert.equal(inv.subtotal_cents, 3000 + 65);
    // A seat whose calls are billed is not called "all inclusive".
    assert.equal(items(inv.id).find((i) => i.kind === 'recurring').description, 'Metered - 1 user');

    // Already billed: nothing for the same window again.
    assert.deepEqual(ab.usageFor(db.prepare('SELECT * FROM tenants WHERE id = ?').get(t), '2027-02-15').lines, []);
    const next = bill(t, '2027-03-15');
    const later = items(next.id).filter((i) => i.kind === 'usage');
    assert.equal(later.length, 1);
    assert.match(later[0].description, /^Calls - 1 call, 1 minute/);
  });
});

describe('a Co-Op reseller\u2019s margin on the new lines', () => {
  test('a charge pays what is above its platform share; usage and the platform\u2019s credit leave the margin alone', () => {
    const coopPlan = db.prepare("SELECT id FROM reseller_plans WHERE model = 'coop'").get().id;
    db.prepare("INSERT INTO resellers (id,name,slug,reseller_plan_id,coop_since) VALUES (7,'Coop','coop',?,'2020-01-01')").run(coopPlan);
    db.prepare("INSERT INTO plans (id,reseller_id,name,monthly_price_cents,wholesale_price_cents,source_plan_id,max_extensions) VALUES (3,7,'Metered',3000,1800,2,3)").run();
    const t = account({ seats: 2, reseller: 7, plan: 3 });
    // The reseller's plan bills usage as the platform plan it is built on does.
    db.prepare('UPDATE plans SET usage_billed = 1, call_markup_pct = 0, ai_minute_cents = 0, transcription_minute_cents = 0 WHERE id = 2').run();
    bill(t, '2027-01-15');
    db.prepare("INSERT INTO cdrs (tenant_id,uniqueid,calldate,src,dst,direction,billsec,cost_cents) VALUES (?,'k1','2027-01-20 10:00:00','100','12125550100','outbound',600,40)").run(t);
    ab.addCharge(t, { description: 'Installation', unitCents: 10000, wholesaleCents: 4000 });
    ab.issueCredit(t, { amountCents: 500, reason: 'Outage', fundedBy: 'platform' });

    const inv = bill(t, '2027-02-15');
    assert.equal(inv.subtotal_cents, 6000 + 40 + 10000 - 500);
    b.payInvoice(inv.id, { method: 'check', reference: '1001' });
    pay.reconcileEarnings({ resellerId: 7 });
    const earned = db.prepare('SELECT sum(amount_cents) AS n FROM reseller_earnings WHERE invoice_id = ?').get(inv.id).n;
    // Seats: 6000 - 3600. Installation: 10000 - 4000. The calls are the
    // platform's at cost, and the platform's credit is the platform's.
    assert.equal(earned, 2400 + 6000);
  });
});

describe('credit that settles a bill, and credit applied as a payment', () => {
  /** The Co-Op reseller and its plan from the test above, made here if this runs alone. */
  const coop = () => {
    const coopPlan = db.prepare("SELECT id FROM reseller_plans WHERE model = 'coop'").get().id;
    db.prepare("INSERT OR IGNORE INTO resellers (id,name,slug,reseller_plan_id,coop_since) VALUES (7,'Coop','coop',?,'2020-01-01')").run(coopPlan);
    db.prepare("INSERT OR IGNORE INTO plans (id,reseller_id,name,monthly_price_cents,wholesale_price_cents,source_plan_id,max_extensions) VALUES (3,7,'Metered',3000,1800,2,3)").run();
    return account({ seats: 2, reseller: 7, plan: 3 });
  };
  const earnedOn = (invoiceId) => {
    pay.reconcileEarnings({ resellerId: 7 });
    return db.prepare('SELECT coalesce(sum(amount_cents), 0) AS n FROM reseller_earnings WHERE invoice_id = ?').get(invoiceId).n;
  };
  const creditPayments = (tenantId) =>
    db.prepare("SELECT amount_cents, status FROM payments WHERE tenant_id = ? AND credit_id IS NOT NULL ORDER BY id").all(tenantId);

  test('a platform credit that takes a Co-Op bill to $0.00 leaves the reseller its whole margin', () => {
    // A cent short of the bill earns the full margin; so must the whole bill,
    // and more than it -- the platform's credit is the platform's money.
    for (const amountCents of [5999, 6000, 9000]) {
      const t = coop();
      ab.issueCredit(t, { amountCents, reason: 'Outage', fundedBy: 'platform' });
      const inv = bill(t, '2027-01-15');
      if (amountCents < 6000) b.payInvoice(inv.id, { method: 'check', reference: 'c' });
      else {
        assert.equal(inv.total_cents, 0);
        assert.equal(inv.status, 'paid');
      }
      assert.equal(earnedOn(inv.id), 2400, `credit of ${amountCents}`);
    }
  });

  test('a $0.00 bill that was never settled earns nothing, and one with nothing off it is as it was', () => {
    const t = coop();
    ab.issueCredit(t, { amountCents: 6000, reason: 'Outage', fundedBy: 'platform' });
    // A draft is not counted at all; issued, it is settled and earns.
    const draft = bill(t, '2027-01-15', { status: 'draft' });
    assert.equal(earnedOn(draft.id), 0);
    b.issueInvoice(draft.id);
    assert.equal(earnedOn(draft.id), 2400);
    // A credit the reseller gave, taking the bill to nothing, is theirs to fund.
    const theirs = coop();
    ab.issueCredit(theirs, { amountCents: 6000, reason: 'First month on us', fundedBy: 'reseller' });
    const free = bill(theirs, '2027-01-15');
    assert.equal(free.status, 'paid');
    assert.equal(earnedOn(free.id), 0);
  });

  test('a Co-Op reseller\u2019s credit applied as a payment comes out of their margin, as it does as a line', () => {
    const asLine = coop();
    ab.issueCredit(asLine, { amountCents: 2000, reason: 'Our apology', fundedBy: 'reseller' });
    const lined = bill(asLine, '2027-01-15');
    b.payInvoice(lined.id, { method: 'check', reference: 'l' });

    const asPayment = coop();
    const applied = bill(asPayment, '2027-01-15');
    ab.issueCredit(asPayment, { amountCents: 2000, reason: 'Our apology', fundedBy: 'reseller' });
    ab.applyCreditToInvoice(applied.id);
    b.payInvoice(applied.id, { method: 'check', reference: 'p' });

    assert.equal(earnedOn(lined.id), 2400 - 2000);
    assert.equal(earnedOn(applied.id), 2400 - 2000);

    // The platform's own credit applied the same way is the platform's.
    const platform = coop();
    const inv = bill(platform, '2027-01-15');
    ab.issueCredit(platform, { amountCents: 2000, reason: 'Outage', fundedBy: 'platform' });
    ab.applyCreditToInvoice(inv.id);
    b.payInvoice(inv.id, { method: 'check', reference: 'q' });
    assert.equal(earnedOn(inv.id), 2400);
  });

  test('voiding an invoice gives its applied credit back once: it is not counted again when used elsewhere', () => {
    const t = coop();
    const jan = bill(t, '2027-01-15');
    const feb = bill(t, '2027-02-15');
    ab.issueCredit(t, { amountCents: 1000, reason: 'Outage', fundedBy: 'platform' });
    ab.applyCreditToInvoice(jan.id);
    assert.ok(earnedOn(jan.id) > 0, 'part paid by credit, part earned');

    db.prepare("UPDATE invoices SET status = 'void' WHERE id = ?").run(jan.id);
    assert.equal(ab.giveBackAppliedCredit(jan.id), 1000);
    assert.deepEqual(creditPayments(t), [{ amount_cents: 1000, status: 'reversed' }]);
    assert.equal(ab.creditBalance(t), 1000);
    // Nothing collected on a void bill: what it earned is reversed.
    assert.equal(earnedOn(jan.id), 0);
    assert.equal(b.outstandingOnInvoice(jan.id), 6420);

    ab.applyCreditToInvoice(feb.id);
    assert.deepEqual(creditPayments(t), [{ amount_cents: 1000, status: 'reversed' }, { amount_cents: 1000, status: 'succeeded' }]);
    assert.equal(ab.creditBalance(t), 0);
    assert.equal(b.outstandingOnInvoice(feb.id), 5420);
    // Given back twice is given back once.
    assert.equal(ab.giveBackAppliedCredit(jan.id), 0);
  });

  test('credit applied is not money collected for a revenue share, nor a payment received in the tax report', async () => {
    const revshare = db.prepare("SELECT id FROM reseller_plans WHERE model = 'revshare'").get().id;
    db.prepare("INSERT OR IGNORE INTO resellers (id,name,slug,reseller_plan_id) VALUES (8,'Share','share',?)").run(revshare);
    const t = account({ seats: 1, reseller: 8 });
    const inv = bill(t, '2027-01-15');
    ab.issueCredit(t, { amountCents: 1000, reason: 'Outage' });
    ab.applyCreditToInvoice(inv.id);
    b.payInvoice(inv.id, { amountCents: 500, method: 'transfer', reference: 'T-1' });

    const earnings = b.resellerEarnings(8);
    assert.equal(earnings.collected_cents, 500);

    const { taxReport } = await import('../src/services/tax-report.js');
    const report = taxReport(new Date().getUTCFullYear());
    const mine = report.payments.filter((p) => p.tenant_id === t);
    assert.deepEqual(mine.map((p) => [p.method, p.amount_cents]), [['transfer', 500]]);
    const row = report.invoices.find((i) => i.id === inv.id);
    // The invoice still reads as paid that far, and owes the rest.
    assert.equal(row.paid_cents, 1500);
    assert.equal(row.outstanding_cents, inv.total_cents - 1500);
    assert.equal(row.reseller_payout_cents, Math.round((500 * 3) / 100));
  });
});

describe('a draft that credit brings to $0.00', () => {
  test('is settled when it is issued, never left open to turn overdue for nothing', () => {
    const t = account({ seats: 1 });
    ab.issueCredit(t, { amountCents: 5000, reason: 'Outage' });
    const draft = bill(t, '2027-02-15', { status: 'draft' });
    assert.equal(draft.total_cents, 0);
    assert.equal(draft.status, 'draft');
    const issued = b.issueInvoice(draft.id);
    assert.equal(issued.status, 'paid');
    assert.ok(issued.paid_at);
    b.markOverdueInvoices('2027-06-01');
    assert.equal(invoiceRow(draft.id).status, 'paid');
    // And it can still be taken back like any run made by mistake.
    b.deleteInvoice(draft.id);
    assert.equal(ab.creditBalance(t), 5000);
  });

  test('a draft with something to pay is issued open, as before', () => {
    const t = account({ seats: 1 });
    ab.issueCredit(t, { amountCents: 1000, reason: 'Outage' });
    const draft = bill(t, '2027-02-15', { status: 'draft' });
    assert.ok(draft.total_cents > 0);
    assert.equal(b.issueInvoice(draft.id).status, 'open');
  });
});

describe('turning proration on', () => {
  test('counts the changes since each account\u2019s last invoice, and nothing from before it', () => {
    const t = account({ seats: 1 });
    addUser(t);
    backdateLastSeatChange(t, '2027-01-10 12:00:00'); // before the first invoice: counted by it
    bill(t, '2027-01-15');
    addUser(t);
    backdateLastSeatChange(t, '2027-01-20 12:00:00'); // after it, while proration is off
    process.env.BILLING_PRORATION = 'true';
    const inv = bill(t, '2027-02-15');
    const prorated = items(inv.id).filter((i) => i.kind === 'prorated');
    assert.deepEqual(prorated.map((i) => i.description), ['Business - 1 user added Jan 20, 2027: Jan 20, 2027 – Feb 15, 2027, 26 of 31 days']);
  });

  test('the documentation says so, and does not promise changes made while it was off are never charged', () => {
    for (const file of ['../README.md', '../docs/pricing.md', '.env.example']) {
      const text = fs.readFileSync(path.join(import.meta.dirname, '..', file), 'utf8');
      assert.doesNotMatch(text, /Changes made while it is off\s+(are|is)\s+(never|not)\s+charged later/, file);
      assert.match(text, /since\s+each\s+account's\s+last\s+invoice/, file);
    }
  });
});

describe('a credit on a quote', () => {
  test('is a minus wherever the customer reads the quote, so the lines add up to the total', async () => {
    db.prepare("INSERT INTO quotes (id, reference, reseller_id, prospect_name, status) VALUES (901, 'Q-901', 1, 'Prospect', 'draft')").run();
    const add = db.prepare(
      'INSERT INTO quote_items (quote_id, kind, plan_id, description, quantity, unit_cents, wholesale_unit_cents, recurring) VALUES (901,?,?,?,?,?,0,?)',
    );
    add.run('seat', 1, 'Business', 2, 3000, 1);
    add.run('onetime', null, 'Handset', 3, 12999, 0);
    add.run('credit', null, 'Welcome credit', 1, 2500, 0);
    const proposal = quotes.proposalFor(901);
    const credit = proposal.items.find((i) => i.kind === 'credit');
    assert.deepEqual([credit.unit_cents, credit.amount_cents], [-2500, -2500]);
    assert.equal(proposal.items.filter((i) => !i.recurring).reduce((t, i) => t + i.amount_cents, 0), proposal.totals.onetime_cents);
    assert.equal(proposal.totals.onetime_cents, 36497);
    const { quoteEmail } = await import('../src/services/email-templates.js');
    const mail = quoteEmail(proposal);
    assert.match(mail.text, /Welcome credit . 1 \u00d7 -\$25\.00 = -\$25\.00/);
    assert.match(mail.html, /-\$25\.00/);
    // The seller types it as a plain amount, and still does.
    assert.equal(quotes.detailFor(901).items.find((i) => i.kind === 'credit').unit_cents, 2500);
  });
});
