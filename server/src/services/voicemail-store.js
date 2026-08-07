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
}) {
  const full = resolveFile(relativePath);
  if (!full) throw new Error(`Refusing to index a message outside the voicemail root: ${relativePath}`);
  const stat = fs.existsSync(full) ? fs.statSync(full) : null;

  db.prepare(
    `INSERT INTO voicemail_messages
       (tenant_id, box_id, msg_id, folder, caller_id_num, caller_id_name, called_number,
        duration, path, format, bytes, sha256, status, received_at, expires_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(tenant_id, path) DO UPDATE SET
       folder   = excluded.folder,
       duration = excluded.duration,
       bytes    = excluded.bytes,
       sha256   = excluded.sha256,
       status   = excluded.status`,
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
export function scanSpool(tenantId = null) {
  const root = storageRoot();
  if (!fs.existsSync(root)) return { found: 0, indexed: 0, missing: 0 };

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
        ingest({
          tenantId: box.tenant_id,
          box,
          msgId,
          folder,
          callerName: info.name ?? '',
          callerNumber: info.number ?? '',
          duration: info.duration ?? 0,
          receivedAt: info.origtime ?? new Date().toISOString(),
          relativePath: relative,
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
  });
}
