import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { requireCustomerAdmin } from './extensions.js';
import { csvRow } from '../lib/csv.js';
import { lineHasService } from '../lib/service.js';
import { isPlainUser } from '../lib/own-lines.js';

/**
 * An account's sites (offices) and departments (teams), and the company
 * directory they feed.
 *
 * These are labels: they say where somebody works and which team they are
 * on, so people can be found and the directory can be grouped. They change
 * nothing about how calls are routed, and a site's address is for people to
 * read -- the 911 address stays on each phone, set on the phone, and nowhere
 * else (a site is never used to fill one in).
 */
export const router = Router();

const tenantOf = (req) => req.scope.resolveTenant(req);
const optionalNumber = z.string().trim().max(40).optional().default('');

// ------------------------------------------------------- sites, departments ---

const KINDS = {
  sites: {
    noun: 'site',
    schema: z.object({
      name: z.string().trim().min(1, 'A name').max(80),
      address: z.string().trim().max(300).optional().default(''),
      main_number: optionalNumber,
      notes: z.string().trim().max(500).optional().default(''),
    }),
    columns: ['name', 'address', 'main_number', 'notes'],
    users: 'site_id',
  },
  departments: {
    noun: 'department',
    schema: z.object({ name: z.string().trim().min(1, 'A name').max(80), main_number: optionalNumber }),
    columns: ['name', 'main_number'],
    users: 'department_id',
  },
};

/** A plain user sees what the directory needs, not an administrator's notes. */
function list(table, tenantId, { plain = false } = {}) {
  const k = KINDS[table];
  const rows = db
    .prepare(
      `SELECT t.*, (SELECT COUNT(*) FROM users u WHERE u.tenant_id = t.tenant_id AND u.${k.users} = t.id AND u.status = 'active') AS people
         ${table === 'sites' ? ', (SELECT COUNT(*) FROM devices d WHERE d.tenant_id = t.tenant_id AND d.site_id = t.id AND d.kind != \'test_phone\') AS phones' : ''}
       FROM ${table} t WHERE t.tenant_id = ? ORDER BY t.name COLLATE NOCASE`,
    )
    .all(tenantId);
  return plain ? rows.map(({ notes, ...r }) => r) : rows;
}

function one(table, tenantId, id) {
  const row = db.prepare(`SELECT * FROM ${table} WHERE id = ? AND tenant_id = ?`).get(Number(id), tenantId);
  if (!row) throw new HttpError(404, `That ${KINDS[table].noun} was not found`);
  return row;
}

function clash(table, tenantId, name, exceptId = 0) {
  const other = db.prepare(`SELECT id FROM ${table} WHERE tenant_id = ? AND lower(name) = lower(?) AND id != ?`).get(tenantId, name, exceptId);
  if (other) throw new HttpError(409, `There is already a ${KINDS[table].noun} called ${name}`);
}

