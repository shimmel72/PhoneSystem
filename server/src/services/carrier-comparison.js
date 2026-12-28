import { db } from '../db/index.js';
import { platformSetting } from '../lib/platform-settings.js';
import { csvRow } from '../lib/csv.js';
import { telnyxRequest } from './telnyx.js';
import { outboundTrunkFor, serviceDialTarget } from './asterisk.js';
import { paidCosts, pricedAsRungFrom } from './rating.js';
import { countsAsOutside } from './spend-guard.js';
import { numbersTested, OUTSIDE_SECONDS } from './test-calls.js';
import { platformAlertEmail } from './ceiling-alerts.js';
import { carrierComparisonEmail } from './email-templates.js';
import { mailer } from './mailer.js';

/**
 * A month of our call records, held against Telnyx's.
 *
 * Customers are billed from the switch's records and the platform is billed
 * from Telnyx's, and nothing used to say when the two disagreed. A call
 * Telnyx charged for and the portal never filed is money paid and not
 * billed. A call the portal filed and Telnyx never saw, a rate that has moved
 * since the wholesale rates were typed in, and a number nobody here knows
 * about are each worth finding within a month rather than within a year.
 *
 * It reads and reports. No call record, rate or bill is changed by it.
 *
 * What is read from Telnyx, as its reference gives it
 * (developers.telnyx.com, "Search detail records" and "Usage reports"):
 *
 *   GET /detail_records   filter[record_type]=sip-trunking, one row per call
 *       leg, at most 50 to a page. `started_at` is the field such records
 *       are filtered and sorted by; `call_sec`, `billed_sec` and `cost`
 *       what they carry. The names of the two numbers, `cli` and `cld`, are
 *       documented for other kinds of record and not for this one, so a
 *       month whose records have neither is refused rather than reported as
 *       a month of missing calls.
 *   GET /usage_reports    Telnyx's own totals, at most 31 days at a time, to
 *       show that the rows read add up to the month. What it can be asked
 *       for is read from /usage_reports/options first.
 *
 * Telnyx counts its days in UTC and so does this, start to finish.
 */

const PAGE = 50;
/** How far apart the two clocks may put the start of one call. */
const APART_S = 120;
/** A difference in length worth listing. Ringing and rounding are less. */
const LENGTH_S = 60;
/** Calls kept in a report's lists. The counts are always of all of them. */
const KEEP = 2000;
/** A run that has said nothing for this long was cut off by a restart. */
const DEAD_MINUTES = 20;
/** The days of the month the automatic run may start on. */
const AUTO_FROM = 3;
const AUTO_TO = 10;
const AUTO_TRIES = 3;

const DAY_MS = 86_400_000;
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const stamp = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

export const MONTH = /^(20\d{2})-(0[1-9]|1[0-2])$/;

/** First moment of a month and of the one after, in UTC milliseconds. */
export function monthBounds(month) {
  const [, y, m] = MONTH.exec(month) ?? [];
  if (!y) throw new Error('A month is written YYYY-MM');
  return { from: Date.UTC(Number(y), Number(m) - 1, 1), to: Date.UTC(Number(y), Number(m), 1) };
}

export function monthBefore(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
}

/**
 * One way to write a number, for matching: digits with the country code, so
 * 2125550100, 1 212 555 0100 and +12125550100 are the same one. Null for
 * anything that is not a telephone number, such as a receptionist's address.
 */
export function plain(value) {
  const raw = String(value ?? '').trim().replace(/^sips?:/i, '').split('@')[0];
  if (!/^\+?[\d\s().-]+$/.test(raw)) return null;
  let d = raw.replace(/\D/g, '');
  // 911 and the like, which a phone set to dial +1 puts a country code before.
  const service = /^1?([2-9]11|933|988)$/.exec(d);
  if (service) return service[1];
  if (!raw.startsWith('+')) {
    if (d.startsWith('011') && d.length > 10) d = d.slice(3);
    else if (d.length === 10) d = `1${d}`;
  }
  return d.length >= 3 ? d : null;
}

const isTelnyx = (trunk) => /telnyx/i.test(`${trunk?.provider ?? ''} ${trunk?.host ?? ''}`);

/** Whether there is anything to compare with, and if not, what is missing. */
export function comparisonReady() {
  if (!process.env.TELNYX_API_KEY) {
    return { ok: false, why: 'This server has no carrier API key (TELNYX_API_KEY), so there are no carrier records to compare with.' };
  }
  if (!db.prepare('SELECT provider, host FROM trunks').all().some(isTelnyx)) {
    return { ok: false, why: 'No SIP trunk here is with Telnyx, so its records are not of these calls.' };
  }
  return { ok: true, why: '' };
}

// ------------------------------------------------------- Telnyx's side ----

