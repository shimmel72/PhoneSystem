import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { platformSetting, setPlatformSetting } from '../lib/platform-settings.js';
import { platformAlertEmail } from './ceiling-alerts.js';
import { unusualCallsEmail } from './email-templates.js';
import { mailer } from './mailer.js';

/**
 * A daily look at each account's outgoing calls against its own last thirty
 * days.
 *
 * What an unlawful calling campaign and a phone somebody has broken into
 * have in common is that the account stops calling the way it always has:
 * many more different numbers in a day, most of them not answered, or
 * answered and hung up on within seconds. An account that has always worked
 * like that is not unusual, so each is held against itself and not against
 * a figure that suits everybody.
 *
 * It only reports. No call is refused, no account is changed, and nothing is
 * said to a customer or a carrier. The limits that do stop calls are the
 * outbound ceiling and the toll limit (services/toll-guard.js).
 */

const HISTORY_DAYS = 30;
/** Fewer days than this with a call on them is too little to call anything usual. */
const ENOUGH_DAYS = 5;
/** An answered call this short is one somebody hung up on. */
const SHORT_S = 10;
const TIMES = 2;
const KEEP_DAYS = 400;

const dayOf = (msOrDate) => new Date(msOrDate).toISOString().slice(0, 10);
const shift = (day, n) => dayOf(Date.parse(`${day}T12:00:00Z`) + n * 86_400_000);
const pct = (part, whole) => (whole ? Math.round((part / whole) * 100) : 0);

/**
 * An account's calls to outside numbers, by day. A call forwarded or rung on
 * several phones is written down more than once with one id, so ids are
 * counted and not rows. 911, 988 and the like, and extensions, are not calls
 * to anybody new and are left out by their length.
 */
function daily(tenantId, from, to) {
  return db
    .prepare(
      `SELECT day, count(*) AS calls, count(DISTINCT dst) AS numbers,
              sum(answered) AS answered, sum(answered AND billsec <= ${SHORT_S}) AS short
         FROM (SELECT date(calldate) AS day, dst, max(disposition = 'ANSWERED' AND billsec > 0) AS answered, max(billsec) AS billsec
                 FROM cdrs
                WHERE tenant_id = ? AND direction = 'outbound' AND calldate >= ? AND calldate < ?
                  AND length(replace(dst, '+', '')) >= 7
                GROUP BY date(calldate), CASE WHEN uniqueid = '' THEN 'row' || id ELSE uniqueid END, dst)
        GROUP BY day ORDER BY day`,
    )
    .all(tenantId, `${from} 00:00:00`, `${to} 00:00:00`);
}

/**
 * What was unusual about one day, given the thirty before it. Pure.
 *
 * `atLeast` is the least number of calls worth a look: a share of three
 * calls is not a share of anything. It grows with the lines on the account,
 * so a call centre is not reported for a busy Monday in its first week.
 */
export function judge(today, history, { atLeast = 50 } = {}) {
  const reasons = [];
  const sum = (k) => history.reduce((n, d) => n + d[k], 0);
  const known = history.length >= ENOUGH_DAYS;
  const busiest = Math.max(0, ...history.map((d) => d.numbers));
  const usual = { answered: pct(sum('answered'), sum('calls')), short: pct(sum('short'), sum('answered')) };
  const seen = known ? '' : ' There are too few days of calls before it to compare with.';

  if (today.numbers >= (known ? atLeast : atLeast * TIMES) && today.numbers > busiest * TIMES) {
    reasons.push({
      key: 'numbers',
      text: `Called ${today.numbers} different numbers in a day.${known ? ` Its busiest day of the last 30 was ${busiest}.` : seen}`,
    });
  }
  if (today.calls >= atLeast) {
    const answered = pct(today.answered, today.calls);
    if (answered <= 30 && (!known || answered * TIMES <= usual.answered)) {
      reasons.push({ key: 'unanswered', text: `${answered}% of ${today.calls} calls were answered.${known ? ` ${usual.answered}% is usual for it.` : seen}` });
    }
    const short = pct(today.short, today.answered);
    if (today.short >= atLeast / 2 && short >= 40 && (!known || short >= usual.short * TIMES)) {
      reasons.push({
        key: 'short',
        text: `${today.short} of ${today.answered} answered calls lasted ${SHORT_S} seconds or less (${short}%).${known ? ` ${usual.short}% is usual for it.` : seen}`,
      });
    }
  }
  return { reasons, usual: known ? { ...usual, busiest, days: history.length } : null };
}

