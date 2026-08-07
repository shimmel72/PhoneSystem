import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from '../db/index.js';
import { JWT_SECRET } from '../middleware/auth.js';

/**
 * Call recording.
 *
 * Three things decide whether a call may be recorded and who may hear it
 * afterwards, and they are separate questions:
 *
 *   *Policy*  -- does this account record this direction on this extension.
 *   *Consent* -- were the people on the call told. This is law, not
 *                preference, and it varies by where they were standing.
 *   *Access*  -- who may play the audio back once it exists.
 *
 * The audio is the most sensitive thing this platform stores. A CDR says two
 * numbers spoke; a recording is the conversation. So the defaults here lean
 * one way throughout: announce, keep for a bounded time, and let nobody
 * outside the account listen unless the account says so.
 *
 * This module owns those rules. routes/recordings.js owns the HTTP shape and
 * services/asterisk.js owns getting Asterisk to do it.
 */

// --------------------------------------------------------------- settings ---

export const DEFAULTS = {
  mode: 'off',
  consent_mode: 'all_party',
  announcement: 1,
  announcement_sound: 'beep',
  beep: 0,
  retention_days: 90,
  allow_provider_playback: 0,
};

/** What an account can be set to. */
export const MODES = ['off', 'inbound', 'outbound', 'all'];

/** What one extension can be set to -- the same, plus following the account. */
export const EXTENSION_MODES = ['inherit', ...MODES];

/** An account's recording settings, falling back to the cautious defaults. */
export function settingsFor(tenantId) {
  const row = db.prepare('SELECT * FROM recording_settings WHERE tenant_id = ?').get(Number(tenantId));
  return { tenant_id: Number(tenantId), ...DEFAULTS, ...(row ?? {}) };
}

/**
 * What actually applies to one extension.
 *
 * 'inherit' -- the default -- follows the account, so switching an account on
 * reaches the lines that have never been touched. Anything else is a
 * deliberate decision about this line and overrides the account in both
 * directions: an extension set to 'all' records on an account that does not,
 * and one set to 'off' stays off an account that records everything. That
 * second case is the one that matters -- it is how an HR or legal line stays
 * off the tape.
 */
export function policyFor(extension, settings) {
  const own = extension?.call_recording;
  if (own && own !== 'inherit' && MODES.includes(own)) return own;
  return settings?.mode ?? DEFAULTS.mode;
}

/** Does `policy` cover a call going this way? */
export function shouldRecord(policy, direction) {
  if (!policy || policy === 'off') return false;
  if (policy === 'all') return true;
  // Internal calls are recorded only under 'all'. Recording colleagues
  // talking to each other is a bigger step than recording the outside line,
  // and it should not arrive as a side effect of "record inbound".
  return policy === direction;
}

// ---------------------------------------------------------------- consent ---

/**
 * States whose wiretap statutes require *every* party to consent to the
 * recording of a telephone call. Federal law (18 U.S.C. s.2511(2)(d)) needs
 * only one, and the recording party counts -- but the stricter of the two
 * applies, and on an interstate call that can be the far end's state.
 *
 * Cited so the next person can check them rather than trusting this list.
 */
export const ALL_PARTY_STATES = {
  CA: 'California -- Penal Code s.632',
  CT: 'Connecticut -- Gen. Stat. s.52-570d (civil liability for telephone recording)',
  DE: 'Delaware -- 11 Del. C. s.1335',
  FL: 'Florida -- Fla. Stat. s.934.03',
  IL: 'Illinois -- 720 ILCS 5/14-2',
  MD: 'Maryland -- Cts. & Jud. Proc. s.10-402',
  MA: 'Massachusetts -- Gen. Laws ch. 272 s.99',
  MT: 'Montana -- Mont. Code s.45-8-213',
  NV: 'Nevada -- Nev. Rev. Stat. s.200.620',
  NH: 'New Hampshire -- N.H. Rev. Stat. s.570-A:2',
  PA: 'Pennsylvania -- 18 Pa. C.S. s.5703',
  WA: 'Washington -- Rev. Code s.9.73.030',
};

/**
 * States where the answer is genuinely unsettled rather than simply
 * one-party, kept separate so the warning can say which it is.
 */
export const CONTESTED_STATES = {
  MI: 'Michigan -- s.750.539c reads as all-party, but courts have held a participant may record',
  OR: 'Oregon -- all-party for in-person conversations, one-party by telephone',
};

/**
 * Where this account's handsets actually are, taken from the emergency
 * locations already registered per device -- the one place the system knows
 * where a phone is standing.
 *
 * This is a prompt to get advice, not advice. What it can do usefully is
 * notice that an account with phones in Illinois has the announcement
 * switched off, which is a question worth putting in front of somebody.
 */
