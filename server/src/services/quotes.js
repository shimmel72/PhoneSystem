import crypto from 'node:crypto';
import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { assertPlanUsable } from '../lib/plans.js';
import { createDefaultOrbit } from '../lib/parking.js';
import { uniqueSlug } from '../lib/slug.js';
import { earningsOn, resellerAgreement } from './billing.js';
import { carryQuoteOneTime } from './account-billing.js';
import { platformBills } from './reseller-payouts.js';
import { mailer, nextDeliveryState, sqlTime } from './mailer.js';
import { taxOn } from './tax.js';
import { quoteEmail, quoteReminderEmail, quoteDecisionEmail } from './email-templates.js';
import { brandForReseller, isWholesale } from './branding.js';
import {
  acknowledgementsOnQuote, carryQuoteAcceptances, checkQuoteAcknowledgement, recordQuoteAcceptance, requiredForQuote,
} from './legal.js';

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
export function totalsFor(items, { discountPct = 0, billingState = '', billingCounty = '', billingCity = '' } = {}) {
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

  const monthly = round(monthlyList) - discount;
  const seats = count(items.filter((i) => i.kind === 'seat'));
  // Tax is on the recurring service. A one-time install is taxed differently
  // (often not at all as a communications service), and guessing at it would
  // be inventing a number rather than estimating one.
  // In a state billed line by line the county decides one of the lines, so a
  // quote carries the county it is for; without one the county line is left
  // off and the totals say so.
  const tax = taxOn({ state: billingState, county: billingCounty, city: billingCity, subtotalCents: monthly, seats });

  return {
    monthly_list_cents: round(monthlyList),
    discount_cents: discount,
    monthly_cents: monthly,
    onetime_cents: round(onceList) - creditCents,
    credit_cents: creditCents,
    seats,
    tax,
    // What the customer actually pays each month. Kept beside the pre-tax
    // figure rather than replacing it, because the seller prices against one
    // and the customer budgets against the other.
    monthly_with_tax_cents: monthly + tax.total_cents,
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
    // Pre-tax throughout. Tax is collected on somebody else's behalf and is
    // not revenue -- counting it would inflate every earnings figure on the
    // platform by whatever the prospect's state happens to charge.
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
      .map((plan) => {
        // A flat margin's rate is the reseller's, not the agreement's, so the
        // comparison has to use theirs -- otherwise the row for the agreement
        // they are actually on reads zero next to the real earnings printed
        // beside it, which is the sort of contradiction that gets a whole
        // screen distrusted.
        const rate = plan.model === 'fixed_margin' ? (reseller?.margin_cents ?? 0) : plan.rate;
        const priced = { ...plan, rate };
        const earnings = earningsOn(priced, book);
        return {
          id: plan.id,
          name: plan.name,
          model: plan.model,
          rate,
          // A flat margin nobody has negotiated is not worth nothing, it is
          // simply not agreed -- so the screen can say that instead of
          // presenting a zero as a comparison.
          unset: plan.model === 'fixed_margin' && !rate,
          earnings_cents: earnings,
          // The platform keeps the rest. Negative would mean a reseller earning
          // more than the service bills, which only a misconfigured agreement
          // produces -- so it is shown rather than clamped away.
          platform_cents: totals.monthly_cents - earnings,
        };
      }),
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
      `SELECT q.*, r.name AS reseller_name, r.brand_name, r.brand_color, r.support_email, r.support_phone,
              r.reseller_plan_id, r.wholesale_discount_pct, r.margin_cents, r.house,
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
  const totals = totalsFor(items, { discountPct: quote.discount_pct, billingState: quote.billing_state, billingCounty: quote.billing_county, billingCity: quote.billing_city });
  // The seller needs the link, to copy or re-send. They do not need the raw
  // token, and a token in a response is a token in a browser history, a proxy
  // log and whatever else sees the wire -- so what leaves here is the URL,
  // built once, and the column itself never goes over the API.
  const { accept_token, ...rest } = quote;
  return {
    ...rest,
    accept_url: acceptUrl(accept_token),
    has_link: Boolean(accept_token),
    status: effectiveStatus(quote),
    stored_status: quote.status,
    items,
    totals,
    margin: marginFor(quote, totals),
    ...gapsFor(quote, items),
    // What the prospect acknowledged when they accepted from the link: the
    // 911 notice, and the service terms once published. Empty for a quote
    // accepted before the page showed them, or marked accepted by the seller.
    acknowledgements: acknowledgementsOnQuote(quote.id),
  };
}

/**
 * What is being sold, in one sentence, on every quote a prospect reads.
 *
 * "Cloud communications" is sold elsewhere with chat and video in it, and a
 * quote that does not say otherwise is where somebody finds out after signing.
 * Texting is not mentioned because it is included. Change this when the portal
 * has either of the others.
 */
export const SCOPE_NOTE =
  'This quote is for a telephone service. Team chat and video meetings are not included, unless a line above says so.';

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
      color: full.brand_color,
      // Who the prospect's provider would be, which decides whose brand the
      // email carries: a wholesale reseller is the provider; a revenue-share
      // reseller is introducing them to the platform. See services/branding.js.
      provider: isWholesale({
        reseller_plan_id: full.reseller_plan_id,
        wholesale_discount_pct: full.wholesale_discount_pct,
        margin_cents: full.margin_cents,
        house: full.house,
      })
        ? 'reseller'
        : 'platform',
    },
    valid_until: full.valid_until,
    term_months: full.term_months,
    // Not on one that is answered already: what somebody signed does not grow
    // a sentence afterwards.
    scope_note: ['accepted', 'declined'].includes(full.status) ? '' : SCOPE_NOTE,
    notes: full.notes,
    created_at: full.created_at,
    // A credit is money off, so it is a minus here: on the prospect's page, in
    // their email and on the printed version the lines add up to the totals
    // beneath them. It is kept as a plain amount on the quote itself, which is
    // what the person writing it types.
    items: full.items.map((i) => {
      const unit = i.kind === 'credit' ? -i.unit_cents : i.unit_cents;
      return {
        kind: i.kind,
        description: i.description,
        quantity: i.quantity,
        unit_cents: unit,
        amount_cents: round(i.quantity * unit),
        recurring: i.recurring,
      };
    }),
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
    const totals = totalsFor(items, { discountPct: row.discount_pct, billingState: row.billing_state, billingCounty: row.billing_county, billingCity: row.billing_city });
    // A list of quotes is not a place to hand out links to all of them.
    const { accept_token, ...rest } = row;
    return {
      ...rest,
      has_link: Boolean(accept_token),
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

/**
 * Refuses a Co-Op deal priced below what it costs the reseller.
 *
 * The whole monthly bill against the whole monthly cost, after the
 * discount: a line given away is the reseller's to give as long as the deal
 * still covers what they owe on it. Called inside the write, so a refusal
 * leaves the quote as it was. The platform itself may quote as it likes.
 */
function refuseBelowBuyPrice(quoteId, { byPlatform = false } = {}) {
  if (byPlatform) return;
  const quote = db.prepare('SELECT * FROM quotes WHERE id = ?').get(Number(quoteId));
  if (!quote || !platformBills(db.prepare('SELECT * FROM resellers WHERE id = ?').get(quote.reseller_id))) return;
  const totals = totalsFor(itemsOf(quote.id), {
    discountPct: quote.discount_pct,
    billingState: quote.billing_state,
    billingCounty: quote.billing_county,
    billingCity: quote.billing_city,
  });
  if (totals.monthly_cents >= totals.wholesale_monthly_cents) return;
  const money = (c) => `$${(c / 100).toFixed(2)}`;
  throw new HttpError(
    422,
    `This quote comes to ${money(totals.monthly_cents)} a month and costs you ${money(totals.wholesale_monthly_cents)}. ` +
      'A deal can be priced anywhere at or above your buy price: raise a price or lower the discount.',
    { discount_pct: 'Takes the deal below your buy price' },
  );
}

export function createQuote({ resellerId, prospectName, prospectContact = '', prospectEmail = '', tenantId = null, validUntil = null, termMonths = 12, discountPct = 0, billingState = '', billingCounty = '', billingCity = '', notes = '', createdBy = '', items = [], byPlatform = false }) {
  const reseller = db.prepare('SELECT id FROM resellers WHERE id = ?').get(Number(resellerId));
  if (!reseller) throw new HttpError(422, 'That reseller does not exist');

  const write = db.transaction(() => {
    const id = Number(
      db
        .prepare(
          `INSERT INTO quotes (reference, reseller_id, prospect_name, prospect_contact, prospect_email,
                               tenant_id, valid_until, term_months, discount_pct, billing_state,
                               billing_county, billing_city, notes, created_by)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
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
          String(billingState || '').toUpperCase().slice(0, 2),
          String(billingCounty || '').trim().slice(0, 60),
          String(billingCity || '').trim().slice(0, 60),
          notes,
          createdBy,
        ).lastInsertRowid,
    );
    replaceItems(id, items, Number(resellerId));
    refuseBelowBuyPrice(id, { byPlatform });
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

