import fs from 'node:fs';
import path from 'node:path';
import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { mailer, nextDeliveryState, sqlTime } from './mailer.js';
import { asInstant, resolveFile, mimeFor } from './voicemail.js';
import { carriesPhi } from '../lib/phi.js';
import { mediaExists, mediaBytes, readMedia, removeMedia } from '../lib/media-vault.js';

/**
 * Emailing a voicemail on to the person it was left for.
 *
 * app_voicemail can do this itself and deliberately is not asked to. Its
 * notification is fire-and-forget: it hands the message to a local MTA and
 * forgets it, so "did they get told" has no answer anywhere -- not on a
 * screen, not in the database, not after the fact. On a hosted platform that
 * is the wrong trade. The portal already has a mail transport with retries, a
 * backoff shared with every other thing it sends, and a delivery status a
 * person can look at; using it means a voicemail that did not reach somebody
 * is a thing you can see and re-send rather than a thing you find out about
 * from the customer.
 *
 * Which is why voicemail.conf leaves the email field empty. Both halves
 * sending is how a customer gets two emails per message, one of which nothing
 * here can account for.
 *
 * Delivery is a separate axis from `status`, the same split fax uses: a
 * message can be recorded perfectly and never reach the person waiting for
 * it, and those are different failures with different fixes.
 */

const maxAttachBytes = () => Number(process.env.MAIL_MAX_ATTACHMENT_MB || 10) * 1024 * 1024;

/**
 * How long the email waits for a transcript before going without one.
 *
 * Long enough that a provider taking its time still gets the text into the
 * message, short enough that one which is down does not sit on somebody's
 * voicemail for an afternoon. Ten minutes is well past any real transcription
 * of a two-minute recording.
 */
const transcriptHoldMinutes = () => Math.max(0, Number(process.env.VOICEMAIL_TRANSCRIPT_HOLD_MINUTES || 10));

/** Whether the audio goes with the email at all. Per mailbox, and off is a real answer. */
const attachAllowed = (msg) => Boolean(msg.attach_audio);

export function settleDelivery(id, { status, error = '', attempts, nextAttemptAt = null } = {}) {
  db.prepare(
    `UPDATE voicemail_messages
        SET delivery_status = ?,
            delivery_error = ?,
            delivery_attempts = COALESCE(?, delivery_attempts),
            delivery_next_attempt_at = ?,
            delivered_at = CASE WHEN ? IN ('sent','filed') THEN datetime('now') ELSE delivered_at END
      WHERE id = ?`,
  ).run(status, error, attempts ?? null, nextAttemptAt, status, Number(id));
  return messageFor(id);
}

const messageFor = (id) =>
  db
    .prepare(
      `SELECT m.*, b.name AS box_name, b.mailbox, b.attach_audio, b.delete_after_email,
              b.timezone AS box_timezone, t.name AS tenant_name
         FROM voicemail_messages m
         JOIN voicemail_boxes b ON b.id = m.box_id
         JOIN tenants t ON t.id = m.tenant_id
        WHERE m.id = ?`,
    )
    .get(Number(id));

/** `0:27`, or `1:04:09` for the one somebody read a contract into. */
export function duration(seconds) {
  const n = Math.max(0, Math.round(Number(seconds) || 0));
  const parts = [Math.floor(n / 3600), Math.floor((n % 3600) / 60), n % 60];
  return (parts[0] ? parts : parts.slice(1))
    .map((v, i) => (i === 0 ? String(v) : String(v).padStart(2, '0')))
    .join(':');
}

/**
 * When the message arrived, in the mailbox holder's own timezone.
 *
 * Stored times are UTC without a marker -- SQLite's `datetime('now')` -- so
 * they have to be told they are UTC before they are converted. Reading one as
 * local time is how a message left at 9am is reported as arriving at 1pm, and
 * the person then cannot find it in a list sorted by time.
 */
export function receivedIn(receivedAt, timezone) {
  const at = asInstant(receivedAt);
  if (Number.isNaN(at.valueOf())) return String(receivedAt ?? '').trim();
  try {
    // Spelled out as components rather than dateStyle/timeStyle, which cannot
    // be combined with timeZoneName -- Intl throws "Invalid option : option"
    // for the pair. It throws for *every* message, so the whole thing lands
    // in the catch below and every voicemail email reports UTC while the
    // mailbox's timezone setting appears to be doing something.
    return at.toLocaleString('en-US', {
      timeZone: timezone || 'America/New_York',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    });
  } catch {
    // An unknown zone is a setting somebody typed, not a reason to fail the
    // delivery. UTC, said plainly, beats no email.
    return `${at.toUTCString()}`;
  }
}

