import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Billing on the day an account's service began.
 *
 * Billing used to be the calendar month for everybody, made as drafts by an
 * hourly job, with nothing in the portal that could issue a draft and
 * nothing that could delete an invoice. So:
 *
 *   each account has a billing day   the day of the month service was first
 *                                    assigned to it
 *   the automatic run bills on it    by the account's own clock, once, for
 *                                    the month that starts that day
 *   not on the first day itself      the first bill waits for the morning,
 *                                    so it is not made of a half-built
 *                                    account
 *   a deleted invoice stays deleted  the run does not remake it; a person
 *                                    can, by hand
 *   an invoice with money on it      cannot be deleted
 */

let b;
let db;
let migrate;

const at = (iso) => new Date(iso);
const invoicesOf = (tenantId) => db.prepare(`SELECT * FROM invoices WHERE tenant_id = ? ORDER BY period_start`).all(tenantId);

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'billday-'));
  process.env.DB_PATH = path.join(dir, 'test.db');
  const dbmod = await import('../src/db/index.js');
  db = dbmod.db;
  migrate = dbmod.migrate;
  migrate();
  b = await import('../src/services/billing.js');

  db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'NW','nw')").run();
  db.prepare(
    `INSERT INTO plans (id,name,description,monthly_price_cents,wholesale_price_cents,max_extensions,status)
     VALUES (1,'Business','',2995,1800,3,'active')`,
  ).run();
});

