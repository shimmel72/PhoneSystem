import crypto from 'node:crypto';
import { db } from '../db/index.js';

/**
 * "Don't ask for a code on this browser again."
 *
 * A second factor that is demanded on every sign-in of every day is a second
 * factor people turn off, or write on a sticky note beside the screen. So a
 * browser can be remembered -- and the whole question is what exactly is being
 * remembered, because the lazy version of this feature is a long-lived cookie
 * that *is* a login, and that is strictly worse than having no second factor
 * at all.
 *
 * What is stored here is not a session and not a bearer credential. It is a
 * token presented *alongside the password* at sign-in, which converts
 * "password correct" into "second factor satisfied" for one browser. On its
 * own it opens nothing: no route accepts it, it cannot be exchanged for a
 * session, and somebody who steals it still needs the password. It is worth
 * one factor, which is exactly what an authenticator app on a stolen phone is
 * worth, and considerably less than a stolen session token.
 *
 * Three consequences of that framing, all of them deliberate:
 *
 * *Split token, hashed half.* The value handed out is `id.secret`. Only `id`
 * is stored; the secret is stored as a SHA-256 digest. So this table is not a
 * list of working credentials, and reading the database does not sign anybody
 * in. (SHA-256 rather than bcrypt: the secret is 256 bits of CSPRNG output,
 * not a human-chosen password, so there is no dictionary to slow down -- and
 * sign-in should not pay a KDF for a value that cannot be guessed.)
 *
 * *Expiry is checked at sign-in only.* A remembered browser that goes past
 * thirty days does not have its session torn down mid-afternoon; the person
 * carries on working and is asked for a code the next time they sign in. That
 * is the behaviour asked for, and it is also the right one: the trust token
 * answers a question about *authentication*, which happens once, and killing a
 * live session is a question about *authorisation*, which is what the session
 * table and its idle clock already handle.
 *
 * *Issuing one never disturbs anything else.* Remembering a second browser
 * does not evict the first, and re-remembering an expired one does not sign
 * out the session that is running. Nothing in here writes to `sessions`.
 */

/** How long a remembered browser stays remembered. */
export const TRUST_DAYS = Math.max(1, Number(process.env.MFA_TRUST_DAYS || 30));

/**
 * How many browsers one person may have remembered at once.
 *
 * A cap rather than none, because every live row is a standing waiver of the
 * second factor and an uncapped list is one nobody reviews. When it is
 * reached the oldest is dropped -- the alternative, refusing to remember the
 * browser somebody is sitting at, teaches people to expect the feature not to
 * work.
 */
const MAX_PER_ACTOR = Math.max(1, Number(process.env.MFA_TRUST_MAX || 10));

const actorOf = (user) => (user.is_staff ? 'staff' : 'user');
const sha = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

/**
 * A short, honest description of the browser, for the list people revoke from.
 *
 * Not parsed into a pretty "Chrome on macOS": a wrong guess about somebody's
 * device in a security list is worse than the raw string, because the point of
 * the list is recognising the one entry that is not yours.
 */
const labelFor = (req) => String(req?.get?.('user-agent') ?? '').slice(0, 200);

/**
 * Remembers this browser, and hands back the only copy of the token.
 *
 * Called after a *successful* second factor and never instead of one. The
 * caller must have just verified a TOTP code or spent a backup code -- issuing
 * one of these on the strength of a password alone would turn the feature into
 * a way of skipping the thing it is supposed to be shortcutting.
 */
export function rememberDevice({ user, req = null, days = TRUST_DAYS }) {
  const actor = actorOf(user);
  const id = crypto.randomBytes(16).toString('hex');
  const secret = crypto.randomBytes(32).toString('hex');

  db.prepare(
    `INSERT INTO trusted_devices (id, actor, actor_id, secret_hash, ip, user_agent, expires_at)
     VALUES (?,?,?,?,?,?, datetime('now', ?))`,
  ).run(id, actor, user.id, sha(secret), String(req?.ip ?? ''), labelFor(req), `+${Math.floor(days)} days`);

  // Oldest first, so the cap drops the browser least recently trusted rather
  // than the one being set up right now.
  const live = db
    .prepare(
      `SELECT id FROM trusted_devices
        WHERE actor = ? AND actor_id = ? AND revoked_at IS NULL
        ORDER BY created_at DESC, rowid DESC`,
    )
    .all(actor, user.id);
  for (const row of live.slice(MAX_PER_ACTOR)) {
    revoke(row.id, 'replaced by a newer remembered device');
  }

  return `${id}.${secret}`;
}

