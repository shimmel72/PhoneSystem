import { db } from '../db/index.js';
import { localDate } from './billing.js';

/**
 * Call queues.
 *
 * A queue is the most configurable thing on a phone system, and nearly every
 * option is a trade between the caller's patience and the agents' time. This
 * module owns the vocabulary and the rules about which combinations make
 * sense; routes/queues.js owns the HTTP shape, and the ast_queues view in
 * schema.sql translates our names into app_queue's.
 *
 * Two things it deliberately does not own. The queue itself lives in
 * Asterisk -- app_queue does the holding, the strategy and the announcements,
 * and reimplementing that would be worse in every way. And the *history*
 * lives in queue_calls, written from app_queue's own events, so the numbers
 * on screen are the switch's rather than a second count that drifts.
 */

// -------------------------------------------------------------- vocabulary ---

/**
 * How the queue picks who to ring. The descriptions are the ones the UI
 * shows, because "rrmemory" tells nobody anything.
 */
export const STRATEGIES = {
  ringall: 'Ring every free agent at once',
  leastrecent: 'The agent who has been idle longest',
  fewestcalls: 'The agent who has taken the fewest calls',
  random: 'Any free agent, at random',
  rrmemory: 'Round robin, remembering where it got to',
  rrordered: 'Round robin, in the configured order',
  linear: 'Always from the top of the list, in penalty order',
  wrandom: 'Random, weighted by penalty',
};

/** What a caller arriving at a queue with nobody able to take the call does. */
export const JOIN_EMPTY = {
  yes: 'Always let them wait',
  no: 'Send them to the overflow instead',
  strict: 'Send them on unless an agent could realistically answer',
  loose: 'Let them wait unless every agent is paused or invalid',
  unavail: 'Send them on only when no agent is reachable at all',
};

export const LEAVE_WHEN_EMPTY = {
  no: 'Let them keep waiting',
  yes: 'Send them to the overflow',
  strict: 'Send them on unless an agent could realistically answer',
  loose: 'Send them on only when every agent is gone',
};

export const ANNOUNCE_POSITION = {
  no: 'Never',
  yes: 'Always',
  limit: 'Only while within the position limit',
  more: 'Say "more than N" past the limit',
};

export const ANNOUNCE_HOLD_TIME = { no: 'Never', yes: 'Every time', once: 'Once, on joining' };

export const AUTOPAUSE = {
  no: 'Never',
  yes: 'Pause them in this queue',
  all: 'Pause them in every queue they are in',
};

export const OVERFLOW_TYPES = ['voicemail', 'extension', 'ring_group', 'queue', 'hangup'];

/**
 * Combinations that are accepted by app_queue and do not do what whoever set
 * them almost certainly meant. Returned as warnings rather than refusals --
 * they are legal, and somebody may want them -- but they are the ones worth
 * saying out loud.
 */
export function configWarnings(queue, memberCount = 0) {
  const warnings = [];

  if (Number(queue.announce_frequency) > 0 && Number(queue.announce_frequency) < Number(queue.min_announce_frequency)) {
    warnings.push(
      `Announcements are set to repeat every ${queue.announce_frequency}s but the minimum gap is ${queue.min_announce_frequency}s, so the shorter one is ignored.`,
    );
  }
  if (queue.announce_position === 'limit' && !Number(queue.announce_position_limit)) {
    warnings.push('Position is announced "within the limit" but no limit is set, so it is always announced.');
  }
  if (Number(queue.periodic_announce_frequency) > 0 && !queue.periodic_announce) {
    warnings.push('A periodic announcement is scheduled but no sound file is set, so nothing will play.');
  }
  if (queue.overflow_type !== 'hangup' && !queue.overflow_id) {
    warnings.push(
      `Callers who wait past ${queue.max_wait}s have nowhere to go: pick where the overflow sends them, or they are simply hung up on.`,
    );
  }
  if (!memberCount) {
    warnings.push('No agents are in this queue, so nothing will ever answer it.');
  }
  if (Number(queue.timeout) > Number(queue.max_wait)) {
    warnings.push(
      `Each agent rings for ${queue.timeout}s but the whole queue gives up after ${queue.max_wait}s, so not every agent will be tried.`,
    );
  }
  if (queue.strategy === 'ringall' && Number(queue.penalty_limit) > 0) {
    warnings.push('Ring-all rings everybody at once, so the penalty limit has no effect.');
  }
  if (Number(queue.wrapup_time) >= Number(queue.max_wait)) {
    warnings.push('Wrap-up is as long as the queue timeout, so an agent may never be offered a second call.');
  }
  return warnings;
}

