import fs from 'node:fs';
import path from 'node:path';
import { db } from './../db/index.js';
import { writeWav } from './recording-store.js';
import {
  asInstant, boxFor, relativePathFor, resolveFile, expiryFor, storageRoot,
} from './voicemail.js';
import { sealIfWanted, locate, sealedPath, mediaExists, readMedia, sha256Of } from '../lib/media-vault.js';
import { notifyInstalls } from './push-provider.js';

/**
 * Getting messages from Asterisk's spool into the database.
 *
 * app_voicemail writes a message as two files in the mailbox folder: the
 * audio (msg0000.wav) and a plain-text `.txt` beside it holding the caller
 * id, the duration and when it arrived. Reading that pair is how the portal
 * shows the same inbox as the handset rather than a second, divergent one.
 *
 * Two ways in:
 *   ingest()      -- one message, from the AMI MessageWaiting event or a scan
 *   scanSpool()   -- walks the spool, for messages that arrived while the
 *                    portal was down, and to notice ones deleted on a phone
 */

/**
 * Parses app_voicemail's `msgNNNN.txt`. It is an ini-style file:
 *
 *   [message]
 *   origmailbox=1001
 *   callerid="Dana Whitfield" <2165550123>
 *   origdate=Fri Aug  7 09:14:22 2026
 *   duration=27
 */
export function parseMessageInfo(text) {
  const info = {};
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = /^([a-z_]+)=(.*)$/i.exec(line.trim());
    if (m) info[m[1].toLowerCase()] = m[2];
  }
  const cid = info.callerid ?? '';
  // `"Dana Whitfield" <2165550123>`, or bare digits, or "unknown".
  const named = /^"?([^"<]*)"?\s*<([^>]*)>$/.exec(cid.trim());
  // Guarded, not trusted. `new Date(NaN).toISOString()` throws, and this runs
  // inside the sweep that walks every mailbox on the switch -- so one .txt
  // with an unreadable origtime, written by an older Asterisk or half-copied
  // by a backup, would stop every message on the platform being indexed. The
  // caller already falls back to "now" for a null.
  const seconds = Number(info.origtime);
  const origtime =
    info.origtime && Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : null;

  return {
    name: (named ? named[1] : '').trim(),
    number: (named ? named[2] : cid).trim(),
    duration: Number(info.duration || 0),
    origtime,
    folder: info.folder ?? null,
  };
}

/** Lets go of a path for another message. The path is unique, and what is left of the old message is its record. */
const GIVE_UP_PATH = "path = path || '.gone-' || id";

/**
 * Keeps each row with its own message when the switch uses a number again.
 *
 * app_voicemail closes the gap a deleted message leaves: delete msg0000 on
 * the phone and what was msg0001 becomes msg0000, or the next caller's does.
 * The row is found by its path, so the new message was laid over the old
 * one's row and showed under the old one's words -- one caller's transcript
 * beside another's name -- and nobody was told it had come, because the row
 * said its email had gone.
 *
 * The same recording, or the same caller at the same second (a message sent
 * on with a comment recorded in front of it), is the same message. Anything
 * else is another one: the row that was here was deleted on the phone, and
 * says so. If the message is one this mailbox already knows under another
 * number, its row moves here with its words and all that was done about it.
 */
