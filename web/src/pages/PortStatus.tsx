import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { post, useAction } from '../lib/hooks';
import { date, phone, relative } from '../lib/format';
import { StatTile } from '../components/charts';
import {
  Badge, Button, Card, CardHeader, EmptyState, ErrorNote, LoadingBlock, PageHeader,
} from '../components/ui';

type PortNumber = {
  e164: string;
  status: string;
  portable: number | null;
  portability_note: string;
};

type PortStatusOrder = {
  id: number;
  reference: string;
  status: string;
  provider: string;
  provider_order_id: string;
  losing_carrier: string;
  requested_date: string | null;
  foc_date: string | null;
  completed_at: string | null;
  last_error: string;
  last_checked_at: string | null;
  created_at: string;
  updated_at: string;
  tenant_name: string | null;
  reseller_name: string;
  in_flight: boolean;
  numbers: PortNumber[];
};

const STATUS: Record<string, { tone: 'neutral' | 'info' | 'good' | 'warning' | 'critical'; label: string; hint: string }> = {
  draft: { tone: 'neutral', label: 'draft', hint: 'Not sent to the carrier yet — still with you' },
  submitted: { tone: 'info', label: 'submitted', hint: 'With the carrier, awaiting their review' },
  pending: { tone: 'info', label: 'in progress', hint: 'Carrier is validating the account details' },
  foc: { tone: 'good', label: 'date agreed', hint: 'Carrier has committed to a cutover date' },
  completed: { tone: 'good', label: 'ported', hint: 'Numbers are live on this platform' },
  rejected: { tone: 'critical', label: 'rejected', hint: 'Carrier refused — correct it and resubmit' },
  cancel_pending: { tone: 'warning', label: 'cancelling', hint: 'Cancellation requested, not yet confirmed' },
  cancelled: { tone: 'neutral', label: 'cancelled', hint: 'Withdrawn' },
};

/**
 * Names the carrier where every order is on the same one, and stays generic
 * otherwise -- including on the simulator, whose internal name ("simulated")
 * is not something to put in front of anybody.
 */
const carrierName = (orders: { provider: string }[]) => {
  const providers = new Set(orders.map((o) => o.provider));
  if (providers.size !== 1) return 'the carrier';
  return { telnyx: 'Telnyx' }[[...providers][0]] ?? 'the carrier';
};

const daysUntil = (iso: string | null) => {
  if (!iso) return null;
  const day = new Date(`${iso.slice(0, 10)}T00:00:00Z`).getTime();
  return Math.ceil((day - Date.now()) / 86_400_000);
};

/**
 * Where each number is, and when it moves.
 *
 * A separate screen from the porting list on purpose: raising an order and
 * waiting on one are different jobs. This is the waiting one — no forms, no
 * editing, just every port in flight with the date the carrier has committed
 * to and how old that answer is.
 */
export function PortStatus() {
  const { isCustomer } = useAuth();

  const { data: orders = [], isLoading, refetch } = useQuery({
    queryKey: ['port-status'],
    queryFn: () => api<PortStatusOrder[]>('/porting/status'),
    // Opened in its own tab and left there, so it keeps itself current
    // rather than showing yesterday's answer to somebody who walked away.
    refetchInterval: 60_000,
  });

  const refresh = useAction({
    request: () => post('/porting/refresh'),
    invalidate: [['port-status'], ['porting']],
    success: (d: any) =>
      d.changed.length
        ? `${d.changed.length} order(s) moved: ${d.changed.map((c: any) => `${c.reference} → ${c.to}`).join(', ')}`
        : d.checked
          ? `Asked the carrier about ${d.checked} order(s) — nothing has changed`
          : 'Nothing in flight to check',
    onDone: () => refetch(),
  });

  const inFlight = orders.filter((o) => o.in_flight);
  const withDate = inFlight.filter((o) => o.foc_date);
  const blocked = orders.filter((o) => o.status === 'rejected');
  const numbers = inFlight.reduce((n, o) => n + o.numbers.length, 0);
  const oldestCheck = inFlight
    .map((o) => o.last_checked_at)
    .filter(Boolean)
    .sort()[0];

  return (
    <>
      <PageHeader
        title="Number port status"
        subtitle={
          isCustomer
            ? 'Where each number you are moving has got to'
            : 'Every port in flight across the accounts you can see'
        }
        actions={
          <>
            <Button as="a" href="/porting" target="_blank" rel="noopener noreferrer">
              Manage orders
            </Button>
            <Button variant="primary" disabled={refresh.isPending} onClick={() => refresh.mutate(undefined)}>
              {refresh.isPending ? 'Asking the carrier...' : 'Check with carrier'}
            </Button>
          </>
        }
      />

      <ErrorNote error={refresh.error} />

      <div className="mb-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatTile
          label="Ports in flight"
          value={String(inFlight.length)}
          sub={numbers ? `${numbers} number${numbers === 1 ? '' : 's'} moving` : 'Nothing on the move'}
        />
        <StatTile
          label="Cutover date agreed"
          value={inFlight.length ? `${withDate.length}/${inFlight.length}` : '—'}
          tone={inFlight.length && !withDate.length ? 'warning' : undefined}
          sub={
            !inFlight.length
              ? 'Nothing waiting on a date'
              : withDate.length
                ? `Next: ${date(withDate[0].foc_date)}`
                : 'No carrier has committed to a date yet'
          }
        />
        <StatTile
          label="Needing attention"
          value={String(blocked.length)}
          tone={blocked.length ? 'critical' : undefined}
          sub={blocked.length ? 'Rejected — correct and resubmit' : 'Nothing rejected'}
        />
        <StatTile
          label="Last checked"
          value={oldestCheck ? relative(oldestCheck) : 'Never'}
          tone={!oldestCheck && inFlight.length ? 'warning' : undefined}
          sub={
            oldestCheck
              ? 'Oldest answer on this board'
              : 'Press "Check with carrier" to ask'
          }
        />
      </div>

      {isLoading ? (
        <Card>
          <LoadingBlock />
        </Card>
      ) : orders.length === 0 ? (
        <Card>
          <EmptyState
            title="No ports to show"
            hint="Numbers being brought in from another carrier appear here once an order is raised."
            action={
              <Button as="a" variant="primary" href="/porting" target="_blank" rel="noopener noreferrer">
                Port a number in
              </Button>
            }
          />
        </Card>
      ) : (
        <div className="space-y-4">
          {orders.map((o) => (
            <OrderCard key={o.id} order={o} showAccount={!isCustomer} />
          ))}
        </div>
      )}

      <p className="mt-4 text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
        A number keeps ringing on its old carrier until the port completes, so nothing changes for
        callers until the cutover date. "Check with carrier" asks {carrierName(orders)} directly rather
        than showing what we last heard; the carrier also pushes status changes to us as they happen,
        so this board moves on its own too.
      </p>
    </>
  );
}

