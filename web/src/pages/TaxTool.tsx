import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, download } from '../lib/api';
import { useToast } from '../components/ui';
import { money, number } from '../lib/format';
import { StatTile } from '../components/charts';
import { Form499 } from '../components/form-499';
import {
  Badge, Button, Card, CardHeader, Column, DataTable, ErrorNote, LoadingBlock, PageHeader, Select,
} from '../components/ui';

/**
 * The tax tool: every dollar in and out of the portal in a year, split the
 * way a return wants it.
 *
 * Opened in its own tab from Invoices, and the platform operator's alone. It
 * puts every reseller's earnings and every customer's bill side by side,
 * which is exactly the view no reseller may have of another.
 *
 * Three streams, kept apart on the page because they are taxed apart: what
 * came in (invoiced, and collected), what was held for the states (the tax
 * on those invoices, by state), and what went out (the carrier, the
 * resellers). Every figure is on screen and every table downloads as CSV,
 * with the whole year as one archive at the top.
 */

type Bucket = {
  invoices: number;
  subtotal_cents: number;
  discount_cents: number;
  state_tax_cents: number;
  e911_cents: number;
  tax_cents: number;
  total_cents: number;
  voided: number;
  voided_cents: number;
  payments: number;
  collected_cents: number;
  outstanding_cents: number;
  calls: number;
  billsec: number;
  carrier_cost_cents: number;
  carrier_tax_cents: number;
  reseller_payout_cents: number;
  wholesale_cents: number;
  costs_cents: number;
  net_cents: number;
  estimated: number;
};
type MonthRow = Bucket & { month: string };
type QuarterRow = Bucket & { quarter: string };
type StateRow = Bucket & {
  state: string;
  name: string;
  seats: number;
  tax_pct_now: number | null;
  e911_cents_now: number | null;
  verified: boolean;
};
type PaidRow = { id: number; name: string; statements: number; paid_cents: number; tax_form: { kind: 'w9' | 'w8'; legal_name: string; last4: string } | null };
type ResellerRow = Bucket & { id: number; name: string; agreement: string; model: string; rate: number | null };
type CustomerRow = Bucket & { id: number; name: string; reseller: string; state: string };
type InvoiceRow = {
  id: number;
  number: string;
  issued_at: string;
  status: string;
  tenant_name: string;
  reseller_name: string;
  state: string;
  seats: number;
  subtotal_cents: number;
  discount_cents: number;
  state_tax_cents: number;
  e911_cents: number;
  tax_cents: number;
  total_cents: number;
  paid_cents: number;
  outstanding_cents: number;
  wholesale_cents: number | null;
  reseller_payout_cents: number;
  estimated: boolean;
};
type PaymentRow = {
  id: number;
  created_at: string;
  amount_cents: number;
  method: string;
  reference: string;
  status: string;
  tenant_name: string;
  reseller_name: string;
  state: string;
  invoice_number: string | null;
};
type SurchargeRow = {
  quarter: string;
  code: string;
  level: 'federal' | 'state' | 'county' | 'city';
  state: string;
  jurisdiction: string;
  name: string;
  kind: 'percent' | 'per_line';
  rates: string;
  invoices: number;
  base_cents: number;
  lines: number;
  amount_cents: number;
  paid_cents: number;
};
type CallRow = { month: string; calls: number; billsec: number; cost_cents: number; tax_cents: number };
type Report = {
  year: number;
  generated_at: string;
  years: number[];
  notes: string[];
  summary: Bucket;
  months: MonthRow[];
  quarters: QuarterRow[];
  by_state: StateRow[];
  by_surcharge: SurchargeRow[];
  by_reseller: ResellerRow[];
  paid_to_resellers: PaidRow[];
  by_customer: CustomerRow[];
  invoices: InvoiceRow[];
  payments: PaymentRow[];
  calls_by_month: CallRow[];
};

const SECTIONS: { id: string; label: string }[] = [
  { id: 'summary', label: 'Year summary' },
  { id: 'months', label: 'By month' },
  { id: 'quarters', label: 'By quarter' },
  { id: 'states', label: 'By state' },
  { id: 'surcharges', label: 'By surcharge' },
  { id: 'resellers', label: 'Resellers' },
  { id: 'paid-resellers', label: 'Paid to resellers' },
  { id: 'customers', label: 'Customers' },
  { id: 'invoices', label: 'Invoices' },
  { id: 'payments', label: 'Payments' },
  { id: 'calls', label: 'Calls' },
];

