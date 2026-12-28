import crypto from 'node:crypto';
import net from 'node:net';
import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { decrypt, encrypt } from '../lib/secrets.js';
import { platformSetting, setPlatformSetting } from '../lib/platform-settings.js';
import { privateAddress } from '../lib/public-address.js';
import { carriesPhi } from '../lib/phi.js';
import { isLeader, leaderOnly } from '../lib/cluster.js';
import { callWatch, isPublic } from './call-watch.js';
import { callsOfMessage, endedCalls, neverTold, skipCalls, startCalls } from './connectors/calls.js';
import { post, testing } from './connectors/http.js';
import { noticeTakers } from './connectors/notices.js';
import { everCalled911, justCalled911, mayBeDispatcher } from './protected-calls.js';

/**
 * Webhooks: the portal telling an account's own system that something
 * happened, by posting a small signed JSON message to an address it chose.
 *
 * Events are found by reading what has already been written -- the call
 * records and voicemail tables -- from a cursor, rather than by adding hooks
 * to the code that writes them. That keeps the call path and the switch's
 * configuration exactly as they were, and an account with no webhook costs
 * one indexed query per table per run.
 *
 * A phone that rings is the exception, because it is news for seconds: that
 * is heard from services/call-watch.js and sent at once, beside the queue.
 *
 * Each delivery is signed with the endpoint's own secret, retried with
 * growing gaps for about a day, and given up after that. An endpoint that
 * fails many times in a row is switched off and says why.
 *
 * The address must be public https. The check is made on the address
 * actually connected to (publicLookup), so a name that answers differently
 * the second time cannot turn it into an internal one, and no redirect is
 * followed.
 */

export const EVENTS = {
  'call.completed': 'A call ended (answered or not)',
  'voicemail.received': 'A new voicemail was left',
  'call.ended': 'A whole call ended (once per call)',
  'call.ringing': 'A line starts ringing',
  'call.answered': 'A line answers',
  'text.received': 'A text arrived',
  'text.sent': 'A text was sent',
  'fax.received': 'A fax arrived',
  'recording.ready': 'A recording is ready',
};
/** What the page says under each. */
export const EVENT_HINTS = {
  'call.completed': 'Several per call when a call rings more than one phone. For one per call choose A whole call ended.',
  'voicemail.received': 'About half a minute after the message was left.',
  'call.ended': 'For calls with somebody outside, about half a minute after it is over: answered, voicemail or missed, and by whom.',
  'call.ringing': 'At once, for every line that rings: a group of four is four of these.',
  'call.answered': 'At once, with the line that picked up.',
  'text.received': 'On your texting numbers. Without the words, unless an administrator of the account includes them.',
  'text.sent': 'On your texting numbers, from a person or an automatic reply.',
  'fax.received': 'Who sent it, to which number, and how many pages. Not the fax itself.',
  'recording.ready': 'With a link to it in the portal, which asks for a sign-in. Never the audio.',
};
/** The two there were at first, and what a new webhook is offered. */
export const DEFAULT_EVENTS = ['call.completed', 'voicemail.received'];
export const MAX_ENDPOINTS = 5;
const BACKOFF_MINUTES = [1, 5, 30, 120, 360, 720]; // then given up: about 20 hours in all
const DISABLE_AFTER = 50;
const BATCH = 200;

/** Whether an address can be used, as a sentence when it cannot. */
export function urlProblem(raw) {
  let u;
  try {
    u = new URL(String(raw ?? '').trim());
  } catch {
    return 'A full web address, starting https://';
  }
  if (u.protocol !== 'https:' && !(testing() && u.protocol === 'http:')) return 'The address must start https://';
  if (u.username || u.password) return 'Put no user name or password in the address';
  if (String(raw).length > 500) return 'That address is too long';
  // A dot on the end is the same name written in full: "localhost." is this
  // machine as much as "localhost" is.
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!testing() && (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal'))) {
    return 'The address must be on the public internet';
  }
  if (!testing() && net.isIP(host) && privateAddress(host)) return 'The address must be on the public internet';
  return '';
}

export const newSecret = () => `whsec_${crypto.randomBytes(24).toString('base64url')}`;

/** The signature header value for a body sent at `ts` (seconds). */
export function signature(secret, ts, body) {
  return `t=${ts},v1=${crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`;
}

