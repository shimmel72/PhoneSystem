import fs from 'node:fs';
import path from 'node:path';
import { db } from '../db/index.js';
import {
  settingsFor, policyFor, shouldRecord, consentLabel, relativePathFor, resolveFile,
  expiryFor, sha256File,
} from './recording.js';

/**
 * Getting a finished recording into the database.
 *
 * Asterisk writes the audio; this is the other half -- the row that says the
 * file exists, whose call it was, what the parties were told and when it
 * should be destroyed. Without it the audio is an unindexed directory that
 * nobody can search, scope or expire, which is worse than not recording.
 *
 * Two ways in:
 *   record()  -- the AMI driver, when MixMonitor reports a file is complete
 *   ingestSpool() -- a sweep of the recordings directory, for files that
 *                    arrived while the portal was down
 */

/** The extension a channel belongs to, from the channel name Asterisk gives. */
export function extensionForChannel(tenantId, channel, fallbackNumber) {
  // PJSIP/acme-1001-00000042 -> the device's sip_username is `acme-1001`.
  const m = /^PJSIP\/([^-]+(?:-[^-]+)*)-[0-9a-f]{8}$/i.exec(String(channel ?? ''));
  const sipUsername = m?.[1];
  if (sipUsername) {
    const row = db
      .prepare(
        `SELECT e.* FROM devices d JOIN extensions e ON e.id = d.extension_id
          WHERE d.tenant_id = ? AND d.sip_username = ?`,
      )
      .get(Number(tenantId), sipUsername);
    if (row) return row;
  }
  if (fallbackNumber) {
    return (
      db
        .prepare('SELECT * FROM extensions WHERE tenant_id = ? AND number = ?')
        .get(Number(tenantId), String(fallbackNumber)) ?? null
    );
  }
  return null;
}

/**
 * Should this call have been recorded, and under what policy? Answered from
 * the extension and the account, so both the dialplan generator and the
 * ingest path reach the same verdict.
 */
export function decide({ tenantId, extension, direction }) {
  const settings = settingsFor(tenantId);
  const policy = policyFor(extension, settings);
  return { settings, policy, record: shouldRecord(policy, direction) };
}

/**
 * Records that a call was recorded. Idempotent on (tenant_id, path): running
 * the spool sweep twice, or an AMI event arriving after the sweep already
 * found the file, updates the row rather than making a second one.
 */
export function record({
  tenantId,
  cdrId = null,
  extension = null,
  uniqueid = '',
  direction = 'outbound',
  src = '',
  dst = '',
  startedAt = new Date().toISOString(),
  duration = 0,
  relativePath,
  format = 'wav',
  settings = null,
}) {
  const cfg = settings ?? settingsFor(tenantId);
  const full = resolveFile(relativePath);
  if (!full) throw new Error(`Refusing to index a recording outside the storage root: ${relativePath}`);

  const stat = fs.existsSync(full) ? fs.statSync(full) : null;
  const info = db
    .prepare(
      `INSERT INTO recordings
         (tenant_id, cdr_id, extension_id, user_id, uniqueid, direction, src, dst,
          extension_number, started_at, duration, path, format, bytes, sha256,
          status, consent, expires_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(tenant_id, path) DO UPDATE SET
         cdr_id       = coalesce(excluded.cdr_id, recordings.cdr_id),
         duration     = excluded.duration,
         bytes        = excluded.bytes,
         sha256       = excluded.sha256,
         status       = excluded.status`,
    )
    .run(
      Number(tenantId),
      cdrId,
      extension?.id ?? null,
      extension?.user_id ?? null,
      String(uniqueid ?? ''),
      direction,
      String(src ?? ''),
      String(dst ?? ''),
      extension?.number ?? '',
      startedAt,
      Math.max(0, Math.round(duration)),
      relativePath,
      format,
      stat?.size ?? 0,
      // Hashed on the way in, while we know the file is the one just written.
      // Hashing it later would only prove it matches itself.
      stat ? sha256File(full) : '',
      stat ? 'stored' : 'missing',
      consentLabel(cfg),
      expiryFor(startedAt, cfg),
    );

  return (
    db.prepare('SELECT * FROM recordings WHERE tenant_id = ? AND path = ?').get(Number(tenantId), relativePath) ??
    db.prepare('SELECT * FROM recordings WHERE id = ?').get(info.lastInsertRowid)
  );
}

/**
 * Marks rows whose audio has gone missing from disk.
 *
 * A player that spins forever is a worse answer than a row that says the file
 * is gone -- and if recordings are disappearing without going through
 * retention, somebody needs to know that today rather than at the hearing.
 */
export function reconcile(tenantId = null) {
  const rows = tenantId
    ? db.prepare(`SELECT id, path FROM recordings WHERE status='stored' AND tenant_id=?`).all(Number(tenantId))
    : db.prepare(`SELECT id, path FROM recordings WHERE status='stored'`).all();
  let missing = 0;
  for (const r of rows) {
    const full = resolveFile(r.path);
    if (full && fs.existsSync(full)) continue;
    db.prepare(`UPDATE recordings SET status='missing' WHERE id=?`).run(r.id);
    missing++;
  }
  return { checked: rows.length, missing };
}

// --------------------------------------------------------------- WAV files ---

/**
 * Writes a minimal 8 kHz mono PCM WAV.
 *
 * Used by the simulated PBX so the demo has recordings that a browser can
 * actually play. A silent file would exercise the plumbing but not the
 * player, the seek bar or the duration -- and those are where recording UIs
 * usually break.
 */
export function writeWav(absolutePath, { seconds = 3, sampleRate = 8000, tone = 440 } = {}) {
  const samples = Math.max(1, Math.round(seconds * sampleRate));
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const t = i / sampleRate;
    // A quiet two-tone warble, so it is audibly a placeholder and not
    // mistaken for a real call at a glance.
    const envelope = Math.min(1, t * 4) * Math.max(0, 1 - Math.max(0, t - (seconds - 0.25)) * 4);
    const value =
      Math.sin(2 * Math.PI * tone * t) * 0.18 + Math.sin(2 * Math.PI * (tone * 1.5) * t) * 0.08;
    data.writeInt16LE(Math.round(value * envelope * 32767), i * 2);
  }

  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byte rate
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);

  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
  fs.writeFileSync(absolutePath, Buffer.concat([header, data]));
  return absolutePath;
}

/** Convenience for the mock driver: build the path, write the file, index it. */
export function recordSimulated({ tenantId, extension, uniqueid, direction, src, dst, startedAt, duration }) {
  const relative = relativePathFor({
    tenantId,
    extensionNumber: extension?.number,
    direction,
    startedAt,
    uniqueid,
  });
  const full = resolveFile(relative);
  if (!full) return null;
  // Real calls are minutes long; writing minutes of audio per simulated call
  // would fill a demo machine's disk for no benefit.
  writeWav(full, { seconds: Math.min(6, Math.max(1, duration / 20)), tone: 380 + ((extension?.id ?? 1) % 6) * 40 });
  return record({
    tenantId, extension, uniqueid, direction, src, dst, startedAt, duration,
    relativePath: relative,
  });
}

export { relativePathFor };
