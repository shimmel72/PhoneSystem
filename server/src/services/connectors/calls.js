import { db } from '../../db/index.js';
import { platformSetting, setPlatformSetting } from '../../lib/platform-settings.js';
import { AI_ENDPOINT } from '../ai-receptionist.js';
import { callWatch, isPublic } from '../call-watch.js';
import { isEmergencyNumber, mayBeDispatcher } from '../protected-calls.js';

/**
 * Many call records, one call.
 *
 * The switch writes a record for every phone it rings and one more for the call
 * as a whole: a group of four phones is five of them, and the last says
 * ANSWERED whether anybody answered or not, because the switch itself did.
 * This gathers the records that belong together and says what became of the
 * call, once, after it is over.
 *
 * It reads what has been written and is never asked by the switch, so nothing
 * here can hold up a call or its record.
 */

const CURSOR = 'connector_cursor_cdrs';
const BATCH = 1000;
/** After the last record of a call, for the ones still on their way. */
const SETTLE_MS = 30_000;
/** A voicemail is found by reading the switch's folder, once in so many seconds. */
const voicemailMs = () => SETTLE_MS + Math.min(600, Number(process.env.VOICEMAIL_SWEEP_SECONDS) || 60) * 1000;
/** Longer than any call lasts that is still worth waiting for. */
const LONGEST_MS = 12 * 3_600_000;
const DAY_MS = 24 * 3_600_000;
/** What was pending when this process began waits this long for the switch to say what is up. */
const FIRST_WORD_MS = 10 * 60_000;
const BEGAN = Date.now();

const utc = (value) => Date.parse(`${String(value).replace(' ', 'T')}Z`);
const lastTen = (number) => String(number ?? '').replace(/\D/g, '').slice(-10);

/** Starts at "now" the first time, so that nobody is told of calls from before. */
export function startCalls() {
  if (platformSetting(CURSOR) === '') skipCalls();
}

/** To the end of the records: nobody is asking. */
export function skipCalls() {
  const end = String(db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM cdrs').get().m);
  if (platformSetting(CURSOR) !== end) setPlatformSetting(CURSOR, end, 'webhooks');
  if (db.prepare('SELECT 1 FROM connector_calls WHERE done = 0 LIMIT 1').get()) db.prepare('DELETE FROM connector_calls WHERE done = 0').run();
}

/** Notes which calls the new records belong to, for the accounts that ask. */
function gather(tenantIds, now) {
  const wanted = new Set(tenantIds);
  // Off since: what was waiting is not told to whoever asks next.
  for (const { tenant_id: t } of db.prepare('SELECT DISTINCT tenant_id FROM connector_calls WHERE done = 0').all()) {
    if (!wanted.has(t)) db.prepare('DELETE FROM connector_calls WHERE done = 0 AND tenant_id = ?').run(t);
  }
  const note = db.prepare(
    `INSERT INTO connector_calls (tenant_id, call_key, first_id, last_row_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (tenant_id, call_key) DO UPDATE SET last_row_at = excluded.last_row_at`,
  );
  for (;;) {
    const rows = db.prepare('SELECT id, tenant_id, linkedid, uniqueid FROM cdrs WHERE id > ? ORDER BY id LIMIT ?').all(Number(platformSetting(CURSOR)) || 0, BATCH);
    if (!rows.length) return;
    db.transaction(() => {
      for (const r of rows) {
        const key = r.linkedid || r.uniqueid;
        if (key && wanted.has(r.tenant_id)) note.run(r.tenant_id, key, r.id, now);
      }
      setPlatformSetting(CURSOR, String(rows.at(-1).id), 'webhooks');
    })();
    if (rows.length < BATCH) return;
  }
}

const rowsOf = (c) =>
  db
    .prepare(
      `SELECT * FROM cdrs WHERE id >= ? AND +tenant_id = ? AND (linkedid = ? OR (linkedid = '' AND uniqueid = ?)) ORDER BY calldate, id`,
    )
    .all(c.first_id, c.tenant_id, c.call_key, c.call_key);

/**
 * The phone, or the outside number, this record says was reached. A record's
 * key ends with it (AmiDriver.#storeCdr); one with none is the menu, the
 * voicemail or the switch, and the AI receptionist is a robot. The simulated
 * switch writes no key.
 */
function reached(r) {
  if (!r.cdr_key) return r.billsec > 0 && (r.direction === 'outbound' || Boolean(r.line_extension));
  const phone = r.cdr_key.split('|')[3] ?? '';
  return Boolean(phone) && !phone.startsWith(`PJSIP/${AI_ENDPOINT}-`);
}

/**
 * Whether the record of the call as a whole is there, which the switch writes
 * when the caller has gone. The records of phones that stopped ringing come
 * before that: with nothing else, somebody may be talking.
 */
const isClosed = (key, rows) => rows.some((r) => r.uniqueid === key && !(r.cdr_key.split('|')[3] ?? ''));

/** Seconds during which somebody was talking: a call passed on is two talks, a call through a mobile is one written down twice. */
function talkSeconds(rows) {
  let total = 0;
  let upTo = 0;
  for (const [from, to] of rows
    .map((r) => [utc(r.calldate) / 1000 + r.duration - r.billsec, utc(r.calldate) / 1000 + r.duration])
    .sort((a, b) => a[0] - b[0])) {
    total += Math.max(0, to - Math.max(from, upTo));
    upTo = Math.max(upTo, to);
  }
  return Math.round(total);
}

/** A caller who sent no number is `Unknown` beside a message, and nothing or a word in a call record. */
const hidden = (number) => !/\d{3}/.test(String(number ?? ''));
const sameCaller = (a, b) => (hidden(a) || hidden(b) ? hidden(a) && hidden(b) : lastTen(a).length === 10 ? lastTen(a) === lastTen(b) : a === b);

/**
 * The name the telephone network sent with a caller, or ''. From the caller's
 * own records only: a call has others, of the colleague who picked a ring
 * group's call up and of the account's own number where it was sent on to a
 * mobile, and those carry their names.
 */
export function nameSent(tenantId, { call_id: key, from }) {
  return db
    .prepare("SELECT src, clid FROM cdrs WHERE tenant_id = ? AND (linkedid = ? OR uniqueid = ?) AND direction = 'inbound' ORDER BY id")
    .all(tenantId, key, key)
    .filter((r) => sameCaller(r.src, from))
    .map((r) => /^"([^"]*)"/.exec(String(r.clid ?? '').trim())?.[1])
    .find(Boolean) ?? '';
}

