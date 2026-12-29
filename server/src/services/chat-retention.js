import { db } from '../db/index.js';
import { audit } from '../lib/audit.js';
import { discard, idsOn, markRemoved, setAside, takeOffDisk } from './chat-files.js';

/**
 * How long what people write in chat is kept, and what a legal hold keeps.
 *
 * This deletes, for good, on a timer, so what it may touch is said once:
 *
 *   a message of an account that asked for messages to go after so many days,
 *   that is older than that, and that no hold covers; with its files, its
 *   reactions and whom it called. Nothing of an account that asked for nothing,
 *   which is every account until its administrator says otherwise.
 *
 * And it waits, because a mistake here cannot be put right:
 *
 *   a day after the days were made fewer, for whoever chose the wrong one;
 *   a day after a hold was released;
 *   and until the server's clock has run without a jump for a day. A machine
 *   that starts with the wrong date is ordinary, and by such a clock every
 *   message can be ten years old.
 */

/** A hold that covers message `x`, or did until a day ago. One place says it: everything that deletes asks here. */
export const HELD = `EXISTS (
  SELECT 1 FROM chat_holds h
   WHERE h.tenant_id = x.tenant_id AND (h.released_at IS NULL OR h.released_at > datetime('now', '-1 day'))
     AND (h.scope = 'account'
       OR (h.scope = 'conversation' AND h.ref_id = x.conversation_id)
       OR (h.scope = 'person' AND (h.ref_id = x.author_id
         OR EXISTS (SELECT 1 FROM chat_periods p WHERE p.conversation_id = x.conversation_id AND p.person_id = h.ref_id
                      AND x.id > p.from_message_id AND (p.until_id IS NULL OR x.id <= p.until_id))))))`;

export const isHeld = (messageId) => Boolean(db.prepare(`SELECT ${HELD} AS held FROM chat_messages x WHERE x.id = ?`).get(messageId)?.held);

/** Before a message is changed or emptied: what it says now, if a hold wants it. Inside the transaction that does it. */
export function keepVersion(message, what, doneBy) {
  if (!isHeld(message.id)) return false;
  db.prepare('INSERT INTO chat_versions (tenant_id, message_id, what, body, done_by) VALUES (?, ?, ?, ?, ?)').run(
    message.tenant_id, message.id, what, message.body, doneBy,
  );
  return true;
}

/** The files of a message that is being deleted: off the disk, or set aside. Answers the ones to take off it afterwards. */
export function letGo(messageId, held) {
  const files = idsOn([messageId]);
  (held ? setAside : markRemoved)(files);
  return held ? [] : files;
}

// ------------------------------------------------------------- by age ---

/** The fewest days an account can choose. */
export const LEAST_DAYS = 7;
const DAY = 86_400_000;
const BATCH = 500;

const stamp = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

/**
 * Messages of an account past their days, and not held.
 *
 * By their number as well as by their date: below the first message that is
 * still inside its days. One that was written while the clock was wrong has a
 * date of its own, and is as old as those beside it.
 */
const PAST = `x.tenant_id = @tenant AND x.created_at < @before
  AND x.id < coalesce((SELECT min(y.id) FROM chat_messages y WHERE y.tenant_id = @tenant AND y.created_at >= @before AND y.created_at <= @now), 9e15)
  AND NOT ${HELD}`;
const span = (tenantId, days, now) => ({ tenant: tenantId, before: stamp(now - days * DAY), now: stamp(now + DAY) });

/** What would go now if an account kept messages for so many days. For asking before it is done. */
export function wouldGo(tenantId, days, now = Date.now()) {
  if (!days) return { messages: 0, files: 0 };
  const at = span(tenantId, days, now);
  return {
    messages: db.prepare(`SELECT count(*) AS n FROM chat_messages x WHERE ${PAST}`).get(at).n,
    files: db.prepare(`SELECT count(*) AS n FROM chat_messages x JOIN chat_files f ON f.message_id = x.id AND f.status IN ('stored', 'held') WHERE ${PAST}`).get(at).n,
  };
}