function makeRoom({ tenantId, box, folder, msgId, relativePath, sha256, receivedAt, callerNumber }) {
  const here = db
    .prepare('SELECT id, sha256, received_at, caller_id_num FROM voicemail_messages WHERE tenant_id = ? AND path = ?')
    .get(Number(tenantId), relativePath);
  if (here) {
    const same =
      !here.sha256 || here.sha256 === sha256 ||
      (asInstant(here.received_at).getTime() === asInstant(receivedAt).getTime() && here.caller_id_num === callerNumber);
    if (same) return;
  }

  const known = db
    .prepare(
      `SELECT id, path FROM voicemail_messages
        WHERE tenant_id = ? AND box_id = ? AND sha256 = ? AND path != ?
          -- One passed on by a colleague is dated when it was passed on, and
          -- the switch's note beside it says when the caller rang.
          AND (received_at = ? OR forwarded_by != '')
          AND (status != 'deleted' OR deleted_by = 'phone')
        ORDER BY id`,
    )
    .all(Number(tenantId), box.id, sha256, relativePath, receivedAt)
    // The same recording left twice in a second is two messages: one still
    // where its row says it is has not moved.
    .find((row) => {
      const file = resolveFile(row.path);
      return !file || !mediaExists(file) || sha256Of(readMedia(file)) !== sha256;
    });
  if (!here && !known) return;

  db.transaction(() => {
    if (here) {
      db.prepare(
        `UPDATE voicemail_messages
            SET ${GIVE_UP_PATH}, bytes = 0,
                deleted_at = CASE WHEN status = 'deleted' THEN deleted_at ELSE datetime('now') END,
                deleted_by = CASE WHEN status = 'deleted' THEN deleted_by ELSE 'phone' END,
                status = 'deleted'
          WHERE id = ?`,
      ).run(here.id);
    }
    if (known) {
      db.prepare(
        "UPDATE voicemail_messages SET path = ?, msg_id = ?, folder = ?, status = 'stored', deleted_at = NULL, deleted_by = '' WHERE id = ?",
      ).run(relativePath, String(msgId ?? ''), folder, known.id);
    }
  })();
}

/**
 * Records one message. Idempotent on (tenant_id, path): a rescan after a
 * restart updates rather than duplicating, which matters because the spool is
 * the source of truth and we walk it more than once.
 */
