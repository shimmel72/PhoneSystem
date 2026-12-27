import { db } from '../db/index.js';
import { localDate } from './billing.js';
import { platformAlertEmail } from './ceiling-alerts.js';
import { payoutDetailsChangedEmail, payoutStatementEmail } from './email-templates.js';
import { mailer } from './mailer.js';
import { METHODS, utc } from './reseller-payout-details.js';
import { platformZone } from './reseller-payouts.js';

/**
 * What resellers are emailed about their money: that a statement was issued,
 * where the operator has turned that on for them; and, always, that the
 * place their money is sent was changed.
 *
 * Each address is a row (reseller_notices), written when the thing happens
 * and settled when the mail server takes the message. One it could not be
 * given to is tried again on the hourly run, for a week.
 */

const KEEP_TRYING_DAYS = 7;

/** Each address once, without a name in front of it (MAIL_FROM may have one). */
const clean = (list) => [...new Set(list.map((a) => String(a ?? '').replace(/^.*<([^>]*)>.*$/, '$1').trim().toLowerCase()).filter(Boolean))];

const administrators = (resellerId) =>
  db
    .prepare("SELECT email FROM staff WHERE reseller_id = ? AND role = 'reseller_admin' AND status = 'active' ORDER BY id")
    .all(resellerId)
    .map((s) => s.email);

const add = (resellerId, kind, refId, addresses) => {
  const insert = db.prepare('INSERT OR IGNORE INTO reseller_notices (reseller_id, kind, ref_id, address) VALUES (?,?,?,?)');
  for (const address of clean(addresses)) insert.run(resellerId, kind, refId, address);
};

/**
 * Payout details were changed: everybody who was in a position to know
 * before the change hears of it. The address on the details it replaces, the
 * reseller's administrators, and the platform. The new address is not told
 * on its own account -- if this was a theft, it is the thief's.
 */
export function noticeOfChange({ row, replaces, withdrew }) {
  add(row.reseller_id, 'payout_details', row.id, [
    replaces?.contact_email, withdrew?.contact_email, ...administrators(row.reseller_id), platformAlertEmail(),
  ]);
}

/**
 * Statements issued since the operator turned the email on for their
 * reseller, that nobody has been told of. Found rather than handed over, so
 * one cut by the hourly run and one cut by hand are the same.
 */
export function noticesOfStatements() {
  const rows = db
    .prepare(
      `SELECT s.id, s.reseller_id, r.support_email FROM reseller_statements s JOIN resellers r ON r.id = s.reseller_id
        WHERE r.statement_emails_since IS NOT NULL AND r.house = 0 AND s.issued_at >= r.statement_emails_since
          AND s.issued_at >= datetime('now', '-${KEEP_TRYING_DAYS} days')
          AND NOT EXISTS (SELECT 1 FROM reseller_notices n WHERE n.kind = 'statement' AND n.ref_id = s.id)`,
    )
    .all();
  for (const s of rows) add(s.reseller_id, 'statement', s.id, statementAddresses(s.reseller_id, s.support_email));
}

/** Who a statement goes to: the payout contact in force, else the reseller's administrators, else its support address. */
export function statementAddresses(resellerId, supportEmail = '') {
  const contact = db
    .prepare(
      `SELECT contact_email FROM reseller_payout_details
        WHERE reseller_id = ? AND withdrawn_at IS NULL AND (hold_until IS NULL OR hold_until <= datetime('now'))
        ORDER BY id DESC LIMIT 1`,
    )
    .get(Number(resellerId))?.contact_email;
  if (contact) return clean([contact]);
  const people = clean(administrators(Number(resellerId)));
  return people.length ? people : clean([supportEmail]);
}

const link = () => (process.env.PUBLIC_BASE_URL ? `${String(process.env.PUBLIC_BASE_URL).replace(/\/+$/, '')}/payouts` : '');

