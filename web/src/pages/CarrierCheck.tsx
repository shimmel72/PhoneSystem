import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, download } from '../lib/api';
import { post, put, useAction } from '../lib/hooks';
import { dateTime, duration, money, number, phone } from '../lib/format';
import { StatTile } from '../components/charts';
import {
  Badge, Button, Card, CardHeader, DataTable, ErrorNote, Field, LoadingBlock, PageHeader, Select, Toggle, type Column,
} from '../components/ui';

/**
 * A month of our call records beside Telnyx's: what each side has that the
 * other does not, and whether the wholesale rates still match what is
 * charged. The operator's alone, since it is what every call costs. It only
 * reads, and the page says so.
 */

type Side = { calls: number; seconds: number; cents: number };
type Totals = { ours: Side; carrier: Side & { billed: number } };
type Run = {
  id: number; month: string; status: 'running' | 'done' | 'failed'; automatic: number; started_by: string; started_at: string;
  progress: string; finished_at: string | null; error: string; findings: number; told_to: string;
};
type Call = {
  id: number; kind: 'carrier_only' | 'ours_only' | 'length'; account: string | null; direction: string; call_at: string;
  from_number: string; to_number: string; our_seconds: number | null; carrier_seconds: number | null;
  billed_seconds: number | null; cost_cents: number | null;
};
type DayRow = { day: string } & Totals;
type NumberRow = { number: string; account: string; known: boolean } & Totals;
type Detail = Run & {
  calls: Call[];
  report: {
    through: string; totals: Totals; findings: { key: string; text: string }[];
    counts: Record<string, number>; notes: string[];
    days: DayRow[];
    numbers: NumberRow[];
  } | null;
};
type State = { ready: boolean; why_not: string; automatic: boolean; months: string[]; suggested: string; runs: Run[] };

