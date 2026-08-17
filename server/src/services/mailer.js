import fs from 'node:fs';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { signRequest } from '../lib/aws-sig.js';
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

/**
 * What an SMTP refusal actually means, where the server's own words are not
 * enough to act on.
 *
 * Deliberately thin. The server's reply is the primary evidence and goes
 * through untouched -- guessing at causes is how a portal ends up explaining
 * the wrong thing confidently. These are the handful where the reply is
 * accurate, specific, and still leaves somebody looking in the wrong place.
 *
 * All of them are Amazon SES, because SES has three failure modes that read
 * as a broken configuration and are not:
 *
 *  - a brand new account is in a sandbox and may only send to addresses it
 *    has verified, which looks exactly like the recipient being wrong;
 *  - its SMTP password is not the secret access key. The *username* is an
 *    access key id, which is why this one is so easy to get wrong: the pair
 *    looks like credentials you already have, and the password half has to be
 *    generated instead;
 *  - the endpoint is per region, and the credentials are only valid in the
 *    region they were made for, so the right password against the wrong host
 *    fails as though it were wrong.
 */
export function mailAdvice(message) {
  const text = String(message ?? '');

  if (/not verified/i.test(text)) {
    return (
      'SES is refusing an unverified address. A new account is in the sandbox and can only send to ' +
      'addresses you have verified in the SES console -- verify your own address to test, then request ' +
      'production access before real customers are meant to receive anything.'
    );
  }
  if (/signature|SignatureDoesNotMatch|InvalidClientTokenId|security token/i.test(text)) {
    return (
      'AWS refused the signature or the key. Check AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, that the ' +
      'IAM user is allowed ses:SendRawEmail, and that SES_REGION is the region the identity was verified ' +
      'in -- the right keys against the wrong region are refused the same way.'
    );
  }
  if (/535|authentication credentials invalid|not authorized/i.test(text)) {
    return (
      'The mail server rejected the credentials. For SES the username is an access key id, but the ' +
      'password is NOT the secret access key -- it is derived from it, and the SES console hands you both ' +
      'when you create SMTP credentials (Account dashboard -> SMTP settings). Check the host matches the ' +
      'region you made them in, too: the right credentials fail against another region as though they ' +
      'were wrong.'
    );
  }
  if (/throttl|maximum sending rate|daily message quota/i.test(text)) {
    return (
      'SES is rate limiting. The sandbox allows 200 messages a day at one per second; the portal will ' +
      'retry with a backoff, so nothing is lost, but production access lifts it properly.'
    );
  }
  if (/certificate|self.signed|unable to verify/i.test(text)) {
    return 'TLS to the mail server could not be verified. Check SMTP_PORT: 587 is STARTTLS and 465 is implicit TLS.';
  }
  return null;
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

/**
 * Amazon SES over its own API, rather than over SMTP.
 *
 * Two things this buys, and both are the reason to prefer it:
 *
 * The secret never travels. SMTP sends a password on every connection and is
 * only as safe as the TLS wrapped around it; a signed request carries a hash
 * of the secret together with the exact bytes being sent and the minute they
 * were sent, so there is nothing on the wire to capture and nothing to replay
 * tomorrow.
 *
 * And it goes out over 443. Outbound 587 is throttled or blocked by a great
 * many hosting networks -- including, quietly, on a lot of the places a
 * switch like this ends up -- and a mail path that depends on an unusual port
 * being open is one that works until somebody changes a firewall.
 *
 * Composition is still nodemailer's, exactly as it is for SMTP and for the
 * file driver, and for the same reason: a driver with its own MIME writer is
 * a driver that sends something other than what the others send. This builds
 * the same bytes and posts them as a raw message.
 */
function sesDriver() {
  const region = process.env.SES_REGION || process.env.AWS_REGION || '';
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID || '';
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY || '';
  const sessionToken = process.env.AWS_SESSION_TOKEN || '';
  const host = `email.${region}.amazonaws.com`;

  let compose;
  return {
    name: 'ses',
    configured: Boolean(region && accessKeyId && secretAccessKey),
    describe: `SES ${region || '(no region)'}`,
    async send(message) {
      if (!region) throw new MailError('SES_REGION is not set', { permanent: true });

      compose ??= nodemailer.createTransport({ streamTransport: true, buffer: true });
      const built = await compose.sendMail({ from: envelopeFrom(), ...message });

      // Raw rather than SES's structured Content.Simple: the portal sends
      // received faxes as attachments, which Simple cannot carry, and one
      // code path for every message beats two that diverge the first time
      // somebody adds a header.
      const body = JSON.stringify({
        Content: { Raw: { Data: built.message.toString('base64') } },
        // Stated rather than left to be parsed back out of the headers. This
        // is the envelope -- who the bounce goes to, and where it is actually
        // delivered -- and it should not depend on SES and nodemailer
        // agreeing about how to read a header.
        Destination: { ToAddresses: [].concat(message.to ?? []) },
      });

      const headers = signRequest({
        host,
        path: '/v2/email/outbound-emails',
        body,
        region,
        service: 'ses',
        accessKeyId,
        secretAccessKey,
        sessionToken,
      });

      let res;
      try {
        res = await fetch(`https://${host}/v2/email/outbound-emails`, {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(20_000),
        });
      } catch (err) {
        // Never reached SES. Always worth retrying -- DNS, a dropped
        // connection and a timeout are all temporary, and none of them says
        // anything about the message.
        throw new MailError(`Could not reach ${host}: ${err.message}`);
      }

      const text = await res.text();
      if (res.ok) {
        let id = '';
        try {
          id = JSON.parse(text).MessageId ?? '';
        } catch {
          // A 200 with a body we cannot read is still a message SES accepted.
        }
        return { detail: id ? `accepted as ${id}` : 'accepted' };
      }

      // SES says what went wrong in the body; the status says whether trying
      // again could ever help. 429 is a rate limit and 5xx is theirs, so both
      // retry; every other 4xx is an answer about this message and repeating
      // it just repeats the answer.
      let detail = text.slice(0, 300);
      try {
        const parsed = JSON.parse(text);
        detail = parsed.message ?? parsed.Message ?? parsed.__type ?? detail;
      } catch {
        // Not JSON. The raw body is more use than a message about parsing.
      }
      throw new MailError(`SES refused it (${res.status}): ${detail}`, {
        permanent: res.status !== 429 && res.status < 500,
      });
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
  if (explicit === 'ses') return sesDriver();
  if (explicit === 'smtp') return smtpDriver();
  if (explicit === 'file') return fileDriver();
  if (explicit === 'none') return noneDriver();

  // SES before SMTP when both are configured. Somebody who has set up the
  // API has chosen it, and leaving SMTP credentials in the file is the
  // ordinary state of a deployment that has just moved -- picking the older
  // one there would silently ignore the change.
  const ses = sesDriver();
  if (ses.configured) return ses;
  return process.env.SMTP_HOST ? smtpDriver() : noneDriver();
}
