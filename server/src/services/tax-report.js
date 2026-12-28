import { db } from '../db/index.js';
import { earningsOn, receivedSql, resellerAgreement } from './billing.js';
import { paidToResellers } from './reseller-programme.js';
import { rateFor } from './tax.js';
import { csvRow } from '../lib/csv.js';

/**
 * Everything monetary that went through the portal in a year, laid out for
 * whoever prepares the platform's taxes.
 *
 * Three streams, kept apart because they are taxed apart:
 *
 *   in      what was invoiced, and what was actually collected. An invoice
 *           carries the service charge and, on top of it, the tax the
 *           customer was charged -- a state percentage and a flat 911 fee
 *           per line. The tax is not the platform's income: it is collected
 *           on the state's behalf and remitted, so it is split out of every
 *           figure rather than folded into "revenue".
 *   out     what the platform paid or owes on that business: the carrier
 *           cost of the calls it carried (and the state tax on that cost),
 *           and what its resellers earned under their agreements.
 *   held    the taxes collected, by state, which is the remittance schedule.
 *
 * Dates. An invoice counts in the year it was issued, a payment in the year
 * it was received, a call on the day it was made -- so the same report can
 * be read on an accrual basis (invoiced) or a cash basis (collected), and
 * both are given. A voided invoice is listed and counted in nothing.
 *
 * Estimates, said so. Invoices made before the tax tool did not keep which
 * state they were taxed in, how much of the tax was 911, how many seats they
 * billed or what the lines were worth at wholesale. For those rows the split
 * is worked back from the account's state and today's rates, and each is
 * marked `estimated` so the reader knows which figures to check against the
 * invoice itself. Everything made since carries the exact split.
 */

const cents = (n) => Math.round(Number(n) || 0);
const quarterOf = (month) => `Q${Math.ceil(Number(month.slice(5, 7)) / 3)}`;

/** The years anything monetary happened in, newest first, this year always. */
export function reportYears() {
  const rows = db
    .prepare(
      `SELECT DISTINCT substr(d, 1, 4) AS y FROM (
         SELECT issued_at AS d FROM invoices
         UNION ALL SELECT created_at FROM payments
         UNION ALL SELECT calldate FROM cdrs
       ) WHERE d IS NOT NULL AND d <> '' ORDER BY y DESC`,
    )
    .all();
  const years = rows.map((r) => Number(r.y)).filter((y) => Number.isInteger(y) && y > 2000);
  const thisYear = new Date().getUTCFullYear();
  if (!years.includes(thisYear)) years.unshift(thisYear);
  return years.sort((a, b) => b - a);
}

/**
 * What was charged for each surcharge in the year, quarter by quarter.
 *
 * From the lines kept beside each invoice (invoice_surcharges), so it is what
 * was charged at the rate of the day, not today's rate applied backwards. One
 * row per quarter and surcharge: the federal universal service fund, each
 * state line, each county, each city -- which is who the money is owed to
 * and what a return for that quarter is filled in from. Voided invoices are
 * left out. `paid_cents` is the part on invoices that have been paid in
 * full, for anybody remitting on a cash basis.
 */
function surchargesIn(year) {
  const quarter = (date) => `${date.slice(0, 4)}-Q${Math.floor((Number(date.slice(5, 7)) - 1) / 3) + 1}`;
  const rows = db
    .prepare(
      `SELECT s.*, i.issued_at, i.status
         FROM invoice_surcharges s
         JOIN invoices i ON i.id = s.invoice_id
        WHERE substr(i.issued_at, 1, 4) = ? AND i.status != 'void'
        ORDER BY i.issued_at, s.id`,
    )
    .all(String(year));
  const order = { federal: 0, state: 1, county: 2, city: 3 };
  const groups = new Map();
  for (const r of rows) {
    const key = `${quarter(r.issued_at)}|${r.code}`;
    if (!groups.has(key)) {
      groups.set(key, {
        quarter: quarter(r.issued_at), code: r.code, level: r.level, state: r.state, jurisdiction: r.jurisdiction,
        name: r.name, kind: r.kind, rates: new Set(), invoices: 0, base_cents: 0, lines: 0, amount_cents: 0, paid_cents: 0,
      });
    }
    const g = groups.get(key);
    g.rates.add(r.kind === 'per_line' ? `$${dollars(r.rate)}/line` : `${r.rate}%${r.applies_to_pct !== 100 ? ` of ${r.applies_to_pct}%` : ''}`);
    g.invoices += 1;
    g.base_cents += r.base_cents;
    g.lines += r.quantity;
    g.amount_cents += r.amount_cents;
    if (r.status === 'paid') g.paid_cents += r.amount_cents;
  }
  return [...groups.values()]
    .map((g) => ({ ...g, rates: [...g.rates].join(', ') }))
    .sort((a, b) => a.quarter.localeCompare(b.quarter) || order[a.level] - order[b.level] || a.state.localeCompare(b.state) || a.jurisdiction.localeCompare(b.jurisdiction) || a.name.localeCompare(b.name));
}

