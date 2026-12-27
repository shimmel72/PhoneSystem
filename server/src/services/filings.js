import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { csvRow } from '../lib/csv.js';
import { outboundCeiling } from '../lib/outbound-ceiling.js';
import { localDate } from './billing.js';
import { daysBetween } from './account-billing.js';
import { isWholesale } from './branding.js';
import { platformAlertEmail } from './ceiling-alerts.js';
import { filingsDueEmail, uncheckedTaxEmail } from './email-templates.js';
import { mailer } from './mailer.js';
import { stateFromAddress, taxCheck } from './tenant-tax.js';

/**
 * The operator's own paperwork: what is filed and when, outages, and how many
 * lines there are in each state.
 *
 * It reports and reminds. Nothing is filed, no agency is told anything, and
 * no account is refused anything because of it. Every date below is a
 * suggestion with the page it was read on beside it, and does nothing until
 * the owner confirms it: which filings apply, and when, is for them and their
 * counsel. docs/filing-calendar.md is the long version.
 */

const ZONE = 'America/New_York';
const today = (now = new Date()) => localDate(ZONE, now);

/** Moves a Saturday or a Sunday to the Monday, where the agency says it does. */
function workingDay(iso) {
  const d = new Date(`${iso}T12:00:00Z`);
  const add = { 6: 2, 0: 1 }[d.getUTCDay()] ?? 0;
  d.setUTCDate(d.getUTCDate() + add);
  return d.toISOString().slice(0, 10);
}

/**
 * The filings an interconnected VoIP provider is most often asked for.
 *
 * `days` are the month and day each falls on; `rolls` is whether the source
 * itself moves a weekend to the next working day. Where it does not say, the
 * date is left on the weekend, which is early and never late. `days` is
 * empty where the agency announces the date each year.
 */
export const SUGGESTED = [
  {
    slug: 'fcc-499-a', name: 'FCC Form 499-A', every_months: 12, days: ['04-01'], rolls: true,
    note: 'Last year’s revenue, filed with USAC. The tax tool’s 499 worksheet has the figures.',
    link: 'https://www.usac.org/service-providers/contributing-to-the-usf/when-to-file/',
  },
  {
    slug: 'fcc-499-q', name: 'FCC Form 499-Q', every_months: 3, days: ['02-01', '05-01', '08-01', '11-01'], rolls: true,
    note: 'Revenue by quarter, filed with USAC. Small contributors may be exempt; USAC says who.',
    link: 'https://www.usac.org/service-providers/contributing-to-the-usf/when-to-file/',
  },
  {
    slug: 'fcc-cpni', name: 'CPNI certification', every_months: 12, days: ['03-01'], rolls: false,
    note: 'Signed by an officer, for the calendar year before (47 CFR 64.2009(e)).',
    link: 'https://www.law.cornell.edu/cfr/text/47/64.2009',
  },
  {
    slug: 'fcc-rmd', name: 'Robocall Mitigation Database recertification', every_months: 12, days: ['03-01'], rolls: false,
    note: 'Every year (47 CFR 64.6305(h)). Any change to what is on file is due within 10 business days.',
    link: 'https://www.law.cornell.edu/cfr/text/47/64.6305',
  },
  {
    slug: 'fcc-bdc', name: 'Voice subscriptions (Form 477, filed in the FCC’s BDC system)', every_months: 6, days: ['03-01', '09-01'], rolls: true,
    note: 'Subscriptions as of December 31 and June 30. The lines by state below are kept on both days.',
    link: 'https://www.law.cornell.edu/cfr/text/47/1.7004',
  },
  {
    slug: 'fcc-accessibility', name: 'Accessibility recordkeeping certificate', every_months: 12, days: ['04-01'], rolls: false,
    note: 'Signed by an officer, for the calendar year before (47 CFR 14.31(b)).',
    link: 'https://www.law.cornell.edu/cfr/text/47/14.31',
  },
  {
    slug: 'fcc-regfees', name: 'FCC regulatory fees', every_months: 12, days: [], rolls: false,
    note: 'The FCC announces the date each year, usually for late September. In 2026 it was September 24.',
    link: 'https://docs.fcc.gov/public/attachments/DA-26-926A1.txt',
  },
];

const BY_SLUG = new Map(SUGGESTED.map((s) => [s.slug, s]));

