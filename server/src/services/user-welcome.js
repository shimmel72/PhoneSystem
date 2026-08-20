import { db } from '../db/index.js';
import { mailer } from './mailer.js';

/**
 * Telling somebody an account has been made for them.
 *
 * Nothing did. Creating a login wrote a row and returned it, and whoever it
 * was for found out because the person who created it happened to tell them --
 * so an administrator adding twenty staff had twenty people to chase, and the
 * ones missed simply never signed in. From the portal it looked identical to
 * twenty people who had signed in and done nothing.
 *
 * Three things this deliberately does not do:
 *
 * The password is not in it. An administrator types one on the create form, so
 * it *could* be, and it must not be: email is stored in plain text on however
 * many servers it crosses, kept indefinitely, and read by anything with access
 * to the mailbox long after the account matters. The message says an account
 * exists and who to ask for the password; the password travels however that
 * administrator chooses, which is at least a channel they picked.
 *
 * It does not fail the creation. A mail server that is down or absent must not
 * stop somebody being given a login -- the account is the point, the email is
 * a courtesy -- so this never throws. What it does instead is write down what
 * happened, which is the part that makes the difference between a courtesy and
 * a silent one: `welcome_status` on the user row says sent, filed, skipped or
 * failed, and the reason travels with it.
 *
 * And it carries no voicemail PIN. A mailbox is reachable from any phone on
 * earth with no lockout of any kind, so its PIN is the entire control on it,
 * and putting one in a message that sits in an inbox for years is the one
 * place it should never be.
 */

/**
 * The message itself, separated so what it says can be tested without a mail
 * server -- and looked at, which is the more common reason.
 */
export function composeWelcomeEmail(user, { tenant = null, invitedBy = '' } = {}) {
  const base = (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
  const where = tenant?.name ? `${tenant.name}'s phone system` : 'the phone system portal';

  const lines = [
    `Hello ${user.name},`,
    '',
    invitedBy
      ? `${invitedBy} has created an account for you on ${where}.`
      : `An account has been created for you on ${where}.`,
    '',
    `Sign in with:  ${user.email}`,
  ];

  // Without a base URL there is no address to send anybody to, and inventing
  // one would send them somewhere that does not exist. Saying so is better
  // than a link that 404s.
  if (base) lines.push(`Portal:        ${base}`);

  lines.push(
    '',
    // Said plainly, because the absence of a password in a welcome email reads
    // as an omission unless something explains it.
    'Your password is not in this email — email is not a safe place to put one.',
    invitedBy
      ? `Ask ${invitedBy} for it, and change it once you are in.`
      : 'Ask whoever set up your account for it, and change it once you are in.',
  );

  if (!base) {
    lines.push(
      '',
      'They can also tell you the address to sign in at, which is not set on this system.',
    );
  }

  return {
    to: user.email,
    subject: `Your account on ${where}`,
    text: `${lines.join('\n')}\n`,
  };
}

/**
 * Sends it, and records the outcome on the user row.
 *
 * Never throws. A creation that succeeded is not undone by a mail server, and
 * the caller has already committed the row by the time this runs.
 */
export async function sendWelcome(userId, { tenant = null, invitedBy = '' } = {}) {
  const user = db.prepare('SELECT id, email, name FROM users WHERE id = ?').get(Number(userId));
  if (!user) return { status: 'failed', error: 'The account no longer exists.' };

  const driver = mailer();
  if (!driver.configured) {
    // Not a failure of this message -- there was nothing to fail with. A state
    // of its own so the difference between "we tried and could not" and "no
    // mail is configured on this platform" survives to whoever reads it.
    return settle(user.id, {
      status: 'skipped',
      error: 'No mail transport is configured, so nobody was emailed.',
    });
  }

  try {
    await driver.send(composeWelcomeEmail(user, { tenant, invitedBy }));
    // `filed` is not `sent`: the file driver wrote a message to disk and
    // nothing carried it anywhere.
    return settle(user.id, { status: driver.name === 'file' ? 'filed' : 'sent', error: '' });
  } catch (err) {
    return settle(user.id, { status: 'failed', error: String(err.message ?? err).slice(0, 300) });
  }
}

function settle(userId, { status, error }) {
  db.prepare(
    `UPDATE users SET welcome_status = ?, welcome_error = ?, welcome_at = datetime('now')
      WHERE id = ?`,
  ).run(status, error, userId);
  return { status, error };
}