/** One GET, waiting and asking again when Telnyx says slow down or fails. */
async function ask(path, { tries = 5 } = {}) {
  for (let n = 1; ; n += 1) {
    try {
      return await telnyxRequest({
        apiKey: process.env.TELNYX_API_KEY, method: 'GET', path, what: 'The call comparison', envelope: true, timeoutMs: 60_000,
      });
    } catch (err) {
      const status = err.providerStatus;
      if (n >= tries || (status && status !== 429 && status < 500)) throw err;
      const base = Number(process.env.CARRIER_COMPARISON_RETRY_MS) || 2000;
      await wait(Math.min(60_000, err.retryAfter ? err.retryAfter * 1000 : base * 2 ** (n - 1)));
    }
  }
}

/**
 * Every record that started on one UTC day.
 *
 * Read a day at a time: a page count stays small, and a day that comes back
 * short of the total Telnyx itself gives is refused. Half a day's records
 * would be reported as the other half missing.
 */
async function recordsOf(day) {
  const query = (page) => new URLSearchParams({
    'filter[record_type]': 'sip-trunking',
    'filter[started_at][gte]': day,
    'filter[started_at][lt]': isoDay(Date.parse(`${day}T00:00:00Z`) + DAY_MS),
    sort: 'started_at',
    'page[number]': String(page),
    'page[size]': String(PAGE),
  });
  const rows = [];
  let total = null;
  for (let page = 1; ; page += 1) {
    const got = await ask(`/detail_records?${query(page)}`);
    const data = Array.isArray(got?.data) ? got.data : [];
    rows.push(...data);
    if (Number.isFinite(Number(got?.meta?.total_results))) total = Number(got.meta.total_results);
    const pages = Number(got?.meta?.total_pages);
    if (!data.length || (Number.isFinite(pages) && pages > 0 ? page >= pages : data.length < PAGE)) break;
  }
  if (total !== null && rows.length !== total) {
    throw new Error(`Telnyx has ${total} call records for ${day} and gave ${rows.length} of them. Nothing was compared; run it again later.`);
  }
  return rows;
}

/** A Telnyx record as a call, or null when it is not one we could pair. */
function carrierCall(r) {
  const at = Date.parse(String(r.started_at ?? ''));
  const direction = String(r.direction ?? '').toLowerCase();
  if (!Number.isFinite(at) || !['inbound', 'outbound'].includes(direction)) return null;
  const billed = num(r.billed_sec);
  const seconds = r.call_sec === undefined || r.call_sec === null ? billed : num(r.call_sec);
  return {
    at,
    ended: Math.max(at + seconds * 1000, Date.parse(String(r.finished_at ?? '')) || 0),
    direction,
    from: plain(r.cli),
    to: plain(r.cld),
    seconds,
    billed,
    cents: num(r.cost) * 100,
    currency: String(r.currency ?? 'USD').toUpperCase(),
  };
}

/** Telnyx's own totals for the month, or why there are none. */
async function usageTotals(from, to) {
  try {
    const options = await ask('/usage_reports/options?product=sip-trunking', { tries: 3 });
    const offered = (options?.data ?? []).find((o) => o.product === 'sip-trunking');
    if (!offered) return { error: 'Telnyx offers no usage report for SIP trunking on this account.' };
    const has = (list, wanted) => wanted.filter((w) => (list ?? []).includes(w));
    const metrics = has(offered.product_metrics, ['connected', 'call_sec', 'billed_sec', 'cost']);
    const dimensions = has(offered.product_dimensions, ['direction', 'currency']);
    if (!metrics.length || !dimensions.length) return { error: 'Telnyx’s usage report no longer offers the figures this reads.' };
    const query = new URLSearchParams({
      product: 'sip-trunking',
      start_date: new Date(from).toISOString().replace('.000Z', 'Z'),
      end_date: new Date(to).toISOString().replace('.000Z', 'Z'),
      metrics: metrics.join(','),
      dimensions: dimensions.join(','),
      'page[number]': '1',
      'page[size]': '1000',
    });
    const got = await ask(`/usage_reports?${query}`, { tries: 3 });
    const sum = (key) => (metrics.includes(key) ? (got?.data ?? []).reduce((n, r) => n + num(r[key]), 0) : null);
    const cost = sum('cost');
    return { connected: sum('connected'), seconds: sum('call_sec'), billed: sum('billed_sec'), cents: cost === null ? null : cost * 100 };
  } catch (err) {
    return { error: `Telnyx’s own totals could not be read: ${err.message}` };
  }
}

// ----------------------------------------------------------- our side ----

/** Filed as calls inside the account, and carried by the carrier like any other. */
const EMERGENCY = new Set(['911', '933']);

/**
 * Our calls that went to or came from the outside, one per leg.
 *
 * The switch writes several records for a call that rang several phones, all
 * with one id; the carrier has one. A record with no number on the far side
 * -- a refusal, a mailbox -- never reached the carrier and is not here.
 *
 * Three kinds of call are not one leg to one record:
 *
 *   - a caller sent on outside by a menu, a queue or a group is one inbound
 *     record with the number they were sent to on it (cdrs.sent_out), and two
 *     calls at the carrier. The record starts when the caller rang in, so the
 *     second leg began at any time during it and is no longer than it;
 *   - a caller to a number that leads straight to somebody's mobile is filed
 *     as the outbound call only. That somebody rang in is known, and which
 *     number they rang is not (`to` is null);
 *   - a call passed on goes on at the carrier while our record of it ends and
 *     another begins. `most` is how long it can have been.
 *
 * The number a caller was sent on to has been on the record only since the
 * December 2026 update, which first started at `noted`. `unsaid` is the callers
 * from before that: any of them may have been sent on, and nothing here says so.
 */
