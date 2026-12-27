import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { smsProvider, senderFor } from './sms-provider.js';

/**
 * The one way this platform sends a text.
 *
 * `sms-provider.js` is the driver -- it knows how to hand a message to Telnyx
 * and nothing else. This is the layer above it, and everything that sends a
 * text goes through here: voicemail notifications, second-factor codes, and
 * whatever comes next.
 *
 * One path rather than a `driver.send()` at each call site, for three reasons
 * that only show up once there is more than one sender:
 *
 * **A text that vanishes leaves no trace otherwise.** `POST /messages`
 * returning 200 means Telnyx accepted it, not that a handset ever buzzed. A US
 * long code that is not registered for messaging accepts every send and
 * delivers none of them -- silently, indefinitely, and identically to a
 * customer who did not look at their phone. The outbox is what turns that from
 * a mystery into a row saying `sent` and never `delivered`.
 *
 * **The destination is a spending decision.** Every send costs money, and an
 * endpoint that texts an arbitrary number on request is the shape of an SMS
 * pumping fraud: an attacker drives thousands of messages to a range they earn
 * a share of. The rules that stop that -- North America only, one normalising
 * function, a daily ceiling -- have to be somewhere every sender passes.
 *
 * **Not every message may be written down.** A second-factor code stored in
 * the outbox is a live credential sitting in the database and in every backup
 * of it. So `redactAs` exists, and a caller sending a secret says so.
 */

/**
 * A phone number in the form the carrier wants, or the reason it is not one.
 *
 * Deliberately narrow. This is not a general parser -- it accepts what an
 * American types into a form for their own mobile, in the three ways they type
 * it, and refuses everything else with a sentence rather than a boolean. A
 * lenient parser here is worse than a strict one: the failure it produces is
 * an MFA code sent to a number that is nearly the right one, which reads to
 * the person waiting as the system being broken.
 */
export function toE164(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return { ok: false, reason: 'No number was given' };

  // Everything that is not a digit, except a leading +, is punctuation
  // somebody typed for readability: (415) 555-0123, 415.555.0123, 415 555 0123.
  const plus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');

  if (!plus) {
    if (digits.length === 10) return nanp(`1${digits}`);
    if (digits.length === 11 && digits.startsWith('1')) return nanp(digits);
    return {
      ok: false,
      reason:
        'That is not a number this can send to. Use a 10-digit US or Canadian mobile, ' +
        'or write it in full with a country code: +1 415 555 0123.',
    };
  }

  if (digits.startsWith('1')) return nanp(digits);
  if (digits.length < 8 || digits.length > 15) {
    return { ok: false, reason: 'That is not a valid international number' };
  }
  return { ok: true, number: `+${digits}`, nanp: false };
}

/**
 * The North American Numbering Plan's own rules, checked rather than assumed.
 *
 * An area code cannot begin with 0 or 1, and neither can an exchange -- so
 * `+1 155 555 0123` is not a number that exists, however plausible eleven
 * digits look. Catching it here means the person is told at the form instead
 * of waiting for a code that was never going anywhere.
 */
function nanp(digits) {
  if (digits.length !== 11) {
    return { ok: false, reason: 'A US or Canadian number is ten digits after the +1' };
  }
  const npa = digits.slice(1, 4);
  const nxx = digits.slice(4, 7);
  if (!/^[2-9]\d\d$/.test(npa)) return { ok: false, reason: `${npa} is not a real area code` };
  if (!/^[2-9]\d\d$/.test(nxx)) return { ok: false, reason: 'That exchange code is not a real one' };
  return { ok: true, number: `+${digits}`, nanp: true };
}

/**
 * Whether this platform will send to that number at all.
 *
 * North America only, and off by default everywhere else. This is not a
 * geography preference: SMS pumping -- artificially inflated traffic -- works
 * by driving messages to international ranges where the fraudster takes a
 * share of the termination fee, and "we only text +1" removes essentially all
 * of it. It is the same reasoning as the outbound dial permissions, arrived at
 * from the same direction: an unpriced destination is a destination you cannot
 * sell.
 *
 * Note this is *wider* than the voice rule, which allows only the US area
 * codes the rate deck prices. Refusing a Canadian mobile a second-factor code
 * would be a lockout, and a lockout is the most expensive failure an MFA
 * system has -- while the cost of the message itself is a fraction of a cent.
 */
