import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from '../db/index.js';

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
 */
export function taxOn({ state, subtotalCents = 0, seats = 0 }) {
  const rate = rateFor(state);
  if (!rate) {
    return {
      state: state ? String(state).toUpperCase() : '',
      known: false,
      tax_pct: 0,
      tax_cents: 0,
      e911_cents_per_line: 0,
      e911_cents: 0,
      total_cents: 0,
    };
  }

  const tax = Math.round((subtotalCents * rate.tax_pct) / 100);
  const e911 = Math.round(rate.e911_cents * seats);
  return {
    state: rate.state,
    state_name: rate.name,
    known: true,
    tax_pct: rate.tax_pct,
    tax_cents: tax,
    e911_cents_per_line: rate.e911_cents,
    e911_cents: e911,
    total_cents: tax + e911,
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
export function upsertRate({ state, name, taxPct, e911Cents, note = '', basis, verifiedBy }) {
  const code = String(state).toUpperCase().slice(0, 2);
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
