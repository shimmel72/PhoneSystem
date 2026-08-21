import { HttpError } from './http.js';

/**
 * Whether an account can be *given* things.
 *
 * The platform already has one answer to "does this account have service",
 * and it lives in the dialplan: everything but cancelled is rendered, so a
 * suspended customer keeps its contexts and keeps taking calls -- suspension
 * is a billing hold, not a disconnection. Cancelled is the one state with no
 * service behind it, and it used to be assignable anyway: a cancelled account
 * could still be handed numbers, lines, devices, routing and logins, every
 * one of which looked configured and none of which could ever carry a call.
 *
 * Called from the paths that assign something new. Deliberately not from the
 * read paths or from edits to what already exists -- a cancelled account's
 * history stays visible, and un-cancelling it is itself an edit.
 */
export function assertTenantServed(tenant, doing = 'assign anything to it') {
  if (!tenant) throw new HttpError(404, 'Tenant not found');
  if (tenant.status === 'cancelled') {
    throw new HttpError(
      422,
      `${tenant.name} is cancelled, so it has no service and nothing new can be assigned to it. ` +
        `Reactivate the account first to ${doing}.`,
    );
  }
  return tenant;
}
