import { db } from '../db/index.js';
import { isLeader } from '../lib/cluster.js';
import { HttpError } from '../lib/http.js';
import { decrypt, encrypt } from '../lib/secrets.js';
import { CALENDARS, appFor, offered, whyNothingLeaves } from './connectors/index.js';
import { presenceOn } from './presence.js';

/**
 * People's own calendars, for "In a meeting" beside their name
 * (services/presence.js, docs/integrations.md#calendars).
 *
 * What has to hold:
 *
 *   It changes what colleagues see, and nothing else. Nothing here is read by
 *   the switch or by anything that decides where a call goes: a phone rings
 *   in a meeting as it rings out of one, and 911, 988 and a dispatcher calling
 *   back are not asked about a calendar at all.
 *
 *   Each person connects their own, and only they can see it is connected or
 *   take it away. An administrator connects nobody's.
 *
 *   Only when someone is busy, for the next 24 hours, is kept: start and end.
 *   Not what it is called, where, or who else is there. Google is never asked
 *   for those (google.js); Microsoft may send them, and they are dropped before
 *   anything is written (microsoft-calendar.js). The rows are replaced whole at
 *   each look and gone once they end.
 *
 *   Only where the account shows who is available: nothing is read for an
 *   account that does not, or for somebody whose login is off.
 *
 * Every ten minutes, by the leader only, one person after another. A calendar
 * that does not answer keeps what it said last, which runs out by itself.
 */

const EVERY_MS = 10 * 60_000;
const AHEAD_MS = 24 * 3_600_000;
const FIRST_MS = 30_000;

/** Keys to ask with, by connection, for as long as each lasts. Never written down. */
const keys = new Map();

export const isCalendar = (id) => Object.hasOwn(CALENDARS, String(id ?? ''));

/** An account's own app at a service, where it has one switched on (only Google offers it). */
function ownApp(provider, tenantId) {
  if (!CALENDARS[provider]?.ownApp) return null;
  const row = db.prepare("SELECT client_id, client_secret FROM connector_apps WHERE provider = ? AND tenant_id = ? AND enabled = 1 AND client_id != '' AND client_secret != ''").get(provider, tenantId);
  return row ? { clientId: row.client_id, clientSecret: decrypt(row.client_secret), own: true } : null;
}

/** What a person on this account signs in with at the service: their account's own app, or the platform's. Null where neither. */
export function calendarApp(provider, tenantId) {
  if (!isCalendar(provider)) return null;
  return ownApp(provider, tenantId) ?? (offered(provider) ? { ...appFor(provider), own: false } : null);
}

/** As an account's administrators see their own app: never the secret, only that there is one. */
export function shownOwnApps(tenantId) {
  return Object.values(CALENDARS).filter((s) => s.ownApp).map((s) => {
    const row = db.prepare('SELECT client_id, client_secret, enabled FROM connector_apps WHERE provider = ? AND tenant_id = ?').get(s.id, tenantId);
    return {
      provider: s.id, name: s.name, enabled: Boolean(row?.enabled), client_id: row?.client_id ?? '', has_secret: Boolean(row?.client_secret),
      platform: offered(s.id),
      people: db.prepare('SELECT COUNT(*) AS n FROM calendar_connections WHERE tenant_id = ? AND provider = ?').get(tenantId, s.id).n,
    };
  });
}

/** Saves an account's own app. An empty secret keeps the one there is, for the same client ID. */
export function saveOwnApp(tenantId, provider, { enabled, client_id: clientId, client_secret: secret = '' }, by) {
  const service = CALENDARS[provider];
  if (!service?.ownApp) throw new HttpError(404, 'There is no such service');
  const was = db.prepare('SELECT * FROM connector_apps WHERE provider = ? AND tenant_id = ?').get(provider, tenantId);
  const kept = secret ? encrypt(secret) : was && was.client_id === clientId ? was.client_secret : '';
  const wrongId = clientId && service.clientIdProblem?.(clientId);
  if (wrongId) throw new HttpError(422, 'Validation failed', { client_id: wrongId });
  if (enabled && !clientId) throw new HttpError(422, 'Validation failed', { client_id: 'The client ID, from your app at Google' });
  if (enabled && !kept) throw new HttpError(422, 'Validation failed', { client_secret: 'The client secret, from your app at Google' });
  if (was) {
    db.prepare("UPDATE connector_apps SET client_id = ?, client_secret = ?, enabled = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?").run(clientId, kept, enabled ? 1 : 0, by, was.id);
  } else {
    db.prepare('INSERT INTO connector_apps (provider, tenant_id, client_id, client_secret, enabled, updated_by) VALUES (?, ?, ?, ?, ?, ?)').run(provider, tenantId, clientId, kept, enabled ? 1 : 0, by);
  }
  return shownOwnApps(tenantId).find((a) => a.provider === provider);
}

