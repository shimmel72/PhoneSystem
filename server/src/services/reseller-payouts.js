import { db } from '../db/index.js';
import { isWholesale } from './branding.js';
import { HttpError } from '../lib/http.js';
import { localDate, resellerAgreement } from './billing.js';
import { RESELLER_CREDIT_SQL } from './account-billing.js';
import { heldDetails, detailsSummary, utc } from './reseller-payout-details.js';
import { taxFormSummary } from './reseller-tax-forms.js';

/**
 * What a Co-Op reseller is owed, and paying it.
 *
 * Co-Op is the arrangement where the platform is the customer's provider --
 * it holds the contract, sends the bill and collects the money -- and the
 * reseller, who found the customer, set their price and answers their first
 * call, is paid the difference between what the customer paid and the
 * reseller's buy price.
 *
 * The rules, and each is a decision somebody made:
 *
 *   Paid on money collected, not on money billed. An invoice nobody has
 *   paid has earned nothing yet. One paid in part has earned that part, in
 *   proportion. Money that goes back to the customer takes the reseller's
 *   share of it back out of what they are owed.
 *
 *   The margin is the invoice before tax, less what its lines cost the
 *   reseller at buy price. Tax and surcharges are not the reseller's and
 *   not the platform's: they are held for whoever levied them.
 *
 *   No waiting period. What is collected is earned.
 *
 *   Paid on the last day of the month, once at least $100 is owed
 *   (PAYOUT_MINIMUM_CENTS). Less than that rolls into the next month, and
 *   the one after, until it gets there.
 *
 *   Only from the day the reseller went onto Co-Op. Invoices from before
 *   it were billed under another arrangement, and may have been collected
 *   by the reseller themselves.
 *
 * It is a ledger (reseller_earnings) because it is money owed: a line when
 * money is collected, a line the other way when it goes back, and nothing
 * ever edited. A statement (reseller_statements) is the set of lines paid
 * together. The money itself moves outside the portal -- a bank transfer --
 * and the statement records that it did and how.
 */

const env = (name) => String(process.env[name] ?? '').trim();

/** The least that is paid out, in cents. Below it, earnings wait. */
export function payoutMinimum() {
  const raw = env('PAYOUT_MINIMUM_CENTS');
  const n = Number(raw);
  return raw !== '' && Number.isInteger(n) && n >= 0 ? n : 10_000;
}

/** The platform's own calendar, which is whose month a payout belongs to. */
export const platformZone = () => env('PLATFORM_TIMEZONE') || 'America/New_York';

