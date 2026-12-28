import { HttpError } from './http.js';
import { isPlainUser } from './own-lines.js';
import { carriesPhi } from './phi.js';

/**
 * Who may let an account's calls be known outside, and which accounts may not
 * at all. For API keys and webhooks (routes/integrations.js) and for connected
 * services (routes/connectors.js).
 */

/** The account a request is about, for those who look after it. */
export function account(req) {
  const tenant = req.scope.resolveTenant(req);
  if (isPlainUser(req)) throw new HttpError(403, 'Only account administrators can change this');
  return tenant;
}

/** One of the account's own administrators: not staff, who act across accounts. */
export const isOwnAdministrator = (req, tenant) =>
  !req.user.is_staff && req.user.role === 'customer_admin' && req.user.tenant_id === tenant.id;

/** Opened by itself, and nobody has looked at who it is yet. */
export const unchecked = (tenant) => Boolean(tenant.calling_restricted && tenant.restricted_by === 'signup');

/** Refuses where it is not offered. `what` as a sentence begins with it. */
export function mayLeave(tenant, what) {
  // Call records and voicemail details are part of a patient's record, and
  // nobody they would go to is covered by the account's agreement with us.
  if (carriesPhi(tenant.id)) throw new HttpError(403, `${what} are not available on an account that holds health information.`);
  if (unchecked(tenant)) throw new HttpError(403, `${what} can be set up once your account has been checked.`);
}
