import crypto from 'node:crypto';
import { decrypt, encrypt } from '../lib/secrets.js';
import { randomPin } from '../lib/slug.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from '../db/index.js';
import { mediaToken, verifyMediaToken } from '../lib/media-token.js';

/**
 * Voicemail.
 *
 * A message is somebody speaking to one person in confidence, believing only
 * that person will hear it. That makes it *more* private than a call
 * recording, not less -- a recording at least announces itself. So access
 * here is narrower than anywhere else in the platform: the holder of the
 * mailbox, and nobody else by default.
 *
 * The switch owns taking messages and the retrieval menu; app_voicemail is
 * good at both and reimplementing them would be worse. This module owns the
 * mailboxes, who may hear what, and how long messages are kept -- and reads
 * the same spool Asterisk writes to, so the portal and the handset show the
 * same inbox rather than two divergent ones.
 */

const here = path.dirname(fileURLToPath(import.meta.url));

/** Retention default. Messages are not kept forever by accident. */
export const DEFAULT_RETENTION_DAYS = 90;

// ---------------------------------------------------------------- storage ---

/**
 * Asterisk's voicemail spool. The portal only ever reads from it, and only
 * through resolveFile().
 */
export function storageRoot() {
  return path.resolve(
    process.env.VOICEMAIL_DIR || path.join(here, '..', '..', 'data', 'voicemail'),
  );
}

/**
 * Turns a stored relative path into an absolute one, and refuses anything
 * that escapes the root.
 *
 * The check is on the resolved path rather than the string: `a/../../etc/
 * passwd` has no leading slash and looks harmless until it is joined. A row
 * in the database is not a trusted input -- Asterisk writes into this table's
 * territory too.
 */
export function resolveFile(relative) {
  const root = storageRoot();
  const full = path.resolve(root, String(relative ?? ''));
  return full === root || full.startsWith(root + path.sep) ? full : null;
}

/** `tenant-3/1001/INBOX/msg0000.wav` -- the shape app_voicemail already uses. */
export function relativePathFor({ tenantId, mailbox, folder = 'INBOX', msgId }) {
  const safe = (v) => String(v ?? '').replace(/[^A-Za-z0-9_-]/g, '') || 'x';
  return path.posix.join(`tenant-${Number(tenantId)}`, safe(mailbox), safe(folder), `${safe(msgId)}.wav`);
}

export const mimeFor = (format) =>
  ({ wav: 'audio/wav', WAV: 'audio/wav', mp3: 'audio/mpeg', gsm: 'audio/gsm', ogg: 'audio/ogg' })[
    String(format || '')
  ] ?? 'audio/wav';

export function sha256File(absolute) {
  return crypto.createHash('sha256').update(fs.readFileSync(absolute)).digest('hex');
}

// --------------------------------------------------------------- mailboxes ---

export const boxFor = (id) =>
  db.prepare('SELECT * FROM voicemail_boxes WHERE id = ?').get(Number(id)) ?? null;

export const boxForExtension = (extensionId) =>
  db.prepare('SELECT * FROM voicemail_boxes WHERE extension_id = ?').get(Number(extensionId)) ?? null;

/**
 * Creates the mailbox for an extension if it has none.
 *
 * Called when an extension is created or has voicemail switched on, because a
 * line with voicemail enabled and no mailbox is the failure the dialplan
 * cannot see: VoiceMail() is generated, the caller is told to leave a message,
 * and the switch has nowhere to put it.
 */
export function ensureBoxForExtension(extension) {
  if (!extension?.voicemail_enabled) return boxForExtension(extension.id);
  const existing = boxForExtension(extension.id);
  if (existing) return existing;

  const info = db
    .prepare(
      `INSERT INTO voicemail_boxes (tenant_id, extension_id, mailbox, name, pin, email)
       VALUES (?,?,?,?,?,?)
       ON CONFLICT(tenant_id, mailbox) DO NOTHING`,
    )
    .run(
      extension.tenant_id,
      extension.id,
      extension.number,
      extension.display_name ?? '',
      extension.voicemail_pin || encrypt(randomPin(4)),
      // Only if the line is set to email its messages. An address on a
      // mailbox that is not meant to email is how messages quietly leave.
      extension.vm_to_email ? (extension.email ?? '') : '',
    );
  return info.changes
    ? boxFor(info.lastInsertRowid)
    : db
        .prepare('SELECT * FROM voicemail_boxes WHERE tenant_id = ? AND mailbox = ?')
        .get(extension.tenant_id, extension.number);
}

/**
 * Brings every mailbox into line with its extension. Idempotent, and run at
 * migration time so an existing install gets mailboxes for the lines that
 * have had voicemail switched on all along with nowhere to put a message.
 */