export const internationalSmsAllowed = () =>
  String(process.env.SMS_ALLOW_INTERNATIONAL || '').toLowerCase() === 'true';

/**
 * A circuit breaker, not a business rule.
 *
 * Nothing in normal operation approaches this. What it is for is the loop that
 * should not exist -- a sweep that stops marking messages as sent, a retry
 * with no ceiling -- which without it runs until somebody reads a carrier
 * invoice at the end of the month. Zero turns it off.
 */
const dailyCap = () => Math.max(0, Number(process.env.SMS_DAILY_CAP || 1000));

// Outbound only. Since the outbox learned to hold the other half of a
// conversation, counting every row would let a customer's inbound texts
// spend the platform's sending ceiling.
export const sentToday = () =>
  db
    .prepare(
      `SELECT count(*) AS n FROM sms_messages
        WHERE created_at >= datetime('now','-1 day') AND direction = 'out'`,
    )
    .get().n;

/**
 * Sends one text, and writes down everything about it either way.
 *
 * Returns the outbox row. Throws when nothing was sent -- the caller decides
 * whether that is fatal (a person waiting for a code) or something to record
 * and move on from (a voicemail notification) -- and a row exists in both
 * cases, which is the point of the whole file.
 *
 * `redactAs` is how a caller says "this message is a secret": the description
 * is stored in place of the body. Callers that pass it are the ones sending
 * something an attacker would want, and there is exactly one today.
 */
export async function sendSms({
  tenantId = null,
  to,
  text,
  purpose = '',
  redactAs = '',
  // Business texting names the number it sends from and who sent it; every
  // other sender leaves these out and gets exactly what it always did.
  from: fromNumber = null,
  conversation = null,
  // Called with the new row before the carrier is asked, for pictures: the
  // carrier fetches each one from a link that has to name the message.
  mediaFor = null,
  // The notice of a real 911 call. The daily ceiling below is there to stop a
  // loop, and a busy day of ordinary texts must not be what silences it.
  urgent = false,
}) {
  const parsed = toE164(to);
  if (!parsed.ok) throw new HttpError(422, parsed.reason);
  if (!parsed.nanp && !internationalSmsAllowed()) {
    throw new HttpError(
      422,
      `${parsed.number} is outside North America, and this platform does not text there. ` +
        'Set SMS_ALLOW_INTERNATIONAL=true if you have priced it and accepted the fraud exposure.',
    );
  }

  const cap = dailyCap();
  if (cap && !urgent && sentToday() >= cap) {
    // Loud, and not a silent drop: a platform that has stopped texting is a
    // platform where nobody can receive a second factor, and that needs to
    // reach a person rather than a log line.
    throw new HttpError(
      429,
      `The platform has sent ${cap} texts in the last day, which is SMS_DAILY_CAP. ` +
        'Nothing more will be sent until that falls. This is a runaway-loop guard, so it is ' +
        'worth finding out what sent them before raising it.',
    );
  }

  const driver = smsProvider();
  // '' is an answer too: the messaging profile picks the number, and not one
  // of the account's that nobody has approved.
  const from = fromNumber === '' ? null : fromNumber || (tenantId ? senderFor(tenantId) : platformSender());
  const body = redactAs || text;

  const row = db
    .prepare(
      `INSERT INTO sms_messages (tenant_id, purpose, to_number, from_number, body, redacted,
                                 segments, provider, status, direction, did_id, user_id,
                                 peer_number, media_count)
       VALUES (?,?,?,?,?,?,?,?, 'queued', 'out', ?,?,?,?) RETURNING *`,
    )
    .get(
      tenantId ?? null,
      purpose,
      parsed.number,
      from ?? '',
      body,
      redactAs ? 1 : 0,
      segments(text),
      driver.name,
      conversation?.didId ?? null,
      conversation?.userId ?? null,
      conversation ? parsed.number : '',
      conversation?.mediaCount ?? 0,
    );

  if (!driver.configured) {
    return settle(row.id, {
      status: 'failed',
      error: 'No SMS provider is configured on this platform',
    });
  }

  try {
    const mediaUrls = mediaFor ? await mediaFor(row) : [];
    const res = await driver.send({ to: parsed.number, from, text, mediaUrls });
    return settle(row.id, { status: 'sent', providerId: res?.id ?? '', sentAt: true });
  } catch (err) {
    settle(row.id, { status: 'failed', error: err.message });
    throw err;
  }
}

