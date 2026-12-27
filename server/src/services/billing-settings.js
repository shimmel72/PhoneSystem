import { db } from '../db/index.js';

/**
 * The collection switches the platform sets from the portal.
 *
 * Billing's other settings live in the server's settings file (TAX_RATE,
 * BILLING_AUTO, INVOICE_EMAILS and the rest), which is right for how a server
 * behaves and wrong for these: the words on how to pay are a paragraph with a
 * bank's details in it, and whether a late customer is chased is the owner's
 * business decision, made and changed from the screen where the invoices
 * are, by the person who decides it -- not by whoever can edit a file on the
 * server and restart it.
 *
 * Every one of them that reaches a customer is off, or empty, until somebody
 * changes it. A server updated to this emails no customer, charges nobody a
 * fee and restricts nobody's calling, and an untouched account is billed
 * exactly as it was.
 *
 * Each switch also remembers the day it was last turned on (`*_since`), and
 * acts only on invoices issued from that day. Turning reminders on does not
 * start chasing a year of arrears that went out before anybody said the
 * customer would be chased, and turning invoice emails on does not send
 * everybody every bill they already have.
 */

export const DEFAULT_REMINDER_DAYS = [3, 10, 20];

export const DEFAULTS = Object.freeze({
  // Email each invoice as it is issued, with the invoice as a PDF attached
  // and the remittance words below on it.
  invoice_emails: false,
  // How to pay: payee, address, bank details, "pay by" text. Free text,
  // printed on the PDF and in the invoice and reminder emails of accounts
  // whose bill comes from the platform. Never a secret: it goes to every
  // customer.
  remittance: '',
  // Past-due reminders, each sent once, so many days after the due date.
  reminders: false,
  reminder_days: DEFAULT_REMINDER_DAYS,
  // A late fee, once per invoice, so many days after the due date: a fixed
  // amount or a percentage of what is still owed on it. Added to the
  // account's next invoice as a one-time charge.
  late_fee: false,
  late_fee_kind: 'fixed',
  late_fee_cents: 0,
  late_fee_pct: 0,
  late_fee_days: 15,
  // Restricting an account's calling on its own: a notice so many days
  // after the due date, and the restriction so many days after the notice
  // went, if it is still not paid.
  auto_restrict: false,
  restrict_notice_days: 30,
  restrict_grace_days: 7,
  // Contract terms nearly up (services/contracts.js). The provider's own
  // reminder is the one thing here that starts on: it goes to the people
  // running this platform, about contracts they wrote down themselves. The
  // customer is told only when this is turned on, in the owner's own words --
  // what may be said about a contract that renews is a lawyer's question.
  contract_reminders: true,
  contract_customer_emails: false,
  contract_words: '',
});

/** The switches that carry a "since" date. */
const DATED = ['invoice_emails', 'reminders', 'late_fee', 'auto_restrict'];

const int = (v, min, max, dflt) => (Number.isInteger(v) && v >= min && v <= max ? v : dflt);
const num = (v, min, max, dflt) => (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : dflt);
const bool = (v) => v === true;

/**
 * One stored value made safe to act on. A row somebody edited by hand into
 * nonsense reads as the default rather than stopping the hourly run -- and
 * the default is always the one that does nothing.
 */
function clean(key, value) {
  const d = DEFAULTS[key];
  switch (key) {
    case 'invoice_emails':
    case 'reminders':
    case 'late_fee':
    case 'auto_restrict':
    case 'contract_customer_emails':
      return bool(value);
    case 'contract_reminders':
      return value !== false;
    case 'contract_words':
    case 'remittance':
      // Lines, because it is an address: a payee, a street, a town. One kind
      // of line break, whatever the browser or a paste brought with it, so the
      // PDF and the emails break it where the person did.
      return typeof value === 'string' ? value.replace(/\r\n?|[\u0085\u2028\u2029]/g, '\n').slice(0, 2000) : d;
    case 'reminder_days': {
      if (!Array.isArray(value)) return d;
      const days = [...new Set(value.filter((n) => Number.isInteger(n) && n >= 1 && n <= 365))].sort((a, b) => a - b);
      return days.slice(0, 6);
    }
    case 'late_fee_kind':
      return value === 'percent' ? 'percent' : 'fixed';
    case 'late_fee_cents':
      return int(value, 0, 1_000_000, d);
    case 'late_fee_pct':
      return num(value, 0, 25, d);
    case 'late_fee_days':
      return int(value, 1, 365, d);
    case 'restrict_notice_days':
      return int(value, 1, 365, d);
    case 'restrict_grace_days':
      return int(value, 1, 90, d);
    default:
      return undefined;
  }
}

/** Every setting, with the day each switch was turned on. */
export function billingSettings() {
  const out = { ...DEFAULTS, reminder_days: [...DEFAULT_REMINDER_DAYS] };
  for (const key of DATED) out[`${key}_since`] = null;
  let rows = [];
  try {
    rows = db.prepare('SELECT key, value FROM billing_settings').all();
  } catch {
    // A database from before the table, read by something that runs before
    // migrate (a script): every default, which is everything off.
    return out;
  }
  for (const { key, value } of rows) {
    let parsed;
    try {
      parsed = JSON.parse(value);
    } catch {
      continue;
    }
    if (key.endsWith('_since') && DATED.includes(key.slice(0, -6))) {
      out[key] = typeof parsed === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed) ? parsed : null;
      continue;
    }
    const v = clean(key, parsed);
    if (v !== undefined) out[key] = v;
  }
  // A switch with no day recorded is treated as off: there would be no way
  // to tell which invoices it was turned on for.
  for (const key of DATED) if (out[key] && !out[`${key}_since`]) out[key] = false;
  return out;
}

/**
 * Changes some settings. Only the keys given; the rest stay as they were.
 * A switch going from off to on records today as the day it applies from.
 * Returns what changed, for the audit log, and the settings as they now are.
 */
export function saveBillingSettings(patch, { by = '', today = new Date().toISOString().slice(0, 10) } = {}) {
  const before = billingSettings();
  const changed = {};
  const write = db.prepare(
    `INSERT INTO billing_settings (key, value, updated_at, updated_by) VALUES (?, ?, datetime('now'), ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
  );
  db.transaction(() => {
    for (const [key, raw] of Object.entries(patch)) {
      if (!(key in DEFAULTS)) continue;
      const value = clean(key, raw);
      if (value === undefined) continue;
      if (JSON.stringify(value) === JSON.stringify(before[key])) continue;
      write.run(key, JSON.stringify(value), by);
      changed[key] = { from: before[key], to: value };
      if (DATED.includes(key) && value === true && before[key] !== true) {
        write.run(`${key}_since`, JSON.stringify(today), by);
      }
    }
  })();
  return { changed, settings: billingSettings() };
}
