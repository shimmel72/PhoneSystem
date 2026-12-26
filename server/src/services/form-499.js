import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { csvRow } from '../lib/csv.js';
import { jurisdictionOf } from '../lib/npa-states.js';
import { earningsOn, receivedSql, resellerAgreement } from './billing.js';
import { isWholesale } from './branding.js';
import { resolveBillingState } from './tenant-tax.js';
import { categoryOf } from './tax-exemptions.js';

/**
 * The platform's revenue for a date range, split the way the FCC's Form
 * 499-A asks for it -- interstate, intrastate and international; by kind of
 * service; and end users apart from resellers -- as far as the portal's own
 * records can support each figure. For whoever prepares the filing. It is
 * not a filing, and every screen and file it reaches says so.
 *
 * What it counts. Every invoice issued in the range that was not voided and
 * is not a draft, by the date it was issued, at its service figure: the
 * invoice before tax. Taxes and surcharges collected are not revenue here --
 * they are held for whoever levied them -- and are given beside the figures
 * so the whole can be checked against the invoices: service plus tax is
 * what was invoiced, to the cent.
 *
 * Kinds of service, from the invoice's own lines:
 *
 *   recurring    seats, numbers and storage, prorated seat changes, and the
 *                agreed discount (it is a discount on the monthly service)
 *   usage        calls billed by use, on a plan that bills them
 *   onetime      one-time charges: installation, equipment, late fees
 *   other_usage  AI receptionist and transcription minutes -- not calls, and
 *                most likely not telecommunications at all; never placed
 *   credits      account credit taken off a bill
 *
 * End user or reseller. A customer of the platform, or of a Co-Op or
 * revenue-share reseller, is the platform's end user: the platform is its
 * provider and the whole invoice is the platform's revenue (the reseller's
 * share is a cost, not a deduction). A customer of a wholesale reseller is
 * the reseller's: the platform's revenue from it is what the reseller owes
 * the platform -- the invoice less what the reseller keeps under its
 * agreement, the same arithmetic the tax tool uses -- and that is revenue
 * from a reseller ("carrier's carrier"). What the reseller keeps is its own
 * revenue, shown so the figures add up, and counted in neither.
 *
 * Where. Two ways, chosen by whoever runs it:
 *
 *   records      from the calls themselves. Each call's far end is placed by
 *                its area code and compared with the state the account's
 *                service is in (its billing state, else its 911 address,
 *                else its typed address). Usage revenue is split by the
 *                calls behind it; an account's monthly service and one-time
 *                charges by its own calls in the range, by the minute. What
 *                cannot be placed -- an account with no calls, or no state --
 *                is reported as such, not guessed.
 *   safe_harbor  the FCC's safe harbor for interconnected VoIP: 64.9% of
 *                the revenue is treated as interstate (international
 *                included), the rest as intrastate. Labelled as the safe
 *                harbor wherever it is shown.
 *
 * Money is whole cents, as on the invoices; a figure split between places
 * is split so the parts add up to it exactly.
 */

export const SAFE_HARBOR_INTERSTATE_PCT = 64.9;
const SAFE_HARBOR_PER_MILLE = 649;

export const METHODS = ['records', 'safe_harbor'];

export const SERVICES = [
  { key: 'recurring', label: 'Monthly service (seats, numbers, storage, prorated changes, agreed discounts)' },
  { key: 'usage', label: 'Calls billed by use' },
  { key: 'onetime', label: 'One-time charges (installation, equipment, fees)' },
  { key: 'other_usage', label: 'AI receptionist and transcription minutes (not placed)' },
  { key: 'credits', label: 'Account credit taken off bills' },
];

export const CUSTOMERS = [
  { key: 'end_user', label: 'End users' },
  { key: 'reseller', label: "Wholesale resellers (carrier's carrier)" },
];

const PLACES = ['interstate', 'intrastate', 'international', 'undetermined'];

export const NOT_A_FILING = 'For your accountant; not a filing.';

const asDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v ?? '')) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
const dayAfter = (iso) => new Date(Date.parse(`${iso}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
const zeros = () => ({ interstate: 0, intrastate: 0, international: 0, undetermined: 0 });

/** The range to report when none is named: last calendar year, which is what a 499-A in April covers. */
export function defaultRange(now = new Date()) {
  const y = now.getUTCFullYear() - 1;
  return { from: `${y}-01-01`, to: `${y}-12-31` };
}

/**
 * `cents` split over places in proportion to `weights`, in whole cents that
 * add up to it exactly (the largest remainders take the odd cents). Nothing
 * to weigh by puts the whole of it in `undetermined`.
 */
export function apportion(cents, weights) {
  const out = zeros();
  if (!cents) return out;
  const keys = ['interstate', 'intrastate', 'international'].filter((k) => (weights?.[k] ?? 0) > 0);
  const total = keys.reduce((t, k) => t + weights[k], 0);
  if (!keys.length || total <= 0) {
    out.undetermined = cents;
    return out;
  }
  const sign = cents < 0 ? -1 : 1;
  const whole = Math.abs(cents);
  const exact = keys.map((k) => ({ k, v: (whole * weights[k]) / total }));
  let given = 0;
  for (const e of exact) {
    e.floor = Math.floor(e.v);
    given += e.floor;
  }
  exact.sort((a, b) => b.v - b.floor - (a.v - a.floor) || keys.indexOf(a.k) - keys.indexOf(b.k));
  for (let i = 0; i < whole - given; i++) exact[i % exact.length].floor += 1;
  for (const e of exact) out[e.k] = sign * e.floor;
  return out;
}

/** The safe harbor on one figure: 64.9% interstate, the rest intrastate, exact to the cent. */
export function safeHarbor(cents) {
  const interstate = Math.round((cents * SAFE_HARBOR_PER_MILLE) / 1000);
  return { interstate, intrastate: cents - interstate, international: 0, undetermined: 0 };
}

/** Which kind of service an invoice line is. */
function serviceOf(item) {
  if (item.kind === 'usage') return /^Calls - /.test(item.description) ? 'usage' : 'other_usage';
  if (item.kind === 'onetime') return 'onetime';
  if (item.kind === 'credit') return item.credit_id ? 'credits' : 'recurring';
  return 'recurring';
}

/**
 * `amounts` (by service) cut into the platform's part, totalling `part`, and
 * the rest. In proportion, with the largest line taking what rounding
 * leaves so the parts add up exactly.
 */
function share(amounts, part, whole) {
  const ours = {};
  const keys = Object.keys(amounts).filter((k) => amounts[k]);
  if (!keys.length) return { ours, rest: {} };
  if (!whole) {
    for (const k of keys) ours[k] = amounts[k];
    return { ours, rest: {} };
  }
  const biggest = keys.reduce((a, b) => (Math.abs(amounts[b]) > Math.abs(amounts[a]) ? b : a));
  let given = 0;
  for (const k of keys) {
    if (k === biggest) continue;
    ours[k] = Math.round((amounts[k] * part) / whole);
    given += ours[k];
  }
  ours[biggest] = part - given;
  const rest = Object.fromEntries(keys.map((k) => [k, amounts[k] - ours[k]]));
  return { ours, rest };
}

/** The far end of a call: who was called, or who called in. */
const farEnd = (call) => (call.direction === 'inbound' ? call.src : call.dst);

/**
 * The report.
 *
 * `from` and `to` are calendar days, both included. `method` is 'records'
 * or 'safe_harbor'.
 */
export function form499Report({ from, to, method = 'records' } = {}) {
  if (!asDate(from) || !asDate(to)) throw new HttpError(422, 'Choose the first and last day of the range, as YYYY-MM-DD');
  if (from > to) throw new HttpError(422, 'The first day of the range is after the last');
  if (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`) > 3 * 366 * 86_400_000) {
    throw new HttpError(422, 'Choose a range of three years or less');
  }
  if (!METHODS.includes(method)) throw new HttpError(422, `Choose how to place the revenue: ${METHODS.join(' or ')}`);

  // Where each account's service is, worked out once.
  const tenants = new Map();
  const tenantOf = (id) => {
    if (!tenants.has(id)) {
      const t = db.prepare('SELECT * FROM tenants WHERE id = ?').get(id);
      tenants.set(id, t ? { name: t.name, state: resolveBillingState(db, t).state } : { name: `account ${id}`, state: '' });
    }
    return tenants.get(id);
  };

  // Each account's calls in the range, by where they went, by the second.
  // Calls within the account, and calls nobody answered, place nothing.
  const accountWeights = new Map();
  if (method === 'records') {
    const calls = db
      .prepare(
        `SELECT tenant_id, direction, src, dst, billsec FROM cdrs
          WHERE calldate >= ? AND calldate < ? AND direction != 'internal' AND billsec > 0`,
      )
      .iterate(from, dayAfter(to));
    for (const call of calls) {
      const where = jurisdictionOf(tenantOf(call.tenant_id).state, farEnd(call));
      if (!where) continue;
      if (!accountWeights.has(call.tenant_id)) accountWeights.set(call.tenant_id, zeros());
      accountWeights.get(call.tenant_id)[where] += call.billsec;
    }
  }
  const usageCalls = db.prepare(
    `SELECT u.amount_cents, c.direction, c.src, c.dst FROM invoice_usage u
       JOIN cdrs c ON c.id = CAST(substr(u.ref, 5) AS INTEGER)
      WHERE u.invoice_id = ? AND u.kind = 'calls' AND u.ref LIKE 'cdr:%'`,
  );

  const resellers = new Map();
  const resellerOf = (id) => {
    if (!resellers.has(id)) {
      const r = db.prepare('SELECT * FROM resellers WHERE id = ?').get(id);
      resellers.set(id, r ? { row: r, wholesale: isWholesale(r), agreement: resellerAgreement(r) } : null);
    }
    return resellers.get(id);
  };

  const invoices = db
    .prepare(
      `SELECT i.*,
              coalesce((SELECT sum(p.amount_cents) FROM payments p
                         WHERE p.invoice_id = i.id AND p.status = 'succeeded' AND ${receivedSql()}), 0) AS paid_cents
         FROM invoices i
        WHERE substr(i.issued_at, 1, 10) >= ? AND substr(i.issued_at, 1, 10) <= ?
          AND i.status NOT IN ('void', 'draft')
        ORDER BY i.issued_at, i.id`,
    )
    .all(from, to);
  const itemsOf = db.prepare('SELECT kind, description, amount_cents, wholesale_cents, credit_id FROM invoice_items WHERE invoice_id = ? ORDER BY id');
  const surchargesOf = db.prepare('SELECT code, level, name, amount_cents FROM invoice_surcharges WHERE invoice_id = ?');

  // cells[customer][service] = { interstate, intrastate, international, undetermined }
  const cells = Object.fromEntries(CUSTOMERS.map((c) => [c.key, Object.fromEntries(SERVICES.map((s) => [s.key, zeros()]))]));
  const retained = Object.fromEntries(SERVICES.map((s) => [s.key, 0]));
  const totals = {
    invoices: invoices.length,
    invoiced_total_cents: 0,
    taxes_excluded_cents: 0,
    service_cents: 0,
    end_user_cents: 0,
    reseller_cents: 0,
    retained_by_resellers_cents: 0,
    usf_billed_cents: 0,
    tax_exempt_cents: 0,
    lines_not_matching: 0,
  };
  const unplaced = new Set();
  const noState = new Set();

  for (const inv of invoices) {
    totals.invoiced_total_cents += inv.total_cents;
    totals.taxes_excluded_cents += inv.tax_cents;
    totals.service_cents += inv.subtotal_cents;
    totals.tax_exempt_cents += inv.tax_exempt_cents ?? 0;
    for (const s of surchargesOf.all(inv.id)) if (categoryOf(s) === 'usf') totals.usf_billed_cents += s.amount_cents;

    // The invoice by kind of service, from its lines. They add up to its
    // service figure; one from before that was kept is made to, on its
    // monthly service, and counted.
    const amounts = Object.fromEntries(SERVICES.map((s) => [s.key, 0]));
    let wholesale = 0;
    for (const item of itemsOf.all(inv.id)) {
      amounts[serviceOf(item)] += Math.round(item.amount_cents);
      wholesale += Number(item.wholesale_cents) || 0;
    }
    const lined = Object.values(amounts).reduce((t, v) => t + v, 0);
    if (lined !== inv.subtotal_cents) {
      amounts.recurring += inv.subtotal_cents - lined;
      totals.lines_not_matching += 1;
    }

    // Whose revenue it is.
    const reseller = resellerOf(inv.reseller_id);
    let byCustomer;
    if (reseller?.wholesale) {
      const earned = earningsOn(reseller.agreement, {
        retailCents: inv.subtotal_cents,
        wholesaleCents: Math.round(wholesale),
        seats: inv.seats,
        // Money received: account credit applied as a payment settles the
        // bill but brought nothing in, so a revenue share is not paid on it.
        collectedCents: inv.paid_cents,
      });
      const { ours, rest } = share(amounts, inv.subtotal_cents - earned, inv.subtotal_cents);
      byCustomer = { reseller: ours };
      for (const [k, v] of Object.entries(rest)) retained[k] += v;
      totals.reseller_cents += inv.subtotal_cents - earned;
      totals.retained_by_resellers_cents += earned;
    } else {
      byCustomer = { end_user: amounts };
      totals.end_user_cents += inv.subtotal_cents;
    }

    // Where it was.
    const account = tenantOf(inv.tenant_id);
    if (!account.state) noState.add(inv.tenant_id);
    const own = accountWeights.get(inv.tenant_id) ?? null;
    let usageWeights = null;
    if (method === 'records') {
      for (const u of usageCalls.all(inv.id)) {
        const where = jurisdictionOf(account.state, farEnd(u));
        if (!where) continue;
        usageWeights ??= zeros();
        usageWeights[where] += Number(u.amount_cents) || 0;
      }
    }
    for (const [customer, byService] of Object.entries(byCustomer)) {
      for (const [service, cents] of Object.entries(byService)) {
        if (!cents) continue;
        const cell = cells[customer][service];
        let placed;
        if (method === 'safe_harbor' || service === 'other_usage') placed = { ...zeros(), undetermined: cents };
        else if (service === 'usage') placed = apportion(cents, usageWeights ?? own);
        else placed = apportion(cents, own);
        if (method === 'records' && placed.undetermined && service !== 'other_usage') unplaced.add(inv.tenant_id);
        for (const p of PLACES) cell[p] += placed[p];
      }
    }
  }

  // The safe harbor is applied to each figure as a whole, so a reader can
  // check it with a calculator: 64.9% of this line is that.
  if (method === 'safe_harbor') {
    for (const customer of CUSTOMERS) {
      for (const service of SERVICES) {
        if (service.key === 'other_usage') continue;
        const cell = cells[customer.key][service.key];
        Object.assign(cell, safeHarbor(PLACES.reduce((t, p) => t + cell[p], 0)));
      }
    }
  }

  const row = (customer, service, cell) => ({
    customer: customer.key,
    customer_label: customer.label,
    service: service.key,
    service_label: service.label,
    interstate_cents: cell.interstate,
    intrastate_cents: cell.intrastate,
    international_cents: cell.international,
    undetermined_cents: cell.undetermined,
    total_cents: PLACES.reduce((t, p) => t + cell[p], 0),
  });
  const rows = CUSTOMERS.flatMap((c) => SERVICES.map((s) => row(c, s, cells[c.key][s.key])));
  const sumOf = (list) => {
    const out = zeros();
    for (const r of list) {
      out.interstate += r.interstate_cents;
      out.intrastate += r.intrastate_cents;
      out.international += r.international_cents;
      out.undetermined += r.undetermined_cents;
    }
    return {
      interstate_cents: out.interstate,
      intrastate_cents: out.intrastate,
      international_cents: out.international,
      undetermined_cents: out.undetermined,
      total_cents: out.interstate + out.intrastate + out.international + out.undetermined,
    };
  };

  const notes = [
    NOT_A_FILING + ' These are the portal’s own records laid out the way Form 499-A asks; the person who files decides what goes on it.',
    `Invoices issued from ${from} to ${to}, by the day each was issued. Voided invoices and drafts are left out.`,
    'Revenue is each invoice before tax. Taxes, surcharges and 911 fees collected are not revenue and are left out; they are given below so the figures add up to what was invoiced.',
    method === 'safe_harbor'
      ? `Placed by the FCC’s safe harbor for interconnected VoIP: ${SAFE_HARBOR_INTERSTATE_PCT}% interstate (international included), the rest intrastate, applied to each figure as a whole. A provider using the safe harbor reports no traffic study.`
      : 'Placed from the call records: each call’s far end by its area code, against the state the account’s service is in (its billing state, else its 911 address, else its typed address). Calls billed by use are split by the calls behind them; monthly service and one-time charges by the account’s own calls in the range, by the minute. An area code is not a location -- a mobile number keeps its area code when its owner moves -- so this is what the numbers say.',
    'Revenue that could not be placed -- an account with no calls in the range, or with no state on file -- is shown as such rather than guessed. Use the safe harbor for it, or a traffic study.',
    'A customer of a wholesale reseller is that reseller’s customer: the platform’s revenue from it is what the reseller owes the platform under its agreement (carrier’s carrier). What the reseller keeps is its own revenue, shown so the totals add up, and counted in neither column. Customers of Co-Op and revenue-share resellers are the platform’s own end users.',
    'Whether a wholesale reseller’s revenue may be reported as carrier’s carrier depends on the reseller contributing to the universal service fund itself and having certified so; the portal does not know that, and the filer must check.',
    'AI receptionist and transcription minutes are not calls, and are most likely not telecommunications revenue; they are shown apart and never placed.',
    'One-time charges include equipment and fees, which may not be telecommunications revenue; the portal cannot tell a handset from an installation.',
  ];
  if (totals.usf_billed_cents) {
    notes.push('Federal and state universal service charges billed to customers are given apart: Form 499-A asks for the amounts billed as universal service recovery on a line of their own.');
  }
  if (totals.lines_not_matching) {
    notes.push(`${totals.lines_not_matching} invoice${totals.lines_not_matching === 1 ? '' : 's'} had lines that did not add up to the service figure; the difference is counted as monthly service.`);
  }

  return {
    title: 'Form 499-A revenue worksheet',
    not_a_filing: NOT_A_FILING,
    from,
    to,
    method,
    method_label:
      method === 'safe_harbor'
        ? `Safe harbor: ${SAFE_HARBOR_INTERSTATE_PCT}% interstate (international included), ${(100 - SAFE_HARBOR_INTERSTATE_PCT).toFixed(1)}% intrastate`
        : 'From the call records',
    safe_harbor_pct: SAFE_HARBOR_INTERSTATE_PCT,
    generated_at: new Date().toISOString(),
    rows,
    totals_by_customer: Object.fromEntries(CUSTOMERS.map((c) => [c.key, sumOf(rows.filter((r) => r.customer === c.key))])),
    total: sumOf(rows),
    retained_by_resellers: Object.fromEntries(SERVICES.map((s) => [s.key, retained[s.key]])),
    reconciliation: {
      ...totals,
      platform_revenue_cents: totals.end_user_cents + totals.reseller_cents,
      // The checks the figures are held to: the platform's revenue and what
      // wholesale resellers kept make up the service figure, and that and
      // the tax make up what was invoiced.
      adds_up:
        totals.end_user_cents + totals.reseller_cents + totals.retained_by_resellers_cents === totals.service_cents &&
        totals.service_cents + totals.taxes_excluded_cents === totals.invoiced_total_cents,
    },
    coverage: {
      accounts_not_placed: [...unplaced].map((id) => ({ id, name: tenantOf(id).name, state: tenantOf(id).state })),
      accounts_without_state: [...noState].map((id) => ({ id, name: tenantOf(id).name })),
    },
    notes,
  };
}

