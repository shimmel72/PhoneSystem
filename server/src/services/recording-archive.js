import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { removeMedia, locate, sealedPath } from '../lib/media-vault.js';
// Deliberately not imported from ./recording.js: that module imports this one
// to archive instead of deleting, and a cycle between them works only for as
// long as neither reaches for the other while its module body is still
// running. Two small path helpers are cheaper to keep here than a cycle
// somebody has to remember the rules of.
const here = path.dirname(fileURLToPath(import.meta.url));

/** The live recording store. Same rule as recording.js -- env, then a default. */
function storageRoot() {
  return path.resolve(
    process.env.RECORDINGS_DIR || path.join(here, '..', '..', 'data', 'recordings'),
  );
}

/** A path from the database, held inside the live store. */
function resolveFile(relative) {
  const root = storageRoot();
  const full = path.resolve(root, String(relative ?? ''));
  return full === root || full.startsWith(root + path.sep) ? full : null;
}

/**
 * Keeping recordings past their retention date instead of deleting them.
 *
 * A paid add-on, and the shape of it follows from that. Storage that costs
 * money has to be visible before the invoice arrives, restorable without a
 * support ticket, and off unless somebody asked for it -- switching it on for
 * an existing account would start charging them for something they did not
 * buy.
 *
 * The move is a *move*, not a copy. Two copies of a recording is twice the
 * storage for one call, and it makes "how much am I paying for" unanswerable:
 * the account would be billed for archive space holding audio that is also
 * still in the live store.
 *
 * Archived audio stays playable. An archive nobody can listen to without
 * asking somebody is a backup, and a backup is not what a business paying
 * monthly for retained recordings thinks it is buying.
 */

/** Where archived audio lives. Beside the live store by default, not inside it. */
export function archiveRoot() {
  return path.resolve(
    process.env.RECORDINGS_ARCHIVE_DIR ||
      path.join(storageRoot(), '..', 'recordings-archive'),
  );
}

/**
 * The same traversal guard the live store has.
 *
 * A path out of the database is data somebody could have written, and the
 * archive is no less worth protecting than the live store -- it holds the
 * older recordings, which are the ones under legal hold.
 */
export function resolveArchived(relative) {
  const root = archiveRoot();
  const full = path.resolve(root, String(relative ?? ''));
  const within = full === root || full.startsWith(root + path.sep);
  return within ? full : null;
}

export function archiveSettings(tenantId) {
  const row = db
    .prepare(
      `SELECT archive_enabled, archive_retention_days, archive_price_cents_per_gb
         FROM recording_settings WHERE tenant_id = ?`,
    )
    .get(tenantId);
  return {
    enabled: !!row?.archive_enabled,
    retention_days: Number(row?.archive_retention_days ?? 0),
    price_cents_per_gb: Number(row?.archive_price_cents_per_gb ?? 0),
  };
}

/**
 * Moves one recording into the archive.
 *
 * Returns false rather than throwing when there is nothing to move -- the
 * retention sweep calls this for every expiring recording and one missing file
 * is not a reason to abandon the rest of the sweep.
 */
export function archiveOne(rec, { now = new Date().toISOString() } = {}) {
  const from = resolveFile(rec.path);
  const at = from ? locate(from) : { exists: false };
  if (!at.exists) return false;

  // The same relative path under a different root, so a restore is the move
  // back and nothing has to be recomputed from the row.
  //
  // A sealed recording moves sealed, which is the point of an archive on
  // cheaper storage: the copy that lives longest is the one most likely to be
  // read by somebody who should not, and decrypting it on the way to a
  // second-tier disk would be exactly the wrong direction.
  const plain = resolveArchived(rec.path);
  if (!plain) return false;
  const to = at.sealed ? sealedPath(plain) : plain;

  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(at.path, to);
  } catch (err) {
    // EXDEV: the archive is on a different filesystem, which is the normal
    // case for one that exists to be cheaper. Copy and unlink instead --
    // and only unlink once the copy is on disk, so a failure half way
    // through loses nothing.
    if (err.code !== 'EXDEV') throw err;
    fs.copyFileSync(at.path, to);
    fs.unlinkSync(at.path);
  }

  db.prepare(
    `UPDATE recordings SET status='archived', archive_path=?, archived_at=? WHERE id=?`,
  ).run(rec.path, now, rec.id);
  return true;
}

