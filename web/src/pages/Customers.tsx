import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, download } from '../lib/api';
import { useAuth } from '../lib/auth';
import { may, onlyWhatMay } from '../lib/may';
import { useTenant } from '../lib/tenant';
import { useReseller } from '../lib/reseller';
import { del, patch, post, useAction } from '../lib/hooks';
import { dateTime, money, number, ordinal, phone } from '../lib/format';
import { TaxPlaceFields } from '../components/tax-surcharges';
import { TaxExemptionPanel } from '../components/tax-exemption';
import {
  AccountStatus, CancelAccountModal, ContractBadge, contractEndingSoon, outOfTerm, ReactivateAccountModal, type AccountRecord,
} from '../components/account-closure';
import { zoneLabel, zonesFor } from '../lib/timezones';
import { KycSection } from '../components/kyc';
import { TollGuardSection } from '../components/toll-guard';
import { ChatAllowed } from '../components/chat/settings';
import {
  Badge, Button, Card, Column, cx, DataTable, ErrorNote, Field, Input, LoadingBlock, Modal,
  PageHeader, Select, useToast,
  PasswordField, Toggle,
} from '../components/ui';

type Tenant = AccountRecord & {
  id: number;
  name: string;
  slug: string;
  status: string;
  reseller_id: number;
  reseller_name: string;
  plan_id: number | null;
  default_plan_name: string | null;
  extension_count: number;
  did_count: number;
  user_count: number;
  subscribed_users: number;
  /** People holding a plan, against the limit -- null limit means none. */
  subscriptions_held?: number;
  max_subscriptions?: number | null;
  mrr_cents: number;
  balance_due_cents: number;
  /** Outgoing calls refused for non-payment; emergency numbers still connect. */
  calling_restricted?: number;
  spend_blocked_at?: string | null;
  /** What the mail server said refusing the billing address, while it still does. */
  billing_bounce?: string | null;
  billing_bounce_kind?: string | null;
  billing_email: string;
  phone: string;
  address: string;
  /** Two-letter state. Decides the tax on the invoice and on the account's calls. */
  billing_state?: string;
  billing_county?: string;
  billing_city?: string;
  /** The day service began, YYYY-MM-DD. Its day of the month is the billing day. */
  service_start?: string | null;
  /** The account's zone: what its desk phones show and its hours run in. */
  timezone?: string;
  max_channels: number;
  telnyx_connection_id?: string;
  /** Whether this account's calls may carry protected health information. */
  phi_mode?: boolean | number;
  /** Where the account may dial. Both off until somebody upstream turns them on. */
  international_enabled?: boolean | number;
  premium_enabled?: boolean | number;
};

/** Who accepted, as the server reports it for one document on one account. */
type Accepted = { accepted_at: string; name: string; email: string; typed_name: string; source: string; version: string } | null;

/** Per account: the current 911 notice and the published terms, accepted or not. */
type Acknowledgements = {
  notice: { version: string; dated: string } | null;
  terms: { version: string; published_at: string } | null;
  accounts: {
    tenant_id: number;
    notice: Accepted;
    notice_earlier: Accepted;
    people: { total: number; read: number };
    terms: Accepted;
  }[];
};

/** One cell: accepted, when and by whom -- or not, and whether ever. */
function AcceptedCell({ accepted, earlier }: { accepted: Accepted; earlier?: Accepted }) {
  if (accepted) {
    return (
      <div title={`${accepted.name || accepted.typed_name} <${accepted.email}> typed “${accepted.typed_name}”`}>
        <Badge tone="good">Accepted</Badge>
        <p className="mt-0.5 text-xs text-slate-500 dark:text-neutral-400">
          {dateTime(accepted.accepted_at)} · {accepted.source === 'portal' ? accepted.name || accepted.typed_name : 'on the quote'}
        </p>
      </div>
    );
  }
  return (
    <div>
      <Badge tone="warning">Not yet</Badge>
      <p className="mt-0.5 text-xs text-slate-500 dark:text-neutral-400">
        {earlier ? `Accepted version ${earlier.version} before it changed` : `Asked at their next sign-in`}
      </p>
    </div>
  );
}