export const shownEndpoint = (e) => ({
  id: e.id,
  url: e.url,
  events: String(e.events ?? '').split(',').filter(Boolean),
  include_words: Boolean(e.include_words),
  enabled: Boolean(e.enabled),
  failures: e.failures,
  disabled_reason: e.disabled_reason,
  created_by: e.created_by,
  created_at: e.created_at,
  updated_at: e.updated_at,
});

export const endpointsFor = (tenantId) =>
  db.prepare('SELECT * FROM webhook_endpoints WHERE tenant_id = ? ORDER BY id').all(tenantId).map(shownEndpoint);

export function endpointFor(tenantId, id) {
  const e = db.prepare('SELECT * FROM webhook_endpoints WHERE id = ? AND tenant_id = ?').get(Number(id), tenantId);
  if (!e) throw new HttpError(404, 'Webhook not found');
  return e;
}

export function createEndpoint({ tenantId, url, events, includeWords = false, by }) {
  const n = db.prepare('SELECT COUNT(*) AS n FROM webhook_endpoints WHERE tenant_id = ?').get(tenantId).n;
  if (n >= MAX_ENDPOINTS) throw new HttpError(409, `An account can have ${MAX_ENDPOINTS} webhooks.`);
  const secret = newSecret();
  const id = db
    .prepare('INSERT INTO webhook_endpoints (tenant_id, url, secret, events, include_words, created_by) VALUES (?, ?, ?, ?, ?, ?)')
    .run(tenantId, url, encrypt(secret), events.join(','), includeWords ? 1 : 0, by).lastInsertRowid;
  // Nothing that happened before the webhook existed is sent to it.
  ensureCursors();
  return { ...shownEndpoint(endpointFor(tenantId, id)), secret };
}

export function deliveriesFor(endpointId, limit = 50) {
  return db
    .prepare(
      `SELECT id, event, event_id, status, attempts, response_code, error, next_attempt_at, delivered_at, created_at
       FROM webhook_deliveries WHERE endpoint_id = ? ORDER BY id DESC LIMIT ?`,
    )
    .all(endpointId, limit);
}

// ----------------------------------------------------------- finding events ---

/**
 * Where each source is read from. `row` turns a stored row into what the
 * account is told: no recording, no transcript, no audio -- the account can
 * fetch those with the portal or an API key if it wants them. The words of a
 * text are there only for a webhook on which somebody ticked that.
 *
 * `ready` says that a row is as it will stay; the ones after it wait with it.
 * `more` adds to a row that is told what has to be looked up elsewhere.
 */
