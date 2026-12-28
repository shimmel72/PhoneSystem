import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { requireCustomerAdmin } from './extensions.js';
import { asterisk } from '../services/asterisk.js';
import { configurationTouched } from '../services/auto-apply.js';
import { locationFor, formatAddress, emergencyCallback } from '../services/e911.js';
import {
  hotdeskOn, readiness, signOut, unlock, lastSignOutTime, SIGN_IN_CODE, SIGN_OUT_CODE, LOCK_AFTER, LOCK_MINUTES,
} from '../services/hotdesk.js';

/**
 * Hot desking, for the account's administrators (and staff inside the
 * account): turning it on, choosing the phones, the automatic sign-out time,
 * and seeing who is signed in where. Signing in itself is done on the phone,
 * with the person's extension and voicemail PIN -- see services/hotdesk.js.
 */
export const router = Router();

/**
 * Which handsets can carry a "Sign in" key, by the brand its file is made
 * for. Yealink, Fanvil and Grandstream templates write programmable keys that
 * dial a code; Polycom's key list only carries keys with a lamp, and the Snom
 * and Cisco templates write no programmable keys at all. Every brand can dial
 * the codes.
 */
const KEY_BRANDS = new Set(['yealink', 'fanvil', 'grandstream']);

function adminTenant(req) {
  const tenant = req.scope.resolveTenant(req);
  requireCustomerAdmin(req);
  return tenant;
}

const tenantRow = (id) => db.prepare('SELECT * FROM tenants WHERE id = ?').get(Number(id));

function overview(tenant) {
  const phones = db
    .prepare(
      `SELECT d.*, home.number AS home_number, home.display_name AS home_name,
              e.number AS signed_number, coalesce(u.name, e.display_name) AS signed_name,
              coalesce(pm.vendor, d.vendor) AS brand
         FROM devices d
         LEFT JOIN extensions home ON home.id = d.extension_id
         LEFT JOIN extensions e    ON e.id = d.hotdesk_extension_id
         LEFT JOIN users u         ON u.id = e.user_id
         LEFT JOIN phone_models pm ON pm.id = d.phone_model_id
        WHERE d.tenant_id = ? AND d.kind = 'desk_phone'
        ORDER BY d.hotdesk DESC, d.label, d.id`,
    )
    .all(tenant.id)
    .map((d) => {
      const ready = readiness(tenant, d);
      const location = locationFor(d.id);
      // The number a dispatcher rings back after a 911 call from this phone:
      // the phone's own, whoever is signed in. Shown so nobody has to take
      // that on trust.
      const callback = emergencyCallback(tenant, d, { location });
      return {
        id: d.id,
        label: d.label,
        brand: d.brand || '',
        keys: KEY_BRANDS.has(String(d.brand || '').toLowerCase()),
        status: d.status,
        hotdesk: Boolean(d.hotdesk),
        home: d.home_number ? { number: d.home_number, name: d.home_name } : null,
        ready: ready.ok,
        reason: ready.reason,
        address: formatAddress(location),
        callback: callback.dialplan || '',
        signed_in: d.hotdesk_extension_id
          ? { number: d.signed_number, name: d.signed_name || '', since: d.hotdesk_signed_in_at }
          : null,
      };
    });
  const locks = db
    .prepare(
      `SELECT number, failures, locked_until FROM hotdesk_attempts
        WHERE tenant_id = ? AND locked_until IS NOT NULL AND locked_until > datetime('now') ORDER BY number`,
    )
    .all(tenant.id);
  const next = lastSignOutTime(tenant);
  return {
    tenant_id: tenant.id,
    enabled: hotdeskOn(tenant),
    signout_time: tenant.hotdesk_signout_time || '',
    timezone: tenant.timezone || 'America/New_York',
    last_signout: next ? next.toISOString() : null,
    codes: { sign_in: SIGN_IN_CODE, sign_out: SIGN_OUT_CODE },
    lockout: { calls: LOCK_AFTER, minutes: LOCK_MINUTES },
    phones,
    locks,
  };
}

router.get(
  '/',
  wrap(async (req, res) => {
    res.json({ data: overview(adminTenant(req)) });
  }),
);

router.put(
  '/settings',
  wrap(async (req, res) => {
    const tenant = adminTenant(req);
    const body = parse(
      z.object({
        enabled: z.coerce.boolean().optional(),
        signout_time: z
          .string()
          .trim()
          .regex(/^(([01]\d|2[0-3]):[0-5]\d)?$/, 'A time like 18:00, or empty for none')
          .optional(),
      }),
      req.body,
    );
    if (body.enabled !== undefined) {
      db.prepare('UPDATE tenants SET hotdesk_enabled = ? WHERE id = ?').run(body.enabled ? 1 : 0, tenant.id);
    }
    if (body.signout_time !== undefined) {
      db.prepare('UPDATE tenants SET hotdesk_signout_time = ? WHERE id = ?').run(body.signout_time, tenant.id);
    }
    audit(req, { action: 'hotdesk.settings_changed', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: body });
    configurationTouched();
    res.json({ data: overview(tenantRow(tenant.id)) });
  }),
);

function phoneOf(tenant, id) {
  const device = db.prepare('SELECT * FROM devices WHERE id = ? AND tenant_id = ?').get(Number(id), tenant.id);
  if (!device) throw new HttpError(404, 'Phone not found');
  return device;
}

router.put(
  '/phones/:id',
  wrap(async (req, res) => {
    const tenant = adminTenant(req);
    const device = phoneOf(tenant, req.params.id);
    const body = parse(z.object({ hotdesk: z.coerce.boolean() }), req.body);
    if (body.hotdesk && device.kind !== 'desk_phone') throw new HttpError(422, 'Only a desk phone can be a hot desk');
    db.prepare('UPDATE devices SET hotdesk = ? WHERE id = ?').run(body.hotdesk ? 1 : 0, device.id);
    if (!body.hotdesk && device.hotdesk_extension_id) {
      signOut({ tenant, device, why: 'the phone stopped being a hot desk', by: req, driver: asterisk() });
    }
    audit(req, {
      action: body.hotdesk ? 'hotdesk.phone_added' : 'hotdesk.phone_removed',
      entity: 'device',
      entityId: device.id,
      tenantId: tenant.id,
      detail: { device: device.label || device.sip_username },
    });
    configurationTouched();
    res.json({ data: overview(tenantRow(tenant.id)) });
  }),
);

router.post(
  '/phones/:id/sign-out',
  wrap(async (req, res) => {
    const tenant = adminTenant(req);
    const device = phoneOf(tenant, req.params.id);
    const r = signOut({ tenant, device, why: 'signed out by an administrator', by: req, driver: asterisk() });
    if (!r.ok) throw new HttpError(409, r.reason);
    res.json({ data: overview(tenantRow(tenant.id)) });
  }),
);

router.delete(
  '/locks/:number',
  wrap(async (req, res) => {
    const tenant = adminTenant(req);
    const number = String(req.params.number).replace(/\D/g, '');
    if (!number) throw new HttpError(422, 'Which extension?');
    await unlock({ tenant, number, by: req, driver: asterisk() });
    res.json({ data: overview(tenantRow(tenant.id)) });
  }),
);
