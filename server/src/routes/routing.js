import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { requireCustomerAdmin } from './extensions.js';
import { assertNumberFree } from '../lib/numbering.js';

export const router = Router();

/**
 * Call routing objects. Ring groups, queues and IVRs share a shape --
 * tenant-scoped, keyed by a dialable number -- so one definition table
 * drives all three resources instead of three near-identical files.
 */
const RESOURCES = {
  'ring-groups': {
    table: 'ring_groups',
    label: 'Ring group',
    jsonFields: ['members'],
    schema: z.object({
      name: z.string().min(1, 'Name is required'),
      number: z.string().regex(/^\d{2,6}$/, 'Use 2-6 digits'),
      strategy: z.enum(['ringall', 'hunt', 'memoryhunt']).optional(),
      ring_time: z.coerce.number().min(5).max(120).optional(),
      members: z.array(z.string()).optional(),
      fallback_type: z.enum(['voicemail', 'extension', 'hangup']).optional(),
      fallback_id: z.coerce.number().nullable().optional(),
    }),
  },
  queues: {
    table: 'queues',
    label: 'Queue',
    jsonFields: ['members'],
    schema: z.object({
      name: z.string().min(1, 'Name is required'),
      number: z.string().regex(/^\d{2,6}$/, 'Use 2-6 digits'),
      strategy: z.enum(['ringall', 'leastrecent', 'fewestcalls', 'random', 'rrmemory']).optional(),
      timeout: z.coerce.number().min(5).max(300).optional(),
      wrapup_time: z.coerce.number().min(0).max(300).optional(),
      max_wait: z.coerce.number().min(30).max(3600).optional(),
      music_class: z.string().optional(),
      announce_position: z.coerce.boolean().optional(),
      members: z.array(z.string()).optional(),
    }),
  },
  ivrs: {
    table: 'ivrs',
    label: 'IVR menu',
    jsonFields: ['options'],
    schema: z.object({
      name: z.string().min(1, 'Name is required'),
      number: z.string().regex(/^\d{2,6}$/, 'Use 2-6 digits'),
      greeting: z.string().optional(),
      timeout: z.coerce.number().min(1).max(60).optional(),
      invalid_retries: z.coerce.number().min(1).max(10).optional(),
      direct_dial: z.coerce.boolean().optional(),
      options: z
        .array(
          z.object({
            digit: z.string().regex(/^[0-9*#]$/, 'Digit must be 0-9, * or #'),
            dest_type: z.string(),
            dest_id: z.union([z.string(), z.number()]).nullable().optional(),
            label: z.string().optional(),
          }),
        )
        .optional(),
    }),
  },
};

function resource(req) {
  const def = RESOURCES[req.params.resource];
  if (!def) throw new HttpError(404, 'Unknown routing resource');
  return def;
}

const hydrate = (def) => (row) => {
  if (!row) return row;
  const out = { ...row };
  for (const f of def.jsonFields) {
    try {
      out[f] = JSON.parse(row[f] ?? '[]');
    } catch {
      out[f] = [];
    }
  }
  return out;
};

router.get(
  '/:resource',
  wrap(async (req, res) => {
    const def = resource(req);
    const tenant = req.scope.resolveTenant(req);
    const rows = db
      .prepare(`SELECT * FROM ${def.table} WHERE tenant_id = ? ORDER BY number`)
      .all(tenant.id);
    res.json({ data: rows.map(hydrate(def)) });
  }),
);

router.post(
  '/:resource',
  wrap(async (req, res) => {
    const def = resource(req);
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const body = parse(def.schema, req.body);

    assertNumberFree(tenant.id, body.number);

    const values = { ...body };
    for (const f of def.jsonFields) values[f] = JSON.stringify(body[f] ?? []);
    const columns = Object.keys(values);
    const info = db
      .prepare(
        `INSERT INTO ${def.table} (tenant_id, ${columns.join(', ')})
         VALUES (?, ${columns.map(() => '?').join(', ')})`,
      )
      .run(tenant.id, ...columns.map((c) => normalize(values[c])));

    audit(req, {
      action: `${def.table}.created`,
      entity: def.table,
      entityId: info.lastInsertRowid,
      tenantId: tenant.id,
      detail: { name: body.name, number: body.number },
    });
    res
      .status(201)
      .json({ data: hydrate(def)(db.prepare(`SELECT * FROM ${def.table} WHERE id=?`).get(info.lastInsertRowid)) });
  }),
);

router.patch(
  '/:resource/:id',
  wrap(async (req, res) => {
    const def = resource(req);
    const row = load(req, def);
    requireCustomerAdmin(req);
    const body = parse(def.schema.partial(), req.body);
    if (body.number && body.number !== row.number) {
      assertNumberFree(row.tenant_id, body.number, { ignore: { table: def.table, id: row.id } });
    }

    const sets = [];
    const params = [];
    for (const [key, value] of Object.entries(body)) {
      if (value === undefined) continue;
      sets.push(`${key} = ?`);
      params.push(def.jsonFields.includes(key) ? JSON.stringify(value) : normalize(value));
    }
    if (!sets.length) throw new HttpError(400, 'No updatable fields were provided');
    params.push(row.id);
    db.prepare(`UPDATE ${def.table} SET ${sets.join(', ')} WHERE id = ?`).run(...params);

    audit(req, {
      action: `${def.table}.updated`,
      entity: def.table,
      entityId: row.id,
      tenantId: row.tenant_id,
      detail: body,
    });
    res.json({ data: hydrate(def)(db.prepare(`SELECT * FROM ${def.table} WHERE id=?`).get(row.id)) });
  }),
);

router.delete(
  '/:resource/:id',
  wrap(async (req, res) => {
    const def = resource(req);
    const row = load(req, def);
    requireCustomerAdmin(req);

    const inUse = db
      .prepare('SELECT count(*) AS n FROM dids WHERE destination_type = ? AND destination_id = ?')
      .get(singular(def.table), row.id).n;
    if (inUse) throw new HttpError(409, `${def.label} is still the destination for ${inUse} number(s)`);

    db.prepare(`DELETE FROM ${def.table} WHERE id = ?`).run(row.id);
    audit(req, {
      action: `${def.table}.deleted`,
      entity: def.table,
      entityId: row.id,
      tenantId: row.tenant_id,
      detail: { name: row.name },
    });
    res.json({ ok: true });
  }),
);

function load(req, def) {
  const row = db.prepare(`SELECT * FROM ${def.table} WHERE id = ?`).get(Number(req.params.id));
  if (!row) throw new HttpError(404, `${def.label} not found`);
  req.scope.assertTenant(row.tenant_id);
  return row;
}

const normalize = (v) => (typeof v === 'boolean' ? (v ? 1 : 0) : v);
const singular = (table) => ({ ring_groups: 'ring_group', queues: 'queue', ivrs: 'ivr' })[table];
