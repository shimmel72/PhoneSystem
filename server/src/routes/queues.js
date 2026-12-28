import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse, optionalId } from '../lib/http.js';
import { isPlainUser, ownLineIds } from '../lib/own-lines.js';
import { audit } from '../lib/audit.js';
import { assertTenantServed } from '../lib/service.js';
import { assertNumberFree, releaseNumbers } from '../lib/numbering.js';
import { numbersPointingAt } from '../lib/did-destination.js';
import { requireCustomerAdmin } from './extensions.js';
import { asterisk } from '../services/asterisk.js';
import { configurationTouched } from '../services/auto-apply.js';
import { SPY_MODES, PAUSE_REASONS } from '../services/queue-dialplan.js';
import { wallboard, monitoringAdvice, mayMonitor, offeredToday } from '../services/queue-live.js';
import { QUEUE_MEDIA, assertMediaRefs, brokenRefs } from '../services/media.js';
import {
  STRATEGIES, JOIN_EMPTY, LEAVE_WHEN_EMPTY, ANNOUNCE_POSITION, ANNOUNCE_HOLD_TIME, AUTOPAUSE,
  OVERFLOW_TYPES, configWarnings, membersOf, tiersOf, readiness, stats, agentStats, hourlyVolume,
  dailyFigures,
} from '../services/queues.js';
import { csvRow } from '../lib/csv.js';

export const router = Router();

/**
 * Call queues.
 *
 * Queues moved out of /routing when they grew past what a shared three-field
 * form could express. Ring groups and IVRs are still there; a queue has the
 * whole of app_queue's option surface behind it and needed its own resource.
 *
 * Agents are rows rather than a list of numbers, because an agent has state:
 * a penalty deciding when they are reached and whether they are paused. Both
 * change during a shift, which is why pausing is its own endpoint that a
 * supervisor -- or the agent themselves -- can call without editing the queue.
 */

const queueSchema = z.object({
  name: z.string().min(1, 'Name is required'),
  number: z.string().regex(/^\d{2,6}$/, 'Use 2-6 digits'),
  description: z.string().max(500).optional(),

  strategy: z.enum(Object.keys(STRATEGIES)).optional(),
  timeout: z.coerce.number().int().min(5).max(300).optional(),
  retry: z.coerce.number().int().min(0).max(60).optional(),
  wrapup_time: z.coerce.number().int().min(0).max(600).optional(),
  ring_in_use: z.coerce.boolean().optional(),
  autofill: z.coerce.boolean().optional(),
  member_delay: z.coerce.number().int().min(0).max(30).optional(),
  penalty_limit: z.coerce.number().int().min(0).max(50).optional(),

  music_class: z.string().max(80).optional(),
  join_announce: z.string().max(160).optional(),
  announce_position: z.enum(Object.keys(ANNOUNCE_POSITION)).optional(),
  announce_position_limit: z.coerce.number().int().min(0).max(100).optional(),
  announce_hold_time: z.enum(Object.keys(ANNOUNCE_HOLD_TIME)).optional(),
  announce_frequency: z.coerce.number().int().min(0).max(600).optional(),
  min_announce_frequency: z.coerce.number().int().min(5).max(600).optional(),
  announce_round_seconds: z.coerce.number().int().min(0).max(60).optional(),
  periodic_announce: z.string().max(160).optional(),
  periodic_announce_frequency: z.coerce.number().int().min(0).max(1800).optional(),
  agent_announce: z.string().max(160).optional(),
  report_hold_time: z.coerce.boolean().optional(),

  max_wait: z.coerce.number().int().min(0).max(7200).optional(),
  max_callers: z.coerce.number().int().min(0).max(500).optional(),
  join_empty: z.enum(Object.keys(JOIN_EMPTY)).optional(),
  leave_when_empty: z.enum(Object.keys(LEAVE_WHEN_EMPTY)).optional(),
  service_level: z.coerce.number().int().min(0).max(3600).optional(),
  weight: z.coerce.number().int().min(0).max(100).optional(),

  overflow_type: z.enum(OVERFLOW_TYPES).optional(),
  overflow_id: optionalId(),

  autopause: z.enum(Object.keys(AUTOPAUSE)).optional(),
  autopause_delay: z.coerce.number().int().min(0).max(3600).optional(),
  record_calls: z.coerce.boolean().optional(),

  status: z.enum(['active', 'disabled']).optional(),
  tenant_id: z.coerce.number().optional(),
});

