import { db } from '../db/index.js';
import { resolveFile } from './recording.js';
import { resolveFile as resolveVoicemail } from './voicemail.js';
import { resolveFax } from './fax-store.js';
import { resolveChatFile } from './chat-files.js';
import {
  locate, sealFile, shouldSeal, verifyMedia, policy, mediaBytes,
} from '../lib/media-vault.js';

/**
 * Custody of the media: what is sealed, what still matches what was recorded,
 * and what is neither.
 *
 * Three jobs that look separate and are the same one -- being able to answer,
 * about a specific file, "is this the recording, and has anybody been able to
 * read it who should not have been?" A platform that cannot answer that has
 * not got a retention policy or an integrity control; it has a directory.
 *
 * The switch writes these files, not the portal, so sealing is always a step
 * that happens *afterwards*. It happens at index time for anything new (see
 * sealIfWanted, called from the three stores) and here for everything else:
 * files written while the process was down, files that failed to seal the
 * first time, and -- the case this exists for -- every file an account already
 * had on the day somebody turned the flag on.
 */

/**
 * The kinds of stored media, in one shape.
 *
 * Written out rather than special-cased at each call site: the failure this
 * prevents is another kind being added and quietly not being swept, which is
 * invisible until somebody asks why one screen's files are in the clear.
 */
const KINDS = [
  {
    kind: 'recording',
    table: 'recordings',
    resolve: resolveFile,
    live: "status = 'stored'",
  },
  {
    kind: 'voicemail',
    table: 'voicemail_messages',
    resolve: resolveVoicemail,
    live: "status = 'stored'",
  },
  {
    kind: 'fax',
    table: 'fax_messages',
    resolve: resolveFax,
    live: "status IN ('received', 'delivered', 'sent')",
  },
  {
    // The portal's own, and never written in the clear, so it is encrypted
    // whatever the policy says and there is nothing here to catch up on.
    kind: 'chat',
    table: 'chat_files',
    resolve: resolveChatFile,
    live: "status IN ('stored', 'held')",
    always: true,
  },
];

/** Whether a file of this kind on this account ought to be encrypted. */
const ought = (spec, tenantId) => Boolean(spec.always) || shouldSeal(tenantId);

/** Faxes have no sha column of their own until this ships; recordings do. */
const hashColumn = (table) => (table === 'fax_messages' ? 'sha256' : table === 'recordings' ? 'sha256' : 'sha256');

/**
 * Seals whatever is still in the clear and ought not to be.
 *
 * Bounded per run, because the first run after somebody turns the flag on has
 * the whole history to get through and a sweep that holds the event loop for
 * four minutes is a portal that stops answering. The next tick continues; the
 * compliance report says how many are left.
 */
export function sealPending({ limit = 200 } = {}) {
  const out = { sealed: 0, failed: 0, skipped: 0, remaining: 0 };

  for (const spec of KINDS) {
    if (policy() === 'off' && !spec.always) continue;
    const rows = db
      .prepare(
        `SELECT id, tenant_id, path FROM ${spec.table}
          WHERE ${spec.live} AND path != ''
          ORDER BY id DESC LIMIT ?`,
      )
      .all(limit);

    for (const row of rows) {
      if (!ought(spec, row.tenant_id)) continue;
      const full = spec.resolve(row.path);
      if (!full) continue;
      const at = locate(full);
      if (!at.exists || at.sealed) continue;

      try {
        const { sha256, bytes } = sealFile(full);
        // The hash is of the plaintext and does not change when a file is
        // sealed -- it is written back only because a file indexed before
        // hashes were kept has none, and this is the moment it can be had.
        db.prepare(
          `UPDATE ${spec.table} SET ${hashColumn(spec.table)} = ?, bytes = ? WHERE id = ?`,
        ).run(sha256, bytes, row.id);
        out.sealed++;
      } catch (err) {
        console.error(`[media] could not seal ${spec.kind} ${row.id}: ${err.message}`);
        out.failed++;
      }
    }
  }
  out.remaining = countClear().total;
  return out;
}

