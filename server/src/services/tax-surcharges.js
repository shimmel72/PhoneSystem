import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { ohioCountiesForZip, shippedSurcharges } from '../lib/surcharge-seed.js';

/**
 * Itemised surcharges: the federal and state universal service funds, and
 * the state, county and city lines, each its own line on a bill.
 *
 * A state is either on the single estimated percentage it has always had
 * (tax_rates.tax_pct) or, once somebody has set it up, itemised
 * (tax_rates.itemised) -- and then the percentage is not used on a bill at
 * all: what is charged is the federal rows, the state's rows, the row for
 * the customer's county and any for their city. Ohio is the first.
 *
 * The per-line 911 fee is on tax_rates either way and is one more line.
 */

const LEVELS = ['federal', 'state', 'county', 'city'];
const ORDER = Object.fromEntries(LEVELS.map((l, i) => [l, i]));

export const listSurcharges = () =>
  db
    .prepare('SELECT * FROM tax_surcharges')
    .all()
    // Federal first, then each state: its own lines, its counties, its cities.
    .sort(
      (a, b) =>
        Number(a.state !== 'US') - Number(b.state !== 'US') ||
        a.state.localeCompare(b.state) ||
        ORDER[a.level] - ORDER[b.level] ||
        a.jurisdiction.localeCompare(b.jurisdiction) ||
        a.id - b.id,
    );

export const isItemised = (state) =>
  Boolean(state && db.prepare('SELECT itemised FROM tax_rates WHERE state = ?').get(String(state).toUpperCase())?.itemised);

/** The states billed line by line. */
export const itemisedStates = () => db.prepare('SELECT state, name FROM tax_rates WHERE itemised = 1 ORDER BY state').all();

/** The counties a state has a row for -- what an account's county is chosen from. */
export const countiesOf = (state) =>
  db
    .prepare(`SELECT jurisdiction AS name, rate FROM tax_surcharges WHERE state = ? AND level = 'county' ORDER BY jurisdiction`)
    .all(String(state ?? '').toUpperCase());

/** The cities a state has a row for. */
export const citiesOf = (state) =>
  db
    .prepare(`SELECT DISTINCT jurisdiction AS name FROM tax_surcharges WHERE state = ? AND level = 'city' ORDER BY jurisdiction`)
    .all(String(state ?? '').toUpperCase())
    .map((r) => r.name);

/**
 * The county a ZIP code is in, where that can be said.
 *
 * Ohio only, from the Department of Taxation's own table. Most ZIP codes lie
 * in one county; a good third straddle a line, and for those every county
 * the ZIP touches comes back and somebody has to choose -- guessing would
 * put one county's tax on another county's customer.
 */
export function countiesForZip(state, zip) {
  if (String(state ?? '').toUpperCase() !== 'OH') return [];
  const known = new Set(countiesOf('OH').map((c) => c.name));
  return ohioCountiesForZip(zip).filter((name) => known.has(name));
}

/** A ZIP code at the end of an address: "..., Steubenville, OH 43952". */
export const zipFromAddress = (address) => /\b(\d{5})(?:-\d{4})?\s*(?:,?\s*(?:US|USA|United States))?\s*$/.exec(String(address ?? '').trim())?.[1] ?? '';

/**
 * Where an account is billed below state level, and how that was worked out.
 *
 * The county somebody chose wins. Otherwise the ZIP code of the account's
 * verified 911 address, then of its typed address -- and only when that ZIP
 * lies in one county. A ZIP in two is reported with both and resolves to
 * nothing, which leaves the county line off the bill and says so, rather
 * than charging the wrong county.
 */