/** How the caller is named on the subject line, when they can be named at all. */
export function callerLabel(msg) {
  const num = String(msg.caller_id_num || '').trim();
  const name = String(msg.caller_id_name || '').trim();
  if (name && num) return `${name} (${num})`;
  return name || num || 'an unknown caller';
}

/**
 * What the person receiving it sees.
 *
 * Plain text on purpose: the payload is the recording, and the rest is the
 * handful of facts somebody scanning an inbox needs to decide whether to play
 * it -- who rang, how long they spoke, and when.
 *
 * No link to the audio, ever. A media token in an email outlives the email,
 * and this one sits in an inbox indefinitely; the link goes to the page,
 * which asks who you are.
 */
export function composeVoicemailEmail(msg, { attachable, attachment, bytes, reason, phi }) {
  // For an account carrying protected health information, an email is a
  // channel this platform does not control the far end of -- it lands wherever
  // the address points, often a personal inbox, and sits there. So it carries
  // no content at all: not the recording, not the transcript, and not who
  // rang, because the fact that this particular person telephoned a medical
  // practice is itself the disclosure.
  //
  // What is left is the one thing that is nobody's health information: which
  // of your own mailboxes has something waiting.
  if (phi) {
    const lines = [
      `There is a new voicemail for ${msg.box_name || msg.mailbox}.`,
      '',
      'This account is set to carry protected health information, so nothing about the caller or',
      'the message is sent by email. Sign in to hear it.',
    ];
    if (process.env.PUBLIC_BASE_URL) {
      lines.push('', `${process.env.PUBLIC_BASE_URL.replace(/\/$/, '')}/voicemail`);
    }
    return {
      to: msg.delivered_to,
      subject: `New voicemail for ${msg.box_name || msg.mailbox}`,
      text: `${lines.join('\n')}\n`,
      attachments: [],
    };
  }

  const who = callerLabel(msg);
  const lines = [
    `A voicemail was left for ${msg.box_name || msg.mailbox}.`,
    '',
    `From:     ${who}`,
    `Length:   ${duration(msg.duration)}`,
    `Received: ${receivedIn(msg.received_at, msg.box_timezone)}`,
  ];
  if (msg.called_number) lines.splice(4, 0, `Called:   ${msg.called_number}`);

  if (msg.transcript) {
    lines.push('', 'What they said, as best a machine could make out:', '', msg.transcript);
  }

  if (!attachable) {
    lines.push('', reason, 'The message is in the portal, and on your phone.');
  }
  if (process.env.PUBLIC_BASE_URL) {
    lines.push('', `Voicemail: ${process.env.PUBLIC_BASE_URL.replace(/\/$/, '')}/voicemail`);
  }

  return {
    to: msg.delivered_to,
    subject: `Voicemail from ${who} — ${duration(msg.duration)}`,
    text: `${lines.join('\n')}\n`,
    attachments: attachable ? [attachment] : [],
  };
}

/** A name that means something in a downloads folder six weeks later. */
export function attachmentName(msg) {
  const stamp = String(msg.received_at ?? '').replace(/\D/g, '').slice(0, 12) || 'message';
  const who = String(msg.caller_id_num || 'unknown').replace(/[^\d+]/g, '') || 'unknown';
  return `voicemail-${who}-${stamp}${path.extname(msg.path) || '.wav'}`;
}

/**
 * Tries once to email one message, and writes down what happened.
 *
 * Every outcome is recorded, including "we did not try" -- the whole point of
 * the delivery column is that nobody should have to guess whether the person
 * the message was left for was told about it.
 */
