import { db } from '../db/index.js';
import { HttpError } from './http.js';

/**
 * Which calls a plain user may read.
 *
 * The tenancy scope answers "which account's records may this session see",
 * and for anybody on a customer account the answer is the whole company. That
 * is right for an administrator, who runs the account, and wrong for a
 * `customer_user` -- a person holding a phone. Who a colleague rang, when and
 * for how long is call detail about that colleague, and a plain user's app
 * token could read all of it simply by not sending `?extension=`. So a plain
 * user is narrowed to the lines that are theirs: the extensions they hold, and
 * the line each device they carry rings as.
 *
 * Everybody else -- account administrators, resellers, staff -- is unchanged:
 * the filter is `1=1` for them.
 */

/** Whether this caller is narrowed to their own lines. */
export const isPlainUser = (req) => req.user?.role === 'customer_user';

/**
 * The extension numbers a person's calls are filed under, on their account.
 *
 * Every status, not only active: a line suspended last week still carried
 * this person's calls before that, and the history is theirs. Devices count
 * as well as extensions held outright, because a handset somebody carries
 * rings as a line, and that is the line their calls are filed against.
 */
export function ownLines(userId, tenantId) {
  if (!userId || !tenantId) return [];
  return db
    .prepare(
      `SELECT id, number FROM extensions
        WHERE tenant_id = ?
          AND (user_id = ?
               OR id IN (SELECT extension_id FROM devices
                          WHERE tenant_id = ? AND user_id = ? AND extension_id IS NOT NULL))
        ORDER BY id`,
    )
    .all(Number(tenantId), Number(userId), Number(tenantId), Number(userId));
}

export function ownLineNumbers(userId, tenantId) {
  return [...new Set(ownLines(userId, tenantId).map((r) => String(r.number)))];
}

/** The ids of the same lines, for tables that point at an extension by id. */
export function ownLineIds(userId, tenantId) {
  return ownLines(userId, tenantId).map((r) => r.id);
}

/**
 * The fax lines a plain user's faxes are on: those reachable on one of their
 * own lines. A fax line nobody's extension points at is the office's, and
 * its traffic -- who sent what to whom -- is for the administrators.
 */
export function ownFaxLineIds(userId, tenantId) {
  const lines = ownLineIds(userId, tenantId);
  if (!lines.length) return [];
  return db
    .prepare(`SELECT id FROM fax_lines WHERE tenant_id = ? AND extension_id IN (${lines.map(() => '?').join(',')})`)
    .all(Number(tenantId), ...lines)
    .map((r) => r.id);
}

/**
 * A SQL predicate on a `cdrs` alias limiting a plain user to their own calls,
 * or `1=1` for anybody else.
 *
 * The same rule the app's own `?extension=` filter uses (routes/cdrs.js):
 * `line_extension` names the line, and rows written before that column
 * existed have it empty, so for those an extension at either end counts --
 * which is exactly an internal call, the only kind those rows could place.
 * Somebody with no line sees nothing rather than everything.
 */
export function ownCallsFilter(req, alias = 'c') {
  if (!isPlainUser(req)) return { sql: '1=1', params: [] };
  const lines = ownLineNumbers(req.user.id, req.user.tenant_id);
  if (!lines.length) return { sql: '0=1', params: [] };
  const marks = lines.map(() => '?').join(',');
  return {
    sql: `(${alias}.line_extension IN (${marks})
           OR (${alias}.line_extension = '' AND (${alias}.src IN (${marks}) OR ${alias}.dst IN (${marks}))))`,
    params: [...lines, ...lines, ...lines],
  };
}

/**
 * Billing reads a plain user is refused, mounted in front of /api/billing.
 *
 * Invoices are the account's commercial record, not anybody's phone; a plain
 * user has never had a screen for them and the apps never ask. The lists keep
 * their shape and come back empty, so a client that does ask renders "nothing
 * here" rather than an error; anything addressed to one record is not found,
 * the same answer an id on another account gets. Writes are already refused
 * to anyone who is not an administrator by the routes themselves.
 */