function ourCalls(fromMs, toMs, elsewhere, noted) {
  const unsaid = new Map();
  const calls = new Map();
  const arrived = new Map();
  const cameIn = new Set();
  const ends = new Map();
  const costs = new Map();
  const costFor = (id) => costs.get(id) ?? costs.set(id, paidCosts({ id })).get(id);
  // A menu had answered, and the number it rang after that did not: the record
  // has seconds on it, and none of them are of the call to that number.
  const talked = (r) => (r.disposition === 'ANSWERED' ? r.billsec : 0);
  const add = (r, at, leg) => {
    const key = `${r.tenant_id}|${r.uniqueid || `row${at}`}|${leg.direction}|${leg.to}`;
    const had = calls.get(key);
    const seconds = leg.direction === 'inbound' ? r.billsec : talked(r);
    const answered = seconds > 0 ? at + (r.duration - r.billsec) * 1000 : null;
    if (!had) {
      calls.set(key, { tenant_id: r.tenant_id, at, answered, call: callOf(r), seconds, ...leg });
      return calls.get(key);
    }
    had.at = Math.min(had.at, at);
    had.answered ??= answered;
    had.seconds += seconds;
    had.cents += leg.cents;
    if (leg.until) had.until = Math.max(had.until ?? 0, leg.until);
    return had;
  };
  const callOf = (r) => `${r.tenant_id}|${r.linkedid || r.uniqueid}`;
  const rows = db
    .prepare(
      `SELECT tenant_id, uniqueid, linkedid, calldate, src, dst, direction, channel, disposition, duration, billsec, cost_cents, sent_out, sent_out_cents
         FROM cdrs WHERE calldate >= ? AND calldate < ? ORDER BY id`,
    )
    .iterate(stamp(fromMs), stamp(toMs));
  for (const r of rows) {
    const at = Date.parse(`${r.calldate.replace(' ', 'T')}Z`);
    if (!Number.isFinite(at)) continue;
    const from = plain(r.src);
    const dialled = plain(r.dst);
    if (r.direction === 'internal' && EMERGENCY.has(dialled)) {
      // By the account's trunk or by the emergency one, so perhaps at Telnyx
      // where the account's other calls are not.
      add(r, at, { direction: 'outbound', from, to: dialled, cents: 0, rated: false, perhaps: true });
      continue;
    }
    if (elsewhere.has(r.tenant_id)) continue;
    const until = at + r.duration * 1000;
    if (r.billsec > 0) ends.set(callOf(r), Math.max(ends.get(callOf(r)) ?? 0, until));
    if (r.direction === 'inbound') cameIn.add(`${r.tenant_id}|${r.uniqueid}`);
    if (r.direction === 'inbound' && r.billsec > 0 && !r.sent_out && r.calldate < noted) {
      const key = `${r.tenant_id}|${r.uniqueid}`;
      const had = unsaid.get(key);
      if (had) had.until = Math.max(had.until, until);
      else unsaid.set(key, { tenant_id: r.tenant_id, from, at, until });
    }
    if (r.sent_out && r.direction !== 'outbound') {
      add(r, at, { direction: 'outbound', from, to: plain(r.sent_out), until, cents: r.sent_out_cents, rated: true, via: dialled });
    }
    // Inbound is always to a whole number: a short one is a call between
    // people that a menu passed on.
    if (!dialled || r.direction === 'internal' || (r.direction === 'inbound' && dialled.length < 7)) continue;
    const outbound = r.direction === 'outbound';
    const leg = add(r, at, {
      direction: r.direction,
      from,
      // 988 and 711 may be sent as another number (DIAL_988_AS).
      to: outbound && ['988', '711'].includes(dialled) ? plain(serviceDialTarget(dialled)) : dialled,
      cents: outbound ? costFor(r.tenant_id)(r.dst, talked(r), r.cost_cents, r.calldate) : 0,
      // The free ones have no rate that could be wrong.
      rated: outbound && countsAsOutside(r.dst),
    });
    if (outbound && r.uniqueid && r.channel.startsWith('PJSIP/trunk-') && ['', r.uniqueid].includes(r.linkedid)) {
      const key = `${r.tenant_id}|${r.uniqueid}`;
      const had = arrived.get(key);
      if (had) had.seconds += r.billsec;
      else arrived.set(key, { tenant_id: r.tenant_id, at, answered: at, call: callOf(r), direction: 'inbound', from, to: null, seconds: r.billsec, cents: 0, perhaps: true, onward: leg, first: r.linkedid === r.uniqueid });
    }
  }
  const all = [...calls.values(), ...[...arrived].filter(([key]) => !cameIn.has(key)).map(([, leg]) => leg)];
  for (const leg of all) leg.most = Math.max(leg.seconds, leg.answered ? ((ends.get(leg.call) ?? 0) - leg.answered) / 1000 : 0);
  return { ours: all, unsaid: [...unsaid.values()] };
}

