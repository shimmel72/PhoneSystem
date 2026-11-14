import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from '../db/index.js';
import { e911Name, lineFor, surchargesFor } from './tax-surcharges.js';

/**
 * What a quote or an invoice is taxed at, by US state.
 *
 * Two numbers, not one, because telecom is not taxed like a coffee: a
 * percentage covers state sales and communications tax, while 911 is levied
 * per *line* per month as a flat fee. Modelling the second as a percentage
 * under-bills a cheap plan and over-bills an expensive one -- wrong in both
 * directions at once, which is the kind of wrong nobody spots.
 *
 * This is an estimate, said so on every screen that shows it. Real
 * communications tax is federal USF plus state USF plus state, county and
 * city surcharges; it varies well below state level, and the rate depends on
 * how the service is classified. Anybody billing at scale wires in a tax
 * engine. What this does is stop a quote from being confidently wrong by
 * omission -- a total with no tax line at all reads as the price, and the
 * first invoice then arrives higher than the number somebody signed.
 */

/**
 * Starting rates, applied once when the table is empty.
 *
 * Combined state-level sales/communications rates, rounded, plus the state
 * 911 fee per line. A defensible starting point and nothing more -- the
 * platform edits them, and the table is the authority from then on.
 *
 * Read from data/tax-rates.json rather than written out here, because
 * migrate() needs the same numbers and cannot import this module (it imports
 * `db` from the migration). One file, read by both, rather than two lists
 * that agree until somebody edits one.
 */
export const SEED_RATES = JSON.parse(
  fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'tax-rates.json'), 'utf8'),
);

/** Loads the starting table once. Never overwrites an edited rate. */
export function ensureRates() {
  const have = db.prepare('SELECT count(*) AS n FROM tax_rates').get().n;
  if (have) return { seeded: 0 };
  const insert = db.prepare(
    `INSERT INTO tax_rates (state, name, tax_pct, e911_cents, note)
     VALUES (?,?,?,?, 'Starting estimate — combined state-level rate')`,
  );
  db.transaction(() => {
    for (const r of SEED_RATES) insert.run(r.state, r.name, r.tax_pct, r.e911_cents);
  })();
  return { seeded: SEED_RATES.length };
}

export const listRates = () => db.prepare('SELECT * FROM tax_rates ORDER BY state').all();

/**
 * How much of the table anybody has actually checked.
 *
 * The number that matters before real invoicing: a seeded estimate and a
 * verified rate look identical in a list, so the count is what stops the
 * whole table reading as "done" because it is full.
 */
export function rateReview() {
  const rows = listRates();
  return {
    total: rows.length,
    verified: rows.filter((r) => r.verified_at).length,
    // Rates still standing on the general sales tax, which is not how telecom
    // is taxed in several states.
    proxied: rows.filter((r) => r.basis === 'sales-tax proxy').length,
  };
}

export const rateFor = (state) =>
  state ? db.prepare('SELECT * FROM tax_rates WHERE state = ?').get(String(state).toUpperCase()) : null;

/**
 * Tax on a monthly figure for a given state and seat count.
 *
 * Returns zeroes and `known: false` when the state is unset or not in the
 * table, rather than falling back to a default rate -- quietly applying
 * somebody else's tax is worse than showing none, because a number with no
 * caveat on it is the number that gets signed.
 *
 * Two ways a state is taxed, and `lines` reads the same for both:
 *
 *   estimated  one percentage for the state, and its 911 fee per line.
 *   itemised   (tax_rates.itemised; see services/tax-surcharges.js) the
 *              federal universal service fund, the state's lines, the line
 *              for the customer's county and any for their city, each on its
 *              own -- and the 911 fee. The state's single percentage is not
 *              used. A county line needs a county: without one it is left
 *              off and `warnings` says so, because the wrong county's tax is
 *              worse than a line somebody can see is missing.
 *
 * `tax_cents` is everything but the 911 fee and `e911_cents` is that, as they
 * have always been; `total_cents` is the sum of `lines`.
 */
