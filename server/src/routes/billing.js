import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { requireRole } from '../middleware/auth.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { generateInvoice, payInvoice, usageSummary, monthStart, addMonths } from '../services/billing.js';
import { requireCustomerAdmin } from './extensions.js';

export const router = Router();

// ------------------------------------------------------------------ plans ---

/** Plans a caller may sell or be on: platform plans + their reseller's. */
router.get(
  '/plans',
  wrap(async (req, res) => {
    const s = req.scope;
    let where = '1=1';
    const params = [];
    if (s.isReseller) {
      where = 'p.reseller_id IS NULL OR p.reseller_id = ?';
      params.push(s.resellerId);
    } else if (s.isCustomer) {
      where = 'p.reseller_id IS NULL OR p.reseller_id = (SELECT reseller_id FROM tenants WHERE id = ?)';
      params.push(s.tenantId);
    }
    const rows = db
      .prepare(
        `SELECT p.*, r.name AS reseller_name,
                (SELECT count(*) FROM tenants t WHERE t.plan_id = p.id) AS tenant_count
           FROM plans p
           LEFT JOIN resellers r ON r.id = p.reseller_id
          WHERE ${where}
          ORDER BY p.monthly_price_cents`,
      )
      .all(...params);
    res.json({ data: rows });
  }),
);

const planSchema = z.object({
  name: z.string().min(2, 'Plan name is required'),
  description: z.string().optional(),
  monthly_price_cents: z.coerce.number().min(0),
  extension_price_cents: z.coerce.number().min(0),
  did_price_cents: z.coerce.number().min(0),
  included_minutes: z.coerce.number().min(0),
  overage_cents_per_min: z.coerce.number().min(0),
  max_extensions: z.coerce.number().min(1),
  reseller_id: z.coerce.number().nullable().optional(),
  status: z.enum(['active', 'retired']).optional(),
});

router.post(
  '/plans',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const body = parse(planSchema, req.body);
    // Only the platform publishes plans everyone can sell.
    const resellerId = req.scope.isSuper ? (body.reseller_id ?? null) : req.scope.resellerId;
    const info = db
      .prepare(
        `INSERT INTO plans (reseller_id, name, description, monthly_price_cents, extension_price_cents,
                            did_price_cents, included_minutes, overage_cents_per_min, max_extensions, status)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        resellerId,
        body.name,
        body.description ?? '',
        body.monthly_price_cents,
        body.extension_price_cents,
        body.did_price_cents,
        body.included_minutes,
        body.overage_cents_per_min,
        body.max_extensions,
        body.status ?? 'active',
      );
    audit(req, { action: 'plan.created', entity: 'plan', entityId: info.lastInsertRowid, detail: body });
    res.status(201).json({ data: db.prepare('SELECT * FROM plans WHERE id=?').get(info.lastInsertRowid) });
  }),
);

router.patch(
  '/plans/:id',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const plan = loadPlan(req);
    const body = parse(planSchema.partial(), req.body);
    const sets = [];
    const params = [];
    for (const [k, v] of Object.entries(body)) {
      if (v === undefined || k === 'reseller_id') continue;
      sets.push(`${k} = ?`);
      params.push(v);
    }
    if (!sets.length) throw new HttpError(400, 'No updatable fields were provided');
    params.push(plan.id);
    db.prepare(`UPDATE plans SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    audit(req, { action: 'plan.updated', entity: 'plan', entityId: plan.id, detail: body });
    res.json({ data: db.prepare('SELECT * FROM plans WHERE id=?').get(plan.id) });
  }),
);

router.delete(
  '/plans/:id',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const plan = loadPlan(req);
    const inUse = db.prepare('SELECT count(*) AS n FROM tenants WHERE plan_id = ?').get(plan.id).n;
    if (inUse) throw new HttpError(409, `${inUse} account(s) are still on this plan`);
    db.prepare('DELETE FROM plans WHERE id = ?').run(plan.id);
    audit(req, { action: 'plan.deleted', entity: 'plan', entityId: plan.id });
    res.json({ ok: true });
  }),
);