export function syncBoxes(tenantId = null) {
  const exts = db
    .prepare(
      `SELECT * FROM extensions
        WHERE voicemail_enabled = 1 ${tenantId ? 'AND tenant_id = ?' : ''}`,
    )
    .all(...(tenantId ? [Number(tenantId)] : []));
  let created = 0;
  for (const e of exts) {
    if (boxForExtension(e.id)) continue;
    if (ensureBoxForExtension(e)) created++;
  }
  return { extensions: exts.length, created };
}

/**
 * Reads back PINs changed from a handset.
 *
 * app_voicemail lets somebody change their PIN from the retrieval menu, and by
 * default writes the new one back into voicemail.conf. That file is generated,
 * so the next sync would silently revert it -- a person sets a new PIN, it
 * works, and a minute later their old one is back. voicemail.conf therefore
 * sets `passwordlocation=spooldir`, which puts it in `secret.conf` beside the
 * mailbox instead, where regeneration cannot touch it.
 *
 * Which leaves the other half of the problem: the portal would go on showing
 * the PIN it last wrote, and an administrator reading it out to somebody would
 * be reading out a PIN that no longer opens the mailbox. So the spool is the
 * authority here and this copies from it, not to it.
 *
 * Called from the sync before the file is rendered, so one pass both learns
 * the new PIN and writes it back out.
 */
export function syncPinsFromSpool() {
  const root = storageRoot();
  if (!fs.existsSync(root)) return { checked: 0, updated: 0 };

  const boxes = db.prepare("SELECT * FROM voicemail_boxes WHERE status = 'active'").all();
  let checked = 0;
  let updated = 0;
  for (const box of boxes) {
    const file = resolveFile(path.posix.join(`tenant-${box.tenant_id}`, box.mailbox, 'secret.conf'));
    if (!file || !fs.existsSync(file)) continue;
    checked++;
    let pin;
    try {
      pin = /^\s*password\s*=\s*(\S+)\s*$/m.exec(fs.readFileSync(file, 'utf8'))?.[1];
    } catch {
      // Unreadable spool. Not a reason to fail the sync -- the mailbox still
      // works, the portal just shows the older PIN.
      continue;
    }
    // Digits only, and never empty: anything else is a file we do not
    // understand, and overwriting a working PIN with it would lock the
    // mailbox out of the portal's copy for no gain.
    if (!pin || !/^\d+$/.test(pin)) continue;
    if (decrypt(box.pin) === pin) continue;
    db.prepare('UPDATE voicemail_boxes SET pin = ?, updated_at = datetime(\'now\') WHERE id = ?')
      .run(encrypt(pin), box.id);
    updated++;
  }
  return { checked, updated };
}

// ------------------------------------------------------------------ counts ---

/**
 * New and saved counts per mailbox -- what drives the message-waiting lamp on
 * the handset and the badge in the portal.
 */
export function counts(boxId) {
  return db
    .prepare(
      `SELECT coalesce(sum(CASE WHEN listened_at IS NULL THEN 1 ELSE 0 END), 0) AS unheard,
              coalesce(sum(CASE WHEN listened_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS heard,
              count(*) AS total,
              coalesce(sum(duration), 0) AS seconds
         FROM voicemail_messages
        WHERE box_id = ? AND status = 'stored'`,
    )
    .get(Number(boxId));
}

// ------------------------------------------------------------------ access ---

/**
 * Whose mailbox is this? A message belongs to the person holding the line it
 * was left on. A general mailbox -- a DID that goes to voicemail, a
 * department box -- has no holder, so only administrators reach it.
 */
export function holderOf(box) {
  if (!box?.extension_id) return null;
  const row = db.prepare('SELECT user_id FROM extensions WHERE id = ?').get(box.extension_id);
  return row?.user_id ?? null;
}

/**
 * Who may hear a message.
 *
 *   customer_user   their own mailbox only
 *   customer_admin  any mailbox on their account -- they are the data
 *                   controller, and somebody has to be able to reach the
 *                   messages of a person who has left
 *   reseller/super  nobody's, unless the account has granted provider
 *                   playback -- the same switch that governs call recordings,
 *                   because it is the same question and one answer is easier
 *                   to reason about than two
 *
 * Returns a reason when the answer is no, so the API can say which of these
 * it was rather than a flat 403.
 */
export function playbackDenial(req, box, message, recordingSettings) {
  if (message && message.status === 'deleted') return 'This message has been deleted';
  if (message && message.status === 'missing') return 'The audio for this message is missing';

  const role = req.user.role;
  if (role === 'customer_user') {
    return holderOf(box) === req.user.id ? null : 'You can only listen to your own voicemail';
  }
  if (role === 'customer_admin') return null;
  if (!recordingSettings?.allow_provider_playback) {
    return 'This account has not granted its provider access to call audio';
  }
  return null;
}