/**
 * Of the outgoing calls only Telnyx has, those that may be one of the `unsaid`
 * callers sent on outside: made while the caller was there, from the account
 * they rang or with their own number shown. One caller is one such call.
 */
function perhapsSentOn(theirsOnly, unsaid, owner) {
  const found = new Set();
  const taken = new Set();
  const calls = theirsOnly.filter((y) => y.direction === 'outbound').sort((a, b) => a.at - b.at);
  for (const y of calls) {
    const [x] = unsaid
      .filter((c) => !taken.has(c) && y.at >= c.at - APART_S * 1000 && y.ended <= c.until + APART_S * 1000
        && y.from && (c.from === y.from || owner.get(y.from) === c.tenant_id))
      .sort((a, b) => (b.from === y.from) - (a.from === y.from) || a.until - b.until);
    if (!x) continue;
    taken.add(x);
    found.add(y);
  }
  return found;
}

/**
 * Pairs the two lists up.
 *
 * On the number that was called and the direction, which both sides always
 * have, and the nearest start. The caller's number only breaks a tie: a
 * withheld one, or a caller ID the carrier rewrote, must not turn one call
 * into two missing ones.
 *
 * A caller who was sent on outside is matched on when it ended, because our
 * record began when they rang in. One whose record does not say which number
 * they rang is matched last, on the account (`owner`) and the caller. The
 * record may have the account's own number in the caller's place, written there
 * on the way out; that is enough only where the call is known to have begun
 * with them (`first`), and not with somebody here who rang out.
 */
export function pairUp(ours, theirs, owner = new Map()) {
  const byKey = new Map();
  const keyOf = (c) => `${c.direction}|${c.to}`;
  for (const [side, list] of [['a', ours], ['b', theirs]]) {
    for (const c of list) {
      const k = keyOf(c);
      if (!byKey.has(k)) byKey.set(k, { a: [], b: [] });
      byKey.get(k)[side].push(c);
    }
  }
  const pairs = [];
  const paired = new Set();
  for (const { a, b } of byKey.values()) {
    if (!a.length || !b.length) continue;
    a.sort((x, y) => x.at - y.at);
    b.sort((x, y) => x.at - y.at);
    const near = [];
    let start = 0;
    for (const x of a) {
      while (start < b.length && b[start].at < x.at - APART_S * 1000) start += 1;
      for (let i = start; i < b.length && b[i].at <= (x.until ?? x.at) + APART_S * 1000; i += 1) {
        const y = b[i];
        near.push({
          x, y,
          score: Math.abs(x.until ? x.until - y.ended : x.at - y.at) / 1000
            + (x.from && y.from && x.from !== y.from ? 30 : 0)
            // A call that connected goes with one that connected.
            + ((x.seconds > 0) !== (y.seconds > 0) ? 60 : x.until ? 0 : Math.min(30, Math.abs(x.seconds - y.seconds))),
        });
      }
    }
    near.sort((p, q) => p.score - q.score);
    for (const { x, y } of near) {
      if (paired.has(x) || paired.has(y)) continue;
      paired.add(x);
      paired.add(y);
      pairs.push([x, y]);
    }
  }
  const left = new Map();
  for (const y of theirs) {
    if (y.direction !== 'inbound' || paired.has(y) || !owner.get(y.to)) continue;
    if (!left.has(owner.get(y.to))) left.set(owner.get(y.to), []);
    left.get(owner.get(y.to)).push(y);
  }
  for (const x of ours.filter((c) => c.onward)) {
    const rewritten = x.first && owner.get(x.from) === x.tenant_id;
    const [y] = (left.get(x.tenant_id) ?? [])
      .filter((c) => !paired.has(c) && Math.abs(c.at - x.at) <= APART_S * 1000 && (rewritten || !x.from || !c.from || x.from === c.from))
      .sort((p, q) => Math.abs(p.at - x.at) - Math.abs(q.at - x.at));
    if (!y) continue;
    paired.add(x);
    paired.add(y);
    x.onward.via = y.to;
    pairs.push([x, y]);
  }
  return { pairs, oursOnly: ours.filter((c) => !paired.has(c)), theirsOnly: theirs.filter((c) => !paired.has(c)) };
}

// -------------------------------------------------------- the comparison ----