/** The last day of the month a date is in. */
function monthEndOf(date) {
  const [y, m] = date.split('-').map(Number);
  return `${date.slice(0, 7)}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
}

/** Whether a date is the last day of its month. */
export const isLastDayOfMonth = (date) => date === monthEndOf(date);

/** The day the next statements are cut. */
export const nextPayoutDate = (now = new Date()) => monthEndOf(localDate(platformZone(), now));

export function isCoop(reseller) {
  return Boolean(reseller) && resellerAgreement(reseller).model === 'coop';
}

/**
 * Whether the platform bills this reseller's customers and keeps the books:
 * under Co-Op, and for its own direct sales. Not the same question as who
 * earns -- a house account's staff may no more record a payment than a Co-Op
 * reseller's may, and nobody is paid for it.
 */
export const platformBills = (reseller) => isCoop(reseller) || Boolean(reseller?.house);

const resellerOf = (id) => db.prepare('SELECT * FROM resellers WHERE id = ?').get(Number(id));

const sellerOf = (tenantId) =>
  db.prepare('SELECT r.* FROM tenants t JOIN resellers r ON r.id = t.reseller_id WHERE t.id = ?').get(Number(tenantId));

/** The Co-Op reseller an account belongs to, or null when the account's provider is somebody else. */
export function coopResellerFor(tenantId) {
  const row = sellerOf(tenantId);
  return isCoop(row) ? row : null;
}

/**
 * Refuses a billing action on a Co-Op customer from anybody but the
 * platform.
 *
 * Under Co-Op the platform bills and collects. A reseller who could also
 * record a payment, void an invoice or run billing would be writing in the
 * books their own pay is worked out from -- so they read them, and the
 * platform keeps them.
 */
export function assertMayBill(req, tenantId) {
  if (req.scope.isSuper) return;
  const reseller = sellerOf(tenantId);
  if (!platformBills(reseller)) return;
  if (reseller.house) {
    throw new HttpError(403, 'Billing for this account is done by the platform. You can see its invoices; running billing, changing an invoice and recording a payment are the platform’s.');
  }
  throw new HttpError(
    403,
    'Billing for this account is done by the platform under the Co-Op agreement. You can see its invoices and ' +
      'what you earn on them; running billing, changing an invoice and recording a payment are the platform’s.',
  );
}

/**
 * Refuses a price below what the thing costs the reseller.
 *
 * Under Co-Op the reseller sets the customer's price, and the one limit on
 * it is the buy price: below that there is no margin to pay them, and the
 * platform would be selling at a loss on their say-so. The platform itself
 * may still price as it likes -- the callers skip this for the operator.
 * Only for a Co-Op reseller: anybody on other terms buys at wholesale and
 * what they then sell for is their own affair.
 */
export function assertAtOrAboveBuyPrice(resellerId, priceCents, buyCents, what, field = 'monthly_price_cents') {
  if (priceCents === undefined || priceCents === null || priceCents >= buyCents) return;
  const reseller = resellerOf(resellerId);
  if (!platformBills(reseller)) return;
  const money = (c) => `$${(c / 100).toFixed(2)}`;
  throw new HttpError(
    422,
    `${what} cannot be priced at ${money(priceCents)}: it costs you ${money(buyCents)}. ${
      reseller.house ? 'A price' : 'Under the Co-Op agreement a price'
    } can be anything at or above your buy price.`,
    { [field]: `At least ${money(buyCents)}` },
  );
}

// ------------------------------------------------------------- the ledger ---

/**
 * Brings the ledger up to date with what has been collected.
 *
 * For every invoice of a Co-Op reseller issued since they went onto Co-Op,
 * what it has earned so far is worked out from the invoice as it stands,
 * compared with what the ledger already says for it, and the difference is
 * written as a new line. Run twice, it writes nothing the second time; run
 * after a refund, it writes the reversal.
 *
 * Only invoices that still exist are looked at. An account that closes
 * takes its invoices with it, and what was earned on them while it was
 * open stays earned.
 */
export function reconcileEarnings({ resellerId } = {}) {
  const resellers = (resellerId ? [resellerOf(resellerId)] : db.prepare('SELECT * FROM resellers').all()).filter(
    (r) => isCoop(r) && r.coop_since,
  );
  const written = [];
  const insert = db.prepare(
    `INSERT INTO reseller_earnings (reseller_id, tenant_id, invoice_id, tenant_name, invoice_number, kind,
                                    retail_cents, wholesale_cents, total_cents, collected_cents, amount_cents)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  );
  for (const reseller of resellers) {
    const invoices = db
      .prepare(
        `SELECT i.id, i.tenant_id, i.number, i.status, i.subtotal_cents, i.total_cents,
                coalesce(t.name, '') AS tenant_name,
                coalesce((SELECT sum(x.wholesale_cents) FROM invoice_items x WHERE x.invoice_id = i.id), 0) AS wholesale_cents,
                coalesce((SELECT sum(p.amount_cents) FROM payments p
                           WHERE p.invoice_id = i.id AND p.status = 'succeeded'), 0) AS paid_cents,
                coalesce((SELECT sum(${RESELLER_CREDIT_SQL}) FROM payments p JOIN account_credits c ON c.id = p.credit_id
                           WHERE p.invoice_id = i.id AND p.status = 'succeeded'), 0)
                  AS reseller_credit_cents,
                coalesce((SELECT sum(e.amount_cents) FROM reseller_earnings e
                           WHERE e.invoice_id = i.id AND e.reseller_id = ?), 0) AS booked_cents
           FROM invoices i LEFT JOIN tenants t ON t.id = i.tenant_id
          WHERE i.reseller_id = ? AND i.status != 'draft' AND date(i.issued_at) >= date(?)`,
      )
      .all(reseller.id, reseller.id, reseller.coop_since);

    db.transaction(() => {
      for (const i of invoices) {
        const wholesale = Math.round(i.wholesale_cents);
        // Never negative: a customer priced below buy price costs the
        // reseller their margin, not money out of their pocket.
        //
        // Less a credit the reseller gave that was applied to this invoice as
        // a payment: the reseller's concession, paid for out of their margin
        // exactly as the same credit taken off as a line on the invoice is.
        // So is the margin in a prorated credit: seats nobody had.
        // A credit the platform gave counts as collected, as the platform's
        // money, and leaves the margin where it was.
        const margin = Math.max(0, i.subtotal_cents - wholesale - i.reseller_credit_cents);
        const collected = Math.min(Math.max(i.paid_cents, 0), Math.max(i.total_cents, 0));
        // A bill that credit or proration brought to $0.00 is settled as it
        // is made, with nothing to collect: it has earned its margin in full.
        // Left at nothing, a platform credit of the whole bill took away the
        // reseller's whole margin, where a cent less left it untouched.
        const settledAtNothing = i.total_cents <= 0 && i.status === 'paid';
        const earned =
          i.total_cents > 0 ? Math.round((margin * collected) / i.total_cents) : settledAtNothing ? margin : 0;
        const delta = earned - i.booked_cents;
        if (!delta) continue;
        insert.run(
          reseller.id, i.tenant_id, i.id, i.tenant_name, i.number, delta > 0 ? 'margin' : 'reversal',
          i.subtotal_cents, wholesale, i.total_cents, collected, delta,
        );
        written.push({ reseller_id: reseller.id, invoice_id: i.id, number: i.number, amount_cents: delta });
      }
    })();
  }
  return written;
}