export function updateQuote(id, fields, items, { byPlatform = false } = {}) {
  const quote = db.prepare('SELECT * FROM quotes WHERE id = ?').get(Number(id));
  if (!quote) throw new HttpError(404, 'Quote not found');
  // Once somebody has answered, the offer they answered is the record of what
  // they answered. Editing it afterwards rewrites history and, on an accepted
  // quote, changes what is about to be provisioned.
  if (quote.status === 'accepted' || quote.status === 'declined') {
    throw new HttpError(409, `This quote has been ${quote.status} and can no longer be changed`);
  }

  const allowed = ['prospect_name', 'prospect_contact', 'prospect_email', 'tenant_id', 'valid_until', 'term_months', 'discount_pct', 'billing_state', 'billing_county', 'billing_city', 'notes'];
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
    refuseBelowBuyPrice(quote.id, { byPlatform });
    // Changing a quote somebody is already holding a link to invalidates the
    // link. Otherwise a prospect could open it, see terms that had silently
    // changed, and accept something they were never sent -- which is the
    // whole reason the token is revocable rather than signed.
    if (quote.accept_token && quote.status === 'sent') issueAcceptLink(quote.id, { rotate: true });
    touch(quote.id);
  })();

  return detailFor(quote.id);
}

/**
 * Moves a quote along.
 *
 * `sent` here is a claim about a person, not about this system: somebody sent
 * it, by whatever means. emailQuote() is the system sending it, and it sets
 * the same status only once a mail server has accepted the message. Two ways
 * in, because both happen -- and neither gets to borrow the other's evidence,
 * which is why the delivery columns are separate from the status.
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

// ------------------------------------------------------------ public link ---

/**
 * The link a prospect uses to read the quote and answer it.
 *
 * A bearer link, like every e-signature product: the person receiving it has
 * no account here and will not be made to create one to say yes. What makes
 * that acceptable is how little it is worth -- it opens exactly one quote,
 * from one seller, and can be revoked.
 *
 * Three properties it has to have, and only a stored token gives all three:
 *
 *   revocable       -- a signed blob is valid until it expires, full stop
 *   auto-revoked    -- editing a sent quote rotates it, so nobody accepts
 *                      terms they were never shown
 *   long-lived      -- weeks, until the quote itself expires
 */
