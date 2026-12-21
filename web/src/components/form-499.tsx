import { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { api, download, qs } from '../lib/api';
import { money, number } from '../lib/format';
import { Button, Card, CardHeader, DataTable, ErrorNote, Field, Input, LoadingBlock, Select, useToast, type Column } from './ui';

/**
 * The Form 499-A worksheet: the platform's revenue for a range of dates,
 * interstate, intrastate and international, by kind of service, with what
 * came from end users apart from what came from wholesale resellers.
 *
 * On the tax tool because it is the same audience and the same caution: it
 * puts every reseller's book side by side, and it is the operator's alone.
 * It is a worksheet for the person who files, never the filing -- the page
 * says so above the figures, and the CSV says so on its first line.
 */

type Row = {
  customer: 'end_user' | 'reseller';
  customer_label: string;
  service: string;
  service_label: string;
  interstate_cents: number;
  intrastate_cents: number;
  international_cents: number;
  undetermined_cents: number;
  total_cents: number;
};

type Sums = Omit<Row, 'customer' | 'customer_label' | 'service' | 'service_label'>;

type Report = {
  title: string;
  not_a_filing: string;
  from: string;
  to: string;
  method: 'records' | 'safe_harbor';
  method_label: string;
  safe_harbor_pct: number;
  generated_at: string;
  rows: Row[];
  totals_by_customer: Record<string, Sums>;
  total: Sums;
  reconciliation: {
    invoices: number;
    invoiced_total_cents: number;
    taxes_excluded_cents: number;
    service_cents: number;
    end_user_cents: number;
    reseller_cents: number;
    retained_by_resellers_cents: number;
    usf_billed_cents: number;
    tax_exempt_cents: number;
    lines_not_matching: number;
    platform_revenue_cents: number;
    adds_up: boolean;
  };
  coverage: {
    accounts_not_placed: { id: number; name: string; state: string }[];
    accounts_without_state: { id: number; name: string }[];
  };
  notes: string[];
};

const cents = (c: number) => <span className="tnum">{money(c)}</span>;

const columns: Column<Row | (Sums & { customer_label: string; service_label: string })>[] = [
  { key: 'service', header: 'Service', render: (r) => r.service_label },
  { key: 'inter', header: 'Interstate', align: 'right', render: (r) => cents(r.interstate_cents) },
  { key: 'intra', header: 'Intrastate', align: 'right', render: (r) => cents(r.intrastate_cents) },
  { key: 'intl', header: 'International', align: 'right', render: (r) => cents(r.international_cents) },
  { key: 'und', header: 'Not placed', align: 'right', render: (r) => cents(r.undetermined_cents) },
  {
    key: 'total', header: 'Total', align: 'right',
    render: (r) => <span className="tnum font-medium text-slate-900 dark:text-neutral-100">{money(r.total_cents)}</span>,
  },
];

export function Form499({ year }: { year: number }) {
  const toast = useToast();
  const [from, setFrom] = useState(`${year}-01-01`);
  const [to, setTo] = useState(`${year}-12-31`);
  const [method, setMethod] = useState<'records' | 'safe_harbor'>('records');
  const query = qs({ from, to, method });
  const { data, isLoading, isFetching, error } = useQuery({
    queryKey: ['form-499', from, to, method],
    queryFn: () => api<Report>(`/platform/form-499${query}`),
    enabled: /^\d{4}-\d{2}-\d{2}$/.test(from) && /^\d{4}-\d{2}-\d{2}$/.test(to),
    placeholderData: keepPreviousData,
  });

  const save = async () => {
    try {
      await download(`/platform/form-499.csv${query}`, `form-499-${from}-to-${to}.csv`);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'The download failed', 'critical');
    }
  };

  return (
    <Card>
      <CardHeader
        title="Form 499 revenue worksheet"
        subtitle="Revenue before tax, interstate, intrastate and international, by kind of service and by kind of customer"
        action={
          <Button size="sm" onClick={save} disabled={!data} className="print:hidden">
            Download CSV
          </Button>
        }
      />
      <div className="space-y-4 p-5">
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm font-medium text-amber-900 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-200">
          For your accountant; not a filing. These are the portal’s own records laid out the way Form 499-A asks.
          Whoever files decides what goes on it.
        </p>

        <div className="grid gap-3 sm:grid-cols-[repeat(2,minmax(0,180px))_minmax(0,1fr)] print:hidden">
          <Field label="Invoices issued from">
            <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </Field>
          <Field label="to">
            <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </Field>
          <Field
            label="Interstate and intrastate"
            hint={
              method === 'safe_harbor'
                ? `The FCC’s safe harbor for interconnected VoIP: ${data?.safe_harbor_pct ?? 64.9}% of every figure interstate, the rest intrastate. No traffic study needed.`
                : 'From the call records: each call’s far end by its area code, against the state the account’s service is in.'
            }
          >
            <Select value={method} onChange={(e) => setMethod(e.target.value as 'records' | 'safe_harbor')}>
              <option value="records">From the call records</option>
              <option value="safe_harbor">Safe harbor ({data?.safe_harbor_pct ?? 64.9}% interstate)</option>
            </Select>
          </Field>
        </div>

        <ErrorNote error={error} />
        {isLoading || !data ? (
          !error && <LoadingBlock label="Adding up the range" />
        ) : (
          <div className={isFetching ? 'space-y-5 opacity-60' : 'space-y-5'}>
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-neutral-400">
              {/* Not a badge: the safe harbor's label is a sentence, and a
                  badge does not wrap on a phone. */}
              <span className="rounded-md bg-slate-100 px-2 py-0.5 font-medium text-slate-700 dark:bg-neutral-800 dark:text-neutral-300">
                {data.method_label}
              </span>
              <span>
                {number(data.reconciliation.invoices)} invoice{data.reconciliation.invoices === 1 ? '' : 's'}, {data.from} to {data.to}
              </span>
            </div>

            {(['end_user', 'reseller'] as const).map((who) => {
              const rows = data.rows.filter((r) => r.customer === who);
              const total = data.totals_by_customer[who];
              return (
                <div key={who}>
                  <h4 className="mb-2 text-sm font-semibold text-slate-900 dark:text-neutral-100">{rows[0]?.customer_label}</h4>
                  <DataTable
                    columns={columns}
                    rows={[...rows, { ...total, customer_label: '', service_label: 'Total' }]}
                    rowKey={(r, i) => `${who}-${i}`}
                    dense
                  />
                </div>
              );
            })}

            <div>
              <h4 className="mb-2 text-sm font-semibold text-slate-900 dark:text-neutral-100">How it adds up</h4>
              <dl className="max-w-xl space-y-1 text-sm">
                {(
                  [
                    ['Invoiced in the range', data.reconciliation.invoiced_total_cents],
                    ['less taxes, surcharges and 911 fees (not revenue)', -data.reconciliation.taxes_excluded_cents],
                    ['Service revenue on the invoices', data.reconciliation.service_cents],
                    ['less kept by wholesale resellers (their revenue, not the platform’s)', -data.reconciliation.retained_by_resellers_cents],
                    ['The platform’s revenue, above', data.reconciliation.platform_revenue_cents],
                  ] as [string, number][]
                ).map(([label, value]) => (
                  <div key={label} className="flex justify-between gap-3">
                    <dt className="text-slate-500 dark:text-neutral-400">{label}</dt>
                    <dd className="tnum">{money(value)}</dd>
                  </div>
                ))}
                {data.reconciliation.usf_billed_cents > 0 && (
                  <div className="flex justify-between gap-3 border-t border-slate-200 pt-1 dark:border-neutral-800">
                    <dt className="text-slate-500 dark:text-neutral-400">Universal service charges billed (in the taxes above)</dt>
                    <dd className="tnum">{money(data.reconciliation.usf_billed_cents)}</dd>
                  </div>
                )}
                {data.reconciliation.tax_exempt_cents > 0 && (
                  <div className="flex justify-between gap-3">
                    <dt className="text-slate-500 dark:text-neutral-400">Tax not charged to exempt accounts</dt>
                    <dd className="tnum">{money(data.reconciliation.tax_exempt_cents)}</dd>
                  </div>
                )}
              </dl>
              {!data.reconciliation.adds_up && (
                <p className="mt-2 text-sm text-red-700 dark:text-red-300">
                  These figures do not add up to what was invoiced. Do not use them; report it to whoever runs the portal.
                </p>
              )}
            </div>

            {(data.coverage.accounts_not_placed.length > 0 || data.coverage.accounts_without_state.length > 0) && (
              <p className="text-xs text-slate-500 dark:text-neutral-400">
                {data.coverage.accounts_without_state.length > 0 &&
                  `No state on file for ${data.coverage.accounts_without_state.map((a) => a.name).join(', ')}. `}
                {data.coverage.accounts_not_placed.length > 0 &&
                  `No calls in the range to place the revenue of ${data.coverage.accounts_not_placed.map((a) => a.name).join(', ')}.`}
              </p>
            )}

            <ul className="list-disc space-y-1.5 pl-5 text-xs text-slate-600 dark:text-neutral-400">
              {data.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Card>
  );
}