const lineShape = (e) => ({
  id: e.id,
  kind: e.kind,
  tenant_id: e.tenant_id,
  tenant_name: e.tenant_name,
  invoice_id: e.invoice_id,
  invoice_number: e.invoice_number,
  retail_cents: e.retail_cents,
  wholesale_cents: e.wholesale_cents,
  total_cents: e.total_cents,
  collected_cents: e.collected_cents,
  amount_cents: e.amount_cents,
  created_at: e.created_at,
});

/** What has been earned and not yet put on a statement. */
export function pendingFor(resellerId) {
  const lines = db
    .prepare('SELECT * FROM reseller_earnings WHERE reseller_id = ? AND statement_id IS NULL ORDER BY id')
    .all(Number(resellerId));
  return { total_cents: lines.reduce((t, l) => t + l.amount_cents, 0), lines: lines.map(lineShape) };
}

// --------------------------------------------------------- the statements ---

/**
 * Cuts this month's statements.
 *
 * On the last day of the month, by the platform's calendar: everything a
 * reseller has earned and not yet been paid goes onto one statement, due
 * that day, if it comes to the minimum. If it does not, nothing is cut and
 * the earnings stay where they are for next month. `force` cuts on any day
 * -- for the operator who wants to pay somebody now -- and still honours
 * the minimum, since below it there is nothing the agreement says to pay.
 *
 * Safe to run every hour of that day: the lines a statement takes are no
 * longer pending, so a second run finds nothing to cut unless more money
 * came in, and that waits for next month with everything else.
 */
export function cutStatements({ now = new Date(), force = false, resellerId } = {}) {
  const today = localDate(platformZone(), now);
  if (!force && !isLastDayOfMonth(today)) return [];
  reconcileEarnings({ resellerId });

  const minimum = payoutMinimum();
  const period = today.slice(0, 7);
  const owed = db
    .prepare(
      `SELECT reseller_id, sum(amount_cents) AS total_cents
         FROM reseller_earnings WHERE statement_id IS NULL ${resellerId ? 'AND reseller_id = ?' : ''}
          -- Never the platform's own direct sales: earned before it was marked
          -- as those, kept in the ledger, and owed to nobody.
          AND reseller_id NOT IN (SELECT id FROM resellers WHERE house = 1)
        GROUP BY reseller_id`,
    )
    .all(...(resellerId ? [Number(resellerId)] : []));

  const cut = [];
  for (const row of owed) {
    if (row.total_cents <= 0 || row.total_cents < minimum) continue;
    // One statement a month unless more is cut by hand, which takes the next
    // number in that month's sequence.
    if (!force && db.prepare('SELECT 1 FROM reseller_statements WHERE reseller_id = ? AND period = ?').get(row.reseller_id, period)) {
      continue;
    }
    const statement = db.transaction(() => {
      const base = `PAY-${period.replace('-', '')}-${String(row.reseller_id).padStart(4, '0')}`;
      const taken = new Set(
        db.prepare('SELECT number FROM reseller_statements WHERE number = ? OR number LIKE ?').all(base, `${base}-%`).map((r) => r.number),
      );
      let number = base;
      for (let n = 2; taken.has(number); n++) number = `${base}-${n}`;
      // The lines as they are at this instant, and their sum: nothing that
      // arrives between the two can be on the statement and not in its total.
      const ids = db
        .prepare('SELECT id, amount_cents FROM reseller_earnings WHERE reseller_id = ? AND statement_id IS NULL')
        .all(row.reseller_id);
      const total = ids.reduce((t, l) => t + l.amount_cents, 0);
      const info = db
        .prepare(
          `INSERT INTO reseller_statements (reseller_id, number, period, total_cents, status, due_date)
           VALUES (?,?,?,?, 'due', ?)`,
        )
        .run(row.reseller_id, number, period, total, today);
      const take = db.prepare('UPDATE reseller_earnings SET statement_id = ? WHERE id = ?');
      for (const l of ids) take.run(info.lastInsertRowid, l.id);
      return db.prepare('SELECT * FROM reseller_statements WHERE id = ?').get(info.lastInsertRowid);
    })();
    cut.push(statement);
  }
  return cut;
}

