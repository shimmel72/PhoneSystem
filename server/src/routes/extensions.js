import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { sipSecret } from '../lib/slug.js';
import { assertNumberFree } from '../lib/numbering.js';

export const router = Router();

/**
 * Extensions (SIP seats). Customers manage their own; admins reach any
 * tenant they own by passing ?tenantId=.
 */
router.get(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const rows = db
      .prepare(
        `SELECT e.id, e.tenant_id, e.user_id, e.number, e.display_name, e.email, e.sip_username,
                e.transport, e.codecs, e.outbound_cid, e.voicemail_enabled, e.vm_to_email,
                e.call_forward, e.dnd, e.call_recording, e.max_contacts, e.status, e.created_at,
                u.name AS user_name, u.email AS user_email, u.role AS user_role
           FROM extensions e
           LEFT JOIN users u ON u.id = e.user_id
          WHERE e.tenant_id = ? ORDER BY e.number`,
      )
      .all(tenant.id);
    // A plain user sees the company directory but is flagged their own lines,
    // which are the only ones they can change.
    res.json({ data: rows.map((r) => ({ ...r, is_mine: r.user_id === req.user.id })) });
  }),
);

/** SIP credentials are a separate, audited fetch -- never in the list view. */
router.get(
  '/:id/credentials',
  wrap(async (req, res) => {
    const ext = loadExtension(req);
    // SIP credentials let you register as this extension, so a plain user may
    // only read their own.
    assertOwnsExtension(req, ext);
    const tenant = db.prepare('SELECT * FROM tenants WHERE id=?').get(ext.tenant_id);
    audit(req, {
      action: 'extension.credentials_viewed',
      entity: 'extension',
      entityId: ext.id,
      tenantId: ext.tenant_id,
    });
    res.json({
      data: {
        sip_username: ext.sip_username,
        sip_password: ext.sip_password,
        domain: tenant.sip_domain,
        proxy: process.env.SIP_PROXY || tenant.sip_domain,
        port: 5060,
        transport: ext.transport.replace('transport-', ''),
        endpoint: `${tenant.slug}-${ext.number}`,
      },
    });
  }),
);

const extensionSchema = z.object({
  number: z.string().regex(/^\d{2,6}$/, 'Extension must be 2-6 digits'),
  display_name: z.string().min(1, 'Display name is required'),
  email: z.string().email().or(z.literal('')).optional(),
  outbound_cid: z.string().optional(),
  transport: z.enum(['transport-udp', 'transport-tcp', 'transport-tls', 'transport-wss']).optional(),
  codecs: z.string().optional(),
  voicemail_enabled: z.coerce.boolean().optional(),
  voicemail_pin: z.string().regex(/^\d{4,8}$/, 'PIN must be 4-8 digits').optional(),
  vm_to_email: z.coerce.boolean().optional(),
  call_forward: z.string().optional(),
  dnd: z.coerce.boolean().optional(),
  call_recording: z.enum(['off', 'inbound', 'outbound', 'all']).optional(),
  max_contacts: z.coerce.number().min(1).max(10).optional(),
  status: z.enum(['active', 'disabled']).optional(),
  tenant_id: z.coerce.number().optional(),
  // null detaches the line, making it a shared/unassigned extension
  user_id: z.coerce.number().nullable().optional(),
});

