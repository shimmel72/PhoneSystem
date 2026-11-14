import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The surcharges the platform ships, as rows -- and the rule for moving an
 * install onto a newer copy of them.
 *
 * No database import here, on purpose: the migration needs this list and the
 * services import the migration's `db`, so a module both can read has to
 * depend on neither. It reads two data files:
 *
 *   data/tax-surcharges.json   the federal and state charges, written by hand
 *                              from their sources (the FCC's quarterly
 *                              notice, the Revised Code);
 *   data/ohio-sales-tax.json   Ohio's counties and what each adds to the
 *                              state rate, written by
 *                              scripts/ohio-tax-rates.mjs from the Ohio
 *                              Department of Taxation's own file.
 */
const dataDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
const read = (name) => JSON.parse(fs.readFileSync(path.join(dataDir, name), 'utf8'));

let cached = null;

export function shippedSurcharges() {
  if (cached) return cached;
  const base = read('tax-surcharges.json');
  const ohio = read('ohio-sales-tax.json');
  const rows = base.surcharges.map((s) => ({ jurisdiction: '', applies_to_pct: 100, review: '', note: '', ...s }));
  for (const c of ohio.counties) {
    // "Delaware (COTA)" is the part of Delaware County inside the Central
    // Ohio Transit Authority, which pays the authority's tax on top.
    const transit = /^(.*) \((.+)\)$/.exec(c.name);
    rows.push({
      code: `OH:county:${c.name}`,
      state: 'OH',
      level: 'county',
      jurisdiction: c.name,
      name: transit ? `${transit[1]} County and ${transit[2]} sales tax` : `${c.name} County sales tax`,
      kind: 'percent',
      rate: c.local_pct,
      applies_to_pct: 100,
      review: '',
      note: `What ${transit ? `the ${transit[2]} part of ${transit[1]} County` : `${c.name} County`} adds to the state's 5.75%, any transit authority's tax included: ${c.total_pct}% combined. ${ohio.source}, as of ${ohio.as_of}.`,
    });
  }
  cached = { rows, itemisedStates: base.itemised_states, e911: base.e911, ohio };
  return cached;
}

/** Which Ohio counties a ZIP code can be in. Empty when the ZIP is not Ohio's. */
export function ohioCountiesForZip(zip) {
  const five = /(\d{5})/.exec(String(zip ?? ''))?.[1];
  return five ? shippedSurcharges().ohio.zips[five] ?? [] : [];
}

/**
 * Brings the surcharge table up to what is shipped. `db` is passed in.
 *
 * A row that is not there is added. A row that is there and still holds the
 * rate it was shipped with moves to the newly shipped rate -- that is a
 * county changing its tax, or a new quarter's federal factor arriving with an
 * update. A row whose rate somebody has changed is theirs: it keeps its rate,
 * and only remembers the new shipped figure so the page can show the two
 * disagree. Nothing is ever deleted.
 *
 * Returns what it did, for the log.
 */
export function syncShippedSurcharges(db) {
  const { rows, itemisedStates, e911 } = shippedSurcharges();
  const find = db.prepare('SELECT * FROM tax_surcharges WHERE code = ?');
  const insert = db.prepare(
    `INSERT INTO tax_surcharges (code, state, level, jurisdiction, name, kind, rate, applies_to_pct, review, note, seed_rate)
     VALUES (@code, @state, @level, @jurisdiction, @name, @kind, @rate, @applies_to_pct, @review, @note, @rate)`,
  );
  const move = db.prepare(
    `UPDATE tax_surcharges SET rate = ?, seed_rate = ?, note = ?, verified_at = NULL, verified_by = '',
            updated_at = datetime('now') WHERE id = ?`,
  );
  const remember = db.prepare('UPDATE tax_surcharges SET seed_rate = ? WHERE id = ?');
  const result = { added: 0, moved: [], kept: [], itemised: [], e911: [] };
  const firstTime = !db.prepare('SELECT count(*) AS n FROM tax_surcharges').get().n;

  db.transaction(() => {
    for (const row of rows) {
      const have = find.get(row.code);
      if (!have) {
        insert.run(row);
        result.added++;
      } else if (have.seed_rate !== null && have.seed_rate !== row.rate) {
        if (have.rate === have.seed_rate) {
          move.run(row.rate, row.rate, row.note, have.id);
          result.moved.push(`${row.name}: ${have.rate} -> ${row.rate}`);
        } else {
          remember.run(row.rate, have.id);
          result.kept.push(`${row.name}: set by hand to ${have.rate}; now ships as ${row.rate}`);
        }
      }
    }

    // Only the first time the table is filled: the states that are itemised
    // are switched to it, and their 911 fee is brought up to date where it
    // still holds a figure the platform shipped. After that both are the
    // operator's, and an itemised state switched back off stays off.
    if (firstTime) {
      for (const state of itemisedStates) {
        const done = db.prepare('UPDATE tax_rates SET itemised = 1 WHERE state = ? AND itemised = 0').run(state);
        if (done.changes) result.itemised.push(state);
      }
      for (const [state, fee] of Object.entries(e911)) {
        const rate = db.prepare('SELECT e911_cents, verified_at FROM tax_rates WHERE state = ?').get(state);
        if (rate && !rate.verified_at && fee.was.includes(rate.e911_cents)) {
          db.prepare(`UPDATE tax_rates SET e911_cents = ?, updated_at = datetime('now') WHERE state = ?`).run(fee.cents, state);
          result.e911.push(`${state}: ${rate.e911_cents} -> ${fee.cents} cents a line`);
        }
      }
    }
  })();
  return result;
}
