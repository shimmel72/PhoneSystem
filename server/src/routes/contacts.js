import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse, optionalId } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { requireCustomerAdmin } from './extensions.js';

export const router = Router();

export const CONTACT_ROLES = ['billing', 'technical', 'emergency', 'legal'];
export const AUTHORITY = ['none', 'info', 'changes', 'contract'];

const contactSchema = z.object({
  name: z.string().min(1, 'A name is required').max(120),
  title: z.string().max(80).optional(),
  email: z.string().email().or(z.literal('')).optional(),
  phone: z.string().max(40).optional(),
  roles: z.array(z.enum(CONTACT_ROLES)).optional(),
  authority: z.enum(AUTHORITY).optional(),
  user_id: optionalId(),
  is_primary: z.coerce.boolean().optional(),
  notes: z.string().max(500).optional(),
});

const hydrate = (row) => {
  if (!row) return row;
  let roles = [];
  try {
    roles = JSON.parse(row.roles || '[]');
  } catch {
    roles = [];
  }
  return { ...row, roles, is_primary: !!row.is_primary };
};

router.get(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const rows = db
      .prepare(
        `SELECT c.*, u.email AS login_email, u.status AS login_status
           FROM account_contacts c
           LEFT JOIN users u ON u.id = c.user_id
          WHERE c.tenant_id = ?
          ORDER BY c.is_primary DESC, c.name`,
      )
      .all(tenant.id);
    res.json({ data: rows.map(hydrate) });
  }),
);

router.post(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const body = parse(contactSchema, req.body);
    assertContact(tenant.id, body);

    const info = db.transaction(() => {
      if (body.is_primary) clearPrimary(tenant.id);
      return db
        .prepare(
          `INSERT INTO account_contacts (tenant_id, name, title, email, phone, roles, authority,
                                         user_id, is_primary, notes)
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          tenant.id,
          body.name,
          body.title ?? '',
          body.email ?? '',
          body.phone ?? '',
          JSON.stringify(body.roles ?? []),
          body.authority ?? 'info',
          body.user_id ?? null,
          body.is_primary ? 1 : 0,
          body.notes ?? '',
        );
    })();

    audit(req, {
      action: 'contact.added',
      entity: 'account_contact',
      entityId: info.lastInsertRowid,
      tenantId: tenant.id,
      // The authority is the part worth being able to look up later: it is
      // what support will act on, and "who granted this" is the first question
      // asked after something is authorised that should not have been.
      detail: { name: body.name, authority: body.authority ?? 'info', roles: body.roles ?? [] },
    });
    res
      .status(201)
      .json({ data: hydrate(db.prepare('SELECT * FROM account_contacts WHERE id = ?').get(info.lastInsertRowid)) });
  }),
);

router.patch(
  '/:id',
  wrap(async (req, res) => {
    const row = load(req);
    requireCustomerAdmin(req);
    const body = parse(contactSchema.partial(), req.body);
    assertContact(row.tenant_id, { ...hydrate(row), ...body }, row.id);

    const sets = [];
    const params = [];
    for (const key of ['name', 'title', 'email', 'phone', 'authority', 'user_id', 'notes']) {
      if (body[key] === undefined) continue;
      sets.push(`${key} = ?`);
      params.push(body[key]);
    }
    if (body.roles !== undefined) {
      sets.push('roles = ?');
      params.push(JSON.stringify(body.roles));
    }
    if (body.is_primary !== undefined) {
      sets.push('is_primary = ?');
      params.push(body.is_primary ? 1 : 0);
    }
    if (!sets.length) throw new HttpError(400, 'No updatable fields were provided');

    db.transaction(() => {
      if (body.is_primary) clearPrimary(row.tenant_id);
      params.push(row.id);
      db.prepare(`UPDATE account_contacts SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    })();

    audit(req, {
      action: 'contact.updated',
      entity: 'account_contact',
      entityId: row.id,
      tenantId: row.tenant_id,
      detail: body,
    });
    res.json({ data: hydrate(db.prepare('SELECT * FROM account_contacts WHERE id = ?').get(row.id)) });
  }),
);

router.delete(
  '/:id',
  wrap(async (req, res) => {
    const row = load(req);
    requireCustomerAdmin(req);
    db.prepare('DELETE FROM account_contacts WHERE id = ?').run(row.id);
    audit(req, {
      action: 'contact.removed',
      entity: 'account_contact',
      entityId: row.id,
      tenantId: row.tenant_id,
      detail: { name: row.name, authority: row.authority },
    });
    res.json({ ok: true });
  }),
);

function load(req) {
  const row = db.prepare('SELECT * FROM account_contacts WHERE id = ?').get(Number(req.params.id));
  if (!row) throw new HttpError(404, 'Contact not found');
  req.scope.assertTenant(row.tenant_id);
  return row;
}

/** Only one primary. Cleared first so setting a new one is a single act. */
function clearPrimary(tenantId) {
  db.prepare('UPDATE account_contacts SET is_primary = 0 WHERE tenant_id = ?').run(tenantId);
}

function assertContact(tenantId, body, ignoreId = null) {
  // A contact who can authorise anything needs a way to be reached, or the
  // authority is unusable: support cannot act on the say-so of somebody they
  // have no way to call back and identify.
  if ((body.authority === 'contract' || body.authority === 'changes') && !body.email && !body.phone) {
    throw new HttpError(
      422,
      'A contact who can authorise changes needs an email address or a phone number -- ' +
        'otherwise there is no way to check a request really came from them',
    );
  }

  if (body.user_id) {
    const user = db
      .prepare('SELECT id FROM users WHERE id = ? AND tenant_id = ?')
      .get(body.user_id, tenantId);
    if (!user) throw new HttpError(422, 'That login is not on this account');

    const taken = db
      .prepare('SELECT id FROM account_contacts WHERE tenant_id = ? AND user_id = ? AND id IS NOT ?')
      .get(tenantId, body.user_id, ignoreId);
    if (taken) throw new HttpError(409, 'That login is already linked to another contact');
  }
}