const KEY = ['carrier-comparisons'];
const monthName = (m: string) => new Date(`${m}-15T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const mins = (s: number) => number(Math.round(s / 60));
const fraction = (cents: number | null) => (cents === null ? '' : `$${(cents / 100).toFixed(4)}`);
const KIND = { carrier_only: 'Only at Telnyx', ours_only: 'Only here', length: 'Different length' };
const both = (a: string, b: string) => (
  <span className={`tnum ${a === b ? '' : 'font-medium text-amber-700 dark:text-amber-400'}`}>{a} / {b}</span>
);

const sides = <T extends Totals>(): Column<T>[] => [
  { key: 'calls', header: 'Calls: ours / Telnyx', align: 'right', render: (r) => both(number(r.ours.calls), number(r.carrier.calls)) },
  { key: 'min', header: 'Minutes: ours / Telnyx', align: 'right', render: (r) => <span className="tnum">{mins(r.ours.seconds)} / {mins(r.carrier.seconds)}</span> },
  { key: 'billed', header: 'Billed minutes', align: 'right', render: (r) => <span className="tnum">{mins(r.carrier.billed)}</span> },
  { key: 'cost', header: 'Telnyx cost', align: 'right', render: (r) => <span className="tnum">{money(r.carrier.cents)}</span> },
];

const callColumns: Column<Call>[] = [
  { key: 'at', header: 'Started', render: (c) => <span className="whitespace-nowrap">{dateTime(c.call_at)}</span> },
  { key: 'kind', header: 'Difference', render: (c) => KIND[c.kind] },
  { key: 'account', header: 'Account', render: (c) => c.account ?? 'Not a number here' },
  { key: 'dir', header: 'Direction', render: (c) => (c.direction === 'inbound' ? 'In' : 'Out') },
  { key: 'from', header: 'From', render: (c) => <span className="tnum whitespace-nowrap">{c.from_number ? phone(c.from_number) : 'Withheld'}</span> },
  { key: 'to', header: 'To', render: (c) => <span className="tnum whitespace-nowrap">{phone(c.to_number)}</span> },
  { key: 'ours', header: 'Ours', align: 'right', render: (c) => <span className="tnum whitespace-nowrap">{c.our_seconds === null ? 'None' : duration(c.our_seconds)}</span> },
  { key: 'theirs', header: 'Telnyx', align: 'right', render: (c) => <span className="tnum whitespace-nowrap">{c.carrier_seconds === null ? 'None' : duration(c.carrier_seconds)}</span> },
  { key: 'cost', header: 'Cost', align: 'right', render: (c) => <span className="tnum">{fraction(c.cost_cents)}</span> },
];

export function CarrierCheck() {
  const [month, setMonth] = useState('');
  const [open, setOpen] = useState<number | null>(null);
  const state = useQuery({
    queryKey: KEY,
    queryFn: () => api<State>('/platform/carrier-comparisons'),
    refetchInterval: (q) => (q.state.data?.runs.some((r) => r.status === 'running') ? 3000 : false),
  });
  const start = useAction({
    request: (m: string) => post('/platform/carrier-comparisons', { month: m }),
    invalidate: [KEY],
    success: 'Comparing. A busy month takes several minutes.',
    onDone: () => setOpen(null),
  });
  const automatic = useAction({
    request: (on: boolean) => put('/platform/carrier-comparisons/automatic', { on }),
    invalidate: [KEY],
    success: 'Saved',
  });

  const s = state.data;
  const running = s?.runs.find((r) => r.status === 'running');
  const shown = s?.runs.find((r) => r.id === open) ?? s?.runs.find((r) => r.status === 'done');

  return (
    <div className="space-y-6">
      <PageHeader title="Carrier check" subtitle="Our call records compared with Telnyx’s. It changes no record and no bill." />
      <ErrorNote error={state.error} />
      {!s ? !state.error && <LoadingBlock label="Loading" /> : (
        <>
          {!s.ready && (
            <p className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-200">
              {s.why_not}
            </p>
          )}
          <Card>
            <CardHeader title="Compare a month" subtitle="Last month is compared by itself on the 3rd, once Telnyx has priced its last calls" />
            <div className="space-y-4 p-5">
              <div className="flex flex-wrap items-end gap-3">
                <div className="w-52">
                  <Field label="Month">
                    <Select value={month || s.suggested} onChange={(e) => setMonth(e.target.value)}>
                      {s.months.map((m) => <option key={m} value={m}>{monthName(m)}</option>)}
                    </Select>
                  </Field>
                </div>
                <Button
                  variant="primary"
                  disabled={!s.ready || Boolean(running) || start.isPending}
                  onClick={() => start.mutate(month || s.suggested)}
                >
                  {running ? 'Comparing' : 'Compare'}
                </Button>
                {running && <p className="pb-2 text-sm text-slate-500 dark:text-neutral-400">{monthName(running.month)}: {running.progress || 'Starting'}</p>}
              </div>
              <ErrorNote error={start.error} />
              <div>
                <Toggle needs="PUT /api/platform/carrier-comparisons/automatic"
                  label="Compare by itself every month"
                  checked={s.automatic}
                  disabled={automatic.isPending}
                  onChange={(on) => automatic.mutate(on)}
                />
                <p className="mt-1.5 text-xs text-slate-500 dark:text-neutral-400">
                  You are emailed only when something does not match.
                </p>
              </div>
            </div>
          </Card>

          {s.runs.length > 0 && (
            <Card>
              <CardHeader title="Comparisons" />
              <DataTable
                rows={s.runs}
                rowKey={(r) => r.id}
                onRowClick={(r) => r.status === 'done' && setOpen(r.id)}
                paginate="carrier-comparisons"
                columns={[
                  { key: 'month', header: 'Month', render: (r) => <span className="font-medium text-slate-900 dark:text-neutral-100">{monthName(r.month)}</span> },
                  {
                    key: 'result', header: 'Result',
                    render: (r) => r.status === 'running' ? <Badge tone="info">Running</Badge>
                      : r.status === 'failed' ? <span><Badge tone="critical">Failed</Badge> <span className="mt-1 block max-w-md text-xs">{r.error}</span></span>
                        : r.findings ? <Badge tone="warning">{r.findings === 1 ? '1 finding' : `${r.findings} findings`}</Badge> : <Badge tone="good">Matches</Badge>,
                  },
                  { key: 'when', header: 'Compared', render: (r) => dateTime(r.finished_at ?? r.started_at) },
                  { key: 'by', header: 'Started by', render: (r) => <span className="break-all">{r.automatic ? 'By itself' : r.started_by}</span> },
                ] satisfies Column<Run>[]}
              />
            </Card>
          )}
          {shown?.status === 'done' && <Result id={shown.id} />}
        </>
      )}
    </div>
  );
}

function Result({ id }: { id: number }) {
  const [error, setError] = useState<unknown>(null);
  const { data, error: failed } = useQuery({ queryKey: [...KEY, id], queryFn: () => api<Detail>(`/platform/carrier-comparisons/${id}`) });
  if (failed) return <ErrorNote error={failed} />;
  if (!data?.report) return <LoadingBlock label="Loading the comparison" />;
  const r = data.report;
  const all = (r.counts.carrier_only ?? 0) + (r.counts.ours_only ?? 0) + (r.counts.length ?? 0);
  return (
    <div className="space-y-6">
      <Card>
        <CardHeader title={monthName(data.month)} subtitle={`Days are in UTC, as Telnyx counts them. Compared through ${r.through}.`} />
        <div className="space-y-4 p-5">
          {r.findings.length === 0 ? (
            <p className="text-sm text-slate-700 dark:text-neutral-300">Every answered call is on both sides, and the costs agree.</p>
          ) : (
            <ul className="list-disc space-y-2 pl-5 text-sm text-slate-800 dark:text-neutral-200">
              {r.findings.map((f) => <li key={f.key}>{f.text}</li>)}
            </ul>
          )}
          {r.notes.map((n) => <p key={n} className="text-xs text-slate-500 dark:text-neutral-400">{n}</p>)}
        </div>
      </Card>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatTile label="Answered calls here" value={number(r.totals.ours.calls)} sub={`${mins(r.totals.ours.seconds)} minutes`} />
        <StatTile label="Answered calls at Telnyx" value={number(r.totals.carrier.calls)} sub={`${mins(r.totals.carrier.seconds)} minutes`} />
        <StatTile label="Minutes Telnyx billed" value={mins(r.totals.carrier.billed)} sub="Rounded up by Telnyx" />
        <StatTile label="Telnyx cost" value={money(r.totals.carrier.cents)} sub="Calls only" />
      </div>
      {all > 0 && (
        <Card>
          <CardHeader
            title="Calls that differ"
            subtitle={data.calls.length < all ? `The newest ${number(data.calls.length)} of ${number(all)}` : undefined}
            action={
              <Button size="sm" onClick={() => { setError(null); download(`/platform/carrier-comparisons/${id}/calls.csv`, `call-differences-${data.month}.csv`).catch(setError); }}>
                Download CSV
              </Button>
            }
          />
          <ErrorNote error={error} />
          <DataTable columns={callColumns} rows={data.calls} rowKey={(c) => c.id} paginate="carrier-comparison-calls" dense />
        </Card>
      )}
      <Card>
        <CardHeader title="By number" subtitle="The number called on the way in, and the caller ID shown on the way out" />
        <DataTable
          rows={r.numbers}
          rowKey={(n) => n.number || 'none'}
          paginate="carrier-comparison-numbers"
          dense
          empty="No calls that month"
          columns={[
            { key: 'n', header: 'Number', render: (n) => <span className="tnum whitespace-nowrap">{n.number ? phone(n.number) : 'No caller ID recorded'}</span> },
            { key: 'a', header: 'Account', render: (n) => n.account || (n.known ? 'Unassigned' : n.number ? 'Not on this system' : '') },
            ...sides<NumberRow>(),
          ]}
        />
      </Card>
      <Card>
        <CardHeader title="By day" />
        <DataTable
          rows={r.days}
          rowKey={(d) => d.day}
          paginate="carrier-comparison-days"
          dense
          empty="No calls that month"
          columns={[{ key: 'd', header: 'Day', render: (d) => d.day }, ...sides<DayRow>()]}
        />
      </Card>
    </div>
  );
}
