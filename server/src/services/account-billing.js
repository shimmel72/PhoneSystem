import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { platformSetting } from '../lib/platform-settings.js';
import { addMonths, invoiceCovering, localDate, outstandingOnInvoice, payInvoice } from './billing.js';

/**
 * What an invoice carries besides the monthly service: one-time charges,
 * proration, account credits and usage.
 *
 * generateInvoice builds the monthly lines -- seats, numbers, the archive --
 * and asks this module for the rest. Every part of it is something a person
 * has to switch on or add for an account: a charge somebody added, a credit
 * somebody issued, proration turned on, a plan that bills
 * usage. An account nobody has done any of that to gets exactly the invoice
 * it got before this existed, which is the promise the live server is held
 * to.
 *
 * Money is whole cents throughout, as everywhere else. The only fractions are
 * a call's rated cost, which is stored that way and is rounded once, on the
 * line.
 */

// ------------------------------------------------------------------ dates ---

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** 2026-03-10 -> Mar 10, 2026, for a line a customer reads. */
export function longDate(iso) {
  const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
  return `${MONTHS[m - 1]} ${d}, ${y}`;
}

const dayNumber = (iso) => {
  const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
  return Date.UTC(y, m - 1, d) / 86_400_000;
};

/** Whole days from one date to another. */
export const daysBetween = (from, to) => dayNumber(to) - dayNumber(from);

const dayBefore = (iso) => new Date((dayNumber(iso) - 1) * 86_400_000).toISOString().slice(0, 10);

/** The day a stored UTC timestamp fell on where the account is. */
const localDay = (stamp, timezone) => {
  const at = new Date(`${String(stamp).replace(' ', 'T')}${/Z|[+-]\d\d:?\d\d$/.test(stamp) ? '' : 'Z'}`);
  return Number.isNaN(at.getTime()) ? String(stamp).slice(0, 10) : localDate(timezone, at);
};

/** A stored UTC timestamp as a number, for telling which of two came first. */
const momentOf = (stamp) => Date.parse(`${String(stamp).replace(' ', 'T')}${/Z|[+-]\d\d:?\d\d$/.test(stamp) ? '' : 'Z'}`);

const money = (cents) => `$${(cents / 100).toFixed(2)}`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Rows not yet taken by an invoice that counts. One taken by an invoice that
 * was voided is waiting again: voiding takes that bill back, and what was on
 * it belongs on the one that replaces it. One taken by an invoice that was
 * deleted was released when it was deleted (see deleteInvoice).
 */
const WAITING = `(invoice_id IS NULL OR invoice_id IN (SELECT id FROM invoices WHERE status = 'void'))`;

// --------------------------------------------------------------- settings ---

/**
 * Whether a seat added or removed part way through a period is charged or
 * credited for the days it was or was not there.
 *
 * Off unless the operator turns it on. Before this, a seat was billed as it
 * stood when the invoice was made -- one added on the 20th started on the
 * next bill, one removed on the 20th had been paid for in full -- and an
 * update that started prorating would change what every account is billed
 * without anybody having decided it should.
 *
 * BILLING_PRORATION in the server's settings file decides when it is there,
 * either way, exactly as it did when it was the only switch: a server that
 * has it prorates what it always did. Without it the portal's switch decides
 * (services/proration.js), and that one counts from the moment it was turned
 * on: `since` is that moment, and null means every waiting change counts.
 */
export function prorationMode() {
  const env = String(process.env.BILLING_PRORATION ?? '').trim();
  if (env) return { on: /^(true|on|yes|1)$/i.test(env), by: 'server', since: null };
  const since = platformSetting('billing_proration_since');
  // On with no moment recorded is off: there would be no telling which
  // changes it was turned on for.
  return { on: platformSetting('billing_proration') === '1' && Boolean(since), by: 'portal', since: since || null };
}

export const prorationOn = () => prorationMode().on;

// ------------------------------------------------------ one-time charges ---

/** An account's charges waiting for its next invoice, oldest first. */
export function pendingCharges(tenantId) {
  return db.prepare(`SELECT * FROM billing_charges WHERE tenant_id = ? AND ${WAITING} ORDER BY id`).all(Number(tenantId));
}

/** Pending and billed, for the account's billing history. */
export function chargesFor(tenantId, { limit = 100 } = {}) {
  const rows = db
    .prepare(
      `SELECT c.*, i.number AS invoice_number, i.status AS invoice_status
         FROM billing_charges c LEFT JOIN invoices i ON i.id = c.invoice_id
        WHERE c.tenant_id = ?
        ORDER BY c.id DESC LIMIT ?`,
    )
    .all(Number(tenantId), limit);
  return rows.map((c) => ({
    ...c,
    taxable: Boolean(c.taxable),
    amount_cents: c.quantity * c.unit_cents,
    pending: c.invoice_id === null || c.invoice_status === 'void' || c.invoice_status === null,
  }));
}