const SOURCES = [
  {
    event: 'call.completed',
    table: 'cdrs',
    cursor: 'webhook_cursor_cdrs',
    row: (r) => ({
      id: r.id,
      call_id: r.uniqueid,
      started_at: r.calldate,
      direction: r.direction,
      from: r.src,
      to: r.dst,
      caller_id: r.clid,
      result: r.disposition,
      duration_seconds: r.duration,
      talk_seconds: r.billsec,
    }),
  },
  {
    event: 'voicemail.received',
    table: 'voicemail_messages',
    cursor: 'webhook_cursor_voicemail',
    // A new message only: a message heard on a handset moves to Old and is
    // indexed again as a new row, and a mailbox indexed for the first time
    // finds every old message -- neither is "a voicemail was left".
    settle: "AND created_at <= datetime('now', '-30 seconds')",
    // The time is written with a T and a Z by whatever finds the message in the
    // switch's folder: every real one.
    send: (r) => r.folder === 'INBOX' && age(r.received_at) <= 6 * 3600_000 && !leftByEmergency(r) && !passedOnFromEmergency(r),
    more: whereLeft,
    row: (r) => ({
      id: r.id,
      mailbox_id: r.box_id,
      from: r.caller_id_num,
      from_name: r.caller_id_name,
      called_number: r.called_number,
      duration_seconds: r.duration,
      received_at: r.received_at,
    }),
  },
  {
    event: (r) => (r.direction === 'in' ? 'text.received' : 'text.sent'),
    events: ['text.received', 'text.sent'],
    table: 'sms_messages',
    cursor: 'webhook_cursor_texts',
    // One that is on its way to the carrier has not been sent yet.
    ready: (r) => r.purpose !== 'texting' || r.status !== 'queued' || age(r.created_at) > 2 * 60_000,
    // The other texts in the table are the portal's own: sign-in codes, notices.
    send: (r) => r.purpose === 'texting' && r.tenant_id !== null && !['queued', 'failed'].includes(r.status) && !isPublic(r.peer_number),
    row: (r, e) => ({
      id: r.id,
      number: r.direction === 'in' ? r.to_number : r.from_number,
      peer: r.peer_number || (r.direction === 'in' ? r.from_number : r.to_number),
      at: iso(r.sent_at || r.created_at),
      has_media: r.media_count > 0,
      ...(e.include_words ? { body: r.body } : {}),
    }),
    words: (e) => Boolean(e.include_words),
  },
  {
    event: 'fax.received',
    table: 'fax_messages',
    cursor: 'webhook_cursor_faxes',
    send: (r) => r.direction === 'inbound' && r.status === 'received' && age(r.created_at) < DAY_MS,
    row: (r) => ({ id: r.id, from: r.from_number, to: r.to_number, pages: r.pages, at: iso(r.created_at) }),
  },
  {
    event: 'recording.ready',
    table: 'recordings',
    cursor: 'webhook_cursor_recordings',
    // Each record of the call says again how long the recording is.
    settle: "AND created_at <= datetime('now', '-30 seconds')",
    // A call nobody took can leave a file with nothing in it.
    send: (r) => r.status === 'stored' && r.duration > 0 && age(r.started_at) < DAY_MS && !ofEmergency(r),
    row: (r) => ({
      id: r.id,
      call_id: callIdOf(r),
      duration_seconds: r.duration,
      at: iso(r.started_at),
      link: portalPage(`/recordings?id=${r.id}`),
    }),
  },
];

