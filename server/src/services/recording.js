import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db } from '../db/index.js';
import { recordingsRoot } from '../lib/storage-root.js';
import { archiveOne, archiveSettings, sweepArchive } from './recording-archive.js';
import { mediaToken, verifyMediaToken } from '../lib/media-token.js';
import { readMedia, mediaExists, mediaBytes, removeMedia, locate } from '../lib/media-vault.js';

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
  on_demand: 'on',
  on_demand_code: '*3',
  retention_days: 90,
  allow_provider_playback: 0,
  pause_allowed: 0,
  pause_code: '',
  pause_resume_minutes: 0,
  transcription_allowed: 0,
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

// ------------------------------------------------------------- on demand ---

/**
 * Whether somebody on a call may start recording it part-way through -- the
 * feature code on their handset, or the button on the live calls page.
 *
 * Separate from the standing policy on purpose, and it answers a different
 * question. The policy decides what is recorded before anybody knows how the
 * call will go; this is for the call that turned difficult, or the one where
 * the customer started reading out a card number. An account that records
 * nothing automatically still wants this, which is why it is on by default.
 *
 * Two things switch it off for a given line, and both are deliberate:
 *
 *   The account setting, for an account that does not want ad-hoc recordings
 *   appearing at all.
 *
 *   An extension whose own policy is an explicit 'off'. That value is how an
 *   HR or legal line stays off the tape, and a feature code that defeated it
 *   would make the setting worthless. 'inherit' on an account that records
 *   nothing is *not* the same thing -- that line has simply never been
 *   configured, and one-touch is exactly what it is for.
 */
export function onDemandAllowed(extension, settings) {
  if ((settings?.on_demand ?? DEFAULTS.on_demand) !== 'on') return false;
  return extension?.call_recording !== 'off';
}

/**
 * What the parties hear when a recording starts mid-call.
 *
 * Always something, and not tied to the `announcement` setting. That setting
 * governs a notice at call *setup*, which by definition cannot cover a
 * recording that starts ten minutes in -- the parties have already been
 * talking, unrecorded, and a recording that begins in silence is the exact
 * case an all-party state is written about. So one-touch announces itself at
 * the start and again at the stop, and there is no switch to turn that off.
 */
export const touchSounds = (settings) => ({
  start: sanitizeSound(settings?.announcement_sound) || 'beep',
  stop: 'beep',
});

const sanitizeSound = (value) => String(value ?? '').replace(/[^A-Za-z0-9/_-]/g, '');

/**
 * The feature code, checked into a shape a dialplan can carry. Asterisk's own
 * default for automixmon is *3.
 */
