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

/**
 * Whether a line can actually carry a call right now.
 *
 * ---------------------------------------------------------------------------
 * Why the line's own status is not the whole answer
 *
 * A person's service is their login. Disable it and the pjsip renderer stops
 * emitting endpoints for their devices -- so their handsets cannot even
 * REGISTER -- and the dialplan answers their number with the not-in-service
 * prompt. The extension row is untouched by any of that: it still says
 * 'active', because nothing about the line changed. Only its holder did.
 *
 * That gap is invisible on the switch, where the rule is spelled out twice in
 * SQL, and visible everywhere a client reads `status` and believes it. The
 * app's directory did exactly that and listed people whose service was off,
 * which is a name somebody taps and a call that reaches a recording.
 *
 * So the rule is written once, here, in the same terms the renderers use:
 *
 *   the line is active, and either nobody holds it or its holder's login is.
 *
 * A line nobody holds is deliberately in service. A lobby phone, a conference
 * room, a ring group -- these have no user by design, and the switch rings
 * them for exactly that reason.
 * ---------------------------------------------------------------------------
 *
 * @param line  `{ status, user_id, user_status }` -- the shape the extension
 *              queries already return once they join users.
 */
export function lineHasService(line) {
  if (!line || line.status !== 'active') return false;

  // Nothing answers here, and the switch says so out loud: the dialplan
  // generator renders Playback(ss-noservice) for this exact state. A number
  // whose own dialplan intercepts the call is not a number to offer anybody.
  // The schema is explicit that this is the different thing from a shared
  // line -- "'user' with a NULL user_id is still a shared line... 'unassigned'
  // is the different thing -- there is nowhere for the call to go at all."
  if ((line.assigned_type ?? 'user') === 'unassigned') return false;

  // A line nobody holds is deliberately in service: a lobby phone, a
  // conference room, the desk between two hires. What it must not be is a
  // line still wearing the name of somebody whose service was switched off --
  // and that is prevented at the other end, by releaseLinesHeldBy taking the
  // name off at the moment the holder goes, rather than by a rule here that
  // could not tell the two apart.
  if (!line.user_id) return true;

  return line.user_status === 'active';
}
