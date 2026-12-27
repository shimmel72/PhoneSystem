import bcrypt from 'bcryptjs';
import { audit } from './audit.js';
import { HttpError } from './http.js';
import { verifyCode } from './mfa-sms.js';
import { decrypt } from './secrets.js';
import { verifyTotp } from './totp.js';

/**
 * The person at the screen, proved again: their password and a code.
 *
 * For the two things that a session left open on a desk must not be enough
 * for: a new set of one's own backup codes, and taking somebody else's
 * authenticator off.
 *
 * A backup code is not taken here. It stands in for the phone once, to get
 * in; accepted here, one found on a card would make ten more of itself.
 *
 * Refused with a 422 and not a 401: a 401 is what the browser signs out on.
 */

/** What this login can show as its second step now: the app, a texted code, or nothing. */
export const confirmsBy = (user) => (user.mfa_enabled && user.mfa_secret ? 'totp' : user.mfa_sms_enabled && user.mfa_sms_number ? 'sms' : '');

export function confirmSelf(req, { password, code }) {
  const { user } = req;
  const by = confirmsBy(user);
  if (!by) {
    throw new HttpError(409, 'Set up two-step sign-in for yourself first, under Settings. This needs a code from it.');
  }
  const refuse = (field, message) => {
    audit(req, {
      action: 'auth.confirm_failed',
      entity: user.is_staff ? 'staff' : 'user',
      entityId: user.id,
      detail: { wrong: field },
    });
    throw new HttpError(422, message);
  };
  if (!bcrypt.compareSync(password, user.password_hash)) refuse('password', 'That password is not right.');
  const right = (by === 'totp' && verifyTotp(decrypt(user.mfa_secret), code)) ||
    // Only when it has the six digits of one: anything else would cost an
    // attempt on a code that was texted for something else.
    (user.mfa_sms_enabled && /^\d{6}$/.test(String(code).trim()) && verifyCode({ user, code, purpose: 'login' }).ok);
  if (!right) refuse('code', 'That code is not right. Use the one that is showing now; a backup code does not work here.');
}
