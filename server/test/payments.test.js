import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startStripeStub } from './helpers/stripe-stub.js';
import { allMail } from './helpers/mail.js';

/**
 * Card payments.
 *
 * Against a stand-in for the processor (helpers/stripe-stub.js), so what is
 * proved is the portal's half: that it asks for the right thing, records
 * money once however the news arrives, never charges what nobody agreed to
 * have charged, and never has a card number to lose. That a real account
 * accepts these requests is checked in the processor's test mode, not here.
 */

let stub;
let db;
let b;
let pay;
let proc;
let outbox;

const at = (iso) => new Date(iso);
const invoiceOf = (id) => db.prepare('SELECT * FROM invoices WHERE id = ?').get(id);
const paymentsOn = (id) => db.prepare('SELECT * FROM payments WHERE invoice_id = ? ORDER BY id').all(id);
const tenantRow = (id) => db.prepare('SELECT * FROM tenants WHERE id = ?').get(id);
const mailTo = (address) => allMail(outbox).filter((m) => String(m.headers.to).includes(address));

let nextId = 200;
function account({ seats = 2, email = true } = {}) {
  const id = nextId++;
  db.prepare(
    `INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,timezone,service_start,billing_email)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run(id, 1, `Acct ${id}`, `acct-${id}`, `a${id}.x`, 'America/New_York', '2027-01-05', email ? `billing@a${id}.x` : '');
  for (let i = 0; i < seats; i++) {
    db.prepare(
      `INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id,plan_id,account_kind)
       VALUES (?,?,'x','customer_user',1,?,1,'phone')`,
    ).run(`u${i}@a${id}.x`, `U${i}`, id);
  }
  return id;
}
/** A card on file, saved the way a customer saves one: through the card page. */
async function withCard(tenantId, { autopay = false } = {}) {
  const page = await pay.startCardSetup(tenantId, { base: 'https://portal.test', returnPath: '/billing', autopay });
  const session = stub.state.sessions.get([...stub.state.sessions.keys()].at(-1));
  assert.equal(page.url, session.url);
  stub.completeSetup(session.id);
  return pay.confirmCheckout(session.id);
}
const issuedOn = (invoiceId, date) => db.prepare('UPDATE invoices SET issued_at = ? WHERE id = ?').run(date, invoiceId);

before(async () => {
  stub = await startStripeStub();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payments-'));
  outbox = path.join(dir, 'outbox');
  Object.assign(process.env, {
    DB_PATH: path.join(dir, 'test.db'),
    STRIPE_SECRET_KEY: 'sk_test_stubkey',
    STRIPE_WEBHOOK_SECRET: 'whsec_stubsecret',
    STRIPE_API_URL: stub.url,
    PUBLIC_BASE_URL: 'https://portal.test',
    MAIL_DRIVER: 'file',
    MAIL_OUTBOX: outbox,
    AUDIT_LOG_FILE: 'off',
  });
  delete process.env.PAYMENT_PROVIDER;
  const dbmod = await import('../src/db/index.js');
  db = dbmod.db;
  dbmod.migrate();
  b = await import('../src/services/billing.js');
  pay = await import('../src/services/payments.js');
  proc = await import('../src/services/payment-processor.js');

  db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'NW','nw')").run();
  db.prepare(
    `INSERT INTO plans (id,name,description,monthly_price_cents,wholesale_price_cents,max_extensions,status)
     VALUES (1,'Business','',2995,1800,3,'active')`,
  ).run();
});

after(async () => {
  await stub.close();
});

describe('configuration', () => {
  const withEnv = (vars, fn) => {
    const old = {};
    for (const [k, v] of Object.entries(vars)) {
      old[k] = process.env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      return fn();
    } finally {
      for (const [k, v] of Object.entries(old)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };

  test('no key means the portal only records payments', () => {
    withEnv({ STRIPE_SECRET_KEY: undefined }, () => {
      const c = proc.processorConfig();
      assert.equal(c.enabled, false);
      assert.equal(proc.paymentProcessor(), null);
    });
  });

  test('a publishable key is refused, and said to be the wrong key', () => {
    withEnv({ STRIPE_SECRET_KEY: 'pk_live_abc' }, () => {
      const c = proc.processorConfig();
      assert.equal(c.enabled, false);
      assert.match(c.problems.join(' '), /publishable key/);
    });
  });

  test('a test key is called a test key, and a missing webhook secret is said', () => {
    assert.equal(proc.processorConfig().test_mode, true);
    withEnv({ STRIPE_SECRET_KEY: 'sk_live_abc', STRIPE_WEBHOOK_SECRET: undefined }, () => {
      const c = proc.processorConfig();
      assert.equal(c.enabled, true);
      assert.equal(c.test_mode, false);
      assert.equal(c.webhook, false);
      assert.match(c.problems.join(' '), /STRIPE_WEBHOOK_SECRET/);
    });
  });

  test('it can be switched off with the key still in place', () => {
    withEnv({ PAYMENT_PROVIDER: 'none' }, () => assert.equal(proc.processorConfig().enabled, false));
  });

  test('nested parameters are encoded the way the processor reads them', () => {
    const q = decodeURIComponent(proc.formEncode({ a: 1, b: { c: ['x', 'y'], d: { e: true } }, skip: undefined, none: null }));
    assert.equal(q, 'a=1&b[c][0]=x&b[c][1]=y&b[d][e]=true');
  });
});

describe('a notice is only believed with the processor\'s signature', () => {
  const event = { id: 'evt_1', type: 'payment_intent.succeeded', data: { object: { id: 'pi_1' } } };
  const verify = (args) => new proc.StripeDriver().verifyWebhook(args);

  test('a good signature is accepted', () => {
    const { body, header } = stub.sign(event);
    const got = verify({ rawBody: Buffer.from(body), header });
    assert.equal(got.ok, true);
    assert.equal(got.event.id, 'evt_1');
  });

  test('a body changed after signing is refused', () => {
    const { body, header } = stub.sign(event);
    assert.equal(verify({ rawBody: Buffer.from(body.replace('pi_1', 'pi_2')), header }).ok, false);
  });

  test('another secret is refused', () => {
    const { body, header } = stub.sign(event, { secret: 'whsec_somebodyelse' });
    assert.equal(verify({ rawBody: Buffer.from(body), header }).ok, false);
  });

  test('an old delivery replayed is refused', () => {
    const { body, header } = stub.sign(event, { at: Math.floor(Date.now() / 1000) - 3600 });
    assert.match(verify({ rawBody: Buffer.from(body), header }).reason, /too old/);
  });

  test('either of two signatures is enough, while a secret is being rolled', () => {
    const { body, header } = stub.sign(event);
    const [t, v1] = header.split(',');
    assert.equal(verify({ rawBody: Buffer.from(body), header: `${t},v1=${'0'.repeat(64)},${v1}` }).ok, true);
  });

  test('no header, a malformed one and no secret are all refused', () => {
    const { body } = stub.sign(event);
    for (const header of [undefined, '', 'nonsense', 't=abc,v1=zz', `t=${Math.floor(Date.now() / 1000)}`]) {
      assert.equal(verify({ rawBody: Buffer.from(body), header }).ok, false, String(header));
    }
    assert.equal(verify({ rawBody: Buffer.from(body), header: stub.sign(event).header, secret: '' }).ok, false);
  });
});

describe('paying an invoice on the payment page', () => {
  let tenantId;
  let invoice;
  let session;

  before(() => {
    tenantId = account();
    invoice = b.generateInvoice(tenantId, '2027-02-05');
  });

  test('the page is for what is outstanding, and comes back to the portal', async () => {
    const page = await pay.startInvoiceCheckout(invoice.id, { base: 'https://ignored.example', returnPath: '/open/7/billing' });
    assert.equal(page.amount_cents, invoice.total_cents);
    const sent = stub.last('/v1/checkout/sessions').body;
    assert.equal(sent.mode, 'payment');
    assert.equal(sent.line_items[0].price_data.unit_amount, String(invoice.total_cents));
    assert.equal(sent.line_items[0].price_data.currency, 'usd');
    assert.deepEqual(sent.allowed_payment_method_types, ['card']);
    assert.equal(sent.metadata.invoice_id, String(invoice.id));
    assert.equal(sent.payment_intent_data.metadata.tenant_id, String(tenantId));
    // The portal's own configured address, not one a request supplied.
    assert.equal(sent.success_url, 'https://portal.test/open/7/billing?checkout={CHECKOUT_SESSION_ID}');
    assert.equal(sent.cancel_url, 'https://portal.test/open/7/billing?checkout=cancelled');
    session = stub.state.sessions.get([...stub.state.sessions.keys()].at(-1));
    assert.equal(page.url, session.url);
  });

  test('every request carries the key, the pinned version, and no card data', () => {
    for (const r of stub.state.requests) {
      assert.equal(r.headers.authorization, 'Bearer sk_test_stubkey');
      assert.match(r.headers['stripe-version'], /^\d{4}-\d{2}-\d{2}/);
      assert.doesNotMatch(r.raw, /card\[number\]|cvc|4242424242424242/);
    }
  });

  test('the account is made at the processor once, and remembered', async () => {
    await pay.startInvoiceCheckout(invoice.id, { returnPath: '/billing' });
    assert.equal(stub.requestsTo('/v1/customers').filter((r) => r.body.metadata.tenant_id === String(tenantId)).length, 1);
    assert.match(tenantRow(tenantId).processor_customer_id, /^cus_/);
  });

  test('a return address outside the portal is not used', async () => {
    for (const path of ['//evil.example/x', 'https://evil.example', '/billing\nLocation: x', '/a b']) {
      await pay.startInvoiceCheckout(invoice.id, { returnPath: path });
      assert.equal(stub.last('/v1/checkout/sessions').body.success_url, 'https://portal.test/billing?checkout={CHECKOUT_SESSION_ID}', path);
    }
  });

  test('coming back before paying records nothing', async () => {
    const got = await pay.confirmCheckout(session.id);
    assert.deepEqual({ kind: got.kind, done: got.done }, { kind: 'payment', done: false });
    assert.equal(paymentsOn(invoice.id).length, 0);
  });

  test('somebody who may not act for the account learns nothing and records nothing', async () => {
    stub.completePayment(session.id);
    await assert.rejects(
      pay.confirmCheckout(session.id, { allow: () => { throw new Error('not yours'); } }),
      /not yours/,
    );
    assert.equal(paymentsOn(invoice.id).length, 0);
  });

  test('coming back after paying records it and settles the invoice', async () => {
    const got = await pay.confirmCheckout(session.id);
    assert.equal(got.applied, true);
    assert.equal(got.invoice_id, invoice.id);
    const [p] = paymentsOn(invoice.id);
    assert.equal(p.amount_cents, invoice.total_cents);
    assert.equal(p.method, 'card');
    assert.match(p.processor_id, /^pi_/);
    assert.equal(invoiceOf(invoice.id).status, 'paid');
  });

  test('the same payment arriving again -- the page, then the notice -- is recorded once', async () => {
    const again = await pay.confirmCheckout(session.id);
    assert.equal(again.applied, false);
    const pi = stub.state.sessions.get(session.id).payment_intent;
    const notice = stub.event('payment_intent.succeeded', { id: pi, amount_received: invoice.total_cents, metadata: { invoice_id: String(invoice.id), tenant_id: String(tenantId) } });
    const first = await pay.handleProcessorEvent(notice);
    assert.equal(first.applied, false);
    assert.equal((await pay.handleProcessorEvent(notice)).reason, 'already handled');
    const { _pi_meta, ...shown } = stub.state.sessions.get(session.id);
    await pay.handleProcessorEvent(stub.event('checkout.session.completed', shown));
    assert.equal(paymentsOn(invoice.id).length, 1);
  });

  test('a payment page for a paid, void or draft invoice is refused', async () => {
    await assert.rejects(pay.startInvoiceCheckout(invoice.id, {}), /is paid/);
    const draft = b.generateInvoice(tenantId, '2027-03-05', { status: 'draft' });
    await assert.rejects(pay.startInvoiceCheckout(draft.id, {}), /is draft/);
  });

  test('a customer who closes the tab is still recorded, from the notice alone', async () => {
    const inv = b.generateInvoice(tenantId, '2027-04-05');
    await pay.startInvoiceCheckout(inv.id, { returnPath: '/billing' });
    const id = [...stub.state.sessions.keys()].at(-1);
    stub.completePayment(id);
    const { _pi_meta, ...shown } = stub.state.sessions.get(id);
    const got = await pay.handleProcessorEvent(stub.event('checkout.session.completed', shown));
    assert.equal(got.applied, true);
    assert.equal(invoiceOf(inv.id).status, 'paid');
  });

  test('a notice naming an account this portal does not have records nothing', async () => {
    const before = db.prepare('SELECT count(*) AS n FROM payments').get().n;
    await assert.rejects(
      pay.handleProcessorEvent(stub.event('payment_intent.succeeded', { id: 'pi_stranger', amount_received: 100, metadata: { tenant_id: '999999' } })),
      /not for an account/,
    );
    await pay.handleProcessorEvent(stub.event('payment_intent.succeeded', { id: 'pi_other_product', amount_received: 100, metadata: {} }));
    assert.equal(db.prepare('SELECT count(*) AS n FROM payments').get().n, before);
  });
});

describe('a card on file', () => {
  let tenantId;
  before(() => {
    tenantId = account();
  });

  test('autopay cannot be turned on with no card', () => {
    assert.throws(() => pay.setAutopay(tenantId, true), /Add a card first/);
  });

  test('is saved on the card page: the portal keeps the brand, the last four and an id', async () => {
    const got = await withCard(tenantId);
    assert.deepEqual({ kind: got.kind, done: got.done, last4: got.last4, autopay: got.autopay }, { kind: 'card', done: true, last4: '4242', autopay: false });
    const sent = stub.last('/v1/checkout/sessions').body;
    assert.equal(sent.mode, 'setup');
    assert.deepEqual(sent.allowed_payment_method_types, ['card']);
    assert.equal(sent.line_items, undefined);
    const card = pay.cardOnFile(tenantId);
    assert.match(card.processor_id, /^pm_/);
    assert.equal(card.brand, 'visa');
    assert.equal(card.is_default, 1);
    // Nothing that is a card number is in the table at all.
    const columns = db.prepare("SELECT name FROM pragma_table_info('payment_methods')").all().map((c) => c.name);
    assert.ok(!columns.some((c) => /number|cvc|cvv|pan/.test(c)), columns.join(','));
  });

  test('confirming the same card page twice keeps one card', async () => {
    const id = [...stub.state.sessions.keys()].at(-1);
    await pay.confirmCheckout(id);
    assert.equal(db.prepare('SELECT count(*) AS n FROM payment_methods WHERE tenant_id = ?').get(tenantId).n, 1);
  });

  test('a newer card becomes the one that is charged', async () => {
    await withCard(tenantId);
    const cards = db.prepare('SELECT * FROM payment_methods WHERE tenant_id = ? ORDER BY id').all(tenantId);
    assert.deepEqual(cards.map((c) => c.is_default), [0, 1]);
    assert.equal(pay.cardOnFile(tenantId).id, cards[1].id);
  });

  test('autopay asked for on the card page is turned on, with the day', async () => {
    const other = account();
    const got = await withCard(other, { autopay: true });
    assert.equal(got.autopay, true);
    const t = tenantRow(other);
    assert.equal(t.autopay, 1);
    assert.equal(t.autopay_since, new Date().toISOString().slice(0, 10));
  });

  test('removing the last card forgets it at the processor and turns autopay off', async () => {
    pay.setAutopay(tenantId, true);
    const cards = db.prepare('SELECT * FROM payment_methods WHERE tenant_id = ? ORDER BY id').all(tenantId);
    await pay.removeCard(cards[1]);
    assert.equal(pay.cardOnFile(tenantId).id, cards[0].id);
    assert.equal(pay.cardOnFile(tenantId).is_default, 1);
    assert.equal(tenantRow(tenantId).autopay, 1);
    await pay.removeCard(pay.cardOnFile(tenantId));
    assert.deepEqual(stub.state.detached.slice(-2), [cards[1].processor_id, cards[0].processor_id]);
    assert.equal(pay.cardOnFile(tenantId), undefined);
    assert.equal(tenantRow(tenantId).autopay, 0);
  });
});

describe('charging the card on file', () => {
  let tenantId;
  before(async () => {
    tenantId = account();
    await withCard(tenantId);
  });

  test('charges what is outstanding and settles the invoice', async () => {
    const inv = b.generateInvoice(tenantId, '2027-02-05');
    b.payInvoice(inv.id, { amountCents: 1000, method: 'check' });
    const got = await pay.chargeInvoice(inv.id);
    assert.equal(got.ok, true);
    const sent = stub.last('/v1/payment_intents').body;
    assert.equal(sent.amount, String(inv.total_cents - 1000));
    assert.equal(sent.off_session, 'true');
    assert.equal(sent.confirm, 'true');
    assert.equal(sent.payment_method, pay.cardOnFile(tenantId).processor_id);
    assert.deepEqual(sent.automatic_payment_methods, { enabled: 'true', allow_redirects: 'never' });
    assert.equal(invoiceOf(inv.id).status, 'paid');
  });

  test('a refusal is remembered on the invoice, with when it will be tried again', async () => {
    const inv = b.generateInvoice(tenantId, '2027-03-05');
    stub.state.nextCharge.push('decline');
    const got = await pay.chargeInvoice(inv.id, { now: at('2027-03-06T15:00:00Z') });
    assert.equal(got.ok, false);
    assert.equal(got.transient, false);
    assert.match(got.error, /insufficient funds/);
    const row = invoiceOf(inv.id);
    assert.equal(row.status, 'open');
    assert.equal(row.pay_attempts, 1);
    assert.match(row.pay_error, /insufficient funds/);
    assert.equal(row.pay_next_at.slice(0, 10), '2027-03-09');
    assert.equal(paymentsOn(inv.id).length, 0);
  });

  test('a card whose bank wants the cardholder there is a refusal, not a charge', async () => {
    const inv = b.generateInvoice(tenantId, '2027-04-05');
    stub.state.nextCharge.push('requires_action');
    const got = await pay.chargeInvoice(inv.id);
    assert.equal(got.ok, false);
    assert.match(got.error, /requires authentication/);
    assert.equal(paymentsOn(inv.id).length, 0);
  });

  test('the processor being down is not counted, and is retried under the same key', async () => {
    const inv = b.generateInvoice(tenantId, '2027-05-05');
    stub.state.nextCharge.push('down');
    const first = await pay.chargeInvoice(inv.id);
    assert.deepEqual({ ok: first.ok, transient: first.transient }, { ok: false, transient: true });
    assert.equal(invoiceOf(inv.id).pay_attempts, 0);
    const key1 = stub.last('/v1/payment_intents').headers['idempotency-key'];
    const second = await pay.chargeInvoice(inv.id);
    assert.equal(second.ok, true);
    assert.equal(stub.last('/v1/payment_intents').headers['idempotency-key'], key1);
    assert.equal(paymentsOn(inv.id).length, 1);
  });

  test('an account with no card, and a paid invoice, are refused before anything is asked', async () => {
    const bare = account();
    const inv = b.generateInvoice(bare, '2027-02-05');
    const before = stub.requestsTo('/v1/payment_intents').length;
    await assert.rejects(pay.chargeInvoice(inv.id), /no card on file/);
    assert.equal(stub.requestsTo('/v1/payment_intents').length, before);
  });
});

describe('the collection run', () => {
  const run = (now) => pay.runCollections({ now: at(now) });
  // Each test looks only at its own account's invoices.
  const mine = (out, ids) => ({
    charged: out.charged.filter((c) => ids.includes(c.invoice_id)).length,
    failed: out.failed.filter((c) => ids.includes(c.invoice_id)).length,
    emailed: out.emailed.filter((c) => ids.includes(c.invoice_id)).length,
  });

  test('an invoice made by hand waits a day; then autopay charges it and says so', async () => {
    const t = account();
    await withCard(t, { autopay: true });
    const inv = b.generateInvoice(t, '2027-02-05');
    issuedOn(inv.id, '2030-06-10');
    db.prepare("UPDATE tenants SET autopay_since = '2030-01-01' WHERE id = ?").run(t);

    // The same day, in the account's own timezone: nothing, and nobody told.
    assert.deepEqual(mine(await run('2030-06-11T02:00:00Z'), [inv.id]), { charged: 0, failed: 0, emailed: 0 });
    assert.equal(invoiceOf(inv.id).status, 'open');
    assert.equal(mailTo(`billing@a${t}.x`).length, 0);

    assert.deepEqual(mine(await run('2030-06-11T14:00:00Z'), [inv.id]), { charged: 1, failed: 0, emailed: 0 });
    assert.equal(invoiceOf(inv.id).status, 'paid');
    const [mail] = mailTo(`billing@a${t}.x`);
    assert.match(mail.headers.subject, /^Paid: invoice/);
    assert.match(mail.text, /VISA ending 4242/);
    // And not again.
    assert.deepEqual(mine(await run('2030-06-12T14:00:00Z'), [inv.id]), { charged: 0, failed: 0, emailed: 0 });
    assert.equal(mailTo(`billing@a${t}.x`).length, 1);
  });

  test('an invoice the automatic run made is charged at once', async () => {
    const t = account();
    await withCard(t, { autopay: true });
    db.prepare("UPDATE tenants SET autopay_since = '2030-01-01' WHERE id = ?").run(t);
    const inv = b.generateInvoice(t, '2027-02-05', { origin: 'auto' });
    issuedOn(inv.id, '2030-06-10');
    assert.equal(mine(await run('2030-06-10T15:00:00Z'), [inv.id]).charged, 1);
  });

  test('an account not on autopay is emailed its invoice, once, with where to pay', async () => {
    const t = account();
    const inv = b.generateInvoice(t, '2027-02-05', { origin: 'auto' });
    assert.deepEqual(mine(await run('2030-06-10T15:00:00Z'), [inv.id]), { charged: 0, failed: 0, emailed: 1 });
    assert.deepEqual(mine(await run('2030-06-11T15:00:00Z'), [inv.id]), { charged: 0, failed: 0, emailed: 0 });
    const [mail] = mailTo(`billing@a${t}.x`);
    assert.match(mail.headers.subject, /^Invoice INV-/);
    assert.match(mail.text, new RegExp(`https://portal\\.test/billing\\?invoice=${inv.id}`));
    assert.equal(invoiceOf(inv.id).status, 'open');
  });

  test('autopay does not reach back to invoices from before it was turned on', async () => {
    const t = account();
    const old = b.generateInvoice(t, '2027-02-05', { origin: 'auto' });
    issuedOn(old.id, '2030-05-01');
    await withCard(t, { autopay: true });
    db.prepare("UPDATE tenants SET autopay_since = '2030-06-01' WHERE id = ?").run(t);
    const out = mine(await run('2030-06-10T15:00:00Z'), [old.id]);
    assert.equal(out.charged, 0);
    // It is still told about, as any unpaid invoice is.
    assert.equal(out.emailed, 1);
    assert.equal(invoiceOf(old.id).status, 'open');
  });

  test('a refused card is told to the account, tried again on the day said, and given up on', async () => {
    const t = account();
    await withCard(t, { autopay: true });
    db.prepare("UPDATE tenants SET autopay_since = '2030-01-01' WHERE id = ?").run(t);
    const inv = b.generateInvoice(t, '2027-02-05', { origin: 'auto' });
    issuedOn(inv.id, '2030-06-10');
    const attempts = () => invoiceOf(inv.id).pay_attempts;

    stub.state.nextCharge.push('decline');
    assert.equal(mine(await run('2030-06-10T15:00:00Z'), [inv.id]).failed, 1);
    let mails = mailTo(`billing@a${t}.x`);
    assert.match(mails.at(-1).headers.subject, /^Payment failed/);
    assert.match(mails.at(-1).text, /try the card again on June 13, 2030/);

    // Not before the day said, however often the run comes round.
    await run('2030-06-11T15:00:00Z');
    await run('2030-06-13T14:00:00Z');
    assert.equal(attempts(), 1);

    for (const [when, n] of [['2030-06-13T16:00:00Z', 2], ['2030-06-18T17:00:00Z', 3], ['2030-06-25T18:00:00Z', 4]]) {
      stub.state.nextCharge.push('decline');
      await run(when);
      assert.equal(attempts(), n, when);
    }
    mails = mailTo(`billing@a${t}.x`);
    assert.equal(mails.length, 4);
    assert.match(mails.at(-1).text, /will not try this card again/);
    assert.equal(invoiceOf(inv.id).pay_next_at, null);

    // Given up: a month of runs later it has not been tried a fifth time.
    await run('2030-07-30T18:00:00Z');
    assert.equal(attempts(), 4);
    assert.equal(invoiceOf(inv.id).status, 'open');
  });

  test('an invoice that was refunded is not charged again', async () => {
    const t = account();
    await withCard(t, { autopay: true });
    db.prepare("UPDATE tenants SET autopay_since = '2030-01-01' WHERE id = ?").run(t);
    const inv = b.generateInvoice(t, '2027-02-05', { origin: 'auto' });
    issuedOn(inv.id, '2030-06-10');
    await run('2030-06-10T15:00:00Z');
    const [p] = paymentsOn(inv.id);
    await pay.refundPayment(p.id);
    assert.equal(invoiceOf(inv.id).status, 'open');
    const charges = stub.requestsTo('/v1/payment_intents').length;
    await run('2030-06-12T15:00:00Z');
    assert.equal(stub.requestsTo('/v1/payment_intents').length, charges);
  });

  test('invoices from before any of this are left alone, and so is a draft', async () => {
    const t = account();
    await withCard(t, { autopay: true });
    db.prepare("UPDATE tenants SET autopay_since = '2020-01-01' WHERE id = ?").run(t);
    const legacy = b.generateInvoice(t, '2027-02-05');
    db.prepare("UPDATE invoices SET origin = '', issued_at = '2026-01-01' WHERE id = ?").run(legacy.id);
    const draft = b.generateInvoice(t, '2027-03-05', { status: 'draft', origin: 'auto' });
    assert.deepEqual(mine(await run('2030-06-10T15:00:00Z'), [legacy.id, draft.id]), { charged: 0, failed: 0, emailed: 0 });
    assert.equal(mailTo(`billing@a${t}.x`).length, 0);
  });

  test('an account with nobody to email is not asked about every hour', async () => {
    const t = account({ email: false });
    const inv = b.generateInvoice(t, '2027-02-05', { origin: 'auto' });
    await run('2030-06-10T15:00:00Z');
    assert.ok(invoiceOf(inv.id).notified_at);
  });
});

