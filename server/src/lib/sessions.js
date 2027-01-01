import crypto from 'node:crypto';
import { db } from '../db/index.js';
import { carriesPhi } from './phi.js';
import { signOutInstallsOf, signOutUnheldInstalls } from './mobile.js';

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
 * **On by default now, at an hour.** It used to be off, on the reasoning that
 * an idle timeout on an ordinary business phone system is a nuisance that buys
 * very little -- and that was half right. What it missed is where these
 * consoles actually sit: on a shared desk in a back office, or on a reception
 * machine that a dozen people walk past. A signed-in portal on one of those is
 * every extension, every recording and every invoice, and "nobody touched it
 * for an hour" is decent evidence that the person who signed in has gone.
 *
 * An hour rather than fifteen minutes, because the failure of a timeout that
 * is too tight is not inconvenience -- it is that somebody turns it off, or
 * stops using the portal and rings support instead. Fifteen is right where the
 * rule names it and wrong as a default for a receptionist adding an extension
 * between calls.
 *
 * `IDLE_MINUTES=0` turns it off, and a deployment that wants that can say so.
 */
/**
 * The doors a handset comes in by.
 *
 * Two of them, and missing one is how this was wrong: the softphone signs in
 * at /auth/mobile/login, which stamps 'mobile', while /auth/app/login stamps
 * 'app'. Checking only 'app' left the phone people actually carry on the
 * portal's clock -- the exact thing the split was for -- and nothing failed,
 * because a shorter session looks like a working one until it ends.
 *
 * Declared here rather than in middleware/auth.js because that file already
 * imports this one, and the other direction would close a cycle.
 */
export const HANDSET_AUDIENCES = new Set(['app', 'mobile']);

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
  if (HANDSET_AUDIENCES.has(audience)) return idleMinutes(process.env.APP_IDLE_MINUTES, 0);

  const global = idleMinutes(process.env.IDLE_MINUTES, 60);
  const phi = idleMinutes(process.env.PHI_IDLE_MINUTES, 15);
  const health = Boolean(user?.tenant_id) && carriesPhi(user.tenant_id);
  if (!health) return global;
  // The stricter of the two, so a deployment that sets a global limit tighter
  // than the PHI one is not loosened by being a PHI account.
  return global > 0 ? Math.min(global, phi) : phi;
}

/**
 * The longest a session may live, however busy it is.
 *
 * The idle clock answers "has this been left unattended". This answers a
 * different question that nothing was asking: **how long may somebody stay
 * signed in on the strength of one authentication?** Without it, a console
 * that is clicked once an hour is never idle and never ends -- so a browser on
 * a machine that changed hands, or a session opened before somebody's access
 * was meant to be reviewed, simply carries on.
 *
 * It looked as though the token's own expiry covered this, and that is exactly
 * the kind of coverage worth being suspicious of: it is a side effect rather
 * than a decision. Raise TOKEN_TTL for any reason -- a complaint about being
 * signed out mid-afternoon is the usual one -- and the absolute ceiling moves
 * with it, silently, because nothing else was holding one.
 *
 * Twelve hours on the portal, which is a shift. The app is deliberately far
 * longer: what a softphone does after being signed out is miss calls, and
 * re-authenticating a handset is a person finding their password rather than
 * clicking through a form they were already looking at.
 */
