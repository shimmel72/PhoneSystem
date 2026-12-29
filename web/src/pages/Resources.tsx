import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, apiPage, qs } from '../lib/api';
import { fieldError } from '../lib/errors';
import { useAuth } from '../lib/auth';
import { may, onlyWhatMay } from '../lib/may';
import { useTenantScope } from '../lib/tenant';
import { del, patch, post, useAction, usePaging } from '../lib/hooks';
import { dateTime, phone } from '../lib/format';
import { StatTile } from '../components/charts';
import {
  Badge, Button, Card, CardHeader, Column, DataTable, EmptyState, ErrorNote, Field, Input,
  LoadingBlock, Modal, PageHeader, Select, StatusDot, statusTone, useToast,
} from '../components/ui';

type Resource = {
  kind: 'fax_ata' | 'paging' | 'virtual' | 'mailbox' | 'web_fax';
  id: number;
  ref: string;
  name: string;
  status: string;
  extension_number?: string;
  did_e164?: string | null;
  mailbox?: string;
  email?: string;
  deliver_to?: string;
  fax_mode?: string;
  device_label?: string;
  call_forward?: string;
  general?: boolean;
  gaps: string[];
};

type Listing = {
  resources: Resource[];
  counts: Record<string, number>;
  total: number;
  incomplete: number;
};

const KIND_LABEL: Record<string, string> = {
  fax_ata: 'Fax adapter',
  web_fax: 'Web fax',
  paging: 'Paging adapter',
  virtual: 'Virtual extension',
  mailbox: 'Shared mailbox',
};

/**
 * Everything on the account that is not a person.
 *
 * One list rather than four screens, because the question people arrive with
 * is "what else is on here, and is any of it broken" — not "show me the fax
 * adapters". The kind is a filter over the answer.
 */