/** Back to the live store, so it can be played and downloaded as usual. */
export function restoreOne(id, { now = new Date().toISOString() } = {}) {
  const rec = db.prepare('SELECT * FROM recordings WHERE id = ?').get(id);
  if (!rec) throw new HttpError(404, 'Recording not found');
  if (rec.status !== 'archived') throw new HttpError(422, 'That recording is not archived');

  const from = resolveArchived(rec.archive_path || rec.path);
  const to = resolveFile(rec.path);
  if (!from || !to) throw new HttpError(422, 'That recording has no archived file');
  const back = locate(from);
  if (!back.exists) {
    // The row says archived and the file is not there. Recorded rather than
    // hidden: it means the archive lost something, which is the one thing an
    // archive must not do quietly.
    db.prepare("UPDATE recordings SET status='missing' WHERE id=?").run(rec.id);
    throw new HttpError(410, 'The archived file is gone. The recording is marked missing.');
  }

  fs.mkdirSync(path.dirname(to), { recursive: true });
  const target = back.sealed ? sealedPath(to) : to;
  try {
    fs.renameSync(back.path, target);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    fs.copyFileSync(back.path, target);
    fs.unlinkSync(back.path);
  }

  db.prepare(
    `UPDATE recordings SET status='stored', archive_path='', archived_at=NULL,
            expires_at=NULL WHERE id=?`,
  ).run(rec.id);

  // expires_at cleared on purpose. A restored recording that kept its old
  // expiry would be swept straight back into the archive by the next run of
  // retention, which is not what "restore" means to anybody who pressed it.
  return db.prepare('SELECT * FROM recordings WHERE id = ?').get(rec.id);
}

/**
 * Archived audio past the archive's own retention.
 *
 * A second, longer clock than the live one. An account keeping recordings for
 * a regulator sets this to 0 and keeps them forever; one that wants a year of
 * history and no more sets 365 and stops paying for older audio without having
 * to remember to delete it.
 */
export function sweepArchive({ now = new Date().toISOString() } = {}) {
  const due = db
    .prepare(
      `SELECT r.id, r.archive_path, r.path FROM recordings r
         JOIN recording_settings s ON s.tenant_id = r.tenant_id
        WHERE r.status = 'archived' AND r.legal_hold = 0
          AND s.archive_retention_days > 0
          AND julianday(?) - julianday(r.archived_at) >= s.archive_retention_days`,
    )
    .all(now);

  let removed = 0;
  let failed = 0;
  for (const rec of due) {
    const full = resolveArchived(rec.archive_path || rec.path);
    try {
      if (full) removeMedia(full);
      db.prepare(
        `UPDATE recordings SET status='deleted', transcript='', transcript_status='', transcript_error='', transcript_provider='',  deleted_at=?, deleted_by='archive retention',
                bytes=0, archive_path='' WHERE id=?`,
      ).run(now, rec.id);
      removed++;
    } catch (err) {
      console.error(`[archive] could not delete ${rec.archive_path}: ${err.message}`);
      failed++;
    }
  }
  return { removed, failed };
}

const GB = 1024 * 1024 * 1024;

/**
 * What the account is storing, and what it costs.
 *
 * Shown before the invoice rather than after it. An add-on billed by usage
 * that a customer only sees on a bill is an argument waiting to happen, and
 * the argument is always about a number they had no way to check.
 */
export function archiveUsage(tenantId) {
  const s = archiveSettings(tenantId);
  const row = db
    .prepare(
      `SELECT count(*) AS files, coalesce(sum(bytes),0) AS bytes,
              min(started_at) AS oldest, max(started_at) AS newest
         FROM recordings WHERE tenant_id = ? AND status = 'archived'`,
    )
    .get(tenantId);

  const gb = row.bytes / GB;
  return {
    ...s,
    files: row.files,
    bytes: row.bytes,
    gb: Math.round(gb * 1000) / 1000,
    oldest: row.oldest,
    newest: row.newest,
    // Rounded up per gigabyte started, which is how storage is sold and what
    // the invoice will charge -- showing an un-rounded figure here and a
    // rounded one on the bill is the same argument in a different place.
    monthly_cents: s.price_cents_per_gb ? Math.ceil(gb) * s.price_cents_per_gb : 0,
    // Said plainly, because 0 could mean free or could mean nobody has priced
    // it, and those are very different facts for whoever is reading.
    priced: s.price_cents_per_gb > 0,
  };
}

/** The invoice line, or null when there is nothing to charge for. */
export function archiveInvoiceLine(tenantId) {
  const usage = archiveUsage(tenantId);
  if (!usage.enabled || !usage.priced || usage.files === 0) return null;
  const gb = Math.max(1, Math.ceil(usage.bytes / GB));
  return {
    kind: 'usage',
    description: `Recording archive - ${usage.files} recording${usage.files === 1 ? '' : 's'}, ${gb} GB`,
    quantity: gb,
    unit_cents: usage.price_cents_per_gb,
  };
}