const BOOLEANS = ['ring_in_use', 'autofill', 'report_hold_time', 'record_calls'];

/** The option vocabulary, so the UI never hard-codes a second copy of it. */
router.get(
  '/options',
  wrap(async (_req, res) => {
    res.json({
      data: {
        strategies: STRATEGIES,
        join_empty: JOIN_EMPTY,
        leave_when_empty: LEAVE_WHEN_EMPTY,
        announce_position: ANNOUNCE_POSITION,
        announce_hold_time: ANNOUNCE_HOLD_TIME,
        autopause: AUTOPAUSE,
        overflow_types: OVERFLOW_TYPES,
      },
    });
  }),
);

/**
 * Supervisor monitoring for the account: whether it is on, and what the law
 * may ask of it where the account's phones are. Anyone on the account may
 * read it -- the wallboard shows the buttons from it -- and only an account
 * administrator may change it.
 */
router.get(
  '/monitoring',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    res.json({
      data: {
        enabled: Boolean(tenant.monitoring_enabled),
        can_monitor: mayMonitor(req, tenant.id),
        codes: Object.fromEntries(Object.entries(SPY_MODES).map(([k, m]) => [k, m.code])),
        advice: monitoringAdvice(tenant.id),
      },
    });
  }),
);

/**
 * A yes or no that means what it says. z.coerce.boolean() turns the string
 * "false" into true, so an API client switching monitoring *off* that way
 * switched it on.
 */
const strictBool = z.preprocess(
  (v) => (v === 'true' || v === '1' || v === 1 ? true : v === 'false' || v === '0' || v === 0 ? false : v),
  z.boolean({ message: 'Use true or false' }),
);

const monitoringSchema = z.object({
  enabled: strictBool,
  // Switching it on is a statement that the account has dealt with notice and
  // consent; the screen asks for it in so many words.
  acknowledge_consent: strictBool.optional(),
  tenant_id: z.coerce.number().optional(),
});

router.put(
  '/monitoring',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    assertTenantServed(tenant, 'change call monitoring');
    requireAccountAdmin(req, tenant.id);
    const body = parse(monitoringSchema, req.body);
    if (body.enabled && !body.acknowledge_consent) {
      throw new HttpError(
        422,
        'Tick the box to confirm the people on these calls are told they may be monitored, where the law asks for it, then save again.',
      );
    }
    db.prepare('UPDATE tenants SET monitoring_enabled = ? WHERE id = ?').run(body.enabled ? 1 : 0, tenant.id);
    audit(req, {
      action: body.enabled ? 'queue.monitoring_enabled' : 'queue.monitoring_disabled',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: { consent_acknowledged: Boolean(body.acknowledge_consent) },
    });
    configurationTouched();
    const after = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenant.id);
    res.json({
      data: {
        enabled: Boolean(after.monitoring_enabled),
        can_monitor: mayMonitor(req, tenant.id),
        codes: Object.fromEntries(Object.entries(SPY_MODES).map(([k, m]) => [k, m.code])),
        advice: monitoringAdvice(tenant.id),
      },
    });
  }),
);

router.get(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const rows = db
      .prepare('SELECT * FROM queues WHERE tenant_id = ? ORDER BY number').all(tenant.id);
    // The outside numbers that ring each queue, the same way the routing page
    // gets them for menus and ring groups. One query for the list.
    const byQueue = numbersPointingAt(tenant.id, 'queue');
    res.json({
      did_type: 'queue',
      data: rows.map((q) => ({
        ...q,
        ...readiness(q.id),
        numbers: byQueue.get(q.id) ?? [],
        // Cheap enough per row, and it is the number people scan the list
        // for -- a queue nobody can answer looks identical otherwise.
        // The name is from before it was this; the count is the wallboard's.
        waiting_today: offeredToday(q.id, tenant.timezone),
      })),
    });
  }),
);

/** How far back a figure is asked for: what the screen offers, and at most a quarter. */
const daysAsked = (req) => Math.min(Math.max(1, Math.floor(Number(req.query.days)) || 7), 90);

