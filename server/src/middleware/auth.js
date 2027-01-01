import jwt from 'jsonwebtoken';
import { db } from '../db/index.js';
import { HttpError, unauthorised } from '../lib/http.js';
import {
  startSession, touchSession, sessionById, endSession, SESSION_MESSAGES, HANDSET_AUDIENCES,
} from '../lib/sessions.js';
import { personalGate } from '../lib/personal-portal.js';
import { staffAsKept } from '../lib/platform-policy.js';
import { carriesPhi } from '../lib/phi.js';
import { closedAccountMessage } from '../services/account-closure.js';
import { keyHolder, looksLikeKey } from '../services/api-keys.js';

export const JWT_SECRET = process.env.JWT_SECRET || 'dev-only-secret-change-me';
export const TOKEN_TTL = process.env.TOKEN_TTL || '12h';

/**
 * How long a handset's token lasts, which is not how long a browser's should.
 *
 * Twelve hours is right for the portal: an administrator's console, on a shared
 * or borrowed machine, where a session left open is a real exposure. It was
 * being applied to the app as well, and on a phone it means something else
 * entirely -- the softphone signed itself out once a day, and a signed-out
 * softphone does not ring. Somebody's desk phone does not ask them to log in
 * every morning, and neither should the thing replacing it.
 *
 * Long is safe here because the token's lifetime is not what revokes it.
 * authenticate() re-reads the account and the session row on EVERY request, so
 * disabling an account, revoking an install, ending a session and changing a
 * password all take effect on the next call regardless of how long the token
 * had left. The expiry is a backstop for a token that escapes with no session
 * behind it, and a backstop is allowed to be generous.
 */
export const APP_TOKEN_TTL = process.env.APP_TOKEN_TTL || '180d';

/** Which of the two a token issued at this door gets. See HANDSET_AUDIENCES. */
export const ttlFor = (audience) => (HANDSET_AUDIENCES.has(audience) ? APP_TOKEN_TTL : TOKEN_TTL);

/**
 * `audience` records which door the token came in by: the portal, or the
 * desktop app. It is on the token rather than inferred from the role because
 * the two populations are told apart at the door, and a token should say what
 * it was issued for rather than leave that to be reconstructed.
 *
 * `mfaOk` is said by every caller. Left out, the token has only the password
 * behind it, so one that forgets cannot hand out a way past the second factor.
 */
export function signToken(user, audience = 'portal', { req = null, mfaOk = false, passwordDue = false } = {}) {
  // Every token names a session row, so that signing out, revoking access and
  // the idle timeout are all possible -- none of which a bare signature can
  // do. See lib/sessions.js.
  const jti = startSession({ user, audience, req, mfaOk, passwordDue });
  return jwt.sign(
    {
      jti,
      sub: user.id,
      email: user.email,
      role: user.role,
      reseller_id: user.reseller_id ?? null,
      tenant_id: user.tenant_id ?? null,
      aud_kind: audience,
      // Which table `sub` is an id in. Both tables autoincrement from 1, so
      // id 3 exists in each and means different people -- without this a
      // token would be resolved against whichever table was looked in first.
      actor: user.is_staff ? 'staff' : 'user',
    },
    JWT_SECRET,
    { expiresIn: ttlFor(audience), algorithm: 'HS256' },
  );
}

/** The session a token this portal signed names: its `jti`. */
export const sessionOf = (token) => jwt.decode(token)?.jti ?? null;

/**
 * A handset's token that has run out ends its session, if nothing else has.
 *
 * The expiry is checked by the signature library before the session row is
 * ever read, so a token past it was refused without its session being told:
 * the row stayed open, and so did the install the app was signed in on, push
 * token and all, while the app -- refused -- signed itself out and could no
 * longer say so. Now the session is ended as `expired`, which signs the
 * install out with it (see endSession).
 *
 * Only for a token this portal signed -- the signature is still checked,
 * everything but the date -- and only for a handset's session. A browser's
 * session that ran out is refused as it always was.
 */
