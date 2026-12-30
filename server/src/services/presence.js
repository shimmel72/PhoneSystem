import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { hasStream, onPeople, peopleOn, publish } from '../lib/live-stream.js';
import { asterisk, switchLink } from './asterisk.js';
import { callWatch } from './call-watch.js';

/**
 * Presence: whether a colleague is about, so that somebody can see it before
 * they call or write.
 *
 * What has to hold:
 *
 *   It only looks. It reads who is on a call (services/call-watch.js), which
 *   phones are on, which pages are open, whether a line is on do not
 *   disturb, and whether somebody's own calendar says they are busy now
 *   (services/calendars.js), and changes none of them. Nothing the switch reads is written
 *   here, so no call goes anywhere else for it, and 911 least of all.
 *
 *   "On a call" is all that is ever said of a call. Not with whom, not which
 *   way, not since when, and not that it is 911: somebody on a call with a
 *   dispatcher looks like anybody else on the telephone.
 *
 *   It is told to the people on the account and to nobody else: not to a
 *   reseller, not to the platform's staff (routes/presence.js).
 *
 *   No history. What somebody was doing before now is written nowhere and
 *   cannot be asked for. The one thing kept in the database is what a person
 *   chose to show, and it goes when its time is over.
 *
 * All of it but that is held in this process and is right again a few seconds
 * after a restart: open pages come back, and the switch says who is talking.
 */

/** Nothing pressed or moved on any page of theirs for this long. */
const AWAY_MS = 10 * 60_000;
/** A page that has just lost its connection is usually back in a moment. */
const BACK_MS = 20_000;
/** A page with no live connection asks once a minute, and counts as open for as long as it does. */
const ASKS_MS = 3 * 60_000;
/** Several things happen at once when a call begins; they are told together. */
const GATHER_MS = 1000;
/** For what changes with the clock, and for phones that come and go. */
const LOOK_MS = 15_000;
const FORGET_MS = 7 * 86_400_000;
const HOUR_MS = 3_600_000;

export const TEXT_MAX = 80;
const YEAR_MS = 366 * 86_400_000;

const now = () => new Date().toISOString();

/**
 * Whether an account has it. An administrator's to say; until one has, it goes
 * with team chat.
 */
export const presenceOn = (tenant) =>
  Boolean(tenant && (tenant.presence_enabled ?? (tenant.chat_allowed && tenant.chat_enabled)));

const tenantRow = (id) => db.prepare('SELECT id, presence_enabled, chat_allowed, chat_enabled FROM tenants WHERE id = ?').get(Number(id));

export function presenceSettings(tenantId) {
  const t = tenantRow(tenantId);
  /** `chosen`: an administrator has said, so turning chat on or off leaves it as it is. */
  return { enabled: presenceOn(t), chosen: t.presence_enabled !== null };
}

// ------------------------------------------------------------ pages open ---

/** Person -> { tenantId, at: last used, until: open without a connection until then }. */
const pages = new Map();
const pageOf = (userId, tenantId) => {
  let p = pages.get(userId);
  if (!p || p.tenantId !== tenantId) pages.set(userId, (p = { tenantId, at: 0, until: 0 }));
  return p;
};
const isOpen = (userId, tenantId) => {
  const p = pages.get(userId);
  return p?.tenantId === tenantId && (hasStream(userId) || p.until > Date.now());
};

/** A page of theirs asked. That it is open is all this says: nobody need be at it. */
function asked(user) {
  const p = pageOf(user.id, user.tenant_id);
  p.at ||= Date.now();
  if (!hasStream(user.id)) p.until = Date.now() + ASKS_MS;
}

/** Somebody pressed a key or moved something on a page of theirs. */
export function wasUsed(user) {
  asked(user);
  pages.get(user.id).at = Date.now();
  soon(user.tenant_id);
}

/** Whether somebody is at an open page now, and would see there what is on it. */
export const isAtPage = (userId, tenantId, within = 60_000) =>
  isOpen(userId, tenantId) && Date.now() - pages.get(userId).at <= within;

// ---------------------------------------------------------- do not disturb ---

/**
 * Everybody on the account who does not want to be told of things just now, by
 * what they chose here or by every line of theirs being on do not disturb.
 *
 * For chat notices and for nothing else. A call rings, or does not, by the
 * line's own setting, and what is sent about a 911 call asks nobody.
 */