let nextId = 100;
function account({ timezone = 'America/New_York', serviceStart = null, seats = 2, status = 'active' } = {}) {
  const id = nextId++;
  db.prepare(
    `INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,timezone,service_start,status)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run(id, 1, `Acct ${id}`, `acct-${id}`, `a${id}.x`, timezone, serviceStart, status);
  for (let i = 0; i < seats; i++) {
    db.prepare(
      `INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id,plan_id,account_kind)
       VALUES (?,?,'x','customer_user',1,?,1,'phone')`,
    ).run(`u${i}@a${id}.x`, `U${i}`, id);
  }
  return id;
}
// Only the account under test is billed by a run: every other one is parked.
function runFor(id, now) {
  db.prepare(`UPDATE tenants SET status = CASE WHEN id = ? THEN 'active' ELSE 'suspended' END`).run(id);
  return b.runAutomaticBilling({ now: at(now) });
}

describe('dates', () => {
  test('a month on from the 31st is the last day of a shorter month', () => {
    assert.equal(b.addMonths('2027-01-31', 1), '2027-02-28');
    assert.equal(b.addMonths('2028-01-31', 1), '2028-02-29');
    assert.equal(b.addMonths('2027-03-31', 1), '2027-04-30');
    assert.equal(b.addMonths('2027-12-15', 1), '2028-01-15');
    assert.equal(b.addMonths('2027-01-01', -6), '2026-07-01');
  });

  test('the period is the one the date falls in', () => {
    assert.deepEqual(b.cycleFor(14, '2027-05-14'), { start: '2027-05-14', end: '2027-06-14' });
    assert.deepEqual(b.cycleFor(14, '2027-05-13'), { start: '2027-04-14', end: '2027-05-14' });
    assert.deepEqual(b.cycleFor(14, '2027-01-02'), { start: '2026-12-14', end: '2027-01-14' });
  });

  test('an account billed on the 31st goes back to the 31st after a short month', () => {
    assert.deepEqual(b.cycleFor(31, '2027-02-28'), { start: '2027-02-28', end: '2027-03-31' });
    assert.deepEqual(b.cycleFor(31, '2027-02-27'), { start: '2027-01-31', end: '2027-02-28' });
    assert.deepEqual(b.cycleFor(31, '2027-03-31'), { start: '2027-03-31', end: '2027-04-30' });
    assert.deepEqual(b.cycleFor(31, '2027-04-30'), { start: '2027-04-30', end: '2027-05-31' });
  });

  test('the day turns over at the account\'s midnight', () => {
    // 01:30 UTC on the 14th is still the 13th in Ohio and in Los Angeles.
    assert.equal(b.localDate('America/New_York', at('2027-05-14T01:30:00Z')), '2027-05-13');
    assert.equal(b.localDate('America/Los_Angeles', at('2027-05-14T06:30:00Z')), '2027-05-13');
    assert.equal(b.localDate('America/New_York', at('2027-05-14T04:30:00Z')), '2027-05-14');
    assert.equal(b.localDate('Not/AZone', at('2027-05-14T01:30:00Z')), '2027-05-14');
  });
});

describe('the day service began', () => {
  test('is set the first time there is service, and not moved after', () => {
    const id = account({ seats: 1 });
    assert.equal(b.noteServiceStarted(id, at('2027-05-14T15:00:00Z')), '2027-05-14');
    assert.equal(b.noteServiceStarted(id, at('2027-05-20T15:00:00Z')), '2027-05-14');
    assert.equal(db.prepare('SELECT service_start FROM tenants WHERE id = ?').get(id).service_start, '2027-05-14');
  });

  test('is not set for an account with nothing to bill', () => {
    const id = account({ seats: 0 });
    assert.equal(b.noteServiceStarted(id, at('2027-05-14T15:00:00Z')), null);
    assert.equal(db.prepare('SELECT service_start FROM tenants WHERE id = ?').get(id).service_start, null);
  });

  test('an install that predates it is given the day its first subscriber was added', () => {
    const id = account({ seats: 0 });
    db.prepare(
      `INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id,plan_id,account_kind,created_at)
       VALUES ('old@x.x','Old','x','customer_user',1,?,1,'phone','2025-03-09 16:20:00')`,
    ).run(id);
    db.prepare(
      `INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id,plan_id,account_kind,created_at)
       VALUES ('new@x.x','New','x','customer_user',1,?,1,'phone','2025-08-22 10:00:00')`,
    ).run(id);
    const empty = account({ seats: 0 });
    db.exec('ALTER TABLE tenants DROP COLUMN service_start');
    migrate();
    assert.equal(db.prepare('SELECT service_start FROM tenants WHERE id = ?').get(id).service_start, '2025-03-09');
    assert.equal(db.prepare('SELECT service_start FROM tenants WHERE id = ?').get(empty).service_start, null);
  });
});

describe('the automatic run', () => {
  let id;
  before(() => {
    id = account({ seats: 3 });
  });

  test('does not bill on the day service is assigned', () => {
    const { created } = runFor(id, '2027-05-14T15:00:00Z');
    assert.deepEqual(created, []);
    assert.equal(db.prepare('SELECT service_start FROM tenants WHERE id = ?').get(id).service_start, '2027-05-14');
    assert.equal(invoicesOf(id).length, 0);
  });

  test('bills the next morning, for a month from the day service began, and issues it', () => {
    const { created } = runFor(id, '2027-05-15T05:00:00Z');
    assert.equal(created.length, 1);
    const [inv] = invoicesOf(id);
    assert.equal(inv.period_start, '2027-05-14');
    assert.equal(inv.period_end, '2027-06-14');
    assert.equal(inv.due_date, '2027-06-14');
    assert.equal(inv.status, 'open');
    assert.equal(inv.subtotal_cents, 3 * 2995);
  });

  test('every later run that month finds it done', () => {
    for (const when of ['2027-05-15T06:00:00Z', '2027-05-31T12:00:00Z', '2027-06-13T23:00:00Z']) {
      assert.deepEqual(runFor(id, when).created, []);
    }
    assert.equal(invoicesOf(id).length, 1);
  });

  test('is not early by the clock in Greenwich', () => {
    // 02:00 UTC on the 14th of June is ten at night on the 13th in Ohio.
    assert.deepEqual(runFor(id, '2027-06-14T02:00:00Z').created, []);
  });

  test('bills on the day, the next month', () => {
    const { created } = runFor(id, '2027-06-14T04:30:00Z');
    assert.equal(created.length, 1);
    assert.deepEqual(created[0].period, { start: '2027-06-14', end: '2027-07-14' });
    assert.equal(invoicesOf(id).length, 2);
  });

  test('catches up if the server was down on the day', () => {
    const { created } = runFor(id, '2027-07-19T12:00:00Z');
    assert.equal(created.length, 1);
    assert.deepEqual(created[0].period, { start: '2027-07-14', end: '2027-08-14' });
  });

  test('leaves a deleted invoice deleted', () => {
    const last = invoicesOf(id).at(-1);
    b.deleteInvoice(last.id);
    assert.deepEqual(runFor(id, '2027-07-20T12:00:00Z').created, []);
    assert.equal(invoicesOf(id).length, 2);
  });

  test('which billing by hand puts back, under the number it had', () => {
    const run = b.billAccount(id, { now: at('2027-07-20T12:00:00Z') });
    assert.equal(run.created, true);
    assert.equal(run.invoice.period_start, '2027-07-14');
    assert.equal(run.invoice.number, `INV-202707-${String(id).padStart(4, '0')}`);
    // And a second press bills nobody twice.
    const again = b.billAccount(id, { now: at('2027-07-21T12:00:00Z') });
    assert.equal(again.created, false);
    assert.equal(again.invoice.id, run.invoice.id);
  });

  test('does not bill a period that an invoice already covers', () => {
    // Billed for the calendar month before its day was known: the period
    // that begins on the 9th of that month is already paid for.
    const other = account({ serviceStart: '2026-03-09', seats: 1 });
    b.generateInvoice(other, '2027-05-01', { status: 'draft' });
    assert.deepEqual(runFor(other, '2027-05-12T15:00:00Z').created, []);
    assert.equal(invoicesOf(other).length, 1);
    // The next one is its own.
    const { created } = runFor(other, '2027-06-09T15:00:00Z');
    assert.deepEqual(created[0].period, { start: '2027-06-09', end: '2027-07-09' });
  });

  test('does not bill an account whose service has not begun', () => {
    const later = account({ serviceStart: '2027-09-20', seats: 1 });
    assert.deepEqual(runFor(later, '2027-09-10T15:00:00Z').created, []);
    assert.throws(() => b.billAccount(later, { now: at('2027-09-10T15:00:00Z') }), /not in service until 2027-09-20/);
    assert.equal(runFor(later, '2027-09-21T15:00:00Z').created.length, 1);
  });

  test('skips an account with nothing to bill without stopping', () => {
    const bare = account({ serviceStart: '2027-01-05', seats: 0 });
    const { created, skipped } = runFor(bare, '2027-05-20T15:00:00Z');
    assert.deepEqual(created, []);
    assert.equal(skipped.length, 1);
    assert.match(skipped[0].reason, /Nothing to bill/);
  });

  test('can be told to make drafts instead', () => {
    const draft = account({ serviceStart: '2027-01-05', seats: 1 });
    db.prepare(`UPDATE tenants SET status = CASE WHEN id = ? THEN 'active' ELSE 'suspended' END`).run(draft);
    b.runAutomaticBilling({ now: at('2027-05-20T15:00:00Z'), status: 'draft' });
    assert.equal(invoicesOf(draft)[0].status, 'draft');
  });
});

describe('issuing and deleting', () => {
  test('a draft is issued, dated today; anything else is refused', () => {
    const id = account({ serviceStart: '2027-01-05', seats: 1 });
    const draft = b.generateInvoice(id, '2027-02-05', { status: 'draft' });
    const issued = b.issueInvoice(draft.id);
    assert.equal(issued.status, 'open');
    assert.equal(issued.issued_at, new Date().toISOString().slice(0, 10));
    assert.throws(() => b.issueInvoice(draft.id), /not a draft/);
  });

  test('deleting takes the lines and the surcharges with it', () => {
    const id = account({ serviceStart: '2027-01-05', seats: 1 });
    db.prepare("UPDATE tenants SET billing_state = 'OH', billing_county = 'Jefferson' WHERE id = ?").run(id);
    const inv = b.generateInvoice(id, '2027-02-05');
    assert.ok(db.prepare('SELECT count(*) AS n FROM invoice_surcharges WHERE invoice_id = ?').get(inv.id).n > 0);
    const gone = b.deleteInvoice(inv.id);
    assert.equal(gone.number, inv.number);
    for (const table of ['invoice_items', 'invoice_surcharges']) {
      assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table} WHERE invoice_id = ?`).get(inv.id).n, 0);
    }
    assert.equal(db.prepare('SELECT count(*) AS n FROM invoices WHERE id = ?').get(inv.id).n, 0);
  });

  test('an invoice with a payment against it cannot be deleted', () => {
    const id = account({ serviceStart: '2027-01-05', seats: 1 });
    const part = b.generateInvoice(id, '2027-02-05');
    b.payInvoice(part.id, { amountCents: 500 });
    assert.throws(() => b.deleteInvoice(part.id), /cannot be deleted\. Void it instead/);
    const paid = b.generateInvoice(id, '2027-03-05');
    b.payInvoice(paid.id, {});
    assert.throws(() => b.deleteInvoice(paid.id), /cannot be deleted/);
    assert.equal(invoicesOf(id).length, 2);
  });

  test('a voided invoice can be deleted, and so can a draft', () => {
    const id = account({ serviceStart: '2027-01-05', seats: 1 });
    const draft = b.generateInvoice(id, '2027-02-05', { status: 'draft' });
    const open = b.generateInvoice(id, '2027-03-05');
    db.prepare("UPDATE invoices SET status = 'void' WHERE id = ?").run(open.id);
    b.deleteInvoice(draft.id);
    b.deleteInvoice(open.id);
    assert.equal(invoicesOf(id).length, 0);
  });

  test('two periods that begin in one month get two numbers', () => {
    const id = account({ serviceStart: '2027-01-20', seats: 1 });
    const first = b.generateInvoice(id, '2027-04-01', { periodEnd: '2027-04-20' });
    const second = b.generateInvoice(id, '2027-04-20');
    assert.notEqual(first.number, second.number);
    assert.equal(second.number, `${first.number}-2`);
  });
});

describe('the schedule', () => {
  test('says the day, the period, whether it is billed and when the run next acts', () => {
    const id = account({ serviceStart: '2027-01-14', seats: 1 });
    const tenant = () => db.prepare('SELECT * FROM tenants WHERE id = ?').get(id);
    let s = b.billingSchedule(tenant(), at('2027-05-20T15:00:00Z'));
    assert.equal(s.billing_day, 14);
    assert.deepEqual(s.period, { start: '2027-05-14', end: '2027-06-14' });
    assert.equal(s.billed, null);
    assert.equal(s.next_bill_on, '2027-05-20');
    runFor(id, '2027-05-20T15:00:00Z');
    s = b.billingSchedule(tenant(), at('2027-05-20T16:00:00Z'));
    assert.equal(s.billed.status, 'open');
    assert.equal(s.next_bill_on, '2027-06-14');
  });

  test('an account with no service has no day', () => {
    const id = account({ seats: 0 });
    const s = b.billingSchedule(db.prepare('SELECT * FROM tenants WHERE id = ?').get(id));
    assert.equal(s.billing_day, null);
    assert.equal(s.next_bill_on, null);
  });
});
