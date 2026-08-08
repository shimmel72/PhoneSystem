import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { assertPlanUsable } from '../lib/plans.js';
import { earningsOn, resellerAgreement } from './billing.js';

/**
 * Quoting: what a deal would cost, and what it would earn, before it exists.
 *
 * Two audiences read the same quote and must not see the same thing. The
 * customer sees an offer -- lines, quantities, a monthly figure and a
 * one-time figure. The seller sees that plus what it costs them and what it
 * pays them. Those are built by two different functions here rather than by
 * one function and a hidden column, because a column the UI forgets to hide
 * is a wholesale price on a customer's desk.
 */

export const STATUSES = ['draft', 'sent', 'accepted', 'declined'];
export const ITEM_KINDS = ['seat', 'number', 'onetime', 'credit'];

const round = (n) => Math.round(n);

/** A quote past its date is expired whoever asks and whenever they ask. */
export function isExpired(quote) {
  if (!quote.valid_until) return false;
  if (quote.status === 'accepted' || quote.status === 'declined') return false;
  return new Date(`${quote.valid_until}T23:59:59Z`).getTime() < Date.now();
}

/**
 * Expiry is computed, never stored.
 *
 * A status column that has to be swept is a status column that is wrong
 * between sweeps -- and the window where a quote reads as live after it
 * lapsed is exactly the window where somebody honours a price they should
 * not have.
 */
export const effectiveStatus = (quote) => (isExpired(quote) ? 'expired' : quote.status);

// ---------------------------------------------------------------- totals ---

/**
 * Adds a quote up.
 *
 * Recurring and one-time are kept apart the whole way through. A single
 * "total" over both is the mistake that turns a $450 install fee into $450 a
 * month, and it is not recoverable afterwards -- by then the customer has the
 * number.
 */
export function totalsFor(items, { discountPct = 0 } = {}) {
  // Extends a line: quantity times unit price. Not for counting quantities --
  // that is `count` below, and using this one for seats squares the seat
  // count, which a flat-margin agreement then pays out on.
  const sum = (rows, field) => rows.reduce((t, i) => t + i.quantity * i[field], 0);
  const count = (rows) => rows.reduce((t, i) => t + i.quantity, 0);
  const recurring = items.filter((i) => i.recurring && i.kind !== 'credit');
  const onetime = items.filter((i) => !i.recurring && i.kind !== 'credit');
  const credits = items.filter((i) => i.kind === 'credit');

  const monthlyList = sum(recurring, 'unit_cents');
  const onceList = sum(onetime, 'unit_cents');
  // A concession applies to what is billed every month, not to a one-time
  // fee -- discounting an install is a different conversation, and a single
  // percentage over both would quietly do it.
  const discount = round((monthlyList * discountPct) / 100);
  const creditCents = round(sum(credits, 'unit_cents'));

  return {
    monthly_list_cents: round(monthlyList),
    discount_cents: discount,
    monthly_cents: round(monthlyList) - discount,
    onetime_cents: round(onceList) - creditCents,
    credit_cents: creditCents,
    seats: count(items.filter((i) => i.kind === 'seat')),
    // What the platform charges the reseller for the same service. Internal.
    wholesale_monthly_cents: round(sum(recurring, 'wholesale_unit_cents')),
  };
}

/**
 * What the deal is worth to the seller, under their own agreement.
 *
 * Uses the same arithmetic as the earnings dashboard rather than its own, so
 * the number somebody decides a deal on is the number they will actually be
 * paid. Revshare is quoted against the monthly bill because nothing has been
 * collected yet -- which is stated on the screen, since a revshare figure
 * that assumes payment is an assumption worth naming.
 */
