import { db } from '../db/index.js';
import { asterisk, ringingDevices } from './asterisk.js';
import { queueName } from './queue-config.js';
import { PAUSE_REASONS } from './queue-dialplan.js';
import { ALL_PARTY_STATES, CONTESTED_STATES } from './recording.js';
import { readiness } from './queues.js';

/**
 * The live side of a queue: the wallboard, and who may listen in.
 */

/**
 * Midnight today where the account is, as the UTC text queue_calls stores,
 * so "today" on a wallboard in Denver does not end at 5pm.
 */
export function startOfToday(timezone, now = new Date()) {
  let tz = 'America/New_York';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    tz = timezone || tz;
  } catch {
    // An unknown zone reads as the account default rather than failing.
  }
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  const sinceMidnight = (Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second)) * 1000;
  const midnight = new Date(Math.floor((now.getTime() - sinceMidnight) / 1000) * 1000);
  return midnight.toISOString().replace('T', ' ').slice(0, 19);
}

/**
 * One agent's state from the switch's rows for their devices.
 *
 * AMI's Status is a device state: 1 not in use, 2 in use, 3 busy, 6 ringing,
 * 7 ringing while in use, 8 on hold; 4 and 5 are invalid and unavailable --
 * a phone that is not registered. A person with two phones is on a call if
 * either is.
 *
 * Called for a queue the switch has. No rows then means the switch does not
 * have this person in it, and will not offer them a caller: that was shown as
 * available, so a queue nobody could answer looked staffed.
 */
export function agentState(rows, dbRow) {
  const paused = rows.length ? rows.some((r) => r.Paused === '1') : Boolean(dbRow?.paused);
  const reason = rows.find((r) => r.Paused === '1')?.PausedReason || dbRow?.paused_reason || '';
  const status = rows.map((r) => Number(r.Status));
  const onCall = rows.some((r) => r.InCall === '1') || status.some((s) => [2, 3, 8].includes(s));
  if (onCall) return { state: 'on_call', paused, reason };
  if (paused) return { state: reason === PAUSE_REASONS.logged_out ? 'logged_out' : 'paused', paused, reason };
  if (status.some((s) => s === 6 || s === 7)) return { state: 'ringing', paused, reason };
  if (status.some((s) => s === 1 || s === 0)) return { state: 'available', paused, reason };
  return { state: 'unreachable', paused, reason };
}

/** Why the queue will not ring this agent whatever they do, or ''. */
function outOfService(tenantId, m) {
  if (m.extension_status !== 'active') return 'Their extension is switched off';
  // The same people the switch's queue file leaves out: see queue-config.js.
  if (m.user_id && m.user_status !== 'active') return 'Their login is switched off';
  if (!ringingDevices(tenantId, m.number).length) return 'They have no phone in service for the queue to ring';
  return '';
}

/**
 * The calls a queue has been offered since midnight where the account is:
 * everybody who has finished waiting, however it ended. The wallboard and the
 * list of queues both say "calls today", and both mean this.
 */
export function offeredToday(queueId, timezone) {
  return db
    .prepare("SELECT count(*) AS n FROM queue_calls WHERE queue_id = ? AND entered_at >= ? AND outcome NOT IN ('waiting', 'unknown')")
    .get(Number(queueId), startOfToday(timezone)).n;
}