const tenantOf = (id) => db.prepare('SELECT id, presence_enabled, chat_allowed, chat_enabled FROM tenants WHERE id = ?').get(id);

/** Why nobody on the account can connect one now, in the person's words; '' where they can. */
export function whyNoCalendars(tenantId) {
  if (whyNothingLeaves(tenantId)) return 'Your account is not in service.';
  if (!presenceOn(tenantOf(tenantId))) return 'Your account does not show who is available, so a calendar would have nothing to show.';
  return '';
}

/** The services a person on this account can connect. */
export const calendarsFor = (tenantId) =>
  whyNoCalendars(tenantId) ? [] : Object.values(CALENDARS).filter((s) => calendarApp(s.id, tenantId)).map((s) => ({ id: s.id, name: s.name }));

const busyNowStmt = () => db.prepare('SELECT 1 FROM calendar_busy WHERE connection_id = ? AND starts_at <= ? AND ends_at > ? LIMIT 1');

/** As the person sees their own, and nobody else. */
export function shownCalendars(user) {
  const at = Date.now();
  return db.prepare('SELECT * FROM calendar_connections WHERE user_id = ? AND tenant_id = ? ORDER BY id').all(user.id, user.tenant_id).map((c) => ({
    id: c.id,
    provider: c.provider,
    service: CALENDARS[c.provider]?.name ?? c.provider,
    name: c.name,
    status: c.status,
    status_reason: c.status_reason,
    connected_at: c.created_at,
    last_ok_at: c.last_ok_at,
    busy_now: Boolean(busyNowStmt().get(c.id, at, at)),
  }));
}

/** Made, or made again for the same person and service with new keys. */
export function keepCalendar({ user, provider, app, made }) {
  const credential = encrypt(JSON.stringify({ ...made.keys, access: undefined, until: undefined, of: app.clientId }));
  const c = db.prepare(
    `INSERT INTO calendar_connections (tenant_id, user_id, provider, name, credential) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (user_id, provider) DO UPDATE SET tenant_id = excluded.tenant_id, name = excluded.name, credential = excluded.credential,
       status = 'ok', status_reason = '', failures = 0
     RETURNING *`,
  ).get(user.tenant_id, user.id, provider, String(made.name ?? '').slice(0, 200), credential);
  keys.set(c.id, { access: made.keys.access, until: made.keys.until });
  return c;
}

export function calendarOf(user, id) {
  const c = db.prepare('SELECT * FROM calendar_connections WHERE id = ? AND user_id = ? AND tenant_id = ?').get(Number(id), user.id, user.tenant_id);
  if (!c) throw new HttpError(404, 'Calendar not found');
  return c;
}

/** Given back at the service where it can be, and forgotten here, with when they were busy. */
export async function letCalendarGo(c) {
  keys.delete(c.id);
  db.prepare('DELETE FROM calendar_connections WHERE id = ?').run(c.id);
  const service = CALENDARS[c.provider];
  const app = calendarApp(c.provider, c.tenant_id);
  try {
    if (service && app) await service.revoke(app, JSON.parse(decrypt(c.credential)));
  } catch (err) {
    console.error(`[calendars] calendar ${c.id} was forgotten here, and ${service.name} was not told: ${err.message}`);
  }
}

/** Everybody's of one person, before their login is deleted. The rows would go with it; this also tells the services. */
export async function forgetCalendarsOf(userId) {
  for (const c of db.prepare('SELECT * FROM calendar_connections WHERE user_id = ?').all(userId)) await letCalendarGo(c);
}

// ----------------------------------------------------------------- looking ---

/**
 * What went wrong with the app the calendars are read with rather than with
 * the person's connection, said plainly for whoever runs that app: the
 * platform's operator, or the account's administrators where it uses its own.
 * The connection stays as it is: connecting again would not mend it, and it
 * reads again by itself once the app is mended.
 */
const APP_SIDE = {
  our_secret: (whose) => `${whose} was refused (its secret is wrong or has run out): mend it in its connector settings`,
  our_project: (whose) => `${whose} is not allowed to use the calendar API (switched off in its project there, most likely): switch it on there`,
};

function signedOut(c, reason) {
  keys.delete(c.id);
  db.transaction(() => {
    db.prepare("UPDATE calendar_connections SET status = 'reconnect', status_reason = ? WHERE id = ?").run(reason, c.id);
    db.prepare('DELETE FROM calendar_busy WHERE connection_id = ?').run(c.id);
  })();
}

