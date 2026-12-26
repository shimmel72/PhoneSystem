import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse, optionalId } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { decrypt, encrypt } from '../lib/secrets.js';
import {
  porting, applyStatus, followCarrier, recordEvent, missingForSubmission, isFinal, isClosed,
} from '../services/porting.js';
import {
  KINDS, documentSent, documentsFor, documentsToSend, openDocument, removeDocument, storeDocument,
} from '../services/port-documents.js';

export const router = Router();

/**
 * Porting numbers in from another carrier.
 *
 * Who may do what, and why:
 *
 *   customer_user   nothing. Porting is not a self-service feature -- it
 *                   commits an account to a change of carrier, and a call
 *                   from a colleague asking where their number is does not
 *                   need the order behind it.
 *   customer_admin  read only. They watch their own account's ports and can
 *                   ask the carrier for a fresh status; they do not raise,
 *                   change or cancel one.
 *   reseller/super  everything. Submitting a port is a commitment made to a
 *                   third party on the reseller's account, under their
 *                   carrier relationship -- so the reseller owns the order.
 *
 * That is a deliberate narrowing: a customer used to be able to raise their
 * own order because they are the ones who know their account number with the
 * losing carrier. In practice the reseller files it either way, and an order
 * half-filled by somebody who then cannot submit it is worse than one the
 * reseller owns from the start.
 */

/** Porting is not visible to a plain user at all. */
router.use((req, _res, next) => {
  if (req.user.role === 'customer_user') {
    return next(new HttpError(403, 'Porting is handled by your account administrator'));
  }
  next();
});

/**
 * Guards everything that raises, changes, submits or withdraws an order.
 * Reading is open to a customer administrator; driving the order is not.
 */
function requirePortingOperator(req) {
  if (req.scope.isCustomer) {
    throw new HttpError(
      403,
      'Number porting is handled by your provider -- contact them to raise or change an order',
    );
  }
}

router.get(
  '/',
  wrap(async (req, res) => {
    const { where: visible, params: visibleParams } = visibleOrders(req);
    const extra = [];
    const extraParams = [];
    if (req.query.tenantId) {
      req.scope.assertTenant(req.query.tenantId);
      extra.push('p.tenant_id = ?');
      extraParams.push(Number(req.query.tenantId));
    }
    if (req.query.status) (extra.push('p.status = ?'), extraParams.push(req.query.status));
    // Find an order by one of the numbers on it. The number is what somebody
    // rings up about -- nobody phones in quoting PORT-00042.
    if (req.query.number) {
      extra.push(
        `EXISTS (SELECT 1 FROM port_numbers n
                  WHERE n.order_id = p.id AND replace(replace(replace(replace(n.e164,
                        '+',''), '-',''), ' ',''), '(','') LIKE ?)`,
      );
      extraParams.push(`%${digitsOnly(req.query.number)}%`);
    }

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
      .all(...visibleParams, ...extraParams);

    res.json({ data: rows.map(redact(req)) });
  }),
);

/**
 * The status board: every port in flight, with its numbers.
 *
 * Deliberately its own endpoint rather than a filter on the list. Somebody
 * watching a port wants one question answered -- where is my number, and
 * when does it move -- and that needs the numbers, the committed date and
 * how stale the answer is, all in one request. The full list is for managing
 * orders; this is for waiting on them.
 *
 * Declared before /:id, or Express would read "status" as an order id.
 */
