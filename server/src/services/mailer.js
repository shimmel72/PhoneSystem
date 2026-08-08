import fs from 'node:fs';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { storageRoot } from './recording.js';

/**
 * Sending mail.
 *
 * The only thing in the portal that needs it is an inbound fax on a line with
 * a delivery address, but the seam is general because the next thing that
 * needs it (a voicemail-to-email that does not go through app_voicemail, a
 * porting notification) should not each grow their own transport.
 *
 * Three drivers, and the difference between them is what they are honest
 * about:
 *
 * - `smtp` really hands the message to a mail server. "Sent" means a server
 *   accepted it -- not that it reached an inbox, which nobody can know.
 * - `file` composes exactly the same message and writes it to disk. Useful
 *   for a demo and for looking at what a template actually produces, and it
 *   never claims the mail was sent, because it was not.
 * - `none` is the default, and refuses rather than pretending. A portal with
 *   no mail server configured says so on every fax it could not email.
 *
 * Composition is nodemailer's in all three cases, so the file driver writes
 * byte-for-byte what SMTP would have transmitted -- a file driver with its own
 * MIME writer is a file driver that tests something other than what ships.
 */

export class MailError extends Error {
  /**
   * `permanent` decides whether we ever try again. A 5xx from the server is
   * an answer -- the address does not exist, the message is refused -- and
   * retrying it just repeats the rejection. Everything else (connection
   * refused, a greylisting 4xx, a timeout) is worth another attempt, because
   * the usual cause is a mail server that is briefly unavailable.
   */
  constructor(message, { permanent = false } = {}) {
    super(message);
    this.name = 'MailError';
    this.permanent = permanent;
  }
}

/** Where the `file` driver writes. Beside the other storage trees. */
export const outboxRoot = () =>
  path.resolve(process.env.MAIL_OUTBOX || path.join(storageRoot(), '..', 'outbox'));

// ------------------------------------------------------------- retrying ---

/** Minutes to wait before attempt n+1. The last value repeats if the cap is raised. */
const BACKOFF_MINUTES = [1, 5, 15, 60, 240];
export const maxAttempts = () => Math.max(1, Number(process.env.MAIL_MAX_ATTEMPTS || 5));

/** SQLite's `datetime('now')` shape, in UTC -- what every table stores. */
export const sqlTime = (value) =>
  new Date(value ?? Date.now()).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');

/**
 * What to record after one delivery attempt, and whether to try again.
 *
 * Shared by everything this sends, because two things that retry mail on two
 * different policies is two things to reason about and one of them will be
 * wrong -- and the wrong one is silent, since nobody watches a backoff.
 *
 * Called with the error from a failed send, or with none after a success.
 */
export function nextDeliveryState({ attempts, error, driver }) {
  if (!error) {
    return {
      // `filed` is not `sent`. The file driver wrote a message to disk and
      // nothing carried it anywhere; saying otherwise would make a demo
      // indistinguishable from a working mail server.
      status: driver === 'file' ? 'filed' : 'sent',
      error: '',
      attempts,
      nextAttemptAt: null,
    };
  }

  if (error.permanent || attempts >= maxAttempts()) {
    return {
      status: 'failed',
      error: error.permanent
        ? error.message
        : `Gave up after ${attempts} attempts. Last error: ${error.message}`,
      attempts,
      nextAttemptAt: null,
    };
  }

  const wait = BACKOFF_MINUTES[Math.min(attempts - 1, BACKOFF_MINUTES.length - 1)];
  return {
    status: 'pending',
    error: `Attempt ${attempts} failed, retrying in ${wait} min: ${error.message}`,
    attempts,
    nextAttemptAt: sqlTime(Date.now() + wait * 60_000),
  };
}

const envelopeFrom = () => process.env.MAIL_FROM || 'PhoneSystem <no-reply@localhost>';

/**
 * Turns a nodemailer failure into "try again" or "stop trying".
 *
 * The SMTP reply code decides whenever there is one, and it has to be checked
 * *before* the error code: nodemailer raises `EENVELOPE` for any rejected
 * recipient, so treating that code as permanent on its own turns a 451 "try
 * again later" -- the standard greylisting reply, which succeeds on the
 * retry -- into a fax nobody ever receives.
 */
function classify(err) {
  const reply = Number(err?.responseCode);
  if (reply >= 400 && reply < 600) return reply >= 500;
  // No reply code at all: the address itself was unusable, which retrying
  // does not fix. A connection or timeout error is not this, and retries.
  return err?.code === 'EENVELOPE';
}

function smtpDriver() {
  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT || 587);
  // Implicit TLS on 465, STARTTLS everywhere else -- which is what `secure`
  // means to nodemailer, and the one option people set backwards.
  const secure = process.env.SMTP_SECURE ? process.env.SMTP_SECURE === 'true' : port === 465;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASSWORD;

  let transport;
  return {
    name: 'smtp',
    configured: Boolean(host),
    describe: `${host}:${port}${secure ? ' (TLS)' : ''}`,
    async send(message) {
      transport ??= nodemailer.createTransport({
        host,
        port,
        secure,
        auth: user ? { user, pass } : undefined,
        // A fax is not urgent enough to hold a socket open for a minute, and
        // a hung connection should become a retry rather than a stuck sweep.
        connectionTimeout: 15_000,
        greetingTimeout: 15_000,
        socketTimeout: 30_000,
      });
      try {
        const info = await transport.sendMail({ from: envelopeFrom(), ...message });
        return { detail: info.messageId ? `accepted as ${info.messageId}` : 'accepted' };
      } catch (err) {
        throw new MailError(err.message, { permanent: classify(err) });
      }
    },
  };
}

function fileDriver() {
  let transport;
  return {
    name: 'file',
    configured: true,
    describe: outboxRoot(),
    async send(message) {
      transport ??= nodemailer.createTransport({ streamTransport: true, buffer: true });
      const info = await transport.sendMail({ from: envelopeFrom(), ...message });
      const dir = outboxRoot();
      fs.mkdirSync(dir, { recursive: true });
      const name = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.eml`;
      fs.writeFileSync(path.join(dir, name), info.message);
      return { detail: path.join(dir, name) };
    },
  };
}

const noneDriver = () => ({
  name: 'none',
  configured: false,
  describe: 'not configured',
  async send() {
    throw new MailError('No mail transport is configured', { permanent: true });
  },
});

/**
 * Picks the driver.
 *
 * Setting SMTP_HOST is enough to turn mail on, because configuring a mail
 * server and then finding nothing was sent because a second variable was
 * unset is a bad afternoon. MAIL_DRIVER overrides when you want the file
 * driver despite having SMTP details, or want mail off despite having them.
 */
export function mailer() {
  const explicit = (process.env.MAIL_DRIVER || '').toLowerCase();
  if (explicit === 'smtp') return smtpDriver();
  if (explicit === 'file') return fileDriver();
  if (explicit === 'none') return noneDriver();
  return process.env.SMTP_HOST ? smtpDriver() : noneDriver();
}