export function onDnd(tenantId) {
  const t = tenantRow(tenantId);
  const chose = presenceOn(t)
    ? db.prepare("SELECT user_id FROM presence_status WHERE tenant_id = ? AND manual = 'dnd' AND (until IS NULL OR until > ?)").all(t.id, now())
    : [];
  const lines = db
    .prepare("SELECT user_id FROM extensions WHERE tenant_id = ? AND status = 'active' AND user_id IS NOT NULL GROUP BY user_id HAVING min(dnd) = 1")
    .all(t.id);
  return new Set([...chose, ...lines].map((r) => r.user_id));
}

// ------------------------------------------------------------ what is shown ---

const SAID = { available: 'Available', away: 'Away', on_call: 'On a call', meeting: 'In a meeting', dnd: 'Do not disturb', phone: 'Phone on', offline: 'Offline' };

/**
 * Whether a calendar of theirs says they are busy at this moment. Of an
 * account, everybody at once; `userId` for one. Only start and end are ever
 * known: what the meeting is is not, and is not said.
 */
function inMeetings(tenantId, at = Date.now()) {
  return new Set(
    db.prepare(
      `SELECT DISTINCT b.user_id FROM calendar_busy b JOIN calendar_connections c ON c.id = b.connection_id AND c.status = 'ok'
        WHERE c.tenant_id = ? AND b.starts_at <= ? AND b.ends_at > ?`,
    ).all(tenantId, at, at).map((r) => r.user_id),
  );
}
export function busyNow(userId, at = Date.now()) {
  const u = db.prepare('SELECT tenant_id FROM users WHERE id = ?').get(Number(userId));
  return Boolean(u?.tenant_id && presenceOn(tenantRow(u.tenant_id)) && inMeetings(u.tenant_id, at).has(Number(userId)));
}

/** Everybody on the account as they are at this moment, by id. */
function everybody(tenant) {
  const at = Date.now();
  // Not where this process has no link to the switch: asking must not make one.
  const phonesOn = switchLink() === null ? new Set() : asterisk().registeredExtensions(tenant.id);
  const quiet = onDnd(tenant.id);
  const meeting = inMeetings(tenant.id, at);
  const withPhone = new Set(
    db.prepare("SELECT user_id, number FROM extensions WHERE tenant_id = ? AND status = 'active' AND user_id IS NOT NULL").all(tenant.id)
      .filter((l) => phonesOn.has(String(l.number))).map((l) => l.user_id),
  );
  const rows = db
    .prepare(
      `SELECT u.id, s.manual, s.text, s.until
         FROM users u LEFT JOIN presence_status s ON s.user_id = u.id AND s.tenant_id = u.tenant_id AND (s.until IS NULL OR s.until > ?)
        WHERE u.tenant_id = ? AND u.status = 'active' ORDER BY u.id`,
    )
    .all(now(), tenant.id);
  return new Map(
    rows.map((p) => {
      const calling = callWatch.stateOf(p.id);
      const onCall = calling.onCall && calling.tenantId === tenant.id;
      const page = isOpen(p.id, tenant.id);
      const used = pages.get(p.id)?.tenantId === tenant.id ? pages.get(p.id).at : 0;
      let state = 'offline';
      if (quiet.has(p.id)) state = 'dnd';
      else if (onCall) state = 'on_call';
      else if (meeting.has(p.id)) state = 'meeting';
      else if (p.manual === 'away' || (page && at - used >= AWAY_MS)) state = 'away';
      else if (page) state = 'available';
      else if (withPhone.has(p.id)) state = 'phone';
      const gone = state === 'phone' || state === 'offline';
      return [p.id, {
        user_id: p.id,
        state,
        says: SAID[state] + (state === 'dnd' && onCall ? ', on a call' : ''),
        text: p.text ?? '',
        until: p.text ? p.until : null,
        // To the hour. Nobody needs the minute a colleague shut their computer.
        last_active: gone && used ? new Date(Math.floor(used / HOUR_MS) * HOUR_MS).toISOString() : null,
      }];
    }),
  );
}

/** Account -> person -> what the pages open there were last told. */
const told = new Map();

/** Works the account out, tells its open pages of whoever changed, and answers it. */
function look(tenantId) {
  const tenant = tenantRow(tenantId);
  if (!presenceOn(tenant)) {
    told.delete(tenantId);
    return new Map();
  }
  const all = everybody(tenant);
  const before = told.get(tenantId);
  const after = new Map([...all].map(([id, p]) => [id, JSON.stringify(p)]));
  told.set(tenantId, after);
  const changed = [...all.values()].filter((p) => before?.get(p.user_id) !== after.get(p.user_id));
  if (changed.length) publish({ tenantId, userIds: peopleOn(tenantId), event: 'presence', data: { people: changed } });
  return all;
}