const monthName = (m: string) =>
  new Date(`${m}-01T00:00:00`).toLocaleDateString('en-US', { month: 'long' });
const minutes = (sec: number) => `${(sec / 60).toFixed(1)} min`;

const amount = (c: number) => <span className="tnum">{money(c)}</span>;
const strong = (c: number) => <span className="tnum font-medium text-slate-900 dark:text-neutral-100">{money(c)}</span>;

/** The columns every period table shares, so month, quarter and state read alike. */
function periodColumns<T extends Bucket>(first: Column<T>): Column<T>[] {
  return [
    first,
    { key: 'inv', header: 'Invoices', align: 'right', render: (r) => number(r.invoices) },
    { key: 'service', header: 'Service revenue', align: 'right', render: (r) => strong(r.subtotal_cents) },
    { key: 'stax', header: 'Tax and surcharges', align: 'right', render: (r) => amount(r.state_tax_cents) },
    { key: 'e911', header: '911 fees', align: 'right', render: (r) => amount(r.e911_cents) },
    { key: 'total', header: 'Invoiced', align: 'right', render: (r) => amount(r.total_cents) },
    { key: 'coll', header: 'Collected', align: 'right', render: (r) => amount(r.collected_cents) },
    { key: 'costs', header: 'Costs', align: 'right', render: (r) => amount(r.costs_cents) },
    {
      key: 'net', header: 'Net', align: 'right',
      render: (r) => (
        <span className={r.net_cents < 0 ? 'tnum font-medium text-red-600 dark:text-red-400' : 'tnum font-medium'}>
          {money(r.net_cents)}
        </span>
      ),
    },
  ];
}

export function TaxTool() {
  const [year, setYear] = useState<number>(new Date().getFullYear());
  const toast = useToast();
  const { data, isLoading, error } = useQuery({
    queryKey: ['tax-report', year],
    queryFn: () => api<Report>(`/platform/tax-report?year=${year}`),
  });

  const save = async (section: string) => {
    try {
      await download(`/platform/tax-report.csv?year=${year}&section=${section}`, `tax-${year}-${section}.csv`);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'The download failed', 'critical');
    }
  };
  const saveAll = async () => {
    try {
      await download(`/platform/tax-report.tar?year=${year}`, `tax-${year}.tar`);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'The download failed', 'critical');
    }
  };

  return (
    <>
      <PageHeader
        title="Tax Tool"
        subtitle="Every dollar in and out of the portal, split for federal and state returns"
        actions={
          <>
            <Select value={year} onChange={(e) => setYear(Number(e.target.value))} className="w-32" aria-label="Tax year">
              {(data?.years ?? [year]).map((y) => (
                <option key={y} value={y}>
                  {y}
                </option>
              ))}
            </Select>
            <Button onClick={() => window.print()}>Print</Button>
            <Button variant="primary" onClick={saveAll} disabled={!data}>
              Download everything
            </Button>
          </>
        }
      />

      {error && <ErrorNote error={error} />}
      {isLoading || !data ? (
        <LoadingBlock label={`Adding up ${year}`} />
      ) : (
        <div className="space-y-6 print:space-y-4">
          <Summary report={data} />
          <Federal report={data} onSave={save} />
          <States report={data} onSave={save} />
          <Surcharges report={data} onSave={save} />
          <Periods report={data} onSave={save} />
          <Resellers report={data} onSave={save} />
          <PaidToResellers report={data} onSave={save} />
          <Customers report={data} onSave={save} />
          <Invoices report={data} onSave={save} />
          <Payments report={data} onSave={save} />
          <Calls report={data} onSave={save} />
          <Notes report={data} />
        </div>
      )}

      {/* Its own range of dates, starting on the year chosen above: Form
          499-A is filed for a calendar year, but an accountant checking a
          quarter should not have to download the year to do it. */}
      <div className="mt-6">
        <Form499 key={year} year={year} />
      </div>
    </>
  );
}

