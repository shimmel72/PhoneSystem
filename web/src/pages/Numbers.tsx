import { useState } from 'react';
import { ScheduleLine } from './OpeningHours';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { may, onlyWhatMay } from '../lib/may';
import { useAccountHref, useTenant, useTenantParam } from '../lib/tenant';
import { del, patch, post, put, useAction } from '../lib/hooks';
import { money, phone } from '../lib/format';
import {
  Badge, Button, Card, Column, cx, DataTable, ErrorNote, Field, Input, LoadingBlock, Modal,
  PageHeader, Select, StatusDot, statusTone, Toggle,
} from '../components/ui';

type Did = {
  id: number;
  e164: string;
  label: string;
  tenant_id: number | null;
  tenant_name: string | null;
  destination_type: string;
  destination_id: number | null;
  destination_label: string;
  monthly_price_cents: number;
  cnam_enabled: number;
  status: string;
  // What a called party sees. `cnam` is what the account asked for and
  // `live` is what the CNAM databases are actually serving -- they differ
  // while a listing propagates, which is most of the first two days.
  cnam: string;
  cnam_status: 'unset' | 'pending' | 'registered' | 'rejected';
  live: string;
  wanted: string;
  propagating: boolean;
  unsubmitted: boolean;
  drifted: boolean;
  rejected: boolean;
  error: string;
  submitted_at: string | null;
  registered_at: string | null;
};

const DEST_LABELS: Record<string, string> = {
  extension: 'Extension',
  ivr: 'IVR menu',
  ring_group: 'Ring group',
  queue: 'Queue',
  voicemail: 'Voicemail',
  conference: 'Conference room',
  unrouted: 'Not routed',
};

