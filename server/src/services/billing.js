import { db } from '../db/index.js';
import { archiveInvoiceLine } from './recording-archive.js';
import { HttpError } from '../lib/http.js';
import { taxOn } from './tax.js';

/**
 * Fallback rate, for an account whose billing state is unset or unknown.
 *
 * Per-state rates live in `tax_rates` and are what an invoice uses whenever
 * the account says where it is billed. This is only what is left when it does
 * not -- a single number that is wrong everywhere, kept so an invoice never
 * silently drops tax entirely.
 */
const TAX_RATE = Number(process.env.TAX_RATE ?? 0.07);

/**
 * The subscriptions an account is paying for: one row per plan, with the
 * number of users on it. This -- not the account, not the extension count --
 * is what the bill is made of.
 *
 * Retail only. What the reseller pays the platform for those seats is their
 * business, and this feeds a screen the customer reads.
 */
export function subscriptions(tenantId) {
  return db
    .prepare(
      `SELECT p.id           AS plan_id,
              p.name         AS plan_name,
              p.monthly_price_cents,
              count(*)       AS seats
         FROM users u
         JOIN plans p ON p.id = u.plan_id
        WHERE u.tenant_id = ? AND u.status = 'active'
        GROUP BY p.id
        ORDER BY p.monthly_price_cents DESC, p.name`,
    )
    .all(tenantId);
}

/**
 * Usage + subscription rollup for a billing period. This is what the
 * customer portal shows as "current usage" and what an invoice is built
 * from, so both views always agree.
 *
 * Minutes appear here because customers want to see them, not because they
 * are charged: a plan is all-inclusive, with no allowance and no cap. The
 * cost of carrying those minutes is a platform cost, reported for margin --
 * it never reaches a customer's invoice.
 */
export function usageSummary(tenantId, periodStart, periodEnd) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
  if (!tenant) throw new HttpError(404, 'Tenant not found');

  const plans = subscriptions(tenantId);

  const calls = db
    .prepare(
      `SELECT
         count(*)                       AS calls,
         coalesce(sum(billsec), 0)      AS billsec,
         coalesce(sum(cost_cents), 0)   AS cost_cents,
         coalesce(sum(tax_cents), 0)    AS call_tax_cents,
         coalesce(sum(CASE WHEN direction='outbound' THEN billsec ELSE 0 END), 0) AS outbound_sec,
         coalesce(sum(CASE WHEN direction='inbound'  THEN billsec ELSE 0 END), 0) AS inbound_sec
       FROM cdrs
       WHERE tenant_id = ? AND calldate >= ? AND calldate < ?`,
    )
    .get(tenantId, periodStart, periodEnd);

  const extensions = db
    .prepare(`SELECT count(*) AS n FROM extensions WHERE tenant_id = ? AND status='active'`)
    .get(tenantId).n;
  const dids = db
    .prepare(`SELECT count(*) AS n FROM dids WHERE tenant_id = ? AND status='active'`)
    .get(tenantId).n;

  const seats = plans.reduce((n, p) => n + p.seats, 0);
  const listTotal = subscriptionTotal(plans);
  // Same discount and same tax the invoice will apply. This screen and the
  // invoice are built from different code paths and have to agree, or a
  // customer reads one number all month and is billed another.
  const discount = Math.round((listTotal * (tenant.discount_pct || 0)) / 100);
  const subtotal = listTotal - discount;
  const rated = taxOn({ state: tenant.billing_state, subtotalCents: subtotal, seats });
  const taxCents = rated.known ? rated.total_cents : Math.round(subtotal * TAX_RATE);

  return {
    tenant_id: tenantId,
    period_start: periodStart,
    period_end: periodEnd,
    plans,
    seats,
    calls: calls.calls,
    billsec: calls.billsec,
    inbound_minutes: Math.ceil(calls.inbound_sec / 60),
    outbound_minutes: Math.ceil(calls.outbound_sec / 60),
    // Every plan includes calling outright; nothing here is metered.
    unlimited_minutes: true,
    extensions,
    dids,
    subscription_list_cents: listTotal,
    discount_pct: tenant.discount_pct || 0,
    discount_cents: discount,
    subscription_cents: subtotal,
    // What those minutes cost the platform to carry: the wholesale rate, and
    // the tax for the state this account is billed in on top of it. Margin
    // reporting only -- neither is billed on, because a plan is all-inclusive.
    //
    // Kept apart because they answer different questions. The wholesale figure
    // is the same for every account and is what a rate change moves; the tax
    // is what makes carrying a minute for a customer in one state cost more
    // than the same minute in another.
    carrier_cost_cents: Math.round(calls.cost_cents),
    carrier_tax_cents: Math.round(calls.call_tax_cents),
    carrier_total_cents: Math.round(calls.cost_cents + calls.call_tax_cents),
    tax: rated,
    tax_cents: taxCents,
    estimated_total_cents: subtotal + taxCents,
  };
}

