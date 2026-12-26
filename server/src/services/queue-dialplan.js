import { db } from '../db/index.js';
import { lineDevices, ringingDevices } from './asterisk.js';
import { queueName } from './queue-config.js';
import { keep } from '../lib/dialplan-filter.js';

/**
 * The dialplan behind queue agents and supervisors.
 *
 * In a module of its own so the shared generator only has to call it. Only
 * function declarations are imported from asterisk.js, which imports this
 * file in turn: the two are read at render time, long after both modules
 * have loaded.
 *
 * Three pieces:
 *
 *   qctl-<account>   what the portal's Log in / Log out / Break buttons run.
 *                    The portal cannot pause a queue member over AMI without
 *                    a permission its manager account was never given
 *                    (QueuePause needs the `agent` write class); it can place
 *                    a call, so a button places a call into one of these
 *                    extensions and the extension does the pausing. Every
 *                    extension is written out by name from this account's own
 *                    queues and agents, so nothing the portal sends can reach
 *                    another account's queue.
 *
 *   *46              a break, from the phone: pauses the caller in every
 *                    queue they answer, and dialled again puts them back.
 *
 *   spy-<account>    supervisor listen, whisper and barge. Only written when
 *                    the account has switched monitoring on; see
 *                    renderSupervisor.
 */

