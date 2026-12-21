import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { decrypt, encrypt } from '../lib/secrets.js';
import { platformSetting, setPlatformSetting } from '../lib/platform-settings.js';
import { privateAddress, publicLookup } from '../lib/public-address.js';
import { carriesPhi } from '../lib/phi.js';
import { leaderOnly } from '../lib/cluster.js';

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
};
export const MAX_ENDPOINTS = 5;
const BACKOFF_MINUTES = [1, 5, 30, 120, 360, 720]; // then given up: about 20 hours in all
const DISABLE_AFTER = 50;
const BATCH = 200;

/** Off a production server only, so the tests' receiver on this machine can be reached. */
const testing = () => Boolean(process.env.WEBHOOK_ALLOW_PRIVATE_FOR_TESTS) && process.env.NODE_ENV !== 'production';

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
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!testing() && (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal'))) {
    return 'The address must be on the public internet';
  }
  if (!testing() && /^[\d.]+$|:/.test(host) && privateAddress(host)) return 'The address must be on the public internet';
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

export function createEndpoint({ tenantId, url, events, by }) {
  const n = db.prepare('SELECT COUNT(*) AS n FROM webhook_endpoints WHERE tenant_id = ?').get(tenantId).n;
  if (n >= MAX_ENDPOINTS) throw new HttpError(409, `An account can have ${MAX_ENDPOINTS} webhooks.`);
  const secret = newSecret();
  const id = db
    .prepare('INSERT INTO webhook_endpoints (tenant_id, url, secret, events, created_by) VALUES (?, ?, ?, ?, ?)')
    .run(tenantId, url, encrypt(secret), events.join(','), by).lastInsertRowid;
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
 * fetch those with the portal or an API key if it wants them.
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
];

/** Starts each cursor at "now" the first time, so a new webhook gets no backlog. */
function ensureCursors() {
  for (const s of SOURCES) {
    if (platformSetting(s.cursor) === '') {
      const max = db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM ${s.table}`).get().m;
      setPlatformSetting(s.cursor, String(max), 'webhooks');
    }
  }
}

/** Turns new rows into deliveries for the endpoints that asked for them. */
export function collect() {
  // An account that has since started carrying health information is sent
  // nothing: caller numbers and times are part of a patient's record.
  const endpoints = db.prepare('SELECT * FROM webhook_endpoints WHERE enabled = 1').all().filter((e) => !carriesPhi(e.tenant_id));
  ensureCursors();
  if (!endpoints.length) {
    // Keep the cursors at the end so switching one on later sends nothing old.
    for (const s of SOURCES) {
      const max = db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM ${s.table}`).get().m;
      if (String(max) !== platformSetting(s.cursor)) setPlatformSetting(s.cursor, String(max), 'webhooks');
    }
    return 0;
  }
  const insert = db.prepare(
    'INSERT INTO webhook_deliveries (endpoint_id, tenant_id, event, event_id, payload) VALUES (?, ?, ?, ?, ?)',
  );
  let queued = 0;
  for (const s of SOURCES) {
    const wanting = endpoints.filter((e) => e.events.split(',').includes(s.event));
    const from = Number(platformSetting(s.cursor)) || 0;
    const rows = db.prepare(`SELECT * FROM ${s.table} WHERE id > ? ORDER BY id LIMIT ?`).all(from, BATCH);
    if (!rows.length) continue;
    db.transaction(() => {
      for (const r of rows) {
        for (const e of wanting.filter((x) => x.tenant_id === r.tenant_id)) {
          const eventId = `evt_${s.event.split('.')[0]}_${r.id}`;
          const payload = JSON.stringify({ id: eventId, event: s.event, created_at: new Date().toISOString(), account_id: r.tenant_id, data: s.row(r) });
          insert.run(e.id, e.tenant_id, s.event, eventId, payload);
          queued++;
        }
      }
      setPlatformSetting(s.cursor, String(rows.at(-1).id), 'webhooks');
    })();
  }
  return queued;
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