function loadPlan(req) {
  const plan = db.prepare('SELECT * FROM plans WHERE id = ?').get(Number(req.params.id));
  if (!plan) throw new HttpError(404, 'Plan not found');
  if (req.scope.isSuper) return plan;
  if (plan.reseller_id === req.scope.resellerId) return plan;
  throw new HttpError(403, 'Platform plans can only be changed by the platform operator');
}

// --------------------------------------------------------------- invoices ---

router.get(
  '/invoices',
  wrap(async (req, res) => {
    const { sql, params } = req.scope.tenantFilter('i.tenant_id');
    const extra = [];
    const extraParams = [];
    if (req.query.tenantId) {
      req.scope.assertTenant(req.query.tenantId);
      extra.push('i.tenant_id = ?');
      extraParams.push(Number(req.query.tenantId));
    }
    if (req.query.status) (extra.push('i.status = ?'), extraParams.push(req.query.status));

    const rows = db
      .prepare(
        `SELECT i.*, t.name AS tenant_name, r.name AS reseller_name,
                (SELECT coalesce(sum(p.amount_cents),0) FROM payments p
                  WHERE p.invoice_id = i.id AND p.status='succeeded') AS paid_cents
           FROM invoices i
           JOIN tenants t   ON t.id = i.tenant_id
           JOIN resellers r ON r.id = i.reseller_id
          WHERE ${sql} ${extra.length ? 'AND ' + extra.join(' AND ') : ''}
          ORDER BY i.period_start DESC, i.id DESC
          LIMIT 200`,
      )
      .all(...params, ...extraParams);
    res.json({ data: rows });
  }),
);

router.get(
  '/invoices/:id',
  wrap(async (req, res) => {
    const invoice = loadInvoice(req);
    const items = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ?').all(invoice.id);
    const payments = db.prepare('SELECT * FROM payments WHERE invoice_id = ?').all(invoice.id);
    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(invoice.tenant_id);
    const reseller = db.prepare('SELECT * FROM resellers WHERE id = ?').get(invoice.reseller_id);
    res.json({ data: { ...invoice, items, payments, tenant, reseller } });
  }),
);

/** Runs the monthly billing job for one tenant or the whole visible book. */
router.post(
  '/invoices/generate',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const body = parse(
      z.object({
        tenant_id: z.coerce.number().optional(),
        period_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      }),
      req.body ?? {},
    );
    const period = body.period_start ?? monthStart();
    const targets = body.tenant_id ? [req.scope.assertTenant(body.tenant_id).id] : req.scope.tenantIds();

    const created = [];
    const skipped = [];
    for (const id of targets) {
      try {
        created.push(generateInvoice(id, period));
      } catch (err) {
        skipped.push({ tenant_id: id, reason: err.message });
      }
    }
    audit(req, {
      action: 'invoice.batch_generated',
      entity: 'invoice',
      detail: { period, created: created.length, skipped: skipped.length },
    });
    res.json({ data: { period, created, skipped } });
  }),
);

const paymentSchema = z.object({
  amount_cents: z.coerce.number().min(1).optional(),
  method: z.enum(['card', 'ach', 'check', 'credit']).optional(),
  payment_method_id: z.coerce.number().optional(),
});

/** Customers pay their own invoices; admins can post a payment for them. */
router.post(
  '/invoices/:id/pay',
  wrap(async (req, res) => {
    const invoice = loadInvoice(req);
    if (req.scope.isCustomer) requireCustomerAdmin(req);
    const body = parse(paymentSchema, req.body ?? {});

    let reference = '';
    if (body.payment_method_id) {
      const pm = db
        .prepare('SELECT * FROM payment_methods WHERE id = ? AND tenant_id = ?')
        .get(body.payment_method_id, invoice.tenant_id);
      if (!pm) throw new HttpError(404, 'Payment method not found');
      reference = `${pm.brand} ****${pm.last4}`;
    }

    const updated = payInvoice(invoice.id, {
      amountCents: body.amount_cents,
      method: body.method ?? 'card',
      reference,
    });
    audit(req, {
      action: 'invoice.paid',
      entity: 'invoice',
      entityId: invoice.id,
      tenantId: invoice.tenant_id,
      detail: { amount_cents: body.amount_cents ?? invoice.total_cents },
    });
    res.json({ data: updated });
  }),
);

