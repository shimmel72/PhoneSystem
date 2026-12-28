import { test, describe, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Part months, turned on from the portal.
 *
 * What the lines on the invoice say is account-billing.test.js. This is who
 * decides, and from when: a change made before it was turned on is never
 * charged or credited, by itself or by the change that takes it back; the
 * settings file still wins; and looking at what it would do writes nothing.
 */

let db;
let b;
let pr;
let nextId = 100;
let nextUser = 1;

function account({ seats = 1, name } = {}) {
  const id = nextId++;
  db.prepare(
    `INSERT INTO tenants (id,reseller_id,plan_id,name,slug,sip_domain,timezone,service_start) VALUES (?,1,1,?,?,?,'UTC','2027-01-15')`,
  ).run(id, name ?? `Acct ${id}`, `acct-${id}`, `a${id}.x`);
  for (let i = 0; i < seats; i++) add(id, '2027-01-15 09:00:00');
  return id;
}
const stampLast = (t, at) =>
  db.prepare('UPDATE seat_events SET occurred_at = ? WHERE id = (SELECT max(id) FROM seat_events WHERE tenant_id = ?)').run(at, t);
function add(t, at, plan = 1) {
  const id = db.prepare(
    `INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id,plan_id,account_kind) VALUES (?,'U','x','customer_user',1,?,?,'phone')`,
  ).run(`u${nextUser++}@x.example`, t, plan).lastInsertRowid;
  stampLast(t, at);
  return Number(id);
}
function remove(t, at) {
  db.prepare("UPDATE users SET status = 'suspended' WHERE id = (SELECT min(id) FROM users WHERE tenant_id = ? AND status = 'active')").run(t);
  stampLast(t, at);
}
const bill = (t, start) => b.generateInvoice(t, start, { periodEnd: b.addMonths(start, 1) });
const part = (i) =>
  db.prepare("SELECT description, amount_cents FROM invoice_items WHERE invoice_id = ? AND kind = 'prorated' ORDER BY id").all(i.id)
    .map((l) => [l.description.replace(/.* - (.*?) \d{4}:.*/, '$1'), l.amount_cents]);
const on = (at) => pr.setProration(true, { by: 'x@x', now: new Date(`${at}Z`) });
const share = (days) => Math.round((3000 * days) / 31);

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proration-'));
  Object.assign(process.env, { DB_PATH: path.join(dir, 'test.db'), AUDIT_LOG_FILE: 'off', TAX_RATE: '0' });
  delete process.env.BILLING_PRORATION;
  const dbmod = await import('../src/db/index.js');
  db = dbmod.db;
  dbmod.migrate();
  b = await import('../src/services/billing.js');
  pr = await import('../src/services/proration.js');
  db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
  db.prepare("INSERT INTO plans (id,name,monthly_price_cents,wholesale_price_cents,max_extensions,status) VALUES (1,'Business',3000,1800,3,'active'),(2,'Big',6200,1800,3,'active')").run();
});
beforeEach(() => {
  delete process.env.BILLING_PRORATION;
  pr.setProration(false);
});

