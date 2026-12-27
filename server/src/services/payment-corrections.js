import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { creditsFor, TO_CREDIT, useCustomerMoney } from './account-billing.js';
import { outstandingOnInvoice } from './billing.js';

/**
 * Putting right what was written down about money, without losing the record
 * of what was written.
 *
 *   Money returned: the customer paid more than their bills, the portal holds
 *   the rest as their credit, and somebody has sent it back. Recorded against
 *   that credit, so it is not used on a bill as well.
 *
 *   A payment undone: a cheque typed as $1,000 that was $100, or put on the
 *   wrong account. A second row of minus the amount takes it back, and what
 *   the money had been used on is owed again.
 *
 * Neither sends any money anywhere, and neither touches a payment a card
 * processor took: that is refunded to the card it came from (payments.js).
 *
 * Every cent, before and after: what arrived, less what went back, is what is
 * on bills that count plus what is held as credit.
 */

const money = (cents) => `$${(cents / 100).toFixed(2)}`;

export const RETURN_METHODS = ['check', 'transfer', 'ach', 'card', 'cash', 'other'];

const creditOf = (id) => db.prepare('SELECT * FROM account_credits WHERE id = ?').get(Number(id));

/** What was returned to an account, and what was taken back of that, newest first. */
export function returnsFor(tenantId) {
  return db
    .prepare(
      `SELECT r.id, r.credit_id, r.amount_cents, r.returned_on, r.method, r.reference, r.undoes_id, r.created_by, r.created_at,
              EXISTS (SELECT 1 FROM credit_returns u WHERE u.undoes_id = r.id) AS undone
         FROM credit_returns r WHERE r.tenant_id = ? AND r.kind = 'returned' ORDER BY r.id DESC`,
    )
    .all(Number(tenantId))
    .map((r) => ({ ...r, undone: Boolean(r.undone) }));
}

/** Records money given back to the customer out of the credit it was held as. */
export function returnCredit(creditId, { amountCents, on, method, reference = '', by = '', now = new Date() }) {
  const row = creditOf(creditId);
  const credit = row && creditsFor(row.tenant_id).find((c) => c.id === row.id);
  if (!credit) throw new HttpError(404, 'Credit not found');
  if (credit.funded_by !== 'customer') {
    throw new HttpError(409, 'This credit was given to the account, not paid by it, so there is no money of theirs to return.');
  }
  // A day that has not begun anywhere. Whoever records it may be hours ahead of
  // the account, and their today is not a mistake.
  if (on > new Date(now.getTime() + 14 * 3_600_000).toISOString().slice(0, 10)) {
    throw new HttpError(422, 'Record it once the money has gone back', { returned_on: 'This day has not come yet' });
  }
  if (amountCents > credit.remaining_cents) {
    throw new HttpError(422, `${money(credit.remaining_cents)} of this credit is left to return`, {
      amount_cents: `At most ${money(credit.remaining_cents)}`,
    });
  }
  const info = db
    .prepare(
      `INSERT INTO credit_returns (tenant_id, credit_id, kind, amount_cents, returned_on, method, reference, created_by)
       VALUES (?,?,'returned',?,?,?,?,?)`,
    )
    .run(credit.tenant_id, credit.id, amountCents, on, method, reference, by);
  return db.prepare('SELECT * FROM credit_returns WHERE id = ?').get(info.lastInsertRowid);
}

/** Takes back a return recorded by mistake: the money is the account's credit again. */
export function undoReturn(returnId, { by = '' } = {}) {
  const r = db.prepare(`SELECT * FROM credit_returns WHERE id = ? AND kind = 'returned' AND undoes_id IS NULL`).get(Number(returnId));
  if (!r) throw new HttpError(404, 'There is no record of that money being returned');
  if (db.prepare('SELECT 1 FROM credit_returns WHERE undoes_id = ?').get(r.id)) {
    throw new HttpError(409, 'That has already been undone');
  }
  return db.transaction(() => {
    db.prepare(
      `INSERT INTO credit_returns (tenant_id, credit_id, kind, amount_cents, returned_on, method, reference, undoes_id, created_by)
       VALUES (?,?,'returned',?,?,?,?,?,?)`,
    ).run(r.tenant_id, r.credit_id, -r.amount_cents, r.returned_on, r.method, r.reference, r.id, by);
    // Held again, so it pays what is owed, as it would have all along.
    return { returned: r, used: useCustomerMoney(r.tenant_id) };
  })();
}

/**
 * A paid invoice that is no longer covered is owed again, late if its day has
 * passed. And one that says it is owed and is covered is paid: the credit
 * taken back for one mistake can make up what an earlier one left short.
 */
function matchStatus(invoiceId, now) {
  const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
  const owes = outstandingOnInvoice(invoiceId) > 0;
  if (invoice.status === 'paid' && owes) {
    const late = invoice.due_date && invoice.due_date < now.toISOString().slice(0, 10);
    db.prepare('UPDATE invoices SET status = ?, paid_at = NULL WHERE id = ?').run(late ? 'overdue' : 'open', invoiceId);
  } else if (['open', 'overdue'].includes(invoice.status) && !owes) {
    db.prepare("UPDATE invoices SET status = 'paid', paid_at = datetime('now') WHERE id = ?").run(invoiceId);
  }
}

