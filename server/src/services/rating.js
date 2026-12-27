import { db } from '../db/index.js';
import { serviceNumber } from '../lib/service-numbers.js';
import { outsideE164 } from '../lib/dial-permissions.js';

/**
 * Call rating. Rates are stored in millicents/minute so that fractions of a
 * cent survive arithmetic; money on invoices is rounded once, at the end.
 *
 * There is exactly one deck. Every account on the platform is priced from the
 * same wholesale rates, and what differs between two accounts is the tax on
 * top -- the state they are billed in.
 *
 * That is a deliberate narrowing. Decks used to be per-owner, with a
 * reseller's deck displacing the platform's, and the arrangement had no way to
 * be right: a deck is created empty, an empty deck matches no prefix, and a
 * call priced against no prefix costs zero. Nothing raised an error, nothing
 * logged, and the first sign of it was an invoice that had been wrong all
 * month. One deck cannot be swapped for an empty one, cannot be deleted out
 * from under an account, and cannot disagree with itself.
 */

/** The one deck's name, when the portal has to create it. */
export const WHOLESALE_NAME = 'Platform wholesale';

/** Longest-prefix match against a deck, e.g. 1212... beats 1... */
export function findRate(deckId, dialed) {
  const digits = String(dialed).replace(/\D/g, '');
  return db
    .prepare(
      `SELECT * FROM rates
        WHERE deck_id = ? AND ? LIKE prefix || '%'
        ORDER BY length(prefix) DESC
        LIMIT 1`,
    )
    .get(deckId, digits);
}

/**
 * The wholesale deck. Created if it does not exist yet.
 *
 * Creating it here rather than leaving that to a migration is what makes the
 * rest of this module total: every caller either has a deck or is looking at
 * a database it could not write to. A deck row with no rates in it still
 * prices every call at zero -- that has not changed and cannot be fixed by
 * conjuring a row -- but it is a deck somebody can open and fill in, and the
 * doctor and the rates page both say plainly when it is empty.
 *
 * The lowest id wins if a hand-edited database somehow has two. A crash would
 * be defensible; picking deterministically and letting the doctor complain is
 * better, because the alternative to a priced call here is a free one.
 */
export function wholesaleDeck() {
  const found = db
    .prepare(`SELECT * FROM rate_decks WHERE owner_type='platform' AND active=1 ORDER BY id LIMIT 1`)
    .get();
  if (found) return found;

  const info = db
    .prepare(`INSERT INTO rate_decks (owner_type, owner_id, name, currency, active) VALUES ('platform', NULL, ?, 'USD', 1)`)
    .run(WHOLESALE_NAME);
  return db.prepare('SELECT * FROM rate_decks WHERE id = ?').get(info.lastInsertRowid);
}

/**
 * The deck that prices this account's calls: the wholesale deck, for everyone.
 *
 * Kept as a named function taking a tenant because that is what every caller
 * has, and because "which deck prices this account" is still the question
 * being asked even though the answer no longer varies. Somewhere for the
 * answer to change again, if it ever needs to.
 */
export function defaultDeckFor(_tenant) {
  return wholesaleDeck();
}

/**
 * Which accounts one deck prices, by id.
 *
 * The wholesale deck prices all of them; any other row is a retired deck from
 * before this was collapsed and prices nobody. Kept so the rates page and the
 * doctor can say which is which rather than showing a list of decks that all
 * look equally live.
 */
export function tenantsPricedBy(deckId) {
  const wholesale = db
    .prepare(`SELECT id FROM rate_decks WHERE owner_type='platform' AND active=1 ORDER BY id LIMIT 1`)
    .get();
  if (!wholesale || wholesale.id !== Number(deckId)) return [];
  return db.prepare('SELECT id, name, reseller_id FROM tenants').all();
}

/**
 * The tax on top of wholesale for one account, as a percentage.
 *
 * Read from the snapshot on the account rather than looked up live, and the
 * difference matters: the rate is resolved and written when the trunk is
 * created, so every call on that trunk is costed at the rate that was in force
 * when the account was set up. Editing a state's rate in the tax table changes
 * what new accounts are costed at, and re-costing an existing one is the
 * re-rate button -- a deliberate act with an audit entry, not a side effect of
 * correcting a typo in a table.
 *
 * Zero for an account whose state was never resolved. That is wholesale with
 * no tax on it, which is understated rather than invented, and the doctor
 * names those accounts.
 */
export const taxPctFor = (tenant) => Number(tenant?.tax_pct || 0);