router.post(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const body = parse(extensionSchema, req.body);

    // Shared numbering space: an extension may not shadow a ring group,
    // queue or IVR that already answers on that number.
    assertNumberFree(tenant.id, body.number);

    if (body.user_id) {
      assertUserInTenant(body.user_id, tenant.id);
      // How many lines a person may hold is a property of their own plan,
      // since that plan is what covers them.
      assertLineCapacity(body.user_id);
    }

    const info = db
      .prepare(
        `INSERT INTO extensions (tenant_id, user_id, number, display_name, email, sip_username,
                                 sip_password, transport, codecs, outbound_cid, voicemail_enabled,
                                 voicemail_pin, vm_to_email, call_forward, dnd, call_recording,
                                 max_contacts, status)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        tenant.id,
        body.user_id ?? null,
        body.number,
        body.display_name,
        body.email ?? '',
        `${tenant.slug}-${body.number}`,
        sipSecret(),
        body.transport ?? 'transport-udp',
        body.codecs ?? 'ulaw,alaw,opus',
        body.outbound_cid ?? '',
        body.voicemail_enabled === false ? 0 : 1,
        body.voicemail_pin ?? String(1000 + Math.floor(Math.random() * 8999)),
        body.vm_to_email === false ? 0 : 1,
        body.call_forward ?? '',
        body.dnd ? 1 : 0,
        body.call_recording ?? 'off',
        body.max_contacts ?? 2,
        body.status ?? 'active',
      );

    audit(req, {
      action: 'extension.created',
      entity: 'extension',
      entityId: info.lastInsertRowid,
      tenantId: tenant.id,
      detail: { number: body.number, name: body.display_name },
    });
    res.status(201).json({ data: db.prepare('SELECT * FROM extensions WHERE id=?').get(info.lastInsertRowid) });
  }),
);

router.patch(
  '/:id',
  wrap(async (req, res) => {
    const ext = loadExtension(req);
    // Tenant alone is not enough -- a plain user may only touch their own line.
    assertOwnsExtension(req, ext);
    const body = parse(extensionSchema.partial(), req.body);

    // Reassigning a line is an administrative act, never self-service. The
    // edit form echoes the whole row back, so only a real change counts --
    // resending the current owner unchanged must not be refused.
    const reassigning =
      body.user_id !== undefined && (body.user_id ?? null) !== (ext.user_id ?? null);
    if (reassigning) {
      requireCustomerAdmin(req);
      if (body.user_id !== null) {
        assertUserInTenant(body.user_id, ext.tenant_id);
        assertLineCapacity(body.user_id);
      }
    }

    // A plain customer_user may only tweak their own call handling.
    const selfService = ['call_forward', 'dnd', 'voicemail_enabled', 'vm_to_email', 'voicemail_pin'];
    const allowed =
      req.user.role === 'customer_user'
        ? selfService
        : [
            'display_name', 'email', 'outbound_cid', 'transport', 'codecs', 'voicemail_enabled',
            'voicemail_pin', 'vm_to_email', 'call_forward', 'dnd', 'call_recording',
            'max_contacts', 'status', 'user_id',
          ];

    const sets = [];
    const params = [];
    for (const key of allowed) {
      if (body[key] === undefined) continue;
      const value = typeof body[key] === 'boolean' ? (body[key] ? 1 : 0) : body[key];
      sets.push(`${key} = ?`);
      params.push(value);
    }
    if (!sets.length) throw new HttpError(400, 'No updatable fields were provided');
    params.push(ext.id);
    db.prepare(`UPDATE extensions SET ${sets.join(', ')} WHERE id = ?`).run(...params);

    audit(req, {
      action: 'extension.updated',
      entity: 'extension',
      entityId: ext.id,
      tenantId: ext.tenant_id,
      detail: body,
    });
    res.json({ data: db.prepare('SELECT * FROM extensions WHERE id=?').get(ext.id) });
  }),
);

router.post(
  '/:id/regenerate-secret',
  wrap(async (req, res) => {
    const ext = loadExtension(req);
    requireCustomerAdmin(req);
    const secret = sipSecret();
    db.prepare('UPDATE extensions SET sip_password = ? WHERE id = ?').run(secret, ext.id);
    audit(req, {
      action: 'extension.secret_rotated',
      entity: 'extension',
      entityId: ext.id,
      tenantId: ext.tenant_id,
    });
    res.json({ data: { sip_password: secret } });
  }),
);

router.delete(
  '/:id',
  wrap(async (req, res) => {
    const ext = loadExtension(req);
    requireCustomerAdmin(req);
    db.prepare('DELETE FROM extensions WHERE id = ?').run(ext.id);
    // Leave any DID that pointed here unrouted rather than dangling.
    db.prepare(
      `UPDATE dids SET destination_type='unrouted', destination_id=NULL
        WHERE tenant_id=? AND destination_type='extension' AND destination_id=?`,
    ).run(ext.tenant_id, ext.id);
    audit(req, {
      action: 'extension.deleted',
      entity: 'extension',
      entityId: ext.id,
      tenantId: ext.tenant_id,
      detail: { number: ext.number },
    });
    res.json({ ok: true });
  }),
);

function loadExtension(req) {
  const ext = db.prepare('SELECT * FROM extensions WHERE id = ?').get(Number(req.params.id));
  if (!ext) throw new HttpError(404, 'Extension not found');
  req.scope.assertTenant(ext.tenant_id);
  return ext;
}

/**
 * A plain user may only act on the lines they hold. Same tenant is not
 * enough: without this, anyone with a login could forward a colleague's
 * calls or read their SIP password and register as them.
 *
 * Admins (customer_admin and up) manage every extension in the account.
 */
export function assertOwnsExtension(req, ext) {
  if (req.user.role !== 'customer_user') return ext;
  if (ext.user_id === req.user.id) return ext;
  throw new HttpError(403, 'That extension belongs to someone else');
}

/** An extension may only be assigned to a login on the same account. */
function assertUserInTenant(userId, tenantId) {
  const user = db.prepare('SELECT id, tenant_id, role FROM users WHERE id = ?').get(Number(userId));
  if (!user || user.tenant_id !== tenantId) {
    throw new HttpError(422, 'That user is not on this account');
  }
  return user;
}

/**
 * A subscription covers a person and the lines they hold -- a desk phone and
 * a softphone, say -- up to the plan's limit. A user with no plan is not
 * capped here; nothing is being paid for, so there is nothing to enforce.
 */
function assertLineCapacity(userId) {
  const plan = db
    .prepare('SELECT p.* FROM plans p JOIN users u ON u.plan_id = p.id WHERE u.id = ?')
    .get(Number(userId));
  if (!plan) return;
  const held = db.prepare('SELECT count(*) AS n FROM extensions WHERE user_id = ?').get(Number(userId)).n;
  if (held >= plan.max_extensions) {
    throw new HttpError(
      409,
      `The ${plan.name} plan covers ${plan.max_extensions} line${plan.max_extensions === 1 ? '' : 's'} per user`,
    );
  }
}

export function requireCustomerAdmin(req) {
  if (req.user.role === 'customer_user') {
    throw new HttpError(403, 'Only account administrators can change this');
  }
}
