import { db } from '../db/index.js';
import { archiveInvoiceLine } from './recording-archive.js';
import { HttpError } from '../lib/http.js';
import { taxOn } from './tax.js';
import { resolveBillingPlace } from './tax-surcharges.js';
import { activeExemption, applyExemption } from './tax-exemptions.js';
import {
  CARRIED_CREDIT, carriedCreditInUse, creditBalance, creditLines, invoiceExtras, issueCredit, keepAsCredit, markTaken,
  pendingCharges, releaseTaken, usagePlanFor, useCustomerMoney,
} from './account-billing.js';

/**
 * Fallback rate, for an account whose billing state is unset or unknown.
 *
 * Per-state rates live in `tax_rates` and are what an invoice uses whenever
 * the account says where it is billed. This is only what is left when it does
 * not -- a single number that is wrong everywhere, kept so an invoice never
 * silently drops tax entirely.
 */
const TAX_RATE = Number(process.env.TAX_RATE ?? 0.07);

/**
 * The subscriptions an account is paying for: one row per plan, with the
 * number of users on it. This -- not the account, not the extension count --
 * is what the bill is made of.
 *
 * Retail only. What the reseller pays the platform for those seats is their
 * business, and this feeds a screen the customer reads.
 */
export function subscriptions(tenantId) {
  return db
    .prepare(
      `SELECT p.id           AS plan_id,
              p.name         AS plan_name,
              p.monthly_price_cents,
              count(*)       AS seats
         FROM users u
         JOIN plans p ON p.id = u.plan_id
        WHERE u.tenant_id = ? AND u.status = 'active'
        GROUP BY p.id
        ORDER BY p.monthly_price_cents DESC, p.name`,
    )
    .all(tenantId);
}

/** +12165550100 -> (216) 555-0100, so an invoice line reads like a phone number. */
export function formatNumber(e164) {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(String(e164));
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : String(e164);
}

/**
 * The numbers an account holds, as invoice lines: one per monthly price.
 *
 * Every number carries a monthly price. It is set when the number is bought
 * or handed to the account, shown to the customer beside the number, and
 * quoted to a prospect as a recurring line -- and until this, nothing ever
 * charged it. The invoice was seats only and said so, so a customer who
 * signed a quote for ten users and five numbers was invoiced for the users.
 * A number is a hard monthly cost that does not care whether anyone calls
 * it, and it is billed as one.
 *
 * Grouped by price, because a toll-free number costs more than a local one
 * and a line per number is noise on a fifty-number account. The numbers are
 * named on the line when there are few enough to read, so the bill can be
 * checked against the numbers page.
 *
 * Active numbers only, as they stand when the invoice is made -- the same
 * snapshot rule as seats. A number given up mid-month is not refunded and
 * one added mid-month starts on the next bill.
 */
export function numberLines(tenantId) {
  const rows = db
    .prepare(
      `SELECT e164, monthly_price_cents, wholesale_price_cents FROM dids
        WHERE tenant_id = ? AND status = 'active' AND monthly_price_cents > 0
        ORDER BY monthly_price_cents DESC, e164`,
    )
    .all(tenantId);
  const byPrice = new Map();
  for (const r of rows) {
    if (!byPrice.has(r.monthly_price_cents)) byPrice.set(r.monthly_price_cents, { numbers: [], wholesale: 0 });
    const group = byPrice.get(r.monthly_price_cents);
    group.numbers.push(r.e164);
    group.wholesale += r.wholesale_price_cents || 0;
  }
  return [...byPrice].map(([unit_cents, { numbers, wholesale }]) => ({
    kind: 'recurring',
    description:
      numbers.length === 1
        ? `Phone number ${formatNumber(numbers[0])}`
        : `Phone numbers - ${numbers.length}${numbers.length <= 6 ? `: ${numbers.map(formatNumber).join(', ')}` : ''}`,
    quantity: numbers.length,
    unit_cents,
    // What the line is worth at wholesale, kept on the invoice for the tax
    // tool: the reseller's earnings on it are worked out from this later.
    wholesale_cents: wholesale,
    numbers,
  }));
}

const linesTotal = (lines) => lines.reduce((t, l) => t + l.quantity * l.unit_cents, 0);

/**
 * Usage + subscription rollup for a billing period. This is what the
 * customer portal shows as "current usage" and what an invoice is built
 * from, so both views always agree.
 *
 * Minutes appear here because customers want to see them, not because they
 * are charged: a plan is all-inclusive, with no allowance and no cap. The
 * cost of carrying those minutes is a platform cost, reported for margin --
 * it never reaches a customer's invoice unless the platform has set the
 * account's plan to bill usage (services/account-billing.js), which no plan
 * does until somebody does that.
 */
/** What the platform pays its carrier for an account's calls: for whoever sets prices, never the customer. */
const CARRIER_SIDE = ['carrier_cost_cents', 'carrier_tax_cents', 'carrier_total_cents'];

/** The summary as this caller may read it. */
export function usageFor(req, usage) {
  if (!usage || !req.scope.isCustomer) return usage;
  const out = { ...usage };
  for (const field of CARRIER_SIDE) delete out[field];
  return out;
}