/**
 * Every invoice issued in the year, with its tax split, its wholesale value
 * and what has been paid on it.
 */
function invoicesIn(year) {
  const rows = db
    .prepare(
      `SELECT i.*, t.name AS tenant_name, t.billing_state, r.id AS reseller_id, r.name AS reseller_name,
              coalesce((SELECT sum(p.amount_cents) FROM payments p
                         WHERE p.invoice_id = i.id AND p.status = 'succeeded'), 0) AS paid_cents,
              coalesce((SELECT sum(p.amount_cents) FROM payments p
                         WHERE p.invoice_id = i.id AND p.status = 'succeeded' AND ${receivedSql()}), 0) AS received_cents,
              (SELECT coalesce(sum(ii.wholesale_cents), 0) FROM invoice_items ii
                WHERE ii.invoice_id = i.id) AS wholesale_cents,
              (SELECT coalesce(sum(ii.quantity), 0) FROM invoice_items ii
                WHERE ii.invoice_id = i.id AND ii.kind = 'recurring'
                  AND ii.description NOT LIKE 'Phone number%') AS recurring_seats,
              (SELECT coalesce(-sum(ii.amount_cents), 0) FROM invoice_items ii
                WHERE ii.invoice_id = i.id AND ii.kind = 'credit') AS discount_cents
         FROM invoices i
         JOIN tenants t ON t.id = i.tenant_id
         JOIN resellers r ON r.id = i.reseller_id
        WHERE substr(i.issued_at, 1, 4) = ?
        ORDER BY i.issued_at, i.number`,
    )
    .all(String(year));

  return rows.map((i) => {
    // Exact when the invoice kept its split; worked back otherwise.
    const kept = i.tax_state !== '' || i.e911_cents > 0 || i.seats > 0;
    const state = (i.tax_state || i.billing_state || '').toUpperCase();
    const seats = kept ? i.seats : cents(i.recurring_seats);
    let e911 = i.e911_cents;
    if (!kept) {
      const rate = rateFor(state);
      e911 = rate ? Math.min(i.tax_cents, cents(rate.e911_cents * seats)) : 0;
    }
    const stateTax = Math.max(0, i.tax_cents - e911);
    return {
      id: i.id,
      number: i.number,
      issued_at: i.issued_at,
      period_start: i.period_start,
      period_end: i.period_end,
      due_date: i.due_date,
      paid_at: i.paid_at,
      status: i.status,
      tenant_id: i.tenant_id,
      tenant_name: i.tenant_name,
      reseller_id: i.reseller_id,
      reseller_name: i.reseller_name,
      state,
      seats,
      subtotal_cents: i.subtotal_cents,
      discount_cents: cents(i.discount_cents),
      state_tax_cents: stateTax,
      e911_cents: e911,
      tax_cents: i.tax_cents,
      total_cents: i.total_cents,
      paid_cents: i.paid_cents,
      // Of what was paid, the money that arrived: less account credit
      // somebody gave, which settles the bill but was never received. What
      // the customer overpaid is on the invoice that used it.
      received_cents: i.received_cents,
      outstanding_cents: i.status === 'void' ? 0 : Math.max(0, i.total_cents - i.paid_cents),
      wholesale_cents: kept ? cents(i.wholesale_cents) : null,
      estimated: !kept,
      month: i.issued_at.slice(0, 7),
    };
  });
}