const statementShape = (s) => ({
  id: s.id,
  reseller_id: s.reseller_id,
  reseller_name: s.reseller_name,
  number: s.number,
  period: s.period,
  total_cents: s.total_cents,
  status: s.status,
  issued_at: s.issued_at,
  due_date: s.due_date,
  paid_at: s.paid_at,
  paid_reference: s.paid_reference,
  paid_by: s.paid_by,
});

const STATEMENTS = `SELECT s.*, r.name AS reseller_name FROM reseller_statements s JOIN resellers r ON r.id = s.reseller_id`;

export function statementsFor(resellerId) {
  return db.prepare(`${STATEMENTS} WHERE s.reseller_id = ? ORDER BY s.id DESC`).all(Number(resellerId)).map(statementShape);
}

export function statementWithLines(id) {
  const s = db.prepare(`${STATEMENTS} WHERE s.id = ?`).get(Number(id));
  if (!s) throw new HttpError(404, 'Statement not found');
  const lines = db.prepare('SELECT * FROM reseller_earnings WHERE statement_id = ? ORDER BY id').all(s.id);
  return { ...statementShape(s), lines: lines.map(lineShape) };
}

/** Records that a statement was paid, and how. The money moved somewhere else. */
export function markStatementPaid(id, { reference = '', by = '', another_way = false } = {}) {
  const s = db.prepare('SELECT * FROM reseller_statements WHERE id = ?').get(Number(id));
  if (!s) throw new HttpError(404, 'Statement not found');
  if (s.status === 'paid') throw new HttpError(409, `${s.number} is already marked paid`);
  if (resellerOf(s.reseller_id)?.house) {
    throw new HttpError(409, `${s.number} is for your own direct sales, so there is nobody to pay`);
  }
  // Changed bank details are the usual way this money is stolen, so for three
  // days nothing is recorded as sent to them. It may have gone another way.
  const held = heldDetails(s.reseller_id);
  if (held && !another_way) {
    throw new HttpError(
      409,
      `The payout details for this reseller were changed and are on hold until ${localDate(platformZone(), utc(held.hold_until))}. ` +
        'Do not send money to the new ones before then. If you paid it another way, say so.',
      { another_way: 'Needed while the new details are on hold' },
    );
  }
  db.prepare(
    `UPDATE reseller_statements SET status = 'paid', paid_at = datetime('now'), paid_reference = ?, paid_by = ? WHERE id = ?`,
  ).run(String(reference).slice(0, 200), String(by).slice(0, 200), s.id);
  return statementWithLines(s.id);
}

/**
 * One reseller's payouts: what is waiting, when it will be paid, and what
 * has been.
 */
export function payoutsFor(resellerId, { now = new Date() } = {}) {
  const reseller = resellerOf(resellerId);
  if (!reseller) throw new HttpError(404, 'Reseller not found');
  const coop = isCoop(reseller);
  if (coop) reconcileEarnings({ resellerId: reseller.id });
  const pending = pendingFor(reseller.id);
  const statements = statementsFor(reseller.id);
  const minimum = payoutMinimum();
  return {
    reseller: { id: reseller.id, name: reseller.name },
    coop,
    // The platform's own direct sales: nothing earned, nobody paid.
    house: Boolean(reseller.house),
    // Buys from the platform and bills its own customers, so it has a
    // monthly wholesale statement (services/reseller-programme.js).
    wholesale: isWholesale(reseller),
    coop_since: reseller.coop_since ?? null,
    minimum_cents: minimum,
    next_payout_date: nextPayoutDate(now),
    pending: { ...pending, payable: pending.total_cents >= minimum && pending.total_cents > 0 },
    statements,
    paid_cents: statements.filter((s) => s.status === 'paid').reduce((t, s) => t + s.total_cents, 0),
    due_cents: statements.filter((s) => s.status === 'due').reduce((t, s) => t + s.total_cents, 0),
  };
}

