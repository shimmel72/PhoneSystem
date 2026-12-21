import { db } from '../db/index.js';

/**
 * Named opening-hours schedules: "Boston office", "Support line", each with
 * its own week, holidays and special days, time zone, open/closed button and,
 * optionally, its own place to send callers while closed.
 *
 * The account's own hours (business_hours, holidays, tenants.night_mode, the
 * after-hours destination under Settings → Calls) stay what they were and
 * remain the default. A schedule only changes anything once it is given to
 * something -- a site, a department, a number, a menu or a queue -- and an
 * account with no schedules renders exactly the configuration it did before.
 *
 * Which schedule a call to a number follows: the most specific one that
 * applies, in this order --
 *
 *   1. the number's own schedule;
 *   2. the schedule of the menu or queue the number rings;
 *   3. a department's: the department whose main number this is, otherwise
 *      the department of the person the number rings;
 *   4. a site's, found the same way;
 *   5. the account's hours.
 *
 * The order is "what was chosen for this, then for what it rings, then for
 * the team, then for the building", so a number somebody set on purpose is
 * never overruled by a broader setting made later.
 */

export const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
export const ASSIGNABLE = ['site', 'department', 'did', 'ivr', 'queue'];
const TABLE = { site: 'sites', department: 'departments', did: 'dids', ivr: 'ivrs', queue: 'queues' };
export const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Whether an account has any named schedules: the fast path for every account that does not. */
export function hasSchedules(tenantId) {
  try {
    return Boolean(db.prepare('SELECT 1 FROM schedules WHERE tenant_id = ? LIMIT 1').get(tenantId));
  } catch (err) {
    // A database the migration has not reached yet: behave as before.
    if (/no such (table|column)/.test(err.message)) return false;
    throw err;
  }
}

export function schedulesOf(tenantId) {
  if (!hasSchedules(tenantId)) return [];
  return db.prepare('SELECT * FROM schedules WHERE tenant_id = ? ORDER BY name COLLATE NOCASE, id').all(tenantId);
}

export function scheduleById(tenantId, id) {
  if (!id) return null;
  return db.prepare('SELECT * FROM schedules WHERE id = ? AND tenant_id = ?').get(Number(id), Number(tenantId)) ?? null;
}

export function hoursOf(scheduleId) {
  return db.prepare('SELECT * FROM schedule_hours WHERE schedule_id = ? ORDER BY weekday').all(scheduleId);
}

export function holidaysOf(scheduleId) {
  return db.prepare('SELECT * FROM schedule_holidays WHERE schedule_id = ? ORDER BY on_date').all(scheduleId);
}

/** The time zone a schedule keeps: its own, else the account's. */
export function zoneOf(tenant, schedule) {
  if (schedule && schedule.timezone) {
    const own = canonicalZone(schedule.timezone);
    if (own) return own;
  }
  const zone = tenant.timezone || 'America/New_York';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return zone;
  } catch {
    return 'America/New_York';
  }
}

/**
 * A time zone as the switch knows it, or null. Asterisk opens zone files by
 * name, so "america/chicago" or "+05:00" -- both of which Intl accepts --
 * would quietly become GMT there while this file still read them correctly.
 * Only a named zone, spelled the way the zone database spells it, will do.
 */
export function canonicalZone(zone) {
  try {
    const name = new Intl.DateTimeFormat('en-US', { timeZone: String(zone) }).resolvedOptions().timeZone;
    const known = typeof Intl.supportedValuesOf === 'function' ? new Set(Intl.supportedValuesOf('timeZone')) : null;
    if (!/^[A-Za-z]+(\/[A-Za-z0-9_+-]+)+$/.test(name) && name !== 'UTC') return null;
    if (known && !known.has(name) && name !== 'UTC') return null;
    return name;
  } catch {
    return null;
  }
}

/** The digits of a phone number as typed, without a leading 1 on a North American one. */
const digitsOf = (n) => {
  const d = String(n ?? '').replace(/\D/g, '');
  return d.length === 11 && d.startsWith('1') ? d.slice(1) : d;
};

const own = (type, id, tenantId) =>
  db.prepare(`SELECT schedule_id FROM ${TABLE[type]} WHERE id = ? AND tenant_id = ?`).get(Number(id), Number(tenantId))?.schedule_id ?? null;

/**
 * The schedule a site, department, number, menu or queue follows, and why.
 *
 * Returns { schedule, via, via_label }: `schedule` is null for the account's
 * own hours; `via` says which step of the order chose it ('own', 'menu',
 * 'queue', 'department', 'site', 'account').
 */
