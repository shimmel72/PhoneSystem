import { db } from '../db/index.js';

/**
 * Addresses mail could not be delivered to.
 *
 * A mail server that refuses a recipient while the message is being handed
 * over (SMTP's "550 no such user") says so to the sender at once, and the
 * mail driver passes the refused addresses up (MailError.rejected).
 *
 * Most come back later: Amazon and Telnyx accept every message and find out
 * afterwards. They say so to routes/mail-webhooks.js, once the operator has
 * asked them to (docs/amazon-ses.md, docs/telnyx-email.md).
 *
 * Either is recorded here, and an account whose billing address it is shows
 * "billing email is bouncing" until the address is changed or takes mail
 * again.
 *
 * IT STOPS NOTHING. No message is ever held back because of a row here: a
 * 911 notice or a sign-in code to an address that bounced last month is worth
 * trying every time.
 */

/** Where each notice says it came from, for the sources that say so afterwards. */
const LATE = new Set(['amazon', 'telnyx']);

const norm = (address) => String(address ?? '').trim().toLowerCase();

/** Writes down that `address` was refused. Never throws: it is a note, not the send. */
export function recordBounce({ address, tenantId = null, kind = 'bounce', source = 'smtp', detail = '' }) {
  try {
    const to = norm(address);
    if (!to) return false;
    const what = kind === 'complaint' ? 'complaint' : 'bounce';
    // The words are somebody else's mail server's. Kept short and on one line.
    const said = String(detail).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300);
    if (LATE.has(source)) {
      if (typeof address !== 'string' || to.length > 320 || !to.includes('@')) return false;
      // A provider says it again for every message to the same address -- a
      // voicemail at a time -- and one row that says when last is enough.
      const again = db
        .prepare("UPDATE mail_bounces SET detail = ?, created_at = datetime('now') WHERE address = ? AND kind = ? AND source = ? AND cleared_at IS NULL")
        .run(said, to, what, source);
      if (again.changes) return true;
      db.prepare("DELETE FROM mail_bounces WHERE created_at < datetime('now', '-400 days')").run();
    }
    db.prepare(
      `INSERT INTO mail_bounces (address, tenant_id, kind, source, detail) VALUES (?,?,?,?,?)`,
    ).run(to, Number(tenantId ?? accountUsing(to)) || null, what, source, said);
    return true;
  } catch (err) {
    console.error(`[mail] could not record a bounce: ${err.message}`);
    return false;
  }
}

/**
 * The account an address belongs to, for a notice that names only the
 * address. So that what is written about it goes when the account does.
 */
function accountUsing(address) {
  return (
    db.prepare("SELECT id FROM tenants WHERE lower(billing_email) = ? ORDER BY status = 'cancelled', id LIMIT 1").get(address)?.id
    ?? db.prepare('SELECT tenant_id AS id FROM users WHERE lower(email) = ? AND tenant_id IS NOT NULL LIMIT 1').get(address)?.id
    ?? null
  );
}

/**
 * A message to `address` was accepted for sending.
 *
 * That ends a refusal made at the same moment of sending. It says nothing
 * against one that came back afterwards, because Amazon and Telnyx accept
 * the message first either way: such a bounce is let go only once it is a day
 * old, by when a bad address would have been reported again, and a complaint
 * after a month.
 */
export function clearBounces(address) {
  try {
    const to = norm(address);
    if (!to) return 0;
    return db
      .prepare(
        `UPDATE mail_bounces SET cleared_at = datetime('now')
          WHERE address = ? AND cleared_at IS NULL
            AND (source NOT IN ('amazon','telnyx')
                 OR created_at < datetime('now', CASE kind WHEN 'complaint' THEN '-30 days' ELSE '-1 day' END))`,
      )
      .run(to).changes;
  } catch {
    return 0;
  }
}

/** A message reached the address's mail server at `when`: bounces from before that are over. Not complaints. */
export function markDelivered(address, when) {
  const to = norm(address);
  const at = new Date(when ?? NaN);
  if (!to || Number.isNaN(at.getTime())) return 0;
  return db
    .prepare("UPDATE mail_bounces SET cleared_at = datetime('now') WHERE address = ? AND kind = 'bounce' AND cleared_at IS NULL AND created_at < ?")
    .run(to, at.toISOString().slice(0, 19).replace('T', ' ')).changes;
}

/** Every address that is bouncing or complained, newest first, and what the platform sends to it. */
export function listBounces() {
  const billing = db.prepare("SELECT name FROM tenants WHERE lower(billing_email) = ? AND status != 'cancelled' ORDER BY name LIMIT 5");
  const emergency = db.prepare("SELECT name FROM tenants WHERE lower(emergency_notify) = ? AND status != 'cancelled' ORDER BY name LIMIT 5");
  const user = db.prepare('SELECT t.name FROM users u LEFT JOIN tenants t ON t.id = u.tenant_id WHERE lower(u.email) = ? LIMIT 1');
  return db
    .prepare("SELECT id, address, kind, source, detail, created_at FROM mail_bounces WHERE cleared_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 500")
    .all()
    .map((r) => ({
      ...r,
      used_for: [
        ...emergency.all(r.address).map((t) => ({ what: '911', account: t.name })),
        ...billing.all(r.address).map((t) => ({ what: 'billing', account: t.name })),
        ...user.all(r.address).map((t) => ({ what: 'user', account: t.name ?? '' })),
      ],
    }));
}

/** Somebody fixed it, and says so. */
export function dismissBounce(id) {
  const row = db.prepare('SELECT * FROM mail_bounces WHERE id = ? AND cleared_at IS NULL').get(Number(id));
  if (row) db.prepare("UPDATE mail_bounces SET cleared_at = datetime('now') WHERE id = ?").run(row.id);
  return row ?? null;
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