const EMPTY_LISTS = new Set(['/invoices', '/payments', '/payment-methods', '/charges', '/credits']);
// The plan catalogue is not the account's bill; everything else under
// /billing is, or is the reseller's, and is refused by default so that a
// billing screen added later is closed to a plain user without anybody
// remembering to close it.
const OPEN_TO_PLAIN_USERS = new Set(['/plans']);

export function plainUserBilling(req, res, next) {
  if (!isPlainUser(req) || (req.method !== 'GET' && req.method !== 'HEAD')) return next();
  // Lower-cased because Express matches routes case-insensitively: /Invoices
  // reaches the same handler as /invoices and must meet the same answer.
  const p = req.path.toLowerCase().replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
  if (OPEN_TO_PLAIN_USERS.has(p)) return next();
  if (EMPTY_LISTS.has(p)) return res.json({ data: [] });
  if (p.startsWith('/invoices/')) return next(new HttpError(404, 'Invoice not found'));
  return next(new HttpError(403, 'Billing is for your account’s administrators. Ask one of them.'));
}

/**
 * The parts of an account's own record that are its bill or its keys.
 *
 * A plain user's app may read the account record -- its name, its time zone,
 * the support contact -- and has no business with what it owes, what it pays
 * each month, its discount, how it pays, its tax settings, or the credentials
 * its phones fetch their configuration with. The keys stay, so anything that
 * reads the record keeps working; the values are left out.
 */
export const PLAIN_USER_HIDDEN_TENANT_FIELDS = Object.freeze([
  'balance_cents', 'balance_due_cents', 'mrr_cents', 'discount_pct', 'autopay', 'autopay_since',
  'processor_customer_id', 'processor_customer_of', 'billing_email', 'billing_state', 'billing_county',
  'billing_city', 'billing_auto_through', 'tax_state', 'tax_pct', 'tax_set_at', 'default_plan_price_cents',
  'sold_seats', 'max_subscriptions', 'subscriptions_held', 'subscribed_users', 'contract_start',
  'contract_term_months', 'contract_renews_on', 'contract_renew_months', 'contract_state', 'contract_ends_on',
  'contract_days_left', 'provisioning_token', 'provisioning_user',
  'provisioning_password', 'telnyx_connection_id',
]);

/**
 * An account record without the provider's side of its two daily limits, on
 * international calls (services/toll-guard.js) and on every outside call
 * (services/spend-guard.js), which are in what the calls cost the platform.
 * That the account has been stopped, and since when, stays.
 */
export function withoutSpendLimit(row) {
  if (!row) return row;
  const {
    spend_blocked_reason: _spent, spend_limit_cents: _cents, spend_limit_minutes: _minutes, spend_auto_block: _block, spend_unblocked_on: _on,
    toll_blocked_reason: _why, toll_limit_cents: _tollCents, toll_limit_minutes: _tollMinutes, toll_auto_block: _tollBlock, toll_unblocked_on: _tollOn,
    ...rest
  } = row;
  return rest;
}

/**
 * An account record without what its profile is called in the platform's own
 * Poly console, which is the operator's label and nobody else's.
 */
export function withoutPolyProfile(req, row) {
  if (!row || req.scope.isSuper) return row;
  const { poly_profile: _name, poly_profile_login: _login, ...rest } = row;
  return rest;
}

/** A number as its account may see it: not what the provider pays for it. */
export function withoutBuyPrice(req, did) {
  if (!did || !req.scope.isCustomer) return did;
  const { wholesale_price_cents: _cost, ...rest } = did;
  return rest;
}

/** The activity log's rows with the provider's own prices in them, as SQL on an `audit_log` alias. */
export const PROVIDER_PRICE_ROWS = `(a.action LIKE 'international.%' OR a.action LIKE 'outside\\_calls.%' ESCAPE '\\' OR a.detail LIKE '%"wholesale\\_%' ESCAPE '\\')`;
const ABOUT_A_LIMIT = /^(international|outside_calls)\./;
const IN_CARRIER_PRICES = /^(cost_cents|limit_cents|(total_)?limit_dollars|was_reason)$/;
// What the provider or its reseller pays, on a number or a charge: the row of
// a changed price is filed under the account that has the number.
const BUY_PRICE = /^wholesale_/;

