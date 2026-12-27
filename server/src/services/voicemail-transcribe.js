import fs from 'node:fs';
import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { speechAllowed, PHI_REFUSALS } from '../lib/phi.js';
import { mediaExists, withPlaintext } from '../lib/media-vault.js';
import { resolveFile, mimeFor } from './voicemail.js';
import { TranscriptionError, transcriptionProvider } from './transcription.js';
import { recordUsage } from './account-billing.js';
import { sealWords, withWords } from './private-words.js';

/**
 * Getting the text of a message, and recording what happened when it could
 * not be got.
 *
 * The status column is the point. An empty `transcript` has at least four
 * causes -- this mailbox does not ask for one, the provider is not
 * configured, the recording was silence, the service refused it -- and they
 * need different responses from different people. Collapsing them into a
 * blank field is how "transcription does not work" becomes an unanswerable
 * support ticket.
 *
 * Bounded attempts rather than a growing backoff. A transcription is not a
 * message somebody is waiting to receive: the audio is already in the portal
 * and already emailed, and this is an improvement to it. Three tries and a
 * recorded reason is the right shape for that; five retries over four hours,
 * the mail policy, is not.
 */

const MAX_ATTEMPTS = () => Math.max(1, Number(process.env.VOICEMAIL_TRANSCRIBE_ATTEMPTS || 3));

/** Long recordings cost real money and are the ones least likely to be read. */
const maxSeconds = () => Math.max(0, Number(process.env.VOICEMAIL_TRANSCRIBE_MAX_SECONDS || 300));

const messageFor = (id) =>
  withWords(
    db
      .prepare(
        `SELECT m.*, b.transcribe, b.mailbox
           FROM voicemail_messages m
           JOIN voicemail_boxes b ON b.id = m.box_id
          WHERE m.id = ?`,
      )
      .get(Number(id)),
  );

export function settleTranscript(id, { status, text = null, error = '', attempts, provider = null }) {
  db.prepare(
    `UPDATE voicemail_messages
        SET transcript_status = ?,
            -- Not onto a message deleted while this ran: its words went with it.
            transcript = CASE WHEN status = 'deleted' THEN '' ELSE COALESCE(?, transcript) END,
            transcript_error = ?,
            transcript_attempts = COALESCE(?, transcript_attempts),
            transcript_provider = COALESCE(?, transcript_provider)
      WHERE id = ?`,
  ).run(status, text === null ? null : sealWords(text), error, attempts ?? null, provider, Number(id));
  return messageFor(id);
}

/**
 * Transcribes one message.
 *
 * Deliberately does not check whether the mailbox asked for it: this is also
 * what the "transcribe this one" button calls, and somebody pressing that on
 * a message in a mailbox that does not transcribe by default is asking for
 * this message, now. The sweep does the asking.
 */
