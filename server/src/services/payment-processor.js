import crypto from 'node:crypto';

/**
 * The card processor, and nothing else.
 *
 * Everything that knows it is talking to Stripe is in this file: the URLs,
 * the parameter names, the shape of an event. The rest of the portal
 * (services/payments.js) asks for a hosted payment page, a charge on a saved
 * card or a refund, and gets back plain objects -- so a different processor
 * is a different driver here, not a change to billing.
 *
 * Three decisions the driver embodies:
 *
 *   The card number never reaches this server. Paying and saving a card both
 *   happen on a page the processor hosts (Stripe Checkout); the portal
 *   redirects there and is told the outcome. What is stored here is the
 *   processor's id for the card, its brand and its last four digits.
 *
 *   Keys come from the environment only. STRIPE_SECRET_KEY and
 *   STRIPE_WEBHOOK_SECRET are read from server/.env, never from a request,
 *   never from the database, and are never logged.
 *
 *   No SDK. The calls are six form-encoded requests; a dependency that
 *   handles money is one more thing to keep patched, and this way the whole
 *   conversation with the processor can be read in one screen.
 */

const DEFAULT_API = 'https://api.stripe.com';
// The API version these requests were written and checked against, sent
// with every call. An account's own default moves when the account is
// created or upgraded, and parameter names move with it -- cards used to be
// asked for with `payment_method_types`, and are now a filter,
// `allowed_payment_method_types`. Pinning means the request the processor
// reads is the one written here, whatever the account's default is.
const API_VERSION = '2026-10-28.endive';
const env = (name) => String(process.env[name] ?? '').trim();

/** Where the processor's notices are sent: this path, on the portal's own address. */
export const WEBHOOK_PATH = '/api/webhooks/stripe';

/**
 * The notices the portal acts on. An endpoint is created with exactly
 * these, and one that somebody made by hand is checked against them: a
 * missing one is a thing that happens at the processor and is never heard
 * of here -- a refund, a dispute, a customer who paid and closed the tab.
 */
export const WEBHOOK_EVENTS = [
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'payment_intent.succeeded',
  'payment_intent.payment_failed',
  'charge.refunded',
  'charge.dispute.created',
];

/** What kind of key a string is, from its prefix alone. Never logs it. */
export function keyKind(key) {
  const m = /^(sk|rk|pk)_(test|live)_[A-Za-z0-9]{6,}$/.exec(String(key ?? '').trim());
  if (!m) return { kind: 'unknown', mode: null, usable: false };
  return {
    kind: { sk: 'secret', rk: 'restricted', pk: 'publishable' }[m[1]],
    mode: m[2],
    usable: m[1] !== 'pk',
  };
}

/** Which processor is configured, and what is missing if it half is. */
export function processorConfig(from = process.env) {
  const read = (name) => String(from[name] ?? '').trim();
  const named = read('PAYMENT_PROVIDER').toLowerCase();
  const key = read('STRIPE_SECRET_KEY');
  if (/^(none|off|false|0)$/.test(named)) return { provider: 'none', enabled: false, test_mode: false, webhook: false, problems: [] };

  const problems = [];
  if (named && named !== 'stripe') problems.push(`PAYMENT_PROVIDER is "${named}", which is not a processor this portal knows. Use "stripe".`);
  if ((named === 'stripe' || !named) && key && !/^(sk|rk)_(test|live)_/.test(key)) {
    problems.push('STRIPE_SECRET_KEY does not look like a secret key (sk_test_… or sk_live_…). A publishable key (pk_…) cannot take payments.');
  }
  if (named === 'stripe' && !key) problems.push('PAYMENT_PROVIDER is stripe but STRIPE_SECRET_KEY is not set.');
  const enabled = Boolean(key) && !problems.length && (named === 'stripe' || !named);
  if (enabled && !read('STRIPE_WEBHOOK_SECRET')) {
    problems.push(
      'STRIPE_WEBHOOK_SECRET is not set. Payments made on the payment page are still recorded when the customer comes back to the portal, ' +
        'but one who closes the tab first, a refund made in the Stripe dashboard, and a dispute are not heard about.',
    );
  }
  return {
    provider: enabled ? 'stripe' : 'none',
    enabled,
    test_mode: enabled && /_test_/.test(key),
    webhook: enabled && Boolean(read('STRIPE_WEBHOOK_SECRET')),
    problems,
  };
}

