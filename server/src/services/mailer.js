import fs from 'node:fs';
import { chosenName, platformName } from '../lib/email-layout.js';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { signRequest } from '../lib/aws-sig.js';
// Not from services/recording.js, which opens the database as it loads: the
// watchdog sends through this module when the portal is down, and it has to
// be able to on the day the database is what broke.
import { recordingsRoot } from '../lib/storage-root.js';
import { telnyxFrom, telnyxBody, telnyxAttachment } from '../lib/telnyx-mail.js';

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
  constructor(message, { permanent = false, rejected = [] } = {}) {
    super(message);
    this.name = 'MailError';
    this.permanent = permanent;
    // The recipients the server refused by name, when it said so (SMTP's
    // RCPT TO answer). A refusal of the address itself is a bounce known at
    // the moment of sending; a refusal of the whole message -- credentials,
    // a sending domain not verified -- is about this server, not about the
    // person, and leaves this empty.
    this.rejected = [].concat(rejected ?? []).map((a) => String(a).trim().toLowerCase()).filter(Boolean);
  }
}

/** Where the `file` driver writes. Beside the other storage trees. */
export const outboxRoot = () =>
  path.resolve(process.env.MAIL_OUTBOX || path.join(recordingsRoot(), '..', 'outbox'));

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

/**
 * Who a message is from. MAIL_FROM as set; when it is a bare address and the
 * operator has chosen a platform name (Settings → Branding), the name is put
 * in front of it, so the From line says the same name as the rest of the
 * email. With no name chosen nothing about the From line changes.
 */