router.get(
  '/status',
  wrap(async (req, res) => {
    const { where, params } = visibleOrders(req);
    const extra = [];
    const extraParams = [];
    if (req.query.tenantId) {
      req.scope.assertTenant(req.query.tenantId);
      extra.push('p.tenant_id = ?');
      extraParams.push(Number(req.query.tenantId));
    }
    if (req.query.number) {
      extra.push(
        `EXISTS (SELECT 1 FROM port_numbers n
                  WHERE n.order_id = p.id AND replace(replace(replace(replace(n.e164,
                        '+',''), '-',''), ' ',''), '(','') LIKE ?)`,
      );
      extraParams.push(`%${digitsOnly(req.query.number)}%`);
    }

    // Finished orders are included, but only recent ones: a port that
    // completed last quarter is history, not status.
    const rows = db
      .prepare(
        `SELECT p.id, p.tenant_id, p.reference, p.status, p.provider, p.provider_order_id,
                p.losing_carrier, p.requested_date, p.foc_date, p.completed_at,
                p.last_error, p.last_checked_at, p.created_at, p.updated_at,
                t.name AS tenant_name, r.name AS reseller_name
           FROM port_orders p
           LEFT JOIN tenants t ON t.id = p.tenant_id
           JOIN resellers r    ON r.id = p.reseller_id
          WHERE ${where}
            AND (p.status NOT IN ('completed','cancelled','rejected')
                 OR p.updated_at >= datetime('now', '-30 days'))
            ${extra.length ? 'AND ' + extra.join(' AND ') : ''}
          ORDER BY
            -- In-flight first, and within that the ones with a committed date
            -- soonest, because that is the one people are counting down to.
            CASE WHEN p.status IN ('completed','cancelled','rejected') THEN 1 ELSE 0 END,
            p.foc_date IS NULL, p.foc_date,
            p.created_at DESC
          LIMIT 200`,
      )
      .all(...params, ...extraParams);

    const numbersFor = db.prepare(
      `SELECT e164, status, portable, portability_note FROM port_numbers
        WHERE order_id = ? ORDER BY e164`,
    );

    res.json({
      data: rows.map((o) => ({
        ...o,
        in_flight: !isFinal(o.status),
        numbers: numbersFor.all(o.id),
      })),
    });
  }),
);

/**
 * Asks the carrier about every order still in flight, in one go.
 *
 * The per-order refresh exists too, but somebody looking at a board of eight
 * ports should not have to click eight times to find out whether any of them
 * moved. Bounded to the orders that can still change -- a completed port has
 * nothing to tell us and would just be a wasted call to Telnyx.
 */
router.post(
  '/refresh',
  wrap(async (req, res) => {
    const { where, params } = visibleOrders(req);
    // Narrowed to one company when the caller is working in one, so this
    // asks about what they are looking at rather than quietly polling the
    // carrier for every other customer's orders as well.
    const scoped = [];
    if (req.query.tenantId) {
      req.scope.assertTenant(req.query.tenantId);
      scoped.push(Number(req.query.tenantId));
    }
    const orders = db
      .prepare(
        `SELECT * FROM port_orders p
          WHERE ${where} AND p.provider_order_id <> ''
                         AND (p.status NOT IN ('completed','cancelled','rejected')
                              -- The carrier can lift a rejection itself, so a
                              -- recent one is still asked about.
                              OR (p.status = 'rejected' AND p.updated_at >= datetime('now', '-60 days')))
                         ${scoped.length ? 'AND p.tenant_id = ?' : ''}
          ORDER BY p.created_at LIMIT 50`,
      )
      .all(...params, ...scoped);

    const provider = porting();
    const markChecked = db.prepare(`UPDATE port_orders SET last_checked_at = datetime('now') WHERE id = ?`);
    const changed = [];
    const failed = [];

    for (const order of orders) {
      try {
        const result = await provider.status(order);
        markChecked.run(order.id);
        const updated = followSince(order, result);
        if (updated && updated.status !== order.status) {
          changed.push({ reference: order.reference, from: order.status, to: updated.status });
        }
      } catch (err) {
        // One carrier error must not abandon the rest of the board. The
        // order keeps its last known status and says why it is stale.
        failed.push({ reference: order.reference, error: err.message });
      }
    }

    if (changed.length) {
      audit(req, {
        action: 'porting.refreshed',
        entity: 'port_order',
        entityId: changed.map((c) => c.reference).join(','),
        detail: { checked: orders.length, changed, failed },
      });
    }

    res.json({ data: { checked: orders.length, changed, failed } });
  }),
);

/**
 * Numbers leaving us. We do not approve these -- the winning carrier does,
 * and the FCC expects a losing carrier not to obstruct a port -- but the
 * account has to be told, and billing has to stop on the right day.
 */