export async function deliverMessage(id) {
  const msg = messageFor(id);
  if (!msg) throw new HttpError(404, 'Message not found');
  if (!msg.delivered_to) return msg;
  if (msg.status === 'deleted') {
    return settleDelivery(msg.id, {
      status: 'failed',
      error: 'The message was deleted before it could be emailed.',
    });
  }

  const driver = mailer();
  if (!driver.configured) {
    // Not a failure of this message -- there is nothing to fail with. A
    // separate state so redeliver() can pick it up the moment mail is set up.
    return settleDelivery(msg.id, {
      status: 'skipped',
      error: 'No mail transport is configured, so nobody was emailed. The message is in the portal.',
    });
  }

  const attempts = msg.delivery_attempts + 1;
  const full = resolveFile(msg.path);
  const exists = Boolean(full) && mediaExists(full);
  const bytes = exists ? mediaBytes(full) : 0;

  // Three separate reasons the audio might not go, and the person reading the
  // email is owed the actual one. "Not attached" with no explanation reads as
  // a broken system every time.
  const phi = carriesPhi(msg.tenant_id);

  let reason = '';
  let attachable = attachAllowed(msg) && !phi;
  if (phi) {
    reason =
      'This account carries protected health information, so the recording and the transcript are ' +
      'not emailed. The message is in the portal.';
  } else if (!attachable) {
    reason = 'This mailbox is set not to send the recording by email.';
  } else if (!exists) {
    attachable = false;
    reason = 'The recording could not be read from the switch, so it is not attached.';
  } else if (bytes > maxAttachBytes()) {
    // Mail servers refuse large attachments outright, and a bounce is a worse
    // outcome than a notification -- the message is in the portal either way.
    attachable = false;
    reason = `The recording is ${(bytes / 1024 / 1024).toFixed(1)} MB, too large to attach.`;
  }

  // The bytes rather than the path. nodemailer opens a path itself, which
  // reads whatever is at that name -- for a sealed file, the ciphertext, and
  // the recipient gets an attachment their player cannot open with nothing
  // anywhere saying why.
  const attachment = attachable
    ? { content: readMedia(full), filename: attachmentName(msg), contentType: mimeFor(msg.format) }
    : null;

  try {
    await driver.send(composeVoicemailEmail(msg, { attachable, attachment, bytes, reason, phi }));
    const after = settleDelivery(msg.id, {
      ...nextDeliveryState({ attempts, driver: driver.name }),
      error: reason,
    });
    afterDelivery(after);
    return after;
  } catch (err) {
    return settleDelivery(msg.id, nextDeliveryState({ attempts, error: err, driver: driver.name }));
  }
}

/**
 * The mailbox copy, once the email is away.
 *
 * `delete_after_email` is the customer's choice to keep the recording in one
 * place rather than two, and the portal has to be the one that acts on it.
 * app_voicemail's own `delete=yes` fires when *it* sends the notification, and
 * it is not sending one -- so leaving the decision there would either do
 * nothing or, worse, delete the message before the portal had ever seen it.
 *
 * Only after a real send. `filed` means the file mail driver wrote to disk and
 * nothing carried it anywhere, and destroying the only copy of somebody's
 * voicemail on the strength of that would be indefensible.
 */
function afterDelivery(msg) {
  if (!msg || msg.delivery_status !== 'sent' || !msg.delete_after_email) return;
  const full = resolveFile(msg.path);
  try {
    if (full) removeMedia(full);
    // The .txt beside it, or the next spool walk re-indexes a message whose
    // audio has gone and reports it as missing rather than as filed.
    const info = full?.replace(/\.[^.]+$/, '.txt');
    if (info && fs.existsSync(info)) fs.unlinkSync(info);
    db.prepare(
      `UPDATE voicemail_messages
          SET status='deleted', deleted_at=datetime('now'), deleted_by='emailed', bytes=0
        WHERE id=?`,
    ).run(msg.id);
  } catch (err) {
    // The email went, which is the part somebody is waiting on. A mailbox
    // copy that outlives its setting is a tidying problem, not a failure.
    console.error(`[voicemail] emailed ${msg.path} but could not remove it: ${err.message}`);
  }
}

/**
 * Emails one message to an address that is not the mailbox's own.
 *
 * Deliberately separate from deliverMessage(). That one owns the mailbox's
 * delivery status and its retries, and a person forwarding a recording to
 * their accountant must not reset any of it -- the notification the mailbox
 * holder got is a different fact from this send, and folding them together
 * would make one look like the other on screen.
 *
 * So: one attempt, no retry, no state written. Whoever pressed the button is
 * watching, and can press it again.
 */