const DAY_MS = 24 * 3_600_000;
const utc = (value) => (/[TZ]/.test(String(value)) ? Date.parse(value) : Date.parse(`${String(value).replace(' ', 'T')}Z`));
const age = (value) => Date.now() - utc(value);
const iso = (value) => (Number.isFinite(utc(value)) ? new Date(utc(value)).toISOString() : '');
const portalPage = (page) => {
  const base = String(process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
  return base ? `${base}${page}` : '';
};
/** The call a recording is of, by the number `call.ended` gives it. */
const callIdOf = (r) => (r.cdr_id && db.prepare('SELECT linkedid FROM cdrs WHERE id = ?').get(r.cdr_id)?.linkedid) || r.uniqueid;
const ofEmergency = (r) =>
  neverTold({
    tenantId: r.tenant_id, from: r.src, to: r.dst, uniqueids: [r.uniqueid, callIdOf(r)],
    inbound: r.direction === 'inbound', began: utc(r.started_at), lines: [r.extension_number].filter(Boolean),
  });

/**
 * A dispatcher who rang back and reached a mailbox, or 988.
 *
 * The mailbox may be another line's or a group's, and the message does not say
 * which number was rung, so the records of the call are asked. Where they
 * cannot say, after somebody on the account has just called 911, it is not told.
 */
function leftByEmergency(m) {
  const line = db.prepare('SELECT e.number FROM voicemail_boxes b JOIN extensions e ON e.id = b.extension_id WHERE b.id = ? AND b.tenant_id = ?').get(m.box_id, m.tenant_id)?.number;
  const began = utc(m.received_at);
  if (neverTold({ tenantId: m.tenant_id, from: m.caller_id_num, to: m.called_number, inbound: true, began, lines: [line].filter(Boolean) })) return true;
  const calls = callsOfMessage(m);
  if (calls.some((c) => neverTold({ tenantId: m.tenant_id, from: c.call.src, to: c.call.dst, uniqueids: c.uniqueids, inbound: true, began: c.started, lines: c.lines })
      // A dispatcher's call may have been joined to one that was there before it.
      || c.real.some((r) => neverTold({ tenantId: m.tenant_id, from: r.src, to: r.dst, inbound: true, began: utc(r.calldate), lines: [r.line_extension].filter(Boolean) })))) return true;
  const sure = calls.length > 0 && String(m.caller_id_num).replace(/\D/g, '').length >= 10;
  return !sure && justCalled911(m.tenant_id, began);
}

/**
 * The same for a copy that a colleague passed on. It is dated when it was
 * passed on, which may be days after the call, so the message it was copied
 * from is judged. That one is gone where its mailbox was removed since; then
 * nobody can say, and an account that has called 911 is not told.
 */
function passedOnFromEmergency(m) {
  if (!m.forwarded_by) return false;
  const first = db
    .prepare("SELECT * FROM voicemail_messages WHERE tenant_id = ? AND sha256 = ? AND sha256 != '' AND caller_id_num = ? AND forwarded_by = ''")
    .all(m.tenant_id, m.sha256, m.caller_id_num);
  return first.length ? first.some(leftByEmergency) : everCalled911(m.tenant_id);
}

/** A message with the number they rang and the lines that rang first, which the switch does not write beside it. */
function whereLeft(m) {
  const calls = callsOfMessage(m).filter((c) => c.inbound);
  const [to, another] = new Set(calls.map((c) => c.call.dst));
  return { ...m, called_number: m.called_number || (another ? '' : to ?? ''), rang: [...new Set(calls.flatMap((c) => c.lines))] };
}

/** Starts each cursor at "now" the first time, so a new webhook gets no backlog. */
export function ensureCursors() {
  for (const s of SOURCES) {
    if (platformSetting(s.cursor) === '') {
      const max = db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM ${s.table}`).get().m;
      setPlatformSetting(s.cursor, String(max), 'webhooks');
    }
  }
  startCalls();
}

/** One message, as it is stored: whole and encrypted where it carries somebody's words. */
function messageFor(e, { event, eventId, data, sealed = false }) {
  const text = JSON.stringify({ id: eventId, event, created_at: new Date().toISOString(), account_id: e.tenant_id, data });
  return sealed ? encrypt(text) : text;
}

const wants = (e, event) => e.events.split(',').includes(event);

/**
 * Turns new rows into deliveries for the endpoints that asked for them, and
 * into notices for connected services (services/connectors/notices.js), which
 * are asked for here because an event can be read from a cursor only once.
 */
export function collect() {
  // An account that has since started carrying health information is sent
  // nothing: caller numbers and times are part of a patient's record.
  const endpoints = [
    ...db.prepare('SELECT * FROM webhook_endpoints WHERE enabled = 1').all().filter((e) => !carriesPhi(e.tenant_id)),
    ...noticeTakers(),
  ];
  ensureCursors();
  if (!endpoints.length) {
    // Keep the cursors at the end so switching one on later sends nothing old.
    for (const s of SOURCES) {
      const max = db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM ${s.table}`).get().m;
      if (String(max) !== platformSetting(s.cursor)) setPlatformSetting(s.cursor, String(max), 'webhooks');
    }
    skipCalls();
    return 0;
  }
  const insert = db.prepare(
    'INSERT INTO webhook_deliveries (endpoint_id, tenant_id, event, event_id, payload, sealed) VALUES (?, ?, ?, ?, ?, ?)',
  );
  let queued = 0;
  for (const s of SOURCES) {
    const wanting = endpoints.filter((e) => (s.events ?? [s.event]).some((event) => wants(e, event)));
    const from = Number(platformSetting(s.cursor)) || 0;
    // A voicemail is left for half a minute first (settle), so the caller
    // details the switch writes beside it are there before it is sent.
    const found = db
      .prepare(`SELECT * FROM ${s.table} WHERE id > ? ${s.settle ?? ''} ORDER BY id LIMIT ?`)
      .all(from, BATCH);
    const wait = s.ready ? found.findIndex((r) => !s.ready(r)) : -1;
    const rows = wait < 0 ? found : found.slice(0, wait);
    if (!rows.length) continue;
    db.transaction(() => {
      for (const stored of rows) {
        // Of an account that did not ask: nothing is looked up for it.
        const theirs = wanting.filter((e) => e.tenant_id === stored.tenant_id);
        if (!theirs.length || (s.send && !s.send(stored))) continue;
        const r = s.more ? s.more(stored) : stored;
        const event = typeof s.event === 'function' ? s.event(r) : s.event;
        const eventId = `evt_${event.split('.')[0]}_${r.id}`;
        for (const e of theirs.filter((x) => wants(x, event))) {
          if (e.take) {
            e.take(event, eventId, r);
            continue;
          }
          const sealed = Boolean(s.words?.(e));
          insert.run(e.id, e.tenant_id, event, eventId, messageFor(e, { event, eventId, data: s.row(r, e), sealed }), sealed ? 1 : 0);
          queued++;
        }
      }
      setPlatformSetting(s.cursor, String(rows.at(-1).id), 'webhooks');
    })();
  }
  const forCalls = endpoints.filter((e) => wants(e, 'call.ended'));
  if (!forCalls.length) skipCalls();
  else {
    endedCalls(forCalls.map((e) => e.tenant_id), (tenantId, call, lastRowAt) => {
      const eventId = `evt_ended_${call.call_id}`;
      for (const e of forCalls.filter((x) => x.tenant_id === tenantId && utc(x.created_at) <= lastRowAt)) {
        if (e.take) {
          e.take('call.ended', eventId, call);
          continue;
        }
        insert.run(e.id, tenantId, 'call.ended', eventId, messageFor(e, { event: 'call.ended', eventId, data: call }), 0);
        queued++;
      }
    });
  }
  return queued;
}

