import { Router } from 'express';
import { db } from '../db/index.js';
import { HttpError, wrap } from '../lib/http.js';
import { ownCallsFilter } from '../lib/own-lines.js';

export const router = Router();

/** Call detail records, always narrowed to the caller's visible tenants. */
router.get(
  '/',
  wrap(async (req, res) => {
    const { where, params } = cdrFilter(req);
    const limit = Math.min(Number(req.query.limit) || 100, 1000);
    const offset = Number(req.query.offset) || 0;

    const rows = db
      .prepare(
        `SELECT c.*, t.name AS tenant_name
           FROM cdrs c JOIN tenants t ON t.id = c.tenant_id
          WHERE ${where}
          ORDER BY c.calldate DESC
          LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset);
    const total = db.prepare(`SELECT count(*) AS n FROM cdrs c WHERE ${where}`).get(...params).n;
    res.json({ data: rows, total, limit, offset });
  }),
);

/** Daily call volume for charts. */
router.get(
  '/timeseries',
  wrap(async (req, res) => {
    const { where, params } = cdrFilter(req);
    const days = Math.min(Number(req.query.days) || 30, 365);
    const rows = db
      .prepare(
        `SELECT date(c.calldate) AS day,
                count(*) AS calls,
                sum(CASE WHEN c.direction='inbound'  THEN 1 ELSE 0 END) AS inbound,
                sum(CASE WHEN c.direction='outbound' THEN 1 ELSE 0 END) AS outbound,
                sum(CASE WHEN c.direction='internal' THEN 1 ELSE 0 END) AS internal,
                sum(CASE WHEN c.disposition <> 'ANSWERED' THEN 1 ELSE 0 END) AS missed,
                round(sum(c.billsec)/60.0, 1) AS minutes,
                round(sum(c.cost_cents), 2)   AS cost_cents
           FROM cdrs c
          WHERE ${where} AND c.calldate >= date('now', ?)
          GROUP BY day ORDER BY day`,
      )
      .all(...params, `-${days} days`);
    res.json({ data: rows });
  }),
);

/** Headline numbers for the dashboards. */
router.get(
  '/summary',
  wrap(async (req, res) => {
    const { where, params } = cdrFilter(req);
    const row = db
      .prepare(
        `SELECT count(*) AS calls,
                coalesce(sum(billsec),0) AS billsec,
                coalesce(round(sum(cost_cents),2),0) AS cost_cents,
                coalesce(sum(CASE WHEN disposition='ANSWERED' THEN 1 ELSE 0 END),0) AS answered,
                coalesce(sum(CASE WHEN direction='inbound'  THEN 1 ELSE 0 END),0) AS inbound,
                coalesce(sum(CASE WHEN direction='outbound' THEN 1 ELSE 0 END),0) AS outbound,
                coalesce(round(avg(NULLIF(billsec,0)),0),0) AS avg_billsec
           FROM cdrs c WHERE ${where}`,
      )
      .get(...params);
    res.json({ data: row });
  }),
);

/** Busiest extensions -- drives the "top talkers" table. */
router.get(
  '/top-extensions',
  wrap(async (req, res) => {
    const { where, params } = cdrFilter(req);
    const rows = db
      .prepare(
        `SELECT c.src AS extension, e.display_name, count(*) AS calls,
                round(sum(c.billsec)/60.0,1) AS minutes,
                round(sum(c.cost_cents),2) AS cost_cents
           FROM cdrs c
           LEFT JOIN extensions e ON e.tenant_id = c.tenant_id AND e.number = c.src
          WHERE ${where} AND c.direction='outbound'
          GROUP BY c.src, e.display_name
          ORDER BY minutes DESC LIMIT 10`,
      )
      .all(...params);
    res.json({ data: rows });
  }),
);

/** Shared WHERE builder: tenancy scope + optional filters. */
function cdrFilter(req) {
  // One value per filter. A key repeated in the query string arrives as an
  // array, which SQLite cannot bind -- a server error for a malformed link.
  for (const key of ['tenantId', 'from', 'to', 'extension', 'direction', 'disposition', 'q']) {
    if (req.query[key] !== undefined && typeof req.query[key] !== 'string') {
      throw new HttpError(400, `Give ${key} once, as plain text`);
    }
  }
  const { sql, params } = req.scope.tenantFilter('c.tenant_id');
  // A plain user's own lines, on top of the account: see lib/own-lines.js.
  // Every endpoint here goes through this function, so the list, the chart,
  // the totals and the export all narrow together.
  const own = ownCallsFilter(req, 'c');
  const where = [sql, own.sql];
  const values = [...params, ...own.params];

  if (req.query.tenantId) {
    req.scope.assertTenant(req.query.tenantId);
    where.push('c.tenant_id = ?');
    values.push(Number(req.query.tenantId));
  }
  if (req.query.from) (where.push('c.calldate >= ?'), values.push(req.query.from));
  if (req.query.to) (where.push('c.calldate <= ?'), values.push(`${req.query.to} 23:59:59`));
  // One line's calls rather than the account's.
  //
  // The scope above is tenancy: it answers "which calls may this session see",
  // which for a customer is the whole company. That is right for the portal's
  // Calls page and wrong for a handset's recents list, where the answer wanted
  // is "mine" -- and handing somebody the company's call log because they
  // opened an app is a disclosure nobody asked for.
  //
  // Exact match, never a LIKE: `q` below is a search box and matches 1001
  // inside 11001, which would quietly mix in a colleague's calls.
  //
  // line_extension is the column that actually answers this, and src/dst are
  // kept beside it for one reason: rows written before the column existed
  // have it empty. Those are internal calls as far as this filter can tell --
  // which is exactly what it could find before -- so an upgraded install
  // keeps the history it had while every new row is attributed properly.
  //
  // Why src/dst alone was wrong: on an inbound PSTN call src is the outside
  // caller and dst is the DID they dialled, so the answering extension is in
  // neither; on outbound the dialplan has already replaced CALLERID(num) with
  // the account's presented number, so src is a DID too. Only an internal
  // call has the extension at both ends, and "internal calls appear, external
  // ones do not" is precisely how this was reported.
  if (req.query.extension) {
    where.push(`(c.line_extension = ?
                 OR (c.line_extension = '' AND (c.src = ? OR c.dst = ?)))`);
    const ext = String(req.query.extension);
    values.push(ext, ext, ext);
  }
  if (req.query.direction) (where.push('c.direction = ?'), values.push(req.query.direction));
  if (req.query.disposition) (where.push('c.disposition = ?'), values.push(req.query.disposition));
  if (req.query.q) {
    where.push('(c.src LIKE ? OR c.dst LIKE ?)');
    values.push(`%${req.query.q}%`, `%${req.query.q}%`);
  }
  return { where: where.join(' AND '), params: values };
}
