import { db } from '../db/index.js';
import { addMonths, localDate } from './billing.js';
import { daysBetween } from './account-billing.js';
import { billingSettings } from './billing-settings.js';
import { alertRecipients } from './ceiling-alerts.js';
import { brandForTenant, isWholesale } from './branding.js';
import { contractCustomerEmail, contractsEndingEmail } from './email-templates.js';
import { mailer } from './mailer.js';
import { send } from './payments.js';

/**
 * Where an account stands on the contract it was sold on, and telling people
 * before its term is up.
 *
 * Nothing here changes an account. When a term is up the account is "out of
 * term" and that is all: its phones work, it is billed as it was, and it
 * stays like that until somebody writes down a new contract or cancels it. A
 * contract renews by itself only when somebody ticked that on the account,
 * because the signed contract says so -- and then what renews is the term
 * shown and reminded about, not a price or a service.
 */

/** How many days before a term is up people are told. */
export const REMIND_DAYS = [90, 60, 30];

const ISO = /^\d{4}-\d{2}-\d{2}$/;

/**
 * An account's contract today.
 *
 *   state    'none'         no start or no term recorded
 *            'monthly'      month to month: there is no term to run out
 *            'in_term'      inside its term
 *            'out_of_term'  the term is up and it does not renew by itself
 *   ends_on  the day the term is up: the first day it no longer covers
 *   renews   the months it renews for by itself, or null
 *   term     how many months the term it is in runs for
 *
 * Worked out each time from the start, the term and the renewal rather than
 * stored, so it cannot disagree with them after somebody corrects a date.
 */
export function contractState(tenant, now = new Date()) {
  const none = { state: 'none', ends_on: null, renews: null, term: null, days_left: null };
  const start = tenant?.contract_start;
  const months = tenant?.contract_term_months;
  if (months === 0) return { ...none, state: 'monthly' };
  if (!start || !ISO.test(start) || !Number.isInteger(months) || months < 0) return none;
  const renews = Number.isInteger(tenant.contract_renew_months) && tenant.contract_renew_months > 0 ? tenant.contract_renew_months : null;
  const today = localDate(tenant.timezone, now);
  let ends = addMonths(start, months);
  let term = months;
  // Each from the start rather than from the term before it, so a contract
  // that began on the 31st does not slide to the 28th after one February.
  // Bounded, for a start date typed centuries ago.
  for (let k = 1; renews && ends <= today && k < 2400; k += 1) {
    ends = addMonths(start, months + renews * k);
    term = renews;
  }
  const left = daysBetween(today, ends);
  return { state: left > 0 ? 'in_term' : 'out_of_term', ends_on: ends, renews, term, days_left: left };
}

/** The same, as the fields an account's record carries. */
export function contractFields(tenant, now = new Date()) {
  const c = contractState(tenant, now);
  return { contract_state: c.state, contract_ends_on: c.ends_on, contract_days_left: c.days_left };
}

/**
 * Which reminder is due: the latest one reached, or null.
 *
 * Only the latest, so a contract written down with 40 days to run is
 * mentioned once and not twice in the same hour. A step as long as the term
 * itself is left out: a contract that renews every month would otherwise be
 * "nearly up" every day of its life.
 */
export function dueStep(contract) {
  if (contract.state !== 'in_term') return null;
  const steps = REMIND_DAYS.filter((d) => contract.days_left <= d && d < contract.term * 30);
  return steps.length ? Math.min(...steps) : null;
}

/**
 * Who hears about an account's contract at its provider. A wholesale
 * reseller holds its customers' contracts, so the reminder is theirs alone;
 * where the platform holds them, the platform and whoever sold the account.
 */
function providerAddresses(tenant, reseller) {
  const { to } = alertRecipients(tenant.id);
  const own = String(reseller?.support_email ?? '').trim();
  return isWholesale(reseller) && own ? [own] : to;
}

/** Writes down that a reminder is being sent. False when it already was, by this run or another. */
function claim(tenantId, endsOn, step, audience) {
  return (
    db
      .prepare('INSERT OR IGNORE INTO contract_notices (tenant_id, ends_on, step, audience) VALUES (?,?,?,?)')
      .run(tenantId, endsOn, step, audience).changes > 0
  );
}
function finish(tenantId, endsOn, step, audience, { sent, to = '', detail = '' }) {
  db.prepare('UPDATE contract_notices SET sent = ?, sent_to = ?, detail = ? WHERE tenant_id = ? AND ends_on = ? AND step = ? AND audience = ?').run(
    sent ? 1 : 0, to, String(detail).slice(0, 300), tenantId, endsOn, step, audience,
  );
}
function release(tenantId, endsOn, step, audience) {
  db.prepare('DELETE FROM contract_notices WHERE tenant_id = ? AND ends_on = ? AND step = ? AND audience = ?').run(tenantId, endsOn, step, audience);
}

/** Whether this reminder, or a later one for the same term, is already dealt with. */
const told = (tenantId, endsOn, step, audience) =>
  Boolean(
    db
      .prepare('SELECT 1 FROM contract_notices WHERE tenant_id = ? AND ends_on = ? AND audience = ? AND step <= ? LIMIT 1')
      .get(tenantId, endsOn, audience, step),
  );