export function taxOn({ state, county = '', city = '', subtotalCents = 0, seats = 0 }) {
  const rate = rateFor(state);
  if (!rate) {
    return {
      state: state ? String(state).toUpperCase() : '',
      known: false,
      itemised: false,
      tax_pct: 0,
      tax_cents: 0,
      e911_cents_per_line: 0,
      e911_cents: 0,
      total_cents: 0,
      lines: [],
      warnings: [],
    };
  }

  const e911 = Math.round(rate.e911_cents * seats);
  const e911Line = {
    code: `${rate.state}:e911`,
    level: 'state',
    state: rate.state,
    jurisdiction: '',
    name: e911Name(rate.state, rate.name),
    kind: 'per_line',
    rate: rate.e911_cents,
    applies_to_pct: 100,
    base_cents: 0,
    quantity: seats,
    amount_cents: e911,
  };
  const base = { state: rate.state, state_name: rate.name, known: true, e911_cents_per_line: rate.e911_cents, e911_cents: e911 };

  if (!rate.itemised) {
    const tax = Math.round((subtotalCents * rate.tax_pct) / 100);
    return {
      ...base,
      itemised: false,
      tax_pct: rate.tax_pct,
      tax_cents: tax,
      total_cents: tax + e911,
      lines: [
        {
          code: `${rate.state}:tax`, level: 'state', state: rate.state, jurisdiction: '', name: `${rate.name} tax`,
          kind: 'percent', rate: rate.tax_pct, applies_to_pct: 100, base_cents: subtotalCents, quantity: 0, amount_cents: tax,
        },
        ...(e911 > 0 ? [e911Line] : []),
      ],
      warnings: [],
    };
  }

  const rows = surchargesFor({ state: rate.state, county, city });
  const lines = rows.map((r) => lineFor(r, { subtotalCents, seats }));
  const tax = lines.reduce((t, l) => t + l.amount_cents, 0);
  const warnings = [];
  if (!county) {
    warnings.push(`No county is set, so no county surcharge is included. Choose the county in ${rate.name} this is billed in.`);
  } else if (!rows.some((r) => r.level === 'county')) {
    warnings.push(`${county} has no county surcharge in the table, so none is included.`);
  }
  return {
    ...base,
    itemised: true,
    county: county || '',
    city: city || '',
    // The percentages as they fall on the whole bill, added up: what "taxes
    // and surcharges" come to as a share of it, the per-line fees aside.
    tax_pct: Math.round(rows.filter((r) => r.kind === 'percent').reduce((t, r) => t + (r.rate * r.applies_to_pct) / 100, 0) * 1000) / 1000,
    tax_cents: tax,
    total_cents: tax + e911,
    lines: [...lines, ...(e911 > 0 ? [e911Line] : [])],
    warnings,
  };
}

/**
 * Writes a rate.
 *
 * `verifiedBy` is what turns an estimate into a checked figure, and it is
 * only ever set by somebody saying so -- never as a side effect of editing.
 * An admin who corrects a typo has not verified the rate against a source,
 * and a table that assumed otherwise would mark itself reviewed by being
 * used.
 */
export function upsertRate({ state, name, taxPct, e911Cents, note = '', basis, verifiedBy, itemised }) {
  const code = String(state).toUpperCase().slice(0, 2);
  // Whether the state is billed line by line is its own switch, changed only
  // when somebody asks for it.
  if (itemised !== undefined) {
    db.prepare('UPDATE tax_rates SET itemised = ? WHERE state = ?').run(Number(Boolean(itemised)), code);
  }
  db.prepare(
    `INSERT INTO tax_rates (state, name, tax_pct, e911_cents, note, basis, verified_at, verified_by, updated_at)
     VALUES (?,?,?,?,?,?, ?, ?, datetime('now'))
     ON CONFLICT(state) DO UPDATE SET
       name = excluded.name, tax_pct = excluded.tax_pct,
       e911_cents = excluded.e911_cents, note = excluded.note,
       basis = coalesce(nullif(excluded.basis, ''), tax_rates.basis),
       verified_at = CASE WHEN excluded.verified_by <> '' THEN datetime('now') ELSE tax_rates.verified_at END,
       verified_by = CASE WHEN excluded.verified_by <> '' THEN excluded.verified_by ELSE tax_rates.verified_by END,
       updated_at = datetime('now')`,
  ).run(
    code,
    name,
    Number(taxPct) || 0,
    Math.round(Number(e911Cents) || 0),
    note,
    basis ?? '',
    verifiedBy ? new Date().toISOString().slice(0, 19).replace('T', ' ') : null,
    verifiedBy ?? '',
  );
  return rateFor(code);
}
