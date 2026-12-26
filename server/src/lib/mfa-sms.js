import crypto from 'node:crypto';
import { signInName } from '../services/branding.js';
import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { sendSms, toE164 } from '../services/sms.js';
import { smsProvider } from '../services/sms-provider.js';
import { mfaRequirement } from '../middleware/auth.js';

/**
 * A second factor sent as a text.
 *
 * Asked for, and worth being straight about before writing a line of it:
 * **this is weaker than the authenticator app**, and not by a little. A TOTP
 * secret lives on a device somebody physically holds. A phone number lives at
 * a carrier, and a carrier will hand it to whoever convinces a shop assistant
 * they are you -- which is a SIM swap, costs an attacker a fake ID and twenty
 * minutes, and is the single most common way a texted second factor is
 * defeated. NIST has discouraged SMS as an out-of-band authenticator since
 * 2016 for exactly this reason.
 *
 * So it goes in as an *additional channel*, never as a replacement:
 *
 *   - Anybody may enrol a mobile and use it, because a second factor people
 *     will actually turn on beats a stronger one they will not, and a texted
 *     code is enormously better than a password alone.
 *
 *   - An account that is *required* to have a second factor -- one that can
 *     reach health information, or staff under MFA_REQUIRE_STAFF -- must have
 *     the authenticator. SMS may sit beside it. See requiresStrongFactor().
 *     Letting a SIM swap open a PHI account would be trading a HIPAA control
 *     for a convenience.
 *
 * ---------------------------------------------------------------------------
 * The other thing a texted code is, which is a bill
 * ---------------------------------------------------------------------------
 *
 * Every send costs money, and an endpoint that sends one on request is the
 * shape of SMS pumping fraud: drive millions of messages to a range you earn
 * a share of. Four things stop that here, and all four are load-bearing.
 *
 *   The number is never taken from the request. A login code goes to the
 *   number already stored on the account and verified, full stop. Nothing an
 *   attacker types decides where a message goes.
 *
 *   Sending requires the password. Codes are sent on a half-signed-in session,
 *   so somebody has already got past bcrypt to cost us a message.
 *
 *   North America only, in services/sms.js, which is where nearly all of the
 *   fraudulent termination revenue is not.
 *
 *   A cooldown and a daily cap per account, below. "Resend" clicked forty
 *   times is a person being impatient; it is also forty messages.
 */

/** How long a texted code is good for. */
const TTL_MINUTES = () => Math.max(1, Number(process.env.MFA_SMS_TTL_MINUTES || 10));

/**
 * How many wrong answers a code survives.
 *
 * This is what makes six digits a factor rather than a formality. A million
 * combinations is unguessable by a person and about four minutes of work for a
 * script, so a code that could be tried at indefinitely inside its ten-minute
 * life would be no better than a shorter password.
 */
const MAX_ATTEMPTS = () => Math.max(1, Number(process.env.MFA_SMS_MAX_ATTEMPTS || 5));

/** The shortest gap between two texts to one person. */
const RESEND_SECONDS = () => Math.max(0, Number(process.env.MFA_SMS_RESEND_SECONDS || 60));

/** How many texts one account may cause in a day. */
const DAILY_LIMIT = () => Math.max(1, Number(process.env.MFA_SMS_DAILY_LIMIT || 10));

const actorOf = (user) => (user.is_staff ? 'staff' : 'user');
const sha = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

/**
 * Six digits, from the CSPRNG.
 *
 * `crypto.randomInt` and not `Math.random()`, which is a fast non-cryptographic
 * generator whose internal state can be recovered from a handful of outputs --
 * and the outputs here are handed to whoever asked for a code. Padded, because
 * dropping a leading zero would both leak that this happened and shrink the
 * space by a tenth.
 */
export const newCode = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');

/**
 * Whether this account's second factor has to be the strong kind.
 *
 * Delegates to mfaRequirement() rather than restating it, and that is the
 * point: the two rules are the same rule. An account that is *made* to have a
 * second factor is one where a SIM swap would be a breach, so it is exactly
 * the account that may not lean on a texted code. When this file first
 * mirrored the logic by hand it was a copy of a rule that then changed
 * underneath it -- the requirement went platform-wide and this stayed reading
 * MFA_REQUIRE_STAFF, so it would have quietly let a texted code stand alone
 * for everybody.
 *
 * `phi` is still accepted so a caller that has already looked it up need not
 * look again, and is now only an override upward.
 */