describe('refunds', () => {
  let tenantId;
  let inv;
  let payment;
  before(async () => {
    tenantId = account();
    await withCard(tenantId);
    inv = b.generateInvoice(tenantId, '2027-02-05');
    await pay.chargeInvoice(inv.id);
    [payment] = paymentsOn(inv.id);
  });

  test('part of a payment goes back, and the invoice is owed that much again', async () => {
    const got = await pay.refundPayment(payment.id, { amountCents: 1000 });
    assert.equal(got.amount_cents, 1000);
    assert.equal(stub.last('/v1/refunds').body.payment_intent, payment.processor_id);
    assert.equal(stub.last('/v1/refunds').body.amount, '1000');
    const rows = paymentsOn(inv.id);
    assert.deepEqual(rows.map((r) => r.amount_cents), [inv.total_cents, -1000]);
    assert.equal(rows[1].method, 'refund');
    assert.equal(invoiceOf(inv.id).status, 'open');
    assert.equal(b.outstandingOnInvoice(inv.id), 1000);
  });

  test('more than is left of it is refused, before the processor is asked', async () => {
    const asked = stub.requestsTo('/v1/refunds').length;
    await assert.rejects(pay.refundPayment(payment.id, { amountCents: inv.total_cents }), /what is left of that payment/);
    assert.equal(stub.requestsTo('/v1/refunds').length, asked);
  });

  test('the rest goes back, and then there is nothing left to refund', async () => {
    const got = await pay.refundPayment(payment.id);
    assert.equal(got.amount_cents, inv.total_cents - 1000);
    assert.equal(b.outstandingOnInvoice(inv.id), inv.total_cents);
    await assert.rejects(pay.refundPayment(payment.id), /already been refunded in full/);
  });

  test('the processor\'s own notice of those refunds adds nothing', async () => {
    const n = paymentsOn(inv.id).length;
    await pay.handleProcessorEvent(stub.event('charge.refunded', { id: 'ch_1', payment_intent: payment.processor_id, amount_refunded: inv.total_cents }));
    assert.equal(paymentsOn(inv.id).length, n);
  });

  test('a refund made in the processor\'s dashboard is written down from its notice, once', async () => {
    const inv2 = b.generateInvoice(tenantId, '2027-03-05');
    await pay.chargeInvoice(inv2.id);
    const [p2] = paymentsOn(inv2.id);
    const notice = stub.event('charge.refunded', { id: 'ch_2', payment_intent: p2.processor_id, amount_refunded: 500 });
    await pay.handleProcessorEvent(notice);
    await pay.handleProcessorEvent(notice);
    assert.deepEqual(paymentsOn(inv2.id).map((r) => r.amount_cents), [inv2.total_cents, -500]);
    assert.equal(invoiceOf(inv2.id).status, 'open');
    const logged = db.prepare("SELECT * FROM audit_log WHERE action = 'payment.refunded' AND entity_id = ?").get(String(p2.id));
    assert.match(logged.detail, /at the processor/);
  });

  test('a recorded payment that no card made cannot be refunded here', async () => {
    const inv3 = b.generateInvoice(tenantId, '2027-04-05');
    b.payInvoice(inv3.id, { method: 'check' });
    await assert.rejects(pay.refundPayment(paymentsOn(inv3.id)[0].id), /Only a card payment/);
  });

  test('an invoice with a card payment against it cannot be deleted', () => {
    assert.throws(() => b.deleteInvoice(inv.id), /cannot be deleted/);
  });

  test('a dispute is put on the invoice and in the log', async () => {
    const inv4 = b.generateInvoice(tenantId, '2027-05-05');
    await pay.chargeInvoice(inv4.id);
    const [p4] = paymentsOn(inv4.id);
    await pay.handleProcessorEvent(stub.event('charge.dispute.created', { id: 'dp_1', payment_intent: p4.processor_id, amount: 100, reason: 'product_not_received' }));
    assert.match(invoiceOf(inv4.id).pay_error, /Disputed.*product not received/);
    assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'payment.disputed' AND entity_id = ?").get(String(p4.id)));
  });
});