function SaveButton({ section, onSave }: { section: string; onSave: (s: string) => void }) {
  return (
    <Button size="sm" onClick={() => onSave(section)} className="print:hidden">
      Download CSV
    </Button>
  );
}

function Summary({ report }: { report: Report }) {
  const s = report.summary;
  return (
    <div className="grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
      <StatTile
        label="Invoiced"
        value={money(s.total_cents)}
        sub={`${number(s.invoices)} invoice${s.invoices === 1 ? '' : 's'} · ${money(s.subtotal_cents)} service + ${money(s.tax_cents)} tax`}
      />
      <StatTile
        label="Collected"
        value={money(s.collected_cents)}
        sub={`${number(s.payments)} payment${s.payments === 1 ? '' : 's'} · ${money(s.outstanding_cents)} still outstanding`}
        tone={s.outstanding_cents > 0 ? 'warning' : 'good'}
      />
      <StatTile
        label="Held for the states"
        value={money(s.tax_cents)}
        sub={`${money(s.state_tax_cents)} tax and surcharges · ${money(s.e911_cents)} 911 fees`}
      />
      <StatTile
        label="Net"
        value={money(s.net_cents)}
        sub={`after ${money(s.costs_cents)} of costs`}
        tone={s.net_cents < 0 ? 'critical' : 'good'}
      />
    </div>
  );
}

/**
 * The income statement, the way a federal return reads it: what came in,
 * less what was never the platform's to keep, less what it cost.
 */
function Federal({ report, onSave }: { report: Report; onSave: (s: string) => void }) {
  const s = report.summary;
  const rows: { label: string; cents: number; strong?: boolean; indent?: boolean; note?: string }[] = [
    { label: 'Gross receipts invoiced', cents: s.total_cents, strong: true, note: `${number(s.invoices)} invoices issued in ${report.year}` },
    { label: 'less tax and surcharges collected', cents: -s.state_tax_cents, indent: true, note: 'held for remittance, not income' },
    { label: 'less 911 fees collected', cents: -s.e911_cents, indent: true, note: 'per line per month, held for remittance' },
    { label: 'Service revenue', cents: s.subtotal_cents, strong: true, note: s.discount_cents ? `after ${money(s.discount_cents)} of agreed discounts` : undefined },
    { label: 'less carrier cost of calls carried', cents: -s.carrier_cost_cents, indent: true, note: `${number(s.calls)} calls, ${minutes(s.billsec)}` },
    { label: 'less state tax on that carrier cost', cents: -s.carrier_tax_cents, indent: true },
    { label: 'less reseller payouts', cents: -s.reseller_payout_cents, indent: true, note: 'what each reseller earned under their agreement' },
    { label: 'Net', cents: s.net_cents, strong: true },
  ];
  return (
    <Card>
      <CardHeader
        title="Federal"
        subtitle="Accrual basis: what was invoiced, less what was held for the states, less costs"
        action={<SaveButton section="summary" onSave={onSave} />}
      />
      <div className="grid gap-6 p-5 lg:grid-cols-[3fr_2fr]">
        <dl className="text-sm">
          {rows.map((r) => (
            <div
              key={r.label}
              className={`flex items-baseline justify-between gap-4 border-b border-slate-100 py-2 dark:border-neutral-800 ${r.indent ? 'pl-4' : ''}`}
            >
              <dt className={r.strong ? 'font-medium text-slate-900 dark:text-neutral-100' : 'text-slate-600 dark:text-neutral-400'}>
                {r.label}
                {r.note && <span className="ml-2 text-xs text-slate-400 dark:text-neutral-500">{r.note}</span>}
              </dt>
              <dd className={`tnum ${r.strong ? 'font-semibold text-slate-900 dark:text-neutral-100' : ''}`}>{money(r.cents)}</dd>
            </div>
          ))}
        </dl>
        <div className="space-y-3 text-sm">
          <p className="font-medium text-slate-900 dark:text-neutral-100">Cash basis</p>
          <dl className="text-sm">
            {[
              ['Collected in the year', s.collected_cents],
              ['Outstanding on invoices issued this year', s.outstanding_cents],
              ['Voided, counted in nothing', s.voided_cents],
            ].map(([label, cents]) => (
              <div key={label as string} className="flex justify-between gap-4 border-b border-slate-100 py-2 dark:border-neutral-800">
                <dt className="text-slate-600 dark:text-neutral-400">{label as string}</dt>
                <dd className="tnum">{money(cents as number)}</dd>
              </div>
            ))}
          </dl>
          <p className="text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
            Collected is what actually arrived in {report.year}, whichever year the invoice was issued.
            A return filed on a cash basis takes this figure; one filed on an accrual basis takes gross
            receipts invoiced.
          </p>
        </div>
      </div>
    </Card>
  );
}

