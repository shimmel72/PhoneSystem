import { db } from '../db/index.js';
import { recordUsage } from './account-billing.js';

/**
 * How long a caller talked to an AI receptionist, measured where the talking is.
 *
 * It used to be read off the call record, and the record is of the whole call:
 * the clock starts when the account answers, which for a caller who sat in a
 * menu first is long before the receptionist does. Ten seconds of conversation
 * after eight in a menu was charged as nineteen, and a receptionist that was
 * busy and never said a word was charged too.
 *
 * So the agent's own leg says when it was answered and when it ended (see
 * [ai-done-<account>] in renderAiReceptionists). It says it twice: as an event,
 * and as a note in the switch's own database, which is still there when the
 * portal was not running to hear the event. Whichever is read first is the one
 * that counts, because a leg is recorded once.
 *
 * It names the call that dialled it and its own channel, and either says that a
 * call record is about the same conversation. The call alone does not: when a
 * colleague rings the receptionist and then puts a caller through to it, that
 * caller has a record of their own, under a call the leg never heard of, and
 * everything after the transfer used to be charged twice.
 *
 * A switch still running a dialplan from before this says neither, and its
 * calls are charged from their record as they always were, except that a
 * receptionist nobody answered for is not charged. That is decided call by
 * call, not once for the platform, because accounts are not all given a new
 * dialplan in the same second and the file of one can be held back.
 */

const KIND = 'ai_receptionist';
/** The family in the switch's database the notes are kept in. */
export const LEG_FAMILY = 'ai-leg';
/** A conversation longer than this is a clock that was put right half way through it. */
const LONGEST = 24 * 3600;

const stamp = (epoch) => new Date(epoch * 1000).toISOString().replace('T', ' ').slice(0, 19);

/** The hangup handler's lines, for the agent's leg of one account's receptionists. */
export const legEndLines = (tenantId) => [
  '',
  `[ai-done-${Number(tenantId)}]`,
  '; the agent\'s leg has ended: how long it was answered for, which is what is charged',
  // Empty or 0.000000 for a leg nobody answered.
  'exten => s,1,Set(AI_UP=${CUT(CDR(answer,u),.,1)})',
  ' same => n,GotoIf($[0${AI_UP} = 0]?end)',
  ' same => n,Set(AI_END=${EPOCH})',
  ' same => n,Set(AI_CHAN=${CHANNEL(name)})',
  ` same => n,Set(DB(${LEG_FAMILY}/\${UNIQUEID})=${Number(tenantId)}:\${AI_CALL}:\${AI_UP}:\${AI_END}:\${AI_CHAN})`,
  ` same => n,UserEvent(AiLeg,FTenant: ${Number(tenantId)},FId: \${UNIQUEID},FCall: \${AI_CALL},FFrom: \${AI_UP},FTo: \${AI_END},FChannel: \${AI_CHAN})`,
  ' same => n(end),Return()',
];

/**
 * Rows about one conversation: those of the call, and those that name the
 * agent's channel within a day of it, because the switch counts its channels
 * from the start again whenever it is restarted.
 */
const SAME_TALK = `kind = '${KIND}' AND tenant_id = @tenantId AND ((@call != '' AND call_id = @call)
  OR (@channel != '' AND channel = @channel AND occurred_at BETWEEN datetime(@at, '-1 day') AND datetime(@at, '+1 day')))`;
/** What was charged for it from a call's record, before the leg spoke for itself. */
const FROM_RECORD = `${SAME_TALK} AND ref LIKE 'cdr:%'`;
const ON_AN_INVOICE = `EXISTS (SELECT 1 FROM invoice_usage u JOIN invoices i ON i.id = u.invoice_id
  WHERE u.kind = '${KIND}' AND u.ref = 'usage:' || usage_events.id AND i.status != 'void')`;

/**
 * Files one conversation. True when it is dealt with, whatever was decided:
 * recorded now, recorded before, or nothing to record. False only when the
 * database would not take it, and then the switch's note is kept for later.
 */