export function Numbers() {
  const { isCustomer, canEdit, isPlatform } = useAuth();
  const { current, switchable, entered } = useTenant();
  const accountHref = useAccountHref();
  const params = useTenantParam();
  const [routing, setRouting] = useState<Did | null>(null);
  const [naming, setNaming] = useState<Did | null>(null);
  const [adding, setAdding] = useState(false);
  const [assigning, setAssigning] = useState(false);
  const [buying, setBuying] = useState(false);
  // Inside a customer's phone system, start on their numbers.
  //
  // The default was "all", which meant entering an account and opening this
  // page showed every number the reseller holds, for every customer, with the
  // account you are working in mixed into the middle of it. That is somebody
  // else's inventory on a screen scoped to one company -- easy to act on by
  // mistake, and not something the person in that account should be reading
  // at all.
  const [filter, setFilter] = useState(entered ? 'assigned' : 'all');

  // Admins browse the whole inventory; customers only see their own numbers.
  //
  // While entered: this account's numbers, and only those.
  //
  // Spare stock used to be mixed in here so the page could answer "what can I
  // give them" as well as "what have they got". Two answers in one list read
  // as one inventory: a number held for another customer but not yet assigned
  // to them appeared inside every account on the platform, under a heading
  // naming the account you were in. Giving somebody a spare is now its own
  // button, which is a better place for it anyway -- it is a deliberate act,
  // not a thing to notice in a table.
  const listParams = isCustomer
    ? {}
    : entered
      ? params
      : filter === 'assigned'
        ? params
        : filter === 'spare'
          ? { unassigned: true }
          : {};
  const key = ['dids', listParams];
  const { data: dids = [], isLoading } = useQuery({
    queryKey: key,
    queryFn: () => api<Did[]>(`/dids${qs(listParams as any)}`),
  });

  const remove = useAction({
    request: (d: Did) => del(`/dids/${d.id}`),
    invalidate: [key],
    success: 'Number removed from inventory',
  });

  const columns: Column<Did>[] = [
    {
      key: 'number',
      header: 'Number',
      render: (d) => (
        <div>
          <p className="tnum font-medium text-slate-900 dark:text-neutral-100">{phone(d.e164)}</p>
          {d.label && <p className="text-xs text-slate-500 dark:text-neutral-400">{d.label}</p>}
        </div>
      ),
    },
    // Whose the number is. Only outside an account: inside one, every row
    // belongs to the account named at the top of the page, so the column was
    // either blank or repeating the heading.
    ...(!isCustomer && !entered
      ? [
          {
            key: 'tenant',
            header: 'Assigned to',
            render: (d: Did) =>
              d.tenant_name ? <span>{d.tenant_name}</span> : <Badge tone="info">available</Badge>,
          } as Column<Did>,
        ]
      : []),
    {
      key: 'route',
      header: 'Rings to',
      render: (d) => (
        <div>
          <p className="text-slate-800 dark:text-neutral-200">{d.destination_label}</p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">{DEST_LABELS[d.destination_type]}</p>
        </div>
      ),
    },
    {
      key: 'cnam',
      header: 'Caller name',
      // What callers see, not what somebody typed. A bare "CNAM" badge said
      // nothing about whether anything had been published, which is the only
      // part that decides what shows up on a handset.
      render: (d) => <CnamCell did={d} />,
    },
    {
      key: 'price',
      header: 'Monthly',
      align: 'right',
      render: (d) => <span className="tnum">{money(d.monthly_price_cents)}</span>,
    },
    {
      key: 'status',
      header: 'Status',
      render: (d) => (
        <Badge tone={statusTone(d.status)}>
          <StatusDot tone={statusTone(d.status)} />
          {d.status}
        </Badge>
      ),
    },
    {
      key: 'actions',
      header: '',
      align: 'right',
      render: (d) => (
        <div className="flex justify-end gap-1.5">
          {/* Only on a number that belongs to an account: an unassigned one
              in inventory has no company to be listed under, and the API
              refuses it for the same reason. */}
          {canEdit && d.tenant_id && (
            <Button size="sm" variant="ghost" onClick={() => setNaming(d)}>
              Caller name
            </Button>
          )}
          {canEdit && (
            <Button size="sm" onClick={() => setRouting(d)}>
              {isCustomer ? 'Change routing' : 'Edit'}
            </Button>
          )}
          {!isCustomer && (
            <Button needs="DELETE /api/dids/:id"
              size="sm"
              variant="ghost"
              onClick={() => confirm(`Remove ${d.e164} from inventory?`) && remove.mutate(d)}
            >
              Delete
            </Button>
          )}
        </div>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Phone numbers"
        subtitle={
          isCustomer
            ? 'The numbers on your account and where each one rings'
            : entered && current
              ? `${current.name}'s numbers, and where each one rings`
              : 'DID inventory across your customers'
        }
        actions={
          <>
            {!isCustomer && !entered && (
              <Select value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Which numbers" className="w-44">
                <option value="all">All numbers</option>
                <option value="assigned">{current ? current.name : 'Selected customer'}</option>
                <option value="spare">Unassigned inventory</option>
              </Select>
            )}
            {/* Porting lives here rather than in the sidebar: bringing a
                number in is something you want while looking at the numbers
                you already have. Both open in their own tab because a port
                is followed over days, not read once -- and the status board
                is a thing people leave open while they wait. Each tab opens
                this same account (useAccountHref): porting is one
                customer's numbers, and a tab with no account in it has
                nothing to show.
                Raising an order and waiting on one are different jobs, so
                they are two buttons rather than one screen doing both.
                A plain user gets neither: porting is not self-service. */}
            {canEdit && (
              <Button as="a" href={accountHref('/porting/status')} target="_blank" rel="noopener noreferrer">
                Port status
              </Button>
            )}
            {/* Only the provider raises an order -- they are the account
                holder with the carrier. */}
            {!isCustomer && (
              <Button as="a" href={accountHref('/porting')} target="_blank" rel="noopener noreferrer">
                Port a number in
              </Button>
            )}
            {/* Giving this account a number the operator already holds.
                Only inside an account, because that is the only place the
                question has an answer -- and a button rather than spare stock
                sitting in the list, so assigning one is something somebody
                chose to do. */}
            {!isCustomer && entered && canEdit && (
              <Button needs="PATCH /api/dids/:id#tenant_id" onClick={() => setAssigning(true)}>Assign a spare</Button>
            )}
            {!isCustomer && <Button needs="POST /api/dids" onClick={() => setAdding(true)}>Add manually</Button>}
            {!isCustomer && (
              <Button needs="POST /api/dids/order" variant="primary" onClick={() => setBuying(true)}>
                Buy numbers
              </Button>
            )}
          </>
        }
      />

      {/* Only outside an account. What a number costs and whether it is worth
          keeping is the operator's question, and the answer for one customer
          is meaningless without the rest of the stock beside it. */}
      {!isCustomer && !entered && <IdleNumbers />}
      {/* Numbers the carrier holds that this page cannot account for. Platform
          only, and outside an account: there is one carrier account and it is
          the platform's, and a reconciliation of it is meaningless scoped to
          one customer. */}
      {isPlatform && !entered && may('GET /api/dids/carrier') && <AtTheCarrier />}

      <Card>
        {isLoading ? (
          <LoadingBlock />
        ) : (
          <DataTable
            columns={columns}
            rows={dids}
            rowKey={(d) => d.id}
            paginate="numbers"
            empty={filter === 'spare' ? 'No spare numbers — add some to inventory' : 'No numbers yet'}
          />
        )}
      </Card>

      {routing && <RouteModal did={routing} onClose={() => setRouting(null)} invalidate={key} />}
      {naming && <CnamModal did={naming} onClose={() => setNaming(null)} invalidate={key} />}
      {adding && <AddNumberModal onClose={() => setAdding(false)} invalidate={key} />}
      {buying && <BuyNumbersModal onClose={() => setBuying(false)} invalidate={key} />}
      {assigning && current && (
        <AssignSpareModal tenant={current} onClose={() => setAssigning(false)} invalidate={key} />
      )}
    </>
  );
}

type CarrierNumber = {
  e164: string;
  status: string;
  connection: {
    id: string;
    name: string | null;
    known_to_portal: boolean;
    owner_kind: 'platform' | 'reseller' | 'tenant' | null;
    trunk_name: string | null;
  } | null;
  in_portal: boolean;
  reseller_id: number | null;
  reseller_name: string | null;
  tenant_id: number | null;
  tenant_name: string | null;
  routed: boolean;
  connection_tenant_id: number | null;
  state: string;
};

type CarrierReport = {
  carrier: number;
  counts: Record<string, number>;
  numbers: CarrierNumber[];
  provider: string;
  live: boolean;
};

/**
 * What each state means, in the words somebody needs to act on it.
 *
 * `matched` is absent on purpose: a number that is where it should be is not
 * something to put on a screen headed "cannot be accounted for".
 */
const CARRIER_STATES: Record<string, { label: string; detail: string; tone: 'warning' | 'critical' }> = {
  mismatched: {
    label: 'On another account’s trunk',
    tone: 'critical',
    detail:
      'The portal has this number under one account and the carrier has it on another account’s trunk. ' +
      'A call on it lands in the trunk’s account on the switch, while every screen here says otherwise. ' +
      'Move it at the carrier, or reassign it here, so the two agree.',
  },
  adoptable: {
    label: 'Unassigned here, and its trunk says whose it is',
    tone: 'critical',
    detail:
      'The portal holds this as spare stock while the trunk it is on at the carrier belongs to an ' +
      'account — and an inbound call on it already lands in that account on the switch. The reconcile ' +
      'assigns these by itself; seeing one here means the account belongs to a different reseller ' +
      'than the number is filed under, which moves who is billed and needs a person.',
  },
  unassignable: {
    label: 'On a trunk that belongs to nobody in particular',
    tone: 'warning',
    detail:
      'On one of your own trunks — the portal created it and knows it — but a platform trunk names no ' +
      'reseller and no account, so nothing here can decide whose the number is. It will not arrive on ' +
      'its own. Claim it to say who is billed for it.',
  },
  unknown_connection: {
    label: 'On a trunk this portal did not create',
    tone: 'warning',
    detail:
      'A trunk made by hand in the carrier’s console. The portal attributes an imported number by the ' +
      'connection it is on and only knows the ones it created, so this number cannot be filed ' +
      'automatically. Claim it below to say whose it is.',
  },
  unattached: {
    label: 'On no trunk at all',
    tone: 'warning',
    detail:
      'Bought at the carrier and never attached to anything. It is being rented and no call on it can ' +
      'reach this switch. Attach it to a trunk at the carrier, then claim it here.',
  },
  importable: {
    label: 'Not imported yet',
    tone: 'warning',
    detail:
      'On a trunk this portal created that names an account or a reseller, so there is somewhere to put ' +
      'it — the reconcile has just not run since it appeared. It arrives within a few minutes on its ' +
      'own, or claim it now.',
  },
  stock: {
    label: 'Held as spare stock',
    tone: 'warning',
    detail:
      'In the inventory under a reseller and given to no account. That is a real state — stock for next ' +
      'month — but it is why the number does not appear on this page while it is scoped to a customer. ' +
      'Use “Assign a spare” inside the account to hand it over.',
  },
};

/**
 * Numbers the carrier holds that this page cannot otherwise account for.
 *
 * This exists because of a question with no answer anywhere else: *the number
 * is on a trunk in Telnyx and it is not on this page — why not?* Every way that
 * happens is silent, and there are four of them; each is named above in the
 * words needed to act on it.
 *
 * The trunk’s own name is what makes it usable. A bare connection id is not
 * something anybody can act on, and “David test trunk” is what they called it
 * in the console ten minutes ago.
 *
 * Absent entirely when everything reconciles, and collapsed when it does not.
 * A panel that is always on screen stops being read.
 */
function AtTheCarrier() {
  const [open, setOpen] = useState(false);
  const [claiming, setClaiming] = useState<CarrierNumber | null>(null);
  const { data, isLoading, error, refetch, isFetching } = useQuery({
    queryKey: ['dids', 'carrier'],
    queryFn: () => api<CarrierReport>('/dids/carrier'),
    // One walk of the carrier's whole inventory, plus a lookup per trunk. Not
    // something to repeat every time the tab regains focus.
    staleTime: 60_000,
    retry: false,
  });

  if (isLoading || error || !data) return null;

  // Not talking to a carrier at all. Said rather than hidden, and said instead
  // of the numbers: NUMBER_PROVIDER defaults to "simulated", so a deployment
  // with a Telnyx key and that variable unset gets a stub owning one invented
  // number -- and a panel headed "at the carrier" listing it looks like an
  // answer. Meanwhile the five-minute reconcile has been doing nothing.
  if (!data.live) {
    return (
      <Card className="mb-4 border-amber-200 bg-amber-50/60 px-5 py-4 dark:border-amber-900 dark:bg-amber-950/30">
        <p className="text-sm font-medium text-amber-900 dark:text-amber-200">
          This portal is not connected to a carrier, so numbers will never import
        </p>
        <p className="mt-1 text-xs leading-relaxed text-amber-800 dark:text-amber-300">
          The number provider is set to <span className="font-mono">{data.provider}</span>. Nothing bought or
          assigned in the carrier’s own console will appear here, and the reconcile that runs every
          five minutes is doing nothing. Set{' '}
          <span className="font-mono">NUMBER_PROVIDER=telnyx</span> in the server’s environment file
          and restart the portal.
        </p>
      </Card>
    );
  }

  const unaccounted = data.numbers.filter((n) => CARRIER_STATES[n.state]);
  if (!unaccounted.length) return null;

  const worst = unaccounted.some((n) => n.state === 'mismatched');
  const byState = Object.keys(CARRIER_STATES)
    .map((state) => ({ state, rows: unaccounted.filter((n) => n.state === state) }))
    .filter((g) => g.rows.length);

  return (
    <Card
      className={cx(
        'mb-4 px-5 py-4',
        worst
          ? 'border-red-200 bg-red-50/60 dark:border-red-900 dark:bg-red-950/30'
          : 'border-amber-200 bg-amber-50/60 dark:border-amber-900 dark:bg-amber-950/30',
      )}
    >
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center justify-between gap-4 text-left"
      >
        <div>
          <p className={cx('text-sm font-medium', worst ? 'text-red-900 dark:text-red-200' : 'text-amber-900 dark:text-amber-200')}>
            {unaccounted.length} number{unaccounted.length === 1 ? '' : 's'} at the carrier
            {unaccounted.length === 1 ? ' is' : ' are'} not on this page
          </p>
          <p className={cx('mt-0.5 text-xs', worst ? 'text-red-800 dark:text-red-300' : 'text-amber-800 dark:text-amber-300')}>
            {byState.map((g) => `${g.rows.length} ${CARRIER_STATES[g.state].label.toLowerCase()}`).join(', ')}
            {' — of '}
            {data.carrier} the carrier holds
          </p>
        </div>
        <span className={cx('shrink-0 text-xs font-medium', worst ? 'text-red-800 dark:text-red-300' : 'text-amber-800 dark:text-amber-300')}>
          {open ? 'Hide' : 'Show'}
        </span>
      </button>

      {/* Asking the carrier again. The list is a minute stale at worst, and
          somebody who has just attached a number in the console wants to see
          it now rather than work out how long to wait. */}
      {open && (
        <div className="mt-3">
          <Button size="sm" disabled={isFetching} onClick={() => refetch()}>
            {isFetching ? 'Asking the carrier…' : 'Check again'}
          </Button>
        </div>
      )}

      {open && (
        <div className="mt-4 space-y-4">
          {byState.map((g) => {
            const meta = CARRIER_STATES[g.state];
            const tone = meta.tone === 'critical'
              ? 'text-red-900 dark:text-red-200'
              : 'text-amber-900 dark:text-amber-200';
            const sub = meta.tone === 'critical'
              ? 'text-red-800 dark:text-red-300'
              : 'text-amber-800 dark:text-amber-300';
            return (
              <div key={g.state}>
                <p className={cx('text-xs font-medium uppercase tracking-wide', tone)}>
                  {meta.label} — {g.rows.length}
                </p>
                <p className={cx('mt-0.5 text-xs leading-relaxed', sub)}>{meta.detail}</p>
                <ul className="mt-2 space-y-1.5">
                  {g.rows.map((n) => (
                    <li key={n.e164} className={cx('flex flex-wrap items-baseline gap-x-2 text-sm', tone)}>
                      <span className="tnum font-medium">{phone(n.e164)}</span>
                      <span className={cx('text-xs', sub)}>
                        {/* The trunk it is on, by the name somebody gave it.
                            An id is not something anybody can act on. */}
                        {n.connection
                          ? n.connection.name
                            ? `on ${n.connection.name}${
                                n.connection.owner_kind === 'platform'
                                  ? ' (a platform trunk)'
                                  : n.connection.owner_kind === 'reseller'
                                    ? ' (a reseller trunk)'
                                    : ''
                              }`
                            : `on a trunk the carrier no longer has (${n.connection.id})`
                          : 'on no trunk'}
                        {n.in_portal && n.reseller_name ? ` · here under ${n.tenant_name ?? n.reseller_name}` : ''}
                      </span>
                      {!n.in_portal && (
                        <Button needs="POST /api/dids/carrier/claim" size="sm" variant="ghost" onClick={() => setClaiming(n)}>
                          Claim
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </div>
      )}

      {claiming && <ClaimNumberModal number={claiming} onClose={() => setClaiming(null)} />}
    </Card>
  );
}

/**
 * Files one carrier number under an owner a person names.
 *
 * One number, one explicit owner, deliberately. The reconcile leaves these
 * alone precisely because it cannot tell whose they are, and an "import
 * everything" button would be the same guess with a nicer surface — on a
 * platform with several resellers that is one of them silently receiving
 * another's numbers and their monthly charge.
 */
function ClaimNumberModal({ number, onClose }: { number: CarrierNumber; onClose: () => void }) {
  const { data: resellers = [] } = useQuery({
    queryKey: ['resellers'],
    queryFn: () => api<{ id: number; name: string }[]>('/resellers'),
  });
  const { data: tenants = [] } = useQuery({
    queryKey: ['tenants'],
    queryFn: () => api<{ id: number; name: string; reseller_id: number; status: string }[]>('/tenants'),
  });
  const [resellerId, setResellerId] = useState('');
  const [tenantId, setTenantId] = useState('');

  const claim = useAction({
    request: () =>
      post('/dids/carrier/claim', {
        e164: number.e164,
        reseller_id: Number(resellerId),
        tenant_id: tenantId ? Number(tenantId) : undefined,
      }),
    invalidate: [['dids'], ['dids', 'carrier']],
    success: `${number.e164} is now in the inventory`,
    onDone: onClose,
  });

  // A cancelled account cannot be given a number, so it is not offered.
  const mine = tenants.filter((t) => String(t.reseller_id) === resellerId && t.status !== 'cancelled');

  return (
    <Modal
      open
      title={`Claim ${phone(number.e164)}`}
      description="Brings the number into the inventory. It arrives unrouted — whose it is and what it rings are two separate decisions."
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!resellerId || claim.isPending} onClick={() => claim.mutate(undefined)}>
            {claim.isPending ? 'Claiming…' : 'Claim'}
          </Button>
        </>
      }
    >
      <ErrorNote error={claim.error} />
      <Field label="Reseller" hint="Who is billed for this number">
        <Select value={resellerId} onChange={(e) => { setResellerId(e.target.value); setTenantId(''); }}>
          <option value="">Choose…</option>
          {resellers.map((r) => (
            <option key={r.id} value={r.id}>{r.name}</option>
          ))}
        </Select>
      </Field>
      <Field
        label="Account"
        hint="Leave blank to hold it as spare stock. Giving it to an account says whose it is, not what it rings."
      >
        <Select value={tenantId} onChange={(e) => setTenantId(e.target.value)} disabled={!resellerId}>
          <option value="">Spare stock</option>
          {mine.map((t) => (
            <option key={t.id} value={t.id}>{t.name}</option>
          ))}
        </Select>
      </Field>
    </Modal>
  );
}

type IdleNumber = {
  id: number;
  e164: string;
  reason: string;
  label: string;
  detail: string;
  tenant_name: string | null;
  monthly_price_cents: number;
  destination: string | null;
};

type IdleReport = {
  groups: { reason: string; label: string; count: number; monthly_cents: number; numbers: IdleNumber[] }[];
  count: number;
  monthly_cents: number;
  total_numbers: number;
  total_monthly_cents: number;
};

/**
 * Numbers being paid for that carry nothing.
 *
 * Every row in the table below is rented monthly whether or not a call ever
 * arrives on it, and nothing on this page has ever said which ones are earning
 * that. The ways a number goes quiet are all silent: a close leaves behind
 * whatever the carrier refused to release, a destination gets deleted, an
 * account is cancelled. None of them raise anything anywhere. Each one keeps
 * invoicing.
 *
 * Leads with the money rather than the count, because the count is a thing you
 * skim and the monthly figure is the thing that gets acted on.
 *
 * Collapsed by default and absent entirely when there is nothing idle: a
 * warning that is always on screen stops being read, and this one is right to
 * ignore on any given day.
 */
function IdleNumbers() {
  const [open, setOpen] = useState(false);
  const { data, isLoading } = useQuery({
    queryKey: ['dids', 'idle'],
    queryFn: () => api<IdleReport>('/dids/idle'),
  });

  if (isLoading || !data || !data.count) return null;

  return (
    <Card className="mb-4 border-amber-200 bg-amber-50/60 px-5 py-4 dark:border-amber-900 dark:bg-amber-950/30">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center justify-between gap-4 text-left"
      >
        <div>
          <p className="text-sm font-medium text-amber-900 dark:text-amber-200">
            {money(data.monthly_cents)} a month on {data.count} number
            {data.count === 1 ? '' : 's'} that carry nothing
          </p>
          <p className="mt-0.5 text-xs text-amber-800 dark:text-amber-300">
            {data.count} of {data.total_numbers} in inventory, out of {money(data.total_monthly_cents)} a month
            {' — '}
            {data.groups.map((g) => `${g.count} ${g.label.toLowerCase()}`).join(', ')}
          </p>
        </div>
        <span className="shrink-0 text-xs font-medium text-amber-800 dark:text-amber-300">
          {open ? 'Hide' : 'Show'}
        </span>
      </button>

      {open && (
        <div className="mt-4 space-y-4">
          {data.groups.map((g) => {
            // "In stock" says the same sentence about every number in it; a
            // dead end says something different about each. So the reason goes
            // under the heading when the whole group shares one, and under the
            // number when it does not -- twelve copies of one line is how a
            // panel teaches people to skim past the part that matters.
            const shared = g.numbers.every((n) => n.detail === g.numbers[0].detail);
            return (
              <div key={g.reason}>
                <p className="text-xs font-medium uppercase tracking-wide text-amber-900 dark:text-amber-200">
                  {g.label} — {g.count}, {money(g.monthly_cents)}/mo
                </p>
                {shared && (
                  <p className="mt-0.5 text-xs leading-relaxed text-amber-800 dark:text-amber-300">
                    {g.numbers[0].detail}
                  </p>
                )}
                <ul className={cx('space-y-1.5', shared ? 'mt-2' : 'mt-1.5')}>
                  {g.numbers.map((n) => (
                    <li key={n.id} className="text-sm text-amber-900 dark:text-amber-200">
                      <span className="tnum font-medium">{phone(n.e164)}</span>
                      <span className="ml-2 text-xs text-amber-800 dark:text-amber-300">
                        {money(n.monthly_price_cents)}/mo
                        {n.tenant_name ? ` · ${n.tenant_name}` : ''}
                      </span>
                      {/* The reason in full. "Not routed" and "points at a
                          mailbox that was deleted" need different things done
                          about them, and a badge cannot tell them apart. */}
                      {!shared && (
                        <p className="text-xs leading-relaxed text-amber-800 dark:text-amber-300">{n.detail}</p>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
          <p className="text-xs leading-relaxed text-amber-800 dark:text-amber-300">
            Nothing here is acted on automatically. Every one of these has a legitimate version — stock held
            for next month, a number parked during a migration — so releasing one stays a decision you make
            per number, and it cannot be undone.
          </p>
        </div>
      )}
    </Card>
  );
}

/**
 * Gives one of the operator's spare numbers to this account.
 *
 * The spare pool is inventory the platform or the reseller holds, not
 * something an account owns -- so it is behind a button that names what it is
 * doing, rather than sitting in the account's own list of numbers where it
 * reads as theirs. Which is how a number bought for one customer and never
 * assigned ended up visible inside every other customer's account.
 */
function AssignSpareModal({
  tenant, onClose, invalidate,
}: {
  tenant: { id: number; name: string };
  onClose: () => void;
  invalidate: any[];
}) {
  const [picked, setPicked] = useState('');

  const { data: spares = [], isLoading } = useQuery({
    queryKey: ['dids', { unassigned: true }],
    queryFn: () => api<Did[]>('/dids?unassigned=true'),
  });

  const assign = useAction({
    request: () => patch(`/dids/${picked}`, { tenant_id: tenant.id }),
    invalidate: [invalidate, ['dids', { unassigned: true }], ['customers'], ['tenants']],
    success: `Assigned to ${tenant.name}`,
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      title={`Give ${tenant.name} a number`}
      description="Numbers you hold that are not assigned to anybody yet"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!picked || assign.isPending} onClick={() => assign.mutate(undefined)}>
            {assign.isPending ? 'Assigning…' : 'Assign'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={assign.error} />
        {isLoading ? (
          <LoadingBlock />
        ) : spares.length ? (
          <Field label="Spare number">
            <Select value={picked} onChange={(e) => setPicked(e.target.value)}>
              <option value="">Choose a number…</option>
              {spares.map((d) => (
                <option key={d.id} value={d.id}>
                  {phone(d.e164)}
                  {d.label ? ` — ${d.label}` : ''}
                </option>
              ))}
            </Select>
          </Field>
        ) : (
          <p className="rounded-lg border border-dashed border-slate-300 px-4 py-6 text-center text-sm text-slate-500 dark:border-neutral-700 dark:text-neutral-400">
            No spare numbers. Buy one, port one in, or add one manually — then it can be given to
            this account.
          </p>
        )}
      </div>
    </Modal>
  );
}

/**
 * What the portal records about a number: who owns it and what it is called.
 *
 * Not an emergency address. A 911 call carries the registered address of the
 * device that dialled -- each device has its own, set wherever the device is
 * shown (Devices, a person's Devices tab, Emergency (E911)). A number has no
 * address, and a field here was one nothing ever read.
 *
 * Not where it rings. That belongs to the thing that answers -- see the note
 * further down.
 */
function RouteModal({ did, onClose, invalidate }: { did: Did; onClose: () => void; invalidate: any[] }) {
  const { isCustomer } = useAuth();
  const { tenants } = useTenant();
  const [form, setForm] = useState({
    label: did.label,
    tenant_id: did.tenant_id,
  });

  const save = useAction({
    request: () => {
      const { tenant_id, ...rest } = form;
      // Customers never send tenant_id -- only their provider can move a number.
      return patch(`/dids/${did.id}`, onlyWhatMay('PATCH /api/dids/:id', isCustomer ? rest : form));
    },
    invalidate: [invalidate, ['dashboard']],
    success: 'Number updated',
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      title={phone(did.e164)}
      description="Who this number belongs to, what to call it, and where it is"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />

        {!isCustomer && (
          <Field
            needs="PATCH /api/dids/:id#tenant_id"
            label="Assigned customer"
            hint="Moving a number to another account leaves it ringing nothing there"
          >
            <Select
              value={form.tenant_id ?? ''}
              onChange={(e) =>
                setForm((f) => ({ ...f, tenant_id: e.target.value ? Number(e.target.value) : null }))
              }
            >
              <option value="">Unassigned (inventory)</option>
              {/* A cancelled account cannot be given a number; one it
                  already holds still shows as where it is. */}
              {tenants.filter((t) => t.status !== 'cancelled' || t.id === form.tenant_id).map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </Select>
          </Field>
        )}

        <Field label="Label">
          <Input value={form.label} onChange={(e) => setForm((f) => ({ ...f, label: e.target.value }))} placeholder="Main line" />
        </Field>

        {/* Where a number rings is not set here.
            It is set on the thing that answers it -- the ring group, the menu,
            the queue, the receptionist -- because that is where somebody is
            standing when they decide it, and it is where they can see what the
            thing does. Two doors onto one setting meant this screen could
            point a number at a menu that the routing screen showed as
            unreachable, and neither said the other had a view. */}
        <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400">
          {did.destination_type === 'unrouted'
            ? 'This number rings nothing yet. Give it to a ring group, menu, queue or receptionist under Call routing.'
            : `Rings ${DEST_LABELS[did.destination_type] ?? did.destination_type} — change that under Call routing.`}
        </p>

        {did.tenant_id && <ScheduleLine type="did" id={did.id} />}

        <p className="text-xs text-slate-500 dark:text-neutral-400">
          Emergency addresses are kept per device, not per number or per person: a 911 call carries the
          registered address of the device that dialled. Set each one under Devices or Emergency (E911).
        </p>
      </div>
    </Modal>
  );
}

/** The two questions the carrier can actually answer. See the note below. */
type SearchMode = 'area' | 'place';

type Available = {
  e164: string;
  city: string;
  state: string;
  setup_cents: number;
  monthly_cents: number;
  reservable: boolean;
  already_held: boolean;
};

/**
 * Buying numbers from the carrier.
 *
 * The only screen in the portal that spends money, so it is built to be hard
 * to do by accident: searching shows what is available and buys nothing, the
 * numbers bought are the ones ticked, and the cost of the selection is on the
 * button that commits it. A carrier that refuses one number of four says so
 * per number rather than failing the lot.
 */
function BuyNumbersModal({ onClose, invalidate }: { onClose: () => void; invalidate: any[] }) {
  const { isSuper } = useAuth();
  const { tenants, current, entered } = useTenant();
  const [mode, setMode] = useState<SearchMode>('area');
  const [areaCode, setAreaCode] = useState('');
  const [locality, setLocality] = useState('');
  const [state, setState] = useState('');
  /**
   * The customer whose PBX this was opened from.
   *
   * Buying a number while working inside an account and then being asked which
   * account it is for is the portal forgetting where you are standing. The
   * answer is on the screen already -- it is in the header -- and the cost of
   * getting it wrong is a number bought onto the wrong customer's bill and
   * pointed at their switch.
   *
   * Still a dropdown, and still changeable: buying spare stock while inside an
   * account is a real thing to want. What changes is which way round the
   * default is.
   */
  /**
   * Which customer these are bought for: the one whose PBX this was opened
   * from, and nothing to choose.
   *
   * There was a dropdown, defaulted to the current account. It asked a
   * question the header already answers, and every other answer in it was a
   * way to buy a number onto the wrong customer's bill. Buying spare stock is
   * still possible -- do it from the platform's own Phone numbers page, where
   * you are inside no account and these land unassigned.
   */
  const buyingFor = entered && current ? current : null;
  const [picked, setPicked] = useState<string[]>([]);
  const [bought, setBought] = useState<{ ok: string[]; failed: { e164: string; reason: string }[] } | null>(null);

  const search = useAction({
    request: () =>
      api<any>(
        `/dids/available${qs({
          area_code: areaCode || undefined,
          locality: locality.trim() || undefined,
          state: state.trim() || undefined,
          limit: 20,
        })}`,
        { envelope: true },
      ),
  });
  const results: Available[] = search.data?.data ?? [];
  const live = search.data?.live === true;

  const runSearch = () => {
    setBought(null);
    search.mutate(undefined);
  };
  // Enter searches from any of the three boxes. Typing an area code and
  // pressing Enter is what everybody does first, and a form that swallows it
  // reads as broken.
  const onEnter = (e: React.KeyboardEvent) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    runSearch();
  };

  const toggle = (e164: string) =>
    setPicked((p) => (p.includes(e164) ? p.filter((x) => x !== e164) : [...p, e164]));

  const selected = results.filter((r) => picked.includes(r.e164));
  const monthly = selected.reduce((n, r) => n + r.monthly_cents, 0);
  const setup = selected.reduce((n, r) => n + r.setup_cents, 0);

  const order = useAction({
    // The envelope, not just `data`. The refusals live beside it in `failed`,
    // and unwrapping to the bought numbers throws away the only record that
    // the carrier would not sell one -- leaving somebody to notice a missing
    // number later, with no reason attached to it.
    request: () =>
      api<any>('/dids/order', {
        method: 'POST',
        envelope: true,
        body: {
          numbers: picked,
          tenant_id: buyingFor ? buyingFor.id : null,
          ...(isSuper && buyingFor ? { reseller_id: buyingFor.reseller_id } : {}),
        },
      }),
    invalidate: [invalidate],
    onDone: (res: any) => {
      // Not closed on success: an order can succeed for three numbers and be
      // refused for the fourth, and closing the dialog would take the only
      // report of that with it.
      setBought({ ok: (res?.data ?? []).map((d: any) => d.e164), failed: res?.failed ?? [] });
      setPicked([]);
    },
  });

  return (
    <Modal
      open
      onClose={onClose}
      wide
      title="Buy phone numbers"
      description={
        buyingFor
          ? `Search the carrier's inventory — these are bought for ${buyingFor.name}`
          : "Search the carrier's inventory. Bought from here they are unassigned stock, "
            + 'because no customer is open.'
      }
      footer={
        <div className="flex w-full items-center justify-between gap-3">
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            {picked.length
              ? `${picked.length} selected — ${money(monthly)}/month${setup ? ` plus ${money(setup)} once` : ''}`
              : 'Nothing selected'}
          </p>
          <div className="flex gap-2">
            <Button onClick={onClose}>{bought ? 'Done' : 'Cancel'}</Button>
            <Button
              variant="primary"
              disabled={!picked.length || order.isPending}
              onClick={() => order.mutate(undefined)}
            >
              {order.isPending
                ? 'Ordering…'
                : picked.length
                  ? `Buy ${picked.length} number${picked.length === 1 ? '' : 's'}`
                  : 'Buy numbers'}
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={search.error} />
        <ErrorNote error={order.error} />

        {/* Whether the next click costs money, said before it is clicked. */}
        {search.data && (
          <div
            className={cx(
              'rounded-lg border px-3 py-2 text-xs',
              live
                ? 'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200'
                : 'border-slate-200 bg-slate-50 text-slate-600 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400',
            )}
          >
            {live
              ? 'These are real numbers from your carrier. Ordering bills your account and cannot be undone.'
              : 'Simulated carrier — these numbers are not real and ordering costs nothing. Connect a carrier (NUMBER_PROVIDER=telnyx) to buy real ones.'}
          </div>
        )}

        {bought && (
          <div className="space-y-2">
            {bought.ok.length > 0 && (
              <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-300">
                <p className="font-medium">
                  {bought.ok.length} number{bought.ok.length === 1 ? '' : 's'} added to inventory
                </p>
                <p className="mt-1 tnum">{bought.ok.map(phone).join(', ')}</p>
              </div>
            )}
            {bought.failed.length > 0 && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/50 dark:text-red-300">
                <p className="font-medium">The carrier would not sell:</p>
                <ul className="mt-1 list-disc space-y-0.5 pl-5">
                  {bought.failed.map((f) => (
                    <li key={f.e164}>
                      <span className="tnum">{phone(f.e164)}</span> — {f.reason}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        {/* The button is deliberately not inside a Field. Field renders a
            <label>, and a button inside a label takes the label's text as its
            accessible name -- so a screen reader announces an unnamed button
            and the visible word "Search" is never read. */}
        <div className="flex flex-wrap items-start gap-4">
          {/* One question at a time.
              Three boxes side by side asked somebody to work out which
              combination the carrier honours, and the honest answer is that
              they are alternatives: an area code narrows to a numbering plan,
              a town narrows to a place, and sending both is a filter that
              usually matches nothing. So it is a choice, and only the boxes
              belonging to it are on screen. */}
          <Field label="Search by" className="w-40">
            <Select
              value={mode}
              onChange={(e) => {
                setMode(e.target.value as SearchMode);
                // Whatever was typed under the other question is not part of
                // this one, and leaving it behind sends a filter nobody can
                // see with the next search.
                setAreaCode('');
                setLocality('');
                setState('');
              }}
            >
              <option value="area">Area code</option>
              <option value="place">Town and state</option>
            </Select>
          </Field>

          {mode === 'area' ? (
            <Field label="Area code" hint="Three digits" className="w-32">
              <Input
                value={areaCode}
                onChange={(e) => setAreaCode(e.target.value.replace(/\D/g, '').slice(0, 3))}
                onKeyDown={onEnter}
                placeholder="216"
              />
            </Field>
          ) : (
            <>
              {/* A town and a state, and deliberately no ZIP: the carrier has
                  no postal-code filter, and a box that quietly searched on
                  something else would return numbers that read as local and
                  are not. */}
              <Field label="Town" hint="As the carrier spells it" className="w-48">
                <Input
                  value={locality}
                  onChange={(e) => setLocality(e.target.value)}
                  onKeyDown={onEnter}
                  placeholder="Cleveland"
                />
              </Field>
              <Field label="State" hint="Two letters" className="w-24">
                <Input
                  value={state}
                  onChange={(e) =>
                    setState(e.target.value.replace(/[^A-Za-z]/g, '').slice(0, 2).toUpperCase())
                  }
                  onKeyDown={onEnter}
                  placeholder="OH"
                />
              </Field>
            </>
          )}
          <Button
            className="mt-[1.375rem]"
            disabled={search.isPending}
            onClick={runSearch}
          >
            {search.isPending ? 'Searching…' : 'Search'}
          </Button>
        </div>

        {results.length > 0 && (
          <div className="max-h-72 overflow-y-auto rounded-lg border border-slate-200 dark:border-neutral-800">
            {results.map((r) => (
              <label
                key={r.e164}
                className={cx(
                  'flex items-center gap-3 border-b border-slate-100 px-3 py-2 text-sm last:border-0 dark:border-neutral-900',
                  r.already_held ? 'opacity-50' : 'cursor-pointer hover:bg-slate-50 dark:hover:bg-neutral-900',
                )}
              >
                <input
                  type="checkbox"
                  disabled={r.already_held || !r.reservable}
                  checked={picked.includes(r.e164)}
                  onChange={() => toggle(r.e164)}
                  className="h-4 w-4 rounded border-slate-300 text-brand-600 focus:ring-brand-500"
                />
                <span className="tnum font-medium text-slate-900 dark:text-neutral-100">{phone(r.e164)}</span>
                <span className="text-slate-500 dark:text-neutral-400">
                  {[r.city, r.state].filter(Boolean).join(', ')}
                </span>
                <span className="ml-auto tnum text-slate-600 dark:text-neutral-300">
                  {money(r.monthly_cents)}/mo
                  {r.setup_cents > 0 && ` + ${money(r.setup_cents)}`}
                </span>
                {/* A number in inventory is not for sale to anybody. Shown
                    greyed rather than filtered out, so a search that seems to
                    be missing something explains why. */}
                {r.already_held && <Badge tone="neutral">already yours</Badge>}
              </label>
            ))}
          </div>
        )}

        {search.data && results.length === 0 && (
          <p className="text-sm text-slate-500 dark:text-neutral-400">
            The carrier has nothing available in {areaCode || 'that area'}. Try another area code.
          </p>
        )}
      </div>
    </Modal>
  );
}

function AddNumberModal({ onClose, invalidate }: { onClose: () => void; invalidate: any[] }) {
  const { isSuper } = useAuth();
  const { tenants } = useTenant();
  const [form, setForm] = useState({ e164: '', label: '', tenant_id: '', monthly_price_cents: 100 });

  const create = useAction({
    request: () =>
      post('/dids', {
        ...form,
        tenant_id: form.tenant_id ? Number(form.tenant_id) : null,
        ...(isSuper && tenants[0] ? { reseller_id: tenants.find((t) => String(t.id) === form.tenant_id)?.reseller_id } : {}),
      }),
    invalidate: [invalidate],
    success: 'Number added to inventory',
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      title="Add a phone number"
      description="Numbers live in your inventory until you assign them to a customer"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={create.isPending} onClick={() => create.mutate(undefined)}>
            Add number
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={create.error} />
        <Field label="Number (E.164)" hint="e.g. +12165550199">
          <Input value={form.e164} onChange={(e) => setForm((f) => ({ ...f, e164: e.target.value }))} placeholder="+1" />
        </Field>
        <Field label="Label">
          <Input value={form.label} onChange={(e) => setForm((f) => ({ ...f, label: e.target.value }))} />
        </Field>
        <Field label="Assign to customer" hint="Leave unassigned to keep it as spare inventory">
          <Select value={form.tenant_id} onChange={(e) => setForm((f) => ({ ...f, tenant_id: e.target.value }))}>
            <option value="">Unassigned</option>
            {tenants.filter((t) => t.status !== 'cancelled').map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Monthly price (cents)">
          <Input
            type="number"
            value={form.monthly_price_cents}
            onChange={(e) => setForm((f) => ({ ...f, monthly_price_cents: Number(e.target.value) }))}
          />
        </Field>
      </div>
    </Modal>
  );
}

/**
 * What a called party actually sees for this number.
 *
 * Four states, and only one of them means "done". The two worth showing
 * loudly are the ones somebody has to act on: a name typed in and never
 * published reaches nobody, and a rejected listing has a reason attached
 * that is the only part anybody can do something about.
 */
function CnamCell({ did }: { did: Did }) {
  // Nothing asked for and nothing live. Covers the flag that used to exist on
  // its own, before it meant anything: a number marked CNAM-enabled with no
  // name behind it is not listed, whatever the flag says.
  if (!did.wanted && !did.live) {
    return <span className="text-xs text-slate-400 dark:text-neutral-500">Not listed</span>;
  }
  if (did.rejected) {
    return (
      <div className="max-w-[16rem]" title={did.error}>
        <Badge tone="critical">refused</Badge>
        <p className="mt-0.5 truncate text-xs text-slate-500 dark:text-neutral-400">{did.wanted}</p>
      </div>
    );
  }
  if (did.unsubmitted) {
    return (
      <div title="Typed in here and never published, so no caller sees it">
        <Badge tone="warning">not published</Badge>
        <p className="mt-0.5 text-xs text-slate-500 dark:text-neutral-400">{did.wanted}</p>
      </div>
    );
  }
  if (did.propagating) {
    return (
      <div title="Accepted by the carrier and still reaching the databases that get looked up">
        <Badge tone="info">propagating</Badge>
        <p className="mt-0.5 text-xs text-slate-500 dark:text-neutral-400">
          {did.live ? `${did.live} until it lands` : 'nothing shown yet'} &rarr; {did.wanted}
        </p>
      </div>
    );
  }
  return (
    <div>
      <p className="font-medium text-slate-800 dark:text-neutral-200">{did.live}</p>
      {did.drifted && (
        <p className="text-xs text-amber-600 dark:text-amber-400" title="Edited here and not published">
          unpublished change: {did.wanted}
        </p>
      )}
    </div>
  );
}

/**
 * Editing the published caller name.
 *
 * The screen leads with what callers see right now rather than with the input
 * box, because the question people arrive with is "why does my name still say
 * the old thing" and the answer is nearly always propagation.
 */
function CnamModal({ did, onClose, invalidate }: { did: Did; onClose: () => void; invalidate: any[] }) {
  const [name, setName] = useState(did.wanted ?? '');
  const [enabled, setEnabled] = useState(Boolean(did.cnam_enabled));

  const save = useAction({
    request: () => put(`/caller-id/numbers/${did.id}`, { cnam: name, cnam_enabled: enabled }),
    invalidate: [invalidate, ['caller-id']],
    success: (d: any) =>
      d.cnam_status === 'pending'
        ? 'Sent to the caller name databases — allow 24-72 hours before callers see it'
        : d.cnam_status === 'registered'
          ? // Re-published a name that was already live: nothing is in flight,
            // so promising a 24-72 hour wait would be inventing one.
            `Already published — callers see "${d.cnam_registered}"`
          : 'Caller name listing removed',
    onDone: onClose,
  });

  const refresh = useAction({
    request: () => post(`/caller-id/numbers/${did.id}/refresh`),
    invalidate: [invalidate, ['caller-id']],
    success: (d: any) =>
      d.cnam_status === 'registered'
        ? `Live — callers now see "${d.cnam_registered}"`
        : 'Still propagating; nothing has changed yet',
  });

  const over = name.trim().length - 15;

  return (
    <Modal
      open
      onClose={onClose}
      title={`Caller name for ${phone(did.e164)}`}
      description="The name shown on the handset of whoever you call"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          {did.cnam_status === 'pending' && (
            <Button disabled={refresh.isPending} onClick={() => refresh.mutate(undefined)}>
              {refresh.isPending ? 'Checking…' : 'Check if it is live'}
            </Button>
          )}
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
            {save.isPending ? 'Publishing…' : 'Save and publish'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error || refresh.error} />

        {/* Reality first. The gap between this and the box below is the whole
            reason the two are stored separately. */}
        <div className="rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
          <p className="text-xs uppercase tracking-wide text-slate-500 dark:text-neutral-400">
            Callers currently see
          </p>
          <p className="tnum mt-1 text-lg font-medium text-slate-900 dark:text-neutral-100">
            {did.live || <span className="text-slate-400 dark:text-neutral-500">nothing — the number shows on its own</span>}
          </p>
          {did.propagating && (
            <p className="mt-1 text-xs text-slate-500 dark:text-neutral-400">
              &ldquo;{did.wanted}&rdquo; was sent {did.submitted_at ? `on ${did.submitted_at.slice(0, 10)}` : 'recently'} and is still
              reaching the databases carriers look up. This normally takes 24-72 hours, and some carriers
              cache for longer.
            </p>
          )}
          {did.rejected && (
            <p className="mt-1 rounded border border-red-200 bg-red-50 px-2 py-1.5 text-xs text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
              {did.error}
            </p>
          )}
        </div>

        <Field
          label="Name to publish"
          hint="Up to 15 characters, upper case. Longer names are cut off on the handset, so shorten it yourself and choose where."
        >
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="ACME PLUMBING"
            maxLength={40}
          />
        </Field>
        <p className={cx('text-xs', over > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-slate-500 dark:text-neutral-400')}>
          {over > 0
            ? `${over} character${over === 1 ? '' : 's'} too long — it will be refused rather than silently cut`
            : `${15 - name.trim().length} character${15 - name.trim().length === 1 ? '' : 's'} left`}
        </p>

        <Toggle
          checked={enabled}
          onChange={setEnabled}
          label="Publish a name for this number"
        />
        <p className="text-xs text-slate-500 dark:text-neutral-400">
          Off, the listing is withdrawn and calls from this number show the number alone, or whatever the
          far end's carrier has on file.
        </p>

        <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs text-slate-600 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400">
          The name is not sent with your calls. In North America the carrier on the other end looks your
          number up in a shared database and shows what it finds — which is why this is published rather
          than simply set, and why it takes a day or two to take effect everywhere.
        </p>
      </div>
    </Modal>
  );
}