export function resolveBillingPlace(tenant) {
  const state = String(tenant?.billing_state ?? '').toUpperCase();
  const city = String(tenant?.billing_city ?? '').trim();
  const counties = countiesOf(state);
  if (!counties.length) return { state, county: '', city, source: 'none', candidates: [] };

  const chosen = String(tenant.billing_county ?? '').trim();
  if (chosen && counties.some((c) => c.name === chosen)) return { state, county: chosen, city, source: 'chosen on the account', candidates: [chosen] };

  const e911 = db
    .prepare(
      `SELECT postal_code FROM e911_locations
        WHERE tenant_id = ? AND state = ? AND postal_code != ''
        ORDER BY CASE status WHEN 'verified' THEN 0 ELSE 1 END, id LIMIT 1`,
    )
    .get(tenant.id, state);
  for (const [zip, source] of [
    [e911?.postal_code, '911 address'],
    [zipFromAddress(tenant.address), 'account address'],
  ]) {
    const found = countiesForZip(state, zip);
    if (found.length === 1) return { state, county: found[0], city, source: `ZIP ${String(zip).slice(0, 5)} of the ${source}`, candidates: found };
    if (found.length > 1) return { state, county: '', city, source: `ZIP ${String(zip).slice(0, 5)} of the ${source} is in more than one county`, candidates: found };
  }
  return { state, county: '', city, source: 'none', candidates: [] };
}

/**
 * The surcharge rows that apply to a bill in this state, county and city,
 * in the order they print: federal, state, county, city. Enabled rows with a
 * rate only -- a row at zero is a place to put a rate, not a line.
 */
export function surchargesFor({ state, county = '', city = '' }) {
  const code = String(state ?? '').toUpperCase();
  const rows = db
    .prepare(`SELECT * FROM tax_surcharges WHERE enabled = 1 AND rate > 0 AND (state = 'US' OR state = ?)`)
    .all(code)
    .filter((r) => {
      if (r.level === 'federal' || r.level === 'state') return true;
      if (r.level === 'county') return Boolean(county) && r.jurisdiction === county;
      return Boolean(city) && r.jurisdiction.toLowerCase() === String(city).trim().toLowerCase();
    });
  return rows.sort((a, b) => ORDER[a.level] - ORDER[b.level] || a.id - b.id);
}

/** What one row comes to on a subtotal, for a number of seats. */
export function lineFor(row, { subtotalCents, seats }) {
  const perLine = row.kind === 'per_line';
  const base = perLine ? 0 : Math.round((subtotalCents * row.applies_to_pct) / 100);
  return {
    code: row.code,
    level: row.level,
    state: row.state,
    jurisdiction: row.jurisdiction,
    name: row.name,
    kind: row.kind,
    rate: row.rate,
    applies_to_pct: row.applies_to_pct,
    base_cents: base,
    quantity: perLine ? seats : 0,
    amount_cents: perLine ? Math.round(row.rate * seats) : Math.round((base * row.rate) / 100),
  };
}

/** What the 911 fee is called on a bill. Ohio's statute names its own. */
export const e911Name = (state, stateName) => shippedSurcharges().e911[state]?.name ?? `${stateName || state} 911 fee`;

// ------------------------------------------------------------ the editor ---

/** The first day of the calendar quarter, as the database writes dates. */
function quarterStart(now = new Date()) {
  const month = Math.floor(now.getUTCMonth() / 3) * 3;
  return `${now.getUTCFullYear()}-${String(month + 1).padStart(2, '0')}-01 00:00:00`;
}

/**
 * What needs somebody's attention: rates nobody has confirmed, rates that
 * are reset every quarter and have not been looked at this quarter (the
 * federal factor), and rates somebody set that now differ from the figure
 * the platform ships.
 */
export function surchargeReview(now = new Date()) {
  const rows = db.prepare('SELECT * FROM tax_surcharges').all();
  const since = quarterStart(now);
  return {
    total: rows.length,
    verified: rows.filter((r) => r.verified_at).length,
    quarter_started: since.slice(0, 10),
    stale: rows.filter((r) => r.enabled && r.review === 'quarterly' && r.updated_at < since).map((r) => ({ id: r.id, name: r.name, updated_at: r.updated_at })),
    differs: rows.filter((r) => r.seed_rate !== null && r.rate !== r.seed_rate).map((r) => ({ id: r.id, name: r.name, rate: r.rate, shipped: r.seed_rate })),
  };
}

const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);

/**
 * Changes a row. The rate, what share of the bill it is on, its name, its
 * note and whether it is charged; never which jurisdiction it is -- that is
 * a different row. `verifiedBy` is somebody saying they checked the figure
 * against its source, and is only ever set that way.
 */
