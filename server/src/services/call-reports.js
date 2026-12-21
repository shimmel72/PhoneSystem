import { db } from '../db/index.js';
import { mailer } from './mailer.js';
import { localDate, addMonths } from './billing.js';
import { brandForTenant } from './branding.js';
import { callReportEmail } from './email-templates.js';

/**
 * Call summaries emailed on a schedule: daily, weekly or monthly, to the
 * account administrators somebody chose.
 *
 * Off until an administrator sets one up -- there is no report on any account
 * until a row exists here. A report covers the last *finished* period in the
 * account's own time zone (yesterday, last Monday to Sunday, last month), and
 * is sent once per period: `last_period` records which one went, so a restart,
 * a second sweep in the same hour or a node taking over leadership does not
 * send it twice.
 *
 * Mail that is not configured is not a failure of anything else. The report is
 * left unsent with the reason recorded on it, and the next period's goes once
 * mail works; nothing throws, and the sweep never stops on one account.
 */

export const FREQUENCIES = ['daily', 'weekly', 'monthly'];

/** The day after `iso`, or `n` days on, as YYYY-MM-DD. Calendar arithmetic in UTC, where days do not move. */
export function addDays(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/**
 * The most recent finished period of this kind, as local dates: `start`
 * inclusive, `end` exclusive, and a `key` that names it uniquely.
 *
 * Weeks run Monday to Sunday, which is how a business reads a week.
 */
export function lastFinishedPeriod(frequency, timezone, now = new Date()) {
  const today = localDate(timezone, now);
  if (frequency === 'daily') {
    const start = addDays(today, -1);
    return { key: `daily:${start}`, start, end: today, label: start };
  }
  if (frequency === 'weekly') {
    // 0 = Sunday. Monday of this week, then the week before it.
    const dow = new Date(`${today}T00:00:00Z`).getUTCDay();
    const thisMonday = addDays(today, -((dow + 6) % 7));
    const start = addDays(thisMonday, -7);
    return { key: `weekly:${start}`, start, end: thisMonday, label: `${start} to ${addDays(thisMonday, -1)}` };
  }
  const thisMonth = `${today.slice(0, 7)}-01`;
  const start = addMonths(thisMonth, -1);
  return { key: `monthly:${start.slice(0, 7)}`, start, end: thisMonth, label: start.slice(0, 7) };
}

/** The local day a stored UTC call time falls on, in this time zone. */
function localDayOf(calldate, timezone) {
  const at = new Date(`${String(calldate).replace(' ', 'T')}Z`);
  return Number.isNaN(at.getTime()) ? '' : localDate(timezone, at);
}

/**
 * What happened on the account in a period of local dates.
 *
 * Read a day either side in UTC and kept by local day, because the stored
 * times are UTC and the account's day is not: an evening call in Ohio is
 * tomorrow in Greenwich.
 */
export function summarisePeriod(tenantId, timezone, { start, end }) {
  const rows = db
    .prepare(
      `SELECT c.calldate, c.direction, c.disposition, c.billsec, c.line_extension, c.src
         FROM cdrs c
        WHERE c.tenant_id = ? AND c.calldate >= ? AND c.calldate < ?`,
    )
    .all(Number(tenantId), `${addDays(start, -1)} 00:00:00`, `${addDays(end, 1)} 00:00:00`)
    .filter((r) => {
      const day = localDayOf(r.calldate, timezone);
      return day >= start && day < end;
    });

  const totals = { calls: 0, inbound: 0, outbound: 0, internal: 0, answered: 0, missed: 0, missed_inbound: 0, talk_seconds: 0 };
  const lines = new Map();
  for (const r of rows) {
    totals.calls += 1;
    if (r.direction in totals) totals[r.direction] += 1;
    const answered = r.disposition === 'ANSWERED';
    if (answered) totals.answered += 1;
    else {
      totals.missed += 1;
      if (r.direction === 'inbound') totals.missed_inbound += 1;
    }
    totals.talk_seconds += Number(r.billsec) || 0;
    const line = r.line_extension || '';
    if (line) {
      const l = lines.get(line) ?? { line, calls: 0, talk_seconds: 0, missed: 0 };
      l.calls += 1;
      l.talk_seconds += Number(r.billsec) || 0;
      if (!answered && r.direction === 'inbound') l.missed += 1;
      lines.set(line, l);
    }
  }
  const names = new Map(
    db.prepare('SELECT number, display_name FROM extensions WHERE tenant_id = ?').all(Number(tenantId))
      .map((e) => [String(e.number), e.display_name]),
  );
  const busiest = [...lines.values()]
    .sort((a, b) => b.calls - a.calls || b.talk_seconds - a.talk_seconds || a.line.localeCompare(b.line))
    .slice(0, 10)
    .map((l) => ({ ...l, name: names.get(l.line) ?? '' }));
  return { ...totals, busiest };
}

/**
 * The people a report may go to on this account: its active administrators.
 * Anybody else named on a report -- since removed, demoted, moved -- is
 * quietly left off rather than mailed.
 */
export function reportRecipients(report) {
  let ids = [];
  try {
    ids = JSON.parse(report.recipients || '[]').map(Number).filter((n) => Number.isInteger(n) && n > 0);
  } catch {
    ids = [];
  }
  if (!ids.length) return [];
  return db
    .prepare(
      `SELECT id, email, name FROM users
        WHERE tenant_id = ? AND role = 'customer_admin' AND status = 'active'
          AND id IN (${ids.map(() => '?').join(',')})
        ORDER BY id`,
    )
    .all(Number(report.tenant_id), ...ids);
}

/** The administrators a report could be sent to, for the form. */
export function eligibleRecipients(tenantId) {
  return db
    .prepare(
      `SELECT id, email, name FROM users
        WHERE tenant_id = ? AND role = 'customer_admin' AND status = 'active'
        ORDER BY name, id`,
    )
    .all(Number(tenantId));
}

/** A report row as the API answers it: recipients as ids, plus who they are now. */
export function presentReport(report) {
  let ids = [];
  try {
    ids = JSON.parse(report.recipients || '[]');
  } catch {
    ids = [];
  }
  return {
    ...report,
    enabled: Boolean(report.enabled),
    recipients: ids,
    sends_to: reportRecipients(report).map((u) => ({ id: u.id, name: u.name, email: u.email })),
  };
}

/** The email for a report and a period. */
export function composeReport(report, period) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(Number(report.tenant_id));
  const summary = summarisePeriod(report.tenant_id, tenant?.timezone, period);
  let brand;
  try {
    brand = brandForTenant(report.tenant_id).brand;
  } catch {
    brand = undefined;
  }
  return callReportEmail({
    account: tenant?.name ?? `account ${report.tenant_id}`,
    frequency: report.frequency,
    period,
    summary,
    timezone: tenant?.timezone || 'UTC',
    ...(brand ? { brand } : {}),
  });
}

