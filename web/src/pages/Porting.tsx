import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, download, qs } from '../lib/api';
import { fieldError } from '../lib/errors';
import { useAuth } from '../lib/auth';
import { useTenant, useTenantScope } from '../lib/tenant';
import { del, patch, post, useAction } from '../lib/hooks';
import { date, relative } from '../lib/format';
import { StatTile } from '../components/charts';
import {
  Badge, Button, Card, CardHeader, Column, DataTable, ErrorNote, Field, Input, LoadingBlock,
  Modal, PageHeader, Select, StatusDot,
} from '../components/ui';

type PortOrder = {
  id: number;
  reference: string;
  status: string;
  tenant_id: number | null;
  tenant_name: string | null;
  reseller_name: string;
  losing_carrier: string;
  account_number: string;
  account_pin: string;
  authorized_name: string;
  business_name: string;
  service_street: string;
  service_city: string;
  service_state: string;
  service_postal: string;
  requested_date: string | null;
  foc_date: string | null;
  last_error: string;
  notes: string;
  number_count: number;
  ported_count: number;
  created_at: string;
  updated_at: string;
};

type PortOut = {
  id: number;
  provider_order_id: string;
  tenant_name: string | null;
  carrier_name: string;
  status: string;
  foc_date: string | null;
  numbers: string[];
  subscriber: string;
  updated_at: string;
};

type PortDetail = PortOrder & {
  numbers: { id: number; e164: string; status: string; note: string; portable: number | null; portability_note: string }[];
  events: { id: number; status: string; source: string; message: string; created_at: string }[];
  blockers: string[];
  can_submit: boolean;
  documents: PortDocument[];
  loa_available: boolean;
  can_reopen: boolean;
};

type PortDocument = {
  id: number;
  kind: 'loa' | 'invoice';
  filename: string;
  bytes: number;
  uploaded_at: string;
  sent_at: string | null;
};

/** Where each status sits: waiting on us, waiting on them, or finished. */
const STATUS: Record<string, { tone: 'neutral' | 'info' | 'good' | 'warning' | 'critical'; label: string; hint: string }> = {
  draft: { tone: 'neutral', label: 'draft', hint: 'Not sent yet — with you' },
  submitted: { tone: 'info', label: 'submitted', hint: 'With the carrier, awaiting review' },
  pending: { tone: 'info', label: 'in progress', hint: 'Carrier is validating the account details' },
  foc: { tone: 'good', label: 'date agreed', hint: 'Carrier has committed to a cutover date' },
  completed: { tone: 'good', label: 'ported', hint: 'Numbers are live on this platform' },
  rejected: { tone: 'critical', label: 'rejected', hint: 'The carrier refused it — correct it and resubmit' },
  // Not the same as cancelled: the losing carrier still has to be told, and a
  // port occasionally completes anyway.
  cancel_pending: { tone: 'warning', label: 'cancelling', hint: 'Cancellation requested — the carrier has not confirmed it yet' },
  cancelled: { tone: 'neutral', label: 'cancelled', hint: 'Withdrawn' },
};

