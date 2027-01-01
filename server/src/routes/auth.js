import { Router } from 'express';
import { portalName } from '../lib/brand.js';
import { platformBills } from '../services/reseller-payouts.js';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { db } from '../db/index.js';
import {
  signToken, authenticate, isPhoneAccount, asActor, mfaRequirement, requireMfaComplete,
  appChallengeFor, sessionOf,
} from '../middleware/auth.js';
import { encrypt, decrypt } from '../lib/secrets.js';
import {
  newSecret, newBackupCodes, hashBackupCode, spendBackupCode, otpauthUri, verifyTotp,
  driftSteps, STEP_SECONDS,
} from '../lib/totp.js';
import {
  endSession, endAllSessions, markMfaOk, markFactorShown, sessionById, liveSessions, idleLimitFor, maxLifetimeFor,
  HANDSET_AUDIENCES,
} from '../lib/sessions.js';
import {
  rememberDevice, deviceIsTrusted, forgetAllDevices, listDevices, revoke as revokeDevice,
  TRUST_DAYS,
} from '../lib/trusted-devices.js';
import {
  sendCode, verifyCode, forgetNumber, maskNumber, smsFactorAvailable, requiresStrongFactor,
} from '../lib/mfa-sms.js';
import { confirmSelf } from '../lib/confirm-self.js';
import { toE164 } from '../services/sms.js';
import { carriesPhi } from '../lib/phi.js';
import { HttpError, unauthorised, wrap, parse, signInPassword } from '../lib/http.js';
import { newPassword, refusePersonalPassword } from '../lib/password-rules.js';
import { audit } from '../lib/audit.js';
import { throttle, countHit } from '../middleware/throttle.js';
import { verifySetupToken, resetLink, spendResetToken, RESET_TTL_SECONDS } from '../lib/setup-token.js';
import { mailer } from '../services/mailer.js';
import { passwordResetEmail } from '../services/email-templates.js';
import { brandForTenant, brandForReseller, portalBrand, providerBrand, signInName } from '../services/branding.js';
import { noticeOfChange, sendQuietly, BY_LINK } from '../services/account-notices.js';
import { isPersonal, owesPassword, personalPortalOn } from '../lib/personal-portal.js';
import {
  assertCanUseApp, assertNotSwitchedOff, deviceForInstall, appConfig, holdInstall, handOverInstalls,
} from '../lib/mobile.js';
import { closedAccountMessage } from '../services/account-closure.js';
import { isLimitedRole, platformView } from '../lib/platform-policy.js';

export const router = Router();

const loginSchema = z.object({
  email: z.string().email('Enter a valid email address'),
  password: z.string().min(1, 'Password is required'),
});

/**
 * A second limiter, keyed by the account being attacked rather than by who is
 * attacking it.
 *
 * /api/auth is already throttled per address, which stops one host hammering
 * the door and does nothing about the attack that matters: a list of stolen
 * passwords tried against one known account from a thousand addresses. Each
 * address makes one request and passes the per-address limit every time.
 *
 * Keyed on the email as typed, lowercased, so it cannot be sidestepped by
 * changing the capitalisation. Ten a minute is far above what a person
 * mistyping their own password reaches and far below what makes a stuffing
 * run worthwhile.
 */
/**
 * Configurable, with the same default it has always had.
 *
 * Ten a minute is far above what a person mistyping their own password
 * reaches and far below what makes a stuffing run worthwhile, so it is right
 * for a real deployment and should be left alone. What it is not right for is
 * a test rig, which signs the same account in dozens of times in seconds --
 * and a limiter that cannot be raised there is one that gets worked around
 * instead, usually by making the tests sign in less and cover less.
 */
/**
 * Whether a password is this account's -- taking as long to say no for an
 * account that does not exist as for one that does. The stand-in is a real
 * hash of nothing anybody can type, made once at the same cost as the real
 * ones.
 */
const NOBODY = bcrypt.hashSync(crypto.randomBytes(24).toString('base64'), 10);
function passwordMatches(password, account) {
  const matched = bcrypt.compareSync(String(password ?? ''), account?.password_hash || NOBODY);
  return Boolean(account) && matched;
}

/**
 * Refuses a person whose company's account has been cancelled, at every door
 * -- the portal, the desktop app and the mobile app -- with the same plain
 * sentence. A 403, like a disabled login: the password was right and the
 * answer is not to type it again.
 */
export function assertAccountOpen(user) {
  const closed = closedAccountMessage(user);
  if (closed) throw new HttpError(403, closed);
}

const perAccount = throttle({
  name: 'login-account',
  limit: Number(process.env.LOGIN_ACCOUNT_RATE_LIMIT || 10),
  windowMs: 60_000,
  keyBy: (req) => String(req.body?.email ?? '').trim().toLowerCase() || req.ip,
});

router.post(
  '/login',
  perAccount,
  wrap(async (req, res) => {
    const { email, password } = parse(loginSchema, req.body, signInPassword);
    // One sign-in box, two populations, and the two namespaces are separate
    // on purpose: the same address can be staff here and a person at a
    // customer, and those are two accounts with two passwords.
    //
    // The PASSWORD decides which, not the address. This looked the address
    // up among staff and stopped there, so an operator who had also made
    // themselves the administrator of their own company's account could
    // never sign in to it: the password for that account was compared with
    // the staff login's, and "Email or password is incorrect" was the answer
    // to a password that was right. Resetting it changed nothing, because
    // the reset was of the account that was never looked at.
    //
    // Staff first where one password opens both: the portal is the staff
    // login's door, and the customer account is a click away from inside it.
    const staff = asActor(db.prepare('SELECT * FROM staff WHERE lower(email) = lower(?)').get(email));
    const person = db.prepare('SELECT * FROM users WHERE lower(email) = lower(?)').get(email);
    // Two comparisons, always, each against the stand-in when there is no
    // such account: the same answer, in the same time, whether the address
    // is nobody, one account or both. The comparison is the slow part, on
    // purpose, and skipping one would make the wait say which addresses are
    // accounts -- to somebody with a list of them.
    const asStaff = passwordMatches(password, staff);
    const asPerson = passwordMatches(password, person);
    const user = asStaff ? staff : asPerson ? person : null;
    if (!user) {
      throw new HttpError(401, 'Email or password is incorrect');
    }
    if (user.status !== 'active') throw new HttpError(403, 'This account is disabled');
    // A person whose company's account has been cancelled. The password was
    // right, so they are told what is actually wrong and who to ask.
    assertAccountOpen(user);
    // A phone account is not a portal login. Told plainly rather than as
    // "incorrect password": the credentials are right, the door is wrong, and
    // somebody typing their app password into the portal should be told which
    // is which instead of doubting what they typed.
    //
    // Unless their administrator has given them the web page of their own,
    // which is a short list of routes and not the portal: see
    // lib/personal-portal.js.
    if (isPersonal(user) && !personalPortalOn(user)) {
      throw new HttpError(
        403,
        'This is a phone account, for the desktop app. It cannot sign in to the portal — ' +
          'ask your administrator for a portal login.',
      );
    }

    finishSignIn(req, res, user);
  }),
);

/**
 * Everything after the credential has been accepted: the record of the
 * sign-in, and the second factor when the account has one or must get one.
 *
 * Shared by the password and single sign-on, so both are held to the same
 * second-factor rules. `skipSecondFactor` is the one difference, and only
 * single sign-on can ask for it, when the account's administrator has chosen
 * to accept their identity provider's own second step instead.
 */
