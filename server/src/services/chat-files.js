import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db } from '../db/index.js';
import { openWords, sealWords } from '../lib/chat-words.js';
import { roomFor } from '../lib/disk-room.js';
import { HttpError } from '../lib/http.js';
import { mediaExists, readMedia, removeMedia, sealBuffer } from '../lib/media-vault.js';
import { pictureIn } from '../lib/picture-size.js';

/**
 * Files sent in team chat: where they are kept, how they come in, and how they
 * go. Who may have one is decided in services/chat.js, by who may read the
 * message it is on.
 *
 * What has to hold:
 *
 *   A file is a stranger's bytes. What it is comes from its first bytes and
 *   never from its name; only the four kinds of picture in
 *   lib/picture-size.js are ever drawn by a page, and everything is handed out
 *   as a download with a name (routes/chat.js), so nothing in one can run in
 *   the portal. Programs are refused. It is not checked for viruses: there is
 *   no scanner here, and the page and docs/team-chat.md say so.
 *
 *   It is never on the disk in the clear, whatever MEDIA_ENCRYPTION says, not
 *   while it is arriving either.
 *
 *   It cannot fill the disk: so much to a file, to a person in a day, to an
 *   account, and nothing at all once the disk is as full as the watchdog
 *   warns about (lib/disk-room.js).
 */

const MB = 1024 * 1024;
export const FILE_LIMITS = {
  bytes: 25 * MB,
  /** In one message. */
  perMessage: 10,
  /** Uploaded and not sent yet, by one person. */
  unsent: 20,
  /** Uploaded by one person in a day, whatever became of it, and what is on its way. Of one stopped before the end, what had arrived. */
  perDay: 500 * MB,
  /** What one part carries. Under 1 MB, which is all an nginx takes that was never told otherwise. */
  part: 900 * 1024,
  name: 200,
  /** Larger than this, a picture is something to download and not to draw: it would hang the page of whoever opened it. */
  pixels: 40_000_000,
  drawn: 10 * MB,
};

/**
 * Names that a computer would run when they are opened. An archive can still
 * hold one, and a document a macro: this is against the ordinary mistake, and
 * is not a virus check.
 */
const PROGRAMS = new Set(
  ('exe msi msp mst bat cmd com scr pif cpl hta js jse mjs vbs vbe wsf wsh ps1 psm1 msh sh bash command run jar jnlp lnk url inf reg scf chm ' +
    'iso img vhd vhdx dmg pkg app apk aab ipa deb rpm appimage appx msix gadget msc xll desktop ' +
    'application appref-ms library-ms search-ms searchconnector-ms settingcontent-ms website py pyw pyz ws wsc sct scpt workflow').split(' '),
);
/** Windows, Linux and Mac programs, whatever they are called. */
const isProgram = (b) =>
  b.toString('latin1', 0, 2) === 'MZ' || b.toString('latin1', 0, 4) === '\x7fELF' ||
  ['cffaedfe', 'cefaedfe', 'feedfacf', 'feedface'].includes(b.toString('hex', 0, 4));
const noPrograms = () => new HttpError(422, 'Programs cannot be sent in chat, because opening one runs it.');

/** Everything a file may be while it is somebody's. */
const THERE = "status IN ('uploading', 'stored')";
/** And while it still takes up room: one kept for a legal hold does. */
const ON_DISK = "status IN ('uploading', 'stored', 'held')";

/**
 * Beside the database, the one place the portal can always write: the
 * recordings are usually in Asterisk's own directory, which it only reads.
 * Backed up and re-keyed with the rest: scripts/lib/backup.mjs.
 */
export const chatRoot = () => path.resolve(process.env.CHAT_MEDIA_DIR || path.join(path.dirname(path.resolve(db.name)), 'chat'));

/** The file a row names, refusing anything that would leave the folder. */
export function resolveChatFile(relative) {
  const root = chatRoot();
  const full = path.resolve(root, String(relative ?? ''));
  return relative && full.startsWith(root + path.sep) ? full : null;
}
const partsOf = (full) => `${full}.parts`;

