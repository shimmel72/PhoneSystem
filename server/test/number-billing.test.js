import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Phone numbers on the bill.
 *
 * Every number carried a monthly price -- set at purchase, shown to the
 * customer beside the number, quoted to prospects as a recurring line,
 * reported by the idle-numbers audit as "costing $X a month" -- and the
 * invoice never charged it. generateInvoice billed seats and said so in its
 * own comment. A customer who signed a quote for ten users and five numbers
 * was invoiced for the users.
 *
 * These pin the rule as it is now: the numbers an account holds are on its
 * invoice, one line per price, naming the numbers where there are few enough
 * to read; the screen a customer reads all month carries the same lines; an
 * account with numbers and nobody on a plan is still billed; and the
 * reseller's book counts numbers on both sides, retail and wholesale.
 */

let b;
let db;

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'numbill-'));
  process.env.DB_PATH = path.join(dir, 'test.db');
  const dbmod = await import('../src/db/index.js');
  db = dbmod.db;
  dbmod.migrate();
  b = await import('../src/services/billing.js');

  db.prepare("INSERT INTO resellers (id,name,slug,wholesale_discount_pct) VALUES (1,'NW','nw',30)").run();
  db.prepare(
    `INSERT INTO plans (id,name,description,monthly_price_cents,wholesale_price_cents,max_extensions,status)
     VALUES (1,'Business','',2995,1800,3,'active')`,
  ).run();
  // Acme: two seats, three local numbers at a dollar, a toll-free at three,
  // one given away, one suspended, and a negotiated 10% off.
  db.prepare(
    "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,discount_pct) VALUES (1,1,'Acme','acme','a.x',10)",
  ).run();
  // Parked: holds numbers, nobody on a plan yet.
  db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (2,1,'Parked','parked','p.x')").run();
  // Empty: nothing at all.
  db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (3,1,'Empty','empty','e.x')").run();
  // Other: an account whose numbers must never appear on Acme's bill.
  db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (4,1,'Other','other','o.x')").run();

  const user = db.prepare(
    `INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id,plan_id,account_kind)
     VALUES (?,?,'x','customer_user',1,?,1,'phone')`,
  );
  user.run('a1@a.x', 'A1', 1);
  user.run('a2@a.x', 'A2', 1);

  const did = db.prepare(
    `INSERT INTO dids (reseller_id,tenant_id,e164,monthly_price_cents,wholesale_price_cents,status)
     VALUES (1,?,?,?,?,?)`,
  );
  did.run(1, '+12165550100', 100, 60, 'active');
  did.run(1, '+12165550101', 100, 60, 'active');
  did.run(1, '+12165550102', 100, 60, 'active');
  did.run(1, '+18005550100', 300, 200, 'active');
  did.run(1, '+12165550199', 0, 60, 'active'); // given away: free to the customer, not to the reseller
  did.run(1, '+12165550150', 100, 60, 'suspended'); // not in service
  did.run(2, '+12165550200', 100, 60, 'active');
  did.run(2, '+12165550201', 100, 60, 'active');
  did.run(4, '+12165550300', 500, 60, 'active');
  did.run(null, '+12165550400', 100, 60, 'active'); // spare stock, nobody's
});