/** Sends rows as a spreadsheet, and records that somebody took them. */
function sendCsv(req, res, { filename, rows, action, tenantId, entityId, detail }) {
  audit(req, { action, entity: 'queue', entityId, tenantId, detail: { ...detail, rows: rows.length - 1 } });
  res
    .type('text/csv; charset=utf-8')
    .set('content-disposition', `attachment; filename="${filename}"`)
    .set('cache-control', 'no-store')
    .send(`${rows.map(csvRow).join('\r\n')}\r\n`);
}

const today = () => new Date().toISOString().slice(0, 10);
const pct = (v) => (v === null || v === undefined ? '' : v);

/**
 * Every queue of the account over a period, one row each: the figures the
 * Performance tab shows a queue at a time. Before /:id, which would take
 * the name for a queue's id.
 */
router.get(
  '/export.csv',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const days = daysAsked(req);
    const rows = [[
      'Queue', 'Name', 'Days', 'Calls offered', 'Answered', 'Gave up', 'Sent elsewhere', 'Answered in target',
      'Target (s)', 'Service level (%)', 'Answer rate (%)', 'Gave up (%)', 'Average wait (s)', 'Longest wait (s)',
      'Average talk (s)', 'Total talk (s)',
    ]];
    for (const q of db.prepare('SELECT id, number, name FROM queues WHERE tenant_id = ? ORDER BY number').all(tenant.id)) {
      const s = stats(q.id, { days });
      rows.push([
        q.number, q.name, days, s.offered, s.answered, s.abandoned, s.overflowed, s.within_sla, s.service_level,
        pct(s.service_level_pct), pct(s.answer_rate_pct), pct(s.abandon_rate_pct), s.avg_wait, s.longest_wait,
        s.avg_talk, s.talk_seconds,
      ]);
    }
    sendCsv(req, res, { filename: `queues-${days}-days-${today()}.csv`, rows, action: 'queues.exported', tenantId: tenant.id, detail: { days } });
  }),
);

/** What became of a call, in the words the screens use. */
const OUTCOME = {
  answered: 'Answered', abandoned: 'Gave up', timeout: 'Waited too long', full: 'Queue was full',
  joinempty: 'Nobody to answer', leaveempty: 'Agents left', waiting: 'Waiting', unknown: 'Not known',
};

/** As many calls as one file takes; more is asked for in shorter periods. */
const CALLS_LIMIT = 50_000;

/**
 * One queue's figures as a spreadsheet: by day, by agent, by hour, or the
 * calls themselves -- `what` says which, `days` how far back.
 *
 * The same rows the screen may show this person and no others: a plain
 * user's agents and calls are their own lines (lib/own-lines.js).
 */
router.get(
  '/:id/export.csv',
  wrap(async (req, res) => {
    const queue = loadQueue(req);
    const days = daysAsked(req);
    const { what } = parse(z.object({ what: z.enum(['days', 'agents', 'hours', 'calls']).default('days') }), { what: req.query.what || undefined });
    const mine = isPlainUser(req) ? ownLineIds(req.user.id, queue.tenant_id) : null;
    let rows;
    if (what === 'days') {
      rows = [
        ['Day', 'Calls offered', 'Answered', 'Gave up', 'Sent elsewhere', 'Answered in target', 'Target (s)', 'Average wait (s)', 'Longest wait (s)', 'Total talk (s)'],
        ...dailyFigures(queue.id, { days }).map((d) => [
          d.day, d.offered, d.answered, d.abandoned, d.overflowed, d.within_sla, queue.service_level, d.avg_wait, d.longest_wait, d.talk_seconds,
        ]),
      ];
    } else if (what === 'agents') {
      rows = [
        ['Extension', 'Agent', 'Answered', 'Average talk (s)', 'Total talk (s)', 'Average wait of their callers (s)'],
        ...agentStats(queue.id, { days })
          .filter((a) => !mine || mine.includes(a.extension_id))
          .map((a) => [a.agent_number, a.display_name ?? '', a.answered, a.avg_talk, a.talk_seconds, a.avg_wait]),
      ];
    } else if (what === 'hours') {
      rows = [
        ['Hour (UTC)', 'Calls offered', 'Gave up', 'Average wait (s)'],
        ...hourlyVolume(queue.id, { days }).map((h) => [`${String(h.hour).padStart(2, '0')}:00`, h.offered, h.abandoned, h.avg_wait]),
      ];
    } else {
      const own = !mine ? '1=1' : mine.length ? `c.extension_id IN (${mine.map(() => '?').join(',')})` : '0=1';
      rows = [
        ['Entered (UTC)', 'Caller', 'Caller name', 'Outcome', 'Waited (s)', 'Talked (s)', 'Extension', 'Agent', 'Place in line'],
        ...db
          .prepare(
            `SELECT c.*, e.display_name AS agent_name FROM queue_calls c LEFT JOIN extensions e ON e.id = c.extension_id
              WHERE c.queue_id = ? AND c.entered_at >= datetime('now', ?) AND ${own}
              ORDER BY c.entered_at DESC, c.id DESC LIMIT ${CALLS_LIMIT}`,
          )
          .all(queue.id, `-${days} days`, ...(mine ?? []))
          .map((c) => [
            String(c.entered_at).replace(/T(.{8}).*/, ' $1'), c.caller_num, c.caller_name, OUTCOME[c.outcome] ?? c.outcome, c.wait_seconds, c.talk_seconds,
            c.agent_number, c.agent_name ?? '', c.position,
          ]),
      ];
    }
    sendCsv(req, res, {
      filename: `queue-${queue.number}-${what}-${today()}.csv`,
      rows,
      action: 'queue.exported',
      tenantId: queue.tenant_id,
      entityId: queue.id,
      detail: { queue: queue.name, what, days },
    });
  }),
);

