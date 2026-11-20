import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startServer } from './helpers/server.js';
import { startStripeStub } from './helpers/stripe-stub.js';

/**
 * Card payments over the API: who may do what, and the processor's notices
 * arriving at the door they arrive at.
 *
 *   paying an invoice     the account's administrators and whoever bills it
 *   another account's     not found, and nothing recorded -- including a
 *                         finished payment page that belongs to somebody else
 *   charging a card       whoever bills the account, never the account
 *   refunding             the platform alone
 *   a notice              believed with the processor's signature, and not
 *                         without it
 */

const ROOT = path.join(import.meta.dirname, '..');
let stub;
let proc;
let BASE;
const tokens = {};

const api = async (p, { token, method = 'GET', body, raw, headers = {} } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: {
      ...(raw === undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    ...(raw !== undefined ? { body: raw } : body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};
const lastSession = () => stub.state.sessions.get([...stub.state.sessions.keys()].at(-1));
const invoice = async (id, token = tokens.super) => (await api(`/billing/invoices/${id}`, { token })).body.data;

describe('card payments over the API', () => {
  let acmeInvoices;
  let otherInvoice;

  before(async () => {
    stub = await startStripeStub();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payapi-'));
    const dbPath = path.join(dir, 'test.db');
    const env = {
      ...process.env,
      DB_PATH: dbPath,
      JWT_SECRET: 'a'.repeat(48),
      DEMO_MODE: 'false',
      SKIP_WEB_BUILD: '1',
      MFA_REQUIRED: 'false',
      STRIPE_SECRET_KEY: 'sk_test_stubkey',
      STRIPE_WEBHOOK_SECRET: 'whsec_stubsecret',
      STRIPE_API_URL: stub.url,
      PUBLIC_BASE_URL: 'https://portal.test',
      MAIL_DRIVER: 'file',
      MAIL_OUTBOX: path.join(dir, 'outbox'),
      AUDIT_LOG_FILE: 'off',
      BILLING_AUTO: 'false',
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
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R1','r1'),(2,'R2','r2')").run();
         db.prepare("INSERT INTO plans (id,name,monthly_price_cents,max_extensions) VALUES (1,'Standard',2500,25)").run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,billing_email,service_start)
                     VALUES (1,1,'Acme','acme','acme.x','billing@acme.example','2027-01-05'),
                            (2,2,'Other','other','other.x','billing@other.example','2027-01-05')\`).run();
         const user = db.prepare(\`INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id,plan_id)
                                  VALUES (?,?,?,?,?,?,?)\`);
         user.run('super@x.com','S',hash,'super_admin',null,null,null);
         user.run('r1@x.com','R1',hash,'reseller_admin',1,null,null);
         user.run('r2@x.com','R2',hash,'reseller_admin',2,null,null);
         user.run('admin@acme.example','A',hash,'customer_admin',1,1,1);
         user.run('user@acme.example','U',hash,'customer_user',1,1,1);
         user.run('admin@other.example','O',hash,'customer_admin',2,2,1);
         const b = await import('./src/services/billing.js');
         const ids = ['2027-02-05','2027-03-05','2027-04-05','2027-05-05'].map((p) => b.generateInvoice(1, p).id);
         const other = b.generateInvoice(2, '2027-02-05').id;
         console.log(JSON.stringify({ ids, other }));`,
      ],
      { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] },
    ).toString();
    const made = JSON.parse(out.trim().split('\n').at(-1));
    acmeInvoices = made.ids;
    otherInvoice = made.other;

    proc = await startServer({ cwd: ROOT, env });
    BASE = proc.base;
    for (const [name, email] of Object.entries({
      super: 'super@x.com', r1: 'r1@x.com', r2: 'r2@x.com', acme: 'admin@acme.example', acmeUser: 'user@acme.example', other: 'admin@other.example',
    })) {
      // A plain user is a phone account, and signs in at the app's door.
      const door = name === 'acmeUser' ? '/auth/app/login' : '/auth/login';
      const res = await api(door, { method: 'POST', body: { email, password: 'test-password-1234' } });
      tokens[name] = res.body.token;
      assert.ok(tokens[name], `${email} could not sign in: ${JSON.stringify(res.body)}`);
    }
  });

  after(async () => {
    proc?.stop();
    await stub?.close();
  });

  test('a customer is told cards can be taken; only the platform is told what is misconfigured', async () => {
    const mine = (await api('/billing/card-payments', { token: tokens.acme })).body.data;
    assert.deepEqual({ enabled: mine.enabled, test_mode: mine.test_mode, autopay: mine.autopay, card: mine.card }, { enabled: true, test_mode: true, autopay: false, card: null });
    assert.equal(mine.problems, undefined);
    assert.equal(mine.provider, undefined);
    const ops = (await api('/billing/card-payments?tenantId=1', { token: tokens.super })).body.data;
    assert.equal(ops.provider, 'stripe');
    assert.equal(ops.webhook, true);
    // Another reseller's account is not theirs to look at.
    assert.equal((await api('/billing/card-payments?tenantId=1', { token: tokens.r2 })).status, 404);
  });

  test('the account\'s administrator opens a payment page; a plain user and another account cannot', async () => {
    const [first] = acmeInvoices;
    assert.equal((await api(`/billing/invoices/${first}/checkout`, { token: tokens.acmeUser, method: 'POST', body: {} })).status, 403);
    assert.equal((await api(`/billing/invoices/${first}/checkout`, { token: tokens.other, method: 'POST', body: {} })).status, 404);
    assert.equal((await api(`/billing/invoices/${first}/checkout`, { token: tokens.r2, method: 'POST', body: {} })).status, 404);
    const page = await api(`/billing/invoices/${first}/checkout`, { token: tokens.acme, method: 'POST', body: { return_path: '/billing' } });
    assert.equal(page.status, 200, JSON.stringify(page.body));
    assert.equal(page.body.data.url, lastSession().url);
    assert.equal(lastSession().success_url, 'https://portal.test/billing?checkout={CHECKOUT_SESSION_ID}');
  });

  test('a finished payment page is recorded for its own account, and tells another nothing', async () => {
    const [first] = acmeInvoices;
    const session = lastSession();
    stub.completePayment(session.id);
    const stranger = await api('/billing/checkout/confirm', { token: tokens.other, method: 'POST', body: { session_id: session.id } });
    assert.equal(stranger.status, 404);
    assert.equal((await invoice(first)).status, 'open');

    const mine = await api('/billing/checkout/confirm', { token: tokens.acme, method: 'POST', body: { session_id: session.id } });
    assert.equal(mine.status, 200, JSON.stringify(mine.body));
    assert.equal(mine.body.data.applied, true);
    const paid = await invoice(first);
    assert.equal(paid.status, 'paid');
    assert.equal(paid.payments.length, 1);
    // Pressing back and landing on the page again does not pay twice.
    await api('/billing/checkout/confirm', { token: tokens.acme, method: 'POST', body: { session_id: session.id } });
    assert.equal((await invoice(first)).payments.length, 1);
    const log = (await api('/system/audit?action=invoice.paid', { token: tokens.super })).body.data;
    assert.ok((log.rows ?? log).some((r) => String(r.entity_id) === String(first)));
  });

  test('a session id that is not one is refused before the processor is asked', async () => {
    const asked = stub.state.requests.length;
    const res = await api('/billing/checkout/confirm', { token: tokens.acme, method: 'POST', body: { session_id: '../../v1/customers' } });
    assert.equal(res.status, 400);
    assert.equal(stub.state.requests.length, asked);
  });

  test('a card is added on the card page, never typed into the portal', async () => {
    const typed = await api('/billing/payment-methods', { token: tokens.acme, method: 'POST', body: { last4: '4242', exp_month: 4, exp_year: 2031 } });
    assert.equal(typed.status, 409);
    assert.equal((await api('/billing/autopay', { token: tokens.acme, method: 'PUT', body: { enabled: true } })).status, 409);
    assert.equal((await api('/billing/payment-methods/setup', { token: tokens.acmeUser, method: 'POST', body: {} })).status, 403);

    const page = await api('/billing/payment-methods/setup', { token: tokens.acme, method: 'POST', body: { return_path: '/billing' } });
    assert.equal(page.status, 200, JSON.stringify(page.body));
    stub.completeSetup(lastSession().id);
    const back = await api('/billing/checkout/confirm', { token: tokens.acme, method: 'POST', body: { session_id: lastSession().id } });
    assert.equal(back.body.data.kind, 'card');
    const cards = (await api('/billing/payment-methods', { token: tokens.acme })).body.data;
    assert.equal(cards.length, 1);
    assert.equal(cards[0].last4, '4242');

    const on = await api('/billing/autopay', { token: tokens.acme, method: 'PUT', body: { enabled: true } });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    const now = (await api('/billing/card-payments', { token: tokens.acme })).body.data;
    assert.equal(now.autopay, true);
    assert.equal(now.card.last4, '4242');
  });

  test('charging the card on file is for whoever bills the account', async () => {
    const second = acmeInvoices[1];
    assert.equal((await api(`/billing/invoices/${second}/charge`, { token: tokens.acme, method: 'POST', body: {} })).status, 403);
    assert.equal((await api(`/billing/invoices/${second}/charge`, { token: tokens.r2, method: 'POST', body: {} })).status, 404);
    stub.state.nextCharge.push('decline');
    const refused = await api(`/billing/invoices/${second}/charge`, { token: tokens.r1, method: 'POST', body: {} });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /insufficient funds/);
    const ok = await api(`/billing/invoices/${second}/charge`, { token: tokens.r1, method: 'POST', body: {} });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.data.status, 'paid');
    // An account with no card says so rather than failing somewhere else.
    const none = await api(`/billing/invoices/${otherInvoice}/charge`, { token: tokens.r2, method: 'POST', body: {} });
    assert.equal(none.status, 409);
    assert.match(none.body.error, /no card on file/);
  });

  test('refunding is the platform\'s alone', async () => {
    const second = acmeInvoices[1];
    const payment = (await invoice(second)).payments[0];
    for (const token of [tokens.acme, tokens.r1]) {
      assert.equal((await api(`/billing/payments/${payment.id}/refund`, { token, method: 'POST', body: {} })).status, 403);
    }
    const res = await api(`/billing/payments/${payment.id}/refund`, { token: tokens.super, method: 'POST', body: { amount_cents: 700 } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const after = await invoice(second);
    assert.equal(after.status, 'open');
    assert.deepEqual(after.payments.map((p) => p.amount_cents), [payment.amount_cents, -700]);
    assert.equal((await api(`/billing/payments/${payment.id}/refund`, { token: tokens.super, method: 'POST', body: { amount_cents: payment.amount_cents } })).status, 422);
    // And an invoice with money against it is not deleted.
    assert.equal((await api(`/billing/invoices/${second}`, { token: tokens.r1, method: 'DELETE' })).status, 409);
  });

  test('a notice without the processor\'s signature is refused', async () => {
    const third = acmeInvoices[2];
    const event = stub.event('payment_intent.succeeded', { id: 'pi_forged', amount_received: 999999, metadata: { invoice_id: String(third), tenant_id: '1' } });
    const body = JSON.stringify(event);
    for (const headers of [{}, { 'stripe-signature': 't=1,v1=' + 'a'.repeat(64) }, { 'stripe-signature': stub.sign(event, { secret: 'whsec_wrong' }).header }]) {
      const res = await api('/webhooks/stripe', { method: 'POST', raw: body, headers: { 'content-type': 'application/json', ...headers } });
      assert.equal(res.status, 401);
    }
    assert.equal((await invoice(third)).status, 'open');
  });

  test('a signed notice records a payment the customer never came back from', async () => {
    const third = acmeInvoices[2];
    await api(`/billing/invoices/${third}/checkout`, { token: tokens.acme, method: 'POST', body: {} });
    const session = lastSession();
    stub.completePayment(session.id);
    const { _pi_meta, ...shown } = session;
    const signed = stub.sign(stub.event('checkout.session.completed', shown));
    const send = () => api('/webhooks/stripe', { method: 'POST', raw: signed.body, headers: { 'content-type': 'application/json', 'stripe-signature': signed.header } });
    assert.equal((await send()).status, 200);
    assert.equal((await send()).status, 200);
    const paid = await invoice(third);
    assert.equal(paid.status, 'paid');
    assert.equal(paid.payments.length, 1);
  });

  test('a signed notice the portal has no use for is answered 200 and changes nothing', async () => {
    const signed = stub.sign(stub.event('customer.updated', { id: 'cus_x' }));
    const res = await api('/webhooks/stripe', { method: 'POST', raw: signed.body, headers: { 'content-type': 'application/json', 'stripe-signature': signed.header } });
    assert.equal(res.status, 200);
  });

  test('removing the card forgets it at the processor and ends autopay', async () => {
    const [card] = (await api('/billing/payment-methods', { token: tokens.acme })).body.data;
    assert.equal((await api(`/billing/payment-methods/${card.id}`, { token: tokens.other, method: 'DELETE' })).status, 404);
    assert.equal((await api(`/billing/payment-methods/${card.id}`, { token: tokens.acme, method: 'DELETE' })).status, 200);
    assert.equal(stub.state.detached.length, 1);
    assert.equal((await api('/billing/card-payments', { token: tokens.acme })).body.data.autopay, false);
  });

  test('asking the processor whether it is all set up is the platform\'s alone', async () => {
    for (const token of [tokens.acme, tokens.r1]) {
      assert.equal((await api('/billing/card-payments/check', { token, method: 'POST', body: {} })).status, 403);
    }
    const res = await api('/billing/card-payments/check', { token: tokens.super, method: 'POST', body: {} });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const r = res.body.data;
    assert.deepEqual({ accepted: r.key.accepted, mode: r.key.mode, kind: r.key.kind }, { accepted: true, mode: 'test', kind: 'secret' });
    // No webhook exists at the stand-in for this address, and it says so.
    assert.match(r.problems.join(' '), /has no webhook for https:\/\/portal\.test\/api\/webhooks\/stripe/);
    // A notice was accepted earlier in this file, which is the proof that
    // the signing secret here is the processor's.
    assert.ok(r.last_notice?.received_at);
  });

  test('no response and no log line ever carries the key or the signing secret', async () => {
    const seen = [];
    for (const [path, opts] of [
      ['/billing/card-payments?tenantId=1', { token: tokens.super }],
      ['/billing/card-payments/check', { token: tokens.super, method: 'POST', body: {} }],
      ['/billing/payment-methods?tenantId=1', { token: tokens.super }],
      [`/billing/invoices/${acmeInvoices[0]}`, { token: tokens.super }],
      ['/system/audit', { token: tokens.super }],
      ['/health', {}],
    ]) {
      seen.push(JSON.stringify((await api(path, opts)).body));
    }
    // A refusal from the processor is passed on in its own words: make one.
    stub.state.nextCharge.push('down');
    seen.push(JSON.stringify((await api(`/billing/invoices/${otherInvoice}/checkout`, { token: tokens.other, method: 'POST', body: {} })).body));
    seen.push(proc.output.join('\n'));
    const all = seen.join('\n');
    for (const secret of ['sk_test_stubkey', 'whsec_stubsecret', 'stubkey', 'stubsecret']) {
      assert.ok(!all.includes(secret), `"${secret}" appeared in a response or the log`);
    }
    // The log does say that cards are on, and in which mode.
    assert.match(proc.output.join('\n'), /card payments are on \(stripe, test mode/);
  });

  test('emailing an invoice now is for whoever bills the account', async () => {
    const fourth = acmeInvoices[3];
    assert.equal((await api(`/billing/invoices/${fourth}/send`, { token: tokens.acme, method: 'POST', body: {} })).status, 403);
    const sent = await api(`/billing/invoices/${fourth}/send`, { token: tokens.r1, method: 'POST', body: {} });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
  });
});