export function issueAcceptLink(id, { rotate = false } = {}) {
  const quote = db.prepare('SELECT * FROM quotes WHERE id = ?').get(Number(id));
  if (!quote) throw new HttpError(404, 'Quote not found');
  if (quote.accept_token && !rotate) return quote.accept_token;

  // 256 bits. Guessing is not a threat model at this size, which is what
  // makes a plain equality lookup on an unauthenticated route acceptable.
  const token = crypto.randomBytes(32).toString('base64url');
  db.prepare(
    `UPDATE quotes SET accept_token = ?, link_issued_at = datetime('now'), updated_at = datetime('now')
      WHERE id = ?`,
  ).run(token, quote.id);
  return token;
}

/** Where that link points. Null when the portal has no public address. */
export function acceptUrl(token) {
  const base = process.env.PUBLIC_BASE_URL;
  if (!base || !token) return null;
  return `${base.replace(/\/$/, '')}/q/${token}`;
}

const byToken = (token) =>
  // An empty or missing token must never match a row. `accept_token` is
  // nullable, so a bare equality on '' would be harmless -- but a caller
  // passing undefined would build `= NULL`, which matches nothing by luck
  // rather than by intent. Refusing early says it on purpose.
  !token || String(token).length < 16
    ? null
    : db.prepare('SELECT * FROM quotes WHERE accept_token = ?').get(String(token));