export async function wallboard(req, queue) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(queue.tenant_id);
  const name = queueName(tenant.slug, queue.number);

  let live = null;
  let liveError = '';
  try {
    live = await asterisk().queueStatus?.(name);
  } catch (err) {
    liveError = err.message;
  }
  const fromSwitch = Boolean(live?.found);

  const members = db
    .prepare(
      `SELECT m.extension_id, m.paused, m.paused_reason, m.paused_at, m.penalty,
              e.number, e.display_name, e.user_id, e.status AS extension_status, u.status AS user_status
         FROM queue_members m JOIN extensions e ON e.id = m.extension_id
         LEFT JOIN users u ON u.id = e.user_id
        WHERE m.queue_id = ? ORDER BY m.penalty, m.position, e.number`,
    )
    .all(queue.id);
  const agents = members.map((m) => {
    const rows = fromSwitch ? live.members.filter((r) => String(r.Name ?? r.MemberName) === String(m.number)) : [];
    const s = agentState(rows, m);
    const out = outOfService(queue.tenant_id, m);
    const asked = m.paused ? (m.paused_reason === PAUSE_REASONS.logged_out ? 'logged_out' : 'paused') : 'unknown';
    // Somebody already talking is, whatever has been switched off since.
    const state = out && s.state !== 'on_call' ? 'unreachable' : fromSwitch ? s.state : asked;
    return {
      extension_id: m.extension_id,
      number: m.number,
      name: m.display_name,
      penalty: m.penalty,
      state,
      state_note: state !== 'unreachable' ? '' : out || (rows.length ? 'Their phone is not registered' : 'The switch does not have them in this queue yet'),
      paused: fromSwitch ? s.paused : Boolean(m.paused),
      paused_reason: fromSwitch ? s.reason : m.paused_reason,
      calls_taken: rows.length ? Math.max(...rows.map((r) => Number(r.CallsTaken) || 0)) : null,
      // Staff ids are another table's, and can equal a customer's.
      mine: m.user_id != null && ['customer_admin', 'customer_user'].includes(req.user.role) && m.user_id === req.user.id,
    };
  });

  let waiting;
  if (fromSwitch) {
    waiting = live.entries.map((r) => ({
      position: Number(r.Position) || 0,
      caller: r.CallerIDNum && !/unknown/i.test(r.CallerIDNum) ? r.CallerIDNum : '',
      name: r.CallerIDName && !/unknown/i.test(r.CallerIDName) ? r.CallerIDName : '',
      wait_seconds: Number(r.Wait) || 0,
    }));
  } else {
    waiting = db
      .prepare(
        `SELECT caller_num AS caller, caller_name AS name,
                max(0, cast(strftime('%s','now') AS INTEGER) - cast(strftime('%s', entered_at) AS INTEGER)) AS wait_seconds
           FROM queue_calls WHERE queue_id = ? AND outcome = 'waiting'
            AND entered_at >= datetime('now', '-4 hours')
          ORDER BY entered_at`,
      )
      .all(queue.id)
      .map((r, i) => ({ position: i + 1, ...r }));
  }
  waiting.sort((a, b) => a.position - b.position);

  const since = startOfToday(tenant.timezone);
  const t = db
    .prepare(
      `SELECT count(*) AS offered,
              coalesce(sum(outcome = 'answered'), 0) AS answered,
              coalesce(sum(outcome = 'abandoned'), 0) AS abandoned,
              coalesce(sum(outcome NOT IN ('answered', 'abandoned')), 0) AS overflowed,
              coalesce(sum(outcome = 'answered' AND wait_seconds <= ?), 0) AS within_sla,
              coalesce(round(avg(CASE WHEN outcome = 'answered' THEN wait_seconds END)), 0) AS avg_wait
         FROM queue_calls
        WHERE queue_id = ? AND entered_at >= ? AND outcome NOT IN ('waiting', 'unknown')`,
    )
    .get(queue.service_level, queue.id, since);

  const count = (state) => agents.filter((a) => a.state === state).length;
  return {
    queue: { id: queue.id, name: queue.name, number: queue.number, service_level: queue.service_level, status: queue.status },
    live: fromSwitch,
    live_note: fromSwitch
      ? ''
      : liveError
        ? `The switch is not answering (${liveError}), so this shows what the portal last recorded.`
        : 'The switch does not have this queue yet. It appears within a minute of the next configuration sync.',
    waiting,
    longest_wait_seconds: waiting.reduce((m, w) => Math.max(m, w.wait_seconds), 0),
    agents,
    counts: {
      available: count('available'),
      on_call: count('on_call') + count('ringing'),
      paused: count('paused'),
      logged_out: count('logged_out'),
      unreachable: count('unreachable'),
    },
    today: {
      since,
      ...t,
      service_level_pct: t.offered ? Math.round((t.within_sla / t.offered) * 100) : null,
    },
    readiness: readiness(queue.id),
    monitoring: { enabled: Boolean(tenant.monitoring_enabled), can_monitor: mayMonitor(req, tenant.id) },
    updated_at: new Date().toISOString(),
  };
}

/**
 * May this person listen in on this account's calls? An administrator of the
 * account, or somebody on it given the supervisor permission -- and in both
 * cases a person *of* the account. Staff of the reseller or the platform are
 * not, whatever they may administer.
 */
export function mayMonitor(req, tenantId) {
  const u = req.user;
  if (!u || !['customer_admin', 'customer_user'].includes(u.role)) return false;
  if (Number(u.tenant_id) !== Number(tenantId)) return false;
  if (u.role === 'customer_admin') return true;
  const row = db.prepare("SELECT can_monitor FROM users WHERE id = ? AND status = 'active'").get(u.id);
  return Boolean(row?.can_monitor);
}

/**
 * The legal picture, the same way the recording page draws it: where the
 * account's phones are, from their registered emergency addresses, and which
 * of those states require everybody on a call to agree to it being listened
 * to. A prompt to take advice, not advice.
 */
export function monitoringAdvice(tenantId) {
  const states = db
    .prepare(
      `SELECT DISTINCT upper(trim(l.state)) AS state
         FROM e911_locations l JOIN devices d ON d.id = l.device_id
        WHERE l.tenant_id = ? AND trim(l.state) <> ''`,
    )
    .all(Number(tenantId))
    .map((r) => r.state);
  const allParty = states.filter((s) => ALL_PARTY_STATES[s]);
  const contested = states.filter((s) => CONTESTED_STATES[s]);
  const warnings = [
    'Listening in on a call is treated like recording it in many states: some require everybody on the call to be told, or to agree. ' +
      'A recorded announcement at the start of calls ("this call may be monitored or recorded") and a written policy your staff have seen are the usual ways to meet that.',
  ];
  if (allParty.length) {
    warnings.push(
      `This account has phones in ${allParty.map((s) => ALL_PARTY_STATES[s].split(' -- ')[0]).join(', ')}, where every party to a call has to consent.`,
    );
  }
  for (const s of contested) warnings.push(`${CONTESTED_STATES[s]}.`);
  return {
    device_states: states,
    all_party_states: allParty.map((s) => ({ state: s, statute: ALL_PARTY_STATES[s] })),
    warnings,
  };
}