/** How much is still in the clear that should not be, per kind. */
export function countClear(tenantId = null) {
  const counts = {};
  let total = 0;
  for (const spec of KINDS) {
    const rows = db
      .prepare(
        `SELECT id, tenant_id, path FROM ${spec.table}
          WHERE ${spec.live} AND path != '' ${tenantId ? 'AND tenant_id = ?' : ''}`,
      )
      .all(...(tenantId ? [tenantId] : []));
    let clear = 0;
    for (const row of rows) {
      if (!ought(spec, row.tenant_id)) continue;
      const full = spec.resolve(row.path);
      const at = full ? locate(full) : { exists: false, sealed: false };
      if (at.exists && !at.sealed) clear++;
    }
    counts[spec.kind] = clear;
    total += clear;
  }
  return { ...counts, total };
}

/**
 * Whether the files are still the files.
 *
 * 45 CFR 164.312(c)(1) asks for a way to establish that ePHI has not been
 * altered or destroyed in an unauthorised manner. This is that, at the only
 * level a phone system can honestly offer it: the hash taken when the switch
 * finished writing, compared with the bytes on disk now.
 *
 * Its limits, said plainly because a control nobody understands is a control
 * nobody trusts: an attacker who can rewrite the audio can usually rewrite the
 * row that holds its hash, so this catches corruption, a bad restore, a
 * half-finished copy and a careless hand -- not a determined insider. It is a
 * smoke detector.
 */
export function verifyEstate({ tenantId = null, limit = 500 } = {}) {
  const out = { checked: 0, ok: 0, failed: 0, unknown: 0, missing: 0, failures: [] };

  for (const spec of KINDS) {
    const rows = db
      .prepare(
        `SELECT id, tenant_id, path, ${hashColumn(spec.table)} AS sha FROM ${spec.table}
          WHERE ${spec.live} AND path != '' ${tenantId ? 'AND tenant_id = ?' : ''}
          ORDER BY id DESC LIMIT ?`,
      )
      .all(...(tenantId ? [tenantId, limit] : [limit]));

    for (const row of rows) {
      const full = spec.resolve(row.path);
      if (!full) continue;
      out.checked++;
      const check = verifyMedia(full, row.sha);
      if (check.reason === 'missing') {
        out.missing++;
        out.failures.push({ kind: spec.kind, id: row.id, tenant_id: row.tenant_id, reason: 'missing' });
      } else if (check.ok === null) {
        // No stored hash: recorded before hashes were kept. Not a pass.
        out.unknown++;
      } else if (check.ok) {
        out.ok++;
      } else {
        out.failed++;
        out.failures.push({
          kind: spec.kind,
          id: row.id,
          tenant_id: row.tenant_id,
          reason: check.reason,
          expected: row.sha,
          found: check.sha256,
        });
      }
    }
  }
  return out;
}

/**
 * What one account's media looks like, for the compliance report.
 *
 * Counts rather than a list: the question a compliance officer asks is "is all
 * of it encrypted and does all of it still match", and a page of filenames is
 * an answer to a question nobody asked.
 */
export function custodyFor(tenantId) {
  const per = {};
  let bytes = 0;

  for (const spec of KINDS) {
    const rows = db
      .prepare(
        `SELECT id, path, ${hashColumn(spec.table)} AS sha FROM ${spec.table}
          WHERE ${spec.live} AND path != '' AND tenant_id = ?`,
      )
      .all(tenantId);

    let sealed = 0;
    let clear = 0;
    let missing = 0;
    let unhashed = 0;
    for (const row of rows) {
      const full = spec.resolve(row.path);
      const at = full ? locate(full) : { exists: false, sealed: false };
      if (!at.exists) missing++;
      else if (at.sealed) sealed++;
      else clear++;
      if (at.exists && !row.sha) unhashed++;
      if (at.exists) bytes += mediaBytes(full);
    }
    per[spec.kind] = { total: rows.length, sealed, clear, missing, unhashed };
  }

  return { policy: policy(), sealing: shouldSeal(tenantId), per, bytes };
}
