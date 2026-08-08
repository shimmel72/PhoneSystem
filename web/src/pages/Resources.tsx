import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useTenantParam } from '../lib/tenant';
import { del, patch, post, useAction } from '../lib/hooks';
import { phone } from '../lib/format';
import { StatTile } from '../components/charts';
import {
  Badge, Button, Card, CardHeader, Column, DataTable, EmptyState, ErrorNote, Field, Input,
  LoadingBlock, Modal, PageHeader, Select, StatusDot, statusTone,
} from '../components/ui';

type Resource = {
  kind: 'fax_ata' | 'virtual' | 'mailbox' | 'web_fax';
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
  const params = useTenantParam();
  const [kind, setKind] = useState('');
  const [onlyGaps, setOnlyGaps] = useState(false);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Resource | null>(null);

  const query = { ...params, ...(kind ? { kind } : {}), ...(onlyGaps ? { incomplete: true } : {}) };
  const key = ['resources', query];
  const { data, isLoading } = useQuery({
    queryKey: key,
    queryFn: () => api<Listing>(`/resources${qs(query as any)}`),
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
                  <Button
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
                  className="text-sm text-indigo-600 hover:underline dark:text-indigo-400"
                  href={r.kind === 'virtual' ? '/extensions' : '/voicemail'}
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
        subtitle="Fax lines, virtual extensions and shared mailboxes — everything on the account that is not a person"
        actions={
          canEdit && (
            <Button variant="primary" onClick={() => setCreating(true)}>
              Create in bulk
            </Button>
          )
        }
      />

      <div className="mb-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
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
              <Select value={kind} onChange={(e) => setKind(e.target.value)} className="w-48">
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
                : 'Fax lines, virtual extensions and shared mailboxes appear here once created.'
            }
          />
        ) : (
          <DataTable columns={columns} rows={rows} rowKey={(r) => r.ref} />
        )}
      </Card>

      {creating && <BulkModal onClose={() => setCreating(false)} invalidate={key} params={params} />}
      {editing && <FaxModal line={editing} onClose={() => setEditing(null)} invalidate={key} params={params} />}
    </>
  );
}

/**
 * Creating a block at once.
 *
 * The whole reason this screen exists: a practice moving in brings forty fax
 * numbers, not one, and doing that through a single-item form forty times is
 * how numbering collisions and half-finished rows get made.
 */
function BulkModal({ onClose, invalidate, params }: { onClose: () => void; invalidate: any[]; params: any }) {
  const [form, setForm] = useState({
    kind: 'web_fax',
    count: 5,
    start_number: 8000,
    prefix: '',
    deliver_to: '',
    fax_mode: 't38',
    email: '',
  });
  const set = (p: Partial<typeof form>) => setForm((f) => ({ ...f, ...p }));

  const { data: options } = useQuery({
    queryKey: ['resource-options'],
    queryFn: () => api<any>('/resources/options'),
  });
  const kindInfo = options?.kinds?.find((k: any) => k.value === form.kind);
  const needsNumber = kindInfo ? kindInfo.needs_number : form.kind !== 'web_fax';

  // Asked while they type, so a range that will not fit is known before the
  // run rather than at the end of it.
  const { data: preview } = useQuery({
    queryKey: ['resource-numbers', params, form.start_number, form.count, needsNumber],
    queryFn: () =>
      api<any>(`/resources/next-numbers${qs({ ...params, from: form.start_number, count: form.count })}`),
    enabled: needsNumber && form.count > 0,
  });

  const create = useAction({
    request: () => post(`/resources/bulk${qs(params)}`, { ...form, tenant_id: params.tenantId }),
    invalidate: [invalidate, ['resources'], ['extensions'], ['voicemail-boxes'], ['devices']],
    success: (d: any) => `Created ${d.count} ${KIND_LABEL[form.kind].toLowerCase()}${d.count === 1 ? '' : 's'}`,
    onDone: onClose,
  });

  const numbers: string[] = preview?.numbers ?? [];
  const range = numbers.length ? `${numbers[0]}–${numbers[numbers.length - 1]}` : null;

  return (
    <Modal
      open
      onClose={onClose}
      title="Create resources in bulk"
      description="One block, one transaction — all of them or none"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            disabled={create.isPending || (needsNumber && numbers.length < form.count)}
            onClick={() => create.mutate(undefined)}
          >
            {create.isPending ? 'Creating...' : `Create ${form.count}`}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={create.error} />

        <Field label="What to create" hint={kindInfo?.hint}>
          <Select value={form.kind} onChange={(e) => set({ kind: e.target.value })}>
            {Object.entries(KIND_LABEL).map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </Select>
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="How many">
            <Input
              type="number"
              min={1}
              max={200}
              value={form.count}
              onChange={(e) => set({ count: Number(e.target.value) })}
            />
          </Field>
          {needsNumber && (
            <Field label="Starting at extension" hint={range ? `Will use ${range}` : undefined}>
              <Input
                type="number"
                value={form.start_number}
                onChange={(e) => set({ start_number: Number(e.target.value) })}
              />
            </Field>
          )}
        </div>

        {needsNumber && preview?.problem && (
          <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
            {preview.problem}
          </p>
        )}
        {needsNumber && numbers.length > 0 && numbers.length === form.count && (
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            {/* Gaps are skipped rather than refused, so a range with a queue
                sitting in the middle of it still works. */}
            Taking {range} — numbers already in use are skipped.
          </p>
        )}

        <Field label="Name them" hint="A number is added to each, so “Fax” becomes Fax 1, Fax 2…">
          <Input
            value={form.prefix}
            onChange={(e) => set({ prefix: e.target.value })}
            placeholder={KIND_LABEL[form.kind].split(' ')[0]}
          />
        </Field>

        {form.kind === 'web_fax' && (
          <Field
            label="Deliver received faxes to"
            hint="Required. Without it the switch answers, receives the whole fax, and has nowhere to put it."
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
          <Field label="Email messages to" hint="Optional. A mailbox with no email is checked by dialling *98.">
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
      patch(`/resources/fax/${line.id}`, {
        name: form.name,
        deliver_to: form.deliver_to,
        ...(form.did_id ? { did_id: form.did_id } : {}),
      }),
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
            {save.isPending ? 'Saving...' : 'Save'}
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
            <option value="">{line.did_e164 ? 'Leave as it is' : 'Choose a number...'}</option>
            {dids.map((d) => (
              <option key={d.id} value={d.id}>
                {phone(d.e164)}
                {d.label ? ` — ${d.label}` : ''}
              </option>
            ))}
          </Select>
        </Field>

        {line.kind === 'web_fax' && (
          <Field label="Deliver received faxes to" hint="Where the received TIFF is emailed">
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