/**
 * Every payment received in the year. Account credit applied to an invoice
 * is recorded as a payment against it, but no money came in, so it is not
 * listed or counted here; the invoice still shows it as paid. A payment of
 * more than its invoice is listed whole, as it arrived.
 */
function paymentsIn(year) {
  return db
    .prepare(
      `SELECT p.id, p.created_at, p.amount_cents, p.method, p.reference, p.status,
              t.id AS tenant_id, t.name AS tenant_name, t.billing_state AS state,
              r.name AS reseller_name, i.number AS invoice_number, i.id AS invoice_id
         FROM payments p
         JOIN tenants t ON t.id = p.tenant_id
         JOIN resellers r ON r.id = t.reseller_id
         LEFT JOIN invoices i ON i.id = p.invoice_id
        WHERE substr(p.created_at, 1, 4) = ? AND p.credit_id IS NULL
          AND p.method != 'to_credit'
        ORDER BY p.created_at, p.id`,
    )
    .all(String(year))
    .map((p) => ({ ...p, state: (p.state || '').toUpperCase(), month: p.created_at.slice(0, 7) }));
}

/** The carrier cost of the calls carried, by month and by account. */
function callsIn(year) {
  const byMonth = db
    .prepare(
      `SELECT substr(calldate, 1, 7) AS month, count(*) AS calls, coalesce(sum(billsec), 0) AS billsec,
              coalesce(sum(cost_cents), 0) AS cost_cents, coalesce(sum(tax_cents), 0) AS tax_cents
         FROM cdrs WHERE substr(calldate, 1, 4) = ? GROUP BY month ORDER BY month`,
    )
    .all(String(year));
  const byTenant = db
    .prepare(
      `SELECT tenant_id, count(*) AS calls, coalesce(sum(billsec), 0) AS billsec,
              coalesce(sum(cost_cents), 0) AS cost_cents, coalesce(sum(tax_cents), 0) AS tax_cents
         FROM cdrs WHERE substr(calldate, 1, 4) = ? GROUP BY tenant_id`,
    )
    .all(String(year));
  return { byMonth, byTenant: new Map(byTenant.map((r) => [r.tenant_id, r])) };
}

/** What a reseller earned on one invoice, under the agreement they are on today. */
function payoutOn(agreement, invoice) {
  if (invoice.status === 'void') return 0;
  return earningsOn(agreement, {
    retailCents: invoice.subtotal_cents,
    wholesaleCents: invoice.wholesale_cents ?? 0,
    seats: invoice.seats,
    collectedCents: invoice.received_cents ?? invoice.paid_cents,
  });
}

const emptyBucket = () => ({
  invoices: 0,
  subtotal_cents: 0,
  discount_cents: 0,
  state_tax_cents: 0,
  e911_cents: 0,
  tax_cents: 0,
  total_cents: 0,
  voided: 0,
  voided_cents: 0,
  payments: 0,
  collected_cents: 0,
  outstanding_cents: 0,
  calls: 0,
  billsec: 0,
  carrier_cost_cents: 0,
  carrier_tax_cents: 0,
  reseller_payout_cents: 0,
  wholesale_cents: 0,
  costs_cents: 0,
  net_cents: 0,
  estimated: 0,
});

function addInvoice(bucket, inv, payout) {
  if (inv.status === 'void') {
    bucket.voided += 1;
    bucket.voided_cents += inv.total_cents;
    return;
  }
  bucket.invoices += 1;
  bucket.subtotal_cents += inv.subtotal_cents;
  bucket.discount_cents += inv.discount_cents;
  bucket.state_tax_cents += inv.state_tax_cents;
  bucket.e911_cents += inv.e911_cents;
  bucket.tax_cents += inv.tax_cents;
  bucket.total_cents += inv.total_cents;
  bucket.outstanding_cents += inv.outstanding_cents;
  bucket.reseller_payout_cents += payout;
  bucket.wholesale_cents += inv.wholesale_cents ?? 0;
  if (inv.estimated) bucket.estimated += 1;
}