/**
 * Rows of the activity log that a reader is not given at all, as SQL on an
 * `audit_log` alias.
 *
 *   - what the platform operator wrote after looking into an account's unusual
 *     calling. Nobody is told that it was looked into (services/unusual-calls.js),
 *     and the account may be the one that is suspected, or its reseller;
 *   - the operator's tidying of returned mail, which quotes the mail server and
 *     says who marked a message as spam. The reseller sees both already;
 *   - which bank a reseller is paid at and its tax form. Those pages are for its
 *     administrators and not its technicians.
 */
const OPERATOR_ONLY = `a.action NOT LIKE 'unusual\\_calls.%' ESCAPE '\\'`;
export const LOG_ROWS_FOR_CUSTOMER = `(${OPERATOR_ONLY} AND a.action != 'mail.bounce_cleared')`;
export function logRowsFor(user, scope) {
  if (scope.isCustomer) return LOG_ROWS_FOR_CUSTOMER;
  if (!scope.byReseller) return '';
  return user.role === 'reseller_admin'
    ? OPERATOR_ONLY
    : `(${OPERATOR_ONLY} AND a.action NOT LIKE 'payout.details%' AND a.action NOT LIKE 'reseller.tax\\_form%' ESCAPE '\\')`;
}

// Why staff cancelled an account or stopped its calls, in their own words. The
// form says that the customer does not see it, and no page shows it to them.
const STAFF_REASON_ROWS = ['tenant.cancelled', 'tenant.reactivated', 'tenant.calling_restricted'];

// The name of an account's profile in the platform's own Poly console, which is
// the login its phones fetch their settings with.
const POLY_PROFILE = 'provisioning.poly_profile_saved';

/** The rows a customer is given with something left out: a search must not find them by what that is. */
export const TRIMMED_FOR_CUSTOMER = `(${PROVIDER_PRICE_ROWS} OR a.action IN (${[...STAFF_REASON_ROWS, POLY_PROFILE].map((r) => `'${r}'`).join(', ')}))`;

/** The same for a reseller, who reads everything else of its own accounts: what a Poly profile is called is the operator's (withoutPolyProfile). */
export const TRIMMED_FOR_RESELLER = `a.action = '${POLY_PROFILE}'`;
export const logRowForReseller = (row) => (row.action === POLY_PROFILE ? logRowForCustomer(row) : row);

/** A row of the activity log as the account it is about may read it: the same figures and words are left out. */
export function logRowForCustomer(row) {
  const aboutALimit = ABOUT_A_LIMIT.test(row.action);
  const hasReason = STAFF_REASON_ROWS.includes(row.action);
  const isProfile = row.action === POLY_PROFILE;
  if (!row.detail || !(aboutALimit || hasReason || isProfile || row.detail.includes('"wholesale_'))) return row;
  const hidden = (key) => BUY_PRICE.test(key) || (aboutALimit && IN_CARRIER_PRICES.test(key)) || (hasReason && key === 'reason') || (isProfile && key === 'profile');
  try {
    return { ...row, detail: JSON.stringify(JSON.parse(row.detail, (key, value) => (hidden(key) ? undefined : value))) };
  } catch {
    // Not JSON, so there is no telling what is in it.
    return { ...row, detail: '' };
  }
}

/** A call record without what an outside leg of it cost the platform, which no list shows. */
export function withoutLegCost({ sent_out_cents: _cost, ...rest }) {
  return rest;
}

/** An account record as a plain user may see it; anybody else gets it unchanged. */
export function tenantForPlainUser(req, row) {
  if (!row || !isPlainUser(req)) return row;
  const out = { ...row };
  for (const key of PLAIN_USER_HIDDEN_TENANT_FIELDS) if (key in out) out[key] = null;
  return out;
}