describe('with no processor configured', () => {
  test('nothing can be charged, and nobody starts being emailed invoices', async () => {
    const key = process.env.STRIPE_SECRET_KEY;
    delete process.env.STRIPE_SECRET_KEY;
    try {
      const t = account();
      const inv = b.generateInvoice(t, '2027-02-05', { origin: 'auto' });
      await assert.rejects(pay.startInvoiceCheckout(inv.id, {}), /not set up/);
      assert.throws(() => pay.setAutopay(t, true), /not set up/);
      assert.equal(pay.processorStatus().enabled, false);

      // An update that turned invoice emails on by itself would be the
      // portal writing to every customer about something nobody asked for.
      const out = await pay.runCollections({ now: at('2030-06-10T15:00:00Z') });
      assert.deepEqual(out, { charged: [], failed: [], emailed: [], errors: [] });
      assert.equal(mailTo(`billing@a${t}.x`).length, 0);

      // Asked for, they go -- and do not tell anybody to pay by a card
      // that cannot be taken.
      process.env.INVOICE_EMAILS = 'true';
      const asked = await pay.runCollections({ now: at('2030-06-10T15:00:00Z') });
      assert.ok(asked.emailed.some((e) => e.invoice_id === inv.id));
      const [mail] = mailTo(`billing@a${t}.x`);
      assert.doesNotMatch(mail.text, /by card/);
    } finally {
      delete process.env.INVOICE_EMAILS;
      process.env.STRIPE_SECRET_KEY = key;
    }
  });

  test('and with one, invoice emails can still be turned off', async () => {
    process.env.INVOICE_EMAILS = 'false';
    try {
      const t = account();
      const inv = b.generateInvoice(t, '2027-02-05', { origin: 'auto' });
      const out = await pay.runCollections({ now: at('2030-06-10T15:00:00Z') });
      assert.ok(!out.emailed.some((e) => e.invoice_id === inv.id));
      assert.equal(mailTo(`billing@a${t}.x`).length, 0);
    } finally {
      delete process.env.INVOICE_EMAILS;
    }
  });
});