function subscriptionTotal(plans) {
  return plans.reduce((t, p) => t + p.seats * p.monthly_price_cents, 0);
}

/** First day of the month containing `date`, as YYYY-MM-DD. */
export function monthStart(date = new Date()) {
  const d = new Date(date);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

export function addMonths(isoDate, n) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + n, d));
  return dt.toISOString().slice(0, 10);
}

/**
 * Builds an invoice for one tenant + period: one recurring line per plan the
 * account's users are on, and nothing else. No per-extension line, no DID
 * line, no minutes -- the subscription covers all of it.
 *
 * Idempotent per (tenant, period).
 */
export function generateInvoice(tenantId, periodStart, { status = 'open' } = {}) {
  const periodEnd = addMonths(periodStart, 1);
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
  if (!tenant) throw new HttpError(404, 'Tenant not found');

  const existing = db
    .prepare('SELECT * FROM invoices WHERE tenant_id = ? AND period_start = ?')
    .get(tenantId, periodStart);
  if (existing) return existing;

  const plans = subscriptions(tenantId);
  if (!plans.length) throw new HttpError(400, `Nobody at ${tenant.name} is on a plan`);

  const items = plans
    .filter((p) => p.monthly_price_cents)
    .map((p) => ({
      kind: 'recurring',
      description: `${p.plan_name} - ${p.seats} user${p.seats === 1 ? '' : 's'}, all inclusive`,
      quantity: p.seats,
      unit_cents: p.monthly_price_cents,
    }));

  // Storage the account is paying for beyond its subscription. Added before
  // the discount is worked out, because a negotiated percentage applies to the
  // bill and not to the seats alone -- putting it after would quietly charge
  // list price for the one line nobody checks.
  const archive = archiveInvoiceLine(tenantId);
  if (archive) items.push(archive);

  const listTotal = Math.round(items.reduce((t, i) => t + i.quantity * i.unit_cents, 0));

  // What was actually negotiated. An account converted from a quote carries
  // the discount that was signed; without this line the invoice quietly
  // charges list price and nobody notices until the customer does.
  const discount = Math.round((listTotal * (tenant.discount_pct || 0)) / 100);
  if (discount > 0) {
    items.push({
      kind: 'credit',
      description: `Agreed discount (${tenant.discount_pct}%)`,
      quantity: 1,
      unit_cents: -discount,
    });
  }
  const subtotal = listTotal - discount;

  const seats = plans.reduce((t, p) => t + p.seats, 0);
  // Per-state when the account says where it is billed, so the invoice agrees
  // with the quote the customer signed. The flat rate is the fallback for an
  // account that does not say.
  // The 911 fee belongs inside tax rather than beside it as a line item: the
  // items have to add up to the subtotal, and a line whose amount lives in
  // tax_cents would make them add up to something else.
  const rated = taxOn({ state: tenant.billing_state, subtotalCents: subtotal, seats });
  const tax = rated.known ? rated.total_cents : Math.round(subtotal * TAX_RATE);
  const number = `INV-${periodStart.slice(0, 7).replace('-', '')}-${String(tenantId).padStart(4, '0')}`;

  const create = db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO invoices (tenant_id, reseller_id, number, period_start, period_end,
                               status, subtotal_cents, tax_cents, total_cents, due_date)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        tenantId,
        tenant.reseller_id,
        number,
        periodStart,
        periodEnd,
        status,
        subtotal,
        tax,
        subtotal + tax,
        addMonths(periodStart, 1),
      );
    const line = db.prepare(
      `INSERT INTO invoice_items (invoice_id, kind, description, quantity, unit_cents, amount_cents)
       VALUES (?,?,?,?,?,?)`,
    );
    for (const i of items) {
      line.run(
        info.lastInsertRowid,
        i.kind,
        i.description,
        i.quantity,
        i.unit_cents,
        i.quantity * i.unit_cents,
      );
    }
    return info.lastInsertRowid;
  });

  const id = create();
  return db.prepare('SELECT * FROM invoices WHERE id = ?').get(id);
}