/**
 * Sends one report for one period. Never throws: answers what happened, and
 * records it on the row. `last_period` only moves when the mail went.
 */
export async function sendReport(report, period, { record = true } = {}) {
  const note = (fields) => {
    if (!record) return;
    db.prepare(
      `UPDATE call_reports SET last_error = ?, last_attempt_at = datetime('now')
         ${fields.sent ? ", last_period = ?, last_sent_at = datetime('now')" : ''}
        WHERE id = ?`,
    ).run(...[fields.error ?? '', ...(fields.sent ? [period.key] : []), report.id]);
  };
  try {
    const to = reportRecipients(report);
    if (!to.length) {
      const error = 'Nobody to send it to: choose at least one of the account’s administrators.';
      note({ error });
      return { sent: false, error };
    }
    const driver = mailer();
    if (!driver.configured) {
      const error = 'Email is not set up on this server yet, so the report was not sent. It will go once it is.';
      note({ error });
      return { sent: false, error };
    }
    await driver.send({ to: to.map((u) => u.email).join(', '), ...composeReport(report, period) });
    note({ sent: true });
    return { sent: true, to: to.map((u) => u.email), period: period.key };
  } catch (err) {
    const error = String(err?.message ?? err).slice(0, 300);
    try {
      note({ error });
    } catch {
      // The row may have gone with its account; there is nothing to record on.
    }
    return { sent: false, error };
  }
}