export function Porting() {
  const { isCustomer, canEdit } = useAuth();
  const { current } = useTenant();
  const { params, ready } = useTenantScope();
  const [creating, setCreating] = useState(false);
  const [open, setOpen] = useState<number | null>(null);

  // One customer's porting, always: the account this tab is in. There was a
  // whole-book toggle here, and porting is about one company's numbers --
  // their carrier account, their authorisation, their cutover -- so it is
  // tied to the account like the rest of the phone system's pages. Opened
  // from Phone numbers, the tab opens that account (useAccountHref).
  const scope = params;

  // isPending, not isLoading. `isLoading` is `isPending && isFetching`, so a
  // query held back by `enabled` reports false -- and with `data` defaulted to
  // an empty list, the page then states as fact that there is nothing here.
  // "You have no users" when you have two is worse than a spinner.
  const { data: orders = [], isPending: isLoading } = useQuery({
    queryKey: ['ports', scope],
    queryFn: () => api<PortOrder[]>(`/porting${qs(scope)}`),
    enabled: ready,
  });

  // Numbers leaving us. We do not approve these -- the winning carrier does --
  // but the account has to be told and billing has to stop on the right day.
  const { data: portOuts = [] } = useQuery({
    queryKey: ['port-outs'],
    queryFn: () => api<PortOut[]>('/porting/port-outs'),
  });

  const inFlight = orders.filter((o) => !['completed', 'cancelled', 'rejected'].includes(o.status));
  const needsAttention = orders.filter((o) => o.status === 'rejected' || o.status === 'draft');

  const columns: Column<PortOrder>[] = [
    {
      key: 'ref',
      header: 'Order',
      render: (o) => (
        <div>
          <p className="tnum font-medium text-slate-900 dark:text-neutral-100">{o.reference}</p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            {o.losing_carrier || 'carrier not set'}
          </p>
        </div>
      ),
    },
    ...(isCustomer
      ? []
      : [
          {
            key: 'tenant',
            header: 'Account',
            render: (o: PortOrder) => (
              <span className="text-xs">{o.tenant_name ?? <span className="text-slate-400">unassigned</span>}</span>
            ),
          } as Column<PortOrder>,
        ]),
    {
      key: 'numbers',
      header: 'Numbers',
      align: 'right',
      render: (o) => (
        <span className="tnum">
          {o.status === 'completed' ? `${o.ported_count}/${o.number_count}` : o.number_count}
        </span>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      render: (o) => {
        const s = STATUS[o.status] ?? { tone: 'neutral' as const, label: o.status, hint: '' };
        return (
          <span title={s.hint}>
            <Badge tone={s.tone}>
              <StatusDot tone={s.tone} />
              {s.label}
            </Badge>
          </span>
        );
      },
    },
    {
      key: 'date',
      header: 'Cutover',
      render: (o) =>
        o.foc_date ? (
          <span className="text-xs font-medium text-slate-800 dark:text-neutral-200">{date(o.foc_date)}</span>
        ) : o.requested_date ? (
          <span className="text-xs text-slate-500 dark:text-neutral-400">{date(o.requested_date)} requested</span>
        ) : (
          <span className="text-xs text-slate-400">—</span>
        ),
    },
    { key: 'updated', header: 'Updated', render: (o) => <span className="text-xs">{relative(o.updated_at)}</span> },
    {
      key: 'act',
      header: '',
      align: 'right',
      render: (o) => (
        <Button size="sm" onClick={() => setOpen(o.id)}>
          Open
        </Button>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Number porting"
        subtitle={
          isCustomer
            ? `Bringing numbers to ${current?.name ?? 'your account'} from another provider`
            : current
              ? `Numbers moving in to ${current.name}`
              : 'Numbers moving in from other carriers, and where each order has got to'
        }
        actions={
          <>
            {/* Only the provider raises an order -- the API refuses it from a
                customer either way. */}
            {!isCustomer && (
              <Button needs="POST /api/porting" variant="primary" onClick={() => setCreating(true)}>
                New port request
              </Button>
            )}
          </>
        }
      />

      <div className="mb-6 grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        <StatTile label="In flight" value={String(inFlight.length)} sub="Submitted and not yet finished" />
        <StatTile
          label="Numbers moving"
          value={String(inFlight.reduce((n, o) => n + o.number_count, 0))}
          sub="Still ringing on the old carrier until cutover"
        />
        <StatTile
          label="Needs attention"
          value={String(needsAttention.length)}
          tone={needsAttention.length ? 'warning' : undefined}
          sub={needsAttention.length ? 'Rejected or not yet submitted' : 'Nothing waiting on you'}
        />
        <StatTile
          label="Completed"
          value={String(orders.filter((o) => o.status === 'completed').length)}
          sub="Numbers now live here"
        />
      </div>

      <Card>
        {isLoading ? (
          <LoadingBlock />
        ) : (
          <DataTable
            columns={columns}
            rows={orders}
            rowKey={(o) => o.id}
            paginate="port-orders"
            empty="No port requests yet — start one to bring numbers over from another carrier"
          />
        )}
      </Card>

      {portOuts.length > 0 && (
        <Card className="mt-6">
          <CardHeader
            title="Numbers leaving"
            subtitle="Ports away from us. We cannot block these — but the account should know, and billing should stop on the cutover date."
          />
          <DataTable
            rows={portOuts}
            rowKey={(p: PortOut) => p.id}
            dense
            paginate="port-outs"
            empty="Nothing on its way out"
            columns={[
              {
                key: 'numbers',
                header: 'Numbers',
                render: (p: PortOut) => <span className="tnum text-xs">{p.numbers.join(', ')}</span>,
              },
              { key: 'tenant', header: 'Account', render: (p: PortOut) => <span className="text-xs">{p.tenant_name ?? 'unknown'}</span> },
              { key: 'carrier', header: 'Going to', render: (p: PortOut) => <span className="text-xs">{p.carrier_name || 'unknown carrier'}</span> },
              {
                key: 'foc',
                header: 'Cutover',
                render: (p: PortOut) =>
                  p.foc_date ? <span className="text-xs font-medium">{date(p.foc_date)}</span> : <span className="text-xs text-slate-400">—</span>,
              },
              { key: 'status', header: 'Status', render: (p: PortOut) => <Badge tone="warning">{p.status}</Badge> },
            ]}
          />
        </Card>
      )}

      {creating && <PortFormModal onClose={() => setCreating(false)} onCreated={(id) => setOpen(id)} />}
      {open !== null && <PortDetailModal id={open} onClose={() => setOpen(null)} />}
    </>
  );
}

function PortDetailModal({ id, onClose }: { id: number; onClose: () => void }) {
  const { isCustomer, canEdit } = useAuth();
  const [adding, setAdding] = useState('');
  const [editing, setEditing] = useState(false);

  const { data: order, isLoading } = useQuery({
    queryKey: ['port', id],
    queryFn: () => api<PortDetail>(`/porting/${id}`),
    refetchInterval: 20_000,
  });

  const invalidate = [['port', id] as any, ['ports'], ['dids'], ['port-outs']];
  const refresh = useAction({
    request: () => post(`/porting/${id}/refresh`),
    invalidate,
    success: 'Checked with the carrier',
  });
  const submit = useAction({ request: () => post(`/porting/${id}/submit`), invalidate, success: 'Sent to the carrier' });
  const cancel = useAction({ request: () => post(`/porting/${id}/cancel`, {}), invalidate, success: 'Port cancelled' });
  const reopen = useAction({
    request: () => post(`/porting/${id}/reopen`),
    invalidate,
    success: 'Reopened — correct it, then submit it again',
  });
  // Fetched with the sign-in rather than opened as a link: a new tab carries
  // no sign-in, and showed "Sign in to continue" instead of the form. A draft
  // is set up with the carrier first, because the form is made from its copy.
  const loa = useAction({
    request: async () => {
      if (order?.status === 'draft' && !isCustomer) await post(`/porting/${id}/prepare`);
      await download(`/porting/${id}/loa`, `LOA-${order?.reference ?? id}.pdf`);
    },
    invalidate,
  });
  const checkPortability = useAction({
    request: () => post(`/porting/${id}/check-portability`),
    invalidate,
    success: 'Checked with the carrier',
  });

  const addNumbers = useAction({
    request: (numbers: string[]) => post(`/porting/${id}/numbers`, { numbers }),
    invalidate,
    success: 'Numbers added',
    onDone: () => setAdding(''),
  });

  if (isLoading || !order) {
    return (
      <Modal open onClose={onClose} title="Port request">
        <LoadingBlock />
      </Modal>
    );
  }

  const s = STATUS[order.status] ?? { tone: 'neutral' as const, label: order.status, hint: '' };
  const editable = order.status === 'draft' && canEdit && !isCustomer;

  if (editing) return <PortFormModal order={order} onClose={() => setEditing(false)} />;

  return (
    <Modal
      open
      onClose={onClose}
      wide
      title={`${order.reference} — ${order.losing_carrier || 'carrier not set'}`}
      description={s.hint}
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          {editable && order.numbers.length > 0 && (
            <Button needs="POST /api/porting/:id/check-portability" disabled={checkPortability.isPending} onClick={() => checkPortability.mutate(undefined)}>
              {checkPortability.isPending ? 'Checking…' : 'Check portability'}
            </Button>
          )}
          {order.loa_available && (
            <Button needs="GET /api/porting/:id/loa" disabled={loa.isPending} onClick={() => loa.mutate(undefined)}>
              {loa.isPending ? 'Fetching…' : 'Download LOA'}
            </Button>
          )}
          {editable && <Button needs="PATCH /api/porting/:id" onClick={() => setEditing(true)}>Edit details</Button>}
          {!['completed', 'cancelled'].includes(order.status) && (
            <Button needs="POST /api/porting/:id/refresh" disabled={refresh.isPending} onClick={() => refresh.mutate(undefined)}>
              {refresh.isPending ? 'Checking…' : 'Check status'}
            </Button>
          )}
          {canEdit && !isCustomer && !['completed', 'cancelled'].includes(order.status) && (
            <Button needs="POST /api/porting/:id/cancel" variant="ghost" onClick={() => confirm(`Cancel ${order.reference}?`) && cancel.mutate(undefined)}>
              Cancel port
            </Button>
          )}
          {canEdit && order.can_reopen && (
            <Button needs="POST /api/porting/:id/reopen" variant="primary" disabled={reopen.isPending} onClick={() => reopen.mutate(undefined)}>
              Correct and resubmit
            </Button>
          )}
          {!isCustomer && order.status === 'draft' && (
            <Button needs="POST /api/porting/:id/submit"
              variant="primary"
              disabled={!order.can_submit || submit.isPending}
              title={order.can_submit ? '' : `Still needed: ${order.blockers.join(', ')}`}
              onClick={() => submit.mutate(undefined)}
            >
              {submit.isPending ? 'Submitting…' : 'Submit to carrier'}
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-5">
        <ErrorNote error={refresh.error || submit.error || cancel.error || addNumbers.error || loa.error || reopen.error} />

        <div className="flex flex-wrap items-center gap-3">
          <Badge tone={s.tone}>
            <StatusDot tone={s.tone} />
            {s.label}
          </Badge>
          {order.foc_date && (
            <span className="text-sm text-slate-700 dark:text-neutral-300">
              Cutover <strong>{date(order.foc_date)}</strong>
            </span>
          )}
          {!order.foc_date && order.requested_date && (
            <span className="text-sm text-slate-500 dark:text-neutral-400">
              Requested {date(order.requested_date)}
            </span>
          )}
        </div>

        {order.last_error && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
            <p className="font-medium">The carrier rejected this order</p>
            <p className="mt-0.5 text-xs">{order.last_error}</p>
          </div>
        )}

        {order.status === 'draft' && order.blockers.length > 0 && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
            <p className="font-medium">Not ready to submit</p>
            <p className="mt-0.5 text-xs">Still needed: {order.blockers.join(', ')}</p>
          </div>
        )}

        <div className="grid gap-5 lg:grid-cols-2">
          <div>
            <h4 className="mb-2 text-xs font-semibold tracking-wide text-slate-500 uppercase dark:text-neutral-400">
              Numbers ({order.numbers.length})
            </h4>
            <div className="space-y-1">
              {order.numbers.map((n) => (
                <div key={n.id} className="flex items-center justify-between gap-2 text-sm">
                  <span className="tnum">{n.e164}</span>
                  <span className="flex items-center gap-1.5">
                    {n.portable === 0 && (
                      <span title={n.portability_note}>
                        <Badge tone="critical">cannot port</Badge>
                      </span>
                    )}
                    {n.portable === 1 && <Badge tone="good">portable</Badge>}
                    <Badge tone={n.status === 'ported' ? 'good' : n.status === 'rejected' ? 'critical' : 'neutral'}>
                      {n.status}
                    </Badge>
                  </span>
                </div>
              ))}
              {!order.numbers.length && (
                <p className="text-xs text-slate-500 dark:text-neutral-400">No numbers on this order yet.</p>
              )}
            </div>

            {editable && (
              <div className="mt-3 flex gap-2">
                <Input
                  value={adding}
                  placeholder="+12165550123, +12165550124"
                  onChange={(e) => setAdding(e.target.value)}
                />
                <Button needs="POST /api/porting/:id/numbers"
                  size="sm"
                  disabled={!adding.trim() || addNumbers.isPending}
                  onClick={() =>
                    addNumbers.mutate(adding.split(/[,\s]+/).map((v) => v.trim()).filter(Boolean))
                  }
                >
                  Add
                </Button>
              </div>
            )}
          </div>

          <div>
            <h4 className="mb-2 text-xs font-semibold tracking-wide text-slate-500 uppercase dark:text-neutral-400">
              Account with the losing carrier
            </h4>
            <dl className="space-y-1.5 text-sm">
              {[
                ['Carrier', order.losing_carrier],
                ['Account number', order.account_number],
                ['PIN', order.account_pin],
                ['Authorised by', order.authorized_name],
                ['Business name', order.business_name],
                [
                  'Service address',
                  [order.service_street, order.service_city, order.service_state, order.service_postal]
                    .filter(Boolean)
                    .join(', '),
                ],
              ].map(([k, v]) => (
                <div key={k} className="flex justify-between gap-3">
                  <dt className="text-slate-500 dark:text-neutral-400">{k}</dt>
                  <dd className="text-right text-slate-800 dark:text-neutral-200">
                    {v || <span className="text-slate-400">not set</span>}
                  </dd>
                </div>
              ))}
            </dl>
            <p className="mt-2 text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
              These have to match the losing carrier's records exactly — a mismatched account number is the
              most common reason a port is refused.
            </p>
          </div>
        </div>

        <PortDocuments order={order} editable={editable} />

        <div>
          <h4 className="mb-2 text-xs font-semibold tracking-wide text-slate-500 uppercase dark:text-neutral-400">
            History
          </h4>
          <ol className="space-y-1.5">
            {order.events.map((e) => (
              <li key={e.id} className="flex gap-3 text-sm">
                <span className="w-28 shrink-0 text-xs text-slate-500 dark:text-neutral-400">
                  {relative(e.created_at)}
                </span>
                <span className="font-medium text-slate-800 dark:text-neutral-200">
                  {STATUS[e.status]?.label ?? e.status}
                </span>
                <span className="text-slate-500 dark:text-neutral-400">{e.message}</span>
              </li>
            ))}
          </ol>
        </div>
      </div>
    </Modal>
  );
}

const DOCUMENTS = [
  { kind: 'loa', label: 'Signed Letter of Authorization' },
  { kind: 'invoice', label: 'Recent bill from the losing carrier' },
] as const;

/** What the server accepts, said here so a large scan is refused before it is sent. */
const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;

const size = (bytes: number) =>
  bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/**
 * The signed LOA and the bill. Most carriers refuse a port without both, so
 * a draft says what is missing; it can still be submitted, because the few
 * that ask for neither exist too.
 */
function PortDocuments({ order, editable }: { order: PortDetail; editable: boolean }) {
  const invalidate = [['port', order.id] as any];
  const upload = useAction({
    request: async ({ kind, file }: { kind: string; file: File }) => {
      if (file.size > MAX_DOCUMENT_BYTES) {
        throw new Error(`That file is ${size(file.size)}. A document can be up to 10 MB — scan it at a lower resolution or save it as a PDF.`);
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
      return post(`/porting/${order.id}/documents/${kind}`, { document: btoa(binary), filename: file.name });
    },
    invalidate,
    success: 'Uploaded — it goes to the carrier when the order is submitted',
  });
  const open = useAction({
    request: (doc: PortDocument) => download(`/porting/${order.id}/documents/${doc.id}`, doc.filename),
  });
  const remove = useAction({
    request: (doc: PortDocument) => del(`/porting/${order.id}/documents/${doc.id}`),
    invalidate,
    success: 'Removed',
  });

  return (
    <div>
      <h4 className="mb-2 text-xs font-semibold tracking-wide text-slate-500 uppercase dark:text-neutral-400">Documents</h4>
      <ErrorNote error={upload.error || open.error || remove.error} />
      <div className="space-y-2">
        {DOCUMENTS.map(({ kind, label }) => {
          const doc = order.documents.find((d) => d.kind === kind);
          return (
            <div key={kind} className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <div className="min-w-0">
                <p className="text-slate-800 dark:text-neutral-200">{label}</p>
                <p className="truncate text-xs text-slate-500 dark:text-neutral-400">
                  {doc
                    ? `${doc.filename} (${size(doc.bytes)}), uploaded ${relative(doc.uploaded_at)}${doc.sent_at ? ', sent to the carrier' : ''}`
                    : editable
                      ? 'Not uploaded. Most carriers refuse a port without it.'
                      : 'None on file here'}
                </p>
              </div>
              <span className="flex items-center gap-1.5">
                {doc && (
                  <Button needs="GET /api/porting/:id/documents/:documentId" size="sm" disabled={open.isPending} onClick={() => open.mutate(doc)}>
                    Download
                  </Button>
                )}
                {doc && editable && (
                  <Button needs="DELETE /api/porting/:id/documents/:documentId" size="sm" variant="ghost" disabled={remove.isPending} onClick={() => remove.mutate(doc)}>
                    Remove
                  </Button>
                )}
                {editable && (
                  <Input
                    type="file"
                    aria-label={`${doc ? 'Replace' : 'Upload'}: ${label}`}
                    className="w-56"
                    disabled={upload.isPending}
                    accept=".pdf,.png,.jpg,.jpeg,.tif,.tiff,application/pdf,image/png,image/jpeg,image/tiff"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      e.target.value = '';
                      if (file) upload.mutate({ kind, file });
                    }}
                  />
                )}
              </span>
            </div>
          );
        })}
      </div>
      {editable && (
        <p className="mt-2 text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
          Download the LOA, have the person named above sign it, and upload the signed copy here with a bill no more
          than about a month old. A PDF, or a JPEG, PNG or TIFF scan, up to 10 MB each. Stored encrypted.
        </p>
      )}
    </div>
  );
}

/** Raises a port, or corrects the details of one that is still a draft. */
function PortFormModal({ order, onClose, onCreated }: { order?: PortDetail; onClose: () => void; onCreated?: (id: number) => void }) {
  const { isCustomer } = useAuth();
  const { tenants, tenantId, current } = useTenant();
  const [form, setForm] = useState<any>({
    // Pre-filled with the company being worked in. Raising a port while
    // looking at Acme means it is Acme's port, and making somebody say so a
    // second time is how orders end up assigned to nobody -- which is also
    // how a draft ends up holding one company's carrier credentials with no
    // company on it.
    tenant_id: tenantId ? String(tenantId) : '',
    losing_carrier: order?.losing_carrier ?? '',
    account_number: order?.account_number ?? '',
    account_pin: order?.account_pin ?? '',
    authorized_name: order?.authorized_name ?? '',
    business_name: order?.business_name ?? '',
    service_street: order?.service_street ?? '',
    service_city: order?.service_city ?? '',
    service_state: order?.service_state ?? '',
    service_postal: order?.service_postal ?? '',
    requested_date: order?.requested_date ?? '',
    numbers: '',
  });
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));

  const save = useAction({
    request: ({ tenant_id, numbers, ...details }: any) =>
      order
        ? patch(`/porting/${order.id}`, details)
        : post('/porting', {
            ...details,
            tenant_id: tenant_id ? Number(tenant_id) : undefined,
            numbers: numbers.split(/[,\s]+/).map((v: string) => v.trim()).filter(Boolean),
          }),
    invalidate: [['ports'], ...(order ? [['port', order.id]] : [])],
    success: order ? 'Details saved' : 'Port request created',
    onDone: (saved: any) => {
      onClose();
      if (!order && saved?.id) onCreated?.(saved.id);
    },
  });

  return (
    <Modal
      open
      onClose={onClose}
      wide
      title={order ? `Edit ${order.reference}` : 'Port numbers in'}
      description={order ? 'As they appear on the losing carrier’s bill' : 'Saved as a draft first — nothing goes to the carrier until it is submitted'}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(form)}>
            {save.isPending ? 'Saving…' : order ? 'Save' : 'Create draft'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />

        <div className="grid gap-4 sm:grid-cols-2">
          {/* The account this tab is in, and no other: a port is that
              customer's. The picker is only for the rare page opened with
              no account, which the app no longer links to. */}
          {!order && !isCustomer && current && (
            <Field label="Customer account" className="sm:col-span-2" hint="Porting is raised for the account you are in">
              <Input value={current.name} readOnly disabled />
            </Field>
          )}
          {!order && !isCustomer && !current && (
            <Field label="Customer account" className="sm:col-span-2">
              <Select value={form.tenant_id} onChange={(e) => set({ tenant_id: e.target.value })}>
                <option value="">Choose account…</option>
                {tenants.filter((t) => t.status !== 'cancelled').map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          {!order && (
            <Field
              label="Numbers to port"
              className="sm:col-span-2"
              hint="E.164, separated by commas or spaces — e.g. +12165550123"
              error={fieldError(save.error, 'numbers')}
            >
              <Input value={form.numbers} onChange={(e) => set({ numbers: e.target.value })} placeholder="+12165550123, +12165550124" />
            </Field>
          )}
          <Field label="Losing carrier">
            <Input value={form.losing_carrier} onChange={(e) => set({ losing_carrier: e.target.value })} placeholder="AT&T" />
          </Field>
          <Field label="Requested cutover date" hint="The carrier confirms the real date">
            <Input type="date" value={form.requested_date} onChange={(e) => set({ requested_date: e.target.value })} />
          </Field>
          <Field label="Account number with them">
            <Input value={form.account_number} onChange={(e) => set({ account_number: e.target.value })} />
          </Field>
          <Field label="Account PIN / passcode">
            <Input value={form.account_pin} onChange={(e) => set({ account_pin: e.target.value })} />
          </Field>
          <Field label="Authorised by" hint="The person named on the Letter of Authorisation">
            <Input value={form.authorized_name} onChange={(e) => set({ authorized_name: e.target.value })} />
          </Field>
          <Field label="Business name on the account">
            <Input value={form.business_name} onChange={(e) => set({ business_name: e.target.value })} />
          </Field>
          <Field label="Service street" className="sm:col-span-2">
            <Input value={form.service_street} onChange={(e) => set({ service_street: e.target.value })} />
          </Field>
          <Field label="City">
            <Input value={form.service_city} onChange={(e) => set({ service_city: e.target.value })} />
          </Field>
          <Field label="State">
            <Input value={form.service_state} onChange={(e) => set({ service_state: e.target.value })} />
          </Field>
          <Field label="ZIP">
            <Input value={form.service_postal} onChange={(e) => set({ service_postal: e.target.value })} />
          </Field>
        </div>

        <p className="rounded-lg bg-slate-50 px-3 py-2.5 text-xs leading-relaxed text-slate-600 dark:bg-neutral-900 dark:text-neutral-400">
          The account details have to match the losing carrier's records exactly — a mismatch is the most
          common reason a port is refused. Numbers keep ringing on the old carrier until the cutover date
          the carrier confirms, so nothing is interrupted while the order is in flight.
        </p>
      </div>
    </Modal>
  );
}