/** a[b][0][c]=v, the way the processor's API reads nested parameters. */
export function formEncode(params) {
  const out = new URLSearchParams();
  const walk = (key, value) => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) value.forEach((v, i) => walk(`${key}[${i}]`, v));
    else if (typeof value === 'object') for (const [k, v] of Object.entries(value)) walk(`${key}[${k}]`, v);
    else out.append(key, String(value));
  };
  for (const [k, v] of Object.entries(params ?? {})) walk(k, v);
  return out.toString();
}

/** A refusal from the processor, in the processor's words and ours. */
export class ProcessorError extends Error {
  constructor(message, { status = 0, code = '', declineCode = '', type = '', paymentId = '', retryable = false } = {}) {
    super(message);
    this.name = 'ProcessorError';
    this.status = status;
    this.code = code;
    this.declineCode = declineCode;
    this.type = type;
    this.paymentId = paymentId;
    // The card was refused (as against the request being wrong, or the
    // processor being down): the kind of failure the customer has to fix.
    this.declined = type === 'card_error';
    this.retryable = retryable;
  }
}

class StripeDriver {
  constructor({ secretKey = env('STRIPE_SECRET_KEY'), apiUrl = env('STRIPE_API_URL') || DEFAULT_API, version = env('STRIPE_API_VERSION') || API_VERSION } = {}) {
    this.secretKey = secretKey;
    this.apiUrl = apiUrl.replace(/\/+$/, '');
    this.version = version;
    this.name = 'stripe';
  }

  async request(method, path, params, { idempotencyKey } = {}) {
    const headers = {
      authorization: `Bearer ${this.secretKey}`,
      ...(this.version ? { 'stripe-version': this.version } : {}),
      ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
    };
    let url = `${this.apiUrl}${path}`;
    const init = { method, headers, signal: AbortSignal.timeout(30_000) };
    if (method === 'GET' || method === 'DELETE') {
      const q = formEncode(params);
      if (q) url += `?${q}`;
    } else {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      init.body = formEncode(params);
    }

    let res;
    try {
      res = await fetch(url, init);
    } catch (err) {
      // Never the key, never the URL with its query: the reason only.
      throw new ProcessorError(`The payment processor could not be reached (${err.cause?.code ?? err.name}). Nothing was charged that we know of.`, { retryable: true });
    }
    const body = await res.json().catch(() => ({}));
    if (res.ok) return body;

    const e = body?.error ?? {};
    throw new ProcessorError(e.message || `The payment processor answered ${res.status}`, {
      status: res.status,
      code: e.code ?? '',
      declineCode: e.decline_code ?? '',
      type: e.type ?? '',
      paymentId: e.payment_intent?.id ?? '',
      retryable: res.status >= 500 || res.status === 429,
    });
  }

  /** The processor's record of an account. Made once and kept. */
  async ensureCustomer({ existingId, name, email, tenantId }) {
    if (existingId) return existingId;
    const c = await this.request(
      'POST',
      '/v1/customers',
      { name, ...(email ? { email } : {}), metadata: { tenant_id: tenantId } },
      { idempotencyKey: `customer-tenant-${tenantId}` },
    );
    return c.id;
  }

  /** A hosted page that takes one payment, for one invoice. */
  async createPaymentCheckout({ customerId, amountCents, description, invoiceId, tenantId, successUrl, cancelUrl, receiptEmail }) {
    const meta = { invoice_id: invoiceId, tenant_id: tenantId, purpose: 'invoice' };
    const s = await this.request('POST', '/v1/checkout/sessions', {
      mode: 'payment',
      customer: customerId,
      allowed_payment_method_types: ['card'],
      line_items: [
        { quantity: 1, price_data: { currency: 'usd', unit_amount: amountCents, product_data: { name: description } } },
      ],
      client_reference_id: `invoice-${invoiceId}`,
      metadata: meta,
      payment_intent_data: { description, metadata: meta, ...(receiptEmail ? { receipt_email: receiptEmail } : {}) },
      success_url: successUrl,
      cancel_url: cancelUrl,
    });
    return { id: s.id, url: s.url };
  }

  /** A hosted page that saves a card and charges nothing. */
  async createSetupCheckout({ customerId, tenantId, successUrl, cancelUrl, autopay = false }) {
    const meta = { tenant_id: tenantId, purpose: 'card', autopay: autopay ? '1' : '0' };
    const s = await this.request('POST', '/v1/checkout/sessions', {
      mode: 'setup',
      customer: customerId,
      currency: 'usd',
      allowed_payment_method_types: ['card'],
      client_reference_id: `tenant-${tenantId}`,
      metadata: meta,
      setup_intent_data: { metadata: meta },
      success_url: successUrl,
      cancel_url: cancelUrl,
    });
    return { id: s.id, url: s.url };
  }