export function ingest({
  tenantId,
  box,
  msgId,
  folder = 'INBOX',
  callerName = '',
  callerNumber = '',
  calledNumber = '',
  duration = 0,
  receivedAt = new Date().toISOString(),
  relativePath,
  retentionDays,
  notify = true,
  forwardedBy = '',
}) {
  const full = resolveFile(relativePath);
  if (!full) throw new Error(`Refusing to index a message outside the voicemail root: ${relativePath}`);
  // Measured, hashed and -- where the account's media is encrypted at rest --
  // sealed, before the row is written. See lib/media-vault.js.
  const stat = sealIfWanted(tenantId, full);

  // Numbers in a folder are used again, so the row at this path may be about
  // another message. See makeRoom.
  if (stat.exists) makeRoom({ tenantId, box, folder, msgId, relativePath, sha256: stat.sha256, receivedAt, callerNumber });

  // Whether this row is about to exist for the first time. The upsert below
  // cannot say -- ON CONFLICT DO UPDATE reports a change either way -- and
  // the difference decides whether anybody is told. See the push at the end.
  const created = !db
    .prepare('SELECT 1 FROM voicemail_messages WHERE tenant_id = ? AND path = ?')
    .get(Number(tenantId), relativePath);

  db.prepare(
    `INSERT INTO voicemail_messages
       (tenant_id, box_id, msg_id, folder, caller_id_num, caller_id_name, called_number,
        duration, path, format, bytes, sha256, status, received_at, expires_at,
        delivered_to, delivery_status, transcript_status, forwarded_by,
        sms_to, sms_status)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(tenant_id, path) DO UPDATE SET
       folder   = excluded.folder,
       duration = excluded.duration,
       bytes    = excluded.bytes,
       sha256   = excluded.sha256,
       status   = excluded.status,
       missing_at = CASE WHEN excluded.status = 'stored' THEN NULL ELSE voicemail_messages.missing_at END,
       -- Set when the incoming value has one, kept otherwise.
       --
       -- Forwarding writes the file and then indexes it, and the spool sweep
       -- walks the same directory every minute knowing nothing about who
       -- forwarded what. Whichever gets there first wins the INSERT: if the
       -- sweep does, the row is created with no attribution and the forward's
       -- own ingest arrives at this clause. Taking excluded.forwarded_by
       -- unconditionally would be the opposite bug: every sweep passes an
       -- empty string, so it would wipe the name off every forwarded message
       -- a minute after it was set.
       forwarded_by = CASE WHEN excluded.forwarded_by != ''
                           THEN excluded.forwarded_by
                           ELSE voicemail_messages.forwarded_by END,
       -- Who called, on the same terms and for a sharper reason.
       --
       -- app_voicemail writes the recording and the .txt beside it as two
       -- separate operations, so there is a window where the .wav exists and
       -- the sidecar does not. A pass that lands in it indexes the message
       -- with no caller and a received_at of "now" -- and because these three
       -- columns were absent from this clause, that blank was permanent. The
       -- row rendered as "Unknown" for ever, and the later sweep that
       -- re-ingested it with the real caller updated duration and bytes while
       -- silently leaving the name and number as it found them.
       --
       -- The window was a minute wide and nothing ran inside it until GET
       -- /voicemail started scanning on demand, which fires the instant MWI
       -- says a message arrived -- which is exactly when the sidecar may not
       -- be there yet. So this is a latent bug that on-demand scanning made
       -- reachable, and it is repaired here rather than only avoided.
       --
       -- Conditional, like forwarded_by above: a pass that has no caller must
       -- not wipe one that a previous pass did have.
       caller_id_num  = CASE WHEN excluded.caller_id_num != ''
                             THEN excluded.caller_id_num
                             ELSE voicemail_messages.caller_id_num END,
       caller_id_name = CASE WHEN excluded.caller_id_name != ''
                             THEN excluded.caller_id_name
                             ELSE voicemail_messages.caller_id_name END`,
    // received_at is deliberately NOT repaired here. It falls back to the
    // moment of the scan when the sidecar is unreadable, so carrying it across
    // would march the timestamp forward on every sweep and reorder somebody's
    // inbox under them -- and there is no column saying whether it was read or
    // invented. The race that produced a wrong one is prevented at the source
    // instead: scanSpool skips a recording whose sidecar has not landed yet.

    // Deliberately no delivery columns in the DO UPDATE. The spool is walked
    // repeatedly -- every sweep, and again after a restart -- and carrying
    // the insert values across on conflict would set an already-delivered
    // message back to pending. The customer would get the same voicemail
    // emailed to them once a minute, forever, and the retry policy would look
    // like it was working.
  ).run(
    Number(tenantId),
    Number(box.id),
    String(msgId ?? ''),
    folder,
    callerNumber,
    callerName,
    calledNumber,
    Math.max(0, Math.round(duration)),
    relativePath,
    'wav',
    stat.bytes,
    stat.sha256,
    stat.exists ? 'stored' : 'missing',
    receivedAt,
    expiryFor(receivedAt, retentionDays),
    // Who to tell, resolved now rather than at send time: a mailbox whose
    // address is changed later should not silently redirect the messages
    // already sitting in it.
    box.email ?? '',
    box.email && notify ? 'pending' : '',
    // Only a message somebody is about to be told about. Transcribing the
    // back catalogue on the first sweep after this was switched on would be a
    // provider bill for text nobody asked for and nobody will read.
    box.transcribe && notify ? 'pending' : '',
    forwardedBy,
    // The same rule as the email: resolved now, and only for a message
    // somebody is actually about to be told about. Texting the back catalogue
    // on the first sweep after this was switched on is a carrier bill and a
    // phone full of buzzes about calls from last year.
    box.sms_notify ?? '',
    box.sms_notify && notify ? 'pending' : '',
  );

  const row = db
    .prepare('SELECT * FROM voicemail_messages WHERE tenant_id = ? AND path = ?')
    .get(Number(tenantId), relativePath);

  /*
   * Tell the handset, if this is news and the row is new.
   *
   * `notify` is already the "somebody should be told about this" flag -- it
   * gates the email and the text, and it is false for the back catalogue the
   * first sweep finds. `created` is the other half: the spool is walked
   * repeatedly, and a push per sweep for a message somebody was told about an
   * hour ago is a phone buzzing about nothing, for ever.
   *
   * Best effort, and deliberately not awaited into the caller's path: this
   * runs inside the sweep and inside a request, and a push provider having a
   * bad afternoon must not make either of them fail. A message that is in the
   * database and not pushed is a message somebody sees when they next look,
   * which is where they were before this existed.
   */
  if (notify && created && row) {
    void notifyInstalls({
      extensionId: box.extension_id,
      tenantId: Number(tenantId),
      notification: {
        type: 'voicemail',
        message_id: String(row.id),
        // `from_number`: Google reserves `from` and refuses the push. See
        // fcmReservedKey in push-provider.js.
        from_number: String(row.caller_id_num ?? ''),
        from_name: String(row.caller_id_name ?? ''),
        seconds: String(row.duration ?? 0),
      },
    }).catch((err) => console.warn('[voicemail] could not push the new message:', err.message));
  }

  return row;
}

