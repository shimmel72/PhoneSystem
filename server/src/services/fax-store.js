import fs from 'node:fs';
import path from 'node:path';
import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { faxProvider, guessPages } from './fax-provider.js';
import { recordDialRefusal, whyRefused } from './dial-refusals.js';
import { dialRefusal } from '../lib/dial-permissions.js';
import { storageRoot } from './recording.js';
import { mailer, nextDeliveryState, sqlTime } from './mailer.js';
import { tiffToPdf } from './tiff-to-pdf.js';
import { mediaToken } from '../lib/media-token.js';
import { sealIfWanted, readMedia, mediaExists, mediaBytes, removeMedia } from '../lib/media-vault.js';
import { faxEmail } from './email-templates.js';
import { brandForTenant } from './branding.js';

/**
 * The fax log: one row per fax in either direction, and the machinery that
 * keeps it true.
 *
 * A fax is a delivery somebody is waiting on, and "did it go" is the only
 * question anybody asks about one. The answer is not knowable when send is
 * pressed -- the carrier has to dial, wait for the far machine, negotiate and
 * come back -- so the log is where the answer eventually appears, and a sweep
 * is what makes it appear without anybody sitting on the screen.
 *
 * services/fax-provider.js owns talking to the carrier; this owns the rows.
 */

// -------------------------------------------------------------- storage ---

/**
 * Where received and sent faxes live.
 *
 * Beside the recordings tree rather than inside it, and derived from it so
 * the two cannot drift: setting RECORDINGS_DIR alone used to move recordings
 * and leave faxes behind, which is the kind of split that is only discovered
 * when somebody goes looking for a fax that the switch definitely received.
 */
export const faxRoot = () =>
  path.resolve(process.env.FAX_DIR || path.join(storageRoot(), '..', 'fax'));

/**
 * Turns a stored relative path into an absolute one, refusing anything that
 * escapes the root -- the same guard the recordings store uses, for the same
 * reason: a row in the database is not a trusted input.
 */
export function resolveFax(relative) {
  const root = faxRoot();
  const full = path.resolve(root, String(relative ?? ''));
  return full === root || full.startsWith(root + path.sep) ? full : null;
}

export const MIME = {
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.pdf': 'application/pdf',
};

export const mimeFor = (p) => MIME[path.extname(String(p ?? '')).toLowerCase()] ?? 'application/octet-stream';

// -------------------------------------------------------------- inbound ---

/**
 * Files a fax the switch received.
 *
 * Called from the CDR indexer, which finds `fax:<path>` on the user field the
 * same way it finds `rec:<path>` for a recording. Idempotent on the path, so a
 * replayed CDR event updates rather than duplicating.
 *
 * `delivery_status` starts as pending whenever the line has somewhere to send
 * it, and stays separate from `status`: a fax can arrive perfectly and still
 * not reach the person waiting for it, and those are different failures.
 */
export function recordInbound({ tenantId, relativePath, from = '', to = '', faxLineId = null, receivedAt }) {
  const full = resolveFax(relativePath);
  if (!full) throw new Error(`Refusing to index a fax outside the storage root: ${relativePath}`);

  // Every other timestamp in the database is SQLite's `datetime('now')`
  // shape. An ISO string here would sort *after* one of those for the same
  // instant ('T' > ' '), which puts a fax received at noon above one received
  // at midnight -- in a log whose only ordering is time.
  const at = sqlTime(receivedAt);

  const line = faxLineId
    ? db.prepare('SELECT * FROM fax_lines WHERE id = ?').get(faxLineId)
    : db.prepare('SELECT * FROM fax_lines WHERE tenant_id = ? AND did_id IS NOT NULL LIMIT 0').get();

  // Measured, hashed and -- where the account's media is encrypted at rest --
  // sealed. A received fax is frequently the most sensitive document in the
  // building, so it is not the one to leave in the clear because it is a TIFF
  // rather than audio.
  const stat = sealIfWanted(tenantId, full);
  db.prepare(
    `INSERT INTO fax_messages
       (tenant_id, fax_line_id, direction, from_number, to_number, pages, status,
        path, bytes, sha256, delivered_to, delivery_status, created_at, completed_at)
     VALUES (?,?, 'inbound', ?,?,?, ?, ?,?,?,?,?, ?, ?)
     ON CONFLICT(tenant_id, path) DO UPDATE SET
       bytes  = excluded.bytes,
       sha256 = excluded.sha256,
       pages  = excluded.pages,
       status = excluded.status`,
  ).run(
    Number(tenantId),
    faxLineId,
    from,
    to,
    stat.exists ? guessPages(full) : 0,
    // A row whose file never arrived says so rather than claiming a fax was
    // received -- the same distinction recordings draw between stored and
    // missing.
    stat.exists ? 'received' : 'failed',
    relativePath,
    stat.bytes,
    // Hashed on the way in, while the file is known to be the one the switch
    // just wrote. Hashed later, it would only prove it matches itself.
    stat.sha256,
    line?.deliver_to ?? '',
    line?.deliver_to ? 'pending' : '',
    at,
    at,
  );

  return db.prepare('SELECT * FROM fax_messages WHERE tenant_id = ? AND path = ?').get(Number(tenantId), relativePath);
}