/** A name as it can be shown and saved: one line, no folder, and nothing in it that turns the letters round. */
export function cleanName(typed) {
  const name = String(typed ?? '')
    .normalize('NFC')
    .split(/[\\/]/).pop()
    // Control characters, and the marks that make "exe.gpj" read as "jpg.exe".
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '')
    .replace(/[<>:"|?*]/g, '_')
    .replace(/^[\s.]+|[\s.]+$/g, '');
  if (name.length <= FILE_LIMITS.name) return name || 'file';
  const ext = path.extname(name).slice(0, 20);
  return name.slice(0, FILE_LIMITS.name - ext.length) + ext;
}

const sum = (sql, ...params) => db.prepare(`SELECT coalesce(sum(bytes), 0) AS bytes, count(*) AS n FROM chat_files WHERE ${sql}`).get(...params);
export const fileBytes = (tenantId) => sum(`tenant_id = ? AND ${ON_DISK}`, tenantId).bytes;

/** Rounded up: a file a byte over 25 MB is not "25 MB" in the sentence that refuses it. */
const size = (bytes) => (bytes >= 1024 * MB ? `${+(Math.ceil(bytes / 1024 / MB * 10) / 10).toFixed(1)} GB` : `${Math.max(1, Math.ceil(bytes / MB))} MB`);

/** What a page is told of a file. `stored` is false for one that is not on the disk any more. */
export const fileShown = (f) => ({
  id: f.id,
  name: openWords(f.name, 'file'),
  bytes: f.bytes,
  type: f.content_type,
  /** Whether a page may draw it. */
  picture: f.content_type.startsWith('image/') && f.bytes <= FILE_LIMITS.drawn && f.width * f.height <= FILE_LIMITS.pixels,
  width: f.width,
  height: f.height,
});

/** The files on these messages, by message. */
export function filesOn(messageIds) {
  const by = new Map();
  if (!messageIds.length) return by;
  const rows = db
    .prepare(`SELECT * FROM chat_files WHERE message_id IN (${messageIds.map(() => '?').join(',')}) AND status = 'stored' ORDER BY id`)
    .all(...messageIds);
  for (const f of rows) by.set(f.message_id, [...(by.get(f.message_id) ?? []), fileShown(f)]);
  return by;
}

/** In a line, for a list, a quotation or a notice, where there are no words. */
export const filesInWords = (files) =>
  !files?.length ? '' : files.length > 1 ? `${files.length} files` : files[0].type.startsWith('image/') ? 'A picture' : `A file: ${files[0].name}`;

// ------------------------------------------------------------- coming in ---

/** One's own file that is not on a message yet. Anybody else's is not there. */
function unsentOf(user, id) {
  const row = db
    .prepare(`SELECT * FROM chat_files WHERE id = ? AND tenant_id = ? AND user_id = ? AND message_id IS NULL AND ${THERE}`)
    .get(Number(id), user.tenant_id, user.id);
  if (!row) throw new HttpError(404, 'There is no such file waiting to be sent. Choose it again.');
  return row;
}

const partCount = (bytes) => Math.ceil(bytes / FILE_LIMITS.part);

/** Makes room for a file that is about to arrive, or says why there is none. The conversation is known to be theirs. */
export function beginFile(user, conversation, tenant, { name: typed, bytes }) {
  if (!tenant.chat_send_files) throw new HttpError(403, 'This account does not send files in chat.');
  const name = cleanName(typed);
  if (PROGRAMS.has(path.extname(name).slice(1).toLowerCase())) throw noPrograms();
  if (bytes < 1) throw new HttpError(422, 'That file is empty.');
  if (bytes > FILE_LIMITS.bytes) throw new HttpError(422, `A file can be ${size(FILE_LIMITS.bytes)} at most. This one is ${size(bytes)}.`);
  const mine = 'tenant_id = ? AND user_id = ?';
  if (sum(`${mine} AND message_id IS NULL AND ${THERE}`, tenant.id, user.id).n >= FILE_LIMITS.unsent) {
    throw new HttpError(409, 'There are too many files waiting to be sent. Send or remove some first.');
  }
  // What arrived, whatever became of it, and what is arriving. One stopped
  // part of the way counts for what had come by then (markRemoved), so that
  // pressing Try again over a bad connection does not use the day up, and
  // sending most of a file and stopping it does not get round the limit.
  if (sum(`${mine} AND created_at > datetime('now', '-1 day')`, tenant.id, user.id).bytes + bytes > FILE_LIMITS.perDay) {
    throw new HttpError(409, `You have uploaded ${size(FILE_LIMITS.perDay)} in a day, which is the most there is. Send it tomorrow.`);
  }
  if (fileBytes(tenant.id) + bytes > tenant.chat_storage_mb * MB) {
    throw new HttpError(409, `The ${size(tenant.chat_storage_mb * MB)} this account has for files in chat is used up. Delete messages with files in them, or ask an administrator.`);
  }
  // Twice over while the parts are being put together.
  if (!roomFor(bytes * 2, chatRoot())) {
    throw new HttpError(409, 'The server has no room for files at the moment. Messages without one still work.');
  }
  const { lastInsertRowid } = db
    .prepare('INSERT INTO chat_files (tenant_id, conversation_id, user_id, name, bytes, path) VALUES (?, ?, ?, ?, ?, ?)')
    .run(tenant.id, conversation.id, user.id, sealWords(name), bytes, path.join(String(tenant.id), crypto.randomBytes(16).toString('hex')));
  return { id: Number(lastInsertRowid), name, parts: partCount(bytes), part_bytes: FILE_LIMITS.part };
}

const couldNot = (err, what) => {
  console.error(`[chat] could not store a file: ${what}: ${err.code ?? err.message}`);
  return new HttpError(500, 'The file could not be stored on this server. Try again in a moment.');
};

/** One part of it. In any order, and the same one again takes the place of the first. */
export function addPart(user, id, n, buffer) {
  const file = unsentOf(user, id);
  if (file.status !== 'uploading') return;
  if (!Buffer.isBuffer(buffer)) throw new HttpError(415, 'A part of a file is sent as application/octet-stream.');
  if (!Number.isInteger(n) || n < 0 || n >= partCount(file.bytes)) throw new HttpError(422, 'There is no such part of this file.');
  const wanted = Math.min(FILE_LIMITS.part, file.bytes - n * FILE_LIMITS.part);
  if (buffer.length !== wanted) throw new HttpError(422, `This part should be ${wanted} bytes, and is ${buffer.length}.`);
  // Asked again, because the disk may have filled since.
  if (!roomFor(buffer.length, chatRoot())) throw new HttpError(409, 'The server has no room for files at the moment. Messages without one still work.');
  const dir = partsOf(resolveChatFile(file.path));
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    sealBuffer(path.join(dir, String(n)), buffer);
  } catch (err) {
    throw couldNot(err, 'a part');
  }
}