/**
 * What the link shows.
 *
 * The offer, and whether it can still be answered -- never the margin, never
 * another quote, never anything about the seller beyond the brand they chose
 * to put on it. It keeps working after a decision so the person who answered
 * can see what they answered; it simply stops offering the buttons.
 */
export function publicView(token) {
  const quote = byToken(token);
  // One response for a wrong token and a deleted quote alike: a link that
  // reports "this quote no longer exists" tells a stranger which tokens are
  // real.
  if (!quote) throw new HttpError(404, 'This link is not valid');

  const status = effectiveStatus(quote);
  return {
    ...proposalFor(quote.id),
    status,
    // The one thing the page needs beyond the offer itself.
    can_answer: status === 'sent',
    // What accepting acknowledges, shown on the page above the name: the 911
    // notice always, and the service terms only once the platform operator
    // has published a version. Only while it can still be answered -- there
    // is nothing to read before a decision that has already been made.
    documents: status === 'sent' ? requiredForQuote() : [],
    why_not:
      status === 'expired'
        ? `This quote expired on ${quote.valid_until}.`
        : status === 'accepted'
          ? `Accepted${quote.decided_by_name ? ` by ${quote.decided_by_name}` : ''} on ${String(quote.decided_at ?? '').slice(0, 10)}.`
          : status === 'declined'
            ? 'This quote was declined.'
            : status === 'draft'
              ? 'This quote has not been sent yet.'
              : '',
    decided_by_name: quote.decided_by_name,
    decided_at: quote.decided_at,
  };
}

/**
 * The prospect's answer.
 *
 * Records who said it and from where, because "they accepted" with nothing
 * behind it is not worth having when a deal is later disputed. The typed name
 * is not verification -- it is the same thing a paper signature is, and
 * calling it more would be the dishonest part.
 */
export async function decideByToken(token, { decision, name = '', ip = '', userAgent = '', acknowledged = null }) {
  const quote = byToken(token);
  if (!quote) throw new HttpError(404, 'This link is not valid');
  if (!['accepted', 'declined'].includes(decision)) throw new HttpError(422, 'Unknown answer');

  const status = effectiveStatus(quote);
  if (status === 'accepted' || status === 'declined') {
    // Not an error worth alarming somebody with -- they most likely clicked
    // the same link twice -- but it must not overwrite the first answer or
    // its evidence.
    throw new HttpError(409, 'This quote has already been answered.');
  }
  if (status === 'expired') {
    throw new HttpError(409, `This quote expired on ${quote.valid_until}. Please ask for an updated one.`);
  }
  if (status !== 'sent') throw new HttpError(409, 'This quote is not open for an answer.');

  const typed = String(name).trim().slice(0, 120);
  if (decision === 'accepted' && !typed) {
    throw new HttpError(422, 'Please type your name to accept.');
  }
  // Checked before anything is written, so a page showing an old version of
  // the notice is told to reload rather than accepting against it.
  const acknowledging = decision === 'accepted' ? checkQuoteAcknowledgement(acknowledged) : [];

  // One transaction: an accepted quote and the acknowledgements made with it
  // are recorded together or not at all.
  db.transaction(() => {
    db.prepare(
      `UPDATE quotes
          SET status = ?, decided_at = datetime('now'),
              decided_by_name = ?, decided_ip = ?, updated_at = datetime('now')
        WHERE id = ?`,
    ).run(decision, typed, String(ip).slice(0, 60), quote.id);
    recordQuoteAcceptance(quote, acknowledging, { typed, ip, userAgent });
  })();

  // The seller is told after the answer is safely recorded, and a failure to
  // tell them cannot undo it. Awaited so a test can observe it, but its
  // result is deliberately not part of the prospect's response -- they do not
  // need to know whether the seller's mail server was up.
  await notifyDecision(quote.id);

  return publicView(token);
}

// ---------------------------------------------------------------- sending ---

