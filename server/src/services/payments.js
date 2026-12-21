import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { CHECKOUT_PLACEHOLDER, paymentProcessor, processorConfig, ProcessorError } from './payment-processor.js';
import { localDate, outstandingOnInvoice } from './billing.js';
import { mailer, MailError } from './mailer.js';
import { invoiceEmail, paymentFailedEmail } from './email-templates.js';
import { brandForTenant } from './branding.js';
import { billingSettings } from './billing-settings.js';
import { invoicePdf, remittanceFor } from './invoice-pdf.js';
import { billingAddressOf, clearBounces, recordBounce } from './mail-bounces.js';

/**
 * Taking money by card.
 *
 * Until this, "Record payment" wrote down money that had arrived some other
 * way and nothing in the portal could charge anybody. This is the part that
 * can: a customer pays an invoice on the processor's page, saves a card
 * there, and -- if they have said so -- is charged for each invoice as it
 * is issued.
 *
 * What it will not do, each for a reason:
 *
 *   See a card number. Both paying and saving a card happen on a page the
 *   processor hosts. The portal sends the customer there and learns the
 *   outcome twice over: from the customer coming back (confirmCheckout) and
 *   from the processor's own notice (handleProcessorEvent). Either is
 *   enough, both are safe, and a payment is recorded once whichever is
 *   first -- its processor id is unique in the payments table.
 *
 *   Charge a card for an invoice nobody agreed to have charged. Autopay is
 *   the account's standing consent, dated. An invoice issued before that
 *   date is not collected on the strength of it, and neither is one that
 *   has had a refund: that one was taken back on purpose.
 *
 *   Charge, or email about, an invoice a person made within the same day.
 *   The automatic run's invoices are collected at once. One made by hand --
 *   which is how an accident happens -- waits until the next day, which is
 *   the time there is to delete it before a customer hears about it or
 *   pays for it.
 *
 * A refund is a payment of a negative amount against the same invoice, so
 * every figure that sums payments -- what is outstanding, what was
 * collected in the year -- is right without knowing refunds exist.
 *
 * Which processor it is belongs to services/payment-processor.js, and none
 * is built in at the moment: until one is, every function here that would
 * move money refuses, and the portal records payments made some other way.
 * A saved card, the processor's record of an account and a payment each
 * remember which processor they belong to. One that belongs to a processor
 * the portal is not connected to is kept, as a record, and never used: it
 * is not shown as a card on file, not charged, and a refund of it is made
 * where the payment was taken.
 */

/** The smallest card charge the processor accepts, in cents. */
const MINIMUM_CHARGE = 50;

/** Days after each failed attempt before the card is tried again. */
export function retryDays() {
  const raw = String(process.env.AUTOPAY_RETRY_DAYS ?? '3,5,7');
  return raw
    .split(',')
    .map((d) => Number(d.trim()))
    .filter((d) => Number.isFinite(d) && d > 0)
    .slice(0, 6);
}

/**
 * Whether accounts are emailed their invoices.
 *
 * On when cards are being taken, because an invoice that can be paid from
 * an email is the point of it. Off otherwise unless asked for: nothing sent
 * invoices before, and a portal that starts emailing every customer on an
 * update nobody mentioned it in has surprised the people it most needs not
 * to. INVOICE_EMAILS=true sends them without a processor; =false never.
 *
 * The owner can also ask from the portal ("Email invoices with a PDF" in the
 * collection settings). That asks for invoices issued from the day it was
 * turned on, not for every bill already out: so this answers with the first
 * issue date to email, '' for every invoice the run looks at, or null for
 * none.
 */
export function invoiceEmailsFrom() {
  const raw = String(process.env.INVOICE_EMAILS ?? '').trim().toLowerCase();
  if (/^(true|on|yes|1)$/.test(raw)) return '';
  if (/^(false|off|no|0)$/.test(raw)) return null;
  if (processorConfig().enabled) return '';
  const settings = billingSettings();
  return settings.invoice_emails ? settings.invoice_emails_since : null;
}

export const invoiceEmailsOn = () => invoiceEmailsFrom() !== null;