/** The first date a suggested filing falls due on or after `from`, or null where it is announced each year. */
export function nextDate(slug, from) {
  const s = BY_SLUG.get(slug);
  if (!s?.days.length) return null;
  const year = Number(from.slice(0, 4));
  return [year, year + 1]
    .flatMap((y) => s.days.map((d) => (s.rolls ? workingDay(`${y}-${d}`) : `${y}-${d}`)))
    .find((d) => d >= from) ?? null;
}

/** What to offer once this one is filed. Counted from the rule where there is one, not from the last date. */
function following(row) {
  if (!row.every_months || !row.due_on) return null;
  // Halfway to the next one, so a date the owner moved up by a week is not
  // followed by the same filing's own date.
  const half = new Date(Date.parse(`${row.due_on}T12:00:00Z`) + row.every_months * 15 * 86_400_000).toISOString().slice(0, 10);
  if (row.slug) return nextDate(row.slug, half);
  const [y, m, d] = row.due_on.split('-').map(Number);
  const last = new Date(Date.UTC(y, m - 1 + row.every_months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + row.every_months, Math.min(d, last))).toISOString().slice(0, 10);
}

/** Puts in the suggested filings that are not there yet. One the owner set aside or changed is left alone. */
function ensureSuggested(now) {
  const add = db.prepare('INSERT OR IGNORE INTO filings (slug, name, note, link, due_on, every_months) VALUES (?,?,?,?,?,?)');
  for (const s of SUGGESTED) add.run(s.slug, s.name, s.note, s.link, nextDate(s.slug, today(now)), s.every_months);
  // A suggestion nobody has looked at does not go stale on the page.
  for (const row of db.prepare("SELECT id, slug, due_on FROM filings WHERE status = 'suggested' AND slug IS NOT NULL AND due_on < ?").all(today(now))) {
    db.prepare('UPDATE filings SET due_on = ? WHERE id = ?').run(nextDate(row.slug, today(now)), row.id);
  }
}

export function listFilings(now = new Date()) {
  ensureSuggested(now);
  const history = db.prepare('SELECT * FROM filing_history WHERE filing_id = ? ORDER BY due_on DESC, id DESC LIMIT 20');
  const order = { confirmed: 0, suggested: 1, done: 2, not_ours: 3 };
  return db
    .prepare('SELECT * FROM filings')
    .all()
    .map((f) => ({
      ...f,
      ours: Boolean(f.slug),
      days_left: f.due_on ? daysBetween(today(now), f.due_on) : null,
      following: following(f),
      history: history.all(f.id),
    }))
    .sort((a, b) => order[a.status] - order[b.status] || String(a.due_on ?? '9').localeCompare(String(b.due_on ?? '9')) || a.id - b.id);
}

export function readFiling(id) {
  const row = db.prepare('SELECT * FROM filings WHERE id = ?').get(Number(id));
  if (!row) throw new HttpError(404, 'That filing is not on the list.');
  return row;
}

export function addFiling({ name, note = '', link = '', due_on, every_months }, { by }) {
  const id = db
    .prepare("INSERT INTO filings (name, note, link, due_on, every_months, status, confirmed_by, confirmed_at) VALUES (?,?,?,?,?,'confirmed',?,datetime('now'))")
    .run(name, note, link, due_on, every_months, by).lastInsertRowid;
  return readFiling(id);
}

/**
 * Confirms a date, changes one, or says the filing is not theirs. Giving a
 * date is confirming it: there is no third state in which somebody has typed
 * a date and is still not being reminded of it.
 */
export function changeFiling(id, change, { by }) {
  const row = readFiling(id);
  const next = { ...row, ...change };
  if (change.status === 'suggested' && !row.slug) throw new HttpError(422, 'Enter the date it is due');
  if (change.status === 'not_ours') {
    db.prepare("UPDATE filings SET status = 'not_ours' WHERE id = ?").run(row.id);
    return readFiling(id);
  }
  if (change.status === 'suggested') {
    db.prepare("UPDATE filings SET status = 'suggested', due_on = COALESCE(?, due_on), confirmed_by = '', confirmed_at = NULL WHERE id = ?")
      .run(nextDate(row.slug, today()), row.id);
    return readFiling(id);
  }
  if (!next.due_on) throw new HttpError(422, 'Enter the date it is due', { due_on: 'Required' });
  db.prepare(
    "UPDATE filings SET name = ?, note = ?, link = ?, due_on = ?, every_months = ?, status = 'confirmed', confirmed_by = ?, confirmed_at = datetime('now') WHERE id = ?",
  ).run(row.slug ? row.name : next.name, next.note, row.slug ? row.link : next.link, next.due_on, next.every_months, by, row.id);
  return readFiling(id);
}