function endRunOutSession(token) {
  try {
    const claims = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'], ignoreExpiration: true });
    if (!claims?.jti || !HANDSET_AUDIENCES.has(claims.aud_kind)) return;
    const row = sessionById(claims.jti);
    if (row && !row.ended_at && HANDSET_AUDIENCES.has(row.audience)) endSession(row.id, 'expired');
  } catch (err) {
    // A token that does not verify even without its date is not ours to act
    // on. Anything else is logged and left: the request is refused either way.
    if (!(err instanceof jwt.JsonWebTokenError)) console.error(`[auth] could not end a run-out session: ${err.message}`);
  }
}

/**
 * A staff row, shaped like the user object the rest of the code expects.
 *
 * `tenant_id` is always null: staff belong to the platform or to a reseller,
 * never to a customer. `is_staff` is what everything else keys off, and it is
 * set here rather than inferred from the role so there is one place that
 * decides.
 */
export const asActor = (row) => (row ? { ...staffAsKept(row), tenant_id: null, is_staff: true } : row);

/**
 * The account a media link was minted for, read from the table the link
 * names. Null when it no longer exists.
 */
export function mediaViewer(claims) {
  if (!claims) return null;
  return claims.staff
    ? asActor(db.prepare('SELECT * FROM staff WHERE id = ?').get(claims.userId)) ?? null
    : db.prepare('SELECT * FROM users WHERE id = ?').get(claims.userId) ?? null;
}

/**
 * Whether an account may reach a customer's media, for the routes that sit
 * outside the scoping middleware because a browser's audio element cannot
 * send a session with its request. The same rule the middleware applies:
 * the platform everywhere, a reseller's staff -- administrators and
 * technicians alike -- within their reseller, a customer within itself.
 */
export function withinTenancy(viewer, tenantId) {
  if (!viewer) return false;
  if (viewer.is_staff) {
    if (viewer.role === 'super_admin') return true;
    if (!viewer.reseller_id) return false;
    const t = db.prepare('SELECT reseller_id FROM tenants WHERE id = ?').get(tenantId);
    return Boolean(t) && t.reseller_id === viewer.reseller_id;
  }
  return viewer.tenant_id === tenantId;
}