/**
 * Writes a real multi-page TIFF, the way ReceiveFax would.
 *
 * Real rather than an empty file with the right extension, for the same
 * reason the voicemail seed writes playable WAVs: the page count is read out
 * of the IFD chain and the browser has to render it, so a placeholder would
 * exercise the plumbing and not the thing people actually look at.
 *
 * Bilevel, uncompressed, black margin on white -- which is a fax.
 */
function writeTiff(full, { pages = 1, width = 512, height = 320 } = {}) {
  const rowBytes = Math.ceil(width / 8);
  const stripBytes = rowBytes * height;

  // Photometric 0 is WhiteIsZero, so a zero bit is white and a set bit is ink.
  const page = Buffer.alloc(stripBytes, 0x00);
  for (let y = 0; y < height; y++) {
    const row = y * rowBytes;
    // A frame, so a rendered page is obviously a page and not a blank.
    if (y < 8 || y >= height - 8) page.fill(0xff, row, row + rowBytes);
    else (page[row] = 0xff), (page[row + rowBytes - 1] = 0xff);
  }

  const TAGS = 8;
  const IFD_BYTES = 2 + TAGS * 12 + 4;
  const header = Buffer.alloc(8);
  header.write('II', 0, 'ascii');
  header.writeUInt16LE(42, 2);
  header.writeUInt32LE(8, 4); // first IFD follows the header

  const parts = [header];
  // Each page is [IFD][strip], so an IFD's offsets are known before it is written.
  for (let p = 0; p < pages; p++) {
    const ifdAt = 8 + p * (IFD_BYTES + stripBytes);
    const stripAt = ifdAt + IFD_BYTES;
    const nextIfd = p === pages - 1 ? 0 : stripAt + stripBytes;

    const ifd = Buffer.alloc(IFD_BYTES);
    ifd.writeUInt16LE(TAGS, 0);
    let at = 2;
    const entry = (tag, type, value) => {
      ifd.writeUInt16LE(tag, at);
      ifd.writeUInt16LE(type, at + 2);
      ifd.writeUInt32LE(1, at + 4);
      // A SHORT lives in the first two bytes of the value field, not the last.
      if (type === 3) ifd.writeUInt16LE(value, at + 8);
      else ifd.writeUInt32LE(value, at + 8);
      at += 12;
    };
    entry(256, 3, width); // ImageWidth
    entry(257, 3, height); // ImageLength
    entry(258, 3, 1); // BitsPerSample
    entry(259, 3, 1); // Compression: none
    entry(262, 3, 0); // Photometric: 0 is white
    entry(273, 4, stripAt); // StripOffsets
    entry(278, 3, height); // RowsPerStrip
    entry(279, 4, stripBytes); // StripByteCounts
    ifd.writeUInt32LE(nextIfd, 2 + TAGS * 12);

    parts.push(ifd, page);
  }

  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, Buffer.concat(parts));
}

/**
 * Files a received fax with a real image behind it, for the seed and the
 * simulated switch.
 *
 * Without this the demo has only the sending half, and the half that matters
 * for delivery -- a fax arriving and being emailed on -- is never exercised
 * by anything.
 */
export function receiveSimulated({ tenantId, line, from, pages = 2, receivedAt }) {
  const at = receivedAt ?? new Date().toISOString();
  const stamp = new Date(at).toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
  const relative = path.join(`tenant-${tenantId}`, `in-${line.id}-${stamp}.tif`);
  const full = resolveFax(relative);
  if (!full) return null;

  writeTiff(full, { pages });
  const did = line.did_id ? db.prepare('SELECT e164 FROM dids WHERE id = ?').get(line.did_id) : null;
  return recordInbound({
    tenantId,
    relativePath: relative,
    from,
    to: did?.e164 ?? '',
    faxLineId: line.id,
    receivedAt: at,
  });
}

