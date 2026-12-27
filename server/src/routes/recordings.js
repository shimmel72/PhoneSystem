import { Router } from 'express';
import { mediaViewer, withinTenancy } from '../middleware/auth.js';
import fs from 'node:fs';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { requireCustomerAdmin } from './extensions.js';
import {
  MODES, settingsFor, consentAdvice, metadataFilter, playbackDenial, playbackToken,
  verifyPlaybackToken, resolveFile, mimeFor, expiryFor, sweepExpired, pauseCodeProblem,
} from '../services/recording.js';
import { reconcile } from '../services/recording-store.js';
import { pausesOf } from '../services/recording-key.js';
import { archiveUsage, restoreOne } from '../services/recording-archive.js';
import { parseRange } from '../lib/media-token.js';
import { mediaExists, mediaBytes, streamMedia, verifyMedia, removeMedia, withPlaintext } from '../lib/media-vault.js';
import { speechLanguageNote, transcriptionProvider } from '../services/transcription.js';
import { openWords, sealWords, withWords } from '../services/private-words.js';
import { speechAllowed, PHI_REFUSALS } from '../lib/phi.js';
import { recordUsage } from '../services/account-billing.js';

export const router = Router();

/**
 * The audio bytes, mounted *outside* the authenticated router.
 *
 * An <audio> element cannot put an Authorization header on its request, so
 * this one route is authorised by the short-lived playback token in the URL
 * instead of by the session. Everything else about recordings stays behind
 * the normal session check.
 *
 * Only this single path is defined here, so any other /api/recordings request
 * falls straight through to the secured router.
 */
export const audioRouter = Router();

/**
 * Call recordings.
 *
 * The audio is the most sensitive thing this platform holds -- a CDR says two
 * numbers spoke, a recording is the conversation -- so this router is stricter
 * than the rest of the API in three specific ways:
 *
 *   Listening is separated from listing. Being able to see that a call was
 *   recorded is not the same permission as being able to hear it, and a
 *   reseller has the first without the second unless the account grants it.
 *
 *   Every play and every download is audited, with who and when. That log is
 *   the answer to "who has listened to this call", which is the question
 *   asked after a complaint.
 *
 *   Deleting is bounded. A legal hold refuses deletion outright, and a
 *   deleted recording leaves its row behind -- "recorded and destroyed on
 *   schedule" and "no idea whether this was ever recorded" are different
 *   answers, and only the first is any use later.
 */

// ------------------------------------------------------------------ list ---