/** Populates req.user from the bearer token. 401s when absent or stale. */
export function authenticate(req, _res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return next(unauthorised('none', 'Sign in to continue'));

  // An account's API key: acts as the administrator who made it, within the
  // areas keys may reach. There is no session behind it, so nothing that
  // needs one (signing out, the second factor) applies. See api-keys.js.
  if (looksLikeKey(token)) {
    try {
      const { user, key } = keyHolder(token, req);
      const closed = closedAccountMessage(user);
      if (closed) return next(new HttpError(403, closed));
      req.user = user;
      req.apiKey = key;
      req.tokenAudience = 'api';
      return next();
    } catch (err) {
      return next(err);
    }
  }

  let claims;
  try {
    // The algorithm is pinned. jsonwebtoken already refuses `none` with a
    // secret, but naming the one algorithm these tokens are signed with means
    // no future default -- and no token claiming another -- is ever accepted.
    claims = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError) endRunOutSession(token);
    return next(unauthorised('expired', 'Your session has expired. Sign in again to continue.'));
  }

  // A token issued before staff and users were separate tables cannot be
  // resolved safely: it carries an id with no table, both tables number from
  // 1, so id 3 could be the reseller admin it was issued to or an unrelated
  // customer user. Signing those sessions out is a re-login after an upgrade;
  // guessing would authenticate somebody as a person they are not.
  if (claims.actor !== 'staff' && claims.actor !== 'user') {
    return next(unauthorised('unknown', 'Please sign in again to continue.'));
  }

  // Re-read the account so role/status changes take effect without waiting
  // for the token to expire -- from the table the token says it is in, never
  // by searching both. Ids repeat across the two tables, so a token resolved
  // against the wrong one is somebody else's session.
  const user =
    claims.actor === 'staff'
      ? asActor(db.prepare('SELECT * FROM staff WHERE id = ?').get(claims.sub))
      : db.prepare('SELECT * FROM users WHERE id = ?').get(claims.sub);
  if (!user) return next(unauthorised('gone', 'This account no longer exists'));
  // A 401 to the phone and desktop apps, a 403 to the portal. A disabled
  // person's app has to stop, and a 401 is the one answer every build of it
  // acts on by signing out: builds before 1.2.0 log a 403 and carry on, and
  // carrying on means registering with a SIP account the switch has dropped,
  // every refusal counted by the SIP jail against the address the phone is on.
  if (user.status !== 'active') {
    return next(unauthorised('disabled', 'This account is disabled', HANDSET_AUDIENCES.has(claims.aud_kind) ? 401 : 403));
  }
  // The same for a person whose company's account has been cancelled: every
  // session they already hold stops on its next request, the apps included,
  // and with the same 401 to a handset so every build of the app signs out
  // rather than carrying on. Staff belong to no account and pass straight on.
  const closed = closedAccountMessage(user);
  if (closed) {
    return next(unauthorised('closed', closed, HANDSET_AUDIENCES.has(claims.aud_kind) ? 401 : 403));
  }

  // A session older than the account's last password change is over.
  //
  // The account is re-read above so a disabled account or a changed role takes
  // effect at once, and a changed password should be no different -- it was
  // the one thing that did not. Somebody who changes their password because
  // they were phished expects that to end the other session, and it did not:
  // the stolen token stayed good for the rest of its twelve hours.
  //
  // Compared in whole seconds, because `iat` only has whole seconds. A token
  // issued *in* the second the password changed is kept and one issued before
  // it is not -- which is the grain the evidence actually has, and it is the
  // right way round: the change-password route mints a replacement immediately
  // after the update, and a stricter comparison would sometimes kill the token
  // it had just handed back.
  //
  // The stamp is SQLite's `datetime('now')` -- UTC, with a space rather than a
  // T -- so the Z is what makes Date.parse read it as UTC instead of as local
  // time. Without it a server west of Greenwich would treat every change as
  // hours in the future and sign nobody out; east of it, everybody.
  const changedAt = user.password_changed_at ? Date.parse(user.password_changed_at + 'Z') : NaN;
  if (
    Number.isFinite(changedAt) &&
    Number.isFinite(claims.iat) &&
    claims.iat < Math.floor(changedAt / 1000)
  ) {
    return next(unauthorised('password_changed', 'Your password was changed. Sign in again to continue.'));
  }

  // The session behind the token: still open, and not idle.
  //
  // A token with no jti was issued before sessions existed. It cannot be
  // checked against anything, so it is refused rather than trusted -- the same
  // call as the actor check above, and for the same reason.
  // The audience is not passed in: touchSession reads it off the session row,
  // which is the session's own record of the door it came in by rather than a
  // claim the caller repeats.
  // A page asking on a timer says so (web/src/lib/api.ts), and is not somebody
  // using the portal.
  const over = touchSession(claims.jti, user, { renew: req.headers['x-background'] !== '1' });
  if (over) {
    return next(unauthorised(over, SESSION_MESSAGES[over] ?? SESSION_MESSAGES.ended));
  }

  // An ordinary person on the web reaches their own page and nothing else.
  // Here rather than on the secured router, because the routes that change a
  // password or a second factor are not under it and are named in the same
  // list. See lib/personal-portal.js.
  const session = sessionById(claims.jti);
  try {
    personalGate(req, user, { audience: session?.audience ?? claims.aud_kind ?? 'portal', session });
  } catch (err) {
    return next(err);
  }

  req.user = user;
  req.sessionId = claims.jti;
  req.tokenAudience = claims.aud_kind ?? 'portal';
  next();
}