// ------------------------------------------------------------- outbound ---

/**
 * Queues a fax for sending, then hands it to the carrier.
 *
 * The row is written *before* the carrier is called, and deliberately: if the
 * submit throws, there is still a record that somebody tried and what went
 * wrong. A fax that vanished because the API call failed is the exact thing
 * the log exists to prevent.
 */
export async function queueOutbound({ tenantId, faxLineId, to, relativePath, sentBy }) {
  const line = db
    .prepare('SELECT * FROM fax_lines WHERE id = ? AND tenant_id = ?')
    .get(Number(faxLineId), Number(tenantId));
  if (!line) throw new HttpError(404, 'Fax line not found');

  const did = line.did_id ? db.prepare('SELECT e164 FROM dids WHERE id = ?').get(line.did_id) : null;
  if (!did) {
    // Nothing to send *from*. Carriers reject a fax with no valid sending
    // number, and the FCC requires the sender's number on the page.
    throw new HttpError(422, 'This fax line has no number, so there is nothing to send from');
  }

  const full = resolveFax(relativePath);
  if (!full || !fs.existsSync(full)) throw new HttpError(422, 'The document to send is missing');

  // A fax goes to the carrier over its API and never through the switch, so
  // where the account may dial is asked here or nowhere.
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(Number(tenantId));
  const refused = dialRefusal(tenant, to);
  if (refused) {
    recordDialRefusal({ Tenant: tenant.id, Reason: refused, Dialled: to, CallerID: did.e164, Endpoint: `fax sent by ${sentBy ?? ''}`.trim() });
    throw new HttpError(403, `This fax was not sent. ${whyRefused(tenant, refused)}`);
  }

  const id = Number(
    db
      .prepare(
        `INSERT INTO fax_messages
           (tenant_id, fax_line_id, direction, from_number, to_number, pages, status,
            path, bytes, sent_by, provider)
         VALUES (?,?, 'outbound', ?,?,?, 'queued', ?,?,?,?)`,
      )
      .run(
        Number(tenantId),
        line.id,
        did.e164,
        to,
        guessPages(full),
        relativePath,
        fs.statSync(full).size,
        sentBy ?? '',
        faxProvider().name,
      ).lastInsertRowid,
  );

  const provider = faxProvider();
  try {
    const result = await provider.submit({
      from: did.e164,
      to,
      header: line.header,
      // Where the carrier can fetch the document. Only meaningful for a real
      // one; the simulator ignores it.
      mediaUrl: publicUrlFor(id),
    });
    db.prepare(`UPDATE fax_messages SET provider_id = ?, status = ? WHERE id = ?`)
      .run(result.provider_id ?? '', result.status ?? 'queued', id);
  } catch (err) {
    db.prepare(
      `UPDATE fax_messages SET status = 'failed', error = ?, completed_at = datetime('now') WHERE id = ?`,
    ).run(err.message, id);
    throw err;
  }

  return db.prepare('SELECT * FROM fax_messages WHERE id = ?').get(id);
}

/**
 * Where a carrier can fetch a document from.
 *
 * Telnyx does not accept an upload on the send call -- it fetches the file
 * itself over the public internet -- so a portal on a private network has
 * nothing to hand over. Returning null rather than a localhost URL makes that
 * a clear error from the provider instead of a request that times out
 * somewhere in their infrastructure.
 */
function publicUrlFor(messageId) {
  const base = process.env.PUBLIC_BASE_URL;
  if (!base) return null;
  // A carrier has no session, so the document URL carries its own credential
  // -- the same single-object media token the browser uses, with a longer
  // life because the fetch happens when the carrier gets round to dialling.
  const token = mediaToken('fax', messageId, 0, 60 * 60);
  return `${base.replace(/\/$/, '')}/api/resources/fax-messages/${messageId}/document?token=${encodeURIComponent(token)}`;
}

/**
 * Asks the carrier where a fax got to, and writes it down.
 *
 * Nothing else moves a fax off `queued`: it does not become delivered because
 * time passed on our clock.
 */