router.get(
  '/:id',
  wrap(async (req, res) => {
    const queue = loadQueue(req);
    const members = membersOf(queue.id);
    res.json({
      data: {
        ...queue,
        members,
        tiers: tiersOf(queue.id),
        ...readiness(queue.id),
        // Legal settings that will not do what somebody meant. Answered by
        // the API so the form and the dialplan agree on what is odd.
        warnings: configWarnings(queue, members.length),
        overflow_label: overflowLabel(queue),
        // Uploaded files this queue names that are no longer there. The
        // queue plays on without them; the screen says so.
        media_problems: brokenRefs(queue.tenant_id, QUEUE_MEDIA, queue),
      },
    });
  }),
);

router.get(
  '/:id/stats',
  wrap(async (req, res) => {
    const queue = loadQueue(req);
    const days = Math.min(Number(req.query.days) || 7, 90);
    res.json({
      data: {
        ...stats(queue.id, { days }),
        // Per-person figures are each person's own to see, for a plain user.
        agents: isPlainUser(req)
          ? agentStats(queue.id, { days }).filter((a) => ownLineIds(req.user.id, queue.tenant_id).includes(a.extension_id))
          : agentStats(queue.id, { days }),
        hourly: hourlyVolume(queue.id, { days }),
      },
    });
  }),
);

/**
 * The wallboard: who is waiting and for how long, what each agent is doing,
 * and today's figures. Live from the switch when it is connected; from the
 * portal's own record of the queue when it is not, and said so.
 */
router.get(
  '/:id/live',
  wrap(async (req, res) => {
    const queue = loadQueue(req);
    res.json({ data: await wallboard(req, queue) });
  }),
);

/**
 * Listen to, whisper to, or barge into an agent's call. The supervisor's own
 * phone rings first; answering it connects them.
 *
 * Only an account administrator, or somebody given the supervisor permission,
 * of *this* account -- never staff of the reseller or the platform, and never
 * across accounts -- and only while the account has monitoring switched on.
 * Every request is in the activity log, whether or not the phone is answered.
 */
const monitorSchema = z.object({
  extension_id: z.coerce.number().int().positive(),
  mode: z.enum(Object.keys(SPY_MODES)),
  // Which of the supervisor's own lines should ring; their first if not said.
  from_extension_id: z.coerce.number().int().positive().optional(),
});

