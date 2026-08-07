import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { requireCustomerAdmin } from './extensions.js';
import {
  porting, applyStatus, recordEvent, missingForSubmission, isFinal,
} from '../services/porting.js';

export const router = Router();

/**
 * Porting numbers in from another carrier.
 *
 * A customer can raise and track an order for their own account -- they are
 * the ones who know their account number with the losing carrier -- but only
 * the reseller or the platform submits it, because submission is a
 * commitment made to a third party on the reseller's account.
 */

router.get(
  '/',
  wrap(async (req, res) => {
    const { sql, params } = req.scope.tenantFilter('p.tenant_id');
    const extra = [];
    const extraParams = [];
    if (req.query.tenantId) {
      req.scope.assertTenant(req.query.tenantId);
      extra.push('p.tenant_id = ?');
      extraParams.push(Number(req.query.tenantId));
    }
    if (req.query.status) (extra.push('p.status = ?'), extraParams.push(req.query.status));

    // An order raised before a customer account is chosen has no tenant_id,
    // so a reseller's own drafts have to come back on the reseller id too --
    // the tenant filter alone would hide them.
    const visible = req.scope.isCustomer
      ? sql
      : `(${sql} OR (p.tenant_id IS NULL AND p.reseller_id ${req.scope.isSuper ? 'IS NOT NULL' : '= ?'}))`;
    const visibleParams = req.scope.isCustomer || req.scope.isSuper ? [] : [req.scope.resellerId];

    const rows = db
      .prepare(
        `SELECT p.*, t.name AS tenant_name, r.name AS reseller_name,
                (SELECT count(*) FROM port_numbers n WHERE n.order_id = p.id) AS number_count,
                (SELECT count(*) FROM port_numbers n WHERE n.order_id = p.id AND n.status='ported') AS ported_count
           FROM port_orders p
           LEFT JOIN tenants t   ON t.id = p.tenant_id
           JOIN resellers r      ON r.id = p.reseller_id
          WHERE ${visible} ${extra.length ? 'AND ' + extra.join(' AND ') : ''}
          ORDER BY p.created_at DESC
          LIMIT 200`,
      )
      .all(...params, ...visibleParams, ...extraParams);

    res.json({ data: rows.map(redact(req)) });
  }),
);

router.get(
  '/:id',
  wrap(async (req, res) => {
    const order = loadOrder(req);
    const numbers = db.prepare('SELECT * FROM port_numbers WHERE order_id = ? ORDER BY e164').all(order.id);
    const events = db
      .prepare('SELECT * FROM port_events WHERE order_id = ? ORDER BY id DESC')
      .all(order.id);
    res.json({
      data: {
        ...redact(req)(order),
        numbers,
        events,
        // What still has to be filled in. Answered by the API rather than
        // re-derived in the UI, so the form and the submit check agree.
        blockers: missingForSubmission(order, numbers),
        can_submit: order.status === 'draft' && !missingForSubmission(order, numbers).length,
      },
    });
  }),
);

const E164 = /^\+?[1-9]\d{7,14}$/;

const orderSchema = z.object({
  tenant_id: z.coerce.number().nullable().optional(),
  losing_carrier: z.string().optional(),
  account_number: z.string().optional(),
  account_pin: z.string().optional(),
  authorized_name: z.string().optional(),
  business_name: z.string().optional(),
  service_street: z.string().optional(),
  service_city: z.string().optional(),
  service_state: z.string().optional(),
  service_postal: z.string().optional(),
  requested_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal('')),
  notes: z.string().optional(),
  numbers: z.array(z.string().regex(E164, 'Enter numbers in E.164 form, e.g. +12165550123')).optional(),
});

