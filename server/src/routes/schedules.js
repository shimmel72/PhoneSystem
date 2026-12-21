import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse, optionalId } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { checkDestination, describeDestination } from '../lib/destinations.js';
import { requireCustomerAdmin } from './extensions.js';
import { asterisk } from '../services/asterisk.js';
import {
  TIME, ASSIGNABLE, DAY_NAMES, canonicalZone, closedRoutes, schedulesOf, scheduleById, hoursOf, holidaysOf, zoneOf, scheduleFor, openAt,
  assignmentsOf, assign, whoIsOpen,
} from '../services/schedules.js';

/**
 * Named opening-hours schedules (services/schedules.js): making them, their
 * week, holidays and special days, their open/closed button, giving them to
 * sites, departments, numbers, menus and queues, and "who is open now".
 *
 * Changing them is the account administrators' (and staff inside the
 * account), like every other routing change. Reading who is open now is for
 * everybody on the account: it is the question a receptionist asks.
 */
export const router = Router();

const tenantRow = (id) => db.prepare('SELECT * FROM tenants WHERE id = ?').get(Number(id));

function adminTenant(req) {
  const tenant = req.scope.resolveTenant(req);
  requireCustomerAdmin(req);
  return tenantRow(tenant.id);
}

const readTenant = (req) => tenantRow(req.scope.resolveTenant(req).id);

/** Where callers go while closed, as the after-hours setting takes it. */
const CLOSED_TYPES = ['', 'hangup', 'voicemail', 'extension', 'ring_group', 'queue', 'ivr', 'ai_receptionist'];

const scheduleSchema = z.object({
  name: z.string().trim().min(1, 'Give the schedule a name').max(60),
  // Empty: the account's own time zone, and it follows if that changes.
  timezone: z.string().max(64).optional(),
  closed_type: z.enum(CLOSED_TYPES).optional(),
  closed_id: optionalId(),
});

const daysSchema = z.object({
  days: z
    .array(
      z.object({
        weekday: z.coerce.number().int().min(0).max(6),
        open_time: z.string().regex(TIME, 'Use HH:MM'),
        close_time: z.string().regex(TIME, 'Use HH:MM'),
      }),
    )
    .max(7),
});

