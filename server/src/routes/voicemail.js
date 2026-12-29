import { Router } from 'express';
import { mediaViewer, withinTenancy } from '../middleware/auth.js';
import { decrypt } from '../lib/secrets.js';
import fs from 'node:fs';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { parseRange } from '../lib/media-token.js';
import { mediaExists, mediaBytes, streamMedia, removeMedia } from '../lib/media-vault.js';
import { requireCustomerAdmin } from './extensions.js';
import { settingsFor as recordingSettingsFor } from '../services/recording.js';
import { canonicalZone } from '../services/schedules.js';
import {
  boxFor, counts, holderOf, messageFilter, playbackDenial, playbackToken, verifyPlaybackToken,
  resolveFile, mimeFor, sweepExpired, syncBoxes,
  GREETINGS, greetingPath, greetingsFor, greetingKindsFor, saveGreeting, clearGreeting, expireTempGreetings,
  greetingToken, verifyGreetingToken, applyMailboxPin, mailboxUse, removeMailbox,
} from '../services/voicemail.js';
import { clearLocks, locksOn } from '../services/mailbox-lock.js';
import { asterisk } from '../services/asterisk.js';
import { AudioError, hasFfmpeg, secondsOf, toAsteriskWav } from '../services/audio.js';
import { assertTranscriptionConfigured, speechLanguageNote, transcriptionAvailable } from '../services/transcription.js';
import { withWords, withoutWords } from '../services/private-words.js';
import { smsAvailable } from '../services/sms-provider.js';
import { retranscribe, transcribeMessage } from '../services/voicemail-transcribe.js';
import { FOLDERS, copyToMailbox, moveToFolder, scanSpool } from '../services/voicemail-store.js';
import {
  attachmentName as downloadName, deliverMessage, forwardByEmail, redeliver, sweepDeliveries,
} from '../services/voicemail-delivery.js';

export const router = Router();

/**
 * Voicemail audio, mounted outside the session check for the same reason
 * recordings are: an <audio> element cannot send an Authorization header, so
 * this one path is authorised by a short-lived token bound to one message and
 * one user. Every other /api/voicemail path falls through to the secured
 * router below.
 */
export const audioRouter = Router();

/**
 * Voicemail.
 *
 * A message is somebody speaking to one person in confidence, believing only
 * that person will hear it -- more private than a recording, which at least
 * announces itself. So the default is narrow: the holder of the line hears
 * their own messages, an account administrator can reach any mailbox on the
 * account because somebody has to when a person leaves, and a reseller hears
 * nothing unless the account has granted provider playback.
 *
 * Every play and every download is audited, as with recordings, because
 * "who has listened to this" is the question that gets asked.
 */

// -------------------------------------------------------------- mailboxes ---

router.get(
  '/boxes',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const rows = db
      .prepare(
        `SELECT b.*, e.number AS extension_number, e.display_name, e.user_id, u.name AS user_name
           FROM voicemail_boxes b
           LEFT JOIN extensions e ON e.id = b.extension_id
           LEFT JOIN users u      ON u.id = e.user_id
          WHERE b.tenant_id = ?
          ORDER BY b.mailbox`,
      )
      .all(tenant.id);

    const mine = req.user.role === 'customer_user';
    res.json({
      data: rows
        .filter((b) => !mine || b.user_id === req.user.id)
        .map((b) => ({
          // The PIN opens the mailbox from any handset, so it is never listed.
          // /boxes/:id/pin returns it one at a time, to the people entitled.
          ...b,
          pin: undefined,
          has_pin: Boolean(b.pin),
          is_mine: b.user_id === req.user.id,
          // "Nobody holds this" -- either a general mailbox with no line at
          // all, or a line nobody owns, like a lobby or conference phone.
          // Both are the same thing to a caller and to the UI: there is no
          // person whose settings page it could live on, so it is managed
          // where it is listed.
          shared: b.user_id === null,
          general: b.extension_id === null,
          // Read from the spool rather than from the row: the file is what a
          // caller hears, and it can move without the database -- somebody
          // records a greeting from the handset, or a backup is restored.
          greetings: greetingsFor(b, greetingKindsFor(b)),
          // Too many wrong PINs from a telephone: which way in is shut, and
          // until when. Empty nearly always.
          locks: locksOn(b.tenant_id, b.mailbox),
          ...counts(b.id),
        })),
    });
  }),
);

const boxSchema = z.object({
  name: z.string().max(120).optional(),
  pin: z.string().regex(/^\d{4,10}$/, 'A voicemail PIN is 4-10 digits').optional(),
  email: z.string().email().or(z.literal('')).optional(),
  attach_audio: z.coerce.boolean().optional(),
  delete_after_email: z.coerce.boolean().optional(),
  say_caller_id: z.coerce.boolean().optional(),
  // A zone as the switch spells it, and stored that way -- see canonicalZone.
  // It is written at the start of a line of voicemail.conf, a file every
  // mailbox on the switch shares, and a person may set it on their own
  // mailbox: "Exec (x)" here used to stop that file being written for all of
  // them.
  timezone: z
    .string()
    .max(64)
    .refine((v) => canonicalZone(v) !== null, 'Not a time zone this server knows, such as America/Chicago')
    .transform((v) => canonicalZone(v))
    .optional(),
  max_messages: z.coerce.number().int().min(1).max(1000).optional(),
  max_seconds: z.coerce.number().int().min(10).max(1800).optional(),
  // 0 means keep them until the mailbox is full, which is what every mailbox
  // did before there was a choice.
  // -1 follows the account default, 0 is never, above that is days.
  retention_days: z.coerce.number().int().min(-1).max(3650).optional(),
  // Charged per message by the carrier, so it is off until somebody turns it
  // on rather than a default that quietly appears on a bill.
  transcribe: z.coerce.boolean().optional(),
  sms_notify: z.string().max(32).optional(),
});