/** Said once per process rather than every hour. */
const said = new Set();
const once = (key) => (said.has(key) ? false : Boolean(said.add(key)));

let running = false;

/**
 * The hourly pass: 90, 60 and 30 days before a term is up, whoever provides
 * the account is told; and the customer too, only when the platform turned
 * that on and only for accounts the platform provides.
 *
 * Each reminder goes once. Its row is written before the message is sent, so
 * two runs cannot both send it, and taken back when the mail server could
 * not be reached, so the next run tries again. Everything one address is due
 * goes in one message: the first run after this is installed may find many
 * contracts, and that is one email and not many.
 */
export async function runContractReminders({ now = new Date() } = {}) {
  const out = { told: [], customers: [], errors: [] };
  if (running) return out;
  running = true;
  try {
    const settings = billingSettings();
    if (!settings.contract_reminders && !settings.contract_customer_emails) return out;
    const due = [];
    for (const tenant of db
      .prepare(`SELECT * FROM tenants WHERE status != 'cancelled' AND contract_start IS NOT NULL AND contract_term_months > 0 ORDER BY id`)
      .all()) {
      const contract = contractState(tenant, now);
      const step = dueStep(contract);
      if (step) due.push({ tenant, contract, step, reseller: db.prepare('SELECT * FROM resellers WHERE id = ?').get(tenant.reseller_id) });
    }
    if (!due.length) return out;
    if (!mailer().configured) {
      if (once('mail')) out.errors.push({ error: 'no mail transport is configured, so nobody is reminded of contract terms' });
      return out;
    }
    if (settings.contract_reminders) await tellProviders(due, out);
    if (settings.contract_customer_emails && settings.contract_words) await tellCustomers(due, settings, out);
    return out;
  } finally {
    running = false;
  }
}

async function tellProviders(due, out) {
  const batches = new Map();
  for (const d of due) {
    if (told(d.tenant.id, d.contract.ends_on, d.step, 'provider')) continue;
    const to = providerAddresses(d.tenant, d.reseller);
    if (!to.length) {
      if (once(`${d.tenant.id}|${d.contract.ends_on}`)) {
        out.errors.push({ tenant_id: d.tenant.id, error: 'no reseller support address and no ALERT_EMAIL, so nobody was told its contract term is nearly up' });
      }
      continue;
    }
    if (!claim(d.tenant.id, d.contract.ends_on, d.step, 'provider')) continue;
    const key = to.join(', ');
    if (!batches.has(key)) batches.set(key, []);
    batches.get(key).push(d);
  }
  for (const [to, list] of batches) {
    const link = process.env.PUBLIC_BASE_URL ? `${String(process.env.PUBLIC_BASE_URL).replace(/\/+$/, '')}/customers` : '';
    try {
      await mailer().send({
        to,
        ...contractsEndingEmail({
          contracts: list.map((d) => ({ account: d.tenant.name, endsOn: d.contract.ends_on, daysLeft: d.contract.days_left, renews: d.contract.renews })),
          link,
        }),
      });
      for (const d of list) finish(d.tenant.id, d.contract.ends_on, d.step, 'provider', { sent: true, to });
      out.told.push({ to, accounts: list.map((d) => d.tenant.name) });
    } catch (err) {
      for (const d of list) release(d.tenant.id, d.contract.ends_on, d.step, 'provider');
      out.errors.push({ error: `contract reminder to ${to} was not sent, and is tried again: ${String(err?.message ?? err)}` });
    }
  }
}

async function tellCustomers(due, settings, out) {
  for (const { tenant, contract, step, reseller } of due) {
    // Not a wholesale reseller's customers: their contract is with the
    // reseller, and the platform's words about it would be somebody else's.
    if (isWholesale(reseller)) continue;
    if (told(tenant.id, contract.ends_on, step, 'customer')) continue;
    if (!claim(tenant.id, contract.ends_on, step, 'customer')) continue;
    let result;
    try {
      result = await send(
        tenant,
        contractCustomerEmail({
          tenant,
          endsOn: contract.ends_on,
          renews: contract.renews,
          words: settings.contract_words,
          brand: brandForTenant(tenant.id).brand,
        }),
      );
    } catch (err) {
      result = { sent: false, reason: String(err?.message ?? err) };
    }
    if (result.sent || result.reason === 'no billing address' || result.bounced) {
      finish(tenant.id, contract.ends_on, step, 'customer', { sent: result.sent, to: result.to ?? '', detail: result.sent ? '' : result.reason });
      if (result.sent) out.customers.push({ tenant_id: tenant.id, name: tenant.name });
      else out.errors.push({ tenant_id: tenant.id, error: `the customer was not told its contract term is nearly up: ${result.reason}` });
    } else {
      release(tenant.id, contract.ends_on, step, 'customer');
      out.errors.push({ tenant_id: tenant.id, error: `the contract reminder was not sent, and is tried again: ${result.reason}` });
    }
  }
}