export const publicBase = (fallback = '') => String(process.env.PUBLIC_BASE_URL || fallback || '').replace(/\/+$/, '');

/** What the screens are told about taking cards: on or off, and what is wrong. */
export function processorStatus() {
  const c = processorConfig();
  return {
    enabled: c.enabled,
    provider: c.provider,
    test_mode: c.test_mode,
    webhook: c.webhook,
    problems: c.problems,
    retry_days: retryDays(),
  };
}

function driver() {
  const d = paymentProcessor();
  if (!d) throw new HttpError(409, 'Card payments are not set up on this portal yet. Payments are recorded by whoever bills the account.');
  return d;
}

/**
 * Where the processor sends the customer back to. A path inside the portal
 * and nothing else: this is a redirect built from something a browser sent,
 * and a redirect that can be pointed at another site is how a real payment
 * page is made to end on a fake one.
 */
function returnUrls(base, returnPath) {
  const path = /^\/(?!\/)[A-Za-z0-9/_\-.?=&%]*$/.test(returnPath ?? '') ? returnPath : '/billing';
  if (!/^https?:\/\//.test(base)) {
    throw new HttpError(409, 'The portal does not know its own address, so the payment page cannot send anybody back. Set PUBLIC_BASE_URL.');
  }
  const sep = path.includes('?') ? '&' : '?';
  return {
    // The driver sees to it that the page's id is here when they come back.
    success: `${base}${path}${sep}checkout=${CHECKOUT_PLACEHOLDER}`,
    cancel: `${base}${path}${sep}checkout=cancelled`,
  };
}

async function customerFor(d, tenant) {
  // Another processor's id for this account means nothing to this one.
  const existingId = tenant.processor_customer_of === d.name ? tenant.processor_customer_id : '';
  const id = await d.ensureCustomer({
    existingId,
    name: tenant.name,
    email: tenant.billing_email,
    tenantId: tenant.id,
  });
  if (id !== existingId) {
    db.prepare('UPDATE tenants SET processor_customer_id = ?, processor_customer_of = ? WHERE id = ?').run(id, d.name, tenant.id);
  }
  return id;
}

const tenantOf = (id) => db.prepare('SELECT * FROM tenants WHERE id = ?').get(id);
const invoiceOf = (id) => db.prepare('SELECT * FROM invoices WHERE id = ?').get(id);

/**
 * The card an account is charged on: its default, among those the connected
 * processor holds. A card saved with a processor the portal no longer talks
 * to cannot be charged, so it is not one -- and with no processor at all
 * there is no card on file.
 */
export function cardOnFile(tenantId) {
  const provider = processorConfig().provider;
  if (provider === 'none') return undefined;
  return db
    .prepare(
      `SELECT * FROM payment_methods WHERE tenant_id = ? AND processor_id != '' AND processor = ?
        ORDER BY is_default DESC, id DESC LIMIT 1`,
    )
    .get(tenantId, provider);
}

// ------------------------------------------------------------- pay now ---

/** A hosted page that pays what is outstanding on one invoice. */
export async function startInvoiceCheckout(invoiceId, { base, returnPath } = {}) {
  const d = driver();
  const invoice = invoiceOf(invoiceId);
  if (!invoice) throw new HttpError(404, 'Invoice not found');
  if (invoice.status !== 'open' && invoice.status !== 'overdue') {
    throw new HttpError(409, `${invoice.number} is ${invoice.status}, so there is nothing to pay on it`);
  }
  const due = outstandingOnInvoice(invoice.id);
  if (due < MINIMUM_CHARGE) {
    throw new HttpError(409, `What is left on ${invoice.number} is less than a card can be charged. Whoever bills the account can settle it.`);
  }
  const tenant = tenantOf(invoice.tenant_id);
  const urls = returnUrls(publicBase(base), returnPath);
  const session = await d.createPaymentCheckout({
    customerId: await customerFor(d, tenant),
    amountCents: due,
    description: `Invoice ${invoice.number}`,
    invoiceId: invoice.id,
    tenantId: tenant.id,
    successUrl: urls.success,
    cancelUrl: urls.cancel,
    receiptEmail: billingContact(tenant),
  });
  return { url: session.url, amount_cents: due };
}