export function finishSignIn(req, res, user, { skipSecondFactor = false, how = 'password' } = {}) {
    db.prepare(
      user.is_staff
        ? `UPDATE staff SET last_login_at = datetime('now') WHERE id = ?`
        // A temporary password is temporary until they have used it; a
        // phone-ready email sent after this says to use the one they know.
        : `UPDATE users SET last_login_at = datetime('now'), temp_password = '' WHERE id = ?`,
    ).run(user.id);
    req.user = user;
    // A telephone's password is not a web page's. The session that opens with
    // one is good for choosing another and nothing else, once the second
    // factor is in. Not asked of somebody whose company vouched for them.
    const passwordDue = how === 'password' && owesPassword(user);
    const shown = () => ({ ...publicUser(user), ...(passwordDue ? { password_due: true } : {}) });
    audit(req, {
      action: 'auth.login',
      entity: user.is_staff ? 'staff' : 'user',
      entityId: user.id,
      ...(how === 'password' ? {} : { detail: { via: how } }),
    });
    if (skipSecondFactor) {
      return res.json({ token: signToken(user, 'portal', { req, mfaOk: true, passwordDue }), user: shown() });
    }

    // The second factor, when this account has one or has to get one.
    //
    // The token comes back either way, and it is not a session yet: it is
    // marked as having only the password behind it, which reaches the routes
    // below and nothing else on the platform (requireMfaComplete). Issuing a
    // separate kind of challenge credential would be a second thing to get
    // right for no gain.
    //
    // `needs` is specifically a need for the *authenticator*, which is why it
    // is not satisfied by a mobile number. An account that is made to have a
    // second factor is one where a SIM swap would be a breach, and a texted
    // code is exactly what a SIM swap defeats -- so those accounts enrol an
    // app, and may keep a number beside it. See lib/mfa-sms.js.
    //
    // One that has a number and no app yet is asked for the texted code
    // first, and told to set up the app once it has given it. Sent straight
    // to the setting up, whoever had the password alone was let in by doing
    // it, and the phone was never asked.
    const needs = mfaRequirement(user);
    const appMissing = needs.required && !user.mfa_enabled;
    if (appMissing && !numberComesFirst(user)) {
      return res.json({
        token: signToken(user, 'portal', { req, mfaOk: false, passwordDue }),
        user: shown(),
        mfa: 'enrol',
        // The reason comes from the rule rather than being written here.
        // Three screens have to explain this, and a sentence hardcoded in
        // each goes stale the moment the rule changes -- which is exactly
        // what happened to the one that used to live on this line, when the
        // requirement stopped being about health information.
        mfa_reason: needs.reason,
      });
    }
    if (hasFactor(user)) {
      // A browser this person has already proved themselves on.
      //
      // Only where a factor is actually enrolled: a trust token stands in for
      // *presenting* the second factor, never for *having* one. An account
      // that is required to enrol and has not still has to, or "remember me"
      // would become the way to never set it up.
      //
      // Checked after the password, never instead of it. The token opens
      // nothing on its own -- it turns a correct password into a full session
      // rather than a challenge -- so a stolen one is worth one factor, which
      // is what a stolen phone is worth too.
      if (!appMissing && deviceIsTrusted({ user, token: req.body?.device_token, req })) {
        audit(req, {
          action: 'auth.mfa_remembered_device',
          entity: user.is_staff ? 'staff' : 'user',
          entityId: user.id,
        });
        return res.json({ token: signToken(user, 'portal', { req, mfaOk: true, passwordDue }), user: shown() });
      }
      return res.json({
        token: signToken(user, 'portal', { req, mfaOk: false, passwordDue }),
        user: shown(),
        mfa: 'required',
        mfa_reason: '',
        // Which challenges this account can actually answer, so the sign-in
        // screen offers the ones that exist rather than a code box and a
        // "text me" button that 409s. Not a secret: whoever is here has
        // already presented the password for this account.
        mfa_methods: factorsFor(user),
      });
    }

    res.json({ token: signToken(user, 'portal', { req, mfaOk: true, passwordDue }), user: shown() });
}

/**
 * The signed-in person as this session may see them: `password_due` while a
 * personal web session still has to be given a password of its own. Only then,
 * and never to an app, so every other answer is what it was.
 */
const sessionUser = (req, user = req.user) => ({
  ...publicUser(user),
  ...(sessionById(req.sessionId)?.password_due ? { password_due: true } : {}),
});

/**
 * Whether this login has a second factor at all, and which kinds.
 *
 * Two channels now: an authenticator app, and a code texted to a verified
 * mobile. They are deliberately not interchangeable -- see lib/mfa-sms.js on
 * why an account that is *required* to have a factor must have the app -- but
 * for the question "does signing in here need a second step", either counts.
 */
const hasTotp = (u) => Boolean(u?.mfa_enabled);
const hasSmsFactor = (u) => Boolean(u?.mfa_sms_enabled && u?.mfa_sms_number);
const hasFactor = (u) => hasTotp(u) || hasSmsFactor(u);

/**
 * Whether a login's number has to be answered for before anything else is
 * added to it.
 *
 * Always, except where it has to have an app and there is no way left to
 * answer: this server has stopped texting codes, and no backup code is
 * unused. Asking would then shut the person out for good, so they set up the
 * app instead, as somebody with no second step does. Neither of the two is
 * anything that somebody holding only the password can bring about.
 */
function numberComesFirst(u) {
  if (!hasSmsFactor(u)) return false;
  if (smsFactorAvailable() || !mfaRequirement(u).required) return true;
  try {
    return JSON.parse(u.mfa_backup_codes || '[]').length > 0;
  } catch {
    return false;
  }
}

const factorsFor = (u) => {
  const methods = [];
  if (hasTotp(u)) methods.push('totp');
  // Offered only when the platform can actually send one. A "text me a code"
  // button on a deployment with no SMS provider is a button that fails, and
  // the person pressing it is halfway through signing in.
  if (hasSmsFactor(u) && smsFactorAvailable()) methods.push('sms');
  return methods;
};

/**
 * Everything about the second factor.
 *
 * All of these take the half-signed-in token from /login, or a full one when
 * somebody is turning it on for themselves from their profile. They are the
 * only authenticated routes that do not carry requireMfaComplete, which is
 * what makes the half-signed-in state usable for exactly this and nothing
 * else.
 */

/**
 * Refuses to put a new second step on a login that has one, to somebody who
 * has shown only the password.
 *
 * The half-signed-in token reaches the setting-up routes, because somebody
 * with no second step has to be able to make one there. For somebody who has
 * one it was also the way round it: whoever had the password could set up an
 * authenticator of their own in place of the real one, and was signed in by
 * doing so. Where an app is required and there is only a number, the texted
 * code comes first (passFactor), and then the app.
 */
function assertMayAddFactor(req) {
  const session = sessionById(req.sessionId);
  if (session?.mfa_ok) return;
  if (hasTotp(req.user) || (numberComesFirst(req.user) && !session?.factor_shown)) {
    throw new HttpError(401, hasTotp(req.user) ? 'Finish signing in with your authenticator app' : 'Finish signing in with the code we text you');
  }
}

/**
 * Whether a texted or backup code is only half of this sign-in, because the
 * login has to have an app and has none. The phone apps' doors ask for one
 * factor of either kind (appChallengeFor), so there it is all of it.
 */
const appStillNeeded = (req) =>
  !HANDSET_AUDIENCES.has(req.tokenAudience) && !hasTotp(req.user) && mfaRequirement(req.user).required;

/** The code was right. Signed in, or allowed to go on and set up the app. */
function passFactor(req) {
  if (appStillNeeded(req)) markFactorShown(req.sessionId);
  else markMfaOk(req.sessionId);
}

/** Added to an answer when the app is still to be set up, in the words /login uses. */
const nextStep = (req) =>
  !sessionById(req.sessionId)?.mfa_ok && appStillNeeded(req)
    ? { mfa: 'enrol', mfa_reason: mfaRequirement(req.user).reason }
    : {};

/** A new secret to put in an authenticator app. Enrolling is the next call. */
router.post(
  '/mfa/setup',
  authenticate,
  wrap(async (req, res) => {
    if (req.user.mfa_enabled) {
      throw new HttpError(409, 'This account already has an authenticator. Remove it first.');
    }
    // Not stored yet, deliberately: a secret written to the row before anybody
    // has proved they can read a code from it leaves an account half-enrolled
    // with a secret nothing holds.
    const secret = newSecret();
    res.json({
      secret,
      // What a QR code would encode. Shown as text as well, because a phone
      // photographing a screen is not always available and every authenticator
      // accepts a typed secret.
      uri: otpauthUri({ secret, account: req.user.email, issuer: signInName(req.user) }),
    });
  }),
);

/** Proves the app is set up, stores the secret, and hands back the backup codes. */
router.post(
  '/mfa/enable',
  authenticate,
  throttle({ name: 'mfa-enable', limit: 10, windowMs: 60_000, keyBy: (r) => r.user?.id ?? r.ip }),
  wrap(async (req, res) => {
    assertMayAddFactor(req);
    // The same refusal as setup's, here too: setup is not the only way to a
    // secret, and a session left open must not be enough to swap the app.
    if (req.user.mfa_enabled) {
      throw new HttpError(409, 'This account already has an authenticator. Remove it first.');
    }
    const body = parse(
      z.object({ secret: z.string().min(16), code: z.string().min(6).max(8) }),
      req.body,
    );
    if (!verifyTotp(body.secret, body.code)) {
      throw new HttpError(422, 'That code did not match. Check the time on your phone and try again.');
    }

    const codes = newBackupCodes();
    db.prepare(
      req.user.is_staff
        ? `UPDATE staff SET mfa_secret = ?, mfa_enabled = 1, mfa_must_enrol = 0, mfa_backup_codes = ?,
                            mfa_enrolled_at = datetime('now') WHERE id = ?`
        : `UPDATE users SET mfa_secret = ?, mfa_enabled = 1, mfa_must_enrol = 0, mfa_backup_codes = ?,
                            mfa_enrolled_at = datetime('now') WHERE id = ?`,
    ).run(encrypt(body.secret), JSON.stringify(codes.map(hashBackupCode)), req.user.id);

    // The session that enrolled has now presented the factor.
    markMfaOk(req.sessionId);
    audit(req, {
      action: 'auth.mfa_enabled',
      entity: req.user.is_staff ? 'staff' : 'user',
      entityId: req.user.id,
    });
    noticeOfChange({ kind: req.user.is_staff ? 'staff' : 'user', id: req.user.id, change: 'mfa_on', actor: req.user });

    // The only time these are ever readable. Stored as hashes, so a lost set
    // is replaced rather than recovered.
    res.json({ ok: true, backup_codes: codes });
  }),
);

/** How many backup codes are left. Never the codes: only their hashes are kept. */
router.get(
  '/mfa/backup-codes',
  authenticate,
  requireMfaComplete,
  wrap(async (req, res) => {
    let left = 0;
    try {
      left = JSON.parse(req.user.mfa_backup_codes || '[]').length;
    } catch {
      // Not readable is none that work.
    }
    res.json({ data: { left } });
  }),
);

/**
 * A new set of one's own backup codes, for a card that is lost or used up.
 * The old ones stop. It takes the password and a code from the app, because
 * ten new ways in are worth more than a session somebody walked away from.
 */