// ------------------------------------------------------------ reseller pay --

/**
 * The reseller's own commercial terms, from their reseller_plan. A reseller
 * with none yet is read as the discount agreement their old
 * wholesale_discount_pct described, so nobody's earnings drop to zero on
 * upgrade.
 */
export function resellerAgreement(reseller) {
  if (reseller.reseller_plan_id) {
    const plan = db
      .prepare('SELECT * FROM reseller_plans WHERE id = ?')
      .get(reseller.reseller_plan_id);
    // A flat margin is negotiated with each reseller, so the agreement names
    // the model and the reseller carries the number. Overlaid here, in the
    // one place that decides what terms apply, so the dashboard and a quote
    // cannot end up reading it differently.
    if (plan && plan.model === 'fixed_margin') {
      return { ...plan, rate: reseller.margin_cents ?? 0 };
    }
    if (plan) return plan;
  }
  return {
    id: null,
    name: 'Wholesale discount',
    model: 'discount',
    description: 'Legacy terms carried over from wholesale_discount_pct',
    rate: reseller.wholesale_discount_pct,
  };
}

/**
 * What an earning model pays on a given book of business.
 *
 *   markup       retail is theirs to set; they keep retail - wholesale
 *   discount     they pay list minus rate%, so they keep rate% of retail
 *   fixed_margin a flat rate cents per subscribed user
 *   revshare     rate% of what was actually collected, not merely billed
 *
 * Pure, and separate from the query that gathers the book, because two
 * callers need the same arithmetic over different books: this month's live
 * subscriptions, and a deal that does not exist yet. A quote that priced
 * margin its own way would drift from the dashboard the moment either
 * changed, and the number a reseller decides a deal on would stop matching
 * the number they are actually paid.
 */
export function earningsOn(agreement, { retailCents = 0, wholesaleCents = 0, seats = 0, collectedCents = 0 }) {
  let earnings;
  switch (agreement.model) {
    case 'markup':
      earnings = retailCents - wholesaleCents;
      break;
    case 'fixed_margin':
      earnings = agreement.rate * seats;
      break;
    case 'revshare':
      earnings = (collectedCents * agreement.rate) / 100;
      break;
    case 'discount':
    default:
      earnings = (retailCents * agreement.rate) / 100;
  }
  // Never negative: a reseller who prices below wholesale eats the
  // difference, but it should not be reported as income.
  return Math.max(0, Math.round(earnings));
}

/**
 * What a reseller bills and what they keep this month.
 *
 * Retail and wholesale both come from the plans their customers' users are
 * on, so this moves with subscriptions rather than with account count.
 */