// ----------------------------------------------------------------- members ---

export function membersOf(queueId) {
  return db
    .prepare(
      `SELECT m.*, e.number, e.display_name, e.status AS extension_status, e.user_id,
              u.name AS user_name, u.status AS user_status,
              (SELECT count(*) FROM devices d
                WHERE (d.extension_id = e.id OR d.hotdesk_extension_id = e.id) AND d.status = 'active'
                  AND d.kind != 'test_phone') AS device_count
         FROM queue_members m
         JOIN extensions e ON e.id = m.extension_id
         LEFT JOIN users u ON u.id = e.user_id
        WHERE m.queue_id = ?
        ORDER BY m.penalty, m.position, e.number`,
    )
    .all(Number(queueId));
}

/**
 * Agents grouped by penalty, which is how the queue actually behaves: it
 * exhausts one tier before touching the next. Presenting a flat list hides
 * the only thing penalties do.
 */
export function tiersOf(queueId) {
  const tiers = new Map();
  for (const m of membersOf(queueId)) {
    if (!tiers.has(m.penalty)) tiers.set(m.penalty, []);
    tiers.get(m.penalty).push(m);
  }
  return [...tiers.entries()]
    .sort(([a], [b]) => a - b)
    .map(([penalty, members]) => ({
      penalty,
      members,
      // An agent with no registered device cannot be reached, and a paused
      // one will not be -- so a tier can be full of people and still answer
      // nothing.
      available: members.filter((m) => !m.paused && m.device_count > 0).length,
    }));
}

/**
 * Can this queue answer a call right now? The question behind most "the
 * queue is broken" reports, and it is nearly always one of these three.
 */
export function readiness(queueId) {
  const members = membersOf(queueId);
  // Somebody whose login is switched off is not in the switch's queue at all
  // (queue-config.js), so they are no more reachable than a switched-off line.
  const reachable = members.filter((m) => m.device_count > 0 && m.extension_status === 'active' && (!m.user_id || m.user_status === 'active'));
  const available = reachable.filter((m) => !m.paused);
  return {
    agents: members.length,
    reachable: reachable.length,
    available: available.length,
    paused: reachable.length - available.length,
    unreachable: members.length - reachable.length,
    ready: available.length > 0,
    reason: available.length
      ? null
      : !members.length
        ? 'no agents are in this queue'
        : !reachable.length
          ? 'no agent has a registered device'
          : 'every agent is paused',
  };
}

// ------------------------------------------------------------------- stats ---

/**
 * Calls that have not ended, or whose ending the portal never heard. Left out
 * of every figure: a caller still on hold has not been answered or abandoned
 * yet, and counting them as either would move the service level while they
 * wait.
 */
const UNSETTLED = "'waiting', 'unknown'";

/**
 * How the queue has actually been performing.
 *
 * Service level is the figure a contact centre is judged on: the share of
 * calls answered inside the queue's own target. Abandoned calls count
 * against it -- excluding them flatters the number by hiding exactly the
 * callers who gave up waiting, which is the thing being measured.
 */
export function stats(queueId, { days = 7 } = {}) {
  const queue = db.prepare('SELECT * FROM queues WHERE id = ?').get(Number(queueId));
  if (!queue) return null;

  const row = db
    .prepare(
      `SELECT count(*) AS offered,
              coalesce(sum(CASE WHEN outcome='answered'  THEN 1 ELSE 0 END),0) AS answered,
              coalesce(sum(CASE WHEN outcome='abandoned' THEN 1 ELSE 0 END),0) AS abandoned,
              coalesce(sum(CASE WHEN outcome NOT IN ('answered','abandoned') THEN 1 ELSE 0 END),0) AS overflowed,
              coalesce(sum(CASE WHEN outcome='answered' AND wait_seconds <= ? THEN 1 ELSE 0 END),0) AS within_sla,
              coalesce(round(avg(CASE WHEN outcome='answered' THEN wait_seconds END),0),0) AS avg_wait,
              coalesce(max(wait_seconds),0) AS longest_wait,
              coalesce(round(avg(CASE WHEN outcome='answered' THEN talk_seconds END),0),0) AS avg_talk,
              coalesce(sum(talk_seconds),0) AS talk_seconds
         FROM queue_calls
        WHERE queue_id = ? AND entered_at >= datetime('now', ?) AND outcome NOT IN (${UNSETTLED})`,
    )
    .get(queue.service_level, Number(queueId), `-${Number(days)} days`);

  return {
    ...row,
    days: Number(days),
    service_level: queue.service_level,
    // Against everything offered, not just what was answered.
    service_level_pct: row.offered ? Math.round((row.within_sla / row.offered) * 100) : null,
    answer_rate_pct: row.offered ? Math.round((row.answered / row.offered) * 100) : null,
    abandon_rate_pct: row.offered ? Math.round((row.abandoned / row.offered) * 100) : null,
  };
}