export function Customers() {
  const { isPlatform: isSuper, user } = useAuth();
  // The acceptance record is for reseller administrators and platform staff;
  // the server refuses a reseller technician, so do not ask or offer it.
  const canSeeAcks = user?.role !== 'reseller_tech';
  const { open } = useTenant();
  const toast = useToast();
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Tenant | null>(null);
  const [closing, setClosing] = useState<Tenant | null>(null);
  const [cancelling, setCancelling] = useState<Tenant | null>(null);
  const [reactivating, setReactivating] = useState<Tenant | null>(null);
  const [search, setSearch] = useState('');
  // Cancelled accounts are kept for years, so left in the list they would
  // slowly outnumber the customers somebody is actually working on. Hidden
  // unless asked for; a search still finds one by name.
  const [showCancelled, setShowCancelled] = useState(false);
  const [contracts, setContracts] = useState<'' | 'ending' | 'out'>('');
  // Arriving from a reseller: their book, not the whole platform. Held in the
  // URL rather than in state so the link is shareable and the back button
  // does what it looks like it does.
  const [params] = useSearchParams();
  const resellerFilter = params.get('reseller') ? Number(params.get('reseller')) : null;
  // The operator inside a reseller sees that reseller's accounts whatever the
  // address says: the server narrows every list while they are in there.
  const viewing = useReseller();

  const { data: tenants = [], isLoading } = useQuery({
    queryKey: ['tenants'],
    queryFn: () => api<Tenant[]>('/tenants'),
  });

  // Whether each account has accepted the current 911 notice (and the
  // service terms, once published). Its own request, so the account list is
  // never held up or changed by it.
  const { data: acks } = useQuery({
    queryKey: ['legal-accounts'],
    queryFn: () => api<Acknowledgements>('/legal/accounts'),
    enabled: canSeeAcks,
  });
  const ackFor = new Map((acks?.accounts ?? []).map((a) => [a.tenant_id, a]));

  const rows = tenants.filter(
    (t) =>
      (!search || t.name.toLowerCase().includes(search.toLowerCase())) &&
      (resellerFilter === null || t.reseller_id === resellerFilter) &&
      (contracts !== 'ending' || contractEndingSoon(t)) &&
      (contracts !== 'out' || outOfTerm(t)) &&
      (showCancelled || search || t.status !== 'cancelled'),
  );
  const book = tenants.filter((t) => resellerFilter === null || t.reseller_id === resellerFilter);
  const endingCount = book.filter(contractEndingSoon).length;
  const outCount = book.filter(outOfTerm).length;
  const cancelledCount = tenants.filter(
    (t) => t.status === 'cancelled' && (resellerFilter === null || t.reseller_id === resellerFilter),
  ).length;

  const resellerName =
    resellerFilter === null
      ? (viewing.current?.name ?? null)
      : (tenants.find((t) => t.reseller_id === resellerFilter)?.reseller_name ?? viewing.current?.name ?? null);

  const columns: Column<Tenant>[] = [
    {
      key: 'name',
      header: 'Account',
      render: (t) => (
        <div>
          <p className="font-medium text-slate-900 dark:text-neutral-100">{t.name}</p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            {t.slug}
            {isSuper && ` · ${t.reseller_name}`}
          </p>
          {(t.calling_restricted || t.spend_blocked_at || t.billing_bounce) && (
            <p className="mt-1 flex flex-wrap gap-1">
              {Boolean(t.calling_restricted) && <Badge tone="critical">calls out restricted</Badge>}
              {t.spend_blocked_at && <Badge tone="critical" title="Past its daily limit on outside calls: see Edit">calls out stopped</Badge>}
              {t.billing_bounce && <Badge tone="warning" title={t.billing_bounce}>{t.billing_bounce_kind === 'complaint' ? 'billing email marked as spam' : 'billing email is bouncing'}</Badge>}
            </p>
          )}
        </div>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      render: (t) => (
        <div className="space-y-1">
          <AccountStatus tenant={t} />
          <ContractBadge tenant={t} />
        </div>
      ),
    },
    {
      key: 'plan', header: 'Default plan',
      render: (t) => t.default_plan_name ?? <span className="text-xs text-slate-400">none set</span>,
    },
    {
      key: 'subs', header: 'Subscriptions', align: 'right',
      // Against the limit when there is one: "4 of 5" says at a glance who
      // is about to ring asking for a seat.
      render: (t) =>
        t.subscriptions_held ? (
          <span
            className={cx('tnum', t.max_subscriptions != null && t.subscriptions_held >= t.max_subscriptions && 'font-medium text-amber-700 dark:text-amber-400')}
            title={t.max_subscriptions != null ? `${t.subscriptions_held} of ${t.max_subscriptions} allowed` : 'No limit set'}
          >
            {t.subscriptions_held}
            {t.max_subscriptions != null && <span className="text-xs text-slate-400"> / {t.max_subscriptions}</span>}
          </span>
        ) : (
          <span className="text-xs text-amber-600 dark:text-amber-400">
            nobody{t.max_subscriptions != null ? ` / ${t.max_subscriptions}` : ''}
          </span>
        ),
    },
    { key: 'mrr', header: 'MRR', align: 'right', render: (t) => <span className="tnum">{money(t.mrr_cents)}</span> },
    { key: 'ext', header: 'Lines', align: 'right', render: (t) => <span className="tnum">{t.extension_count}</span> },
    { key: 'did', header: 'Numbers', align: 'right', render: (t) => <span className="tnum">{t.did_count}</span> },
    {
      key: 'due',
      header: 'Balance',
      align: 'right',
      render: (t) =>
        t.balance_due_cents ? (
          <span className="tnum font-medium text-amber-700 dark:text-amber-400">{money(t.balance_due_cents)}</span>
        ) : (
          <span className="text-xs text-slate-400">paid</span>
        ),
    },
    {
      key: 'notice',
      header: '911 notice',
      render: (t) => {
        const a = ackFor.get(t.id);
        if (!acks?.notice || !a) return <span className="text-xs text-slate-400">—</span>;
        return (
          <div>
            <AcceptedCell accepted={a.notice} earlier={a.notice_earlier} />
            {a.people.total > 1 && (
              <p className="text-[11px] text-slate-400 dark:text-neutral-500">
                {a.people.read} of {a.people.total} people have read it
              </p>
            )}
          </div>
        );
      },
    },
    // Only once there are terms to accept. Until the operator publishes a
    // version nobody is asked, and a column of "not yet" would say otherwise.
    ...(acks?.terms
      ? [
          {
            key: 'terms',
            header: 'Terms',
            render: (t: Tenant) => {
              const a = ackFor.get(t.id);
              return a ? <AcceptedCell accepted={a.terms} /> : <span className="text-xs text-slate-400">—</span>;
            },
          } as Column<Tenant>,
        ]
      : []),
    {
      key: 'actions',
      header: '',
      align: 'right',
      render: (t) => (
        <div className="flex justify-end gap-1.5">
          {/* Into their phone system, in a tab of its own. That tab is that
              customer's -- its header says so, Leave closes it -- and this
              one stays the console, which is what makes "which account am I
              changing?" answerable by looking rather than remembering. */}
          <Button
            variant="primary"
            size="sm"
            title="Opens in a new tab"
            onClick={() => {
              open(t.id, '/users');
              toast(`${t.name} opened in a new tab`, 'info');
            }}
          >
            Open phone system
          </Button>
          <Button needs="PATCH /api/tenants/:id" size="sm" onClick={() => setEditing(t)}>
            Edit
          </Button>
          {/* Cancelling is how a customer leaves: service stops and the
              records stay. Reactivating undoes it. */}
          {t.status === 'cancelled' ? (
            <Button needs="POST /api/tenants/:id/reactivate" size="sm" onClick={() => setReactivating(t)}>
              Reactivate
            </Button>
          ) : (
            <Button needs="POST /api/tenants/:id/cancel" size="sm" variant="ghost" onClick={() => setCancelling(t)}>
              Cancel account
            </Button>
          )}
          {/* Ghost, and last. Deleting is for an account opened by mistake:
              one with invoices, payments or call records is refused and
              cancelled instead, and the dialog behind this says which it is
              before anybody types a name. */}
          <Button needs="DELETE /api/tenants/:id" size="sm" variant="ghost" onClick={() => setClosing(t)}>
            Delete
          </Button>
        </div>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title={resellerName ? `${resellerName} — customers` : 'Customer accounts'}
        subtitle={
          // A filtered list that says "every account on the platform" is a
          // list that lies about what it is showing.
          resellerName
            ? `The accounts ${resellerName} sells and supports`
            : isSuper
              ? 'Every account on the platform, across all resellers'
              : 'The customers you sold and support'
        }
        actions={
          <>
            {/* Out of this reseller and back to the list of all of them. It
                used to link to this same page without the filter -- but the
                operator is still inside the reseller then, the server still
                narrows the list to it, and the button did nothing anybody
                could see. Leaving is what makes the rest of the platform
                visible, and the list of resellers is where that starts. */}
            {isSuper && (resellerFilter !== null || viewing.viewing) && (
              <Link to="/resellers" onClick={() => viewing.leave()}>
                <Button>Show all resellers</Button>
              </Link>
            )}
            <Input placeholder="Search accounts" value={search} onChange={(e) => setSearch(e.target.value)} className="w-56" />
            {/* Only when some account has a term to look at. */}
            {(endingCount > 0 || outCount > 0 || contracts) && (
              <div className="w-56">
                <Select value={contracts} onChange={(e) => setContracts(e.target.value as '' | 'ending' | 'out')} aria-label="Contracts">
                  <option value="">Every contract</option>
                  <option value="ending">Term up within 90 days ({endingCount})</option>
                  <option value="out">Out of term ({outCount})</option>
                </Select>
              </div>
            )}
            {cancelledCount > 0 && (
              <label className="flex items-center gap-2 text-sm text-slate-600 dark:text-neutral-400">
                <input type="checkbox" checked={showCancelled} onChange={(e) => setShowCancelled(e.target.checked)} />
                Show cancelled ({cancelledCount})
              </label>
            )}
            {/* The record the 911 rules ask to be kept, per account, and
                every acceptance one per line. */}
{canSeeAcks && (
              <>
            <Button needs="GET /api/legal/accounts.csv"
              title="Whether each account accepted the current 911 notice and the service terms, and who did"
              onClick={() =>
                download('/legal/accounts.csv', '911-acknowledgements.csv').catch((err) =>
                  toast(err?.message ?? 'Could not download the list', 'critical'),
                )
              }
            >
              911 acknowledgements (CSV)
            </Button>
            <Button needs="GET /api/legal/acceptances.csv"
              variant="ghost"
              title="Every acceptance ever recorded, one per line, including accounts since closed"
              onClick={() =>
                download('/legal/acceptances.csv', 'acceptances.csv').catch((err) =>
                  toast(err?.message ?? 'Could not download the record', 'critical'),
                )
              }
            >
              Every acceptance
            </Button>
              </>
            )}
            <Button needs="POST /api/tenants" variant="primary" onClick={() => setCreating(true)}>
              New customer
            </Button>
          </>
        }
      />

      <div className="mb-6 grid gap-4 sm:grid-cols-4">
        {[
          { label: 'Accounts', value: number(tenants.length) },
          { label: 'Active', value: number(tenants.filter((t) => t.status === 'active').length) },
          { label: 'Subscribed users', value: number(tenants.reduce((s, t) => s + (t.subscribed_users ?? 0), 0)) },
          {
            label: 'Owed to you',
            value: money(tenants.reduce((s, t) => s + (t.balance_due_cents ?? 0), 0)),
          },
        ].map((s) => (
          <Card key={s.label} className="px-4 py-3">
            <p className="text-xs text-slate-500 dark:text-neutral-400">{s.label}</p>
            <p className="tnum mt-1 text-xl font-semibold text-slate-900 dark:text-neutral-50">{s.value}</p>
          </Card>
        ))}
      </div>

      <Card>
        {isLoading ? (
          <LoadingBlock />
        ) : (
          <DataTable columns={columns} rows={rows} rowKey={(t) => t.id} empty="No customer accounts yet" paginate="customers" />
        )}
      </Card>

      {(creating || editing) && (
        <CustomerModal
          tenant={editing}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
        />
      )}

      {closing && (
        <CloseAccountModal
          tenant={closing}
          onClose={() => setClosing(null)}
          onCancelInstead={() => {
            setCancelling(closing);
            setClosing(null);
          }}
        />
      )}
      {cancelling && <CancelAccountModal tenant={cancelling} onClose={() => setCancelling(null)} />}
      {reactivating && <ReactivateAccountModal tenant={reactivating} onClose={() => setReactivating(null)} />}
    </>
  );
}

/**
 * Deleting an account.
 *
 * For an account opened by mistake. One with invoices, payments, call records
 * or a signed acceptance has records that must be kept, so the server refuses
 * it and this dialog says so before anybody types anything -- offering Cancel
 * instead. A cancelled account past its retention period can be purged by the
 * platform's super administrator through the same dialog.
 *
 * Everything under a customer goes: their people, extensions, handsets,
 * mailboxes, and -- the part nobody expects -- their call records and
 * invoices. So the dialog counts them before asking, rather than after.
 *
 * Their numbers do not go. Those are the reseller's, bought and billed for
 * whatever this portal does, and they return to stock. Saying so is half the
 * point of the screen: otherwise somebody closing an account cannot tell
 * whether they have just released twelve numbers or kept paying for them.
 *
 * The confirmation is the account's name, typed. A checkbox is the same click
 * as the button beside it, and this one cannot be undone.
 */
function CloseAccountModal({
  tenant, onClose, onCancelInstead,
}: { tenant: Tenant; onClose: () => void; onCancelInstead: () => void }) {
  const [typed, setTyped] = useState('');
  const toast = useToast();

  const { data, isLoading } = useQuery({
    queryKey: ['tenant-deletion', tenant.id],
    queryFn: () => api<any>(`/tenants/${tenant.id}/deletion`),
  });

  /**
   * A 200 here does not mean all of it happened.
   *
   * The carrier can refuse to release a number -- mid-port, or inside a bundle
   * -- and refuse to remove a connection that still has one on it. Both leave
   * something real behind: a number still being invoiced every month, or a
   * live route into a switch that no longer has a context to answer with. The
   * account is gone from this list either way, so this toast is the last place
   * anybody will be told.
   */
  const leftovers = (res: any) =>
    [
      res?.numbers_kept?.length && `${res.numbers_kept.length} number(s) still billed at the carrier`,
      res?.numbers_stuck?.length && `${res.numbers_stuck.length} number(s) stuck on a connection`,
      res?.connections_kept?.length && `${res.connections_kept.length} carrier connection(s) left behind`,
      res?.e911_left_at_carrier?.length &&
        `${res.e911_left_at_carrier.length} 911 registration(s) still at the carrier (their ids are in the audit log)`,
    ].filter(Boolean) as string[];

  const close = useAction({
    request: () => del(`/tenants/${tenant.id}`, { confirm: typed }),
    invalidate: [['tenants'], ['dids'], ['dashboard']],
    success: (res: any) => {
      const left = leftovers(res);
      return left.length ? `${tenant.name} deleted — ${left.join(', ')}` : `${tenant.name} deleted`;
    },
    tone: (res: any) => (leftovers(res).length ? 'warning' : 'good'),
    onDone: onClose,
  });

  const matches = typed.trim() === tenant.name;
  // Refused, and why: records that have to be kept, or a purge that is not
  // this person's or not yet due. Asked before the name is typed.
  const refused = data && data.deletable === false;
  const purging = data && !refused && (data.records_kept?.length ?? 0) > 0;

  return (
    <Modal
      open
      onClose={onClose}
      title={purging ? `Purge ${tenant.name}` : `Delete ${tenant.name}`}
      description={refused ? 'This account has records that must be kept' : 'This cannot be undone'}
      footer={
        refused ? (
          <>
            <Button onClick={onClose}>Close</Button>
            {tenant.status !== 'cancelled' && (
              <Button variant="primary" onClick={onCancelInstead}>
                Cancel the account instead
              </Button>
            )}
          </>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button
              variant="danger"
              disabled={!matches || close.isPending}
              onClick={() => {
                if (!matches) return toast('Type the account name to confirm', 'critical');
                close.mutate(undefined);
              }}
            >
              {close.isPending ? 'Deleting…' : purging ? 'Purge this account and its records' : 'Delete this account'}
            </Button>
          </>
        )
      }
    >
      {isLoading || !data ? (
        <LoadingBlock />
      ) : refused ? (
        <div className="space-y-3 text-sm text-slate-600 dark:text-neutral-400">
          <p>{data.refusal}</p>
          <ul className="space-y-0.5">
            {data.records_kept.map((d: any) => (
              <li key={d.name} className="flex justify-between">
                <span>{d.label}</span>
                <span className="tnum">{number(d.count)}</span>
              </li>
            ))}
          </ul>
          {tenant.status !== 'cancelled' && (
            <p>
              Cancelling stops its service and its sign-ins, keeps its numbers with it until you release or port
              them, and keeps these records. It can be reactivated.
            </p>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          <ErrorNote error={close.error} />

          {purging && (
            <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-900 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">
              This account was cancelled and its records have been kept for the retention period. Purging
              destroys its invoices, payments and call records for good. Records of who accepted the 911 notice
              or the terms are kept regardless.
            </p>
          )}

          <div>
            <p className="text-sm font-medium text-slate-900 dark:text-neutral-100">Deleted for good</p>
            {data.destroys.length ? (
              <ul className="mt-1.5 space-y-0.5">
                {data.destroys.map((d: any) => (
                  <li key={d.name} className="flex justify-between text-sm text-slate-600 dark:text-neutral-400">
                    <span>{d.label}</span>
                    <span className="tnum">{number(d.count)}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-1 text-sm text-slate-500 dark:text-neutral-400">
                Nothing has been set up on this account yet.
              </p>
            )}
          </div>

          {/*
            Listed in full, not counted. Every other line on this page is a
            row in a database that a backup would bring back; these are phone
            numbers going back to the carrier's pool, where somebody else can
            buy them within minutes. A count is a thing you skim.
          */}
          {data.numbers_released.length > 0 && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 dark:border-red-900 dark:bg-red-950/40">
              <p className="text-sm font-medium text-red-900 dark:text-red-200">
                Given back to {data.provider === 'telnyx' ? 'Telnyx' : 'the carrier'} — {data.numbers_released.length}{' '}
                number{data.numbers_released.length === 1 ? '' : 's'}, permanently
              </p>
              <p className="mt-1 font-mono text-xs leading-relaxed text-red-800 dark:text-red-300">
                {data.numbers_released.map((n: any) => phone(n.e164)).join(', ')}
              </p>
              <p className="mt-1.5 text-xs leading-relaxed text-red-800 dark:text-red-300">
                Billing stops. You cannot get these back — they return to the carrier's pool and anybody can
                buy them.
              </p>
            </div>
          )}

          {data.connection_id && (
            <p className="rounded-lg bg-slate-50 px-3 py-2.5 text-xs leading-relaxed text-slate-600 dark:bg-neutral-900 dark:text-neutral-400">
              Their SIP connection ({data.connection_id}) is removed once its numbers are off it. Any number
              attached to it that this portal does not know about goes with them. A number the carrier will
              not release — one mid-port, say — is taken off the connection instead and kept in stock, so it
              stays on your bill until you deal with it.
            </p>
          )}

          <Field label={`Type ${tenant.name} to confirm`}>
            <Input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={tenant.name} />
          </Field>
        </div>
      )}
    </Modal>
  );
}

/** The table of rates came with estimates in it. Said where an account is put in a state, and refuses nothing. */
function TaxUnchecked({ rate, canFix }: { rate?: { name: string; checked?: boolean }; canFix: boolean }) {
  if (!rate || rate.checked !== false) return null;
  return (
    <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-200">
      The tax for {rate.name} is an estimate nobody has checked. Invoices are made on it all the same.{' '}
      {canFix ? <Link to="/tax" className="font-medium underline">Check it under Tax rates</Link> : 'Ask the platform before you rely on it.'}
    </p>
  );
}

function CustomerModal({ tenant, onClose }: { tenant: Tenant | null; onClose: () => void }) {
  const { user, isSuper, isPlatform, canPrice } = useAuth();
  const viewing = useReseller();
  const [form, setForm] = useState<any>(
    tenant ?? {
      name: '',
      // Created from inside a reseller, the account is theirs. The field
      // stays on the form, already answered.
      ...(viewing.current ? { reseller_id: viewing.current.id } : {}),
      status: 'active',
      plan_id: '',
      billing_email: '',
      phone: '',
      address: '',
      billing_state: '',
      billing_county: '',
      billing_city: '',
      max_channels: 20,
      max_subscriptions: '',
      phi_mode: false,
      telnyx_connection_id: '',
      admin_email: '',
      admin_name: '',
      admin_password: '',
    },
  );
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));

  const { data: states = [] } = useQuery({
    queryKey: ['tax-rates-brief'],
    queryFn: () => api<any[]>('/platform/tax-rates'),
    enabled: may('GET /api/platform/tax-rates'),
  });

  // Generating is safe to press twice: the server returns the existing
  // connection untouched rather than making a second one, which would be two
  // places this account's calls could arrive.
  const makeConnection = useAction({
    request: () => post(`/tenants/${tenant?.id}/telnyx-connection`, {}),
    invalidate: [['customers'], ['tenants']],
    success: 'Connection ready',
    onDone: (data: any) => set({ telnyx_connection_id: data?.telnyx_connection_id ?? '' }),
  });

  // Also safe to press twice: a customer split across two carrier connections
  // has their numbers on one and their switch registering to the other.
  const makeTrunk = useAction({
    // envelope: the state, the warning and the connection this trunk gave the
    // account all sit beside `data`, and unwrapping dropped every one of them.
    request: () => api(`/tenants/${tenant?.id}/trunk`, { method: 'POST', body: {}, envelope: true }),
    invalidate: [['trunks'], ['tenants'], ['customers']],
    // The trunk's connection is this account's connection, so the field above
    // fills in as soon as the trunk exists rather than staying empty until
    // somebody presses Generate and makes a second one.
    onDone: (res: any) => res?.connection && set({ telnyx_connection_id: res.connection }),
    success: (res: any) =>
      res?.warning
        ? res.warning
        : res?.state === 'existing'
          ? 'This account already has its own trunk'
          : 'Trunk provisioned for this account',
  });

  const { data: plans = [] } = useQuery({ queryKey: ['plans'], queryFn: () => api<any[]>('/billing/plans') });
  const { data: resellers = [] } = useQuery({
    queryKey: ['resellers'],
    queryFn: () => api<any[]>('/resellers'),
    enabled: isPlatform,
  });

  const save = useAction({
    request: (body: any) =>
      tenant
        ? patch(`/tenants/${tenant.id}`, onlyWhatMay('PATCH /api/tenants/:id', body))
        : // envelope, because what happened to the trunk sits beside the
          // account rather than inside it -- and api() unwraps `data` by
          // default, which threw the trunk away and made every one of the
          // messages below read "Customer account created" however the
          // carrier half went.
          api('/tenants', { method: 'POST', body: { ...body, plan_id: body.plan_id || null }, envelope: true }),
    invalidate: [['tenants'], ['customers'], ['dashboard'], ['trunks']],
    // What happened to the account's carrier trunk, said here.
    //
    // The trunk is created with the account, and the Trunks page is the
    // platform operator's alone -- so a reseller who is told only "created"
    // has no way at all to learn that the carrier half is missing until a
    // call fails. The warning has to travel with the thing that caused it.
    success: (res: any) =>
      tenant
        ? 'Account updated'
        : res?.trunk?.warning
          ? `Customer created. ${res.trunk.warning}`
          : res?.trunk?.id
            ? 'Customer account created, with its own carrier trunk'
            : 'Customer account created',
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      wide
      title={tenant ? `Edit ${tenant.name}` : 'New customer account'}
      description={tenant ? undefined : 'Creates the account and, optionally, its first administrator login'}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(form)}>
            {save.isPending ? 'Saving…' : tenant ? 'Save changes' : 'Create account'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />

        <div className="grid gap-4 sm:grid-cols-2">
          <Field needs="PATCH /api/tenants/:id#name" label="Company name">
            <Input value={form.name} onChange={(e) => set({ name: e.target.value })} placeholder="Acme Manufacturing" />
          </Field>
          {isSuper && !tenant && (
            <Field label="Reseller">
              <Select value={form.reseller_id ?? ''} onChange={(e) => set({ reseller_id: Number(e.target.value) })}>
                <option value="">Choose reseller…</option>
                {resellers.map((r: any) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          <Field needs="PATCH /api/tenants/:id#plan_id" label="Default plan" hint="What a newly added user is subscribed to. Each user is billed individually.">
            <Select value={form.plan_id ?? ''} onChange={(e) => set({ plan_id: e.target.value ? Number(e.target.value) : null })}>
              <option value="">No default</option>
              {plans.map((p: any) => (
                <option key={p.id} value={p.id}>
                  {p.name} — {money(p.monthly_price_cents)}/user/mo
                </option>
              ))}
            </Select>
          </Field>
          {/* Cancelled comes and goes by its own buttons, which record the
              date and the reason -- so it is shown here, not chosen. */}
          {tenant?.status === 'cancelled' ? (
            <Field needs="PATCH /api/tenants/:id#status" label="Status" hint="Use Reactivate on the list to put it back in service">
              <Select value="cancelled" disabled>
                <option value="cancelled">Cancelled</option>
              </Select>
            </Field>
          ) : (
            <Field needs="PATCH /api/tenants/:id#status" label="Status">
              <Select value={form.status} onChange={(e) => set({ status: e.target.value })}>
                <option value="active">Active</option>
                <option value="trial">Trial</option>
                <option value="suspended">Suspended</option>
              </Select>
            </Field>
          )}
          <Field needs="PATCH /api/tenants/:id#max_channels" label="Concurrent call limit">
            <Input type="number" value={form.max_channels} onChange={(e) => set({ max_channels: Number(e.target.value) })} />
          </Field>
          {/* What the customer bought: so many seats. Theirs to fill, not to
              raise -- the field is not on the account's own settings page. */}
          <Field
            needs="PATCH /api/tenants/:id#max_subscriptions"
            label="Subscription limit"
            hint={
              tenant?.subscriptions_held != null
                ? `${tenant.subscriptions_held} in use now. Blank for no limit.`
                : 'How many people may hold a subscription. Blank for no limit.'
            }
          >
            <Input
              type="number"
              min={0}
              value={form.max_subscriptions ?? ''}
              onChange={(e) => set({ max_subscriptions: e.target.value === '' ? '' : Number(e.target.value) })}
              placeholder="No limit"
            />
          </Field>
          <Field needs="PATCH /api/tenants/:id#billing_email" label="Billing email">
            <Input type="email" value={form.billing_email} onChange={(e) => set({ billing_email: e.target.value })} />
          </Field>
          {may('PATCH /api/tenants/:id#phi_mode') && <div className="sm:col-span-2 rounded-lg border border-slate-200 p-3">
            <label className="flex items-start gap-3">
              <input
                type="checkbox"
                className="mt-1"
                checked={Boolean(form.phi_mode)}
                onChange={(e) => set({ phi_mode: e.target.checked })}
              />
              <span className="text-sm">
                <span className="font-medium">This account's calls may carry health information</span>
                <span className="mt-1 block text-slate-500">
                  For a medical practice or anyone else you have signed a Business Associate
                  Agreement with. Voicemail stops being texted, and the email becomes a
                  notification with no caller, no transcript and no recording attached —
                  people at this account will notice the change, so tell them first.
                  Transcription and an AI receptionist are refused unless you have recorded a
                  BAA with that provider. It is not a claim of compliance; see docs/hipaa.md.
                </span>
              </span>
            </label>
          </div>}
          <Field needs="PATCH /api/tenants/:id#phone" label="Phone">
            <Input value={form.phone} onChange={(e) => set({ phone: e.target.value })} />
          </Field>
          {/* Only on an existing account: it is what a bought number is
              attached to, and there are no numbers before the account
              exists. */}
          {tenant && may('POST /api/tenants/:id/telnyx-connection') && (
            <div className="sm:col-span-2">
              <div className="flex items-end gap-2">
                <Field
                  label="Telnyx connection ID"
                  className="flex-1"
                  hint="Where this account's numbers terminate. One per account — a shared one delivers their calls into somebody else's dialplan."
                >
                  <Input
                    value={form.telnyx_connection_id ?? ''}
                    onChange={(e) => set({ telnyx_connection_id: e.target.value.replace(/\D/g, '') })}
                    placeholder="none yet"
                  />
                </Field>
                {/* Deliberately outside the Field: it renders a <label>, and a
                    button inside one takes the label's text as its accessible
                    name, so the word on it is never read aloud. */}
                <Button needs="POST /api/tenants/:id/telnyx-connection"
                  className="mb-[1.375rem]"
                  disabled={makeConnection.isPending || !!form.telnyx_connection_id}
                  onClick={() => makeConnection.mutate(undefined)}
                >
                  {makeConnection.isPending ? 'Creating…' : 'Generate'}
                </Button>
              </div>
              <p className="-mt-1 text-xs text-slate-500 dark:text-neutral-400">
                Filled in from this account's trunk when that trunk is created at the carrier. Empty
                means there is no carrier connection yet — one is made the first time you buy a
                number.
              </p>
            </div>
          )}

          {/* The account's own carrier trunk.
              New accounts get one when they are created. Accounts that predate
              that have none, and there is nowhere else for their owner to find
              that out -- the trunk list is the platform operator's alone. */}
          {tenant && may('POST /api/tenants/:id/trunk') && (
            <div className="sm:col-span-2 flex items-center justify-between gap-3 rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
              <div>
                <p className="text-sm font-medium text-slate-900 dark:text-neutral-100">Carrier trunk</p>
                <p className="text-xs text-slate-500 dark:text-neutral-400">
                  This account's own connection to the outside world. Created with new accounts;
                  press this for one made earlier. Pressing it twice is safe.
                </p>
              </div>
              <Button needs="POST /api/tenants/:id/trunk"
                disabled={makeTrunk.isPending}
                onClick={() => makeTrunk.mutate(undefined)}
              >
                {makeTrunk.isPending ? 'Creating…' : 'Provision'}
              </Button>
            </div>
          )}
        </div>

        <div className="grid gap-4 sm:grid-cols-[1fr_240px]">
          <Field needs="PATCH /api/tenants/:id#address" label="Address">
            <Input value={form.address} onChange={(e) => set({ address: e.target.value })} />
          </Field>
          {/* Not a duplicate of the address. This one number decides the tax on
              the account's invoice *and* the tax on top of wholesale that its
              calls are costed at -- so it is a list rather than something
              parsed out of free text, where "Springfield, MO" and "Springfield,
              MA" are one typo apart. Left unset it is costed at no tax at all,
              which is understated and looks exactly like a correct number. */}
          <Field needs="PATCH /api/tenants/:id#billing_state" label="Billed in" hint="Decides the tax on the invoice and on calls">
            <Select
              value={form.billing_state ?? ''}
              // A county belongs to a state: moving the account to another
              // state drops the county it had.
              onChange={(e) => set({ billing_state: e.target.value, billing_county: '' })}
            >
              <option value="">Not set — no tax applied</option>
              {states.map((st: any) => (
                <option key={st.state} value={st.state}>
                  {st.name} — {st.itemised ? 'itemised surcharges' : `${st.tax_pct}%`}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        {may('PATCH /api/tenants/:id#billing_state') && <>
        <TaxUnchecked rate={states.find((st: any) => st.state === form.billing_state)} canFix={isSuper} />

        {/* Where in the state, for a state billed line by line: the county
            and city surcharges need a county and a city. Shows nothing for
            any other state. */}
        <TaxPlaceFields
          state={form.billing_state ?? ''}
          address={form.address ?? ''}
          tenantId={tenant?.id}
          county={form.billing_county ?? ''}
          city={form.billing_city ?? ''}
          onChange={(p) => set(p)}
        />
        </>}

        {/* The account's tax exemption, saved on its own button: it changes
            what the account is charged, so it is never swept along by a
            save of the address. Only once the account exists. */}
        {tenant && may('GET /api/tenants/:id/tax-exemption') && <TaxExemptionPanel tenantId={tenant.id} states={states} canChange={canPrice} />}

        {/* The billing day. An account is billed each month on the day its
            service began; the date sets itself the first time somebody is
            put on a plan, and is here to be corrected or moved. */}
        <Field
          needs="PATCH /api/tenants/:id#service_start"
          label="Service began"
          hint={
            form.service_start
              ? `Billed on the ${ordinal(Number(String(form.service_start).slice(8, 10)))} of each month, on its own${
                  Number(String(form.service_start).slice(8, 10)) > 28 ? ' — or the last day of a shorter month' : ''
                }. Change the date to move the billing day.`
              : 'Not in service yet. Sets itself the day the first person is put on a plan, and that day of the month becomes the billing day.'
          }
        >
          <Input
            type="date"
            className="sm:max-w-[240px]"
            value={form.service_start ?? ''}
            onChange={(e) => set({ service_start: e.target.value })}
          />
        </Field>

        {/* The account's zone. It was settable through the API and nowhere on
            a screen, so every account was on the default and every phone
            outside it showed the wrong hour. */}
        <Field
          needs="PATCH /api/tenants/:id#timezone"
          label="Time zone"
          hint="The time this account’s desk phones show, and the zone its business hours run in. Phones pick up a change the next time they fetch their settings."
        >
          <Select
            className="sm:max-w-[360px]"
            value={form.timezone || 'America/New_York'}
            onChange={(e) => set({ timezone: e.target.value })}
          >
            {zonesFor(form.timezone).map((tz) => (
              <option key={tz} value={tz}>
                {zoneLabel(tz)}
              </option>
            ))}
          </Select>
        </Field>

        {/* Saved on its own button: it is a record about the account, not a
            setting of it, and platform staff verify it separately. */}
        {tenant && may('GET /api/trust/kyc/:tenantId') && <KycSection tenantId={tenant.id} />}
        {/* Saved with the form, unlike the limit below it. The switch enforces
            both, so an account that calls Toronto needs the first one on. */}
        {tenant && (user?.role === 'super_admin' || user?.role === 'reseller_admin') && (
          <div className="space-y-3 border-t border-slate-200 pt-4 dark:border-neutral-800">
            <p className="text-xs font-semibold tracking-wide text-slate-500 uppercase dark:text-neutral-400">
              Where this account may call
            </p>
            <Toggle
              label="International calling"
              checked={Boolean(form.international_enabled)}
              onChange={(v) => set({ international_enabled: v })}
            />
            <Toggle
              label="Premium-rate calling (900 and 976 numbers)"
              checked={Boolean(form.premium_enabled)}
              onChange={(v) => set({ premium_enabled: v })}
            />
            <p className="text-xs text-slate-500 dark:text-neutral-400">
              With international off, calls and faxes reach the United States, the US Virgin Islands and toll-free numbers.
              Canada, Puerto Rico, Guam and the Caribbean count as international. 911, 933, 988 and 711 always connect.
              Takes effect when you save.
            </p>
          </div>
        )}
        {tenant && may('GET /api/tenants/:id/toll-guard') && <TollGuardSection tenantId={tenant.id} />}
        {tenant && isPlatform && may('PUT /api/chat/platform') && (
          <div className="space-y-3 border-t border-slate-200 pt-4 dark:border-neutral-800">
            <p className="text-xs font-semibold tracking-wide text-slate-500 uppercase dark:text-neutral-400">Team chat</p>
            {/* Saved when it is pressed, unlike the form above it. */}
            <ChatAllowed tenantId={tenant.id} />
          </div>
        )}

        {!tenant && (
          <div className="space-y-4 border-t border-slate-200 pt-4 dark:border-neutral-800">
            <p className="text-xs font-semibold tracking-wide text-slate-500 uppercase dark:text-neutral-400">
              First administrator (optional)
            </p>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Name">
                <Input value={form.admin_name} onChange={(e) => set({ admin_name: e.target.value })} />
              </Field>
              <Field label="Email">
                <Input type="email" value={form.admin_email} onChange={(e) => set({ admin_email: e.target.value })} />
              </Field>
              <PasswordField
                label="Temporary password"
                hint="At least 12 characters"
                required
                value={form.admin_password}
                onChange={(v) => set({ admin_password: v })}
              />
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