/** Puts the parts together, and finds out what it is. */
export function finishFile(user, id) {
  const file = unsentOf(user, id);
  if (file.status === 'stored') return fileShown(file);
  const full = resolveChatFile(file.path);
  const dir = partsOf(full);
  const each = Array.from({ length: partCount(file.bytes) }, (_, n) => path.join(dir, String(n)));
  const missing = each.flatMap((p, n) => (mediaExists(p) ? [] : [n]));
  if (missing.length) throw new HttpError(409, 'Some of the file has not arrived. Send it again.', { missing: missing.slice(0, 50).join(',') });
  let whole;
  try {
    whole = Buffer.concat(each.map((p) => readMedia(p)));
  } catch (err) {
    throw couldNot(err, 'putting it together');
  }
  if (isProgram(whole)) {
    discard([file.id]);
    throw noPrograms();
  }
  const picture = pictureIn(whole);
  let stored;
  try {
    stored = sealBuffer(full, whole);
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    throw couldNot(err, 'the whole of it');
  }
  return fileShown(
    db
      .prepare("UPDATE chat_files SET status = 'stored', content_type = ?, sha256 = ?, width = ?, height = ? WHERE id = ? RETURNING *")
      .get(picture?.type ?? 'application/octet-stream', stored.sha256, picture?.width ?? 0, picture?.height ?? 0, file.id),
  );
}

export function cancelFile(user, id) {
  discard([unsentOf(user, id).id]);
}

/** Those of one's own that a message is to carry, checked before it is written. */
export function toBeSent(user, conversation, ids) {
  const wanted = [...new Set(ids.map(Number))];
  if (wanted.length > FILE_LIMITS.perMessage) throw new HttpError(422, `A message can carry ${FILE_LIMITS.perMessage} files at most.`);
  return wanted.map((id) => {
    const file = unsentOf(user, id);
    if (file.conversation_id !== conversation.id) throw new HttpError(422, 'That file was chosen in another conversation.');
    if (file.status !== 'stored') throw new HttpError(409, 'A file is still being uploaded.');
    return file.id;
  });
}

/** Inside the transaction that writes the message. */
export function putOn(messageId, fileIds) {
  const put = db.prepare("UPDATE chat_files SET message_id = ? WHERE id = ? AND message_id IS NULL AND status = 'stored'");
  for (const id of fileIds) if (!put.run(messageId, id).changes) throw new HttpError(409, 'That file has gone with another message already.');
}