export function Resources() {
  const { canEdit } = useAuth();
  // `ready` rather than the params alone: an admin's account selection arrives
  // a tick after the page mounts, so firing immediately asks an
  // account-scoped endpoint which account with no answer, and gets a 400 on
  // every load. The list recovers on the retry, so the only trace was two
  // failed requests in the console.
  const { params, ready } = useTenantScope();
  const [kind, setKind] = useState('');
  const [onlyGaps, setOnlyGaps] = useState(false);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Resource | null>(null);

  const query = { ...params, ...(kind ? { kind } : {}), ...(onlyGaps ? { incomplete: true } : {}) };
  const key = ['resources', query];
  // isPending, not isLoading. `isLoading` is `isPending && isFetching`, so a
  // query held back by `enabled` reports false -- and with `data` defaulted to
  // an empty list, the page then states as fact that there is nothing here.
  // "You have no users" when you have two is worse than a spinner.
  const { data, isPending: isLoading } = useQuery({
    queryKey: key,
    queryFn: () => api<Listing>(`/resources${qs(query as any)}`),
    enabled: ready,
  });

  const remove = useAction({
    request: (r: Resource) => del(`/resources/fax/${r.id}`),
    invalidate: [['resources'], ['extensions'], ['dids']],
    success: 'Fax line removed',
  });

  const rows = data?.resources ?? [];

  const columns: Column<Resource>[] = [
    {
      key: 'name',
      header: 'Resource',
      render: (r) => (
        <div>
          <p className="font-medium text-slate-900 dark:text-neutral-100">{r.name}</p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">{KIND_LABEL[r.kind]}</p>
        </div>
      ),
    },
    {
      key: 'reach',
      header: 'Reached on',
      render: (r) => (
        <div className="text-sm">
          {r.did_e164 && <p className="tnum text-slate-800 dark:text-neutral-200">{phone(r.did_e164)}</p>}
          {r.extension_number && (
            <p className="tnum text-xs text-slate-500 dark:text-neutral-400">ext {r.extension_number}</p>
          )}
          {r.mailbox && !r.extension_number && (
            <p className="tnum text-xs text-slate-500 dark:text-neutral-400">mailbox {r.mailbox}</p>
          )}
          {!r.did_e164 && !r.extension_number && !r.mailbox && (
            <span className="text-xs text-slate-400 dark:text-neutral-500">—</span>
          )}
        </div>
      ),
    },
    {
      key: 'detail',
      header: 'Delivery',
      render: (r) => (
        <span className="text-xs text-slate-600 dark:text-neutral-300">
          {r.deliver_to || r.email || (r.call_forward ? `forwards to ${r.call_forward}` : '')}
          {r.fax_mode ? <Badge tone="neutral">{r.fax_mode}</Badge> : null}
        </span>
      ),
    },
    {
      key: 'state',
      header: 'Working',
      // The point of the screen. A row that exists is not a thing that
      // functions, and nobody owns these well enough to notice on their own.
      render: (r) =>
        r.gaps.length ? (
          <span title={r.gaps.join('; ')}>
            <Badge tone="warning">{r.gaps[0]}</Badge>
          </span>
        ) : (
          <Badge tone={statusTone(r.status)}>
            <StatusDot tone={statusTone(r.status)} />
            {r.status}
          </Badge>
        ),
    },
    ...(canEdit
      ? [
          {
            key: 'act',
            header: '',
            align: 'right' as const,
            render: (r: Resource) =>
              r.kind === 'fax_ata' || r.kind === 'web_fax' ? (
                <div className="flex justify-end gap-1.5">
                  <Button size="sm" onClick={() => setEditing(r)}>
                    Edit
                  </Button>
                  <Button needs="DELETE /api/resources/fax/:id"
                    size="sm"
                    variant="ghost"
                    onClick={() => confirm(`Remove ${r.name}?`) && remove.mutate(r)}
                  >
                    Delete
                  </Button>
                </div>
              ) : (
                // Virtual lines and mailboxes are edited where they already
                // live, rather than given a second editor here that could
                // drift from the first.
                <a
                  className="text-sm text-brand-600 hover:underline dark:text-brand-400"
                  href={r.kind === 'virtual' ? '/users' : '/voicemail'}
                >
                  Manage
                </a>
              ),
          },
        ]
      : []),
  ];

  return (
    <>
      <PageHeader
        title="Resources"
        subtitle="Fax lines, paging adapters, virtual extensions and shared mailboxes — everything on the account that is not a person"
        actions={
          canEdit && (
            <Button variant="primary" onClick={() => setCreating(true)}>
              Create a resource
            </Button>
          )
        }
      />

      <div className="mb-6 grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        <StatTile label="Fax lines" value={(data?.counts.fax_ata ?? 0) + (data?.counts.web_fax ?? 0)}
          sub={`${data?.counts.web_fax ?? 0} web, ${data?.counts.fax_ata ?? 0} on an adapter`} />
        <StatTile label="Virtual extensions" value={data?.counts.virtual ?? 0} sub="Numbers with no handset" />
        <StatTile label="Shared mailboxes" value={data?.counts.mailbox ?? 0} sub="No single person holds them" />
        <StatTile
          label="Not working"
          value={data?.incomplete ?? 0}
          tone={data?.incomplete ? 'warning' : 'good'}
          sub={data?.incomplete ? 'Configured but incomplete' : 'Everything is reachable'}
        />
      </div>

      <Card>
        <CardHeader
          title="Everything on the account"
          subtitle={`${rows.length} of ${data?.total ?? 0}`}
          action={
            <div className="flex gap-2">
              <Select value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Kind" className="w-48">
                <option value="">All kinds</option>
                {Object.entries(KIND_LABEL).map(([v, l]) => (
                  <option key={v} value={v}>
                    {l}
                  </option>
                ))}
              </Select>
              <Button variant={onlyGaps ? 'primary' : undefined} onClick={() => setOnlyGaps((v) => !v)}>
                Needs attention
              </Button>
            </div>
          }
        />
        {isLoading ? (
          <LoadingBlock />
        ) : rows.length === 0 ? (
          <EmptyState
            title={onlyGaps ? 'Everything is reachable' : 'Nothing here yet'}
            hint={
              onlyGaps
                ? 'No resource is missing a number or a delivery address.'
                : 'Fax lines, paging adapters, virtual extensions and shared mailboxes appear here once created.'
            }
          />
        ) : (
          <DataTable columns={columns} rows={rows} rowKey={(r) => r.ref} paginate="resources" />
        )}
      </Card>

      {may('GET /api/resources/fax-messages') && (
        <FaxLog
          params={params}
          ready={ready}
          canEdit={canEdit}
          lines={rows.filter((r) => r.kind === 'web_fax' || r.kind === 'fax_ata')}
        />
      )}

      {creating && <CreateModal onClose={() => setCreating(false)} invalidate={key} params={params} />}
      {editing && <FaxModal line={editing} onClose={() => setEditing(null)} invalidate={key} params={params} />}
    </>
  );
}