router.post(
  '/invoices/:id/void',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const invoice = loadInvoice(req);
    if (invoice.status === 'paid') throw new HttpError(409, 'A paid invoice cannot be voided');
    db.prepare(`UPDATE invoices SET status='void' WHERE id = ?`).run(invoice.id);
    audit(req, { action: 'invoice.voided', entity: 'invoice', entityId: invoice.id, tenantId: invoice.tenant_id });
    res.json({ data: db.prepare('SELECT * FROM invoices WHERE id=?').get(invoice.id) });
  }),
);

function loadInvoice(req) {
  const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(Number(req.params.id));
  if (!invoice) throw new HttpError(404, 'Invoice not found');
  req.scope.assertTenant(invoice.tenant_id);
  return invoice;
}

// ------------------------------------------------------------------ usage ---

/** Live usage for the current (or requested) period. */
router.get(
  '/usage',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const start = req.query.period_start ?? monthStart();
    res.json({ data: usageSummary(tenant.id, start, addMonths(start, 1)) });
  }),
);

// -------------------------------------------------------- payment methods ---

router.get(
  '/payment-methods',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    res.json({
      data: db
        .prepare('SELECT * FROM payment_methods WHERE tenant_id = ? ORDER BY is_default DESC, id')
        .all(tenant.id),
    });
  }),
);

const cardSchema = z.object({
  // A real deployment tokenizes with the PSP and stores only the token;
  // the demo keeps brand/last4 so the UI has something to render.
  brand: z.enum(['visa', 'mastercard', 'amex', 'discover']).optional(),
  last4: z.string().regex(/^\d{4}$/, 'Enter the last 4 digits'),
  exp_month: z.coerce.number().min(1).max(12),
  exp_year: z.coerce.number().min(new Date().getFullYear()).max(2100),
  holder: z.string().optional(),
  is_default: z.coerce.boolean().optional(),
});

router.post(
  '/payment-methods',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    if (req.scope.isCustomer) requireCustomerAdmin(req);
    const body = parse(cardSchema, req.body);

    const save = db.transaction(() => {
      if (body.is_default) {
        db.prepare('UPDATE payment_methods SET is_default = 0 WHERE tenant_id = ?').run(tenant.id);
      }
      return db
        .prepare(
          `INSERT INTO payment_methods (tenant_id, brand, last4, exp_month, exp_year, holder, is_default)
           VALUES (?,?,?,?,?,?,?)`,
        )
        .run(
          tenant.id,
          body.brand ?? 'visa',
          body.last4,
          body.exp_month,
          body.exp_year,
          body.holder ?? '',
          body.is_default ? 1 : 0,
        ).lastInsertRowid;
    });

    const id = save();
    audit(req, { action: 'payment_method.added', entity: 'payment_method', entityId: id, tenantId: tenant.id });
    res.status(201).json({ data: db.prepare('SELECT * FROM payment_methods WHERE id=?').get(id) });
  }),
);

router.delete(
  '/payment-methods/:id',
  wrap(async (req, res) => {
    const pm = db.prepare('SELECT * FROM payment_methods WHERE id = ?').get(Number(req.params.id));
    if (!pm) throw new HttpError(404, 'Payment method not found');
    req.scope.assertTenant(pm.tenant_id);
    if (req.scope.isCustomer) requireCustomerAdmin(req);
    db.prepare('DELETE FROM payment_methods WHERE id = ?').run(pm.id);
    audit(req, { action: 'payment_method.removed', entity: 'payment_method', entityId: pm.id, tenantId: pm.tenant_id });
    res.json({ ok: true });
  }),
);

// --------------------------------------------------------------- payments ---

router.get(
  '/payments',
  wrap(async (req, res) => {
    const { sql, params } = req.scope.tenantFilter('p.tenant_id');
    const rows = db
      .prepare(
        `SELECT p.*, i.number AS invoice_number, t.name AS tenant_name
           FROM payments p
           LEFT JOIN invoices i ON i.id = p.invoice_id
           JOIN tenants t ON t.id = p.tenant_id
          WHERE ${sql}
          ORDER BY p.created_at DESC LIMIT 200`,
      )
      .all(...params);
    res.json({ data: rows });
  }),
);