/** One calendar, asked for the next 24 hours, and its rows replaced in one go. */
export async function lookAtCalendar(c, at = Date.now()) {
  const service = CALENDARS[c.provider];
  const app = calendarApp(c.provider, c.tenant_id);
  if (!service || !app) {
    // Switched off by the owner or the account: nothing is asked, and nothing shown from before.
    db.prepare('DELETE FROM calendar_busy WHERE connection_id = ?').run(c.id);
    return 'off';
  }
  let kept;
  try {
    kept = JSON.parse(decrypt(c.credential));
  } catch {
    // Not to be opened with this server's key (a copy, a changed key): it has to be connected again.
    return (signedOut(c, 'signed_out'), 'reconnect');
  }
  // Made with an app that is not the one there is now: that one cannot renew it.
  if (kept.of && kept.of !== app.clientId) return (signedOut(c, 'other_app'), 'reconnect');
  try {
    let key = keys.get(c.id);
    if (!key || key.until < Date.now() + 60_000) {
      const fresh = await service.renew(app, kept);
      if (fresh.refresh && fresh.refresh !== kept.refresh) {
        db.prepare('UPDATE calendar_connections SET credential = ? WHERE id = ?').run(encrypt(JSON.stringify({ ...kept, refresh: fresh.refresh })), c.id);
      }
      key = { access: fresh.access, until: fresh.until };
      keys.set(c.id, key);
    }
    const blocks = await service.busy(key.access, kept, at, at + AHEAD_MS);
    db.transaction(() => {
      db.prepare('DELETE FROM calendar_busy WHERE connection_id = ?').run(c.id);
      const add = db.prepare('INSERT INTO calendar_busy (user_id, connection_id, starts_at, ends_at) VALUES (?, ?, ?, ?)');
      for (const b of blocks) add.run(c.user_id, c.id, Math.round(b.start), Math.round(b.end));
      db.prepare("UPDATE calendar_connections SET status = 'ok', status_reason = '', failures = 0, last_ok_at = datetime('now') WHERE id = ?").run(c.id);
    })();
    return 'ok';
  } catch (err) {
    if (err.meaning === 'signed_out') return (signedOut(c, err.reason || 'signed_out'), 'reconnect');
    if (err.status === 401) keys.delete(c.id);
    db.prepare('UPDATE calendar_connections SET failures = failures + 1 WHERE id = ?').run(c.id);
    // The service's own words are not repeated: they may name a meeting.
    const whose = app.own ? `account ${c.tenant_id}'s own ${service.name} app` : `the platform's own ${service.name} app`;
    const ours = APP_SIDE[err.reason]?.(whose);
    console.error(
      `[calendars] calendar ${c.id} was not read: ${err.meaning ? err.meaning : 'error'} ${String(err.message).slice(0, 80)}${ours ? ` -- ${ours}` : ''}`,
    );
    return 'later';
  }
}

/** Everybody's, once. Answers how many were read. */
export async function lookAtCalendars() {
  if (!isLeader()) return 0;
  const at = Date.now();
  db.prepare('DELETE FROM calendar_busy WHERE ends_at <= ?').run(at);
  const all = db.prepare(
    `SELECT c.* FROM calendar_connections c JOIN users u ON u.id = c.user_id AND u.tenant_id = c.tenant_id AND u.status = 'active'
      WHERE c.status = 'ok' ORDER BY c.id`,
  ).all();
  // Somebody switched off keeps the connection for when they are back, and shows nothing meanwhile.
  db.prepare("DELETE FROM calendar_busy WHERE user_id IN (SELECT id FROM users WHERE status != 'active')").run();
  let read = 0;
  for (const c of all) {
    if (whyNoCalendars(c.tenant_id)) {
      db.prepare('DELETE FROM calendar_busy WHERE connection_id = ?').run(c.id);
      continue;
    }
    try {
      if ((await lookAtCalendar(c)) === 'ok') read += 1;
    } catch (err) {
      // One that went wrong in a way of its own holds up nobody else's.
      console.error(`[calendars] calendar ${c.id}: ${err.message}`);
    }
  }
  return read;
}

let running = false;
async function quietly() {
  if (running) return;
  running = true;
  try {
    await lookAtCalendars();
  } catch (err) {
    console.error(`[calendars] ${err.message}`);
  } finally {
    running = false;
  }
}

/** Once, when the portal starts. Answers how to stop. */
export function startCalendars({ every = EVERY_MS, first = FIRST_MS } = {}) {
  const begin = setTimeout(quietly, first);
  const timer = setInterval(quietly, every);
  begin.unref?.();
  timer.unref?.();
  return () => {
    clearTimeout(begin);
    clearInterval(timer);
  };
}

/** Forgets the keys held in memory, for the tests. */
export const forgetKeys = () => keys.clear();