/** The message left on this call: from that number, while it lasted or the moment after. */
const messageLeft = (tenantId, from, started, ended) =>
  db
    .prepare(
      `SELECT caller_id_num FROM voicemail_messages
        WHERE tenant_id = ? AND forwarded_by = '' AND unixepoch(received_at) BETWEEN ? AND ?`,
    )
    .all(tenantId, Math.floor(started / 1000) - 5, Math.ceil(ended / 1000) + 5)
    .some((m) => sameCaller(from, m.caller_id_num));

/**
 * The calls a message may have been left on: from that caller, and up at the
 * time. What the switch writes beside a message does not say which number was
 * rung; the records of the call do. There are two where one caller had two
 * calls up at once, and none where the records are not in.
 */
export function callsOfMessage(m) {
  const around = "tenant_id = @tenant AND calldate BETWEEN datetime(@at, '-12 hours') AND datetime(@at, '+5 seconds')";
  const asked = { tenant: m.tenant_id, at: m.received_at };
  // Read once for all of the calls: a busy account has many up at a time.
  const records = db
    .prepare(
      `SELECT *, COALESCE(NULLIF(linkedid, ''), uniqueid) AS key FROM cdrs
        WHERE ${around} AND COALESCE(NULLIF(linkedid, ''), uniqueid) IN (
          SELECT COALESCE(NULLIF(linkedid, ''), uniqueid) FROM cdrs
           WHERE ${around} AND unixepoch(calldate) + duration >= unixepoch(@at) - 5)
        ORDER BY calldate, id`,
    )
    .all(asked);
  const calls = new Map();
  for (const { key, ...r } of records) {
    if (!calls.has(key)) calls.set(key, []);
    calls.get(key).push(r);
  }
  return [...calls]
    .map(([key, rows]) => asItBegan(key, rows))
    .filter((call) => call?.real.some((r) => sameCaller(r.src, m.caller_id_num)));
}

/** 911, 933, 988 or 711, from this side or that, or a dispatcher who may be ringing back. */
export function neverTold({ tenantId, from, to, uniqueids = [], inbound, began, lines = [] }) {
  if ([from, to].some((n) => isPublic(n)) || (!inbound && isEmergencyNumber(to))) return true;
  for (const id of uniqueids) {
    if (id && db.prepare('SELECT 1 FROM emergency_calls WHERE tenant_id = ? AND uniqueid = ?').get(tenantId, id)) return true;
  }
  return Boolean(inbound) && mayBeDispatcher({ tenantId, began, number: to, lines });
}