router.get(
  '/port-outs',
  wrap(async (req, res) => {
    const { sql, params } = req.scope.tenantFilter('p.tenant_id');
    const rows = db
      .prepare(
        `SELECT p.*, t.name AS tenant_name
           FROM port_out_requests p
           LEFT JOIN tenants t ON t.id = p.tenant_id
          WHERE ${sql}
          ORDER BY p.created_at DESC
          LIMIT 200`,
      )
      .all(...params);
    res.json({ data: rows.map((r) => ({ ...r, numbers: JSON.parse(r.numbers || '[]') })) });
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
        documents: documentsFor(order.id),
        loa_available: loaAvailable(req, order, numbers),
        // A rejection is where an order waits for somebody to put it right.
        can_reopen: order.status === 'rejected' && !req.scope.isCustomer,
      },
    });
  }),
);

/**
 * Whether the Letter of Authorization can be downloaded now. The carrier
 * makes it from its own copy of the order, so there has to be one, or somebody
 * who may set one up (POST /:id/prepare) and the details to do it with.
 */
function loaAvailable(req, order, numbers) {
  if (isClosed(order.status)) return false;
  if (order.provider_order_id) return true;
  if (porting().name === 'simulated') return true;
  return !req.scope.isCustomer && order.status === 'draft' && !missingForSubmission(order, numbers).length;
}

const E164 = /^\+?[1-9]\d{7,14}$/;

const orderSchema = z.object({
  tenant_id: optionalId(),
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
    requirePortingOperator(req);

    // The company this port is for. Taken from the body, and otherwise from
    // the account the operator is currently working in -- raising an order
    // while looking at one customer means it is for that customer, and having
    // to say so a second time is how orders end up assigned to nobody.
    const tenantId = body.tenant_id ?? (req.query.tenantId ? Number(req.query.tenantId) : null);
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
          encrypt(body.account_pin ?? ''),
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
    res.status(201).json({ data: redact(req)(db.prepare('SELECT * FROM port_orders WHERE id=?').get(id)) });
  }),
);

router.patch(
  '/:id',
  wrap(async (req, res) => {
    const order = loadToChange(req);
    // Once it is with the carrier, changing the details underneath it would
    // put the record here out of step with the order they are working.
    if (order.status !== 'draft') {
      throw new HttpError(409, `${
        order.status === 'rejected'
          ? 'This port was rejected. Choose "Correct and resubmit" first, then change its details'
          : `A ${order.status} port can no longer be edited — cancel it and raise a new one`
      }`);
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
      if (key === 'requested_date') params.push(body[key] || null);
      else params.push(key === 'account_pin' ? encrypt(body[key]) : body[key]);
    }
    if (!sets.length) throw new HttpError(400, 'Nothing to change');
    params.push(order.id);
    db.prepare(`UPDATE port_orders SET ${sets.join(', ')}, updated_at = datetime('now') WHERE id = ?`).run(...params);

    audit(req, { action: 'port.updated', entity: 'port_order', entityId: order.id, tenantId: order.tenant_id });
    res.json({ data: redact(req)(db.prepare('SELECT * FROM port_orders WHERE id=?').get(order.id)) });
  }),
);

// ----------------------------------------------------------------- numbers --

router.post(
  '/:id/numbers',
  wrap(async (req, res) => {
    const order = loadToChange(req);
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
    const order = loadToChange(req);
    if (order.status !== 'draft') throw new HttpError(409, 'Numbers can only be changed while the order is a draft');
    db.prepare('DELETE FROM port_numbers WHERE id = ? AND order_id = ?').run(
      Number(req.params.numberId),
      order.id,
    );
    res.json({ ok: true });
  }),
);

/**
 * Asks the carrier whether these numbers can move at all.
 *
 * Before an LOA is signed, not after: discovering a number is not portable
 * once the customer has signed paperwork is a bad way to find out.
 */