// ------------------------------------------------------------ as it rings ---

/** After this, that a phone is ringing is of no use to anybody. */
const LIVE_FOR_S = 30;
const LIVE_RETRY_S = 5;
/** To one receiver at a time, so that a busy morning does not flood it. */
const LIVE_AT_ONCE = 5;
const live = new Map(); // endpoint -> { sending, waiting: [delivery ids] }

/**
 * A line starts to ring, or is answered. Heard on the switch's own connection,
 * so nothing is looked up until that event has been dealt with.
 */
function lineSaid(told) {
  setImmediate(() => {
    try {
      tellLine(told);
    } catch (err) {
      console.error(`[webhooks] a ringing phone could not be told of: ${err.message}`);
    }
  });
}

export function tellLine({ what, call, tenantId, lineId, line, personId, fromNumber, fromName, to, direction, at }) {
  const event = `call.${what}`;
  const wanting = db.prepare('SELECT * FROM webhook_endpoints WHERE tenant_id = ? AND enabled = 1').all(tenantId).filter((e) => wants(e, event));
  // On the leader only, as everything else here; and nothing of an account that holds health information.
  if (!wanting.length || !isLeader() || carriesPhi(tenantId)) return [];
  if (direction === 'inbound' && mayBeDispatcher({ tenantId, began: Date.parse(at), number: to, lineIds: [lineId] })) return [];
  const person = personId ? db.prepare('SELECT name FROM users WHERE id = ? AND tenant_id = ?').get(personId, tenantId)?.name ?? '' : '';
  const eventId = `evt_${what}_${call}_${line}_${Date.parse(at)}`;
  const data = { call_id: call, line, person, direction, from: fromNumber, from_name: fromName, to, at };
  const ids = wanting.map((e) =>
    db
      .prepare(
        `INSERT INTO webhook_deliveries (endpoint_id, tenant_id, event, event_id, payload, expires_at)
         VALUES (?, ?, ?, ?, ?, datetime(?, '+${LIVE_FOR_S} seconds'))`,
      )
      .run(e.id, tenantId, event, eventId, messageFor(e, { event, eventId, data }), at).lastInsertRowid);
  ids.forEach((id, i) => sendSoon(wanting[i].id, id));
  return ids;
}

/** Sent beside the queue: a receiver that is slow for one message holds up no ringing phone of another account. */
function sendSoon(endpointId, id) {
  const q = live.get(endpointId) ?? { sending: 0, waiting: [] };
  live.set(endpointId, q);
  q.waiting.push(id);
  const next = async () => {
    if (q.sending >= LIVE_AT_ONCE) return;
    const due = q.waiting.shift();
    if (due === undefined) {
      if (!q.sending) live.delete(endpointId);
      return;
    }
    q.sending++;
    try {
      await deliverOne(due);
      const again = db.prepare("SELECT 1 FROM webhook_deliveries WHERE id = ? AND status = 'pending'").get(due);
      if (again) setTimeout(() => sendSoon(endpointId, due), LIVE_RETRY_S * 1000 + 100).unref?.();
    } catch (err) {
      console.error(`[webhooks] ${err.message}`);
    } finally {
      q.sending--;
      next();
    }
  };
  next();
}

