import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { audit } from '../lib/audit.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { throttle } from '../middleware/throttle.js';
import { choose, presenceChanged, presenceFor, presenceOn, presenceSettings, TEXT_MAX, wasUsed } from '../services/presence.js';
import { requireCustomerAdmin } from './extensions.js';

export const router = Router();

/**
 * Who is about (services/presence.js), for the people on the account.
 *
 * Nobody of the platform's or a reseller's sees it, whatever they may do
 * otherwise. They are numbered in a table of their own, so member of staff 12
 * would be taken for the customer's person 12 besides.
 */
function ownPerson(req) {
  if (req.user.is_staff || !req.user.tenant_id || !['customer_admin', 'customer_user'].includes(req.user.role)) {
    throw new HttpError(403, 'Who is available is shown to the people in this account only.');
  }
  if (req.tokenAudience !== 'portal') throw new HttpError(403, 'Who is available is shown on the web page only.');
  return req.user;
}

const tenantOf = (user) => db.prepare('SELECT * FROM tenants WHERE id = ?').get(user.tenant_id);
const byPerson = (req) => `${req.user.is_staff ? 'staff' : 'user'}-${req.user.id}`;

router.get('/', wrap(async (req, res) => res.json({ data: presenceFor(ownPerson(req)) })));

/**
 * What somebody chooses to show about themselves.
 *
 * Not written to the activity log, unlike other changes: one line for every
 * "back at three" would be the record of people's days that this does not keep.
 */
router.put(
  '/me',
  throttle({ name: 'presence-choose', limit: 60, windowMs: 60_000, keyBy: byPerson }),
  wrap(async (req, res) => {
    req.audited = true;
    const user = ownPerson(req);
    if (!presenceOn(tenantOf(user))) throw new HttpError(403, 'Showing who is available is not turned on for this account.');
    const body = parse(
      z.object({
        manual: z.enum(['', 'away', 'dnd']).optional().default(''),
        text: z.string().max(TEXT_MAX * 4).optional().default(''),
        until: z.iso.datetime({ offset: true }).nullable().optional().default(null),
      }),
      req.body,
    );
    res.json({ data: choose(user, body) });
  }),
);

/** Somebody is at the page. For what colleagues see, and so that chat does not tell a phone of what its owner is looking at. */
router.post(
  '/active',
  throttle({ name: 'presence-active', limit: 60, windowMs: 60_000, keyBy: byPerson }),
  wrap(async (req, res) => {
    req.audited = true;
    const user = ownPerson(req);
    const tenant = tenantOf(user);
    if (!presenceOn(tenant) && !(tenant.chat_allowed && tenant.chat_enabled)) throw new HttpError(403, 'This is not turned on for this account.');
    wasUsed(user);
    res.json({ data: { ok: true } });
  }),
);

router.get(
  '/settings',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    res.json({ data: presenceSettings(tenant.id) });
  }),
);

router.put(
  '/settings',
  wrap(async (req, res) => {
    // Whether people here see each other's comings and goings is the account's to say.
    if (req.user.is_staff || req.user.role !== 'customer_admin') throw new HttpError(403, 'Only an administrator of the account can change this.');
    const tenant = req.scope.resolveTenant(req);
    const { enabled } = parse(z.object({ enabled: z.boolean() }), req.body);
    db.prepare('UPDATE tenants SET presence_enabled = ? WHERE id = ?').run(Number(enabled), tenant.id);
    audit(req, { action: enabled ? 'presence.enabled' : 'presence.disabled', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id });
    presenceChanged(tenant.id);
    res.json({ data: presenceSettings(tenant.id) });
  }),
);
