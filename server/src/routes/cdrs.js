import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { ownCallsFilter } from '../lib/own-lines.js';
import { callCostFor } from '../lib/call-cost.js';
import { csvRow } from '../lib/csv.js';
import { audit } from '../lib/audit.js';
import { requireRole } from '../middleware/auth.js';
import { mailer } from '../services/mailer.js';
import {
  FREQUENCIES, eligibleRecipients, lastFinishedPeriod, presentReport, sendReport,
} from '../services/call-reports.js';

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
    res.json({ data: rows.map(callCostFor(req).row), total, limit, offset });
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
    res.json({ data: rows.map(callCostFor(req).total) });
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
    res.json({ data: callCostFor(req).total(row) });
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
    res.json({ data: rows.map(callCostFor(req).total) });
  }),
);

/**
 * The call history as a spreadsheet, with exactly the filters the page has on.
 *
 * The same WHERE as the list (cdrFilter), so it can never hold a row the
 * screen would not have shown -- a plain user's export is their own lines,
 * like their list. Written a row at a time rather than built in memory, and
 * capped, because "everything since we started" on a busy account is the
 * request somebody will make. Downloading call detail is recorded, as playing
 * a recording is: it is the act a CPNI investigation asks about.
 */
const EXPORT_LIMIT = 100_000;

router.get(
  '/export',
  wrap(async (req, res) => {
    const { where, params } = cdrFilter(req);
    const withAccount = !req.scope.isCustomer;
    const cost = callCostFor(req);
    const head = ['when (UTC)', ...(withAccount ? ['account'] : []), 'from', 'to', 'direction', 'result', 'line',
      'caller id', 'duration (s)', 'talk time (s)', ...(cost.shown ? ['cost ($)'] : []), 'call id'];
    // A page at a time, newest first, each page starting where the last one
    // stopped. Between pages the server answers everybody else, and waits for
    // the connection to take what it has been given -- a hundred thousand rows
    // read and written in one go held every other request for most of a
    // second, and a slow download would have held them in memory.
    const page = db.prepare(
      `SELECT c.id, c.calldate, t.name AS tenant_name, c.src, c.dst, c.direction, c.disposition, c.line_extension,
              c.clid, c.duration, c.billsec, c.cost_cents, c.uniqueid
         FROM cdrs c JOIN tenants t ON t.id = c.tenant_id
        WHERE ${where} AND (? IS NULL OR c.calldate < ? OR (c.calldate = ? AND c.id < ?))
        ORDER BY c.calldate DESC, c.id DESC
        LIMIT ?`,
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="call-history-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.setHeader('Cache-Control', 'no-store');
    res.write(`${head.join(',')}\r\n`);
    let count = 0;
    let after = null;
    while (count < EXPORT_LIMIT && !res.destroyed) {
      const rows = page.all(...params, after?.calldate ?? null, after?.calldate ?? null, after?.calldate ?? null, after?.id ?? null,
        Math.min(5000, EXPORT_LIMIT - count));
      if (!rows.length) break;
      let chunk = '';
      for (const r of rows) {
        chunk += `${csvRow([
          r.calldate, ...(withAccount ? [r.tenant_name] : []), r.src, r.dst, r.direction, r.disposition, r.line_extension,
          r.clid, r.duration, r.billsec, ...(cost.shown ? [(cost.cents(r.cost_cents || 0) / 100).toFixed(4)] : []), r.uniqueid,
        ])}\r\n`;
      }
      count += rows.length;
      after = rows[rows.length - 1];
      if (!res.write(chunk)) await new Promise((resolve) => { res.once('drain', resolve); res.once('close', resolve); });
      else await new Promise((resolve) => setImmediate(resolve));
    }
    res.end();
    audit(req, {
      action: 'cdrs.exported',
      entity: 'cdr',
      tenantId: req.query.tenantId ? Number(req.query.tenantId) : req.scope.tenantId,
      detail: {
        rows: count,
        capped: count >= EXPORT_LIMIT,
        filters: Object.fromEntries(
          ['tenantId', 'from', 'to', 'extension', 'direction', 'disposition', 'q']
            .filter((k) => req.query[k] !== undefined && req.query[k] !== '')
            .map((k) => [k, String(req.query[k]).slice(0, 60)]),
        ),
      },
    });
  }),
);

// ------------------------------------------------------- scheduled reports ---
//
// See services/call-reports.js. An account's administrators, and the reseller
// or platform staff who look after it, set these up; a plain user cannot.

const reportSchema = z.object({
  frequency: z.enum(FREQUENCIES, { message: 'Choose daily, weekly or monthly' }),
  recipients: z.array(z.coerce.number().int().positive()).min(1, 'Choose at least one administrator to send it to').max(50),
  enabled: z.boolean().optional(),
});

/** The recipients, checked against who may receive this account's report. */
function checkedRecipients(tenantId, ids) {
  const allowed = new Set(eligibleRecipients(tenantId).map((u) => u.id));
  const wanted = [...new Set(ids.map(Number))];
  const strangers = wanted.filter((id) => !allowed.has(id));
  if (strangers.length) {
    throw new HttpError(422, 'A report can only go to active administrators of this account. Choose from the list.', {
      recipients: 'Not an administrator of this account',
    });
  }
  return wanted;
}

function loadReport(req) {
  const report = db.prepare('SELECT * FROM call_reports WHERE id = ?').get(Number(req.params.id));
  if (!report) throw new HttpError(404, 'Report not found');
  try {
    req.scope.assertTenant(report.tenant_id);
  } catch {
    throw new HttpError(404, 'Report not found');
  }
  return report;
}

router.get(
  '/reports',
  requireRole('customer_admin'),
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const reports = db.prepare('SELECT * FROM call_reports WHERE tenant_id = ? ORDER BY id').all(tenant.id);
    res.json({
      data: reports.map(presentReport),
      recipients: eligibleRecipients(tenant.id),
      mail_configured: Boolean(mailer().configured),
      timezone: tenant.timezone,
    });
  }),
);