router.post(
  '/mfa/backup-codes',
  authenticate,
  requireMfaComplete,
  throttle({ name: 'mfa-backup-codes', limit: 10, windowMs: 60_000, keyBy: (r) => `${r.user.is_staff ? 'staff' : 'user'}:${r.user.id}` }),
  wrap(async (req, res) => {
    confirmSelf(req, parse(
      z.object({ password: z.string().min(1, 'Type your password'), code: z.string().trim().min(6, 'Type the code').max(20) }),
      req.body, signInPassword,
    ));
    const codes = newBackupCodes();
    db.prepare(`UPDATE ${req.user.is_staff ? 'staff' : 'users'} SET mfa_backup_codes = ? WHERE id = ?`)
      .run(JSON.stringify(codes.map(hashBackupCode)), req.user.id);
    audit(req, {
      action: 'auth.backup_codes_made',
      entity: req.user.is_staff ? 'staff' : 'user',
      entityId: req.user.id,
    });
    noticeOfChange({ kind: req.user.is_staff ? 'staff' : 'user', id: req.user.id, change: 'backup_codes', actor: req.user });
    res.json({ data: { backup_codes: codes } });
  }),
);

/** The second step of signing in. */
router.post(
  '/mfa/verify',
  authenticate,
  throttle({ name: 'mfa-verify', limit: 10, windowMs: 60_000, keyBy: (r) => r.user?.id ?? r.ip }),
  wrap(async (req, res) => {
    const { code, remember } = parse(
      z.object({ code: z.string().min(6).max(20), remember: z.coerce.boolean().optional() }),
      req.body,
    );
    if (!hasFactor(req.user)) throw new HttpError(409, 'This account has no second factor set up.');

    // Issued only on the way out of a *successful* check, below, and only when
    // asked for. Minting it before the code is verified would hand a token to
    // whoever guessed at the form.
    // Nor for a sign-in that has yet to set up the app: that is not finished.
    const next = () => nextStep(req);
    const remembered = () =>
      remember && !next().mfa ? { device_token: rememberDevice({ user: req.user, req }), device_days: TRUST_DAYS } : {};

    const accepted = acceptFactor(req, code);
    if (!accepted) {
      audit(req, {
        action: 'auth.mfa_failed',
        entity: req.user.is_staff ? 'staff' : 'user',
        entityId: req.user.id,
      });
      throw unauthorised('kept', refusalFor(req.user, code));
    }

    res.json({
      ok: true,
      user: sessionUser(req),
      // Only when one was spent, so an ordinary sign-in does not carry a
      // number that reads as a warning.
      ...(accepted.backup_codes_left !== undefined
        ? { backup_codes_left: accepted.backup_codes_left }
        : {}),
      ...remembered(),
      ...next(),
    });
  }),
);

/**
 * The one place a second factor is accepted.
 *
 * Three things are offered and any of them will do: a code from an
 * authenticator, a code we texted, or a backup code. One function rather than
 * a branch at each caller, because there are two callers now -- the portal and
 * the mobile app -- and a factor check that exists twice is one that will
 * eventually accept different things in the two places.
 *
 * Returns falsy for every kind of failure, and the callers report one sentence
 * for all of them. Telling "expired" apart from "wrong" at the form is a way
 * to find out whether a guess was close, and there is nothing a person does
 * differently on hearing one rather than the other.
 *
 * Marks the session on success, which is what actually converts a
 * half-signed-in token into a working one -- see requireMfaComplete.
 */
function acceptFactor(req, code) {
  const secret = req.user.mfa_enabled && req.user.mfa_secret ? decrypt(req.user.mfa_secret) : '';
  if (secret && verifyTotp(secret, code)) {
    markMfaOk(req.sessionId);
    return { via: 'totp' };
  }

  if (hasSmsFactor(req.user)) {
    const texted = verifyCode({ user: req.user, code, purpose: 'login' });
    if (texted.ok) {
      passFactor(req);
      audit(req, {
        action: 'auth.mfa_sms_used',
        entity: req.user.is_staff ? 'staff' : 'user',
        entityId: req.user.id,
        // The last four, never the number. An audit log is read by more
        // people than the account holder.
        detail: { to: maskNumber(texted.to) },
      });
      return { via: 'sms' };
    }
    // Falls through to the backup codes rather than returning: somebody who
    // has both channels may well type the app's code while a texted one is
    // outstanding, and refusing it there would be refusing a correct answer.
  }

  // A backup code, which is spent rather than reused.
  let hashes = [];
  try {
    hashes = JSON.parse(req.user.mfa_backup_codes || '[]');
  } catch {
    hashes = [];
  }
  const spent = spendBackupCode(hashes, code);
  if (spent.found) {
    db.prepare(
      req.user.is_staff
        ? 'UPDATE staff SET mfa_backup_codes = ? WHERE id = ?'
        : 'UPDATE users SET mfa_backup_codes = ? WHERE id = ?',
    ).run(JSON.stringify(spent.remaining), req.user.id);
    passFactor(req);
    audit(req, {
      action: 'auth.mfa_backup_code_used',
      entity: req.user.is_staff ? 'staff' : 'user',
      entityId: req.user.id,
      detail: { remaining: spent.remaining.length },
    });
    return { via: 'backup', backup_codes_left: spent.remaining.length };
  }

  return null;
}

/**
 * What to say about a code that was refused.
 *
 * ---------------------------------------------------------------------------
 * "It says my code is wrong and it is not"
 *
 * Which is a real report, and until now the only answer to it was to disbelieve
 * the person. A TOTP check is two clocks agreeing; when they drift more than a
 * step apart every code is refused, and the refusal is word for word the one a
 * typo gets. Nobody can act on that -- least of all the person typing, whose
 * authenticator is working perfectly and says so on screen.
 *
 * So a code that is genuinely this account's, minted a few minutes either side
 * of now, is still refused and is told why. It costs nothing to be right about:
 * saying so needs the secret, which means there is only ever something to say
 * to somebody who already holds the authenticator, and being told the clock is
 * out does not sign anybody in.
 *
 * Deliberately silent about everything else. "Expired" told apart from "wrong"
 * is a way to find out whether a guess was close, and there is nothing a person
 * does differently on hearing one rather than the other -- but there is
 * something they do about a clock, which is why this one case is worth a
 * sentence of its own.
 * ---------------------------------------------------------------------------
 */
function refusalFor(user, code) {
  const plain = 'That code is not right.';
  if (!hasTotp(user) || !user.mfa_secret) return plain;

  let secret;
  try {
    secret = decrypt(user.mfa_secret);
  } catch {
    return plain;
  }

  const drift = driftSteps(secret, code);
  // Inside the window is not possible here -- the check has already failed --
  // but a null and a near-zero both mean there is nothing to report.
  if (drift === null || Math.abs(drift) <= 1) return plain;

  const minutes = Math.max(1, Math.round((Math.abs(drift) * STEP_SECONDS) / 60));
  const unit = minutes === 1 ? 'minute' : 'minutes';
  // A positive drift means the code was minted later than this machine thinks
  // it is now: the phone is ahead of the server, or the server is behind.
  const sense = drift > 0 ? 'behind' : 'ahead of';
  return (
    `That code is this account's, and it was refused because the clock here is about ` +
    `${minutes} ${unit} ${sense} the clock on your phone. Nothing is wrong with your ` +
    `authenticator -- whoever runs this phone system needs to correct its time.`
  );
}

/**
 * A code, texted.
 *
 * Three routes: prove a number, send a code at sign-in, and take the number
 * off. All of them are the same one message from Telnyx and the same six
 * digits; what differs is where the message may go, and that is the whole
 * security question. See lib/mfa-sms.js.
 *
 * Every send is throttled twice over -- here by request, and inside sendCode()
 * by a per-account cooldown and a daily ceiling. Both, because they answer
 * different things: the limiter here stops one client hammering the route, and
 * the cooldown stops a thousand clients each sending one text to the same
 * account. That second shape is what SMS pumping fraud actually looks like.
 */
const smsCodeThrottle = throttle({
  name: 'mfa-sms-send',
  limit: Number(process.env.MFA_SMS_RATE_LIMIT || 5),
  windowMs: 60_000,
  keyBy: (r) => `${r.user?.is_staff ? 'staff' : 'user'}:${r.user?.id ?? r.ip}`,
});

/**
 * Texts a code to a number somebody has just typed, to find out whether it is
 * theirs.
 *
 * This is the one place a destination comes from the request rather than from
 * the account, which makes it the one place that could be turned into a way of
 * sending texts to arbitrary numbers. What keeps it from being one: it needs a
 * signed-in session (so bcrypt has already been paid), it is capped per
 * account per day rather than per request, and services/sms.js will not send
 * outside North America. A verified number is not stored until a code comes
 * back from it, so a typo costs one message and never becomes a lockout.
 */