/**
 * The email a prospect receives.
 *
 * Built from proposalFor(), so it cannot carry a wholesale price or a margin
 * figure even by accident -- the safety is in which function produced the
 * data, not in the template remembering what to leave out. The message
 * itself, text and HTML, is in services/email-templates.js with the rest.
 */
export function composeQuoteEmail(proposal) {
  return quoteEmail(proposal);
}

function markDelivery(id, state, { to } = {}) {
  db.prepare(
    `UPDATE quotes
        SET delivery_status = ?, delivery_error = ?,
            delivery_attempts = ?, delivery_next_attempt_at = ?,
            emailed_to = CASE WHEN ? <> '' THEN ? ELSE emailed_to END,
            emailed_at = CASE WHEN ? IN ('sent','filed') THEN datetime('now') ELSE emailed_at END,
            updated_at = datetime('now')
      WHERE id = ?`,
  ).run(
    state.status, state.error, state.attempts, state.nextAttemptAt,
    to ?? '', to ?? '', state.status, Number(id),
  );
}

/**
 * Emails the quote to the prospect.
 *
 * This is what makes `sent` mean something the portal can vouch for. It stays
 * separate from the plain "mark sent" status, because a reseller who emailed
 * the quote from their own client has genuinely sent it and should be able to
 * record that -- what neither may do is claim the other's evidence.
 *
 * The status only moves to `sent` when a mail server actually accepted the
 * message. A refusal leaves the quote where it was, with the reason on it.
 */
export async function emailQuote(id, { by = '' } = {}) {
  const quote = db.prepare('SELECT * FROM quotes WHERE id = ?').get(Number(id));
  if (!quote) throw new HttpError(404, 'Quote not found');
  if (!quote.prospect_email) throw new HttpError(422, 'This quote has no email address to send to');

  const { gaps } = gapsFor(quote, itemsOf(quote.id));
  if (gaps.length) throw new HttpError(422, `This quote is not ready to send: ${gaps.join(', ')}`);

  const driver = mailer();
  if (!driver.configured) {
    // Not a failure of this quote -- there is nothing to fail with. Left as
    // its own state so it can be picked up the moment mail is configured.
    markDelivery(quote.id, {
      status: 'skipped',
      error: 'No mail transport is configured, so nothing was sent. Send it yourself and mark it sent.',
      attempts: quote.delivery_attempts,
      nextAttemptAt: null,
    });
    throw new HttpError(503, 'No mail transport is configured on this platform, so nothing was sent. Send it yourself and mark it sent.');
  }

  // The link goes out with the message, so it has to exist by now. Minting
  // it here rather than at create time means a quote that is never sent never
  // has one -- there is nothing to leak from a draft.
  const proposal = { ...proposalFor(quote.id), accept_url: acceptUrl(issueAcceptLink(quote.id)) };
  const attempts = quote.delivery_attempts + 1;

  try {
    await driver.send(composeQuoteEmail(proposal));
  } catch (err) {
    const state = nextDeliveryState({ attempts, error: err, driver: driver.name });
    markDelivery(quote.id, state);
    // A retry that is already scheduled is not an error the caller has to
    // handle, but a permanent refusal is something they must see now.
    if (state.status === 'failed') throw new HttpError(502, state.error);
    return detailFor(quote.id);
  }

  const state = nextDeliveryState({ attempts, driver: driver.name });
  db.transaction(() => {
    markDelivery(quote.id, state, { to: quote.prospect_email });
    // Only now is it sent, and only for a driver that really sent it.
    if (state.status === 'sent' && quote.status === 'draft') {
      db.prepare(
        `UPDATE quotes SET status = 'sent', sent_at = datetime('now'),
                           created_by = CASE WHEN created_by = '' THEN ? ELSE created_by END
          WHERE id = ?`,
      ).run(by, quote.id);
    }
  })();

  return detailFor(quote.id);
}

/**
 * Tells the seller their prospect answered.
 *
 * Goes to the reseller's registered support address -- the same one the quote
 * told the prospect to reply to, so the answer lands where the conversation
 * already is. Best effort by design: the prospect's answer is recorded before
 * this is attempted and must not depend on it. Somebody clicking Accept
 * cannot be made to fail because a mail server was down.
 */