/**
 * Mailbox settings. A person may change their own -- the PIN on their own
 * mailbox and where their messages are emailed are theirs to set -- and an
 * administrator may change any on the account.
 */
router.put(
  '/boxes/:id',
  wrap(async (req, res) => {
    const box = loadBox(req, { write: true });
    const body = parse(boxSchema, req.body);
    const before = { ...box, pin: box.pin ? '****' : '' };

    if (!actsAsAccount(req)) {
      const attempted = ACCOUNT_ONLY_FIELDS.filter(
        (f) => body[f] !== undefined && String(Number(body[f]) || body[f]) !== String(box[f]),
      );
      if (attempted.length) {
        throw new HttpError(
          403,
          'Where voicemail is sent is the account’s own setting — you can change the mailbox, not where its messages go',
        );
      }
    }

    // The PIN goes through applyMailboxPin and nowhere else. It is refused if
    // it is one of the guessable ones, stored encrypted, stamped so the spool
    // reconciliation knows how recent it is, written to secret.conf where
    // app_voicemail actually reads it, mirrored onto the extension so the two
    // cannot drift apart -- and then the module is told to re-read it, which
    // is the step that decides whether any of the others mattered.
    let pinWarning = null;
    if (body.pin !== undefined) ({ warning: pinWarning } = await applyMailboxPin(box, body.pin));

    const sets = [];
    const params = [];
    for (const [key, value] of Object.entries(body)) {
      if (key === 'pin') continue; // handled above
      sets.push(`${key} = ?`);
      params.push(typeof value === 'boolean' ? (value ? 1 : 0) : value);
    }
    if (!sets.length && body.pin === undefined) throw new HttpError(400, 'Nothing to change');
    if (sets.length) {
      params.push(box.id);
      db.prepare(
        `UPDATE voicemail_boxes SET ${sets.join(', ')}, updated_at=datetime('now') WHERE id = ?`,
      ).run(...params);
    }

    audit(req, {
      action: 'voicemail.box_updated',
      entity: 'voicemail_box',
      entityId: box.id,
      tenantId: box.tenant_id,
      detail: {
        mailbox: box.mailbox,
        // Never the PIN itself, only that it moved -- an audit log people
        // can read is not a place to put credentials.
        changed: Object.keys(body).map((k) => (k === 'pin' ? 'pin (changed)' : k)),
        email_was: before.email,
      },
    });
    res.json({ data: { ...boxFor(box.id), pin: undefined }, warning: pinWarning });
  }),
);

/**
 * What a mailbox is for, and what removing it would take with it.
 *
 * The confirmation on screen is built from this, and the delete below is
 * built on the same reading, so the dialog cannot promise one thing while
 * the delete does another.
 */
router.get(
  '/boxes/:id/removal',
  wrap(async (req, res) => {
    const box = loadBox(req);
    requireCustomerAdmin(req);
    const use = mailboxUse(box);
    res.json({
      data: {
        id: box.id,
        mailbox: box.mailbox,
        name: box.name,
        ...use,
        // Whether this caller may do it, and if not, why -- said before they
        // press the button rather than after.
        refusal: removalRefusal(req, use),
      },
    });
  }),
);

/**
 * Removes a mailbox, with everything in it.
 *
 * An administrator's act. Where the mailbox still holds messages it is also
 * the destruction of them, and that is the account's or the platform's to
 * do, as deleting a single message is: a reseller sets mailboxes up and
 * takes empty ones down, and does not destroy what a customer's callers
 * left.
 */
router.delete(
  '/boxes/:id',
  wrap(async (req, res) => {
    const box = loadBox(req, { write: true });
    requireCustomerAdmin(req);
    const refusal = removalRefusal(req, mailboxUse(box));
    if (refusal) throw new HttpError(refusal.status, refusal.message);

    const removed = removeMailbox(box);
    // Or the next mailbox to be given the number would start out locked.
    await clearLocks({ tenantId: box.tenant_id, mailbox: box.mailbox, driver: asterisk() });
    audit(req, {
      action: 'voicemail.box_deleted',
      entity: 'voicemail_box',
      entityId: box.id,
      tenantId: box.tenant_id,
      detail: {
        mailbox: box.mailbox,
        name: box.name,
        kind: removed.kind,
        line: removed.kind === 'line' ? removed.owner?.number ?? null : null,
        messages: removed.messages.total,
        unheard: removed.messages.unheard,
        greetings: removed.greetings,
        numbers_released: removed.numbers,
        still_pointing: removed.used_by,
      },
    });
    res.json({
      ok: true,
      data: {
        mailbox: box.mailbox,
        kind: removed.kind,
        messages: removed.messages.total,
        numbers_released: removed.numbers,
        still_pointing: removed.used_by,
        voicemail_turned_off: removed.kind === 'line' ? removed.owner?.number ?? null : null,
      },
    });
  }),
);

/**
 * Lets the telephone in again after too many wrong PINs, before the lock runs
 * out (services/mailbox-lock.js). An administrator's, and a reseller's: they
 * can give the mailbox a new PIN, which lifts the lock as well.
 */
router.post(
  '/boxes/:id/unlock',
  wrap(async (req, res) => {
    const box = loadBox(req, { write: true });
    requireCustomerAdmin(req);
    const lifted = await clearLocks({ tenantId: box.tenant_id, mailbox: box.mailbox, boxId: box.id, by: req, driver: asterisk() });
    res.json({ data: { mailbox: box.mailbox, lifted, locks: [] } });
  }),
);

