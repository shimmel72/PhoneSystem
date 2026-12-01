import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startFakeProcessor } from './helpers/fake-processor.js';
import { allMail } from './helpers/mail.js';

/**
 * Card payments.
 *
 * No processor is built into the portal, so these run against one that does
 * not exist (helpers/fake-processor.js), registered the way a real driver
 * would be. What is proved is the portal's half: that it asks for the right
 * thing, records money once however the news arrives, never charges what
 * nobody agreed to have charged, and never has a card number to lose. A
 * real driver's own calls are that driver's to test.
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
  const session = stub.lastSession();
  assert.equal(page.url, session.url);
  stub.completeSetup(session.id);
  return pay.confirmCheckout(session.id);
}
const issuedOn = (invoiceId, date) => db.prepare('UPDATE invoices SET issued_at = ? WHERE id = ?').run(date, invoiceId);

before(async () => {
  stub = await startFakeProcessor();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payments-'));
  outbox = path.join(dir, 'outbox');
  Object.assign(process.env, {
    DB_PATH: path.join(dir, 'test.db'),
    FAKE_PROCESSOR_URL: stub.url,
    FAKE_PROCESSOR_SECRET: 'fake-signing-secret',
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
  await import('./helpers/register-fake-processor.js');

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

  test('nothing is built in: with no processor registered there is nothing to turn on', () => {
    // What the portal is as installed. Asked of a fresh copy of the module,
    // since this process has registered the fake one.
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const p = await import('./src/services/payment-processor.js');
         const none = p.processorConfig({});
         const named = p.processorConfig({ PAYMENT_PROVIDER: 'stripe', STRIPE_SECRET_KEY: 'sk_live_whatever' });
         const keyOnly = p.processorConfig({ STRIPE_SECRET_KEY: 'sk_live_whatever' });
         console.log(JSON.stringify({ names: p.processorNames(), none, named, keyOnly, driver: p.paymentProcessor() }));`,
      ],
      { cwd: path.join(import.meta.dirname, '..'), env: { PATH: process.env.PATH } },
    ).toString();
    const got = JSON.parse(out.trim().split('\n').at(-1));
    assert.deepEqual(got.names, []);
    assert.deepEqual(got.none, { provider: 'none', enabled: false, test_mode: false, webhook: false, problems: [] });
    assert.equal(got.driver, null);
    // A setting left over from a processor that is gone is said, not obeyed.
    assert.equal(got.named.enabled, false);
    assert.match(got.named.problems.join(' '), /no card processor built in/);
    // And a key for one, on its own, turns nothing on.
    assert.deepEqual(got.keyOnly, got.none);
  });

  test('without its credentials a registered processor is off, and the portal only records payments', () => {
    withEnv({ FAKE_PROCESSOR_URL: undefined }, () => {
      const c = proc.processorConfig();
      assert.equal(c.enabled, false);
      assert.deepEqual(c.problems, []);
      assert.equal(proc.paymentProcessor(), null);
    });
  });

  test('named and missing its credentials, it says so', () => {
    withEnv({ PAYMENT_PROVIDER: 'fake', FAKE_PROCESSOR_URL: undefined }, () => {
      const c = proc.processorConfig();
      assert.equal(c.enabled, false);
      assert.match(c.problems.join(' '), /credentials are not set/);
    });
  });

  test('credentials the driver cannot use keep it off, with the reason', () => {
    withEnv({ FAKE_PROCESSOR_URL: 'https://somewhere.example' }, () => {
      const c = proc.processorConfig();
      assert.equal(c.enabled, false);
      assert.match(c.problems.join(' '), /not the address of a fake processor/);
    });
  });

  test('test mode is called test mode, and a missing signing secret is said without turning it off', () => {
    assert.deepEqual(
      { provider: proc.processorConfig().provider, test: proc.processorConfig().test_mode, webhook: proc.processorConfig().webhook },
      { provider: 'fake', test: true, webhook: true },
    );
    withEnv({ FAKE_PROCESSOR_MODE: 'live', FAKE_PROCESSOR_SECRET: undefined }, () => {
      const c = proc.processorConfig();
      assert.equal(c.enabled, true);
      assert.equal(c.test_mode, false);
      assert.equal(c.webhook, false);
      assert.match(c.problems.join(' '), /FAKE_PROCESSOR_SECRET/);
    });
  });

  test('a processor the portal does not know is refused by name', () => {
    withEnv({ PAYMENT_PROVIDER: 'squarepay' }, () => {
      const c = proc.processorConfig();
      assert.equal(c.enabled, false);
      assert.match(c.problems.join(' '), /"squarepay", which is not a card processor this portal knows\. It knows: fake/);
    });
  });

  test('it can be switched off with the credentials still in place', () => {
    withEnv({ PAYMENT_PROVIDER: 'none' }, () => assert.equal(proc.processorConfig().enabled, false));
  });

  test('a driver is registered under a plain name, with both halves', () => {
    assert.throws(() => proc.registerProcessor('Not A Name!', { configure() {}, create() {} }), /not a name/);
    assert.throws(() => proc.registerProcessor('half', { configure() {} }), /needs configure\(\) and create\(\)/);
  });

  test('the portal\'s own address has to be one a processor can send people back to', () => {
    assert.equal(proc.baseAddress({ PUBLIC_BASE_URL: 'https://portal.example/' }).ok, true);
    assert.equal(proc.baseAddress({ PUBLIC_BASE_URL: 'http://localhost:4000' }).ok, true);
    for (const bad of ['', 'not an address', 'http://portal.example', 'https://portal.example/app']) {
      assert.equal(proc.baseAddress({ PUBLIC_BASE_URL: bad }).ok, false, bad);
    }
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
    const sent = stub.last('createPaymentCheckout');
    assert.equal(sent.amountCents, invoice.total_cents);
    assert.equal(sent.invoiceId, invoice.id);
    assert.equal(sent.tenantId, tenantId);
    assert.equal(sent.description, `Invoice ${invoice.number}`);
    assert.equal(sent.receiptEmail, `billing@a${tenantId}.x`);
    // The portal's own configured address, not one a request supplied, with
    // the place for the driver to put the page's id.
    assert.equal(sent.successUrl, `https://portal.test/open/7/billing?checkout=${proc.CHECKOUT_PLACEHOLDER}`);
    assert.equal(sent.cancelUrl, 'https://portal.test/open/7/billing?checkout=cancelled');
    session = stub.lastSession();
    assert.equal(page.url, session.url);
  });

  test('nothing the portal hands a driver is a card number', () => {
    // It has none to hand over: the page is the processor's.
    for (const call of stub.state.calls) {
      assert.doesNotMatch(JSON.stringify(call.args), /cvc|cvv|\b\d{13,19}\b/);
    }
  });

  test('the account is made at the processor once, and remembered', async () => {
    await pay.startInvoiceCheckout(invoice.id, { returnPath: '/billing' });
    // Asked each time, and given the id it already has: only the first
    // makes one.
    const asked = stub.calls('ensureCustomer').filter((c) => c.tenantId === tenantId);
    assert.equal(asked.filter((c) => !c.existingId).length, 1);
    assert.equal([...stub.state.customers.values()].filter((c) => c.tenantId === tenantId).length, 1);
    assert.match(tenantRow(tenantId).processor_customer_id, /^cust_/);
    assert.equal(tenantRow(tenantId).processor_customer_of, 'fake');
  });

  test('a return address outside the portal is not used', async () => {
    for (const path of ['//evil.example/x', 'https://evil.example', '/billing\nLocation: x', '/a b']) {
      await pay.startInvoiceCheckout(invoice.id, { returnPath: path });
      assert.equal(stub.last('createPaymentCheckout').successUrl, `https://portal.test/billing?checkout=${proc.CHECKOUT_PLACEHOLDER}`, path);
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
    assert.match(p.processor_id, /^pay_/);
    assert.equal(p.processor, 'fake');
    assert.equal(invoiceOf(invoice.id).status, 'paid');
  });

  test('the same payment arriving again -- the page, then the notice -- is recorded once', async () => {
    const again = await pay.confirmCheckout(session.id);
    assert.equal(again.applied, false);
    const paymentId = stub.state.sessions.get(session.id).paymentId;
    const notice = stub.event('payment_succeeded', { paymentId, amountCents: invoice.total_cents, invoiceId: invoice.id, tenantId });
    const first = await pay.handleProcessorEvent(notice);
    assert.equal(first.applied, false);
    assert.equal((await pay.handleProcessorEvent(notice)).reason, 'already handled');
    await pay.handleProcessorEvent(stub.event('checkout', { checkout: { id: session.id } }));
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
    const id = stub.lastSession().id;
    stub.completePayment(id);
    // The notice says which page; what happened on it is read back from the
    // processor, so a notice cannot make a payment up.
    const got = await pay.handleProcessorEvent(stub.event('checkout', { checkout: { id, paid: true, amountCents: 1 } }));
    assert.equal(paymentsOn(inv.id)[0].amount_cents, inv.total_cents);
    assert.equal(got.applied, true);
    assert.equal(invoiceOf(inv.id).status, 'paid');
  });

  test('a notice naming an account this portal does not have records nothing', async () => {
    const before = db.prepare('SELECT count(*) AS n FROM payments').get().n;
    await assert.rejects(
      pay.handleProcessorEvent(stub.event('payment_succeeded', { paymentId: 'pay_stranger', amountCents: 100, tenantId: 999999 })),
      /not for an account/,
    );
    await pay.handleProcessorEvent(stub.event('payment_succeeded', { paymentId: 'pay_other_product', amountCents: 100 }));
    // One the driver does not recognise is not acted on at all.
    assert.equal((await pay.handleProcessorEvent(stub.event('customer.updated', { paymentId: 'pay_x' }))).handled, false);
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
    const sent = stub.last('createSetupCheckout');
    assert.equal(sent.tenantId, tenantId);
    assert.equal(sent.autopay, false);
    // A page that saves a card asks for no money.
    assert.equal(sent.amountCents, undefined);
    const card = pay.cardOnFile(tenantId);
    assert.match(card.processor_id, /^card_for_/);
    assert.equal(card.processor, 'fake');
    assert.equal(card.brand, 'visa');
    assert.equal(card.is_default, 1);
    // Nothing that is a card number is in the table at all.
    const columns = db.prepare("SELECT name FROM pragma_table_info('payment_methods')").all().map((c) => c.name);
    assert.ok(!columns.some((c) => /number|cvc|cvv|pan/.test(c)), columns.join(','));
  });

  test('confirming the same card page twice keeps one card', async () => {
    await pay.confirmCheckout(stub.lastSession().id);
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
    const sent = stub.last('charge');
    assert.equal(sent.amountCents, inv.total_cents - 1000);
    assert.equal(sent.paymentMethodId, pay.cardOnFile(tenantId).processor_id);
    assert.equal(sent.customerId, tenantRow(tenantId).processor_customer_id);
    assert.equal(sent.invoiceId, inv.id);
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
    stub.state.nextCharge.push('needs_cardholder');
    const got = await pay.chargeInvoice(inv.id);
    assert.equal(got.ok, false);
    assert.match(got.error, /cardholder to confirm/);
    assert.equal(paymentsOn(inv.id).length, 0);
  });

  test('the processor being down is not counted, and is retried under the same key', async () => {
    const inv = b.generateInvoice(tenantId, '2027-05-05');
    stub.state.nextCharge.push('down');
    const first = await pay.chargeInvoice(inv.id);
    assert.deepEqual({ ok: first.ok, transient: first.transient }, { ok: false, transient: true });
    assert.equal(invoiceOf(inv.id).pay_attempts, 0);
    const key1 = stub.last('charge').idempotencyKey;
    assert.ok(key1);
    const second = await pay.chargeInvoice(inv.id);
    assert.equal(second.ok, true);
    assert.equal(stub.last('charge').idempotencyKey, key1);
    assert.equal(paymentsOn(inv.id).length, 1);
  });

  test('an account with no card, and a paid invoice, are refused before anything is asked', async () => {
    const bare = account();
    const inv = b.generateInvoice(bare, '2027-02-05');
    const before = stub.calls('charge').length;
    await assert.rejects(pay.chargeInvoice(inv.id), /no card on file/);
    assert.equal(stub.calls('charge').length, before);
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
    const charges = stub.calls('charge').length;
    await run('2030-06-12T15:00:00Z');
    assert.equal(stub.calls('charge').length, charges);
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
    assert.equal(stub.last('refund').paymentId, payment.processor_id);
    assert.equal(stub.last('refund').amountCents, 1000);
    const rows = paymentsOn(inv.id);
    assert.deepEqual(rows.map((r) => r.amount_cents), [inv.total_cents, -1000]);
    assert.equal(rows[1].method, 'refund');
    assert.equal(invoiceOf(inv.id).status, 'open');
    assert.equal(b.outstandingOnInvoice(inv.id), 1000);
  });

  test('more than is left of it is refused, before the processor is asked', async () => {
    const asked = stub.calls('refund').length;
    await assert.rejects(pay.refundPayment(payment.id, { amountCents: inv.total_cents }), /what is left of that payment/);
    assert.equal(stub.calls('refund').length, asked);
  });

  test('the rest goes back, and then there is nothing left to refund', async () => {
    const got = await pay.refundPayment(payment.id);
    assert.equal(got.amount_cents, inv.total_cents - 1000);
    assert.equal(b.outstandingOnInvoice(inv.id), inv.total_cents);
    await assert.rejects(pay.refundPayment(payment.id), /already been refunded in full/);
  });

  test('the processor\'s own notice of those refunds adds nothing', async () => {
    const n = paymentsOn(inv.id).length;
    await pay.handleProcessorEvent(stub.event('refunded', { paymentId: payment.processor_id, refundedCents: inv.total_cents }));
    assert.equal(paymentsOn(inv.id).length, n);
  });

  test('a refund made in the processor\'s dashboard is written down from its notice, once', async () => {
    const inv2 = b.generateInvoice(tenantId, '2027-03-05');
    await pay.chargeInvoice(inv2.id);
    const [p2] = paymentsOn(inv2.id);
    const notice = stub.event('refunded', { paymentId: p2.processor_id, refundedCents: 500 });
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
    await pay.handleProcessorEvent(stub.event('dispute', { paymentId: p4.processor_id, amountCents: 100, reason: 'product_not_received' }));
    assert.match(invoiceOf(inv4.id).pay_error, /Disputed.*product not received/);
    assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'payment.disputed' AND entity_id = ?").get(String(p4.id)));
  });
});

describe('what a processor the portal no longer uses left behind', () => {
  // A saved card, a customer record and a payment are each only good at the
  // company that issued them. When the processor changes they are kept, as
  // the record of what happened, and never handed to the new one.
  let tenantId;
  let inv;
  let oldCard;
  let oldPayment;
  before(() => {
    tenantId = account();
    db.prepare(
      `INSERT INTO payment_methods (tenant_id, brand, last4, exp_month, exp_year, is_default, processor_id, processor)
       VALUES (?,'visa','1111',1,2031,1,'pm_old','stripe')`,
    ).run(tenantId);
    db.prepare("UPDATE tenants SET processor_customer_id = 'cus_old', processor_customer_of = 'stripe' WHERE id = ?").run(tenantId);
    inv = b.generateInvoice(tenantId, '2027-02-05');
    db.prepare(
      `INSERT INTO payments (tenant_id, invoice_id, amount_cents, method, reference, processor_id, processor)
       VALUES (?,?,?,'card','visa ****1111','pi_old','stripe')`,
    ).run(tenantId, inv.id, 1000);
    oldCard = db.prepare("SELECT * FROM payment_methods WHERE processor_id = 'pm_old'").get();
    oldPayment = db.prepare("SELECT * FROM payments WHERE processor_id = 'pi_old'").get();
  });

  test('its saved card is not a card on file, so it is never charged', async () => {
    assert.equal(pay.cardOnFile(tenantId), undefined);
    assert.throws(() => pay.setAutopay(tenantId, true), /Add a card first/);
    const charges = stub.calls('charge').length;
    await assert.rejects(pay.chargeInvoice(inv.id), /no card on file/);
    // Nor by the collection run, however the account's autopay flag reads.
    db.prepare("UPDATE tenants SET autopay = 1, autopay_since = '2020-01-01' WHERE id = ?").run(tenantId);
    db.prepare("UPDATE invoices SET origin = 'auto' WHERE id = ?").run(inv.id);
    const out = await pay.runCollections({ now: at('2027-02-10T15:00:00Z') });
    assert.ok(!out.charged.some((c) => c.invoice_id === inv.id));
    assert.equal(stub.calls('charge').length, charges);
    db.prepare('UPDATE tenants SET autopay = 0 WHERE id = ?').run(tenantId);
  });

  test('its payment stays on the invoice, and is refunded where it was taken', async () => {
    assert.equal(b.outstandingOnInvoice(inv.id), inv.total_cents - 1000);
    const asked = stub.calls('refund').length;
    await assert.rejects(pay.refundPayment(oldPayment.id), /taken through stripe, which this portal is no longer connected to/);
    assert.equal(stub.calls('refund').length, asked);
    assert.equal(paymentsOn(inv.id).length, 1);
  });

  test('and says the same with no processor connected at all', async () => {
    const url = process.env.FAKE_PROCESSOR_URL;
    delete process.env.FAKE_PROCESSOR_URL;
    try {
      await assert.rejects(pay.refundPayment(oldPayment.id), /taken through stripe/);
      // One of the connected processor's own, with nothing connected, is
      // simply "not set up".
      db.prepare("UPDATE payments SET processor = '' WHERE id = ?").run(oldPayment.id);
      await assert.rejects(pay.refundPayment(oldPayment.id), /not set up/);
    } finally {
      db.prepare("UPDATE payments SET processor = 'stripe' WHERE id = ?").run(oldPayment.id);
      process.env.FAKE_PROCESSOR_URL = url;
    }
  });

  test('its record of the account is not handed to the new processor', async () => {
    await pay.startCardSetup(tenantId, { returnPath: '/billing' });
    const asked = stub.calls('ensureCustomer').filter((c) => c.tenantId === tenantId).at(-1);
    assert.equal(asked.existingId, '');
    const row = tenantRow(tenantId);
    assert.match(row.processor_customer_id, /^cust_/);
    assert.equal(row.processor_customer_of, 'fake');
  });

  test('forgetting its card asks nobody, and a new card is the one on file', async () => {
    stub.completeSetup(stub.lastSession().id);
    await pay.confirmCheckout(stub.lastSession().id);
    assert.equal(pay.cardOnFile(tenantId).processor, 'fake');
    const detached = stub.state.detached.length;
    await pay.removeCard(oldCard);
    assert.equal(stub.state.detached.length, detached);
    assert.equal(db.prepare('SELECT count(*) AS n FROM payment_methods WHERE tenant_id = ?').get(tenantId).n, 1);
  });

  test('a database from when there was one processor is labelled as its, once, and autopay goes off', () => {
    // The upgrade: the columns that say whose a card is do not exist yet.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payments-upgrade-'));
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,processor_customer_id,autopay,autopay_since)
                     VALUES (1,1,'Had a card','a','a.x','cus_1',1,'2027-01-01'), (2,1,'Never did','b','b.x','',0,NULL)\`).run();
         db.prepare(\`INSERT INTO payment_methods (tenant_id,brand,last4,exp_month,exp_year,is_default,processor_id)
                     VALUES (1,'visa','4242',1,2031,1,'pm_1'), (2,'visa','0000',1,2031,1,'')\`).run();
         db.prepare(\`INSERT INTO payments (tenant_id,amount_cents,method,processor_id)
                     VALUES (1,5000,'card','pi_1'), (2,700,'check',NULL)\`).run();
         db.exec('ALTER TABLE payment_methods DROP COLUMN processor; ALTER TABLE payments DROP COLUMN processor; ALTER TABLE tenants DROP COLUMN processor_customer_of');
         migrate();
         const read = () => ({
           cards: db.prepare('SELECT processor FROM payment_methods ORDER BY id').all().map((r) => r.processor),
           payments: db.prepare('SELECT processor FROM payments ORDER BY id').all().map((r) => r.processor),
           tenants: db.prepare('SELECT processor_customer_of AS of, autopay, autopay_since FROM tenants ORDER BY id').all(),
         });
         const first = read();
         // Later: another processor, a card saved with it, autopay agreed to again.
         db.prepare("UPDATE tenants SET autopay = 1 WHERE id = 1").run();
         db.prepare(\`INSERT INTO payment_methods (tenant_id,brand,last4,exp_month,exp_year,is_default,processor_id,processor)
                     VALUES (1,'visa','9999',1,2032,1,'card_new','other')\`).run();
         migrate();
         console.log(JSON.stringify({ first, second: read() }));`,
      ],
      { cwd: path.join(import.meta.dirname, '..'), env: { PATH: process.env.PATH, DB_PATH: path.join(dir, 'old.db'), AUDIT_LOG_FILE: 'off' } },
    ).toString();
    const { first, second } = JSON.parse(out.trim().split('\n').at(-1));
    // What a processor held is its; what was only ever noted by hand is nobody's.
    assert.deepEqual(first.cards, ['stripe', '']);
    assert.deepEqual(first.payments, ['stripe', '']);
    assert.deepEqual(first.tenants, [
      { of: 'stripe', autopay: 0, autopay_since: '2027-01-01' },
      { of: '', autopay: 0, autopay_since: null },
    ]);
    // And it is not done again: consent given afterwards is left alone.
    assert.equal(second.tenants[0].autopay, 1);
    assert.deepEqual(second.cards, ['stripe', '', 'other']);
  });
});

describe('with no processor configured', () => {
  test('nothing can be charged, and nobody starts being emailed invoices', async () => {
    const key = process.env.FAKE_PROCESSOR_URL;
    delete process.env.FAKE_PROCESSOR_URL;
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
      process.env.FAKE_PROCESSOR_URL = key;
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