/** A hosted page that saves a card, and charges nothing. */
export async function startCardSetup(tenantId, { base, returnPath, autopay = false } = {}) {
  const d = driver();
  const tenant = tenantOf(tenantId);
  if (!tenant) throw new HttpError(404, 'Tenant not found');
  const urls = returnUrls(publicBase(base), returnPath);
  const session = await d.createSetupCheckout({
    customerId: await customerFor(d, tenant),
    tenantId: tenant.id,
    successUrl: urls.success,
    cancelUrl: urls.cancel,
    autopay,
  });
  return { url: session.url };
}

/**
 * Writes down a payment the processor took. Once: the same processor id a
 * second time changes nothing and says so.
 *
 * Money that arrived is recorded whatever state the invoice is in. If the
 * invoice was paid or voided in the meantime the payment still shows
 * against it, as more than was owed, for a person to refund -- dropping it
 * would leave the customer charged and the portal with no trace of it.
 */
export function applyPayment({ invoiceId, tenantId, amountCents, processorId, processor = '', reference = '' }) {
  return db.transaction(() => {
    const seen = db.prepare('SELECT * FROM payments WHERE processor_id = ?').get(processorId);
    const invoice = invoiceId ? invoiceOf(invoiceId) : null;
    if (seen) return { applied: false, payment: seen, invoice };

    const owner = invoice?.tenant_id ?? tenantId;
    if (!owner || !tenantOf(owner)) throw new HttpError(404, 'That payment is not for an account on this portal');
    const info = db
      .prepare(
        `INSERT INTO payments (tenant_id, invoice_id, amount_cents, method, reference, processor_id, processor)
         VALUES (?,?,?,?,?,?,?)`,
      )
      .run(owner, invoice?.id ?? null, amountCents, 'card', reference || processorId, processorId, processor);

    if (invoice && (invoice.status === 'open' || invoice.status === 'overdue') && outstandingOnInvoice(invoice.id) <= 0) {
      db.prepare(`UPDATE invoices SET status = 'paid', paid_at = datetime('now'), pay_error = '', pay_next_at = NULL WHERE id = ?`).run(invoice.id);
    }
    return {
      applied: true,
      payment: db.prepare('SELECT * FROM payments WHERE id = ?').get(info.lastInsertRowid),
      invoice: invoice ? invoiceOf(invoice.id) : null,
    };
  })();
}

/** Keeps what may be kept of a card the processor saved: its id, brand and last four. */
export async function saveCard(tenantId, paymentMethodId, { autopay = false } = {}) {
  const d = driver();
  const have = db.prepare('SELECT * FROM payment_methods WHERE processor_id = ? AND processor = ?').get(paymentMethodId, d.name);
  if (!have) {
    const card = await d.getCard(paymentMethodId);
    db.transaction(() => {
      // The card just added is the one to use: it is added to replace one
      // that expired far more often than to sit beside it.
      db.prepare('UPDATE payment_methods SET is_default = 0 WHERE tenant_id = ?').run(tenantId);
      db.prepare(
        `INSERT INTO payment_methods (tenant_id, brand, last4, exp_month, exp_year, holder, is_default, processor_id, processor)
         VALUES (?,?,?,?,?,?,1,?,?)`,
      ).run(tenantId, card.brand, card.last4, card.exp_month, card.exp_year, card.holder ?? '', card.id, d.name);
    })();
  }
  if (autopay) setAutopay(tenantId, true);
  return db.prepare('SELECT * FROM payment_methods WHERE processor_id = ? AND processor = ?').get(paymentMethodId, d.name);
}

/**
 * Acts on a hosted page that has finished: records the payment, or keeps
 * the card. `allow(tenantId)` is the caller's check that whoever is asking
 * may act for that account -- the session id came from a browser, and the
 * account it is for is read from the processor, not from the request.
 */