const blank = () => ({ ours: { calls: 0, seconds: 0, cents: 0 }, carrier: { calls: 0, seconds: 0, billed: 0, cents: 0 } });
const addOurs = (t, c) => { t.ours.calls += 1; t.ours.seconds += c.seconds; t.ours.cents += c.cents; };
const addTheirs = (t, c) => {
  if (c.seconds > 0 || c.billed > 0) t.carrier.calls += 1;
  t.carrier.seconds += c.seconds; t.carrier.billed += c.billed; t.carrier.cents += c.cents;
};
const shown = (n) => (n && n.length > 7 ? `+${n}` : n || '');
const dollars = (cents) => `$${(cents / 100).toFixed(2)}`;
const mins = (s) => Math.round(s / 60).toLocaleString('en-US');
const count = (n, one, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/**
 * Puts the two sides together. Pure, but for reading which numbers are whose.
 * Exported for the tests; compareMonth() is what is run.
 */
export function buildReport({ month, from, to, ours, theirs, usage, elsewhere = [], notNumbers = 0, unread = 0, unsaid = [], noted = '' }) {
  const inside = (c) => c.at >= from && c.at < to;
  const owner = new Map(db.prepare('SELECT e164, tenant_id FROM dids').all().map((d) => [plain(d.e164), d.tenant_id]));
  const { pairs, oursOnly, theirsOnly } = pairUp(ours, theirs, owner);

  const total = blank();
  const days = new Map();
  const numbers = new Map();
  const into = (map, key) => { if (!map.has(key)) map.set(key, blank()); return map.get(key); };
  // Which of our numbers a call belongs to: the one called on the way in, the
  // one shown on the way out. An extension there is a call whose caller ID was
  // never written down, not a number of ours.
  const ourNumber = (c) => (c.direction === 'inbound' ? c.to : String(c.from ?? '').replace(/\D/g, '').length >= 7 ? c.from : null);
  const file = (c, number, add) => {
    if (!inside(c)) return;
    add(total, c);
    add(into(days, isoDay(c.at)), c);
    add(into(numbers, number || ''), c);
  };

  const lengths = [];
  let outOurs = 0;
  let outTheirs = 0;
  for (const [x, y] of pairs) {
    // The pair is one call: both halves are filed where Telnyx's is, so a
    // call at midnight is not a day short on one side and over on the other.
    // A caller sent on may be shown with the number they rang from.
    const number = [ourNumber(y), ourNumber(x), x.via].find((n) => owner.has(n)) || ourNumber(y) || ourNumber(x);
    // Of a caller sent on, our record has the wait before it in it as well.
    if (x.seconds > 0) file({ ...x, at: y.at, seconds: x.until ? Math.min(x.seconds, y.seconds) : x.seconds }, number, addOurs);
    file(y, number, addTheirs);
    if (!inside(y)) continue;
    if (y.seconds - (x.most ?? x.seconds) > LENGTH_S || (!x.until && x.seconds - y.seconds > LENGTH_S)) lengths.push({ x, y });
    // The rates are held against each other over the same seconds. A call that
    // was sent on or passed on is timed differently on the two sides.
    const sameSeconds = !(x.until || x.most > x.seconds) || Math.abs(x.seconds - y.seconds) <= 5;
    if (y.direction === 'outbound' && y.billed > 0 && x.seconds > 0 && x.rated && sameSeconds) { outOurs += x.cents; outTheirs += y.cents; }
  }
  const missed = [];
  const sentOn = perhapsSentOn(theirsOnly.filter((y) => y.billed > 0 || y.cents > 0), unsaid, owner);
  const maybe = [];
  // The platform's own test calls, out by the carrier and back in, are on no
  // account's history on purpose (services/test-calls.js). Between two numbers
  // of one account, to the one that is tested, and over in seconds.
  const tested = new Set(numbersTested().map((d) => plain(d.e164)));
  const isTest = (y) => tested.has(y.to) && y.seconds <= OUTSIDE_SECONDS && owner.has(y.from) && owner.get(y.from) === owner.get(y.to);
  const tests = [];
  const strangers = new Map();
  for (const y of theirsOnly) {
    file(y, ourNumber(y), addTheirs);
    // Rang and was not answered: costs nothing, and each side writes those
    // down in its own way.
    if (!inside(y) || (y.billed <= 0 && y.cents <= 0)) continue;
    // Nor does a toll-free number or a public service, and a caller sent on to
    // one by a menu has no number for it on the record.
    if (y.cents <= 0 && y.direction === 'outbound' && !countsAsOutside(`+${y.to}`)) continue;
    if (isTest(y)) {
      tests.push(y);
      continue;
    }
    if (sentOn.has(y)) {
      maybe.push(y);
      continue;
    }
    const tenant = owner.get(ourNumber(y));
    if (!owner.has(ourNumber(y))) strangers.set(ourNumber(y) || '', (strangers.get(ourNumber(y) || '') ?? 0) + 1);
    missed.push({ y, tenant_id: tenant ?? null });
  }
  const unseen = oursOnly.filter((x) => x.seconds > 0 && !x.perhaps && inside(x));
  for (const x of unseen) file(x, ourNumber(x), addOurs);

  const findings = [];
  const known = missed.filter((m) => owner.has(ourNumber(m.y)));
  const cost = (list) => list.reduce((n, m) => n + m.y.cents, 0);
  const secs = (list) => list.reduce((n, m) => n + m.y.billed, 0);
  if (known.length) {
    findings.push({
      key: 'carrier_only',
      text: `Telnyx charged for ${count(known.length, 'call')} (${mins(secs(known))} minutes, ${dollars(cost(known))}) that ${known.length === 1 ? 'is' : 'are'} in no customer’s call history, so ${known.length === 1 ? 'it was' : 'they were'} not billed.`,
    });
  }
  const foreign = missed.filter((m) => !owner.has(ourNumber(m.y)));
  if (foreign.length) {
    findings.push({
      key: 'strangers',
      text: `Telnyx charged for ${count(foreign.length, 'call')} (${dollars(cost(foreign))}) on ${count(strangers.size, 'number')} not on this system. Either the number is missing from Phone numbers, or something else uses this Telnyx account.`,
    });
  }
  if (unseen.length) {
    findings.push({
      key: 'ours_only',
      text: `${count(unseen.length, 'answered call')} in customers’ call history ${unseen.length === 1 ? 'is' : 'are'} not in Telnyx’s records (${mins(unseen.reduce((n, x) => n + x.seconds, 0))} minutes).`,
    });
  }
  if (lengths.length) {
    findings.push({ key: 'length', text: `${count(lengths.length, 'call')} ${lengths.length === 1 ? 'differs' : 'differ'} by more than a minute between the two records.` });
  }
  if (Math.abs(outTheirs - outOurs) > Math.max(100, outTheirs * 0.05)) {
    findings.push({
      key: 'rates',
      text: `Outgoing calls cost ${dollars(outTheirs)} at Telnyx; the wholesale rates here put the same calls at ${dollars(outOurs)}. ${outTheirs > outOurs ? 'The rates on the Wholesale rates page are too low.' : 'The rates on the Wholesale rates page are higher than what is charged.'}`,
    });
  }
  if (!usage.error && usage.cents !== null && usage.cents !== undefined && Math.abs(usage.cents - total.carrier.cents) > Math.max(100, usage.cents * 0.01)) {
    findings.push({
      key: 'usage',
      text: `Telnyx’s own total for the month is ${dollars(usage.cents)}, and the calls it listed add up to ${dollars(total.carrier.cents)}. Ask Telnyx which is right.`,
    });
  }

  const listed = [
    ...missed.map(({ y, tenant_id }) => ({ kind: 'carrier_only', tenant_id, y })),
    ...unseen.map((x) => ({ kind: 'ours_only', tenant_id: x.tenant_id, x })),
    ...lengths.map(({ x, y }) => ({ kind: 'length', tenant_id: x.tenant_id, x, y })),
  ].map(({ kind, tenant_id, x, y }) => ({
    kind,
    tenant_id,
    direction: (y ?? x).direction,
    call_at: stamp((y ?? x).at),
    from_number: shown(y?.from ?? x?.from),
    to_number: shown((y ?? x).to),
    our_seconds: x ? x.seconds : null,
    carrier_seconds: y ? y.seconds : null,
    billed_seconds: y ? y.billed : null,
    cost_cents: y ? y.cents : null,
  }));

  const row = (t) => ({ ...t, ours: { ...t.ours }, carrier: { ...t.carrier } });
  const names = new Map(db.prepare('SELECT id, name FROM tenants').all().map((t) => [t.id, t.name]));
  return {
    report: {
      month,
      // The end of what was compared: short of the month's own while it runs.
      through: isoDay(to - 1),
      totals: row(total),
      usage,
      outgoing_at_our_rates_cents: outOurs,
      outgoing_at_carrier_cents: outTheirs,
      findings,
      counts: { matched: pairs.filter(([, y]) => inside(y)).length, carrier_only: missed.length, ours_only: unseen.length, length: lengths.length },
      days: [...days].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, t]) => ({ day, ...row(t) })),
      numbers: [...numbers]
        .map(([n, t]) => ({ number: shown(n), account: names.get(owner.get(n)) ?? '', known: owner.has(n), ...row(t) }))
        .sort((a, b) => b.carrier.cents - a.carrier.cents || b.ours.calls - a.ours.calls),
      notes: [
        ...(maybe.length ? [`${count(maybe.length, 'call')} Telnyx charged for (${dollars(maybe.reduce((n, y) => n + y.cents, 0))}) may be ${maybe.length === 1 ? 'a caller' : 'callers'} sent on to an outside number by a menu, a queue or a group. That was not written on the record before ${noted.slice(0, 10)}, so ${maybe.length === 1 ? 'it is' : 'they are'} not counted as unbilled.`] : []),
        ...(tests.length ? [`${count(tests.length, 'record')} (${dollars(tests.reduce((n, y) => n + y.cents, 0))}) ${tests.length === 1 ? 'is' : 'are'} of the platform’s own test calls, which go on nobody’s call history.`] : []),
        ...(elsewhere.length ? [`Left out, because their own trunk is not with Telnyx: ${elsewhere.join(', ')}.`] : []),
        ...(notNumbers ? [`${count(notNumbers, 'Telnyx record')} for something other than a phone number, such as a receptionist’s address, ${notNumbers === 1 ? 'was' : 'were'} not compared.`] : []),
        ...(unread ? [`${count(unread, 'Telnyx record')} had no time or direction and ${unread === 1 ? 'was' : 'were'} not compared.`] : []),
        ...(usage.error ? [usage.error] : []),
      ],
    },
    listed,
  };
}

