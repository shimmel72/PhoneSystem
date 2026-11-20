import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { post, useAction } from '../lib/hooks';
import { date, dateTime, money, number, ordinal } from '../lib/format';
import {
  Badge, Button, Card, CardHeader, Column, DataTable, Field, Input, LoadingBlock, Modal, PageHeader, Select,
  StatusDot, statusTone,
} from '../components/ui';
import { InvoiceDetail, type CardPayments } from './Billing';

type Invoice = {
  id: number;
  number: string;
  tenant_id: number;
  tenant_name: string;
  reseller_name: string;
  period_start: string;
  period_end: string;
  status: string;
  total_cents: number;
  paid_cents: number;
  due_date: string;
};

type Schedule = {
  tenant_id: number;
  name: string;
  status: string;
  billing_day: number | null;
  service_start: string | null;
  period: { start: string; end: string } | null;
  billed: { id: number; number: string; status: string } | null;
  next_bill_on: string | null;
};

type RunResult = {
  period: string | null;
  created: Invoice[];
  existing: Invoice[];
  skipped: { tenant_id: number; name: string; reason: string }[];
};

/** An invoice with money against it is evidence, and stays. */
const deletable = (i: Invoice) => i.status !== 'paid' && !i.paid_cents;

/** The admin-side invoice book (customers get the friendlier Billing page). */
export function Invoices() {
  const [status, setStatus] = useState('');
  const [open, setOpen] = useState<number | null>(null);
  const [running, setRunning] = useState(false);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const { isSuper } = useAuth();

  const { data: invoices = [], isLoading } = useQuery({
    queryKey: ['invoices', status],
    queryFn: () => api<Invoice[]>(`/billing/invoices${qs({ status })}`),
  });

  // Only what is still on the list: a filter change or a delete must not
  // leave an invoice selected that nobody can see.
  const chosen = useMemo(() => invoices.filter((i) => picked.has(i.id)), [invoices, picked]);
  const toggle = (id: number) =>
    setPicked((p) => {
      const next = new Set(p);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const allPicked = invoices.length > 0 && chosen.length === invoices.length;

  const remove = useAction({
    request: (ids: number[]) => post('/billing/invoices/delete', { ids }),
    invalidate: [['invoices'], ['dashboard'], ['billing-schedule'], ['usage']],
    success: (d: any) =>
      `${d.deleted.length} invoice${d.deleted.length === 1 ? '' : 's'} deleted` +
      (d.refused.length ? ` — ${d.refused.length} kept: ${d.refused[0].reason}` : ''),
    tone: (d: any) => (d.refused.length ? 'warning' : 'good'),
    onDone: () => setPicked(new Set()),
  });

  const issue = useAction({
    request: (ids: number[]) => post('/billing/invoices/issue', { ids }),
    invalidate: [['invoices'], ['dashboard'], ['billing-schedule']],
    success: (d: any) => `${d.issued.length} invoice${d.issued.length === 1 ? '' : 's'} issued`,
    onDone: () => setPicked(new Set()),
  });

  const totals = invoices.reduce(
    (acc, i) => ({
      billed: acc.billed + i.total_cents,
      outstanding: acc.outstanding + (i.status === 'paid' || i.status === 'void' ? 0 : i.total_cents - i.paid_cents),
      overdue: acc.overdue + (i.status === 'overdue' ? i.total_cents : 0),
    }),
    { billed: 0, outstanding: 0, overdue: 0 },
  );

  const columns: Column<Invoice>[] = [
    {
      key: 'pick',
      header: (
        <input
          type="checkbox"
          aria-label="Select every invoice listed"
          checked={allPicked}
          onChange={() => setPicked(allPicked ? new Set() : new Set(invoices.map((i) => i.id)))}
        />
      ),
      // On a phone the tick sits with the buttons, and the number heads the card.
      mobile: 'actions',
      render: (i) => (
        <input type="checkbox" aria-label={`Select ${i.number}`} checked={picked.has(i.id)} onChange={() => toggle(i.id)} />
      ),
    },
    { key: 'number', header: 'Invoice', mobile: 'title', render: (i) => <span className="tnum font-medium text-slate-900 dark:text-neutral-100">{i.number}</span> },
    { key: 'tenant', header: 'Account', render: (i) => <div><p>{i.tenant_name}</p><p className="text-xs text-slate-500 dark:text-neutral-400">{i.reseller_name}</p></div> },
    { key: 'period', header: 'Period', render: (i) => <span className="text-xs">{date(i.period_start)} – {date(i.period_end)}</span> },
    { key: 'due', header: 'Due', render: (i) => <span className="text-xs">{date(i.due_date)}</span> },
    {
      key: 'status', header: 'Status',
      render: (i) => (
        <Badge tone={statusTone(i.status)}>
          <StatusDot tone={statusTone(i.status)} />
          {i.status}
        </Badge>
      ),
    },
    { key: 'total', header: 'Total', align: 'right', render: (i) => <span className="tnum font-medium">{money(i.total_cents)}</span> },
    {
      key: 'balance', header: 'Balance', align: 'right',
      render: (i) => {
        const bal = i.total_cents - i.paid_cents;
        return bal > 0 && i.status !== 'void' ? (
          <span className="tnum text-amber-700 dark:text-amber-400">{money(bal)}</span>
        ) : (
          <span className="text-xs text-slate-400">--</span>
        );
      },
    },
    {
      key: 'act', header: '', align: 'right',
      render: (i) => (
        <Button size="sm" onClick={() => setOpen(i.id)}>
          View
        </Button>
      ),
    },
  ];

  const drafts = chosen.filter((i) => i.status === 'draft');
  const removable = chosen.filter(deletable);

  return (
    <>
      <PageHeader
        title="Invoices"
        subtitle="Billing across every account you manage"
        actions={
          <>
            <Select value={status} onChange={(e) => setStatus(e.target.value)} className="w-40">
              <option value="">All statuses</option>
              <option value="draft">Draft</option>
              <option value="open">Open</option>
              <option value="overdue">Overdue</option>
              <option value="paid">Paid</option>
              <option value="void">Void</option>
            </Select>
            <Button variant="primary" onClick={() => setRunning(true)}>
              Run billing now
            </Button>
            {/* The year's money, laid out for a return. A new tab, because it
                is read beside a return rather than instead of this list, and
                the operator's alone: it shows every reseller's earnings. */}
            {isSuper && (
              <Button as="a" href="/tax-tool" target="_blank" rel="noopener noreferrer">
                Tax Tool
              </Button>
            )}
          </>
        }
      />

      <div className="mb-6 grid gap-4 sm:grid-cols-4">
        {[
          { label: 'Invoices', value: number(invoices.length) },
          { label: 'Billed', value: money(totals.billed) },
          { label: 'Outstanding', value: money(totals.outstanding) },
          { label: 'Overdue', value: money(totals.overdue) },
        ].map((s) => (
          <Card key={s.label} className="px-4 py-3">
            <p className="text-xs text-slate-500 dark:text-neutral-400">{s.label}</p>
            <p className="tnum mt-1 text-xl font-semibold text-slate-900 dark:text-neutral-50">{s.value}</p>
          </Card>
        ))}
      </div>

      <CardPaymentStatus />
      <BillingSchedule onOpen={setOpen} />

      <Card>
        {/* What to do with the ticked invoices. Deleting is for a run made
            by accident, so it says how many of the selection it can take:
            one with a payment against it is kept, and voided instead. */}
        {chosen.length > 0 && (
          <div className="flex flex-wrap items-center gap-3 border-b border-slate-200 px-4 py-3 text-sm dark:border-neutral-800">
            <span className="font-medium text-slate-900 dark:text-neutral-100">{chosen.length} selected</span>
            {drafts.length > 0 && (
              <Button size="sm" disabled={issue.isPending} onClick={() => issue.mutate(drafts.map((i) => i.id))}>
                Issue {drafts.length} draft{drafts.length === 1 ? '' : 's'}
              </Button>
            )}
            <Button
              size="sm"
              variant="danger"
              disabled={!removable.length || remove.isPending}
              onClick={() =>
                confirm(
                  `Delete ${removable.length} invoice${removable.length === 1 ? '' : 's'}? ` +
                    'They are removed altogether and their periods can be billed again. ' +
                    'Billing will not remake them on its own — run billing by hand for any that should exist.' +
                    (removable.length < chosen.length
                      ? `\n\n${chosen.length - removable.length} of the selection ${chosen.length - removable.length === 1 ? 'has' : 'have'} payments recorded and will be kept.`
                      : ''),
                ) && remove.mutate(removable.map((i) => i.id))
              }
            >
              {remove.isPending ? 'Deleting…' : `Delete ${removable.length}`}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setPicked(new Set())}>
              Clear
            </Button>
            {removable.length < chosen.length && (
              <span className="text-xs text-slate-500 dark:text-neutral-400">
                {chosen.length - removable.length} with payments recorded cannot be deleted — void those instead
              </span>
            )}
          </div>
        )}
        {isLoading ? <LoadingBlock /> : <DataTable columns={columns} rows={invoices} rowKey={(i) => i.id} empty="No invoices yet — each account is billed on its own billing day, or run billing now" paginate="invoices" />}
      </Card>

      {open && <InvoiceDetail invoiceId={open} onClose={() => setOpen(null)} adminView />}
      {running && <RunBilling onClose={() => setRunning(false)} />}
    </>
  );
}

/**
 * Whether the portal is taking cards, said where the invoices are. Off is
 * an ordinary state and says how to turn it on; on in test mode says that
 * no real money is moving; anything half-configured says what is missing.
 * The detail is the platform's to read -- the keys are in its server's
 * environment and nowhere on this page.
 */
type SetupCheck = {
  key: { present: boolean; kind: string; mode: 'live' | 'test' | null; accepted: boolean | null };
  account: { name: string; charges_enabled: boolean } | null;
  base: { value: string; ok: boolean };
  webhook: {
    url: string;
    secret_present: boolean;
    checked: boolean;
    endpoint: { status: string; api_version: string | null } | null;
    missing_events: string[];
  };
  problems: string[];
  warnings: string[];
  last_notice: { type: string; received_at: string } | null;
};

function CardPaymentStatus() {
  const { isSuper } = useAuth();
  const { data } = useQuery({ queryKey: ['card-payments', 'status'], queryFn: () => api<CardPayments>('/billing/card-payments') });
  // Asks the processor, rather than reading the settings: that it takes the
  // key, that the account may charge, that it has a webhook for this portal.
  const check = useAction<void, SetupCheck>({
    request: () => post('/billing/card-payments/check', {}) as Promise<SetupCheck>,
  });
  if (!data) return null;
  const problems = data.problems ?? [];
  // The platform always sees it: it is where the connection is checked.
  if (!isSuper && data.enabled && !data.test_mode && !problems.length) return null;
  if (!data.enabled && !isSuper) return null;
  const found = check.data;
  return (
    <Card className="mb-6 px-5 py-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold text-slate-900 dark:text-neutral-100">Card payments</h3>
        {data.enabled ? (
          <Badge tone={data.test_mode ? 'warning' : 'good'}>{data.test_mode ? 'on — test mode' : 'on — live'}</Badge>
        ) : (
          <Badge tone="neutral">off</Badge>
        )}
        {isSuper && (
          <Button size="sm" className="ml-auto" disabled={check.isPending} onClick={() => check.mutate(undefined)}>
            {check.isPending ? 'Asking Stripe…' : 'Check connection'}
          </Button>
        )}
      </div>
      <p className="mt-1 text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
        {data.enabled
          ? data.test_mode
            ? 'The portal is using the processor’s test key: payment pages work with test cards and no real money moves. Switch to the live key when you are ready to charge.'
            : 'Customers can pay invoices by card, save a card and turn on autopay from their Billing page.'
          : 'Payments are recorded by hand. To take cards, run  sudo npm run stripe-setup  on the server and restart the portal — docs/payments.md has the steps.'}
      </p>
      {!found && problems.length > 0 && (
        <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-amber-800 dark:text-amber-300">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      {check.error ? <p className="mt-2 text-xs text-red-700 dark:text-red-400">{String((check.error as Error).message ?? check.error)}</p> : null}
      {/* What the processor said. Kinds and states only -- the key and the
          signing secret are never sent to a browser. */}
      {found && (
        <div className="mt-3 border-t border-slate-200 pt-3 dark:border-neutral-800">
          <dl className="grid gap-x-6 gap-y-1.5 text-xs sm:grid-cols-[auto_1fr]">
            <dt className="text-slate-500 dark:text-neutral-400">Key</dt>
            <dd>
              {!found.key.present
                ? 'not set'
                : `${found.key.kind} key, ${found.key.mode === 'live' ? 'live mode' : 'test mode'} — ${
                    found.key.accepted === true ? 'accepted by Stripe' : found.key.accepted === false ? 'refused by Stripe' : 'not checked'
                  }`}
            </dd>
            {found.account && (
              <>
                <dt className="text-slate-500 dark:text-neutral-400">Account</dt>
                <dd>{found.account.name || 'found'} — {found.account.charges_enabled ? 'charges enabled' : 'charges not enabled yet'}</dd>
              </>
            )}
            <dt className="text-slate-500 dark:text-neutral-400">Webhook</dt>
            <dd>
              {!found.webhook.url
                ? 'no address to send to'
                : !found.webhook.checked
                  ? 'not checked at Stripe'
                  : found.webhook.endpoint
                    ? `${found.webhook.endpoint.status} at Stripe${found.webhook.missing_events.length ? `, missing ${found.webhook.missing_events.length} event(s)` : ', all events'}`
                    : 'none at Stripe'}
              {found.webhook.url ? ` · signing secret ${found.webhook.secret_present ? 'saved' : 'not saved'}` : ''}
            </dd>
            <dt className="text-slate-500 dark:text-neutral-400">Last notice received</dt>
            <dd>
              {found.last_notice
                ? `${dateTime(found.last_notice.received_at)} (${found.last_notice.type})`
                : 'none yet — the first test payment proves the signing secret is the right one'}
            </dd>
          </dl>
          {found.problems.length === 0 ? (
            <p className="mt-2 text-xs font-medium text-emerald-700 dark:text-emerald-400">
              Stripe confirms it: the key works and the webhook is in place.
            </p>
          ) : (
            <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-amber-800 dark:text-amber-300">
              {found.problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          )}
          {found.warnings.length > 0 && (
            <ul className="mt-1 list-disc space-y-1 pl-5 text-xs text-slate-500 dark:text-neutral-400">
              {found.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Card>
  );
}

/**
 * When each account is billed. Billing runs on its own, so this is where to
 * see that it will: every account's day, whether the period it is in has an
 * invoice, and the date the automatic run next acts on it.
 */
function BillingSchedule({ onOpen }: { onOpen: (id: number) => void }) {
  const [shown, setShown] = useState(false);
  const { data: rows = [] } = useQuery({
    queryKey: ['billing-schedule'],
    queryFn: () => api<Schedule[]>('/billing/schedule'),
  });
  const inService = rows.filter((r) => r.billing_day);
  const due = inService.filter((r) => r.status === 'active' && r.period && !r.billed);

  const columns: Column<Schedule>[] = [
    {
      key: 'name', header: 'Account',
      render: (r) => (
        <div>
          <p className="font-medium text-slate-900 dark:text-neutral-100">{r.name}</p>
          {r.status !== 'active' && <p className="text-xs text-amber-700 dark:text-amber-400">{r.status} — not billed automatically</p>}
        </div>
      ),
    },
    {
      key: 'day', header: 'Billed on',
      render: (r) =>
        r.billing_day ? (
          <div>
            <p>the {ordinal(r.billing_day)}</p>
            <p className="text-xs text-slate-500 dark:text-neutral-400">in service since {date(r.service_start)}</p>
          </div>
        ) : (
          <span className="text-xs text-slate-500 dark:text-neutral-400">not in service — nobody is on a plan</span>
        ),
    },
    {
      key: 'period', header: 'This period',
      render: (r) => (r.period ? <span className="text-xs">{date(r.period.start)} – {date(r.period.end)}</span> : <span className="text-xs text-slate-400">--</span>),
    },
    {
      key: 'billed', header: 'Invoice',
      render: (r) =>
        r.billed ? (
          <button type="button" className="tnum text-left text-sm text-blue-700 hover:underline dark:text-blue-400" onClick={() => onOpen(r.billed!.id)}>
            {r.billed.number}
            <Badge tone={statusTone(r.billed.status)} className="ml-2">{r.billed.status}</Badge>
          </button>
        ) : r.period ? (
          <Badge tone="warning">not billed</Badge>
        ) : (
          <span className="text-xs text-slate-400">--</span>
        ),
    },
    {
      key: 'next', header: 'Next automatic bill',
      render: (r) => (r.next_bill_on && r.status === 'active' ? <span className="text-xs">{date(r.next_bill_on)}</span> : <span className="text-xs text-slate-400">--</span>),
    },
  ];

  return (
    <Card className="mb-6">
      <CardHeader
        title="Billing runs on its own"
        subtitle={
          `Each account is billed on the day of the month its service began, for the month that starts that day. ` +
          `${inService.length} of ${rows.length} account${rows.length === 1 ? '' : 's'} in service` +
          (due.length ? ` · ${due.length} with this period not billed` : '')
        }
        action={<Button size="sm" onClick={() => setShown((s) => !s)}>{shown ? 'Hide schedule' : 'Show schedule'}</Button>}
      />
      {shown && <DataTable columns={columns} rows={rows} rowKey={(r) => r.tenant_id} dense empty="No accounts yet" paginate="billing-schedule" />}
    </Card>
  );
}

/**
 * Billing by hand. The automatic run bills each account on its day; this is
 * for the bill that should not wait -- a new account's first, the morning
 * it would otherwise be made -- or to put back one that was deleted.
 */
function RunBilling({ onClose }: { onClose: () => void }) {
  const [tenantId, setTenantId] = useState('');
  const [mode, setMode] = useState<'current' | 'date'>('current');
  const [periodStart, setPeriodStart] = useState('');
  const [asDraft, setAsDraft] = useState(false);
  const [result, setResult] = useState<RunResult | null>(null);

  const { data: tenants = [] } = useQuery({
    queryKey: ['tenants'],
    queryFn: () => api<{ id: number; name: string }[]>('/tenants'),
  });

  const run = useAction<void, RunResult>({
    request: () =>
      post('/billing/invoices/generate', {
        ...(tenantId ? { tenant_id: Number(tenantId) } : {}),
        ...(mode === 'date' ? { period_start: periodStart } : {}),
        ...(asDraft ? { status: 'draft' } : {}),
      }) as Promise<RunResult>,
    invalidate: [['invoices'], ['dashboard'], ['billing-schedule'], ['usage']],
    onDone: (d) => setResult(d),
  });

  const everyone = !tenantId;
  return (
    <Modal
      open
      onClose={onClose}
      wide
      title="Run billing now"
      description="Makes the invoices now rather than on each account's billing day. A period that already has an invoice is left alone."
      footer={
        result ? (
          <Button variant="primary" onClick={onClose}>Done</Button>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button
              variant="primary"
              disabled={run.isPending || (mode === 'date' && !periodStart)}
              onClick={() => run.mutate(undefined)}
            >
              {run.isPending ? 'Running…' : everyone ? 'Bill every active account' : 'Bill this account'}
            </Button>
          </>
        )
      }
    >
      {result ? (
        <div className="space-y-4 text-sm">
          <p className="font-medium text-slate-900 dark:text-neutral-100">
            {result.created.length} invoice{result.created.length === 1 ? '' : 's'} made
            {result.existing.length ? ` · ${result.existing.length} already billed` : ''}
            {result.skipped.length ? ` · ${result.skipped.length} not billed` : ''}
          </p>
          {result.created.length > 0 && (
            <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200 dark:divide-neutral-800 dark:border-neutral-800">
              {result.created.map((i) => (
                <li key={i.id} className="grid grid-cols-[1fr_auto_auto] items-center gap-4 px-3 py-2">
                  <span className="min-w-0">
                    <span className="block truncate font-medium text-slate-900 dark:text-neutral-100">{i.tenant_name}</span>
                    <span className="tnum text-xs text-slate-500 dark:text-neutral-400">{i.number}</span>
                  </span>
                  <span className="text-xs text-slate-500 dark:text-neutral-400">{date(i.period_start)} – {date(i.period_end)}</span>
                  <span className="tnum">{money(i.total_cents)}</span>
                </li>
              ))}
            </ul>
          )}
          {result.skipped.length > 0 && (
            <div>
              <p className="mb-1 text-xs font-medium text-slate-500 uppercase dark:text-neutral-400">Not billed</p>
              <ul className="space-y-1 text-xs text-slate-600 dark:text-neutral-400">
                {result.skipped.map((s) => (
                  <li key={s.tenant_id}>{s.reason}</li>
                ))}
              </ul>
            </div>
          )}
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            Made by mistake? Tick the invoices on the list and delete them.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          <Field label="Account">
            <Select value={tenantId} onChange={(e) => setTenantId(e.target.value)}>
              <option value="">Every active account</option>
              {tenants.map((t) => (
                <option key={t.id} value={t.id}>{t.name}</option>
              ))}
            </Select>
          </Field>
          <Field
            label="Period"
            hint={
              mode === 'current'
                ? 'The month that began on the account’s own billing day — what the automatic run would bill.'
                : 'One month from this date, for every account billed — whatever its billing day is.'
            }
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <Select value={mode} onChange={(e) => setMode(e.target.value as 'current' | 'date')}>
                <option value="current">The period each account is in</option>
                <option value="date">A period starting on…</option>
              </Select>
              {mode === 'date' && <Input type="date" value={periodStart} onChange={(e) => setPeriodStart(e.target.value)} />}
            </div>
          </Field>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={asDraft} onChange={(e) => setAsDraft(e.target.checked)} />
            <span>
              Make drafts
              <span className="block text-xs text-slate-500 dark:text-neutral-400">
                A draft is not owed and the account does not see it as a bill until it is issued from this page.
              </span>
            </span>
          </label>
        </div>
      )}
    </Modal>
  );
}