  /** What became of a hosted page, in the portal's terms. */
  async getCheckout(sessionId) {
    const s = await this.request('GET', `/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, { expand: ['setup_intent'] });
    return this.checkoutFrom(s);
  }

  checkoutFrom(s) {
    const id = (v) => (v && typeof v === 'object' ? v.id : v) || '';
    return {
      id: s.id,
      mode: s.mode,
      complete: s.status === 'complete',
      paid: s.mode === 'payment' && s.payment_status === 'paid',
      amountCents: s.amount_total ?? 0,
      paymentId: id(s.payment_intent),
      setupId: id(s.setup_intent),
      paymentMethodId: s.setup_intent && typeof s.setup_intent === 'object' ? id(s.setup_intent.payment_method) : '',
      customerId: id(s.customer),
      metadata: s.metadata ?? {},
    };
  }

  async getSetupPaymentMethod(setupId) {
    const si = await this.request('GET', `/v1/setup_intents/${encodeURIComponent(setupId)}`);
    return typeof si.payment_method === 'object' ? si.payment_method?.id : si.payment_method;
  }

  /** What may be shown of a saved card: never more than this. */
  async getCard(paymentMethodId) {
    const pm = await this.request('GET', `/v1/payment_methods/${encodeURIComponent(paymentMethodId)}`);
    return {
      id: pm.id,
      brand: pm.card?.brand ?? 'card',
      last4: pm.card?.last4 ?? '',
      exp_month: pm.card?.exp_month ?? 0,
      exp_year: pm.card?.exp_year ?? 0,
      holder: pm.billing_details?.name ?? '',
    };
  }

  /**
   * Charges a saved card with nobody present. Returns the payment when it
   * went through; throws a ProcessorError when the card was refused or the
   * bank wants the cardholder to confirm it, which cannot happen with
   * nobody there.
   */
  async charge({ customerId, paymentMethodId, amountCents, description, invoiceId, tenantId, idempotencyKey }) {
    const pi = await this.request(
      'POST',
      '/v1/payment_intents',
      {
        amount: amountCents,
        currency: 'usd',
        customer: customerId,
        payment_method: paymentMethodId,
        // Nobody is there to be sent to a bank's page, so methods that
        // need a redirect are ruled out and no return address is needed.
        automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
        off_session: true,
        confirm: true,
        description,
        metadata: { invoice_id: invoiceId, tenant_id: tenantId, purpose: 'invoice', by: 'card-on-file' },
      },
      { idempotencyKey },
    );
    if (pi.status !== 'succeeded') {
      throw new ProcessorError(
        pi.status === 'requires_action'
          ? 'The bank wants the cardholder to confirm this payment, which a card on file cannot do. It has to be paid from the invoice.'
          : `The payment did not complete (${pi.status}).`,
        { code: pi.status, type: 'card_error', paymentId: pi.id },
      );
    }
    return { paymentId: pi.id, amountCents: pi.amount_received ?? pi.amount };
  }

  async refund({ paymentId, amountCents, idempotencyKey }) {
    const r = await this.request(
      'POST',
      '/v1/refunds',
      { payment_intent: paymentId, ...(amountCents ? { amount: amountCents } : {}) },
      { idempotencyKey },
    );
    return { id: r.id, amountCents: r.amount, status: r.status };
  }

  async detachCard(paymentMethodId) {
    await this.request('POST', `/v1/payment_methods/${encodeURIComponent(paymentMethodId)}/detach`);
  }

  // ---- setting up, and checking that it is set up ----

  /** Asks the processor whether it knows this key. The cheapest call there is. */
  async checkKey() {
    const b = await this.request('GET', '/v1/balance');
    return { livemode: Boolean(b.livemode) };
  }

  /** Whether the account behind the key may take payments yet. */
  async account() {
    const a = await this.request('GET', '/v1/account');
    return {
      id: a.id ?? '',
      name: a.business_profile?.name || a.settings?.dashboard?.display_name || '',
      charges_enabled: Boolean(a.charges_enabled),
      details_submitted: Boolean(a.details_submitted),
    };
  }

  async listWebhooks() {
    const list = await this.request('GET', '/v1/webhook_endpoints', { limit: 100 });
    return (list.data ?? []).map((e) => ({
      id: e.id,
      url: e.url,
      status: e.status,
      events: e.enabled_events ?? [],
      api_version: e.api_version ?? null,
      livemode: Boolean(e.livemode),
    }));
  }

  /**
   * Makes the endpoint the processor sends notices to. The signing secret
   * is in the answer to this call and never obtainable again, which is why
   * the caller writes it straight to the environment file.
   */
  async createWebhook({ url, events = WEBHOOK_EVENTS }) {
    const e = await this.request('POST', '/v1/webhook_endpoints', {
      url,
      enabled_events: events,
      // Notices in the shape this code was written against, whatever the
      // account's own default version is.
      api_version: this.version,
      description: 'Phone system portal: invoices and card payments',
    });
    return { id: e.id, secret: e.secret ?? '', status: e.status };
  }

  async updateWebhook(id, { events }) {
    const e = await this.request('POST', `/v1/webhook_endpoints/${encodeURIComponent(id)}`, { enabled_events: events });
    return { id: e.id, events: e.enabled_events ?? events };
  }

  async deleteWebhook(id) {
    await this.request('DELETE', `/v1/webhook_endpoints/${encodeURIComponent(id)}`);
  }

  /**
   * Checks that an event came from the processor, and returns it.
   *
   * The header is `t=<unix seconds>,v1=<hex>[,v1=<hex>…]`. The signature is
   * an HMAC-SHA256, keyed with the endpoint's signing secret, of the
   * timestamp, a dot, and the request body exactly as it arrived. More than
   * one v1 can be present while a secret is being rolled; any one matching
   * is enough. The timestamp is part of what is signed, so an old delivery
   * replayed is refused by its age.
   */
  verifyWebhook({ rawBody, header, secret = env('STRIPE_WEBHOOK_SECRET'), toleranceSeconds = 300, now = Date.now() }) {
    if (!secret) return { ok: false, reason: 'no signing secret is configured (STRIPE_WEBHOOK_SECRET)' };
    const parts = String(header ?? '').split(',').map((p) => p.trim().split('='));
    const t = parts.find(([k]) => k === 't')?.[1];
    const given = parts.filter(([k]) => k === 'v1').map(([, v]) => v);
    if (!t || !/^\d+$/.test(t) || !given.length) return { ok: false, reason: 'no timestamp or signature in the header' };

    const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody ?? '', 'utf8');
    const expected = crypto.createHmac('sha256', secret).update(Buffer.concat([Buffer.from(`${t}.`, 'utf8'), body])).digest();
    const matches = given.some((sig) => {
      if (!/^[0-9a-f]{64}$/i.test(sig)) return false;
      return crypto.timingSafeEqual(Buffer.from(sig, 'hex'), expected);
    });
    if (!matches) return { ok: false, reason: 'the signature does not match' };
    if (Math.abs(now / 1000 - Number(t)) > toleranceSeconds) return { ok: false, reason: 'the delivery is too old' };

    try {
      return { ok: true, event: JSON.parse(body.toString('utf8')) };
    } catch {
      return { ok: false, reason: 'the body is not JSON' };
    }
  }

  /** An event, reduced to what billing acts on. Anything else is `ignored`. */
  normalizeEvent(event) {
    const o = event?.data?.object ?? {};
    const base = { id: event?.id ?? '', raw_type: event?.type ?? '' };
    const num = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
    switch (event?.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded':
        return { ...base, type: 'checkout', checkout: this.checkoutFrom(o) };
      case 'payment_intent.succeeded':
        return {
          ...base,
          type: 'payment_succeeded',
          paymentId: o.id,
          amountCents: o.amount_received ?? o.amount ?? 0,
          invoiceId: num(o.metadata?.invoice_id),
          tenantId: num(o.metadata?.tenant_id),
        };
      case 'payment_intent.payment_failed':
        return {
          ...base,
          type: 'payment_failed',
          paymentId: o.id,
          invoiceId: num(o.metadata?.invoice_id),
          tenantId: num(o.metadata?.tenant_id),
          message: o.last_payment_error?.message ?? 'The payment failed',
        };
      case 'charge.refunded':
        return {
          ...base,
          type: 'refunded',
          paymentId: typeof o.payment_intent === 'object' ? o.payment_intent?.id : o.payment_intent,
          refundedCents: o.amount_refunded ?? 0,
        };
      case 'charge.dispute.created':
        return {
          ...base,
          type: 'dispute',
          paymentId: typeof o.payment_intent === 'object' ? o.payment_intent?.id : o.payment_intent,
          amountCents: o.amount ?? 0,
          reason: o.reason ?? '',
        };
      default:
        return { ...base, type: 'ignored' };
    }
  }
}

/** The configured processor, or null when the portal only records payments. */
export function paymentProcessor() {
  return processorConfig().enabled ? new StripeDriver() : null;
}

export { StripeDriver, API_VERSION };