router.post(
  '/:id/check-portability',
  wrap(async (req, res) => {
    const order = loadOrder(req);
    // Writes portability back onto the numbers and spends a carrier call to
    // do it, so it belongs with the rest of building the order.
    requirePortingOperator(req);
    const numbers = db.prepare('SELECT * FROM port_numbers WHERE order_id = ?').all(order.id);
    if (!numbers.length) throw new HttpError(400, 'Add some numbers first');

    const results = await porting().checkPortability(numbers.map((n) => n.e164));
    const update = db.prepare('UPDATE port_numbers SET portable = ?, portability_note = ? WHERE id = ?');
    const byNumber = new Map(results.map((r) => [r.e164, r]));
    for (const n of numbers) {
      const r = byNumber.get(n.e164);
      if (r) update.run(r.portable ? 1 : 0, r.note ?? '', n.id);
    }

    const blocked = results.filter((r) => !r.portable);
    recordEvent(
      order.id,
      order.status,
      blocked.length
        ? `Portability check: ${blocked.length} of ${results.length} cannot move`
        : `Portability check: all ${results.length} numbers can move`,
      'provider',
    );
    res.json({ data: { results, portable: results.length - blocked.length, blocked: blocked.length } });
  }),
);

/** The driver's way of writing down the carrier's id the moment there is one. */
const keepId = (order) => (id) => {
  db.prepare('UPDATE port_orders SET provider_order_id = ?, provider = ? WHERE id = ?').run(id, porting().name, order.id);
};

/**
 * Orders being worked on with the carrier right now.
 *
 * Two people pressing Submit, or one pressing it twice, would each make an
 * order at the carrier for the same numbers. And what the carrier is being
 * sent was read when the work began: a number added meanwhile would show on
 * the order here and never reach the carrier, and an order cancelled here
 * meanwhile would go on moving there. So everything that changes an order
 * comes through loadToChange, and waits.
 */
const busy = new Set();
function assertNotBusy(order) {
  if (busy.has(order.id)) {
    throw new HttpError(409, `${order.reference} is being sent to the carrier right now, so nothing was changed. Wait a moment, then look at its status.`);
  }
}

async function oneAtATime(order, work) {
  assertNotBusy(order);
  busy.add(order.id);
  try {
    return await work();
  } finally {
    busy.delete(order.id);
  }
}

/**
 * Sets a draft up at the carrier without filing it, which is what its Letter
 * of Authorization is made from. The customer has to sign that before there
 * is anything to submit, so waiting for the submission would be too late.
 */
router.post(
  '/:id/prepare',
  wrap(async (req, res) => {
    const order = loadToChange(req);
    if (order.status !== 'draft') throw new HttpError(409, 'Only a draft is set up with the carrier; this order has already been sent');
    const numbers = db.prepare('SELECT * FROM port_numbers WHERE order_id = ?').all(order.id);
    await oneAtATime(order, () => porting().prepare(order, numbers, { keep: keepId(order) }));
    audit(req, {
      action: 'port.prepared',
      entity: 'port_order',
      entityId: order.id,
      tenantId: order.tenant_id,
      detail: { reference: order.reference },
    });
    res.json({ data: redact(req)(db.prepare('SELECT * FROM port_orders WHERE id=?').get(order.id)) });
  }),
);

/**
 * The Letter of Authorisation, pre-filled by the carrier from the order --
 * so the details on the form are the ones the losing carrier matches
 * against, rather than a template we fill in separately and get subtly wrong.
 */
router.get(
  '/:id/loa',
  wrap(async (req, res) => {
    const order = loadOrder(req);
    const { contentType, body } = await porting().loaTemplate(order);
    audit(req, {
      action: 'port.loa_downloaded',
      entity: 'port_order',
      entityId: order.id,
      tenantId: order.tenant_id,
      detail: { reference: order.reference },
    });
    res.setHeader('content-type', contentType);
    res.setHeader('content-disposition', `attachment; filename="LOA-${order.reference}.${contentType.includes('pdf') ? 'pdf' : 'txt'}"`);
    res.send(body);
  }),
);

