import fs from 'node:fs';
import { db, DB_PATH } from '../db/index.js';
import { serviceNumber } from '../lib/service-numbers.js';
import { outsideE164, TOLL_FREE_AREA_CODES } from '../lib/dial-permissions.js';
import { stamp } from '../lib/switch-time.js';
import { platformSetting } from '../lib/platform-settings.js';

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
 * From when a call is priced by the number that was rung.
 *
 * The deck used to be asked for the digits as they were typed. It is written
 * with country codes, so 614 555 0123 in Ohio was priced as Australia (61), and
 * anything dialled with 011 matched nothing and cost $0. Accounts on a plan that
 * charges for calls are billed from those records, so the operator chose to
 * correct new calls only: one that started before this moment keeps the old
 * price for good, when it is filed late and when it is re-rated as well.
 *
 * A UTC time written the way cdrs.calldate is, and compared with that: when the
 * call started, whichever way its record arrived. Decided once, at the first
 * start of the version that has the rule (startPricingAsRung), and never moved.
 * Empty until then, and then every call is priced the old way.
 */
const FROM_KEY = 'calls_priced_as_rung_from';
const A_STAMP = '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]';
const isStamp = (value) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value);

export function pricedAsRungFrom() {
  const from = platformSetting(FROM_KEY);
  return isStamp(from) ? from : '';
}

/** Whether a call that started at `calldate` is priced by the number that was rung. */
export const pricedAsRung = (calldate, from = pricedAsRungFrom()) => from !== '' && String(calldate ?? '') >= from;

/**
 * Decides that moment, or finds that it has been decided.
 *
 * The database holds it, so it goes where the database goes: into a backup, to
 * a second server. Of two servers starting on one database the first decides.
 * A copy is kept in a file beside the database for the one case that loses it:
 * a database from before the update, put back afterwards. Without the copy the
 * moment would be decided a second time, later than the first.
 *
 * Never before a record that is already filed. On a switch whose clock is set
 * ahead of what the portal takes it for, the latest calls carry a time still to
 * come, and they have their price.
 *
 * Nothing here stops the server: undecided, calls are priced as they were.
 */
export function startPricingAsRung({ now = new Date(), file = DB_PATH === ':memory:' ? null : `${DB_PATH}.calls-priced-as-rung-from` } = {}) {
  try {
    let kept = '';
    try {
      kept = file ? fs.readFileSync(file, 'utf8').trim() : '';
    } catch {
      // No copy yet, or not one that can be read.
    }
    if (!pricedAsRungFrom()) {
      db.prepare(
        `INSERT INTO platform_settings (key, value, updated_by) VALUES (?, ?, 'the phone system')
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
            WHERE platform_settings.value NOT GLOB '${A_STAMP}'`,
      ).run(FROM_KEY, isStamp(kept) ? kept : firstMoment(now));
      console.log(`[rates] calls that start from ${pricedAsRungFrom()} UTC are priced by the number that was rung; earlier ones keep their price`);
    }
    const from = pricedAsRungFrom();
    if (file && from && kept !== from) {
      try {
        fs.writeFileSync(file, `${from}\n`, { mode: 0o600 });
      } catch (err) {
        console.warn(`[rates] could not keep a copy of when the call pricing changed beside the database: ${err.message}`);
      }
    }
  } catch (err) {
    console.error(`[rates] could not note when the call pricing changes, so calls are priced as before until the next start: ${err.message}`);
  }
  return pricedAsRungFrom();
}

/** Now, or the second after the latest call on file when that is later. */
function firstMoment(now) {
  const at = stamp(now);
  const last = db
    .prepare('SELECT max(calldate) AS at FROM cdrs WHERE calldate >= ? AND calldate < ?')
    .get(at, stamp(new Date(now.getTime() + 86_400_000))).at;
  return isStamp(last ?? '') ? stamp(new Date(Date.parse(`${last.replace(' ', 'T')}Z`) + 1000)) : at;
}