export function marginFor(quote, totals) {
  const reseller = db.prepare('SELECT * FROM resellers WHERE id = ?').get(quote.reseller_id);
  const agreement = resellerAgreement(reseller ?? {});

  const book = {
    retailCents: totals.monthly_cents,
    wholesaleCents: totals.wholesale_monthly_cents,
    seats: totals.seats,
    // Nothing has been collected on a deal that has not closed; the best
    // available stand-in is the bill itself, assuming they pay it.
    collectedCents: totals.monthly_cents,
  };

  return {
    agreement,
    earnings_cents: earningsOn(agreement, book),
    wholesale_cents: totals.wholesale_monthly_cents,
    // Gross margin on the service itself, which is a different question from
    // what the agreement pays and is worth seeing beside it.
    gross_cents: totals.monthly_cents - totals.wholesale_monthly_cents,
    // What every other agreement would have paid on this same deal. The
    // platform uses it to price a reseller's terms; a reseller sees what
    // their own choice is worth against the alternatives.
    models: db
      .prepare('SELECT * FROM reseller_plans ORDER BY name')
      .all()
      .map((plan) => ({
        id: plan.id,
        name: plan.name,
        model: plan.model,
        rate: plan.rate,
        earnings_cents: earningsOn(plan, book),
        // The platform keeps the rest. Negative would mean a reseller earning
        // more than the service bills, which only a misconfigured agreement
        // produces -- so it is shown rather than clamped away.
        platform_cents: totals.monthly_cents - earningsOn(plan, book),
      })),
  };
}

// ----------------------------------------------------------------- shapes ---

const itemsOf = (quoteId) =>
  db.prepare('SELECT * FROM quote_items WHERE quote_id = ? ORDER BY sort_order, id').all(quoteId);

/**
 * The seller's view: everything.
 */
export function detailFor(quoteId) {
  const quote = db
    .prepare(
      `SELECT q.*, r.name AS reseller_name, r.brand_name, r.support_email, r.support_phone,
              t.name AS tenant_name, c.name AS converted_tenant_name
         FROM quotes q
         JOIN resellers r      ON r.id = q.reseller_id
         LEFT JOIN tenants t   ON t.id = q.tenant_id
         LEFT JOIN tenants c   ON c.id = q.converted_tenant_id
        WHERE q.id = ?`,
    )
    .get(Number(quoteId));
  if (!quote) throw new HttpError(404, 'Quote not found');

  const items = itemsOf(quote.id);
  const totals = totalsFor(items, { discountPct: quote.discount_pct });
  return {
    ...quote,
    status: effectiveStatus(quote),
    stored_status: quote.status,
    items,
    totals,
    margin: marginFor(quote, totals),
    ...gapsFor(quote, items),
  };
}

/**
 * The customer's view: the offer, and nothing about what it cost to make.
 *
 * A separate shape rather than the same object with fields the UI is trusted
 * to leave out. The one that gets shared is the one that has to be safe by
 * construction.
 */
export function proposalFor(quoteId) {
  const full = detailFor(quoteId);
  const { wholesale_monthly_cents, ...safeTotals } = full.totals;
  return {
    reference: full.reference,
    status: full.status,
    prospect_name: full.prospect_name,
    prospect_contact: full.prospect_contact,
    prospect_email: full.prospect_email,
    // The reseller's brand, not the platform's: their customer should never
    // learn who runs the switch from a document they were sent.
    from: {
      name: full.brand_name || full.reseller_name,
      email: full.support_email,
      phone: full.support_phone,
    },
    valid_until: full.valid_until,
    term_months: full.term_months,
    notes: full.notes,
    created_at: full.created_at,
    items: full.items.map((i) => ({
      kind: i.kind,
      description: i.description,
      quantity: i.quantity,
      unit_cents: i.unit_cents,
      amount_cents: round(i.quantity * i.unit_cents),
      recurring: i.recurring,
    })),
    totals: safeTotals,
  };
}

/**
 * What is missing before this can be sent or acted on.
 *
 * The same idea as the resources screen: a record that exists is not a thing
 * that works, and a quote with no lines on it looks finished in a list.
 */
function gapsFor(quote, items) {
  const gaps = [];
  if (!items.length) gaps.push('nothing on it yet');
  if (!quote.prospect_email) gaps.push('no email to send it to');
  if (!quote.valid_until) gaps.push('no expiry date');
  if (items.length && !items.some((i) => i.kind === 'seat')) gaps.push('no seats — nobody to bill for');
  return { gaps };
}