/** Records the ids of documents already uploaded to the carrier. */
router.post(
  '/:id/documents',
  wrap(async (req, res) => {
    const order = loadToChange(req);
    const body = parse(
      z.object({
        loa_document_id: z.string().optional(),
        invoice_document_id: z.string().optional(),
      }),
      req.body,
    );
    const sets = [];
    const params = [];
    for (const key of ['loa_document_id', 'invoice_document_id']) {
      if (body[key] === undefined) continue;
      sets.push(`${key} = ?`);
      params.push(body[key]);
    }
    if (!sets.length) throw new HttpError(400, 'No document ids were provided');
    params.push(order.id);
    db.prepare(`UPDATE port_orders SET ${sets.join(', ')}, updated_at=datetime('now') WHERE id = ?`).run(...params);
    recordEvent(order.id, order.status, 'Documents attached', 'portal');
    res.json({ data: redact(req)(db.prepare('SELECT * FROM port_orders WHERE id=?').get(order.id)) });
  }),
);

const uploadSchema = z.object({
  // The file, base64, as a fax is sent: one request, authorised like every other.
  document: z.string().min(1, 'Choose the file to upload'),
  filename: z.string().max(200).optional(),
});

/**
 * Stores the signed LOA or the losing carrier's bill. They are sent to the
 * carrier with the order, not now: it deletes a file that is not attached to
 * an order within half an hour (see services/port-documents.js).
 */
router.post(
  '/:id/documents/:kind',
  wrap(async (req, res) => {
    const order = loadToChange(req);
    const { kind } = req.params;
    if (!Object.hasOwn(KINDS, kind)) throw new HttpError(404, 'A port has two documents: loa and invoice');
    if (order.status !== 'draft') {
      throw new HttpError(
        409,
        order.status === 'rejected'
          ? 'This port was rejected. Choose "Correct and resubmit" first, then upload the document'
          : 'Documents go with the order when it is submitted, and this one already has been',
      );
    }
    const body = parse(uploadSchema, req.body ?? {});
    const buffer = Buffer.from(body.document.replace(/^data:[^,]*,/, ''), 'base64');
    const stored = storeDocument(order, { kind, buffer, filename: body.filename ?? '', by: req.user.email });
    recordEvent(order.id, order.status, `Uploaded the ${KINDS[kind]}`, 'portal');
    audit(req, {
      action: 'port.document_uploaded',
      entity: 'port_order',
      entityId: order.id,
      tenantId: order.tenant_id,
      detail: { reference: order.reference, kind, filename: stored.filename, bytes: stored.bytes, sha256: stored.sha256 },
    });
    res.status(201).json({ data: stored });
  }),
);

/**
 * One of those documents, back again. For whoever may read the order, and
 * always as a download, so nothing in it runs as a page of the portal.
 */
router.get(
  '/:id/documents/:documentId',
  wrap(async (req, res) => {
    const order = loadOrder(req);
    const file = openDocument(order.id, req.params.documentId);
    if (!file) throw new HttpError(404, 'That document is not on this order');
    audit(req, {
      action: 'port.document_opened',
      entity: 'port_order',
      entityId: order.id,
      tenantId: order.tenant_id,
      detail: { reference: order.reference, kind: file.kind, filename: file.filename },
    });
    res
      .type(file.content_type)
      .set('content-disposition', `attachment; filename="${file.filename.replace(/"/g, '')}"`)
      .set('x-content-type-options', 'nosniff')
      .set('cache-control', 'private, no-store')
      .send(file.buffer);
  }),
);

router.delete(
  '/:id/documents/:documentId',
  wrap(async (req, res) => {
    const order = loadToChange(req);
    if (order.status !== 'draft') throw new HttpError(409, 'Documents can only be changed while the order is a draft');
    const removed = removeDocument(order.id, req.params.documentId);
    if (!removed) throw new HttpError(404, 'That document is not on this order');
    recordEvent(order.id, order.status, `Removed the ${KINDS[removed.kind]}`, 'portal');
    audit(req, {
      action: 'port.document_removed',
      entity: 'port_order',
      entityId: order.id,
      tenantId: order.tenant_id,
      detail: { reference: order.reference, kind: removed.kind, filename: removed.filename },
    });
    res.json({ ok: true });
  }),
);

