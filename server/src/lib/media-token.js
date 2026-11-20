import crypto from 'node:crypto';
import { JWT_SECRET } from '../middleware/auth.js';

/**
 * Short-lived tokens for fetching stored call audio.
 *
 * A browser cannot put an Authorization header on an <audio> element's
 * request, so the credential has to travel in the URL -- which means it must
 * be worth as little as possible if it leaks into a log, a Referer or
 * somebody's history. So a token is:
 *
 *   - bound to one *kind* of media and one id, so a recording token cannot
 *     open a voicemail and vice versa
 *   - bound to one user, and re-checked against their current permissions
 *     when it is redeemed
 *   - valid for two minutes
 *   - signed with a key *derived* from the session secret rather than the
 *     secret itself, so a media token cannot be replayed as a session bearer
 *     token and a session token cannot be used to fetch audio
 *
 * Shared by recordings and voicemail deliberately: two implementations of
 * this would be two chances to get it subtly wrong, and the second one never
 * gets the same scrutiny as the first.
 */

const TTL_SECONDS = 120;

/**
 * Per-kind key. Deriving from the kind rather than putting it in the payload
 * means a token for the wrong kind fails the signature check outright, with
 * no branch left to forget.
 */
const keyFor = (kind) =>
  crypto.createHash('sha256').update(`${JWT_SECRET}/media-playback/v1/${kind}`).digest();

const b64 = (buf) => Buffer.from(buf).toString('base64url');

/**
 * `viewer` is who asked: the signed-in account (req.user), or a bare id for
 * a link nobody in particular holds. The account's *table* goes into the
 * token with its id, because staff and customers are numbered separately --
 * staff 3 and user 3 are different people -- and a link minted for one was
 * being checked, when it was used, against whichever customer happened to
 * share the number.
 */
export function mediaToken(kind, id, viewer, ttlSeconds = TTL_SECONDS) {
  const who = viewer && typeof viewer === 'object' ? `${viewer.is_staff ? 's' : 'u'}${Number(viewer.id)}` : `u${Number(viewer)}`;
  const payload = `${Number(id)}.${who}.${Math.floor(Date.now() / 1000) + ttlSeconds}`;
  const sig = crypto.createHmac('sha256', keyFor(kind)).update(payload).digest();
  return `${b64(payload)}.${b64(sig)}`;
}

/** Returns { id, userId, staff } or null. Never throws on malformed input. */
export function verifyMediaToken(kind, token, expectedId) {
  try {
    const [body, sig] = String(token ?? '').split('.');
    if (!body || !sig) return null;
    const payload = Buffer.from(body, 'base64url').toString('utf8');
    const expected = crypto.createHmac('sha256', keyFor(kind)).update(payload).digest();
    const given = Buffer.from(sig, 'base64url');
    if (given.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(given, expected)) return null;

    const [rawId, who, rawExp] = payload.split('.');
    const m = /^([su])(\d+)$/.exec(who ?? '');
    const id = Number(rawId);
    const exp = Number(rawExp);
    // A link from before the table was recorded has no letter. It is two
    // minutes old at most, and is refused rather than guessed at.
    if (!m || !Number.isFinite(id) || !Number.isFinite(exp)) return null;
    if (exp < Math.floor(Date.now() / 1000)) return null;
    // A valid signature for a *different* item is still a no: the token is a
    // key to one door.
    if (Number(expectedId) !== id) return null;
    return { id, userId: Number(m[2]), staff: m[1] === 's' };
  } catch {
    return null;
  }
}

export const TOKEN_TTL_SECONDS = TTL_SECONDS;

/**
 * Parses a Range header. `bytes=0-1023`, or `bytes=-500` for the last 500.
 * Returns null for absent, malformed or unsatisfiable ranges, which the
 * caller serves as a normal 200.
 */
export function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header ?? '').trim());
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  if (rawStart === '' && rawEnd === '') return null;

  let start = rawStart === '' ? size - Number(rawEnd) : Number(rawStart);
  let end = rawStart === '' ? size - 1 : rawEnd === '' ? size - 1 : Number(rawEnd);
  start = Math.max(0, start);
  end = Math.min(size - 1, end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return null;
  return { start, end };
}
