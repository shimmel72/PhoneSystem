import crypto from 'node:crypto';
import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { assertPlanUsable } from '../lib/plans.js';
import { earningsOn, resellerAgreement } from './billing.js';
import { mailer, nextDeliveryState, sqlTime } from './mailer.js';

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
export function decideByToken(token, { decision, name = '', ip = '' }) {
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

  db.prepare(
    `UPDATE quotes
        SET status = ?, decided_at = datetime('now'),
            decided_by_name = ?, decided_ip = ?, updated_at = datetime('now')
      WHERE id = ?`,
  ).run(decision, typed, String(ip).slice(0, 60), quote.id);

  return publicView(token);
}

// ---------------------------------------------------------------- sending ---

const dollars = (cents) =>
  `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/**
 * The email a prospect receives.
 *
 * Built from proposalFor(), so it cannot carry a wholesale price or a margin
 * figure even by accident -- the safety is in which function produced the
 * data, not in this template remembering what to leave out.
 *
 * Text and HTML both, because a quote is a table and a table in plain text is
 * a mess, while HTML-only mail is what a spam filter is most suspicious of.
 */
export function composeQuoteEmail(proposal) {
  const line = (i) =>
    `${i.description} — ${i.quantity} × ${dollars(i.unit_cents)}${i.recurring ? '/mo' : ''} = ${dollars(i.amount_cents)}${i.recurring ? '/mo' : ''}`;

  const text = [
    `${proposal.prospect_contact ? `${proposal.prospect_contact},` : 'Hello,'}`,
    '',
    `Here is the quote for ${proposal.prospect_name}, reference ${proposal.reference}.`,
    '',
    ...proposal.items.map((i) => `  ${line(i)}`),
    '',
    `  Monthly:  ${dollars(proposal.totals.monthly_cents)}`,
    `  One-time: ${dollars(proposal.totals.onetime_cents)}`,
    '',
    `${proposal.term_months} month term. Prices exclude taxes and regulatory fees.`,
    proposal.valid_until ? `This quote is valid until ${proposal.valid_until}.` : '',
    proposal.notes ? `\n${proposal.notes}` : '',
    '',
    proposal.accept_url
      ? `To accept or decline, open:\n${proposal.accept_url}\n`
      : '',
    'Reply to this email with any questions.',
    '',
    proposal.from.name,
    [proposal.from.email, proposal.from.phone].filter(Boolean).join(' · '),
    '',
  ]
    .filter((l) => l !== null)
    .join('\n');

  const rows = proposal.items
    .map(
      (i) => `<tr>
        <td style="padding:8px 0;border-bottom:1px solid #e2e8f0">${escapeHtml(i.description)}</td>
        <td style="padding:8px 0;border-bottom:1px solid #e2e8f0;text-align:right">${i.quantity}</td>
        <td style="padding:8px 0;border-bottom:1px solid #e2e8f0;text-align:right">${dollars(i.unit_cents)}${i.recurring ? '<span style="color:#94a3b8">/mo</span>' : ''}</td>
        <td style="padding:8px 0;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:600">${dollars(i.amount_cents)}</td>
      </tr>`,
    )
    .join('');

  // Inline styles and a table layout on purpose: mail clients strip <style>
  // blocks and most of them have never heard of flexbox.
  const html = `<div style="font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#0f172a;max-width:640px">
  <h2 style="margin:0 0 2px;font-size:18px">${escapeHtml(proposal.from.name)}</h2>
  <p style="margin:0 0 20px;color:#64748b;font-size:13px">
    ${escapeHtml(proposal.reference)}${proposal.valid_until ? ` · valid until ${escapeHtml(proposal.valid_until)}` : ''}
  </p>
  <p style="margin:0 0 4px;color:#64748b;font-size:12px;text-transform:uppercase;letter-spacing:.04em">Prepared for</p>
  <p style="margin:0 0 20px;font-weight:600">${escapeHtml(proposal.prospect_name)}</p>
  <table style="width:100%;border-collapse:collapse;font-size:14px">
    <thead><tr style="color:#64748b;font-size:12px;text-transform:uppercase;letter-spacing:.04em">
      <th style="text-align:left;padding-bottom:6px">Item</th>
      <th style="text-align:right;padding-bottom:6px">Qty</th>
      <th style="text-align:right;padding-bottom:6px">Unit</th>
      <th style="text-align:right;padding-bottom:6px">Amount</th>
    </tr></thead>
    <tbody>${rows}</tbody>
  </table>
  <table style="width:100%;margin-top:14px;font-size:14px">
    <tr><td style="color:#64748b">Monthly</td><td style="text-align:right;font-weight:700">${dollars(proposal.totals.monthly_cents)}</td></tr>
    <tr><td style="color:#64748b">One-time</td><td style="text-align:right;font-weight:700">${dollars(proposal.totals.onetime_cents)}</td></tr>
  </table>
  ${proposal.notes ? `<p style="margin-top:20px;white-space:pre-wrap">${escapeHtml(proposal.notes)}</p>` : ''}
  ${
    proposal.accept_url
      ? `<p style="margin-top:24px"><a href="${escapeHtml(proposal.accept_url)}"
           style="display:inline-block;background:#4f46e5;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">Review and accept</a></p>`
      : ''
  }
  <p style="margin-top:22px;color:#94a3b8;font-size:12px">
    ${proposal.term_months} month term. Prices exclude taxes and regulatory fees.
  </p>
  <p style="margin-top:18px;font-size:13px;color:#475569">
    ${escapeHtml(proposal.from.name)}<br>
    ${[proposal.from.email, proposal.from.phone].filter(Boolean).map(escapeHtml).join(' · ')}
  </p>
</div>`;

  return {
    to: proposal.prospect_email,
    subject: `Quote ${proposal.reference} for ${proposal.prospect_name}`,
    // The envelope stays whatever MAIL_FROM is -- sending as the reseller's
    // own domain would fail their SPF and land the quote in a spam folder.
    // The display name and Reply-To are theirs, so an answer reaches them.
    replyTo: proposal.from.email || undefined,
    text,
    html,
  };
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
    throw new HttpError(503, 'No mail transport is configured. Set SMTP_HOST, or send it yourself and mark it sent.');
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