router.post(
  '/mfa/sms/start',
  authenticate,
  smsCodeThrottle,
  wrap(async (req, res) => {
    assertMayAddFactor(req);
    const { number } = parse(z.object({ number: z.string().min(7).max(24) }), req.body);
    const parsed = toE164(number);
    if (!parsed.ok) throw new HttpError(422, parsed.reason);

    const sent = await sendCode({
      user: req.user,
      purpose: 'enrol',
      to: parsed.number,
      tenantId: req.user.tenant_id ?? null,
    });
    audit(req, {
      action: 'auth.mfa_sms_enrol_started',
      entity: req.user.is_staff ? 'staff' : 'user',
      entityId: req.user.id,
      detail: { to: sent.masked },
    });
    // The masked form, not the number: this response is what a screen renders,
    // and echoing the whole number back is how it ends up in a screenshot.
    res.json({ ok: true, masked: sent.masked, expires_in_minutes: sent.expires_in_minutes });
  }),
);

/** The code came back, so the handset is real and the number is stored. */
router.post(
  '/mfa/sms/confirm',
  authenticate,
  throttle({ name: 'mfa-sms-confirm', limit: 10, windowMs: 60_000, keyBy: (r) => r.user?.id ?? r.ip }),
  wrap(async (req, res) => {
    assertMayAddFactor(req);
    const { code } = parse(z.object({ code: z.string().min(6).max(8) }), req.body);
    const check = verifyCode({ user: req.user, code, purpose: 'enrol' });
    if (!check.ok) {
      throw new HttpError(422, 'That code did not match. Ask for another one and try again.');
    }

    const table = req.user.is_staff ? 'staff' : 'users';
    db.prepare(
      `UPDATE ${table} SET mfa_sms_number = ?, mfa_sms_enabled = 1,
                           mfa_sms_verified_at = datetime('now') WHERE id = ?`,
    ).run(check.to, req.user.id);

    // Backup codes, if this account has none.
    //
    // Somebody whose only factor is a texted code is one lost number away from
    // being locked out of their own phone system -- a number changed, a carrier
    // switched, a handset stolen. The authenticator path hands these out at
    // enrolment for exactly that reason and this path had no equivalent, so it
    // gets the same one. An account that already has codes keeps them: issuing
    // fresh ones would silently invalidate the card in somebody's drawer.
    let codes = null;
    if (!String(req.user.mfa_backup_codes || '').trim() || req.user.mfa_backup_codes === '[]') {
      codes = newBackupCodes();
      db.prepare(`UPDATE ${table} SET mfa_backup_codes = ? WHERE id = ?`)
        .run(JSON.stringify(codes.map(hashBackupCode)), req.user.id);
    }

    // This session has now presented the factor -- which matters for somebody
    // enrolling from the half-signed-in state rather than from their profile.
    // A number is not an app, though, where an app is what is asked for.
    passFactor(req);
    audit(req, {
      action: 'auth.mfa_sms_enabled',
      entity: req.user.is_staff ? 'staff' : 'user',
      entityId: req.user.id,
      detail: { to: maskNumber(check.to) },
    });
    noticeOfChange({ kind: req.user.is_staff ? 'staff' : 'user', id: req.user.id, change: 'sms_added', actor: req.user });
    res.json({ ok: true, masked: maskNumber(check.to), backup_codes: codes, ...nextStep(req) });
  }),
);

/**
 * "Text me a code", at sign-in.
 *
 * The destination is read from the account and never from the request, which
 * is the property that makes this safe to expose to a half-signed-in session:
 * whoever holds the password can cost us one message a minute and cannot
 * choose where it goes.
 */
router.post(
  '/mfa/sms/send',
  authenticate,
  smsCodeThrottle,
  wrap(async (req, res) => {
    if (!hasSmsFactor(req.user)) {
      throw new HttpError(409, 'This account has no verified mobile number.');
    }
    const sent = await sendCode({
      user: req.user,
      purpose: 'login',
      tenantId: req.user.tenant_id ?? null,
    });
    audit(req, {
      action: 'auth.mfa_sms_sent',
      entity: req.user.is_staff ? 'staff' : 'user',
      entityId: req.user.id,
      detail: { to: sent.masked },
    });
    res.json({ ok: true, masked: sent.masked, expires_in_minutes: sent.expires_in_minutes });
  }),
);

/**
 * Taking the number off, which needs the password.
 *
 * The password, because removing a factor is a change an attacker sitting on a
 * stolen session would want to make -- and because somebody who has just been
 * SIM-swapped removing the number is precisely the right thing to happen
 * quickly. requireMfaComplete rather than the half-signed-in state: this is
 * not part of signing in.
 */
router.post(
  '/mfa/sms/remove',
  authenticate,
  requireMfaComplete,
  wrap(async (req, res) => {
    const { password } = parse(z.object({ password: z.string().min(1) }), req.body, signInPassword);
    if (!bcrypt.compareSync(password, req.user.password_hash)) {
      throw unauthorised('kept', 'That password is not right.');
    }
    // Refused where it would leave the account with no factor at all and one
    // is required. Removing the app is already refused for these accounts; the
    // same rule has to cover the other channel or it is not a rule.
    if (
      !req.user.mfa_enabled &&
      requiresStrongFactor(req.user, {
        phi: Boolean(req.user.tenant_id && carriesPhi(req.user.tenant_id)),
      })
    ) {
      throw new HttpError(
        403,
        'This account needs a second factor, so its only one cannot be removed. Set up an ' +
          'authenticator app first.',
      );
    }
    forgetNumber(req.user);
    audit(req, {
      action: 'auth.mfa_sms_removed',
      entity: req.user.is_staff ? 'staff' : 'user',
      entityId: req.user.id,
      detail: { to: maskNumber(req.user.mfa_sms_number) },
    });
    noticeOfChange({ kind: req.user.is_staff ? 'staff' : 'user', id: req.user.id, change: 'sms_removed', actor: req.user });
    res.json({ ok: true });
  }),
);

/**
 * Which browsers will not be asked for a code, and forgetting one.
 *
 * A remembered browser is a standing waiver of the second factor, so it has to
 * be visible to the person it was granted for and removable in one click --
 * otherwise "remember me" is a decision made once and never reviewable, which
 * is how a laptop sold on a marketplace stays signed in.
 *
 * requireMfaComplete on both: managing what stands in for the second factor is
 * not something a half-signed-in session may do.
 */
router.get(
  '/devices',
  authenticate,
  requireMfaComplete,
  wrap(async (req, res) => {
    res.json({ data: listDevices(req.user), days: TRUST_DAYS });
  }),
);

router.delete(
  '/devices/:id',
  authenticate,
  requireMfaComplete,
  wrap(async (req, res) => {
    // Scoped by looking it up in this person's own list rather than deleting
    // by id. The id is the half of the token that travels in the clear, so
    // trusting it as an authorisation would let anyone signed in forget
    // anybody else's browser.
    const mine = listDevices(req.user).some((d) => d.id === req.params.id);
    if (!mine) throw new HttpError(404, 'That device is not on this account');
    revokeDevice(req.params.id, 'revoked by the account holder');
    audit(req, {
      action: 'auth.trusted_device_revoked',
      entity: req.user.is_staff ? 'staff' : 'user',
      entityId: req.user.id,
      detail: { device: req.params.id },
    });
    res.json({ ok: true });
  }),
);

/** Forgetting all of them at once, which is what somebody does when a laptop goes. */
router.post(
  '/devices/forget-all',
  authenticate,
  requireMfaComplete,
  wrap(async (req, res) => {
    // Sessions are deliberately left alone. This says "ask for a code next
    // time", not "sign everybody out now" -- those are separate buttons
    // because they answer separate worries, and conflating them means the
    // cautious click also boots the person who made it off their own desk.
    const forgotten = forgetAllDevices(req.user, 'forgotten by the account holder');
    audit(req, {
      action: 'auth.trusted_devices_forgotten',
      entity: req.user.is_staff ? 'staff' : 'user',
      entityId: req.user.id,
      detail: { count: forgotten },
    });
    res.json({ ok: true, forgotten });
  }),
);

/** Turning it off, which needs the password and is refused where it is required. */
router.post(
  '/mfa/disable',
  authenticate,
  requireMfaComplete,
  wrap(async (req, res) => {
    const { password } = parse(z.object({ password: z.string().min(1) }), req.body, signInPassword);
    if (!bcrypt.compareSync(password, req.user.password_hash)) {
      throw unauthorised('kept', 'That password is not right.');
    }
    // Refused wherever it is required, and the refusal says which rule is
    // doing the refusing rather than guessing at health information -- that
    // guess has been wrong since the requirement went platform-wide.
    const needs = mfaRequirement(req.user);
    if (needs.required) {
      throw new HttpError(403, `${needs.reason} It cannot be removed.`);
    }
    db.prepare(
      req.user.is_staff
        ? `UPDATE staff SET mfa_secret = '', mfa_enabled = 0, mfa_backup_codes = '' WHERE id = ?`
        : `UPDATE users SET mfa_secret = '', mfa_enabled = 0, mfa_backup_codes = '' WHERE id = ?`,
    ).run(req.user.id);
    // Every remembered browser was a standing waiver of a factor that no
    // longer exists. Leaving the rows behind would mean that turning the
    // authenticator back on tomorrow silently re-honoured trust granted
    // against the old secret.
    const forgotten = forgetAllDevices(req.user, 'mfa_disabled');
    audit(req, {
      action: 'auth.mfa_disabled',
      entity: req.user.is_staff ? 'staff' : 'user',
      entityId: req.user.id,
      detail: { devices_forgotten: forgotten },
    });
    noticeOfChange({ kind: req.user.is_staff ? 'staff' : 'user', id: req.user.id, change: 'mfa_off', actor: req.user });
    res.json({ ok: true, devices_forgotten: forgotten });
  }),
);

