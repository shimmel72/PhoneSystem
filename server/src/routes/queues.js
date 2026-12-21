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
import {
  STRATEGIES, JOIN_EMPTY, LEAVE_WHEN_EMPTY, ANNOUNCE_POSITION, ANNOUNCE_HOLD_TIME, AUTOPAUSE,
  OVERFLOW_TYPES, configWarnings, membersOf, tiersOf, readiness, stats, agentStats, hourlyVolume,
} from '../services/queues.js';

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
        waiting_today: db
          .prepare(
            `SELECT count(*) AS n FROM queue_calls
              WHERE queue_id = ? AND entered_at >= datetime('now','-1 day')`,
          )
          .get(q.id).n,
      })),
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

    audit(req, {
      action: body.paused ? 'queue.agent_paused' : 'queue.agent_resumed',
      entity: 'queue',
      entityId: queue.id,
      tenantId: queue.tenant_id,
      detail: { queue: queue.name, extension: extension.number, reason: body.reason ?? '' },
    });
    res.json({ data: { members: membersOf(queue.id), ...readiness(queue.id) } });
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

function loadQueue(req) {
  const queue = db.prepare('SELECT * FROM queues WHERE id = ?').get(Number(req.params.id));
  if (!queue) throw new HttpError(404, 'Queue not found');
  req.scope.assertTenant(queue.tenant_id);
  return queue;
}