export async function notifyDecision(quoteId) {
  const quote = detailFor(quoteId);
  const to = quote.support_email;
  if (!to) return { sent: false, reason: 'the reseller has no registered email address' };

  const driver = mailer();
  if (!driver.configured) return { sent: false, reason: 'no mail transport is configured' };

  try {
    await driver.send(quoteDecisionEmail(quote, { brand: brandForReseller(quote.reseller_id) }));
    return { sent: true, to };
  } catch (err) {
    // Not retried and not recorded on the row: this is a notification about
    // something that already happened, and a stale one a day later is worth
    // less than the log line saying it did not go.
    console.error(`[quotes] could not notify ${to} about ${quote.reference}: ${err.message}`);
    return { sent: false, reason: err.message };
  }
}

// -------------------------------------------------------------- reminders ---

/** How many days before a quote lapses somebody gets a nudge. */
const REMIND_DAYS = () =>
  String(process.env.QUOTE_REMIND_DAYS || '7,1')
    .split(',')
    .map((n) => Number(n.trim()))
    .filter((n) => Number.isFinite(n) && n > 0)
    .sort((a, b) => b - a);

/**
 * Whole calendar days from today to the expiry date.
 *
 * Date to date, not hours to hours. An offer valid through tomorrow is
 * "tomorrow" all day today -- measuring elapsed time instead means it reads
 * as two days at nine in the morning and one day at midnight, and the email
 * says the wrong thing for most of the day it is sent.
 */
const daysUntil = (date) => {
  const now = new Date();
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const end = Date.parse(`${date}T00:00:00Z`);
  return Math.round((end - today) / 86_400_000);
};

/**
 * Nudges prospects whose quote is about to lapse.
 *
 * An offer with a date on it and no reminder is a deal lost to a full inbox.
 * Sent to the prospect, from the seller, with the same link.
 *
 * `reminders_sent` counts up rather than storing which dates were used: the
 * only question is "have they had this one yet", and a counter answers it
 * without a second table. Runs on the same sweep as everything else.
 */
export async function sweepQuoteReminders({ limit = 50 } = {}) {
  const driver = mailer();
  const out = { due: 0, sent: 0, skipped: 0 };
  if (!driver.configured) return { ...out, skipped: -1 };

  const stages = REMIND_DAYS();
  const candidates = db
    .prepare(
      `SELECT * FROM quotes
        WHERE status = 'sent' AND valid_until IS NOT NULL AND prospect_email <> ''
          AND accept_token IS NOT NULL
        ORDER BY valid_until LIMIT ?`,
    )
    .all(limit);

  for (const quote of candidates) {
    const left = daysUntil(quote.valid_until);
    // Already lapsed is not a reminder, it is a different conversation.
    if (left < 0) continue;
    // How many thresholds this quote is now inside -- not which one it first
    // crossed. With stages of 7 and 1 days, a quote one day out is inside
    // both, so it is owed two nudges; asking for the first threshold it
    // satisfies always answers "7" and the final reminder never goes at all.
    const passed = stages.filter((d) => left <= d).length;
    if (passed <= quote.reminders_sent) continue;

    out.due++;
    const proposal = { ...proposalFor(quote.id), accept_url: acceptUrl(quote.accept_token) };
    const when = left === 0 ? 'today' : left === 1 ? 'tomorrow' : `in ${left} days`;

    try {
      await driver.send(quoteReminderEmail(quote, proposal, { when }));
      db.prepare(
        `UPDATE quotes SET reminders_sent = ?, last_reminded_at = datetime('now') WHERE id = ?`,
      ).run(passed, quote.id);
      out.sent++;
    } catch (err) {
      // Left un-counted, so the next sweep tries again -- a reminder is only
      // useful before the date it is reminding about.
      console.error(`[quotes] reminder for ${quote.reference} failed: ${err.message}`);
    }
  }
  return out;
}

/**
 * Retries the ones a mail server refused for a reason that might pass.
 *
 * Bounded per pass, and only picks what is due -- the same rule the fax
 * delivery sweep follows, because it is the same policy.
 */