/** Signing out, which now ends something rather than forgetting a token. */
router.post(
  '/logout',
  authenticate,
  wrap(async (req, res) => {
    endSession(req.sessionId, 'signed_out');
    res.json({ ok: true });
  }),
);

/** Where else this account is signed in, and the means to end all of it. */
router.get(
  '/sessions',
  authenticate,
  requireMfaComplete,
  wrap(async (req, res) => {
    res.json({
      data: liveSessions(req.user.is_staff ? 'staff' : 'user', req.user.id).map((s) => ({
        ...s,
        current: s.id === req.sessionId,
        // Never the id itself: it is the jti, and handing it to the browser
        // puts a session identifier somewhere it has no reason to be.
        id: undefined,
      })),
      // The limits, so the screen can state them.
      //
      // A timeout nobody was told about is indistinguishable from a bug: being
      // signed out at 4pm reads as the portal having dropped you, and the
      // person it happened to files a ticket rather than shrugging. Both are
      // read from the same functions the enforcement uses, so the page cannot
      // describe a rule the server is not applying.
      limits: {
        idle_minutes: idleLimitFor(req.user, req.tokenAudience ?? 'portal'),
        max_hours: maxLifetimeFor(req.tokenAudience ?? 'portal'),
      },
    });
  }),
);

router.post(
  '/sessions/end-others',
  authenticate,
  requireMfaComplete,
  wrap(async (req, res) => {
    endAllSessions({
      actor: req.user.is_staff ? 'staff' : 'user',
      actorId: req.user.id,
      reason: 'revoked',
      except: req.sessionId,
    });
    audit(req, {
      action: 'auth.sessions_ended',
      entity: req.user.is_staff ? 'staff' : 'user',
      entityId: req.user.id,
    });
    res.json({ ok: true });
  }),
);

/**
 * The desktop app's sign-in. Anyone with a line: a phone account, or an
 * administrator listed on their company's phone system -- the same rule as
 * the mobile door, so a desk phone and the app go together whoever holds
 * them.
 *
 * Separate from the portal's rather than one endpoint that sorts them out,
 * because "which door" is the distinction being drawn, and an endpoint that
 * accepted both would make it a property of the account rather than of the
 * request. It also means the app can be given its own rate limit, its own
 * token lifetime and its own audit trail without disturbing the portal.
 */
router.post(
  '/app/login',
  perAccount,
  wrap(async (req, res) => {
    const { email, password } = parse(loginSchema, req.body, signInPassword);
    const user = db.prepare('SELECT * FROM users WHERE lower(email) = lower(?)').get(email);
    if (!passwordMatches(password, user)) {
      throw new HttpError(401, 'Email or password is incorrect');
    }
    if (user.status !== 'active') throw new HttpError(403, 'This account is disabled');
    assertAccountOpen(user);
    // Not a credential failure, and said plainly: an administrator with no
    // line is told the two clicks that give them one.
    assertCanUseApp(user);

    db.prepare(`UPDATE users SET last_login_at = datetime('now'), temp_password = '' WHERE id = ?`).run(user.id);
    req.user = user;
    audit(req, { action: 'auth.app_login', entity: 'user', entityId: user.id });

    // The second factor, on this door too.
    //
    // A phone account has no portal to enrol from -- it is refused there --
    // so the enrolment routes have to be reachable with this token, and they
    // are: they are the only authenticated routes without requireMfaComplete.
    // Everything else on the platform refuses a half-signed-in session, which
    // is what makes the challenge real rather than a screen to click through.
    const challenge = appChallengeFor(user);
    if (challenge) {
      return res.json({
        token: signToken(user, 'app', { req, mfaOk: false }),
        user: publicUser(user),
        mfa: challenge.step,
        mfa_reason: challenge.reason,
        mfa_methods: factorsFor(user),
      });
    }

    res.json({ token: signToken(user, 'app', { req, mfaOk: true }), user: publicUser(user) });
  }),
);

const mobileLoginSchema = loginSchema.extend({
  // An identifier the app generates once and keeps, so signing in again on
  // the same handset returns the credential that handset already has. Optional
  // because an app that has not implemented one should still work -- see
  // deviceForInstall(), which falls back to one install per person.
  install_id: z.string().max(64).optional(),
  // What to call this install on the Devices page: "Dana's iPhone". An
  // administrator deciding which of three installs to revoke needs something
  // to tell them apart by.
  label: z.string().max(60).optional(),
  platform: z.enum(['ios', 'android']).optional(),
});

/**
 * The mobile softphone's sign-in.
 *
 * Its own door, for the same reasons /app/login has one: the app gets its own
 * rate limit, its own token audience and its own line in the audit trail, and
 * none of that has to be reconstructed later from what a session happens to
 * look like.
 *
 * Who may come through it is *not* the portal's rule, and not /app/login's
 * either. The portal refuses phone accounts; /app/login accepts only phone
 * accounts. A softphone wants both -- an administrator with a desk phone has
 * every reason to carry the app, and the people most in need of one are the
 * plain users who have no portal to sign in to. What is actually required is a
 * line to ring, which is what assertCanUseApp() checks.
 *
 * The response is the whole configuration, not just a token. An app that has
 * to make a second call to become usable can be signed in and unregistered,
 * and that state looks exactly like a phone that is broken.
 */
router.post(
  '/mobile/login',
  perAccount,
  wrap(async (req, res) => {
    const body = parse(mobileLoginSchema, req.body, signInPassword);
    // Staff live in their own table and are refused below, but the lookup has
    // to find them: answering "no such address" for a reseller admin typing
    // their own password would send them looking for a broken account.
    //
    // The same address can also be a person on a customer account -- the
    // operator who gave themselves a line under their own company. The app
    // is for the line, so when that person's password is the one typed, it
    // is the person who signs in; the staff login is what the portal is for.
    const person = db.prepare('SELECT * FROM users WHERE lower(email) = lower(?)').get(body.email);
    const staff = asActor(
      db.prepare('SELECT * FROM staff WHERE lower(email) = lower(?)').get(body.email),
    );
    //
    // Two comparisons, always: one against the person, one against the staff
    // login, each against the stand-in when there is no such account. This
    // used to compare once for an address nobody has and twice for a person
    // who typed the wrong password, so the wait said which addresses were
    // accounts -- the thing passwordMatches exists not to say.
    const asPerson = passwordMatches(body.password, person);
    const asStaff = passwordMatches(body.password, staff);
    const user = asPerson ? person : asStaff ? staff : null;
    if (!user) {
      throw new HttpError(401, 'Email or password is incorrect');
    }
    if (user.status !== 'active') throw new HttpError(403, 'This account is disabled');
    assertAccountOpen(user);

    // Everything past here is about whether this login has a phone, and says
    // so plainly. These are not credential failures and must not be reported
    // as one: the password was right, and somebody told "incorrect password"
    // will type it again all afternoon.
    assertCanUseApp(user);
    // And a phone an administrator switched off is refused here, before a
    // session exists for it. deviceForInstall() refuses it as well, but on
    // an account with a second factor it is not reached until the code is
    // in -- by which time a session has been opened, and the person has
    // fetched a code, for a sign-in that could never have worked.
    assertNotSwitchedOff(user, body);

    // The second factor, before anything is minted.
    //
    // This is the whole reason the challenge is worth having on this door, and
    // it is easy to get wrong in a way that looks right: **SIP registration
    // does not go through this API.** Once the app holds the credential in
    // `config`, the handset registers straight with Asterisk and rings, and no
    // amount of refusing API calls afterwards takes that back. A challenge
    // that still handed over `config` at step one would be a screen somebody
    // clicks past while the phone works regardless.
    //
    // So the config is withheld, and deviceForInstall() is not called at all.
    // Not calling it matters on its own: it mints a SIP credential and evicts
    // this person's oldest install to stay under the cap, so running it on a
    // password alone would let somebody with a stolen password deregister a
    // colleague's working handset without ever getting past the code box.
    const challenge = appChallengeFor(user);
    if (challenge) {
      db.prepare(`UPDATE users SET last_login_at = datetime('now'), temp_password = '' WHERE id = ?`).run(user.id);
      req.user = user;
      audit(req, {
        action: 'auth.mobile_challenged',
        entity: 'user',
        entityId: user.id,
        tenantId: user.tenant_id,
        detail: { step: challenge.step },
      });
      return res.json({
        token: signToken(user, 'mobile', { req, mfaOk: false }),
        user: publicUser(user),
        mfa: challenge.step,
        mfa_reason: challenge.reason,
        mfa_methods: factorsFor(user),
        // Said explicitly rather than left as an absence, so an app author
        // reading a response cannot mistake this for a login that half
        // worked. The config arrives from /auth/mobile/verify.
        config: null,
      });
    }

    const { device, created } = deviceForInstall(user, body, { ip: req.ip });
    db.prepare(`UPDATE users SET last_login_at = datetime('now'), temp_password = '' WHERE id = ?`).run(user.id);

    req.user = user;
    audit(req, {
      action: created ? 'auth.mobile_enrolled' : 'auth.mobile_login',
      entity: 'device',
      entityId: device.id,
      tenantId: device.tenant_id,
      // No credential and no install identifier in the trail. What is useful
      // here is which install, and that is the device id.
      detail: { label: device.label, sip_username: device.sip_username },
    });

    // The install is this session's now, and is signed out when it ends --
    // whichever session held it before. See holdInstall().
    const token = signToken(user, 'mobile', { req, mfaOk: true });
    holdInstall(device, sessionOf(token));

    res.json({
      token,
      user: publicUser(user),
      // Everything needed to register, in the same response. See appConfig().
      config: appConfig(user, device),
    });
  }),
);

