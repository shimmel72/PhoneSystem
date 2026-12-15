import { db } from '../db/index.js';
import { addMonths, localDate } from './billing.js';
import { brandForTenant } from './branding.js';

/**
 * Closing an account without destroying its history.
 *
 * Deleting an account takes everything under it, and some of what is under it
 * is not ours to throw away: invoices and payments are tax records, call
 * records are what a billing dispute or a traceback request is answered from,
 * and an acceptance of the 911 notice is evidence the rules ask the provider
 * to keep. So an account that has any of those is cancelled rather than
 * deleted. Cancelled is the state the rest of the platform already reads as
 * "no service": the switch is given nothing for it, provisioning refuses its
 * phones, nothing new can be assigned to it -- and its rows stay where they
 * are, readable, until the records have been kept long enough to purge.
 *
 * Cancelling never touches the carrier. The numbers stay on the account's
 * rows, because a customer leaving often wants to port them away and a
 * released number cannot be got back; its 911 registrations stay too, because
 * removing a registration is a decision about a real address somebody may
 * still be standing at. Both are reported so a person decides.
 */

/**
 * The records that must outlive the service, by table.
 *
 * An account with any of these is cancelled, not deleted. The acceptances
 * table has no foreign key and refuses deletes, so it would survive a delete
 * anyway -- it is counted because an account somebody accepted terms for is a
 * customer, not an account opened by mistake.
 */
export const KEPT_RECORDS = [
  ['invoices', 'Invoices'],
  ['payments', 'Payments'],
  ['cdrs', 'Call records'],
  ['emergency_calls', '911 calls and 933 tests'],
  ['legal_acceptances', 'Acceptances of the 911 notice or the terms'],
];

/** What this account holds that has to be kept, with counts. Only the ones it has. */
export function keptRecords(tenantId) {
  const out = [];
  for (const [name, label] of KEPT_RECORDS) {
    let count = 0;
    try {
      count = db.prepare(`SELECT count(*) AS n FROM ${name} WHERE tenant_id = ?`).get(Number(tenantId)).n;
    } catch {
      // A table this version does not have holds nothing to keep.
    }
    if (count) out.push({ name, label, count });
  }
  return out;
}

/**
 * How many years a cancelled account's records are kept before it may be
 * purged. Seven by default, which covers the usual tax-record periods with
 * room to spare; ACCOUNT_RECORD_RETENTION_YEARS changes it. Anything that is
 * not a whole number of at least one is read as the default -- a typo must
 * not make records purgeable the day an account closes.
 */
export function retentionYears(env = process.env) {
  const n = Math.floor(Number(env.ACCOUNT_RECORD_RETENTION_YEARS));
  return Number.isFinite(n) && n >= 1 ? n : 7;
}

/**
 * The newest date on each kind of record a purge destroys, as SQL that
 * yields one value per table. Each takes the latest of the dates a row
 * carries, because an invoice paid years after its period is a tax record
 * from the day it was paid.
 *
 * 911 calls and acceptances are not here: a purge leaves them where they are
 * (the first has no foreign key to cascade, the second refuses deletes), so
 * their dates cannot bring the loss of anything forward.
 */
const LATEST_RECORD = [
  "SELECT max(max(period_end, issued_at, coalesce(paid_at, ''))) AS d FROM invoices WHERE tenant_id = ?",
  'SELECT max(created_at) AS d FROM payments WHERE tenant_id = ?',
  'SELECT max(calldate) AS d FROM cdrs WHERE tenant_id = ?',
];

