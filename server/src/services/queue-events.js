import { db } from '../db/index.js';

/**
 * Queue history, written from what app_queue says happened.
 *
 * queue_calls is what the queue reports read -- calls offered, answered,
 * given up on, how long people waited and who answered -- and until this
 * existed nothing wrote it but the demo seed. Every real account's reports
 * were empty.
 *
 * One row per caller per queue, keyed on the caller's channel uniqueid:
 *
 *   QueueCallerJoin     the row, outcome 'waiting'
 *   AgentConnect        answered, with how long they waited and who took it
 *   AgentComplete       how long the conversation lasted
 *   QueueCallerAbandon  the caller hung up while waiting
 *   QueueResult         raised by the dialplan when Queue() returns without
 *                       an answer: timed out, full, nobody to take it. A
 *                       caller turned away at the door (full, joinempty)
 *                       never joined, so no other event mentions them; this
 *                       is the only way they are counted at all.
 *   QueueMemberPause    an agent paused or unpaused on the switch -- by a key
 *                       on their phone, by autopause, or by the portal --
 *                       mirrored onto queue_members so the portal agrees.
 *
 * Every write is conditional on the state it moves from, so an event seen
 * twice -- or seen again after the AMI connection comes back and the switch
 * is asked what is waiting -- changes nothing the second time.
 *
 * Nothing here throws to the caller: this runs on the AMI event loop that
 * also carries registrations and billing records (see AmiDriver#onEvent).
 */

/** The switch names a queue `<account slug>-<queue number>`; see queue-config.js. */
export function queueByName(name) {
  const text = String(name ?? '');
  if (!text) return null;
  return (
    db
      .prepare(
        `SELECT q.id, q.tenant_id, q.number, q.name
           FROM queues q JOIN tenants t ON t.id = q.tenant_id
          WHERE t.slug || '-' || q.number = ?`,
      )
      .get(text) ?? null
  );
}

/**
 * Which line an agent event is about, only ever inside the queue's own
 * account. The interface is the device that answered; the member name is the
 * extension number the generated file gives every member.
 */
export function agentLine(tenantId, iface, memberName) {
  const sip = String(iface ?? '').replace(/^PJSIP\//i, '');
  if (sip) {
    const byDevice = db
      .prepare(
        `SELECT e.id, e.number FROM devices d JOIN extensions e ON e.id = d.extension_id
          WHERE d.sip_username = ? AND e.tenant_id = ?`,
      )
      .get(sip, tenantId);
    if (byDevice) return byDevice;
  }
  const number = String(memberName ?? '').trim();
  if (/^\d{2,8}$/.test(number)) {
    return db.prepare('SELECT id, number FROM extensions WHERE tenant_id = ? AND number = ?').get(tenantId, number) ?? null;
  }
  return null;
}

const seconds = (v) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 0 && n < 86400 * 2 ? n : 0;
};
const text = (v, max = 80) => {
  const s = String(v ?? '').trim();
  return /^<?unknown>?$/i.test(s) ? '' : s.slice(0, max);
};

const OUTCOMES = {
  TIMEOUT: 'timeout',
  FULL: 'full',
  JOINEMPTY: 'joinempty',
  JOINUNAVAIL: 'joinempty',
  LEAVEEMPTY: 'leaveempty',
  LEAVEUNAVAIL: 'leaveempty',
};

function rowFor(queueId, uniqueid) {
  return db
    .prepare('SELECT * FROM queue_calls WHERE queue_id = ? AND uniqueid = ? ORDER BY id DESC LIMIT 1')
    .get(queueId, uniqueid);
}

/** A caller who is waiting, inserted once however often the switch says so. */
export function callerJoined(queue, { uniqueid, callerNum = '', callerName = '', position = 0, waitedSeconds = 0, reentry = true }) {
  if (!queue || !uniqueid) return false;
  // One row per visit. The same caller can come back into the same queue --
  // transferred back, or round a menu -- and that is a second visit once the
  // first has ended; while a row is still waiting, a repeated join is the
  // same visit seen twice.
  const latest = rowFor(queue.id, uniqueid);
  if (latest && latest.outcome === 'waiting') return false;
  if (latest && !reentry) return false;
  db.prepare(
    `INSERT INTO queue_calls (tenant_id, queue_id, uniqueid, caller_num, caller_name, entered_at, outcome, position)
     VALUES (?, ?, ?, ?, ?, datetime('now', ?), 'waiting', ?)`,
  ).run(queue.tenant_id, queue.id, uniqueid, text(callerNum), text(callerName), `-${seconds(waitedSeconds)} seconds`, Number(position) || 0);
  return true;
}