export function resellerEarnings(resellerId) {
  const reseller = db.prepare('SELECT * FROM resellers WHERE id = ?').get(resellerId);
  if (!reseller) throw new HttpError(404, 'Reseller not found');
  const agreement = resellerAgreement(reseller);

  // Net of each account's negotiated discount, which is what they are actually
  // invoiced -- see generateInvoice, which applies the same percentage.
  //
  // This used to sum list price. A reseller who granted a customer 10% was
  // still credited their full share of the undiscounted figure, so the
  // platform funded a discount it never agreed to and the reseller's dashboard
  // reported income nobody had been charged. The discount now comes out of the
  // margin of whoever granted it, and MRR is a number that appears on a bill.
  //
  // Rounded per account rather than once at the end, because that is how the
  // invoices round -- summing exact fractions here would drift from the sum of
  // the bills by a cent per account.
  const book = db
    .prepare(
      `SELECT coalesce(sum(net_cents), 0)       AS retail_cents,
              coalesce(sum(wholesale_cents), 0) AS wholesale_cents,
              coalesce(sum(seats), 0)           AS seats
         FROM (
           SELECT t.id,
                  CAST(ROUND(sum(p.monthly_price_cents) *
                             (100 - coalesce(t.discount_pct, 0)) / 100.0) AS INTEGER) AS net_cents,
                  sum(p.wholesale_price_cents) AS wholesale_cents,
                  count(*)                     AS seats
             FROM users u
             JOIN plans p   ON p.id = u.plan_id
             JOIN tenants t ON t.id = u.tenant_id
            WHERE t.reseller_id = ? AND t.status = 'active' AND u.status = 'active'
            GROUP BY t.id
         )`,
    )
    .get(resellerId);

  const collected = db
    .prepare(
      `SELECT coalesce(sum(pay.amount_cents), 0) AS cents
         FROM payments pay
         JOIN tenants t ON t.id = pay.tenant_id
        WHERE t.reseller_id = ? AND pay.status = 'succeeded'
          AND date(pay.created_at) >= date(?)`,
    )
    .get(resellerId, monthStart()).cents;

  return {
    agreement,
    seats: book.seats,
    mrr_cents: book.retail_cents,
    wholesale_cents: book.wholesale_cents,
    collected_cents: collected,
    earnings_cents: earningsOn(agreement, {
      retailCents: book.retail_cents,
      wholesaleCents: book.wholesale_cents,
      seats: book.seats,
      collectedCents: collected,
    }),
  };
}

/**
 * What is actually still owed on an invoice, and on an account.
 *
 * One definition, because there were two and they disagreed. The dashboard
 * summed `total_cents` over open invoices, which ignores every part payment --
 * an account that had paid all but ten dollars of a bill was reported as owing
 * the whole thing, and the number on the operator's home screen was simply
 * larger than the money owed.
 *
 * A void invoice is owed nothing; a draft has not been issued, so it is not a
 * debt yet either. Both are excluded here rather than at each call site.
 */
export const OWING_STATUSES = ['open', 'overdue'];

export function outstandingOnInvoice(invoiceId) {
  const row = db
    .prepare(
      `SELECT i.total_cents,
              coalesce((SELECT sum(p.amount_cents) FROM payments p
                         WHERE p.invoice_id = i.id AND p.status = 'succeeded'), 0) AS paid
         FROM invoices i WHERE i.id = ?`,
    )
    .get(invoiceId);
  if (!row) return 0;
  return Math.max(0, row.total_cents - row.paid);
}

/** The SQL fragment for "still owed", so every report counts it the same way. */
export const OUTSTANDING_SQL = `
  (i.total_cents - coalesce((SELECT sum(p.amount_cents) FROM payments p
                              WHERE p.invoice_id = i.id AND p.status = 'succeeded'), 0))`;

/** Everything an account still owes across its issued invoices. */
export function outstandingForTenant(tenantId) {
  return (
    db
      .prepare(
        `SELECT coalesce(sum(${OUTSTANDING_SQL}), 0) AS due
           FROM invoices i
          WHERE i.tenant_id = ? AND i.status IN ('open','overdue')`,
      )
      .get(tenantId).due || 0
  );
}