/**
 * The digits to look a number up by, country code first: the number the switch
 * rang for what was dialled. Empty for what is not a number to be priced:
 *
 *   - 911, 933, 988, 711 and the other public services, with a + or a +1 in
 *     front as without;
 *   - seven digits or fewer. There is no area code in them, so there is no
 *     saying what was rung, and 555 1234 is not Brazil's 55;
 *   - a star code. The switch acts on those itself and sends none outside;
 *   - a US toll-free number dialled without its 1. It costs the caller nothing,
 *     and no country's code is what 866 begins with. Dialled with the 1 it is
 *     what the deck says for 1866, as it always was.
 *
 * A 9 in front is left where it is, because the switch leaves it there too: no
 * phone here needs one for an outside line, and 9 and then ten digits is, to
 * the carrier, a number in another country.
 */
function rungDigits(dialed) {
  const text = String(dialed ?? '').split(';')[0].trim();
  if (/^[*#]/.test(text)) return '';
  const rung = outsideE164(text);
  if (serviceNumber(rung.replace(/^\+1?/, ''))) return '';
  if (!text.startsWith('+')) {
    const typed = text.replace(/\D/g, '');
    if (typed.length <= 7) return '';
    if (typed.length === 10 && TOLL_FREE_AREA_CODES.includes(typed.slice(0, 3))) return '';
  }
  return rung.slice(1);
}

/**
 * Cost of one call, in cents (fractional). Billing increments round the
 * billable seconds up to the next increment, the way carriers do.
 *
 * `costCents` is the wholesale cost and `taxCents` is the state tax on it,
 * kept apart all the way to the invoice. Folding them into one number would
 * make the wholesale rate unreadable afterwards: two accounts in two states
 * paying the same per-minute rate would show different costs for the same
 * call, with nothing on the row to say why.
 *
 * `calldate` is when the call started, as it is on the record, and decides
 * which number the deck is asked for: see pricedAsRungFrom. Now, when left out.
 */
export function rateCall({ deckId, dialed, billsec, direction = 'outbound', taxPct = 0, calldate = stamp(new Date()) }) {
  const none = { millicentsPerMin: 0, costCents: 0, taxCents: 0, rateId: null };
  if (direction === 'internal' || billsec <= 0) return none;

  // A public service number is not the start of a longer one. 988 and 711 are
  // filed as outbound calls now that they connect, and matched against the
  // deck by prefix they would be costed as Iran (98) and Russia (7) -- 211 as
  // South Sudan, 511 as Peru. They carry no per-minute rate this deck knows,
  // so they cost nothing here: understated if the carrier charges for one,
  // rather than invented.
  if (serviceNumber(dialed)) return none;

  const rate = findRate(deckId, pricedAsRung(calldate) ? rungDigits(dialed) : dialed);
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
 * seconds, the cost on the record, and when the call started.
 *
 * The record is right for a call priced by the number that was rung, and what
 * is on it is the answer. One from before that (pricedAsRungFrom) is right only
 * if it was dialled with its country code: ten digits, or 011 first, were
 * looked up as they stood. Those are looked up again here. The record itself is
 * left as it is, because an account on a plan that charges for calls is billed
 * from it.
 *
 * Reads the deck once, however many calls are asked about.
 */
export function paidCosts(tenant) {
  let rates = null;
  let longest = 0;
  const from = pricedAsRungFrom();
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
  return (dialled, billsec, recorded, calldate) => {
    if (pricedAsRung(calldate, from)) return Number(recorded) || 0;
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

/**
 * Re-rates every CDR for a tenant -- used after a rate or a tax rate changes.
 * Each call by the rule it was first priced by: one from before
 * pricedAsRungFrom is looked up as it was typed, as it always was.
 */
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
        calldate: c.calldate,
      });
      // The outside leg of a call that came in and was sent on.
      const leg = c.sent_out ? rateCall({ deckId: deck.id, dialed: c.sent_out, billsec: c.billsec, direction: 'outbound', calldate: c.calldate }).costCents : 0;
      update.run(r.millicentsPerMin, r.costCents, r.taxCents, leg, c.id);
    }
  });
  run();
  return calls.length;
}
