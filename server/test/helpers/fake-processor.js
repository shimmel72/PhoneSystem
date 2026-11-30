import http from 'node:http';
import crypto from 'node:crypto';

/**
 * A card processor that does not exist, for tests.
 *
 * The portal ships with no processor built in, and the part of it that
 * takes cards (services/payments.js) is written against a driver's plain
 * objects rather than any one company's API. This is a driver for a
 * company that is not one: it keeps payment pages, cards, charges and
 * refunds in memory, so what is proved is the portal's half -- that it asks
 * for the right thing, records money once however the news arrives, and
 * never charges what nobody agreed to have charged.
 *
 * Two halves, because the API tests run the portal in a process of its own:
 *
 *   startFakeProcessor()  the "company": a small HTTP server in the test's
 *                         process, holding the state a test looks at and
 *                         can steer (how the next charge goes, a customer
 *                         finishing a page).
 *   fakeProcessor         the driver definition the portal registers
 *                         (register-fake-processor.js), which reaches that
 *                         server by its address in FAKE_PROCESSOR_URL.
 *
 * A real driver is a different file with a real company's calls in it; the
 * shape it has to have is described in services/payment-processor.js.
 */

const SIGNATURE_HEADER = 'x-fake-signature';
const sign = (secret, body) => crypto.createHmac('sha256', secret).update(body).digest('hex');
const EVENTS = new Set(['checkout', 'payment_succeeded', 'payment_failed', 'refunded', 'dispute']);

export async function startFakeProcessor() {
  const state = {
    calls: [],
    customers: new Map(),
    sessions: new Map(),
    payments: new Map(),
    refunds: [],
    detached: [],
    idempotent: new Map(),
    // What the next charge does: 'succeed', 'decline', 'needs_cardholder',
    // or 'down' (the company cannot be reached).
    nextCharge: [],
    n: 0,
  };
  const id = (prefix) => `${prefix}_fake${String(++state.n).padStart(4, '0')}`;
  const refusal = (message, extra = {}) => ({ error: { message, ...extra } });

  const methods = {
    ensureCustomer({ existingId, name, email, tenantId }) {
      if (existingId) return existingId;
      const made = id('cust');
      state.customers.set(made, { id: made, name, email, tenantId });
      return made;
    },
    createPaymentCheckout(args) {
      const sid = id('page');
      const session = {
        id: sid,
        mode: 'payment',
        complete: false,
        paid: false,
        amountCents: args.amountCents,
        paymentId: '',
        setupId: '',
        paymentMethodId: '',
        customerId: args.customerId,
        metadata: { invoice_id: String(args.invoiceId), tenant_id: String(args.tenantId), purpose: 'invoice' },
        url: `https://pay.fake.example/${sid}`,
      };
      state.sessions.set(sid, session);
      return { id: sid, url: session.url };
    },
    createSetupCheckout(args) {
      const sid = id('page');
      const session = {
        id: sid,
        mode: 'setup',
        complete: false,
        paid: false,
        amountCents: 0,
        paymentId: '',
        setupId: '',
        paymentMethodId: '',
        customerId: args.customerId,
        metadata: { tenant_id: String(args.tenantId), purpose: 'card', autopay: args.autopay ? '1' : '0' },
        url: `https://pay.fake.example/${sid}`,
      };
      state.sessions.set(sid, session);
      return { id: sid, url: session.url };
    },
    getCheckout(sid) {
      const session = state.sessions.get(sid);
      if (!session) return refusal('No such payment page', { status: 404, missing: true });
      const { url, ...shown } = session;
      return shown;
    },
    getSetupPaymentMethod(setupId) {
      return `card_for_${setupId}`;
    },
    getCard(paymentMethodId) {
      return { id: paymentMethodId, brand: 'visa', last4: '4242', exp_month: 4, exp_year: 2031, holder: 'Dana Whitfield' };
    },
    charge(args) {
      const key = args.idempotencyKey;
      // The same key, the same answer -- which is a processor's promise.
      if (key && state.idempotent.has(key)) return state.idempotent.get(key);
      const how = state.nextCharge.shift() ?? 'succeed';
      if (how === 'down') return refusal('The payment processor could not be reached. Nothing was charged that we know of.', { retryable: true });
      let answer;
      if (how === 'decline') answer = refusal('Your card has insufficient funds.', { declined: true, code: 'insufficient_funds' });
      else if (how === 'needs_cardholder') answer = refusal('The bank wants the cardholder to confirm this payment, which a card on file cannot do.', { declined: true, code: 'needs_cardholder' });
      else {
        const payment = { id: id('pay'), amountCents: args.amountCents, customerId: args.customerId, paymentMethodId: args.paymentMethodId };
        state.payments.set(payment.id, payment);
        answer = { paymentId: payment.id, amountCents: payment.amountCents };
      }
      if (key) state.idempotent.set(key, answer);
      return answer;
    },
    refund({ paymentId, amountCents }) {
      const payment = state.payments.get(paymentId);
      if (!payment) return refusal('No such payment', { status: 404, missing: true });
      const already = state.refunds.filter((r) => r.paymentId === paymentId).reduce((t, r) => t + r.amountCents, 0);
      const amount = amountCents || payment.amountCents - already;
      if (amount + already > payment.amountCents) return refusal('Refund amount is greater than the unrefunded amount', { status: 400 });
      const refund = { id: id('refund'), paymentId, amountCents: amount };
      state.refunds.push(refund);
      return { id: refund.id, amountCents: amount };
    },
    detachCard(paymentMethodId) {
      state.detached.push(paymentMethodId);
      return null;
    },
  };

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const { method, args } = JSON.parse(raw || '{}');
      state.calls.push({ method, args });
      const answer = methods[method] ? methods[method](args) : refusal(`The fake processor has no ${method}`, { status: 404 });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer?.error ? answer : { result: answer ?? null }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
    /** What the portal asked for, by the name of the call. */
    calls: (method) => state.calls.filter((c) => c.method === method).map((c) => c.args),
    last: (method) => state.calls.filter((c) => c.method === method).at(-1)?.args,
    lastSession: () => state.sessions.get([...state.sessions.keys()].at(-1)),
    /** The customer finished the payment page. */
    completePayment(sessionId) {
      const session = state.sessions.get(sessionId);
      const payment = { id: id('pay'), amountCents: session.amountCents, customerId: session.customerId };
      state.payments.set(payment.id, payment);
      Object.assign(session, { complete: true, paid: true, paymentId: payment.id });
      return payment;
    },
    /** The customer finished the card page. */
    completeSetup(sessionId) {
      const session = state.sessions.get(sessionId);
      const setupId = id('setup');
      Object.assign(session, { complete: true, setupId, paymentMethodId: `card_for_${setupId}` });
      return session.paymentMethodId;
    },
    /** A notice, in the shape the driver hands to billing. */
    event(type, fields = {}) {
      return { id: id('notice'), type, ...fields };
    },
    /** A notice as it is sent: the body and its signature header. */
    sign(event, { secret = 'fake-signing-secret' } = {}) {
      const body = JSON.stringify(event);
      return { body, headers: { [SIGNATURE_HEADER]: sign(secret, body) } };
    },
  };
}