/** The day of a stored date or date-time, or '' when it is not one. */
const dayOf = (value) => {
  const day = String(value ?? '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : '';
};

/** The newest day on any record a purge of this account would destroy, or ''. */
function latestRecordDay(tenantId) {
  let latest = '';
  for (const sql of LATEST_RECORD) {
    let day = '';
    try {
      day = dayOf(db.prepare(sql).get(Number(tenantId))?.d);
    } catch {
      // A table this version does not have holds nothing to keep.
    }
    if (day > latest) latest = day;
  }
  return latest;
}

/**
 * The first day a cancelled account may be purged: the retention period,
 * counted from the latest of its effective date, the day the cancellation
 * was recorded, and the newest invoice, payment or call record it holds.
 *
 * Not from the effective date alone. That is a date a person types, and it
 * may lawfully be in the past -- so a cancellation backdated, or a year
 * mistyped in the date picker, would otherwise make an account with this
 * month's invoices and calls purgeable today, which is the one thing this
 * guard exists to stop. The day the cancellation was recorded is the
 * server's own clock, and the newest record is what actually has to be
 * kept: a payment taken after the account closed is kept its full term too.
 * Any of them only ever moves the date later.
 */
export function purgeAfter(tenant) {
  // A row cancelled before the date was recorded (written by hand, or by an
  // older version) still has its records to count from, or today -- never
  // nothing, which would make it purgeable at once.
  const candidates = [dayOf(tenant?.cancelled_on), dayOf(tenant?.cancelled_at)];
  if (tenant?.id != null) candidates.push(latestRecordDay(tenant.id));
  const from = candidates.filter(Boolean).sort().pop() || localDate('UTC');
  return addMonths(from, retentionYears() * 12);
}

/**
 * Why this person cannot sign in, when the reason is that their account is
 * closed -- or null.
 *
 * Staff belong to no customer account and are never stopped here. Said in
 * the brand the customer knows (the reseller's, for a wholesale reseller's
 * customers), because "contact your provider" is only useful if it names
 * them.
 */
export function closedAccountMessage(user) {
  if (!user || user.is_staff || !user.tenant_id) return null;
  const tenant = db.prepare('SELECT status FROM tenants WHERE id = ?').get(user.tenant_id);
  if (tenant?.status !== 'cancelled') return null;
  let provider = 'your provider';
  try {
    provider = brandForTenant(user.tenant_id).brand.name || provider;
  } catch {
    // The message matters more than the name in it.
  }
  return `This account has been closed, so it can no longer sign in. Contact ${provider} if you need anything from it.`;
}

/**
 * 911 registrations the carrier still holds for this account's phones.
 *
 * A registration is an address and an endpoint at the carrier; either one
 * being there means the carrier has been told something about where these
 * phones are. They are left alone when an account is cancelled and listed
 * here so whoever closes it can remove them deliberately.
 *
 * With them, the ones the carrier still holds for phones already deleted, or
 * for an address a phone no longer has (e911_carrier_leftovers, marked
 * `left_at_carrier`). Those are listed on the account's Emergency page, but
 * that page goes with the account, and this list is the one whoever closes it
 * works from.
 */
export function carrierRegistrations(tenantId) {
  const registered = db
    .prepare(
      `SELECT l.device_id, d.label, l.street, l.city, l.state, l.provider,
              l.provider_address_id, l.provider_endpoint_id
         FROM e911_locations l
         LEFT JOIN devices d ON d.id = l.device_id
        WHERE l.tenant_id = ? AND (l.provider_address_id != '' OR l.provider_endpoint_id != '')
        ORDER BY d.label, l.device_id`,
    )
    .all(Number(tenantId));
  const left = db
    .prepare(
      `SELECT id, device_id, device_label, address, provider, provider_address_id, provider_endpoint_id
         FROM e911_carrier_leftovers
        WHERE tenant_id = ? AND (provider_address_id != '' OR provider_endpoint_id != '')
        ORDER BY id`,
    )
    .all(Number(tenantId))
    .map((r) => ({
      device_id: r.device_id,
      label: r.device_label,
      address: r.address,
      provider: r.provider,
      provider_address_id: r.provider_address_id,
      provider_endpoint_id: r.provider_endpoint_id,
      leftover_id: r.id,
      left_at_carrier: true,
    }));
  return [...registered, ...left];
}

/**
 * What stays behind when an account is cancelled, for the answer to the
 * cancel and for the screens that show a cancelled account: the numbers still
 * on it, the 911 registrations still at the carrier, the money still owed and
 * the records being kept.
 */
export function closureSummary(tenant) {
  const numbers = db
    .prepare('SELECT id, e164, label, status, monthly_price_cents FROM dids WHERE tenant_id = ? ORDER BY e164')
    .all(tenant.id);
  const owed = db
    .prepare(
      `SELECT count(*) AS n, coalesce(sum(total_cents), 0) AS cents FROM invoices
        WHERE tenant_id = ? AND status IN ('open','overdue')`,
    )
    .get(tenant.id);
  const logins = db.prepare('SELECT count(*) AS n FROM users WHERE tenant_id = ?').get(tenant.id).n;
  return {
    numbers_kept: numbers,
    e911_registered: carrierRegistrations(tenant.id).map((r) => ({
      device_id: r.device_id,
      label: r.label ?? '',
      address: r.left_at_carrier ? r.address : [r.street, r.city, r.state].filter(Boolean).join(', '),
      // A phone already deleted, or an address it no longer has: listed under
      // "Left at the carrier" on the Emergency page.
      ...(r.left_at_carrier ? { left_at_carrier: true } : {}),
    })),
    open_invoices: owed.n,
    outstanding_cents: owed.cents,
    logins_blocked: logins,
    records_kept: keptRecords(tenant.id),
    purge_after: tenant.status === 'cancelled' ? purgeAfter(tenant) : null,
  };
}

/**
 * The end of the account's current contract term: the day it renews if
 * nobody cancels it.
 *
 * Worked out each time rather than stored. A stored renewal date would need
 * something to roll it forward every term and would go stale the moment
 * somebody corrected the start date or the term; this cannot disagree with
 * the two fields it comes from. It assumes the contract renews for the same
 * term, which is how the quote describes it; null when there is no start
 * date, or the term is 0 (month to month) or not recorded.
 */
export function contractRenewsOn(tenant, now = new Date()) {
  const start = tenant?.contract_start;
  const term = Number(tenant?.contract_term_months);
  if (!start || !/^\d{4}-\d{2}-\d{2}$/.test(start) || !Number.isInteger(term) || term <= 0) return null;
  const today = localDate(tenant.timezone, now);
  let k = 1;
  let end = addMonths(start, term);
  // Bounded: a start date centuries ago must not spin here.
  while (end <= today && k < 2400) {
    k += 1;
    end = addMonths(start, term * k);
  }
  return end;
}