function addPayment(bucket, p) {
  if (p.status !== 'succeeded') return;
  bucket.payments += 1;
  bucket.collected_cents += p.amount_cents;
}

// Call costs are fractions of a cent per call and are added up unrounded, so
// a year is the sum of its calls rather than the sum of twelve rounded
// months -- rounding each month first put the year a cent out.
function addCalls(bucket, c) {
  bucket.calls += c.calls;
  bucket.billsec += c.billsec;
  bucket.carrier_cost_cents += Number(c.cost_cents) || 0;
  bucket.carrier_tax_cents += Number(c.tax_cents) || 0;
}

/** Costs and the net, once the streams are in. Service revenue is what was invoiced less the tax held. */
function settle(bucket) {
  bucket.carrier_cost_cents = cents(bucket.carrier_cost_cents);
  bucket.carrier_tax_cents = cents(bucket.carrier_tax_cents);
  bucket.costs_cents = bucket.carrier_cost_cents + bucket.carrier_tax_cents + bucket.reseller_payout_cents;
  bucket.net_cents = bucket.subtotal_cents - bucket.costs_cents;
  return bucket;
}

/**
 * The report for one tax year.
 */
export function taxReport(year) {
  const y = Number(year);
  if (!Number.isInteger(y) || y < 2000 || y > 2100) throw new Error(`Not a year: ${year}`);

  const invoices = invoicesIn(y);
  const payments = paymentsIn(y);
  const calls = callsIn(y);

  // Reseller agreements, once each. The agreement is the one they are on
  // today, applied to every invoice in the year; an agreement that changed
  // mid-year is noted rather than reconstructed, because the old terms are
  // not kept.
  const agreements = new Map();
  const agreementFor = (resellerId) => {
    if (!agreements.has(resellerId)) {
      const reseller = db.prepare('SELECT * FROM resellers WHERE id = ?').get(resellerId);
      agreements.set(resellerId, reseller ? resellerAgreement(reseller) : null);
    }
    return agreements.get(resellerId);
  };
  for (const inv of invoices) {
    const agreement = agreementFor(inv.reseller_id);
    inv.reseller_payout_cents = agreement ? payoutOn(agreement, inv) : 0;
  }

  const months = new Map();
  const monthBucket = (m) => {
    if (!months.has(m)) months.set(m, { month: m, ...emptyBucket() });
    return months.get(m);
  };
  for (let m = 1; m <= 12; m++) monthBucket(`${y}-${String(m).padStart(2, '0')}`);

  const summary = emptyBucket();
  const states = new Map();
  const resellers = new Map();
  const customers = new Map();

  const stateBucket = (code) => {
    const key = code || '';
    if (!states.has(key)) {
      const rate = key ? rateFor(key) : null;
      states.set(key, {
        state: key,
        name: rate?.name ?? (key ? key : 'No billing state on the account'),
        tax_pct_now: rate?.tax_pct ?? null,
        e911_cents_now: rate?.e911_cents ?? null,
        verified: !!rate?.verified_at,
        seats: 0,
        ...emptyBucket(),
      });
    }
    return states.get(key);
  };
  const resellerBucket = (inv) => {
    if (!resellers.has(inv.reseller_id)) {
      const agreement = agreementFor(inv.reseller_id);
      resellers.set(inv.reseller_id, {
        id: inv.reseller_id,
        name: inv.reseller_name,
        agreement: agreement?.name ?? '',
        model: agreement?.model ?? '',
        rate: agreement?.rate ?? null,
        ...emptyBucket(),
      });
    }
    return resellers.get(inv.reseller_id);
  };
  const customerBucket = (row) => {
    if (!customers.has(row.tenant_id)) {
      customers.set(row.tenant_id, {
        id: row.tenant_id,
        name: row.tenant_name,
        reseller: row.reseller_name,
        state: row.state,
        ...emptyBucket(),
      });
    }
    return customers.get(row.tenant_id);
  };

  for (const inv of invoices) {
    const payout = inv.reseller_payout_cents;
    addInvoice(summary, inv, payout);
    addInvoice(monthBucket(inv.month), inv, payout);
    const st = stateBucket(inv.state);
    addInvoice(st, inv, payout);
    if (inv.status !== 'void') st.seats += inv.seats;
    addInvoice(resellerBucket(inv), inv, payout);
    addInvoice(customerBucket(inv), inv, payout);
  }
  for (const p of payments) {
    addPayment(summary, p);
    addPayment(monthBucket(p.month), p);
    addPayment(stateBucket(p.state), p);
    addPayment(customerBucket(p), p);
    // Attributed to the reseller through the account it came from.
    const resellerRow = [...resellers.values()].find((r) => r.name === p.reseller_name);
    if (resellerRow) addPayment(resellerRow, p);
  }
  for (const c of calls.byMonth) {
    addCalls(summary, c);
    addCalls(monthBucket(c.month), c);
  }
  for (const [tenantId, c] of calls.byTenant) {
    if (!customers.has(tenantId)) {
      const t = db
        .prepare(
          `SELECT t.id AS tenant_id, t.name AS tenant_name, t.billing_state AS state, r.name AS reseller_name
             FROM tenants t JOIN resellers r ON r.id = t.reseller_id WHERE t.id = ?`,
        )
        .get(tenantId);
      if (!t) continue;
      customerBucket({ ...t, state: (t.state || '').toUpperCase() });
    }
    addCalls(customers.get(tenantId), c);
  }

  settle(summary);
  // Quarters are added up from the months before the months are rounded, so
  // a quarter is the sum of its calls too, and the four add up to the year.
  const monthRaw = [...months.values()];
  const quarters = ['Q1', 'Q2', 'Q3', 'Q4'].map((q) => {
    const bucket = { quarter: q, ...emptyBucket() };
    for (const m of monthRaw) {
      if (quarterOf(m.month) !== q) continue;
      for (const key of Object.keys(emptyBucket())) bucket[key] += m[key];
    }
    return settle(bucket);
  });
  const monthRows = monthRaw.map(settle);

  const notes = [
    'An invoice counts in the year it was issued; a payment in the year it was received; a call on the day it was made.',
    'Tax collected -- the state percentage or, in a state billed line by line, its surcharges, and the per-line 911 fee -- is money held for whoever it is owed to, not income. Service revenue is what was invoiced with that tax taken out.',
    'In a state billed line by line the "tax and surcharges" figure holds lines owed to different bodies: the federal universal service fund, the state, a county, a city. surcharges.csv splits it by line and quarter, at the rate each invoice was charged.',
    'Reseller payouts are what each reseller earned under the agreement they are on today, applied to every invoice in the year. Terms that changed during the year are not reconstructed.',
    'Carrier cost is the wholesale rate deck applied to every call carried, plus the state tax on that cost. What the carrier actually charged for number rental is not recorded in the portal and is not here.',
    'A voided invoice is listed and counted in nothing.',
  ];
  // Collected is everything that arrived; the invoices show what each used.
  // Where they differ, this is the difference.
  const held = db
    .prepare(
      `SELECT coalesce(-sum(CASE WHEN p.method = 'to_credit' THEN p.amount_cents END), 0) AS kept_cents,
              coalesce(sum(CASE WHEN c.funded_by = 'customer' THEN p.amount_cents END), 0) AS used_cents
         FROM payments p LEFT JOIN account_credits c ON c.id = p.credit_id
        WHERE substr(p.created_at, 1, 4) = ? AND p.status = 'succeeded'`,
    )
    .get(String(y));
  if (held.kept_cents || held.used_cents) {
    notes.push(
      `Customers paid $${dollars(held.kept_cents)} during the year that the invoice it was recorded on did not need, and $${dollars(held.used_cents)} of what they had paid that way was used on other invoices. ` +
        'It is in "collected" once, when it arrived, and counts towards a reseller\'s payout on the invoice that used it.',
    );
  }
  const returned = db
    .prepare(`SELECT coalesce(sum(amount_cents), 0) AS n FROM credit_returns WHERE kind = 'returned' AND substr(returned_on, 1, 4) = ?`)
    .get(String(y)).n;
  if (returned) {
    notes.push(
      `$${dollars(returned)} that customers had paid beyond their bills was recorded as returned to them during the year. ` +
        'It is not taken out of "collected", which is what arrived.',
    );
  }
  // A payment that was a mistake, taken back in another year. Each line stays
  // in the year it was written in, so that a year already filed does not
  // change by itself; both years say what is in the other.
  const undone = db
    .prepare(
      `SELECT substr(p.created_at, 1, 4) AS arrived, substr(u.created_at, 1, 4) AS undone, sum(p.amount_cents) AS n
         FROM payments u JOIN payments p ON p.id = u.undoes_payment_id
        WHERE arrived != undone AND ? IN (arrived, undone) GROUP BY arrived, undone ORDER BY arrived, undone`,
    )
    .all(String(y));
  for (const u of undone) {
    notes.push(
      Number(u.arrived) === y
        ? `$${dollars(u.n)} in "collected" was recorded by mistake and undone in ${u.undone}. It never arrived. It is still counted in ${y}, and is taken off ${u.undone} instead: take it off ${y} yourself if this year is not filed yet.`
        : `$${dollars(u.n)} has been taken off "collected" for payments recorded by mistake in ${u.arrived} and undone in ${y}. It belongs to ${u.arrived}: add it back here if you take it off there.`,
    );
  }
  if (summary.estimated) {
    notes.push(
      `${summary.estimated} invoice${summary.estimated === 1 ? ' was' : 's were'} issued before the tax split was kept on the invoice. ` +
        'For those, the 911 fee and the state tax are worked back from the account\'s state and today\'s rates, the wholesale value is unknown, and each is marked estimated.',
    );
  }

  return {
    year: y,
    generated_at: new Date().toISOString(),
    years: reportYears(),
    notes,
    customer_credit: held,
    summary,
    months: monthRows,
    quarters,
    by_state: [...states.values()].map(settle).sort((a, b) => b.total_cents - a.total_cents),
    // The itemised surcharges, by who they are owed to: the remittance
    // schedule for the states billed line by line.
    by_surcharge: surchargesIn(y),
    by_reseller: [...resellers.values()].map(settle).sort((a, b) => b.total_cents - a.total_cents),
    // What left the bank, where by_reseller is what was earned: the figure a
    // reseller's own tax form reports.
    paid_to_resellers: paidToResellers(y),
    by_customer: [...customers.values()].map(settle).sort((a, b) => b.total_cents - a.total_cents),
    invoices,
    payments,
    calls_by_month: calls.byMonth.map((r) => ({ ...r, cost_cents: cents(r.cost_cents), tax_cents: cents(r.tax_cents) })),
  };
}