/** SQL narrowing a message query to what this caller may see. */
export function messageFilter(req) {
  const { sql, params } = req.scope.tenantFilter('m.tenant_id');
  if (req.user.role === 'customer_user') {
    // Their own lines only. A colleague's messages are not theirs to know
    // the existence of, let alone hear.
    return {
      sql: `${sql} AND m.box_id IN (
              SELECT b.id FROM voicemail_boxes b
               JOIN extensions e ON e.id = b.extension_id
              WHERE e.user_id = ?)`,
      params: [...params, req.user.id],
    };
  }
  return { sql, params };
}

// -------------------------------------------------------------- retention ---

export function expiryFor(receivedAt, days = DEFAULT_RETENTION_DAYS) {
  const n = Number(days);
  if (!Number.isFinite(n) || n <= 0) return null;
  const at = new Date(receivedAt);
  if (Number.isNaN(at.getTime())) return null;
  at.setUTCDate(at.getUTCDate() + n);
  return at.toISOString();
}

/**
 * Deletes the audio of expired messages, leaving the row marked deleted.
 *
 * Unheard messages are left alone whatever their age. Destroying something
 * nobody has listened to is a different act from clearing out an inbox that
 * has been read -- and a person back from three months' leave should still
 * find their messages.
 */
export function sweepExpired({ now = new Date().toISOString() } = {}) {
  const due = db
    .prepare(
      `SELECT id, path FROM voicemail_messages
        WHERE status = 'stored' AND listened_at IS NOT NULL
          AND expires_at IS NOT NULL AND expires_at <= ?`,
    )
    .all(now);

  let removed = 0;
  let failed = 0;
  for (const m of due) {
    const full = resolveFile(m.path);
    try {
      if (full && fs.existsSync(full)) fs.unlinkSync(full);
      db.prepare(
        `UPDATE voicemail_messages SET status='deleted', deleted_at=?, deleted_by='retention', bytes=0
          WHERE id=?`,
      ).run(now, m.id);
      removed++;
    } catch (err) {
      console.error(`[voicemail] could not delete ${m.path}: ${err.message}`);
      failed++;
    }
  }
  // The mailbox's own retention: delete messages after N days, whether or not
  // anybody listened.
  //
  // A separate rule from expires_at above, which is "delete N days after it
  // was heard" and only ever touches a message somebody has played. Both are
  // wanted and they answer different questions -- one is tidying, the other is
  // a retention policy somebody set because they do not want a year of
  // recorded voices sitting on a disk. Applied here rather than by stamping
  // expires_at at delivery, so changing the policy applies to messages already
  // in the box instead of only to ones that arrive afterwards.
  const aged = db
    .prepare(
      // -1 on the mailbox means follow the account. 0 means never, chosen
      // deliberately, and the two must not collapse: reading an existing 0 as
      // "follow the account" would delete messages somebody had explicitly
      // asked to keep, once, quietly, on the upgrade that introduced this.
      `SELECT m.id, m.path FROM voicemail_messages m
         JOIN voicemail_boxes b ON b.id = m.box_id
         JOIN tenants t ON t.id = b.tenant_id
        WHERE m.status = 'stored'
          AND CASE WHEN b.retention_days = -1 THEN t.voicemail_retention_days
                   ELSE b.retention_days END > 0
          AND julianday(?) - julianday(m.received_at) >=
              CASE WHEN b.retention_days = -1 THEN t.voicemail_retention_days
                   ELSE b.retention_days END`,
    )
    .all(now);
  for (const m of aged) {
    const full = resolveFile(m.path);
    try {
      if (full && fs.existsSync(full)) fs.unlinkSync(full);
      db.prepare(
        `UPDATE voicemail_messages SET status='deleted', deleted_at=?, deleted_by='retention', bytes=0
          WHERE id=?`,
      ).run(now, m.id);
      removed++;
    } catch (err) {
      console.error(`[voicemail] could not delete ${m.path}: ${err.message}`);
      failed++;
    }
  }

  const unheard = db
    .prepare(
      `SELECT count(*) AS n FROM voicemail_messages
        WHERE status='stored' AND listened_at IS NULL
          AND expires_at IS NOT NULL AND expires_at <= ?`,
    )
    .get(now).n;

  return { removed, failed, kept_unheard: unheard };
}

// -------------------------------------------------------- playback tokens ---

/**
 * Shared with recordings, keyed on a different `kind` -- so a token minted
 * for a call recording cannot fetch a voicemail message, and the reverse.
 */
export const playbackToken = (messageId, userId) => mediaToken('voicemail', messageId, userId);

export function verifyPlaybackToken(token, expectedId) {
  const claims = verifyMediaToken('voicemail', token, expectedId);
  return claims && { messageId: claims.id, userId: claims.userId };
}
