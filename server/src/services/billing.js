import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';

const TAX_RATE = Number(process.env.TAX_RATE ?? 0.07); // demo: flat telecom tax

/**
 * Usage + subscription rollup for a billing period. This is what the
 * customer portal shows as "current usage" and what an invoice is built
 * from, so both views always agree.
 */
export function usageSummary(tenantId, periodStart, periodEnd) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
  if (!tenant) throw new HttpError(404, 'Tenant not found');
  const plan = tenant.plan_id
    ? db.prepare('SELECT * FROM plans WHERE id = ?').get(tenant.plan_id)
    : null;

  const calls = db
    .prepare(
      `SELECT
         count(*)                       AS calls,
         coalesce(sum(billsec), 0)      AS billsec,
         coalesce(sum(cost_cents), 0)   AS cost_cents,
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

  const includedMinutes = plan?.included_minutes ?? 0;
  const usedMinutes = Math.ceil(calls.outbound_sec / 60);
  const overageMinutes = Math.max(0, usedMinutes - includedMinutes);

  return {
    tenant_id: tenantId,
    period_start: periodStart,
    period_end: periodEnd,
    plan,
    calls: calls.calls,
    billsec: calls.billsec,
    inbound_minutes: Math.ceil(calls.inbound_sec / 60),
    outbound_minutes: usedMinutes,
    included_minutes: includedMinutes,
    overage_minutes: overageMinutes,
    extensions,
    dids,
    usage_cost_cents: Math.round(calls.cost_cents),
    estimated_total_cents: estimateTotal({ plan, extensions, dids, overageMinutes }),
  };
}

function estimateTotal({ plan, extensions, dids, overageMinutes }) {
  if (!plan) return 0;
  const subtotal =
    plan.monthly_price_cents +
    plan.extension_price_cents * extensions +
    plan.did_price_cents * dids +
    plan.overage_cents_per_min * overageMinutes;
  return Math.round(subtotal * (1 + TAX_RATE));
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
 * Builds an invoice for one tenant + period: recurring plan lines, per-seat,
 * per-DID, then metered overage. Idempotent per (tenant, period).
 */
export function generateInvoice(tenantId, periodStart, { status = 'open' } = {}) {
  const periodEnd = addMonths(periodStart, 1);
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
  if (!tenant) throw new HttpError(404, 'Tenant not found');

  const existing = db
    .prepare('SELECT * FROM invoices WHERE tenant_id = ? AND period_start = ?')
    .get(tenantId, periodStart);
  if (existing) return existing;

  const s = usageSummary(tenantId, periodStart, periodEnd);
  const plan = s.plan;
  if (!plan) throw new HttpError(400, `${tenant.name} has no plan assigned`);

  const items = [];
  if (plan.monthly_price_cents) {
    items.push({
      kind: 'recurring',
      description: `${plan.name} plan - monthly service`,
      quantity: 1,
      unit_cents: plan.monthly_price_cents,
    });
  }
  if (s.extensions && plan.extension_price_cents) {
    items.push({
      kind: 'recurring',
      description: 'User extensions',
      quantity: s.extensions,
      unit_cents: plan.extension_price_cents,
    });
  }
  if (s.dids && plan.did_price_cents) {
    items.push({
      kind: 'recurring',
      description: 'Phone numbers (DID)',
      quantity: s.dids,
      unit_cents: plan.did_price_cents,
    });
  }
  if (s.overage_minutes) {
    items.push({
      kind: 'usage',
      description: `Outbound minutes over ${plan.included_minutes} included`,
      quantity: s.overage_minutes,
      unit_cents: plan.overage_cents_per_min,
    });
  }
  if (s.usage_cost_cents && !plan.included_minutes) {
    items.push({
      kind: 'usage',
      description: 'Metered outbound calling',
      quantity: 1,
      unit_cents: s.usage_cost_cents,
    });
  }

  const subtotal = Math.round(items.reduce((t, i) => t + i.quantity * i.unit_cents, 0));
  const tax = Math.round(subtotal * TAX_RATE);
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
    db.prepare('UPDATE tenants SET balance_cents = balance_cents + ? WHERE id = ?').run(
      amount,
      invoice.tenant_id,
    );
  });
  run();
  return db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
}
