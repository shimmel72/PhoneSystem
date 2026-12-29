import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { money, moneyShort, number, percent, minutes, dateTime } from '../lib/format';
import { BarChart, LineChart, Meter, StatTile } from '../components/charts';
import {
  Badge, Card, CardHeader, Column, DataTable, LoadingBlock, PageHeader, StatusDot, statusTone,
} from '../components/ui';
import { CallFrom, CallTo } from '../components/PhoneNumber';

/**
 * What /dashboard answers, by who is asking.
 *
 * Three shapes for three roles, told apart by `scope`, and typed here rather
 * than read as `any`: with `any`, a column that named a field the route no
 * longer sends was a blank cell nobody noticed, and every row in every table
 * came through as `unknown`. These name the fields the screens read; the
 * route sends more, and anything not read here is not listed.
 */
type Pbx = {
  connected: boolean;
  version?: string | null;
  version_short?: string | null;
  version_error?: string | null;
  active_channels?: number;
};
/** One point on a chart: the x key plus one number per series. */
type Point = Record<string, string | number>;

type ResellerRow = {
  id: number;
  name: string;
  house: number;
  brand_color: string | null;
  agreement_name: string | null;
  tenants: number;
  seats: number;
  revenue_cents: number;
};
type ArrearsRow = { id: number; name: string; reseller_name: string; due_cents: number };
type TenantRow = {
  id: number;
  name: string;
  status: string;
  default_plan_name: string | null;
  seats: number;
  mrr_cents: number;
  calls_30d: number;
  minutes_30d: number;
  due_cents: number;
};
type RecentCall = { id: number; direction: string; src: string; dst: string; calldate: string; disposition: string };

type PlatformDashboard = {
  scope: 'platform';
  totals: Record<string, number>;
  mrr_cents: number;
  seats: number;
  revenue: Point[];
  resellers: ResellerRow[];
  calls: Point[];
  arrears: ArrearsRow[];
  pbx: Pbx;
};
type ResellerDashboard = {
  scope: 'reseller';
  reseller: { name: string; brand_name: string | null };
  totals: Record<string, number>;
  mrr_cents: number;
  margin_cents: number;
  earnings: { seats: number; agreement: { name: string } };
  outstanding: { cents: number; count: number };
  tenants: TenantRow[];
  calls: Point[];
  revenue: Point[];
  pbx: Pbx;
};
type CustomerDashboard = {
  scope: 'customer';
  tenant: { name: string; support_phone: string | null; support_email: string | null };
  usage: {
    seats: number;
    tax_cents: number;
    estimated_total_cents: number;
    plans: { plan_id: number; plan_name: string; seats: number; monthly_price_cents: number }[];
  };
  today: { calls: number; inbound: number; outbound: number; missed: number; minutes: number };
  calls: Point[];
  counts: Record<string, number>;
  open_invoices: unknown[];
  recent_calls: RecentCall[];
};
type DashboardData = PlatformDashboard | ResellerDashboard | CustomerDashboard;

