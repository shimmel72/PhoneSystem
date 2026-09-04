import crypto from 'node:crypto';

/**
 * A second factor, built on node:crypto rather than on a dependency.
 *
 * TOTP is RFC 6238, which is RFC 4226's HOTP with the counter set to the
 * number of thirty-second steps since the epoch. That is an HMAC, a truncation
 * and a modulo -- about thirty lines -- and every authenticator app in
 * existence implements the same thing. A dependency here would be more code to
 * audit than the algorithm.
 *
 * Two details are the ones people get wrong, and both are load-bearing:
 *
 *   the window. Phone clocks drift and people type slowly, so a code from the
 *   step before or after is accepted. Wider than that starts to matter: each
 *   extra step is another 30 seconds in which a code shoulder-surfed from a
 *   screen still works.
 *
 *   the comparison. Comparing the code with === leaks, through timing, how
 *   many leading digits were right, which turns 10^6 guesses into far fewer.
 *   timingSafeEqual, on equal-length buffers.
 */

// RFC 4648 base32, which is what every authenticator expects in an
// otpauth:// URI. Not base64: the alphabet is deliberately free of the
// characters people misread when they type a secret in by hand.
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(str) {
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of String(str).toUpperCase().replace(/[\s=-]/g, '')) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error('That is not a valid authenticator secret');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/**
 * 160 bits, which is the SHA-1 block size HOTP is defined over and what every
 * authenticator handles without complaint.
 */
export const newSecret = () => base32Encode(crypto.randomBytes(20));

const STEP = 30;

/** One HOTP value, as a zero-padded string of `digits` characters. */
function hotp(secret, counter, digits = 6) {
  const key = base32Decode(secret);
  const buf = Buffer.alloc(8);
  // Counters are well under 2^32 for any date this software will see, but the
  // field is 64 bits and writing only the low half would silently break in
  // 2106. Two writes rather than a BigInt.
  buf.writeUInt32BE(Math.floor(counter / 2 ** 32), 0);
  buf.writeUInt32BE(counter >>> 0, 4);

  const mac = crypto.createHmac('sha1', key).update(buf).digest();
  // Dynamic truncation, RFC 4226 §5.3: the low nibble of the last byte picks
  // where in the digest to read from, so no fixed part of the MAC is ever the
  // whole answer.
  const offset = mac[mac.length - 1] & 0x0f;
  const value =
    ((mac[offset] & 0x7f) << 24) |
    ((mac[offset + 1] & 0xff) << 16) |
    ((mac[offset + 2] & 0xff) << 8) |
    (mac[offset + 3] & 0xff);
  return String(value % 10 ** digits).padStart(digits, '0');
}

/** The code an authenticator is showing right now. */
export const totp = (secret, at = Date.now()) => hotp(secret, Math.floor(at / 1000 / STEP));

/**
 * Whether this is a code for this secret, allowing one step either side.
 *
 * Returns the step it matched rather than true, so a caller can refuse a code
 * that has already been used -- replay inside the same thirty seconds is the
 * one attack a correct TOTP implementation still leaves open.
 */
export function verifyTotp(secret, code, { window = 1, at = Date.now() } = {}) {
  const given = String(code ?? '').replace(/\D/g, '');
  if (given.length !== 6) return null;

  const now = Math.floor(at / 1000 / STEP);
  for (let drift = -window; drift <= window; drift += 1) {
    const expected = hotp(secret, now + drift);
    const a = Buffer.from(expected);
    const b = Buffer.from(given);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return now + drift;
  }
  return null;
}

/**
 * How far out a code is, when it is a real code for this secret and the window
 * refused it anyway.
 *
 * ---------------------------------------------------------------------------
 * Why a rejected code is worth looking at twice
 *
 * TOTP is a clock agreeing with a clock. When the two drift more than a step
 * apart, every code a person types is refused and the failure is
 * indistinguishable from typing the wrong one -- which is exactly how it gets
 * reported: "it says my code is wrong and it is not". Nothing in the sign-in
 * can tell them otherwise, because the check that failed has no vocabulary for
 * "right code, wrong minute".
 *
 * So this searches wider than the window accepts and returns the offset, in
 * steps, for a caller that wants to *say* what happened. It never accepts
 * anything: the code is still refused, and only the sentence changes.
 *
 * Safe to reach only after a real check has already failed, and it is: the
 * search is ten minutes either way, so a guess that lands in it is 41 chances
 * in a million of being told a clock is out rather than that the code was
 * wrong -- and neither answer signs anybody in. What it needs is the secret,
 * which means it only ever has something to say to somebody who already holds
 * the authenticator.
 * ---------------------------------------------------------------------------
 *
 * A positive result means the code was minted *later* than this machine thinks
 * it is now -- the phone is ahead, or this clock is behind.
 */
export function driftSteps(secret, code, { search = 20, at = Date.now() } = {}) {
  const given = String(code ?? '').replace(/\D/g, '');
  if (given.length !== 6) return null;

  const now = Math.floor(at / 1000 / STEP);
  for (let drift = -search; drift <= search; drift += 1) {
    const expected = hotp(secret, now + drift);
    const a = Buffer.from(expected);
    const b = Buffer.from(given);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return drift;
  }
  return null;
}

/** Seconds in a step, for a caller turning a drift into a sentence. */
export const STEP_SECONDS = STEP;

/**
 * The string that goes into a QR code, or is typed in by hand.
 *
 * The label carries the account so somebody with logins at three systems can
 * tell the six digits apart, and the issuer is repeated as a parameter because
 * some apps read one and some the other.
 */
export function otpauthUri({ secret, account, issuer = 'Skyway' }) {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({ secret, issuer, algorithm: 'SHA1', digits: '6', period: '30' });
  return `otpauth://totp/${label}?${params}`;
}

/**
 * Codes for the day the phone is lost, which is the day this feature stops
 * being a convenience and becomes the reason somebody cannot work.
 *
 * Hashed with SHA-256 rather than bcrypt, deliberately: these are 50 bits of
 * randomness each, so there is nothing to slow an attacker down *to* -- the
 * guessing is hopeless either way -- and bcrypt would mean up to ten slow
 * hashes on every sign-in that used one. Passwords are a different problem
 * because people choose them.
 */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no I, L, O, 0, 1

export function newBackupCodes(count = 10) {
  const codes = [];
  for (let i = 0; i < count; i += 1) {
    const bytes = crypto.randomBytes(10);
    let code = '';
    for (const b of bytes) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
    // Grouped for reading aloud down a telephone, which is how one of these
    // is actually used.
    codes.push(`${code.slice(0, 5)}-${code.slice(5)}`);
  }
  return codes;
}

export const hashBackupCode = (code) =>
  crypto.createHash('sha256').update(String(code).toUpperCase().replace(/[^A-Z0-9]/g, '')).digest('hex');

/**
 * Spends one backup code, returning what is left.
 *
 * Single use is the whole point: a code written on a card in a drawer that
 * goes on working is a password with extra steps.
 */
export function spendBackupCode(hashes, code) {
  const wanted = hashBackupCode(code);
  const kept = [];
  let found = false;
  for (const h of hashes) {
    // No early exit and no break: every entry is compared, so the time taken
    // does not say which one matched.
    const hit =
      !found &&
      h.length === wanted.length &&
      crypto.timingSafeEqual(Buffer.from(h), Buffer.from(wanted));
    if (hit) found = true;
    else kept.push(h);
  }
  return { found, remaining: kept };
}
