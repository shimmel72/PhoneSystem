import { db } from '../db/index.js';

/**
 * Call rating. Rates are stored in millicents/minute so that fractions of a
 * cent survive arithmetic; money on invoices is rounded once, at the end.
 */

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

export function defaultDeckFor(tenant) {
  const own = db
    .prepare(`SELECT * FROM rate_decks WHERE owner_type='reseller' AND owner_id=? LIMIT 1`)
    .get(tenant.reseller_id);
  return own || db.prepare(`SELECT * FROM rate_decks WHERE owner_type='platform' LIMIT 1`).get();
}

/**
 * Cost of one call, in cents (fractional). Billing increments round the
 * billable seconds up to the next increment, the way carriers do.
 */
export function rateCall({ deckId, dialed, billsec, direction = 'outbound' }) {
  if (direction === 'internal' || billsec <= 0) {
    return { millicentsPerMin: 0, costCents: 0, rateId: null };
  }
  const rate = findRate(deckId, dialed);
  // Inbound to a DID is bundled with the number's monthly fee.
  if (!rate || direction === 'inbound') {
    return { millicentsPerMin: 0, costCents: 0, rateId: rate?.id ?? null };
  }

  const inc = rate.increment_sec || 1;
  const billable = Math.ceil(billsec / inc) * inc;
  const millicents = (billable / 60) * rate.millicents_per_min + rate.connect_fee_millicents;
  return {
    millicentsPerMin: rate.millicents_per_min,
    costCents: millicents / 1000,
    rateId: rate.id,
  };
}

/** Re-rates every CDR for a tenant -- used after a rate deck changes. */
export function rerateTenant(tenantId, { from, to } = {}) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
  if (!tenant) return 0;
  const deck = defaultDeckFor(tenant);
  if (!deck) return 0;

  const where = ['tenant_id = ?'];
  const params = [tenantId];
  if (from) (where.push('calldate >= ?'), params.push(from));
  if (to) (where.push('calldate <= ?'), params.push(to));

  const calls = db.prepare(`SELECT * FROM cdrs WHERE ${where.join(' AND ')}`).all(...params);
  const update = db.prepare('UPDATE cdrs SET rate_millicents = ?, cost_cents = ? WHERE id = ?');

  const run = db.transaction(() => {
    for (const c of calls) {
      const r = rateCall({
        deckId: deck.id,
        dialed: c.dst,
        billsec: c.billsec,
        direction: c.direction,
      });
      update.run(r.millicentsPerMin, r.costCents, c.id);
    }
  });
  run();
  return calls.length;
}