export async function confirmCheckout(sessionId, { allow = () => {} } = {}) {
  const d = driver();
  if (!/^[A-Za-z0-9_]{8,200}$/.test(String(sessionId ?? ''))) throw new HttpError(400, 'That is not a payment page');
  const session = await d.getCheckout(sessionId);
  return settleCheckout(d, session, allow);
}

async function settleCheckout(d, session, allow = () => {}) {
  const tenantId = Number(session.metadata?.tenant_id);
  if (!Number.isInteger(tenantId) || !tenantOf(tenantId)) throw new HttpError(404, 'That payment page is not for an account on this portal');
  allow(tenantId);

  if (session.mode === 'payment') {
    if (!session.paid || !session.paymentId) return { kind: 'payment', done: false };
    const invoiceId = Number(session.metadata?.invoice_id) || null;
    const { applied, invoice } = applyPayment({
      invoiceId,
      tenantId,
      amountCents: session.amountCents,
      processorId: session.paymentId,
      processor: d.name,
    });
    return { kind: 'payment', done: true, applied, invoice_id: invoice?.id ?? null, number: invoice?.number ?? '', amount_cents: session.amountCents, tenant_id: tenantId };
  }

  if (session.mode === 'setup') {
    if (!session.complete) return { kind: 'card', done: false };
    const pm = session.paymentMethodId || (session.setupId ? await d.getSetupPaymentMethod(session.setupId) : '');
    if (!pm) return { kind: 'card', done: false };
    const card = await saveCard(tenantId, pm, { autopay: session.metadata?.autopay === '1' });
    return { kind: 'card', done: true, brand: card.brand, last4: card.last4, autopay: Boolean(tenantOf(tenantId).autopay), tenant_id: tenantId };
  }
  return { kind: session.mode, done: false };
}

// -------------------------------------------------------------- autopay ---

/**
 * Turns autopay on or off for an account.
 *
 * On needs a card the processor holds. The day it is turned on is kept:
 * invoices issued from that day are collected, earlier ones are not, so
 * switching it on does not reach back and charge for a year of arrears
 * nobody agreed to have taken that way.
 */
export function setAutopay(tenantId, enabled) {
  const tenant = tenantOf(tenantId);
  if (!tenant) throw new HttpError(404, 'Tenant not found');
  if (!enabled) {
    db.prepare('UPDATE tenants SET autopay = 0 WHERE id = ?').run(tenantId);
    return { autopay: false };
  }
  if (!processorConfig().enabled) throw new HttpError(409, 'Card payments are not set up on this portal, so there is nothing for autopay to charge.');
  if (!cardOnFile(tenantId)) throw new HttpError(409, 'Add a card first: autopay charges the card on file.');
  if (!tenant.autopay) {
    db.prepare(`UPDATE tenants SET autopay = 1, autopay_since = date('now') WHERE id = ?`).run(tenantId);
  }
  return { autopay: true };
}

/**
 * Charges the card on file for what is outstanding on an invoice.
 *
 * A refusal by the bank is counted and remembered on the invoice, with when
 * to try again. A failure to reach the processor is neither: nothing is
 * known to have been tried, so it is tried again at the next run under the
 * same idempotency key -- which is what makes it safe if the first request
 * did in fact land.
 */