function OrderCard({ order, showAccount }: { order: PortStatusOrder; showAccount: boolean }) {
  const meta = STATUS[order.status] ?? { tone: 'neutral' as const, label: order.status, hint: '' };
  const countdown = daysUntil(order.foc_date);

  return (
    <Card className={order.status === 'rejected' ? 'border-red-300 dark:border-red-900' : undefined}>
      <CardHeader
        title={
          <span className="flex flex-wrap items-center gap-2">
            <span className="tnum">{order.reference}</span>
            <Badge tone={meta.tone}>{meta.label}</Badge>
            {order.in_flight && countdown !== null && (
              <Badge tone={countdown <= 0 ? 'good' : 'info'}>
                {countdown <= 0 ? 'cutover due' : `${countdown} day${countdown === 1 ? '' : 's'} to cutover`}
              </Badge>
            )}
          </span>
        }
        subtitle={
          <>
            {meta.hint}
            {order.losing_carrier && ` · from ${order.losing_carrier}`}
            {showAccount && order.tenant_name && ` · ${order.tenant_name}`}
          </>
        }
      />

      <div className="grid gap-4 px-5 py-4 sm:grid-cols-2 lg:grid-cols-4">
        <Fact label="Numbers">
          <ul className="space-y-0.5">
            {order.numbers.map((n) => (
              <li key={n.e164} className="flex items-center gap-1.5">
                <span className="tnum">{phone(n.e164)}</span>
                {n.status === 'ported' ? (
                  <Badge tone="good">live</Badge>
                ) : n.portable === 0 ? (
                  <span title={n.portability_note}>
                    <Badge tone="critical">not portable</Badge>
                  </span>
                ) : null}
              </li>
            ))}
            {!order.numbers.length && <li className="text-slate-400">none added yet</li>}
          </ul>
        </Fact>
        <Fact label="Cutover date">
          {order.foc_date ? (
            <span className="font-medium text-slate-900 dark:text-neutral-100">{date(order.foc_date)}</span>
          ) : order.requested_date ? (
            <>
              <span className="text-slate-500 dark:text-neutral-400">requested {date(order.requested_date)}</span>
              <span className="block text-xs text-slate-400">carrier has not confirmed</span>
            </>
          ) : (
            <span className="text-slate-400">not set</span>
          )}
        </Fact>
        <Fact label="Carrier reference">
          {order.provider_order_id ? (
            <span className="font-mono text-[11px] break-all">{order.provider_order_id}</span>
          ) : (
            <span className="text-slate-400">not submitted yet</span>
          )}
        </Fact>
        <Fact label="Status as of">
          {/* An unqualified status is worth much less than a stale one you
              know is stale, which is the whole reason this is on the card. */}
          {order.last_checked_at ? (
            relative(order.last_checked_at)
          ) : (
            <span className="text-amber-600 dark:text-amber-400">never asked</span>
          )}
          <span className="block text-xs text-slate-400">updated {relative(order.updated_at)}</span>
        </Fact>
      </div>

      {order.last_error && (
        <div className="border-t border-red-200 bg-red-50 px-5 py-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
          {/* The carrier's own words: "rejected" on its own tells nobody what
              to correct. */}
          <span className="font-medium">Carrier said: </span>
          {order.last_error}
        </div>
      )}
    </Card>
  );
}

const Fact = ({ label, children }: { label: string; children: ReactNode }) => (
  <div>
    <p className="mb-1 text-[10px] font-semibold tracking-wider text-slate-400 uppercase dark:text-neutral-500">
      {label}
    </p>
    <div className="text-sm text-slate-700 dark:text-neutral-300">{children}</div>
  </div>
);