/**
 * Adds a one-time charge to an account's next invoice.
 *
 * `wholesaleCents` is what the whole charge is worth to the platform, for the
 * Co-Op margin: the caller decides it, because only the caller knows whose
 * charge it is.
 */
export function addCharge(tenantId, { description, quantity = 1, unitCents, taxable = true, wholesaleCents = 0, quoteId = null, by = '' }) {
  const info = db
    .prepare(
      `INSERT INTO billing_charges (tenant_id, description, quantity, unit_cents, taxable, wholesale_cents, quote_id, created_by)
       VALUES (?,?,?,?,?,?,?,?)`,
    )
    .run(Number(tenantId), description, quantity, unitCents, taxable ? 1 : 0, wholesaleCents, quoteId, by);
  return db.prepare('SELECT * FROM billing_charges WHERE id = ?').get(info.lastInsertRowid);
}

/**
 * Removes a charge that has not been billed.
 *
 * Once it is on an invoice it is part of a bill somebody was sent, and taking
 * it off is done to the invoice -- void it, and the charge waits for the next
 * one again, where it can be removed.
 */
export function removeCharge(chargeId) {
  const charge = db.prepare('SELECT * FROM billing_charges WHERE id = ?').get(Number(chargeId));
  if (!charge) throw new HttpError(404, 'Charge not found');
  const on = charge.invoice_id
    ? db.prepare('SELECT number, status FROM invoices WHERE id = ?').get(charge.invoice_id)
    : null;
  if (on && on.status !== 'void') {
    throw new HttpError(
      409,
      `This charge is already on invoice ${on.number}, so it cannot be removed. Void that invoice to take it back.`,
    );
  }
  db.prepare('DELETE FROM billing_charges WHERE id = ?').run(charge.id);
  return charge;
}

// ----------------------------------------------------------------- credits ---

/**
 * An account's credits, each with what is left of it.
 *
 * Worked out from where each was used -- a line on an invoice, or a payment
 * against one -- rather than kept as a running figure, so it cannot drift:
 * voiding or deleting the invoice a credit was used on gives it back without
 * anything having to remember to. A credit made by an invoice (a proration
 * that came to more than the bill) counts only while that invoice does.
 */
export function creditsFor(tenantId) {
  return db
    .prepare(
      `SELECT c.*, ${buyPriceSql} AS buy_cents,
              coalesce((SELECT -sum(x.amount_cents) FROM invoice_items x JOIN invoices i ON i.id = x.invoice_id
                         WHERE x.credit_id = c.id AND i.status != 'void'), 0) AS used_on_invoices_cents,
              coalesce((SELECT sum(p.amount_cents) FROM payments p LEFT JOIN invoices i ON i.id = p.invoice_id
                         WHERE p.credit_id = c.id AND p.status = 'succeeded'
                           AND coalesce(i.status, '') != 'void'), 0) AS applied_cents,
              coalesce((SELECT sum(r.amount_cents) FROM credit_returns r
                         WHERE r.credit_id = c.id AND r.kind = 'returned'), 0) AS returned_cents,
              coalesce((SELECT sum(r.amount_cents) FROM credit_returns r
                         WHERE r.credit_id = c.id AND r.kind = 'payment_undone'), 0) AS undone_cents
         FROM account_credits c
        WHERE c.tenant_id = ?
          AND (c.from_invoice_id IS NULL OR EXISTS (SELECT 1 FROM invoices i WHERE i.id = c.from_invoice_id AND i.status != 'void'))
        ORDER BY c.id`,
    )
    .all(Number(tenantId))
    .map((c) => {
      const used = Math.round(c.used_on_invoices_cents) + Math.round(c.applied_cents);
      // Money given back to the customer, or that turned out never to have
      // arrived, is no longer there to use.
      const gone = c.returned_cents + c.undone_cents;
      return { ...c, used_cents: used, remaining_cents: Math.max(0, c.amount_cents - used - gone) };
    });
}

/** What an account has in credit, still to be used. */
export const creditBalance = (tenantId) => creditsFor(tenantId).reduce((t, c) => t + c.remaining_cents, 0);

export function issueCredit(
  tenantId,
  { amountCents, reason, fundedBy = 'platform', by = '', fromInvoiceId = null, fromPaymentId = null },
) {
  const info = db
    .prepare(
      `INSERT INTO account_credits (tenant_id, amount_cents, reason, funded_by, created_by, from_invoice_id, from_payment_id)
       VALUES (?,?,?,?,?,?,?)`,
    )
    .run(Number(tenantId), amountCents, reason, fundedBy, by, fromInvoiceId, fromPaymentId);
  return creditsFor(tenantId).find((c) => c.id === Number(info.lastInsertRowid));
}