/** Why a payment cannot be undone, or null when it can. Shown by the page, and enforced here. */
export function cannotUndo(payment) {
  if (payment.processor_id || payment.refunds_payment_id) return 'It was taken by card. Refund it to the card instead.';
  if (payment.credit_id || payment.method === TO_CREDIT) return 'It moved credit, not money. Void the invoice to give credit back.';
  if (payment.undoes_payment_id || payment.amount_cents <= 0) return 'It is itself a correction. Record the payment again instead.';
  if (payment.status !== 'succeeded') return 'It does not count as paid, so there is nothing to undo.';
  if (db.prepare('SELECT 1 FROM payments WHERE undoes_payment_id = ?').get(payment.id)) return 'It has already been undone.';
  return null;
}

/**
 * Takes back a payment recorded by mistake.
 *
 * The invoice then has what it would have had without it. Where the payment
 * was more than the invoice needed, the rest had become the account's credit
 * and may have paid another bill: that is taken back too, as far as this
 * payment made it, and whatever it paid is owed again. Nothing is taken back
 * that has since been given to the customer in cash: the books would then say
 * they were paid money that never came in, so that is undone first, by the
 * person who knows whether it really went.
 */
export function undoPayment(paymentId, { reason = '', by = '', now = new Date() } = {}) {
  const payment = db.prepare('SELECT * FROM payments WHERE id = ?').get(Number(paymentId));
  if (!payment) throw new HttpError(404, 'Payment not found');
  const refused = cannotUndo(payment);
  if (refused) throw new HttpError(409, `This payment cannot be undone. ${refused}`);

  return db.transaction(() => {
    const info = db
      .prepare(`INSERT INTO payments (tenant_id, invoice_id, amount_cents, method, reference, undoes_payment_id) VALUES (?,?,?,'undone',?,?)`)
      .run(payment.tenant_id, payment.invoice_id, -payment.amount_cents, String(reason).slice(0, 200), payment.id);
    const undoId = Number(info.lastInsertRowid);
    const reopened = new Set();
    let creditBack = 0;

    const invoice = payment.invoice_id ? db.prepare('SELECT * FROM invoices WHERE id = ?').get(payment.invoice_id) : null;
    if (invoice) {
      const net = db.prepare(`SELECT coalesce(sum(amount_cents), 0) AS n FROM payments WHERE invoice_id = ? AND status = 'succeeded'`).get(invoice.id).n;
      let need = Math.max(0, (invoice.status === 'void' ? 0 : invoice.total_cents) - net);
      // The credit this invoice's payments made, the latest first.
      const made = creditsFor(payment.tenant_id)
        .filter((c) => c.from_payment_id && db.prepare('SELECT invoice_id FROM payments WHERE id = ?').get(c.from_payment_id)?.invoice_id === invoice.id)
        .reverse();
      for (const c of made) {
        const take = Math.min(need, c.amount_cents - c.undone_cents);
        if (take <= 0) continue;
        let free = c.remaining_cents;
        const used = db
          .prepare(
            `SELECT p.id, p.invoice_id, p.amount_cents FROM payments p LEFT JOIN invoices i ON i.id = p.invoice_id
              WHERE p.credit_id = ? AND p.status = 'succeeded' AND coalesce(i.status, '') != 'void' ORDER BY p.id DESC`,
          )
          .all(c.id);
        for (const u of used) {
          if (free >= take) break;
          db.prepare(`UPDATE payments SET status = 'reversed' WHERE id = ?`).run(u.id);
          free += u.amount_cents;
          reopened.add(u.invoice_id);
        }
        if (free < take) {
          throw new HttpError(
            409,
            `${money(c.returned_cents)} of this payment is recorded as returned to the customer. If that did not happen, undo it first; if it did, the payment was real.`,
          );
        }
        db.prepare(`INSERT INTO payments (tenant_id, invoice_id, amount_cents, method, reference) VALUES (?,?,?,?,?)`).run(
          payment.tenant_id, invoice.id, take, TO_CREDIT, `Taken back from account credit ${c.id}`,
        );
        db.prepare(
          `INSERT INTO credit_returns (tenant_id, credit_id, kind, amount_cents, payment_id, created_by) VALUES (?,?,'payment_undone',?,?,?)`,
        ).run(payment.tenant_id, c.id, take, undoId, by);
        need -= take;
        creditBack += take;
      }
      reopened.add(invoice.id);
    }

    // Reopened before the money that is left is used, so it goes to the
    // longest owed; then looked at again, since that may have paid some.
    for (const id of reopened) matchStatus(id, now);
    useCustomerMoney(payment.tenant_id);
    const owed = [...reopened]
      .map((id) => db.prepare('SELECT id, number, status FROM invoices WHERE id = ?').get(id))
      .filter((i) => ['open', 'overdue'].includes(i.status))
      .map((i) => ({ ...i, owed_cents: outstandingOnInvoice(i.id) }));
    return { payment_id: payment.id, undo_id: undoId, amount_cents: payment.amount_cents, credit_taken_back_cents: creditBack, owed };
  })();
}
