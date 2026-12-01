/**
 * The card processor: where one plugs in, and nothing else.
 *
 * No processor is built in at the moment. The portal records payments that
 * arrived some other way, and everything that would take a card -- paying
 * an invoice on a hosted page, a card on file, autopay, refunds
 * (services/payments.js) -- stays off until a driver is registered here and
 * its credentials are in server/.env.
 *
 * A driver is everything that knows which company it is talking to: the
 * URLs, the parameter names, the shape of a notice. The rest of the portal
 * asks for a hosted payment page, a charge on a saved card or a refund, and
 * gets back plain objects, so a processor is one file and not a change to
 * billing.
 *
 * What a driver has to be, whichever company it is for:
 *
 *   The card number never reaches this server. Paying and saving a card
 *   both happen on a page the processor hosts; the portal sends the
 *   customer there and is told the outcome. What is stored here is the
 *   processor's id for the card, its brand and its last four digits.
 *
 *   Credentials come from the environment only: read from server/.env,
 *   never from a request, never from the database, and never logged.
 *
 * A definition, as passed to registerProcessor(name, definition):
 *
 *   configure(read)   Looks at the environment through read(NAME) and
 *                     answers { present, test_mode, webhook, blocking,
 *                     warnings }: whether any credential is there at all,
 *                     what stops it being used, and what is merely missing.
 *   create()          A driver, with:
 *
 *     name
 *     ensureCustomer({ existingId, name, email, tenantId })      -> id
 *     createPaymentCheckout({ customerId, amountCents, description,
 *       invoiceId, tenantId, successUrl, cancelUrl, receiptEmail })
 *                                                                -> { id, url }
 *     createSetupCheckout({ customerId, tenantId, successUrl,
 *       cancelUrl, autopay })                                    -> { id, url }
 *     getCheckout(id)   -> { id, mode: 'payment' | 'setup', complete, paid,
 *                            amountCents, paymentId, setupId,
 *                            paymentMethodId, customerId, metadata }
 *     getSetupPaymentMethod(setupId)                             -> id
 *     getCard(paymentMethodId) -> { id, brand, last4, exp_month,
 *                                   exp_year, holder }
 *     charge({ customerId, paymentMethodId, amountCents, description,
 *       invoiceId, tenantId, idempotencyKey })      -> { paymentId, amountCents }
 *     refund({ paymentId, amountCents, idempotencyKey })
 *                                                   -> { id, amountCents }
 *     detachCard(paymentMethodId)
 *     verifyWebhook({ rawBody, headers })  -> { ok, event } | { ok: false, reason }
 *     normalizeEvent(event)  -> { id, raw_type, type, ... } with type one of
 *                               checkout, payment_succeeded, payment_failed,
 *                               refunded, dispute, ignored
 *
 *   successUrl carries CHECKOUT_PLACEHOLDER where the id that getCheckout
 *   accepts has to appear when the customer is sent back.
 *
 *   A refusal is a ProcessorError: `declined` when the card was refused,
 *   `retryable` when the processor could not be reached and nothing is
 *   known to have happened, `missing` when the thing asked about is not
 *   there.
 */

/** Stands in the return address for the id of the hosted page. */
export const CHECKOUT_PLACEHOLDER = '{CHECKOUT_ID}';

/** Where a processor's notices are sent: this path, on the portal's own address. */
export const WEBHOOK_PATH = '/api/webhooks/payments';

const drivers = new Map();

/** Makes a processor available under a name PAYMENT_PROVIDER can be set to. */
export function registerProcessor(name, definition) {
  const key = String(name ?? '').trim().toLowerCase();
  if (!/^[a-z][a-z0-9_.-]{1,31}$/.test(key)) throw new Error(`"${name}" is not a name a card processor can be registered under`);
  if (typeof definition?.configure !== 'function' || typeof definition?.create !== 'function') {
    throw new Error(`The card processor "${key}" needs configure() and create()`);
  }
  drivers.set(key, definition);
}

/** The processors this portal could be pointed at. */
export const processorNames = () => [...drivers.keys()];

const OFF = { provider: 'none', enabled: false, test_mode: false, webhook: false };

/** Which processor is configured, and what is missing if it half is. */
export function processorConfig(from = process.env) {
  const read = (name) => String(from[name] ?? '').trim();
  const named = read('PAYMENT_PROVIDER').toLowerCase();
  if (/^(none|off|false|0)$/.test(named)) return { ...OFF, problems: [] };

  if (named && !drivers.has(named)) {
    const known = processorNames();
    return {
      ...OFF,
      problems: [
        known.length
          ? `PAYMENT_PROVIDER is "${named}", which is not a card processor this portal knows. It knows: ${known.join(', ')}.`
          : `PAYMENT_PROVIDER is "${named}", but this portal has no card processor built in. Payments are recorded by hand; remove the line, or set it to "none".`,
      ],
    };
  }

  // Named, or else whichever one has credentials in the environment.
  const candidates = named ? [named] : processorNames();
  for (const name of candidates) {
    const found = drivers.get(name).configure(read) ?? {};
    const blocking = found.blocking ?? [];
    const warnings = found.warnings ?? [];
    if (!found.present) {
      if (!named) continue;
      return { ...OFF, problems: blocking.length ? blocking : [`PAYMENT_PROVIDER is ${name} but its credentials are not set.`] };
    }
    if (blocking.length) return { ...OFF, problems: blocking };
    return { provider: name, enabled: true, test_mode: Boolean(found.test_mode), webhook: Boolean(found.webhook), problems: warnings };
  }
  return { ...OFF, problems: [] };
}

/** A refusal from the processor, in the processor's words and ours. */
export class ProcessorError extends Error {
  constructor(message, { status = 0, code = '', paymentId = '', declined = false, retryable = false, missing = false } = {}) {
    super(message);
    this.name = 'ProcessorError';
    this.status = status;
    this.code = code;
    this.paymentId = paymentId;
    // The card was refused (as against the request being wrong, or the
    // processor being down): the kind of failure the customer has to fix.
    this.declined = declined;
    // The processor was not reached, so nothing is known to have happened.
    this.retryable = retryable;
    // What was asked about is not at the processor (any more).
    this.missing = missing;
  }
}

/**
 * The portal's public address, and what is wrong with it for taking cards:
 * it is where the processor sends a customer back to, and where it sends
 * its notices.
 */
export function baseAddress(env = process.env) {
  const value = String(env.PUBLIC_BASE_URL ?? '').trim().replace(/\/+$/, '');
  if (!value) return { value: '', ok: false, local: false, problem: 'PUBLIC_BASE_URL is not set, so the payment page has nowhere to send a customer back to.' };
  let url;
  try {
    url = new URL(value);
  } catch {
    return { value, ok: false, local: false, problem: `PUBLIC_BASE_URL is "${value}", which is not an address.` };
  }
  const local = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(url.hostname) || url.hostname.endsWith('.local');
  if (url.pathname !== '/' && url.pathname !== '') {
    return { value, ok: false, local, problem: `PUBLIC_BASE_URL is "${value}". It should be the address alone, with nothing after the host.` };
  }
  if (url.protocol !== 'https:' && !local) {
    return { value, ok: false, local, problem: `PUBLIC_BASE_URL is "${value}". It has to be https: a processor will not send payment notices to a plain http address, and a customer should not be sent back to one.` };
  }
  return { value, ok: true, local, problem: '' };
}

/** The configured processor, or null when the portal only records payments. */
export function paymentProcessor() {
  const config = processorConfig();
  return config.enabled ? drivers.get(config.provider).create() : null;
}