router.get(
  '/',
  wrap(async (req, res) => {
    const { where, params } = listFilter(req);
    const limit = Math.min(Number(req.query.limit) || 50, 500);
    const offset = Number(req.query.offset) || 0;

    const rows = db
      .prepare(
        `SELECT r.id, r.tenant_id, r.cdr_id, r.extension_id, r.user_id, r.uniqueid,
                r.direction, r.src, r.dst, r.extension_number, r.started_at, r.duration,
                r.format, r.bytes, r.sha256, r.status, r.consent, r.trigger_type,
                r.started_by, r.legal_hold,
                r.hold_reason, r.expires_at, r.deleted_at, r.deleted_by,
                t.name AS tenant_name, u.name AS user_name, e.display_name
           FROM recordings r
           JOIN tenants t          ON t.id = r.tenant_id
           LEFT JOIN users u       ON u.id = r.user_id
           LEFT JOIN extensions e  ON e.id = r.extension_id
          WHERE ${where}
          ORDER BY r.started_at DESC
          LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset);
    const total = db.prepare(`SELECT count(*) AS n FROM recordings r WHERE ${where}`).get(...params).n;

    // Whether *this* caller may play each row, worked out once here rather
    // than left for the page to guess -- a play button that 403s is worse
    // than one that is not there.
    const settingsCache = new Map();
    const data = rows.map((r) => {
      if (!settingsCache.has(r.tenant_id)) settingsCache.set(r.tenant_id, settingsFor(r.tenant_id));
      const denial = playbackDenial(req, r, settingsCache.get(r.tenant_id));
      return { ...r, is_mine: r.user_id === req.user.id, playable: !denial, denial_reason: denial };
    });

    res.json({ data, total, limit, offset });
  }),
);

router.get(
  '/summary',
  wrap(async (req, res) => {
    const { where, params } = listFilter(req);
    const row = db
      .prepare(
        `SELECT count(*) AS recordings,
                coalesce(sum(CASE WHEN status='stored'  THEN 1 ELSE 0 END),0) AS stored,
                coalesce(sum(CASE WHEN status='deleted' THEN 1 ELSE 0 END),0) AS deleted,
                coalesce(sum(CASE WHEN status='missing' THEN 1 ELSE 0 END),0) AS missing,
                coalesce(sum(CASE WHEN status='archived' THEN 1 ELSE 0 END),0) AS archived,
                coalesce(sum(legal_hold),0)      AS on_hold,
                coalesce(sum(bytes),0)           AS bytes,
                coalesce(sum(duration),0)        AS seconds,
                coalesce(sum(CASE WHEN consent='none' THEN 1 ELSE 0 END),0) AS unannounced
           FROM recordings r WHERE ${where}`,
      )
      .get(...params);

    // Next to expire, so retention is visible before it acts rather than
    // after somebody notices audio has gone.
    const expiring = db
      .prepare(
        `SELECT count(*) AS n FROM recordings r
          WHERE ${where} AND status='stored' AND legal_hold=0
            AND expires_at IS NOT NULL AND expires_at <= datetime('now', '+7 days')`,
      )
      .get(...params).n;

    res.json({ data: { ...row, expiring_within_7_days: expiring } });
  }),
);

/**
 * The people this caller could filter by, and how many recordings each holds.
 *
 * Built from the recordings themselves rather than from the staff list, so
 * the picker offers the dozen people who actually have calls instead of every
 * login on the account. Scoped exactly like the list is -- a plain user gets
 * only themselves, which is the honest answer to "whose recordings can I
 * narrow to".
 */
router.get(
  '/people',
  wrap(async (req, res) => {
    // Everything except the user narrowing itself -- a picker that filtered
    // itself by the current selection would only ever offer one name.
    const { where, params } = listFilter(req, { byUser: false });
    const rows = db
      .prepare(
        `SELECT r.user_id, u.name, u.email, count(*) AS recordings
           FROM recordings r
           LEFT JOIN users u ON u.id = r.user_id
          WHERE ${where}
          GROUP BY r.user_id, u.name, u.email
          ORDER BY (r.user_id IS NULL), u.name`,
      )
      .all(...params);
    res.json({
      data: rows.map((r) => ({
        ...r,
        // A shared line -- a lobby or conference phone -- has no holder, and
        // saying so is more useful than a blank row.
        name: r.user_id ? r.name : 'Shared lines (no holder)',
        value: r.user_id ? String(r.user_id) : 'shared',
      })),
    });
  }),
);

// -------------------------------------------------------------- settings ---

router.get(
  '/settings',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    res.json({ data: { ...settingsFor(tenant.id), consent: consentAdvice(tenant.id), transcribe_note: speechLanguageNote() } });
  }),
);

const settingsSchema = z.object({
  mode: z.enum(MODES).optional(),
  consent_mode: z.enum(['all_party', 'one_party']).optional(),
  announcement: z.coerce.boolean().optional(),
  announcement_sound: z.string().max(120).optional(),
  beep: z.coerce.boolean().optional(),
  on_demand: z.enum(['off', 'on']).optional(),
  // Digits and the two keys a phone has beyond them. Anything else cannot be
  // dialled, so accepting it would only produce a code nobody can press.
  on_demand_code: z.string().regex(/^[*#0-9]{1,6}$/, 'A feature code is 1-6 digits, * or #').optional(),
  // 0 means keep indefinitely. Capped at ten years: an unbounded number here
  // is nearly always a typo, and "forever" already has its own value.
  retention_days: z.coerce.number().int().min(0).max(3650).optional(),
  allow_provider_playback: z.coerce.boolean().optional(),
  pause_allowed: z.coerce.boolean().optional(),
  // The key on a phone that pauses; '' for none. Which ones will do depends on
  // the other keys in use, so pauseCodeProblem() below says why not.
  pause_code: z.string().trim().max(8, 'A pause key is a star and one to three digits, *7 for example').optional(),
  // 0: a paused recording stays paused until somebody starts it again.
  pause_resume_minutes: z.coerce.number().int().min(0).max(30, 'Pick 30 minutes or less').optional(),
  transcription_allowed: z.coerce.boolean().optional(),
  tenant_id: z.coerce.number().optional(),
});

router.put(
  '/settings',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    // Recording the office is an account-level decision, not a personal one.
    requireCustomerAdmin(req);
    const body = parse(settingsSchema, req.body);
    const before = settingsFor(tenant.id);
    const next = { ...before, ...body };

    // Sending the account's audio to a transcription service is the
    // account's decision too, for the same reason as provider playback.
    if (
      body.transcription_allowed !== undefined &&
      Boolean(body.transcription_allowed) !== Boolean(before.transcription_allowed) &&
      !req.scope.isCustomer
    ) {
      throw new HttpError(403, 'Only the account itself can turn transcripts of its recordings on or off');
    }

    // Asked when either key changes. An account whose stored pair already
    // clashes can still save everything else on the page: its phones simply
    // have no pause key until one of the two is changed.
    const keysChanged = ['pause_code', 'on_demand', 'on_demand_code'].some((k) => next[k] !== before[k]);
    const clash = keysChanged && pauseCodeProblem(next.pause_code, next);
    if (clash) throw new HttpError(400, clash);

    // Only the account may open its own audio to its provider. A reseller
    // granting itself access to its customer's calls is precisely the thing
    // this flag exists to prevent.
    if (
      body.allow_provider_playback !== undefined &&
      Boolean(body.allow_provider_playback) !== Boolean(before.allow_provider_playback) &&
      !req.scope.isCustomer
    ) {
      throw new HttpError(
        403,
        'Only the account itself can grant or withdraw provider access to call audio',
      );
    }

    db.prepare(
      `INSERT INTO recording_settings
         (tenant_id, mode, consent_mode, announcement, announcement_sound, beep,
          on_demand, on_demand_code, retention_days, allow_provider_playback, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?, datetime('now'))
       ON CONFLICT(tenant_id) DO UPDATE SET
         mode = excluded.mode,
         consent_mode = excluded.consent_mode,
         announcement = excluded.announcement,
         announcement_sound = excluded.announcement_sound,
         beep = excluded.beep,
         on_demand = excluded.on_demand,
         on_demand_code = excluded.on_demand_code,
         retention_days = excluded.retention_days,
         allow_provider_playback = excluded.allow_provider_playback,
         updated_at = datetime('now')`,
    ).run(
      tenant.id,
      next.mode,
      next.consent_mode,
      next.announcement ? 1 : 0,
      next.announcement_sound || 'beep',
      next.beep ? 1 : 0,
      next.on_demand === 'off' ? 'off' : 'on',
      next.on_demand_code || '*3',
      Number(next.retention_days),
      next.allow_provider_playback ? 1 : 0,
    );

    // Its own statement so the long upsert above is left exactly as it was.
    db.prepare('UPDATE recording_settings SET pause_allowed = ?, pause_code = ?, pause_resume_minutes = ?, transcription_allowed = ? WHERE tenant_id = ?').run(
      next.pause_allowed ? 1 : 0,
      next.pause_code,
      next.pause_resume_minutes,
      next.transcription_allowed ? 1 : 0,
      tenant.id,
    );

    // Changing retention has to move the recordings already held, or the
    // setting only applies to calls that have not happened yet -- which is
    // not what anybody means by "keep these for 30 days".
    let requeued = 0;
    if (Number(next.retention_days) !== Number(before.retention_days)) {
      const held = db
        .prepare(`SELECT id, started_at FROM recordings WHERE tenant_id=? AND status='stored'`)
        .all(tenant.id);
      const update = db.prepare('UPDATE recordings SET expires_at=? WHERE id=?');
      const apply = db.transaction(() => {
        for (const r of held) update.run(expiryFor(r.started_at, next), r.id);
      });
      apply();
      requeued = held.length;
    }

    audit(req, {
      action: 'recording.settings_changed',
      entity: 'recording_settings',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: {
        from: pickSettings(before),
        to: pickSettings(next),
        recordings_requeued: requeued,
      },
    });

    res.json({
      data: { ...settingsFor(tenant.id), consent: consentAdvice(tenant.id), recordings_requeued: requeued },
    });
  }),
);

const pickSettings = (s) => ({
  mode: s.mode,
  consent_mode: s.consent_mode,
  announcement: Boolean(s.announcement),
  beep: Boolean(s.beep),
  on_demand: s.on_demand,
  on_demand_code: s.on_demand_code,
  retention_days: Number(s.retention_days),
  allow_provider_playback: Boolean(s.allow_provider_playback),
  pause_allowed: Boolean(s.pause_allowed),
  pause_code: s.pause_code,
  pause_resume_minutes: s.pause_resume_minutes,
  transcription_allowed: Boolean(s.transcription_allowed),
});

// -------------------------------------------------------------- one row ---

router.get(
  '/:id',
  wrap(async (req, res) => {
    const rec = load(req);
    const settings = settingsFor(rec.tenant_id);
    const denial = playbackDenial(req, rec, settings);
    const shown = shownRecording(req, rec);
    res.json({ data: { ...shown, playable: !denial, denial_reason: denial, transcribe_note: speechLanguageNote(), pauses: pausesOf(rec) } });
  }),
);

/**
 * Mints a short-lived token for one recording.
 *
 * An <audio> element cannot send an Authorization header, so the credential
 * has to ride in the URL. Issuing it here means the permission check happens
 * against a real session, and what ends up in the URL is a two-minute key to
 * exactly one file.
 *
 * The audit entry goes here, not on the byte-serving route: a player fetches
 * a file in several ranged requests, and logging each one would bury the fact
 * that a person listened under a pile of HTTP.
 */
router.post(
  '/:id/playback-token',
  wrap(async (req, res) => {
    const rec = load(req);
    const settings = settingsFor(rec.tenant_id);
    const denial = playbackDenial(req, rec, settings);
    if (denial) throw new HttpError(403, denial);

    audit(req, {
      action: 'recording.played',
      entity: 'recording',
      entityId: rec.id,
      tenantId: rec.tenant_id,
      detail: {
        call: `${rec.src} -> ${rec.dst}`,
        started_at: rec.started_at,
        // Naming the listener's relationship to the account is the part that
        // matters on review: a customer admin hearing their own company's
        // call is routine, their supplier doing it is not.
        listener_role: req.user.role,
        own_call: rec.user_id === req.user.id,
      },
    });

    res.json({
      data: { token: playbackToken(rec.id, req.user), expires_in: 120, format: rec.format },
    });
  }),
);

/**
 * The audio itself.
 *
 * Authorised by the playback token rather than the session, because this is
 * the URL an <audio> tag fetches. Range requests are supported so the player
 * can seek without pulling the whole file.
 */
audioRouter.get(
  '/:id/audio',
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const claims = verifyPlaybackToken(req.query.token, id);
    if (!claims) throw new HttpError(401, 'Playback link is invalid or has expired');

    const rec = db.prepare('SELECT * FROM recordings WHERE id = ?').get(id);
    if (!rec) throw new HttpError(404, 'Recording not found');

    // The token proves who asked for it; the permission is re-checked against
    // the current state, so revoking access or deleting the recording takes
    // effect inside the token's lifetime rather than two minutes later.
    const listener = mediaViewer(claims);
    if (!listener || listener.status !== 'active') throw new HttpError(401, 'Session is no longer valid');
    // No req.scope on this route -- it is outside the scoping middleware --
    // so tenancy is checked directly against the listener the token names.
    if (!withinTenancy(listener, rec.tenant_id)) throw new HttpError(404, 'Recording not found');
    const denial = playbackDenial({ user: listener }, rec, settingsFor(rec.tenant_id));
    if (denial) throw new HttpError(403, denial);

    const full = resolveFile(rec.path);
    if (!full || !mediaExists(full)) {
      db.prepare(`UPDATE recordings SET status='missing' WHERE id=?`).run(rec.id);
      throw new HttpError(410, 'The audio file for this recording is no longer on disk');
    }

    // The length the listener hears, which for a sealed file is not the length
    // on disk -- the header and the tag are not audio, and a Content-Length
    // taken from stat() would leave the browser waiting for bytes that do not
    // exist.
    const size = mediaBytes(full);
    const type = mimeFor(rec.format);
    const range = parseRange(req.headers.range, size);

    res.setHeader('accept-ranges', 'bytes');
    res.setHeader('content-type', type);
    // Never let a proxy or the browser keep a copy of call audio.
    res.setHeader('cache-control', 'private, no-store');

    if (range) {
      res.status(206);
      res.setHeader('content-range', `bytes ${range.start}-${range.end}/${size}`);
      res.setHeader('content-length', range.end - range.start + 1);
      streamMedia(full, range).pipe(res);
      return;
    }
    res.setHeader('content-length', size);
    streamMedia(full).pipe(res);
  }),
);

/**
 * Turns a recording into text, on request (G44).
 *
 * Only where the account has allowed it, only for somebody who may play the
 * recording, and only through a provider the account's health-information
 * rules allow (lib/phi.js). The audio goes to the platform's transcription
 * provider (TRANSCRIPTION_PROVIDER), the same one voicemail uses. One at a
 * time per recording; the words are never put in the activity log.
 */
const TRANSCRIBE_MAX_SECONDS = 2 * 3600;
router.post(
  '/:id/transcribe',
  wrap(async (req, res) => {
    const rec = load(req);
    const settings = settingsFor(rec.tenant_id);
    const denial = playbackDenial(req, rec, settings);
    if (denial) throw new HttpError(403, denial);
    if (!settings.transcription_allowed) {
      throw new HttpError(403, 'This account has not turned on transcripts of call recordings. An administrator can, under Call recordings → Settings.');
    }
    const driver = transcriptionProvider();
    if (!driver.configured) throw new HttpError(422, 'No transcription provider is set up on this platform.');
    const speech = speechAllowed(rec.tenant_id, driver.name);
    if (!speech.allowed) throw new HttpError(403, PHI_REFUSALS.transcription);
    // Once is enough: a second run would pay the provider again for the same words.
    if (rec.transcript_status === 'done' && openWords(rec.transcript)) throw new HttpError(409, 'This recording already has a transcript.');
    if (rec.duration > TRANSCRIBE_MAX_SECONDS) throw new HttpError(422, 'Recordings longer than two hours are not transcribed.');
    const full = resolveFile(rec.path);
    if (!full || !mediaExists(full)) throw new HttpError(410, 'The audio file is no longer on disk');
    const claimed = db
      // A run that died part-way frees the recording again after 15 minutes.
      .prepare(
        "UPDATE recordings SET transcript_status = 'working', transcript_error = '', transcribed_at = datetime('now') WHERE id = ? AND (transcript_status != 'working' OR transcribed_at < datetime('now', '-15 minutes'))",
      )
      .run(rec.id).changes;
    if (!claimed) throw new HttpError(409, 'This recording is already being transcribed.');
    try {
      const out = await withPlaintext(full, (readable) => driver.transcribe({ path: readable, mime: mimeFor(rec.format), seconds: rec.duration }));
      db.prepare(
        // Not onto a recording deleted while this ran: its words go with it.
        "UPDATE recordings SET transcript = ?, transcript_status = 'done', transcript_error = '', transcript_provider = ?, transcribed_at = datetime('now'), transcribed_by = ? WHERE id = ? AND status NOT IN ('deleted', 'missing')",
      ).run(sealWords(out.text), out.provider ?? driver.name ?? '', req.user.email, rec.id);
      recordUsage({ tenantId: rec.tenant_id, kind: 'transcription', seconds: rec.duration, ref: `recording:${rec.id}` });
    } catch (err) {
      // What the provider said stays in the server's log: it can carry
      // account details or a self-hosted server's internals.
      console.error(`[transcription] recording ${rec.id}: ${err.message}`);
      const said = 'The transcription service could not transcribe this recording. The platform operator can see why in the server log.';
      db.prepare("UPDATE recordings SET transcript_status = 'failed', transcript_error = ? WHERE id = ?").run(said, rec.id);
      audit(req, { action: 'recording.transcription_failed', entity: 'recording', entityId: rec.id, tenantId: rec.tenant_id });
      throw new HttpError(502, said);
    }
    audit(req, { action: 'recording.transcribed', entity: 'recording', entityId: rec.id, tenantId: rec.tenant_id, detail: { seconds: rec.duration } });
    const row = db.prepare('SELECT transcript, transcript_status, transcript_provider, transcribed_at, transcribed_by FROM recordings WHERE id = ?').get(rec.id);
    res.json({ data: withWords(row) });
  }),
);

/** Downloading is a copy leaving the platform, so it is logged as its own act. */
router.get(
  '/:id/download',
  wrap(async (req, res) => {
    const rec = load(req);
    const denial = playbackDenial(req, rec, settingsFor(rec.tenant_id));
    if (denial) throw new HttpError(403, denial);

    const full = resolveFile(rec.path);
    if (!full || !mediaExists(full)) throw new HttpError(410, 'The audio file is no longer on disk');

    audit(req, {
      action: 'recording.downloaded',
      entity: 'recording',
      entityId: rec.id,
      tenantId: rec.tenant_id,
      detail: {
        call: `${rec.src} -> ${rec.dst}`,
        started_at: rec.started_at,
        // A copy that leaves here is outside every control this system has,
        // so the hash is worth keeping with the record of it going.
        sha256: rec.sha256,
        listener_role: req.user.role,
      },
    });

    const name = `${rec.started_at.slice(0, 19).replace(/[:T]/g, '-')}_${rec.src}_${rec.dst}.${rec.format}`;
    res.setHeader('content-type', mimeFor(rec.format));
    res.setHeader('content-disposition', `attachment; filename="${name.replace(/[^\w.\-]/g, '_')}"`);
    res.setHeader('cache-control', 'private, no-store');

    // A copy leaving the platform is the last chance to notice that the file
    // is not the one that was recorded. Checked here and not on playback,
    // deliberately: a download is evidence somebody may rely on later, and it
    // is the one read worth paying a whole-file hash for.
    const check = verifyMedia(full, rec.sha256);
    if (check.ok === false) {
      audit(req, {
        action: 'recording.integrity_failed',
        entity: 'recording',
        entityId: rec.id,
        tenantId: rec.tenant_id,
        detail: { expected: rec.sha256, found: check.sha256, reason: check.reason },
      });
      throw new HttpError(
        409,
        'This recording is not the file that was recorded -- it has been altered or damaged on ' +
          'disk. It has not been downloaded, and the discrepancy is in the audit log.',
      );
    }
    streamMedia(full).pipe(res);
  }),
);

// ----------------------------------------------------------- legal holds ---

const holdSchema = z.object({
  legal_hold: z.coerce.boolean(),
  reason: z.string().max(500).optional(),
});

/**
 * A hold stops retention deleting a recording, which is the point: for a call
 * under litigation, deleting on schedule is itself the problem.
 */
router.put(
  '/:id/hold',
  wrap(async (req, res) => {
    const rec = load(req);
    requireCustomerAdmin(req);
    const body = parse(holdSchema, req.body);
    if (rec.status === 'deleted') {
      throw new HttpError(409, 'This recording has already been deleted — a hold cannot bring it back');
    }
    if (body.legal_hold && !body.reason?.trim()) {
      // An unexplained hold is one nobody can lift later with any confidence.
      throw new HttpError(422, 'A reason is required when placing a recording under legal hold');
    }

    db.prepare('UPDATE recordings SET legal_hold=?, hold_reason=? WHERE id=?').run(
      body.legal_hold ? 1 : 0,
      body.legal_hold ? body.reason.trim() : '',
      rec.id,
    );
    audit(req, {
      action: body.legal_hold ? 'recording.hold_placed' : 'recording.hold_released',
      entity: 'recording',
      entityId: rec.id,
      tenantId: rec.tenant_id,
      detail: { reason: body.reason ?? '', call: `${rec.src} -> ${rec.dst}` },
    });
    res.json({ data: shownRecording(req, db.prepare('SELECT * FROM recordings WHERE id=?').get(rec.id)) });
  }),
);

/**
 * Deletes the audio. The row stays, marked deleted and with who did it --
 * losing the fact that a call was recorded is not the same as deleting the
 * recording, and only one of those was asked for.
 */
router.delete(
  '/:id',
  wrap(async (req, res) => {
    const rec = load(req);
    requireCustomerAdmin(req);
    if (rec.legal_hold) {
      throw new HttpError(
        409,
        `This recording is under legal hold${rec.hold_reason ? `: ${rec.hold_reason}` : ''} -- release the hold first`,
      );
    }
    if (rec.status === 'deleted') return res.json({ ok: true, already: true });

    const full = resolveFile(rec.path);
    // Whichever form it is in -- a sealed file deleted as though it were
    // plaintext is a file that is not deleted at all.
    if (full) removeMedia(full);
    db.prepare(
      `UPDATE recordings SET status='deleted', transcript='', transcript_status='', transcript_error='', transcript_provider='',  deleted_at=datetime('now'), deleted_by=?, bytes=0 WHERE id=?`,
    ).run(req.user.email, rec.id);

    audit(req, {
      action: 'recording.deleted',
      entity: 'recording',
      entityId: rec.id,
      tenantId: rec.tenant_id,
      detail: { call: `${rec.src} -> ${rec.dst}`, started_at: rec.started_at, sha256: rec.sha256 },
    });
    res.json({ ok: true });
  }),
);

// ------------------------------------------------------------ maintenance ---

/**
 * Runs retention now, and checks that the files we think we hold are there.
 *
 * Scoped to one account and admin-only. The scheduled sweep in index.js does
 * the same thing platform-wide; this is for when somebody has just shortened
 * retention and wants it to have happened.
 */
router.post(
  '/sweep',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const checked = reconcile(tenant.id);
    const swept = sweepExpired({ reason: `manual:${req.user.email}` });
    audit(req, {
      action: 'recording.sweep',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: { ...swept, ...checked },
    });
    res.json({ data: { ...swept, ...checked } });
  }),
);

// ------------------------------------------------------------------ utils ---

function listFilter(req, { byUser = true } = {}) {
  const { sql, params } = metadataFilter(req);
  const where = [sql];
  const values = [...params];

  if (req.query.tenantId) {
    req.scope.assertTenant(req.query.tenantId);
    where.push('r.tenant_id = ?');
    values.push(Number(req.query.tenantId));
  }
  // Narrowing to one person. Ignored for a plain user, who is already pinned
  // to their own by metadataFilter -- so passing somebody else's id widens
  // nothing, it just adds a second condition they cannot satisfy.
  if (byUser && req.query.userId) {
    if (req.query.userId === 'shared') {
      // Lines nobody holds -- a lobby or conference phone. Worth being able
      // to single out, because no individual is accountable for them.
      where.push('r.user_id IS NULL');
    } else {
      where.push('r.user_id = ?');
      values.push(Number(req.query.userId));
    }
  }
  if (req.query.from) (where.push('r.started_at >= ?'), values.push(req.query.from));
  if (req.query.to) (where.push('r.started_at <= ?'), values.push(`${req.query.to}T23:59:59Z`));
  if (req.query.direction) (where.push('r.direction = ?'), values.push(req.query.direction));
  // Recordings somebody chose to make, as against the ones the policy made.
  if (req.query.trigger) (where.push('r.trigger_type = ?'), values.push(req.query.trigger));
  if (req.query.status) (where.push('r.status = ?'), values.push(req.query.status));
  if (req.query.extension) (where.push('r.extension_number = ?'), values.push(req.query.extension));
  if (req.query.hold === 'true') where.push('r.legal_hold = 1');
  if (req.query.q) {
    where.push('(r.src LIKE ? OR r.dst LIKE ? OR r.extension_number LIKE ?)');
    values.push(`%${req.query.q}%`, `%${req.query.q}%`, `%${req.query.q}%`);
  }
  return { where: where.join(' AND '), params: values };
}


/**
 * Loads a recording the caller is allowed to know exists.
 *
 * 404 rather than 403 across a tenant boundary, as everywhere else, so the
 * API never confirms which recording ids are real. A plain user asking for a
 * colleague's recording gets the same 404 -- the id is not theirs to probe.
 */
/**
 * A recording row as it may leave the server. A transcript is the call's
 * words: whoever may not hear the call may not read them, nor the error a
 * transcription left.
 */
function shownRecording(req, rec) {
  if (!rec) return rec;
  const denial = playbackDenial(req, rec, settingsFor(rec.tenant_id));
  return denial ? { ...rec, transcript: '', transcript_error: '' } : withWords(rec);
}

function load(req) {
  const rec = db.prepare('SELECT * FROM recordings WHERE id = ?').get(Number(req.params.id));
  const missing = new HttpError(404, 'Recording not found');
  if (!rec) throw missing;
  req.scope.assertTenant(rec.tenant_id);
  if (req.user.role === 'customer_user' && rec.user_id !== req.user.id) throw missing;
  return rec;
}


// ============================================================== archive ===
//
// Recordings past their retention date, kept instead of deleted. A paid
// add-on, so what it costs is shown here rather than first appearing on an
// invoice -- usage billing a customer cannot check is an argument waiting to
// happen.

router.get(
  '/archive/usage',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    res.json({ data: archiveUsage(tenant.id) });
  }),
);

const archiveSchema = z.object({
  archive_enabled: z.coerce.boolean().optional(),
  // 0 is indefinitely, which is a real answer for an account keeping
  // recordings for a regulator -- and an expensive one, which is why the page
  // says what it costs.
  archive_retention_days: z.coerce.number().int().min(0).max(3650).optional(),
  archive_price_cents_per_gb: z.coerce.number().int().min(0).max(100000).optional(),
});

router.put(
  '/archive/settings',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const body = parse(archiveSchema, req.body ?? {});

    // The price is what the account is charged, so the account does not set
    // it. Switching the archive on is theirs; what it costs is their
    // provider's.
    if (body.archive_price_cents_per_gb !== undefined && req.scope.isCustomer) {
      throw new HttpError(403, 'Your provider sets the archive price');
    }
    requireCustomerAdmin(req);

    const sets = [];
    const params = [];
    for (const key of ['archive_enabled', 'archive_retention_days', 'archive_price_cents_per_gb']) {
      if (body[key] === undefined) continue;
      sets.push(`${key} = ?`);
      params.push(key === 'archive_enabled' ? (body[key] ? 1 : 0) : body[key]);
    }
    if (!sets.length) throw new HttpError(400, 'Nothing to change');

    // The settings row may not exist yet -- an account that has never opened
    // the recording page has none, and an UPDATE would silently change
    // nothing while reporting success.
    db.prepare('INSERT OR IGNORE INTO recording_settings (tenant_id) VALUES (?)').run(tenant.id);
    params.push(tenant.id);
    db.prepare(`UPDATE recording_settings SET ${sets.join(', ')} WHERE tenant_id = ?`).run(...params);

    audit(req, {
      action: 'recording.archive_settings',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: body,
    });
    res.json({ data: archiveUsage(tenant.id) });
  }),
);

/**
 * Back to the live store.
 *
 * Its own act rather than something that happens on play, because moving a
 * file back is work and a person pressing a button knows they asked for it.
 */
router.post(
  '/:id/restore',
  wrap(async (req, res) => {
    const rec = db.prepare('SELECT * FROM recordings WHERE id = ?').get(Number(req.params.id));
    if (!rec) throw new HttpError(404, 'Recording not found');
    req.scope.assertTenant(rec.tenant_id);
    requireCustomerAdmin(req);

    const restored = restoreOne(rec.id);
    audit(req, {
      action: 'recording.restored',
      entity: 'recording',
      entityId: rec.id,
      tenantId: rec.tenant_id,
      detail: { path: rec.path },
    });
    res.json({ data: shownRecording(req, restored) });
  }),
);