export async function forwardByEmail(messageId, box, to, sender) {
  const msg = messageFor(messageId);
  if (!msg) throw new HttpError(404, 'Message not found');

  // Forwarding is the same disclosure as the automatic email, chosen by hand.
  // Somebody sending a patient's message on to a colleague's inbox is the
  // ordinary, well-meant version of the thing this account is marked to
  // prevent, so it is refused here rather than left to a policy nobody reads.
  if (carriesPhi(msg.tenant_id)) {
    return {
      ok: false,
      error:
        'This account carries protected health information, so a voicemail cannot be emailed on. ' +
        'Whoever needs to hear it can be given access to the mailbox in the portal.',
    };
  }


  const driver = mailer();
  if (!driver.configured) {
    return { ok: false, error: 'No mail transport is configured, so nothing could be sent.' };
  }

  const full = resolveFile(msg.path);
  if (!full || !mediaExists(full)) {
    return { ok: false, error: 'The recording could not be read from the switch.' };
  }
  const bytes = mediaBytes(full);
  if (bytes > maxAttachBytes()) {
    return {
      ok: false,
      error: `The recording is ${(bytes / 1024 / 1024).toFixed(1)} MB, too large to email.`,
    };
  }

  const who = callerLabel(msg);
  const by = sender?.name || sender?.email || 'somebody';
  const lines = [
    `${by} has forwarded you a voicemail.`,
    '',
    `From:     ${who}`,
    `Length:   ${duration(msg.duration)}`,
    `Received: ${receivedIn(msg.received_at, msg.box_timezone)}`,
    `Mailbox:  ${box?.name || box?.mailbox || msg.mailbox}`,
  ];
  if (msg.transcript) {
    lines.push('', 'What they said, as best a machine could make out:', '', msg.transcript);
  }

  try {
    await driver.send({
      to,
      subject: `Fwd: voicemail from ${who} — ${duration(msg.duration)}`,
      text: `${lines.join('\n')}\n`,
      attachments: [{ content: readMedia(full), filename: attachmentName(msg), contentType: mimeFor(msg.format) }],
    });
    return { ok: true, error: '' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * Puts a message back in the delivery queue.
 *
 * The case this exists for: mail was not configured, or was configured
 * wrongly, while a day of messages came in; somebody fixes it and every one
 * that was skipped should now go. Resetting the attempt count is the point --
 * those failures were about the transport, not about this message.
 */
export function redeliver(id) {
  const msg = messageFor(id);
  if (!msg) throw new HttpError(404, 'Message not found');
  if (!msg.delivered_to) {
    throw new HttpError(422, 'This mailbox has no email address, so there is nowhere to send it');
  }
  if (msg.status !== 'stored') {
    throw new HttpError(422, 'The recording is no longer stored, so there is nothing to send');
  }
  return settleDelivery(msg.id, { status: 'pending', error: '', attempts: 0, nextAttemptAt: null });
}

/**
 * Sends everything that is due.
 *
 * Due means pending with no scheduled retry, or a retry whose time has come.
 * Bounded per pass so a backlog does not become a hundred SMTP connections in
 * one tick of the timer.
 */
export async function sweepDeliveries({ limit = 25 } = {}) {
  const due = db
    .prepare(
      `SELECT id FROM voicemail_messages
        WHERE delivery_status = 'pending' AND status = 'stored'
          AND (delivery_next_attempt_at IS NULL OR delivery_next_attempt_at <= ?)
          -- A transcript still being worked on holds the email, because the
          -- transcript is most of what makes the email worth reading -- an
          -- email now and the text five minutes later in the portal is two
          -- notifications and one of them is worse than nothing.
          --
          -- Bounded, though. A transcription provider that is down must not
          -- hold somebody's voicemail indefinitely, so past the hold window
          -- the message goes out with whatever it has.
          --
          -- Compared through julianday() rather than as strings. received_at
          -- is written in two shapes: SQLite's datetime('now') default gives
          -- 2026-08-19 04:30:00, and everything that ingests a message passes
          -- an ISO 2026-08-19T04:30:00.000Z. A string comparison between the
          -- two is decided by 'T' sorting after a space, so the hold would
          -- never expire and a transcription outage would sit on the
          -- account's voicemail indefinitely.
          AND (transcript_status != 'pending' OR julianday(received_at) <= julianday(?))
        ORDER BY received_at LIMIT ?`,
    )
    .all(sqlTime(), sqlTime(Date.now() - transcriptHoldMinutes() * 60_000), limit);

  const out = { due: due.length, sent: 0, failed: 0, retrying: 0, skipped: 0 };
  for (const row of due) {
    try {
      const after = await deliverMessage(row.id);
      if (after.delivery_status === 'sent' || after.delivery_status === 'filed') out.sent++;
      else if (after.delivery_status === 'failed') out.failed++;
      else if (after.delivery_status === 'skipped') out.skipped++;
      else out.retrying++;
    } catch (err) {
      // One message that throws unexpectedly must not stop the rest.
      console.error(`[voicemail] could not email message ${row.id}: ${err.message}`);
    }
  }
  return out;
}
