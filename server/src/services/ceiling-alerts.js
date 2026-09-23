import { db } from '../db/index.js';
import { mailer } from './mailer.js';
import { outboundCeiling } from '../lib/outbound-ceiling.js';

/**
 * Telling somebody an account has hit its outbound ceiling.
 *
 * The ceiling refuses calls; until now that was the whole of it. The refusal
 * went into the Asterisk log at Verbose(0) and nowhere else, so the two things
 * it can mean -- fraud in progress, or a ceiling set too low -- both arrived
 * as a customer complaint days later, or as a bill.
 *
 * The design problem here is not delivery, it is **volume**. A compromised
 * extension dialling flat out hits the ceiling on every attempt, hundreds of
 * times a minute. Emailing each one produces a mailbox nobody can read, and
 * the reliable consequence of that is a filter rule -- after which the alert
 * exists, fires, and is never seen again. That is the same silent failure as
 * having no alert, arrived at by a different route and harder to notice.
 *
 * So: every refusal is *recorded*, and at most one email per account per
 * cooldown goes out. The email carries the count over the window rather than
 * describing one call, because "412 calls refused in the last hour" is the
 * fact that distinguishes fraud from a busy Tuesday, and no single refusal
 * can tell you which you have.
 */

/** How long after an email about an account before another may be sent. */
const COOLDOWN_MINUTES = Math.max(1, Number(process.env.CEILING_ALERT_COOLDOWN_MIN || 60));

/** Where alerts go when nothing more specific is configured. */
const platformAlertEmail = () =>
  String(process.env.ALERT_EMAIL || process.env.MAIL_FROM || '').trim();

/**
 * Who hears about this account.
 *
 * The reseller who sold it, then the platform. Not the customer: they cannot
 * act on either cause -- they do not set the ceiling and, if this is fraud,
 * they may be the one whose extension is compromised. Telling them first is
 * how a warning becomes an argument instead of an investigation.
 */
export function alertRecipients(tenantId) {
  const row = db
    .prepare(
      `SELECT t.name AS tenant_name, r.support_email, r.name AS reseller_name
         FROM tenants t JOIN resellers r ON r.id = t.reseller_id
        WHERE t.id = ?`,
    )
    .get(Number(tenantId));

  const to = [row?.support_email, platformAlertEmail()]
    .map((e) => String(e ?? '').trim())
    .filter(Boolean);
  // Deduplicated, so a platform that is its own reseller does not send twice.
  return { to: [...new Set(to)], tenant: row };
}

/**
 * Records one refusal, and emails if the cooldown has passed.
 *
 * Never throws. It is called from the AMI event loop, where an exception
 * takes down the handling of every other event on the connection -- and a
 * failed alert must not cost the portal its registration tracking.
 */
export async function recordCeilingHit({ tenantId, ceiling, dialled = '', callerId = '', endpoint = '' }) {
  const id = Number(tenantId);
  if (!Number.isInteger(id) || id <= 0) return { recorded: false, reason: 'no tenant on the event' };

  try {
    const info = db
      .prepare(
        `INSERT INTO outbound_ceiling_hits (tenant_id, ceiling, dialled, caller_id, endpoint)
         VALUES (?,?,?,?,?)`,
      )
      .run(id, Number(ceiling) || 0, String(dialled), String(callerId), String(endpoint));

    const recent = db
      .prepare(
        `SELECT max(alerted_at) AS last FROM outbound_ceiling_hits
          WHERE tenant_id = ? AND alerted_at IS NOT NULL`,
      )
      .get(id);
    if (recent?.last) {
      const stillQuiet = db
        .prepare(`SELECT (datetime(?, ?) > datetime('now')) AS quiet`)
        .get(recent.last, `+${COOLDOWN_MINUTES} minutes`);
      // Inside the cooldown. Recorded, deliberately not emailed -- the count
      // it contributes to goes out with the next alert.
      if (stillQuiet?.quiet) return { recorded: true, alerted: false, reason: 'within the cooldown' };
    }

    const sent = await sendCeilingAlert(id);
    if (sent.sent || sent.error) {
      db.prepare(`UPDATE outbound_ceiling_hits SET alerted_at = datetime('now'), alert_error = ? WHERE id = ?`)
        .run(String(sent.error ?? '').slice(0, 300), info.lastInsertRowid);
    }
    return { recorded: true, ...sent };
  } catch (err) {
    // Losing the alert is bad; losing the AMI connection is worse.
    return { recorded: false, error: String(err.message ?? err) };
  }
}