// ---------------------------------------------------- the customer's money ---

/** The method of the payments row that moves money off an invoice into credit. */
export const TO_CREDIT = 'to_credit';

/**
 * Moves money an invoice does not need onto the account, as credit.
 *
 * Two rows, so the books balance wherever they are added up: a payment of
 * minus the amount against the invoice -- which is then paid exactly what it
 * was for, on every screen and report that adds its payments -- and a credit
 * of the same amount, funded by the customer. The payment as it arrived is
 * left alone: that is the figure at the bank.
 */
export function keepAsCredit(invoice, amountCents, reason) {
  return db.transaction(() => {
    const row = db
      .prepare(`INSERT INTO payments (tenant_id, invoice_id, amount_cents, method, reference) VALUES (?,?,?,?,'')`)
      .run(invoice.tenant_id, invoice.id, -amountCents, TO_CREDIT);
    const credit = issueCredit(invoice.tenant_id, {
      amountCents,
      reason,
      fundedBy: 'customer',
      by: 'billing',
      fromPaymentId: Number(row.lastInsertRowid),
    });
    db.prepare('UPDATE payments SET reference = ? WHERE id = ?').run(`Kept as account credit ${credit.id}`, row.lastInsertRowid);
    return credit;
  })();
}

/**
 * Uses what the account has paid beyond its bills on whatever it owes, the
 * longest owed first. Nobody has to press anything: it is the customer's own
 * payment, and an account must not be chased for one bill while its money is
 * being held from another. Credit somebody *gave* still waits to be applied.
 *
 * As a payment, after tax. The bill, its tax and what a reseller earns on it
 * are what they would be had the money arrived for this invoice.
 */
export function useCustomerMoney(tenantId) {
  const used = [];
  const owed = db.prepare(
    `SELECT id, number FROM invoices WHERE tenant_id = ? AND status IN ('open','overdue') ORDER BY due_date, id`,
  );
  db.transaction(() => {
    for (const c of creditsFor(tenantId)) {
      if (c.funded_by !== 'customer') continue;
      let left = c.remaining_cents;
      for (const invoice of left > 0 ? owed.all(Number(tenantId)) : []) {
        const take = Math.min(left, outstandingOnInvoice(invoice.id));
        if (take <= 0) continue;
        payInvoice(invoice.id, { amountCents: take, method: 'credit', reference: creditReference(c), creditId: c.id });
        used.push({ invoice_id: invoice.id, number: invoice.number, credit_id: c.id, amount_cents: take });
        left -= take;
        if (left <= 0) break;
      }
    }
  })();
  return used;
}

const creditReference = (c) => `Credit ${c.id}: ${c.reason}`.slice(0, 200);

/** Money on an invoice by where it is: taken through a card processor, or recorded by hand. */
const moneyOn = (invoiceId) =>
  db
    .prepare(
      `SELECT coalesce(sum(amount_cents), 0) AS all_cents,
              coalesce(sum(CASE WHEN credit_id IS NULL AND processor_id IS NOT NULL THEN amount_cents END), 0) AS card_cents,
              coalesce(sum(CASE WHEN credit_id IS NULL AND processor_id IS NULL THEN amount_cents END), 0) AS manual_cents,
              count(*) AS n
         FROM payments WHERE invoice_id = ? AND status = 'succeeded'`,
    )
    .get(Number(invoiceId));

/**
 * What was recorded by hand on an invoice and is doing nothing there: more
 * than a paid one came to, or anything at all on a void one. Since payments
 * keep it as credit themselves this is only ever money from before they did.
 */
export function strandedOn(invoice) {
  if (!['paid', 'void'].includes(invoice.status)) return 0;
  const m = moneyOn(invoice.id);
  const spare = invoice.status === 'void' ? m.all_cents : m.all_cents - invoice.total_cents;
  return Math.max(0, Math.min(spare, m.manual_cents));
}

/** Keeps that as the account's credit, and uses it on what the account owes. */
export function keepStranded(invoice) {
  const cents = strandedOn(invoice);
  if (!cents) throw new HttpError(409, `Everything recorded on ${invoice.number} was used on it, so there is nothing to keep as credit.`);
  return db.transaction(() => {
    keepAsCredit(invoice, cents, invoice.status === 'void' ? `Paid on ${invoice.number}, which was voided` : `Overpayment on ${invoice.number}`);
    return { credited_cents: cents, used: useCustomerMoney(invoice.tenant_id) };
  })();
}