export function recordQueueEvent(e) {
  try {
    switch (e.Event) {
      case 'QueueCallerJoin': {
        callerJoined(queueByName(e.Queue), {
          uniqueid: e.Uniqueid,
          callerNum: e.CallerIDNum,
          callerName: e.CallerIDName,
          position: e.Position,
        });
        return;
      }
      case 'AgentConnect': {
        const queue = queueByName(e.Queue);
        if (!queue || !e.Uniqueid) return;
        callerJoined(queue, { uniqueid: e.Uniqueid, callerNum: e.CallerIDNum, callerName: e.CallerIDName, waitedSeconds: e.HoldTime, reentry: false });
        const line = agentLine(queue.tenant_id, e.Interface, e.MemberName);
        db.prepare(
          `UPDATE queue_calls SET outcome = 'answered', wait_seconds = ?, extension_id = ?, agent_number = ?
            WHERE id = (SELECT max(id) FROM queue_calls WHERE queue_id = ? AND uniqueid = ?) AND outcome = 'waiting'`,
        ).run(seconds(e.HoldTime), line?.id ?? null, line?.number ?? text(e.MemberName, 20), queue.id, e.Uniqueid);
        return;
      }
      case 'AgentComplete': {
        const queue = queueByName(e.Queue);
        if (!queue || !e.Uniqueid) return;
        const line = agentLine(queue.tenant_id, e.Interface, e.MemberName);
        // Answered as well, should the connect have been missed while the
        // portal was reconnecting: a completed call was a taken call.
        db.prepare(
          `UPDATE queue_calls
              SET talk_seconds = ?,
                  outcome = CASE WHEN outcome = 'waiting' THEN 'answered' ELSE outcome END,
                  wait_seconds = CASE WHEN outcome = 'waiting' THEN ? ELSE wait_seconds END,
                  extension_id = coalesce(extension_id, ?),
                  agent_number = CASE WHEN agent_number = '' THEN ? ELSE agent_number END
            WHERE id = (SELECT max(id) FROM queue_calls WHERE queue_id = ? AND uniqueid = ?) AND outcome IN ('waiting', 'answered')`,
        ).run(seconds(e.TalkTime), seconds(e.HoldTime), line?.id ?? null, line?.number ?? '', queue.id, e.Uniqueid);
        return;
      }
      case 'QueueCallerAbandon': {
        const queue = queueByName(e.Queue);
        if (!queue || !e.Uniqueid) return;
        db.prepare(
          `UPDATE queue_calls SET outcome = 'abandoned', wait_seconds = ?
            WHERE id = (SELECT max(id) FROM queue_calls WHERE queue_id = ? AND uniqueid = ?) AND outcome = 'waiting'`,
        ).run(seconds(e.HoldTime), queue.id, e.Uniqueid);
        return;
      }
      case 'QueueMemberPause': {
        const queue = queueByName(e.Queue);
        if (!queue) return;
        const line = agentLine(queue.tenant_id, e.Interface, e.MemberName);
        if (!line) return;
        const paused = String(e.Paused) === '1' || /^true$/i.test(String(e.Paused));
        const reason = paused ? text(e.PausedReason ?? e.Reason, 120) : '';
        db.prepare(
          `UPDATE queue_members
              SET paused = ?, paused_reason = ?,
                  paused_at = CASE WHEN ? THEN coalesce(CASE WHEN paused = 1 THEN paused_at END, datetime('now')) ELSE NULL END
            WHERE queue_id = ? AND extension_id = ? AND (paused != ? OR paused_reason != ?)`,
        ).run(paused ? 1 : 0, reason, paused ? 1 : 0, queue.id, line.id, paused ? 1 : 0, reason);
        return;
      }
      case 'UserEvent': {
        if (e.UserEvent !== 'QueueResult') return;
        const outcome = OUTCOMES[String(e.QStatus ?? '').toUpperCase()];
        const queue = db
          .prepare('SELECT id, tenant_id, number, name FROM queues WHERE id = ? AND tenant_id = ?')
          .get(Number(e.QQueue) || 0, Number(e.QTenant) || 0);
        if (!queue || !e.QId || !outcome) return;
        const latest = rowFor(queue.id, e.QId);
        if (!latest || latest.outcome !== 'waiting') {
          // Turned away without ever joining: still a call this queue was offered.
          db.prepare(
            `INSERT INTO queue_calls (tenant_id, queue_id, uniqueid, caller_num, entered_at, outcome)
             VALUES (?, ?, ?, ?, datetime('now'), ?)`,
          ).run(queue.tenant_id, queue.id, e.QId, text(e.QNum), outcome);
          return;
        }
        db.prepare(
          `UPDATE queue_calls
              SET outcome = ?, wait_seconds = max(0, cast(strftime('%s','now') AS INTEGER) - cast(strftime('%s', entered_at) AS INTEGER))
            WHERE id = (SELECT max(id) FROM queue_calls WHERE queue_id = ? AND uniqueid = ?) AND outcome = 'waiting'`,
        ).run(outcome, queue.id, e.QId);
        return;
      }
      default:
    }
  } catch (err) {
    console.warn(`[ami] could not record a queue event (${e.Event}): ${err.message}`);
  }
}

/**
 * Callers left 'waiting' whose ending the portal never heard -- the switch
 * restarted, or the connection was down when they left. Settled as
 * 'unknown' once they could no longer possibly be waiting, and left out of
 * the figures, rather than counted as something they may not have been.
 *
 * `stillWaiting` is the set of uniqueids the switch says are in a queue right
 * now, when it has been asked; those are never touched.
 */
export function settleStaleQueueCalls({ stillWaiting = null } = {}) {
  try {
    const rows = db
      .prepare(
        `SELECT c.id, c.uniqueid FROM queue_calls c JOIN queues q ON q.id = c.queue_id
          WHERE c.outcome = 'waiting'
            AND c.entered_at < datetime('now', '-' || ((CASE WHEN q.max_wait > 0 THEN q.max_wait ELSE 14400 END) + 900) || ' seconds')`,
      )
      .all();
    const settle = db.prepare("UPDATE queue_calls SET outcome = 'unknown' WHERE id = ? AND outcome = 'waiting'");
    let n = 0;
    for (const r of rows) {
      if (stillWaiting?.has(r.uniqueid)) continue;
      n += settle.run(r.id).changes;
    }
    return n;
  } catch (err) {
    console.warn(`[ami] could not settle old queue calls: ${err.message}`);
    return 0;
  }
}