// ------------------------------------------------------------- transitions --

/** Hands the order to the carrier. Reseller and up: it commits their account. */
router.post(
  '/:id/submit',
  wrap(async (req, res) => {
    const order = loadToChange(req);
    if (order.status !== 'draft') {
      throw new HttpError(409, `A ${order.status} port cannot be submitted${order.status === 'rejected' ? ' until it is reopened: choose "Correct and resubmit"' : ''}`);
    }
    const numbers = db.prepare('SELECT * FROM port_numbers WHERE order_id = ?').all(order.id);

    const updated = await oneAtATime(order, async () => {
      const keep = keepId(order);
      const result = await porting().submit(order, numbers, {
        keep,
        documents: documentsToSend(order),
        sent: (kind, id) => documentSent(order, kind, id),
      });
      if (result.provider_order_id) keep(result.provider_order_id);
      // The carrier can answer a moment later, or be further on already. What
      // happened here is a submission, and that is recorded either way.
      const fresh = db.prepare('SELECT * FROM port_orders WHERE id = ?').get(order.id);
      const submitted = fresh.status === 'draft'
        ? applyStatus(fresh, 'submitted', { message: result.message ?? 'Submitted to the carrier', source: 'provider' })
        : fresh;
      return followCarrier(submitted, { ...result, message: `The carrier reports it as ${result.status}` }) ?? submitted;
    });

    audit(req, {
      action: 'port.submitted',
      entity: 'port_order',
      entityId: order.id,
      tenantId: order.tenant_id,
      detail: { reference: order.reference, numbers: numbers.length },
    });
    res.json({ data: redact(req)(updated) });
  }),
);

/**
 * Takes a rejected order back to a draft, to be corrected and sent again.
 *
 * The same order, not a new one: the carrier is still holding it with its
 * reason, and answers a correction sooner than it starts over.
 */
router.post(
  '/:id/reopen',
  wrap(async (req, res) => {
    const order = loadToChange(req);
    if (order.status !== 'rejected') throw new HttpError(409, `Only a rejected port is corrected and sent again; this one is ${order.status}`);
    // Kept on the page: it is what has to be put right.
    const updated = applyStatus(order, 'draft', { message: 'Reopened to correct and resubmit', error: order.last_error });
    audit(req, {
      action: 'port.reopened',
      entity: 'port_order',
      entityId: order.id,
      tenantId: order.tenant_id,
      detail: { reference: order.reference, rejected_for: order.last_error },
    });
    res.json({ data: redact(req)(updated) });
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
    if (isClosed(order.status)) return res.json({ data: redact(req)(order), changed: false });

    const result = await porting().status(order);
    // Stamped whether or not anything moved: "asked ten seconds ago and it
    // has not budged" is a different answer from "nobody has asked in a week".
    db.prepare(`UPDATE port_orders SET last_checked_at = datetime('now') WHERE id = ?`).run(order.id);
    const updated = followSince(order, result);
    res.json({
      data: redact(req)(updated ?? reload(order)),
      changed: Boolean(updated),
    });
  }),
);

router.post(
  '/:id/cancel',
  wrap(async (req, res) => {
    const order = loadToChange(req);
    const { reason } = parse(z.object({ reason: z.string().optional() }), req.body ?? {});

    // A draft was never with anybody, so it just stops -- unless the carrier
    // holds a draft of it too, which is taken back. Anything already submitted
    // has to be withdrawn through the carrier, and stays in cancel_pending
    // until they confirm -- ports do occasionally complete after a
    // cancellation request, and showing "cancelled" while numbers are still
    // moving is a lie somebody then has to unpick.
    let next = 'cancelled';
    let message = reason || 'Cancelled in the portal';
    if (order.status !== 'draft' || order.provider_order_id) {
      const result = await oneAtATime(order, () => porting().cancel(order));
      next = result.status ?? 'cancel_pending';
      message = result.message ?? message;
    }
    // As it is now, not as it was before the carrier was asked: its own notice
    // can arrive first, and numbers that have landed are not on their way out.
    const now = reload(order);
    const updated = now.status === 'cancelled' && order.status !== 'cancelled'
      ? now
      : applyStatus(now, next, { message, source: order.status === 'draft' ? 'portal' : 'provider' });
    audit(req, {
      action: 'port.cancelled',
      entity: 'port_order',
      entityId: order.id,
      tenantId: order.tenant_id,
      detail: { reference: order.reference, reason: reason ?? '' },
    });
    res.json({ data: redact(req)(updated) });
  }),
);