// ------------------------------------------------------------------- csv ---

const dollars = (c) => (cents(c) / 100).toFixed(2);

function csv(rows, columns) {
  // Every cell goes through csvCell: a name that is a formula is written as
  // text, and a negative amount stays a number. See lib/csv.js.
  const head = csvRow(columns.map((c) => c.header));
  const body = rows.map((r) => csvRow(columns.map((c) => c.value(r))));
  return [head, ...body].join('\n') + '\n';
}

const bucketColumns = (first) => [
  first,
  { header: 'Invoices', value: (r) => r.invoices },
  { header: 'Service revenue (USD)', value: (r) => dollars(r.subtotal_cents) },
  { header: 'Discounts given (USD)', value: (r) => dollars(r.discount_cents) },
  { header: 'Tax and surcharges collected (USD)', value: (r) => dollars(r.state_tax_cents) },
  { header: '911 fees collected (USD)', value: (r) => dollars(r.e911_cents) },
  { header: 'Tax collected total (USD)', value: (r) => dollars(r.tax_cents) },
  { header: 'Invoiced total (USD)', value: (r) => dollars(r.total_cents) },
  { header: 'Payments', value: (r) => r.payments },
  { header: 'Collected (USD)', value: (r) => dollars(r.collected_cents) },
  { header: 'Outstanding (USD)', value: (r) => dollars(r.outstanding_cents) },
  { header: 'Voided invoices', value: (r) => r.voided },
  { header: 'Voided (USD)', value: (r) => dollars(r.voided_cents) },
  { header: 'Calls carried', value: (r) => r.calls },
  { header: 'Carrier cost (USD)', value: (r) => dollars(r.carrier_cost_cents) },
  { header: 'Tax on carrier cost (USD)', value: (r) => dollars(r.carrier_tax_cents) },
  { header: 'Reseller payouts (USD)', value: (r) => dollars(r.reseller_payout_cents) },
  { header: 'Costs total (USD)', value: (r) => dollars(r.costs_cents) },
  { header: 'Net (USD)', value: (r) => dollars(r.net_cents) },
  { header: 'Estimated invoices', value: (r) => r.estimated },
];