/**
 * The mobile app's second step: the code, and then the configuration.
 *
 * Its own route rather than the portal's /auth/mfa/verify, for the reason the
 * sign-in above gives: **the response is the whole configuration**. An app
 * that has to make a second call to become usable can be signed in and
 * unregistered, and that state is indistinguishable from a phone that is
 * broken -- so a two-call second step would reintroduce exactly the failure
 * /mobile/login was shaped to avoid.
 *
 * The install is created *here*, not at the password step. That ordering is
 * the security property: minting a SIP credential is what makes a handset
 * able to ring, and doing it before the factor would mean the challenge
 * guarded the API while the phone worked anyway. It also keeps somebody with
 * a stolen password from evicting a colleague's install, which
 * deviceForInstall() does to stay under the per-person cap.
 *
 * The code itself is checked by the same function the portal uses, so an
 * authenticator code, a texted code and a backup code all work here without a
 * second implementation of any of them.
 */
router.post(
  '/mobile/verify',
  authenticate,
  throttle({ name: 'mobile-mfa', limit: 10, windowMs: 60_000, keyBy: (r) => r.user?.id ?? r.ip }),
  wrap(async (req, res) => {
    const body = parse(
      mobileLoginSchema
        .omit({ email: true, password: true })
        .extend({ code: z.string().min(6).max(20) }),
      req.body,
    );

    // Re-checked rather than assumed from the token. A line can be taken away
    // between the two calls, and the answer to "may this login have a phone"
    // must be the one that is true when the credential is handed over.
    assertCanUseApp(req.user);

    // The same goes for a phone switched off between the two calls, and it
    // is asked before the code rather than left to deviceForInstall() after
    // it. Accepting the code is what turns the half-signed-in token into a
    // working one, and it spends a backup code. Refused only after that, the
    // person would be left holding a session that reaches the rest of the
    // API, from a sign-in that was refused. Instead the half-signed-in
    // session ends here, with the sign-in.
    try {
      assertNotSwitchedOff(req.user, body);
    } catch (err) {
      endSession(req.sessionId, 'signed_out');
      throw err;
    }

    /*
     * Nothing to check against, said as itself.
     *
     * The portal's door has always had this and this one did not, and the
     * difference was a dead end: an account with no factor enrolled reached
     * acceptFactor(), matched nothing -- because there is nothing to match --
     * and was told "That code is not right." Which is not true and, worse, is
     * not actionable: the person types a fresh code from a working
     * authenticator, is told the same thing, and there is no way out of the
     * screen. /auth/mobile/login already said `mfa: 'enrol'` and sent an empty
     * mfa_methods, so this is only reached by an app that did not act on it --
     * and the answer it needs is which thing is missing, not a verdict on a
     * code nobody could have got right.
     */
    if (!hasFactor(req.user)) {
      throw new HttpError(
        409,
        'This account has no authenticator set up yet, so there is no code to check ' +
          'against. Set one up to finish signing in.',
      );
    }

    if (!acceptFactor(req, body.code)) {
      audit(req, {
        action: 'auth.mobile_mfa_failed',
        entity: 'user',
        entityId: req.user.id,
        tenantId: req.user.tenant_id,
      });
      throw new HttpError(401, refusalFor(req.user, body.code));
    }

    const { device, created } = deviceForInstall(req.user, body, { ip: req.ip });
    // The session the code was given on is the one the app goes on with, so
    // it is the one that holds the install. See holdInstall().
    holdInstall(device, req.sessionId);
    audit(req, {
      action: created ? 'auth.mobile_enrolled' : 'auth.mobile_login',
      entity: 'device',
      entityId: device.id,
      tenantId: device.tenant_id,
      detail: { label: device.label, sip_username: device.sip_username },
    });

    res.json({
      ok: true,
      user: publicUser(req.user),
      config: appConfig(req.user, device),
    });
  }),
);

/**
 * "Forgot password?"
 *
 * Until this, somebody locked out of their own login needed an administrator
 * to press reset -- and for an administrator who is the only one on their
 * account, that meant a support call to their provider. This emails them a
 * set-password link (lib/setup-token.js, the same one a welcome email
 * carries) that lasts half an hour and is cancelled by asking again.
 *
 * Whether an email exists is never said. The answer is the same sentence for
 * an address that is nobody, one that is a disabled login, one that was
 * asked about too often, and one that is somebody's -- otherwise this is a
 * form for finding out who has an account here. The timing is kept the same
 * by doing all of the looking up after the answer has gone: what happens
 * before it (checking the address is an address, counting the request) is
 * identical whoever it is about.
 *
 * Who is sent a link follows the sign-in routes exactly: an active login, in
 * either table. A disabled one is not -- /login refuses it with "This account
 * is disabled", and a link it could do nothing with would only say that the
 * address is known. Nor is a person on a cancelled account, whom every
 * sign-in door refuses. Nothing else stops a sign-in (a suspended customer
 * account's people still sign in), so nothing else stops this. A phone
 * account is included: it signs in to the apps, and the link tells it so.
 */
const forgotAnswer = () =>
  'If that address belongs to a login here, we have emailed it a link to choose a new password. ' +
  `It works once, for ${Math.round(RESET_TTL_SECONDS / 60)} minutes. Nothing arrived? Check your spam ` +
  'folder, or ask your administrator.';

/**
 * Two budgets, per address and per sending address, on the same counters the
 * other limiters use. Generous to a person (who asks once, maybe twice) and
 * tight on somebody using this to fill a stranger's inbox -- which is what the
 * per-email one is for, since that annoyance is the only thing a flood of
 * reset requests can buy.
 */
/** A whole number of at least one, or the default: a typo in .env must not shut the door or open it. */
const positiveOr = (raw, fallback) => {
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n >= 1 ? n : fallback;
};
const FORGOT_PER_ADDRESS = {
  name: 'forgot-address',
  limit: positiveOr(process.env.FORGOT_PASSWORD_EMAIL_LIMIT, 3),
  windowMs: 15 * 60_000,
};
const FORGOT_PER_IP = {
  name: 'forgot-ip',
  limit: positiveOr(process.env.FORGOT_PASSWORD_IP_LIMIT, 10),
  windowMs: 15 * 60_000,
};

/**
 * Whether a link could actually reach anybody: a mail transport to send it
 * and the portal's own address to point it at. The sign-in page offers
 * "Forgot password?" only when both are true, so nobody is told a link is on
 * its way from a server that cannot send one.
 */
export function canSendResetLinks() {
  try {
    return Boolean(mailer().configured && String(process.env.PUBLIC_BASE_URL || '').trim());
  } catch {
    return false;
  }
}

const forgotSchema = z.object({
  email: z.string().trim().max(254).email('Enter a valid email address'),
});

router.post(
  '/forgot-password',
  wrap(async (req, res) => {
    const { email } = parse(forgotSchema, req.body);
    const address = email.toLowerCase();
    // Both counted every time, whichever is over, so neither budget can be
    // spent without the other noticing.
    const byAddress = countHit(FORGOT_PER_ADDRESS, address).allowed;
    const byIp = countHit(FORGOT_PER_IP, req.ip).allowed;
    if (byAddress && byIp) {
      const ip = req.ip;
      setImmediate(() => {
        try {
          sendResetLinks(address, ip);
        } catch (err) {
          // Never the address or the link: what failed, and nothing to sign in with.
          console.error(`[auth] a password reset could not be sent: ${err.message}`);
        }
      });
    }
    res.json({ ok: true, message: forgotAnswer() });
  }),
);

/** Looks the address up and emails each active login on it a link. Runs after the answer. */
function sendResetLinks(address, ip) {
  if (!canSendResetLinks()) {
    console.log('[auth] a password reset was asked for, but no mail transport or PUBLIC_BASE_URL is set, so nothing was sent');
    return;
  }
  const staff = asActor(db.prepare('SELECT * FROM staff WHERE lower(email) = lower(?)').get(address));
  const person = db.prepare('SELECT * FROM users WHERE lower(email) = lower(?)').get(address);
  const minutes = Math.round(RESET_TTL_SECONDS / 60);

  // One email per login, each with its own link, when the same address is
  // both: they are two accounts with two passwords, and the person decides
  // which one they meant.
  for (const [kind, account] of [['staff', staff], ['user', person]]) {
    if (!account || account.status !== 'active') continue;
    // Nor one on a cancelled account: it cannot sign in, so a link would only
    // say the address is known.
    if (closedAccountMessage(account)) continue;
    // A phone account signs in only through the apps, and they refuse one
    // that is on no customer account -- so it could not sign in today either.
    if (kind === 'user' && isPhoneAccount(account) && !account.tenant_id) continue;
    const link = resetLink(kind, account.id);
    if (!link) continue;
    let brand;
    let tenant = null;
    let which = '';
    if (kind === 'user' && account.tenant_id) {
      ({ brand, tenant } = brandForTenant(account.tenant_id));
    } else {
      brand = kind === 'staff' ? brandForReseller(account.reseller_id) : brandForTenant(null).brand;
      if (kind === 'staff') which = `your staff sign-in to the ${brand.name} portal`;
    }
    sendQuietly(
      passwordResetEmail(account, { link, minutes, which, tenant, brand }),
      `password reset link for ${kind} ${account.id}`,
    );
    // Written by nobody, because nobody is signed in: the entry says a link
    // was sent to this login and from where it was asked for.
    audit({ ip, user: null }, {
      action: 'auth.password_reset_requested',
      entity: kind,
      entityId: account.id,
      tenantId: account.tenant_id ?? null,
    });
  }
}

