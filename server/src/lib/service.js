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

/** How many people on the account hold a subscription right now. */
export function subscriptionsHeld(db, tenantId) {
  return db
    .prepare('SELECT count(*) AS n FROM users WHERE tenant_id = ? AND plan_id IS NOT NULL')
    .get(tenantId).n;
}

/**
 * Whether the account may take one more subscription.
 *
 * The limit is the account's, set by the platform or the reseller that sold
 * it -- what the customer bought is so many seats, and giving out one more
 * without somebody upstream saying so is a sale nobody made. NULL is no
 * limit. Counted from who holds a plan, whether or not their login is
 * enabled: a disabled login still holds its seat until somebody removes the
 * subscription, so it is still one of the account's.
 *
 * Called before a subscription is added, never when one is changed or
 * removed, and never on a read: an account already over its limit -- the
 * limit was lowered after the fact -- keeps what it has and simply cannot
 * add.
 */
export function assertSubscriptionAvailable(db, tenant) {
  const cap = tenant?.max_subscriptions;
  if (cap === null || cap === undefined) return;
  const held = subscriptionsHeld(db, tenant.id);
  if (held >= cap) {
    throw new HttpError(
      422,
      `${tenant.name} is at its limit of ${cap} subscription${cap === 1 ? '' : 's'}. ` +
        'Raise the limit on the account, or remove somebody else\'s subscription first.',
    );
  }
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

  // A line nobody holds is a Resource -- a lobby phone, a conference room, a
  // warehouse handset -- created as such and owned by nobody from the start.
  // It answers, so it is in service.
  //
  // This branch also catches something else if the rest of the system lets it:
  // a line left behind when somebody's service was switched off, still wearing
  // their name. Nothing HERE can tell those apart, and it is worth being exact
  // about why, because the obvious guard is the dangerous one -- `kind` is
  // 'user' for a shared desk phone too, since a shared desk phone is not a
  // Resource, so a rule that darkened the ghost would darken every conference
  // room with it. That is a worse bug than the one it fixes.
  //
  // So the invariant is kept upstream, at every point where a line stops
  // having a holder, and there are four of them: profiles.js and users.js
  // delete the line, migrateStaffOut renames it, and the PATCH in
  // routes/extensions.js renames it. Rows written by older versions of those
  // paths are swept once at start-up -- retireOrphanedPersonLines in
  // db/index.js. This fault has been reported three times and each of the
  // first two rounds fixed a door and left the rows already through it, which
  // is why the sweep is part of the answer rather than a tidy-up.
  if (!line.user_id) return true;

  return line.user_status === 'active';
}