export async function refreshMessage(id) {
  const msg = db.prepare('SELECT * FROM fax_messages WHERE id = ?').get(Number(id));
  if (!msg) throw new HttpError(404, 'Fax not found');
  if (msg.direction !== 'outbound' || !msg.provider_id) return msg;

  const provider = faxProvider();
  const live = await provider.check({
    providerId: msg.provider_id,
    submittedAt: msg.created_at,
    pages: msg.pages,
  });

  const settled = live.status === 'delivered' || live.status === 'failed';
  db.prepare(
    `UPDATE fax_messages
        SET status = ?, error = ?, pages = CASE WHEN ? > 0 THEN ? ELSE pages END,
            completed_at = CASE WHEN ? THEN datetime('now') ELSE completed_at END
      WHERE id = ?`,
  ).run(live.status, live.error ?? '', live.pages ?? 0, live.pages ?? 0, settled ? 1 : 0, msg.id);

  return db.prepare('SELECT * FROM fax_messages WHERE id = ?').get(msg.id);
}

/**
 * Chases every fax still in flight.
 *
 * On a timer because nobody sits watching the screen for the two minutes a
 * fax takes, and a log that only updates when somebody looks at it is a log
 * that is wrong whenever it matters.
 */
export async function sweepInFlight({ limit = 100 } = {}) {
  const due = db
    .prepare(
      `SELECT id FROM fax_messages
        WHERE direction = 'outbound' AND status IN ('queued','sending') AND provider_id <> ''
        ORDER BY created_at LIMIT ?`,
    )
    .all(limit);

  let settled = 0;
  let failed = 0;
  for (const row of due) {
    try {
      const after = await refreshMessage(row.id);
      if (after.status === 'delivered') settled++;
      if (after.status === 'failed') failed++;
    } catch (err) {
      // One fax the carrier will not answer for must not stop the rest.
      console.error(`[fax] could not refresh message ${row.id}: ${err.message}`);
    }
  }
  return { checked: due.length, delivered: settled, failed };
}

// ------------------------------------------------------------- delivery ---

/**
 * Emailing a received fax on to whoever the line delivers to.
 *
 * This is deliberately a separate axis from `status`. A fax can arrive
 * perfectly and still not reach the person waiting for it, and those are
 * different failures with different fixes -- one is a carrier problem, the
 * other is a mail problem, and a single column would have made the second
 * look like the first.
 */

const maxAttachBytes = () => Number(process.env.MAIL_MAX_ATTACHMENT_MB || 10) * 1024 * 1024;

export function settleDelivery(id, { status, error = '', attempts, nextAttemptAt = null } = {}) {
  db.prepare(
    `UPDATE fax_messages
        SET delivery_status = ?,
            delivery_error = ?,
            delivery_attempts = COALESCE(?, delivery_attempts),
            delivery_next_attempt_at = ?,
            delivered_at = CASE WHEN ? IN ('sent','filed') THEN datetime('now') ELSE delivered_at END
      WHERE id = ?`,
  ).run(status, error, attempts ?? null, nextAttemptAt, status, Number(id));
  return db.prepare('SELECT * FROM fax_messages WHERE id = ?').get(Number(id));
}

/**
 * What the person receiving it sees.
 *
 * Plain text on purpose: the payload is the attachment, and a fax notification
 * is one of the few emails where nobody wants a layout. Everything in the
 * subject line is what somebody scanning an inbox needs to decide whether to
 * open it -- who it came from and how long it is.
 */
export function composeFaxEmail(msg, { attachable, attachment, bytes }) {
  const when = new Date(`${String(msg.created_at).replace(' ', 'T')}Z`);
  // Mail servers refuse large attachments outright, and a bounce is a worse
  // outcome than a notification -- the fax is in the portal either way, and
  // the template says so when `attachable` is off. It links to the page,
  // never to the document: a media token in an email outlives the email.
  return faxEmail(msg, {
    received: Number.isNaN(when.valueOf()) ? msg.created_at : when.toUTCString(),
    attachable,
    attachment,
    bytes,
    ...brandForTenant(msg.tenant_id),
  });
}

/** A name a person can find later, rather than the switch's spool filename. */
function attachmentName(msg, ext) {
  const stamp = String(msg.created_at ?? '').replace(/[^\d]/g, '').slice(0, 12) || 'fax';
  const who = String(msg.from_number || 'unknown').replace(/[^\d+]/g, '') || 'unknown';
  return `fax-${who}-${stamp}${ext || path.extname(msg.path) || '.tif'}`;
}

/**
 * What to actually attach.
 *
 * A fax is a TIFF, and almost no mail client will preview one -- so the
 * person waiting on a purchase order gets an attachment they have to find
 * software for. Converting to PDF is a re-wrap rather than a re-encode (see
 * services/tiff-to-pdf.js), so it costs nothing and loses nothing.
 *
 * If the conversion cannot handle the file, the original goes out unchanged.
 * A TIFF somebody has to work at opening is a poor attachment; a PDF built
 * from a file we did not fully understand is a broken one.
 */
