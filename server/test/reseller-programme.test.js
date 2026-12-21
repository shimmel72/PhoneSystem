import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { demoPortal, SUPER, ADMIN } from './helpers/demo.js';

/**
 * The reseller programme's records.
 *
 * Only the operator records a signed agreement; a reseller reads its own and
 * nobody else's. Payout statements download as CSV and PDF, to their
 * reseller and the operator only. A wholesale reseller's monthly statement
 * is the wholesale cost its customers' invoices already carry, summed; a
 * reseller the platform bills through is refused. Nothing changes an amount.
 */

const NORTHWIND = 'admin@northwind.demo.com'; // reseller 1, revenue share
const BEACON = 'admin@beacon.demo.com'; // reseller 2, markup (wholesale)

let portal;
let statementId;
before(async () => {
  portal = await demoPortal({ prefix: 'programme-' });
  statementId = portal.inDb(`
    const s = db.prepare("INSERT INTO reseller_statements (reseller_id, number, period, total_cents, due_date) VALUES (1, 'PAY-TEST-1', '2026-11', 1234, '2026-12-15')").run().lastInsertRowid;
    db.prepare("INSERT INTO reseller_earnings (reseller_id, tenant_id, invoice_id, tenant_name, invoice_number, retail_cents, wholesale_cents, total_cents, collected_cents, amount_cents, statement_id) VALUES (1, 1, 1, 'Acme, Inc', '=HYPERLINK(1)', 5000, 3766, 5400, 5400, 1234, ?)").run(s);
    return s;`);
});
after(() => portal?.stop());
const as = async (email, p, opts = {}) => portal.call(p, { ...opts, token: await portal.login(email) });

describe('signed agreements', () => {
  const signed = { agreement: 'reseller-agreement-wholesale', version: '2026-10', signed_on: '2026-11-02', signed_by: 'Jordan Lee', signed_title: 'CEO' };

  test('only the operator records one, and a known agreement only', async () => {
    assert.equal((await as(BEACON, '/reseller-programme/2/agreements', { method: 'POST', body: signed })).status, 403);
    assert.equal((await as(SUPER, '/reseller-programme/2/agreements', { method: 'POST', body: { ...signed, agreement: 'nope' } })).status, 422);
    const ok = await as(SUPER, '/reseller-programme/2/agreements', { method: 'POST', body: signed });
    assert.equal(ok.status, 201, ok.text);
    assert.equal(ok.body.data.recorded_by, SUPER);
  });

  test('a reseller reads its own and not another', async () => {
    const own = await as(BEACON, '/reseller-programme/2/agreements');
    assert.equal(own.status, 200);
    assert.equal(own.body.data[0].signed_by, 'Jordan Lee');
    assert.equal((await as(NORTHWIND, '/reseller-programme/2/agreements')).status, 404);
    assert.equal((await as(ADMIN, '/reseller-programme/2/agreements')).status, 403);
  });
});

describe('payout statements', () => {
  test('download as CSV and PDF for their reseller and the operator only', async () => {
    const csv = await as(NORTHWIND, `/reseller-programme/statements/${statementId}.csv`);
    assert.equal(csv.status, 200, csv.text);
    assert.match(csv.text, /PAY-TEST-1/);
    assert.match(csv.text, /12\.34/);
    // A cell a spreadsheet would run is neutralised.
    assert.ok(!/(^|,)=HYPERLINK/m.test(csv.text));
    const pdf = await as(SUPER, `/reseller-programme/statements/${statementId}.pdf`);
    assert.equal(pdf.status, 200);
    assert.match(pdf.headers.get('content-type'), /application\/pdf/);
    assert.ok(pdf.text.startsWith('%PDF-'));
    assert.equal((await as(BEACON, `/reseller-programme/statements/${statementId}.csv`)).status, 404);
    assert.equal((await as(ADMIN, `/reseller-programme/statements/${statementId}.csv`)).status, 403);
  });
});

describe('the wholesale statement', () => {
  test('sums the wholesale cost on a wholesale reseller’s invoices for the month, and changes nothing', async () => {
    const period = portal.inDb(`return db.prepare("SELECT substr(issued_at, 1, 7) m FROM invoices WHERE reseller_id = 2 AND status NOT IN ('draft','void') ORDER BY issued_at DESC LIMIT 1").get().m`);
    const want = portal.inDb(`return db.prepare("SELECT coalesce(sum(x.wholesale_cents), 0) s FROM invoices i JOIN invoice_items x ON x.invoice_id = i.id WHERE i.reseller_id = 2 AND i.status NOT IN ('draft','void') AND substr(i.issued_at, 1, 7) = ?").get('${period}').s`);
    const before = portal.inDb(`return db.prepare('SELECT sum(total_cents) s FROM invoices').get().s`);
    const res = await as(BEACON, `/reseller-programme/2/wholesale?period=${period}`);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.total_cents, Math.round(want));
    const csv = await as(SUPER, `/reseller-programme/2/wholesale?period=${period}&format=csv`);
    assert.match(csv.text, /Wholesale statement for Beacon/);
    const pdf = await as(BEACON, `/reseller-programme/2/wholesale?period=${period}&format=pdf`);
    assert.ok(pdf.text.startsWith('%PDF-'));
    assert.equal(portal.inDb(`return db.prepare('SELECT sum(total_cents) s FROM invoices').get().s`), before);
  });

  test('is refused for a reseller the platform bills through, another reseller, and a bad month', async () => {
    assert.equal((await as(NORTHWIND, '/reseller-programme/1/wholesale?period=2026-11')).status, 422);
    assert.equal((await as(NORTHWIND, '/reseller-programme/2/wholesale?period=2026-11')).status, 404);
    assert.equal((await as(SUPER, '/reseller-programme/2/wholesale?period=2026-13')).status, 422);
  });
});