/**
 * Voids an invoice: the bill is taken back, and nothing paid on it is lost.
 *
 * Credit used on it goes back to where it came from. Money that arrived for
 * it is kept as the account's credit, and pays whatever else the account owes
 * or the invoice that replaces this one. It used to be left on the void
 * invoice, where nothing counted it. A payment taken by card is refused
 * instead: it is refunded to the card it came from, or it would be given back
 * twice.
 *
 * A paid invoice stays paid, unless credit alone paid it: then no money was
 * for it, and since held money pays a new invoice as it is made there has to
 * be a way to take back one made wrongly.
 */
export function voidInvoice(invoiceId) {
  const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(Number(invoiceId));
  if (!invoice) throw new HttpError(404, 'Invoice not found');
  const paid = moneyOn(invoice.id);
  if (invoice.status === 'paid' && !(paid.n && !paid.card_cents && !paid.manual_cents)) {
    throw new HttpError(409, 'A paid invoice cannot be voided');
  }
  if (invoice.status !== 'void' && paid.card_cents > 0) {
    throw new HttpError(
      409,
      `${invoice.number} has ${money(paid.card_cents)} paid by card on it. Refund that payment first, then void the invoice.`,
    );
  }
  carriedCreditInUse(invoice, 'voided');
  return db.transaction(() => {
    db.prepare(`UPDATE invoices SET status = 'void', paid_at = NULL WHERE id = ?`).run(invoice.id);
    const creditReturned = giveBackAppliedCredit(invoice.id);
    const after = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoice.id);
    const kept = strandedOn(after) ? keepStranded(after).credited_cents : 0;
    // The credit just given back may itself have been the customer's money.
    if (creditReturned) useCustomerMoney(invoice.tenant_id);
    return { invoice: after, credit_returned_cents: creditReturned, payment_credited_cents: kept };
  })();
}

/**
 * Uses an account's credit on an invoice already issued, the way a payment
 * is recorded against it: a payment whose method is 'credit', one for each
 * credit drawn on, oldest first, as far as what is owed. The invoice is paid
 * when that covers it, exactly as a payment would leave it -- which is also
 * how a card charge, a reminder and the arrears report all see the credit
 * without being taught about it.
 *
 * What does have to know is anything that counts money received: a credit
 * payment carries its credit_id, and what a revenue-share reseller is paid
 * on and the tax report's payments leave those out. A Co-Op reseller's
 * margin takes out a credit the reseller funded (reconcileEarnings), as the
 * same credit taken off as an invoice line would.
 */
export function applyCreditToInvoice(invoiceId, { amountCents } = {}) {
  const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(Number(invoiceId));
  if (!invoice) throw new HttpError(404, 'Invoice not found');
  if (invoice.status === 'draft') throw new HttpError(409, `${invoice.number} is a draft. Issue it first, or let the credit come off it as it is.`);
  if (!['open', 'overdue'].includes(invoice.status)) {
    throw new HttpError(409, `${invoice.number} is ${invoice.status}, so there is nothing owed on it to apply credit to.`);
  }
  const credits = creditsFor(invoice.tenant_id).filter((c) => c.remaining_cents > 0);
  const available = credits.reduce((t, c) => t + c.remaining_cents, 0);
  if (!available) throw new HttpError(409, 'This account has no credit to apply. Issue a credit first.');
  const due = outstandingOnInvoice(invoice.id);
  const want = Math.min(amountCents ?? due, due, available);
  if (want <= 0) throw new HttpError(409, `Nothing is owed on ${invoice.number}.`);

  const applied = [];
  db.transaction(() => {
    let left = want;
    for (const c of credits) {
      if (left <= 0) break;
      const take = Math.min(c.remaining_cents, left);
      payInvoice(invoice.id, {
        amountCents: take,
        method: 'credit',
        reference: creditReference(c),
        creditId: c.id,
      });
      applied.push({ credit_id: c.id, amount_cents: take });
      left -= take;
    }
  })();
  return { invoice: db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoice.id), applied_cents: want, applied };
}

/**
 * Takes back the credit applied to an invoice that is being voided.
 *
 * Voiding takes the bill back, so the credit used on it is the account's
 * again (creditsFor already stops counting it). The payments that applied it
 * have to stop counting too: left as succeeded, they went on being read as
 * money received -- in what a reseller is paid on, and in the tax report --
 * and the same credit, applied again to the invoice that replaced the void
 * one, was then counted twice. Money that actually arrived stays as it is;
 * only credit is taken back. Returns how much.
 */