/**
 * Walks the spool and indexes what it finds.
 *
 * Also marks rows whose audio has gone -- a message deleted from a handset
 * disappears from the spool, and an inbox in the portal that still lists it
 * is worse than one that admits it is gone.
 */
/**
 * How recent a message has to be for finding it to count as it arriving.
 *
 * The spool is the source of truth and the portal may meet it at any point:
 * pointed at a switch that has been taking messages for a year, restarted
 * after a week down, or upgraded to a version that emails. Every message in
 * that spool is new to the database, and treating "new to us" as "new" would
 * email a year of somebody's voicemail to them in one pass -- with the retry
 * policy dutifully making sure it arrived.
 *
 * So a message older than this is indexed, listed and playable, and nobody is
 * told about it. Generous by default, because the cost of being wrong in this
 * direction is one late notification and in the other is a mailbox flood.
 */
export const notifyWithinHours = () =>
  Math.max(0, Number(process.env.VOICEMAIL_NOTIFY_WITHIN_HOURS || 24));

/** Whether finding a message with this timestamp counts as it arriving. */
export const isFresh = (receivedAt, now = Date.now()) =>
  new Date(receivedAt).getTime() >= now - notifyWithinHours() * 3600_000;

/**
 * @param tenantId  One account, or null for every one of them.
 * @param boxIds    Specific mailboxes, or null for all of the account's.
 *
 * boxIds exists so a *request* can freshen an inbox without walking the
 * account. The timer above walks everything once a minute, which is the right
 * shape for a background pass and the wrong one to put in front of somebody
 * pulling to refresh: an account with three hundred mailboxes would stat every
 * file in all of them to answer one person's question about their own.
 *
 * onlyNew is the other half of making this safe on a request path, and it is
 * not an optimisation -- without it the request path is unusable. ingest()
 * calls sealIfWanted() on every file it is handed, which READS AND SHA-256
 * HASHES the whole recording, and it does that whether or not the row already
 * exists. Once a minute in the background that is a fair price for noticing a
 * file that changed underneath the database. Per request, on a mailbox with
 * fifty messages, it is fifty file reads and fifty hashes to answer "is there
 * anything new" -- and with MWI now triggering a fetch per message, it would
 * be that on every message that arrives.
 *
 * So a request indexes what is new and leaves the rest alone. The timer still
 * does the full pass, which is where re-sealing and re-hashing belong.
 */