// ------------------------------------------------------------------ helpers --

function loadOrder(req) {
  const order = db.prepare('SELECT * FROM port_orders WHERE id = ?').get(Number(req.params.id));
  // 404 rather than 403 across a boundary, as everywhere else.
  const denied = new HttpError(404, 'Port order not found');
  if (!order) throw denied;

  if (order.tenant_id) {
    req.scope.assertTenant(order.tenant_id);
    return order;
  }

  // An order with no company on it yet is the reseller's own work in
  // progress. A customer must never reach one, even though they carry the
  // same reseller_id as their provider: the carrier account number on it
  // belongs to whichever company the reseller is about to assign it to,
  // which is not this one. Matching on reseller_id alone let a customer read
  // a competitor's credentials with their losing carrier.
  if (req.scope.isCustomer) throw denied;
  if (!req.scope.isSuper && order.reseller_id !== req.scope.resellerId) throw denied;
  return order;
}

/** An order somebody is about to change: theirs to change, and not in the middle of being sent. */
function loadToChange(req) {
  const order = loadOrder(req);
  requirePortingOperator(req);
  assertNotBusy(order);
  return order;
}

const reload = (order) => db.prepare('SELECT * FROM port_orders WHERE id = ?').get(order.id);

/**
 * Records what the carrier answered, on the order as it is now. It can have
 * been cancelled, or have moved on, between the question and the answer.
 */
function followSince(order, result) {
  const now = reload(order);
  return isClosed(now.status) ? null : followCarrier(now, result ?? {});
}

/**
 * The PIN and account number are the credentials to somebody's account with
 * another carrier. A reseller needs them to file the order; nobody else has
 * any reason to read them back.
 */
/**
 * Which port orders this caller may see.
 *
 * An order raised before a customer account is chosen has no tenant_id, so a
 * reseller's own drafts have to come back on the reseller id too -- the
 * tenant filter alone would hide the orders they are in the middle of
 * creating.
 */
function visibleOrders(req) {
  const { sql, params } = req.scope.tenantFilter('p.tenant_id');
  if (req.scope.isCustomer) return { where: sql, params: [...params] };
  const orphans = `(p.tenant_id IS NULL AND p.reseller_id ${req.scope.unbounded ? 'IS NOT NULL' : '= ?'})`;
  return {
    where: `(${sql} OR ${orphans})`,
    params: req.scope.unbounded ? [...params] : [...params, req.scope.resellerId],
  };
}

function redact(req) {
  return (order) => {
    if (req.scope.isCustomer) return { ...order, account_pin: order.account_pin ? '****' : '' };
    // Stored encrypted, and read here by the person who has to check it.
    return { ...order, account_pin: decrypt(order.account_pin) };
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

/**
 * Digits only, so a search matches however the number was typed. People
 * paste `(216) 555-0100`, `+12165550100` and `216-555-0100` for the same
 * number, and none of them matches the stored E.164 as a substring.
 */
const digitsOnly = (value) => String(value ?? '').replace(/\D/g, '');

const normalize = (e164) => (e164.startsWith('+') ? e164 : `+${e164}`);
const dedupe = (list) => [...new Set(list.map(normalize))];

function nextReference() {
  const n = db.prepare('SELECT count(*) AS n FROM port_orders').get().n + 1;
  return `PORT-${String(n).padStart(5, '0')}`;
}