/** Written down as filed, and moved on to its next date where there is one. */
export function markFiled(id, { filed_on, reference = '', next_due_on = null }, { by }) {
  const row = readFiling(id);
  if (row.status !== 'confirmed') throw new HttpError(409, 'Confirm its date first.');
  if (next_due_on && next_due_on <= row.due_on) {
    throw new HttpError(422, 'The next date has to be after this one', { next_due_on: `After ${row.due_on}` });
  }
  db.transaction(() => {
    db.prepare('INSERT INTO filing_history (filing_id, due_on, filed_on, reference, recorded_by) VALUES (?,?,?,?,?)').run(row.id, row.due_on, filed_on, reference, by);
    if (next_due_on) db.prepare("UPDATE filings SET due_on = ?, confirmed_by = ?, confirmed_at = datetime('now') WHERE id = ?").run(next_due_on, by, row.id);
    // Due again on a day nobody has announced: it waits, on the page, for one.
    else db.prepare('UPDATE filings SET status = ?, due_on = ? WHERE id = ?').run(row.every_months ? 'suggested' : 'done', row.every_months ? null : row.due_on, row.id);
  })();
  return readFiling(id);
}

export function removeFiling(id) {
  const row = readFiling(id);
  if (row.slug) throw new HttpError(409, 'This one is on the built-in list. Mark it as not yours instead.');
  if (db.prepare('SELECT 1 FROM filing_history WHERE filing_id = ?').get(row.id)) {
    throw new HttpError(409, 'It has been filed before, and that record is kept. Mark it as not yours instead.');
  }
  db.prepare('DELETE FROM filings WHERE id = ?').run(row.id);
  return row;
}

// ----------------------------------------------------------- reminders ---

export const REMIND_DAYS = [30, 7];

/** Which reminder is due: 30 or 7 days before, 'late' once the day has gone, or null. */
export function reminderStep(daysLeft) {
  if (daysLeft < 0) return 'late';
  return [...REMIND_DAYS].reverse().find((d) => daysLeft <= d) ?? null;
}

const claim = (kind, subject) => db.prepare('INSERT OR IGNORE INTO operator_notices (kind, subject) VALUES (?,?)').run(kind, subject).changes > 0;
const finish = (kind, subject, to) => db.prepare('UPDATE operator_notices SET sent_to = ? WHERE kind = ? AND subject = ?').run(to, kind, subject);
const release = (kind, subject) => db.prepare('DELETE FROM operator_notices WHERE kind = ? AND subject = ?').run(kind, subject);
const portal = (page) => (process.env.PUBLIC_BASE_URL ? `${String(process.env.PUBLIC_BASE_URL).replace(/\/+$/, '')}${page}` : '');

const said = new Set();
const once = (key) => (said.has(key) ? false : Boolean(said.add(key)));

/**
 * One email for everything of one kind that is due, each thing once.
 *
 * Its row is written before the message goes, so two runs cannot both send
 * it, and taken back when the mail server could not be reached. The row of a
 * run that stopped in between has no address on it and is an hour old at the
 * next one: that reminder is tried again, since a filing nobody was told of
 * costs more than one said twice.
 */
async function tell(kind, items, compose, out) {
  if (!items.length) return;
  const to = platformAlertEmail();
  if (!to || !mailer().configured) {
    if (once(kind)) out.errors.push(`${items.length} reminder(s) not sent: ${to ? 'no mail transport is configured' : 'no ALERT_EMAIL'}`);
    return;
  }
  db.prepare("DELETE FROM operator_notices WHERE kind = ? AND sent_to = '' AND created_at < datetime('now', '-30 minutes')").run(kind);
  const mine = items.filter((i) => claim(kind, i.key));
  if (!mine.length) return;
  try {
    await mailer().send({ to, ...compose(mine) });
    for (const i of mine) finish(kind, i.key, to);
    out.told.push(...mine.map((i) => i.key));
  } catch (err) {
    for (const i of mine) release(kind, i.key);
    out.errors.push(`a reminder to ${to} was not sent, and is tried again: ${String(err?.message ?? err)}`);
  }
}