/** The first day of the period a key names, for ordering: '' when it names none. */
export function periodStart(key) {
  const m = /^(daily|weekly|monthly):(\d{4}-\d{2})(-\d{2})?$/.exec(String(key ?? ''));
  if (!m) return '';
  return m[3] ? `${m[2]}${m[3]}` : `${m[2]}-01`;
}

/**
 * Whether this period is due on this report: newer than the last one sent of
 * the same kind. "Different from" is not enough -- a change to the account's
 * time zone can move "the last finished day" back to one already sent.
 */
export function isDue(report, period) {
  const last = String(report.last_period ?? '');
  if (last === period.key) return false;
  if (last.startsWith(`${report.frequency}:`) && periodStart(period.key) <= periodStart(last)) return false;
  return true;
}

let sweeping = false;

/**
 * Every enabled report whose latest finished period is due.
 *
 * Each report is *claimed* before its mail goes: the period is written onto
 * the row only if the row still says what it said when it was read, so of two
 * sweeps that reach the same report at once -- two servers on one database, a
 * slow mail server overlapping the next hour -- one sends and the other finds
 * it taken. A report turned off, changed or removed in the meantime is not
 * claimed either. If the mail then fails the claim is let go, so the period
 * goes next time; a crash between the claim and the send loses that one email
 * rather than ever sending it twice. Single-flight within one process as well.
 */
export async function runCallReportSweep(now = new Date()) {
  if (sweeping) return { skipped: true };
  sweeping = true;
  const out = { sent: 0, failed: 0 };
  try {
    let reports = [];
    try {
      reports = db
        .prepare(
          `SELECT r.*, t.timezone FROM call_reports r JOIN tenants t ON t.id = r.tenant_id
            WHERE r.enabled = 1 AND t.status != 'cancelled'`,
        )
        .all();
    } catch {
      // A database from before this table existed has no reports to send.
      return out;
    }
    for (const seen of reports) {
      const period = lastFinishedPeriod(seen.frequency, seen.timezone, now);
      if (!isDue(seen, period)) continue;
      const claimed = db
        .prepare(
          `UPDATE call_reports SET last_period = ?
            WHERE id = ? AND enabled = 1 AND last_period = ? AND frequency = ?`,
        )
        .run(period.key, seen.id, seen.last_period, seen.frequency).changes;
      if (!claimed) continue;
      // Read again: who it goes to is what the row says now.
      const report = db.prepare('SELECT * FROM call_reports WHERE id = ?').get(seen.id);
      if (!report) continue;
      const result = await sendReport(report, period, { record: false });
      if (result.sent) {
        db.prepare("UPDATE call_reports SET last_sent_at = datetime('now'), last_attempt_at = datetime('now'), last_error = '' WHERE id = ?")
          .run(report.id);
        out.sent += 1;
      } else {
        // Let the period go again, unless somebody has changed the row since.
        db.prepare(
          `UPDATE call_reports SET last_period = CASE WHEN last_period = ? THEN ? ELSE last_period END,
                                   last_error = ?, last_attempt_at = datetime('now')
            WHERE id = ?`,
        ).run(period.key, seen.last_period, String(result.error ?? '').slice(0, 300), report.id);
        out.failed += 1;
      }
    }
    return out;
  } finally {
    sweeping = false;
  }
}