/**
 * Creating one resource, completely.
 *
 * This was a bulk form, on the theory that a practice moving in brings forty
 * fax numbers rather than one. What it actually produced was forty rows named
 * "Fax 1".."Fax 40", none of which had a number pointed at it, hardware
 * recorded against it or an address to deliver to — so the run created forty
 * things that looked finished on this screen and none that worked.
 *
 * So: one at a time, with everything that makes it work asked for here. The
 * number is what makes a resource reachable, which is why it is on this form
 * rather than a second trip to the Phone numbers screen.
 */
function CreateModal({ onClose, invalidate, params }: { onClose: () => void; invalidate: any[]; params: any }) {
  const [form, setForm] = useState({
    kind: 'fax_ata',
    name: '',
    number: '',
    did_id: '',
    deliver_to: '',
    fax_mode: 't38',
    email: '',
    vendor: '',
    model: '',
    mac_address: '',
  });
  // Whether the extension number was typed. The suggestion fills the field
  // while it is untouched and stops the moment somebody types, so it cannot
  // overwrite what they are in the middle of entering.
  const [numberTouched, setNumberTouched] = useState(false);
  const set = (p: Partial<typeof form>) => setForm((f) => ({ ...f, ...p }));

  const { data: options } = useQuery({
    queryKey: ['resource-options'],
    queryFn: () => api<any>('/resources/options'),
  });
  const kindInfo = options?.kinds?.find((k: any) => k.value === form.kind);
  const needsNumber = kindInfo ? kindInfo.needs_number : form.kind !== 'web_fax';
  const hasHardware = kindInfo?.has_hardware ?? false;

  // Only numbers that are not already answering somewhere: offering one that
  // is would put a 409 in front of somebody who had no way of knowing.
  const { data: dids = [] } = useQuery({
    queryKey: ['dids', params],
    queryFn: () => api<any[]>(`/dids${qs(params)}`),
  });
  const free = dids.filter((d: any) => d.status === 'active' && (!d.destination_id || d.destination_type === 'unrouted'));

  const { data: suggestion } = useQuery({
    queryKey: ['resource-next-number', params],
    queryFn: () => api<any>(`/resources/next-number${qs(params)}`),
    enabled: needsNumber,
  });
  const number = numberTouched ? form.number : (form.number || suggestion?.number || '');

  const create = useAction({
    request: () =>
      post(`/resources${qs(params)}`, onlyWhatMay('POST /api/resources', {
        kind: form.kind,
        name: form.name,
        ...(needsNumber ? { number } : {}),
        ...(form.did_id ? { did_id: Number(form.did_id) } : {}),
        ...(form.kind === 'web_fax' ? { deliver_to: form.deliver_to } : {}),
        ...(form.kind === 'fax_ata' ? { fax_mode: form.fax_mode } : {}),
        ...(form.kind === 'mailbox' ? { email: form.email } : {}),
        ...(hasHardware
          ? { vendor: form.vendor, model: form.model, mac_address: form.mac_address }
          : {}),
        tenant_id: params.tenantId,
      })),
    invalidate: [invalidate, ['resources'], ['extensions'], ['voicemail-boxes'], ['devices'], ['dids']],
    success: (d: any) => `${d.name} created`,
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      title="Create a resource"
      description="Something on the account that is not a person"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            disabled={create.isPending || (needsNumber && !number)}
            onClick={() => create.mutate(undefined)}
          >
            {create.isPending ? 'Creating…' : 'Create'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={create.error} />

        <Field label="What to create" hint={kindInfo?.hint}>
          <Select value={form.kind} onChange={(e) => set({ kind: e.target.value })}>
            {/* A web fax line has to be told where faxes are emailed, which
                support staff are not given to decide. */}
            {Object.entries(KIND_LABEL).filter(([v]) => v !== 'web_fax' || may('POST /api/resources#deliver_to')).map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </Select>
        </Field>

        <Field label="Name" error={fieldError(create.error, 'name')}>
          <Input
            value={form.name}
            onChange={(e) => set({ name: e.target.value })}
            placeholder={KIND_LABEL[form.kind]}
          />
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          {needsNumber && (
            <Field
              label="Extension number"
              hint={
                suggestion?.problem
                  ? suggestion.problem
                  : !numberTouched && suggestion?.number
                    ? `${suggestion.number} is free — change it if you want another`
                    : 'What people dial from inside to reach it'
              }
              error={fieldError(create.error, 'number')}
            >
              <Input
                type="number"
                value={number}
                onChange={(e) => {
                  setNumberTouched(true);
                  set({ number: e.target.value });
                }}
              />
            </Field>
          )}

          <Field
            label="Phone number"
            hint={
              free.length
                ? 'The outside number that reaches it. Optional.'
                : 'No unrouted numbers on this account — assign one under Phone numbers first.'
            }
          >
            <Select value={form.did_id} onChange={(e) => set({ did_id: e.target.value })} disabled={!free.length}>
              <option value="">No outside number</option>
              {free.map((d: any) => (
                <option key={d.id} value={d.id}>
                  {phone(d.e164)}
                  {d.label ? ` — ${d.label}` : ''}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        {hasHardware && (
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Make">
              <Input
                value={form.vendor}
                onChange={(e) => set({ vendor: e.target.value })}
                placeholder={form.kind === 'paging' ? 'Algo' : 'Grandstream'}
              />
            </Field>
            <Field label="Model">
              <Input
                value={form.model}
                onChange={(e) => set({ model: e.target.value })}
                placeholder={form.kind === 'paging' ? '8301' : 'HT802'}
              />
            </Field>
            {/* Any spelling is accepted and stored one way. A config file is
                fetched by the exact string the box puts in the URL, so two
                people typing one MAC two ways must not make two devices. */}
            <Field label="MAC address" hint="Optional — needed for zero-touch provisioning" error={fieldError(create.error, 'mac_address')}>
              <Input
                value={form.mac_address}
                onChange={(e) => set({ mac_address: e.target.value })}
                placeholder="00:15:65:ab:12:cd"
              />
            </Field>
          </div>
        )}

        {form.kind === 'web_fax' && (
          <Field
            label="Deliver received faxes to"
            hint="Required. Without it the switch answers, receives the whole fax, and has nowhere to put it."
            error={fieldError(create.error, 'deliver_to')}
          >
            <Input
              type="email"
              value={form.deliver_to}
              onChange={(e) => set({ deliver_to: e.target.value })}
              placeholder="faxes@example.com"
            />
          </Field>
        )}

        {form.kind === 'fax_ata' && (
          <Field label="How fax travels" hint={options?.fax_modes?.find((m: any) => m.value === form.fax_mode)?.hint}>
            <Select value={form.fax_mode} onChange={(e) => set({ fax_mode: e.target.value })}>
              {(options?.fax_modes ?? []).map((m: any) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </Select>
          </Field>
        )}

        {form.kind === 'mailbox' && (
          <Field needs="POST /api/resources#email" label="Email messages to" hint="Optional. A mailbox with no email is checked by dialling *98.">
            <Input
              type="email"
              value={form.email}
              onChange={(e) => set({ email: e.target.value })}
              placeholder="support@example.com"
            />
          </Field>
        )}
      </div>
    </Modal>
  );
}

/** A fax line's number and delivery — the two things that decide if it works. */
function FaxModal({
  line,
  onClose,
  invalidate,
  params,
}: {
  line: Resource;
  onClose: () => void;
  invalidate: any[];
  params: any;
}) {
  const [form, setForm] = useState({
    name: line.name,
    deliver_to: line.deliver_to ?? '',
    did_id: null as number | null,
  });

  const { data: dids = [] } = useQuery({
    queryKey: ['dids', params],
    queryFn: () => api<any[]>(`/dids${qs(params)}`),
  });

  const save = useAction({
    request: () =>
      patch(`/resources/fax/${line.id}`, onlyWhatMay('PATCH /api/resources/fax/:id', {
        name: form.name,
        deliver_to: form.deliver_to,
        ...(form.did_id ? { did_id: form.did_id } : {}),
      })),
    invalidate: [invalidate, ['resources'], ['dids']],
    success: 'Fax line saved',
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      title={line.name}
      description={line.kind === 'web_fax' ? 'Received faxes are emailed — no hardware' : 'A fax machine on an adapter'}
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
        {line.gaps.length > 0 && (
          <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
            {line.gaps.join('. ')}.
          </p>
        )}

        <Field label="Name">
          <Input value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
        </Field>

        <Field label="Number that reaches it" hint={line.did_e164 ? `Currently ${phone(line.did_e164)}` : 'Not set — nothing can send to it'}>
          <Select
            value={form.did_id ?? ''}
            onChange={(e) => setForm((f) => ({ ...f, did_id: e.target.value ? Number(e.target.value) : null }))}
          >
            <option value="">{line.did_e164 ? 'Leave as it is' : 'Choose a number…'}</option>
            {dids.map((d) => (
              <option key={d.id} value={d.id}>
                {phone(d.e164)}
                {d.label ? ` — ${d.label}` : ''}
              </option>
            ))}
          </Select>
        </Field>

        {line.kind === 'web_fax' && (
          <Field needs="PATCH /api/resources/fax/:id#deliver_to" label="Deliver received faxes to" hint="Where the received TIFF is emailed">
            <Input
              type="email"
              value={form.deliver_to}
              onChange={(e) => setForm((f) => ({ ...f, deliver_to: e.target.value }))}
            />
          </Field>
        )}
      </div>
    </Modal>
  );
}

type FaxMessage = {
  id: number;
  direction: 'inbound' | 'outbound';
  from_number: string;
  to_number: string;
  pages: number;
  status: 'queued' | 'sending' | 'delivered' | 'received' | 'failed';
  error: string;
  sent_by: string;
  line_name: string | null;
  delivered_to: string;
  delivery_status: '' | 'pending' | 'sent' | 'filed' | 'skipped' | 'failed';
  delivery_error: string;
  delivery_attempts: number;
  has_document: boolean;
  created_at: string;
  completed_at: string | null;
};

const STATUS_TONE: Record<string, any> = {
  delivered: 'good',
  received: 'good',
  failed: 'critical',
  queued: 'info',
  sending: 'info',
};

/**
 * Every fax in and out.
 *
 * "Did it go" is the only question anybody asks about a fax, and it cannot be
 * answered when send is pressed — the carrier has to dial, wait for the far
 * machine and come back. So this polls while anything is in flight, and stops
 * once nothing is.
 */
function FaxLog({
  params, ready, canEdit, lines,
}: { params: any; ready: boolean; canEdit: boolean; lines: Resource[] }) {
  const [sending, setSending] = useState(false);
  const [direction, setDirection] = useState('');

  const query = { ...params, ...(direction ? { direction } : {}) };
  const paging = usePaging('fax-log', query);
  const key = ['fax-messages', query, paging.offset, paging.limit];
  const { data } = useQuery({
    queryKey: key,
    queryFn: () => api<{ messages: FaxMessage[]; total: number; in_flight: number }>(
      `/resources/fax-messages${qs({ ...query, limit: paging.limit, offset: paging.offset } as any)}`,
    ),
    // Only while something is actually moving. Polling a log that cannot
    // change is a request every few seconds for no reason.
    refetchInterval: (q) => ((q.state.data as any)?.in_flight ? 5000 : false),
    enabled: ready,
  });

  const messages = data?.messages ?? [];

  return (
    <>
      <Card className="mt-6">
        <CardHeader
          title="Fax activity"
          subtitle={
            data?.in_flight
              ? `${data.in_flight} still in flight — this updates on its own`
              : `${data?.total ?? 0} in and out`
          }
          action={
            <div className="flex gap-2">
              <Select value={direction} onChange={(e) => setDirection(e.target.value)} aria-label="Direction" className="w-40">
                <option value="">Both ways</option>
                <option value="inbound">Received</option>
                <option value="outbound">Sent</option>
              </Select>
              {canEdit && (
                <Button variant="primary" onClick={() => setSending(true)} disabled={!lines.length}>
                  Send a fax
                </Button>
              )}
            </div>
          }
        />
        {messages.length === 0 ? (
          <EmptyState
            title="No faxes yet"
            hint={
              lines.length
                ? 'Received faxes appear here, and so does anything sent from the portal.'
                : 'Create a fax line first — there is nothing to send from yet.'
            }
          />
        ) : (
          <DataTable
            rows={messages}
            rowKey={(m) => m.id}
            dense
            columns={[
              {
                key: 'dir',
                header: '',
                render: (m: FaxMessage) => (
                  <Badge tone="neutral">{m.direction === 'inbound' ? 'in' : 'out'}</Badge>
                ),
              },
              {
                key: 'party',
                header: 'From / to',
                render: (m: FaxMessage) => (
                  <div className="tnum text-sm">
                    <p className="text-slate-800 dark:text-neutral-200">
                      {phone(m.direction === 'inbound' ? m.from_number : m.to_number)}
                    </p>
                    <p className="text-xs text-slate-500 dark:text-neutral-400">{m.line_name ?? ''}</p>
                  </div>
                ),
              },
              { key: 'pages', header: 'Pages', align: 'right', render: (m: FaxMessage) => <span className="tnum">{m.pages || '—'}</span> },
              {
                key: 'status',
                header: 'Result',
                render: (m: FaxMessage) => (
                  <div>
                    <Badge tone={STATUS_TONE[m.status] ?? 'neutral'}>{m.status}</Badge>
                    {m.error && (
                      <p className="mt-0.5 max-w-[18rem] text-xs text-red-600 dark:text-red-400">{m.error}</p>
                    )}
                    {/* A fax can arrive perfectly and still not reach the
                        person waiting for it. Different failure, different fix. */}
                    <DeliveryNote message={m} />
                  </div>
                ),
              },
              {
                key: 'when',
                header: 'When',
                render: (m: FaxMessage) => (
                  <span className="text-xs text-slate-500 dark:text-neutral-400">
                    {dateTime(m.created_at)}
                    {m.sent_by ? ` · ${m.sent_by}` : ''}
                  </span>
                ),
              },
              {
                key: 'doc',
                header: '',
                align: 'right',
                render: (m: FaxMessage) => (
                  <div className="flex justify-end gap-1">
                    {canEdit && NEEDS_RESEND.has(m.delivery_status) && (
                      <Redeliver id={m.id} invalidate={key} />
                    )}
                    {m.has_document ? <OpenDocument id={m.id} /> : null}
                  </div>
                ),
              },
            ]}
            paginate={{ ...paging, total: data?.total ?? 0 }}
          />
        )}
      </Card>

      {sending && <SendFaxModal lines={lines} params={params} invalidate={key} onClose={() => setSending(false)} />}
    </>
  );
}

/** Sending one. The document goes up base64 — faxes are small, and this keeps it one request. */
function SendFaxModal({
  lines,
  params,
  invalidate,
  onClose,
}: {
  lines: Resource[];
  params: any;
  invalidate: any[];
  onClose: () => void;
}) {
  const sendable = lines.filter((l) => l.did_e164);
  const [form, setForm] = useState({ fax_line_id: sendable[0]?.id ?? 0, to: '' });
  const [file, setFile] = useState<{ name: string; data: string; size: number } | null>(null);

  const send = useAction({
    request: () =>
      post(`/resources/fax-messages${qs(params)}`, {
        ...form,
        document: file?.data,
        filename: file?.name,
      }),
    invalidate: [invalidate, ['fax-messages']],
    success: 'Queued — the carrier is dialling. The log updates when it settles.',
    onDone: onClose,
  });

  const pick = async (f: File | undefined) => {
    if (!f) return setFile(null);
    const buf = await f.arrayBuffer();
    let binary = '';
    const bytes = new Uint8Array(buf);
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    setFile({ name: f.name, data: btoa(binary), size: f.size });
  };

  return (
    <Modal
      open
      onClose={onClose}
      title="Send a fax"
      description="A PDF or TIFF, to a fax number"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            disabled={send.isPending || !file || !form.to || !form.fax_line_id}
            onClick={() => send.mutate(undefined)}
          >
            {send.isPending ? 'Sending…' : 'Send'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={send.error} />

        {sendable.length === 0 ? (
          <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
            {/* Carriers reject a fax with no valid sending number, and the FCC
                requires the sender's number on the page. */}
            No fax line has a number yet, so there is nothing to send from. Point a number at one first.
          </p>
        ) : (
          <>
            <Field label="Send from">
              <Select
                value={form.fax_line_id}
                onChange={(e) => setForm((f) => ({ ...f, fax_line_id: Number(e.target.value) }))}
              >
                {sendable.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name} — {phone(l.did_e164!)}
                  </option>
                ))}
              </Select>
            </Field>

            <Field label="To" hint="A fax number, not a person's mobile">
              <Input
                value={form.to}
                onChange={(e) => setForm((f) => ({ ...f, to: e.target.value }))}
                placeholder="+1 212 555 0100"
              />
            </Field>

            <Field label="Document" hint="PDF or TIFF. Anything else is refused here rather than minutes later by the carrier.">
              <Input type="file" accept=".pdf,.tif,.tiff" onChange={(e: any) => pick(e.target.files?.[0])} />
            </Field>
            {file && (
              <p className="text-xs text-slate-500 dark:text-neutral-400">
                {file.name} · {Math.ceil(file.size / 1024)} KB
              </p>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}

/**
 * Opens a fax image in a new tab.
 *
 * A tab cannot carry an Authorization header, so a short-lived token is
 * minted against the real session first and travels in the URL instead —
 * the same shape recordings use for audio.
 */
/**
 * Whether a received fax reached the person waiting for it.
 *
 * Deliberately distinct from the fax's own result: "received" and "emailed
 * on" are two different things that fail for different reasons, and the one
 * somebody notices is the second. Every state says what to do about it —
 * an unexplained blank here was the whole problem.
 */
function DeliveryNote({ message: m }: { message: FaxMessage }) {
  if (m.direction !== 'inbound' || !m.delivered_to) return null;

  const note: Record<string, { text: string; className: string }> = {
    sent: { text: `emailed to ${m.delivered_to}`, className: 'text-slate-500 dark:text-neutral-400' },
    filed: { text: 'email written to the outbox', className: 'text-slate-500 dark:text-neutral-400' },
    pending: {
      text: m.delivery_attempts ? `emailing — retry ${m.delivery_attempts}` : 'emailing…',
      className: 'text-slate-500 dark:text-neutral-400',
    },
    skipped: { text: 'not emailed — no mail server', className: 'text-amber-600 dark:text-amber-400' },
    failed: { text: 'not emailed', className: 'text-red-600 dark:text-red-400' },
  };
  const shown = note[m.delivery_status];
  if (!shown) return null;

  return (
    <p className={`mt-0.5 max-w-[18rem] text-xs ${shown.className}`} title={m.delivery_error || undefined}>
      {shown.text}
      {/* The reason, where there is one. Somebody has to be able to tell a bad
          address from a mail server that was down. */}
      {m.delivery_status === 'failed' && m.delivery_error ? `: ${m.delivery_error}` : ''}
    </p>
  );
}

/** The states worth offering a resend for: nothing was sent, and could be. */
const NEEDS_RESEND = new Set(['skipped', 'failed']);

function Redeliver({ id, invalidate }: { id: number; invalidate: any[] }) {
  const toast = useToast();
  const again = useAction({
    request: () => post(`/resources/fax-messages/${id}/redeliver`),
    invalidate: [invalidate],
    // The request succeeding is not the mail going out: a resend against a
    // mail server that is still refusing returns 200 with a failure on the
    // row, and toasting that green is exactly the lie this screen exists to
    // avoid.
    onDone: (d: any) => {
      const went = d.delivery_status === 'sent' || d.delivery_status === 'filed';
      toast(
        went ? `Emailed to ${d.delivered_to}` : d.delivery_error || 'Still could not email it',
        went ? 'good' : 'critical',
      );
    },
  });
  return (
    <Button size="sm" variant="ghost" disabled={again.isPending} onClick={() => again.mutate(undefined)}>
      {again.isPending ? 'Emailing…' : 'Email again'}
    </Button>
  );
}

function OpenDocument({ id }: { id: number }) {
  const open = useAction({
    request: () => post(`/resources/fax-messages/${id}/document-token`),
    onDone: (d: any) =>
      window.open(`/api/resources/fax-messages/${id}/document?token=${encodeURIComponent(d.token)}`, '_blank'),
  });
  return (
    <Button size="sm" variant="ghost" disabled={open.isPending} onClick={() => open.mutate(undefined)}>
      {open.isPending ? 'Opening…' : 'Open'}
    </Button>
  );
}