export const envelopeFrom = () => {
  const set = String(process.env.MAIL_FROM ?? '').trim();
  const name = chosenName().replace(/["<>\r\n\\]/g, '').trim();
  if (!set) return `${name || platformName()} <no-reply@localhost>`;
  if (name && !set.includes('<') && /^[^@\s]+@[^@\s]+$/.test(set)) return `"${name}" <${set}>`;
  return set;
};

/**
 * The domain the portal sends as, out of whatever shape MAIL_FROM is in.
 *
 * Accepts both spellings people write: a bare address, and a display name with
 * the address in angle brackets. Returns '' when there is no usable domain,
 * which is the answer the Telnyx driver refuses on.
 */
export function fromDomain(value = envelopeFrom()) {
  const angled = /<([^>]*)>/.exec(String(value ?? ''));
  const address = (angled ? angled[1] : String(value ?? '')).trim();
  const at = address.lastIndexOf('@');
  if (at < 0) return '';
  return address.slice(at + 1).trim().toLowerCase();
}

/**
 * Whether a From address is one a hosted email API will actually send.
 *
 * The default is `no-reply@localhost`, which exists so a fresh checkout has a
 * value at all. Handing it to Telnyx produces a refusal about the domain --
 * true, unhelpful, and easy to read as "their API is broken" rather than "this
 * deployment never set MAIL_FROM". A single-label domain has the same problem
 * and the same cause.
 */
function usableSendingFrom(value = envelopeFrom()) {
  const domain = fromDomain(value);
  return domain !== '' && domain !== 'localhost' && domain.includes('.');
}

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

  // Everything below is about Amazon, and a Telnyx refusal must not collect
  // it. The first one anybody meets there is an unverified *sending domain*,
  // which matches the sandbox rule below word for word and would answer it
  // with instructions for a console they do not have an account on. The
  // Telnyx driver writes its own advice into the message, so there is
  // nothing to add here.
  if (/^Telnyx refused it|^Could not reach https?:\/\/api\.telnyx\.com/i.test(text)) return null;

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
        throw new MailError(err.message, { permanent: classify(err), rejected: classify(err) ? err.rejected : [] });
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

/**
 * Telnyx's email API.
 *
 * Worth having because this platform already talks to Telnyx for numbers,
 * SMS and the trunk: one account, one key, one bill, and one place to look
 * when something is refused. SES is the alternative and it is a lot of
 * apparatus -- a sandbox to escape, an IAM user, SMTP credentials that are
 * derived from a secret rather than being it -- for the handful of messages
 * a phone system sends.
 *
 * Two things to know before choosing it.
 *
 * It is a *beta* product, launched in August 2026. Everything below is built
 * against what Telnyx documents, and `npm run telnyx-email` sends a real one
 * so that is checked with your own key rather than assumed. If it turns out
 * to be unreliable, MAIL_DRIVER=smtp is one line away and the messages that
 * failed are still queued with their reason.
 *
 * And it is the one driver that does not compose with nodemailer. The others
 * hand over a raw MIME message, which is why the file driver writes byte for
 * byte what SMTP would have sent; this API takes the parts -- subject, the
 * two bodies, attachments -- and builds the MIME itself. That is a real
 * difference in what lands in somebody's inbox, and it is the price of the
 * API. Everything the portal sends is a subject, a text body, an HTML body
 * and sometimes an attachment, so there is nothing here that the parts cannot
 * express.
 */
function telnyxDriver() {
  const key = process.env.TELNYX_API_KEY || '';
  const base = process.env.TELNYX_API_URL || 'https://api.telnyx.com';

  return {
    name: 'telnyx',
    // Both, not just the key. A hosted email API sends as a domain it has
    // verified, so a deployment with a key and no MAIL_FROM is not configured
    // for this driver however complete it looks -- and saying so here is what
    // keeps the screens from reporting mail as working.
    configured: Boolean(key) && usableSendingFrom(),
    describe: usableSendingFrom()
      ? `Telnyx Email as ${envelopeFrom()}`
      : `Telnyx Email, but MAIL_FROM is ${process.env.MAIL_FROM ? 'not a sendable address' : 'not set'}`,
    async send(message) {
      if (!key) throw new MailError('TELNYX_API_KEY is not set', { permanent: true });
      // Refused here rather than at Telnyx. Sending `no-reply@localhost` -- the
      // default that exists so a fresh checkout has a value -- comes back as a
      // complaint about the domain, which reads as their API being wrong
      // instead of this deployment never having set MAIL_FROM.
      if (!usableSendingFrom()) {
        throw new MailError(
          `MAIL_FROM is ${process.env.MAIL_FROM ? `"${process.env.MAIL_FROM}", which has no sendable domain` : 'not set'}. `
            + 'Telnyx sends only as a domain verified on your account, so set MAIL_FROM to an address '
            + 'on your own domain -- for example MAIL_FROM="Skyway <no-reply@yourdomain.com>" -- and '
            + 'add that domain under Email in the Telnyx portal. '
            + '`node scripts/telnyx-email.mjs --domain yourdomain.com` walks the whole chain.',
          { permanent: true },
        );
      }

      const post = async (payload) => {
        try {
          const res = await fetch(`${base}/v2/email_messages`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${key}`,
              'content-type': 'application/json',
              accept: 'application/json',
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(20_000),
          });
          return { res, text: await res.text() };
        } catch (err) {
          // Never reached them. DNS, a dropped connection and a timeout are
          // all temporary and none of them says anything about the message.
          throw new MailError(`Could not reach ${base}: ${err.message}`);
        }
      };

      const payload = telnyxBody(message, envelopeFrom());
      let { res, text } = await post(payload);

      // The display name travels in a field of its own, and whether that
      // field exists could not be read from the documentation. If Telnyx
      // rejects the field rather than the value, the message is worth more
      // than the name: send it again without one, once.
      if (res.status === 422 && 'from_name' in payload && /from_name/i.test(text)) {
        const { from_name: _dropped, ...bare } = payload;
        ({ res, text } = await post(bare));
      }

      if (res.ok) {
        let answer = null;
        try {
          answer = JSON.parse(text);
        } catch {
          // Accepted with a body we cannot read is still accepted.
        }
        const id = answer?.data?.id ?? '';
        // Accepted for the others, and these left out of it.
        const left = suppressedIn(answer);
        return { detail: `${id ? `accepted as ${id}` : 'accepted'}${left.length ? `, but not sent to ${left.join(', ')}: on Telnyx's suppression list` : ''}` };
      }

      let left = [];
      try {
        left = suppressedIn(JSON.parse(text));
      } catch {
        // Not JSON, so not that answer.
      }
      throw new MailError(`Telnyx refused it (${res.status}): ${telnyxRefusal(res.status, text)}`, {
        rejected: left,
        // 429 is a rate limit and 5xx is theirs, so both are worth repeating.
        // Every other 4xx is an answer about this message, and asking again
        // gets the same answer.
        permanent: res.status !== 429 && res.status < 500,
      });
    },
  };
}

// The request itself lives in lib/telnyx-mail.js, with no imports, so the
// test-mail script can build the same body without loading this module --
// which reaches the database through the recording service, and a script
// run under sudo must not open that as root. Re-exported here for callers
// that already have this module.
export { telnyxFrom, telnyxBody, telnyxAttachment };

/** The recipients Telnyx did not send to, because each has bounced or complained before. */
const suppressedIn = (answer) => (Array.isArray(answer?.suppressed) ? answer.suppressed.map((s) => s?.to).filter((a) => typeof a === 'string') : []);

/**
 * What a refusal from Telnyx means, in the words that name the fix.
 *
 * Their errors arrive as a list of objects with a title and a detail, and the
 * title alone ("Unprocessable entity") says nothing. The detail usually does,
 * so it is what travels -- and the one refusal everybody meets on the first
 * day gets a sentence of its own, because "domain not verified" sends people
 * to the wrong dashboard.
 */
function telnyxRefusal(status, text) {
  let detail = text.slice(0, 300);
  try {
    const parsed = JSON.parse(text);
    const first = parsed?.errors?.[0];
    if (first) detail = [first.title, first.detail].filter(Boolean).join(' -- ');
  } catch {
    // Not JSON. The raw body is more use than a note about parsing.
  }

  if (status === 401 || status === 403) {
    return `${detail}. Check TELNYX_API_KEY -- it is the same key the number and SMS features use, ` +
      'and the Email API has to be enabled on that account.';
  }
  // A complaint about the *shape* of a field is about this code, not about
  // the account: the request is built in telnyxBody(), and that is where to
  // look. Sending somebody to their DNS over a format error costs a day.
  if (/format|invalid|must be|should be/i.test(detail) && /from|to|subject|body|attach/i.test(detail)) {
    return `${detail}. That is the shape of the request, not your account: the fields are built in ` +
      'telnyxBody() in server/src/services/mailer.js and named in the error.';
  }
  if (/recipient_suppressed/.test(text)) {
    return `${detail} The address bounced or complained before, so Telnyx holds it on its suppression ` +
      'list. Once it takes mail again, remove it under Email in the Telnyx portal.';
  }
  if (/domain|sender|verif/i.test(detail)) {
    return `${detail}. The From address has to be on a sending domain verified in the Telnyx ` +
      'portal (Email -> Domains), and MAIL_FROM is what the portal sends as.';
  }
  return detail;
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
export const MAIL_DRIVERS = ['ses', 'telnyx', 'smtp', 'file', 'none'];

export function mailer() {
  const raw = (process.env.MAIL_DRIVER || '').trim();
  const explicit = raw.toLowerCase();
  // Every driver carries *why* it was the one picked, in words, because the
  // question this answers in practice is "why is it still sending through
  // SES when the file says Telnyx" -- and the answer is one of: the file was
  // not re-read (no restart), the value never reached the process (a later
  // duplicate line wins; preflight reports those), or the value is not one
  // of the five and was ignored. Saying which, at boot and on the screen
  // with the test button, is cheaper than the afternoon.
  const chosen = (driver, why) => Object.assign(driver, { why });

  if (explicit === 'ses') return chosen(sesDriver(), 'MAIL_DRIVER=ses');
  // Never chosen on its own, however configured. TELNYX_API_KEY is already
  // set on any deployment that buys numbers through them, and quietly moving
  // every password reset and voicemail onto a beta email product because a
  // key for something else happens to exist is not a decision this should
  // make for somebody.
  if (explicit === 'telnyx') return chosen(telnyxDriver(), 'MAIL_DRIVER=telnyx');
  if (explicit === 'smtp') return chosen(smtpDriver(), 'MAIL_DRIVER=smtp');
  if (explicit === 'file') return chosen(fileDriver(), 'MAIL_DRIVER=file');
  if (explicit === 'none') return chosen(noneDriver(), 'MAIL_DRIVER=none');

  // A value that is not a transport is not "off": it is ignored, and the
  // fallback below runs as though nothing had been set. Named as such, so
  // "telynx" does not read as Telnyx quietly failing.
  const unset = explicit
    ? `MAIL_DRIVER is "${raw}", which is not one of ${MAIL_DRIVERS.join(', ')}, so it was ignored`
    : 'MAIL_DRIVER is unset';

  // SES before SMTP when both are configured. Somebody who has set up the
  // API has chosen it, and leaving SMTP credentials in the file is the
  // ordinary state of a deployment that has just moved -- picking the older
  // one there would silently ignore the change.
  const ses = sesDriver();
  if (ses.configured) return chosen(ses, `${unset} and SES_REGION is set`);
  return process.env.SMTP_HOST
    ? chosen(smtpDriver(), `${unset} and SMTP_HOST is set`)
    : chosen(noneDriver(), `${unset} and no transport is configured`);
}

/** Whether MAIL_DRIVER names something that exists. Preflight asks. */
export const mailDriverRecognised = (env = process.env) => {
  const value = (env.MAIL_DRIVER || '').trim().toLowerCase();
  return !value || MAIL_DRIVERS.includes(value);
};