export function attachmentFor(msg, full) {
  // The bytes rather than the path, always. nodemailer opens a path itself and
  // would attach the ciphertext of a sealed fax -- an attachment nothing can
  // open, with nothing anywhere saying why.
  const isTiff = /\.tiff?$/i.test(msg.path);
  const raw = () => ({ content: readMedia(full), filename: attachmentName(msg), converted: false });
  if (!isTiff || process.env.FAX_EMAIL_PDF === 'false') return raw();
  try {
    const pdf = tiffToPdf(readMedia(full));
    if (!pdf) return raw();
    return { content: pdf, filename: attachmentName(msg, '.pdf'), converted: true };
  } catch (err) {
    console.error(`[fax] could not convert ${msg.path} to PDF: ${err.message}`);
    return raw();
  }
}

/**
 * Tries once to email one received fax, and writes down what happened.
 *
 * Every outcome is recorded, including "we did not try", because the whole
 * point of the delivery column is that nobody should have to guess whether
 * the person waiting on a fax got it.
 */
export async function deliverInbound(id) {
  const msg = db
    .prepare(
      `SELECT m.*, f.name AS line_name FROM fax_messages m
         LEFT JOIN fax_lines f ON f.id = m.fax_line_id WHERE m.id = ?`,
    )
    .get(Number(id));
  if (!msg) throw new HttpError(404, 'Fax not found');
  if (msg.direction !== 'inbound' || !msg.delivered_to) return msg;

  const driver = mailer();
  if (!driver.configured) {
    // Not a failure of this fax -- there is nothing to fail with. Left as a
    // separate state so `redeliver` can pick it up the moment mail is set up.
    return settleDelivery(msg.id, {
      status: 'skipped',
      error: 'No mail transport is configured, so the fax was not emailed. It is in the fax log.',
    });
  }

  const full = resolveFax(msg.path);
  if (!full || !fs.existsSync(full)) {
    return settleDelivery(msg.id, {
      status: 'failed',
      error: 'The received file is missing, so there was nothing to email.',
    });
  }

  const bytes = fs.statSync(full).size;
  const attachable = bytes <= maxAttachBytes();
  const attempts = msg.delivery_attempts + 1;
  const attachment = attachable ? attachmentFor(msg, full) : null;

  try {
    await driver.send(composeFaxEmail(msg, { attachable, attachment, bytes }));
    return settleDelivery(msg.id, {
      ...nextDeliveryState({ attempts, driver: driver.name }),
      error: attachable ? '' : 'The document was too large to attach; the email links to the portal instead.',
    });
  } catch (err) {
    return settleDelivery(msg.id, nextDeliveryState({ attempts, error: err, driver: driver.name }));
  }
}

/**
 * Puts a fax back in the delivery queue.
 *
 * The case this exists for: mail was not configured (or was configured
 * wrongly) when a batch of faxes came in, somebody fixes it, and every fax
 * that was skipped should now go out. Resetting the attempt count is the
 * point -- the previous failures were about the transport, not this message.
 */
export function redeliver(id) {
  const msg = db.prepare('SELECT * FROM fax_messages WHERE id = ?').get(Number(id));
  if (!msg) throw new HttpError(404, 'Fax not found');
  if (msg.direction !== 'inbound') throw new HttpError(422, 'Only a received fax is emailed on');
  if (!msg.delivered_to) throw new HttpError(422, 'This fax line has no delivery address, so there is nowhere to send it');
  return settleDelivery(msg.id, { status: 'pending', error: '', attempts: 0, nextAttemptAt: null });
}

/**
 * Sends everything that is due.
 *
 * Due means pending with no scheduled retry, or a retry whose time has come.
 * Bounded per pass so a backlog of a thousand faxes does not become a
 * thousand SMTP connections in one tick of the timer.
 */
export async function sweepDeliveries({ limit = 25 } = {}) {
  const due = db
    .prepare(
      `SELECT id FROM fax_messages
        WHERE delivery_status = 'pending'
          AND (delivery_next_attempt_at IS NULL OR delivery_next_attempt_at <= ?)
        ORDER BY created_at LIMIT ?`,
    )
    .all(sqlTime(), limit);

  const out = { due: due.length, sent: 0, failed: 0, retrying: 0, skipped: 0 };
  for (const row of due) {
    try {
      const after = await deliverInbound(row.id);
      if (after.delivery_status === 'sent' || after.delivery_status === 'filed') out.sent++;
      else if (after.delivery_status === 'failed') out.failed++;
      else if (after.delivery_status === 'skipped') out.skipped++;
      else out.retrying++;
    } catch (err) {
      // One message that throws unexpectedly must not stop the rest.
      console.error(`[fax] could not email message ${row.id}: ${err.message}`);
    }
  }
  return out;
}