const CLOCK = 'chat_sweep_clock';
/** How long the clock has run on without a jump, as far as the sweeps have seen, in ms. */
export function steadyFor(now = Date.now()) {
  let seen = {};
  try {
    seen = JSON.parse(db.prepare('SELECT value FROM platform_settings WHERE key = ?').get(CLOCK)?.value || '{}');
  } catch {
    // Not one of ours: begin again.
  }
  const gap = now - Number(seen.at);
  const since = gap >= 0 && gap < 3 * DAY && Number(seen.since) <= now ? Number(seen.since) : now;
  db.prepare(
    `INSERT INTO platform_settings (key, value, updated_by) VALUES (?, ?, 'the phone system')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
  ).run(CLOCK, JSON.stringify({ at: now, since }));
  return now - since;
}

let running = false;
/**
 * Deletes what is past its days, and what a hold kept that no hold keeps any
 * more. A piece at a time with a pause between, so that the portal goes on
 * answering however much there is.
 */
export async function pruneChat({ now = Date.now(), forMs = 5 * 60_000 } = {}) {
  const out = { messages: 0, files: 0, waiting: false };
  if (running) return out;
  running = true;
  try {
    const steady = steadyFor(now);
    if (steady < DAY) return { ...out, waiting: true };
    const end = Date.now() + forMs;
    tidyAfterHolds();
    const accounts = db
      .prepare('SELECT id, chat_retention_days AS days FROM tenants WHERE chat_retention_days >= ? AND chat_retention_set_at <= ?')
      .all(LEAST_DAYS, stamp(now - DAY));
    for (const { id, days } of accounts) {
      const gone = { messages: 0, files: 0 };
      for (;;) {
        const { messages, files } = onePiece(span(id, days, now));
        gone.messages += messages;
        gone.files += files.length;
        takeOffDisk(files);
        if (messages < BATCH || Date.now() > end) break;
        await new Promise((resume) => setImmediate(resume));
      }
      if (!gone.messages) continue;
      out.messages += gone.messages;
      out.files += gone.files;
      // The record that they were destroyed, and by which rule: by number.
      audit({ user: { email: 'system', role: 'system' } }, { action: 'chat.expired', entity: 'tenant', entityId: id, tenantId: id, detail: { ...gone, kept_for_days: days } });
      if (Date.now() > end) break;
    }
    return out;
  } finally {
    running = false;
  }
}

/** Chosen and deleted in one go, so that a hold placed meanwhile is either seen or comes after. */
const onePiece = db.transaction((at) => {
  const ids = db.prepare(`SELECT x.id FROM chat_messages x WHERE ${PAST} ORDER BY x.id LIMIT ${BATCH}`).all(at).map((m) => m.id);
  if (!ids.length) return { messages: 0, files: [] };
  const marks = ids.map(() => '?').join(',');
  const files = db.prepare(`SELECT id FROM chat_files WHERE message_id IN (${marks}) AND status <> 'removed'`).all(...ids).map((f) => f.id);
  markRemoved(files);
  db.prepare(`DELETE FROM chat_versions WHERE message_id IN (${marks})`).run(...ids);
  // Whom it called and what was put on it go with it.
  db.prepare(`DELETE FROM chat_messages WHERE id IN (${marks})`).run(...ids);
  return { messages: ids.length, files };
});

/** Earlier words, and files of deleted messages, that were there for a hold and for nothing else. */
function tidyAfterHolds() {
  db.prepare(
    `DELETE FROM chat_versions WHERE id IN (
       SELECT v.id FROM chat_versions v LEFT JOIN chat_messages x ON x.id = v.message_id WHERE x.id IS NULL OR NOT ${HELD})`,
  ).run();
  discard(
    db
      .prepare(`SELECT f.id FROM chat_files f LEFT JOIN chat_messages x ON x.id = f.message_id WHERE f.status = 'held' AND (x.id IS NULL OR NOT ${HELD})`)
      .all()
      .map((f) => f.id),
  );
}

// ------------------------------------------------------- for the report ---

export const openHolds = (tenantId) => db.prepare('SELECT count(*) AS n FROM chat_holds WHERE tenant_id = ? AND released_at IS NULL').get(tenantId).n;

/** For the data protection page: by number, and whether the rule is being kept. */
export function chatKept(tenantId) {
  const t = db.prepare('SELECT chat_allowed, chat_enabled, chat_retention_days, chat_retention_set_at FROM tenants WHERE id = ?').get(tenantId) ?? { chat_retention_days: 0 };
  const count = (sql) => db.prepare(sql).get(tenantId).n;
  // A day for the change to begin and one for the clock: past that, it is behind.
  const due = t.chat_retention_days && String(t.chat_retention_set_at) < stamp(Date.now() - 2 * DAY);
  return {
    on: Boolean(t.chat_allowed && t.chat_enabled),
    messages: count("SELECT count(*) AS n FROM chat_messages WHERE tenant_id = ? AND kind = 'text' AND deleted_at IS NULL"),
    files: count("SELECT count(*) AS n FROM chat_files WHERE tenant_id = ? AND status IN ('stored', 'held')"),
    days: t.chat_retention_days,
    holds: openHolds(tenantId),
    overdue: due ? wouldGo(tenantId, t.chat_retention_days + 2).messages : 0,
    disposed_90d: count(
      `SELECT coalesce(sum(json_extract(detail, '$.messages')), 0) AS n FROM audit_log
        WHERE tenant_id = ? AND action = 'chat.expired' AND created_at >= datetime('now', '-90 days')`,
    ),
  };
}