export function scheduleFor(tenant, type, id) {
  const account = { schedule: null, via: 'account', via_label: 'the account’s hours' };
  if (!hasSchedules(tenant.id)) return account;
  const pick = (sid, via, via_label) => {
    const s = scheduleById(tenant.id, sid);
    return s ? { schedule: s, via, via_label } : null;
  };

  const mine = pick(own(type, id, tenant.id), 'own', 'set here');
  if (mine) return mine;
  if (type !== 'did') return account;

  const did = db.prepare('SELECT * FROM dids WHERE id = ? AND tenant_id = ?').get(Number(id), tenant.id);
  if (!did) return account;

  if (did.destination_type === 'ivr' || did.destination_type === 'queue') {
    const table = did.destination_type === 'ivr' ? 'ivrs' : 'queues';
    const row = db.prepare(`SELECT schedule_id, name FROM ${table} WHERE id = ? AND tenant_id = ?`).get(did.destination_id, tenant.id);
    const got = row && pick(row.schedule_id, did.destination_type === 'ivr' ? 'menu' : 'queue', `the ${did.destination_type === 'ivr' ? 'menu' : 'queue'} ${row.name}`);
    if (got) return got;
  }

  // The person the number rings, for the department and site steps.
  const person =
    did.destination_type === 'extension'
      ? db
          .prepare(
            `SELECT u.department_id, u.site_id FROM extensions e JOIN users u ON u.id = e.user_id
              WHERE e.id = ? AND e.tenant_id = ?`,
          )
          .get(did.destination_id, tenant.id)
      : null;

  for (const [kind, table, column] of [
    ['department', 'departments', 'department_id'],
    ['site', 'sites', 'site_id'],
  ]) {
    // Main numbers are typed by people, as "(216) 555-0100" as often as
    // "+12165550100"; compared by their digits.
    const byNumber = db
      .prepare(`SELECT id, name, schedule_id, main_number FROM ${table} WHERE tenant_id = ? AND main_number != '' AND schedule_id IS NOT NULL ORDER BY id`)
      .all(tenant.id)
      .find((r) => digitsOf(r.main_number) && digitsOf(r.main_number) === digitsOf(did.e164));
    const got = byNumber && pick(byNumber.schedule_id, kind, `the ${kind} ${byNumber.name} (its main number)`);
    if (got) return got;
    if (person?.[column]) {
      const row = db.prepare(`SELECT name, schedule_id FROM ${table} WHERE id = ? AND tenant_id = ?`).get(person[column], tenant.id);
      const viaPerson = row && pick(row.schedule_id, kind, `the ${kind} ${row.name}`);
      if (viaPerson) return viaPerson;
    }
  }
  return account;
}

/** Year, month, day, weekday and minutes past midnight, as they are in a zone. */
export function localParts(zone, at) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
    })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday);
  const hh = Number(parts.hour) % 24;
  return {
    y: Number(parts.year),
    m: Number(parts.month),
    d: Number(parts.day),
    weekday,
    hhmm: `${String(hh).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`,
  };
}

/** A holiday's month and day: MM-DD, or the end of YYYY-MM-DD. */
function monthDay(onDate) {
  const parts = String(onDate || '').split('-');
  if (parts.length < 2) return null;
  return { m: Number(parts[parts.length - 2]), d: Number(parts[parts.length - 1]) };
}

/**
 * Open or closed at a moment, by the same rules, in the same order, as the
 * switch's dialplan: the schedule's own button, then the account's button,
 * then a holiday or special day, then the week.
 *
 * `schedule` null is the account's own hours. Mirrors renderHours and
 * renderScheduleHours in services/asterisk.js, including matching a dated
 * holiday on its month and day only (the switch's GotoIfTime has no year).
 * Mirroring them, rather than being cleverer, is the point: this is what
 * "who is open now" shows, and it must say what the switch will do.
 */