export function scanSpool(tenantId = null, { boxIds = null, onlyNew = false } = {}) {
  const root = storageRoot();
  if (!fs.existsSync(root)) return { found: 0, indexed: 0, missing: 0 };
  const now = Date.now();

  // An explicit empty list means "these mailboxes", of which there are none --
  // not "all of them". Getting this backwards would walk the whole account for
  // somebody who holds no mailbox at all.
  if (boxIds && !boxIds.length) return { found: 0, indexed: 0, missing: 0 };

  const scoped = boxIds ? `${tenantId ? 'AND' : 'WHERE'} id IN (${boxIds.map(() => '?').join(',')})` : '';
  const boxes = db
    .prepare(`SELECT * FROM voicemail_boxes ${tenantId ? 'WHERE tenant_id = ?' : ''} ${scoped}`)
    .all(...(tenantId ? [Number(tenantId)] : []), ...(boxIds ? boxIds.map(Number) : []));

  let found = 0;
  let indexed = 0;
  for (const box of boxes) {
    for (const folder of ['INBOX', 'Old', 'Urgent']) {
      const dir = resolveFile(path.posix.join(`tenant-${box.tenant_id}`, box.mailbox, folder));
      if (!dir || !fs.existsSync(dir)) continue;
      for (const file of fs.readdirSync(dir)) {
        if (!/^msg\d+\.wav$/i.test(file)) continue;
        found++;
        const msgId = file.replace(/\.wav$/i, '');
        const relative = path.posix.join(`tenant-${box.tenant_id}`, box.mailbox, folder, file);
        const txt = path.join(dir, `${msgId}.txt`);
        const hasInfo = fs.existsSync(txt);
        const info = hasInfo ? parseMessageInfo(fs.readFileSync(txt, 'utf8')) : {};
        const already = db
          .prepare('SELECT id FROM voicemail_messages WHERE tenant_id=? AND path=?')
          .get(box.tenant_id, relative);
        // Already indexed, and this pass was asked for by somebody waiting.
        // See onlyNew above: re-ingesting would re-hash the recording.
        if (onlyNew && already) continue;

        /*
         * The recording is here and the sidecar is not, yet.
         *
         * app_voicemail writes the .wav and the .txt beside it as two separate
         * operations, so there is a window between them. Indexing inside it
         * produces a row with no caller and a received_at of "now" -- and the
         * caller half of that used to be permanent, because the conflict
         * clause above did not repair those columns. It does now, but the
         * timestamp still cannot be, so the honest thing is not to guess.
         *
         * Nothing ever ran inside that window until GET /voicemail started
         * scanning on demand -- which fires the moment MWI says a message
         * arrived, which is precisely when the sidecar may be a few
         * milliseconds behind. So this guard exists because on-demand
         * scanning made a latent race reachable.
         *
         * Only skipped on that path. The background sweep still indexes it:
         * a .wav that has had no .txt for a whole minute is not a race, it is
         * a message whose sidecar is genuinely missing, and a row with an
         * unknown caller beats no row at all. The cost of waiting here is one
         * sweep of lateness for a message that is about to be found anyway.
         */
        if (onlyNew && !hasInfo) continue;

        const receivedAt = info.origtime ?? new Date().toISOString();
        ingest({
          tenantId: box.tenant_id,
          box,
          msgId,
          folder,
          callerName: info.name ?? '',
          callerNumber: info.number ?? '',
          duration: info.duration ?? 0,
          receivedAt,
          relativePath: relative,
          // Only a message that is actually new. Anything already in the Old
          // folder has been listened to on a handset, so a notification for it
          // is late by definition.
          notify: folder === 'INBOX' && isFresh(receivedAt, now),
        });
        if (!already) indexed++;
      }
    }
  }

  // Rows whose file has gone. Deleted from a handset, most likely.
  //
  // Scoped the same way as the walk above, and it has to be: checking every
  // row in the account while having looked at only one mailbox's files would
  // mark every other mailbox's messages missing.
  const rows = db
    .prepare(
      `SELECT id, path FROM voicemail_messages
        WHERE status='stored'
          ${tenantId ? 'AND tenant_id = ?' : ''}
          ${boxIds ? `AND box_id IN (${boxIds.map(() => '?').join(',')})` : ''}`,
    )
    .all(...(tenantId ? [Number(tenantId)] : []), ...(boxIds ? boxIds.map(Number) : []));
  let missing = 0;
  for (const r of rows) {
    const full = resolveFile(r.path);
    if (full && mediaExists(full)) continue;
    db.prepare(`UPDATE voicemail_messages SET status='missing', missing_at=datetime('now') WHERE id=?`).run(r.id);
    missing++;
  }

  return { found, indexed, missing };
}

/** The folders app_voicemail keeps messages in, and what each one means here. */
export const FOLDERS = {
  INBOX: 'INBOX',
  Old: 'Old',
  Urgent: 'Urgent',
};