function States({ report, onSave }: { report: Report; onSave: (s: string) => void }) {
  const columns: Column<StateRow>[] = [
    {
      key: 'state', header: 'State',
      render: (r) => (
        <div>
          <p className="font-medium text-slate-900 dark:text-neutral-100">{r.state || '—'}</p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">{r.name}</p>
        </div>
      ),
    },
    { key: 'inv', header: 'Invoices', align: 'right', render: (r) => number(r.invoices) },
    { key: 'seats', header: 'Lines billed', align: 'right', render: (r) => number(r.seats) },
    { key: 'service', header: 'Service revenue', align: 'right', render: (r) => amount(r.subtotal_cents) },
    { key: 'stax', header: 'Tax and surcharges collected', align: 'right', render: (r) => strong(r.state_tax_cents) },
    { key: 'e911', header: '911 fees collected', align: 'right', render: (r) => strong(r.e911_cents) },
    { key: 'tax', header: 'Held in total', align: 'right', render: (r) => strong(r.tax_cents) },
    { key: 'coll', header: 'Collected', align: 'right', render: (r) => amount(r.collected_cents) },
    {
      key: 'rate', header: 'Rate now',
      render: (r) =>
        r.tax_pct_now == null ? (
          <span className="text-xs text-amber-600 dark:text-amber-400">no rate on file</span>
        ) : (
          <span className="text-xs">
            {r.tax_pct_now}% · {money(r.e911_cents_now)}/line
            {r.verified ? (
              <Badge tone="good" className="ml-2">verified</Badge>
            ) : (
              <Badge tone="warning" className="ml-2">estimate</Badge>
            )}
          </span>
        ),
    },
  ];
  return (
    <Card>
      <CardHeader
        title="State"
        subtitle="What was collected on each state's behalf, and is owed to it. An account with no billing state was charged no tax."
        action={<SaveButton section="states" onSave={onSave} />}
      />
      <DataTable columns={columns} rows={report.by_state} rowKey={(r) => r.state || 'none'} dense empty="Nothing was invoiced this year" />
    </Card>
  );
}

const OWED_TO: Record<SurchargeRow['level'], string> = { federal: 'Federal', state: 'State', county: 'County', city: 'City' };

/**
 * The states billed line by line, by who each line is owed to. Nothing to
 * show for a year in which no such invoice was made, so the card stays away.
 */
function Surcharges({ report, onSave }: { report: Report; onSave: (s: string) => void }) {
  if (!report.by_surcharge.length) return null;
  const columns: Column<SurchargeRow>[] = [
    { key: 'q', header: 'Quarter', render: (r) => <span className="font-medium">{r.quarter}</span> },
    {
      key: 'name', header: 'Surcharge',
      render: (r) => (
        <div>
          <p className="font-medium text-slate-900 dark:text-neutral-100">{r.name}</p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            {OWED_TO[r.level]}
            {r.state !== 'US' ? ` · ${r.state}` : ''}
            {r.jurisdiction ? ` · ${r.jurisdiction}` : ''}
          </p>
        </div>
      ),
    },
    { key: 'rate', header: 'Rate charged', render: (r) => <span className="text-xs">{r.rates}</span> },
    { key: 'inv', header: 'Invoices', align: 'right', render: (r) => number(r.invoices) },
    {
      key: 'base', header: 'Charged on', align: 'right',
      render: (r) => (r.kind === 'per_line' ? <span className="tnum">{number(r.lines)} lines</span> : amount(r.base_cents)),
    },
    { key: 'amt', header: 'Charged', align: 'right', render: (r) => strong(r.amount_cents) },
    { key: 'paid', header: 'On paid invoices', align: 'right', render: (r) => amount(r.paid_cents) },
  ];
  return (
    <Card>
      <CardHeader
        title="By surcharge"
        subtitle="For the states billed line by line: what each line came to in each quarter, at the rate it was charged, and who it is owed to"
        action={<SaveButton section="surcharges" onSave={onSave} />}
      />
      <DataTable columns={columns} rows={report.by_surcharge} rowKey={(r) => `${r.quarter}|${r.code}`} dense />
    </Card>
  );
}