/** A test message, sent through the same queue. */
export function queueTest(endpoint) {
  const eventId = `evt_test_${crypto.randomBytes(6).toString('hex')}`;
  const payload = JSON.stringify({ id: eventId, event: 'test', created_at: new Date().toISOString(), account_id: endpoint.tenant_id, data: { message: 'This is a test from your phone system.' } });
  return db
    .prepare('INSERT INTO webhook_deliveries (endpoint_id, tenant_id, event, event_id, payload) VALUES (?, ?, ?, ?, ?)')
    .run(endpoint.id, endpoint.tenant_id, 'test', eventId, payload).lastInsertRowid;
}

// --------------------------------------------------------------- sending ---

const RUN_LIMIT_MS = 60_000;

/**
 * Takes rows to send, so that no other run (another node, the test button)
 * sends the same one. A row held by a run that died is free again after two
 * minutes.
 */
function claim(where, args, limit) {
  db.prepare("UPDATE webhook_deliveries SET status = 'pending' WHERE status = 'sending' AND next_attempt_at <= datetime('now')").run();
  return db
    .prepare(
      `UPDATE webhook_deliveries SET status = 'sending', next_attempt_at = datetime('now', '+2 minutes')
       WHERE id IN (
         SELECT d.id FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id
         WHERE d.status = 'pending' AND d.next_attempt_at <= datetime('now') AND (e.enabled = 1 OR d.event = 'test') ${where}
         ORDER BY d.id LIMIT ?)
       RETURNING *`,
    )
    .all(...args, limit);
}

/** Somebody's words are kept until they are sent or given up, and no longer. */
const KEPT = "CASE WHEN sealed = 1 THEN '' ELSE payload END";

async function sendOne(d) {
  const e = db.prepare('SELECT * FROM webhook_endpoints WHERE id = ?').get(d.endpoint_id);
  if (!e) return false;
  // Queued before the account started holding health information: dropped,
  // not sent.
  if (carriesPhi(e.tenant_id)) {
    db.prepare(`UPDATE webhook_deliveries SET status = 'failed', error = 'Not sent: the account now holds health information', payload = ${KEPT} WHERE id = ?`).run(d.id);
    return false;
  }
  // Taken to be sent just before the words were switched off.
  if (d.sealed && !e.include_words) {
    dropWords(e.id);
    return false;
  }
  const isLive = d.expires_at !== null;
  if (isLive && utc(d.expires_at) < Date.now()) {
    db.prepare("UPDATE webhook_deliveries SET status = 'failed', error = 'Not sent: too late to be of use' WHERE id = ?").run(d.id);
    return false;
  }
  const ts = Math.floor(Date.now() / 1000);
  let ok = false;
  let code = null;
  let error = '';
  try {
    const body = d.sealed ? decrypt(d.payload) : d.payload;
    const res = await post(e.url, body, {
      'user-agent': 'PhoneSystem-Webhooks/1',
      'x-webhook-id': d.event_id,
      'x-webhook-event': d.event,
      'x-webhook-signature': signature(decrypt(e.secret), ts, body),
    });
    code = res.status;
    ok = code >= 200 && code < 300;
    if (!ok) error = code >= 300 && code < 400 ? 'Redirects are not followed' : `Answered ${code}`;
  } catch (err) {
    error = String(err.message).slice(0, 200);
  }
  const attempts = d.attempts + 1;
  if (ok) {
    db.prepare(`UPDATE webhook_deliveries SET status = 'delivered', attempts = ?, response_code = ?, error = '', delivered_at = datetime('now'), payload = ${KEPT} WHERE id = ?`).run(attempts, code, d.id);
    if (d.event !== 'test') db.prepare("UPDATE webhook_endpoints SET failures = 0, last_success_at = datetime('now') WHERE id = ?").run(e.id);
    return true;
  }
  if (isLive) {
    // Once more in a moment, and then never: and it is not counted against the
    // webhook, which a receiver too slow for this may otherwise be fine with.
    db.prepare(`UPDATE webhook_deliveries SET status = ?, attempts = ?, response_code = ?, error = ?, next_attempt_at = datetime('now', '+${LIVE_RETRY_S} seconds') WHERE id = ?`)
      .run(attempts < 2 ? 'pending' : 'failed', attempts, code, error, d.id);
    return false;
  }
  const wait = BACKOFF_MINUTES[attempts - 1];
  // A test is tried once: whoever pressed the button is watching for the answer.
  if (wait === undefined || d.event === 'test') {
    db.prepare(`UPDATE webhook_deliveries SET status = 'failed', attempts = ?, response_code = ?, error = ?, payload = ${KEPT} WHERE id = ?`).run(attempts, code, error, d.id);
  } else {
    db.prepare(`UPDATE webhook_deliveries SET status = 'pending', attempts = ?, response_code = ?, error = ?, next_attempt_at = datetime('now', '+${wait} minutes') WHERE id = ?`).run(attempts, code, error, d.id);
  }
  if (d.event === 'test') return false;
  const after = db.prepare('UPDATE webhook_endpoints SET failures = failures + 1 WHERE id = ? RETURNING failures, last_success_at, created_at').get(e.id);
  // Switched off only after a day with nothing getting through, not after a
  // burst: a busy account's minute-long outage is fifty failures on its own.
  const since = Date.parse(`${(after.last_success_at ?? after.created_at).replace(' ', 'T')}Z`);
  if (after.failures >= DISABLE_AFTER && since < Date.now() - 24 * 3600_000) {
    switchOff(e.id, `Switched off after a day in which nothing could be delivered (last: ${error}). Fix the receiver, then switch it back on.`);
  }
  return false;
}