/** Every reseller's position, for the platform: who is owed what, and which statements are waiting to be paid. */
export function payoutsOverview({ now = new Date() } = {}) {
  reconcileEarnings();
  const resellers = db.prepare('SELECT * FROM resellers WHERE house = 0 ORDER BY name').all();
  const rows = resellers.map((r) => {
    const p = payoutsFor(r.id, { now });
    return {
      reseller_id: r.id,
      reseller_name: r.name,
      coop: p.coop,
      pending_cents: p.pending.total_cents,
      due_cents: p.due_cents,
      paid_cents: p.paid_cents,
      // Where it goes and whether there is a tax form: what is missing is
      // best found before the day the money is due.
      details: detailsSummary(r.id),
      tax_form: taxFormSummary(r.id),
    };
  });
  const due = db.prepare(`${STATEMENTS} WHERE s.status = 'due' AND r.house = 0 ORDER BY s.id`).all().map(statementShape);
  const house = db.prepare('SELECT id, name FROM resellers WHERE house = 1').get() ?? null;
  return { house, minimum_cents: payoutMinimum(), next_payout_date: nextPayoutDate(now), resellers: rows, due };
}

/** What a reseller has earned that was never paid: waiting, and on statements still due. */
export function unpaidTo(resellerId) {
  const id = Number(resellerId);
  const due = db.prepare("SELECT coalesce(sum(total_cents), 0) AS n FROM reseller_statements WHERE reseller_id = ? AND status = 'due'").get(id).n;
  return pendingFor(id).total_cents + due;
}

/**
 * Marks one reseller as the platform's own direct sales, or takes that back.
 *
 * Nothing is deleted. What it had earned stays in the ledger, out of every
 * total and off every statement while it is the house account, and is owed
 * again if that is taken back -- which is why somebody has to say they know
 * there is some before it is set aside.
 *
 * Taken back on the day it was set, it was a mistake, and earnings carry on
 * as if it had not happened. Later than that, the invoices issued meanwhile
 * were the platform's own sales, so a Co-Op reseller's earnings start again
 * from today, as they do for one moved onto Co-Op.
 */
export function setHouse(resellerId, on, { leaveUnpaid = false, now = new Date() } = {}) {
  const reseller = resellerOf(resellerId);
  if (!reseller) throw new HttpError(404, 'Reseller not found');
  if (Boolean(reseller.house) === on) return { reseller, changed: false, left_cents: 0 };
  const today = localDate(platformZone(), now);
  if (!on) {
    const restart = isCoop({ ...reseller, house: 0 }) && reseller.house_since && localDate(platformZone(), utc(reseller.house_since)) !== today;
    db.prepare(`UPDATE resellers SET house = 0, house_since = NULL${restart ? ", coop_since = date('now')" : ''} WHERE id = ?`).run(reseller.id);
    return { reseller: resellerOf(reseller.id), changed: true, left_cents: 0 };
  }
  const other = db.prepare('SELECT name FROM resellers WHERE house = 1 AND id != ?').get(reseller.id);
  if (other) throw new HttpError(409, `${other.name} is already marked as your own direct sales. Only one can be: take it off there first.`);
  reconcileEarnings({ resellerId: reseller.id });
  const left = unpaidTo(reseller.id);
  if (left > 0 && !leaveUnpaid) {
    throw new HttpError(
      409,
      `${reseller.name} has $${(left / 100).toFixed(2)} earned and not paid. As your own direct sales it is paid nothing, so that would be left unpaid. Say so to go on, or pay it first.`,
      { leave_unpaid: `$${(left / 100).toFixed(2)} would be left unpaid` },
    );
  }
  db.prepare("UPDATE resellers SET house = 1, house_since = datetime('now') WHERE id = ?").run(reseller.id);
  return { reseller: resellerOf(reseller.id), changed: true, left_cents: left };
}