const word = (v) => String(v ?? '').replace(/[^A-Za-z0-9_-]/g, '');
const say = (v) => String(v ?? '').replace(/["\r\n;()\\]/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * Neither a button press nor a supervisor listening in is a call anybody
 * made: no billing record, no row in the call history. The activity log is
 * where both are written down.
 */
const NOT_A_CALL = ' same => n,Set(CDR_PROP(disable)=1)';

/** Pause reasons the portal and the phone both use, so each can read the other's. */
export const PAUSE_REASONS = { logged_out: 'logged-out', break: 'break' };

/** The agents of each queue, with the interfaces the queue file gives them. */
function agentsByQueue(tenant, queues) {
  const agentsOf = db.prepare(
    `SELECT e.number FROM queue_members m
       JOIN extensions e ON e.id = m.extension_id
       LEFT JOIN users u ON u.id = e.user_id
      WHERE m.queue_id = ? AND e.status = 'active'
        AND (e.user_id IS NULL OR u.status = 'active')
      ORDER BY m.position, e.number`,
  );
  return queues
    .filter((q) => q.status === 'active')
    .map((q) => ({
      queue: q,
      name: queueName(word(tenant.slug), word(q.number)),
      agents: agentsOf
        .all(q.id)
        .map((r) => ({
          number: word(r.number),
          ifaces: ringingDevices(tenant.id, r.number).map((s) => `PJSIP/${String(s).replace(/[^A-Za-z0-9._-]/g, '')}`),
        }))
        .filter((a) => a.number && a.ifaces.length),
    }))
    .filter((q) => q.agents.length);
}

/**
 * The extensions the portal's agent buttons dial, and the break key.
 * Nothing at all for an account without a queue that has agents.
 */
export function renderQueueAgents(tenant, queues) {
  const list = agentsByQueue(tenant, queues);
  if (!list.length) return { tenantLines: [], contexts: [] };

  const lamp = (q, m) => `Custom:queue-${tenant.id}-${word(q.number)}-${m}`;
  const ctx = [`[qctl-${tenant.id}]`, `; the portal's agent buttons for ${say(tenant.name)} -- reached only by a call the portal places`];
  for (const { queue, name, agents } of list) {
    for (const a of agents) {
      const tag = `${word(queue.number)}*${a.number}`;
      ctx.push(
        `exten => o${tag},1,NoOp(${a.number} logged out of ${say(queue.name)} from the portal)`,
        NOT_A_CALL,
        ...a.ifaces.map((i) => ` same => n,PauseQueueMember(${name},${i},,${PAUSE_REASONS.logged_out})`),
        ` same => n,Set(DEVICE_STATE(${lamp(queue, a.number)})=NOT_INUSE)`,
        ' same => n,Hangup()',
        `exten => p${tag},1,NoOp(${a.number} on a break from ${say(queue.name)} from the portal)`,
        NOT_A_CALL,
        ...a.ifaces.map((i) => ` same => n,PauseQueueMember(${name},${i},,${PAUSE_REASONS.break})`),
        ` same => n,Set(DEVICE_STATE(${lamp(queue, a.number)})=NOT_INUSE)`,
        ' same => n,Hangup()',
        `exten => u${tag},1,NoOp(${a.number} taking calls from ${say(queue.name)} again, from the portal)`,
        NOT_A_CALL,
        ...a.ifaces.map((i) => ` same => n,UnpauseQueueMember(${name},${i})`),
        ` same => n,Set(DEVICE_STATE(${lamp(queue, a.number)})=INUSE)`,
        ' same => n,Hangup()',
      );
    }
  }
  ctx.push('');

  // The break key. Per person, like *48, because the line that dialled has
  // to be known when the file is written: *46 sends the caller to their own.
  const byAgent = new Map();
  for (const { queue, name, agents } of list) {
    for (const a of agents) {
      if (!byAgent.has(a.number)) byAgent.set(a.number, []);
      byAgent.get(a.number).push({ queue, name, ifaces: a.ifaces });
    }
  }
  const tenantLines = [
    '; ---- queue break key: *46 pauses you in every queue you answer, *46 again puts you back',
    'exten => *46,1,NoOp(break key)',
    ' same => n,Goto(*46*${CALLERID(num)},1)',
    '',
  ];
  for (const [number, memberships] of byAgent) {
    // Which queues the break paused, kept in the switch's own database, so
    // ending the break puts the agent back in exactly those -- not in a queue
    // they had logged out of before it, and without turning that log-out
    // into a break.
    const key = `qbreak/${tenant.id}/${number}`;
    tenantLines.push(
      `exten => *46*${number},1,NoOp(${number} starting or ending a break)`,
      ' same => n,Answer()',
      ` same => n,GotoIf($["\${DB(${key})}" = "1"]?back)`,
      ` same => n,Set(DB(${key})=1)`,
      ' same => n,Set(BREAK_OK=)',
    );
    for (const m of memberships) {
      const q = word(m.queue.number);
      const paused = `\${QUEUE_MEMBER(${m.name},paused,${m.ifaces[0]})}`;
      tenantLines.push(
        // Already paused in this queue (logged out, or a break taken from the
        // portal): left exactly as it is.
        ` same => n,GotoIf($["${paused}" = "1"]?skip${q})`,
        ...m.ifaces.map((i) => ` same => n,PauseQueueMember(${m.name},${i},,${PAUSE_REASONS.break})`),
        ` same => n,Set(DB(${key}/${q})=1)`,
        ` same => n,ExecIf($["${paused}" = "1"]?Set(DEVICE_STATE(${lamp(m.queue, number)})=NOT_INUSE))`,
        // The queue's own answer, asked again: a break is only said to have
        // begun if calls have stopped coming from somewhere.
        ` same => n(skip${q}),ExecIf($["${paused}" = "1"]?Set(BREAK_OK=1))`,
      );
    }
    tenantLines.push(
      ' same => n,GotoIf($["${BREAK_OK}" = ""]?notdone)',
      ' same => n,Playback(agent-loggedoff)',
      ' same => n,Hangup()',
      ...memberships.map((m, i) => ` same => n${i === 0 ? '(notdone)' : ''},Set(DB_DELETE(${key}/${word(m.queue.number)})=)`),
      ` same => n,Set(DB_DELETE(${key})=)`,
      ' same => n,Playback(beeperr&im-sorry&please-try-again)',
      ' same => n,Hangup()',
      ` same => n(back),NoOp(${number} back from a break)`,
    );
    for (const m of memberships) {
      const q = word(m.queue.number);
      tenantLines.push(
        ` same => n,GotoIf($["\${DB(${key}/${q})}" != "1"]?next${q})`,
        ...m.ifaces.map((i) => ` same => n,UnpauseQueueMember(${m.name},${i})`),
        ` same => n,Set(DB_DELETE(${key}/${q})=)`,
        ` same => n,Set(DEVICE_STATE(${lamp(m.queue, number)})=INUSE)`,
        ` same => n(next${q}),NoOp()`,
      );
    }
    tenantLines.push(` same => n,Set(DB_DELETE(${key})=)`, ' same => n,Playback(agent-loginok)', ' same => n,Hangup()', '');
  }
  return { tenantLines, contexts: ctx };
}

/** The extension in qctl-<account> a portal button dials. */
export function agentControlExten(op, queueNumber, extNumber) {
  const prefix = { logged_out: 'o', break: 'p', available: 'u' }[op];
  if (!prefix) return null;
  return `${prefix}${word(queueNumber)}*${word(extNumber)}`;
}

// ------------------------------------------------------------ supervisors ---

export const SPY_MODES = {
  listen: { letter: 'l', options: '', code: '*51', label: 'Listen' },
  whisper: { letter: 'w', options: 'w', code: '*52', label: 'Whisper' },
  barge: { letter: 'b', options: 'B', code: '*53', label: 'Barge' },
};

/**
 * Who may monitor on this account: account administrators, and people given
 * the supervisor permission. Only active logins, on lines that are in
 * service.
 */
export function supervisorsOf(tenantId) {
  return db
    .prepare(
      `SELECT u.id AS user_id, u.name, u.email, u.role, e.id AS extension_id, e.number
         FROM users u
         JOIN extensions e ON e.user_id = u.id AND e.tenant_id = ? AND e.status = 'active'
        WHERE u.status = 'active' AND u.tenant_id = ?
          AND (u.role = 'customer_admin' OR coalesce(u.can_monitor, 0) = 1)
        ORDER BY e.number`,
    )
    .all(tenantId, tenantId);
}

/**
 * Listen, whisper and barge, for an account that has switched monitoring on.
 *
 * ChanSpy is given one exact channel name, found when the supervisor asks:
 * CHANNELS() with an anchored pattern built from this account's own device
 * names. Its enforced-list option is no use here -- it compares names cut at
 * the first hyphen, which for `acme-1001` is `PJSIP/acme`, every device on
 * the account and any other account whose name starts the same way.
 *
 *   q  no beep and no name read out to the supervisor
 *   E  stop when the call being monitored ends
 *   S  stop at once when there is nothing to monitor
 *   b  only a call that is connected, never one still ringing
 *   w  whisper: the agent hears the supervisor, the caller does not
 *   B  barge: both hear the supervisor
 *
 * Reached two ways, and only these: a call the portal places for a supervisor
 * (Originate into this context), and the *51/*52/*53 codes, which check the
 * dialling device against this account's supervisors first.
 */
export function renderSupervisor(tenant) {
  if (!Number(tenant.monitoring_enabled)) return { tenantLines: [], contexts: [] };

  const supervisors = supervisorsOf(tenant.id);
  const endpoints = [
    ...new Set(supervisors.flatMap((s) => lineDevices(tenant.id, s.number)).map((d) => String(d).replace(/[^A-Za-z0-9._-]/g, ''))),
  ].filter(Boolean);
  const lines = db
    .prepare(`SELECT number, display_name FROM extensions WHERE tenant_id = ? AND status = 'active' ORDER BY number`)
    .all(tenant.id);

  const auth = [
    `[spyauth-${tenant.id}]`,
    '; who may monitor: the devices of account administrators and supervisors',
    'exten => s,1,Set(SPYOK=0)',
    ...endpoints.map((ep) => ` same => n,ExecIf($["\${CHANNEL(endpoint)}" = "${ep}"]?Set(SPYOK=1))`),
    ' same => n,Return()',
    '',
  ];

  const spy = [`[spy-${tenant.id}]`, `; supervisor monitoring for ${say(tenant.name)}`];
  for (const line of lines) {
    const number = word(line.number);
    const devices = lineDevices(tenant.id, line.number)
      .map((d) => String(d))
      .filter((d) => /^[A-Za-z0-9._-]+$/.test(d));
    for (const [mode, m] of Object.entries(SPY_MODES)) {
      spy.push(`exten => ${m.letter}${number},1,NoOp(${mode} on ${number} ${say(line.display_name)})`, NOT_A_CALL, ' same => n,Answer()');
      for (const d of devices) {
        const pattern = `^PJSIP/${d.replace(/\./g, '[.]')}-[0-9a-f]{8}$`;
        const length = 'PJSIP/'.length + d.length + 9;
        // A phone on two calls answers with two names separated by a space;
        // every name for this device is the same length, so the first one is
        // the first `length` characters.
        spy.push(
          ` same => n,Set(SPYCHAN=\${CHANNELS(${pattern})})`,
          ` same => n,ExecIf($["\${SPYCHAN}" != ""]?Set(SPYCHAN=\${SPYCHAN:0:${length}}))`,
          ` same => n,GotoIf($["\${SPYCHAN}" != ""]?${m.letter}spy)`,
        );
      }
      spy.push(
        // Nothing to listen to: that line is not on a call.
        ' same => n,Playback(beeperr)',
        ' same => n,Hangup()',
        // Never an emergency call. The phone's own channel is sitting in the
        // 911 or 933 entry for the whole of such a call, and nobody listens
        // to, whispers into or barges into that. (A character class rather
        // than (911|933): no parenthesis inside a function's argument.)
        ` same => n(${m.letter}spy),GotoIf($[\${REGEX("^9?9[13][13]$" \${IMPORT(\${SPYCHAN},EXTEN)})}]?${m.letter}emerg)`,
        ` same => n,ChanSpy(\${SPYCHAN},qESb${m.options})`,
        ' same => n,Hangup()',
        ` same => n(${m.letter}emerg),NoOp(${number} is on an emergency call -- not monitored)`,
        ' same => n,Playback(beeperr)',
        ' same => n,Hangup()',
      );
    }
  }
  spy.push('exten => _[lwb].,1,NoOp(no such line to monitor)', ' same => n,Playback(beeperr)', ' same => n,Hangup()', '');

  const tenantLines = ['; ---- supervisor monitoring codes (*51 listen, *52 whisper, *53 barge, then the extension)'];
  for (const [mode, m] of Object.entries(SPY_MODES)) {
    const digits = `\${FILTER(0-9,\${EXTEN:${m.code.length}})}`;
    tenantLines.push(
      `exten => _${m.code}X.,1,NoOp(${mode} request from \${CHANNEL(endpoint)})`,
      ` same => n,Gosub(spyauth-${tenant.id},s,1)`,
      ' same => n,GotoIf($["${SPYOK}" != "1"]?refused)',
      // The portal writes this into the activity log: who monitored whom, how.
      ` same => n,UserEvent(Monitoring,MTenant: ${tenant.id},MMode: ${mode},MTarget: ${digits},` +
        `MEndpoint: ${keep('name', '${CHANNEL(endpoint)}')})`,
      ` same => n,Goto(spy-${tenant.id},${m.letter}${digits},1)`,
      ' same => n(refused),Answer()',
      ' same => n,Playback(beeperr)',
      ' same => n,Hangup()',
      '',
    );
  }
  return { tenantLines, contexts: [...auth, ...spy] };
}