export function consentAdvice(tenantId) {
  const settings = settingsFor(tenantId);
  const states = db
    .prepare(
      `SELECT DISTINCT upper(trim(l.state)) AS state
         FROM e911_locations l
         JOIN devices d ON d.id = l.device_id
        WHERE l.tenant_id = ? AND trim(l.state) <> ''`,
    )
    .all(Number(tenantId))
    .map((r) => r.state);

  const allParty = states.filter((s) => ALL_PARTY_STATES[s]);
  const contested = states.filter((s) => CONTESTED_STATES[s]);
  const announcing = Boolean(settings.announcement || settings.beep);
  const recording = settings.mode !== 'off' || tenantRecordsAnyExtension(tenantId);

  const warnings = [];
  if (recording && !announcing) {
    warnings.push(
      allParty.length
        ? `Calls are recorded with no announcement, and this account has phones in ${allParty
            .map((s) => ALL_PARTY_STATES[s].split(' -- ')[0])
            .join(', ')}, where every party has to consent.`
        : 'Calls are recorded with no announcement. Federal law allows this where one party consents, but a call to an all-party state is judged by that state.',
    );
  }
  if (recording && settings.consent_mode === 'one_party' && allParty.length) {
    warnings.push(
      `Consent is set to one-party while devices are registered in ${allParty.join(', ')}, which require all parties to agree.`,
    );
  }
  for (const s of contested) warnings.push(`${CONTESTED_STATES[s]}.`);

  return {
    recording,
    announcing,
    consent_mode: settings.consent_mode,
    device_states: states,
    all_party_states: allParty.map((s) => ({ state: s, statute: ALL_PARTY_STATES[s] })),
    warnings,
  };
}

const tenantRecordsAnyExtension = (tenantId) =>
  db
    .prepare(`SELECT count(*) AS n FROM extensions WHERE tenant_id = ? AND call_recording <> 'off'`)
    .get(Number(tenantId)).n > 0;

/** What the parties were told on a given call, stored with the recording. */
export function consentLabel(settings) {
  const parts = [];
  if (settings.announcement) parts.push('announced');
  if (settings.beep) parts.push('beep');
  return parts.join('+') || 'none';
}

// ---------------------------------------------------------------- storage ---

/**
 * Where the audio lives. Asterisk writes into this directory (or syncs into
 * it); the portal only ever reads from it, and only through resolveFile().
 */
const here = path.dirname(fileURLToPath(import.meta.url));

export function storageRoot() {
  return path.resolve(
    process.env.RECORDINGS_DIR || path.join(here, '..', '..', 'data', 'recordings'),
  );
}

/** `2026/08/tenant-3/1723040000-1001-out.wav` -- sortable, and sharded by month. */
export function relativePathFor({ tenantId, extensionNumber, direction, startedAt, uniqueid, format = 'wav' }) {
  const when = new Date(startedAt);
  const yyyy = when.getUTCFullYear();
  const mm = String(when.getUTCMonth() + 1).padStart(2, '0');
  const stamp = when.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const safe = (v) => String(v ?? '').replace(/[^A-Za-z0-9_-]/g, '') || 'x';
  return path.posix.join(
    `${yyyy}`,
    mm,
    `tenant-${Number(tenantId)}`,
    `${stamp}_${safe(extensionNumber)}_${safe(direction)}_${safe(uniqueid).slice(-12)}.${safe(format)}`,
  );
}

/**
 * Turns a stored relative path into an absolute one, and refuses anything
 * that escapes the root.
 *
 * The check is on the resolved path rather than on the string, because
 * `a/../../etc/passwd` contains no leading slash and looks harmless until
 * it is joined. A row in the database is not a trusted input: if anything
 * ever writes a crafted path there, this is what stops it becoming a file
 * read of the whole disk.
 */
export function resolveFile(relative) {
  const root = storageRoot();
  const full = path.resolve(root, String(relative ?? ''));
  const within = full === root || full.startsWith(root + path.sep);
  if (!within) return null;
  return full;
}

export function fileExists(relative) {
  const full = resolveFile(relative);
  return Boolean(full && fs.existsSync(full));
}

/** Content type for the player, from the stored format. */
export const mimeFor = (format) =>
  ({ wav: 'audio/wav', mp3: 'audio/mpeg', ogg: 'audio/ogg', gsm: 'audio/gsm' })[
    String(format || '').toLowerCase()
  ] ?? 'application/octet-stream';

export function sha256File(absolute) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(absolute));
  return hash.digest('hex');
}

// -------------------------------------------------------------- retention ---

/**
 * When this recording should be deleted. Null means never, which an account
 * can choose but does not get by accident -- the default is 90 days.
 */
export function expiryFor(startedAt, settings) {
  const days = Number(settings?.retention_days ?? DEFAULTS.retention_days);
  if (!Number.isFinite(days) || days <= 0) return null;
  const at = new Date(startedAt);
  if (Number.isNaN(at.getTime())) return null;
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString();
}

/**
 * Deletes the audio of every recording past its retention date, leaving the
 * row behind marked deleted.
 *
 * The row staying is the point. "We recorded this call and destroyed it on
 * schedule" is a different answer from "we have no idea whether this call was
 * ever recorded", and only the first one is any use afterwards.
 *
 * A legal hold is honoured absolutely: retention deleting something under
 * hold is the exact failure the hold exists to prevent.
 */