export function giveBackAppliedCredit(invoiceId) {
  const row = db
    .prepare(
      `SELECT coalesce(sum(amount_cents), 0) AS n FROM payments
        WHERE invoice_id = ? AND credit_id IS NOT NULL AND status = 'succeeded'`,
    )
    .get(Number(invoiceId));
  db.prepare(
    `UPDATE payments SET status = 'reversed'
      WHERE invoice_id = ? AND credit_id IS NOT NULL AND status = 'succeeded'`,
  ).run(Number(invoiceId));
  return row.n;
}

// -------------------------------------------------------------- proration ---

/**
 * The prorated lines for an invoice: seats that started or stopped during the
 * period before it, after that period's invoice had counted them.
 *
 * An invoice bills the seats as they stand when it is made, for the month
 * ahead. So a seat that starts on the 20th was not on the bill for the month
 * it started in, and one that stops on the 20th had been paid for to the end
 * of it. With proration on, the next invoice evens that up: a charge for the
 * days the new seat was there, a credit for the days the old one was not --
 * by day, at the plan's price when the change happened, with the dates on
 * the line.
 *
 * Only changes inside a period that has an invoice: a period nobody was
 * billed for has nothing to even up. Changes since this invoice's own period
 * began are already in its count.
 *
 * Turned on part way through a period, a change from before that moment is
 * neither charged nor credited, and neither is a later one that only takes it
 * back. Somebody removed on the 5th was paid for to the end of the month, so
 * filling that seat on the 12th costs nothing more; somebody added on the 5th
 * was never charged for, so taking them off on the 12th gives nothing back.
 *
 * Returns the waiting changes it looked at, whether or not proration is on,
 * so the invoice can mark them seen: each change is considered once.
 */
export function prorationFor(tenant, periodStart, mode = prorationMode()) {
  const waiting = db.prepare(`SELECT * FROM seat_events WHERE tenant_id = ? AND ${WAITING} ORDER BY id`).all(tenant.id);
  const eventIds = waiting.map((e) => e.id);
  if (!waiting.length || !mode.on) return { lines: [], eventIds };

  const before = invoiceCovering(tenant.id, dayBefore(periodStart));
  if (!before) return { lines: [], eventIds };
  const from = before.period_start;
  const to = before.period_end;
  const total = daysBetween(from, to);
  if (total <= 0) return { lines: [], eventIds };

  const since = mode.since ? momentOf(mode.since) : null;
  const uncounted = new Map(); // plan -> seats added (+) or removed (-) before it was turned on
  const groups = new Map();
  for (const e of waiting) {
    const day = localDay(e.occurred_at, tenant.timezone);
    if (day < from || day >= to || day >= periodStart) continue;
    if (since !== null) {
      const open = uncounted.get(e.plan_id) ?? 0;
      if (momentOf(e.occurred_at) < since || open * e.change < 0) {
        uncounted.set(e.plan_id, open + e.change);
        continue;
      }
    }
    if (!e.unit_cents && !e.wholesale_unit_cents) continue;
    const key = `${e.plan_id}|${e.change}|${day}|${e.unit_cents}|${e.wholesale_unit_cents}`;
    if (!groups.has(key)) groups.set(key, { ...e, day, count: 0 });
    groups.get(key).count += 1;
  }

  const lines = [];
  for (const g of [...groups.values()].sort((a, b) => a.day.localeCompare(b.day) || b.change - a.change)) {
    const days = daysBetween(g.day, to);
    const sign = g.change > 0 ? 1 : -1;
    const unit = sign * Math.round((g.unit_cents * days) / total);
    lines.push({
      kind: 'prorated',
      description:
        `${g.plan_name || 'Plan'} - ${plural(g.count, 'user')} ${sign > 0 ? 'added' : 'removed'} ${longDate(g.day)}: ` +
        `${longDate(g.day)} – ${longDate(to)}, ${days} of ${total} days`,
      quantity: g.count,
      unit_cents: unit,
      wholesale_cents: sign * g.count * Math.round((g.wholesale_unit_cents * days) / total),
    });
  }
  return { lines, eventIds };
}

// ------------------------------------------------------------------- usage ---

/**
 * The plan that decides an account's usage billing: the account's own plan,
 * or -- for a reseller's priced version of a platform plan -- the platform
 * plan it is built on. What usage costs is the platform's to set, the way
 * what a plan includes is.
 */
export function usagePlanFor(tenant) {
  if (!tenant?.plan_id) return null;
  const plan = db.prepare('SELECT * FROM plans WHERE id = ?').get(tenant.plan_id);
  if (!plan) return null;
  if (plan.reseller_id && plan.source_plan_id) {
    return db.prepare('SELECT * FROM plans WHERE id = ?').get(plan.source_plan_id) ?? plan;
  }
  return plan;
}

const USAGE_KINDS = {
  ai_receptionist: { label: 'AI receptionist', price: 'ai_minute_cents' },
  transcription: { label: 'Voicemail transcription', price: 'transcription_minute_cents' },
};

