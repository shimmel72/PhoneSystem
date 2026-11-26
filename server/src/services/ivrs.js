import { db } from '../db/index.js';
import { numberedMailbox, ensureNumberedBox, renumberNumberedBox } from './numbered-mailbox.js';
import { storedJson } from '../lib/config-safe.js';

/**
 * What an IVR menu owns beyond its keys.
 *
 * Its greeting is a recording in the mailbox numbered like the menu -- the
 * same rule as a ring group, for the same reason: any handset can re-record
 * it through the ordinary voicemail menu, and the dialplan reads the folder
 * at call time. Three of that mailbox's slots mean something to a menu:
 *
 *   greet.wav    the menu greeting. "Thank you for calling, press 1 for..."
 *                From the mailbox menu: 0, then 3.
 *   temp.wav     a temporary greeting that overrides it until a date -- the
 *                holiday message that comes down by itself, because the
 *                portal already takes temporary greetings down when they are
 *                due. 0, then 4.
 *   unavail.wav  what a caller hears if a key sends them to this menu's own
 *                mailbox to leave a message. 0, then 1.
 *
 * The mailbox menu is reached two ways, and both ask which mailbox and then
 * the PIN: *98 from a handset on the account, or `*` while the menu's
 * greeting plays -- from any phone, including an outside line that rang the
 * menu's number. Either way only this account's boxes exist. See renderIvrs.
 *
 * And its history: every key pressed, every silence and every wrong key,
 * from the UserEvent the dialplan raises for each. That is what "what do
 * callers actually press" is answered from.
 */

export const ivrMailbox = (ivr) => numberedMailbox(ivr);
export const ensureBoxForIvr = (ivr) => ensureNumberedBox(ivr, { what: 'menu' });
export const renumberIvrBox = (ivr, newNumber) => renumberNumberedBox(ivr, newNumber, { what: 'menu' });

// ------------------------------------------------------------------ events ---

const KINDS = new Set(['enter', 'option', 'direct', 'repeat', 'invalid', 'timeout', 'login']);

/**
 * One thing that happened inside a menu, from the UserEvent the dialplan
 * raises: a caller arriving, a key that meant something, an extension
 * dialled straight through, a replay, a key that meant nothing, a silence,
 * or `*` -- somebody opening the menu's mailbox to re-record it.
 */
export function recordIvrEvent(e) {
  const tenantId = Number(e.ITenant) || null;
  const ivrId = Number(e.IIvr) || null;
  const kind = String(e.IKind ?? '');
  if (!tenantId || !ivrId || !KINDS.has(kind)) return null;
  const ivr = db.prepare('SELECT id FROM ivrs WHERE id = ? AND tenant_id = ?').get(ivrId, tenantId);
  if (!ivr) return null;
  const info = db
    .prepare(
      `INSERT INTO ivr_events (tenant_id, ivr_id, uniqueid, kind, key) VALUES (?,?,?,?,?)`,
    )
    .run(tenantId, ivrId, String(e.IId ?? ''), kind, String(e.IKey ?? '').slice(0, 8));
  return Number(info.lastInsertRowid);
}

// ------------------------------------------------------------------- stats ---

/**
 * What callers did with the menu.
 *
 * Counts of things rather than outcomes per call, deliberately: a caller who
 * pressed nothing twice and then 1 is three events, and the menu's job is
 * to know that two of them were silences. Per-key figures carry the key's
 * current label, looked up now rather than stored with the event, so a
 * relabelled option is reported under its new name.
 */
export function stats(ivrId, { days = 7 } = {}) {
  const ivr = db.prepare('SELECT * FROM ivrs WHERE id = ?').get(Number(ivrId));
  if (!ivr) return null;
  const since = `-${Number(days)} days`;

  const byKind = Object.fromEntries(
    db
      .prepare(
        `SELECT kind, count(*) AS n FROM ivr_events
          WHERE ivr_id = ? AND created_at >= datetime('now', ?) GROUP BY kind`,
      )
      .all(Number(ivrId), since)
      .map((r) => [r.kind, r.n]),
  );

  let options = [];
  try {
    options = storedJson(ivr.options || '[]');
  } catch {
    options = [];
  }
  const labelOf = new Map(options.map((o) => [String(o.digit), o.label || '']));

  const keys = db
    .prepare(
      `SELECT key, kind, count(*) AS presses FROM ivr_events
        WHERE ivr_id = ? AND kind IN ('option','direct') AND created_at >= datetime('now', ?)
        GROUP BY key, kind ORDER BY presses DESC`,
    )
    .all(Number(ivrId), since)
    .map((r) => ({
      key: r.key,
      kind: r.kind,
      presses: r.presses,
      label: r.kind === 'direct' ? 'dialled straight through' : labelOf.get(r.key) ?? '',
      // A key that was pressed and is no longer on the menu: the number is
      // real, the option is gone, and the report should say so rather than
      // show a blank.
      current: r.kind === 'direct' || labelOf.has(r.key),
    }));

  const hourly = db
    .prepare(
      `SELECT cast(strftime('%H', created_at) AS INTEGER) AS hour, count(*) AS entries
         FROM ivr_events WHERE ivr_id = ? AND kind = 'enter' AND created_at >= datetime('now', ?)
        GROUP BY hour ORDER BY hour`,
    )
    .all(Number(ivrId), since);

  const entries = byKind.enter ?? 0;
  const chose = (byKind.option ?? 0) + (byKind.direct ?? 0);
  return {
    days: Number(days),
    entries,
    chose,
    repeats: byKind.repeat ?? 0,
    invalids: byKind.invalid ?? 0,
    timeouts: byKind.timeout ?? 0,
    // `*` at the greeting: not a caller, somebody re-recording it.
    logins: byKind.login ?? 0,
    // Of the callers who arrived, how many ended up choosing something. Over
    // entries rather than events, so a caller who needed two goes counts once.
    chose_pct: entries ? Math.min(100, Math.round((chose / entries) * 100)) : null,
    keys,
    hourly,
  };
}