/**
 * Reveals the PIN, one mailbox at a time and audited.
 *
 * It is a credential that opens the mailbox from any phone in the world, so
 * reading one is a deliberate act with a record, not a column in a list --
 * the same treatment as a device's SIP password.
 */
router.get(
  '/boxes/:id/pin',
  wrap(async (req, res) => {
    const box = loadBox(req, { write: true });
    // Setting a PIN is provisioning; reading one back is access to the
    // mailbox. For a person's mailbox that is the account's: a reseller can
    // reset it and cannot learn it, the same as any other password. A
    // mailbox that is not a person's -- a ring group's, a menu's, a
    // department box -- is programming, and its PIN is what lets whoever
    // builds the menu re-record it from a handset. So it follows the same
    // rule as recording the greeting: see mayVoice.
    if (!mayVoice(req, box)) {
      throw new HttpError(403, "Only the account can read a person's voicemail PIN — you can reset it instead");
    }
    audit(req, {
      action: 'voicemail.pin_read',
      entity: 'voicemail_box',
      entityId: box.id,
      tenantId: box.tenant_id,
      detail: { mailbox: box.mailbox, own: holderOf(box) === req.user.id },
    });
    res.json({ data: { mailbox: box.mailbox, pin: decrypt(box.pin) } });
  }),
);

// --------------------------------------------------------------- greetings ---

/**
 * What each greeting is, read from the spool rather than from the row.
 *
 * The file is the authority: it is what a caller actually hears, and it can
 * move without the database -- somebody records one from the handset, or a
 * spool is restored from a backup.
 */
router.get(
  '/boxes/:id/greetings',
  wrap(async (req, res) => {
    const box = loadBox(req);
    res.json({ data: greetingsFor(box, greetingKindsFor(box)), can_convert: hasFfmpeg() });
  }),
);

const greetingSchema = z.object({
  // The recording, base64, like an outbound fax. A greeting is seconds of
  // 8 kHz mono audio -- tens of kilobytes -- so one request is simpler than a
  // multipart endpoint, which would be a second authentication surface for
  // one button.
  audio: z.string().min(1),
  filename: z.string().max(200).optional(),
  // Only for the temporary greeting: when it should stop playing by itself.
  until: z.string().datetime().nullish(),
});

/**
 * Records a greeting.
 *
 * The holder of the mailbox, an account administrator, or the platform. A
 * reseller only on a mailbox that is not a person's -- see mayVoice:
 * re-recording what a caller hears when they ring Dana is speaking as Dana,
 * which is not support; recording the menu they built is.
 */
router.post(
  '/boxes/:id/greetings/:kind',
  wrap(async (req, res) => {
    const box = loadBox(req, { write: true });
    const kind = req.params.kind;
    if (!Object.hasOwn(GREETINGS, kind)) {
      throw new HttpError(404, 'A mailbox has two greetings: its normal one and a temporary one');
    }
    if (!mayVoice(req, box)) {
      throw new HttpError(
        403,
        "A person's greeting is what their callers hear, so only the account or the platform may set it",
      );
    }
    const body = parse(greetingSchema, req.body);

    const raw = Buffer.from(body.audio.replace(/^data:[^,]*,/, ''), 'base64');
    if (raw.length > 8 * 1024 * 1024) throw new HttpError(413, 'That recording is too long');

    let wav;
    try {
      // Converted here rather than stored as uploaded. Asterisk plays 16-bit
      // mono PCM at 8 kHz and nothing else; hand it a 44.1 kHz stereo file
      // and callers hear a chipmunk, or silence, with nothing on any screen
      // suggesting the greeting is the problem.
      wav = toAsteriskWav(raw, body.filename ?? '');
    } catch (err) {
      if (err instanceof AudioError) throw new HttpError(422, err.message);
      throw err;
    }

    const seconds = secondsOf(wav);
    if (seconds > 120) throw new HttpError(422, 'A greeting has to be under two minutes');

    const after = saveGreeting(box, kind, wav, {
      until: kind === 'temp' ? (body.until ?? null) : null,
    });
    audit(req, {
      action: 'voicemail.greeting_set',
      entity: 'voicemail_box',
      entityId: box.id,
      tenantId: box.tenant_id,
      detail: { mailbox: box.mailbox, greeting: kind, seconds: Math.round(seconds), until: body.until ?? null },
    });
    res.json({ data: { box: after, greetings: greetingsFor(after, greetingKindsFor(after)) } });
  }),
);

/** Puts the standard greeting back. */
router.delete(
  '/boxes/:id/greetings/:kind',
  wrap(async (req, res) => {
    const box = loadBox(req, { write: true });
    if (!Object.hasOwn(GREETINGS, req.params.kind)) throw new HttpError(404, 'No such greeting');
    if (!mayVoice(req, box)) {
      throw new HttpError(
        403,
        "A person's greeting is what their callers hear, so only the account or the platform may change it",
      );
    }
    const after = clearGreeting(box, req.params.kind);
    audit(req, {
      action: 'voicemail.greeting_cleared',
      entity: 'voicemail_box',
      entityId: box.id,
      tenantId: box.tenant_id,
      detail: { mailbox: box.mailbox, greeting: req.params.kind },
    });
    res.json({ data: { box: after, greetings: greetingsFor(after, greetingKindsFor(after)) } });
  }),
);

/**
 * The greeting itself, so somebody can hear what callers hear before deciding
 * it is right.
 *
 * A token like the message player uses, for the same reason: an <audio>
 * element cannot send an Authorization header.
 */