/** Whether this record was already billed on an invoice that counts. */
const notBilled = (kind, refSql) => `NOT EXISTS (
  SELECT 1 FROM invoice_usage u JOIN invoices i ON i.id = u.invoice_id
   WHERE u.kind = '${kind}' AND u.ref = ${refSql} AND i.status != 'void')`;

/**
 * The usage lines for an invoice, and the records behind them.
 *
 * Nothing unless the account's plan bills usage, and no plan does until the
 * platform says so: a plan has always been all-inclusive, and the calls on
 * an account are reported as a cost, not charged.
 *
 * Usage is billed after the event: the invoice for a period carries the
 * calls and minutes of the period before it -- from the start of the last
 * invoice's period, or a month back for an account with none -- up to the
 * day this one begins. A record already on an invoice is never billed again.
 *
 *   Calls: each call's rated cost (the wholesale deck), plus the plan's
 *   markup, rounded once on the line.
 *   AI receptionist and transcription minutes: rounded up to the minute
 *   over the period, at the plan's price a minute. The receptionist's are
 *   its own conversation alone (ai-usage.js), not the call around it.
 *
 * Usage is the platform's own: it is billed at the platform's prices, so
 * each line's wholesale value is the whole of it and a Co-Op reseller earns
 * nothing on it. The agreed discount does not apply to it either.
 */
export function usageFor(tenant, periodStart) {
  const plan = usagePlanFor(tenant);
  if (!plan?.usage_billed) return { lines: [], detail: [] };

  const prior = db
    .prepare(
      `SELECT period_start FROM invoices WHERE tenant_id = ? AND status != 'void' AND period_start < ?
        ORDER BY period_start DESC LIMIT 1`,
    )
    .get(tenant.id, periodStart);
  const from = prior?.period_start ?? addMonths(periodStart, -1);
  const to = periodStart;
  const span = `${longDate(from)} – ${longDate(to)}`;
  const lines = [];
  const detail = [];

  const markup = 1 + (Number(plan.call_markup_pct) || 0) / 100;
  const calls = db
    .prepare(
      `SELECT c.id, c.calldate, c.dst, c.billsec, c.cost_cents FROM cdrs c
        WHERE c.tenant_id = ? AND c.calldate >= ? AND c.calldate < ? AND c.cost_cents > 0
          AND ${notBilled('calls', "'cdr:' || c.id")}
        ORDER BY c.calldate, c.id`,
    )
    .all(tenant.id, from, to);
  if (calls.length) {
    const exact = calls.reduce((t, c) => t + c.cost_cents * markup, 0);
    const cents = Math.round(exact);
    if (cents > 0) {
      const minutes = Math.ceil(calls.reduce((t, c) => t + c.billsec, 0) / 60);
      lines.push({
        kind: 'usage',
        description: `Calls - ${plural(calls.length, 'call')}, ${plural(minutes, 'minute')}: ${span}`,
        quantity: 1,
        unit_cents: cents,
        wholesale_cents: cents,
      });
      for (const c of calls) {
        detail.push({ kind: 'calls', ref: `cdr:${c.id}`, occurred_at: c.calldate, detail: c.dst, seconds: c.billsec, amount_cents: c.cost_cents * markup });
      }
    }
  }

  for (const [kind, { label, price }] of Object.entries(USAGE_KINDS)) {
    const perMinute = Number(plan[price]) || 0;
    if (perMinute <= 0) continue;
    const rows = db
      .prepare(
        `SELECT e.id, e.occurred_at, e.seconds, e.ref FROM usage_events e
          WHERE e.tenant_id = ? AND e.kind = ? AND e.occurred_at >= ? AND e.occurred_at < ? AND e.seconds > 0
            AND ${notBilled(kind, "'usage:' || e.id")}
          ORDER BY e.occurred_at, e.id`,
      )
      .all(tenant.id, kind, from, to);
    if (!rows.length) continue;
    const minutes = Math.ceil(rows.reduce((t, r) => t + r.seconds, 0) / 60);
    lines.push({
      kind: 'usage',
      description: `${label} - ${plural(minutes, 'minute')} at ${money(perMinute)} a minute: ${span}`,
      quantity: minutes,
      unit_cents: perMinute,
      wholesale_cents: minutes * perMinute,
    });
    for (const r of rows) {
      detail.push({ kind, ref: `usage:${r.id}`, occurred_at: r.occurred_at, detail: r.ref, seconds: r.seconds, amount_cents: (r.seconds / 60) * perMinute });
    }
  }
  return { lines, detail };
}

/**
 * Notes a minute that costs the platform something, where it happened.
 * Never throws: a call or a transcript must not fail because its usage could
 * not be written down, and the same record twice is kept once.
 */
