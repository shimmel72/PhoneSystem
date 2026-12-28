import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { requireRole } from '../middleware/auth.js';
import { HttpError, wrap, parse, optionalId } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { resellerAt } from '../services/branding.js';

/**
 * Maintenance notices: a line at the top of the portal, and on the sign-in
 * page, between two times.
 *
 * The platform's are for everybody, or for one reseller's accounts; a
 * reseller's own administrators write their own, for their accounts. They are
 * plain text and take their place in the page: nothing is covered by one, and
 * a page that cannot fetch them shows none.
 *
 * `publicRouter` answers without a session. It gives what the sign-in page
 * shows anyway: the platform's, and at a reseller's own address, that
 * reseller's.
 */
export const router = Router();
export const publicRouter = Router();

/** The longest one may run, so that a forgotten one ends. */
const MAX_DAYS = 31;
const stamp = (iso) => new Date(iso).toISOString().slice(0, 19).replace('T', ' ');

const showing = (resellerId) => db
  .prepare(
    `SELECT id, message, starts_at, ends_at FROM maintenance_notices
      WHERE (reseller_id IS NULL OR reseller_id = ?)
        AND starts_at <= datetime('now') AND ends_at > datetime('now')
      ORDER BY starts_at, id LIMIT 5`,
  )
  .all(resellerId ?? 0);

publicRouter.get('/', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.json({ data: showing(resellerAt(req.headers.host)?.id) });
}));

/** What the signed-in person should be shown now. */
router.get('/current', wrap(async (req, res) => {
  const reseller = req.scope.isCustomer
    ? db.prepare('SELECT reseller_id FROM tenants WHERE id = ?').get(req.scope.tenantId)?.reseller_id
    : req.scope.resellerId;
  res.json({ data: showing(reseller) });
}));

// ------------------------------------------------------------- writing them ---

const load = (req) => {
  const row = db.prepare('SELECT * FROM maintenance_notices WHERE id = ?').get(Number(req.params.id));
  // One that is somebody else's is answered the same as one that is not there.
  if (!row || (!req.scope.isSuper && row.reseller_id !== req.scope.resellerId)) throw new HttpError(404, 'That notice no longer exists');
  return row;
};

router.get('/', requireRole('reseller_admin'), wrap(async (req, res) => {
  const whose = req.scope.unbounded ? { sql: '1=1', params: [] } : { sql: 'n.reseller_id = ?', params: [req.scope.resellerId] };
  res.json({
    data: db
      .prepare(
        `SELECT n.*, COALESCE(NULLIF(r.brand_name, ''), r.name) AS reseller_name,
                CASE WHEN n.starts_at > datetime('now') THEN 'coming' ELSE 'showing' END AS state
           FROM maintenance_notices n LEFT JOIN resellers r ON r.id = n.reseller_id
          WHERE ${whose.sql} AND n.ends_at > datetime('now')
          ORDER BY n.starts_at, n.id`,
      )
      .all(...whose.params),
  });
}));

const schema = z.object({
  message: z.string().trim().min(5, 'Say what is happening').max(300, 'At most 300 characters'),
  starts_at: z.iso.datetime({ offset: true, message: 'Choose when it starts' }),
  ends_at: z.iso.datetime({ offset: true, message: 'Choose when it ends' }),
  reseller_id: optionalId().optional(),
});

/** One paragraph, however it was typed or pasted. */
const read = (req) => {
  const body = parse(schema, req.body ?? {});
  const from = Date.parse(body.starts_at);
  const until = Date.parse(body.ends_at);
  const wrong = (text) => new HttpError(422, 'Validation failed', { ends_at: text });
  if (until <= from) throw wrong('It has to end after it starts');
  if (until <= Date.now()) throw wrong('That time has passed');
  if (until - from > MAX_DAYS * 86_400_000) throw wrong(`At most ${MAX_DAYS} days, so that one nobody took down ends by itself`);
  return { message: body.message.replace(/\s+/g, ' '), starts_at: stamp(body.starts_at), ends_at: stamp(body.ends_at), reseller: body.reseller_id ?? null };
};

router.post('/', requireRole('reseller_admin'), wrap(async (req, res) => {
  const n = read(req);
  // Technical staff rank with their administrator and do not speak for the
  // company to every customer at once.
  if (req.user.role === 'reseller_tech') throw new HttpError(403, 'Ask a reseller administrator to put up a notice.');
  const resellerId = req.scope.isSuper ? (n.reseller ? req.scope.assertReseller(n.reseller).id : req.scope.resellerId) : req.scope.resellerId;
  if (!req.scope.isSuper && !resellerId) throw new HttpError(403, 'You do not have permission to do that');
  const { lastInsertRowid: id } = db
    .prepare('INSERT INTO maintenance_notices (reseller_id, message, starts_at, ends_at, created_by) VALUES (?,?,?,?,?)')
    .run(resellerId, n.message, n.starts_at, n.ends_at, req.user.email);
  audit(req, {
    action: 'maintenance.notice_added', entity: 'maintenance_notice', entityId: id,
    detail: { message: n.message, from: n.starts_at, until: n.ends_at, for: resellerId ? `reseller ${resellerId}` : 'everybody' },
  });
  res.status(201).json({ data: db.prepare('SELECT * FROM maintenance_notices WHERE id = ?').get(id) });
}));

router.delete('/:id', requireRole('reseller_admin'), wrap(async (req, res) => {
  if (req.user.role === 'reseller_tech') throw new HttpError(403, 'Ask a reseller administrator to take it down.');
  const row = load(req);
  db.prepare('DELETE FROM maintenance_notices WHERE id = ?').run(row.id);
  audit(req, { action: 'maintenance.notice_removed', entity: 'maintenance_notice', entityId: row.id, detail: { message: row.message } });
  res.json({ ok: true });
}));
