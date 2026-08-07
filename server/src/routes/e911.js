import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { coverage, locationFor, isDispatchable, formatAddress, callerName } from '../services/e911.js';

export const router = Router();

/**
 * Emergency locations, one per person.
 *
 * Authorisation here is deliberately *not* the same as everywhere else. A
 * plain user may change their own record, which is a right they do not have
 * over their own plan or their own extension assignment. That is on purpose:
 * a softphone moves with the person, and RAY BAUM'S Act expects the holder of
 * a non-fixed device to be able to keep their registered location current.
 * Making them file a ticket to correct the address the ambulance is sent to
 * would be the less safe design.
 *
 * Every write is audited with the previous address, because the question
 * asked after an incident is what the system held at the time of the call.
 */

/** Every line on the account and the location a 911 call from it would send. */
router.get(
  '/coverage',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    res.json({ data: coverage(tenant.id) });
  }),
);

/** Registered locations for the account, with the people who have none. */
router.get(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const rows = db
      .prepare(
        `SELECT u.id AS user_id, u.name AS user_name, u.email, u.role,
                l.id AS location_id, l.caller_name, l.company_name, l.street, l.unit,
                l.city, l.state, l.postal_code, l.country, l.status, l.notes,
                l.verified_at, l.updated_at,
                (SELECT count(*) FROM extensions e WHERE e.user_id = u.id) AS line_count
           FROM users u
           LEFT JOIN e911_locations l ON l.user_id = u.id
          WHERE u.tenant_id = ?
          ORDER BY u.name`,
      )
      .all(tenant.id);

    res.json({
      data: rows.map((r) => ({
        ...r,
        // A plain user sees only their own address; a colleague's home
        // address is not theirs to read.
        ...(req.user.role === 'customer_user' && r.user_id !== req.user.id
          ? { street: null, unit: null, city: null, state: null, postal_code: null, caller_name: null }
          : {}),
        dispatchable: isDispatchable(r.location_id ? r : null),
        formatted: r.location_id && !(req.user.role === 'customer_user' && r.user_id !== req.user.id)
          ? formatAddress(r)
          : '',
      })),
    });
  }),
);

router.get(
  '/:userId',
  wrap(async (req, res) => {
    const user = loadUser(req, { write: false });
    const loc = locationFor(user.id);
    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(user.tenant_id);
    res.json({
      data: {
        user_id: user.id,
        user_name: user.name,
        company_name: tenant.name,
        location: loc,
        dispatchable: isDispatchable(loc),
        formatted: formatAddress(loc),
        caller_name: callerName(loc, { company: tenant.name, person: user.name }),
      },
    });
  }),
);

const locationSchema = z.object({
  street: z.string().min(1, 'Street address is required'),
  unit: z.string().optional(),
  city: z.string().min(1, 'City is required'),
  state: z.string().min(1, 'State is required'),
  postal_code: z.string().min(1, 'ZIP or postal code is required'),
  country: z.string().length(2, 'Use a two-letter country code').optional(),
  caller_name: z.string().optional(),
  notes: z.string().optional(),
  // Only the operator says an address passed carrier validation; a customer
  // marking their own address "verified" would mean nothing.
  status: z.enum(['unverified', 'verified', 'rejected']).optional(),
});

/** Register or correct the location for one person. */
router.put(
  '/:userId',
  wrap(async (req, res) => {
    const user = loadUser(req, { write: true });
    const body = parse(locationSchema, req.body);
    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(user.tenant_id);
    const before = locationFor(user.id);

    // Changing the address invalidates any previous carrier validation: the
    // new one has not been checked, whatever the old one's state was.
    const addressChanged =
      !before ||
      ['street', 'unit', 'city', 'state', 'postal_code'].some(
        (f) => String(before[f] ?? '') !== String(body[f] ?? ''),
      );
    const status = req.scope.isCustomer
      ? addressChanged
        ? 'unverified'
        : before.status
      : (body.status ?? (addressChanged ? 'unverified' : before.status));

    db.prepare(
      `INSERT INTO e911_locations
         (tenant_id, user_id, caller_name, company_name, street, unit, city, state,
          postal_code, country, status, notes, verified_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?, datetime('now'))
       ON CONFLICT(user_id) DO UPDATE SET
         caller_name = excluded.caller_name,
         company_name = excluded.company_name,
         street = excluded.street,
         unit = excluded.unit,
         city = excluded.city,
         state = excluded.state,
         postal_code = excluded.postal_code,
         country = excluded.country,
         status = excluded.status,
         notes = excluded.notes,
         verified_at = excluded.verified_at,
         updated_at = datetime('now')`,
    ).run(
      user.tenant_id,
      user.id,
      body.caller_name ?? '',
      tenant.name,
      body.street,
      body.unit ?? '',
      body.city,
      body.state,
      body.postal_code,
      (body.country ?? 'US').toUpperCase(),
      status,
      body.notes ?? '',
      status === 'verified' ? new Date().toISOString() : null,
    );

    const after = locationFor(user.id);
    audit(req, {
      action: 'e911.registered',
      entity: 'e911_location',
      entityId: after.id,
      tenantId: user.tenant_id,
      // The previous address is kept deliberately: after an incident the
      // question is what the system held when the call was placed.
      detail: {
        user: user.email,
        from: before ? formatAddress(before) : null,
        to: formatAddress(after),
        status: after.status,
      },
    });

    res.json({
      data: { location: after, dispatchable: isDispatchable(after), formatted: formatAddress(after) },
    });
  }),
);

/**
 * Removing a location leaves the holder with no dispatchable address, so it
 * is an administrator's decision and it is logged loudly.
 */
router.delete(
  '/:userId',
  wrap(async (req, res) => {
    const user = loadUser(req, { write: true });
    if (req.user.role === 'customer_user') {
      throw new HttpError(403, 'Only an administrator can remove an emergency location');
    }
    const before = locationFor(user.id);
    if (!before) throw new HttpError(404, 'No location registered for that user');
    db.prepare('DELETE FROM e911_locations WHERE user_id = ?').run(user.id);
    audit(req, {
      action: 'e911.removed',
      entity: 'e911_location',
      entityId: before.id,
      tenantId: user.tenant_id,
      detail: { user: user.email, was: formatAddress(before) },
    });
    res.json({ ok: true });
  }),
);

/**
 * Loads the person whose location is being read or written, and decides
 * whether this caller may do it.
 *
 * Reads and writes differ: a plain user may read and write their own record,
 * and neither read nor write a colleague's -- a home address is not
 * something the rest of the office needs.
 */
function loadUser(req, { write }) {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(req.params.userId));
  // 404 rather than 403 across a tenant boundary, as everywhere else, so the
  // API never confirms which user ids exist.
  if (!user || !user.tenant_id) throw new HttpError(404, 'User not found');
  req.scope.assertTenant(user.tenant_id);

  if (req.user.role === 'customer_user' && user.id !== req.user.id) {
    throw new HttpError(403, write ? 'You can only change your own emergency location' : 'That is not your record');
  }
  return user;
}