const flag = z
  .union([z.boolean(), z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1')])
  .optional();

const holidaySchema = z.object({
  name: z.string().trim().min(1, 'Name it, so the person editing this next year knows what it is').max(60),
  on_date: z.string().regex(/^(\d{4}-)?(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, 'Use MM-DD or YYYY-MM-DD'),
  // Real booleans, or the words: z.coerce.boolean would read "false" as true.
  recurring: flag,
  closed: flag,
  open_time: z.string().regex(/^(([01]\d|2[0-3]):[0-5]\d)?$/, 'Use HH:MM').optional(),
  close_time: z.string().regex(/^(([01]\d|2[0-3]):[0-5]\d)?$/, 'Use HH:MM').optional(),
  dest_type: z.enum(['', 'extension', 'ring_group', 'queue', 'ivr', 'voicemail', 'ai_receptionist']).optional(),
  dest_id: optionalId(),
});

function checkClosed(tenant, body) {
  if (body.timezone) {
    const zone = canonicalZone(body.timezone);
    if (!zone) throw new HttpError(422, `"${body.timezone}" is not a time zone name this server knows, such as America/Chicago`);
    // Stored as the zone database spells it, which is how the switch finds it.
    body.timezone = zone;
  }
  if (body.closed_type && body.closed_type !== 'hangup') {
    const why = checkDestination(tenant.id, { type: body.closed_type, id: body.closed_id });
    if (why) throw new HttpError(422, `Where callers go while closed: ${why}`);
  }
}

function describe(tenant, s, at = new Date()) {
  const now = openAt(tenant, s, at);
  return {
    ...s,
    zone: zoneOf(tenant, s),
    closed_label:
      s.closed_type === 'hangup'
        ? 'Say goodbye and hang up'
        : s.closed_type
          ? describeDestination(tenant.id, { type: s.closed_type, id: s.closed_id })
          : null,
    days: hoursOf(s.id),
    holidays: holidaysOf(s.id).map((h) => ({
      ...h,
      dest_label: h.dest_type ? describeDestination(tenant.id, { type: h.dest_type, id: h.dest_id }) : null,
    })),
    open_now: now.open,
    reason: now.reason,
    routes: closedRoutes(tenant, s),
    used_by: assignmentsOf(tenant.id, s.id),
  };
}

function mustFind(tenant, id) {
  const s = scheduleById(tenant.id, id);
  if (!s) throw new HttpError(404, 'Schedule not found');
  return s;
}

router.get(
  '/',
  wrap(async (req, res) => {
    const tenant = readTenant(req);
    res.json({
      data: {
        timezone: tenant.timezone || 'America/New_York',
        account: { night_mode: tenant.night_mode ?? 'auto', after_hours_type: tenant.after_hours_type ?? '' },
        schedules: schedulesOf(tenant.id).map((s) => describe(tenant, s)),
      },
    });
  }),
);

/** Who is open now: the account, each schedule, each site and department. */
router.get(
  '/now',
  wrap(async (req, res) => {
    const tenant = readTenant(req);
    res.json({ data: whoIsOpen(tenant) });
  }),
);

/**
 * Which schedule each number, menu and queue follows, and why: shown wherever
 * their routing is edited. Kept apart from those screens' own answers so
 * their shape does not change.
 */
router.get(
  '/applies',
  wrap(async (req, res) => {
    const tenant = readTenant(req);
    const out = { did: {}, ivr: {}, queue: {}, site: {}, department: {} };
    const rows = {
      did: db.prepare('SELECT id FROM dids WHERE tenant_id = ?').all(tenant.id),
      ivr: db.prepare('SELECT id FROM ivrs WHERE tenant_id = ?').all(tenant.id),
      queue: db.prepare('SELECT id FROM queues WHERE tenant_id = ?').all(tenant.id),
      site: db.prepare('SELECT id FROM sites WHERE tenant_id = ?').all(tenant.id),
      department: db.prepare('SELECT id FROM departments WHERE tenant_id = ?').all(tenant.id),
    };
    for (const [type, list] of Object.entries(rows)) {
      for (const { id } of list) {
        const got = scheduleFor(tenant, type, id);
        out[type][id] = {
          schedule_id: got.schedule?.id ?? null,
          name: got.schedule?.name ?? 'Account hours',
          via: got.via,
          via_label: got.via_label,
          own_schedule_id: got.via === 'own' ? got.schedule.id : null,
        };
      }
    }
    res.json({ data: out });
  }),
);

router.post(
  '/',
  wrap(async (req, res) => {
    const tenant = adminTenant(req);
    const body = parse(scheduleSchema, req.body ?? {});
    checkClosed(tenant, body);
    if (db.prepare('SELECT 1 FROM schedules WHERE tenant_id = ? AND name = ? COLLATE NOCASE').get(tenant.id, body.name)) {
      throw new HttpError(409, `There is already a schedule called ${body.name}`);
    }
    const info = db
      .prepare('INSERT INTO schedules (tenant_id, name, timezone, closed_type, closed_id) VALUES (?,?,?,?,?)')
      .run(tenant.id, body.name, body.timezone ?? '', body.closed_type ?? '', body.closed_type && body.closed_type !== 'hangup' ? body.closed_id ?? null : null);
    // A new schedule starts with the account's week, which is what somebody
    // making "Boston office" usually wants to change a little rather than
    // type from nothing.
    // An account with no hours of its own starts it at weekdays nine to five.
    const copied = db
      .prepare(
        `INSERT INTO schedule_hours (schedule_id, weekday, open_time, close_time, closed)
         SELECT ?, weekday, open_time, close_time, closed FROM business_hours WHERE tenant_id = ?`,
      )
      .run(info.lastInsertRowid, tenant.id).changes;
    if (!copied) {
      const add = db.prepare("INSERT INTO schedule_hours (schedule_id, weekday, open_time, close_time) VALUES (?, ?, '09:00', '17:00')");
      for (const d of [1, 2, 3, 4, 5]) add.run(info.lastInsertRowid, d);
    }
    audit(req, {
      action: 'schedule.created',
      entity: 'schedule',
      entityId: info.lastInsertRowid,
      tenantId: tenant.id,
      detail: { name: body.name, timezone: body.timezone ?? '' },
    });
    res.status(201).json({ data: describe(tenant, scheduleById(tenant.id, info.lastInsertRowid)) });
  }),
);

/** Gives a site, department, number, menu or queue a schedule, or puts it back on the account's hours. */
router.put(
  '/assign',
  wrap(async (req, res) => {
    const tenant = adminTenant(req);
    const body = parse(
      z.object({ type: z.enum(ASSIGNABLE), id: z.coerce.number().int().positive(), schedule_id: optionalId() }),
      req.body ?? {},
    );
    const s = body.schedule_id ? mustFind(tenant, body.schedule_id) : null;
    const done = assign(tenant.id, body.type, body.id, s?.id ?? null);
    if (!done) throw new HttpError(404, 'Not found on this account');
    audit(req, {
      action: 'schedule.assigned',
      entity: body.type,
      entityId: body.id,
      tenantId: tenant.id,
      detail: { schedule_id: s?.id ?? null, schedule: s?.name ?? 'Account hours', was: done.before.schedule_id ?? null },
    });
    const got = scheduleFor(tenant, body.type, body.id);
    res.json({
      data: { schedule_id: got.schedule?.id ?? null, name: got.schedule?.name ?? 'Account hours', via: got.via, via_label: got.via_label },
    });
  }),
);

router.put(
  '/:id',
  wrap(async (req, res) => {
    const tenant = adminTenant(req);
    const s = mustFind(tenant, req.params.id);
    const body = parse(scheduleSchema, req.body ?? {});
    checkClosed(tenant, body);
    const clash = db.prepare('SELECT id FROM schedules WHERE tenant_id = ? AND name = ? COLLATE NOCASE AND id != ?').get(tenant.id, body.name, s.id);
    if (clash) throw new HttpError(409, `There is already a schedule called ${body.name}`);
    const closedType = body.closed_type ?? s.closed_type;
    db.prepare('UPDATE schedules SET name = ?, timezone = ?, closed_type = ?, closed_id = ? WHERE id = ?').run(
      body.name,
      body.timezone ?? s.timezone,
      closedType,
      closedType && closedType !== 'hangup' ? (body.closed_type !== undefined ? body.closed_id ?? null : s.closed_id) : null,
      s.id,
    );
    audit(req, {
      action: 'schedule.changed',
      entity: 'schedule',
      entityId: s.id,
      tenantId: tenant.id,
      detail: { name: body.name, was: s.name, timezone: body.timezone ?? s.timezone, closed_type: closedType },
    });
    res.json({ data: describe(tenant, scheduleById(tenant.id, s.id)) });
  }),
);

router.delete(
  '/:id',
  wrap(async (req, res) => {
    const tenant = adminTenant(req);
    const s = mustFind(tenant, req.params.id);
    const used = assignmentsOf(tenant.id, s.id);
    const count = Object.values(used).reduce((n, list) => n + list.length, 0);
    // Removing it puts everything that followed it back on the account's
    // hours (the columns are ON DELETE SET NULL); said in the log so it can be
    // traced when somebody asks why Boston opened at nine again.
    db.transaction(() => {
      for (const table of ['sites', 'departments', 'dids', 'ivrs', 'queues']) {
        db.prepare(`UPDATE ${table} SET schedule_id = NULL WHERE tenant_id = ? AND schedule_id = ?`).run(tenant.id, s.id);
      }
      db.prepare('DELETE FROM schedules WHERE id = ?').run(s.id);
    })();
    if (s.override && s.override !== 'auto') {
      await asterisk().setNightMode(tenant.id, 'auto', s.id).catch(() => null);
    }
    audit(req, {
      action: 'schedule.removed',
      entity: 'schedule',
      entityId: s.id,
      tenantId: tenant.id,
      detail: { name: s.name, followed_by: count },
    });
    res.json({ ok: true });
  }),
);

/** The week, replaced whole, as the account's hours are (routes/tenants.js). */
router.put(
  '/:id/hours',
  wrap(async (req, res) => {
    const tenant = adminTenant(req);
    const s = mustFind(tenant, req.params.id);
    const { days } = parse(daysSchema, req.body ?? {});
    const seen = new Set();
    for (const d of days) {
      if (seen.has(d.weekday)) throw new HttpError(422, `${DAY_NAMES[d.weekday]} is listed twice`);
      seen.add(d.weekday);
      if (d.open_time >= d.close_time) {
        throw new HttpError(
          422,
          `${DAY_NAMES[d.weekday]}: closing at ${d.close_time} is not after opening at ${d.open_time}. ` +
            'Hours that run past midnight are not supported: close at 23:59 and open again at 00:00 the next day.',
        );
      }
    }
    db.transaction(() => {
      db.prepare('DELETE FROM schedule_hours WHERE schedule_id = ?').run(s.id);
      const add = db.prepare('INSERT INTO schedule_hours (schedule_id, weekday, open_time, close_time, closed) VALUES (?,?,?,?,0)');
      for (const d of days) add.run(s.id, d.weekday, d.open_time, d.close_time);
    })();
    audit(req, {
      action: 'schedule.hours_set',
      entity: 'schedule',
      entityId: s.id,
      tenantId: tenant.id,
      detail: { name: s.name, days: days.map((d) => `${DAY_NAMES[d.weekday].slice(0, 3)} ${d.open_time}-${d.close_time}`) },
    });
    res.json({ data: describe(tenant, s) });
  }),
);

router.post(
  '/:id/holidays',
  wrap(async (req, res) => {
    const tenant = adminTenant(req);
    const s = mustFind(tenant, req.params.id);
    const body = parse(holidaySchema, req.body ?? {});
    if (body.closed === false) {
      if (!body.open_time || !body.close_time) {
        throw new HttpError(422, 'A day that is not a full closure needs both an opening and a closing time');
      }
      if (body.open_time >= body.close_time) throw new HttpError(422, `Closing at ${body.close_time} is not after opening at ${body.open_time}`);
    }
    if (body.dest_type) {
      const why = checkDestination(tenant.id, { type: body.dest_type, id: body.dest_id });
      if (why) throw new HttpError(422, `Where callers go on ${body.name}: ${why}`);
    }
    // Month and day is what the switch matches on, so two entries for the
    // same day of the year would quietly shadow each other.
    const md = body.on_date.slice(-5);
    const same = holidaysOf(s.id).find((h) => String(h.on_date).slice(-5) === md);
    if (same) throw new HttpError(409, `${same.name} is already on ${md}. Remove it first.`);
    const info = db
      .prepare(
        `INSERT INTO schedule_holidays (schedule_id, name, on_date, recurring, closed, open_time, close_time, dest_type, dest_id)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        s.id,
        body.name,
        body.on_date,
        body.recurring || body.on_date.length === 5 ? 1 : 0,
        body.closed === false ? 0 : 1,
        body.closed === false ? body.open_time : '',
        body.closed === false ? body.close_time : '',
        body.dest_type ?? '',
        body.dest_type ? body.dest_id ?? null : null,
      );
    audit(req, {
      action: 'schedule.holiday_added',
      entity: 'schedule',
      entityId: s.id,
      tenantId: tenant.id,
      detail: { schedule: s.name, name: body.name, on_date: body.on_date, holiday_id: Number(info.lastInsertRowid) },
    });
    res.status(201).json({ data: describe(tenant, s) });
  }),
);

router.delete(
  '/:id/holidays/:holidayId',
  wrap(async (req, res) => {
    const tenant = adminTenant(req);
    const s = mustFind(tenant, req.params.id);
    const row = db.prepare('SELECT * FROM schedule_holidays WHERE id = ? AND schedule_id = ?').get(Number(req.params.holidayId), s.id);
    if (!row) throw new HttpError(404, 'Holiday not found');
    db.prepare('DELETE FROM schedule_holidays WHERE id = ?').run(row.id);
    audit(req, {
      action: 'schedule.holiday_removed',
      entity: 'schedule',
      entityId: s.id,
      tenantId: tenant.id,
      detail: { schedule: s.name, name: row.name, on_date: row.on_date },
    });
    res.json({ data: describe(tenant, s) });
  }),
);

/**
 * Open or close now, whatever the schedule says: written to the switch's own
 * database so it applies to the next call, as the account's button does.
 */
router.post(
  '/:id/override',
  wrap(async (req, res) => {
    const tenant = adminTenant(req);
    const s = mustFind(tenant, req.params.id);
    const { mode } = parse(z.object({ mode: z.enum(['auto', 'open', 'closed']) }), req.body ?? {});
    let pushed = { success: false, message: '' };
    try {
      pushed = await asterisk().setNightMode(tenant.id, mode, s.id);
    } catch (err) {
      pushed = { success: false, message: String(err.message ?? err).slice(0, 200) };
    }
    db.prepare('UPDATE schedules SET override = ? WHERE id = ?').run(mode, s.id);
    audit(req, {
      action: 'schedule.override',
      entity: 'schedule',
      entityId: s.id,
      tenantId: tenant.id,
      detail: { name: s.name, mode, pushed: pushed.success, message: pushed.message },
    });
    res.json({
      data: describe(tenant, scheduleById(tenant.id, s.id)),
      pushed: pushed.success,
      push_error: pushed.success ? null : pushed.message || 'the switch could not be reached',
    });
  }),
);