/** Drops the texts still waiting with their words in them, wherever they were going. */
export function dropWords(endpointId) {
  db.prepare("UPDATE webhook_deliveries SET status = 'failed', error = 'Not sent: the words of texts were switched off', payload = '' WHERE endpoint_id = ? AND sealed = 1 AND status IN ('pending', 'sending')").run(endpointId);
}

/** Stops a webhook, and drops what was waiting for it. */
export function switchOff(endpointId, reason = '') {
  db.prepare("UPDATE webhook_endpoints SET enabled = 0, disabled_reason = ?, updated_at = datetime('now') WHERE id = ?").run(reason, endpointId);
  db.prepare(`UPDATE webhook_deliveries SET status = 'failed', error = 'The webhook was switched off', payload = ${KEPT} WHERE endpoint_id = ? AND status IN ('pending', 'sending') AND event != 'test'`).run(endpointId);
}

/**
 * Sends what is due: each webhook's in order, different webhooks side by
 * side, so one slow receiver holds up only its own account.
 */
export async function deliver({ limit = 200 } = {}) {
  const started = Date.now();
  let sent = 0;
  // A ringing phone is sent by itself (sendSoon); here only to say it was too late.
  const rows = claim("AND (d.expires_at IS NULL OR d.expires_at < datetime('now'))", [], limit);
  const byEndpoint = new Map();
  for (const d of rows) byEndpoint.set(d.endpoint_id, [...(byEndpoint.get(d.endpoint_id) ?? []), d]);
  await Promise.all(
    [...byEndpoint.values()].map(async (queue) => {
      for (const d of queue) {
        // Past the run's time: handed back for the next run.
        if (Date.now() - started > RUN_LIMIT_MS) {
          db.prepare("UPDATE webhook_deliveries SET status = 'pending', next_attempt_at = datetime('now') WHERE id = ? AND status = 'sending'").run(d.id);
          continue;
        }
        if (await sendOne(d)) sent++;
      }
    }),
  );
  db.prepare("DELETE FROM webhook_deliveries WHERE created_at < datetime('now', '-14 days')").run();
  return sent;
}

/** Sends one row now -- the test button's -- and nothing else. */
export async function deliverOne(id) {
  const [d] = claim('AND d.id = ?', [id], 1);
  if (d) await sendOne(d);
}

/** One pass: find, then send. */
export async function tick() {
  collect();
  return deliver();
}

export function startWebhookWorker() {
  // On the leader only: two nodes would each send every event.
  const run = leaderOnly('webhooks', tick);
  callWatch.onLine(lineSaid);
  const timer = setInterval(() => {
    run().catch((err) => console.error(`[webhooks] ${err.message}`));
  }, 15_000);
  timer.unref?.();
  return timer;
}
