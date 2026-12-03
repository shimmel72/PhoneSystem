import { db } from '../db/index.js';
import { mailer } from './mailer.js';
import { setupLink, SETUP_TTL_SECONDS } from '../lib/setup-token.js';
import { PLATFORM_BRAND } from '../lib/email-layout.js';
import { welcomeEmail } from './email-templates.js';
import { brandForTenant, brandForReseller } from './branding.js';

/**
 * Telling somebody an account has been made for them, and letting them set
 * their own password.
 *
 * Nothing did. Creating a login wrote a row and returned it, and whoever it
 * was for found out because the person who created it happened to tell them --
 * so an administrator adding twenty staff had twenty people to chase, and the
 * ones missed simply never signed in. From the portal it looked identical to
 * twenty people who had signed in and done nothing.
 *
 * The temporary password the administrator typed goes with it when the
 * email is sent at creation. The operator's decision: a login nobody can use
 * is no login, and the person it is for has to be told the password somehow.
 * Email is stored in plain text on however many servers it crosses and kept
 * indefinitely, which is why the message says the password is temporary and
 * carries the link to set one of their own beside it -- a link that can only
 * ever be used to *set* a password, once, and expires. A welcome sent again
 * later has no password to carry: only the hash is kept, and that is right.
 *
 * Two other things this deliberately does not do:
 *
 * It does not fail the creation. A mail server that is down or absent must not
 * stop somebody being given a login -- the account is the point, the email is
 * a courtesy -- so this never throws. What it does instead is write down what
 * happened, which is the part that makes the difference between a courtesy and
 * a silent one: `welcome_status` on the row says sent, filed, skipped or
 * failed, and the reason travels with it.
 *
 * And it carries no voicemail PIN. A mailbox is reachable from any phone on
 * earth with no lockout of any kind, so its PIN is the entire control on it,
 * and putting one in a message that sits in an inbox for years is the one
 * place it should never be.
 */

/** Which table an account is in. Ids repeat across the two, so this is never implied. */
const TABLE = { user: 'users', staff: 'staff' };

/** Days, for the sentence in the email. */
const linkDays = () => Math.max(1, Math.round(SETUP_TTL_SECONDS / 86400));

/**
 * The message itself, separated so what it says can be tested without a mail
 * server -- and looked at, which is the more common reason.
 */
export function composeWelcomeEmail(user, { tenant = null, invitedBy = '', link = null, password = '', brand = PLATFORM_BRAND } = {}) {
  return welcomeEmail(user, { tenant, invitedBy, link, password, brand, linkDays: linkDays() });
}

/**
 * Whose name is on the message. A customer's account carries their
 * reseller's brand; a staff account carries the reseller it belongs to, or
 * the platform's own when it belongs to none.
 */
function brandForAccount(kind, account, tenant) {
  if (tenant?.id || account.tenant_id) return brandForTenant(tenant?.id ?? account.tenant_id).brand;
  if (kind === 'staff') return brandForReseller(account.reseller_id);
  return PLATFORM_BRAND;
}

/**
 * Sends it, and records the outcome on the row.
 *
 * Never throws. A creation that succeeded is not undone by a mail server, and
 * the caller has already committed the row by the time this runs.
 *
 * `kind` is 'user' or 'staff'. Defaulted to 'user' rather than inferred,
 * because inferring it would mean guessing from an id that exists in both
 * tables -- and guessing wrong emails the wrong person entirely.
 */
export async function sendWelcome(id, { kind = 'user', tenant = null, invitedBy = '', password = '' } = {}) {
  const table = TABLE[kind];
  if (!table) return { status: 'failed', error: `Unknown account kind: ${kind}` };

  const account = db
    .prepare(
      kind === 'staff'
        ? `SELECT id, email, name, reseller_id FROM staff WHERE id = ?`
        : `SELECT id, email, name, tenant_id FROM users WHERE id = ?`,
    )
    .get(Number(id));
  if (!account) return { status: 'failed', error: 'The account no longer exists.' };
  // Nobody to send to. Recorded rather than attempted, so a login created
  // without an address is distinguishable from one the mail server refused.
  if (!account.email) {
    return settle(table, account.id, { status: 'skipped', error: 'No email address on the account.' });
  }

  const driver = mailer();
  if (!driver.configured) {
    // Not a failure of this message -- there was nothing to fail with. A state
    // of its own so the difference between "we tried and could not" and "no
    // mail is configured on this platform" survives to whoever reads it.
    return settle(table, account.id, {
      status: 'skipped',
      error: 'No mail transport is configured, so nobody was emailed.',
    });
  }

  try {
    const link = setupLink(kind, account.id);
    await driver.send(
      composeWelcomeEmail(account, { tenant, invitedBy, link, password, brand: brandForAccount(kind, account, tenant) }),
    );
    // `filed` is not `sent`: the file driver wrote a message to disk and
    // nothing carried it anywhere.
    return settle(table, account.id, {
      status: driver.name === 'file' ? 'filed' : 'sent',
      error: '',
    });
  } catch (err) {
    return settle(table, account.id, {
      status: 'failed',
      error: String(err.message ?? err).slice(0, 300),
    });
  }
}

function settle(table, id, { status, error }) {
  db.prepare(
    `UPDATE ${table} SET welcome_status = ?, welcome_error = ?, welcome_at = datetime('now')
      WHERE id = ?`,
  ).run(status, error, id);
  return { status, error };
}