// ------------------------------------------------------- handing out, and going ---

export function bytesOf(file) {
  const full = resolveChatFile(file.path);
  try {
    return readMedia(full);
  } catch (err) {
    console.error(`[chat] could not open file ${file.id}: ${err.code ?? err.message}`);
    throw new HttpError(410, 'This file is not on the server any more.');
  }
}

/**
 * Takes files away: first in the database, so that nobody is given one from
 * then on, and then from the disk. `path` stays until the file is really gone,
 * and sweepChatFiles() goes on trying.
 */
export function markRemoved(ids) {
  const one = db.prepare('SELECT * FROM chat_files WHERE id = ?');
  const mark = db.prepare("UPDATE chat_files SET status = 'removed', name = '', sha256 = '', bytes = ? WHERE id = ?");
  for (const id of ids) {
    const file = one.get(id);
    if (file) mark.run(file.status === 'uploading' ? arrived(file) : file.bytes, file.id);
  }
}

/**
 * How much of a file that is still arriving is on the disk. A removed row
 * keeps that as its size for the rest of the day, so that what was sent and
 * then stopped is counted in the most one person may upload in a day, and what
 * was stopped before a byte came is not.
 */
function arrived(file) {
  const full = resolveChatFile(file.path);
  if (!full) return 0;
  if (mediaExists(full)) return file.bytes;
  const dir = partsOf(full);
  let bytes = 0;
  for (let n = 0; n < partCount(file.bytes); n += 1) {
    if (mediaExists(path.join(dir, String(n)))) bytes += Math.min(FILE_LIMITS.part, file.bytes - n * FILE_LIMITS.part);
  }
  return bytes;
}

/** Deleted with its message, and kept for a legal hold: gone for everybody in the conversation, and still on the disk. */
export function setAside(ids) {
  const mark = db.prepare("UPDATE chat_files SET status = 'held' WHERE id = ? AND status = 'stored'");
  for (const id of ids) mark.run(id);
}

export function takeOffDisk(ids) {
  let gone = 0;
  for (const id of ids) {
    const file = db.prepare("SELECT * FROM chat_files WHERE id = ? AND status = 'removed' AND path <> ''").get(id);
    const full = file && resolveChatFile(file.path);
    if (!full) continue;
    try {
      removeMedia(full);
      fs.rmSync(`${full}.enc.tmp`, { force: true });
      fs.rmSync(partsOf(full), { recursive: true, force: true });
      db.prepare("UPDATE chat_files SET path = '' WHERE id = ?").run(file.id);
      gone += 1;
    } catch (err) {
      console.error(`[chat] could not delete file ${file.id}: ${err.code ?? err.message}`);
    }
  }
  return gone;
}

export function discard(ids) {
  markRemoved(ids);
  takeOffDisk(ids);
}

export const idsOn = (messageIds) =>
  messageIds.length
    ? db.prepare(`SELECT id FROM chat_files WHERE message_id IN (${messageIds.map(() => '?').join(',')}) AND ${THERE}`).all(...messageIds).map((f) => f.id)
    : [];

/** What was uploaded a day ago and never sent, and whatever could not be deleted when it should have been. */
export function sweepChatFiles() {
  const unsent = db.prepare(`SELECT id FROM chat_files WHERE message_id IS NULL AND ${THERE} AND created_at < datetime('now', '-1 day')`).all().map((f) => f.id);
  markRemoved(unsent);
  const left = db.prepare("SELECT id FROM chat_files WHERE status = 'removed' AND path <> ''").all().map((f) => f.id);
  const gone = takeOffDisk(left);
  db.prepare("DELETE FROM chat_files WHERE status = 'removed' AND path = '' AND created_at < datetime('now', '-1 day')").run();
  return { unsent: unsent.length, gone, stuck: left.length - gone };
}

/**
 * The folder of an account that has been deleted: its rows went with it. Only
 * ever the one folder with that account's number, and not while the account
 * is there.
 */
export function removeAccountFiles(tenantId) {
  const id = Number(tenantId);
  if (!Number.isSafeInteger(id) || id < 1 || db.prepare('SELECT 1 FROM tenants WHERE id = ?').get(id)) return false;
  const folder = resolveChatFile(String(id));
  try {
    fs.rmSync(folder, { recursive: true, force: true });
    return true;
  } catch (err) {
    console.error(`[chat] could not delete ${folder}, the files of an account that was deleted: ${err.code ?? err.message}`);
    return false;
  }
}
