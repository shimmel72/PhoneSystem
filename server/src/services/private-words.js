import { db } from '../db/index.js';
import { decrypt, encrypt } from '../lib/secrets.js';

/**
 * What people said on the telephone, as text.
 *
 * A transcript is the message or the call in a form that is easier to read,
 * copy and search than the sound of it. The sound can be sealed on disk; the
 * words sat beside it in the database as they were spoken, on an account
 * holding health information as on any other. So they are kept under the
 * platform's key, like a SIP password, and opened as they are read.
 *
 * Every reader takes a value from before this as it is, so rows written in the
 * clear go on working and are sealed a few at a time (tidyWords).
 */

let complained = false;

/** The words of a stored transcript. Empty, and said once in the log, when the key does not open it. */
export function openWords(stored) {
  try {
    return decrypt(stored ?? '');
  } catch {
    // One row that will not open must not take the whole inbox with it.
    if (!complained) console.error('[transcripts] a stored transcript does not open with the key in use, so it is shown as empty. See docs/encryption.md.');
    complained = true;
    return '';
  }
}

export const sealWords = (text) => encrypt(String(text ?? ''));

/** A row as the rest of the portal reads it. */
export const withWords = (row) => (row && row.transcript ? { ...row, transcript: openWords(row.transcript) } : row);

/** A row for somebody who may not hear the message. Why there are no words stays: it is about the service, and support needs it. */
export const withoutWords = (row) => ({ ...row, transcript: '' });

const TABLES = ['voicemail_messages', 'recordings'];
const IN_THE_CLEAR = "transcript != '' AND substr(transcript, 1, 7) != 'enc:v1:'";
/** Sealed once and never written in the clear again, so a pass that finds none is the last. */
const sealed = new Set();
/** How long the words of a message whose audio has gone wait for it to come back. */
export const MISSING_DAYS = 7;

/**
 * A little housekeeping, on the voicemail sweep: at most `limit` rows of each
 * kind a pass, because the first pass after the update may find years of them
 * and the portal answers nobody while it writes.
 *
 *   the words of a deleted message go
 *   the words of a message taken off the switch go after a week. Not at once:
 *     a disk that is not mounted looks the same
 *   words from before they were sealed are sealed
 */
export function tidyWords({ limit = 200 } = {}) {
  const out = { erased: 0, sealed: 0 };
  // What SQLite lets go of is overwritten rather than left in the file.
  db.pragma('secure_delete = ON');
  try {
    db.transaction(() => {
      out.erased += db
        .prepare(
          `UPDATE voicemail_messages SET transcript = '', transcript_status = '', transcript_error = ''
            WHERE id IN (SELECT id FROM voicemail_messages
                          WHERE transcript != '' AND (status = 'deleted'
                             OR (status = 'missing' AND missing_at <= datetime('now', '-${MISSING_DAYS} days'))) LIMIT ?)`,
        )
        .run(limit).changes;
      // Gone since before this was written down: the week starts now.
      db.prepare("UPDATE voicemail_messages SET missing_at = datetime('now') WHERE status = 'missing' AND missing_at IS NULL").run();
      for (const table of TABLES) {
        if (sealed.has(table)) continue;
        const rows = db.prepare(`SELECT id, transcript FROM ${table} WHERE ${IN_THE_CLEAR} LIMIT ?`).all(limit);
        if (rows.length < limit) sealed.add(table);
        const write = db.prepare(`UPDATE ${table} SET transcript = ? WHERE id = ?`);
        for (const row of rows) out.sealed += write.run(sealWords(row.transcript), row.id).changes;
      }
    })();
  } finally {
    db.pragma('secure_delete = OFF');
  }
  return out;
}

/** Transcripts still as they were spoken, for the doctor. */
export const wordsInTheClear = () =>
  TABLES.reduce((n, table) => n + db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${IN_THE_CLEAR}`).get().n, 0);

/** Test seam: look again, as a portal that has just started does. */
export const lookAgain = () => sealed.clear();