router.post(
  '/:id/monitor',
  wrap(async (req, res) => {
    const queue = loadQueue(req);
    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(queue.tenant_id);
    assertTenantServed(tenant, 'monitor a call');
    if (!mayMonitor(req, tenant.id)) {
      throw new HttpError(403, 'Only an account administrator or a supervisor of this account can monitor calls.');
    }
    if (!tenant.monitoring_enabled) {
      throw new HttpError(409, 'Call monitoring is switched off for this account. An account administrator can switch it on above the wallboard.');
    }
    const body = parse(monitorSchema, req.body);
    const target = db
      .prepare("SELECT * FROM extensions WHERE id = ? AND tenant_id = ? AND status = 'active'")
      .get(body.extension_id, tenant.id);
    if (!target) throw new HttpError(404, 'Extension not found');
    const own = db
      .prepare("SELECT * FROM extensions WHERE tenant_id = ? AND user_id = ? AND status = 'active' ORDER BY number")
      .all(tenant.id, req.user.id);
    const from = body.from_extension_id ? own.find((e) => e.id === body.from_extension_id) : own[0];
    if (!from) {
      throw new HttpError(422, 'You need a phone line on this account to monitor from: the call rings your phone first.');
    }
    const mode = SPY_MODES[body.mode];
    let result;
    try {
      result = await asterisk().monitorCall({
        tenantId: tenant.id,
        supervisorNumber: from.number,
        targetNumber: target.number,
        mode: mode.label,
        letter: mode.letter,
      });
    } catch (err) {
      result = { success: false, message: err.message };
    }
    audit(req, {
      action: 'queue.monitoring_started',
      entity: 'extension',
      entityId: target.id,
      tenantId: tenant.id,
      detail: { mode: body.mode, target: target.number, from: from.number, queue: queue.number, via: 'portal', placed: Boolean(result?.success) },
    });
    if (!result?.success) {
      throw new HttpError(502, `The switch did not ring your phone: ${result?.message || 'no answer from the switch'}. Check that your phone is registered, then try again.`);
    }
    res.json({ data: { ringing: from.number, target: target.number, mode: body.mode } });
  }),
);

/** The calls themselves, for looking at a specific one somebody asked about. */
router.get(
  '/:id/calls',
  wrap(async (req, res) => {
    const queue = loadQueue(req);
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const where = ['c.queue_id = ?'];
    const params = [queue.id];
    if (req.query.outcome) (where.push('c.outcome = ?'), params.push(String(req.query.outcome)));
    // A plain user sees the queue calls their own lines answered, not who rang
    // the queue and which colleague took it (lib/own-lines.js).
    if (isPlainUser(req)) {
      const mine = ownLineIds(req.user.id, queue.tenant_id);
      where.push(mine.length ? `c.extension_id IN (${mine.map(() => '?').join(',')})` : '0=1');
      params.push(...mine);
    }

    res.json({
      data: db
        .prepare(
          `SELECT c.*, e.display_name AS agent_name
             FROM queue_calls c
             LEFT JOIN extensions e ON e.id = c.extension_id
            WHERE ${where.join(' AND ')}
            ORDER BY c.entered_at DESC LIMIT ?`,
        )
        .all(...params, limit),
    });
  }),
);

router.post(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    assertTenantServed(tenant, 'add a queue');
    requireCustomerAdmin(req);
    const body = parse(queueSchema, req.body);
    assertNumberFree(tenant.id, body.number);
    // Hold music and announcements named by an upload must be ones this
    // account has: a mistyped name is refused here, not found by a caller.
    assertMediaRefs(tenant.id, QUEUE_MEDIA, body);

    const fields = Object.keys(body).filter((k) => k !== 'tenant_id');
    const info = db
      .prepare(
        `INSERT INTO queues (tenant_id, ${fields.join(', ')})
         VALUES (?, ${fields.map(() => '?').join(', ')})`,
      )
      .run(tenant.id, ...fields.map((f) => coerce(f, body[f])));

    audit(req, {
      action: 'queue.created',
      entity: 'queue',
      entityId: info.lastInsertRowid,
      tenantId: tenant.id,
      detail: { name: body.name, number: body.number },
    });
    res.status(201).json({ data: db.prepare('SELECT * FROM queues WHERE id=?').get(info.lastInsertRowid) });
  }),
);

router.patch(
  '/:id',
  wrap(async (req, res) => {
    const queue = loadQueue(req);
    requireCustomerAdmin(req);
    const body = parse(queueSchema.partial(), req.body);
    assertMediaRefs(queue.tenant_id, QUEUE_MEDIA, body, queue);
    if (body.number && body.number !== queue.number) {
      assertNumberFree(queue.tenant_id, body.number, { table: 'queues', id: queue.id });
    }

    const fields = Object.keys(body).filter((k) => k !== 'tenant_id');
    if (!fields.length) throw new HttpError(400, 'Nothing to change');
    db.prepare(
      `UPDATE queues SET ${fields.map((f) => `${f} = ?`).join(', ')}, updated_at = datetime('now')
        WHERE id = ?`,
    ).run(...fields.map((f) => coerce(f, body[f])), queue.id);

    audit(req, {
      action: 'queue.updated',
      entity: 'queue',
      entityId: queue.id,
      tenantId: queue.tenant_id,
      detail: { name: queue.name, changed: fields },
    });
    const after = db.prepare('SELECT * FROM queues WHERE id=?').get(queue.id);
    res.json({ data: { ...after, warnings: configWarnings(after, membersOf(queue.id).length) } });
  }),
);