export function touchCode(settings) {
  const raw = String(settings?.on_demand_code ?? DEFAULTS.on_demand_code).trim();
  return /^[*#0-9]{1,6}$/.test(raw) ? raw : DEFAULTS.on_demand_code;
}

/**
 * Why this cannot be the key that pauses a recording, as a sentence, or null.
 *
 * It is pressed in the middle of a call, so what it can clash with is the
 * other keys the switch listens for then, not the codes people dial: # sends
 * the call to another number, *2 and *3 are the switch's own for a transfer
 * and for recording, and a menu on the far end is why it has to begin with a
 * star. The switch acts on the first keys that fit, so a code that is the
 * beginning of another would leave the longer one impossible to press.
 */
export function pauseCodeProblem(code, settings = null) {
  const raw = String(code ?? '').trim();
  if (!raw) return null;
  if (!/^\*[0-9]{1,3}$/.test(raw)) return 'The pause key is a star and one to three digits, *7 for example.';
  if (/^\*[0-3]/.test(raw)) return 'Pick a pause key that does not begin with *0, *1, *2 or *3: the phone system uses those during a call. *7 is free.';
  if ((settings?.on_demand ?? DEFAULTS.on_demand) === 'on') {
    const record = touchCode(settings);
    if (raw.startsWith(record) || record.startsWith(raw)) {
      return `The pause key ${raw} and the key that starts a recording, ${record}, begin the same, so a phone could not tell them apart. Change one of them.`;
    }
  }
  return null;
}

/** The key that pauses a recording on this account's phones, or '' where there is none. */
export function pauseCode(settings) {
  const raw = String(settings?.pause_code ?? '').trim();
  return settings?.pause_allowed && raw && !pauseCodeProblem(raw, settings) ? raw : '';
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

/**
 * What a one-touch recording's parties were told. Its own value rather than
 * plain 'announced', because when they were told is the whole difference:
 * everything before the key press is not on the recording and was not
 * announced, and a row that claimed otherwise would be misleading in the one
 * situation where somebody reads it carefully.
 */
export const ON_DEMAND_CONSENT = 'announced-mid-call';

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
export function storageRoot() {
  // Worked out in lib/storage-root.js, which the mail module can import
  // without opening the database the way importing this file does.
  return recordingsRoot();
}

/**
 * `2026/08/tenant-3/1723040000-1001-out.wav` -- sortable, and sharded by month.
 *
 * `suffix` distinguishes a one-touch recording from the automatic one on the
 * same call. Both can exist: an account recording inbound calls only, whose
 * agent presses the key on an outbound one, has two files from two decisions
 * -- and the UNIQUE (tenant_id, path) that makes ingest idempotent would
 * collapse them into one row if they shared a name.
 */
export function relativePathFor({ tenantId, extensionNumber, direction, startedAt, uniqueid, format = 'wav', suffix = '' }) {
  const when = new Date(startedAt);
  const yyyy = when.getUTCFullYear();
  const mm = String(when.getUTCMonth() + 1).padStart(2, '0');
  const stamp = when.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const safe = (v) => String(v ?? '').replace(/[^A-Za-z0-9_-]/g, '') || 'x';
  return path.posix.join(
    `${yyyy}`,
    mm,
    `tenant-${Number(tenantId)}`,
    `${stamp}_${safe(extensionNumber)}_${safe(direction)}_${safe(uniqueid).slice(-12)}${
      suffix ? `-${safe(suffix)}` : ''
    }.${safe(format)}`,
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
  return Boolean(full && mediaExists(full));
}

/** Content type for the player, from the stored format. */
export const mimeFor = (format) =>
  ({ wav: 'audio/wav', mp3: 'audio/mpeg', ogg: 'audio/ogg', gsm: 'audio/gsm' })[
    String(format || '').toLowerCase()
  ] ?? 'application/octet-stream';

/**
 * How many seconds of audio a WAV actually holds, read from its header.
 *
 * For a recording somebody started part-way through a call, the call's billed
 * seconds are not its length -- the file is the only thing that knows, and a
 * duration that disagreed with the player would make every one of these look
 * broken.
 *
 * Returns null for anything it cannot read confidently, so the caller can fall
 * back rather than showing a made-up number.
 */
export function wavSeconds(relative) {
  const full = resolveFile(relative);
  if (!full || !fs.existsSync(full)) return null;
  let fd;
  try {
    fd = fs.openSync(full, 'r');
    const header = Buffer.alloc(44);
    if (fs.readSync(fd, header, 0, 44, 0) < 44) return null;
    if (header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') return null;
    const byteRate = header.readUInt32LE(28);
    if (!byteRate) return null;
    // Measured from the file rather than the header's data chunk size: a
    // recording cut short by a hangup leaves the declared length stale.
    return Math.max(0, Math.round((fs.fstatSync(fd).size - 44) / byteRate));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** The hash of the audio as recorded, whether or not it is sealed on disk. */
export function sha256File(absolute) {
  const hash = crypto.createHash('sha256');
  hash.update(readMedia(absolute));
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
  let archived = 0;
  for (const rec of due) {
    // An account paying for the archive keeps the audio instead of losing it.
    // Checked per recording rather than once, because the sweep spans every
    // account on the switch and only some of them have bought it.
    if (archiveSettings(rec.tenant_id).enabled) {
      try {
        if (archiveOne(rec, { now })) {
          archived++;
          continue;
        }
      } catch (err) {
        // A failed archive must not become a deletion. The recording stays
        // where it is and the next sweep tries again -- losing audio an
        // account is paying to keep is far worse than keeping it a day too
        // long.
        console.error(`[archive] could not archive ${rec.path}: ${err.message}`);
        failed++;
        continue;
      }
    }
    const full = resolveFile(rec.path);
    try {
      // removeMedia rather than unlink: a sealed file lives under a different
      // name, and deleting the plaintext name of one deletes nothing while
      // reporting that the audio is gone.
      if (full) removeMedia(full);
      db.prepare(
        `UPDATE recordings SET status='deleted', transcript='', transcript_status='', transcript_error='', transcript_provider='',  deleted_at=?, deleted_by=?, bytes=0 WHERE id=?`,
      ).run(now, reason, rec.id);
      removed++;
    } catch (err) {
      // A file that will not delete is worth surfacing rather than retrying
      // silently every hour: it usually means a permissions problem.
      console.error(`[recording] could not delete ${rec.path}: ${err.message}`);
      failed++;
    }
  }
  // A person's own retention: delete this line's recordings after N days.
  //
  // Set on the profile, alongside whether their calls are recorded at all,
  // because "record this person" and "and keep it for three months" are one
  // decision made by one person about one desk. legal_hold still wins -- a
  // hold exists precisely to survive a retention policy, and a schedule that
  // quietly deleted held audio would be worse than having no schedule.
  // The line is found three ways, in order, because a recording outlives the
  // desk it was made at and must not become immortal by losing it:
  //
  //   by id            the ordinary case;
  //   by number        the line was deleted and remade -- extension_id is
  //                    ON DELETE SET NULL, and the recording still carries
  //                    the number it was recorded on;
  //   by neither       genuinely orphaned. Falls back to the account's
  //                    retention, because "nobody works at that desk now" is
  //                    not a reason to keep somebody's conversation forever.
  //
  // The account fallback is deliberately limited to orphans. Applying it to
  // every recording would also sweep rows whose expires_at was never stamped,
  // and that is a much larger deletion than was asked for -- it would run once
  // on upgrade and take years of audio with it.
  const perLine = db
    .prepare(
      `SELECT DISTINCT r.id, r.tenant_id, r.path FROM recordings r
         LEFT JOIN extensions e
                ON e.id = r.extension_id
                OR (r.extension_id IS NULL AND e.tenant_id = r.tenant_id
                    AND e.number = r.extension_number AND r.extension_number <> '')
         LEFT JOIN recording_settings s ON s.tenant_id = r.tenant_id
        WHERE r.status = 'stored' AND r.legal_hold = 0
          AND (
            (e.id IS NOT NULL
             AND CASE WHEN e.recording_retention_days = -1 THEN s.retention_days
                      ELSE e.recording_retention_days END > 0
             AND julianday(?) - julianday(r.started_at) >=
                 CASE WHEN e.recording_retention_days = -1 THEN s.retention_days
                      ELSE e.recording_retention_days END)
            OR
            (e.id IS NULL AND s.retention_days > 0
             AND julianday(?) - julianday(r.started_at) >= s.retention_days)
          )`,
    )
    .all(now, now);
  for (const rec of perLine) {
    // Same rule for a line's own retention as for the account's: an account
    // paying for the archive keeps the audio.
    if (archiveSettings(rec.tenant_id).enabled) {
      try {
        if (archiveOne(rec, { now })) {
          archived++;
          continue;
        }
      } catch (err) {
        console.error(`[archive] could not archive ${rec.path}: ${err.message}`);
        failed++;
        continue;
      }
    }
    const full = resolveFile(rec.path);
    try {
      // removeMedia rather than unlink: a sealed file lives under a different
      // name, and deleting the plaintext name of one deletes nothing while
      // reporting that the audio is gone.
      if (full) removeMedia(full);
      db.prepare(
        `UPDATE recordings SET status='deleted', transcript='', transcript_status='', transcript_error='', transcript_provider='',  deleted_at=?, deleted_by='retention', bytes=0 WHERE id=?`,
      ).run(now, rec.id);
      removed++;
    } catch (err) {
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

  // Archived audio past the archive's own, longer clock.
  const aged = sweepArchive({ now });

  return { removed: removed + aged.removed, failed: failed + aged.failed, held, archived };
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
 * Playback tokens live in lib/media-token.js, shared with voicemail. The
 * `kind` is baked into the signing key, so a recording token cannot open a
 * voicemail message and vice versa.
 */
export const playbackToken = (recordingId, userId) => mediaToken('recording', recordingId, userId);

export function verifyPlaybackToken(token, expectedRecordingId) {
  const claims = verifyMediaToken('recording', token, expectedRecordingId);
  return claims && { recordingId: claims.id, userId: claims.userId, staff: claims.staff };
}
