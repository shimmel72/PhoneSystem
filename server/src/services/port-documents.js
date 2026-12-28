import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { certificateKind, documentKind } from '../lib/file-kind.js';
import { sealFile, readMedia, removeMedia, mediaExists } from '../lib/media-vault.js';

/**
 * The papers a port is filed with: the signed Letter of Authorization and a
 * recent bill from the losing carrier.
 *
 * Kept here, not only at the carrier. Telnyx deletes an uploaded file that is
 * not attached to an order within thirty minutes, so a file sent on the day
 * it was scanned would be gone by the day the order is submitted. The
 * portal's copy is what is sent, at the moment of submitting, and sent again
 * if the order is corrected and filed a second time.
 *
 * Always encrypted on disk, whatever MEDIA_ENCRYPTION says. A bill and an LOA
 * carry somebody's account number with their carrier, a home address and a
 * signature -- what an impostor needs to take the number elsewhere. The PIN
 * beside them in the database is encrypted for the same reason.
 */

export const KINDS = {
  loa: 'signed Letter of Authorization',
  invoice: 'recent bill from the losing carrier',
};

/** The largest scan accepted. A few pages at a normal resolution is well under it. */
export const DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;

const TYPES = {
  pdf: ['application/pdf', 'pdf'],
  png: ['image/png', 'png'],
  jpeg: ['image/jpeg', 'jpg'],
  tiff: ['image/tiff', 'tif'],
};

/**
 * What a scan somebody uploaded is, as [content type, extension], read from
 * its own bytes. Refuses anything that is not a PDF or a picture.
 */
export function scanType(buffer) {
  if (!buffer?.length) throw new HttpError(422, 'That file is empty. Choose it again.');
  if (buffer.length > DOCUMENT_MAX_BYTES) {
    throw new HttpError(413, 'That file is over 10 MB. Scan it at a lower resolution, or save it as a PDF, and try again.');
  }
  const is = certificateKind(buffer) ?? documentKind(buffer);
  if (!is) {
    throw new HttpError(422, 'This has to be a PDF, or a JPEG, PNG or TIFF scan. That file is none of them, whatever its name says.');
  }
  return TYPES[is];
}

/** A name for a file as somebody typed it, safe to hand back in a header. */
export const scanName = (typed, fallback, ext) => {
  const base = String(typed ?? '').split(/[\\/]/).pop().replace(/\.[^.]*$/, '').replace(/[^\w .-]+/g, '').trim().slice(0, 80);
  return `${base || fallback}.${ext}`;
};

/** Writes a scan encrypted, or not at all: one that could not be sealed is not left in the clear. */
export function writeSealed(full, buffer, what) {
  fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(full, buffer, { mode: 0o600 });
    return sealFile(full);
  } catch (err) {
    fs.rmSync(full, { force: true });
    console.error(`${what}: ${err.message}`);
    throw new HttpError(500, 'The file could not be stored on this server. Check the free space on its disk, then upload it again.');
  }
}

/**
 * Beside the database, not beside the recordings. The recordings are usually
 * in Asterisk's own directory, which the portal's service is only allowed to
 * read; the database's directory is the one place it can always write.
 */
export const portingRoot = () =>
  path.resolve(process.env.PORTING_DIR || path.join(path.dirname(path.resolve(db.name)), 'porting'));

/** The file a row names, refusing anything that would leave the directory. */
function resolveDocument(relative) {
  const root = portingRoot();
  const full = path.resolve(root, String(relative ?? ''));
  return relative && full.startsWith(root + path.sep) ? full : null;
}

const SHOWN = 'id, order_id, kind, filename, content_type, bytes, sha256, uploaded_by, uploaded_at, sent_at';

/** What is on file for an order, without the files themselves. */
export const documentsFor = (orderId) =>
  db.prepare(`SELECT ${SHOWN} FROM port_documents WHERE order_id = ? ORDER BY kind DESC, id DESC`).all(Number(orderId));

