import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { smsProvider } from './sms-provider.js';
import { sendSms } from './sms.js';
import { callerLabel, duration, receivedIn } from './voicemail-delivery.js';
import { minutesSince } from './voicemail.js';
import { withWords } from './private-words.js';
import { carriesPhi, PHI_REFUSALS } from '../lib/phi.js';

/**
 * Texting somebody that a voicemail is waiting.
 *
 * `sms_notify` has been a column on voicemail_boxes since the schema was
 * written, collected on the Profile page, saved, and read by nothing -- a
 * customer typed their mobile number in and was never texted. The same dead
 * column `transcribe` was.
 *
 * Deliberately not a copy of the email path. A text is a different thing: it
 * costs money per message, it is a hundred and sixty characters, and it cannot
 * carry the recording. So it says who rang, how long they spoke, and the first
 * line of the transcript if there is one -- the facts somebody in a meeting
 * needs to decide whether to step out. The audio is in the email and the
 * portal, which is where it belongs.
 *
 * One attempt and a bounded retry, because unlike an email a text that arrives
 * an hour late is worse than one that never arrives: the person has already
 * dealt with it or already missed the moment, and the message is now noise
 * that they paid for.
 */

const MAX_ATTEMPTS = () => Math.max(1, Number(process.env.VOICEMAIL_SMS_ATTEMPTS || 2));

/** Past this a notification is stale enough that sending it is worse than not. */
const staleAfterMinutes = () => Math.max(1, Number(process.env.VOICEMAIL_SMS_STALE_MINUTES || 60));

const messageFor = (id) =>
  withWords(
    db
      .prepare(
        `SELECT m.*, b.sms_notify, b.mailbox, b.name AS box_name, b.timezone AS box_timezone
           FROM voicemail_messages m
           JOIN voicemail_boxes b ON b.id = m.box_id
          WHERE m.id = ?`,
      )
      .get(Number(id)),
  );

export function settleSms(id, { status, error = '', attempts, to = null }) {
  db.prepare(
    `UPDATE voicemail_messages
        SET sms_status = ?, sms_error = ?,
            sms_attempts = COALESCE(?, sms_attempts),
            sms_to = COALESCE(?, sms_to)
      WHERE id = ?`,
  ).run(status, error, attempts ?? null, to, Number(id));
  return messageFor(id);
}

/**
 * What the text says.
 *
 * Kept to one segment where it can be. A long code splits at 160 characters
 * and the customer is billed per segment, so a transcript pasted in whole
 * turns one notification into six -- which is both a bill and, on most
 * handsets, six separate buzzes.
 */
export function composeSms(msg) {
  const parts = [
    `Voicemail from ${callerLabel(msg)}`,
    `${duration(msg.duration)} at ${receivedIn(msg.received_at, msg.box_timezone)}`,
  ];
  if (msg.transcript) {
    const room = 155 - parts.join('. ').length;
    if (room > 20) {
      const text = msg.transcript.replace(/\s+/g, ' ').trim();
      parts.push(text.length > room ? `"${text.slice(0, room - 4).trimEnd()}..."` : `"${text}"`);
    }
  }
  return parts.join('. ');
}

/** Tries once to text one message, and writes down what happened. */
export async function notifyBySms(id) {
  const msg = messageFor(id);
  if (!msg) throw new HttpError(404, 'Message not found');
  if (!msg.sms_notify) return msg;

  // Before anything else, including before asking whether a provider exists:
  // for an account that carries protected health information this message is
  // a disclosure, and refusing it here rather than in the interface is the
  // point -- a hidden button is walked past by an API call, an old client, or
  // this function being called from somewhere else tomorrow.
  //
  // Recorded as skipped with the reason, like every other not-sent outcome, so
  // it appears on the voicemail screen instead of looking like a text that
  // vanished.
  if (carriesPhi(msg.tenant_id)) {
    return settleSms(msg.id, {
      status: 'skipped',
      error: PHI_REFUSALS.sms,
      to: msg.sms_notify,
    });
  }

  const driver = smsProvider();
  if (!driver.configured) {
    return settleSms(msg.id, {
      status: 'skipped',
      error: 'No SMS provider is configured, so no text was sent.',
      to: msg.sms_notify,
    });
  }

  // A notification about a message from this morning, arriving now, is worse
  // than none: the person has already dealt with it or already missed the
  // moment, and they were billed for the reminder.
  const age = minutesSince(msg.received_at);
  if (age !== null && age > staleAfterMinutes()) {
    return settleSms(msg.id, {
      status: 'skipped',
      error: `The message was ${Math.round(age)} minutes old before a text could be sent, so none was.`,
      to: msg.sms_notify,
    });
  }

  const attempts = msg.sms_attempts + 1;

  try {
    // Through the outbox rather than straight at the driver. The notification
    // is the one text a customer receives regularly, so it is the one whose
    // silent non-delivery gets noticed last -- and the outbox is what turns
    // "the portal says it was sent" into "the carrier never confirmed it".
    await sendSms({
      tenantId: msg.tenant_id,
      to: msg.sms_notify,
      text: composeSms(msg),
      // The outbox keeps who rang and when, not the words of the message.
      redactAs: msg.transcript ? `${composeSms({ ...msg, transcript: '' })}. (The words of the message were sent and are not kept here.)` : '',
      purpose: 'voicemail',
    });
    return settleSms(msg.id, { status: 'sent', error: '', attempts, to: msg.sms_notify });
  } catch (err) {
    if (attempts >= MAX_ATTEMPTS()) {
      return settleSms(msg.id, {
        status: 'failed',
        error: `Gave up after ${attempts} attempts. Last error: ${err.message}`,
        attempts,
        to: msg.sms_notify,
      });
    }
    return settleSms(msg.id, {
      status: 'pending',
      error: `Attempt ${attempts} failed: ${err.message}`,
      attempts,
      to: msg.sms_notify,
    });
  }
}

/**
 * Texts everything due.
 *
 * Small batches: each is a carrier API call that costs money, and a burst is
 * what a provider rate-limits.
 */
export async function sweepSms({ limit = 10 } = {}) {
  const due = db
    .prepare(
      `SELECT id FROM voicemail_messages
        WHERE sms_status = 'pending' AND status = 'stored'
        ORDER BY received_at LIMIT ?`,
    )
    .all(limit);

  const out = { due: due.length, sent: 0, failed: 0, retrying: 0, skipped: 0 };
  for (const row of due) {
    try {
      const after = await notifyBySms(row.id);
      if (after.sms_status === 'sent') out.sent++;
      else if (after.sms_status === 'failed') out.failed++;
      else if (after.sms_status === 'skipped') out.skipped++;
      else out.retrying++;
    } catch (err) {
      console.error(`[voicemail] could not text about message ${row.id}: ${err.message}`);
    }
  }
  return out;
}