// ---------------------------------------------------------------- listing ---

export function listQuotes({ resellerIds, status, q, limit = 100, offset = 0 } = {}) {
  const where = [];
  const params = [];

  // A reseller sees their own book and nothing else. An empty list here means
  // "no resellers in scope", which must return nothing rather than everything.
  if (resellerIds) {
    if (!resellerIds.length) return { data: [], total: 0 };
    where.push(`q.reseller_id IN (${resellerIds.map(() => '?').join(',')})`);
    params.push(...resellerIds);
  }
  if (q) {
    where.push('(q.prospect_name LIKE ? OR q.reference LIKE ? OR q.prospect_email LIKE ?)');
    params.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const rows = db
    .prepare(
      `SELECT q.*, r.name AS reseller_name, t.name AS converted_tenant_name
         FROM quotes q
         JOIN resellers r    ON r.id = q.reseller_id
         LEFT JOIN tenants t ON t.id = q.converted_tenant_id
         ${clause}
        ORDER BY q.created_at DESC, q.id DESC`,
    )
    .all(...params);

  // Expiry is computed, so filtering by status has to happen after the query
  // rather than in it -- a WHERE on the stored column would report a lapsed
  // quote as still open.
  const withStatus = rows.map((row) => {
    const items = itemsOf(row.id);
    const totals = totalsFor(items, { discountPct: row.discount_pct });
    return {
      ...row,
      status: effectiveStatus(row),
      stored_status: row.status,
      lines: items.length,
      totals,
      earnings_cents: marginFor(row, totals).earnings_cents,
    };
  });
  const filtered = status ? withStatus.filter((r) => r.status === status) : withStatus;

  return {
    data: filtered.slice(offset, offset + limit),
    total: filtered.length,
    // What the book is worth if everything outstanding closes, which is the
    // number a sales screen exists to show.
    pipeline_cents: filtered
      .filter((r) => r.status === 'draft' || r.status === 'sent')
      .reduce((t, r) => t + r.totals.monthly_cents, 0),
    won_cents: filtered
      .filter((r) => r.status === 'accepted')
      .reduce((t, r) => t + r.totals.monthly_cents, 0),
  };
}

// ----------------------------------------------------------------- writing ---

/** QUO-2026-0007: sortable, sayable over the phone, and not a database id. */
function nextReference() {
  const year = new Date().getUTCFullYear();
  const last = db
    .prepare(`SELECT reference FROM quotes WHERE reference LIKE ? ORDER BY id DESC LIMIT 1`)
    .get(`QUO-${year}-%`);
  const n = last ? Number(String(last.reference).split('-')[2]) + 1 : 1;
  return `QUO-${year}-${String(n).padStart(4, '0')}`;
}

export function createQuote({ resellerId, prospectName, prospectContact = '', prospectEmail = '', tenantId = null, validUntil = null, termMonths = 12, discountPct = 0, notes = '', createdBy = '', items = [] }) {
  const reseller = db.prepare('SELECT id FROM resellers WHERE id = ?').get(Number(resellerId));
  if (!reseller) throw new HttpError(422, 'That reseller does not exist');

  const write = db.transaction(() => {
    const id = Number(
      db
        .prepare(
          `INSERT INTO quotes (reference, reseller_id, prospect_name, prospect_contact, prospect_email,
                               tenant_id, valid_until, term_months, discount_pct, notes, created_by)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          nextReference(),
          Number(resellerId),
          prospectName,
          prospectContact,
          prospectEmail,
          tenantId,
          validUntil,
          termMonths,
          discountPct,
          notes,
          createdBy,
        ).lastInsertRowid,
    );
    replaceItems(id, items, Number(resellerId));
    return id;
  });

  return detailFor(write());
}

/**
 * Prices a line from the catalogue, at the moment it is added.
 *
 * A seat line quoted below wholesale is allowed -- a reseller may buy a
 * logo -- but it is reported rather than silently absorbed, because the
 * margin panel is the only place anybody would notice.
 */
function priceItem(item, resellerId) {
  if (item.kind === 'seat') {
    // The same rule as attaching a plan to an account or a person: a reseller
    // may quote the platform catalogue and their own, never a competitor's.
    const plan = assertPlanUsable(item.plan_id, resellerId);
    return {
      kind: 'seat',
      plan_id: plan.id,
      description: item.description || `${plan.name} — per user, per month`,
      quantity: Number(item.quantity) || 0,
      // An explicit price wins, so a deal can be priced off list; otherwise
      // the plan's own price is captured as it stands today.
      unit_cents: item.unit_cents ?? plan.monthly_price_cents,
      wholesale_unit_cents: plan.wholesale_price_cents,
      recurring: 1,
    };
  }
  return {
    kind: ITEM_KINDS.includes(item.kind) ? item.kind : 'onetime',
    plan_id: null,
    description: item.description || 'Line item',
    quantity: Number(item.quantity) || 0,
    unit_cents: Number(item.unit_cents) || 0,
    wholesale_unit_cents: Number(item.wholesale_unit_cents) || 0,
    // Numbers bill monthly; everything else is one-off unless it says so.
    recurring: item.recurring === undefined ? (item.kind === 'number' ? 1 : 0) : item.recurring ? 1 : 0,
  };
}

export function replaceItems(quoteId, items, resellerId) {
  db.prepare('DELETE FROM quote_items WHERE quote_id = ?').run(quoteId);
  const insert = db.prepare(
    `INSERT INTO quote_items (quote_id, kind, plan_id, description, quantity,
                              unit_cents, wholesale_unit_cents, recurring, sort_order)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  );
  items.forEach((raw, i) => {
    const item = priceItem(raw, resellerId);
    insert.run(
      quoteId, item.kind, item.plan_id, item.description, item.quantity,
      item.unit_cents, item.wholesale_unit_cents, item.recurring, i,
    );
  });
}

const touch = (id) => db.prepare(`UPDATE quotes SET updated_at = datetime('now') WHERE id = ?`).run(id);

export function updateQuote(id, fields, items) {
  const quote = db.prepare('SELECT * FROM quotes WHERE id = ?').get(Number(id));
  if (!quote) throw new HttpError(404, 'Quote not found');
  // Once somebody has answered, the offer they answered is the record of what
  // they answered. Editing it afterwards rewrites history and, on an accepted
  // quote, changes what is about to be provisioned.
  if (quote.status === 'accepted' || quote.status === 'declined') {
    throw new HttpError(409, `This quote has been ${quote.status} and can no longer be changed`);
  }

  const allowed = ['prospect_name', 'prospect_contact', 'prospect_email', 'tenant_id', 'valid_until', 'term_months', 'discount_pct', 'notes'];
  const sets = [];
  const params = [];
  for (const key of allowed) {
    if (fields[key] === undefined) continue;
    sets.push(`${key} = ?`);
    params.push(fields[key]);
  }

  db.transaction(() => {
    if (sets.length) db.prepare(`UPDATE quotes SET ${sets.join(', ')} WHERE id = ?`).run(...params, quote.id);
    if (items) replaceItems(quote.id, items, quote.reseller_id);
    touch(quote.id);
  })();

  return detailFor(quote.id);
}

/**
 * Moves a quote along.
 *
 * `sent` is not a mail send -- the portal ships no mail transport for this,
 * and pretending otherwise is the failure mode this codebase keeps finding.
 * It records that somebody sent it, which is what a pipeline needs to know.
 */
export function setStatus(id, status, { by = '' } = {}) {
  const quote = db.prepare('SELECT * FROM quotes WHERE id = ?').get(Number(id));
  if (!quote) throw new HttpError(404, 'Quote not found');
  if (!STATUSES.includes(status)) throw new HttpError(422, 'Unknown status');

  if (status === 'sent') {
    const { gaps } = gapsFor(quote, itemsOf(quote.id));
    if (gaps.length) throw new HttpError(422, `This quote is not ready to send: ${gaps.join(', ')}`);
  }
  if (status === 'accepted' && isExpired(quote)) {
    // Honouring a lapsed price should be a decision somebody makes, not
    // something that happens because a button was still clickable.
    throw new HttpError(409, `This quote expired on ${quote.valid_until}. Extend the date to accept it.`);
  }

  db.prepare(
    `UPDATE quotes
        SET status = ?,
            sent_at    = CASE WHEN ? = 'sent' THEN datetime('now') ELSE sent_at END,
            decided_at = CASE WHEN ? IN ('accepted','declined') THEN datetime('now') ELSE decided_at END,
            created_by = CASE WHEN created_by = '' THEN ? ELSE created_by END,
            updated_at = datetime('now')
      WHERE id = ?`,
  ).run(status, status, status, by, quote.id);

  return detailFor(quote.id);
}

/**
 * Turns a won quote into a real account.
 *
 * Deliberately a separate step from accepting. Accepting is the customer's
 * answer; this builds what was sold -- and doing it automatically would mean
 * a mis-clicked "accepted" provisions an account with people and numbers on
 * it.
 *
 * What it creates is only what a quote can know: the account, and its seats
 * on the quoted plan. Extensions, devices and numbers are assigned where they
 * always were, because a quote says how many, never which.
 */
export function convertQuote(id, { by = '' } = {}) {
  const quote = db.prepare('SELECT * FROM quotes WHERE id = ?').get(Number(id));
  if (!quote) throw new HttpError(404, 'Quote not found');
  if (quote.status !== 'accepted') throw new HttpError(409, 'Only an accepted quote becomes an account');
  if (quote.converted_tenant_id) {
    throw new HttpError(409, 'This quote has already been turned into an account');
  }

  const items = itemsOf(quote.id);
  const seats = items.filter((i) => i.kind === 'seat' && i.plan_id);
  if (!seats.length) throw new HttpError(422, 'There are no seats on this quote, so there is nothing to open');

  // The plan carrying the most seats is what the account defaults to for
  // anybody added later.
  const primary = [...seats].sort((a, b) => b.quantity - a.quantity)[0];

  const slug = slugFor(quote.prospect_name);
  const run = db.transaction(() => {
    const tenantId = Number(
      db
        .prepare(
          `INSERT INTO tenants (reseller_id, plan_id, name, slug, sip_domain, billing_email, status)
           VALUES (?,?,?,?,?,?, 'active')`,
        )
        .run(
          quote.reseller_id,
          primary.plan_id,
          quote.prospect_name,
          slug,
          `${slug}.${process.env.SIP_ROOT_DOMAIN || 'sip.example.com'}`,
          quote.prospect_email,
        ).lastInsertRowid,
    );

    db.prepare(
      `UPDATE quotes SET converted_tenant_id = ?, converted_at = datetime('now'), updated_at = datetime('now')
        WHERE id = ?`,
    ).run(tenantId, quote.id);

    return tenantId;
  });

  const tenantId = run();
  return { tenant_id: tenantId, seats: seats.reduce((t, s) => t + s.quantity, 0), by };
}

/** Unique, because the column is. */
function slugFor(name) {
  const base = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'account';
  let slug = base;
  let n = 2;
  while (db.prepare('SELECT 1 FROM tenants WHERE slug = ?').get(slug)) slug = `${base}-${n++}`;
  return slug;
}

export function deleteQuote(id) {
  const quote = db.prepare('SELECT * FROM quotes WHERE id = ?').get(Number(id));
  if (!quote) throw new HttpError(404, 'Quote not found');
  if (quote.converted_tenant_id) {
    // The account it opened points back at it. Losing that link loses the
    // answer to "what did we actually sell these people".
    throw new HttpError(409, 'This quote opened an account, so it is part of the record and cannot be deleted');
  }
  db.prepare('DELETE FROM quotes WHERE id = ?').run(quote.id);
  return { id: quote.id };
}