/** Looks at one day (UTC) of every account, and writes down the unusual ones. */
export function lookAt(day) {
  const lines = db.prepare("SELECT count(*) AS n FROM extensions WHERE tenant_id = ? AND status = 'active'");
  const put = db.prepare('INSERT OR IGNORE INTO unusual_calls (tenant_id, day, reasons, figures) VALUES (?,?,?,?)');
  const found = [];
  // Only accounts that called out that day, whatever their status now: one
  // suspended this morning is one whose yesterday is worth reading.
  const accounts = db
    .prepare(
      `SELECT DISTINCT c.tenant_id AS id, t.name FROM cdrs c JOIN tenants t ON t.id = c.tenant_id
        WHERE c.calldate >= ? AND c.calldate < ? AND c.direction = 'outbound' ORDER BY t.name`,
    )
    .all(`${day} 00:00:00`, `${shift(day, 1)} 00:00:00`);
  for (const a of accounts) {
    const days = daily(a.id, shift(day, -HISTORY_DAYS), shift(day, 1));
    const it = days.find((d) => d.day === day);
    if (!it) continue;
    const { reasons, usual } = judge(it, days.filter((d) => d.day !== day), { atLeast: Math.max(50, lines.get(a.id).n * 5) });
    if (!reasons.length) continue;
    if (put.run(a.id, day, JSON.stringify(reasons), JSON.stringify({ ...it, usual })).changes) found.push({ tenant_id: a.id, name: a.name, reasons });
  }
  return found;
}

/** Whether the account was already on the list the day before: said once, and not every day it goes on. */
const alreadySaid = (tenantId, day) => Boolean(db.prepare('SELECT 1 FROM unusual_calls WHERE tenant_id = ? AND day = ?').get(tenantId, shift(day, -1)));

let running = false;

/**
 * The hourly pass: yesterday, once. The day is over by the switch's records
 * an hour into the next one, so a call that ran past midnight is on it.
 *
 * After days down it looks at the last of them only. A list of what was
 * unusual a week ago is on nobody's way to anything.
 */
export async function runUnusualCalls({ now = new Date() } = {}) {
  const out = { day: null, found: [], told: '', error: '' };
  if (running || now.getUTCHours() < 1) return out;
  const day = shift(dayOf(now), -1);
  if (platformSetting('unusual_calls_through') >= day) return out;
  running = true;
  try {
    out.found = lookAt(day);
    out.day = day;
    setPlatformSetting('unusual_calls_through', day, 'system');
    db.prepare('DELETE FROM unusual_calls WHERE day < ?').run(shift(day, -KEEP_DAYS));
    const fresh = out.found.filter((f) => !alreadySaid(f.tenant_id, day));
    const to = platformAlertEmail();
    if (!fresh.length || platformSetting('unusual_calls_email') === '0' || !to || !mailer().configured) return out;
    const base = String(process.env.PUBLIC_BASE_URL ?? '').replace(/\/+$/, '');
    try {
      await mailer().send({ to, ...unusualCallsEmail({ day, accounts: fresh.map((f) => ({ account: f.name, reasons: f.reasons.map((r) => r.text) })), link: base ? `${base}/trust` : '' }) });
      out.told = to;
    } catch (err) {
      // Not tried again: the list is on the page, and tomorrow's says it too if it goes on.
      out.error = `the list of unusual calling was not emailed to ${to}: ${String(err?.message ?? err)}`;
    }
    return out;
  } finally {
    running = false;
  }
}

export function listUnusual({ limit = 200 } = {}) {
  return db
    .prepare(
      `SELECT u.*, t.name AS account, t.status AS account_status, r.name AS reseller
         FROM unusual_calls u JOIN tenants t ON t.id = u.tenant_id JOIN resellers r ON r.id = t.reseller_id
        ORDER BY u.day DESC, t.name LIMIT ?`,
    )
    .all(limit)
    .map((r) => ({ ...r, reasons: JSON.parse(r.reasons), figures: JSON.parse(r.figures) }));
}

/** What somebody found when they looked. Kept: it is what a carrier asks for afterwards. */
export function markLooked(id, note, { by }) {
  const row = db.prepare('SELECT * FROM unusual_calls WHERE id = ?').get(Number(id));
  if (!row) throw new HttpError(404, 'That entry is no longer kept.');
  db.prepare("UPDATE unusual_calls SET looked_by = ?, looked_at = datetime('now'), note = ? WHERE id = ?").run(by, note, row.id);
  return db.prepare('SELECT * FROM unusual_calls WHERE id = ?').get(row.id);
}