router.post(
  '/boxes/:id/greetings/:kind/playback-token',
  wrap(async (req, res) => {
    const box = loadBox(req);
    if (!Object.hasOwn(GREETINGS, req.params.kind)) throw new HttpError(404, 'No such greeting');
    const full = resolveFile(greetingPath(box, req.params.kind));
    if (!full || !mediaExists(full)) throw new HttpError(404, 'That greeting has not been recorded');
    res.json({ data: { token: greetingToken(box.id, req.params.kind, req.user) } });
  }),
);

// --------------------------------------------------------------- messages ---

/**
 * Bring this person's own inbox up to date before answering.
 *
 * ---------------------------------------------------------------------------
 * Why a read does a write
 *
 * app_voicemail writes a message to the spool and tells the database nothing.
 * The portal finds it with a directory walk on a timer -- a minute by default,
 * VOICEMAIL_SWEEP_SECONDS -- and until that pass runs, the message exists on
 * disk, plays fine from a handset, and is absent from every screen.
 *
 * A minute is a fine cadence for a background pass and a bad answer to
 * somebody standing there holding a phone. It is worse than a minute in
 * practice, because the app only asks when a tab is opened: the two waits
 * stack, and the reported experience was "wayyy too long -- I started to think
 * it wasn't working".
 *
 * So a request freshens what the request is about. The cost is a readdir of
 * one mailbox's three folders, no network and no money, paid by the person who
 * is waiting for the answer.
 *
 * Scoped to the caller's own mailboxes, never the account. An administrator
 * listing three hundred mailboxes must not stat every file in all of them to
 * render a page -- the timer already covers that case, and nobody is standing
 * over it.
 *
 * That scoping is the whole guard, and it is why there is no check on the
 * caller's role here. There was one, and it was wrong: it skipped anybody who
 * was not a `customer_user`, while assertCanUseApp admits any non-staff
 * account on the phone system -- so a customer_admin using the app got no
 * on-demand scan and the full sweep wait, which is exactly the complaint this
 * exists to answer. What bounds the work is the query below, which returns
 * only mailboxes on lines this person holds. Somebody who holds none gets an
 * empty list, and scanSpool returns without walking anything.
 *
 * Best effort by design: a spool that cannot be walked is not a reason to fail
 * a request for rows that are already in the database.
 * ---------------------------------------------------------------------------
 */
function freshenOwnInbox(req) {
  try {
    const boxIds = db
      .prepare(
        `SELECT b.id FROM voicemail_boxes b
           JOIN extensions e ON e.id = b.extension_id
          WHERE b.tenant_id = ? AND e.user_id = ?`,
      )
      .all(req.user.tenant_id, req.user.id)
      .map((b) => b.id);

    // onlyNew: this is a request path. See scanSpool -- a full pass re-hashes
    // every recording in the mailbox, which is a background cost, not one to
    // charge somebody who is waiting for a list.
    scanSpool(req.user.tenant_id, { boxIds, onlyNew: true });
  } catch (err) {
    console.warn('[voicemail] could not freshen inbox on demand:', err.message);
  }
}