/** Who rang whom, when and which lines, from all the records of a call. */
function asItBegan(key, rows) {
  // A phone rung by the portal that nobody picked up leaves a record to 's'.
  const real = rows.filter((r) => r.dst !== 's');
  if (!real.length) return null;
  // The call as it began. A leg that was joined to it later has a number of its own.
  const call = real.find((r) => r.uniqueid === key && r.dst) ?? real.find((r) => r.dst) ?? real[0];
  return {
    real,
    call,
    uniqueids: [...new Set(real.map((r) => r.uniqueid).filter(Boolean))],
    lines: [...new Set(real.map((r) => r.line_extension).filter(Boolean))],
    inbound: call.direction === 'inbound',
    started: Math.min(...real.map((r) => utc(r.calldate))),
  };
}

/**
 * What became of a call, from all of its records; null where it is not one to
 * tell anybody of: between colleagues, a click to call that was not picked up,
 * a fax, or a call to or from 911 and the others.
 */
export function oneCall(tenantId, key, rows) {
  const began = asItBegan(key, rows);
  if (!began) return null;
  const { real, call, uniqueids, lines, inbound, started } = began;
  const ended = Math.max(...real.map((r) => utc(r.calldate) + r.duration * 1000));
  if (real.some((r) => neverTold({ tenantId, from: r.src, to: r.dst, inbound: false }))
      || neverTold({ tenantId, from: call.src, to: call.dst, uniqueids, inbound, began: started, lines })) return null;
  if (!inbound && call.direction !== 'outbound') return null;
  if (inbound && db.prepare("SELECT 1 FROM dids WHERE tenant_id = ? AND e164 = ? AND destination_type = 'fax'").get(tenantId, call.dst)) return null;

  const talks = real.filter((r) => r.disposition === 'ANSWERED' && reached(r));
  const longest = talks.filter((r) => r.line_extension).sort((a, b) => b.billsec - a.billsec)[0];
  const recording = db
    .prepare(
      `SELECT id FROM recordings WHERE tenant_id = ? AND status IN ('stored', 'archived') AND duration > 0
          AND uniqueid IN (${uniqueids.map(() => '?').join(',') || "''"}) ORDER BY duration DESC, id LIMIT 1`,
    )
    .get(tenantId, ...uniqueids);
  const result = talks.length ? 'answered' : !inbound ? 'not_answered' : messageLeft(tenantId, call.src, started, ended) ? 'voicemail' : 'missed';
  return {
    call_id: key,
    direction: call.direction,
    from: call.src,
    to: call.dst,
    result,
    // Of a call out, the line that made it; the other side answered.
    line: inbound ? '' : call.line_extension,
    answered_by: inbound ? longest?.line_extension ?? '' : '',
    started_at: new Date(started).toISOString(),
    talk_seconds: talkSeconds(talks),
    recording_id: recording?.id ?? null,
  };
}

/** Whether a call is over and all its records are in. */
function isOver(c, { watch, now }) {
  const quiet = now - c.last_row_at;
  if (quiet < SETTLE_MS) return false;
  if (quiet > DAY_MS) return true;
  if (watch.mayBeUp(c.call_key)) return false;
  // The switch has just come back, and the records of the time between are being read.
  if (watch.primedAt && now - watch.primedAt < SETTLE_MS) return false;
  // Begun before this process did, and the switch has not been asked yet.
  if (!watch.primedAt && c.last_row_at < BEGAN && now - BEGAN < FIRST_WORD_MS) return false;
  return true;
}

/**
 * Every call that has ended since it was last asked, once: fn(tenantId, call,
 * when its last record came). What fn writes and that the call was told are
 * one transaction.
 */
export function endedCalls(tenantIds, fn, { watch = callWatch, now = Date.now() } = {}) {
  startCalls();
  gather(tenantIds, now);
  const waiting = db.prepare('SELECT * FROM connector_calls WHERE done = 0 AND last_row_at <= ? ORDER BY id').all(now - SETTLE_MS);
  for (const c of waiting) {
    if (!isOver(c, { watch, now })) continue;
    const rows = rowsOf(c);
    const call = oneCall(c.tenant_id, c.call_key, rows);
    if (call?.result === 'missed') {
      // The message they are leaving may not have been read yet.
      if (now - c.last_row_at < voicemailMs()) continue;
      if (!isClosed(c.call_key, rows) && now - c.last_row_at < LONGEST_MS) continue;
    }
    db.transaction(() => {
      if (call) fn(c.tenant_id, call, c.last_row_at);
      db.prepare('UPDATE connector_calls SET done = 1 WHERE id = ?').run(c.id);
    })();
  }
  db.prepare('DELETE FROM connector_calls WHERE done = 1 AND last_row_at < ?').run(now - 2 * DAY_MS);
}