function Periods({ report, onSave }: { report: Report; onSave: (s: string) => void }) {
  return (
    <div className="grid gap-6 xl:grid-cols-[3fr_2fr] [&>*]:min-w-0">
      <Card>
        <CardHeader title="By month" subtitle="An invoice in the month it was issued, a payment in the month it arrived" action={<SaveButton section="months" onSave={onSave} />} />
        <DataTable
          columns={periodColumns<MonthRow>({ key: 'm', header: 'Month', render: (r) => <span className="font-medium">{monthName(r.month)}</span> })}
          rows={report.months}
          rowKey={(r) => r.month}
          dense
        />
      </Card>
      <Card>
        <CardHeader title="By quarter" subtitle="For estimated payments" action={<SaveButton section="quarters" onSave={onSave} />} />
        <DataTable
          columns={periodColumns<QuarterRow>({ key: 'q', header: 'Quarter', render: (r) => <span className="font-medium">{r.quarter}</span> })}
          rows={report.quarters}
          rowKey={(r) => r.quarter}
          dense
        />
      </Card>
    </div>
  );
}

const MODEL_LABEL: Record<string, string> = {
  coop: 'paid the customer price less their buy price',
  markup: 'keeps retail less wholesale',
  discount: 'keeps a percentage of retail',
  fixed_margin: 'a flat amount per seat',
  revshare: 'a percentage of what was collected',
  house: 'earns nothing',
};

function Resellers({ report, onSave }: { report: Report; onSave: (s: string) => void }) {
  const columns: Column<ResellerRow>[] = [
    {
      key: 'name', header: 'Reseller',
      render: (r) => (
        <div>
          <p className="font-medium text-slate-900 dark:text-neutral-100">{r.name}</p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            {r.agreement}
            {r.model ? ` — ${MODEL_LABEL[r.model] ?? r.model}` : ''}
            {r.rate != null && r.model !== 'markup' && r.model !== 'coop' && r.model !== 'house' ? ` (${r.model === 'fixed_margin' ? money(r.rate) : `${r.rate}%`})` : ''}
          </p>
        </div>
      ),
    },
    { key: 'inv', header: 'Invoices', align: 'right', render: (r) => number(r.invoices) },
    { key: 'service', header: 'Service revenue', align: 'right', render: (r) => amount(r.subtotal_cents) },
    { key: 'tax', header: 'Tax on it', align: 'right', render: (r) => amount(r.tax_cents) },
    { key: 'coll', header: 'Collected', align: 'right', render: (r) => amount(r.collected_cents) },
    { key: 'whole', header: 'Wholesale value', align: 'right', render: (r) => amount(r.wholesale_cents) },
    { key: 'pay', header: 'Earned by the reseller', align: 'right', render: (r) => strong(r.reseller_payout_cents) },
    {
      key: 'kept', header: 'Kept by the platform', align: 'right',
      render: (r) => strong(r.subtotal_cents - r.reseller_payout_cents),
    },
  ];
  return (
    <Card>
      <CardHeader
        title="Resellers"
        subtitle="What each reseller's customers were billed, and what the reseller earned of it under their agreement"
        action={<SaveButton section="resellers" onSave={onSave} />}
      />
      <DataTable columns={columns} rows={report.by_reseller} rowKey={(r) => r.id} dense empty="Nothing was invoiced this year" />
    </Card>
  );
}