/** One POST. Resolves to { status } or rejects with a short reason. */
function post(url, body, headers) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(
      u,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers },
        timeout: 10_000,
        ...(testing() ? {} : { lookup: publicLookup }),
      },
      (res) => {
        // Nothing the receiver says is kept beyond its status.
        res.resume();
        resolve({ status: res.statusCode });
      },
    );
    req.on('timeout', () => req.destroy(new Error('No answer within 10 seconds')));
    req.on('error', (err) => reject(new Error(err.code === 'EPRIVATEADDRESS' ? 'The address is not on the public internet' : err.code || err.message)));
    req.end(body);
  });
}

let sending = false;

/** Sends what is due. One run at a time. */
export async function deliver({ limit = 50 } = {}) {
  if (sending) return 0;
  sending = true;
  let sent = 0;
  try {
    const due = db
      .prepare(
        `SELECT d.*, e.url, e.secret, e.enabled FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id
         WHERE d.status = 'pending' AND d.next_attempt_at <= datetime('now') ORDER BY d.id LIMIT ?`,
      )
      .all(limit);
    for (const d of due) {
      if (!d.enabled && d.event !== 'test') continue;
      const ts = Math.floor(Date.now() / 1000);
      let ok = false;
      let code = null;
      let error = '';
      try {
        const res = await post(d.url, d.payload, {
          'user-agent': 'PhoneSystem-Webhooks/1',
          'x-webhook-id': d.event_id,
          'x-webhook-event': d.event,
          'x-webhook-signature': signature(decrypt(d.secret), ts, d.payload),
        });
        code = res.status;
        ok = code >= 200 && code < 300;
        if (!ok) error = code >= 300 && code < 400 ? 'Redirects are not followed' : `Answered ${code}`;
      } catch (err) {
        error = String(err.message).slice(0, 200);
      }
      const attempts = d.attempts + 1;
      if (ok) {
        db.prepare("UPDATE webhook_deliveries SET status = 'delivered', attempts = ?, response_code = ?, error = '', delivered_at = datetime('now') WHERE id = ?").run(attempts, code, d.id);
        db.prepare('UPDATE webhook_endpoints SET failures = 0 WHERE id = ?').run(d.endpoint_id);
        sent++;
        continue;
      }
      const wait = BACKOFF_MINUTES[attempts - 1];
      // A test is tried once: whoever pressed the button is watching for the answer.
      if (wait === undefined || d.event === 'test') {
        db.prepare("UPDATE webhook_deliveries SET status = 'failed', attempts = ?, response_code = ?, error = ? WHERE id = ?").run(attempts, code, error, d.id);
      } else {
        db.prepare(`UPDATE webhook_deliveries SET attempts = ?, response_code = ?, error = ?, next_attempt_at = datetime('now', '+${wait} minutes') WHERE id = ?`).run(attempts, code, error, d.id);
      }
      if (d.event !== 'test') {
        const e = db.prepare('UPDATE webhook_endpoints SET failures = failures + 1 WHERE id = ? RETURNING failures').get(d.endpoint_id);
        if (e.failures >= DISABLE_AFTER) {
          db.prepare("UPDATE webhook_endpoints SET enabled = 0, disabled_reason = ?, updated_at = datetime('now') WHERE id = ?").run(
            `Switched off after ${DISABLE_AFTER} failed deliveries in a row (last: ${error}). Fix the receiver, then switch it back on.`,
            d.endpoint_id,
          );
          db.prepare("UPDATE webhook_deliveries SET status = 'failed', error = 'The webhook was switched off' WHERE endpoint_id = ? AND status = 'pending'").run(d.endpoint_id);
        }
      }
    }
    db.prepare("DELETE FROM webhook_deliveries WHERE created_at < datetime('now', '-14 days')").run();
  } finally {
    sending = false;
  }
  return sent;
}

/** One pass: find, then send. */
export async function tick() {
  collect();
  return deliver();
}

export function startWebhookWorker() {
  // On the leader only: two nodes would each send every event.
  const run = leaderOnly('webhooks', tick);
  const timer = setInterval(() => {
    run().catch((err) => console.error(`[webhooks] ${err.message}`));
  }, 15_000);
  timer.unref?.();
  return timer;
}