let running = false;

/** The hourly pass. Does nothing at all until a date has been confirmed, but for the count of lines on two days a year. */
export async function runFilingReminders({ now = new Date() } = {}) {
  const out = { told: [], errors: [], counted: null };
  if (running) return out;
  running = true;
  try {
    out.counted = keepSubscriberCount(now);
    const day = today(now);
    const due = [];
    for (const f of db.prepare("SELECT * FROM filings WHERE status = 'confirmed' AND due_on IS NOT NULL ORDER BY due_on").all()) {
      const daysLeft = daysBetween(day, f.due_on);
      const step = reminderStep(daysLeft);
      if (step === null) continue;
      due.push({ key: `${f.id}|${f.due_on}|${step}`, name: f.name, dueOn: f.due_on, daysLeft, note: f.note });
    }
    // Written down the day before it was due: that is one reminder, the
    // nearest, and not also the ones whose day has already gone by.
    await tell('filing', due, (filings) => filingsDueEmail({ filings, link: portal('/filings') }), out);
    await tell('unchecked-tax', firstBillsUnchecked(), (accounts) => uncheckedTaxEmail({ accounts, link: portal('/tax') }), out);
    return out;
  } finally {
    running = false;
  }
}

/**
 * Accounts that have never been sent a bill, are in service, and would be
 * billed on tax rates nobody has marked as checked. Once for each account and
 * state. Nothing is held back: the bill goes out on its day as it always did.
 */
export function firstBillsUnchecked() {
  return db
    .prepare(
      `SELECT t.* FROM tenants t
        WHERE t.status = 'active' AND t.service_start IS NOT NULL AND t.billing_state != ''
          AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.tenant_id = t.id AND i.status NOT IN ('draft','void'))
        ORDER BY t.name`,
    )
    .all()
    .map((t) => ({ t, check: taxCheck(t) }))
    .filter(({ check }) => check && !check.checked)
    .map(({ t, check }) => ({ key: `${t.id}|${check.state}`, account: t.name, state: check.state_name, missing: check.unchecked }));
}

// ------------------------------------------------------- lines by state ---

const US = /^[A-Z]{2}$/;

/**
 * Lines in service and where each one is.
 *
 * A line is one with a phone on it. Where it is, in the order the FCC's own
 * instructions would have it: the registered 911 address of its phone, the
 * account's 911 address when all of them are in one state, the address typed
 * on the account, and last the state it is billed in, which is said to be
 * that. A line with none of these is counted and listed with no state rather
 * than put somewhere likely.
 */
export function subscribersNow() {
  const tenants = db
    .prepare(
      `SELECT t.*, r.name AS reseller_name FROM tenants t JOIN resellers r ON r.id = t.reseller_id
        WHERE t.status != 'cancelled' ORDER BY t.name, t.id`,
    )
    .all();
  const resellers = new Map(db.prepare('SELECT * FROM resellers').all().map((r) => [r.id, isWholesale(r)]));
  const lines = db.prepare(
    `SELECT e.id, l.state, l.postal_code
       FROM extensions e
       JOIN devices d ON d.extension_id = e.id AND d.tenant_id = e.tenant_id AND d.kind != 'test_phone' AND d.status = 'active'
       LEFT JOIN e911_locations l ON l.device_id = d.id AND l.status != 'rejected' AND trim(l.state) != ''
      WHERE e.tenant_id = ? AND e.status = 'active'
      ORDER BY e.id, l.id IS NULL, CASE l.status WHEN 'verified' THEN 0 ELSE 1 END, l.id`,
  );
  const numbers = db.prepare("SELECT count(*) AS n FROM dids WHERE tenant_id = ? AND status = 'active'");
  const out = [];
  for (const t of tenants) {
    const first = new Map();
    for (const l of lines.all(t.id)) if (!first.has(l.id)) first.set(l.id, l);
    const clean = (v) => { const s = String(v ?? '').trim().toUpperCase(); return US.test(s) ? s : ''; };
    const registered = new Set([...first.values()].map((l) => clean(l.state)).filter(Boolean));
    const only = registered.size === 1 ? [...registered][0] : '';
    const typed = stateFromAddress(t.address);
    const billed = clean(t.billing_state);
    const [fallback, how] = only ? [only, 'The account’s 911 address'] : typed ? [typed, 'Account address'] : billed ? [billed, 'State it is billed in'] : ['', 'None found'];
    const groups = new Map();
    for (const l of first.values()) {
      const own = clean(l.state);
      const [state, from] = own ? [own, '911 address of the phone'] : [fallback, how];
      const key = `${state}|${from}`;
      if (!groups.has(key)) groups.set(key, { state, from, lines: 0, zips: new Set() });
      const g = groups.get(key);
      g.lines += 1;
      const zip = own && /^\d{5}/.exec(String(l.postal_code ?? '').trim())?.[0];
      if (zip) g.zips.add(zip);
    }
    const shared = { account: t.name, tenant_id: t.id, reseller: t.reseller_name, wholesale: resellers.get(t.reseller_id) ?? false, status: t.status, numbers: numbers.get(t.id).n, at_once: outboundCeiling(t).ceiling };
    // One row for the account all the same: an account with no phones yet is
    // a subscriber somebody has to decide about, not one to lose.
    if (!groups.size) groups.set('', { state: fallback, from: how, lines: 0, zips: new Set() });
    for (const g of [...groups.values()].sort((a, b) => a.state.localeCompare(b.state))) {
      out.push({ ...shared, state: g.state, from: g.from, lines: g.lines, zips: [...g.zips].sort() });
    }
  }
  return out;
}