export async function transcribeMessage(id) {
  const msg = messageFor(id);
  if (!msg) throw new HttpError(404, 'Message not found');

  const driver = transcriptionProvider();

  // Transcription is a disclosure to a subcontractor: the recording leaves
  // this platform and is processed by somebody else. For an account carrying
  // protected health information that needs a Business Associate Agreement
  // with the provider doing the processing, and no code can discover whether
  // one was signed -- so it is asserted in BAA_PROVIDERS, and the default is
  // that nobody has signed anything.
  //
  // Checked before `configured`, because the answer is the same whether or not
  // a provider is set up: this account's audio is not going there.
  const speech = speechAllowed(msg.tenant_id, driver.name);
  if (!speech.allowed) {
    return settleTranscript(msg.id, {
      status: 'skipped',
      error: PHI_REFUSALS.transcription,
    });
  }

  if (!driver.configured) {
    // Not a failure of this message -- there is nothing to fail with. Its own
    // state, so it can be picked up if a provider is configured later.
    return settleTranscript(msg.id, {
      status: 'skipped',
      error: 'No transcription provider is configured on this platform.',
    });
  }

  if (msg.status !== 'stored') {
    return settleTranscript(msg.id, {
      status: 'failed',
      error: 'The recording is no longer stored, so there was nothing to transcribe.',
    });
  }

  const limit = maxSeconds();
  if (limit && msg.duration > limit) {
    // A twenty-minute message left by somebody who did not hang up is the
    // most expensive thing to transcribe and the least likely to be read.
    return settleTranscript(msg.id, {
      status: 'skipped',
      error: `The message is ${Math.round(msg.duration / 60)} minutes long, past the ${Math.round(limit / 60)}-minute limit for transcription.`,
    });
  }

  const full = resolveFile(msg.path);
  if (!full || !mediaExists(full)) {
    return settleTranscript(msg.id, {
      status: 'failed',
      error: 'The recording could not be read from the switch.',
    });
  }

  const attempts = msg.transcript_attempts + 1;
  try {
    // The provider's uploader takes a path, so a sealed message needs a
    // plaintext copy for the length of the call. withPlaintext writes it 0600
    // into the process's own temporary directory and removes it afterwards,
    // including when the upload throws.
    const out = await withPlaintext(full, (readable) => driver.transcribe({
      path: readable,
      mime: mimeFor(msg.format),
      seconds: msg.duration,
      callerName: msg.caller_id_name,
    }));
    // Minutes the platform paid a provider for, noted once per message for
    // an account whose plan bills usage. Never throws.
    recordUsage({ tenantId: msg.tenant_id, kind: 'transcription', seconds: msg.duration, ref: `voicemail:${msg.id}` });
    return settleTranscript(msg.id, {
      status: 'done',
      text: out.text,
      error: '',
      attempts,
      provider: out.provider ?? driver.name,
    });
  } catch (err) {
    const permanent = err instanceof TranscriptionError && err.permanent;
    if (permanent || attempts >= MAX_ATTEMPTS()) {
      return settleTranscript(msg.id, {
        status: 'failed',
        error: permanent ? err.message : `Gave up after ${attempts} attempts. Last error: ${err.message}`,
        attempts,
      });
    }
    // Left pending, so the next sweep picks it up. No scheduled retry time:
    // the sweep runs every minute and a transcription nobody is waiting on
    // does not need a backoff of its own.
    return settleTranscript(msg.id, {
      status: 'pending',
      error: `Attempt ${attempts} failed: ${err.message}`,
      attempts,
    });
  }
}

/** Asks again for a message that failed, or one nobody asked for the first time. */
export function retranscribe(id) {
  const msg = messageFor(id);
  if (!msg) throw new HttpError(404, 'Message not found');
  if (msg.status !== 'stored') {
    throw new HttpError(422, 'The recording is no longer stored, so there is nothing to transcribe');
  }
  return settleTranscript(msg.id, { status: 'pending', error: '', attempts: 0 });
}

/**
 * Transcribes everything due.
 *
 * Smaller batches than the mail sweep. Each of these is a file upload and a
 * model run, so twenty-five at once is a burst a provider will rate-limit and
 * a local server will queue for minutes.
 */
export async function sweepTranscripts({ limit = 5 } = {}) {
  const due = db
    .prepare(
      `SELECT id FROM voicemail_messages
        WHERE transcript_status = 'pending' AND status = 'stored'
        ORDER BY received_at LIMIT ?`,
    )
    .all(limit);

  const out = { due: due.length, done: 0, failed: 0, retrying: 0, skipped: 0 };
  for (const row of due) {
    try {
      const after = await transcribeMessage(row.id);
      if (after.transcript_status === 'done') out.done++;
      else if (after.transcript_status === 'failed') out.failed++;
      else if (after.transcript_status === 'skipped') out.skipped++;
      else out.retrying++;
    } catch (err) {
      // One message that throws unexpectedly must not stop the rest.
      console.error(`[voicemail] could not transcribe message ${row.id}: ${err.message}`);
    }
  }
  return out;
}