describe('turning it on', () => {
  test('counts the changes made from that moment, and none from before it', () => {
    const t = account({ seats: 2 });
    bill(t, '2027-01-15');
    add(t, '2027-01-20 10:00:00');
    assert.deepEqual(on('2027-01-25T12:00:00'), { changed: true, on: true, decided_by: 'portal', since: '2027-01-25 12:00:00' });
    add(t, '2027-01-25 12:00:00');
    const feb = bill(t, '2027-02-15');
    assert.deepEqual(part(feb), [['1 user added Jan 25,', share(21)]]);
    assert.equal(feb.total_cents, 4 * 3000 + share(21));
  });

  test('a seat already paid for is not charged again when it is filled', () => {
    const t = account({ seats: 3 });
    bill(t, '2027-01-15'); // three, to February 15
    remove(t, '2027-01-18 10:00:00');
    on('2027-01-20T00:00:00');
    add(t, '2027-01-22 10:00:00'); // the third again: paid for
    add(t, '2027-01-24 10:00:00'); // a fourth: not
    assert.deepEqual(part(bill(t, '2027-02-15')), [['1 user added Jan 24,', share(22)]]);
  });

  test('a seat never charged for gives nothing back when it goes', () => {
    const t = account({ seats: 2 });
    bill(t, '2027-01-15');
    add(t, '2027-01-18 10:00:00');
    on('2027-01-20T00:00:00');
    remove(t, '2027-01-22 10:00:00'); // back to the two that were paid for
    remove(t, '2027-01-24 10:00:00'); // one of those
    assert.deepEqual(part(bill(t, '2027-02-15')), [['1 user removed Jan 24,', -share(22)]]);
  });

  test('plans are not set against each other', () => {
    const t = account({ seats: 2 });
    bill(t, '2027-01-15');
    remove(t, '2027-01-18 10:00:00');
    on('2027-01-20T00:00:00');
    add(t, '2027-01-24 10:00:00', 2);
    assert.deepEqual(part(bill(t, '2027-02-15')), [['1 user added Jan 24,', Math.round((6200 * 22) / 31)]]);
  });

  test('off and on again starts from the second time', () => {
    const t = account();
    bill(t, '2027-01-15');
    on('2027-01-16T00:00:00');
    add(t, '2027-01-18 10:00:00');
    assert.equal(pr.setProration(false).on, false);
    on('2027-01-20T00:00:00');
    assert.equal(pr.setProration(true, { now: new Date('2027-02-01T00:00:00Z') }).changed, false, 'on already: the moment does not move');
    add(t, '2027-01-24 10:00:00');
    assert.deepEqual(part(bill(t, '2027-02-15')), [['1 user added Jan 24,', share(22)]]);
  });

  test('on with no moment recorded is off', async () => {
    const { setPlatformSetting } = await import('../src/lib/platform-settings.js');
    setPlatformSetting('billing_proration', '1');
    setPlatformSetting('billing_proration_since', '');
    assert.equal(pr.prorationStatus().on, false);
    setPlatformSetting('billing_proration', '');
  });
});

describe('the settings file', () => {
  test('wins either way, and counts every waiting change as it always did', () => {
    const t = account();
    bill(t, '2027-01-15');
    add(t, '2027-01-18 10:00:00');
    process.env.BILLING_PRORATION = 'true';
    assert.throws(() => pr.setProration(false), /settings file has this on/);
    assert.deepEqual(part(bill(t, '2027-02-15')), [['1 user added Jan 18,', share(28)]]);

    delete process.env.BILLING_PRORATION;
    on('2027-01-01T00:00:00');
    const u = account();
    bill(u, '2027-01-15');
    add(u, '2027-01-18 10:00:00');
    process.env.BILLING_PRORATION = 'false';
    assert.deepEqual(pr.prorationStatus(), { on: false, decided_by: 'server', since: null });
    assert.throws(() => pr.setProration(true), /settings file has this off/);
    assert.deepEqual(part(bill(u, '2027-02-15')), []);
  });
});

describe('what it would have done', () => {
  test('is each account’s next invoice both ways, and leaves no trace', async () => {
    db.prepare("UPDATE tenants SET status = 'suspended'").run();
    const now = new Date('2027-01-28T12:00:00Z');
    const t = account({ seats: 2, name: 'Changed' });
    bill(t, '2027-01-15');
    add(t, '2027-01-25 10:00:00');
    const u = account({ name: 'Gone quiet' });
    bill(u, '2027-01-15');
    remove(u, '2027-01-16 10:00:00');
    add(u, '2027-02-15 00:00:00'); // somebody else from the new period, or there is no bill
    const v = account({ name: 'Same' }); // its first bill has not been made yet
    const w = account({ seats: 0, name: 'Empty' });
    db.prepare('UPDATE tenants SET service_start = NULL WHERE id = ?').run(w);
    const all = () => ['invoices', 'invoice_items', 'seat_events', 'account_credits', 'payments', 'tenants'].map((x) => db.prepare(`SELECT * FROM ${x} ORDER BY id`).all());
    const before = all();

    const { accounts, skipped } = await pr.prorationPreview({ now });
    assert.deepEqual(all(), before);
    assert.deepEqual(accounts.map((a) => [a.name, a.period_start, a.without_cents, a.with_cents, a.carried_cents]), [
      ['Changed', '2027-02-15', 9000, 9000 + share(21), 0],
      ['Gone quiet', '2027-02-15', 3000, 3000 - share(30), 0],
      ['Same', '2027-01-15', 3000, 3000, 0],
    ]);
    assert.match(accounts[0].lines[0].description, /1 user added Jan 25, 2027/);
    assert.deepEqual(skipped.map((s) => s.name), ['Empty']);

    // Turned on now, those changes stay unbilled: the page says so, and it is so.
    on('2027-01-28T12:00:00');
    assert.deepEqual(part(bill(t, '2027-02-15')), []);
    assert.equal(b.generateInvoice(v, '2027-01-15').total_cents, 3000);
  });
});