export function usageSummary(tenantId, periodStart, periodEnd) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
  if (!tenant) throw new HttpError(404, 'Tenant not found');

  const plans = subscriptions(tenantId);

  const calls = db
    .prepare(
      `SELECT
         count(*)                       AS calls,
         coalesce(sum(billsec), 0)      AS billsec,
         coalesce(sum(cost_cents), 0)   AS cost_cents,
         coalesce(sum(tax_cents), 0)    AS call_tax_cents,
         coalesce(sum(CASE WHEN direction='outbound' THEN billsec ELSE 0 END), 0) AS outbound_sec,
         coalesce(sum(CASE WHEN direction='inbound'  THEN billsec ELSE 0 END), 0) AS inbound_sec
       FROM cdrs
       WHERE tenant_id = ? AND calldate >= ? AND calldate < ?`,
    )
    .get(tenantId, periodStart, periodEnd);

  const extensions = db
    .prepare(`SELECT count(*) AS n FROM extensions WHERE tenant_id = ? AND status='active'`)
    .get(tenantId).n;
  const dids = db
    .prepare(`SELECT count(*) AS n FROM dids WHERE tenant_id = ? AND status='active'`)
    .get(tenantId).n;

  const seats = plans.reduce((n, p) => n + p.seats, 0);
  // Everything the invoice will list, before the discount: the seats, the
  // numbers and the archive, from the same three functions generateInvoice
  // calls. The archive used to be missing here, so the "current estimate" a
  // customer read all month was lower than the bill by exactly that line.
  const numberItems = numberLines(tenantId);
  const archive = archiveInvoiceLine(tenantId);
  const numbersCents = linesTotal(numberItems);
  const archiveCents = archive ? archive.quantity * archive.unit_cents : 0;
  const listTotal = subscriptionTotal(plans) + numbersCents + archiveCents;
  // Same discount and same tax the invoice will apply. This screen and the
  // invoice are built from different code paths and have to agree, or a
  // customer reads one number all month and is billed another.
  const discount = Math.round((listTotal * (tenant.discount_pct || 0)) / 100);
  const subtotal = listTotal - discount;
  // The county and city as the invoice will work them out, so the estimate
  // carries the same surcharge lines the bill will.
  const place = resolveBillingPlace(tenant);
  // Less what a tax exemption on the account covers, as the invoice will
  // take it off. No exemption hands the same figures straight back.
  const exempt = applyExemption(
    taxOn({ state: tenant.billing_state, county: place.county, city: place.city, subtotalCents: subtotal, seats }),
    activeExemption(tenantId, localDate(tenant.timezone)),
    { fallbackCents: Math.round(subtotal * TAX_RATE) },
  );
  const rated = exempt.rated;
  const taxCents = exempt.taxCents;

  return {
    tenant_id: tenantId,
    period_start: periodStart,
    period_end: periodEnd,
    plans,
    seats,
    calls: calls.calls,
    billsec: calls.billsec,
    inbound_minutes: Math.ceil(calls.inbound_sec / 60),
    outbound_minutes: Math.ceil(calls.outbound_sec / 60),
    // Every plan includes calling outright; nothing here is metered.
    unlimited_minutes: true,
    extensions,
    dids,
    // The number lines as the invoice will carry them, and what they add up
    // to; the archive likewise. Both are what the screen lists between the
    // plans and the tax.
    number_lines: numberItems.map(({ numbers: _n, wholesale_cents: _w, ...line }) => line),
    numbers_cents: numbersCents,
    archive: archive ? { description: archive.description, cents: archiveCents } : null,
    archive_cents: archiveCents,
    subscription_list_cents: listTotal,
    discount_pct: tenant.discount_pct || 0,
    discount_cents: discount,
    subscription_cents: subtotal,
    // What those minutes cost the platform to carry: the wholesale rate, and
    // the tax for the state this account is billed in on top of it. Margin
    // reporting only -- neither is billed on, because a plan is all-inclusive.
    //
    // Kept apart because they answer different questions. The wholesale figure
    // is the same for every account and is what a rate change moves; the tax
    // is what makes carrying a minute for a customer in one state cost more
    // than the same minute in another.
    carrier_cost_cents: Math.round(calls.cost_cents),
    carrier_tax_cents: Math.round(calls.call_tax_cents),
    carrier_total_cents: Math.round(calls.cost_cents + calls.call_tax_cents),
    tax: rated,
    // Which county the surcharges are for and how that was worked out -- or
    // that it could not be, and which counties the ZIP code could mean.
    tax_place: place,
    tax_cents: taxCents,
    // What an exemption keeps off the bill, and the sentence the invoice will
    // carry about it: 0 and '' for an account with none.
    tax_exempt_cents: exempt.exemptCents,
    tax_exemption: exempt.note,
    estimated_total_cents: subtotal + taxCents,
    // What the next invoice carries besides the service: one-time charges
    // waiting for it, and credit that will come off it. Beside the estimate
    // rather than folded into it, so the estimate stays the month's service.
    pending_charges: pendingCharges(tenantId).map((c) => ({
      id: c.id,
      description: c.description,
      quantity: c.quantity,
      unit_cents: c.unit_cents,
      taxable: Boolean(c.taxable),
    })),
    pending_charges_cents: pendingCharges(tenantId).reduce((t, c) => t + c.quantity * c.unit_cents, 0),
    credit_cents: creditBalance(tenantId),
    // Whether the account's plan bills its calls and minutes, which nothing
    // does until the platform sets it on the plan. The screen says calling is
    // included only while this is false.
    usage_billed: Boolean(usagePlanFor(tenant)?.usage_billed),
  };
}

function subscriptionTotal(plans) {
  return plans.reduce((t, p) => t + p.seats * p.monthly_price_cents, 0);
}