/**
 * Setting a password from a welcome link.
 *
 * Two routes, both public, because the person using them has no account they
 * can sign in to yet -- that is the whole point. What stands in for a session
 * is the token, which is an HMAC bound to the account and to its current
 * password state, so it can only ever be used once and only to *set* a
 * password. See lib/setup-token.js.
 *
 * Throttled by address on top of the limit the whole /api/auth prefix carries.
 * There is nothing to guess here -- forging a token means forging an HMAC --
 * but this is an unauthenticated route that does a bcrypt hash, which is a way
 * to make the server work for free. Its own budget rather than the prefix's,
 * because AUTH_RATE_LIMIT gets raised for a large office behind one address,
 * and widening the sign-in door for that reason should not also widen this.
 */
const setupThrottle = throttle({ name: 'password-setup', limit: 20, windowMs: 60_000 });

/**
 * Whether a link is still good, and who it is for.
 *
 * Asked before the form is shown, so somebody arriving on a dead link is told
 * why on the page rather than after typing a password twice. The name comes
 * back so the page can address them -- no secret is spent doing that, since
 * whoever holds the token had it emailed to them.
 */
router.get(
  '/set-password/:token',
  setupThrottle,
  wrap(async (req, res) => {
    const check = verifySetupToken(req.params.token);
    if (!check.ok) {
      return res.json({
        data: {
          valid: false,
          reason: check.reason,
          expired: !!check.expired,
          used: !!check.used,
          reset: !!check.reset,
        },
      });
    }
    // `reset` so the page says "choose a new password" to somebody who asked
    // for one, rather than welcoming them to an account they have had for years.
    // Whose account it is, so the page is headed by the name the email was,
    // whatever address the link was opened at.
    res.json({
      data: {
        valid: true, name: check.account.name, email: check.account.email, reset: !!check.reset, brand: providerBrand(check.account),
      },
    });
  }),
);

/** What somebody's password must not be built on: who they are and where they work. */
function whoIs(account) {
  const company = account.tenant_id
    ? db.prepare('SELECT name FROM tenants WHERE id = ?').get(account.tenant_id)
    : account.reseller_id
      ? db.prepare('SELECT name FROM resellers WHERE id = ?').get(account.reseller_id)
      : null;
  return [account.name, account.email, company?.name ?? portalName()];
}

const setPasswordSchema = z.object({
  token: z.string().min(1),
  password: newPassword(),
});

router.post(
  '/set-password',
  setupThrottle,
  wrap(async (req, res) => {
    const body = parse(setPasswordSchema, req.body, signInPassword);
    const check = verifySetupToken(body.token);
    // 410 rather than 401: the link was real, and what is wrong with it is
    // that it is finished. A 401 reads as "you are not allowed", which sends
    // somebody looking for a permission problem that does not exist.
    if (!check.ok) throw new HttpError(410, check.reason);

    const table = check.kind === 'staff' ? 'staff' : 'users';
    refusePersonalPassword(body.password, whoIs(db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(check.id)));
    // Stamped in the same statement as the hash, exactly as change-password
    // does: every session issued before this instant stops working, and the
    // link itself stops verifying because its fingerprint has moved.
    db.prepare(
      `UPDATE ${table} SET password_hash = ?, password_changed_at = datetime('now')${table === 'users' ? ", temp_password = ''" : ''} WHERE id = ?`,
    ).run(bcrypt.hashSync(body.password, 10), check.id);
    // Chosen by them, from a link only their mailbox had, while the web page
    // is on for them: that is the web's password and is not asked for again.
    const personal = table === 'users' && personalPortalOn(db.prepare('SELECT * FROM users WHERE id = ?').get(check.id));
    if (table === 'users') {
      db.prepare(`UPDATE users SET portal_password_at = ${personal ? "datetime('now')" : 'NULL'} WHERE id = ?`).run(check.id);
    }

    const fresh = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(check.id);
    const actor = check.kind === 'staff' ? asActor(fresh) : fresh;
    req.user = actor;
    audit(req, {
      action: 'auth.password_set',
      entity: check.kind === 'staff' ? 'staff' : 'user',
      entityId: check.id,
      detail: { email: fresh.email, via: check.reset ? 'forgot_password' : 'welcome' },
    });
    noticeOfChange({ kind: check.kind, id: check.id, change: check.reset ? 'password' : 'password_set', actor: BY_LINK });

    const audience = !actor.is_staff && isPhoneAccount(actor) ? 'app' : 'portal';

    /*
     * A "forgot password" link sets the password and stops there.
     *
     * It is not a sign-in. All it proves is that somebody can read this
     * mailbox, and a mailbox is exactly what is lost alongside a password --
     * so a session minted here would be one that never met the second factor,
     * and a reset link would be the way round two-step sign-in. Instead the
     * person signs in as anybody does, with the password they just chose and
     * then their code. No browser is remembered either, for the same reason.
     *
     * Every other session ends, as it does when an administrator resets a
     * password: the new stamp already refuses their tokens, and ending the
     * rows takes them off the list of where this login is signed in. The
     * link is forgotten too, so it cannot be used again even before the
     * fingerprint check would refuse it.
     *
     * A welcome link does the same for a login that has a second step, or has
     * to have one. It can be sent again to somebody who has been here for
     * years, and proves no more than the other: only that the mailbox is read.
     */
    const secondStep = audience === 'app' ? Boolean(appChallengeFor(actor)) : hasFactor(actor) || mfaRequirement(actor).required;
    if (check.reset || secondStep) {
      spendResetToken(check.kind, check.id);
      endAllSessions({ actor: check.kind === 'staff' ? 'staff' : 'user', actorId: check.id, reason: 'password_changed' });
      return res.json({
        data: {
          token: null,
          signin: true,
          email: fresh.email,
          portal: audience === 'portal',
          // A phone account that may use the web page as well as the apps.
          ...(personal ? { personal_portal: true } : {}),
        },
      });
    }

    // Signed in on the spot. Having just proved they hold the address the
    // link was sent to and chosen a password, sending them to a login form to
    // type it again is a step that only ever loses people.
    //
    // A phone account gets the app audience, because it cannot use the portal
    // and a portal token would let it hold a session it can do nothing with.
    res.json({
      data: {
        token: signToken(actor, audience, { req, mfaOk: true }),
        user: publicUser(actor),
        // Which door they are now behind. A phone account setting a password
        // needs to be told to open the app, not sent to the portal that will
        // refuse them.
        portal: audience === 'portal',
        // And one that may use the web page as well. It is still the app's
        // session that is handed over: the web asks for a second factor.
        ...(personal ? { personal_portal: true } : {}),
      },
    });
  }),
);

router.get(
  '/me',
  authenticate,
  wrap(async (req, res) => res.json({ user: sessionUser(req) })),
);

/**
 * A zone this machine can actually convert into.
 *
 * Checked against Intl rather than a shipped list, because the list of
 * timezones is the operating system's and changes underneath us -- a name
 * validated against a hardcoded array and then rejected by Intl at render
 * time would be a preference that saves cleanly and breaks every screen.
 *
 * Empty is a legitimate value: it means "follow the account", which is how
 * somebody turns their own setting back off.
 */
const knownZone = (value) => {
  if (!value) return true;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
};

const timezoneSchema = z.object({
  timezone: z
    .string()
    .max(64)
    .refine(knownZone, 'That is not a timezone this server recognises'),
});

/**
 * The zone this person reads times in.
 *
 * Their own setting, not an administrative one: it changes what *they* see
 * and nothing else. Blank means follow the account, which is the default and
 * the way back to it.
 */
router.put(
  '/timezone',
  authenticate,
  wrap(async (req, res) => {
    const { timezone } = parse(timezoneSchema, req.body);
    // The table the account is actually in. Ids repeat across the two, so
    // updating `users` by a staff id would set an unrelated customer's
    // preference and leave the staff member's unchanged -- the same trap
    // change-password documents below.
    db.prepare(
      req.user.is_staff
        ? 'UPDATE staff SET timezone = ? WHERE id = ?'
        : 'UPDATE users SET timezone = ? WHERE id = ?',
    ).run(timezone.trim(), req.user.id);

    // Not audited. What zone somebody reads a screen in is a display
    // preference, not an action on the system, and an audit log that records
    // it is one people stop reading.
    res.json({ user: publicUser({ ...req.user, timezone: timezone.trim() }) });
  }),
);

const passwordSchema = z.object({
  current_password: z.string().min(1),
  new_password: newPassword(),
});