router.delete(
  '/:id',
  wrap(async (req, res) => {
    const queue = loadQueue(req);
    requireCustomerAdmin(req);
    // The number outlives what answered it: released, not deleted.
    releaseNumbers('queue', queue.id);
    db.prepare('DELETE FROM queues WHERE id = ?').run(queue.id);
    audit(req, {
      action: 'queue.deleted',
      entity: 'queue',
      entityId: queue.id,
      tenantId: queue.tenant_id,
      detail: { name: queue.name, number: queue.number },
    });
    res.json({ ok: true });
  }),
);

// ----------------------------------------------------------------- agents ---

const memberSchema = z.object({
  extension_id: z.coerce.number(),
  penalty: z.coerce.number().int().min(0).max(100).optional(),
  position: z.coerce.number().int().min(0).max(1000).optional(),
});

router.post(
  '/:id/members',
  wrap(async (req, res) => {
    const queue = loadQueue(req);
    requireCustomerAdmin(req);
    const body = parse(memberSchema, req.body);

    const extension = db
      .prepare('SELECT * FROM extensions WHERE id = ? AND tenant_id = ?')
      .get(body.extension_id, queue.tenant_id);
    // 404 across the boundary, as everywhere else: the id is not theirs to
    // confirm exists.
    if (!extension) throw new HttpError(404, 'Extension not found');
    // A disabled line has no service, so it cannot be an agent. app_queue
    // would count it as a member, offer it calls, and log every one as a
    // missed ring -- which drags the queue's stats down for a phone that was
    // switched off on purpose.
    if (extension.status !== 'active') {
      throw new HttpError(422, `Extension ${extension.number} is disabled, so it cannot take queue calls.`);
    }
    if (extension.user_id) {
      const holder = db.prepare('SELECT name, status FROM users WHERE id = ?').get(extension.user_id);
      if (holder && holder.status !== 'active') {
        throw new HttpError(
          422,
          `Extension ${extension.number} belongs to ${holder.name}, whose login is disabled -- ` +
            'they have no service, so they cannot take queue calls.',
        );
      }
    }

    const info = db
      .prepare(
        `INSERT INTO queue_members (queue_id, extension_id, penalty, position)
         VALUES (?,?,?,?)
         ON CONFLICT(queue_id, extension_id) DO UPDATE SET
           penalty = excluded.penalty, position = excluded.position`,
      )
      .run(queue.id, extension.id, body.penalty ?? 0, body.position ?? 0);

    audit(req, {
      action: info.changes ? 'queue.agent_added' : 'queue.agent_updated',
      entity: 'queue',
      entityId: queue.id,
      tenantId: queue.tenant_id,
      detail: { queue: queue.name, extension: extension.number, penalty: body.penalty ?? 0 },
    });
    res.json({ data: membersOf(queue.id) });
  }),
);

router.delete(
  '/:id/members/:extensionId',
  wrap(async (req, res) => {
    const queue = loadQueue(req);
    requireCustomerAdmin(req);
    const { changes } = db
      .prepare('DELETE FROM queue_members WHERE queue_id = ? AND extension_id = ?')
      .run(queue.id, Number(req.params.extensionId));
    if (!changes) throw new HttpError(404, 'That agent is not in this queue');
    audit(req, {
      action: 'queue.agent_removed',
      entity: 'queue',
      entityId: queue.id,
      tenantId: queue.tenant_id,
      detail: { queue: queue.name, extension_id: Number(req.params.extensionId) },
    });
    res.json({ data: membersOf(queue.id) });
  }),
);

/**
 * Pausing and unpausing.
 *
 * Its own endpoint, and deliberately not administrator-only: an agent going
 * on a break pauses themselves, several times a day. Making that an
 * administrative edit of the queue would mean either nobody does it -- and
 * calls ring an empty desk -- or everybody gets to edit the queue.
 */
const pauseSchema = z.object({
  paused: z.coerce.boolean(),
  reason: z.string().max(120).optional(),
  // What kind of pause, for the switch: logged out of the queue, or on a
  // break. A pause without one is a break, as it always was.
  state: z.enum(['logged_out', 'break']).optional(),
});