export async function chargeInvoice(invoiceId, { now = new Date() } = {}) {
  const d = driver();
  const invoice = invoiceOf(invoiceId);
  if (!invoice) throw new HttpError(404, 'Invoice not found');
  if (invoice.status !== 'open' && invoice.status !== 'overdue') {
    throw new HttpError(409, `${invoice.number} is ${invoice.status}, so there is nothing to charge`);
  }
  const tenant = tenantOf(invoice.tenant_id);
  const card = cardOnFile(tenant.id);
  if (!card) throw new HttpError(409, `${tenant.name} has no card on file to charge`);
  const due = outstandingOnInvoice(invoice.id);
  if (due < MINIMUM_CHARGE) throw new HttpError(409, `What is left on ${invoice.number} is less than a card can be charged`);

  const attempt = invoice.pay_attempts + 1;
  try {
    const paid = await d.charge({
      customerId: await customerFor(d, tenant),
      paymentMethodId: card.processor_id,
      amountCents: due,
      description: `Invoice ${invoice.number}`,
      invoiceId: invoice.id,
      tenantId: tenant.id,
      idempotencyKey: `invoice-${invoice.id}-attempt-${attempt}-${due}`,
    });
    const { invoice: after } = applyPayment({
      invoiceId: invoice.id,
      tenantId: tenant.id,
      amountCents: paid.amountCents,
      processorId: paid.paymentId,
      processor: d.name,
      reference: `${card.brand} ****${card.last4}`,
    });
    db.prepare('UPDATE invoices SET pay_attempts = ?, pay_attempted_at = ? WHERE id = ?').run(attempt, now.toISOString(), invoice.id);
    return { ok: true, invoice: after, card, amount_cents: paid.amountCents };
  } catch (err) {
    if (!(err instanceof ProcessorError)) throw err;
    if (err.retryable) return { ok: false, transient: true, error: err.message, invoice, card };

    const days = retryDays()[attempt - 1];
    const next = days ? new Date(now.getTime() + days * 86_400_000).toISOString() : null;
    db.prepare('UPDATE invoices SET pay_attempts = ?, pay_error = ?, pay_attempted_at = ?, pay_next_at = ? WHERE id = ?').run(
      attempt,
      err.message.slice(0, 300),
      now.toISOString(),
      next,
      invoice.id,
    );
    return { ok: false, transient: false, error: err.message, retry_on: next, invoice: invoiceOf(invoice.id), card };
  }
}

/** Where an account's billing mail goes: its billing address, or its first administrator's. */
export const billingContact = (tenant) => billingAddressOf(tenant);

export const payUrl = (invoice) => {
  const base = publicBase();
  return base ? `${base}/billing?invoice=${invoice.id}` : '';
};

/**
 * Sends one billing message to an account's billing contact.
 *
 * Never throws: an email that cannot go is an answer for the caller to
 * record, not an error for whoever pressed a button. `permanent` says the
 * mail server refused it for good -- a retry would get the same answer --
 * and when what it refused was the address itself, that is written down as
 * a bounce on the account (services/mail-bounces.js). A message accepted
 * clears any bounce recorded for the address.
 */
export async function send(tenant, message) {
  const to = billingContact(tenant);
  if (!to) return { sent: false, reason: 'no billing address' };
  const m = mailer();
  if (!m.configured) return { sent: false, reason: 'no mail transport' };
  try {
    await m.send({ to, ...message });
    clearBounces(to);
    return { sent: true, to };
  } catch (err) {
    const reason = String(err.message ?? err);
    const bounced = err instanceof MailError && err.permanent && err.rejected.includes(String(to).trim().toLowerCase());
    if (bounced) recordBounce({ address: to, tenantId: tenant.id, source: 'smtp', detail: reason });
    return { sent: false, reason, to, permanent: Boolean(err?.permanent), bounced };
  }
}

/**
 * The invoice as an attachment and the words on how to pay, when the
 * collection settings ask for invoices to go out with them; nothing
 * otherwise, so an invoice email is what it always was until they do.
 */
export function invoiceExtrasFor(invoice, brand) {
  if (!billingSettings().invoice_emails) return {};
  let attachment = null;
  try {
    attachment = invoicePdf(invoice.id);
  } catch (err) {
    // The email is worth more than the attachment: it goes without it.
    console.error(`[billing] could not make the PDF of ${invoice.number}: ${err.message}`);
  }
  return { attachment, remittance: remittanceFor(brand) };
}