export function updateSurcharge(id, { name, rate, appliesToPct, enabled, note, verifiedBy }) {
  const row = db.prepare('SELECT * FROM tax_surcharges WHERE id = ?').get(id);
  if (!row) throw new HttpError(404, 'That surcharge is not in the table');
  const next = {
    name: name === undefined ? row.name : clean(name, 80),
    rate: rate === undefined ? row.rate : Number(rate),
    applies_to_pct: appliesToPct === undefined ? row.applies_to_pct : Number(appliesToPct),
    enabled: enabled === undefined ? row.enabled : Number(Boolean(enabled)),
    note: note === undefined ? row.note : clean(note, 600),
  };
  if (!next.name) throw new HttpError(422, 'A surcharge needs a name: it is what the line is called on the invoice');
  db.prepare(
    `UPDATE tax_surcharges SET name = ?, rate = ?, applies_to_pct = ?, enabled = ?, note = ?,
            verified_at = CASE WHEN ? <> '' THEN datetime('now') WHEN ? THEN NULL ELSE verified_at END,
            verified_by = CASE WHEN ? <> '' THEN ? WHEN ? THEN '' ELSE verified_by END,
            updated_at = datetime('now')
      WHERE id = ?`,
  ).run(
    next.name, next.rate, next.applies_to_pct, next.enabled, next.note,
    verifiedBy ?? '',
    // A rate changed without anybody vouching for the new one is no longer a
    // checked figure.
    Number(next.rate !== row.rate || next.applies_to_pct !== row.applies_to_pct),
    verifiedBy ?? '', verifiedBy ?? '',
    Number(next.rate !== row.rate || next.applies_to_pct !== row.applies_to_pct),
    id,
  );
  return db.prepare('SELECT * FROM tax_surcharges WHERE id = ?').get(id);
}

/**
 * Adds a row of somebody's own: a city's surcharge, a county fee, a state
 * fund. Only for a state that is itemised -- anywhere else it would never be
 * charged, and would look as though it were.
 */
export function addSurcharge({ state, level, jurisdiction = '', name, kind = 'percent', rate, appliesToPct = 100, note = '' }) {
  const code = String(state ?? '').toUpperCase();
  if (level === 'federal' ? code !== 'US' : !isItemised(code)) {
    throw new HttpError(422, level === 'federal' ? 'A federal surcharge belongs to the United States' : `${code || 'That state'} is not billed with itemised surcharges`);
  }
  const place = clean(jurisdiction, 60);
  if ((level === 'county' || level === 'city') && !place) throw new HttpError(422, `Say which ${level} this is for`);
  if (level === 'county' && !countiesOf(code).some((c) => c.name === place)) {
    throw new HttpError(422, `${place} is not a county this state has a rate for`);
  }
  const label = clean(name, 80);
  if (!label) throw new HttpError(422, 'A surcharge needs a name: it is what the line is called on the invoice');
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'fee';
  let unique = [code, level, ...(place ? [place] : []), slug].join(':');
  for (let n = 2; db.prepare('SELECT 1 FROM tax_surcharges WHERE code = ?').get(unique); n++) unique = `${[code, level, ...(place ? [place] : []), slug].join(':')}-${n}`;
  const info = db
    .prepare(
      `INSERT INTO tax_surcharges (code, state, level, jurisdiction, name, kind, rate, applies_to_pct, note)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    )
    .run(unique, code, level, level === 'county' || level === 'city' ? place : '', label, kind, Number(rate), Number(appliesToPct), clean(note, 600));
  return db.prepare('SELECT * FROM tax_surcharges WHERE id = ?').get(info.lastInsertRowid);
}

/** Removes a row somebody added. A shipped row is switched off instead: it would only come back. */
export function removeSurcharge(id) {
  const row = db.prepare('SELECT * FROM tax_surcharges WHERE id = ?').get(id);
  if (!row) throw new HttpError(404, 'That surcharge is not in the table');
  if (row.seed_rate !== null) throw new HttpError(409, 'This one comes with the platform. Switch it off rather than removing it.');
  db.prepare('DELETE FROM tax_surcharges WHERE id = ?').run(id);
  return row;
}
