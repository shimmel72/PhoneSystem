import { db } from '../db/index.js';

/**
 * Addresses billing mail could not be delivered to.
 *
 * What this portal can know, and only that. A mail server that refuses a
 * recipient while the message is being handed over (SMTP's "550 no such
 * user") says so to the sender at once, and the mail driver passes the
 * refused addresses up (MailError.rejected). That is recorded here, against
 * the account it was for, and the account then shows "billing email is
 * bouncing" until a later message to the same address is accepted or the
 * address is changed.
 *
 * A bounce that comes back later -- most of them: the receiving server
 * accepts the message and returns it an hour after -- goes to MAIL_FROM's
 * mailbox, or to the provider's own bounce notifications (Amazon SES sends
 * them through SNS; Telnyx through its webhooks), none of which this portal
 * receives yet. docs/payments.md says what to set up to watch for them.
 */

const norm = (address) => String(address ?? '').trim().toLowerCase();

/** Writes down that `address` was refused. Never throws: it is a note, not the send. */
export function recordBounce({ address, tenantId = null, kind = 'bounce', source = 'smtp', detail = '' }) {
  try {
    const to = norm(address);
    if (!to) return false;
    db.prepare(
      `INSERT INTO mail_bounces (address, tenant_id, kind, source, detail) VALUES (?,?,?,?,?)`,
    ).run(to, tenantId ? Number(tenantId) : null, kind === 'complaint' ? 'complaint' : 'bounce', source, String(detail).slice(0, 300));
    return true;
  } catch (err) {
    console.error(`[mail] could not record a bounce: ${err.message}`);
    return false;
  }
}

/** A message to `address` was accepted: whatever was bouncing is not any more. */
export function clearBounces(address) {
  try {
    const to = norm(address);
    if (!to) return 0;
    return db.prepare(`UPDATE mail_bounces SET cleared_at = datetime('now') WHERE address = ? AND cleared_at IS NULL`).run(to).changes;
  } catch {
    return 0;
  }
}

/** The latest bounce still standing for an address, or null. */
export function bounceFor(address) {
  const to = norm(address);
  if (!to) return null;
  return (
    db
      .prepare(`SELECT * FROM mail_bounces WHERE address = ? AND cleared_at IS NULL ORDER BY id DESC LIMIT 1`)
      .get(to) ?? null
  );
}

/** Where an account's billing mail goes: its billing address, or its first administrator's. */
export function billingAddressOf(tenant) {
  if (!tenant) return '';
  if (tenant.billing_email) return tenant.billing_email;
  return (
    db
      .prepare(`SELECT email FROM users WHERE tenant_id = ? AND role = 'customer_admin' AND status = 'active' ORDER BY id LIMIT 1`)
      .get(tenant.id)?.email ?? ''
  );
}

/** Whether an account's billing mail is bouncing, and what the server said. */
export function billingBounce(tenant) {
  const address = billingAddressOf(tenant);
  const b = bounceFor(address);
  return b ? { address, kind: b.kind, detail: b.detail, since: b.created_at } : null;
}