// ------------------------------------------------------------------- csv ---

const dollars = (c) => (Math.round(Number(c) || 0) / 100).toFixed(2);

/** The whole report as one CSV: the figures, the totals, how they reconcile, and the notes. */
export function form499Csv(report) {
  const lines = [
    csvRow([`${report.title} -- ${NOT_A_FILING}`]),
    csvRow(['Invoices issued from', report.from, 'to', report.to]),
    csvRow(['Placed by', report.method_label]),
    '',
    csvRow(['Customer', 'Service', 'Interstate (USD)', 'Intrastate (USD)', 'International (USD)', 'Could not be placed (USD)', 'Total (USD)']),
  ];
  const money = (r) => [dollars(r.interstate_cents), dollars(r.intrastate_cents), dollars(r.international_cents), dollars(r.undetermined_cents), dollars(r.total_cents)];
  for (const r of report.rows) lines.push(csvRow([r.customer_label, r.service_label, ...money(r)]));
  for (const c of CUSTOMERS) lines.push(csvRow([c.label, 'Total', ...money(report.totals_by_customer[c.key])]));
  lines.push(csvRow(['Platform revenue', 'Total', ...money(report.total)]));
  lines.push('');
  const rec = report.reconciliation;
  lines.push(csvRow(['How it adds up', 'USD']));
  for (const [label, cents] of [
    ['Invoiced, tax included', rec.invoiced_total_cents],
    ['less taxes, surcharges and 911 fees collected (not revenue)', -rec.taxes_excluded_cents],
    ['Service invoiced', rec.service_cents],
    ['of which kept by wholesale resellers (their revenue, not the platform’s)', -rec.retained_by_resellers_cents],
    ['Platform revenue', rec.platform_revenue_cents],
    ['  from end users', rec.end_user_cents],
    ["  from wholesale resellers (carrier's carrier)", rec.reseller_cents],
    ['Memo: universal service charges billed to customers', rec.usf_billed_cents],
    ['Memo: tax not charged under exemption certificates', rec.tax_exempt_cents],
  ]) {
    lines.push(csvRow([label, dollars(cents)]));
  }
  lines.push(csvRow(['Invoices counted', rec.invoices]));
  lines.push('');
  lines.push(csvRow(['Notes']));
  for (const n of report.notes) lines.push(csvRow([n]));
  return `${lines.join('\r\n')}\r\n`;
}