/**
 * Cost of one call, in cents (fractional). Billing increments round the
 * billable seconds up to the next increment, the way carriers do.
 *
 * `costCents` is the wholesale cost and `taxCents` is the state tax on it,
 * kept apart all the way to the invoice. Folding them into one number would
 * make the wholesale rate unreadable afterwards: two accounts in two states
 * paying the same per-minute rate would show different costs for the same
 * call, with nothing on the row to say why.
 */
export function rateCall({ deckId, dialed, billsec, direction = 'outbound', taxPct = 0 }) {
  const none = { millicentsPerMin: 0, costCents: 0, taxCents: 0, rateId: null };
  if (direction === 'internal' || billsec <= 0) return none;

  // A public service number is not the start of a longer one. 988 and 711 are
  // filed as outbound calls now that they connect, and matched against the
  // deck by prefix they would be costed as Iran (98) and Russia (7) -- 211 as
  // South Sudan, 511 as Peru. They carry no per-minute rate this deck knows,
  // so they cost nothing here: understated if the carrier charges for one,
  // rather than invented.
  if (serviceNumber(dialed)) return none;

  const rate = findRate(deckId, dialed);
  // Inbound to a DID is bundled with the number's monthly fee.
  if (!rate || direction === 'inbound') return { ...none, rateId: rate?.id ?? null };

  const costCents = costAt(rate, billsec);
  return {
    millicentsPerMin: rate.millicents_per_min,
    costCents,
    taxCents: (costCents * Number(taxPct || 0)) / 100,
    rateId: rate.id,
  };
}

/**
 * What a call cost the platform, for the daily limits (services/toll-guard.js,
 * services/spend-guard.js): a function of the number as it was dialled, the
 * seconds, and the cost on the record.
 *
 * The record is right for a number written with its country code. One dialled
 * the way people dial, ten digits or 011 first, was looked up as it stood: the
 * deck has no 011, and 614 555 0123 in Ohio is not Australia's 61. Those are
 * looked up here as the number that was rung. The record is left as it is,
 * because an account on a plan that charges for calls is billed from it.
 *
 * Reads the deck once, however many calls are asked about.
 */
export function paidCosts(tenant) {
  let rates = null;
  let longest = 0;
  const rateFor = (digits) => {
    if (!rates) {
      rates = new Map(db.prepare('SELECT * FROM rates WHERE deck_id = ? ORDER BY id DESC').all(defaultDeckFor(tenant).id).map((r) => [String(r.prefix), r]));
      for (const prefix of rates.keys()) longest = Math.max(longest, prefix.length);
    }
    for (let n = Math.min(longest, digits.length); n > 0; n--) {
      const rate = rates.get(digits.slice(0, n));
      if (rate) return rate;
    }
    return null;
  };
  return (dialled, billsec, recorded) => {
    const text = String(dialled ?? '').trim();
    const digits = text.split(';')[0].replace(/\D/g, '');
    if (text.startsWith('+') || !(digits.startsWith('011') || digits.length === 10)) return Number(recorded) || 0;
    const rate = billsec > 0 && rateFor(outsideE164(text).slice(1));
    return rate ? costAt(rate, billsec) : 0;
  };
}

/** One call at a rate, in cents. */
function costAt(rate, billsec) {
  const inc = rate.increment_sec || 1;
  const billable = Math.ceil(billsec / inc) * inc;
  return ((billable / 60) * rate.millicents_per_min + rate.connect_fee_millicents) / 1000;
}

/** Re-rates every CDR for a tenant -- used after a rate or a tax rate changes. */
export function rerateTenant(tenantId, { from, to } = {}) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
  if (!tenant) return 0;
  const deck = defaultDeckFor(tenant);
  if (!deck) return 0;
  const taxPct = taxPctFor(tenant);

  const where = ['tenant_id = ?'];
  const params = [tenantId];
  if (from) (where.push('calldate >= ?'), params.push(from));
  if (to) (where.push('calldate <= ?'), params.push(to));

  const calls = db.prepare(`SELECT * FROM cdrs WHERE ${where.join(' AND ')}`).all(...params);
  const update = db.prepare('UPDATE cdrs SET rate_millicents = ?, cost_cents = ?, tax_cents = ?, sent_out_cents = ? WHERE id = ?');

  const run = db.transaction(() => {
    for (const c of calls) {
      const r = rateCall({
        deckId: deck.id,
        dialed: c.dst,
        billsec: c.billsec,
        direction: c.direction,
        taxPct,
      });
      // The outside leg of a call that came in and was sent on.
      const leg = c.sent_out ? rateCall({ deckId: deck.id, dialed: c.sent_out, billsec: c.billsec, direction: 'outbound' }).costCents : 0;
      update.run(r.millicentsPerMin, r.costCents, r.taxCents, leg, c.id);
    }
  });
  run();
  return calls.length;
}