export function requiresStrongFactor(user, { phi = false } = {}) {
  if (phi) return true;
  return mfaRequirement(user).required;
}

/** Whether texting a code is possible at all on this deployment. */
export const smsFactorAvailable = () =>
  String(process.env.MFA_SMS || 'true').toLowerCase() !== 'false' && smsProvider().configured;

/** Where this person's codes go, and null when there is nowhere to send one. */
export function factorNumber(user) {
  return user?.mfa_sms_enabled && user?.mfa_sms_number ? String(user.mfa_sms_number) : null;
}

/**
 * How the number is shown back to the person it belongs to.
 *
 * Last four digits only, on the screen and in every audit line. Somebody
 * choosing between "text me" and "use the app" needs to recognise their own
 * handset, and the last four does that; printing the whole number would put it
 * on any screen an attacker with a stolen session can reach, which is a shopping
 * list for the SIM swap this whole file is worried about.
 */
export const maskNumber = (e164) => {
  const s = String(e164 ?? '');
  return s.length >= 4 ? `••• ••• ${s.slice(-4)}` : '';
};

/** Every live code for this person and purpose, spent. */
function supersede(actor, actorId, purpose, reason = 'superseded') {
  return db
    .prepare(
      `UPDATE mfa_codes SET consumed_at = datetime('now'), spent_reason = ?
        WHERE actor = ? AND actor_id = ? AND purpose = ? AND consumed_at IS NULL`,
    )
    .run(reason, actor, actorId, purpose).changes;
}

/** How many codes this account has caused to be texted in the last day. */
export const sentTodayFor = (user) =>
  db
    .prepare(
      `SELECT count(*) AS n FROM mfa_codes
        WHERE actor = ? AND actor_id = ? AND created_at >= datetime('now','-1 day')`,
    )
    .get(actorOf(user), user.id).n;

/**
 * Texts a code, and stores only its digest.
 *
 * `to` is accepted for enrolment, where the whole point is proving a number
 * the person just typed, and is **ignored for a login code** -- that goes to
 * the verified number on the account and nowhere else. The two purposes are
 * one function because the code, the storage and the spending are identical;
 * they differ only in where the message may go, and that difference is worth
 * having in one visible place rather than duplicated.
 */
export async function sendCode({ user, purpose, to = null, tenantId = null }) {
  if (!smsFactorAvailable()) {
    throw new HttpError(503, 'Texting codes is not available on this platform.');
  }
  const actor = actorOf(user);

  const destination = purpose === 'enrol' ? to : factorNumber(user);
  if (!destination) {
    throw new HttpError(
      409,
      purpose === 'enrol'
        ? 'No mobile number was given.'
        : 'This account has no verified mobile number to text a code to.',
    );
  }
  const parsed = toE164(destination);
  if (!parsed.ok) throw new HttpError(422, parsed.reason);

  // Both limits are checked before a code is generated, so a refused send
  // leaves no row and does not spend the live code somebody is already
  // holding -- a resend that is throttled must not invalidate the code the
  // person is in the middle of typing.
  const recent = db
    .prepare(
      `SELECT created_at, (strftime('%s','now') - strftime('%s', created_at)) AS age
         FROM mfa_codes
        WHERE actor = ? AND actor_id = ? AND purpose = ?
        ORDER BY id DESC LIMIT 1`,
    )
    .get(actor, user.id, purpose);
  const gap = RESEND_SECONDS();
  if (recent && recent.age < gap) {
    const wait = Math.max(1, gap - recent.age);
    throw new HttpError(429, `A code was just sent. Try again in ${wait} second${wait === 1 ? '' : 's'}.`);
  }

  if (sentTodayFor(user) >= DAILY_LIMIT()) {
    throw new HttpError(
      429,
      'Too many codes have been texted to this account today. Use your authenticator app or a ' +
        'backup code, or try again tomorrow.',
    );
  }

  const code = newCode();
  supersede(actor, user.id, purpose);

  // Sent first, stored second. A row written before the send would leave a
  // live code on the account when the carrier refuses -- and the next attempt
  // would then be inside the resend cooldown for a code nobody ever received.
  const message = await sendSms({
    tenantId,
    to: parsed.number,
    text: `${code} is your ${signInName(user)} verification code. It expires in ${TTL_MINUTES()} minutes. We will never ask you for it.`,
    purpose: 'mfa',
    // Never the code itself. The outbox is readable by anybody who can read
    // the database, and a live second factor sitting in it -- and in every
    // backup taken during its ten minutes -- would undo the point of hashing
    // it in the row next door.
    redactAs: `A ${TTL_MINUTES()}-minute verification code (not stored)`,
  });

  const row = db
    .prepare(
      `INSERT INTO mfa_codes (actor, actor_id, purpose, code_hash, to_number, sms_id, expires_at)
       VALUES (?,?,?,?,?,?, datetime('now', ?)) RETURNING id, expires_at`,
    )
    .get(actor, user.id, purpose, sha(code), parsed.number, message?.id ?? null, `+${TTL_MINUTES()} minutes`);

  return {
    id: row.id,
    to: parsed.number,
    masked: maskNumber(parsed.number),
    expires_at: row.expires_at,
    expires_in_minutes: TTL_MINUTES(),
    sms_id: message?.id ?? null,
  };
}