/** The work of one run. `say` is told how far it has got. */
export async function compareMonth(month, { now = new Date(), say = () => {} } = {}) {
  const { from, to: end } = monthBounds(month);
  // This month so far: up to the start of today, a day both sides have whole.
  const to = Math.min(end, Date.parse(`${isoDay(now.getTime())}T00:00:00Z`));
  if (to <= from) throw new Error('That month has no whole day to compare yet.');

  const away = db.prepare('SELECT id, name FROM tenants ORDER BY name').all()
    .filter((t) => { const trunk = outboundTrunkFor(t.id); return trunk && !isTelnyx(trunk); });
  const elsewhere = new Set(away.map((t) => t.id));

  // A day either side as well: a call at midnight can be in one month here
  // and in the other there.
  const theirs = [];
  let rows = 0;
  let unread = 0;
  let notNumbers = 0;
  let numbered = 0;
  for (let d = from - DAY_MS; d <= to; d += DAY_MS) {
    say(`Reading ${isoDay(d)}`);
    for (const r of await recordsOf(isoDay(d))) {
      rows += 1;
      const c = carrierCall(r);
      if (!c) unread += 1;
      else if (!c.to) notNumbers += 1;
      else { theirs.push(c); numbered += 1; }
    }
  }
  if (rows && !numbered) {
    throw new Error('Telnyx’s call records do not have the fields this reads (started_at, direction, cli, cld), so nothing was compared.');
  }
  say('Reading Telnyx’s totals');
  const usage = await usageTotals(from, to);
  say('Comparing');
  // The same update brought the number a caller was sent on to and the pricing
  // this is the first moment of, which is the one that was written down.
  const noted = pricedAsRungFrom();
  const { ours, unsaid } = ourCalls(from - DAY_MS, to + DAY_MS, elsewhere, noted);
  return buildReport({ month, from, to, ours, theirs, usage, elsewhere: away.map((t) => t.name), notNumbers, unread, unsaid, noted });
}