/** Emails an account its invoice: as due, or as paid by the card on file. */
export async function sendInvoice(invoiceId, { paid = false, card = null } = {}) {
  const invoice = invoiceOf(invoiceId);
  if (!invoice) throw new HttpError(404, 'Invoice not found');
  const tenant = tenantOf(invoice.tenant_id);
  const items = db.prepare('SELECT description, amount_cents FROM invoice_items WHERE invoice_id = ? ORDER BY id').all(invoice.id);
  const { brand } = brandForTenant(tenant.id);
  const result = await send(
    tenant,
    invoiceEmail(
      { ...invoice, items },
      { tenant, brand, payUrl: payUrl(invoice), paid, card, canPay: processorConfig().enabled, ...invoiceExtrasFor(invoice, brand) },
    ),
  );
  // Told, or nobody to tell -- including an address the mail server has
  // refused outright, which would only be refused again every hour. Not
  // marked when mail is simply not set up yet: those go out when it is.
  if (result.sent || result.reason === 'no billing address' || result.bounced) {
    db.prepare(`UPDATE invoices SET notified_at = datetime('now') WHERE id = ? AND notified_at IS NULL`).run(invoice.id);
  }
  return result;
}

async function sendFailure(invoice, { card, reason, retryOn }) {
  const tenant = tenantOf(invoice.tenant_id);
  const { brand } = brandForTenant(tenant.id);
  const result = await send(tenant, paymentFailedEmail(invoice, { tenant, brand, payUrl: payUrl(invoice), card, reason, retryOn }));
  if (result.sent) db.prepare(`UPDATE invoices SET notified_at = datetime('now') WHERE id = ? AND notified_at IS NULL`).run(invoice.id);
  return result;
}

/**
 * The hourly collection run: tells accounts about their invoices and
 * charges the ones on autopay. After the billing run, so an invoice made a
 * moment ago is collected in the same pass.
 *
 * An invoice is ready when the automatic run made it, or on the day after a
 * person made or issued it. Invoices from before any of this existed (no
 * origin recorded) are left as they were: nobody is emailed about a
 * two-year-old bill because the portal was updated.
 */
export async function runCollections({ now = new Date() } = {}) {
  const out = { charged: [], failed: [], emailed: [], errors: [] };
  const live = processorConfig().enabled;
  // The first issue date to email ('' for all of them), or null for none.
  const emailsFrom = invoiceEmailsFrom();
  const emails = emailsFrom !== null;
  // Nothing to charge with and nobody to email: nothing to do.
  if (!live && !emails) return out;
  const maxAttempts = 1 + retryDays().length;
  const rows = db
    .prepare(
      `SELECT i.*, t.autopay, t.autopay_since, t.timezone
         FROM invoices i JOIN tenants t ON t.id = i.tenant_id
        WHERE i.status IN ('open','overdue') AND i.origin != ''
        ORDER BY i.id LIMIT 500`,
    )
    .all();
  const refunded = db.prepare('SELECT 1 FROM payments WHERE invoice_id = ? AND amount_cents < 0 LIMIT 1');

  for (const i of rows) {
    try {
      const ready = i.origin === 'auto' || localDate(i.timezone, now) > i.issued_at;
      if (!ready) continue;

      const autopay =
        live &&
        i.autopay &&
        i.issued_at >= (i.autopay_since ?? '9999') &&
        i.pay_attempts < maxAttempts &&
        !refunded.get(i.id) &&
        outstandingOnInvoice(i.id) >= MINIMUM_CHARGE &&
        Boolean(cardOnFile(i.tenant_id));
      const due = autopay && (i.pay_attempts === 0 || (i.pay_next_at && i.pay_next_at <= now.toISOString()));

      if (due) {
        const result = await chargeInvoice(i.id, { now });
        if (result.ok) {
          out.charged.push({ invoice_id: i.id, number: i.number, amount_cents: result.amount_cents });
          // Somebody whose card was charged is told, whatever the setting
          // for invoices nobody has paid yet.
          await sendInvoice(i.id, { paid: true, card: result.card });
        } else if (!result.transient) {
          out.failed.push({ invoice_id: i.id, number: i.number, error: result.error, retry_on: result.retry_on });
          await sendFailure(result.invoice, { card: result.card, reason: result.error, retryOn: result.retry_on });
        }
        continue;
      }
      // Not being charged, and not yet told: here is your invoice. One that
      // autopay is between attempts on has had the failure notice instead.
      if (emails && !i.notified_at && (i.issued_at ?? '') >= emailsFrom && !(autopay && i.pay_attempts > 0)) {
        const sent = await sendInvoice(i.id);
        if (sent.sent) out.emailed.push({ invoice_id: i.id, number: i.number });
      }
    } catch (err) {
      out.errors.push({ invoice_id: i.id, number: i.number, error: String(err.message ?? err) });
    }
  }
  return out;
}