/**
 * Moves issued invoices past their due date to overdue.
 *
 * Nothing did this. `overdue` was a status the schema allowed, the dashboard
 * counted and the seed set by hand -- so on a real deployment no invoice ever
 * became overdue however long it went unpaid, and "who owes me money and for
 * how long" had no answer the portal could give.
 *
 * Only `open` moves. A draft has not been issued so it cannot be late, and a
 * paid or void one is settled.
 */
export function markOverdueInvoices(today = new Date().toISOString().slice(0, 10)) {
  const { changes } = db
    .prepare(
      `UPDATE invoices SET status = 'overdue'
        WHERE status = 'open' AND due_date IS NOT NULL AND due_date < ?`,
    )
    .run(today);
  return changes;
}

/**
 * Creates this month's invoices, as drafts, for every account that has any.
 *
 * Drafts on purpose. Losing a month's revenue to a forgotten button is a real
 * failure and this fixes it, but a job that issues and sends real demands for
 * money with nobody looking is a different thing entirely: a wrong seat count
 * or a plan changed mid-month goes out to a customer before any human sees it.
 * So this fills the queue and a person presses Issue.
 *
 * Idempotent through generateInvoice, which returns the existing invoice for a
 * (tenant, period) rather than making a second -- so running twice, or running
 * after somebody has already generated by hand, changes nothing.
 *
 * An account with nobody on a plan is skipped, not failed: that is an ordinary
 * state for an account being set up, and one of them must not stop the run.
 */
export function runMonthlyBilling({ period = monthStart(), status = 'draft' } = {}) {
  const tenants = db
    .prepare(`SELECT id, name FROM tenants WHERE status = 'active' ORDER BY id`)
    .all();
  const created = [];
  const skipped = [];
  for (const t of tenants) {
    try {
      const before = db
        .prepare('SELECT id FROM invoices WHERE tenant_id = ? AND period_start = ?')
        .get(t.id, period);
      const invoice = generateInvoice(t.id, period, { status });
      if (!before) created.push({ tenant_id: t.id, name: t.name, invoice_id: invoice.id });
    } catch (err) {
      skipped.push({ tenant_id: t.id, name: t.name, reason: err.message });
    }
  }
  return { period, created, skipped };
}

/** Applies a payment and flips the invoice to paid when fully covered. */
export function payInvoice(invoiceId, { amountCents, method = 'card', reference = '' }) {
  const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
  if (!invoice) throw new HttpError(404, 'Invoice not found');
  if (invoice.status === 'paid') throw new HttpError(409, 'Invoice is already paid');
  if (invoice.status === 'void') throw new HttpError(409, 'Invoice has been voided');

  const paid = db
    .prepare(
      `SELECT coalesce(sum(amount_cents),0) AS n FROM payments
        WHERE invoice_id = ? AND status='succeeded'`,
    )
    .get(invoiceId).n;
  const due = invoice.total_cents - paid;
  const amount = amountCents ?? due;
  if (amount <= 0) throw new HttpError(400, 'Payment amount must be positive');

  const run = db.transaction(() => {
    db.prepare(
      `INSERT INTO payments (tenant_id, invoice_id, amount_cents, method, reference)
       VALUES (?,?,?,?,?)`,
    ).run(invoice.tenant_id, invoiceId, amount, method, reference || `ch_${Date.now().toString(36)}`);

    if (paid + amount >= invoice.total_cents) {
      db.prepare(`UPDATE invoices SET status='paid', paid_at=datetime('now') WHERE id=?`).run(
        invoiceId,
      );
    }
    // `tenants.balance_cents` is deliberately no longer touched.
    //
    // The column is documented "negative => owes money" and this line credited
    // it on every payment while nothing ever debited it for an invoice -- so it
    // counted money received and called it a balance. An account that had been
    // billed a hundred dollars and paid it in full read as a hundred dollars in
    // credit, which is the opposite of square.
    //
    // Nothing read it, so nothing was visibly wrong; it was a wrong number
    // waiting for a screen. What is owed comes from the invoices, which is the
    // record that can be checked: see outstandingForTenant.
  });
  run();
  return db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
}