/** What was sent, by the day it was marked paid: what a reseller's own tax form reports. */
function PaidToResellers({ report, onSave }: { report: Report; onSave: (s: string) => void }) {
  const columns: Column<PaidRow>[] = [
    { key: 'name', header: 'Reseller', render: (r) => <span className="font-medium text-slate-900 dark:text-neutral-100">{r.name}</span> },
    {
      key: 'form', header: 'Tax form',
      render: (r) =>
        r.tax_form ? (
          <span className="text-xs">
            {r.tax_form.kind === 'w9' ? 'W-9' : 'W-8'}, {r.tax_form.legal_name}
            {r.tax_form.last4 ? `, ending ${r.tax_form.last4}` : ''}
          </span>
        ) : (
          <Badge tone="warning">none on file</Badge>
        ),
    },
    { key: 'n', header: 'Statements', align: 'right', render: (r) => number(r.statements) },
    { key: 'paid', header: 'Paid', align: 'right', render: (r) => strong(r.paid_cents) },
  ];
  return (
    <Card>
      <CardHeader
        title={`Paid to resellers in ${report.year}`}
        subtitle="Payout statements marked paid during the year, for the 1099s. Your accountant says which of these need one. Your own direct sales are not in it"
        action={<SaveButton section="paid-resellers" onSave={onSave} />}
      />
      <DataTable columns={columns} rows={report.paid_to_resellers} rowKey={(r) => r.id} dense empty="Nothing was paid to a reseller this year" />
    </Card>
  );
}

function Customers({ report, onSave }: { report: Report; onSave: (s: string) => void }) {
  const columns: Column<CustomerRow>[] = [
    {
      key: 'name', header: 'Account',
      render: (r) => (
        <div>
          <p className="font-medium text-slate-900 dark:text-neutral-100">{r.name}</p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            {r.reseller}
            {r.state ? ` · ${r.state}` : ' · no billing state'}
          </p>
        </div>
      ),
    },
    { key: 'inv', header: 'Invoices', align: 'right', render: (r) => number(r.invoices) },
    { key: 'service', header: 'Service revenue', align: 'right', render: (r) => amount(r.subtotal_cents) },
    { key: 'tax', header: 'Tax collected', align: 'right', render: (r) => amount(r.tax_cents) },
    { key: 'total', header: 'Invoiced', align: 'right', render: (r) => strong(r.total_cents) },
    { key: 'coll', header: 'Collected', align: 'right', render: (r) => amount(r.collected_cents) },
    {
      key: 'out', header: 'Outstanding', align: 'right',
      render: (r) =>
        r.outstanding_cents ? (
          <span className="tnum font-medium text-amber-700 dark:text-amber-400">{money(r.outstanding_cents)}</span>
        ) : (
          <span className="text-xs text-slate-400">paid</span>
        ),
    },
    { key: 'calls', header: 'Calls', align: 'right', render: (r) => number(r.calls) },
    { key: 'cost', header: 'Carrier cost', align: 'right', render: (r) => amount(r.carrier_cost_cents + r.carrier_tax_cents) },
  ];
  return (
    <Card>
      <CardHeader
        title="Customers"
        subtitle="Every account that was billed or carried a call this year"
        action={<SaveButton section="customers" onSave={onSave} />}
      />
      <DataTable columns={columns} rows={report.by_customer} rowKey={(r) => r.id} dense paginate="tax-customers" empty="No account was billed this year" />
    </Card>
  );
}

function Invoices({ report, onSave }: { report: Report; onSave: (s: string) => void }) {
  const columns: Column<InvoiceRow>[] = [
    {
      key: 'number', header: 'Invoice',
      render: (r) => (
        <div>
          <p className="tnum font-medium text-slate-900 dark:text-neutral-100">{r.number}</p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">{r.issued_at}</p>
        </div>
      ),
    },
    {
      key: 'who', header: 'Account',
      render: (r) => (
        <div>
          <p>{r.tenant_name}</p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            {r.reseller_name}
            {r.state ? ` · ${r.state}` : ''}
          </p>
        </div>
      ),
    },
    {
      key: 'status', header: 'Status',
      render: (r) => (
        <span className="flex items-center gap-1">
          <Badge tone={r.status === 'void' ? 'neutral' : r.status === 'paid' ? 'good' : r.status === 'overdue' ? 'critical' : 'info'}>{r.status}</Badge>
          {r.estimated && (
            <Badge tone="warning" title="Issued before the invoice kept its tax split; worked back from today's rates">
              estimated
            </Badge>
          )}
        </span>
      ),
    },
    { key: 'seats', header: 'Lines', align: 'right', render: (r) => number(r.seats) },
    { key: 'service', header: 'Service', align: 'right', render: (r) => amount(r.subtotal_cents) },
    { key: 'stax', header: 'Tax and surcharges', align: 'right', render: (r) => amount(r.state_tax_cents) },
    { key: 'e911', header: '911', align: 'right', render: (r) => amount(r.e911_cents) },
    { key: 'total', header: 'Total', align: 'right', render: (r) => strong(r.total_cents) },
    { key: 'paid', header: 'Paid', align: 'right', render: (r) => amount(r.paid_cents) },
    { key: 'pay', header: 'Reseller earned', align: 'right', render: (r) => amount(r.reseller_payout_cents) },
  ];
  return (
    <Card>
      <CardHeader
        title="Invoices"
        subtitle={`Every invoice issued in ${report.year}, voided ones included and marked`}
        action={<SaveButton section="invoices" onSave={onSave} />}
      />
      <DataTable columns={columns} rows={report.invoices} rowKey={(r) => r.id} dense paginate="tax-invoices" empty="No invoices were issued this year" />
    </Card>
  );
}