/** The same by state: how many accounts and how many lines, those with no state last. */
export function byState(rows) {
  const states = new Map();
  for (const r of rows) {
    if (!states.has(r.state)) states.set(r.state, { state: r.state, accounts: new Set(), lines: 0 });
    const s = states.get(r.state);
    s.accounts.add(r.tenant_id);
    s.lines += r.lines;
  }
  return [...states.values()]
    .map((s) => ({ state: s.state, accounts: s.accounts.size, lines: s.lines }))
    .sort((a, b) => !a.state - !b.state || a.state.localeCompare(b.state));
}

export function subscribersCsv(rows) {
  return [
    csvRow(['State', 'Account', 'Reseller', 'Wholesale reseller', 'Account status', 'Lines in this state', 'State taken from', 'ZIP codes of those lines', 'Phone numbers, whole account', 'Calls at once, whole account']),
    ...rows
      .slice()
      .sort((a, b) => !a.state - !b.state || a.state.localeCompare(b.state) || a.account.localeCompare(b.account))
      .map((r) => csvRow([r.state || 'None', r.account, r.reseller, r.wholesale ? 'Yes' : 'No', r.status, r.lines, r.from, r.zips.join(' '), r.numbers, r.at_once])),
  ].join('\r\n');
}

const COUNT_DAYS = ['06-30', '12-31'];
/** How long after the day a count is still taken for it. Later than this it would be a different month's. */
const COUNT_LATE_DAYS = 3;

/** On June 30 and December 31, and up to three days after when the server was down, keeps the count. */
export function keepSubscriberCount(now = new Date()) {
  const day = today(now);
  const year = Number(day.slice(0, 4));
  const asOf = [`${year - 1}-12-31`, ...COUNT_DAYS.map((d) => `${year}-${d}`)].find((d) => {
    const since = daysBetween(d, day);
    return since >= 0 && since <= COUNT_LATE_DAYS;
  });
  if (!asOf || db.prepare('SELECT 1 FROM subscriber_counts WHERE as_of = ?').get(asOf)) return null;
  // Late on the day itself, as near its end as an hourly pass comes.
  if (asOf === day && Number(new Intl.DateTimeFormat('en-US', { timeZone: ZONE, hour: 'numeric', hourCycle: 'h23' }).format(now)) < 22) return null;
  db.prepare('INSERT OR IGNORE INTO subscriber_counts (as_of, counted) VALUES (?,?)').run(asOf, JSON.stringify(subscribersNow()));
  return asOf;
}

export const listSubscriberCounts = () => db.prepare('SELECT as_of, taken_at FROM subscriber_counts ORDER BY as_of DESC').all();

export function subscribersAsOf(asOf) {
  if (!asOf) return subscribersNow();
  const row = db.prepare('SELECT counted FROM subscriber_counts WHERE as_of = ?').get(asOf);
  if (!row) throw new HttpError(404, 'No count was kept for that day.');
  return JSON.parse(row.counted);
}

// ------------------------------------------------------------- outages ---