/**
 * The next free message number in a folder.
 *
 * app_voicemail numbers messages per folder, not per mailbox, so INBOX and
 * Old each have their own msg0000. Moving a message across without renumbering
 * would overwrite whatever already sat at that number in the destination --
 * one message silently replacing another, with the row for the lost one still
 * on screen pointing at the survivor's audio.
 */
function nextMessageId(dir) {
  const taken = new Set(
    fs.existsSync(dir)
      ? fs.readdirSync(dir)
          .map((f) => /^msg(\d+)\./i.exec(f)?.[1])
          .filter(Boolean)
          .map(Number)
      : [],
  );
  let n = 0;
  while (taken.has(n)) n++;
  return `msg${String(n).padStart(4, '0')}`;
}

/**
 * Moves a message between folders, on disk and in the database.
 *
 * The spool is the authority -- it is what the handset reads -- so saving a
 * message in the portal has to move the file, or the person's phone still
 * shows it as new. Updating only the row would make the two disagree in the
 * direction nobody checks.
 *
 * Both files move. app_voicemail keeps the caller details in a .txt beside
 * the audio, and a folder holding one without the other is a message it
 * cannot read back.
 */
export function moveToFolder(message, folder) {
  if (!Object.hasOwn(FOLDERS, folder)) throw new Error(`Not a voicemail folder: ${folder}`);
  const box = db.prepare('SELECT * FROM voicemail_boxes WHERE id = ?').get(message.box_id);
  if (!box) throw new Error('The mailbox this message belongs to is gone');
  if (message.folder === folder) return message;

  const from = resolveFile(message.path);
  const dir = resolveFile(path.posix.join(`tenant-${box.tenant_id}`, String(box.mailbox), folder));
  if (!from || !dir) throw new Error('Refusing to move a message outside the voicemail root');
  fs.mkdirSync(dir, { recursive: true });

  const msgId = nextMessageId(dir);
  const relative = path.posix.join(
    `tenant-${box.tenant_id}`, String(box.mailbox), folder, `${msgId}.wav`,
  );

  // Whichever form the audio is in. A sealed message moved as though it were
  // plaintext leaves the ciphertext behind under the old name and the row
  // pointing at nothing -- the message is then "missing" on the next scan,
  // with the audio still on disk.
  const at = locate(from);
  if (at.exists) {
    const to = path.join(dir, `${msgId}.wav`);
    fs.renameSync(at.path, at.sealed ? sealedPath(to) : to);
    const info = from.replace(/\.[^.]+$/, '.txt');
    if (fs.existsSync(info)) fs.renameSync(info, path.join(dir, `${msgId}.txt`));
  }

  // The number is free on disk, and may still be on the row of a message that
  // was deleted from it.
  db.prepare(`UPDATE voicemail_messages SET ${GIVE_UP_PATH} WHERE tenant_id = ? AND path = ? AND id != ?`)
    .run(message.tenant_id, relative, message.id);
  db.prepare('UPDATE voicemail_messages SET folder = ?, path = ?, msg_id = ? WHERE id = ?')
    .run(folder, relative, msgId, message.id);
  return db.prepare('SELECT * FROM voicemail_messages WHERE id = ?').get(message.id);
}

/**
 * Puts a copy of one message in another mailbox.
 *
 * A copy, not a move: forwarding a voicemail to a colleague must not take it
 * out of your own inbox, which is what a rename would do and what somebody
 * would only notice when they went looking for it again.
 *
 * The caller details go across unchanged, so the person receiving it sees who
 * originally rang rather than who passed it on -- that is the useful fact, and
 * `forwarded_by` carries the other half.
 */