for (const table of Object.keys(KINDS)) {
  const k = KINDS[table];

  router.get(
    `/${table}`,
    wrap(async (req, res) => res.json({ data: list(table, tenantOf(req).id, { plain: isPlainUser(req) }) })),
  );

  router.post(
    `/${table}`,
    wrap(async (req, res) => {
      const tenant = tenantOf(req);
      requireCustomerAdmin(req);
      const body = parse(k.schema, req.body ?? {});
      if (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE tenant_id = ?`).get(tenant.id).n >= 500) {
        throw new HttpError(409, `An account can have 500 ${table}.`);
      }
      clash(table, tenant.id, body.name);
      const id = db
        .prepare(`INSERT INTO ${table} (tenant_id, ${k.columns.join(', ')}) VALUES (?, ${k.columns.map(() => '?').join(', ')})`)
        .run(tenant.id, ...k.columns.map((c) => body[c])).lastInsertRowid;
      audit(req, { action: `${k.noun}.created`, entity: k.noun, entityId: id, tenantId: tenant.id, detail: body });
      res.status(201).json({ data: one(table, tenant.id, id) });
    }),
  );

  router.put(
    `/${table}/:id`,
    wrap(async (req, res) => {
      const tenant = tenantOf(req);
      requireCustomerAdmin(req);
      const row = one(table, tenant.id, req.params.id);
      const body = parse(k.schema, req.body ?? {});
      clash(table, tenant.id, body.name, row.id);
      db.prepare(`UPDATE ${table} SET ${k.columns.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...k.columns.map((c) => body[c]), row.id);
      audit(req, { action: `${k.noun}.updated`, entity: k.noun, entityId: row.id, tenantId: tenant.id, detail: body });
      res.json({ data: one(table, tenant.id, row.id) });
    }),
  );

  router.delete(
    `/${table}/:id`,
    wrap(async (req, res) => {
      const tenant = tenantOf(req);
      requireCustomerAdmin(req);
      const row = one(table, tenant.id, req.params.id);
      // People and phones on it are simply no longer on any.
      db.transaction(() => {
        db.prepare(`UPDATE users SET ${k.users} = NULL WHERE tenant_id = ? AND ${k.users} = ?`).run(tenant.id, row.id);
        if (table === 'sites') db.prepare('UPDATE devices SET site_id = NULL WHERE tenant_id = ? AND site_id = ?').run(tenant.id, row.id);
        db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(row.id);
      })();
      audit(req, { action: `${k.noun}.removed`, entity: k.noun, entityId: row.id, tenantId: tenant.id, detail: { name: row.name } });
      res.json({ data: list(table, tenant.id) });
    }),
  );
}

// ------------------------------------------------------------- assigning ---

const idOrNull = z.union([z.number().int().positive(), z.null()]).optional();

/** Where a person works, which team, and their job title. */
router.put(
  '/people/:userId',
  wrap(async (req, res) => {
    const tenant = tenantOf(req);
    requireCustomerAdmin(req);
    const user = db.prepare('SELECT * FROM users WHERE id = ? AND tenant_id = ?').get(Number(req.params.userId), tenant.id);
    if (!user) throw new HttpError(404, 'Person not found');
    const body = parse(z.object({ site_id: idOrNull, department_id: idOrNull, job_title: z.string().trim().max(80).optional() }), req.body ?? {});
    if (body.site_id) one('sites', tenant.id, body.site_id);
    if (body.department_id) one('departments', tenant.id, body.department_id);
    db.prepare('UPDATE users SET site_id = ?, department_id = ?, job_title = ? WHERE id = ?').run(
      body.site_id === undefined ? user.site_id : body.site_id,
      body.department_id === undefined ? user.department_id : body.department_id,
      body.job_title ?? user.job_title ?? '',
      user.id,
    );
    audit(req, { action: 'user.organisation_changed', entity: 'user', entityId: user.id, tenantId: tenant.id, detail: body });
    res.json({ data: directoryEntry(tenant.id, user.id) });
  }),
);

/** Which site a phone is at. Says nothing about its 911 address. */
router.put(
  '/devices/:deviceId',
  wrap(async (req, res) => {
    const tenant = tenantOf(req);
    requireCustomerAdmin(req);
    const device = db.prepare('SELECT id FROM devices WHERE id = ? AND tenant_id = ?').get(Number(req.params.deviceId), tenant.id);
    if (!device) throw new HttpError(404, 'Phone not found');
    const body = parse(z.object({ site_id: z.union([z.number().int().positive(), z.null()]) }), req.body ?? {});
    if (body.site_id) one('sites', tenant.id, body.site_id);
    db.prepare('UPDATE devices SET site_id = ? WHERE id = ?').run(body.site_id, device.id);
    audit(req, { action: 'device.site_changed', entity: 'device', entityId: device.id, tenantId: tenant.id, detail: body });
    res.json({ data: { id: device.id, site_id: body.site_id } });
  }),
);

// ------------------------------------------------------------- directory ---

/**
 * Everybody on the account who has a line or a login, with how to reach
 * them. Readable by everyone on the account: it is the office phone list.
 * Only work details -- no personal numbers, no PINs, nothing about devices.
 */
function directory(tenantId, onlyUserId = null) {
  const people = db
    .prepare(
      `SELECT u.id, u.name, u.email, u.job_title, u.site_id, u.department_id, s.name AS site, d.name AS department
       FROM users u
       LEFT JOIN sites s ON s.id = u.site_id AND s.tenant_id = u.tenant_id
       LEFT JOIN departments d ON d.id = u.department_id AND d.tenant_id = u.tenant_id
       WHERE u.tenant_id = ? AND u.status = 'active' ${onlyUserId ? 'AND u.id = ?' : ''}
       ORDER BY u.name COLLATE NOCASE`,
    )
    .all(...(onlyUserId ? [tenantId, onlyUserId] : [tenantId]));
  // The same rule as the app's directory: a line that rings nothing is not
  // a way to reach anybody.
  const lines = db
    .prepare(
      `SELECT e.id, e.user_id, e.number, e.status, e.assigned_type, u.status AS user_status
       FROM extensions e LEFT JOIN users u ON u.id = e.user_id
       WHERE e.tenant_id = ? AND e.user_id IS NOT NULL ORDER BY e.number`,
    )
    .all(tenantId)
    .filter(lineHasService);
  const direct = db
    .prepare("SELECT e164, destination_id FROM dids WHERE tenant_id = ? AND status = 'active' AND destination_type = 'extension' AND destination_id IS NOT NULL")
    .all(tenantId);
  return people.map((p) => {
    const mine = lines.filter((l) => l.user_id === p.id);
    return {
      ...p,
      extensions: mine.map((l) => l.number),
      direct_numbers: direct.filter((n) => mine.some((l) => l.id === n.destination_id)).map((n) => n.e164),
    };
  });
}

const directoryEntry = (tenantId, userId) => directory(tenantId, userId)[0] ?? null;

router.get(
  '/directory',
  wrap(async (req, res) => {
    const tenant = tenantOf(req);
    const plain = isPlainUser(req);
    res.json({ data: { people: directory(tenant.id), sites: list('sites', tenant.id, { plain }), departments: list('departments', tenant.id, { plain }) } });
  }),
);

router.get(
  '/directory.csv',
  wrap(async (req, res) => {
    const tenant = tenantOf(req);
    const rows = [['Name', 'Job title', 'Department', 'Site', 'Extension', 'Direct number', 'Email']];
    for (const p of directory(tenant.id)) {
      rows.push([p.name, p.job_title, p.department ?? '', p.site ?? '', p.extensions.join(' '), p.direct_numbers.join(' '), p.email]);
    }
    res.setHeader('content-type', 'text/csv; charset=utf-8');
    res.setHeader('content-disposition', 'attachment; filename="directory.csv"');
    res.send(`${rows.map(csvRow).join('\r\n')}\r\n`);
  }),
);