const shortDay = (d: string) => new Date(d + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const shortMonth = (m: string) => new Date(m + '-01T00:00:00').toLocaleDateString('en-US', { month: 'short', year: '2-digit' });

export function Dashboard() {
  const { data, isLoading } = useQuery({
    queryKey: ['dashboard'],
    queryFn: () => api<DashboardData>('/dashboard'),
    refetchInterval: 20_000,
  });

  if (isLoading || !data) return <LoadingBlock label="Loading dashboard" />;
  if (data.scope === 'platform') return <PlatformView d={data} />;
  if (data.scope === 'reseller') return <ResellerView d={data} />;
  return <CustomerView d={data} />;
}

// ------------------------------------------------------------- super admin ---

function PlatformView({ d }: { d: PlatformDashboard }) {
  const resellerColumns: Column<ResellerRow>[] = [
    {
      key: 'name',
      header: 'Reseller',
      render: (r) => (
        <span className="flex items-center gap-2 font-medium text-slate-900 dark:text-neutral-100">
          <span className="h-2 w-2 rounded-full" style={{ background: r.brand_color }} />
          {r.name}
        </span>
      ),
    },
    {
      key: 'agreement', header: 'Earns by',
      render: (r) => <span className="text-xs">{r.house ? 'Our own direct sales' : (r.agreement_name ?? 'Legacy discount')}</span>,
    },
    { key: 'tenants', header: 'Customers', align: 'right', render: (r) => <span className="tnum">{r.tenants}</span> },
    { key: 'seats', header: 'Subscribers', align: 'right', render: (r) => <span className="tnum">{number(r.seats)}</span> },
    {
      key: 'rev', header: 'Collected', align: 'right',
      render: (r) => <span className="tnum font-medium">{money(r.revenue_cents)}</span>,
    },
  ];

  return (
    <>
      <PageHeader
        title="Platform overview"
        subtitle="Every reseller and customer account on the switch"
        actions={
          /* The short version here, the full one on Settings. A distribution
             package version is mostly packaging -- Debian's Asterisk 20.6
             calls itself 20.6.0~dfsg+~cs6.13.40431414-2build5 -- and at this
             size it pushes the channel count off the end.
             The title carries the whole string, and the reason when there is
             no version to show: this used to read "unknown", which looks
             exactly like a switch that cannot be reached. */
          <Badge
            tone={d.pbx.connected ? 'good' : 'critical'}
            title={d.pbx.version ?? d.pbx.version_error ?? undefined}
          >
            <StatusDot tone={d.pbx.connected ? 'good' : 'critical'} />
            {d.pbx.version_short ? `Asterisk ${d.pbx.version_short}` : 'Asterisk'} ·{' '}
            {d.pbx.active_channels} channels up
          </Badge>
        }
      />

      <div className="mb-6 grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        <StatTile
          label="Monthly recurring"
          value={moneyShort(d.mrr_cents)}
          sub={`${number(d.seats)} subscribed users across ${d.totals.active_tenants} accounts`}
        />
        <StatTile label="Resellers" value={number(d.totals.resellers)} sub={`${number(d.totals.tenants)} customers total`} />
        <StatTile label="Extensions" value={number(d.totals.extensions)} sub={`${number(d.totals.users)} portal logins`} />
        <StatTile
          label="Numbers"
          value={number(d.totals.dids)}
          sub={`${number(d.totals.unassigned_dids)} unassigned in inventory`}
        />
        <Link to="/provisioning" className="block">
          <StatTile
            label="Phones to provision"
            value={number(d.totals.provisionable)}
            sub={`${number(d.totals.phone_models)} phone model(s) with a template`}
          />
        </Link>
      </div>

      <div className="mb-6 grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader title="Billed vs collected" subtitle="Last 12 invoice periods" />
          <BarChart
            data={d.revenue}
            x="month"
            series={[
              { key: 'billed_cents', label: 'Billed' },
              { key: 'collected_cents', label: 'Collected' },
            ]}
            formatValue={(n) => moneyShort(n)}
            formatX={shortMonth}
          />
        </Card>
        <Card>
          <CardHeader title="Call volume" subtitle="All tenants, last 30 days" />
          <LineChart data={d.calls} x="day" series={[{ key: 'calls', label: 'Calls' }]} formatX={shortDay} />
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader title="Resellers by revenue" action={<Link to="/resellers" className="text-xs text-brand-600 hover:underline dark:text-brand-400">Manage</Link>} />
          <DataTable columns={resellerColumns} rows={d.resellers} rowKey={(r) => r.id} dense />
        </Card>
        <Card>
          <CardHeader title="Outstanding balances" subtitle="Open and overdue invoices by account" />
          <DataTable
            rows={d.arrears}
            rowKey={(r) => r.id}
            dense
            empty="Everything is paid up"
            columns={[
              { key: 'name', header: 'Account', render: (r) => <span className="font-medium text-slate-900 dark:text-neutral-100">{r.name}</span> },
              { key: 'reseller', header: 'Reseller', render: (r) => <span className="text-xs">{r.reseller_name}</span> },
              { key: 'due', header: 'Due', align: 'right', render: (r) => <span className="tnum font-medium">{money(r.due_cents)}</span> },
            ]}
          />
        </Card>
      </div>
    </>
  );
}

// ---------------------------------------------------------------- reseller ---

function ResellerView({ d }: { d: ResellerDashboard }) {
  return (
    <>
      <PageHeader
        title={`${d.reseller.brand_name || d.reseller.name} overview`}
        subtitle="Your customer base and what it earns"
        actions={
          <Badge tone={d.pbx.connected ? 'good' : 'critical'}>
            <StatusDot tone={d.pbx.connected ? 'good' : 'critical'} />
            Platform {d.pbx.connected ? 'healthy' : 'unreachable'}
          </Badge>
        }
      />

      <div className="mb-6 grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        <StatTile label="Customers" value={number(d.totals.tenants)}
          sub={`${d.totals.active_tenants} active · ${d.totals.trials} trial · ${d.totals.suspended} suspended${d.totals.cancelled ? ` · ${d.totals.cancelled} cancelled` : ''}`} />
        <StatTile
          label="Monthly recurring"
          value={moneyShort(d.mrr_cents)}
          sub={`You keep ≈ ${moneyShort(d.margin_cents)} · ${d.earnings.agreement.name}`}
        />
        <StatTile label="Subscribed users" value={number(d.earnings.seats)}
          sub={`${number(d.totals.extensions)} lines · ${number(d.totals.dids)} numbers`} />
        <StatTile
          label="Outstanding"
          value={moneyShort(d.outstanding.cents)}
          sub={`${d.outstanding.count} open invoice(s)`}
          tone={d.outstanding.cents > 0 ? 'warning' : undefined}
        />
        <Link to="/provisioning" className="block">
          <StatTile
            label="Phones to provision"
            value={number(d.totals.provisionable)}
            tone={d.totals.unprovisionable ? 'warning' : undefined}
            sub={
              d.totals.unprovisionable
                ? `${number(d.totals.unprovisionable)} waiting on a MAC or a model · ${d.totals.phone_models} templates`
                : `${d.totals.phone_models} phone model(s) you can use`
            }
          />
        </Link>
      </div>

      <div className="mb-6 grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader title="Call volume" subtitle="Across your customers, last 30 days" />
          <LineChart data={d.calls} x="day" series={[{ key: 'calls', label: 'Calls' }]} formatX={shortDay} />
        </Card>
        <Card>
          <CardHeader title="Billed vs collected" subtitle="Your book of business" />
          <BarChart
            data={d.revenue}
            x="month"
            series={[
              { key: 'billed_cents', label: 'Billed' },
              { key: 'collected_cents', label: 'Collected' },
            ]}
            formatValue={(n) => moneyShort(n)}
            formatX={shortMonth}
          />
        </Card>
      </div>

      <Card>
        <CardHeader
          title="Customer accounts"
          subtitle="Ranked by usage over the last 30 days"
          action={<Link to="/customers" className="text-xs text-brand-600 hover:underline dark:text-brand-400">Manage accounts</Link>}
        />
        <DataTable
          rows={d.tenants}
          rowKey={(t) => t.id}
          dense
          empty="No customers yet — create your first account"
          columns={[
            { key: 'name', header: 'Account', render: (t) => <span className="font-medium text-slate-900 dark:text-neutral-100">{t.name}</span> },
            { key: 'status', header: 'Status', render: (t) => <Badge tone={statusTone(t.status)}><StatusDot tone={statusTone(t.status)} />{t.status}</Badge> },
            { key: 'plan', header: 'Default plan', render: (t) => t.default_plan_name ?? '—' },
            {
              key: 'seats', header: 'Subscribers', align: 'right',
              render: (t) => <span className="tnum">{number(t.seats)}</span>,
            },
            { key: 'mrr', header: 'MRR', align: 'right', render: (t) => <span className="tnum">{money(t.mrr_cents)}</span> },
            { key: 'calls', header: 'Calls 30d', align: 'right', render: (t) => <span className="tnum">{number(t.calls_30d)}</span> },
            { key: 'min', header: 'Minutes', align: 'right', render: (t) => <span className="tnum">{number(t.minutes_30d)}</span> },
            {
              key: 'due', header: 'Balance', align: 'right',
              render: (t) =>
                t.due_cents ? (
                  <span className="tnum font-medium text-amber-700 dark:text-amber-400">{money(t.due_cents)}</span>
                ) : (
                  <span className="text-xs text-slate-400">paid</span>
                ),
            },
          ]}
        />
      </Card>
    </>
  );
}

// ---------------------------------------------------------------- customer ---

function CustomerView({ d }: { d: CustomerDashboard }) {
  const { user } = useAuth();
  const u = d.usage;
  const registeredTone = d.counts.registered === d.counts.total_endpoints ? 'good' : 'warning';

  return (
    <>
      <PageHeader
        title={`Welcome back, ${user?.name.split(' ')[0]}`}
        subtitle={`${d.tenant.name} · ${number(u.seats)} subscribed users · support ${d.tenant.support_phone || d.tenant.support_email}`}
      />

      <div className="mb-6 grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        <StatTile label="Calls today" value={number(d.today.calls)}
          sub={`${d.today.inbound} in · ${d.today.outbound} out · ${minutes(d.today.minutes * 60)}`} />
        <StatTile label="Missed today" value={number(d.today.missed)}
          tone={d.today.missed > 0 ? 'warning' : undefined}
          sub={d.today.calls ? `${percent(d.today.missed, d.today.calls)} of today's calls` : 'No calls yet today'} />
        <StatTile label="Phones online" value={`${d.counts.registered}/${d.counts.total_endpoints}`}
          tone={registeredTone === 'good' ? 'good' : 'warning'}
          sub={`${d.counts.extensions} extensions · ${d.counts.dids} numbers`} />
        <StatTile label="This month" value={money(u.estimated_total_cents)}
          sub={`Estimated total incl. tax`} />
      </div>

      <div className="mb-6 grid gap-4 lg:grid-cols-[2fr_1fr]">
        <Card>
          <CardHeader title="Your call activity" subtitle="Last 30 days" />
          <LineChart
            data={d.calls}
            x="day"
            series={[
              { key: 'inbound', label: 'Inbound' },
              { key: 'outbound', label: 'Outbound' },
            ]}
            formatX={shortDay}
          />
        </Card>

        <Card className="p-5">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-neutral-100">Current billing period</h3>
          <div className="mt-4 space-y-4">
            {/* Nothing to meter: plans are all-inclusive, so this is a list
                of who is subscribed to what. */}
            <dl className="space-y-1.5 text-sm">
              {u.plans.map((p) => (
                <div key={p.plan_id} className="flex justify-between gap-2">
                  <dt className="text-slate-500 dark:text-neutral-400">
                    {p.plan_name} × {p.seats}
                  </dt>
                  <dd className="tnum">{money(p.seats * p.monthly_price_cents)}</dd>
                </div>
              ))}
              {!u.plans.length && (
                <p className="text-xs text-slate-500 dark:text-neutral-400">Nobody is subscribed yet.</p>
              )}
              <div className="flex justify-between border-t border-slate-200 pt-1.5 dark:border-neutral-800">
                <dt className="text-slate-500 dark:text-neutral-400">Calling</dt>
                <dd className="font-medium">Unlimited</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-slate-500 dark:text-neutral-400">Tax</dt>
                <dd className="tnum">{money(u.tax_cents)}</dd>
              </div>
              <div className="flex justify-between border-t border-slate-200 pt-1.5 dark:border-neutral-800">
                <dt className="font-medium">Estimated total</dt>
                <dd className="tnum font-semibold">{money(u.estimated_total_cents)}</dd>
              </div>
            </dl>
            <Link to="/billing" className="block text-xs text-brand-600 hover:underline dark:text-brand-400">
              View invoices and payment methods →
            </Link>
          </div>
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader title="Recent calls" action={<Link to="/calls" className="text-xs text-brand-600 hover:underline dark:text-brand-400">Full history</Link>} />
          <DataTable
            rows={d.recent_calls}
            rowKey={(c) => c.id}
            dense
            empty="No calls recorded yet"
            columns={[
              {
                key: 'dir', header: '', render: (c) => (
                  <span className="text-xs text-slate-400" title={c.direction}>
                    {c.direction === 'inbound' ? '↓' : c.direction === 'outbound' ? '↑' : '↔'}
                  </span>
                ),
              },
              { key: 'from', header: 'From', render: (c) => <CallFrom call={c} className="text-xs" /> },
              { key: 'to', header: 'To', render: (c) => <CallTo call={c} className="text-xs" /> },
              { key: 'when', header: 'When', render: (c) => <span className="text-xs">{dateTime(c.calldate)}</span> },
              {
                key: 'status', header: 'Result', align: 'right',
                render: (c) => <Badge tone={statusTone(c.disposition)}>{c.disposition.toLowerCase()}</Badge>,
              },
            ]}
          />
        </Card>

        <Card>
          <CardHeader title="Your phone system" subtitle="What's configured on this account" />
          <div className="grid grid-cols-2 gap-px overflow-hidden bg-slate-200 sm:grid-cols-3 dark:bg-neutral-800">
            {[
              { label: 'Extensions', value: d.counts.extensions, to: '/users' },
              { label: 'Phone numbers', value: d.counts.dids, to: '/numbers' },
              { label: 'Ring groups', value: d.counts.ring_groups, to: '/routing' },
              { label: 'Queues', value: d.counts.queues, to: '/routing' },
              { label: 'IVR menus', value: d.counts.ivrs, to: '/routing' },
              { label: 'Open invoices', value: d.open_invoices.length, to: '/billing' },
              // Phones a config file can be built for right now. The number
              // beside it is the one worth acting on -- a handset with no MAC
              // or no model looks completely normal on the device list.
              { label: 'Phones to provision', value: d.counts.provisionable, to: '/provisioning' },
            ].map((item) => (
              <Link
                key={item.label}
                to={item.to}
                className="bg-white px-4 py-5 transition hover:bg-slate-50 dark:bg-neutral-900 dark:hover:bg-neutral-800"
              >
                <p className="tnum text-xl font-semibold text-slate-900 dark:text-neutral-50">{item.value}</p>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-neutral-400">{item.label}</p>
              </Link>
            ))}
          </div>
        </Card>
      </div>
    </>
  );
}