/**
 * Whether this account has to have a second factor, and why.
 *
 * **Everyone, by default.** This used to be PHI accounts plus optionally
 * staff, on the reasoning that a blanket requirement produces a support queue
 * rather than security. What that argument missed is that the exemption was
 * not a policy anybody had chosen -- it was the reason an ordinary login was
 * never once asked to enrol, so the second factor existed, worked perfectly,
 * and protected nobody who had not gone looking for it in Settings. A control
 * that only guards the people who opt in is a control that guards the people
 * who were not the risk.
 *
 * The support-queue worry was also aimed at the wrong population. Desk-phone
 * users did not sign in here: a phone account was refused at the portal door
 * (isPhoneAccount, below) and used the app. Everybody who reached this
 * function was somebody administering a phone system -- their own or somebody
 * else's -- and a stolen password for one of those is every extension, every
 * recording, every number and the ability to place calls on the account. An
 * account can now give those people a web page of their own
 * (lib/personal-portal.js), and they are asked like anybody else: it holds
 * their voicemail and their calls, and it is on the open internet.
 *
 * ---------------------------------------------------------------------------
 * What this does NOT cover, said plainly
 * ---------------------------------------------------------------------------
 *
 * The softphone doors -- /auth/app/login and /auth/mobile/login -- have no
 * second factor and are not given one here. That is a real gap and it is
 * deliberate rather than overlooked: a handset that cannot complete a TOTP
 * challenge is a handset that cannot register, and what a phone does when it
 * cannot register is miss calls. A desk-phone user may also have no
 * smartphone to enrol on at all. The controls that do reach those sessions are
 * revoking the install, disabling the account and changing the password, all
 * checked on every request. Worth closing later with a per-install credential
 * flow; not worth closing by breaking the phones.
 *
 * Returns the reason as well as the answer, because three separate screens
 * have to explain this to somebody and a hardcoded sentence in each of them
 * goes stale the moment the rule changes. "Your administrator requires this"
 * is the difference between somebody enrolling and somebody filing a ticket.
 */
export function mfaRequirement(user) {
  if (!user) return { required: false, reason: '' };

  // An administrator took theirs off because it was lost. Before the rules
  // below, because it is so on a server that asks nobody for one, and because
  // it is the reason this person would recognise.
  if (user.mfa_must_enrol && !user.mfa_enabled) {
    return {
      required: true,
      reason: 'Your two-step sign-in was reset by an administrator. Set up a new authenticator app to go on.',
    };
  }

  // PHI first, because it is the one that cannot be switched off. Even a
  // deployment that sets MFA_REQUIRED=false keeps it here.
  if (user.tenant_id && carriesPhi(user.tenant_id)) {
    return {
      required: true,
      reason: 'This account can reach health information, so it needs an authenticator app.',
    };
  }

  // On unless somebody has deliberately turned it off. Absent means on: a
  // security control that has to be switched on is one that is off on every
  // deployment where nobody read the file.
  const global = String(process.env.MFA_REQUIRED ?? 'true').toLowerCase() !== 'false';
  if (global) {
    return {
      required: true,
      reason:
        'Every login on this platform needs an authenticator app. Set one up now — it takes about a minute.',
    };
  }

  if (String(process.env.MFA_REQUIRE_STAFF || '').toLowerCase() === 'true' && user.is_staff) {
    return {
      required: true,
      reason: 'Staff logins on this platform need an authenticator app.',
    };
  }

  return { required: false, reason: '' };
}

/** The answer on its own, for the callers that only need the boolean. */
export const mfaRequiredFor = (user) => mfaRequirement(user).required;

/**
 * How hard the softphone doors push, which is not the same question.
 *
 * The paragraph above used to say these doors deliberately had no second
 * factor. They have one now, and the reasoning that kept it off was sound
 * about the risk and wrong about the remedy: a handset that cannot answer a
 * challenge cannot register, and what a phone does then is miss calls -- so
 * the answer is a challenge the app can actually complete, not no challenge.
 *
 * Three settings, because the middle one is what a live estate needs on the
 * day this ships:
 *
 *   required  ask for a factor, and make somebody enrol one if they have none.
 *             Matches the portal. The default.
 *   challenge ask only where a factor is already enrolled. Nobody is ever
 *             blocked by not having one, so no phone goes dark -- the setting
 *             to run while apps are being updated.
 *   off       what this was before.
 *
 * **An app that does not understand the two-step response will stop working
 * when this is anything but `off`.** That is worth saying out loud rather than
 * discovering from a customer: the sign-in reply no longer carries `config`
 * until the factor is presented, and an app that reads `config` from the login
 * response will find it missing. See docs/mobile-softphone.md.
 */
export function appFactorPolicy() {
  const set = String(process.env.MFA_APP ?? '').trim().toLowerCase();
  if (set === 'off' || set === 'false') return 'off';
  if (set === 'challenge') return 'challenge';
  return 'required';
}