describe('numbers on the invoice', () => {
  test('one line per price, dearest first, naming the numbers', () => {
    const lines = b.numberLines(1);
    assert.equal(lines.length, 2);
    const [tollFree, local] = lines;
    assert.equal(tollFree.unit_cents, 300);
    assert.equal(tollFree.quantity, 1);
    assert.equal(tollFree.description, 'Phone number (800) 555-0100');
    assert.equal(local.unit_cents, 100);
    assert.equal(local.quantity, 3);
    assert.equal(local.description, 'Phone numbers - 3: (216) 555-0100, (216) 555-0101, (216) 555-0102');
    assert.equal(local.kind, 'recurring');
  });

  test("a free number, a suspended one, spare stock and another account's numbers are not on it", () => {
    const all = b.numberLines(1).flatMap((l) => l.numbers);
    for (const n of ['+12165550199', '+12165550150', '+12165550400', '+12165550300', '+12165550200']) {
      assert.ok(!all.includes(n), `${n} should not be billed to Acme`);
    }
  });

  test('a long list is counted rather than spelled out', () => {
    for (let i = 0; i < 7; i++) {
      db.prepare("INSERT INTO dids (reseller_id,tenant_id,e164,monthly_price_cents,status) VALUES (1,4,?,100,'active')").run(
        `+1216555050${i}`,
      );
    }
    const [line] = b.numberLines(4).filter((l) => l.unit_cents === 100);
    assert.equal(line.quantity, 7);
    assert.equal(line.description, 'Phone numbers - 7');
  });

  test('the invoice carries them after the seats, and the discount applies to them too', () => {
    const inv = b.generateInvoice(1, '2030-01-01');
    const items = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY id').all(inv.id);
    assert.deepEqual(
      items.map((i) => i.description),
      [
        'Business - 2 users, all inclusive',
        'Phone number (800) 555-0100',
        'Phone numbers - 3: (216) 555-0100, (216) 555-0101, (216) 555-0102',
        'Agreed discount (10%)',
      ],
    );
    const list = 2 * 2995 + 300 + 3 * 100;
    const discount = Math.round(list * 0.1);
    assert.equal(inv.subtotal_cents, list - discount);
    assert.equal(
      items.reduce((t, i) => t + i.amount_cents, 0),
      inv.subtotal_cents,
      'the lines add up to the subtotal',
    );
  });

  test('what the customer reads all month is what the invoice says', () => {
    const usage = b.usageSummary(1, '2030-02-01', '2030-03-01');
    const inv = b.generateInvoice(1, '2030-02-01');
    assert.equal(usage.subscription_cents, inv.subtotal_cents);
    assert.equal(usage.estimated_total_cents, inv.total_cents);
    assert.equal(usage.numbers_cents, 600);
    assert.equal(usage.number_lines.length, 2);
    assert.equal(usage.number_lines[1].description, 'Phone numbers - 3: (216) 555-0100, (216) 555-0101, (216) 555-0102');
    assert.ok(!('numbers' in usage.number_lines[0]), 'the raw list is not part of the screen payload');
  });

  test('an account holding numbers with nobody on a plan is billed for the numbers', () => {
    const inv = b.generateInvoice(2, '2030-01-01');
    assert.equal(inv.subtotal_cents, 200);
    const items = db.prepare('SELECT description FROM invoice_items WHERE invoice_id = ?').all(inv.id);
    assert.equal(items.length, 1);
    assert.equal(items[0].description, 'Phone numbers - 2: (216) 555-0200, (216) 555-0201');
  });

  test('an account with nothing at all is still skipped, and the reason says so', () => {
    assert.throws(
      () => b.generateInvoice(3, '2030-01-01'),
      (e) => e.status === 400 && /Nothing to bill/.test(e.message),
    );
    const { created, skipped } = b.runMonthlyBilling({ period: '2030-03-01' });
    assert.deepEqual(skipped.map((s) => s.name), ['Empty']);
    assert.equal(created.length, 3, 'Acme, Parked and Other');
  });
});

describe('a draft made before the numbers were billed', () => {
  // The situation every deployment is in the month this lands: the hourly
  // sweep has already drafted this month's invoices, seats only, and
  // generateInvoice returns an existing invoice for the period rather than
  // making another. Voiding the draft is the operator's way back -- and a
  // voided invoice used to be found by that lookup and returned as if it
  // were the bill, so the period could never be invoiced again.
  test('once voided, the period is drafted again, with the numbers, under the next number', () => {
    const first = b.generateInvoice(2, '2030-04-01');
    assert.equal(first.number, 'INV-203004-0002');
    db.prepare("UPDATE invoices SET status = 'void' WHERE id = ?").run(first.id);
    const again = b.generateInvoice(2, '2030-04-01');
    assert.notEqual(again.id, first.id);
    assert.equal(again.number, 'INV-203004-0002-2', 'the void keeps the number it went out with');
    assert.equal(again.status, 'open');
    assert.equal(again.subtotal_cents, 200);
    // And a third, should it come to that.
    db.prepare("UPDATE invoices SET status = 'void' WHERE id = ?").run(again.id);
    assert.equal(b.generateInvoice(2, '2030-04-01').number, 'INV-203004-0002-3');
  });

  test('the monthly run counts the re-draft as created', () => {
    const run1 = b.runMonthlyBilling({ period: '2030-06-01' });
    assert.ok(run1.created.some((c) => c.name === 'Parked'));
    db.prepare("UPDATE invoices SET status = 'void' WHERE tenant_id = 2 AND period_start = '2030-06-01'").run();
    const run2 = b.runMonthlyBilling({ period: '2030-06-01' });
    assert.deepEqual(run2.created.map((c) => c.name), ['Parked']);
    // An open one is left alone, as before.
    assert.deepEqual(b.runMonthlyBilling({ period: '2030-06-01' }).created, []);
  });
});

describe("numbers in the reseller's book", () => {
  test('MRR counts the numbers net of each discount; wholesale counts every number held', () => {
    const earn = b.resellerEarnings(1);
    // Acme: seats 2 x $29.95 and numbers $6.00, less its 10%. Parked: $2.00.
    // Other: $5.00 and seven at a dollar. Empty: nothing.
    const acme = Math.round((2 * 2995 + 600) * 0.9);
    assert.equal(earn.mrr_cents, acme + 200 + 1200);
    // Acme: three local at 60, the toll-free at 200, and the given-away number
    // still costs the reseller its 60; the suspended one does not. Parked: two
    // at 60. Other: one at 60 and the seven added above at the default.
    assert.equal(earn.wholesale_cents, 2 * 1800 + (3 * 60 + 200 + 60) + 2 * 60 + (60 + 7 * 100));
    assert.equal(earn.seats, 2, 'numbers are not seats');
  });

  test('so the discount model pays its rate on the numbers as well', () => {
    const earn = b.resellerEarnings(1);
    assert.equal(earn.earnings_cents, Math.round((earn.mrr_cents * 30) / 100));
  });
});