/**
 * Is this the code we texted?
 *
 * Every way of failing returns the same shape and the caller reports one
 * message for all of them, deliberately. "That code has expired" and "that
 * code is wrong" told apart at the form is a way to learn whether a guess was
 * close, and there is nothing a person does differently on hearing one rather
 * than the other -- they ask for another code either way.
 *
 * A wrong answer costs an attempt whether or not there was a live code, so
 * the row cannot be probed for free.
 */
export function verifyCode({ user, code, purpose }) {
  const actor = actorOf(user);
  const given = String(code ?? '').replace(/\D/g, '');

  const row = db
    .prepare(
      `SELECT *, (expires_at <= datetime('now')) AS expired
         FROM mfa_codes
        WHERE actor = ? AND actor_id = ? AND purpose = ? AND consumed_at IS NULL
        ORDER BY id DESC LIMIT 1`,
    )
    .get(actor, user.id, purpose);
  if (!row) return { ok: false, reason: 'no code' };

  if (row.expired) {
    db.prepare(`UPDATE mfa_codes SET consumed_at = datetime('now'), spent_reason = 'expired' WHERE id = ?`)
      .run(row.id);
    return { ok: false, reason: 'expired' };
  }

  const attempts = row.attempts + 1;
  db.prepare('UPDATE mfa_codes SET attempts = ? WHERE id = ?').run(attempts, row.id);

  const want = Buffer.from(row.code_hash, 'hex');
  const got = Buffer.from(sha(given), 'hex');
  const matched =
    given.length === 6 && want.length === got.length && crypto.timingSafeEqual(want, got);

  if (!matched) {
    if (attempts >= MAX_ATTEMPTS()) {
      // Spent, not merely counted. A code that survives its attempt limit is
      // not attempt-limited.
      db.prepare(
        `UPDATE mfa_codes SET consumed_at = datetime('now'), spent_reason = 'too many attempts' WHERE id = ?`,
      ).run(row.id);
      return { ok: false, reason: 'too many attempts', exhausted: true };
    }
    return { ok: false, reason: 'wrong', left: MAX_ATTEMPTS() - attempts };
  }

  db.prepare(`UPDATE mfa_codes SET consumed_at = datetime('now'), spent_reason = 'used' WHERE id = ?`)
    .run(row.id);
  return { ok: true, to: row.to_number };
}

/** Turns the channel off, and forgets the number with it. */
export function forgetNumber(user) {
  const table = user.is_staff ? 'staff' : 'users';
  db.prepare(
    `UPDATE ${table} SET mfa_sms_number = '', mfa_sms_enabled = 0, mfa_sms_verified_at = NULL WHERE id = ?`,
  ).run(user.id);
  // Any code in flight to the old handset is worthless now, and leaving it
  // live would mean a number removed after a SIM swap still had ten minutes
  // of usable second factor behind it.
  supersede(actorOf(user), user.id, 'login', 'number removed');
  supersede(actorOf(user), user.id, 'enrol', 'number removed');
}

/** Housekeeping: codes nobody can use. */
export function pruneMfaCodes(days = 30) {
  return db
    .prepare(`DELETE FROM mfa_codes WHERE created_at <= datetime('now', ?)`)
    .run(`-${Math.max(1, Math.floor(days))} days`).changes;
}
