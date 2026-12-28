import fs from 'node:fs';
import path from 'node:path';
import { db } from '../db/index.js';
import {
  settingsFor, policyFor, shouldRecord, consentLabel, relativePathFor, resolveFile,
  expiryFor,
} from './recording.js';
import { sealIfWanted, mediaExists } from '../lib/media-vault.js';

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

/**
 * The extension a channel belongs to.
 *
 * `PJSIP/acme-1001-3f2a1b` -- everything between the technology prefix and
 * the final hyphen is the device's sip_username, which is what identifies the
 * line. Split on the *last* hyphen so a tenant slug containing one still
 * resolves; the suffix Asterisk appends varies in length, so it is not
 * matched by shape.
 */
export function extensionForChannel(tenantId, channel) {
  const name = String(channel ?? '').replace(/^[A-Za-z]+\//, '');
  const cut = name.lastIndexOf('-');
  if (cut <= 0) return null;
  return (
    db
      .prepare(
        `SELECT e.* FROM devices d JOIN extensions e ON e.id = d.extension_id
          WHERE d.tenant_id = ? AND d.sip_username = ?`,
      )
      .get(Number(tenantId), name.slice(0, cut)) ?? null
  );
}

const extensionByNumber = (tenantId, number) =>
  number
    ? (db
        .prepare('SELECT * FROM extensions WHERE tenant_id = ? AND number = ?')
        .get(Number(tenantId), String(number)) ?? null)
    : null;

/**
 * Whose line was recorded -- the line whose policy started the recording.
 *
 * That is the answering line on an inbound call, and the calling line
 * otherwise. On an internal call between two colleagues it is the one who
 * dialled: the recording belongs to the party who started it, not to both and
 * not to whoever happened to pick up.
 *
 * This has to give the same answer as the dialplan's REC_LINE, or a call gets
 * recorded under one person's policy and filed under another's.
 *
 * Guessing is worse than failing here, because the wrong answer hands
 * somebody another person's conversation. So there is deliberately no
 * "first extension on the account" fallback -- an unattributable recording is
 * left with no holder, visible to the account's administrators and nobody
 * else.
 */
export function resolveExtension({ tenantId, direction, channel, destChannel, src, dst }) {
  const order =
    direction === 'inbound' ? [destChannel, channel] : [channel, destChannel];
  for (const c of order) {
    const found = extensionForChannel(tenantId, c);
    if (found) return found;
  }
  // The dialled or calling number, when it is one of ours. An inbound call is
  // dialled *to* an extension once the DID has been routed; an outbound one is
  // placed *from* it.
  return extensionByNumber(tenantId, direction === 'inbound' ? dst : src);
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
  // How this recording came to exist. An on-demand one carries its own consent
  // label and the person who started it, because "the policy did" is not the
  // answer for a recording somebody chose to make part-way through a call.
  triggerType = 'automatic',
  startedBy = '',
  consent = null,
}) {
  const cfg = settings ?? settingsFor(tenantId);
  const full = resolveFile(relativePath);
  if (!full) throw new Error(`Refusing to index a recording outside the storage root: ${relativePath}`);

  // Measured, hashed and -- for an account whose media is encrypted at rest --
  // sealed, before the row is written. One call rather than a stat and a hash,
  // because the sealed form has neither a plaintext size on disk nor a hash
  // that matches what was recorded.
  const stat = sealIfWanted(tenantId, full);
  const info = db
    .prepare(
      `INSERT INTO recordings
         (tenant_id, cdr_id, extension_id, user_id, uniqueid, direction, src, dst,
          extension_number, started_at, duration, path, format, bytes, sha256,
          status, consent, trigger_type, started_by, expires_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(tenant_id, path) DO UPDATE SET
         cdr_id       = coalesce(excluded.cdr_id, recordings.cdr_id),
         -- The switch writes several records of one call and the last is of the
         -- call as a whole, with no time talked: an answered call from outside
         -- was listed as a recording of no length.
         duration     = max(recordings.duration, excluded.duration),
         bytes        = excluded.bytes,
         sha256       = excluded.sha256,
         status       = excluded.status,
         -- Not overwritten with the default on a re-index: the spool sweep
         -- knows a file exists and nothing about who asked for it, so it must
         -- not erase what the person who started it already told us.
         trigger_type = excluded.trigger_type,
         started_by   = CASE WHEN excluded.started_by <> '' THEN excluded.started_by
                             ELSE recordings.started_by END`,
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
      stat.bytes,
      // Hashed on the way in, while we know the file is the one just written.
      // Hashing it later would only prove it matches itself.
      stat.sha256,
      stat.exists ? 'stored' : 'missing',
      consent ?? consentLabel(cfg),
      triggerType,
      String(startedBy ?? ''),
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
    if (full && mediaExists(full)) continue;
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
export function recordSimulated({
  tenantId, extension, uniqueid, direction, src, dst, startedAt, duration,
  triggerType = 'automatic', startedBy = '', consent = null,
}) {
  const relative = relativePathFor({
    tenantId,
    extensionNumber: extension?.number,
    direction,
    startedAt,
    uniqueid,
    // Matches the dialplan's own naming, so a simulated one-touch recording
    // sits alongside the automatic one exactly as a real pair would.
    suffix: triggerType === 'on_demand' ? 'otr' : '',
  });
  const full = resolveFile(relative);
  if (!full) return null;
  // Real calls are minutes long; writing minutes of audio per simulated call
  // would fill a demo machine's disk for no benefit.
  writeWav(full, { seconds: Math.min(6, Math.max(1, duration / 20)), tone: 380 + ((extension?.id ?? 1) % 6) * 40 });
  return record({
    tenantId, extension, uniqueid, direction, src, dst, startedAt, duration,
    relativePath: relative, triggerType, startedBy, consent,
  });
}

export { relativePathFor };