const inWords = (row) =>
  row ? `${METHODS[row.method] ?? row.method}${row.account_last4 ? `, account ending ${row.account_last4}` : ''}` : '';

/** The message for one row, or null when what it was about no longer stands. */
function compose(n) {
  const reseller = db.prepare('SELECT * FROM resellers WHERE id = ?').get(n.reseller_id);
  if (n.kind === 'statement') {
    const s = db.prepare('SELECT * FROM reseller_statements WHERE id = ?').get(n.ref_id);
    if (!s || reseller.house || !reseller.statement_emails_since) return null;
    const invoices = db.prepare('SELECT count(DISTINCT invoice_id) AS n FROM reseller_earnings WHERE statement_id = ?').get(s.id).n;
    return payoutStatementEmail({
      reseller: reseller.name, number: s.number, period: s.period, totalCents: s.total_cents, dueDate: s.due_date,
      paid: s.status === 'paid', invoices, link: link(),
    });
  }
  const row = db.prepare('SELECT * FROM reseller_payout_details WHERE id = ?').get(n.ref_id);
  if (!row) return null;
  const before = db
    .prepare(
      `SELECT * FROM reseller_payout_details WHERE reseller_id = ? AND id < ? AND withdrawn_at IS NULL ORDER BY id DESC LIMIT 1`,
    )
    .get(row.reseller_id, row.id);
  return payoutDetailsChangedEmail({
    reseller: reseller.name,
    from: inWords(before),
    to: inWords(row),
    by: row.set_by,
    changedOn: localDate(platformZone(), utc(row.set_at)),
    holdUntil: row.hold_until ? localDate(platformZone(), utc(row.hold_until)) : null,
    cancelled: Boolean(row.withdrawn_at),
    link: link(),
  });
}

/**
 * Sends what is waiting. Called right after a change, and hourly for what a
 * mail server could not take at the time.
 *
 * A row is claimed by the time it was last tried, so two of these at once --
 * a change being saved while the hourly run is on -- do not both send it.
 */
export async function runResellerNotices() {
  const out = { sent: [], errors: [] };
  noticesOfStatements();
  db.prepare(
    `UPDATE reseller_notices SET state = 'dropped' WHERE state = 'waiting' AND created_at < datetime('now', '-${KEEP_TRYING_DAYS} days')`,
  ).run();
  const m = mailer();
  if (!m.configured) return out;
  const waiting = db
    .prepare("SELECT * FROM reseller_notices WHERE state = 'waiting' AND (tried_at IS NULL OR tried_at < datetime('now', '-10 minutes')) ORDER BY id")
    .all();
  const claim = db.prepare(
    `UPDATE reseller_notices SET tried_at = datetime('now')
      WHERE id = ? AND state = 'waiting' AND (tried_at IS NULL OR tried_at < datetime('now', '-10 minutes'))`,
  );
  const settle = db.prepare('UPDATE reseller_notices SET state = ?, detail = ?, sent_at = ? WHERE id = ?');
  for (const n of waiting) {
    if (!claim.run(n.id).changes) continue;
    try {
      const message = compose(n);
      if (!message) {
        settle.run('dropped', '', null, n.id);
        continue;
      }
      await m.send({ to: n.address, ...message });
      settle.run('sent', '', new Date().toISOString().replace('T', ' ').slice(0, 19), n.id);
      out.sent.push({ to: n.address, kind: n.kind });
    } catch (err) {
      const reason = String(err?.message ?? err).slice(0, 300);
      settle.run(err?.permanent && err.rejected?.length ? 'refused' : 'waiting', reason, null, n.id);
      out.errors.push({ to: n.address, kind: n.kind, error: reason });
    }
  }
  return out;
}

/** Who was told of a change, for the page: a notice that did not arrive is a phone call to make. */
export const noticesFor = (kind, refId) =>
  db.prepare('SELECT address, state, detail, sent_at FROM reseller_notices WHERE kind = ? AND ref_id = ? ORDER BY id').all(kind, Number(refId));