router.get(
  '/',
  wrap(async (req, res) => {
    // Before the query, so a message left a moment ago is in the answer rather
    // than in the next one. See freshenOwnInbox.
    freshenOwnInbox(req);

    const { where, params } = listFilter(req);
    const limit = Math.min(Number(req.query.limit) || 50, 500);
    const offset = Number(req.query.offset) || 0;

    const rows = db
      .prepare(
        `SELECT m.*, b.mailbox, b.name AS box_name, b.extension_id,
                e.number AS extension_number, e.display_name, e.user_id,
                u.name AS user_name, t.name AS tenant_name
           FROM voicemail_messages m
           JOIN voicemail_boxes b ON b.id = m.box_id
           JOIN tenants t         ON t.id = m.tenant_id
           LEFT JOIN extensions e ON e.id = b.extension_id
           LEFT JOIN users u      ON u.id = e.user_id
          WHERE ${where}
          ORDER BY m.received_at DESC
          LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset);

    // The same joins as the query above, because the filter reaches into the
    // mailbox: a count over messages alone would fail the moment somebody
    // searched, which is exactly when the number matters.
    const total = db
      .prepare(
        `SELECT count(*) AS n
           FROM voicemail_messages m
           JOIN voicemail_boxes b ON b.id = m.box_id
           JOIN tenants t         ON t.id = m.tenant_id
           LEFT JOIN extensions e ON e.id = b.extension_id
           LEFT JOIN users u      ON u.id = e.user_id
          WHERE ${where}`,
      )
      .get(...params).n;

    const settingsCache = new Map();
    res.json({
      total,
      limit,
      offset,
      data: rows.map((m) => {
        if (!settingsCache.has(m.tenant_id)) {
          settingsCache.set(m.tenant_id, recordingSettingsFor(m.tenant_id));
        }
        const denial = playbackDenial(req, m, m, settingsCache.get(m.tenant_id));
        return {
          // Read by whoever may hear it, and nobody else.
          ...(mayRead(req, m, m, settingsCache.get(m.tenant_id)) ? withWords(m) : withoutWords(m)),
          unheard: m.listened_at === null,
          is_mine: m.user_id === req.user.id,
          playable: !denial,
          denial_reason: denial,
        };
      }),
    });
  }),
);

/** New-message counts -- what a badge and a message-waiting lamp both need. */
router.get(
  '/summary',
  wrap(async (req, res) => {
    // The badge is read from here, so it has to be as current as the list --
    // otherwise the app shows a dot for a message the list has not got, or
    // none for one it has.
    freshenOwnInbox(req);

    const { where, params } = listFilter(req);
    const row = db
      .prepare(
        `SELECT count(*) AS messages,
                coalesce(sum(CASE WHEN m.listened_at IS NULL AND m.status='stored' THEN 1 ELSE 0 END),0) AS unheard,
                coalesce(sum(CASE WHEN m.status='stored' THEN 1 ELSE 0 END),0) AS stored,
                coalesce(sum(CASE WHEN m.status='missing' THEN 1 ELSE 0 END),0) AS missing,
                coalesce(sum(m.duration),0) AS seconds
           FROM voicemail_messages m
           JOIN voicemail_boxes b ON b.id = m.box_id
          WHERE ${where}`,
      )
      .get(...params);
    // Whether this platform can transcribe at all. Offering the button on a
    // deployment with no provider is offering a 503 -- and the mailbox
    // setting is worse, because it would sit switched on doing nothing.
    res.json({
      data: { ...row, can_transcribe: transcriptionAvailable(), transcribe_note: speechLanguageNote(), can_sms: smsAvailable() },
    });
  }),
);

router.get(
  '/:id',
  wrap(async (req, res) => {
    const { message, box } = loadMessage(req);
    const settings = recordingSettingsFor(message.tenant_id);
    const denial = playbackDenial(req, box, message, settings);
    res.json({
      data: { ...(mayRead(req, box, message, settings) ? message : withoutWords(message)), unheard: message.listened_at === null, playable: !denial, denial_reason: denial },
    });
  }),
);

/**
 * Mints a token for one message and marks it heard.
 *
 * Marking it here rather than on the audio route is deliberate: a player
 * fetches a file in several ranged requests, and the lamp should go out once,
 * when a person chose to listen -- not three times because the browser
 * buffered.
 */
router.post(
  '/:id/playback-token',
  wrap(async (req, res) => {
    const { message, box } = loadMessage(req);
    const denial = playbackDenial(req, box, message, recordingSettingsFor(message.tenant_id));
    if (denial) throw new HttpError(403, denial);

    if (!message.listened_at) {
      db.prepare(
        `UPDATE voicemail_messages SET listened_at = datetime('now'), listened_by = ? WHERE id = ?`,
      ).run(req.user.id, message.id);
    }

    audit(req, {
      action: 'voicemail.played',
      entity: 'voicemail_message',
      entityId: message.id,
      tenantId: message.tenant_id,
      detail: {
        mailbox: box.mailbox,
        from: message.caller_id_num,
        received_at: message.received_at,
        // Somebody listening to their own messages is routine; anybody else
        // doing it is the thing worth being able to find later.
        listener_role: req.user.role,
        own_mailbox: holderOf(box) === req.user.id,
      },
    });

    res.json({ data: { token: playbackToken(message.id, req.user), expires_in: 120 } });
  }),
);

audioRouter.get(
  '/:id/audio',
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const claims = verifyPlaybackToken(req.query.token, id);
    if (!claims) throw new HttpError(401, 'Playback link is invalid or has expired');

    const message = db.prepare('SELECT * FROM voicemail_messages WHERE id = ?').get(id);
    if (!message) throw new HttpError(404, 'Message not found');
    const box = boxFor(message.box_id);

    // The token says who asked; the permission is re-checked against current
    // state, so revoking access takes effect inside the token's lifetime.
    const listener = mediaViewer(claims);
    if (!listener || listener.status !== 'active') throw new HttpError(401, 'Session is no longer valid');
    if (!withinTenancy(listener, message.tenant_id)) throw new HttpError(404, 'Message not found');
    const denial = playbackDenial({ user: listener }, box, message, recordingSettingsFor(message.tenant_id));
    if (denial) throw new HttpError(403, denial);

    const full = resolveFile(message.path);
    if (!full || !mediaExists(full)) {
      db.prepare(`UPDATE voicemail_messages SET status='missing', missing_at=datetime('now') WHERE id=?`).run(message.id);
      throw new HttpError(410, 'The audio for this message is no longer on disk');
    }

    // What the listener hears, not what is on disk: a sealed file carries a
    // header and a tag that are not audio, and a Content-Length from stat()
    // leaves the browser waiting for bytes that will never come.
    const size = mediaBytes(full);
    const range = parseRange(req.headers.range, size);
    res.setHeader('accept-ranges', 'bytes');
    res.setHeader('content-type', mimeFor(message.format));
    res.setHeader('cache-control', 'private, no-store');
    // Same route, same token, same permission check -- a download is a
    // playback somebody keeps, and giving it a route of its own would be a
    // second place for that check to be got wrong.
    if (req.query.download) {
      res.setHeader('content-disposition', `attachment; filename="${downloadName(message)}"`);
      audit(
        // This router is mounted outside the session check -- the token is
        // the credential -- so req.user is unset and audit() would record the
        // download as anonymous. `listener` is the person the token names and
        // whose access was just re-checked above, which is exactly who the
        // log wants. "Who has heard this" is the question that gets asked of
        // a voicemail, and an unattributed answer is no answer.
        { ...req, user: listener },
        {
          action: 'voicemail.downloaded',
          entity: 'voicemail_message',
          entityId: message.id,
          tenantId: message.tenant_id,
          detail: { mailbox: box?.mailbox, from: message.caller_id_num },
        },
      );
    }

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
 * A greeting, for the player.
 *
 * Its own path rather than a variant of `/:id/audio`. A mailbox id and a
 * message id are both bare numbers, so one route taking either would hand out
 * a greeting when asked for a message, or the reverse -- and the token is
 * what stops that being an access-control bug rather than only a confusing
 * one.
 */
audioRouter.get(
  '/boxes/:id/greetings/:kind/audio',
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const kind = req.params.kind;
    const claims = verifyGreetingToken(req.query.token, id, kind);
    if (!claims) throw new HttpError(401, 'Playback link is invalid or has expired');

    const box = boxFor(id);
    if (!box) throw new HttpError(404, 'Mailbox not found');

    // The token says who asked; the permission is re-checked against current
    // state, so revoking access takes effect inside the token's lifetime.
    const listener = mediaViewer(claims);
    if (!listener || listener.status !== 'active') throw new HttpError(401, 'Session is no longer valid');
    if (!withinTenancy(listener, box.tenant_id)) throw new HttpError(404, 'Mailbox not found');
    // A greeting is not a message: it is what the mailbox says to the world,
    // so hearing it is not the private act playing somebody's voicemail is.
    // The check is tenancy and holding, not playbackDenial.
    if (listener.role === 'customer_user' && holderOf(box) !== listener.id) {
      throw new HttpError(404, 'Mailbox not found');
    }

    const full = resolveFile(greetingPath(box, kind));
    if (!full || !mediaExists(full)) throw new HttpError(410, 'That greeting is no longer on disk');

    const size = mediaBytes(full);
    const range = parseRange(req.headers.range, size);
    res.setHeader('accept-ranges', 'bytes');
    res.setHeader('content-type', 'audio/wav');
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

/** Back to unheard, for a message somebody wants to deal with later. */
router.post(
  '/:id/unread',
  wrap(async (req, res) => {
    const { message, box } = loadMessage(req);
    const denial = playbackDenial(req, box, message, recordingSettingsFor(message.tenant_id));
    if (denial) throw new HttpError(403, denial);
    db.prepare('UPDATE voicemail_messages SET listened_at = NULL, listened_by = NULL WHERE id = ?').run(
      message.id,
    );
    res.json({ data: { ...message, listened_at: null, unheard: true } });
  }),
);

/**
 * Emails a message on again.
 *
 * The case this exists for is the one that always happens: mail was not
 * configured, or was configured wrongly, while a day of messages came in.
 * They are all sitting there marked not emailed, and after the fix somebody
 * needs a way to send them without re-recording anything.
 *
 * Sends immediately rather than waiting for the sweep, because whoever
 * pressed it is watching to see whether the fix worked.
 */
router.post(
  '/:id/redeliver',
  wrap(async (req, res) => {
    const { message, box } = loadMessage(req);
    // Same test as playing it: mailing somebody a recording is a stronger act
    // than listening to it, never a weaker one.
    const denial = playbackDenial(req, box, message, recordingSettingsFor(message.tenant_id));
    if (denial) throw new HttpError(403, denial);
    if (!actsAsAccount(req)) {
      throw new HttpError(403, 'Only the account can email its own voicemail on');
    }

    redeliver(message.id);
    const after = await deliverMessage(message.id);
    audit(req, {
      action: 'voicemail.redelivered',
      entity: 'voicemail_message',
      entityId: message.id,
      tenantId: message.tenant_id,
      detail: { to: after.delivered_to, result: after.delivery_status },
    });
    res.json({ data: after });
  }),
);

/**
 * Reads out one message, on demand.
 *
 * Separate from the mailbox's own `transcribe` setting on purpose. That
 * setting is "do this to everything, and bill me for it"; this is somebody
 * looking at one message they cannot listen to right now. Pressing it on a
 * mailbox that does not transcribe by default is a perfectly reasonable thing
 * to want, and refusing it because of a setting about *future* messages would
 * be answering a question nobody asked.
 *
 * Runs it immediately rather than queueing, because whoever pressed it is
 * looking at the screen.
 */
router.post(
  '/:id/transcribe',
  wrap(async (req, res) => {
    const { message, box } = loadMessage(req);
    // The same test as playing it. A transcript is the content of a private
    // message in a form that is easier to read, copy and forward than the
    // audio -- never a weaker permission than hearing it.
    const denial = playbackDenial(req, box, message, recordingSettingsFor(message.tenant_id));
    if (denial) throw new HttpError(403, denial);
    assertTranscriptionConfigured();

    retranscribe(message.id);
    const after = await transcribeMessage(message.id);
    audit(req, {
      action: 'voicemail.transcribed',
      entity: 'voicemail_message',
      entityId: message.id,
      tenantId: message.tenant_id,
      detail: { mailbox: box.mailbox, result: after.transcript_status, provider: after.transcript_provider },
    });
    res.json({ data: after });
  }),
);

/**
 * Save, restore, or flag a message urgent.
 *
 * These are folder moves, and the file moves with them. The spool is what the
 * handset reads, so saving a message in the portal that left the file in
 * INBOX would show it as saved here and still new on the phone -- the two
 * disagreeing in the direction nobody checks.
 */
router.post(
  '/:id/folder/:folder',
  wrap(async (req, res) => {
    const { message, box } = loadMessage(req);
    const denial = playbackDenial(req, box, message, recordingSettingsFor(message.tenant_id));
    if (denial) throw new HttpError(403, denial);
    if (!Object.hasOwn(FOLDERS, req.params.folder)) {
      throw new HttpError(404, 'A message can be in INBOX, Old or Urgent');
    }
    if (message.status !== 'stored') {
      throw new HttpError(422, 'The recording is no longer stored, so there is nothing to move');
    }

    const after = moveToFolder(message, req.params.folder);
    // Saving a message is having dealt with it, so the lamp goes out. Not the
    // other way round: putting one back in the inbox is somebody meaning to
    // come back to it, which is exactly what unheard means.
    if (req.params.folder === 'Old' && !after.listened_at) {
      db.prepare('UPDATE voicemail_messages SET listened_at = datetime(\'now\'), listened_by = ? WHERE id = ?')
        .run(req.user.id, after.id);
    }
    res.json({ data: withWords(db.prepare('SELECT * FROM voicemail_messages WHERE id = ?').get(after.id)) });
  }),
);

const forwardSchema = z
  .object({
    box_id: z.coerce.number().optional(),
    email: z.string().email().optional(),
  })
  .refine((v) => v.box_id || v.email, 'Say where to forward it');

/**
 * Passes a message on: to a colleague's mailbox, or out to an address.
 *
 * A copy either way. Forwarding a voicemail must not take it out of your own
 * inbox -- that is a move, it is not what anybody means by forward, and it is
 * only noticed when they go looking for the message again.
 *
 * Both halves are audited by name. A voicemail is somebody speaking in
 * confidence to one person, and passing it to a second is a disclosure --
 * more so to an address outside the system, which nothing here can recall.
 */
router.post(
  '/:id/forward',
  wrap(async (req, res) => {
    const { message, box } = loadMessage(req);
    const denial = playbackDenial(req, box, message, recordingSettingsFor(message.tenant_id));
    if (denial) throw new HttpError(403, denial);
    if (!actsAsAccount(req)) {
      throw new HttpError(403, 'Only the account can pass its own voicemail on');
    }
    if (message.status !== 'stored') {
      throw new HttpError(422, 'The recording is no longer stored, so there is nothing to forward');
    }
    const body = parse(forwardSchema, req.body);

    const out = {};
    if (body.box_id) {
      const target = boxFor(body.box_id);
      // Scoped, and checked here rather than trusted from the body: a mailbox
      // id from another account would otherwise put a customer's private
      // message into a stranger's inbox.
      if (!target || target.tenant_id !== message.tenant_id) {
        throw new HttpError(404, 'No such mailbox on this account');
      }
      if (target.id === box.id) throw new HttpError(422, 'That message is already in this mailbox');
      const copy = copyToMailbox(message, target, { forwardedBy: req.user.name || req.user.email });
      out.mailbox = target.mailbox;
      out.message_id = copy?.id ?? null;
      audit(req, {
        action: 'voicemail.forwarded',
        entity: 'voicemail_message',
        entityId: message.id,
        tenantId: message.tenant_id,
        detail: { from: box.mailbox, to: target.mailbox, caller: message.caller_id_num },
      });
    }

    if (body.email) {
      const sent = await forwardByEmail(message.id, box, body.email, req.user);
      out.email = body.email;
      out.delivered = sent.ok;
      out.error = sent.error;
      audit(req, {
        action: 'voicemail.emailed',
        entity: 'voicemail_message',
        entityId: message.id,
        tenantId: message.tenant_id,
        // The address is the point of the record: this is a recording leaving
        // the system to somewhere nothing here controls.
        detail: { mailbox: box.mailbox, to: body.email, delivered: sent.ok },
      });
    }

    res.json({ data: out });
  }),
);

router.delete(
  '/:id',
  wrap(async (req, res) => {
    const { message, box } = loadMessage(req);
    // Deleting is the mailbox holder's own decision, an administrator's, and
    // the platform's. A reseller does not delete a customer's messages even
    // where the account has let them listen: hearing and destroying are
    // different permissions.
    if (!actsAsAccount(req)) {
      throw new HttpError(403, 'Only the account can delete its own voicemail');
    }
    const denial = playbackDenial(req, box, message, recordingSettingsFor(message.tenant_id));
    if (denial && message.status === 'stored') throw new HttpError(403, denial);

    const full = resolveFile(message.path);
    if (full && mediaExists(full)) {
      // Whichever form it is in. Deleting the plaintext name of a sealed file
      // removes nothing, and the message stays on disk after the portal has
      // told somebody it is gone.
      removeMedia(full);
      // app_voicemail keeps the caller details beside the audio; leaving it
      // behind would have the switch re-index a message that is gone.
      fs.rmSync(full.replace(/\.wav$/i, '.txt'), { force: true });
    }
    db.prepare(
      `UPDATE voicemail_messages SET status='deleted', deleted_at=datetime('now'), deleted_by=?, bytes=0
        WHERE id=?`,
    ).run(req.user.email, message.id);

    audit(req, {
      action: 'voicemail.deleted',
      entity: 'voicemail_message',
      entityId: message.id,
      tenantId: message.tenant_id,
      detail: { mailbox: box.mailbox, from: message.caller_id_num, received_at: message.received_at },
    });
    res.json({ ok: true });
  }),
);

// ------------------------------------------------------------ maintenance ---

/**
 * Re-reads the spool and applies retention. Admin-only and scoped to one
 * account -- for after a switch has been writing messages the portal has not
 * seen, or when somebody wants retention to have happened now.
 */
router.post(
  '/sync',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const boxes = syncBoxes(tenant.id);
    const spool = scanSpool(tenant.id);
    const swept = sweepExpired();
    // Anything the scan just found and has somebody to tell. Waiting for the
    // timer would make pressing this look like it had done half a job -- the
    // message appears in the list and the email arrives a minute later, which
    // is exactly long enough for somebody to conclude email is broken.
    const mail = await sweepDeliveries();
    audit(req, {
      action: 'voicemail.sync',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: { ...boxes, ...spool, ...swept, emailed: mail.sent },
    });
    res.json({ data: { ...boxes, ...spool, ...swept, mail } });
  }),
);

// ------------------------------------------------------------------ utils ---

function listFilter(req) {
  const { sql, params } = messageFilter(req);
  const where = [sql];
  const values = [...params];

  if (req.query.tenantId) {
    req.scope.assertTenant(req.query.tenantId);
    where.push('m.tenant_id = ?');
    values.push(Number(req.query.tenantId));
  }
  // Only what was left for the person asking, for the list beside their phone.
  // An administrator's list is the whole account's without it.
  if (req.query.mine === 'true') {
    where.push('m.box_id IN (SELECT b2.id FROM voicemail_boxes b2 JOIN extensions e2 ON e2.id = b2.extension_id WHERE b2.tenant_id = ? AND e2.user_id = ?)');
    values.push(req.user.is_staff ? 0 : req.user.tenant_id, req.user.id);
  }
  if (req.query.boxId) (where.push('m.box_id = ?'), values.push(Number(req.query.boxId)));
  if (req.query.mailbox) (where.push('b.mailbox = ?'), values.push(String(req.query.mailbox)));
  if (req.query.unheard === 'true') where.push('m.listened_at IS NULL');
  if (req.query.status) (where.push('m.status = ?'), values.push(req.query.status));
  else where.push(`m.status <> 'deleted'`);
  if (req.query.from) (where.push('m.received_at >= ?'), values.push(req.query.from));
  if (req.query.to) (where.push('m.received_at <= ?'), values.push(`${req.query.to}T23:59:59Z`));
  if (req.query.q) {
    where.push('(m.caller_id_num LIKE ? OR m.caller_id_name LIKE ? OR b.mailbox LIKE ?)');
    values.push(`%${req.query.q}%`, `%${req.query.q}%`, `%${req.query.q}%`);
  }
  return { where: where.join(' AND '), params: values };
}


/**
 * Whether the caller may read a message's words: whoever may hear it, for as
 * long as it is not deleted. One whose recording has gone from the switch
 * keeps its words a week longer (services/private-words.js), and they are
 * then all there is of it.
 */
const mayRead = (req, box, message, settings) =>
  message.status !== 'deleted' && !playbackDenial(req, box, { ...message, status: 'stored' }, settings);

/**
 * A mailbox the caller may act on. 404 rather than 403 across a boundary, as
 * everywhere else -- and a plain user asking about a colleague's mailbox gets
 * the same 404, because the id is not theirs to probe.
 */
/**
 * Whether the caller acts with the account's own authority.
 *
 * The account itself, or the platform. The lines below that used to read
 * "only the account may" -- record a greeting, read a PIN, redirect where
 * messages go, delete or pass a message on -- kept a provider from speaking
 * or acting as a customer, and that stays true of a reseller. The platform
 * operator is a different case: it runs the whole thing, and a platform
 * admin refused on a customer's IVR greeting ("only the account may set
 * it") is the operator locked out of their own switch. The rule is that
 * the platform admin can do anything for any customer or reseller.
 */
//
// Nor somebody in Support, who has the platform's standing to run the account
// and not to speak for a person on it.
const actsAsAccount = (req) => req.scope.isCustomer || (req.scope.isSuper && !req.user.platform_role);

/**
 * Why this caller may not remove this mailbox, or null if they may.
 *
 * Two reasons, kept apart because they have different answers: the mailbox
 * is a ring group's or a menu's and goes when that does, or it still holds
 * messages and the caller is a provider, who does not destroy a customer's
 * messages.
 */
function removalRefusal(req, use) {
  if (!use.removable) {
    const what = use.kind === 'ring_group' ? 'ring group' : 'menu';
    return {
      status: 409,
      message:
        `This mailbox belongs to the ${what} ${use.owner?.name || use.owner?.number}: it holds the ${what}’s `
        + `greetings and any messages left for it. Delete the ${what} and it can be removed.`,
    };
  }
  if (use.messages.total > 0 && !actsAsAccount(req)) {
    return {
      status: 403,
      message:
        `This mailbox holds ${use.messages.total} message${use.messages.total === 1 ? '' : 's'}. `
        + 'Only the account can delete its own voicemail — ask them to clear or remove it.',
    };
  }
  return null;
}

/**
 * Whether the caller may put words in a mailbox's mouth.
 *
 * A person's own greeting is theirs, or the account's, or the platform's.
 * A mailbox that is not a person's -- a ring group's, a menu's, a
 * department box -- is programming: what callers hear from a menu is the
 * menu, and whoever builds the menu records it. So a reseller building a
 * customer's IVR can record its greeting, and still cannot re-record what
 * Dana's callers hear when she does not pick up.
 */
const mayVoice = (req, box) => actsAsAccount(req) || box.extension_id == null;

function loadBox(req, { write } = {}) {
  const box = boxFor(req.params.id);
  const missing = new HttpError(404, 'Mailbox not found');
  if (!box) throw missing;
  req.scope.assertTenant(box.tenant_id);

  if (req.user.role === 'customer_user' && holderOf(box) !== req.user.id) throw missing;
  return box;
}

/**
 * Two settings route messages *out* of the system, and they stay the
 * account's own decision however much of the switch the provider runs.
 *
 * The line is between provisioning a mailbox and reading it. A reseller sets
 * the PIN, the name and the message length as part of setting somebody up --
 * ordinary support, and they configure the rest of the PBX anyway. Pointing
 * the mailbox at a different inbox, or having it delete the only copy once
 * sent, is not provisioning: it is a quiet redirect of somebody's private
 * messages, and it is the account's to make.
 */
const ACCOUNT_ONLY_FIELDS = ['email', 'delete_after_email'];

function loadMessage(req) {
  const message = withWords(db.prepare('SELECT * FROM voicemail_messages WHERE id = ?').get(Number(req.params.id)));
  const missing = new HttpError(404, 'Message not found');
  if (!message) throw missing;
  req.scope.assertTenant(message.tenant_id);
  const box = boxFor(message.box_id);
  if (!box) throw missing;
  if (req.user.role === 'customer_user' && holderOf(box) !== req.user.id) throw missing;
  return { message, box };
}