export function recordLeg({ tenantId, id, call = '', channel = '', from, to }) {
  const seconds = Number(to) - Number(from);
  if (!id || !Number(from) || !(seconds > 0)) return true;
  if (seconds > LONGEST) {
    console.warn(`[ai] a receptionist conversation of ${Math.round(seconds / 3600)} hours (${id}) was not charged: the switch's clock moved during it`);
    return true;
  }
  try {
    if (!db.prepare('SELECT 1 FROM tenants WHERE id = ?').get(Number(tenantId))) return true;
    return db.transaction(() => {
      // The record of the call can be here first: the caller who hangs up
      // ends both at once. What it was charged is taken back, unless a
      // customer has already been sent it.
      const at = stamp(Number(from));
      const talk = { tenantId: Number(tenantId), call: String(call), channel: String(channel), at };
      if (db.prepare(`SELECT 1 FROM usage_events WHERE ${FROM_RECORD} AND ${ON_AN_INVOICE}`).get(talk)) return true;
      db.prepare(`DELETE FROM usage_events WHERE ${FROM_RECORD}`).run(talk);
      const ref = `ai:${id}`;
      recordUsage({ tenantId, kind: KIND, seconds, ref, callId: call, channel, at });
      return Boolean(db.prepare('SELECT 1 FROM usage_events WHERE kind = ? AND ref = ?').get(KIND, ref));
    })();
  } catch (err) {
    console.error(`[ai] a receptionist conversation could not be recorded: ${err.message}`);
    return false;
  }
}

/** The agent's leg of a call ended. Never throws: it runs where every other event of the switch is read. */
export function aiLegEnded(e, driver) {
  const done = recordLeg({ tenantId: e.FTenant, id: e.FId, call: e.FCall, channel: e.FChannel, from: e.FFrom, to: e.FTo });
  if (done && e.FId) forget(driver, e.FId);
}

const forget = (driver, key) => Promise.resolve(driver?.forgetAiLeg?.(key)).catch(() => {});

/**
 * Files what the switch noted while nobody was listening. Asked for on every
 * connection and every ten minutes.
 */
export async function collectAiLegs(driver) {
  const notes = (await driver?.aiLegs?.()) ?? [];
  let filed = 0;
  for (const { key, value } of notes) {
    // Without the channel at the end, from a dialplan of before it was said.
    const m = /^(\d+):([^:]*):(\d+):(\d+)(?::(.*))?$/.exec(value);
    if (m && !recordLeg({ tenantId: Number(m[1]), id: key, call: m[2], from: m[3], to: m[4], channel: m[5] })) continue;
    if (m) filed += 1;
    await forget(driver, key);
  }
  if (filed) console.log(`[ai] filed ${filed} receptionist conversation(s) that ended while the portal was not listening`);
  return filed;
}

/**
 * The charge for a call whose agent leg has said nothing: a dialplan from
 * before it could. `channel` is the agent's, from the record.
 */
export function chargeFromRecord({ tenantId, cdrId, callId, channel = '', answered, seconds, at }) {
  if (!answered) return false;
  const talk = { tenantId: Number(tenantId), call: String(callId ?? ''), channel: String(channel), at };
  // By its call, any row will do; by its channel only what the leg said, or a
  // caller put through on a dialplan from before that would not be charged.
  if (db.prepare(`SELECT 1 FROM usage_events WHERE ${SAME_TALK} AND (ref LIKE 'ai:%' OR call_id = @call)`).get(talk)) return false;
  return recordUsage({ tenantId, kind: KIND, seconds, ref: `cdr:${cdrId}`, callId, channel, at });
}

/**
 * Accounts billed for receptionist minutes that were read off the call record,
 * for whoever runs the platform. Bills already sent are left as they are; this
 * is so that somebody can decide about them.
 *
 * `never_answered` is the part that is certain: conversations nobody had. How
 * much of the rest was a menu or a queue is not written down anywhere.
 */
export function billedFromRecords() {
  return db
    .prepare(
      `SELECT t.id, t.name, count(DISTINCT i.id) AS invoices, max(i.period_start) AS last,
              sum(u.seconds) AS seconds, sum(u.amount_cents) AS cents,
              sum(CASE WHEN c.disposition != 'ANSWERED' THEN u.amount_cents ELSE 0 END) AS never_answered
         FROM invoice_usage u
         JOIN invoices i ON i.id = u.invoice_id
         JOIN tenants t ON t.id = i.tenant_id
         JOIN usage_events e ON u.ref = 'usage:' || e.id
         LEFT JOIN cdrs c ON e.ref = 'cdr:' || c.id
        WHERE u.kind = '${KIND}' AND i.status != 'void' AND e.ref LIKE 'cdr:%' AND u.amount_cents > 0
        GROUP BY t.id ORDER BY t.id`,
    )
    .all();
}