/** What the platform's own texts go out from, when no account owns them. */
export const platformSender = () => (process.env.SMS_FROM_NUMBER || '').trim() || null;

/**
 * How many messages the carrier will bill for.
 *
 * A GSM-7 message splits at 160 characters, and at 153 once it is split at all
 * because each part carries a header saying which part it is. One non-Latin
 * character -- a curly quote pasted out of a transcript, an emoji -- switches
 * the whole message to UCS-2 and those numbers become 70 and 67. Worth
 * counting rather than guessing: it is the difference between a notification
 * costing one unit and costing six.
 */
export function segments(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  // eslint-disable-next-line no-control-regex
  const unicode = /[^\x00-\x7F]/.test(s);
  const single = unicode ? 70 : 160;
  const multi = unicode ? 67 : 153;
  return s.length <= single ? 1 : Math.ceil(s.length / multi);
}

/** Records what became of a send. */
export function settle(id, { status, error = '', providerId = null, sentAt = false, settledAt = false }) {
  return db
    .prepare(
      `UPDATE sms_messages
          SET status = ?,
              error = ?,
              provider_id = COALESCE(NULLIF(?, ''), provider_id),
              sent_at = CASE WHEN ? THEN datetime('now') ELSE sent_at END,
              settled_at = CASE WHEN ? THEN datetime('now') ELSE settled_at END
        WHERE id = ?
      RETURNING *`,
    )
    .get(status, error, providerId ?? '', sentAt ? 1 : 0, settledAt ? 1 : 0, Number(id));
}

/**
 * The carrier's own verdict, arriving later.
 *
 * This is the half of the truth the send could not know, and the reason the
 * outbox is worth having at all. Looked up by the provider's message id, which
 * is ours only because we stored what they gave us -- nothing in the delivery
 * is trusted to say which message it concerns.
 *
 * A receipt for a message we have no row for is ignored rather than inserted:
 * an endpoint that creates rows from unsolicited deliveries is one that can be
 * filled with invented history by anybody who can reach it.
 */
export function recordReceipt({ providerId, status, error = '' }) {
  if (!providerId) return null;
  // Outbound only: a receipt is about something we sent, and an inbound
  // text's id must never be mistaken for one.
  const row = db
    .prepare(`SELECT * FROM sms_messages WHERE provider_id = ? AND direction = 'out'`)
    .get(String(providerId));
  if (!row) return null;
  // A late 'sent' after a 'delivered' must not walk the row backwards. Telnyx
  // sends message.sent and message.finalized and does not promise an order.
  if (row.status === 'delivered' && status !== 'failed') return row;
  const final = status === 'delivered' || status === 'failed';
  return settle(row.id, { status, error, settledAt: final });
}

/**
 * What Telnyx's delivery status means here.
 *
 * Their vocabulary is wider than ours and most of it is the same answer.
 * Anything not recognised is left alone rather than guessed at -- a status
 * this does not know about must not turn a delivered message into a failed
 * one.
 */
export function fromTelnyxDeliveryStatus(status) {
  switch (String(status ?? '').toLowerCase()) {
    case 'delivered':
      return 'delivered';
    case 'sending_failed':
    case 'delivery_failed':
    case 'delivery_unconfirmed':
    case 'expired':
    case 'failed':
      return 'failed';
    case 'queued':
    case 'sending':
    case 'sent':
      return 'sent';
    default:
      return null;
  }
}

/** Housekeeping. The outbox is a log, and a log nobody prunes fills a disk. */
// Business conversations are left out: they are kept for as long as the
// account chose (services/texting.js, pruneTexting), not the platform's log
// window.
export function pruneSmsMessages(days = 180) {
  return db
    .prepare(
      `DELETE FROM sms_messages WHERE created_at <= datetime('now', ?) AND purpose != 'texting'`,
    )
    .run(`-${Math.max(1, Math.floor(days))} days`).changes;
}
