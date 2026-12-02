import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startServer } from './helpers/server.js';

/**
 * Co-Op over the API: who keeps the books, who sees whose payouts, and the
 * one limit on a reseller's price.
 *
 *   billing a Co-Op customer    the platform alone; the reseller reads
 *   a reseller on other terms   bills their own customers as before
 *   payouts                     a reseller's own; the platform sees all,
 *                               cuts statements and marks them paid
 *   a price                     the reseller's, at or above their buy price
 */

const ROOT = path.join(import.meta.dirname, '..');
let proc;
let BASE;
const tokens = {};
let made;

const api = async (p, { token, method = 'GET', body } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

describe('Co-Op over the API', () => {
  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coopapi-'));
    const env = {
      ...process.env,
      DB_PATH: path.join(dir, 'test.db'),
      JWT_SECRET: 'a'.repeat(48),
      DEMO_MODE: 'false',
      SKIP_WEB_BUILD: '1',
      MFA_REQUIRED: 'false',
      AUDIT_LOG_FILE: 'off',
      BILLING_AUTO: 'false',
      MAIL_DRIVER: 'file',
      MAIL_OUTBOX: path.join(dir, 'outbox'),
      // One paid invoice here earns $23.90; low enough that it can be paid out.
      PAYOUT_MINIMUM_CENTS: '2000',
    };
    delete env.PAYMENT_PROVIDER;

    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         const hash = bcrypt.hashSync('test-password-1234', 4);
         const plan = (m) => db.prepare('SELECT id FROM reseller_plans WHERE model = ?').get(m).id;
         db.prepare("INSERT INTO resellers (id,name,slug,brand_name,reseller_plan_id,coop_since) VALUES (1,'Coop Co','coop-co','Coop Brand',?,'2020-01-01'),(2,'Wholesale Co','wholesale-co','Wholesale Brand',?,NULL)").run(plan('coop'), plan('markup'));
         db.prepare("INSERT INTO plans (id,name,monthly_price_cents,wholesale_price_cents,max_extensions) VALUES (1,'Business',2995,1800,3)").run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,billing_email,service_start)
                     VALUES (1,1,'Acme','acme','acme.x','billing@acme.example','2027-01-05'),
                            (2,2,'Other','other','other.x','billing@other.example','2027-01-05')\`).run();
         const user = db.prepare(\`INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id,plan_id)
                                  VALUES (?,?,?,?,?,?,?)\`);
         user.run('super@x.com','S',hash,'super_admin',null,null,null);
         user.run('r1@x.com','R1',hash,'reseller_admin',1,null,null);
         user.run('r2@x.com','R2',hash,'reseller_admin',2,null,null);
         user.run('admin@acme.example','A',hash,'customer_admin',1,1,1);
         user.run('seat2@acme.example','B',hash,'customer_user',1,1,1);
         user.run('admin@other.example','O',hash,'customer_admin',2,2,1);
         const b = await import('./src/services/billing.js');
         const acme = ['2027-02-05','2027-03-05','2027-04-05'].map((p) => b.generateInvoice(1, p).id);
         const other = b.generateInvoice(2, '2027-02-05').id;
         console.log(JSON.stringify({ acme, other }));`,
      ],
      { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] },
    ).toString();
    made = JSON.parse(out.trim().split('\n').at(-1));

    proc = await startServer({ cwd: ROOT, env });
    BASE = proc.base;
    for (const [name, email] of Object.entries({ super: 'super@x.com', r1: 'r1@x.com', r2: 'r2@x.com', acme: 'admin@acme.example' })) {
      const res = await api('/auth/login', { method: 'POST', body: { email, password: 'test-password-1234' } });
      tokens[name] = res.body.token;
      assert.ok(tokens[name], `${email} could not sign in: ${JSON.stringify(res.body)}`);
    }
  });

  after(() => proc?.stop());

  test('each login is told whether the platform bills its customers', async () => {
    const who = async (token) => (await api('/auth/me', { token })).body;
    const flag = (body) => (body.user ?? body.data ?? body).platform_bills;
    assert.equal(flag(await who(tokens.r1)), true);
    assert.equal(flag(await who(tokens.r2)), false);
    assert.equal(flag(await who(tokens.super)), false);
  });

  test('a Co-Op reseller reads their customers\' invoices and can change none of them', async () => {
    const [first, second] = made.acme;
    assert.equal((await api(`/billing/invoices/${first}`, { token: tokens.r1 })).status, 200);
    assert.equal((await api('/billing/invoices', { token: tokens.r1 })).status, 200);

    const refused = async (p, opts) => {
      const res = await api(p, { token: tokens.r1, ...opts });
      assert.equal(res.status, 403, `${opts.method} ${p}: ${JSON.stringify(res.body)}`);
      assert.match(res.body.error, /done by the platform under the Co-Op agreement/);
    };
    await refused('/billing/invoices/generate', { method: 'POST', body: { tenant_id: 1, period_start: '2027-09-05' } });
    await refused('/billing/invoices/generate', { method: 'POST', body: {} });
    await refused(`/billing/invoices/${first}/pay`, { method: 'POST', body: { method: 'check' } });
    await refused(`/billing/invoices/${first}/void`, { method: 'POST', body: {} });
    await refused(`/billing/invoices/${first}/send`, { method: 'POST', body: {} });
    await refused(`/billing/invoices/${first}/charge`, { method: 'POST', body: {} });
    await refused(`/billing/invoices/${first}`, { method: 'DELETE' });

    // The two that take a list say why for each, and do none of them.
    for (const p of ['/billing/invoices/delete', '/billing/invoices/issue']) {
      const res = await api(p, { token: tokens.r1, method: 'POST', body: { ids: [first, second] } });
      assert.equal(res.status, 200);
      assert.equal(res.body.data.refused.length, 2, JSON.stringify(res.body));
      assert.match(res.body.data.refused[0].reason, /done by the platform/);
    }
    const still = (await api(`/billing/invoices/${first}`, { token: tokens.super })).body.data;
    assert.equal(still.status, 'open');
    assert.equal(still.payments.length, 0);
  });

  test('a reseller on wholesale terms bills their own customers as before', async () => {
    const paid = await api(`/billing/invoices/${made.other}/pay`, { token: tokens.r2, method: 'POST', body: { method: 'check' } });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    const run = await api('/billing/invoices/generate', { token: tokens.r2, method: 'POST', body: { tenant_id: 2, period_start: '2027-09-05' } });
    assert.equal(run.status, 200, JSON.stringify(run.body));
  });

  test('the platform collects, and the reseller sees what that earned them', async () => {
    const [first] = made.acme;
    const before = (await api('/billing/payouts', { token: tokens.r1 })).body.data;
    assert.deepEqual({ coop: before.coop, pending: before.pending.total_cents, min: before.minimum_cents }, { coop: true, pending: 0, min: 2000 });

    const paid = await api(`/billing/invoices/${first}/pay`, { token: tokens.super, method: 'POST', body: { method: 'check' } });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));

    const mine = (await api('/billing/payouts', { token: tokens.r1 })).body.data;
    // Two seats at $29.95, bought at $18.00.
    assert.equal(mine.pending.total_cents, 2390);
    assert.equal(mine.pending.payable, true);
    assert.equal(mine.pending.lines[0].tenant_name, 'Acme');
    assert.match(mine.next_payout_date, /^\d{4}-\d{2}-(28|29|30|31)$/);
    assert.deepEqual(mine.statements, []);
  });

  test('payouts are a reseller\'s own, and not a customer\'s to see at all', async () => {
    assert.equal((await api('/billing/payouts', { token: tokens.acme })).status, 403);
    // A reseller asking for another's by id still gets their own.
    const asked = (await api('/billing/payouts?resellerId=1', { token: tokens.r2 })).body.data;
    assert.equal(asked.reseller.id, 2);
    assert.equal(asked.coop, false);
    assert.equal(asked.pending.total_cents, 0);
  });

  test('the platform sees every reseller, and one of them when it names it', async () => {
    const all = (await api('/billing/payouts', { token: tokens.super })).body.data.overview;
    assert.deepEqual(all.resellers.map((r) => [r.reseller_name, r.coop, r.pending_cents]), [['Coop Co', true, 2390], ['Wholesale Co', false, 0]]);
    const one = (await api('/billing/payouts?resellerId=1', { token: tokens.super })).body.data;
    assert.equal(one.pending.total_cents, 2390);
  });

  test('only the platform cuts a statement and marks it paid', async () => {
    assert.equal((await api('/billing/payouts/run', { token: tokens.r1, method: 'POST', body: {} })).status, 403);
    const run = await api('/billing/payouts/run', { token: tokens.super, method: 'POST', body: {} });
    assert.equal(run.status, 200, JSON.stringify(run.body));
    const [statement] = run.body.data.cut;
    assert.equal(statement.total_cents, 2390);
    assert.equal(statement.status, 'due');

    // The reseller it is for sees it, lines and all. Another does not.
    const mine = await api(`/billing/payouts/statements/${statement.id}`, { token: tokens.r1 });
    assert.equal(mine.status, 200);
    assert.equal(mine.body.data.lines.length, 1);
    assert.equal((await api(`/billing/payouts/statements/${statement.id}`, { token: tokens.r2 })).status, 404);
    assert.equal((await api('/billing/payouts/statements/999999', { token: tokens.r1 })).status, 404);

    assert.equal((await api(`/billing/payouts/statements/${statement.id}/paid`, { token: tokens.r1, method: 'POST', body: { reference: 'x' } })).status, 403);
    const paid = await api(`/billing/payouts/statements/${statement.id}/paid`, { token: tokens.super, method: 'POST', body: { reference: 'ACH 4417' } });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.data.paid_reference, 'ACH 4417');
    assert.equal((await api(`/billing/payouts/statements/${statement.id}/paid`, { token: tokens.super, method: 'POST', body: {} })).status, 409);

    const after = (await api('/billing/payouts', { token: tokens.r1 })).body.data;
    assert.deepEqual({ pending: after.pending.total_cents, paid: after.paid_cents, due: after.due_cents }, { pending: 0, paid: 2390, due: 0 });
    // Both acts are in the log.
    const log = (await api('/system/audit?action=payout.statement_paid', { token: tokens.super })).body.data;
    assert.ok((log.rows ?? log).some((r) => String(r.entity_id) === String(statement.id)));
  });

  test('a Co-Op reseller prices a plan anywhere at or above what it costs them', async () => {
    const low = await api('/billing/plans/1/resell', { token: tokens.r1, method: 'POST', body: { monthly_price_cents: 1799 } });
    assert.equal(low.status, 422, JSON.stringify(low.body));
    assert.match(low.body.error, /cannot be priced at \$17\.99: it costs you \$18\.00/);
    const ok = await api('/billing/plans/1/resell', { token: tokens.r1, method: 'POST', body: { monthly_price_cents: 1800 } });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    // Their own priced copy is held to the same floor when it is edited.
    const edit = await api(`/billing/plans/${ok.body.data.id}`, { token: tokens.r1, method: 'PATCH', body: { monthly_price_cents: 1000 } });
    assert.equal(edit.status, 422, JSON.stringify(edit.body));
    assert.equal((await api(`/billing/plans/${ok.body.data.id}`, { token: tokens.r1, method: 'PATCH', body: { monthly_price_cents: 3495 } })).status, 200);
    // A wholesale reseller's price is their own business.
    assert.equal((await api('/billing/plans/1/resell', { token: tokens.r2, method: 'POST', body: { monthly_price_cents: 1000 } })).status, 201);
  });

  test('a new reseller is on Co-Op unless another agreement is named, and the day is kept', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const plans = (await api('/billing/reseller-plans', { token: tokens.super })).body.data;
    // First in the list, which is what the form defaults to.
    assert.equal(plans[0].model, 'coop');

    const made = await api('/resellers', { token: tokens.super, method: 'POST', body: { name: 'New Partner' } });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.data.reseller_plan_id, plans[0].id);
    assert.equal(made.body.data.coop_since, today);

    const markup = plans.find((p) => p.model === 'markup').id;
    const named = await api('/resellers', { token: tokens.super, method: 'POST', body: { name: 'Wholesale Partner', reseller_plan_id: markup } });
    assert.equal(named.body.data.reseller_plan_id, markup);
    assert.equal(named.body.data.coop_since, null);

    // Moved onto Co-Op later, the clock starts then.
    const moved = await api(`/resellers/${named.body.data.id}`, { token: tokens.super, method: 'PATCH', body: { reseller_plan_id: plans[0].id } });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal(moved.body.data.coop_since, today);
  });
});