const rowFor = (orderId, kind) =>
  db.prepare('SELECT * FROM port_documents WHERE order_id = ? AND kind = ? ORDER BY id DESC LIMIT 1').get(Number(orderId), kind);

/**
 * Stores one document, in place of the one of the same kind before it.
 *
 * What the file is, is read from its own bytes: this is handed to the carrier
 * and back to whoever opens it, so a script renamed .pdf must not get in.
 */
export function storeDocument(order, { kind, buffer, filename = '', by = '' }) {
  if (!KINDS[kind]) throw new HttpError(422, 'Say which document this is: loa or invoice');
  const [contentType, ext] = scanType(buffer);
  const relative = path.join(String(order.id), `${kind}-${crypto.randomBytes(8).toString('hex')}.${ext}`);
  const stored = writeSealed(resolveDocument(relative), buffer, `[porting] could not store a document for order ${order.id}`);

  const before = rowFor(order.id, kind);
  const id = db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO port_documents (order_id, kind, filename, content_type, path, bytes, sha256, uploaded_by)
         VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(order.id, kind, scanName(filename, kind, ext), contentType, relative, stored.bytes, stored.sha256, by);
    if (before) db.prepare('DELETE FROM port_documents WHERE id = ?').run(before.id);
    // The id of the file this replaces: left there, the next submission would
    // attach the old scan.
    db.prepare(`UPDATE port_orders SET ${kind}_document_id = '', updated_at = datetime('now') WHERE id = ?`).run(order.id);
    return Number(info.lastInsertRowid);
  })();
  if (before) discard(before);
  return db.prepare(`SELECT ${SHOWN} FROM port_documents WHERE id = ?`).get(id);
}

function discard(row) {
  try {
    const full = resolveDocument(row.path);
    if (full) removeMedia(full);
  } catch (err) {
    console.error(`[porting] could not remove ${row.path}: ${err.message}`);
  }
}

/** One document with its bytes, or null when it is not on this order. */
export function openDocument(orderId, documentId) {
  const row = db.prepare('SELECT * FROM port_documents WHERE id = ? AND order_id = ?').get(Number(documentId), Number(orderId));
  if (!row) return null;
  const full = resolveDocument(row.path);
  if (!full || !mediaExists(full)) {
    throw new HttpError(404, 'That file is no longer on this server. Upload it again.');
  }
  return { ...row, buffer: readMedia(full) };
}

export function removeDocument(orderId, documentId) {
  const row = db.prepare('SELECT * FROM port_documents WHERE id = ? AND order_id = ?').get(Number(documentId), Number(orderId));
  if (!row) return null;
  db.transaction(() => {
    db.prepare('DELETE FROM port_documents WHERE id = ?').run(row.id);
    db.prepare(`UPDATE port_orders SET ${row.kind}_document_id = '', updated_at = datetime('now') WHERE id = ?`).run(row.order_id);
  })();
  discard(row);
  return row;
}

/** The files to send with an order, for the carrier driver. */
export function documentsToSend(order) {
  return Object.keys(KINDS)
    .map((kind) => rowFor(order.id, kind))
    .filter(Boolean)
    .map((row) => ({ id: row.id, kind: row.kind, filename: row.filename, read: () => openDocument(order.id, row.id).buffer }));
}

/** Writes down that the carrier has a document, and what it calls it. */
export function documentSent(order, kind, providerId) {
  db.transaction(() => {
    db.prepare(`UPDATE port_orders SET ${kind}_document_id = ? WHERE id = ?`).run(providerId, order.id);
    db.prepare(`UPDATE port_documents SET sent_at = datetime('now') WHERE order_id = ? AND kind = ?`).run(order.id, kind);
  })();
}

/** Every document on an account's port orders, for whoever is deleting the account. */
export const documentsOfAccount = (tenantId) =>
  db
    .prepare('SELECT d.id, d.order_id FROM port_documents d JOIN port_orders o ON o.id = d.order_id WHERE o.tenant_id = ?')
    .all(Number(tenantId));
