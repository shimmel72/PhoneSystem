import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { billingSettings } from './billing-settings.js';
import { localDate, outstandingOnInvoice } from './billing.js';
import { addCharge, creditBalance, daysBetween } from './account-billing.js';
import { brandForTenant, isWholesale } from './branding.js';
import { invoiceReminderEmail, callingRestrictedEmail } from './email-templates.js';
import { mailer } from './mailer.js';
import { payUrl, send } from './payments.js';
import { invoicePdf, remittanceFor } from './invoice-pdf.js';
import { configurationTouched } from './auto-apply.js';

/**
 * Chasing what is owed: reminders, a late fee, and restricting calling.
 *
 * All of it is the owner's to turn on (services/billing-settings.js), and all
 * of it is off until they do. With every switch off the hourly run here does
 * one thing, which is also safe with them off: it lifts a restriction from an
 * account that has paid.
 *
 * Each switch acts only on invoices made by the billing run or a person
 * since it was turned on (an invoice's `origin` is set, and it was issued on
 * or after that day). An account that owes on an older bill is chased by a
 * person, as it was before.
 *
 * Nothing is done twice. What was done is a row in billing_notices, unique by
 * invoice, kind and step, and the row is claimed *before* the thing is done:
 * a message is sent only by the run whose insert made the row, so two runs
 * at once cannot both send it, and neither can add a second late fee. A
 * send that did not go for a reason that may pass (the mail server is down,
 * or refuses all mail until its own settings are fixed) gives the row back
 * for the next run. A run stopped between the mail server taking a message
 * and the row being finished leaves the claim in place, so that message is
 * not sent again: a reminder missed is better than the same one twice.
 *
 * Nobody is chased for nothing. An invoice is left alone once it is paid,
 * once the account's credit would cover what is left on it, and once the
 * account is cancelled.
 *
 * Restricted calling is a flag on the account (tenants.calling_restricted),
 * deliberately not a status: 'suspended' keeps meaning what it meant, and a
 * restricted account is billed, signs in and takes calls exactly as before.
 * What it changes is in the dialplan (services/asterisk.js): calls its phones
 * place to outside numbers are refused with a short recording, while 911,
 * 933, 988 and 711 -- and every call coming in, and voicemail -- carry on.
 */

const RUN = 'collections run';

/** The one-line reason a restriction gives, in the words staff read. */
const reasonFor = (invoice) => `Invoice ${invoice.number} unpaid`;

const noticeOf = (invoiceId, kind) =>
  db.prepare('SELECT * FROM billing_notices WHERE invoice_id = ? AND kind = ? ORDER BY step DESC, id DESC LIMIT 1').get(invoiceId, kind);

/**
 * Writes down that something was done about an invoice. False when it was
 * already written -- by another run that got there first -- in which case
 * the caller does not do it again.
 */