export function openAt(tenant, schedule, at = new Date()) {
  const zone = zoneOf(tenant, schedule);
  const days = schedule
    ? hoursOf(schedule.id)
    : db.prepare('SELECT * FROM business_hours WHERE tenant_id = ? ORDER BY weekday').all(tenant.id);
  const holidays = schedule
    ? holidaysOf(schedule.id)
    : db.prepare('SELECT * FROM holidays WHERE tenant_id = ? ORDER BY on_date').all(tenant.id);

  const empty = !days.some((d) => !d.closed) && !holidays.length;
  // An account with no hours at all is never closed: the switch's hours
  // branch is a plain Return for it, buttons and all.
  if (!schedule && empty) {
    return { open: true, reason: 'No opening hours are set, so it is always open', zone };
  }

  if (schedule && schedule.override && schedule.override !== 'auto') {
    return { open: schedule.override === 'open', reason: `Held ${schedule.override} with this schedule’s button`, zone };
  }
  const accountMode = tenant.night_mode ?? 'auto';
  if (accountMode === 'open' || accountMode === 'closed') {
    return { open: accountMode === 'open', reason: `Held ${accountMode} with the account’s button (Settings → Calls)`, zone };
  }
  // A schedule with no hours is open, as the account is; its buttons still work.
  if (empty) return { open: true, reason: 'No hours are set, so it is always open', zone };

  const now = localParts(zone, at);
  for (const h of holidays) {
    const md = monthDay(h.on_date);
    if (!md || md.m !== now.m || md.d !== now.d) continue;
    // GotoIfTime's range includes its last minute, so "to 17:00" is open at 17:00.
    if (!h.closed && h.open_time && h.close_time && now.hhmm >= h.open_time && now.hhmm <= h.close_time) {
      return { open: true, reason: `${h.name}: open ${h.open_time}–${h.close_time}`, zone };
    }
    return { open: false, reason: h.closed ? `${h.name}: closed all day` : `${h.name}: open ${h.open_time}–${h.close_time} only`, zone };
  }
  const today = days.find((d) => d.weekday === now.weekday && !d.closed);
  if (today && now.hhmm >= today.open_time && now.hhmm <= today.close_time) {
    return { open: true, reason: `${DAY_NAMES[now.weekday]} ${today.open_time}–${today.close_time}`, zone };
  }
  return {
    open: false,
    reason: today ? `${DAY_NAMES[now.weekday]} hours are ${today.open_time}–${today.close_time}` : `Closed on ${DAY_NAMES[now.weekday]}s`,
    zone,
  };
}

/** Which things on the account follow a schedule (its own setting, not inherited). */
export function assignmentsOf(tenantId, scheduleId) {
  const out = {};
  for (const [type, table] of Object.entries(TABLE)) {
    const label = type === 'did' ? 'e164' : type === 'site' || type === 'department' ? 'name' : "name || ' (' || number || ')'";
    out[type] = db
      .prepare(`SELECT id, ${label} AS label FROM ${table} WHERE tenant_id = ? AND schedule_id = ? ORDER BY id`)
      .all(tenantId, scheduleId);
  }
  return out;
}

/** Sets or clears the schedule something follows. Returns the row before and after, or null if it is not the account's. */
export function assign(tenantId, type, id, scheduleId) {
  const table = TABLE[type];
  if (!table) return null;
  const before = db.prepare(`SELECT * FROM ${table} WHERE id = ? AND tenant_id = ?`).get(Number(id), tenantId);
  if (!before) return null;
  db.prepare(`UPDATE ${table} SET schedule_id = ? WHERE id = ?`).run(scheduleId ?? null, before.id);
  return { before, after: db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(before.id) };
}

/**
 * Whether "closed" sends callers anywhere, as the switch decides it
 * (scheduleRoutingActive / nightRoutingActive in services/asterisk.js). When
 * it does not, closed changes nothing and calls go where they always go --
 * worth saying beside "Closed", or the page reads as though calls stop.
 */
export function closedRoutes(tenant, schedule) {
  if (tenant.after_hours_type) return true;
  if (schedule) return Boolean(schedule.closed_type) || holidaysOf(schedule.id).some((h) => h.dest_type);
  return Boolean(db.prepare("SELECT 1 FROM holidays WHERE tenant_id = ? AND dest_type != '' LIMIT 1").get(tenant.id));
}

/**
 * Who is open now: the account's hours, every schedule, and every site and
 * department with the schedule it follows.
 */
export function whoIsOpen(tenant, at = new Date()) {
  const account = { id: null, name: 'Account hours', ...openAt(tenant, null, at), routes: closedRoutes(tenant, null) };
  const schedules = schedulesOf(tenant.id).map((s) => ({ id: s.id, name: s.name, ...openAt(tenant, s, at), routes: closedRoutes(tenant, s) }));
  const byId = new Map(schedules.map((s) => [s.id, s]));
  const place = (table) =>
    db
      .prepare(`SELECT id, name, schedule_id FROM ${table} WHERE tenant_id = ? ORDER BY name COLLATE NOCASE`)
      .all(tenant.id)
      .map((r) => {
        const s = (r.schedule_id && byId.get(r.schedule_id)) || account;
        return { id: r.id, name: r.name, schedule_id: s.id, schedule: s.name, open: s.open, reason: s.reason, routes: s.routes };
      });
  return { at: at.toISOString(), account, schedules, sites: place('sites'), departments: place('departments') };
}