/** What the FCC's outage rule counts in (47 CFR 4.7(e), 4.9(g)). Shown beside a figure, never as a verdict. */
export const USER_MINUTES = 900_000;

const ms = (v) => Date.parse(`${String(v).replace(' ', 'T').replace(/Z$/, '')}Z`);

/** An outage as the page shows it, with its length and the user-minutes the rule multiplies out. */
function withFigures(row, now) {
  const minutes = Math.max(0, Math.round(((row.ended_at ? ms(row.ended_at) : now.getTime()) - ms(row.started_at)) / 60_000));
  return { ...row, minutes, user_minutes: minutes * row.numbers };
}

export const listOutages = (now = new Date()) =>
  db.prepare('SELECT * FROM outages ORDER BY started_at DESC, id DESC').all().map((r) => withFigures(r, now));

export function readOutage(id, now = new Date()) {
  const row = db.prepare('SELECT * FROM outages WHERE id = ?').get(Number(id));
  if (!row) throw new HttpError(404, 'That outage is not in the log.');
  return withFigures(row, now);
}

const OUTAGE = ['started_at', 'discovered_at', 'ended_at', 'what', 'cause', 'lines', 'numbers', 'complete_loss', 'affected_911', 'told'];

function checkOutage(o, now) {
  const start = ms(o.started_at);
  if (start > now.getTime() + 60_000) throw new HttpError(422, 'It cannot have started in the future', { started_at: 'In the future' });
  if (o.ended_at && ms(o.ended_at) < start) throw new HttpError(422, 'It cannot have ended before it started', { ended_at: 'Before it started' });
  if (o.ended_at && ms(o.ended_at) > now.getTime() + 60_000) throw new HttpError(422, 'Leave the end empty until it is over', { ended_at: 'In the future' });
  if (o.discovered_at && ms(o.discovered_at) < start) throw new HttpError(422, 'It cannot have been noticed before it started', { discovered_at: 'Before it started' });
}

export function addOutage(body, { by, now = new Date() }) {
  const o = { discovered_at: null, ended_at: null, cause: '', lines: 0, numbers: 0, affected_911: 'unknown', told: '', ...body, complete_loss: body.complete_loss ? 1 : 0 };
  checkOutage(o, now);
  const id = db
    .prepare(`INSERT INTO outages (${OUTAGE.join(', ')}, created_by, updated_by) VALUES (${OUTAGE.map(() => '?').join(',')},?,?)`)
    .run(...OUTAGE.map((k) => o[k]), by, by).lastInsertRowid;
  return readOutage(id, now);
}

export function changeOutage(id, body, { by, now = new Date() }) {
  const before = readOutage(id, now);
  const o = { ...before, ...body };
  o.complete_loss = o.complete_loss ? 1 : 0;
  checkOutage(o, now);
  db.prepare(`UPDATE outages SET ${OUTAGE.map((k) => `${k} = ?`).join(', ')}, updated_by = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(...OUTAGE.map((k) => o[k]), by, before.id);
  return { before, after: readOutage(id, now) };
}

export function removeOutage(id) {
  const row = readOutage(id);
  db.prepare('DELETE FROM outages WHERE id = ?').run(row.id);
  return row;
}

export function outagesCsv(rows) {
  const answer = { yes: 'Yes', no: 'No', unknown: 'Not known' };
  return [
    csvRow(['Started (UTC)', 'Noticed (UTC)', 'Ended (UTC)', 'Minutes', 'What happened', 'Cause', 'Lines affected', 'Phone numbers affected', 'User-minutes', 'Complete loss of service', '911 affected', 'Who was told', 'Written down by', 'Last changed by', 'Last changed (UTC)']),
    ...rows.map((r) => csvRow([
      r.started_at, r.discovered_at ?? '', r.ended_at ?? 'Still going on', r.minutes, r.what, r.cause, r.lines, r.numbers, r.user_minutes,
      r.complete_loss ? 'Yes' : 'No', answer[r.affected_911], r.told, r.created_by, r.updated_by, r.updated_at,
    ])),
  ].join('\r\n');
}

/** Lines and numbers in service now, to start a new entry from. */
export function inService() {
  return {
    lines: subscribersNow().reduce((n, r) => n + r.lines, 0),
    numbers: db.prepare("SELECT count(*) AS n FROM dids d JOIN tenants t ON t.id = d.tenant_id WHERE d.status = 'active' AND t.status != 'cancelled'").get().n,
  };
}
