import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, apiPage, download, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useTenant } from '../lib/tenant';
import { dateTime, duration, money, number, percent } from '../lib/format';
import { LineChart, StatTile } from '../components/charts';
import { usePaging } from '../lib/hooks';
import {
  Badge, Button, Card, CardHeader, DataTable, ErrorNote, Field, Input, LoadingBlock, PageHeader, Select, statusTone,
} from '../components/ui';
import { CallReports } from '../components/CallReports';
import { CallFrom, CallTo, PhoneNumber } from '../components/PhoneNumber';

const shortDay = (d: string) => new Date(d + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

export function CallHistory() {
  const { isCustomer, isPersonal, isPlatform: isSuper, canEdit } = useAuth();
  const [exportError, setExportError] = useState<unknown>(null);
  const { tenantId, switchable } = useTenant();
  const [filters, setFilters] = useState({ q: '', direction: '', disposition: '', from: '', to: '' });
  const [scopeAll, setScopeAll] = useState(false);

  // Admins default to the selected customer, with an "everything" escape hatch.
  const scope = isCustomer || scopeAll || !tenantId ? {} : { tenantId };
  const query = { ...scope, ...filters };

  const { data: summary } = useQuery({
    queryKey: ['cdr-summary', query],
    queryFn: () => api<any>(`/cdrs/summary${qs(query)}`),
  });
  const { data: series = [] } = useQuery({
    queryKey: ['cdr-series', query],
    queryFn: () => api<any[]>(`/cdrs/timeseries${qs({ ...query, days: 30 })}`),
  });
  // Reset to the first page whenever the filters change: asking for rows
  // 300-350 of a result that now has four is a blank screen on a list that
  // plainly has matches.
  const paging = usePaging('call-history', query);
  const { data, isLoading } = useQuery({
    queryKey: ['cdrs', query, paging.offset, paging.limit],
    queryFn: () => apiPage<any>(`/cdrs${qs({ ...query, limit: paging.limit, offset: paging.offset })}`),
  });
  const { data: top = [] } = useQuery({
    queryKey: ['cdr-top', query],
    queryFn: () => api<any[]>(`/cdrs/top-extensions${qs(query)}`),
    // One's own calls have no busiest extensions, and the page of somebody
    // who only has a phone may not ask.
    enabled: !isPersonal,
  });

  // Where a plan includes calling there is no cost to show the customer, and
  // the server sends none.
  const priced = !summary || summary.cost_cents !== undefined;

  const rows = data?.data ?? [];
  const total = data?.total ?? 0;

  return (
    <>
      <PageHeader
        title="Call history"
        subtitle={isPersonal ? 'Calls you made and took' : 'Every call detail record you have access to'}
        actions={
          <>
            {switchable && (
              <Button onClick={() => setScopeAll((s) => !s)}>
                {scopeAll ? 'Show selected customer' : isSuper ? 'Show all tenants' : 'Show all my customers'}
              </Button>
            )}
            {/* The rows the filters below match, all of them, not just this page. */}
            <Button needs="GET /api/cdrs/export"
              onClick={async () => {
                setExportError(null);
                try {
                  await download(`/cdrs/export${qs(query)}`, 'call-history.csv');
                } catch (err) {
                  setExportError(err);
                }
              }}
            >
              Export CSV
            </Button>
          </>
        }
      />
      <ErrorNote error={exportError} />

      <div className={`mb-6 grid grid-cols-2 gap-3 sm:gap-4 ${priced ? 'xl:grid-cols-4' : 'xl:grid-cols-3'}`}>
        <StatTile label="Calls" value={number(summary?.calls)} sub={`${number(summary?.inbound)} in · ${number(summary?.outbound)} out`} />
        <StatTile label="Talk time" value={duration(summary?.billsec)} sub={`Avg ${duration(summary?.avg_billsec)} per answered call`} />
        <StatTile
          label="Answer rate"
          value={percent(summary?.answered ?? 0, summary?.calls ?? 0)}
          sub={`${number((summary?.calls ?? 0) - (summary?.answered ?? 0))} unanswered`}
        />
        {priced && <StatTile label="Usage cost" value={money(summary?.cost_cents)} sub="Metered outbound calling" />}
      </div>

      <Card className="mb-6">
        <CardHeader title="Volume by day" subtitle="Last 30 days" />
        <LineChart
          data={series}
          x="day"
          series={[
            { key: 'inbound', label: 'Inbound' },
            { key: 'outbound', label: 'Outbound' },
          ]}
          formatX={shortDay}
        />
      </Card>

      <Card className="mb-6">
        <div className="grid gap-3 border-b border-slate-200 p-4 sm:grid-cols-2 lg:grid-cols-5 dark:border-neutral-800">
          <Field label="Search number">
            <Input
              value={filters.q}
              onChange={(e) => setFilters((f) => ({ ...f, q: e.target.value }))}
              placeholder="1001 or 216555"
            />
          </Field>
          <Field label="Direction">
            <Select value={filters.direction} onChange={(e) => setFilters((f) => ({ ...f, direction: e.target.value }))}>
              <option value="">All</option>
              <option value="inbound">Inbound</option>
              <option value="outbound">Outbound</option>
              <option value="internal">Internal</option>
            </Select>
          </Field>
          <Field label="Result">
            <Select value={filters.disposition} onChange={(e) => setFilters((f) => ({ ...f, disposition: e.target.value }))}>
              <option value="">All</option>
              <option value="ANSWERED">Answered</option>
              <option value="NO ANSWER">No answer</option>
              <option value="BUSY">Busy</option>
              <option value="FAILED">Failed</option>
            </Select>
          </Field>
          <Field label="From">
            <Input type="date" value={filters.from} onChange={(e) => setFilters((f) => ({ ...f, from: e.target.value }))} />
          </Field>
          <Field label="To">
            <Input type="date" value={filters.to} onChange={(e) => setFilters((f) => ({ ...f, to: e.target.value }))} />
          </Field>
        </div>

        {isLoading ? (
          <LoadingBlock />
        ) : (
          <DataTable
            rows={rows}
            rowKey={(c: any) => c.id}
            dense
            empty="No calls match these filters"
            columns={[
              { key: 'when', header: 'When', render: (c: any) => <span className="text-xs">{dateTime(c.calldate)}</span> },
              ...(!isCustomer && (scopeAll || !tenantId)
                ? [{ key: 'tenant', header: 'Account', render: (c: any) => <span className="text-xs">{c.tenant_name}</span> }]
                : []),
              { key: 'from', header: 'From', render: (c: any) => <CallFrom call={c} /> },
              { key: 'to', header: 'To', render: (c: any) => <CallTo call={c} /> },
              { key: 'dir', header: 'Direction', render: (c: any) => <span className="text-xs capitalize">{c.direction}</span> },
              {
                key: 'disp', header: 'Result',
                render: (c: any) => <Badge tone={statusTone(c.disposition)}>{c.disposition.toLowerCase()}</Badge>,
              },
              { key: 'dur', header: 'Talk time', align: 'right', render: (c: any) => <span className="tnum">{duration(c.billsec)}</span> },
              ...(priced
                ? [{
                    key: 'cost', header: 'Cost', align: 'right' as const,
                    render: (c: any) => <span className="tnum">{c.cost_cents ? money(c.cost_cents) : '—'}</span>,
                  }]
                : []),
            ]}
            paginate={{ ...paging, total }}
          />
        )}
      </Card>

      {canEdit && (isCustomer || (tenantId && !scopeAll)) ? <CallReports tenantId={isCustomer ? null : tenantId} /> : null}

      {!isPersonal && (
        <Card>
          <CardHeader title="Busiest extensions" subtitle="Outbound talk time in the selected range" />
          <DataTable
            rows={top}
            rowKey={(r: any, i) => `${r.extension}-${i}`}
            dense
            empty="No outbound calls in this range"
            columns={[
              { key: 'ext', header: 'Extension', render: (r: any) => <PhoneNumber value={r.extension} is="extension" name={r.display_name} className="font-medium" /> },
              { key: 'name', header: 'User', render: (r: any) => r.display_name ?? '—' },
              { key: 'calls', header: 'Calls', align: 'right', render: (r: any) => <span className="tnum">{number(r.calls)}</span> },
              { key: 'min', header: 'Minutes', align: 'right', render: (r: any) => <span className="tnum">{number(r.minutes)}</span> },
              ...(priced
                ? [{ key: 'cost', header: 'Cost', align: 'right' as const, render: (r: any) => <span className="tnum">{money(r.cost_cents)}</span> }]
                : []),
            ]}
          />
        </Card>
      )}
    </>
  );
}