/**
 * Does this token stand in for the second factor right now?
 *
 * Everything that can be wrong with it is the same answer -- no -- and
 * deliberately so. Telling a caller that a token was recognised but has
 * expired, or belongs to somebody else, hands an attacker a way to test tokens
 * against the sign-in form. The person on the other end sees a code prompt
 * either way, which is the correct outcome for every one of these cases.
 */
export function deviceIsTrusted({ user, token, req = null }) {
  if (!token || typeof token !== 'string') return false;
  const [id, secret] = token.split('.');
  if (!id || !secret) return false;

  const row = db.prepare('SELECT * FROM trusted_devices WHERE id = ?').get(id);
  if (!row) return false;
  if (row.actor !== actorOf(user) || row.actor_id !== user.id) return false;
  if (row.revoked_at) return false;

  // Timing-safe, because the digests are the same length and the comparison is
  // against a value an attacker supplies.
  const want = Buffer.from(row.secret_hash, 'hex');
  const got = Buffer.from(sha(secret), 'hex');
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return false;

  // Expiry is read here and nowhere else. A session already running is not
  // touched by this being past -- the person finishes what they are doing and
  // is asked for a code at their next sign-in.
  const expired = db
    .prepare(`SELECT (expires_at <= datetime('now')) AS gone FROM trusted_devices WHERE id = ?`)
    .get(id);
  if (expired?.gone) {
    revoke(id, 'expired');
    return false;
  }

  db.prepare(
    `UPDATE trusted_devices SET last_used_at = datetime('now'), ip = ? WHERE id = ?`,
  ).run(String(req?.ip ?? row.ip ?? ''), id);
  return true;
}

/** One browser, forgotten. */
export function revoke(id, reason = 'revoked') {
  db.prepare(
    `UPDATE trusted_devices SET revoked_at = datetime('now'), revoked_reason = ?
      WHERE id = ? AND revoked_at IS NULL`,
  ).run(reason, id);
}

/**
 * Every remembered browser, forgotten.
 *
 * Called when the second factor is turned off, when the password changes, and
 * when an administrator revokes somebody's access -- each of which is a person
 * saying the previous state of trust no longer holds. Forgetting the browsers
 * and leaving the sessions alone would be half a job in one direction; the
 * callers pair it with `endAllSessions` where that is what they mean.
 */
export function forgetAllDevices(user, reason = 'revoked') {
  const info = db
    .prepare(
      `UPDATE trusted_devices SET revoked_at = datetime('now'), revoked_reason = ?
        WHERE actor = ? AND actor_id = ? AND revoked_at IS NULL`,
    )
    .run(reason, actorOf(user), user.id);
  return info.changes;
}

/**
 * What somebody sees on their own security page.
 *
 * Live rows only, and never the secret -- there is no secret to show, which is
 * the point. `expires_at` is included because "remembered until" is the fact
 * that makes the feature comprehensible: without it, being asked for a code
 * one morning after weeks of not being asked reads as a bug.
 */
export function listDevices(user) {
  return db
    .prepare(
      `SELECT id, user_agent AS label, ip, created_at, last_used_at, expires_at,
              (expires_at <= datetime('now')) AS expired
         FROM trusted_devices
        WHERE actor = ? AND actor_id = ? AND revoked_at IS NULL
        ORDER BY created_at DESC, rowid DESC`,
    )
    .all(actorOf(user), user.id)
    .map((row) => ({ ...row, expired: Boolean(row.expired) }));
}

/** Housekeeping: rows nobody can use and nobody is looking at. */
export function pruneTrustedDevices(days = 90) {
  return db
    .prepare(
      `DELETE FROM trusted_devices
        WHERE (revoked_at IS NOT NULL AND revoked_at <= datetime('now', ?))
           OR (expires_at <= datetime('now', ?))`,
    )
    .run(`-${days} days`, `-${days} days`).changes;
}