function Payments({ report, onSave }: { report: Report; onSave: (s: string) => void }) {
  const columns: Column<PaymentRow>[] = [
    { key: 'when', header: 'Received', render: (r) => <span className="text-xs">{r.created_at}</span> },
    {
      key: 'who', header: 'Account',
      render: (r) => (
        <div>
          <p>{r.tenant_name}</p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            {r.reseller_name}
            {r.state ? ` · ${r.state}` : ''}
          </p>
        </div>
      ),
    },
    { key: 'invoice', header: 'Against', render: (r) => <span className="tnum text-xs">{r.invoice_number ?? '—'}</span> },
    { key: 'method', header: 'Method', render: (r) => <span className="text-xs">{r.method}</span> },
    { key: 'ref', header: 'Reference', render: (r) => <span className="tnum text-xs">{r.reference || '—'}</span> },
    { key: 'status', header: 'Status', render: (r) => <Badge tone={r.status === 'succeeded' ? 'good' : 'warning'}>{r.status}</Badge> },
    { key: 'amount', header: 'Amount', align: 'right', render: (r) => strong(r.amount_cents) },
  ];
  return (
    <Card>
      <CardHeader
        title="Payments"
        subtitle={`Every payment received in ${report.year}, whichever year its invoice was issued`}
        action={<SaveButton section="payments" onSave={onSave} />}
      />
      <DataTable columns={columns} rows={report.payments} rowKey={(r) => r.id} dense paginate="tax-payments" empty="No payments were received this year" />
    </Card>
  );
}

function Calls({ report, onSave }: { report: Report; onSave: (s: string) => void }) {
  const columns: Column<CallRow>[] = [
    { key: 'm', header: 'Month', render: (r) => <span className="font-medium">{monthName(r.month)}</span> },
    { key: 'calls', header: 'Calls', align: 'right', render: (r) => number(r.calls) },
    { key: 'min', header: 'Minutes', align: 'right', render: (r) => minutes(r.billsec) },
    { key: 'cost', header: 'Carrier cost', align: 'right', render: (r) => amount(r.cost_cents) },
    { key: 'tax', header: 'State tax on it', align: 'right', render: (r) => amount(r.tax_cents) },
    { key: 'total', header: 'Total', align: 'right', render: (r) => strong(r.cost_cents + r.tax_cents) },
  ];
  return (
    <Card>
      <CardHeader
        title="Calls carried"
        subtitle="What it cost the platform to carry every call, at the wholesale rate deck, plus the state tax on that cost"
        action={<SaveButton section="calls" onSave={onSave} />}
      />
      <DataTable columns={columns} rows={report.calls_by_month} rowKey={(r) => r.month} dense empty="No calls were carried this year" />
    </Card>
  );
}

function Notes({ report }: { report: Report }) {
  return (
    <Card>
      <CardHeader title="How these figures are made" subtitle={`Generated ${new Date(report.generated_at).toLocaleString()}`} />
      <ul className="list-disc space-y-2 p-5 pl-9 text-sm text-slate-600 dark:text-neutral-400">
        {report.notes.map((n) => (
          <li key={n}>{n}</li>
        ))}
        <li>
          Tax rates are the platform's own table, under Tax rates, and are estimates unless marked
          verified there. This tool reports what was charged; it is not tax advice.
        </li>
      </ul>
    </Card>
  );
}