// --------------------------------------------------------------- listing ---

export function listMessages(tenantId, { direction, faxLineId, limit = 100, offset = 0, onlyLines = null } = {}) {
  const where = ['m.tenant_id = ?'];
  const params = [Number(tenantId)];
  if (direction) (where.push('m.direction = ?'), params.push(direction));
  if (faxLineId) (where.push('m.fax_line_id = ?'), params.push(Number(faxLineId)));
  // A plain user's own fax lines (lib/own-lines.js); none is none, not all.
  if (Array.isArray(onlyLines)) {
    where.push(onlyLines.length ? `m.fax_line_id IN (${onlyLines.map(() => '?').join(',')})` : '0=1');
    params.push(...onlyLines.map(Number));
  }

  const rows = db
    .prepare(
      `SELECT m.*, f.name AS line_name, f.mode AS line_mode
         FROM fax_messages m
         LEFT JOIN fax_lines f ON f.id = m.fax_line_id
        WHERE ${where.join(' AND ')}
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT ? OFFSET ?`,
    )
    .all(...params, Math.min(limit, 500), offset);

  const total = db
    .prepare(`SELECT count(*) AS n FROM fax_messages m WHERE ${where.join(' AND ')}`)
    .get(...params).n;

  return {
    messages: rows.map((m) => ({ ...m, has_document: Boolean(m.path && resolveFax(m.path) && fs.existsSync(resolveFax(m.path))) })),
    total,
    // What somebody is actually waiting on, which is the reason to look --
    // and a fax waiting to be emailed on counts, because that is the half
    // the person expecting it is actually waiting for.
    //
    // Counted over everything that matched, not over the page: the screen
    // stops polling when this is zero, and a second page of settled faxes
    // would freeze the first page while it still had faxes moving on it.
    in_flight: db
      .prepare(
        `SELECT count(*) AS n FROM fax_messages m
          WHERE ${where.join(' AND ')}
            AND (m.status IN ('queued','sending') OR m.delivery_status = 'pending')`,
      )
      .get(...params).n,
  };
}

/**
 * Retention for received and sent faxes.
 *
 * The one kind of stored media on this platform with no clock on it at all:
 * recordings expire, voicemail expires, and a fax sat in the store for ever.
 * For an ordinary business that is untidy. For a medical practice it is a
 * filing cabinet of other people's test results that nobody remembers is
 * there, which is the shape of most of the breaches that get reported.
 *
 * Off unless an account sets a number of days, because every deployment
 * running today keeps faxes for ever and a migration that started deleting
 * them would be the worst possible way to find out this shipped.
 *
 * The row survives the file, carrying deleted_at and deleted_by. That is the
 * disposal record 45 CFR 164.310(d)(2)(i) asks for -- a fax that vanishes
 * with no trace of who removed it or when is indistinguishable from one that
 * was never received.
 */
export function sweepFaxRetention({ now = new Date().toISOString() } = {}) {
  const due = db
    .prepare(
      `SELECT m.id, m.path, m.tenant_id FROM fax_messages m
         JOIN tenants t ON t.id = m.tenant_id
        WHERE m.path != '' AND m.deleted_at IS NULL
          AND t.fax_retention_days > 0
          AND julianday(?) - julianday(m.created_at) >= t.fax_retention_days`,
    )
    .all(sqlTime(now));

  let removed = 0;
  let failed = 0;
  for (const msg of due) {
    const full = resolveFax(msg.path);
    try {
      if (full) removeMedia(full);
      db.prepare(
        `UPDATE fax_messages SET bytes = 0, deleted_at = ?, deleted_by = 'retention' WHERE id = ?`,
      ).run(sqlTime(now), msg.id);
      removed++;
    } catch (err) {
      // Surfaced rather than retried in silence every hour: a file that will
      // not delete is nearly always a permissions problem, and the account is
      // meanwhile holding documents it has promised to have destroyed.
      console.error(`[fax] retention could not delete ${msg.path}: ${err.message}`);
      failed++;
    }
  }
  return { removed, failed, due: due.length };
}