/** How often this account has been refused lately, and what it was dialling. */
export function recentHits(tenantId, minutes = COOLDOWN_MINUTES) {
  const since = `-${Math.max(1, Math.floor(minutes))} minutes`;
  const summary = db
    .prepare(
      `SELECT count(*) AS hits, min(at) AS first_at, max(at) AS last_at, max(ceiling) AS ceiling
         FROM outbound_ceiling_hits
        WHERE tenant_id = ? AND at >= datetime('now', ?)`,
    )
    .get(Number(tenantId), since);
  const numbers = db
    .prepare(
      `SELECT dialled, count(*) AS n FROM outbound_ceiling_hits
        WHERE tenant_id = ? AND at >= datetime('now', ?) AND dialled != ''
        GROUP BY dialled ORDER BY n DESC LIMIT 10`,
    )
    .all(Number(tenantId), since);
  return { ...summary, numbers, window_minutes: minutes };
}

/**
 * The message.
 *
 * Written so somebody reading it on a phone at the weekend can decide whether
 * to get out of bed. That means the count, the numbers, and both readings of
 * what it might mean -- because the same event is a capacity problem or a
 * theft depending on facts the portal cannot see, and a message that asserts
 * one of them will be wrong half the time.
 */
export function composeCeilingAlert(tenantId) {
  const { tenant } = alertRecipients(tenantId);
  const row = db.prepare('SELECT * FROM tenants WHERE id = ?').get(Number(tenantId));
  const cap = row ? outboundCeiling(row) : null;
  const window = recentHits(tenantId);
  const name = tenant?.tenant_name ?? `account ${tenantId}`;
  const base = (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');

  const lines = [
    `${name} has hit its outbound call ceiling.`,
    '',
    `Refused calls:  ${window.hits} in the last ${window.window_minutes} minutes`,
    `Ceiling:        ${cap?.ceiling ?? window.ceiling} simultaneous outbound calls`,
    `First refusal:  ${window.first_at ?? 'unknown'}`,
    `Most recent:    ${window.last_at ?? 'unknown'}`,
  ];
  if (cap) lines.push(`Why that many:  ${cap.reason}`);

  if (window.numbers.length) {
    lines.push('', 'Numbers dialled when calls were refused:');
    for (const n of window.numbers) lines.push(`  ${n.n.toString().padStart(5)}  ${n.dialled}`);
  }

  lines.push(
    '',
    'This means one of two things, and they want opposite responses:',
    '',
    '  Fraud. A compromised extension dialling out. The giveaways are a high',
    '  count in a short window, numbers nobody at this account would call, and',
    '  refusals outside working hours. Suspend the account or the extension',
    '  before raising anything.',
    '',
    '  A ceiling set too low. The account has genuinely grown into it. The',
    '  giveaway is a modest count during business hours, dialling ordinary',
    '  numbers. Raise max_channels on the account.',
    '',
    'Raising the ceiling while it is the first case is the expensive mistake,',
    'so check the numbers above before touching it.',
  );
  if (base) lines.push('', `Account:  ${base}/customers/${tenantId}`);

  lines.push(
    '',
    `No further email about this account for ${COOLDOWN_MINUTES} minutes; refusals in the`,
    'meantime are still recorded and will be counted in the next one.',
  );

  return {
    // "Refused" rather than "warning": a subject line that says what happened
    // survives being read in a notification preview.
    subject: `${name}: ${window.hits} outbound call(s) refused at the ceiling`,
    text: `${lines.join('\n')}\n`,
  };
}

/** Sends it, if there is anywhere to send it and anything to send with. */
export async function sendCeilingAlert(tenantId) {
  const { to } = alertRecipients(tenantId);
  if (!to.length) {
    return { sent: false, error: 'The reseller has no support email and the platform has no alert address (ALERT_EMAIL), so nobody was emailed.' };
  }
  const driver = mailer();
  if (!driver.configured) {
    return { sent: false, error: 'No mail transport is configured, so nobody was emailed.' };
  }
  try {
    await driver.send({ to: to.join(', '), ...composeCeilingAlert(tenantId) });
    return { sent: true, to, error: '' };
  } catch (err) {
    return { sent: false, to, error: String(err.message ?? err) };
  }
}
