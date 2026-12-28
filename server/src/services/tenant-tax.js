import { rateFor } from './tax.js';
import { resolveBillingPlace, surchargesFor } from './tax-surcharges.js';

/**
 * The tax that goes on top of wholesale for one account.
 *
 * Every account is priced from the same wholesale deck. What separates two
 * accounts is where they are billed: a minute carried for a customer in one
 * state costs a different amount to carry than the same minute in another,
 * because the state's communications tax rides on it. So the deck holds the
 * rate and the account holds the tax, and the cost of a call is the two
 * multiplied.
 *
 * Resolved once, when the trunk is created, and written onto the account.
 * That timing is not incidental -- it is the moment the account gains the
 * ability to place an outside call, which is the first moment a tax rate can
 * matter, and it is the last point at which nothing has been costed yet. An
 * account provisioned in March keeps March's rate until somebody re-rates it
 * deliberately; editing a row in the tax table does not silently rewrite what
 * last quarter cost.
 */

/** Two-letter code, or '' -- never a half-parsed string. */
const asState = (value) => {
  const code = String(value ?? '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) ? code : '';
};

/**
 * The state an address ends in, e.g. "..., Austin, TX 78701" -> TX.
 *
 * Last resort, and treated as one. `tenants.address` is a free-text field
 * somebody typed, so this matches only the shape a US address actually ends
 * in -- two letters, optionally followed by a ZIP -- and gives up otherwise.
 * Guessing from free text is how an account in Ontario gets billed Ohio's
 * communications tax, so anything less than that shape resolves to nothing
 * and is reported as unresolved.
 */
export function stateFromAddress(address) {
  const text = String(address ?? '').trim();
  if (!text) return '';
  const m = text.match(/(?:^|[,\s])([A-Za-z]{2})\.?(?:\s+\d{5}(?:-\d{4})?)?\s*(?:,\s*(?:US|USA|United States))?\s*$/);
  return asState(m?.[1]);
}

/**
 * Where an account is billed, and how that was worked out.
 *
 * Three sources in order of how much somebody meant them:
 *
 *   billing_state   Set on the account, or carried over from the quote that
 *                   was signed. Somebody chose it from a list.
 *   E911 location   An address the carrier has validated. Not a billing
 *                   address, but it is a real, checked address at the site
 *                   the service is delivered to, which is the basis several
 *                   states actually use.
 *   address         Free text. Parsed only when it ends in the shape a US
 *                   address ends in.
 */
export function resolveBillingState(db, tenant) {
  const chosen = asState(tenant.billing_state);
  if (chosen) return { state: chosen, source: 'billing address' };

  const e911 = db
    .prepare(
      `SELECT state FROM e911_locations
        WHERE tenant_id = ? AND state != ''
        ORDER BY CASE status WHEN 'verified' THEN 0 ELSE 1 END, id
        LIMIT 1`,
    )
    .get(tenant.id);
  const fromE911 = asState(e911?.state);
  if (fromE911) return { state: fromE911, source: 'E911 location' };

  const parsed = stateFromAddress(tenant.address);
  if (parsed) return { state: parsed, source: 'account address' };

  return { state: '', source: 'none' };
}

/**
 * Resolves the account's state, snapshots its tax rate, and says what it did.
 *
 * Returns `{ state, source, tax_pct, known, warning }`. `known` is false both
 * when no state could be worked out and when the state is not in the tax
 * table, and the two get different warnings because they need different
 * fixes: one is a missing address, the other is a missing rate.
 *
 * Never invents a rate. An unknown state is stored as 0%, which costs calls at
 * bare wholesale -- understated, visible on the account and named by the
 * doctor. Applying some other state's rate because it was the closest thing to
 * hand would be a number nobody could tell was wrong.
 *
 * `force` is what a deliberate re-resolve passes. Without it an account that
 * already carries a rate keeps it, so calling this again -- adding a second
 * trunk, re-running provisioning -- does not quietly move an account onto a
 * rate that has been edited since.
 */
export function applyTenantTax({ db, tenant, force = false } = {}) {
  const existing = Number(tenant.tax_pct || 0);
  if (!force && tenant.tax_set_at) {
    return {
      state: tenant.tax_state || '',
      source: 'already set',
      tax_pct: existing,
      known: Boolean(tenant.tax_state),
      changed: false,
      warning: null,
    };
  }

  const { state, source } = resolveBillingState(db, tenant);
  const rate = state ? rateFor(state) : null;
  const pct = rate ? Number(rate.tax_pct || 0) : 0;

  db.prepare(
    `UPDATE tenants SET billing_state = ?, tax_state = ?, tax_pct = ?, tax_set_at = datetime('now')
      WHERE id = ?`,
  ).run(state, rate ? state : '', pct, tenant.id);

  // Kept in step with the row that was just written, so a caller holding this
  // tenant object costs calls at the rate the database now has.
  tenant.billing_state = state;
  tenant.tax_state = rate ? state : '';
  tenant.tax_pct = pct;

  let warning = null;
  if (!state) {
    warning =
      'No billing state could be worked out for this account, so its calls are costed at bare ' +
      'wholesale with no state tax on them. Set the billing state on the account and re-rate.';
  } else if (!rate) {
    warning =
      `${state} is not in the tax table, so this account's calls are costed at bare wholesale. ` +
      'Add a rate for it under Tax rates and re-rate the account.';
  }

  return { state, source, tax_pct: pct, known: Boolean(rate), changed: true, warning };
}

/**
 * Whether the tax rates an account is billed on have been marked as checked,
 * or null for an account with no state, which is billed no tax and says so
 * where the state is chosen.
 *
 * The table came with estimates in it and a bill made from one looks like
 * any other. Said, and never a reason to refuse: `unchecked` names what
 * nobody has looked at, in the words the Tax rates page uses.
 */
export function taxCheck(tenant) {
  const state = asState(tenant?.billing_state);
  if (!state) return null;
  const rate = rateFor(state);
  if (!rate) return { state, state_name: state, checked: false, unchecked: ['no rate is set'] };
  const unchecked = rate.verified_at ? [] : [rate.itemised ? '911 fee' : 'tax rate and 911 fee'];
  if (rate.itemised) {
    const { county, city } = resolveBillingPlace(tenant);
    unchecked.push(...surchargesFor({ state, county, city }).filter((r) => !r.verified_at).map((r) => r.name));
  }
  return { state, state_name: rate.name, checked: !unchecked.length, unchecked };
}

/** Which states are fully checked, for a list of them: the surcharges every account in the state pays, and its rate. */
export const stateChecked = (rate) =>
  Boolean(rate.verified_at) && (!rate.itemised || surchargesFor({ state: rate.state }).every((r) => r.verified_at));