export function recordUsage({ tenantId, kind, seconds, ref, callId = '', channel = '', at = null }) {
  try {
    if (!tenantId || !USAGE_KINDS[kind] || !(Number(seconds) > 0)) return false;
    const stamp = at ?? new Date().toISOString().replace('T', ' ').slice(0, 19);
    return (
      db
        .prepare('INSERT OR IGNORE INTO usage_events (tenant_id, kind, seconds, ref, call_id, channel, occurred_at) VALUES (?,?,?,?,?,?,?)')
        .run(Number(tenantId), kind, Math.round(Number(seconds)), String(ref), String(callId ?? ''), String(channel ?? ''), stamp).changes > 0
    );
  } catch (err) {
    console.error(`[billing] could not record ${kind} usage: ${err.message}`);
    return false;
  }
}

// --------------------------------------------------------- the invoice ---

/**
 * Everything an invoice carries besides the monthly lines, worked out before
 * it is written: the prorated seats (which the agreed discount applies to,
 * as it does to the seats themselves), the one-time charges and the usage
 * (which it does not, as on a quote), and the account credits that can come
 * off it.
 */
export function invoiceExtras(tenant, periodStart, { proration: mode } = {}) {
  const proration = prorationFor(tenant, periodStart, mode);
  const charges = pendingCharges(tenant.id);
  const usage = usageFor(tenant, periodStart);
  return {
    prorated: proration.lines,
    seatEventIds: proration.eventIds,
    charges: charges.map((c) => ({
      kind: 'onetime',
      description: c.description,
      quantity: c.quantity,
      unit_cents: c.unit_cents,
      wholesale_cents: c.wholesale_cents,
      taxable: Boolean(c.taxable),
      charge_id: c.id,
    })),
    usage: usage.lines,
    usageDetail: usage.detail,
    credits: creditsFor(tenant.id).filter((c) => c.remaining_cents > 0 && c.funded_by !== 'customer'),
  };
}

/**
 * The credit lines for an invoice: as much of the account's credit as the
 * bill can take, oldest first, never taking it below zero. What does not fit
 * stays on the account for the next one.
 *
 * A credit the platform gave is the platform's to fund, so its line carries
 * the same amount off the invoice's wholesale value and a Co-Op reseller's
 * margin is where it was; one a reseller gave comes out of their margin, the
 * way their discount does. One carried from a proration takes off what the
 * seats cost at buy price (see buyPriceSql).
 */
export function creditLines(credits, roomCents) {
  const lines = [];
  let room = Math.max(0, roomCents);
  for (const c of credits) {
    if (room <= 0) break;
    const take = Math.min(c.remaining_cents, room);
    if (take <= 0) continue;
    room -= take;
    lines.push({
      kind: 'credit',
      description: `Account credit: ${c.reason}`,
      quantity: 1,
      unit_cents: -take,
      // Worked out from what the credit has been worth so far, so one used
      // over several invoices comes to its whole buy price and not a cent over.
      wholesale_cents: -(Math.round((c.buy_cents * (c.used_cents + take)) / c.amount_cents) - Math.round((c.buy_cents * c.used_cents) / c.amount_cents)) || 0,
      credit_id: c.id,
    });
  }
  return lines;
}

/** How an invoice says that prorated credit was more than it could take. */
export const CARRIED_CREDIT = 'Prorated credit beyond this bill, carried to the next one as account credit';

/**
 * What a credit is worth at buy price, as a share of `cents` of it.
 *
 * A credit the platform gave is worth all of itself: the platform pays for
 * it, and the reseller earns on the bill as if it were not there. A credit a
 * reseller gave is worth nothing at buy price, so it comes out of theirs.
 *
 * One carried over from a proration is neither. It is service given back, at
 * the customer's price for the customer and the buy price for the reseller,
 * and only the buy price is the platform's to give. That is what the invoice
 * it came from held back, on the line that carried it. Treated as the
 * platform's gift, the reseller was paid the margin on seats nobody had.
 */
const buyPriceSql = `CASE
  WHEN c.funded_by = 'reseller' THEN 0
  WHEN c.from_invoice_id IS NOT NULL THEN min(c.amount_cents, coalesce(
    (SELECT sum(x.wholesale_cents) FROM invoice_items x
      WHERE x.invoice_id = c.from_invoice_id AND x.kind = 'prorated' AND x.description = '${CARRIED_CREDIT}'), 0))
  ELSE c.amount_cents END`;

/**
 * The part of the credit paid towards an invoice that is the reseller's to
 * bear: their own credits in full, and the margin in a prorated one.
 */
export const RESELLER_CREDIT_SQL = `round(p.amount_cents * (c.amount_cents - (${buyPriceSql})) * 1.0 / c.amount_cents)`;