// -------------------------------------------------------------- refunds ---

const refundedOn = (paymentId) =>
  -(db.prepare('SELECT coalesce(sum(amount_cents), 0) AS n FROM payments WHERE refunds_payment_id = ?').get(paymentId).n || 0);

/**
 * Writes a refund down: a payment of a negative amount against the same
 * invoice, which is then owed again if it had been settled.
 */
function recordRefund(payment, { amountCents, processorId }) {
  db.prepare(
    `INSERT INTO payments (tenant_id, invoice_id, amount_cents, method, reference, processor_id, processor, refunds_payment_id)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run(payment.tenant_id, payment.invoice_id, -amountCents, 'refund', processorId, processorId, payment.processor ?? '', payment.id);
  if (payment.invoice_id) {
    const invoice = invoiceOf(payment.invoice_id);
    if (invoice?.status === 'paid' && outstandingOnInvoice(invoice.id) > 0) {
      db.prepare(`UPDATE invoices SET status = 'open', paid_at = NULL WHERE id = ?`).run(invoice.id);
    }
  }
}

/** Sends money back to the card a payment was made with: all of it, or part. */
export async function refundPayment(paymentId, { amountCents } = {}) {
  const payment = db.prepare('SELECT * FROM payments WHERE id = ?').get(paymentId);
  if (!payment) throw new HttpError(404, 'Payment not found');
  if (!payment.processor_id || payment.amount_cents <= 0 || payment.method !== 'card') {
    throw new HttpError(409, 'Only a card payment taken through the portal can be refunded from here.');
  }
  // The money is wherever it was taken. A processor the portal is no longer
  // connected to still has it, and is the only place it can be sent back from.
  const d = paymentProcessor();
  if (payment.processor && payment.processor !== d?.name) {
    throw new HttpError(
      409,
      `That payment was taken through ${payment.processor}, which this portal is no longer connected to. `
        + `Refund it in ${payment.processor}'s own dashboard; the invoice here is not changed by that, so adjust it by hand.`,
    );
  }
  if (!d) driver();
  const already = refundedOn(payment.id);
  const left = payment.amount_cents - already;
  const amount = amountCents ?? left;
  if (left <= 0) throw new HttpError(409, 'That payment has already been refunded in full');
  if (!Number.isInteger(amount) || amount <= 0 || amount > left) {
    throw new HttpError(422, `Refund between $0.01 and $${(left / 100).toFixed(2)}, which is what is left of that payment`);
  }

  let refund;
  try {
    refund = await d.refund({ paymentId: payment.processor_id, amountCents: amount, idempotencyKey: `refund-${payment.id}-${already}-${amount}` });
  } catch (err) {
    if (err instanceof ProcessorError) throw new HttpError(err.retryable ? 502 : 409, `The refund was not made: ${err.message}`);
    throw err;
  }
  db.transaction(() => {
    // The processor's own notice of this refund can arrive before its
    // answer to the request does, and will have written it down already.
    if (refundedOn(payment.id) >= already + amount) return;
    recordRefund(payment, { amountCents: refund.amountCents ?? amount, processorId: refund.id });
  })();
  return { refund_id: refund.id, amount_cents: amount, invoice: payment.invoice_id ? invoiceOf(payment.invoice_id) : null };
}

// ----------------------------------------------------------------- cards ---

/** Forgets a card, here and at the processor. The last one takes autopay with it. */
export async function removeCard(card) {
  const d = paymentProcessor();
  // Only the processor that holds a card can be asked to forget it. One
  // saved with a processor the portal no longer talks to is forgotten here.
  if (card.processor_id && d && card.processor === d.name) {
    try {
      await d.detachCard(card.processor_id);
    } catch (err) {
      // Already gone at the processor is the outcome that was wanted.
      if (!(err instanceof ProcessorError) || !err.missing) throw err;
    }
  }
  db.transaction(() => {
    db.prepare('DELETE FROM payment_methods WHERE id = ?').run(card.id);
    const next = cardOnFile(card.tenant_id);
    if (!next) db.prepare('UPDATE tenants SET autopay = 0 WHERE id = ?').run(card.tenant_id);
    else if (card.is_default) db.prepare('UPDATE payment_methods SET is_default = 1 WHERE id = ?').run(next.id);
  })();
}