router.post(
  '/change-password',
  authenticate,
  // The answer is a new session, so it takes one that is signed in. With only
  // the password behind it, this was a way past the second factor.
  requireMfaComplete,
  wrap(async (req, res) => {
    const { current_password, new_password } = parse(passwordSchema, req.body, signInPassword);
    if (!bcrypt.compareSync(current_password, req.user.password_hash)) {
      throw new HttpError(400, 'Current password is incorrect');
    }
    refusePersonalPassword(new_password, whoIs(req.user), 'new_password');
    const session = sessionById(req.sessionId);
    if (session?.password_due && new_password === current_password) {
      throw new HttpError(422, 'Choose a password that is different from the one you were given', {
        new_password: 'The same as the one you were given',
      });
    }
    // The table the account is actually in. Ids repeat across the two, so
    // updating `users` by a staff id would set an unrelated customer's
    // password and leave the staff member's unchanged -- and both halves of
    // that are silent.
    // Stamped in the same statement as the hash. Every session issued before
    // this instant stops working -- see authenticate() -- which is the point
    // of changing a password after somebody else has had it.
    db.prepare(
      req.user.is_staff
        ? `UPDATE staff SET password_hash = ?, password_changed_at = datetime('now') WHERE id = ?`
        : `UPDATE users SET password_hash = ?, password_changed_at = datetime('now'), temp_password = '' WHERE id = ?`,
    ).run(bcrypt.hashSync(new_password, 10), req.user.id);
    // Theirs, chosen on the web page. See owesPassword.
    if (req.tokenAudience === 'portal' && isPersonal(req.user)) {
      db.prepare(`UPDATE users SET portal_password_at = datetime('now') WHERE id = ?`).run(req.user.id);
    }
    // And every remembered browser. Somebody changing their password because
    // they were phished expects the other machine to be shut out, and a
    // remembered browser is precisely a machine that will not be asked for a
    // code -- so leaving those rows behind would mean the attacker needed only
    // the new password, which is the one thing a password change does not
    // protect against on its own.
    const forgotten = forgetAllDevices(req.user, 'password_changed');
    audit(req, {
      action: 'auth.password_changed',
      entity: req.user.is_staff ? 'staff' : 'user',
      entityId: req.user.id,
      detail: { devices_forgotten: forgotten },
    });
    noticeOfChange({ kind: req.user.is_staff ? 'staff' : 'user', id: req.user.id, change: 'password', actor: req.user });
    // Including the one being used to make the change, so a fresh one comes
    // back with the response. Without it, changing your own password signs you
    // out on the next click -- which reads as the change having gone wrong and
    // teaches people not to do it.
    const fresh = db
      .prepare(req.user.is_staff ? 'SELECT * FROM staff WHERE id = ?' : 'SELECT * FROM users WHERE id = ?')
      .get(req.user.id);
    const token = signToken(req.user.is_staff ? asActor(fresh) : fresh, req.tokenAudience ?? 'portal', { req, mfaOk: true });
    // Somebody changing their password because they were phished expects the
    // other session to end. The iat check in authenticate() already refuses
    // the old *token*; this ends the *session*, so it also disappears from the
    // list of where they are signed in rather than lingering as a live row.
    //
    // All of them but the fresh one just minted, which is this one's
    // replacement -- and so is handed whatever app install this one held
    // first. Ending a session signs its install out (lib/sessions.js), and a
    // phone that changes its own password is not signing out.
    handOverInstalls(req.sessionId, sessionOf(token));
    endAllSessions({
      actor: req.user.is_staff ? 'staff' : 'user',
      actorId: req.user.id,
      reason: 'password_changed',
      except: sessionOf(token),
    });
    res.json({
      ok: true,
      token,
      // Reported rather than done quietly. Somebody who had four machines
      // remembered has just made all four ask for a code again, and finding
      // that out at a laptop in another office is worse than being told here.
      devices_forgotten: forgotten,
    });
  }),
);

/**
 * One-click demo logins. Only exposed when DEMO_MODE=true so a production
 * deployment can't be walked into.
 */
router.get(
  '/demo-accounts',
  wrap(async (_req, res) => {
    // Whether "Forgot password?" can work here, on the one public answer the
    // sign-in page already reads. Added to every answer, demo or not.
    const forgot_password = canSendResetLinks();
    if (process.env.DEMO_MODE !== 'true') return res.json({ enabled: false, accounts: [], forgot_password });
    const accounts = db
      .prepare(
        `SELECT u.email, u.name, u.role, r.name AS reseller, t.name AS tenant
           FROM users u
           LEFT JOIN resellers r ON r.id = u.reseller_id
           LEFT JOIN tenants   t ON t.id = u.tenant_id
          -- The seed writes admin@acme.demo.com, so the pattern has to allow
          -- something between the @ and the demo domain. '%@demo.%' matched
          -- none of them and this panel has been empty since the seed changed
          -- shape.
          WHERE u.email LIKE '%demo.com'
            -- A phone account cannot sign in here, so offering it as a
            -- one-click demo login would be offering a button that fails.
            AND u.account_kind != 'phone'
          ORDER BY CASE u.role WHEN 'super_admin' THEN 1 WHEN 'reseller_admin' THEN 2
                               WHEN 'customer_admin' THEN 3 ELSE 4 END, u.email`,
      )
      .all();
    res.json({ enabled: true, password: process.env.DEMO_PASSWORD || 'demo1234', accounts, forgot_password });
  }),
);

export function publicUser(u) {
  const reseller = u.reseller_id
    ? db
        .prepare(
          // A code somebody can read down a phone line. Derived from the row
          // rather than stored, so it cannot drift from the account it names
          // and there is no second thing to keep unique.
          `SELECT id, name, brand_name, brand_color, logo_updated_at,
                  'RS-' || substr('0000' || id, -4) AS code
             FROM resellers WHERE id=?`,
        )
        .get(u.reseller_id)
    : null;
  const tenant = u.tenant_id
    ? db
        .prepare('SELECT id, name, slug, status, plan_id, timezone FROM tenants WHERE id=?')
        .get(u.tenant_id)
    : null;
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    reseller_id: u.reseller_id,
    can_price: u.can_price ?? 0,
    // Whether the platform, not this person's reseller, bills their
    // customers (the Co-Op agreement). The screens use it to leave out the
    // billing buttons the server would refuse, not to decide anything.
    platform_bills: Boolean(u.is_staff && u.reseller_id && platformBills(db.prepare('SELECT * FROM resellers WHERE id = ?').get(u.reseller_id))),
    account_kind: u.account_kind ?? 'portal',
    // Which portal this login belongs in: staff get the reseller/platform
    // console, everyone else the PBX for their account.
    is_staff: !!u.is_staff,
    // Support, Billing and Read-only only: what the server will let them do,
    // so the pages offer nothing else. Nobody else's answer has it.
    ...(u.is_staff && isLimitedRole(u.role) ? { platform: platformView(u.role) } : {}),
    tenant_id: u.tenant_id,
    reseller,
    tenant,
    // Whose name the portal shows them, which is not always their reseller's:
    // see services/branding.js.
    brand: portalBrand(u),
    // What zone this person reads times in, and whether they picked it.
    //
    // Two fields rather than one because the screen has to be able to say
    // *why* it is showing Eastern -- "your account is in New York" and "you
    // chose New York" are different answers, and only one of them is a thing
    // somebody would think to go and change.
    timezone: viewerTimezone(u, tenant),
    timezone_own: u.timezone || '',
    last_login_at: u.last_login_at,
    // Whether this login has a second factor. The secret and the backup code
    // hashes never leave the server -- this is only what the screen needs to
    // decide between "set one up" and "remove it".
    mfa_enabled: !!u.mfa_enabled,
    // And whether this login is allowed to be without one. The Settings page
    // offered "Remove the authenticator" to everybody and let the server
    // answer 403, which is a button whose only job is to produce an error --
    // and reads as the portal being broken rather than as a policy.
    ...(() => {
      const needs = mfaRequirement(u);
      return { mfa_required: needs.required, mfa_required_reason: needs.reason };
    })(),
    // And whether a code can be texted. The number itself never travels: the
    // last four is what somebody needs to recognise their own handset, and the
    // whole number on a settings page is a shopping list for the SIM swap that
    // is the reason this channel is the weaker one.
    mfa_sms_enabled: !!u.mfa_sms_enabled,
    mfa_sms_masked: u.mfa_sms_enabled ? maskNumber(u.mfa_sms_number) : '',
    // Whether the platform can send one at all, so the screen offers enrolling
    // a number only where doing so would produce a working factor.
    mfa_sms_available: smsFactorAvailable(),
  };
}

/**
 * The zone one signed-in person reads timestamps in.
 *
 * Everything the API returns is UTC, and the portal used to render all of it
 * in whatever zone the browser was in. That is right often enough to hide how
 * wrong it is the rest of the time: a technician in Denver reading a Boston
 * customer's call history sees times two hours off the ones the customer is
 * describing down the phone, with nothing on screen suggesting the two
 * disagree.
 *
 * The account's zone is the fallback rather than the browser's, because on a
 * phone system that is the zone the calls actually happened in -- and it is
 * the same for everyone looking at the account, which is what makes two
 * people able to talk about one call. Somebody who wants their own says so.
 *
 * Platform and reseller staff have no single account, so they fall through to
 * PLATFORM_TIMEZONE. They are the people most likely to set their own.
 */
export function viewerTimezone(u, tenant = null) {
  const own = String(u?.timezone ?? '').trim();
  if (own) return own;
  const account = tenant ?? (u?.tenant_id
    ? db.prepare('SELECT timezone FROM tenants WHERE id=?').get(u.tenant_id)
    : null);
  return account?.timezone || process.env.PLATFORM_TIMEZONE || 'America/New_York';
}