export function copyToMailbox(message, target, { forwardedBy = '' } = {}) {
  const dir = resolveFile(path.posix.join(`tenant-${target.tenant_id}`, String(target.mailbox), 'INBOX'));
  const from = resolveFile(message.path);
  if (!dir || !from) throw new Error('Refusing to copy a message outside the voicemail root');
  const source = locate(from);
  if (!source.exists) throw new Error('The recording is no longer on disk');
  fs.mkdirSync(dir, { recursive: true });

  const msgId = nextMessageId(dir);
  const relative = path.posix.join(
    `tenant-${target.tenant_id}`, String(target.mailbox), 'INBOX', `${msgId}.wav`,
  );
  // Copied in whatever form it is in: a sealed message stays sealed in the
  // mailbox it is forwarded to, rather than being decrypted into the clear on
  // the way. Both mailboxes belong to the same platform and the same key.
  const target_wav = path.join(dir, `${msgId}.wav`);
  fs.copyFileSync(source.path, source.sealed ? sealedPath(target_wav) : target_wav);
  // A .txt is written rather than copied, because origmailbox has to name the
  // new box: app_voicemail reads that back when the recipient plays it, and a
  // file claiming to belong to somebody else's mailbox is one it mis-reports.
  fs.writeFileSync(
    path.join(dir, `${msgId}.txt`),
    [
      '[message]',
      `origmailbox=${target.mailbox}`,
      `callerid="${String(message.caller_id_name ?? '').replace(/"/g, '')}" <${message.caller_id_num ?? ''}>`,
      `origtime=${Math.floor((asInstant(message.received_at).getTime() || Date.now()) / 1000)}`,
      `duration=${message.duration ?? 0}`,
      '',
    ].join('\n'),
  );

  return ingest({
    tenantId: target.tenant_id,
    box: target,
    msgId,
    folder: 'INBOX',
    callerName: message.caller_id_name ?? '',
    callerNumber: message.caller_id_num ?? '',
    calledNumber: message.called_number ?? '',
    duration: message.duration ?? 0,
    // Now, not when the original arrived: it is new to this person, and dating
    // it to the original would file it below messages they have already dealt
    // with and drop it past the notify window unheard.
    receivedAt: new Date().toISOString(),
    relativePath: relative,
    forwardedBy,
  });
}

/**
 * Writes a message the way Asterisk would, for the simulated switch: a real
 * playable WAV and the .txt beside it. A demo inbox whose player does nothing
 * exercises the plumbing and not the thing people actually use.
 */
export function leaveSimulated({
  tenantId, box, callerName, callerNumber, calledNumber = '', duration = 20, receivedAt,
}) {
  const at = receivedAt ?? new Date().toISOString();
  // Numbered from what is in the folder, not from a count of rows.
  //
  // Counting rows was wrong in two directions: it counts every folder, so a
  // saved message left a gap, and it goes *down* when one is deleted -- so
  // the next message written would take a number a surviving file already
  // held, overwriting it. app_voicemail numbers per folder and so does this.
  const dir = resolveFile(path.posix.join(`tenant-${tenantId}`, String(box.mailbox), 'INBOX'));
  if (!dir) return null;
  const msgId = nextMessageId(dir);
  const relative = relativePathFor({ tenantId, mailbox: box.mailbox, folder: 'INBOX', msgId });
  const full = resolveFile(relative);
  if (!full) return null;

  // Real calls run to minutes; writing minutes of audio per demo message
  // would fill a laptop for no benefit.
  writeWav(full, { seconds: Math.min(5, Math.max(1, duration / 8)), tone: 300 + ((box.id * 37) % 5) * 60 });
  fs.writeFileSync(
    path.join(path.dirname(full), `${msgId}.txt`),
    [
      '[message]',
      `origmailbox=${box.mailbox}`,
      `callerid="${callerName}" <${callerNumber}>`,
      `origtime=${Math.floor(new Date(at).getTime() / 1000)}`,
      `duration=${duration}`,
      '',
    ].join('\n'),
  );

  return ingest({
    tenantId, box, msgId, callerName, callerNumber, calledNumber, duration, receivedAt: at,
    relativePath: relative,
    // The same rule the spool walk uses. The demo seed spreads messages across
    // the last few weeks, and without this, seeding a deployment that has real
    // mail configured emails two dozen invented voicemails to whoever the
    // mailboxes point at.
    notify: isFresh(at),
  });
}