export async function sweepQuoteEmails({ limit = 25 } = {}) {
  const due = db
    .prepare(
      `SELECT id FROM quotes
        WHERE delivery_status = 'pending'
          AND (delivery_next_attempt_at IS NULL OR delivery_next_attempt_at <= ?)
        ORDER BY created_at LIMIT ?`,
    )
    .all(sqlTime(), limit);

  const out = { due: due.length, sent: 0, failed: 0, retrying: 0 };
  for (const row of due) {
    try {
      const after = await emailQuote(row.id);
      if (after.delivery_status === 'sent' || after.delivery_status === 'filed') out.sent++;
      else if (after.delivery_status === 'failed') out.failed++;
      else out.retrying++;
    } catch (err) {
      // A permanent refusal throws, and is already written down.
      if (err.status === 502) out.failed++;
      else console.error(`[quotes] could not email quote ${row.id}: ${err.message}`);
    }
  }
  return out;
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
          `INSERT INTO tenants (reseller_id, plan_id, name, slug, sip_domain, billing_email,
                                billing_state, billing_county, billing_city, discount_pct, sold_seats, status)
           VALUES (?,?,?,?,?,?,?,?,?,?,?, 'active')`,
        )
        .run(
          quote.reseller_id,
          primary.plan_id,
          quote.prospect_name,
          slug,
          `${slug}.${process.env.SIP_ROOT_DOMAIN || 'sip.example.com'}`,
          quote.prospect_email,
          quote.billing_state,
          // The county and city the quote's surcharges were worked out for,
          // so the first invoice carries the lines the quote showed.
          quote.billing_county || '',
          quote.billing_city || '',
          // The terms somebody signed, carried onto the account that has to
          // honour them. Without this the discount lived only on the quote:
          // every user added afterwards billed at plan list price, and the
          // deal that was agreed was not the deal that got invoiced.
          quote.discount_pct,
          // How many seats were sold. Nobody is created here -- a quote says
          // how many people, never who, and inventing logins with made-up
          // addresses is worse than an account that is honestly empty. What
          // this does is let the account say "40 sold, 0 provisioned"
          // instead of losing the number entirely.
          seats.reduce((t, seat) => t + seat.quantity, 0),
        ).lastInsertRowid,
    );

    db.prepare(
      `UPDATE quotes SET converted_tenant_id = ?, converted_at = datetime('now'), updated_at = datetime('now')
        WHERE id = ?`,
    ).run(tenantId, quote.id);

    // The contract the customer agreed to: the quote's term, from the day
    // they accepted it (or today, for a quote marked accepted with no date).
    // Without it the term lived only on the quote, and nothing on the account
    // said when it could renew or be left.
    db.prepare('UPDATE tenants SET contract_start = ?, contract_term_months = ? WHERE id = ?').run(
      /^\d{4}-\d{2}-\d{2}/.test(quote.decided_at ?? '') ? quote.decided_at.slice(0, 10) : new Date().toISOString().slice(0, 10),
      Number.isInteger(quote.term_months) ? quote.term_months : null,
      tenantId,
    );

    // The same orbit an account created by hand gets. An account that arrives
    // through a signed quote is not a lesser one, and the two paths drifting
    // apart is how half a platform ends up without a feature.
    createDefaultOrbit(tenantId);

    // The 911 notice and terms the prospect acknowledged on the quote become
    // the new account's acknowledgement.
    carryQuoteAcceptances(quote.id, { id: tenantId, name: quote.prospect_name });

    // What the quote sold once -- installation, handsets -- waits for the
    // account's first invoice, as quoted; a credit on the quote becomes the
    // account's credit. Converting used to drop them, so a quoted
    // installation fee was agreed and never billed.
    const carried = carryQuoteOneTime(quote, items, tenantId, { by });

    return { tenantId, carried };
  });

  const { tenantId, carried } = run();
  return {
    tenant_id: tenantId,
    seats: seats.reduce((t, s) => t + s.quantity, 0),
    by,
    one_time_charges: carried.charges,
    credits: carried.credits,
  };
}

/** Unique, because the column is. */
// The same rule as creating a customer by hand, so an account opened from
// a quote is named the way one opened from the form is.
const slugFor = (name) => uniqueSlug(name, (s) => db.prepare('SELECT 1 FROM tenants WHERE slug = ?').get(s));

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
