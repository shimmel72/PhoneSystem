import { db } from '../db/index.js';
import { deleteLinesHeldBy } from './line-teardown.js';
import { HttpError } from './http.js';
import { impliedExtensionFor } from './device-lines.js';

/**
 * Endpoint users: the accounts a company may hand a line to.
 *
 * One account, listed under a company. An administrator who needs a phone is
 * not given a second login -- their existing one is added here, under the
 * company whose phone system they are on, and that membership is what makes
 * them assignable. Nothing about the account itself changes: they administer
 * exactly what they administered before, and they still sign in at the door
 * their role says (see middleware/auth.js).
 *
 * Every rule about that membership lives here, so no route re-derives it.
 */

/** Their membership of this company, or undefined. */
export function membership(userId, tenantId) {
  return db
    .prepare('SELECT * FROM endpoint_users WHERE user_id = ? AND tenant_id = ?')
    .get(Number(userId), Number(tenantId));
}

/**
 * Lists an account under a company. Idempotent, and re-activates a membership
 * that had been disabled rather than failing on the unique key.
 */
export function ensureEndpointUser(userId, tenantId, { display_name } = {}) {
  const existing = membership(userId, tenantId);
  if (existing) {
    if (existing.status !== 'active') {
      db.prepare(`UPDATE endpoint_users SET status = 'active' WHERE id = ?`).run(existing.id);
    }
    if (display_name !== undefined && display_name !== existing.display_name) {
      db.prepare('UPDATE endpoint_users SET display_name = ? WHERE id = ?').run(
        display_name,
        existing.id,
      );
    }
    return membership(userId, tenantId);
  }
  db.prepare('INSERT INTO endpoint_users (tenant_id, user_id, display_name) VALUES (?,?,?)').run(
    Number(tenantId),
    Number(userId),
    display_name ?? '',
  );
  return membership(userId, tenantId);
}

/**
 * The check every assignment path runs.
 *
 * The message names the fix rather than the rule. "That user is not on this
 * account" was true of an administrator who had simply never been added, and
 * it read as a permission problem with no way forward -- so the person who
 * could fix it in two clicks went looking for a bug instead.
 */
export function assertEndpointUser(userId, tenantId) {
  const user = db.prepare('SELECT id, name, email, status FROM users WHERE id = ?').get(Number(userId));
  if (!user) throw new HttpError(422, 'That account no longer exists');
  // A disabled login means no service -- not just no sign-in. Their lines go
  // dark and their handsets stop registering the moment the login is
  // disabled (see the dialplan and pjsip renderers, which derive it), so
  // assigning them anything new would mint a thing that cannot work until
  // somebody flips a toggle on a different screen.
  if (user.status !== 'active') {
    throw new HttpError(
      422,
      `${user.name}'s login is disabled, so they have no service and nothing can be assigned to them. ` +
        'Re-enable the login first.',
    );
  }
  const row = membership(userId, tenantId);
  if (!row) {
    throw new HttpError(
      422,
      `${user.name} is not an endpoint user of this account, so no line can be assigned to them. ` +
        'Add them under People > Endpoint users first.',
    );
  }
  if (row.status !== 'active') {
    throw new HttpError(422, `${user.name} is listed as an endpoint user but is disabled here`);
  }
  return user;
}

/**
 * A handset needs somebody with a line to ring.
 *
 * `assertEndpointUser` above answers a different question -- may this person
 * be *given* a line here -- and both are needed. Being an endpoint user is
 * what makes somebody assignable; holding a line is what makes a handset
 * assigned to them do anything.
 *
 * Without this, adding a phone for somebody with no line succeeded. The
 * device was created with a real SIP credential, registered to Asterisk,
 * showed as assigned to that person on every screen, and rang nothing --
 * because `extension_id` is derived from the line they do not have. Nothing
 * anywhere reported a fault; the Devices page said "has no extension" in
 * small amber text beside a phone somebody had just set up and walked away
 * from.
 *
 * Deliberately asked as "would impliedExtensionFor find them a line", rather
 * than counting rows: that function is what actually decides the device's
 * extension_id, so this cannot drift from it. Anything it will not accept --
 * no line at all, or only lines that are disabled -- is a handset that would
 * ring nothing, which is the thing being refused.
 */
export function assertHoldsLine(userId, tenantId, { doing = 'assign a handset to them' } = {}) {
  const user = db.prepare('SELECT id, name FROM users WHERE id = ?').get(Number(userId));
  if (!user) throw new HttpError(422, 'That account no longer exists');
  if (impliedExtensionFor(userId, tenantId)) return user;
  throw new HttpError(
    422,
    `${user.name} has no line, so a phone assigned to them would register and ring nothing. ` +
      `Switch Service on for them under People first, then ${doing}.`,
  );
}

/** The lines this account holds at this company. */
export function linesHeld(userId, tenantId) {
  return db
    .prepare(
      `SELECT id, number, display_name FROM extensions
        WHERE user_id = ? AND tenant_id = ? ORDER BY number`,
    )
    .all(Number(userId), Number(tenantId));
}

/**
 * Takes an account off a company's phone system.
 *
 * ---------------------------------------------------------------------------
 * Why their lines go with them
 *
 * This used to release the lines instead: user_id to NULL, the row left
 * standing on the reasoning that the handset on the desk still exists and the
 * number is still the company's.
 *
 * Both halves were true and neither made the leftover safe. The row kept the
 * person's name, so it went on listing them in every handset's Contacts under
 * a line they no longer held; it kept their address on the mailbox, so their
 * voicemail still reached them; and it held the number and the SIP credential,
 * so neither could be reissued to whoever replaced them. A line owned by
 * nobody was also indistinguishable from a deliberately shared one, so nothing
 * downstream could tell the difference.
 *
 * Shared phones are Resources now -- created as such, owned by nobody from the
 * start -- so a line with a holder is only ever that person's, and there is
 * nothing for it to become when they stop being here.
 *
 * Scoped to this company. A reseller's administrator holds lines at several,
 * and being taken off one must not touch the others.
 *
 * What went comes back, so the response can say it rather than reporting a
 * bare success after quietly deleting four phone lines.
 */
export function removeEndpointUser(userId, tenantId) {
  let gone = { lines: [], devices: [] };
  const drop = db.transaction(() => {
    gone = deleteLinesHeldBy(userId, tenantId);
    db.prepare('DELETE FROM endpoint_users WHERE user_id = ? AND tenant_id = ?').run(
      Number(userId),
      Number(tenantId),
    );
  });
  drop();
  return gone.lines;
}

/**
 * Whether an account is *inherently* an endpoint user -- a phone account is
 * one of its own company by definition, and there is nothing else it can be.
 * Removing that membership would leave a login that cannot administer
 * anything and cannot be given a phone, so the routes refuse instead.
 */
export function isInherent(user) {
  return (user.account_kind ?? 'portal') === 'phone';
}