class FakeDriver {
  constructor({ url, secret }) {
    this.url = url;
    this.secret = secret;
    this.name = 'fake';
  }

  async call(method, args, ProcessorError) {
    let res;
    try {
      res = await fetch(`${this.url}/call`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method, args }),
      });
    } catch (err) {
      throw new ProcessorError(`The payment processor could not be reached (${err.cause?.code ?? err.name}).`, { retryable: true });
    }
    const answer = await res.json();
    if (answer.error) throw new ProcessorError(answer.error.message, answer.error);
    return answer.result;
  }

  verifyWebhook({ rawBody, headers }) {
    if (!this.secret) return { ok: false, reason: 'no signing secret is configured' };
    const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody ?? '', 'utf8');
    const given = String(headers?.[SIGNATURE_HEADER] ?? '');
    const expected = sign(this.secret, body);
    if (!/^[0-9a-f]{64}$/.test(given) || !crypto.timingSafeEqual(Buffer.from(given, 'hex'), Buffer.from(expected, 'hex'))) {
      return { ok: false, reason: 'the signature does not match' };
    }
    try {
      return { ok: true, event: JSON.parse(body.toString('utf8')) };
    } catch {
      return { ok: false, reason: 'the body is not JSON' };
    }
  }

  normalizeEvent(event) {
    return { ...event, id: event?.id ?? '', raw_type: event?.type ?? '', type: EVENTS.has(event?.type) ? event.type : 'ignored' };
  }
}

/**
 * The definition to register. ProcessorError is handed in rather than
 * imported, so this file does not load the portal's modules before a test
 * has pointed them at its own database.
 */
export function fakeProcessor(ProcessorError) {
  const remote = (method) =>
    function call(args) {
      return this.call(method, args, ProcessorError);
    };
  for (const method of ['ensureCustomer', 'createPaymentCheckout', 'createSetupCheckout', 'getCheckout', 'getSetupPaymentMethod', 'getCard', 'charge', 'refund', 'detachCard']) {
    FakeDriver.prototype[method] = remote(method);
  }
  return {
    configure(read) {
      const url = read('FAKE_PROCESSOR_URL');
      const secret = read('FAKE_PROCESSOR_SECRET');
      if (!url) return { present: false };
      if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) {
        return { present: true, blocking: ['FAKE_PROCESSOR_URL is not the address of a fake processor.'] };
      }
      return {
        present: true,
        test_mode: read('FAKE_PROCESSOR_MODE') !== 'live',
        webhook: Boolean(secret),
        warnings: secret ? [] : ['FAKE_PROCESSOR_SECRET is not set, so notices from the processor are not believed.'],
      };
    },
    create: () => new FakeDriver({ url: process.env.FAKE_PROCESSOR_URL, secret: process.env.FAKE_PROCESSOR_SECRET ?? '' }),
  };
}