/** Per-agent totals, so "who is carrying this queue" is answerable. */
export function agentStats(queueId, { days = 7 } = {}) {
  return db
    .prepare(
      `SELECT c.extension_id, c.agent_number, e.display_name,
              count(*) AS answered,
              coalesce(round(avg(c.talk_seconds),0),0) AS avg_talk,
              coalesce(sum(c.talk_seconds),0) AS talk_seconds,
              coalesce(round(avg(c.wait_seconds),0),0) AS avg_wait
         FROM queue_calls c
         LEFT JOIN extensions e ON e.id = c.extension_id
        WHERE c.queue_id = ? AND c.outcome = 'answered'
          AND c.entered_at >= datetime('now', ?)
        GROUP BY c.extension_id, c.agent_number, e.display_name
        ORDER BY answered DESC`,
    )
    .all(Number(queueId), `-${Number(days)} days`);
}

/** Volume by hour of day -- what staffing decisions are actually made on. */
export function hourlyVolume(queueId, { days = 7 } = {}) {
  return db
    .prepare(
      `SELECT cast(strftime('%H', entered_at) AS INTEGER) AS hour,
              count(*) AS offered,
              coalesce(sum(CASE WHEN outcome='abandoned' THEN 1 ELSE 0 END),0) AS abandoned,
              coalesce(round(avg(wait_seconds),0),0) AS avg_wait
         FROM queue_calls
        WHERE queue_id = ? AND entered_at >= datetime('now', ?) AND outcome NOT IN (${UNSETTLED})
        GROUP BY hour ORDER BY hour`,
    )
    .all(Number(queueId), `-${Number(days)} days`);
}

// ----------------------------------------------------------- spreadsheets ---

/**
 * The same figures a day at a time, for a spreadsheet: one row for each of
 * the account's own days that had a call. Over the same window and with the
 * same calls left out as stats(), so its columns add up to the screen.
 */
export function dailyFigures(queueId, { days = 7 } = {}) {
  const queue = db
    .prepare('SELECT q.service_level, t.timezone FROM queues q JOIN tenants t ON t.id = q.tenant_id WHERE q.id = ?')
    .get(Number(queueId));
  if (!queue) return [];
  const rows = db
    .prepare(
      // The database reads the time, because it is written in two forms.
      `SELECT cast(strftime('%s', entered_at) AS INTEGER) AS at, outcome, wait_seconds, talk_seconds FROM queue_calls
        WHERE queue_id = ? AND entered_at >= datetime('now', ?) AND outcome NOT IN (${UNSETTLED})
        ORDER BY entered_at`,
    )
    .iterate(Number(queueId), `-${Number(days)} days`);
  const byDay = new Map();
  for (const r of rows) {
    const day = localDate(queue.timezone, new Date(r.at * 1000));
    if (!byDay.has(day)) {
      byDay.set(day, { day, offered: 0, answered: 0, abandoned: 0, overflowed: 0, within_sla: 0, longest_wait: 0, wait: 0, talk_seconds: 0 });
    }
    const d = byDay.get(day);
    d.offered += 1;
    d.talk_seconds += r.talk_seconds;
    d.longest_wait = Math.max(d.longest_wait, r.wait_seconds);
    if (r.outcome === 'answered') {
      d.answered += 1;
      d.wait += r.wait_seconds;
      if (r.wait_seconds <= queue.service_level) d.within_sla += 1;
    } else if (r.outcome === 'abandoned') d.abandoned += 1;
    else d.overflowed += 1;
  }
  return [...byDay.values()].map(({ wait, ...d }) => ({ ...d, avg_wait: d.answered ? Math.round(wait / d.answered) : 0 }));
}