/**
 * Refuses to take back an invoice whose carried-over credit a later one has
 * used: the seats would be credited again on the next bill, and the credit
 * already spent would have come from nowhere.
 */
export function carriedCreditInUse(invoice, what) {
  const on = db
    .prepare(
      `SELECT i.number FROM account_credits c JOIN invoices i ON i.status != 'void' AND (
          i.id IN (SELECT invoice_id FROM invoice_items WHERE credit_id = c.id)
          OR i.id IN (SELECT invoice_id FROM payments WHERE credit_id = c.id AND status = 'succeeded'))
        WHERE c.from_invoice_id = ? LIMIT 1`,
    )
    .get(invoice.id);
  if (invoice.status === 'void' || !on) return;
  throw new HttpError(
    409,
    `${invoice.number} left a credit that ${on.number} has used, so it cannot be ${what} on its own. Take back ${on.number} first.`,
  );
}

/**
 * Writes down what the new invoice took: the charges it billed, the seat
 * changes it has counted and the usage records behind its usage lines. Part
 * of the invoice's own transaction, so an invoice that is not made takes
 * nothing.
 */
export function markTaken(invoiceId, { charges = [], seatEventIds = [], usageDetail = [] }) {
  const take = db.prepare(`UPDATE billing_charges SET invoice_id = ? WHERE id = ? AND ${WAITING}`);
  for (const c of charges) {
    // Somebody else's invoice took it first (two runs at once): this one is
    // abandoned rather than billing the charge twice.
    if (!take.run(invoiceId, c.charge_id).changes) {
      throw new HttpError(409, 'A charge was billed by another run while this invoice was being made. Run billing again.');
    }
  }
  const seen = db.prepare('UPDATE seat_events SET invoice_id = ? WHERE id = ?');
  for (const id of seatEventIds) seen.run(invoiceId, id);
  const usage = db.prepare(
    `INSERT INTO invoice_usage (invoice_id, kind, ref, occurred_at, detail, seconds, amount_cents)
     VALUES (?,?,?,?,?,?,?)`,
  );
  for (const u of usageDetail) usage.run(invoiceId, u.kind, u.ref, u.occurred_at ?? '', u.detail ?? '', u.seconds ?? 0, u.amount_cents ?? 0);
}

/** Lets go of what a deleted invoice took, so the next one bills it. */
export function releaseTaken(invoiceId) {
  db.prepare('UPDATE billing_charges SET invoice_id = NULL WHERE invoice_id = ?').run(invoiceId);
  db.prepare('UPDATE seat_events SET invoice_id = NULL WHERE invoice_id = ?').run(invoiceId);
  db.prepare('DELETE FROM invoice_usage WHERE invoice_id = ?').run(invoiceId);
}

/** The records behind an invoice's usage lines, for its CSV. */
export function usageDetailFor(invoiceId) {
  return db.prepare('SELECT * FROM invoice_usage WHERE invoice_id = ? ORDER BY occurred_at, id').all(invoiceId);
}

// ------------------------------------------------------------ from a quote ---

/**
 * What a quote sold once, carried onto the account it opened.
 *
 * A quote's one-time lines -- installation, handsets -- were agreed and then
 * never invoiced: conversion built the account and its seats and dropped the
 * rest. They become charges waiting for the account's first invoice, priced
 * as quoted and untaxed as quoted (a quote taxes only what recurs). Its
 * credit lines become an account credit, which is the seller's concession.
 */
export function carryQuoteOneTime(quote, items, tenantId, { by = '' } = {}) {
  const carried = { charges: 0, credits: 0 };
  for (const item of items) {
    const quantity = Number(item.quantity) || 0;
    const unit = Number(item.unit_cents) || 0;
    if (quantity <= 0 || unit <= 0) continue;
    // A whole number of things at a price, or -- for a fractional quantity a
    // quote allows -- the line's amount as one.
    const whole = Number.isInteger(quantity);
    const lineCents = Math.round(quantity * unit);
    if (item.kind === 'credit') {
      issueCredit(tenantId, {
        amountCents: lineCents,
        reason: `Quote ${quote.reference}: ${item.description}`,
        fundedBy: 'reseller',
        by,
      });
      carried.credits += 1;
    } else if (!item.recurring) {
      addCharge(tenantId, {
        description: item.description,
        quantity: whole ? quantity : 1,
        unitCents: whole ? Math.round(unit) : lineCents,
        taxable: false,
        wholesaleCents: Math.round(quantity * (Number(item.wholesale_unit_cents) || 0)),
        quoteId: quote.id,
        by,
      });
      carried.charges += 1;
    }
  }
  return carried;
}