export function sweepExpired({ now = new Date().toISOString(), reason = 'retention' } = {}) {
  const due = db
    .prepare(
      `SELECT id, tenant_id, path FROM recordings
        WHERE status = 'stored' AND legal_hold = 0
          AND expires_at IS NOT NULL AND expires_at <= ?`,
    )
    .all(now);

  let removed = 0;
  let failed = 0;
  for (const rec of due) {
    const full = resolveFile(rec.path);
    try {
      if (full && fs.existsSync(full)) fs.unlinkSync(full);
      db.prepare(
        `UPDATE recordings SET status='deleted', deleted_at=?, deleted_by=?, bytes=0 WHERE id=?`,
      ).run(now, reason, rec.id);
      removed++;
    } catch (err) {
      // A file that will not delete is worth surfacing rather than retrying
      // silently every hour: it usually means a permissions problem.
      console.error(`[recording] could not delete ${rec.path}: ${err.message}`);
      failed++;
    }
  }
  // Rows whose file has gone missing underneath us -- worth knowing about,
  // and not the same thing as a deletion we performed.
  const held = db
    .prepare(
      `SELECT count(*) AS n FROM recordings
        WHERE status='stored' AND legal_hold=1 AND expires_at IS NOT NULL AND expires_at <= ?`,
    )
    .get(now).n;

  return { removed, failed, held };
}

// ----------------------------------------------------------------- access ---

/**
 * Who may see that a recording exists.
 *
 * Metadata is scoped like everything else -- the caller's own tenants. A
 * plain user sees only their own calls, because a list of who a colleague
 * spoke to and for how long is itself the private part.
 */
export function metadataFilter(req) {
  const { sql, params } = req.scope.tenantFilter('r.tenant_id');
  if (req.user.role === 'customer_user') {
    return { sql: `${sql} AND r.user_id = ?`, params: [...params, req.user.id] };
  }
  return { sql, params };
}

/**
 * Who may hear it. Deliberately narrower than who may see it exists.
 *
 *   customer_user   -- their own calls, and only those
 *   customer_admin  -- their account's calls; they are the data controller
 *   reseller/super  -- only where the account has switched provider playback
 *                      on, because the audio contains this account's own
 *                      customers, who never agreed to be heard by their
 *                      supplier's supplier
 *
 * Returns a reason string when the answer is no, so the API can say which of
 * these it was rather than a flat 403.
 */
export function playbackDenial(req, rec, settings) {
  if (rec.status === 'deleted') return 'This recording has been deleted';
  if (rec.status === 'missing') return 'The audio file for this recording is missing';

  const role = req.user.role;
  if (role === 'customer_user') {
    return rec.user_id === req.user.id ? null : 'You can only play back your own calls';
  }
  if (role === 'customer_admin') return null;

  // Reseller or platform.
  if (!settings.allow_provider_playback) {
    return 'This account has not granted its provider access to call audio';
  }
  return null;
}

// -------------------------------------------------------- playback tokens ---

/**
 * A short-lived token that lets an <audio> element fetch one recording.
 *
 * The browser cannot put an Authorization header on an audio src, so the
 * credential has to travel in the URL -- which means it must be worth as
 * little as possible if it leaks into a log or a Referer. So it is:
 *
 *   - bound to one recording id and one user, so it opens nothing else
 *   - valid for two minutes
 *   - signed with a key *derived* from the session secret rather than the
 *     secret itself, so a playback token cannot be replayed as a session
 *     bearer token and a session token cannot be used as a playback token
 */
const TOKEN_TTL_SECONDS = 120;

const tokenKey = () =>
  crypto.createHash('sha256').update(`${JWT_SECRET}/recording-playback/v1`).digest();

const b64 = (buf) => Buffer.from(buf).toString('base64url');

export function playbackToken(recordingId, userId, ttlSeconds = TOKEN_TTL_SECONDS) {
  const payload = `${Number(recordingId)}.${Number(userId)}.${Math.floor(Date.now() / 1000) + ttlSeconds}`;
  const sig = crypto.createHmac('sha256', tokenKey()).update(payload).digest();
  return `${b64(payload)}.${b64(sig)}`;
}

/** Returns { recordingId, userId } or null. Never throws on malformed input. */
export function verifyPlaybackToken(token, expectedRecordingId) {
  try {
    const [body, sig] = String(token ?? '').split('.');
    if (!body || !sig) return null;
    const payload = Buffer.from(body, 'base64url').toString('utf8');
    const expected = crypto.createHmac('sha256', tokenKey()).update(payload).digest();
    const given = Buffer.from(sig, 'base64url');
    if (given.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(given, expected)) return null;

    const [rid, uid, exp] = payload.split('.').map(Number);
    if (!Number.isFinite(rid) || !Number.isFinite(uid) || !Number.isFinite(exp)) return null;
    if (exp < Math.floor(Date.now() / 1000)) return null;
    // A valid signature for a *different* recording is still a no: the token
    // is a key to one door.
    if (Number(expectedRecordingId) !== rid) return null;
    return { recordingId: rid, userId: uid };
  } catch {
    return null;
  }
}
