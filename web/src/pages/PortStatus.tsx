import { useEffect, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useTenant, useTenantScope } from '../lib/tenant';
import { post, useAction } from '../lib/hooks';
import { date, phone, relative } from '../lib/format';
import { StatTile } from '../components/charts';
import {
  Badge, Button, Card, CardHeader, EmptyState, ErrorNote, Field, Input, LoadingBlock, PageHeader,
} from '../components/ui';

/** Keeps a search box from firing a request on every keystroke. */
function useDebounced<T>(value: T, ms: number) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return settled;
}

type PortNumber = {
  e164: string;
  status: string;
  portable: number | null;
  portability_note: string;
};

type PortStatusOrder = {
  id: number;
  tenant_id: number | null;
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
  const { isCustomer, isSuper } = useAuth();
  const { current, switchable } = useTenant();
  const { params, ready } = useTenantScope();
  const [search, setSearch] = useState('');
  const [scopeAll, setScopeAll] = useState(false);
  const number = useDebounced(search, 300);

  // The selected company narrows the board, the same way it narrows every
  // other screen -- looking at Acme and being shown everyone else's ports is
  // not what picking a customer means. The escape hatch is explicit.
  const scope = scopeAll ? {} : params;
  const query = { ...scope, number };

  // isPending, not isLoading. `isLoading` is `isPending && isFetching`, so a
  // query held back by `enabled` reports false -- and with `data` defaulted to
  // an empty list, the page then states as fact that there is nothing here.
  // "You have no users" when you have two is worse than a spinner.
  const { data: orders = [], isPending: isLoading, refetch } = useQuery({
    queryKey: ['port-status', query],
    queryFn: () => api<PortStatusOrder[]>(`/porting/status${qs(query)}`),
    enabled: ready,
    // Opened in its own tab and left there, so it keeps itself current
    // rather than showing yesterday's answer to somebody who walked away.
    refetchInterval: 60_000,
  });

  // Orders the carrier refused to answer for on the last check.
  //
  // The API reports these per order and the page used to drop them, so a
  // refresh where every single call was rejected showed a green "nothing has
  // changed" -- indistinguishable from a carrier that answered and had no
  // news. That is the worst possible way for an integration to be broken:
  // silently, while reporting success.
  const [refused, setRefused] = useState<{ reference: string; error: string }[]>([]);

  const refresh = useAction({
    // Scoped the same way the board is, so "check with carrier" asks about
    // what is on screen rather than quietly polling every other customer.
    request: () => post(`/porting/refresh${qs(scope)}`),
    invalidate: [['port-status'], ['porting']],
    success: (d: any) => {
      const failed = d.failed?.length ?? 0;
      if (failed && !d.changed.length) {
        // Not phrased as success, because it was not one.
        return `The carrier refused all ${failed} check${failed === 1 ? '' : 's'} — see below`;
      }
      if (d.changed.length) {
        const moved = `${d.changed.length} order(s) moved: ${d.changed.map((c: any) => `${c.reference} → ${c.to}`).join(', ')}`;
        return failed ? `${moved} (${failed} could not be checked)` : moved;
      }
      return d.checked
        ? `Asked the carrier about ${d.checked} order(s) — nothing has changed`
        : 'Nothing in flight to check';
    },
    onDone: (d: any) => {
      setRefused(d.failed ?? []);
      refetch();
    },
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
            : scopeAll || !current
              ? 'Every port in flight across the accounts you can see'
              : `Ports for ${current.name}`
        }
        actions={
          <>
            {switchable && (
              <Button onClick={() => setScopeAll((s) => !s)}>
                {scopeAll
                  ? `Show ${current?.name ?? 'selected customer'} only`
                  : isSuper
                    ? 'Show all accounts'
                    : 'Show all my customers'}
              </Button>
            )}
            {!isCustomer && (
              <Button as="a" href="/porting" target="_blank" rel="noopener noreferrer">
                Manage orders
              </Button>
            )}
            <Button variant="primary" disabled={refresh.isPending} onClick={() => refresh.mutate(undefined)}>
              {refresh.isPending ? 'Asking the carrier…' : 'Check with carrier'}
            </Button>
          </>
        }
      />

      <ErrorNote error={refresh.error} />

      {refused.length > 0 && (
        <div className="mb-6 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
          <p className="font-medium">
            The carrier would not answer for {refused.length} order{refused.length === 1 ? '' : 's'}
          </p>
          <ul className="mt-1.5 space-y-0.5 text-xs">
            {refused.slice(0, 5).map((f) => (
              <li key={f.reference}>
                <span className="font-medium">{f.reference}</span> — {f.error}
              </li>
            ))}
            {refused.length > 5 && <li>…and {refused.length - 5} more</li>}
          </ul>
          <p className="mt-2 text-xs">
            Statuses below are the last ones we were told, and may be out of date. If the carrier refused
            the platform's credentials rather than the order, the platform's carrier API key needs
            attention, and the carrier account has to be enabled for porting.
          </p>
        </div>
      )}

      <div className="mb-6 grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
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

      <Card className="mb-6">
        <div className="p-4">
          <Field
            label="Find a number"
            hint="However it is written — 216-555-0100, (216) 555 0100 and +12165550100 all match"
          >
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="216 555 0100"
              className="max-w-sm"
            />
          </Field>
        </div>
      </Card>

      {isLoading ? (
        <Card>
          <LoadingBlock />
        </Card>
      ) : orders.length === 0 ? (
        <Card>
          <EmptyState
            title={number ? `No port order holds ${number}` : 'No ports to show'}
            hint={
              number
                ? 'Only numbers on a port order are searchable here — numbers already on the platform are under Phone numbers.'
                : 'Numbers being brought in from another carrier appear here once an order is raised.'
            }
            action={
              number ? (
                <Button onClick={() => setSearch('')}>Clear search</Button>
              ) : (
                <Button as="a" variant="primary" href="/porting" target="_blank" rel="noopener noreferrer">
                  Port a number in
                </Button>
              )
            }
          />
        </Card>
      ) : isCustomer || (!scopeAll && current) ? (
        // One company's board needs no company headings.
        <div className="space-y-4">
          {orders.map((o) => (
            <OrderCard key={o.id} order={o} />
          ))}
        </div>
      ) : (
        // Grouped by company, because a reseller's board is otherwise a
        // stack of references with no way to see whose port is whose.
        <div className="space-y-8">
          {byCompany(orders).map(([company, group]) => (
            <section key={company}>
              <div className="mb-3 flex items-baseline gap-2">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-neutral-100">{company}</h2>
                <span className="text-xs text-slate-500 dark:text-neutral-400">
                  {group.length} order{group.length === 1 ? '' : 's'}
                  {group.some((o) => o.in_flight) &&
                    ` · ${group.filter((o) => o.in_flight).length} in flight`}
                </span>
              </div>
              <div className="space-y-4">
                {group.map((o) => (
                  <OrderCard key={o.id} order={o} />
                ))}
              </div>
            </section>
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

/**
 * Orders grouped under the company they are for, in-flight companies first.
 *
 * An order raised before a company is chosen is its own group rather than
 * being folded in with somebody's: it is the reseller's own work in progress
 * and is not yet anybody's port.
 */
function byCompany(orders: PortStatusOrder[]): [string, PortStatusOrder[]][] {
  const groups = new Map<string, PortStatusOrder[]>();
  for (const o of orders) {
    const key = o.tenant_name ?? 'Not assigned to a company yet';
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(o);
  }
  return [...groups.entries()].sort(([a, ga], [b, gb]) => {
    const flying = (g: PortStatusOrder[]) => g.filter((o) => o.in_flight).length;
    return flying(gb) - flying(ga) || a.localeCompare(b);
  });
}

function OrderCard({ order }: { order: PortStatusOrder }) {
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