router.post(
  '/',
  wrap(async (req, res) => {
    const body = parse(orderSchema, req.body ?? {});
    if (req.scope.isCustomer) requireCustomerAdmin(req);

    // A customer only ever ports into their own account.
    const tenantId = req.scope.isCustomer ? req.scope.tenantId : (body.tenant_id ?? null);
    let resellerId = req.scope.resellerId ?? null;
    if (tenantId) {
      const tenant = req.scope.assertTenant(tenantId);
      resellerId = tenant.reseller_id;
    }
    if (!resellerId) throw new HttpError(400, 'Choose the customer account this port is for');

    const reference = nextReference();
    const create = db.transaction(() => {
      const id = db
        .prepare(
          `INSERT INTO port_orders (reseller_id, tenant_id, reference, provider, status,
                                    losing_carrier, account_number, account_pin, authorized_name,
                                    business_name, service_street, service_city, service_state,
                                    service_postal, requested_date, notes)
           VALUES (?,?,?,?,'draft',?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          resellerId,
          tenantId,
          reference,
          porting().name,
          body.losing_carrier ?? '',
          body.account_number ?? '',
          body.account_pin ?? '',
          body.authorized_name ?? '',
          body.business_name ?? '',
          body.service_street ?? '',
          body.service_city ?? '',
          body.service_state ?? '',
          body.service_postal ?? '',
          body.requested_date || null,
          body.notes ?? '',
        ).lastInsertRowid;

      for (const e164 of dedupe(body.numbers ?? [])) addNumber(id, e164);
      recordEvent(id, 'draft', 'Order created');
      return id;
    });

    const id = create();
    audit(req, {
      action: 'port.created',
      entity: 'port_order',
      entityId: id,
      tenantId,
      detail: { reference, numbers: (body.numbers ?? []).length },
    });
    res.status(201).json({ data: db.prepare('SELECT * FROM port_orders WHERE id=?').get(id) });
  }),
);

router.patch(
  '/:id',
  wrap(async (req, res) => {
    const order = loadOrder(req);
    if (req.scope.isCustomer) requireCustomerAdmin(req);
    // Once it is with the carrier, changing the details underneath it would
    // put the record here out of step with the order they are working.
    if (order.status !== 'draft') {
      throw new HttpError(409, `A ${order.status} port can no longer be edited -- cancel it and raise a new one`);
    }
    const body = parse(orderSchema.omit({ numbers: true }).partial(), req.body);

    const fields = [
      'losing_carrier', 'account_number', 'account_pin', 'authorized_name', 'business_name',
      'service_street', 'service_city', 'service_state', 'service_postal', 'requested_date', 'notes',
    ];
    const sets = [];
    const params = [];
    for (const key of fields) {
      if (body[key] === undefined) continue;
      sets.push(`${key} = ?`);
      params.push(key === 'requested_date' ? body[key] || null : body[key]);
    }
    if (!sets.length) throw new HttpError(400, 'No updatable fields were provided');
    params.push(order.id);
    db.prepare(`UPDATE port_orders SET ${sets.join(', ')}, updated_at = datetime('now') WHERE id = ?`).run(...params);

    audit(req, { action: 'port.updated', entity: 'port_order', entityId: order.id, tenantId: order.tenant_id });
    res.json({ data: db.prepare('SELECT * FROM port_orders WHERE id=?').get(order.id) });
  }),
);

// ----------------------------------------------------------------- numbers --

router.post(
  '/:id/numbers',
  wrap(async (req, res) => {
    const order = loadOrder(req);
    if (req.scope.isCustomer) requireCustomerAdmin(req);
    if (order.status !== 'draft') throw new HttpError(409, 'Numbers can only be changed while the order is a draft');
    const { numbers } = parse(
      z.object({ numbers: z.array(z.string().regex(E164, 'Enter numbers in E.164 form')).min(1) }),
      req.body,
    );

    const added = [];
    const skipped = [];
    for (const e164 of dedupe(numbers)) {
      const normalized = normalize(e164);
      // Already ours, or already on another order -- either way, porting it
      // again is not a thing that can happen.
      if (db.prepare('SELECT 1 FROM dids WHERE e164 = ?').get(normalized)) {
        skipped.push({ e164: normalized, reason: 'already on this platform' });
        continue;
      }
      const onOrder = db
        .prepare(
          `SELECT o.reference FROM port_numbers n JOIN port_orders o ON o.id = n.order_id
            WHERE n.e164 = ? AND o.status NOT IN ('rejected','cancelled') AND o.id <> ?`,
        )
        .get(normalized, order.id);
      if (onOrder) {
        skipped.push({ e164: normalized, reason: `already on port ${onOrder.reference}` });
        continue;
      }
      if (addNumber(order.id, normalized)) added.push(normalized);
    }

    audit(req, {
      action: 'port.numbers_added',
      entity: 'port_order',
      entityId: order.id,
      tenantId: order.tenant_id,
      detail: { added: added.length, skipped: skipped.length },
    });
    res.json({ data: { added, skipped } });
  }),
);

router.delete(
  '/:id/numbers/:numberId',
  wrap(async (req, res) => {
    const order = loadOrder(req);
    if (req.scope.isCustomer) requireCustomerAdmin(req);
    if (order.status !== 'draft') throw new HttpError(409, 'Numbers can only be changed while the order is a draft');
    db.prepare('DELETE FROM port_numbers WHERE id = ? AND order_id = ?').run(
      Number(req.params.numberId),
      order.id,
    );
    res.json({ ok: true });
  }),
);

// ------------------------------------------------------------- transitions --

/** Hands the order to the carrier. Reseller and up: it commits their account. */
router.post(
  '/:id/submit',
  wrap(async (req, res) => {
    const order = loadOrder(req);
    if (req.scope.isCustomer) {
      throw new HttpError(403, 'Your provider submits the port -- they are the account holder with the carrier');
    }
    const numbers = db.prepare('SELECT * FROM port_numbers WHERE order_id = ?').all(order.id);

    const result = await porting().submit(order, numbers);
    if (result.provider_order_id) {
      db.prepare('UPDATE port_orders SET provider_order_id = ? WHERE id = ?').run(
        result.provider_order_id,
        order.id,
      );
    }
    const updated = applyStatus(order, result.status ?? 'submitted', {
      message: result.message ?? 'Submitted to the carrier',
      source: 'provider',
    });

    audit(req, {
      action: 'port.submitted',
      entity: 'port_order',
      entityId: order.id,
      tenantId: order.tenant_id,
      detail: { reference: order.reference, numbers: numbers.length },
    });
    res.json({ data: updated });
  }),
);

/**
 * Asks the carrier where the order is and records anything new.
 *
 * Safe for a customer to call: it is how they see their own port move
 * without having to ask anybody.
 */
router.post(
  '/:id/refresh',
  wrap(async (req, res) => {
    const order = loadOrder(req);
    if (isFinal(order.status)) return res.json({ data: order, changed: false });

    const result = await porting().status(order);
    if (!result?.status || result.status === order.status) {
      return res.json({ data: order, changed: false });
    }

    const updated = applyStatus(order, result.status, {
      message: result.message ?? '',
      source: 'provider',
      focDate: result.focDate,
      error: result.error,
    });
    res.json({ data: updated, changed: true });
  }),
);

router.post(
  '/:id/cancel',
  wrap(async (req, res) => {
    const order = loadOrder(req);
    if (req.scope.isCustomer) requireCustomerAdmin(req);
    const { reason } = parse(z.object({ reason: z.string().optional() }), req.body ?? {});
    const updated = applyStatus(order, 'cancelled', { message: reason || 'Cancelled in the portal' });
    audit(req, {
      action: 'port.cancelled',
      entity: 'port_order',
      entityId: order.id,
      tenantId: order.tenant_id,
      detail: { reference: order.reference, reason: reason ?? '' },
    });
    res.json({ data: updated });
  }),
);

// ------------------------------------------------------------------ helpers --

function loadOrder(req) {
  const order = db.prepare('SELECT * FROM port_orders WHERE id = ?').get(Number(req.params.id));
  if (!order) throw new HttpError(404, 'Port order not found');
  // 404 rather than 403 across a boundary, as everywhere else.
  if (order.tenant_id) req.scope.assertTenant(order.tenant_id);
  else if (!req.scope.isSuper && order.reseller_id !== req.scope.resellerId) {
    throw new HttpError(404, 'Port order not found');
  }
  return order;
}

/**
 * The PIN and account number are the credentials to somebody's account with
 * another carrier. A reseller needs them to file the order; nobody else has
 * any reason to read them back.
 */
function redact(req) {
  return (order) => {
    if (!req.scope.isCustomer) return order;
    return { ...order, account_pin: order.account_pin ? '****' : '' };
  };
}

function addNumber(orderId, e164) {
  try {
    db.prepare('INSERT INTO port_numbers (order_id, e164) VALUES (?,?)').run(orderId, normalize(e164));
    return true;
  } catch {
    return false; // already on this order
  }
}

const normalize = (e164) => (e164.startsWith('+') ? e164 : `+${e164}`);
const dedupe = (list) => [...new Set(list.map(normalize))];

function nextReference() {
  const n = db.prepare('SELECT count(*) AS n FROM port_orders').get().n + 1;
  return `PORT-${String(n).padStart(5, '0')}`;
}
