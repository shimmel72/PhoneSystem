import crypto from 'node:crypto';
import { db } from '../db/index.js';
import { carriesPhi } from './phi.js';

/**
 * Sessions, so that signing out means something.
 *
 * A bearer token is a signature with an expiry, and that is all it is. It
 * cannot be withdrawn: pressing "sign out" throws it away at the client while
 * the server goes on honouring it for the rest of its life, an administrator
 * revoking somebody's access waits on the same clock, and a browser left open
 * at a shared desk stays signed in until the token happens to expire.
 *
 * That last one has a name in the Security Rule -- automatic logoff, 45 CFR
 * 164.312(a)(2)(iii) -- and it cannot be implemented against a stateless token
 * at all, because nothing on the server knows when the person last did
 * anything. So the token names a row, and the row is where the idle clock and
 * the revocation live.
 *
 * The cost is a read per request and a write at most once a minute, against a
 * primary key, on a database already open in the process. The thing bought is
 * that "who is signed in, and since when" has an answer.
 */

/** How long a session may sit untouched before it is over. Minutes; 0 is off. */
const idleMinutes = (raw, fallback) => {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

/**
 * The idle limit for this person.
 *
 * Off by default, because an idle timeout on an ordinary business phone system
 * is a nuisance that buys very little -- and on by default for anyone with
 * access to an account carrying health information, where it is the control
 * the rule actually names. Fifteen minutes is the number every hospital
 * security questionnaire asks for.
 */
export function idleLimitFor(user, audience = 'portal') {
  /*
   * A handset is idle when it is working.
   *
   * An idle timeout asks "has this been left unattended?", and on a console
   * that is a fair question. On a phone in a pocket the answer is yes, always,
   * and it is not evidence of anything: the whole point is that it sits there
   * doing nothing until somebody rings it. Applying the portal's rule to the
   * app signed the softphone out mid-afternoon and the caller heard voicemail.
   *
   * That got worse when the app stopped holding a foreground service open,
   * because a backgrounded app now makes no requests at all -- so nothing
   * touches the session, and the clock runs uninterrupted.
   *
   * Off for the app by default, and separately settable. A deployment that
   * genuinely wants handsets to re-authenticate can set APP_IDLE_MINUTES, and
   * should know it is choosing missed calls: what a phone does after being
   * signed out is nothing.
   *
   * This is deliberately not conditioned on PHI. The control an idle timeout
   * provides is against an unattended screen, and on a phone that is what the
   * device lock is for; the controls that matter for a lost handset --
   * revoking the install, disabling the account, changing the password -- are
   * all checked on every request and are unaffected by this. A deployment that
   * has been asked for automatic logoff by a questionnaire should set
   * APP_IDLE_MINUTES and accept the consequence knowingly, rather than have it
   * arrive as a phone nobody can reach.
   */
  if (audience === 'app') return idleMinutes(process.env.APP_IDLE_MINUTES, 0);

  const global = idleMinutes(process.env.IDLE_MINUTES, 0);
  const phi = idleMinutes(process.env.PHI_IDLE_MINUTES, 15);
  const health = Boolean(user?.tenant_id) && carriesPhi(user.tenant_id);
  if (!health) return global;
  // The stricter of the two, so a deployment that sets a global limit tighter
  // than the PHI one is not loosened by being a PHI account.
  return global > 0 ? Math.min(global, phi) : phi;
}

/** Opens a session and returns its id, which goes on the token as `jti`. */
export function startSession({ user, audience = 'portal', req, mfaOk = true }) {
  const id = crypto.randomBytes(32).toString('hex');
  db.prepare(
    `INSERT INTO sessions (id, actor, actor_id, audience, ip, user_agent, mfa_ok)
     VALUES (?,?,?,?,?,?,?)`,
  ).run(
    id,
    user.is_staff ? 'staff' : 'user',
    user.id,
    audience,
    String(req?.ip ?? '').slice(0, 60),
    String(req?.headers?.['user-agent'] ?? '').slice(0, 200),
    mfaOk ? 1 : 0,
  );
  return id;
}

export const sessionById = (id) =>
  id ? db.prepare('SELECT * FROM sessions WHERE id = ?').get(String(id)) : null;

export function endSession(id, reason = 'signed_out') {
  if (!id) return;
  db.prepare(
    `UPDATE sessions SET ended_at = datetime('now'), ended_reason = ? WHERE id = ? AND ended_at IS NULL`,
  ).run(reason, String(id));
}

/** Ends every live session for one account. Used when a password changes. */
export function endAllSessions({ actor, actorId, reason = 'revoked', except = null }) {
  db.prepare(
    `UPDATE sessions SET ended_at = datetime('now'), ended_reason = ?
      WHERE actor = ? AND actor_id = ? AND ended_at IS NULL AND id IS NOT ?`,
  ).run(reason, actor, actorId, except);
}

/** The second factor has now been presented on this session. */
export const markMfaOk = (id) =>
  db.prepare('UPDATE sessions SET mfa_ok = 1 WHERE id = ?').run(String(id));

const MINUTE = 60 * 1000;

/**
 * Checks a session and stamps it as used.
 *
 * Returns why it is no longer usable, or null when it is fine. The write is
 * throttled to once a minute: the value only has to be accurate to within the
 * idle limit, and a write per request on a busy portal is a write per request
 * for no benefit.
 *
 * SQLite's datetime('now') is UTC with a space in place of the T, so the Z is
 * what makes Date.parse read it as UTC rather than as local time. Without it a
 * server west of Greenwich reads every stamp as hours in the future and never
 * expires anything; east of it, everything is expired at once.
 */
export function touchSession(id, user) {
  const row = sessionById(id);
  if (!row) return 'unknown';
  if (row.ended_at) return row.ended_reason || 'ended';

  // From the session's own row rather than from the caller: the door a session
  // came in by is recorded when it opens, and is not something a later request
  // gets to restate.
  const limit = idleLimitFor(user, row.audience);
  const seen = Date.parse(`${row.last_seen_at}Z`);
  const idleFor = Number.isFinite(seen) ? Date.now() - seen : 0;

  if (limit > 0 && idleFor > limit * MINUTE) {
    endSession(id, 'idle');
    return 'idle';
  }
  if (idleFor > MINUTE) {
    db.prepare(`UPDATE sessions SET last_seen_at = datetime('now') WHERE id = ?`).run(String(id));
  }
  return null;
}

/** What to tell somebody whose session is over, in their words rather than ours. */
export const SESSION_MESSAGES = {
  idle: 'You were signed out after a period of inactivity. Please sign in again.',
  revoked: 'This session was ended by an administrator. Please sign in again.',
  signed_out: 'You are signed out. Please sign in again.',
  password_changed: 'Your password was changed -- please sign in again.',
  unknown: 'Your session predates a security change -- please sign in again.',
  ended: 'This session has ended. Please sign in again.',
};

/** Live sessions for one account, newest first -- for a "where am I signed in" list. */
export const liveSessions = (actor, actorId) =>
  db
    .prepare(
      `SELECT id, audience, ip, user_agent, created_at, last_seen_at
         FROM sessions
        WHERE actor = ? AND actor_id = ? AND ended_at IS NULL
        ORDER BY last_seen_at DESC`,
    )
    .all(actor, actorId);

/**
 * Clears out what is finished.
 *
 * A row per sign-in accumulates, and the ones that ended are of no use after
 * the window in which somebody might ask what happened. Called from the same
 * housekeeping that sweeps the rest of the platform.
 */
export function pruneSessions(days = 90) {
  const { changes } = db
    .prepare(`DELETE FROM sessions WHERE ended_at IS NOT NULL AND ended_at < datetime('now', ?)`)
    .run(`-${Math.max(1, Number(days) || 90)} days`);
  return changes;
}