function note(invoice, kind, { step = 0, sent = false, to = '', detail = '', chargeId = null, now = new Date() } = {}) {
  // Stamped with the run's own clock, not the database's: the grace before a
  // restriction is counted from this, and a run given a day must count from
  // that day.
  const stamp = now.toISOString().slice(0, 19).replace('T', ' ');
  const info = db
    .prepare(
      `INSERT OR IGNORE INTO billing_notices (tenant_id, invoice_id, kind, step, sent, sent_to, detail, charge_id, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    )
    .run(invoice.tenant_id, invoice.id, kind, step, sent ? 1 : 0, to, String(detail).slice(0, 300), chargeId, stamp);
  return info.changes > 0;
}

/**
 * Whether a send's outcome is final: it went, there is nobody to send it
 * to, or the mail server refused that address by name (a bounce, which
 * would be refused again). Not a mail server that is down, and not one that
 * refuses every message for a fault of its own -- a sending domain not
 * verified, a wrong password, an SES sandbox. Those answer 5xx too, but they
 * are fixed on this side, and counting them as final would use up that
 * reminder, or the final notice, for every overdue invoice on the platform
 * in a single hourly run.
 */
const settled = (r) => r.sent || r.reason === 'no billing address' || Boolean(r.bounced);

/**
 * What a claimed row says until the send it was claimed for comes back. It
 * is replaced within seconds; it stays only when the server stopped in
 * between, and then the message is not sent again in case it went.
 */
const SENDING = 'sending, or the server stopped while it was being sent';

/**
 * Sends one reminder or notice at most once, by claiming its row first.
 *
 * Nothing is awaited between the check the caller made and the claim, and
 * the database answers synchronously, so of two runs that both reach here
 * only one makes the row; the other gets null and sends nothing. The row is
 * then finished with the outcome, or given back if the send may work later.
 * Returns the send's result, or null when another run has it.
 */
async function sendOnce(invoice, kind, { step = 0, now, held, detail = () => '' }, sendIt) {
  if (!note(invoice, kind, { step, detail: SENDING, now })) return null;
  const mine = [invoice.id, kind, step, SENDING];
  let result;
  try {
    result = await sendIt();
  } catch (err) {
    db.prepare('DELETE FROM billing_notices WHERE invoice_id = ? AND kind = ? AND step = ? AND detail = ?').run(...mine);
    throw err;
  }
  if (settled(result)) {
    db.prepare(
      'UPDATE billing_notices SET sent = ?, sent_to = ?, detail = ? WHERE invoice_id = ? AND kind = ? AND step = ? AND detail = ?',
    ).run(result.sent ? 1 : 0, result.to ?? '', String(result.sent ? detail() : result.reason).slice(0, 300), ...mine);
  } else {
    db.prepare('DELETE FROM billing_notices WHERE invoice_id = ? AND kind = ? AND step = ? AND detail = ?').run(...mine);
    held.push({ invoice_id: invoice.id, number: invoice.number, kind, reason: result.reason });
  }
  return result;
}

// One run at a time in this process. The hourly sweep does not wait for the
// last one, and a mail server slow to answer can make a run outlast the
// hour; the next simply skips, and the claims above cover a second process.
let running = false;

const addDays = (iso, n) => {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};

/** The day a stored UTC time fell on where the account is. */
const dayOf = (stamp, timezone) => localDate(timezone, new Date(`${String(stamp).replace(' ', 'T')}Z`));

// ---------------------------------------------------------- the messages ---

function attachmentFor(invoice) {
  try {
    return invoicePdf(invoice.id);
  } catch (err) {
    console.error(`[billing] could not make the PDF of ${invoice.number}: ${err.message}`);
    return null;
  }
}

async function sendReminder(invoice, tenant, { daysLate, balanceCents, restrictOn = '', lateFee = null }) {
  const { brand } = brandForTenant(tenant.id);
  return send(
    tenant,
    invoiceReminderEmail(invoice, {
      tenant,
      brand,
      payUrl: payUrl(invoice),
      daysLate,
      balanceCents,
      remittance: remittanceFor(brand),
      attachment: attachmentFor(invoice),
      restrictOn,
      lateFee,
    }),
  );
}

/** What an account owes on invoices past their due date, one line each. */
export function overdueFor(tenant, now = new Date()) {
  const today = localDate(tenant.timezone, now);
  return db
    .prepare(`SELECT * FROM invoices WHERE tenant_id = ? AND status IN ('open','overdue') AND due_date < ? ORDER BY due_date, id`)
    .all(tenant.id, today)
    .map((i) => ({ id: i.id, number: i.number, due_date: i.due_date, total_cents: i.total_cents, balance_cents: outstandingOnInvoice(i.id) }))
    .filter((i) => i.balance_cents > 0);
}

async function tellRestricted(tenant, now) {
  const invoices = overdueFor(tenant, now);
  const { brand } = brandForTenant(tenant.id);
  const base = process.env.PUBLIC_BASE_URL ? `${String(process.env.PUBLIC_BASE_URL).replace(/\/+$/, '')}/billing` : '';
  return send(
    tenant,
    callingRestrictedEmail({
      tenant,
      brand,
      balanceCents: invoices.reduce((t, i) => t + i.balance_cents, 0),
      invoices,
      payUrl: base,
      remittance: remittanceFor(brand),
    }),
  );
}

// ------------------------------------------------------------ restricting ---

/**
 * Restricts an account's outgoing calls. By staff (`by` is who) or by the
 * run ('auto'). The switch picks it up with the next sync, within a minute.
 */
export async function restrictAccount(tenantId, { by, reason = '', notify = false, now = new Date() } = {}) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(Number(tenantId));
  if (!tenant) throw new HttpError(404, 'Tenant not found');
  if (tenant.status === 'cancelled') {
    throw new HttpError(409, `${tenant.name} is cancelled, so it has no calling to restrict.`);
  }
  if (tenant.calling_restricted) {
    return { tenant, changed: false, notified: null };
  }
  db.prepare(
    `UPDATE tenants SET calling_restricted = 1, restricted_at = datetime('now'), restricted_by = ?, restricted_reason = ?
      WHERE id = ? AND calling_restricted = 0`,
  ).run(String(by || ''), String(reason).slice(0, 200), tenant.id);
  configurationTouched();
  const after = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenant.id);
  let notified = null;
  if (notify) {
    notified = await tellRestricted(after, now);
    if (!notified.sent) console.log(`[billing] ${tenant.name} was restricted but not told: ${notified.reason}`);
  }
  return { tenant: after, changed: true, notified };
}

/** Lifts a restriction. Everything is as it was the moment the switch has the change. */
export function liftRestriction(tenantId) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(Number(tenantId));
  if (!tenant) throw new HttpError(404, 'Tenant not found');
  if (!tenant.calling_restricted) return { tenant, changed: false };
  db.prepare(
    `UPDATE tenants SET calling_restricted = 0, restricted_at = NULL, restricted_by = '', restricted_reason = '' WHERE id = ?`,
  ).run(tenant.id);
  configurationTouched();
  return { tenant: db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenant.id), changed: true, was: tenant };
}

/**
 * Whether a restricted account has paid, so its calling comes back.
 *
 * Paid means nothing past its due date is still owed beyond the account's
 * credit. That is enough for a restriction the run made. One a person made
 * may have had a reason besides an overdue bill -- the account may have
 * owed nothing past due at the time -- so it is lifted by payment only when
 * money, or credit, has actually been put against the account since: never
 * on the same hour it was set because the books happened to be square.
 */
export function paidUp(tenant, now = new Date()) {
  if (!tenant?.calling_restricted) return false;
  const owed = overdueFor(tenant, now).reduce((t, i) => t + i.balance_cents, 0);
  if (owed > creditBalance(tenant.id)) return false;
  if (tenant.restricted_by === 'auto') return true;
  const since = tenant.restricted_at ?? '';
  return Boolean(
    db
      .prepare(`SELECT 1 FROM payments WHERE tenant_id = ? AND status = 'succeeded' AND amount_cents > 0 AND created_at >= ? LIMIT 1`)
      .get(tenant.id, since),
  );
}

/** Lifts the restriction on one account if it has paid. Called after a payment is recorded, and by the run. */
export function liftIfPaid(tenantId, { now = new Date(), req = null } = {}) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(Number(tenantId));
  if (!tenant || !paidUp(tenant, now)) return false;
  const { changed, was } = liftRestriction(tenant.id);
  if (changed) {
    audit(req, {
      action: 'tenant.calling_unrestricted',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: { name: tenant.name, why: 'paid', restricted_by: was.restricted_by, restricted_at: was.restricted_at, by: req ? undefined : RUN },
    });
  }
  return changed;
}

// --------------------------------------------------------------- the run ---

/**
 * The hourly pass. Returns what it did, for the log.
 *
 * Order matters in one place: a restriction is lifted before anything is
 * sent, so an account that paid this hour is not told in the same hour that
 * it is about to be restricted.
 */
export async function runDunning({ now = new Date() } = {}) {
  if (running) {
    console.log('[billing] collections run skipped: the previous one is still going');
    return { reminded: [], fees: [], notices: [], restricted: [], lifted: [], errors: [], held: [], busy: true };
  }
  running = true;
  try {
    const out = await dunning(now);
    // Said once a run, not once an invoice: the cause is nearly always one
    // mail setting, and the same line for every overdue bill buries it.
    if (out.held.length) {
      console.log(
        `[billing] ${out.held.length} reminder(s) or notice(s) not sent, to be tried again next run: ${out.held[0].reason}`,
      );
    }
    return out;
  } finally {
    running = false;
  }
}

async function dunning(now) {
  const out = { reminded: [], fees: [], notices: [], restricted: [], lifted: [], errors: [], held: [] };

  for (const t of db.prepare('SELECT id, name FROM tenants WHERE calling_restricted = 1').all()) {
    try {
      if (liftIfPaid(t.id, { now })) out.lifted.push({ tenant_id: t.id, name: t.name });
    } catch (err) {
      out.errors.push({ tenant_id: t.id, error: String(err.message ?? err) });
    }
  }

  const s = billingSettings();
  if (!s.reminders && !s.late_fee && !s.auto_restrict) return out;
  // Mail that cannot be sent at all is not a reason to restrict anybody, and
  // a reminder that was never sent is not recorded: both wait for mail.
  const mailUp = mailer().configured;

  const rows = db
    .prepare(
      `SELECT i.* FROM invoices i JOIN tenants t ON t.id = i.tenant_id
        WHERE i.status IN ('open','overdue') AND i.origin != '' AND t.status != 'cancelled'
        ORDER BY i.due_date, i.id LIMIT 2000`,
    )
    .all();
  const tenantOf = db.prepare('SELECT * FROM tenants WHERE id = ?');

  for (const invoice of rows) {
    try {
      const tenant = tenantOf.get(invoice.tenant_id);
      const today = localDate(tenant.timezone, now);
      const daysLate = daysBetween(invoice.due_date, today);
      if (daysLate < 1) continue;
      const owed = outstandingOnInvoice(invoice.id);
      if (owed <= 0) continue;
      // Credit the account already has that would cover it: somebody applies
      // it, nobody is chased for it.
      if (creditBalance(tenant.id) >= owed) continue;
      const issued = invoice.issued_at ?? '';

      // The late fee first, so a reminder sent in the same hour is not
      // promising a fee that has already been added.
      if (s.late_fee && s.late_fee_since && issued >= s.late_fee_since && daysLate >= s.late_fee_days && !noticeOf(invoice.id, 'late_fee')) {
        const fee = s.late_fee_kind === 'percent' ? Math.round((owed * s.late_fee_pct) / 100) : s.late_fee_cents;
        if (fee > 0) {
          // Whoever bills the account keeps it. A wholesale reseller bills its
          // own customers and collects from them, so the fee is theirs in full
          // (nothing of it is the platform's); where the platform bills --
          // its own accounts, Co-Op and revenue share -- it is the platform's,
          // and a Co-Op reseller's margin is not paid on it.
          const reseller = db.prepare('SELECT * FROM resellers WHERE id = ?').get(tenant.reseller_id);
          db.transaction(() => {
            if (!note(invoice, 'late_fee', { detail: `${daysLate} days past due`, now })) return;
            const charge = addCharge(tenant.id, {
              description: `Late fee: invoice ${invoice.number}, ${daysLate} days past due`,
              unitCents: fee,
              taxable: false,
              wholesaleCents: isWholesale(reseller) ? 0 : fee,
              by: RUN,
            });
            db.prepare(`UPDATE billing_notices SET charge_id = ? WHERE invoice_id = ? AND kind = 'late_fee'`).run(charge.id, invoice.id);
            out.fees.push({ invoice_id: invoice.id, number: invoice.number, amount_cents: fee, charge_id: charge.id });
            audit(null, {
              action: 'charge.added',
              entity: 'billing_charge',
              entityId: charge.id,
              tenantId: tenant.id,
              detail: { description: charge.description, amount_cents: fee, late_fee: true, invoice: invoice.number, by: RUN },
            });
          })();
        }
      }

      // Reminders: the latest one due that has not gone. One that was missed
      // (the server was down on the day) is not sent late as well.
      if (s.reminders && s.reminders_since && issued >= s.reminders_since && mailUp) {
        const step = s.reminder_days.filter((d) => d <= daysLate).pop();
        const last = noticeOf(invoice.id, 'reminder');
        if (step && (!last || last.step < step)) {
          const lateFee = s.late_fee && s.late_fee_since && issued >= s.late_fee_since && daysLate < s.late_fee_days
            ? {
                amount_cents: s.late_fee_kind === 'percent' ? Math.round((owed * s.late_fee_pct) / 100) : s.late_fee_cents,
                on: addDays(invoice.due_date, s.late_fee_days),
              }
            : null;
          const result = await sendOnce(invoice, 'reminder', { step, now, held: out.held }, () =>
            sendReminder(invoice, tenant, { daysLate, balanceCents: owed, lateFee: lateFee?.amount_cents > 0 ? lateFee : null }),
          );
          if (result?.sent) out.reminded.push({ invoice_id: invoice.id, number: invoice.number, step });
        }
      }

      if (s.auto_restrict && s.auto_restrict_since && issued >= s.auto_restrict_since) {
        const notice = noticeOf(invoice.id, 'restrict_notice');
        if (!notice && daysLate >= s.restrict_notice_days && mailUp) {
          // The notice. Restriction is counted from the day it went, never
          // from a notice that could not be delivered.
          const restrictOn = addDays(today, s.restrict_grace_days);
          const result = await sendOnce(
            invoice,
            'restrict_notice',
            { now, held: out.held, detail: () => `restrict on ${restrictOn}` },
            () => sendReminder(invoice, tenant, { daysLate, balanceCents: owed, restrictOn }),
          );
          if (result?.sent) out.notices.push({ invoice_id: invoice.id, number: invoice.number, restrict_on: restrictOn });
        } else if (
          notice?.sent &&
          daysBetween(dayOf(notice.created_at, tenant.timezone), today) >= s.restrict_grace_days &&
          // Once per invoice, whether or not the account was restricted
          // already: if somebody lifts it by hand while this invoice is still
          // owed, that decision stands.
          note(invoice, 'restricted', { detail: reasonFor(invoice), now }) &&
          !tenant.calling_restricted
        ) {
          await restrictAccount(tenant.id, { by: 'auto', reason: reasonFor(invoice), notify: true, now });
          audit(null, {
            action: 'tenant.calling_restricted',
            entity: 'tenant',
            entityId: tenant.id,
            tenantId: tenant.id,
            detail: { name: tenant.name, reason: reasonFor(invoice), invoice: invoice.number, owed_cents: owed, by: RUN },
          });
          out.restricted.push({ tenant_id: tenant.id, name: tenant.name, invoice: invoice.number });
        }
      }
    } catch (err) {
      out.errors.push({ invoice_id: invoice.id, number: invoice.number, error: String(err.message ?? err) });
    }
  }
  return out;
}

/**
 * What collections has done and would do for one account: whether it is
 * restricted and why, whether its billing mail is bouncing, and the
 * reminders and notices each of its invoices has had.
 */
export function collectionsFor(tenant) {
  const notices = db
    .prepare(
      `SELECT n.kind, n.step, n.sent, n.created_at, n.detail, i.number
         FROM billing_notices n JOIN invoices i ON i.id = n.invoice_id
        WHERE n.tenant_id = ? ORDER BY n.id DESC LIMIT 50`,
    )
    .all(tenant.id);
  return {
    restricted: Boolean(tenant.calling_restricted),
    restricted_at: tenant.restricted_at ?? null,
    restricted_by: tenant.restricted_by ?? '',
    restricted_reason: tenant.restricted_reason ?? '',
    notices,
  };
}