// ---------------------------------------------------------------- runs ----

/** Runs a restart cut off are finished here, as failed. */
function buryDead() {
  db.prepare(
    `UPDATE carrier_comparisons SET status = 'failed', finished_at = datetime('now'), error = 'The server restarted while this was running.'
      WHERE status = 'running' AND progress_at < datetime('now', ?)`,
  ).run(`-${DEAD_MINUTES} minutes`);
}

/** Writes down that a run is starting. Null when one is already going, here or on another node. */
const claim = db.transaction((month, automatic, by) => {
  buryDead();
  if (db.prepare("SELECT 1 FROM carrier_comparisons WHERE status = 'running'").get()) return null;
  return Number(
    db.prepare('INSERT INTO carrier_comparisons (month, automatic, started_by) VALUES (?,?,?)').run(month, automatic ? 1 : 0, by).lastInsertRowid,
  );
});

/**
 * Starts a comparison and answers at once with its id and a promise of its
 * end. A busy month is thousands of requests and takes minutes.
 */
export function startComparison(month, { automatic = false, by = '', now = new Date() } = {}) {
  const id = claim.immediate(month, automatic, by);
  if (!id) return { id: null };
  const done = (async () => {
    try {
      const { report, listed } = await compareMonth(month, {
        now,
        say: (text) => db.prepare("UPDATE carrier_comparisons SET progress = ?, progress_at = datetime('now') WHERE id = ?").run(text, id),
      });
      db.transaction(() => {
        const add = db.prepare(
          `INSERT INTO carrier_comparison_calls
             (comparison_id, tenant_id, kind, direction, call_at, from_number, to_number, our_seconds, carrier_seconds, billed_seconds, cost_cents)
           VALUES (@id, @tenant_id, @kind, @direction, @call_at, @from_number, @to_number, @our_seconds, @carrier_seconds, @billed_seconds, @cost_cents)`,
        );
        const kept = {};
        for (const c of listed) {
          kept[c.kind] = (kept[c.kind] ?? 0) + 1;
          if (kept[c.kind] <= KEEP) add.run({ ...c, id });
        }
        db.prepare("UPDATE carrier_comparisons SET status = 'done', finished_at = datetime('now'), progress = '', findings = ?, report = ? WHERE id = ?")
          .run(report.findings.length, JSON.stringify(report), id);
        // The latest answer about a month is the one kept.
        db.prepare("DELETE FROM carrier_comparisons WHERE month = ? AND id < ? AND status != 'running'").run(month, id);
      })();
      return { id, status: 'done', findings: report.findings };
    } catch (err) {
      const why = String(err?.message ?? err).slice(0, 500);
      try {
        db.prepare("UPDATE carrier_comparisons SET status = 'failed', finished_at = datetime('now'), progress = '', error = ? WHERE id = ?").run(why, id);
      } catch {
        // The database closing under a run: the next start buries it.
      }
      return { id, status: 'failed', error: why };
    }
  })();
  return { id, done };
}

