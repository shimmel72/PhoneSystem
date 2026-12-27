import crypto from 'node:crypto';
import path from 'node:path';
import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { decrypt, encrypt } from '../lib/secrets.js';
import { mediaExists, readMedia, removeMedia } from '../lib/media-vault.js';
import { scanName, scanType, writeSealed } from './port-documents.js';
import { lastFour } from './reseller-payout-details.js';

/**
 * The tax form a reseller gave: a W-9, or a W-8 for one outside the United
 * States. The platform needs it to report what it paid them.
 *
 * It has a tax number on it, which for a sole trader is their social
 * security number. So the file is encrypted on disk whatever
 * MEDIA_ENCRYPTION says, like a port's papers; the number is encrypted in
 * the database and shown as its last four digits; and opening the form takes
 * a platform administrator and their password, not only their session. The
 * reseller who sent it sees that it is on file, and can send a new one.
 *
 * A new form does not delete the one before it: payments made while that was
 * on file were made on the strength of it, and are asked about later.
 */

/** Beside the database, the one place the portal can always write. Backed up and re-keyed: scripts/lib/backup.mjs. */
export const taxFormRoot = () => path.join(path.dirname(path.resolve(db.name)), 'reseller-forms');

function resolveForm(relative) {
  const root = taxFormRoot();
  const full = path.resolve(root, String(relative ?? ''));
  return relative && full.startsWith(root + path.sep) ? full : null;
}

const SHOWN = `id, reseller_id, kind, legal_name, id_type, tax_id_last4, signed_on, filename, content_type, bytes, uploaded_by, uploaded_at`;

/** The forms on file, newest first: the first is the one relied on. */
export const taxFormsFor = (resellerId) =>
  db.prepare(`SELECT ${SHOWN} FROM reseller_tax_forms WHERE reseller_id = ? ORDER BY id DESC`).all(Number(resellerId));

/** Whether there is one, in a few words for a table. */
export function taxFormSummary(resellerId) {
  const form = taxFormsFor(resellerId)[0];
  return form ? { kind: form.kind, legal_name: form.legal_name, id_type: form.id_type, last4: form.tax_id_last4, signed_on: form.signed_on } : null;
}

function taxId(kind, idType, typed) {
  const text = String(typed ?? '').trim();
  if (kind === 'w8') {
    if (text && !/^[A-Za-z0-9 ./-]{4,30}$/.test(text)) throw new HttpError(422, 'Validation failed', { tax_id: 'Letters and digits, as it is on the form' });
    return { type: text ? 'foreign' : '', value: text };
  }
  const digits = text.replace(/[\s-]/g, '');
  if (!/^\d{9}$/.test(digits) || /^(\d)\1{8}$/.test(digits)) throw new HttpError(422, 'Validation failed', { tax_id: 'Nine digits, as it is on the form' });
  if (idType !== 'ein' && idType !== 'ssn') throw new HttpError(422, 'Validation failed', { id_type: 'Choose which number it is' });
  return { type: idType, value: digits };
}

/** Stores a form in front of any before it. */
export function storeTaxForm(resellerId, { kind, legal_name, id_type, tax_id, signed_on, buffer, filename = '', by = '' }) {
  const id = Number(resellerId);
  const number = taxId(kind, id_type, tax_id);
  const [contentType, ext] = scanType(buffer);
  const relative = path.join(String(id), `${kind}-${crypto.randomBytes(8).toString('hex')}.${ext}`);
  const full = resolveForm(relative);
  const stored = writeSealed(full, buffer, `[resellers] could not store a tax form for reseller ${id}`);
  let row;
  try {
    row = db
      .prepare(
        `INSERT INTO reseller_tax_forms (reseller_id, kind, legal_name, id_type, tax_id, tax_id_last4, signed_on,
                                         filename, content_type, path, bytes, sha256, uploaded_by)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`,
      )
      .get(
        id, kind, legal_name, number.type, number.value ? encrypt(number.value) : '', lastFour(number.value), signed_on,
        scanName(filename, kind, ext), contentType, relative, stored.bytes, stored.sha256, by,
      );
  } catch (err) {
    // A file no row names could never be found, or removed, again.
    removeMedia(full);
    throw err;
  }
  return taxFormsFor(id).find((f) => f.id === row.id);
}

const written = (row, value) => {
  if (row.id_type === 'ein') return `${value.slice(0, 2)}-${value.slice(2)}`;
  if (row.id_type === 'ssn') return `${value.slice(0, 3)}-${value.slice(3, 5)}-${value.slice(5)}`;
  return value;
};

/** One form with its file and the whole tax number. The caller has checked who asks, and their password. */
export function openTaxForm(resellerId, formId) {
  const row = db.prepare('SELECT * FROM reseller_tax_forms WHERE id = ? AND reseller_id = ?').get(Number(formId), Number(resellerId));
  if (!row) throw new HttpError(404, 'That form is not on file for this reseller');
  const full = resolveForm(row.path);
  if (!full || !mediaExists(full)) throw new HttpError(404, 'That file is no longer on this server. Ask for the form again.');
  return { ...row, tax_id: row.tax_id ? written(row, decrypt(row.tax_id)) : '', buffer: readMedia(full) };
}

function discard(row) {
  try {
    const full = resolveForm(row.path);
    if (full) removeMedia(full);
  } catch (err) {
    console.error(`[resellers] could not remove a tax form: ${err.message}`);
  }
}

/** Removes a form and its file, for one uploaded by mistake. */
export function removeTaxForm(resellerId, formId) {
  const row = db.prepare('SELECT * FROM reseller_tax_forms WHERE id = ? AND reseller_id = ?').get(Number(formId), Number(resellerId));
  if (!row) throw new HttpError(404, 'That form is not on file for this reseller');
  db.prepare('DELETE FROM reseller_tax_forms WHERE id = ?').run(row.id);
  discard(row);
  return row;
}

/** Every form of a reseller that is being deleted: call before the row goes, run the answer after. */
export function taxFormsOfReseller(resellerId) {
  const rows = db.prepare('SELECT path FROM reseller_tax_forms WHERE reseller_id = ?').all(Number(resellerId));
  return () => rows.forEach(discard);
}