export const CSV_SECTIONS = ['summary', 'months', 'quarters', 'states', 'surcharges', 'resellers', 'paid-resellers', 'customers', 'invoices', 'payments', 'calls'];

/** One section of the report as CSV. */
export function taxReportCsv(report, section) {
  switch (section) {
    case 'summary':
      return csv([{ ...report.summary, label: `Tax year ${report.year}` }], bucketColumns({ header: 'Period', value: (r) => r.label }));
    case 'months':
      return csv(report.months, bucketColumns({ header: 'Month', value: (r) => r.month }));
    case 'quarters':
      return csv(report.quarters, bucketColumns({ header: 'Quarter', value: (r) => r.quarter }));
    case 'states':
      return csv(report.by_state, [
        { header: 'State', value: (r) => r.state },
        { header: 'State name', value: (r) => r.name },
        { header: 'Seats billed', value: (r) => r.seats },
        { header: 'Rate now (%)', value: (r) => r.tax_pct_now ?? '' },
        { header: '911 fee now (USD per line)', value: (r) => (r.e911_cents_now == null ? '' : dollars(r.e911_cents_now)) },
        { header: 'Rate verified', value: (r) => (r.verified ? 'yes' : 'no') },
        ...bucketColumns({ header: 'Period', value: () => `Tax year ${report.year}` }).slice(1),
      ]);
    case 'surcharges':
      return csv(report.by_surcharge, [
        { header: 'Quarter', value: (r) => r.quarter },
        { header: 'Owed to', value: (r) => ({ federal: 'Federal', state: 'State', county: 'County', city: 'City' })[r.level] },
        { header: 'State', value: (r) => (r.state === 'US' ? '' : r.state) },
        { header: 'County or city', value: (r) => r.jurisdiction },
        { header: 'Surcharge', value: (r) => r.name },
        { header: 'Rate charged', value: (r) => r.rates },
        { header: 'Invoices', value: (r) => r.invoices },
        { header: 'Charged on (USD)', value: (r) => (r.kind === 'per_line' ? '' : dollars(r.base_cents)) },
        { header: 'Lines', value: (r) => (r.kind === 'per_line' ? r.lines : '') },
        { header: 'Charged (USD)', value: (r) => dollars(r.amount_cents) },
        { header: 'On paid invoices (USD)', value: (r) => dollars(r.paid_cents) },
      ]);
    case 'resellers':
      return csv(report.by_reseller, [
        { header: 'Reseller', value: (r) => r.name },
        { header: 'Agreement', value: (r) => r.agreement },
        { header: 'Model', value: (r) => r.model },
        { header: 'Rate', value: (r) => r.rate ?? '' },
        { header: 'Wholesale value (USD)', value: (r) => dollars(r.wholesale_cents) },
        ...bucketColumns({ header: 'Period', value: () => `Tax year ${report.year}` }).slice(1),
      ]);
    case 'paid-resellers':
      return csv(report.paid_to_resellers, [
        { header: 'Reseller', value: (r) => r.name },
        { header: 'Name on the tax form', value: (r) => r.tax_form?.legal_name ?? '' },
        { header: 'Tax form', value: (r) => ({ w9: 'W-9', w8: 'W-8' })[r.tax_form?.kind] ?? 'none on file' },
        { header: 'Tax number, last four', value: (r) => r.tax_form?.last4 ?? '' },
        { header: 'Statements paid', value: (r) => r.statements },
        { header: `Paid in ${report.year} (USD)`, value: (r) => dollars(r.paid_cents) },
      ]);
    case 'customers':
      return csv(report.by_customer, [
        { header: 'Account', value: (r) => r.name },
        { header: 'Reseller', value: (r) => r.reseller },
        { header: 'State', value: (r) => r.state },
        ...bucketColumns({ header: 'Period', value: () => `Tax year ${report.year}` }).slice(1),
      ]);
    case 'invoices':
      return csv(report.invoices, [
        { header: 'Invoice', value: (r) => r.number },
        { header: 'Issued', value: (r) => r.issued_at },
        { header: 'Period start', value: (r) => r.period_start },
        { header: 'Period end', value: (r) => r.period_end },
        { header: 'Due', value: (r) => r.due_date },
        { header: 'Status', value: (r) => r.status },
        { header: 'Paid at', value: (r) => r.paid_at ?? '' },
        { header: 'Account', value: (r) => r.tenant_name },
        { header: 'Reseller', value: (r) => r.reseller_name },
        { header: 'State', value: (r) => r.state },
        { header: 'Seats', value: (r) => r.seats },
        { header: 'Service (USD)', value: (r) => dollars(r.subtotal_cents) },
        { header: 'Discount (USD)', value: (r) => dollars(r.discount_cents) },
        { header: 'Tax and surcharges (USD)', value: (r) => dollars(r.state_tax_cents) },
        { header: '911 fees (USD)', value: (r) => dollars(r.e911_cents) },
        { header: 'Tax total (USD)', value: (r) => dollars(r.tax_cents) },
        { header: 'Total (USD)', value: (r) => dollars(r.total_cents) },
        { header: 'Paid (USD)', value: (r) => dollars(r.paid_cents) },
        { header: 'Outstanding (USD)', value: (r) => dollars(r.outstanding_cents) },
        { header: 'Wholesale value (USD)', value: (r) => (r.wholesale_cents == null ? '' : dollars(r.wholesale_cents)) },
        { header: 'Reseller payout (USD)', value: (r) => dollars(r.reseller_payout_cents) },
        { header: 'Estimated', value: (r) => (r.estimated ? 'yes' : 'no') },
      ]);
    case 'payments':
      return csv(report.payments, [
        { header: 'Received', value: (r) => r.created_at },
        { header: 'Amount (USD)', value: (r) => dollars(r.amount_cents) },
        { header: 'Method', value: (r) => r.method },
        { header: 'Reference', value: (r) => r.reference },
        { header: 'Status', value: (r) => r.status },
        { header: 'Account', value: (r) => r.tenant_name },
        { header: 'Reseller', value: (r) => r.reseller_name },
        { header: 'State', value: (r) => r.state },
        { header: 'Invoice', value: (r) => r.invoice_number ?? '' },
      ]);
    case 'calls':
      return csv(report.calls_by_month, [
        { header: 'Month', value: (r) => r.month },
        { header: 'Calls', value: (r) => r.calls },
        { header: 'Minutes', value: (r) => (r.billsec / 60).toFixed(1) },
        { header: 'Carrier cost (USD)', value: (r) => dollars(r.cost_cents) },
        { header: 'Tax on carrier cost (USD)', value: (r) => dollars(r.tax_cents) },
      ]);
    default:
      throw new Error(`No such section: ${section}`);
  }
}

/** Every section, as files for one archive. */
export function taxReportFiles(report) {
  return CSV_SECTIONS.map((section) => ({
    name: `tax-${report.year}/${section}.csv`,
    body: taxReportCsv(report, section),
  })).concat([
    {
      name: `tax-${report.year}/README.txt`,
      body:
        `Tax year ${report.year}, generated ${report.generated_at}\n\n` +
        report.notes.map((n) => `- ${n}`).join('\n') +
        '\n\nAmounts are in US dollars. One file per section; summary.csv is the whole year on one line.\n',
    },
  ]);
}
