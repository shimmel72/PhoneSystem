import { db } from '../db/index.js';
import { platformSetting } from '../lib/platform-settings.js';
import { escapeHtml, facts, greeting, p, callout, renderEmail } from '../lib/email-layout.js';
import { brandForTenant } from './branding.js';
import { sendQuietly } from './account-notices.js';

/**
 * Telling a customer where their number port has got to.
 *
 * A port takes days to weeks and is decided by another carrier, so the
 * customer otherwise learns of each step only by asking. This emails the
 * account's administrators whenever the order moves to a new stage.
 *
 * Off until the platform operator turns it on (Settings → System → Customer
 * notices), because it is a new email customers would start receiving.
 */

const WORDS = {
  submitted: ['Your number transfer has been sent to your old carrier', 'We have sent the request to move your numbers to your current carrier. They usually answer within a few working days.'],
  pending: ['Your old carrier is reviewing your number transfer', 'Your current carrier is checking the request against their records.'],
  foc: ['Your number transfer has a date', 'Your current carrier has agreed a date for the move.'],
  completed: ['Your numbers have moved', 'The transfer is complete: your numbers now ring on this phone system. Check each one rings where you expect.'],
  rejected: ['Your number transfer needs attention', 'Your current carrier refused the request. The reason is below; it usually means a detail did not match their records exactly. Correct it and the request can be sent again.'],
  cancel_pending: ['Your number transfer is being cancelled', 'The request to cancel the transfer has been sent.'],
  cancelled: ['Your number transfer was cancelled', 'The transfer will not go ahead. Your numbers stay with your current carrier.'],
};

export const portEmailsOn = () => platformSetting('port_status_emails') === '1';

export function portStatusEmail({ to, order, status, numbers, brand, tenant, error = '' }) {
  const [subject, what] = WORDS[status] ?? ['Your number transfer has changed', 'Your number transfer has moved to a new stage.'];
  const rows = [
    ['Reference', order.reference],
    ['Numbers', numbers.join(', ') || '—'],
    ...(status === 'foc' && order.foc_date ? [['Date', order.foc_date]] : []),
  ];
  const text = [
    'Hello,',
    '',
    what,
    '',
    ...rows.map(([k, v]) => `${k}: ${v}`),
    ...(error ? ['', `Reason given: ${error}`] : []),
    '',
    'You can follow it under Phone numbers → Porting in the portal.',
    '',
  ].join('\n');
  const body = [
    greeting(''),
    p(escapeHtml(what)),
    facts(rows),
    error ? callout('warning', escapeHtml(error), { title: 'Reason given' }) : '',
    p('You can follow it under Phone numbers → Porting in the portal.', { size: 14 }),
  ].join('');
  return {
    to,
    subject,
    text,
    html: renderEmail({
      brand,
      subject,
      preheader: what,
      eyebrow: 'Number transfer',
      title: subject,
      context: tenant?.name ?? '',
      body,
      footer: 'Sent each time a number transfer for your account changes stage.',
    }),
  };
}

/** Emails the account's administrators about a port's new stage, if that is switched on. Never throws. */
export function noticeOfPortStatus(order, status) {
  try {
    if (!portEmailsOn() || !order?.tenant_id || status === 'draft') return;
    const fresh = db.prepare('SELECT * FROM port_orders WHERE id = ?').get(order.id) ?? order;
    const admins = db
      .prepare("SELECT email FROM users WHERE tenant_id = ? AND role = 'customer_admin' AND status = 'active' ORDER BY id")
      .all(order.tenant_id)
      .map((r) => r.email);
    if (!admins.length) return;
    const numbers = db.prepare('SELECT e164 FROM port_numbers WHERE order_id = ? ORDER BY e164').all(order.id).map((r) => r.e164);
    const { brand, tenant } = brandForTenant(order.tenant_id);
    for (const to of admins) {
      sendQuietly(
        portStatusEmail({ to, order: fresh, status, numbers, brand, tenant, error: status === 'rejected' ? fresh.last_error : '' }),
        `port ${order.reference} ${status}`,
      );
    }
  } catch (err) {
    console.error(`[notice] port ${order?.reference} ${status} not emailed: ${err.message}`);
  }
}
