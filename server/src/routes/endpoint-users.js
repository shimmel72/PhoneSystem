import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import {
  ensureEndpointUser,
  isInherent,
  linesHeld,
  membership,
  removeEndpointUser,
} from '../lib/endpoint-users.js';

export const router = Router();

/**
 * The accounts a company may hand a line to.
 *
 * A plain customer login appears here the moment it is created -- being able
 * to hold a phone is what a phone account is for. An administrator appears
 * here only when somebody adds them, and that act is the whole feature: they
 * keep the one login they already had, and it now also names them on this
 * company's phone system.
 */
router.get(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const rows = db
      .prepare(
        `SELECT m.id, m.tenant_id, m.user_id, m.status, m.created_at,
                nullif(m.display_name, '') AS display_name,
                u.name, u.email, u.role, u.account_kind, u.status AS account_status,
                u.tenant_id AS home_tenant_id, u.reseller_id,
                p.name AS plan_name, p.max_extensions
           FROM endpoint_users m
           JOIN users u ON u.id = m.user_id
           LEFT JOIN plans p ON p.id = u.plan_id
          WHERE m.tenant_id = ?
          ORDER BY u.name`,
      )
      .all(tenant.id);

    // The lines each one holds, in one query rather than per row.
    const lines = db
      .prepare(
        `SELECT id, user_id, number, display_name, status FROM extensions
          WHERE tenant_id = ? AND user_id IS NOT NULL ORDER BY number`,
      )
      .all(tenant.id);
    const byUser = new Map();
    for (const line of lines) {
      if (!byUser.has(line.user_id)) byUser.set(line.user_id, []);
      byUser.get(line.user_id).push(line);
    }

    res.json({
      data: rows.map((r) => ({
        ...r,
        // A phone account belongs to this company and nothing else. An
        // administrator listed here is a guest of it, and the difference
        // decides whether removing them is even offered.
        inherent: r.account_kind === 'phone' && r.home_tenant_id === tenant.id,
        extensions: byUser.get(r.user_id) ?? [],
      })),
    });
  }),
);

/**
 * Accounts that could be added but are not yet.
 *
 * Scoped to what the caller administers, which is what makes this the
 * feature it is: a reseller's administrator sees themselves and their own
 * staff, so they can put themselves on a customer's phone system without a
 * second account. A customer administrator sees only their own company's
 * logins, because those are the only accounts that are theirs to place.
 */
router.get(
  '/candidates',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireEndpointAdmin(req);
    const s = req.scope;

    let where;
    let params;
    if (s.isSuper) {
      // Everything the platform has, minus the logins of *other* customers --
      // one company's staff are not candidates for another's phone system.
      where = `(u.tenant_id IS NULL OR u.tenant_id = ?)`;
      params = [tenant.id];
    } else if (s.isReseller) {
      where = `u.reseller_id = ? AND (u.tenant_id IS NULL OR u.tenant_id = ?)`;
      params = [s.resellerId, tenant.id];
    } else {
      where = `u.tenant_id = ?`;
      params = [tenant.id];
    }

    const rows = db
      .prepare(
        `SELECT u.id, u.name, u.email, u.role, u.account_kind, u.tenant_id, t.name AS tenant_name
           FROM users u
           LEFT JOIN tenants t ON t.id = u.tenant_id
          WHERE ${where}
            AND u.status = 'active'
            AND NOT EXISTS (SELECT 1 FROM endpoint_users m
                             WHERE m.tenant_id = ? AND m.user_id = u.id)
          ORDER BY u.name`,
      )
      .all(...params, tenant.id);
    res.json({ data: rows });
  }),
);

const addSchema = z.object({
  user_id: z.coerce.number().int().positive(),
  display_name: z.string().optional(),
  tenant_id: z.coerce.number().optional(),
});

router.post(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireEndpointAdmin(req);
    const body = parse(addSchema, req.body);
    const user = assertPlaceable(req, body.user_id, tenant);

    if (membership(user.id, tenant.id)) {
      throw new HttpError(409, `${user.name} is already an endpoint user of this account`);
    }
    const row = ensureEndpointUser(user.id, tenant.id, { display_name: body.display_name ?? '' });

    audit(req, {
      action: 'endpoint_user.added',
      entity: 'user',
      entityId: user.id,
      tenantId: tenant.id,
      detail: { email: user.email, role: user.role },
    });
    res.status(201).json({ data: row });
  }),
);

const patchSchema = z.object({
  display_name: z.string().optional(),
  status: z.enum(['active', 'disabled']).optional(),
});

router.patch(
  '/:userId',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireEndpointAdmin(req);
    const row = loadMembership(req, tenant);
    const body = parse(patchSchema, req.body);

    const sets = [];
    const params = [];
    for (const key of ['display_name', 'status']) {
      if (body[key] !== undefined) (sets.push(`${key} = ?`), params.push(body[key]));
    }
    if (!sets.length) throw new HttpError(400, 'No updatable fields were provided');
    params.push(row.id);
    db.prepare(`UPDATE endpoint_users SET ${sets.join(', ')} WHERE id = ?`).run(...params);

    audit(req, {
      action: 'endpoint_user.updated',
      entity: 'user',
      entityId: row.user_id,
      tenantId: tenant.id,
      detail: body,
    });
    res.json({ data: membership(row.user_id, tenant.id) });
  }),
);

router.delete(
  '/:userId',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireEndpointAdmin(req);
    const row = loadMembership(req, tenant);
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);

    // A phone account has nowhere else to be. Taking its membership away
    // would leave a login that can neither administer anything nor be given a
    // number -- so the way to remove one of these is to remove the account.
    if (user && isInherent(user) && user.tenant_id === tenant.id) {
      throw new HttpError(
        409,
        `${user.name} is a phone account on this system, so they are always an endpoint user here. ` +
          'Delete the account, or make it a portal login, to take them off.',
      );
    }

    const held = linesHeld(row.user_id, tenant.id);
    const released = removeEndpointUser(row.user_id, tenant.id);
    audit(req, {
      action: 'endpoint_user.removed',
      entity: 'user',
      entityId: row.user_id,
      tenantId: tenant.id,
      detail: { released: held.map((l) => l.number) },
    });
    res.json({ ok: true, extensions_released: released.length, released });
  }),
);

function loadMembership(req, tenant) {
  const row = membership(Number(req.params.userId), tenant.id);
  if (!row) throw new HttpError(404, 'That account is not an endpoint user of this company');
  return row;
}

/**
 * Placing an account on a company's phone system is a decision about somebody
 * else's account, so the caller has to administer both ends: the company
 * (already checked by resolveTenant) and the account itself.
 *
 * Without the second half, a customer administrator could name any user id in
 * the platform and discover, from whether it worked, that the account exists.
 */
function assertPlaceable(req, userId, tenant) {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(userId));
  // Same answer whether the account is missing or simply not theirs.
  const denied = new HttpError(404, 'User not found');
  if (!user || user.status !== 'active') throw denied;
  const s = req.scope;

  // A login belonging to a *different* customer is never a candidate,
  // whoever is asking: their phone system is not this one.
  if (user.tenant_id && user.tenant_id !== tenant.id) throw denied;

  if (s.isSuper) return user;
  if (s.isReseller && user.reseller_id === s.resellerId) return user;
  if (s.isCustomer && user.tenant_id === s.tenantId) return user;
  throw denied;
}

function requireEndpointAdmin(req) {
  if (req.user.role === 'customer_user') {
    throw new HttpError(403, 'Only account administrators can change this');
  }
}
