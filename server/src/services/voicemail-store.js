import fs from 'node:fs';
import path from 'node:path';
import { db } from './../db/index.js';
import { writeWav } from './recording-store.js';
import {
  boxFor, relativePathFor, resolveFile, sha256File, expiryFor, storageRoot,
} from './voicemail.js';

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
  return {
    name: (named ? named[1] : '').trim(),
    number: (named ? named[2] : cid).trim(),
    duration: Number(info.duration || 0),
    origtime: info.origtime ? new Date(Number(info.origtime) * 1000).toISOString() : null,
    folder: info.folder ?? null,
  };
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
}) {
  const full = resolveFile(relativePath);
  if (!full) throw new Error(`Refusing to index a message outside the voicemail root: ${relativePath}`);
  const stat = fs.existsSync(full) ? fs.statSync(full) : null;

  db.prepare(
    `INSERT INTO voicemail_messages
       (tenant_id, box_id, msg_id, folder, caller_id_num, caller_id_name, called_number,
        duration, path, format, bytes, sha256, status, received_at, expires_at,
        delivered_to, delivery_status, transcript_status)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(tenant_id, path) DO UPDATE SET
       folder   = excluded.folder,
       duration = excluded.duration,
       bytes    = excluded.bytes,
       sha256   = excluded.sha256,
       status   = excluded.status`,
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
    stat?.size ?? 0,
    stat ? sha256File(full) : '',
    stat ? 'stored' : 'missing',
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
  );

  return db
    .prepare('SELECT * FROM voicemail_messages WHERE tenant_id = ? AND path = ?')
    .get(Number(tenantId), relativePath);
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

export function scanSpool(tenantId = null) {
  const root = storageRoot();
  if (!fs.existsSync(root)) return { found: 0, indexed: 0, missing: 0 };
  const now = Date.now();

  const boxes = db
    .prepare(`SELECT * FROM voicemail_boxes ${tenantId ? 'WHERE tenant_id = ?' : ''}`)
    .all(...(tenantId ? [Number(tenantId)] : []));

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
        const info = fs.existsSync(txt) ? parseMessageInfo(fs.readFileSync(txt, 'utf8')) : {};
        const already = db
          .prepare('SELECT id FROM voicemail_messages WHERE tenant_id=? AND path=?')
          .get(box.tenant_id, relative);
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
  const rows = db
    .prepare(
      `SELECT id, path FROM voicemail_messages
        WHERE status='stored' ${tenantId ? 'AND tenant_id = ?' : ''}`,
    )
    .all(...(tenantId ? [Number(tenantId)] : []));
  let missing = 0;
  for (const r of rows) {
    const full = resolveFile(r.path);
    if (full && fs.existsSync(full)) continue;
    db.prepare(`UPDATE voicemail_messages SET status='missing' WHERE id=?`).run(r.id);
    missing++;
  }

  return { found, indexed, missing };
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
  const next = db
    .prepare('SELECT count(*) AS n FROM voicemail_messages WHERE box_id = ?')
    .get(Number(box.id)).n;
  const msgId = `msg${String(next).padStart(4, '0')}`;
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