/** Emails the platform about one run, once. Never throws. */
async function tell(row) {
  const to = platformAlertEmail();
  if (!to || !mailer().configured) return { error: 'no alert address or no mail transport, so nobody was emailed about the call comparison' };
  const base = String(process.env.PUBLIC_BASE_URL ?? '').replace(/\/+$/, '');
  try {
    await mailer().send({
      to,
      ...carrierComparisonEmail({
        month: row.month,
        findings: row.status === 'done' ? JSON.parse(row.report).findings.map((f) => f.text) : [],
        error: row.status === 'failed' ? row.error : '',
        link: base ? `${base}/carrier-check` : '',
      }),
    });
    db.prepare("UPDATE carrier_comparisons SET told_to = ?, told_at = datetime('now') WHERE id = ?").run(to, row.id);
    return { to };
  } catch (err) {
    return { error: `the call comparison email was not sent, and is tried again: ${err.message}` };
  }
}

/**
 * The hourly look: from the 3rd, last month is compared once, and the
 * platform is emailed if anything was found.
 *
 * The 3rd rather than the 1st so that Telnyx has finished pricing the last
 * calls. Not after the 10th: a server first updated late in a month would
 * otherwise start by itself on records nobody asked about. A run that fails
 * is tried again half a day later, three times, and then somebody is told.
 */
export async function runMonthlyComparison({ now = new Date() } = {}) {
  const day = now.getUTCDate();
  if (platformSetting('carrier_comparison') === '0' || day < AUTO_FROM || day > AUTO_TO || !comparisonReady().ok) return { ran: null };
  buryDead();
  const month = monthBefore(now);
  const runs = db.prepare('SELECT * FROM carrier_comparisons WHERE month = ? ORDER BY id DESC').all(month);
  const last = runs[0];
  if (last?.status === 'running') return { ran: null };
  let ran = null;
  if (last?.status !== 'done') {
    const failures = runs.filter((r) => r.status === 'failed' && r.automatic);
    const recent = failures[0] && Date.parse(`${failures[0].started_at.replace(' ', 'T')}Z`) > now.getTime() - 12 * 3_600_000;
    if (failures.length < AUTO_TRIES && !recent) {
      const run = startComparison(month, { automatic: true, by: 'system', now });
      ran = run.id ? await run.done : null;
    }
  }
  const row = db.prepare('SELECT * FROM carrier_comparisons WHERE month = ? ORDER BY id DESC LIMIT 1').get(month);
  if (!row?.automatic || row.told_at) return { ran };
  const worth = row.status === 'done'
    ? row.findings > 0
    : row.status === 'failed'
      && db.prepare("SELECT COUNT(*) AS n FROM carrier_comparisons WHERE month = ? AND status = 'failed' AND automatic = 1").get(month).n >= AUTO_TRIES;
  return { ran, told: worth ? await tell(row) : null };
}

// ------------------------------------------------------------- reading ----

export function listComparisons() {
  buryDead();
  return db
    .prepare(
      `SELECT id, month, status, automatic, started_by, started_at, progress, finished_at, error, findings, told_to, told_at
         FROM carrier_comparisons ORDER BY month DESC, id DESC LIMIT 60`,
    )
    .all();
}

const CALLS = `SELECT c.*, t.name AS account FROM carrier_comparison_calls c LEFT JOIN tenants t ON t.id = c.tenant_id
                WHERE c.comparison_id = ?`;

export function readComparison(id) {
  const row = db.prepare('SELECT * FROM carrier_comparisons WHERE id = ?').get(Number(id));
  if (!row) return null;
  return { ...row, report: row.status === 'done' ? JSON.parse(row.report) : null, calls: db.prepare(`${CALLS} ORDER BY c.call_at DESC, c.id LIMIT 1000`).all(row.id) };
}

const KINDS = {
  carrier_only: 'Telnyx has it, we do not',
  ours_only: 'We have it, Telnyx does not',
  length: 'Lengths differ by more than a minute',
};

export function comparisonCsv(id) {
  const rows = db.prepare(`${CALLS} ORDER BY c.kind, c.call_at, c.id`).all(Number(id));
  return [
    csvRow(['Difference', 'Account', 'Direction', 'Started (UTC)', 'From', 'To', 'Our seconds', 'Telnyx seconds', 'Billed seconds', 'Telnyx cost (USD)']),
    ...rows.map((r) => csvRow([
      KINDS[r.kind], r.account ?? '', r.direction, r.call_at, r.from_number, r.to_number,
      r.our_seconds ?? '', r.carrier_seconds ?? '', r.billed_seconds ?? '', r.cost_cents === null ? '' : (r.cost_cents / 100).toFixed(4),
    ])),
  ].join('\r\n') + '\r\n';
}