const waiting = new Set();
function soon(tenantId) {
  if (!tenantId || waiting.has(tenantId)) return;
  waiting.add(tenantId);
  setTimeout(() => {
    waiting.delete(tenantId);
    // Nobody there to be told: whoever comes next asks.
    if (peopleOn(tenantId).length) quietly(() => look(tenantId));
  }, GATHER_MS).unref();
}

function quietly(work) {
  try {
    work();
  } catch (err) {
    console.error(`[presence] ${err.message}`);
  }
}

/** The switch was turned: open pages ask again, or stop showing it. */
export function presenceChanged(tenantId) {
  told.delete(tenantId);
  publish({ tenantId, userIds: peopleOn(tenantId), event: 'presence', data: { again: true } });
}

function lookAtTheClock() {
  const at = Date.now();
  if (db.prepare('SELECT 1 FROM presence_status WHERE until <= ? LIMIT 1').get(now())) {
    db.prepare('DELETE FROM presence_status WHERE until <= ?').run(now());
  }
  const accounts = new Set();
  for (const [userId, p] of pages) {
    if (hasStream(userId)) accounts.add(p.tenantId);
    else if (at - Math.max(p.at, p.until) > FORGET_MS) pages.delete(userId);
  }
  for (const tenantId of told.keys()) if (!accounts.has(tenantId)) told.delete(tenantId);
  for (const tenantId of accounts) quietly(() => look(tenantId));
}

/** Begins to follow calls, pages and the clock. Once, when the portal starts. */
export function followPresence() {
  callWatch.onChange((_personId, { tenantId }) => soon(tenantId));
  onPeople((userId, tenantId, here) => {
    const p = pageOf(userId, tenantId);
    p.at ||= Date.now();
    p.until = here ? 0 : Date.now() + BACK_MS;
    soon(tenantId);
  });
  setInterval(() => quietly(lookAtTheClock), LOOK_MS).unref();
}

// -------------------------------------------------------------- one's own ---

/** What this person chose, and the lines they hold: whether those ring is a setting of the line, and is shown beside it. */
function own(user) {
  const row = db.prepare('SELECT manual, text, until FROM presence_status WHERE user_id = ? AND tenant_id = ? AND (until IS NULL OR until > ?)').get(user.id, user.tenant_id, now());
  return {
    manual: row?.manual ?? '',
    text: row?.text ?? '',
    until: row?.until ?? null,
    lines: db.prepare("SELECT id, number, dnd FROM extensions WHERE tenant_id = ? AND user_id = ? AND status = 'active' ORDER BY CAST(number AS INTEGER), id").all(user.tenant_id, user.id)
      .map((l) => ({ id: l.id, number: String(l.number), dnd: Boolean(l.dnd) })),
  };
}

export function presenceFor(user) {
  if (!presenceOn(tenantRow(user.tenant_id))) return { enabled: false, user_id: user.id, me: null, calls_known: false, people: [] };
  asked(user);
  const all = look(user.tenant_id);
  return {
    enabled: true,
    user_id: user.id,
    me: own(user),
    /** Whether the switch is telling who is on a call. Where it is not, nobody is shown on one. */
    calls_known: switchLink() === true,
    people: [...all.values()],
  };
}

export function choose(user, { manual, text, until }) {
  const words = text.replace(/\s+/g, ' ').trim();
  if (words.length > TEXT_MAX) throw new HttpError(422, `What you write here can be ${TEXT_MAX} characters at most.`, { text: `${TEXT_MAX} characters at most` });
  if (until) {
    const ms = Date.parse(until) - Date.now();
    if (ms <= 0) throw new HttpError(422, 'Choose a time that is still to come.', { until: 'That time has passed' });
    if (ms > YEAR_MS) throw new HttpError(422, 'Choose a time within a year.', { until: 'Within a year' });
  }
  if (!manual && !words) {
    db.prepare('DELETE FROM presence_status WHERE user_id = ?').run(user.id);
  } else {
    db.prepare(
      `INSERT INTO presence_status (user_id, tenant_id, manual, text, until) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET tenant_id = excluded.tenant_id, manual = excluded.manual, text = excluded.text, until = excluded.until`,
    ).run(user.id, user.tenant_id, manual, words, until ? new Date(until).toISOString() : null);
  }
  wasUsed(user);
  return presenceFor(user);
}