router.put(
  '/:id/members/:extensionId/pause',
  wrap(async (req, res) => {
    const queue = loadQueue(req);
    const body = parse(pauseSchema, req.body);
    const extensionId = Number(req.params.extensionId);

    const extension = db.prepare('SELECT * FROM extensions WHERE id = ?').get(extensionId);
    if (!extension || extension.tenant_id !== queue.tenant_id) {
      throw new HttpError(404, 'That agent is not in this queue');
    }
    // A plain user may pause themselves and nobody else.
    if (req.user.role === 'customer_user' && extension.user_id !== req.user.id) {
      throw new HttpError(403, 'You can only pause yourself');
    }

    const { changes } = db
      .prepare(
        `UPDATE queue_members
            SET paused = ?, paused_reason = ?, paused_at = CASE WHEN ? THEN datetime('now') ELSE NULL END
          WHERE queue_id = ? AND extension_id = ?`,
      )
      .run(body.paused ? 1 : 0, body.paused ? (body.reason ?? '') : '', body.paused ? 1 : 0, queue.id, extensionId);
    if (!changes) throw new HttpError(404, 'That agent is not in this queue');

    // And on the switch, where the pause actually decides who rings. Without
    // this the row changed and the phone kept ringing until the next time
    // app_queue happened to re-read its members -- which, with a queues.conf,
    // is never. Best effort: the agent's own key and the wallboard still
    // show the switch's answer if this does not land.
    const op = !body.paused ? 'available' : body.state ?? (body.reason === PAUSE_REASONS.logged_out ? 'logged_out' : 'break');
    let switched = null;
    try {
      switched = await asterisk().agentControl?.({
        tenantId: queue.tenant_id,
        queueNumber: queue.number,
        extNumber: extension.number,
        op,
      });
    } catch (err) {
      switched = { success: false, message: err.message };
    }

    audit(req, {
      action: body.paused ? 'queue.agent_paused' : 'queue.agent_resumed',
      entity: 'queue',
      entityId: queue.id,
      tenantId: queue.tenant_id,
      detail: { queue: queue.name, extension: extension.number, reason: body.reason ?? '', state: op },
    });
    res.json({
      data: {
        members: membersOf(queue.id),
        ...readiness(queue.id),
        // Additive: whether the switch took it. The page says so when not.
        switch_applied: Boolean(switched?.success),
        switch_message: switched?.success ? '' : String(switched?.message ?? ''),
      },
    });
  }),
);

// ------------------------------------------------------------------ utils ---

const coerce = (field, value) =>
  BOOLEANS.includes(field) ? (value ? 1 : 0) : (value ?? null);

function overflowLabel(queue) {
  if (queue.overflow_type === 'hangup') return 'Hang up';
  if (!queue.overflow_id) return 'Not set — callers are hung up on';
  const table = {
    voicemail: ['voicemail_boxes', 'mailbox'],
    extension: ['extensions', 'number'],
    ring_group: ['ring_groups', 'number'],
    queue: ['queues', 'number'],
  }[queue.overflow_type];
  if (!table) return queue.overflow_type;
  const row = db.prepare(`SELECT * FROM ${table[0]} WHERE id = ?`).get(queue.overflow_id);
  // A destination that has since been deleted is worth saying plainly: the
  // dialplan will fall through and the caller will be dropped.
  if (!row) return `${queue.overflow_type} that no longer exists`;
  return `${queue.overflow_type.replace('_', ' ')} ${row[table[1]]}${row.name ? ` (${row.name})` : ''}`;
}

/**
 * An administrator of this very account: a customer_admin whose own account
 * it is. Staff of the reseller or the platform administer accounts but are
 * not part of them, and switching monitoring on is the account's decision.
 */
function requireAccountAdmin(req, tenantId) {
  if (req.user.role !== 'customer_admin' || Number(req.user.tenant_id) !== Number(tenantId)) {
    throw new HttpError(403, "Only this account's own administrators can switch call monitoring on or off.");
  }
}

function loadQueue(req) {
  const queue = db.prepare('SELECT * FROM queues WHERE id = ?').get(Number(req.params.id));
  if (!queue) throw new HttpError(404, 'Queue not found');
  req.scope.assertTenant(queue.tenant_id);
  return queue;
}
