import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useTenant, useTenantParam } from '../lib/tenant';
import { del, patch, post, useAction } from '../lib/hooks';
import { money, phone } from '../lib/format';
import {
  Badge, Button, Card, Column, DataTable, ErrorNote, Field, Input, LoadingBlock, Modal,
  PageHeader, Select, StatusDot, statusTone,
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
  e911_address: string;
  status: string;
};

const DEST_LABELS: Record<string, string> = {
  extension: 'Extension',
  ivr: 'IVR menu',
  ring_group: 'Ring group',
  queue: 'Queue',
  voicemail: 'Voicemail',
  unrouted: 'Not routed',
};

export function Numbers() {
  const { isCustomer, canEdit } = useAuth();
  const { current, switchable } = useTenant();
  const params = useTenantParam();
  const [routing, setRouting] = useState<Did | null>(null);
  const [adding, setAdding] = useState(false);
  const [filter, setFilter] = useState('all');

  // Admins browse the whole inventory; customers only see their own numbers.
  const listParams = isCustomer ? {} : filter === 'assigned' ? params : filter === 'spare' ? { unassigned: true } : {};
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
    ...(!isCustomer
      ? [
          {
            key: 'tenant',
            header: 'Assigned to',
            render: (d: Did) =>
              d.tenant_name ? (
                <span>{d.tenant_name}</span>
              ) : (
                <Badge tone="info">available</Badge>
              ),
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
      key: 'features',
      header: 'Options',
      render: (d) => (
        <div className="flex flex-wrap gap-1">
          {d.cnam_enabled ? <Badge tone="info">CNAM</Badge> : null}
          {d.e911_address ? <Badge>E911</Badge> : <Badge tone="warning">no E911</Badge>}
        </div>
      ),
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
          {canEdit && (
            <Button size="sm" onClick={() => setRouting(d)}>
              {isCustomer ? 'Change routing' : 'Edit'}
            </Button>
          )}
          {!isCustomer && (
            <Button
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
            : 'DID inventory across your customers'
        }
        actions={
          <>
            {!isCustomer && (
              <Select value={filter} onChange={(e) => setFilter(e.target.value)} className="w-44">
                <option value="all">All numbers</option>
                <option value="assigned">{current ? current.name : 'Selected customer'}</option>
                <option value="spare">Unassigned inventory</option>
              </Select>
            )}
            {/* Porting lives here rather than in the sidebar: bringing a
                number in is something you want while looking at the numbers
                you already have. Both open in their own tab because a port
                is followed over days, not read once -- and the status board
                is a thing people leave open while they wait.
                Raising an order and waiting on one are different jobs, so
                they are two buttons rather than one screen doing both.
                A plain user gets neither: porting is not self-service. */}
            {canEdit && (
              <Button as="a" href="/porting/status" target="_blank" rel="noopener noreferrer">
                Port status
              </Button>
            )}
            {/* Only the provider raises an order -- they are the account
                holder with the carrier. */}
            {!isCustomer && (
              <Button as="a" href="/porting" target="_blank" rel="noopener noreferrer">
                Port a number in
              </Button>
            )}
            {!isCustomer && (
              <Button variant="primary" onClick={() => setAdding(true)}>
                Add numbers
              </Button>
            )}
          </>
        }
      />

      <Card>
        {isLoading ? (
          <LoadingBlock />
        ) : (
          <DataTable
            columns={columns}
            rows={dids}
            rowKey={(d) => d.id}
            empty={filter === 'spare' ? 'No spare numbers -- add some to inventory' : 'No numbers yet'}
          />
        )}
      </Card>

      {routing && <RouteModal did={routing} onClose={() => setRouting(null)} invalidate={key} />}
      {adding && <AddNumberModal onClose={() => setAdding(false)} invalidate={key} />}
    </>
  );
}

/** Where a number rings. Destinations come from the owning tenant. */
function RouteModal({ did, onClose, invalidate }: { did: Did; onClose: () => void; invalidate: any[] }) {
  const { isCustomer } = useAuth();
  const { tenants } = useTenant();
  const [form, setForm] = useState({
    destination_type: did.destination_type,
    destination_id: did.destination_id,
    label: did.label,
    tenant_id: did.tenant_id,
    e911_address: did.e911_address,
    cnam_enabled: !!did.cnam_enabled,
  });

  const tenantId = form.tenant_id ?? did.tenant_id;
  const scoped = isCustomer ? {} : { tenantId: tenantId ?? undefined };

  const { data: extensions = [] } = useQuery({
    queryKey: ['extensions', scoped],
    queryFn: () => api<any[]>(`/extensions${qs(scoped as any)}`),
    enabled: !!tenantId,
  });
  const { data: groups = [] } = useQuery({
    queryKey: ['ring-groups', scoped],
    queryFn: () => api<any[]>(`/routing/ring-groups${qs(scoped as any)}`),
    enabled: !!tenantId,
  });
  const { data: queues = [] } = useQuery({
    queryKey: ['queues', scoped],
    queryFn: () => api<any[]>(`/routing/queues${qs(scoped as any)}`),
    enabled: !!tenantId,
  });
  const { data: ivrs = [] } = useQuery({
    queryKey: ['ivrs', scoped],
    queryFn: () => api<any[]>(`/routing/ivrs${qs(scoped as any)}`),
    enabled: !!tenantId,
  });

  const options =
    form.destination_type === 'extension'
      ? extensions.map((e) => ({ id: e.id, label: `${e.number} - ${e.display_name}` }))
      : form.destination_type === 'ring_group'
        ? groups.map((g) => ({ id: g.id, label: `${g.number} - ${g.name}` }))
        : form.destination_type === 'queue'
          ? queues.map((q) => ({ id: q.id, label: `${q.number} - ${q.name}` }))
          : form.destination_type === 'ivr'
            ? ivrs.map((i) => ({ id: i.id, label: `${i.number} - ${i.name}` }))
            : [];

  const save = useAction({
    request: () => {
      const { tenant_id, ...rest } = form;
      return patch(`/dids/${did.id}`, {
        // Customers never send tenant_id -- only their provider can move a number.
        ...(isCustomer ? rest : form),
        destination_id: ['unrouted', 'voicemail'].includes(form.destination_type) ? null : form.destination_id,
      });
    },
    invalidate: [invalidate, ['dashboard']],
    success: 'Number routing updated',
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      title={phone(did.e164)}
      description="Choose what answers when someone calls this number"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
            {save.isPending ? 'Saving...' : 'Save routing'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />

        {!isCustomer && (
          <Field label="Assigned customer" hint="Moving a number clears its routing on the old account">
            <Select
              value={form.tenant_id ?? ''}
              onChange={(e) =>
                setForm((f) => ({
                  ...f,
                  tenant_id: e.target.value ? Number(e.target.value) : null,
                  destination_type: 'unrouted',
                  destination_id: null,
                }))
              }
            >
              <option value="">Unassigned (inventory)</option>
              {tenants.map((t) => (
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

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Destination type">
            <Select
              value={form.destination_type}
              onChange={(e) => setForm((f) => ({ ...f, destination_type: e.target.value, destination_id: null }))}
              disabled={!tenantId}
            >
              {Object.entries(DEST_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </Select>
          </Field>
          {options.length > 0 && (
            <Field label="Destination">
              <Select
                value={form.destination_id ?? ''}
                onChange={(e) => setForm((f) => ({ ...f, destination_id: Number(e.target.value) }))}
              >
                <option value="">Choose...</option>
                {options.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.label}
                  </option>
                ))}
              </Select>
            </Field>
          )}
        </div>

        <Field label="E911 service address" hint="Required for emergency calling in the US">
          <Input value={form.e911_address} onChange={(e) => setForm((f) => ({ ...f, e911_address: e.target.value }))} />
        </Field>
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
            {tenants.map((t) => (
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
