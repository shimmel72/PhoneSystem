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
        `SELECT id, tenant_id, number, display_name, email, sip_username, transport, codecs,
                outbound_cid, voicemail_enabled, vm_to_email, call_forward, dnd, call_recording,
                max_contacts, status, created_at
           FROM extensions WHERE tenant_id = ? ORDER BY number`,
      )
      .all(tenant.id);
    res.json({ data: rows });
  }),
);

/** SIP credentials are a separate, audited fetch -- never in the list view. */
router.get(
  '/:id/credentials',
  wrap(async (req, res) => {
    const ext = loadExtension(req);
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
    // Seat count is a billable limit, so enforce it at write time.
    const plan = tenant.plan_id ? db.prepare('SELECT * FROM plans WHERE id=?').get(tenant.plan_id) : null;
    if (plan) {
      const used = db.prepare('SELECT count(*) AS n FROM extensions WHERE tenant_id=?').get(tenant.id).n;
      if (used >= plan.max_extensions) {
        throw new HttpError(409, `The ${plan.name} plan is limited to ${plan.max_extensions} extensions`);
      }
    }

    const info = db
      .prepare(
        `INSERT INTO extensions (tenant_id, number, display_name, email, sip_username, sip_password,
                                 transport, codecs, outbound_cid, voicemail_enabled, voicemail_pin,
                                 vm_to_email, call_forward, dnd, call_recording, max_contacts, status)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        tenant.id,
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
    const body = parse(extensionSchema.partial(), req.body);

    // A plain customer_user may only tweak their own call handling.
    const selfService = ['call_forward', 'dnd', 'voicemail_enabled', 'vm_to_email', 'voicemail_pin'];
    const allowed =
      req.user.role === 'customer_user'
        ? selfService
        : [
            'display_name', 'email', 'outbound_cid', 'transport', 'codecs', 'voicemail_enabled',
            'voicemail_pin', 'vm_to_email', 'call_forward', 'dnd', 'call_recording',
            'max_contacts', 'status',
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

export function requireCustomerAdmin(req) {
  if (req.user.role === 'customer_user') {
    throw new HttpError(403, 'Only account administrators can change this');
  }
}