/** First day of the month containing `date`, as YYYY-MM-DD. */
export function monthStart(date = new Date()) {
  const d = new Date(date);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

const pad = (n) => String(n).padStart(2, '0');
/** How many days month `m` (1-12) of year `y` has. */
const daysIn = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
/** Day `day` of a month, or its last day where the month is shorter. */
function dayOfMonth(y, m, day) {
  const dt = new Date(Date.UTC(y, m - 1, 1));
  const yy = dt.getUTCFullYear();
  const mm = dt.getUTCMonth() + 1;
  return `${yy}-${pad(mm)}-${pad(Math.min(day, daysIn(yy, mm)))}`;
}

/**
 * The same day `n` months on. The 31st of January plus a month is the 28th
 * of February, not the 3rd of March -- which is where a bare Date lands it,
 * and a billing period that ends three days into the next one bills those
 * days twice.
 */
export function addMonths(isoDate, n) {
  const [y, m, d] = isoDate.split('-').map(Number);
  return dayOfMonth(y, m + n, d);
}

// ------------------------------------------------------------ billing day ---

/**
 * Today's date where the account is. Billing happens on a day, and the day
 * turns over at the customer's midnight rather than at Greenwich's -- or an
 * account in Ohio is billed for the 14th at seven in the evening of the 13th.
 */
export function localDate(timezone, now = new Date()) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timezone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/** The day of the month an account is billed on: the day its service began. */
export function billingDay(tenant) {
  const m = /^\d{4}-\d{2}-(\d{2})/.exec(tenant?.service_start ?? '');
  return m ? Number(m[1]) : null;
}

/**
 * The billing period that `onDate` falls in, for an account billed on `day`.
 *
 * It starts on the most recent `day` and runs to the next one. An account
 * that began on the 31st is billed on the last day of a shorter month, and
 * goes back to the 31st when there is one -- the period is worked from the
 * day each time, never from the previous period's end, or one February
 * would move it to the 28th for good.
 */
export function cycleFor(day, onDate) {
  const [y, m] = onDate.split('-').map(Number);
  let start = dayOfMonth(y, m, day);
  let month = m;
  if (start > onDate) {
    month = m - 1;
    start = dayOfMonth(y, month, day);
  }
  return { start, end: dayOfMonth(y, month + 1, day) };
}

/** Whether there is anything at the account that a bill would be made of. */
function hasService(tenantId) {
  return subscriptions(tenantId).some((p) => p.monthly_price_cents) || numberLines(tenantId).length > 0;
}

/**
 * Gives an account its billing day the first time service is assigned to it.
 *
 * Called wherever somebody is put on a plan, and by the automatic run for
 * anything those miss (a priced number with nobody on a plan). An account
 * that already has a day keeps it: the day is when service *began*, and a
 * second person joining in the middle of the month does not move the bill.
 */
export function noteServiceStarted(tenantId, now = new Date()) {
  const tenant = db.prepare('SELECT id, timezone, service_start FROM tenants WHERE id = ?').get(tenantId);
  if (!tenant || tenant.service_start) return tenant?.service_start ?? null;
  if (!hasService(tenantId)) return null;
  const today = localDate(tenant.timezone, now);
  db.prepare('UPDATE tenants SET service_start = ? WHERE id = ? AND service_start IS NULL').run(today, tenantId);
  return today;
}

/**
 * The invoice that already bills `date` for an account, if one does. Not a
 * voided one: voiding takes a bill back, and the period then needs another.
 */
export function invoiceCovering(tenantId, date) {
  return db
    .prepare(
      `SELECT * FROM invoices
        WHERE tenant_id = ? AND status != 'void' AND period_start <= ? AND period_end > ?
        ORDER BY period_start DESC, id DESC LIMIT 1`,
    )
    .get(tenantId, date, date);
}

/**
 * When an account is billed, for the schedule the operator reads: its day,
 * the period it is in, whether that period has been billed, and when the
 * automatic run next has something to do.
 */
export function billingSchedule(tenant, now = new Date()) {
  const day = billingDay(tenant);
  if (!day) return { tenant_id: tenant.id, billing_day: null, service_start: null, period: null, billed: null, next_bill_on: null };
  const today = localDate(tenant.timezone, now);
  if (today < tenant.service_start) {
    return { tenant_id: tenant.id, billing_day: day, service_start: tenant.service_start, period: null, billed: null, next_bill_on: tenant.service_start };
  }
  const period = cycleFor(day, today);
  const billed = invoiceCovering(tenant.id, period.start) ?? null;
  const handled = billed || (tenant.billing_auto_through ?? '') >= period.start;
  return {
    tenant_id: tenant.id,
    billing_day: day,
    service_start: tenant.service_start,
    period,
    billed: billed ? { id: billed.id, number: billed.number, status: billed.status } : null,
    // Unbilled and not yet dealt with: the next automatic run takes it,
    // which for a first period is the morning after service began.
    next_bill_on: handled ? period.end : period.start === today && tenant.service_start === today ? addDays(today, 1) : today,
  };
}

const addDays = (isoDate, n) => {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};

/**
 * Builds an invoice for one tenant + period: one recurring line per plan the
 * account's users are on, one per price for the numbers it holds, and the
 * recording archive if it is paying for one. No per-extension line and no
 * minutes -- the seat covers the person, their lines and their calling.
 * Numbers are the one thing outside the seat, because a number is a monthly
 * cost whether or not anyone is on a plan to answer it.
 *
 * Then what somebody has added for the account, and only that: prorated
 * seats, one-time charges, usage and account credit (account-billing.js).
 * An account with none of them gets the invoice it always got.
 *
 * Idempotent per (tenant, period): a period that already has an invoice
 * gets that invoice back, and so does one that starts inside a period
 * already billed -- the account billed for the calendar month is not billed
 * again from the 14th of it.
 *
 * `periodEnd` is given by the caller that knows the account's billing day;
 * without one the period is a month from its start.
 */
export function generateInvoice(
  tenantId,
  periodStart,
  { status = 'open', periodEnd = addMonths(periodStart, 1), origin = 'manual', now = new Date(), proration } = {},
) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
  if (!tenant) throw new HttpError(404, 'Tenant not found');

  // The invoice for this period, if there is one that still counts. A voided
  // one does not: voiding is how a wrong draft is taken back -- one made
  // before the numbers were billed, say -- and the period then needs a new
  // invoice, which used to be impossible because the void row was found here
  // and returned as if it were the bill.
  const existing =
    db
      .prepare(`SELECT * FROM invoices WHERE tenant_id = ? AND period_start = ? AND status != 'void'`)
      .get(tenantId, periodStart) ?? invoiceCovering(tenantId, periodStart);
  if (existing) return existing;

  const plans = subscriptions(tenantId);
  // What each plan costs at wholesale, looked up here rather than carried by
  // subscriptions(): that list feeds the customer's own billing screen, and
  // the reseller's cost is not the customer's business.
  const wholesaleOf = new Map(
    db.prepare('SELECT id, wholesale_price_cents FROM plans').all().map((p) => [p.id, p.wholesale_price_cents || 0]),
  );
  const items = plans
    .filter((p) => p.monthly_price_cents)
    .map((p) => ({
      kind: 'recurring',
      description: `${p.plan_name} - ${p.seats} user${p.seats === 1 ? '' : 's'}, all inclusive`,
      quantity: p.seats,
      unit_cents: p.monthly_price_cents,
      wholesale_cents: p.seats * (wholesaleOf.get(p.plan_id) || 0),
    }));

  // The numbers, each at its own monthly price. Recurring like the seats and
  // listed after them; the list of numbers behind each line is not stored,
  // the description names them where it can.
  for (const { numbers: _listed, ...line } of numberLines(tenantId)) items.push(line);

  // Storage the account is paying for beyond its subscription. Added before
  // the discount is worked out, because a negotiated percentage applies to the
  // bill and not to the seats alone -- putting it after would quietly charge
  // list price for the one line nobody checks.
  const archive = archiveInvoiceLine(tenantId);
  if (archive) items.push(archive);

  // What the account carries besides the month's service: seats prorated for
  // changes in the period before (only with proration on), one-time
  // charges waiting for this invoice, usage (only where the plan bills it)
  // and account credit. Each is empty for an account nobody has added any of
  // these to, and the invoice is then exactly what it always was.
  const extras = invoiceExtras(tenant, periodStart, { proration });
  // A seat whose calls are billed beside it is not "all inclusive", and the
  // invoice should not say so. Only where the plan bills usage; otherwise the
  // words are what they always were.
  if (usagePlanFor(tenant)?.usage_billed) {
    for (const item of items) {
      if (item.kind === 'recurring') item.description = item.description.replace(/, all inclusive$/, '');
    }
  }
  // Prorated seats are the monthly service, part of a month of it, so they
  // sit with the seats and the discount applies to them too.
  items.push(...extras.prorated);

  // Nothing to bill is an ordinary state for an account being set up, and the
  // monthly run skips it rather than failing on it. Numbers alone are a bill,
  // though: an account holding numbers with nobody on a plan yet is paying
  // for the numbers, and used to be skipped as if it held nothing. So is a
  // charge waiting for it, or usage it has run up.
  if (!items.length && !extras.charges.length && !extras.usage.length) {
    throw new HttpError(400, `Nothing to bill at ${tenant.name}: nobody is on a plan and it holds no priced number`);
  }

  const listTotal = Math.round(items.reduce((t, i) => t + i.quantity * i.unit_cents, 0));

  // What was actually negotiated. An account converted from a quote carries
  // the discount that was signed; without this line the invoice quietly
  // charges list price and nobody notices until the customer does.
  const discount = Math.round((listTotal * (tenant.discount_pct || 0)) / 100);
  if (discount > 0) {
    items.push({
      kind: 'credit',
      description: `Agreed discount (${tenant.discount_pct}%)`,
      quantity: 1,
      unit_cents: -discount,
    });
  }
  // The service, net of the discount. Everything below is added to it; for an
  // account with no charges, usage or credit, it is the whole subtotal and
  // the whole of what is taxed, as it always was.
  let subtotal = listTotal - discount;
  let taxable = subtotal;

  // One-time charges and usage, after the discount: a negotiated percentage
  // is off the monthly service, not off an installation (a quote does not
  // discount one either) and not off the platform's usage prices. A charge
  // marked not taxable is billed and left out of what tax is worked out on.
  for (const line of [...extras.charges, ...extras.usage]) {
    items.push(line);
    const amount = line.quantity * line.unit_cents;
    subtotal += amount;
    if (line.taxable !== false) taxable += amount;
  }

  // Prorated credits for seats given up can come to more than the bill they
  // are on -- everybody removed part way through the month. The bill stops
  // at zero and what is over becomes account credit for the next one.
  let carried = 0;
  if (subtotal < 0) {
    carried = -subtotal;
    const wholesale = items.reduce((t, i) => t + (i.wholesale_cents ?? 0), 0);
    items.push({
      kind: 'prorated',
      description: CARRIED_CREDIT,
      quantity: 1,
      unit_cents: carried,
      wholesale_cents: wholesale < 0 ? -wholesale : 0,
    });
    subtotal = 0;
  }

  // Account credit comes off before tax, like the discount, and only as far
  // as zero: what is left of it waits for the next invoice.
  for (const line of creditLines(extras.credits, subtotal)) {
    items.push(line);
    subtotal += line.unit_cents;
    taxable += line.unit_cents;
  }
  taxable = Math.max(0, Math.min(taxable, subtotal));

  const seats = plans.reduce((t, p) => t + p.seats, 0);
  // Per-state when the account says where it is billed, so the invoice agrees
  // with the quote the customer signed. The flat rate is the fallback for an
  // account that does not say.
  // The 911 fee belongs inside tax rather than beside it as a line item: the
  // items have to add up to the subtotal, and a line whose amount lives in
  // tax_cents would make them add up to something else.
  //
  // Where the state is billed line by line (services/tax-surcharges.js) the
  // tax is the federal and state universal service funds and the state,
  // county and city surcharges, each kept beside the invoice as its own line
  // in invoice_surcharges -- what was charged for which jurisdiction, as it
  // was charged, whatever the rates are changed to afterwards.
  const place = resolveBillingPlace(tenant);
  // On what is taxable: the whole subtotal, unless a charge was marked not
  // taxable or a credit came off it.
  //
  // Less what the account's tax exemption covers, if it has one in force on
  // the day the invoice is made (services/tax-exemptions.js): those lines are
  // left off, and the invoice says under which certificate. An account with
  // no exemption gets the very figures taxOn worked out.
  const exempt = applyExemption(
    taxOn({ state: tenant.billing_state, county: place.county, city: place.city, subtotalCents: taxable, seats }),
    activeExemption(tenantId, localDate(tenant.timezone, now)),
    { fallbackCents: Math.round(taxable * TAX_RATE) },
  );
  const rated = exempt.rated;
  const tax = exempt.taxCents;
  // Numbered for the period and the account. A period that has had an invoice
  // voided gets the next number in its sequence -- INV-202609-0001-2 -- so the
  // void stays on record under the number it went out with.
  //
  // The first number in that sequence nobody holds, rather than a count of
  // the voids: two periods can begin in one month now that an account is
  // billed from its own day, and a deleted invoice gives its number back.
  const base = `INV-${periodStart.slice(0, 7).replace('-', '')}-${String(tenantId).padStart(4, '0')}`;
  const taken = new Set(
    db.prepare(`SELECT number FROM invoices WHERE number = ? OR number LIKE ?`).all(base, `${base}-%`).map((r) => r.number),
  );
  let number = base;
  for (let n = 2; taken.has(number); n++) number = `${base}-${n}`;

  const create = db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO invoices (tenant_id, reseller_id, number, period_start, period_end,
                               status, subtotal_cents, tax_cents, total_cents, due_date,
                               tax_state, e911_cents, seats, tax_county, tax_city, origin)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        tenantId,
        tenant.reseller_id,
        number,
        periodStart,
        periodEnd,
        status,
        subtotal,
        tax,
        subtotal + tax,
        periodEnd,
        // The split the tax tool reports: which state, and how much of the
        // tax was the flat per-line 911 fee rather than the percentage. Kept
        // with the invoice because both the state and the rates move.
        rated.known ? rated.state : '',
        rated.known ? rated.e911_cents : 0,
        seats,
        rated.known && rated.itemised ? place.county : '',
        rated.known && rated.itemised ? place.city : '',
        // Whether the automatic run made it or a person did. What a person
        // makes waits a day before anybody is emailed or charged for it,
        // which is the time there is to delete a run made by accident.
        origin,
      );
    const surcharge = db.prepare(
      `INSERT INTO invoice_surcharges (invoice_id, code, level, state, jurisdiction, name, kind, rate,
                                       applies_to_pct, base_cents, quantity, amount_cents)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    for (const l of rated.known ? rated.lines : []) {
      surcharge.run(info.lastInsertRowid, l.code, l.level, l.state, l.jurisdiction, l.name, l.kind, l.rate,
        l.applies_to_pct, l.base_cents, l.quantity, l.amount_cents);
    }
    const line = db.prepare(
      `INSERT INTO invoice_items (invoice_id, kind, description, quantity, unit_cents, amount_cents,
                                  wholesale_cents, credit_id)
       VALUES (?,?,?,?,?,?,?,?)`,
    );
    for (const i of items) {
      line.run(
        info.lastInsertRowid,
        i.kind,
        i.description,
        i.quantity,
        i.unit_cents,
        i.quantity * i.unit_cents,
        i.wholesale_cents ?? 0,
        i.credit_id ?? null,
      );
    }
    // What an exemption kept off it, and the sentence that says so. Only
    // written when there was one, so every other invoice is written exactly
    // as it was.
    if (exempt.note) {
      db.prepare('UPDATE invoices SET tax_exempt_cents = ?, tax_exemption = ? WHERE id = ?').run(
        exempt.exemptCents,
        exempt.note,
        info.lastInsertRowid,
      );
    }
    // What this invoice took, so nothing is billed twice: the charges, the
    // seat changes it has counted, the calls and minutes behind its usage.
    markTaken(info.lastInsertRowid, extras);
    if (carried > 0) {
      issueCredit(tenantId, {
        amountCents: carried,
        reason: `Prorated credit carried from ${number}`,
        fundedBy: 'platform',
        by: 'billing',
        fromInvoiceId: info.lastInsertRowid,
      });
    }
    // A bill that credit has brought to nothing is settled as it is made,
    // rather than sitting open and then overdue for $0.00. Only possible
    // where credit or proration is on the bill.
    if (subtotal + tax === 0 && status === 'open' && items.some((i) => i.credit_id || i.kind === 'prorated')) {
      db.prepare(`UPDATE invoices SET status = 'paid', paid_at = datetime('now') WHERE id = ?`).run(info.lastInsertRowid);
    }
    // Money the account has already paid and no invoice has used goes to this
    // one, as a payment. A draft is not owed yet: it is done when issued.
    if (status === 'open') useCustomerMoney(tenantId);
    return info.lastInsertRowid;
  });

  const id = create();
  return db.prepare('SELECT * FROM invoices WHERE id = ?').get(id);
}

// ------------------------------------------------------------ reseller pay --

/**
 * The reseller's own commercial terms, from their reseller_plan. A reseller
 * with none yet is read as the discount agreement their old
 * wholesale_discount_pct described, so nobody's earnings drop to zero on
 * upgrade.
 */
export function resellerAgreement(reseller) {
  // The platform's own direct sales, whatever agreement the row also names:
  // there is nobody to pay, so nothing is earned. Here, in the one place that
  // decides what terms apply, so no figure can count it as a reseller's.
  if (reseller.house) {
    return {
      id: null,
      name: 'Our own direct sales',
      model: 'house',
      description: 'Customers the platform sold itself. Earns nothing and is not paid out.',
      rate: 0,
    };
  }
  if (reseller.reseller_plan_id) {
    const plan = db
      .prepare('SELECT * FROM reseller_plans WHERE id = ?')
      .get(reseller.reseller_plan_id);
    // A flat margin is negotiated with each reseller, so the agreement names
    // the model and the reseller carries the number. Overlaid here, in the
    // one place that decides what terms apply, so the dashboard and a quote
    // cannot end up reading it differently.
    if (plan && plan.model === 'fixed_margin') {
      return { ...plan, rate: reseller.margin_cents ?? 0 };
    }
    if (plan) return plan;
  }
  return {
    id: null,
    name: 'Wholesale discount',
    model: 'discount',
    description: 'Legacy terms carried over from wholesale_discount_pct',
    rate: reseller.wholesale_discount_pct,
  };
}

/**
 * What an earning model pays on a given book of business.
 *
 *   coop         retail is theirs to set; they are paid retail - buy price,
 *                and the platform is the one who bills (the arithmetic is
 *                markup's; what differs is who the customer's provider is,
 *                and that it is paid from a ledger of money collected --
 *                services/reseller-payouts.js)
 *   markup       retail is theirs to set; they keep retail - wholesale
 *   discount     they pay list minus rate%, so they keep rate% of retail
 *   fixed_margin a flat rate cents per subscribed user
 *   revshare     rate% of what was actually collected, not merely billed
 *   house        nothing: the platform's own direct sales
 *
 * Pure, and separate from the query that gathers the book, because two
 * callers need the same arithmetic over different books: this month's live
 * subscriptions, and a deal that does not exist yet. A quote that priced
 * margin its own way would drift from the dashboard the moment either
 * changed, and the number a reseller decides a deal on would stop matching
 * the number they are actually paid.
 */
export function earningsOn(agreement, { retailCents = 0, wholesaleCents = 0, seats = 0, collectedCents = 0 }) {
  let earnings;
  switch (agreement.model) {
    case 'house':
      earnings = 0;
      break;
    case 'coop':
    case 'markup':
      earnings = retailCents - wholesaleCents;
      break;
    case 'fixed_margin':
      earnings = agreement.rate * seats;
      break;
    case 'revshare':
      earnings = (collectedCents * agreement.rate) / 100;
      break;
    case 'discount':
    default:
      earnings = (retailCents * agreement.rate) / 100;
  }
  // Never negative: a reseller who prices below wholesale eats the
  // difference, but it should not be reported as income.
  return Math.max(0, Math.round(earnings));
}

/**
 * What a reseller bills and what they keep this month.
 *
 * Retail and wholesale both come from the plans their customers' users are
 * on, so this moves with subscriptions rather than with account count.
 */
export function resellerEarnings(resellerId) {
  const reseller = db.prepare('SELECT * FROM resellers WHERE id = ?').get(resellerId);
  if (!reseller) throw new HttpError(404, 'Reseller not found');
  const agreement = resellerAgreement(reseller);

  // Net of each account's negotiated discount, which is what they are actually
  // invoiced -- see generateInvoice, which applies the same percentage.
  //
  // This used to sum list price. A reseller who granted a customer 10% was
  // still credited their full share of the undiscounted figure, so the
  // platform funded a discount it never agreed to and the reseller's dashboard
  // reported income nobody had been charged. The discount now comes out of the
  // margin of whoever granted it, and MRR is a number that appears on a bill.
  //
  // Rounded per account rather than once at the end, because that is how the
  // invoices round -- summing exact fractions here would drift from the sum of
  // the bills by a cent per account.
  //
  // Seats and numbers, because both are on the bill. Each number carries a
  // retail and a wholesale price the way a plan does, so the agreement's
  // arithmetic applies to it unchanged: a markup reseller keeps the
  // difference, a discount reseller keeps their percentage of it. A number
  // the reseller gives away still costs them its wholesale price.
  const book = db
    .prepare(
      `SELECT coalesce(sum(net_cents), 0)       AS retail_cents,
              coalesce(sum(wholesale_cents), 0) AS wholesale_cents,
              coalesce(sum(seats), 0)           AS seats
         FROM (
           SELECT t.id,
                  CAST(ROUND((coalesce(s.retail, 0) + coalesce(n.retail, 0)) *
                             (100 - coalesce(t.discount_pct, 0)) / 100.0) AS INTEGER) AS net_cents,
                  coalesce(s.wholesale, 0) + coalesce(n.wholesale, 0) AS wholesale_cents,
                  coalesce(s.seats, 0)                                AS seats
             FROM tenants t
             LEFT JOIN (SELECT u.tenant_id,
                               sum(p.monthly_price_cents)   AS retail,
                               sum(p.wholesale_price_cents) AS wholesale,
                               count(*)                     AS seats
                          FROM users u JOIN plans p ON p.id = u.plan_id
                         WHERE u.status = 'active'
                         GROUP BY u.tenant_id) s ON s.tenant_id = t.id
             LEFT JOIN (SELECT d.tenant_id,
                               sum(d.monthly_price_cents)   AS retail,
                               sum(d.wholesale_price_cents) AS wholesale
                          FROM dids d
                         WHERE d.status = 'active'
                         GROUP BY d.tenant_id) n ON n.tenant_id = t.id
            WHERE t.reseller_id = ? AND t.status = 'active'
              AND (s.tenant_id IS NOT NULL OR n.tenant_id IS NOT NULL)
         )`,
    )
    .get(resellerId);

  // Money that arrived. Account credit applied to an invoice is recorded as
  // a payment so the invoice reads as settled, but nobody paid anything: a
  // revenue share of it would be a share of money the platform never got.
  // Money paid beyond a bill counts once a bill uses it, not while it waits.
  const collected = db
    .prepare(
      `SELECT coalesce(sum(pay.amount_cents), 0) AS cents
         FROM payments pay
         JOIN tenants t ON t.id = pay.tenant_id
        WHERE t.reseller_id = ? AND pay.status = 'succeeded'
          AND ${receivedSql('pay')}
          AND date(pay.created_at) >= date(?)`,
    )
    .get(resellerId, monthStart()).cents;

  return {
    agreement,
    seats: book.seats,
    mrr_cents: book.retail_cents,
    wholesale_cents: book.wholesale_cents,
    collected_cents: collected,
    earnings_cents: earningsOn(agreement, {
      retailCents: book.retail_cents,
      wholesaleCents: book.wholesale_cents,
      seats: book.seats,
      collectedCents: collected,
    }),
  };
}

/**
 * The SQL test for a payments row that is money received *for an invoice*.
 *
 * Added up over an invoice, or over everything, these rows are the money that
 * arrived and was used on a bill. Credit somebody gave is not (nothing
 * arrived). An overpayment is counted where it was used: the row that moves
 * it off its invoice takes it out, and the row that uses it on another puts
 * it back, so it is never counted twice and never paid a share on while it is
 * only being held for the customer.
 */
export const receivedSql = (alias = 'p') =>
  `(${alias}.credit_id IS NULL OR ${alias}.credit_id IN (SELECT id FROM account_credits WHERE funded_by = 'customer'))`;

/**
 * What is actually still owed on an invoice, and on an account.
 *
 * One definition, because there were two and they disagreed. The dashboard
 * summed `total_cents` over open invoices, which ignores every part payment --
 * an account that had paid all but ten dollars of a bill was reported as owing
 * the whole thing, and the number on the operator's home screen was simply
 * larger than the money owed.
 *
 * A void invoice is owed nothing; a draft has not been issued, so it is not a
 * debt yet either. Both are excluded here rather than at each call site.
 */
export const OWING_STATUSES = ['open', 'overdue'];

export function outstandingOnInvoice(invoiceId) {
  const row = db
    .prepare(
      `SELECT i.total_cents,
              coalesce((SELECT sum(p.amount_cents) FROM payments p
                         WHERE p.invoice_id = i.id AND p.status = 'succeeded'), 0) AS paid
         FROM invoices i WHERE i.id = ?`,
    )
    .get(invoiceId);
  if (!row) return 0;
  return Math.max(0, row.total_cents - row.paid);
}

/** The SQL fragment for "still owed", so every report counts it the same way. */
export const OUTSTANDING_SQL = `
  (i.total_cents - coalesce((SELECT sum(p.amount_cents) FROM payments p
                              WHERE p.invoice_id = i.id AND p.status = 'succeeded'), 0))`;

/** Everything an account still owes across its issued invoices. */
export function outstandingForTenant(tenantId) {
  return (
    db
      .prepare(
        `SELECT coalesce(sum(${OUTSTANDING_SQL}), 0) AS due
           FROM invoices i
          WHERE i.tenant_id = ? AND i.status IN ('open','overdue')`,
      )
      .get(tenantId).due || 0
  );
}

/**
 * Moves issued invoices past their due date to overdue.
 *
 * Nothing did this. `overdue` was a status the schema allowed, the dashboard
 * counted and the seed set by hand -- so on a real deployment no invoice ever
 * became overdue however long it went unpaid, and "who owes me money and for
 * how long" had no answer the portal could give.
 *
 * Only `open` moves. A draft has not been issued so it cannot be late, and a
 * paid or void one is settled.
 */
export function markOverdueInvoices(today = new Date().toISOString().slice(0, 10)) {
  const { changes } = db
    .prepare(
      `UPDATE invoices SET status = 'overdue'
        WHERE status = 'open' AND due_date IS NOT NULL AND due_date < ?`,
    )
    .run(today);
  return changes;
}

/**
 * Creates the invoices for one named period, as drafts, for every account
 * that has anything to bill. A batch for a period somebody chose; what runs
 * on its own, account by account on each one's billing day, is
 * runAutomaticBilling below.
 *
 * Idempotent through generateInvoice, which returns the existing invoice for a
 * (tenant, period) rather than making a second -- so running twice, or running
 * after somebody has already generated by hand, changes nothing.
 *
 * An account with nobody on a plan is skipped, not failed: that is an ordinary
 * state for an account being set up, and one of them must not stop the run.
 */
export function runMonthlyBilling({ period = monthStart(), status = 'draft' } = {}) {
  const tenants = db
    .prepare(`SELECT id, name FROM tenants WHERE status = 'active' ORDER BY id`)
    .all();
  const created = [];
  const skipped = [];
  for (const t of tenants) {
    try {
      const before = db
        .prepare(`SELECT id FROM invoices WHERE tenant_id = ? AND period_start = ? AND status != 'void'`)
        .get(t.id, period);
      const invoice = generateInvoice(t.id, period, { status });
      if (!before) created.push({ tenant_id: t.id, name: t.name, invoice_id: invoice.id });
    } catch (err) {
      skipped.push({ tenant_id: t.id, name: t.name, reason: err.message });
    }
  }
  return { period, created, skipped };
}

/**
 * Bills one account: for a period somebody named, or for the period it is in.
 *
 * The by-hand run and the automatic one both come through here, so they
 * agree about what a period is. With no period named it is the one today
 * falls in for the account's billing day; an account that has never been
 * given a day gets one now, if it has service, and is billed from today.
 *
 * Returns the invoice and whether this call made it -- an invoice that was
 * already there is not a new one, and a run that reports it as generated
 * hides exactly the accident the report is read to catch.
 */
export function billAccount(tenantId, { periodStart, status = 'open', now = new Date(), origin = 'manual' } = {}) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
  if (!tenant) throw new HttpError(404, 'Tenant not found');

  let period;
  if (periodStart) {
    period = { start: periodStart, end: addMonths(periodStart, 1) };
  } else {
    // A cancelled account with no billing day recorded is not given one now:
    // working one out would write to it, for an invoice refused just below.
    if (tenant.status === 'cancelled' && !tenant.service_start) throw cancelledRefusal(tenant);
    const began = tenant.service_start ?? noteServiceStarted(tenantId, now);
    if (!began) {
      throw new HttpError(400, `Nothing to bill at ${tenant.name}: nobody is on a plan and it holds no priced number`);
    }
    const today = localDate(tenant.timezone, now);
    if (today < began) throw new HttpError(400, `${tenant.name} is not in service until ${began}`);
    period = cycleFor(Number(began.slice(8, 10)), today);
  }

  const before = invoiceCovering(tenantId, period.start);
  if (before) return { invoice: before, created: false, period };
  // A cancelled account is given no new invoice at all -- by the automatic run
  // (which bills only active accounts anyway) or by a person choosing it by
  // name. Even a period that began before the cancel would be a full month
  // charged for service that stopped part way, so anything still owed is
  // billed before cancelling, or the account is reactivated to bill it.
  // An invoice it already has for the period is returned above, untouched.
  if (tenant.status === 'cancelled') throw cancelledRefusal(tenant);
  const invoice = generateInvoice(tenantId, period.start, { status, periodEnd: period.end, origin, now });
  return { invoice, created: true, period };
}

/** Why a cancelled account is given no new invoice, in the words a person reads. */
const cancelledRefusal = (tenant) =>
  new HttpError(
    409,
    `${tenant.name} was cancelled${tenant.cancelled_on ? ` from ${tenant.cancelled_on}` : ''}, so no new invoice is made ` +
      `for it. Invoices it already has stay, and can still be paid.`,
  );

/**
 * The automatic run: bills every account whose billing day has come.
 *
 * An account is billed on the day of the month its service began, for the
 * month that starts that day. This looks at each account, works out the
 * period it is in by its own clock, and makes the invoice if nothing bills
 * that period yet. It decides from the data, so it can run every hour: an
 * account is billed by the first run of its day and left alone by the rest,
 * and a server that was down on the day bills when it comes back.
 *
 * Two things it deliberately does not do.
 *
 *   It does not bill an account on the very day service began. The first
 *   bill is made the next morning, for a period that starts on the day --
 *   because an account is set up over an afternoon, one person at a time,
 *   and a bill made an hour in charges for three of the ten people who will
 *   be on it by evening. Every bill after the first is made on the day.
 *
 *   It does not bill a period twice. `billing_auto_through` remembers the
 *   last period it dealt with, so an invoice that somebody deleted stays
 *   deleted instead of reappearing within the hour. Run billing by hand to
 *   put it back.
 *
 * An account with nothing to bill, or one that cannot be billed for some
 * other reason, is reported and skipped, never allowed to stop the run.
 */
export function runAutomaticBilling({ now = new Date(), status = 'open' } = {}) {
  const tenants = db.prepare(`SELECT * FROM tenants WHERE status = 'active' ORDER BY id`).all();
  const created = [];
  const skipped = [];
  const through = db.prepare('UPDATE tenants SET billing_auto_through = ? WHERE id = ?');
  for (const t of tenants) {
    try {
      const began = t.service_start ?? noteServiceStarted(t.id, now);
      if (!began) continue;
      const today = localDate(t.timezone, now);
      if (today <= began) continue;
      const period = cycleFor(Number(began.slice(8, 10)), today);
      if ((t.billing_auto_through ?? '') >= period.start) continue;

      const run = billAccount(t.id, { status, now, origin: 'auto' });
      through.run(period.start, t.id);
      if (run.created) created.push({ tenant_id: t.id, name: t.name, invoice_id: run.invoice.id, number: run.invoice.number, period: run.period });
    } catch (err) {
      skipped.push({ tenant_id: t.id, name: t.name, reason: err.message });
    }
  }
  return { created, skipped };
}

/**
 * Issues a draft: it becomes a bill the account owes, dated today.
 */
export function issueInvoice(invoiceId) {
  const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
  if (!invoice) throw new HttpError(404, 'Invoice not found');
  if (invoice.status !== 'draft') throw new HttpError(409, `${invoice.number} is ${invoice.status}, not a draft`);
  // Issued by a person, whatever made the draft: it is their look at it
  // that makes it a bill, so it waits the day a hand-made invoice waits.
  db.prepare(`UPDATE invoices SET status = 'open', issued_at = date('now'), origin = 'manual' WHERE id = ?`).run(invoiceId);
  // A draft that credit or proration brought to $0.00 is settled as it is
  // issued, as generateInvoice settles one made open. Issued as an open bill
  // it would turn overdue for $0.00, which nothing can pay -- a payment has
  // to be more than nothing -- and which collections would chase.
  if (invoice.total_cents === 0 && settledByCredit(invoiceId)) {
    db.prepare(`UPDATE invoices SET status = 'paid', paid_at = datetime('now') WHERE id = ?`).run(invoiceId);
  }
  // Now that it is owed, money the account paid beyond an earlier bill pays it.
  useCustomerMoney(invoice.tenant_id);
  return db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
}

/**
 * Whether an invoice's lines include account credit or proration: the only
 * way a bill can come to $0.00 because something came off it, rather than
 * because there was nothing on it. A $0.00 invoice of the second kind is
 * left exactly as it always was.
 */
function settledByCredit(invoiceId) {
  return Boolean(
    db
      .prepare(`SELECT 1 FROM invoice_items WHERE invoice_id = ? AND (credit_id IS NOT NULL OR kind = 'prorated') LIMIT 1`)
      .get(invoiceId),
  );
}

/**
 * Deletes an invoice that should not exist -- a run made by accident.
 *
 * Gone, with its lines, and its number and its period free to be billed
 * again. That is right for a mistake and wrong for money: an invoice with a
 * payment recorded against it is evidence of what the payment was for, so
 * it is refused, and voiding is what takes back a bill that was real.
 *
 * Returns the invoice as it was, which is what the audit log keeps.
 */
export function deleteInvoice(invoiceId) {
  const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
  if (!invoice) throw new HttpError(404, 'Invoice not found');
  const payments = db.prepare('SELECT count(*) AS n FROM payments WHERE invoice_id = ?').get(invoiceId).n;
  // Paid with nothing paid is a bill that credit brought to $0.00 as it was
  // made (see generateInvoice): no money is evidence of it, and it is as much
  // a mistake to be taken back as any other run made by accident.
  if ((invoice.status === 'paid' && invoice.total_cents !== 0) || payments) {
    throw new HttpError(
      409,
      `${invoice.number} has ${payments === 1 ? 'a payment' : 'payments'} recorded against it, so it cannot be deleted. Void it instead.`,
    );
  }
  carriedCreditInUse(invoice, 'deleted');
  db.transaction(() => {
    // What a reseller had earned on it (only a bill that credit brought to
    // $0.00 can have earned anything and still be deleted) goes with it: the
    // ledger is brought up to date from invoices, and this one will not be
    // there to be read again.
    db.prepare(
      `INSERT INTO reseller_earnings (reseller_id, tenant_id, invoice_id, tenant_name, invoice_number, kind, amount_cents)
       SELECT reseller_id, tenant_id, invoice_id, max(tenant_name), invoice_number, 'reversal', -sum(amount_cents)
         FROM reseller_earnings WHERE invoice_id = ? GROUP BY reseller_id HAVING sum(amount_cents) != 0`,
    ).run(invoiceId);
    // Charges and seat changes it took wait for the next invoice again, and
    // the usage records behind it are free to be billed; credit it used is
    // given back by its lines going.
    releaseTaken(invoiceId);
    db.prepare('DELETE FROM invoice_surcharges WHERE invoice_id = ?').run(invoiceId);
    db.prepare('DELETE FROM invoice_items WHERE invoice_id = ?').run(invoiceId);
    db.prepare('DELETE FROM invoices WHERE id = ?').run(invoiceId);
  })();
  return invoice;
}

/**
 * Applies a payment and flips the invoice to paid when fully covered.
 *
 * More than is owed is still recorded as it arrived, all of it, because that
 * is the figure on the cheque and at the bank. What the invoice does not need
 * is then moved to the account as credit (keepAsCredit), and used at once on
 * anything else the account owes. It used to stay on the invoice, where
 * nothing counted it again: the customer was billed in full the next month
 * and chased for it.
 *
 * Returns the invoice, with `credited_cents` when some of it was kept.
 */
export function payInvoice(invoiceId, { amountCents, method = 'card', reference = '', creditId = null }) {
  const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
  if (!invoice) throw new HttpError(404, 'Invoice not found');
  if (invoice.status === 'paid') throw new HttpError(409, 'Invoice is already paid');
  if (invoice.status === 'void') throw new HttpError(409, 'Invoice has been voided');

  const paid = db
    .prepare(
      `SELECT coalesce(sum(amount_cents),0) AS n FROM payments
        WHERE invoice_id = ? AND status='succeeded'`,
    )
    .get(invoiceId).n;
  const due = invoice.total_cents - paid;
  const amount = amountCents ?? due;
  if (amount <= 0) throw new HttpError(400, 'Payment amount must be positive');
  const extra = Math.max(0, Math.min(amount, amount - due));
  // Credit is not money that arrived, so there is nothing to keep of it.
  if (extra && (creditId || method === 'credit')) {
    throw new HttpError(422, `That is more than is owed on ${invoice.number}, which is $${(Math.max(0, due) / 100).toFixed(2)}`, {
      amount_cents: 'More than is owed',
    });
  }

  const run = db.transaction(() => {
    db.prepare(
      `INSERT INTO payments (tenant_id, invoice_id, amount_cents, method, reference, credit_id)
       VALUES (?,?,?,?,?,?)`,
    ).run(invoice.tenant_id, invoiceId, amount, method, reference || `ch_${Date.now().toString(36)}`, creditId);

    if (paid + amount >= invoice.total_cents) {
      db.prepare(`UPDATE invoices SET status='paid', paid_at=datetime('now') WHERE id=?`).run(
        invoiceId,
      );
    }
    if (extra) {
      keepAsCredit(invoice, extra, `Overpayment on ${invoice.number}`);
      useCustomerMoney(invoice.tenant_id);
    }
    // `tenants.balance_cents` is deliberately no longer touched.
    //
    // The column is documented "negative => owes money" and this line credited
    // it on every payment while nothing ever debited it for an invoice -- so it
    // counted money received and called it a balance. An account that had been
    // billed a hundred dollars and paid it in full read as a hundred dollars in
    // credit, which is the opposite of square.
    //
    // Nothing read it, so nothing was visibly wrong; it was a wrong number
    // waiting for a screen. What is owed comes from the invoices, which is the
    // record that can be checked: see outstandingForTenant.
  });
  run();
  const after = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
  return extra ? { ...after, credited_cents: extra } : after;
}

/** The surcharge lines an invoice was charged, in the order they print. */
export function invoiceSurcharges(invoiceId) {
  return db.prepare('SELECT * FROM invoice_surcharges WHERE invoice_id = ? ORDER BY id').all(invoiceId);
}