// ---------------------------------------------------------------- notices ---

/**
 * Acts on a notice from the processor, already verified as the processor's.
 *
 * Every branch is safe to run twice, and a notice is marked as handled only
 * after it has been -- so one that failed halfway is done again when the
 * processor resends it, rather than skipped as already seen.
 */
export async function handleProcessorEvent(event) {
  const d = paymentProcessor();
  if (!d) return { handled: false, reason: 'no processor' };
  const e = d.normalizeEvent(event);
  if (!e.id) return { handled: false, reason: 'no event id' };
  if (db.prepare('SELECT 1 FROM processor_events WHERE id = ?').get(e.id)) return { handled: false, reason: 'already handled' };

  let result = { handled: true, type: e.type };
  switch (e.type) {
    case 'checkout': {
      // The session in the notice has no card on it for a saved card, so it
      // is read again from the processor -- which is also what stops a
      // notice being believed about anything but which session to look at.
      const outcome = await settleCheckout(d, await d.getCheckout(e.checkout.id));
      result = { ...result, ...outcome };
      break;
    }
    case 'payment_succeeded': {
      if (!e.invoiceId && !e.tenantId) break;
      const { applied } = applyPayment({ invoiceId: e.invoiceId, tenantId: e.tenantId, amountCents: e.amountCents, processorId: e.paymentId, processor: d.name });
      result.applied = applied;
      break;
    }
    case 'payment_failed': {
      // What autopay tried is recorded where it was tried. This is for a
      // failure on the payment page, so the invoice says why it is unpaid.
      const invoice = e.invoiceId ? invoiceOf(e.invoiceId) : null;
      if (invoice && (invoice.status === 'open' || invoice.status === 'overdue') && !invoice.pay_attempts) {
        db.prepare('UPDATE invoices SET pay_error = ? WHERE id = ?').run(String(e.message).slice(0, 300), invoice.id);
      }
      break;
    }
    case 'refunded': {
      const payment = db.prepare('SELECT * FROM payments WHERE processor_id = ?').get(e.paymentId ?? '');
      if (!payment) break;
      const missing = e.refundedCents - refundedOn(payment.id);
      if (missing > 0) {
        db.transaction(() => recordRefund(payment, { amountCents: missing, processorId: `refund:${e.paymentId}:${e.refundedCents}` }))();
        audit(null, {
          action: 'payment.refunded',
          entity: 'payment',
          entityId: payment.id,
          tenantId: payment.tenant_id,
          detail: { amount_cents: missing, made: 'at the processor', invoice_id: payment.invoice_id },
        });
      }
      break;
    }
    case 'dispute': {
      const payment = db.prepare('SELECT * FROM payments WHERE processor_id = ?').get(e.paymentId ?? '');
      if (!payment) break;
      if (payment.invoice_id) {
        db.prepare('UPDATE invoices SET pay_error = ? WHERE id = ?').run(
          `Disputed with the cardholder's bank${e.reason ? ` (${String(e.reason).replace(/_/g, ' ')})` : ''}. Answer it in the processor's dashboard.`,
          payment.invoice_id,
        );
      }
      audit(null, {
        action: 'payment.disputed',
        entity: 'payment',
        entityId: payment.id,
        tenantId: payment.tenant_id,
        detail: { amount_cents: e.amountCents, reason: e.reason, invoice_id: payment.invoice_id },
      });
      break;
    }
    default:
      result = { handled: false, reason: 'not acted on', type: e.raw_type };
  }
  db.prepare('INSERT OR IGNORE INTO processor_events (id, type) VALUES (?, ?)').run(e.id, e.raw_type);
  return result;
}