const MAX_HOURS = () => {
  const raw = Number(process.env.SESSION_MAX_HOURS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 12;
};

const APP_MAX_HOURS = () => {
  const raw = Number(process.env.APP_SESSION_MAX_HOURS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 24 * 180;
};

/*
 * BOTH handset doors, which is the third time this exact thing has been wrong.
 *
 * The softphone signs in at /auth/mobile/login and its session is stamped
 * 'mobile'; /auth/app/login stamps 'app'. A check written against 'app' alone
 * therefore misses the phone people actually carry, and misses it silently --
 * the setting reads as generous, the code reads as correct, and the handset
 * gets the console's twelve hours.
 *
 * The token TTL had it. The idle clock had it. This had it too, and it is the
 * one that cannot be dodged by the app being busy: an active session is ended
 * anyway when the ceiling passes. So a phone signed in yesterday morning was
 * signed out by the evening however many calls it took.
 *
 * HANDSET_AUDIENCES exists so there is one answer to "is this a phone", and
 * every one of the three now asks it. See the sweep in app-session-life.test.js,
 * which walks the whole policy surface rather than the cases somebody thought
 * of.
 */
export const maxLifetimeFor = (audience = 'portal') =>
  HANDSET_AUDIENCES.has(audience) ? APP_MAX_HOURS() : MAX_HOURS();

/** Opens a session and returns its id, which goes on the token as `jti`. */
export function startSession({ user, audience = 'portal', req, mfaOk = false, passwordDue = false }) {
  const id = crypto.randomBytes(32).toString('hex');
  db.prepare(
    `INSERT INTO sessions (id, actor, actor_id, audience, ip, user_agent, mfa_ok, password_due)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    user.is_staff ? 'staff' : 'user',
    user.id,
    audience,
    String(req?.ip ?? '').slice(0, 60),
    String(req?.headers?.['user-agent'] ?? '').slice(0, 200),
    mfaOk ? 1 : 0,
    // A web page of their own that has yet to be given a password of its own:
    // see owesPassword in lib/personal-portal.js.
    passwordDue ? 1 : 0,
  );
  return id;
}

export const sessionById = (id) =>
  id ? db.prepare('SELECT * FROM sessions WHERE id = ?').get(String(id)) : null;

/**
 * An app install goes with the session it was signed in by.
 *
 * Every way a session ends comes through here -- signing out, an
 * administrator or the person ending it, a password change, the idle clock and
 * the ceiling (touchSession), a token that ran out (middleware/auth.js), the
 * sweep of the ones nobody asked about (sweepHandsetSessions) -- so this is
 * the one place a handset's install can be told. What it is told is in
 * signOutInstallsOf() in lib/mobile.js: the install is signed out as
 * /mobile/logout signs it out, because the session that app held is over.
 *
 * The session is ended whatever happens to the install. If signing it out
 * fails, the sweep finds it again within the hour: it signs out every
 * install whose session has ended.
 */
function releaseInstalls(ids) {
  if (ids.length === 0) return;
  try {
    signOutInstallsOf(ids);
  } catch (err) {
    console.error(`[sessions] could not sign out the app installs of ${ids.length} ended session(s): ${err.message}`);
  }
}

export function endSession(id, reason = 'signed_out') {
  if (!id) return;
  const { changes } = db
    .prepare(`UPDATE sessions SET ended_at = datetime('now'), ended_reason = ? WHERE id = ? AND ended_at IS NULL`)
    .run(reason, String(id));
  if (changes > 0) releaseInstalls([String(id)]);
}

/**
 * Ends every live session for one account. Used when a password changes.
 *
 * One that had run out already is from now on one that was ended, too. A page
 * whose session ran out keeps its browser phone connected for half an hour after
 * a 911 call, and one that somebody ended does not (web/src/lib/api.ts).
 *
 * A browser that places calls for them is not a session and goes all the same,
 * with any code to connect another (lib/calling-browsers.js), also where the
 * session asking is kept: "everywhere else" is meant to be everywhere.
 */
export function endAllSessions({ actor, actorId, reason = 'revoked', except = null }) {
  if (actor === 'user') {
    db.prepare('DELETE FROM calling_browsers WHERE user_id = ?').run(actorId);
    db.prepare('DELETE FROM calling_browser_codes WHERE user_id = ?').run(actorId);
  }
  const ended = db
    .prepare(
      `UPDATE sessions SET ended_at = datetime('now'), ended_reason = ?
        WHERE actor = ? AND actor_id = ? AND ended_at IS NULL AND id IS NOT ?
        RETURNING id`,
    )
    .all(reason, actor, actorId, except)
    .map((row) => row.id);
  db.prepare(
    `UPDATE sessions SET ended_reason = ?
      WHERE actor = ? AND actor_id = ? AND ended_reason IN ('idle', 'expired') AND ended_at > datetime('now', '-1 day') AND id IS NOT ?`,
  ).run(reason, actor, actorId, except);
  releaseInstalls(ended);
}

/** The second factor has now been presented on this session. */
export const markMfaOk = (id) =>
  db.prepare('UPDATE sessions SET mfa_ok = 1 WHERE id = ?').run(String(id));

/**
 * The text or backup code of a login that still has to set up an app was
 * given. Not signed in by it: it may now add the app, and nothing else.
 */
export const markFactorShown = (id) =>
  db.prepare('UPDATE sessions SET factor_shown = 1 WHERE id = ?').run(String(id));

const MINUTE = 60 * 1000;

/**
 * Checks a session and stamps it as used.
 *
 * `renew: false` is for what an open page asks by itself, on a timer. It is
 * checked like any other request and is not evidence that anybody is there,
 * so it does not put the idle clock back: a page left open all night would
 * otherwise stay signed in all night.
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
export function touchSession(id, user, { renew = true } = {}) {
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

  // And the ceiling, checked whether or not anything has been idle. This is
  // the one an active session cannot dodge by being used: a console clicked
  // once an hour is never idle, and without this it never ends either.
  //
  // Checked after the idle clock so that a session which is both stale and old
  // is reported as idle, which is the more useful of the two answers to the
  // person reading it -- "you were away" rather than "time's up".
  const maxHours = maxLifetimeFor(row.audience);
  const born = Date.parse(`${row.created_at}Z`);
  if (maxHours > 0 && Number.isFinite(born) && Date.now() - born > maxHours * 60 * MINUTE) {
    endSession(id, 'expired');
    return 'expired';
  }
  if (renew && idleFor > MINUTE) {
    db.prepare(`UPDATE sessions SET last_seen_at = datetime('now') WHERE id = ?`).run(String(id));
  }
  return null;
}

/**
 * Handset sessions that are over although nobody has asked.
 *
 * touchSession() ends a session when a request finds it idle or past its
 * ceiling, and for a browser that is enough: a console nobody uses makes no
 * requests and does no harm. A phone is the other way round. Signed in, it is
 * woken by a push for every call to its line, whether or not anything has
 * been asked of the portal in months -- so a session past its limits, on a
 * phone that has not opened the app since, went on being rung.
 *
 * So once an hour every live handset session is put through the same check a
 * request would put it through, without counting as a use of it, and the ones
 * that are over are ended -- and their installs with them (releaseInstalls).
 * Then any install still held by a session that ended is signed out, for the
 * case where that failed at the time, and so is any install from before
 * installs knew their session whose holder is signed in on no handset at all
 * (signOutUnheldInstalls in lib/mobile.js).
 *
 * Handsets only. A browser's session that ran out is refused at its next
 * request as it always was, and ending it sooner would change what the
 * portal's own screens say about it for nothing.
 */
export function sweepHandsetSessions() {
  const doors = [...HANDSET_AUDIENCES];
  const live = db
    .prepare(`SELECT id FROM sessions WHERE ended_at IS NULL AND audience IN (${doors.map(() => '?').join(',')})`)
    .all(...doors);
  let ended = 0;
  // No person is needed to judge a handset's session: idleLimitFor answers
  // for the two handset doors before it looks at who is signed in.
  for (const { id } of live) if (touchSession(id, null, { renew: false })) ended++;
  let released = 0;
  try {
    released = signOutInstallsOf() + signOutUnheldInstalls();
  } catch (err) {
    console.error(`[sessions] could not sign out the app installs of ended sessions: ${err.message}`);
  }
  return { ended, released };
}

/** What to tell somebody whose session is over, in their words rather than ours. */
export const SESSION_MESSAGES = {
  idle: 'You were signed out after a period of inactivity. Please sign in again.',
  // Said as a fact about time rather than as a fault, because it is one:
  // nothing has gone wrong and nobody did anything. A message that reads as
  // an error sends people to support.
  expired: 'You have been signed in for a while, so please sign in again.',
  revoked: 'This session was ended by an administrator. Please sign in again.',
  signed_out: 'You are signed out. Please sign in again.',
  password_changed: 'Your password was changed -- please sign in again.',
  portal_off: 'The web page was switched off by an administrator. Your desktop and mobile apps are not affected.',
  mfa_reset: 'Your two-step sign-in was reset. Please sign in again and set up a new authenticator app.',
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
