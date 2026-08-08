import fs from 'node:fs';
import path from 'node:path';
import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { faxProvider, guessPages } from './fax-provider.js';
import { storageRoot } from './recording.js';
import { mediaToken } from '../lib/media-token.js';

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

  const line = faxLineId
    ? db.prepare('SELECT * FROM fax_lines WHERE id = ?').get(faxLineId)
    : db.prepare('SELECT * FROM fax_lines WHERE tenant_id = ? AND did_id IS NOT NULL LIMIT 0').get();

  const stat = fs.existsSync(full) ? fs.statSync(full) : null;
  db.prepare(
    `INSERT INTO fax_messages
       (tenant_id, fax_line_id, direction, from_number, to_number, pages, status,
        path, bytes, delivered_to, delivery_status, created_at, completed_at)
     VALUES (?,?, 'inbound', ?,?,?, ?, ?,?,?,?, ?, ?)
     ON CONFLICT(tenant_id, path) DO UPDATE SET
       bytes  = excluded.bytes,
       pages  = excluded.pages,
       status = excluded.status`,
  ).run(
    Number(tenantId),
    faxLineId,
    from,
    to,
    stat ? guessPages(full) : 0,
    // A row whose file never arrived says so rather than claiming a fax was
    // received -- the same distinction recordings draw between stored and
    // missing.
    stat ? 'received' : 'failed',
    relativePath,
    stat?.size ?? 0,
    line?.deliver_to ?? '',
    line?.deliver_to ? 'pending' : '',
    receivedAt ?? new Date().toISOString(),
    receivedAt ?? new Date().toISOString(),
  );

  return db.prepare('SELECT * FROM fax_messages WHERE tenant_id = ? AND path = ?').get(Number(tenantId), relativePath);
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

/**
 * Marks what happened to the email delivery of an inbound fax.
 *
 * The portal ships no mailer -- app_voicemail does its own emailing inside
 * Asterisk, and nothing here has ever needed SMTP. So rather than pretend,
 * an inbound fax on a line with a delivery address is marked `skipped` with
 * the reason, and the image is available in the log either way. Wiring a
 * real sender means replacing this one function.
 */
export function settleDelivery(id, { status, error = '' } = {}) {
  db.prepare('UPDATE fax_messages SET delivery_status = ?, delivery_error = ? WHERE id = ?')
    .run(status, error, Number(id));
  return db.prepare('SELECT * FROM fax_messages WHERE id = ?').get(Number(id));
}

export function sweepDeliveries({ limit = 100 } = {}) {
  const pending = db
    .prepare(`SELECT id FROM fax_messages WHERE delivery_status = 'pending' LIMIT ?`)
    .all(limit);
  for (const row of pending) {
    settleDelivery(row.id, {
      status: 'skipped',
      error: 'No mail transport is configured, so the fax was not emailed. It is in the fax log.',
    });
  }
  return { skipped: pending.length };
}

// --------------------------------------------------------------- listing ---

export function listMessages(tenantId, { direction, faxLineId, limit = 100, offset = 0 } = {}) {
  const where = ['m.tenant_id = ?'];
  const params = [Number(tenantId)];
  if (direction) (where.push('m.direction = ?'), params.push(direction));
  if (faxLineId) (where.push('m.fax_line_id = ?'), params.push(Number(faxLineId)));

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
    // What somebody is actually waiting on, which is the reason to look.
    in_flight: rows.filter((m) => m.status === 'queued' || m.status === 'sending').length,
  };
}