router.post(
  '/reports',
  requireRole('customer_admin'),
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const body = parse(reportSchema, req.body);
    const recipients = checkedRecipients(tenant.id, body.recipients);
    // Starts with the period that has just finished marked as done, so the
    // first email is for the next one rather than arriving within the hour
    // for a period nobody asked about. "Send now" is there to see one.
    const current = lastFinishedPeriod(body.frequency, tenant.timezone);
    const id = Number(
      db.prepare(
        `INSERT INTO call_reports (tenant_id, frequency, recipients, enabled, last_period, created_by)
         VALUES (?,?,?,?,?,?)`,
      ).run(tenant.id, body.frequency, JSON.stringify(recipients), body.enabled === false ? 0 : 1, current.key, req.user.email ?? '')
        .lastInsertRowid,
    );
    audit(req, {
      action: 'call_report.created', entity: 'call_report', entityId: id, tenantId: tenant.id,
      detail: { frequency: body.frequency, recipients },
    });
    res.status(201).json({ data: presentReport(db.prepare('SELECT * FROM call_reports WHERE id = ?').get(id)) });
  }),
);

router.patch(
  '/reports/:id',
  requireRole('customer_admin'),
  wrap(async (req, res) => {
    const report = loadReport(req);
    const body = parse(reportSchema.partial(), req.body);
    const sets = [];
    const values = [];
    if (body.frequency !== undefined && body.frequency !== report.frequency) {
      const tenant = db.prepare('SELECT timezone FROM tenants WHERE id = ?').get(report.tenant_id);
      sets.push('frequency = ?', 'last_period = ?');
      values.push(body.frequency, lastFinishedPeriod(body.frequency, tenant?.timezone).key);
    }
    if (body.recipients !== undefined) {
      sets.push('recipients = ?');
      values.push(JSON.stringify(checkedRecipients(report.tenant_id, body.recipients)));
    }
    if (body.enabled !== undefined) {
      sets.push('enabled = ?');
      values.push(body.enabled ? 1 : 0);
    }
    if (sets.length) db.prepare(`UPDATE call_reports SET ${sets.join(', ')} WHERE id = ?`).run(...values, report.id);
    audit(req, {
      action: 'call_report.updated', entity: 'call_report', entityId: report.id, tenantId: report.tenant_id,
      detail: body,
    });
    res.json({ data: presentReport(db.prepare('SELECT * FROM call_reports WHERE id = ?').get(report.id)) });
  }),
);

router.delete(
  '/reports/:id',
  requireRole('customer_admin'),
  wrap(async (req, res) => {
    const report = loadReport(req);
    db.prepare('DELETE FROM call_reports WHERE id = ?').run(report.id);
    audit(req, {
      action: 'call_report.deleted', entity: 'call_report', entityId: report.id, tenantId: report.tenant_id,
      detail: { frequency: report.frequency },
    });
    res.json({ ok: true });
  }),
);

/** Sends the last finished period now, to see what it looks like. The schedule is not moved. */
router.post(
  '/reports/:id/send',
  requireRole('customer_admin'),
  wrap(async (req, res) => {
    const report = loadReport(req);
    const tenant = db.prepare('SELECT timezone FROM tenants WHERE id = ?').get(report.tenant_id);
    const result = await sendReport(report, lastFinishedPeriod(report.frequency, tenant?.timezone), { record: false });
    audit(req, {
      action: 'call_report.sent', entity: 'call_report', entityId: report.id, tenantId: report.tenant_id,
      detail: { sent: result.sent, error: result.error ?? '' },
    });
    if (!result.sent) throw new HttpError(409, result.error);
    res.json({ data: result });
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