/**
 * What the app door should do about this person, and why.
 *
 * Returns null when there is nothing to ask for, so the caller reads as
 * "if there is a challenge, issue it".
 */
export function appChallengeFor(user) {
  const policy = appFactorPolicy();
  if (policy === 'off') return null;

  const hasFactor = Boolean(user?.mfa_enabled) || Boolean(user?.mfa_sms_enabled && user?.mfa_sms_number);
  if (hasFactor) return { step: 'required', reason: '' };

  // Nothing enrolled. Under `challenge` that is the end of it -- the whole
  // point of that setting is that a person with no authenticator is never
  // locked out of their own telephone.
  if (policy === 'challenge') return null;

  const needs = mfaRequirement(user);
  if (!needs.required) return null;
  return { step: 'enrol', reason: needs.reason };
}

/**
 * Refuses a session that has the password behind it and not the second factor.
 *
 * The challenge session exists so enrolment and verification can be done by
 * somebody who is halfway signed in; it must reach nothing else, or the second
 * factor is a suggestion.
 */
export function requireMfaComplete(req, _res, next) {
  const row = req.sessionId
    ? db.prepare('SELECT mfa_ok FROM sessions WHERE id = ?').get(req.sessionId)
    : null;
  if (row && !row.mfa_ok) {
    return next(new HttpError(401, 'Finish signing in with your authenticator app'));
  }
  next();
}

/**
 * Which kind of account this is.
 *
 * A phone account is somebody who has an extension and signs in to the
 * desktop app. A portal account administers the system. They share a table --
 * a phone account is the seat, holds the plan, and is what billing counts --
 * and they do not share a login screen.
 */
export const isPhoneAccount = (user) => (user.account_kind ?? 'portal') === 'phone';

/**
 * Roles, ranked, so requireRole('reseller_admin') also admits super_admin.
 *
 * `reseller_tech` sits level with reseller_admin on purpose: it is the same
 * job on the same book of customers -- provisioning, numbers, devices, calls.
 * What it is not is the commercial side, and that is a different question
 * from rank, so it is answered by a capability below rather than by putting
 * the role a rung lower. A rung lower would take away the technical work too.
 */
const RANK = {
  customer_user: 1,
  customer_admin: 2,
  reseller_tech: 3,
  reseller_admin: 3,
  super_admin: 4,
};

/** requireRole('reseller_admin') also admits super_admin. */
/**
 * What a login may do that its rank does not settle.
 *
 * `pricing` is what a reseller's technical staff do not get by default:
 * quotes, margin, and the wholesale price behind a plan. They can read the
 * plans they provision customers onto -- a technician assigning somebody a
 * seat has to know which seat -- and they cannot see what it costs, price a
 * new one, or send a quote.
 *
 * A reseller administrator can grant it per person, because in a small shop
 * the same person does both jobs, and refusing to allow that would only mean
 * everyone gets an administrator account instead.
 */
export const CAPABILITIES = {
  pricing: (user) =>
    user.role === 'super_admin' ||
    user.role === 'reseller_admin' ||
    (user.role === 'reseller_tech' && !!user.can_price),
  // Making and changing logins, including granting the capability above. Kept
  // away from technical staff for the obvious reason: a login that can grant
  // itself a capability does not really lack it.
  manage_staff: (user) => user.role === 'super_admin' || user.role === 'reseller_admin',
};

export function can(user, capability) {
  const check = CAPABILITIES[capability];
  if (!check) throw new Error(`Unknown capability: ${capability}`);
  return check(user);
}

export function requireCapability(capability) {
  return (req, _res, next) => {
    if (can(req.user, capability)) return next();
    next(
      new HttpError(
        403,
        capability === 'pricing'
          ? 'Your account does not have pricing access. A reseller administrator can turn it on.'
          : 'You do not have permission to do that',
      ),
    );
  };
}

export function requireRole(...roles) {
  const floor = Math.min(...roles.map((r) => RANK[r] ?? 99));
  return (req, _res, next) => {
    if ((RANK[req.user.role] ?? 0) < floor) {
      return next(new HttpError(403, 'You do not have permission to do that'));
    }
    next();
  };
}
