import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useTenant } from '../lib/tenant';
import { del, patch, useAction } from '../lib/hooks';
import {
  Badge, Button, Card, Column, DataTable, ErrorNote, Field, Input, LoadingBlock, Modal,
  PageHeader, Select, StatusDot, statusTone,
} from '../components/ui';

type Trunk = {
  id: number;
  owner_type: string;
  owner_id: number | null;
  owner_name: string | null;
  name: string;
  provider: string;
  host: string;
  port: number;
  username: string;
  transport: string;
  max_channels: number;
  registration: number;
  // What somebody configured. Not what the carrier thinks -- see below.
  status: string;
  // Live, from the switch. null when the switch cannot be reached.
  live_state: string | null;
  registered: boolean | null;
  on_switch: boolean | null;
  live_detail: string | null;
  // Why the switch could not be asked. Null when it could.
  switch_error: string | null;
  simulated: boolean;
  // How the carrier's half came to exist: created here, adopted from one that
  // already had this name, attempted and failed, or never attempted.
  provider_state: string;
  provider_connection_id: string;
};

export function Trunks() {
  const { isPlatform: isSuper, user } = useAuth();
  const [editing, setEditing] = useState<Trunk | null>(null);
  const [creating, setCreating] = useState(false);

  // Inside a customer's phone system, the trunks are that customer's: its
  // own, and the shared ones that carry its calls when it has none.
  const tenant = useTenant();
  const scoped = tenant.entered && tenant.current ? tenant.current : null;
  const { data: trunks = [], isLoading } = useQuery({
    queryKey: ['trunks', scoped?.id ?? null],
    queryFn: () => api<Trunk[]>(`/platform/trunks${qs({ tenantId: scoped?.id })}`),
  });

  const remove = useAction({
    request: (t: Trunk) => del(`/platform/trunks/${t.id}`),
    invalidate: [['trunks']],
    success: 'Trunk removed',
  });

  const mine = (t: Trunk) => isSuper || (t.owner_type === 'reseller' && t.owner_id === user?.reseller_id);

  // One reason for the whole page: it is a property of the connection to the
  // switch, and every row carries the same copy of it.
  const switchError = trunks.find((t) => t.switch_error)?.switch_error ?? null;

  const columns: Column<Trunk>[] = [
    {
      key: 'name',
      header: 'Trunk',
      render: (t) => (
        <div>
          <p className="font-medium text-slate-900 dark:text-neutral-100">{t.name}</p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">{t.provider || 'carrier not set'}</p>
        </div>
      ),
    },
    {
      key: 'owner',
      header: 'Owner',
      // The name, not just the kind. Every customer account now carries its
      // own trunk, so a column reading "tenant" nine times says nothing about
      // whose calls stop when one of them is down.
      render: (t) => (
        <div>
          <Badge tone={t.owner_type === 'platform' ? 'neutral' : 'info'}>{t.owner_type}</Badge>
          {t.owner_name ? (
            <p className="mt-1 text-xs text-slate-500 dark:text-neutral-400">{t.owner_name}</p>
          ) : null}
        </div>
      ),
    },
    {
      key: 'host', header: 'SIP host',
      render: (t) => <code className="text-xs break-all md:break-normal">{t.host}:{t.port}</code>,
    },
    { key: 'auth', header: 'Auth user', render: (t) => <span className="tnum text-xs">{t.username || '—'}</span> },
    { key: 'reg', header: 'Registers', render: (t) => (t.registration ? 'Yes' : 'IP auth') },
    { key: 'cap', header: 'Channels', align: 'right', render: (t) => <span className="tnum">{t.max_channels}</span> },
    {
      key: 'carrier',
      header: 'At carrier',
      // Whether the carrier's half of this trunk exists. A trunk is two ends
      // and the portal used to build only one, which showed up as a
      // registration refused with nothing to say which side was wrong.
      render: (t) =>
        t.provider_state === 'created' ? (
          <Badge tone="good">created</Badge>
        ) : t.provider_state === 'adopted' ? (
          <span title="A connection with this name already existed, so it was used rather than duplicated. Its password could not be read back.">
            <Badge tone="info">adopted</Badge>
          </span>
        ) : t.provider_state === 'failed' ? (
          <span title="The trunk was saved but the carrier half was not created">
            <Badge tone="critical">not created</Badge>
          </span>
        ) : t.provider_state === 'simulated' ? (
          <Badge tone="neutral">simulated</Badge>
        ) : (
          <span className="text-xs text-slate-400 dark:text-neutral-500" title="Managed by hand at the carrier">
            hand-managed
          </span>
        ),
    },
    {
      key: 'status',
      header: 'Registration',
      // What the switch reports, not the stored column. That column defaults
      // to 'registered', so a trunk read as up from the moment it was created
      // and kept saying so while the carrier had never seen a REGISTER.
      render: (t) => {
        if (t.status === 'disabled') return <Badge tone="neutral">disabled</Badge>;
        if (t.live_state === null) {
          return (
            <span title={t.switch_error ?? 'The portal cannot reach Asterisk, so it cannot say'}>
              <Badge tone="warning">switch unreachable</Badge>
            </span>
          );
        }
        if (t.on_switch === false) {
          return (
            <span title="Asterisk has never heard of this trunk. The generated configuration has not reached it — run the sync.">
              <Badge tone="critical">not on the switch</Badge>
            </span>
          );
        }
        const tone = t.registered ? 'good' : 'critical';
        return (
          <span title={t.live_detail ?? (t.registration ? 'From the switch' : 'This trunk is IP-authenticated and does not register')}>
            <Badge tone={tone}>
              <StatusDot tone={tone} />
              {t.live_state}
              {t.simulated ? ' (simulated)' : ''}
            </Badge>
          </span>
        );
      },
    },
    {
      key: 'act', header: '', align: 'right',
      render: (t) =>
        mine(t) ? (
          <div className="flex justify-end gap-1.5">
            <Button needs="PATCH /api/platform/trunks/:id" size="sm" onClick={() => setEditing(t)}>Edit</Button>
            <Button needs="DELETE /api/platform/trunks/:id" size="sm" variant="ghost" onClick={() => confirm(`Delete trunk ${t.name}?`) && remove.mutate(t)}>
              Delete
            </Button>
          </div>
        ) : (
          <span className="text-xs text-slate-400">platform-managed</span>
        ),
    },
  ];

  return (
    <>
      <PageHeader
        title="SIP trunks"
        subtitle={
          scoped
            ? `The trunks that carry ${scoped.name}'s calls: its own, and the shared ones that stand in when it has none`
            : 'Carrier connections that carry calls to and from the PSTN'
        }
        actions={<Button needs="POST /api/platform/trunks" variant="primary" onClick={() => setCreating(true)}>Add trunk</Button>}
      />

      {/*
        Said once for the page, not once per row. Every trunk reads
        "switch unreachable" for the same single reason, and that reason is
        the only thing on this screen worth acting on -- a badge repeated
        down a column states the symptom, and the fix is up here.
      */}
      {switchError && (
        <Card className="mb-4 border-amber-300 bg-amber-50 p-4 dark:border-amber-900 dark:bg-amber-950/40">
          <p className="text-sm font-medium text-amber-900 dark:text-amber-200">
            The portal cannot reach Asterisk, so no registration state on this page is live.
          </p>
          <p className="mt-1 text-xs leading-relaxed text-amber-800 dark:text-amber-300">{switchError}</p>
          <p className="mt-2 text-xs leading-relaxed text-amber-800 dark:text-amber-300">
            Check the switch is running and that AMI is answering:{' '}
            <code className="rounded bg-amber-100 px-1 py-0.5 dark:bg-amber-900/60">systemctl status asterisk</code>,
            then <code className="rounded bg-amber-100 px-1 py-0.5 dark:bg-amber-900/60">node scripts/asterisk-doctor.mjs</code>.
          </p>
        </Card>
      )}

      <Card>
        {isLoading ? <LoadingBlock /> : <DataTable columns={columns} rows={trunks} rowKey={(t) => t.id} empty="No trunks configured" paginate="trunks" />}
      </Card>

      {(creating || editing) && (
        <TrunkModal trunk={editing} forTenant={scoped} onClose={() => { setCreating(false); setEditing(null); }} />
      )}
    </>
  );
}

function TrunkModal({
  trunk, forTenant, onClose,
}: { trunk: Trunk | null; forTenant?: { id: number; name: string } | null; onClose: () => void }) {
  const { isSuper } = useAuth();
  const [form, setForm] = useState<any>(
    trunk ?? {
      name: '', provider: '', host: '', port: 5060, username: '', password: '',
      transport: 'transport-udp', max_channels: 100, registration: true, status: 'registered',
      // Added from inside a customer, a trunk is that customer's unless told otherwise.
      owner_type: forTenant ? 'tenant' : isSuper ? 'platform' : 'reseller',
      ...(forTenant ? { owner_id: forTenant.id } : {}),
    },
  );
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));

  // Only fetched when there is an owner to pick, so the common case of a
  // shared platform trunk costs nothing.
  const needsOwner = isSuper && !trunk && form.owner_type !== 'platform';
  const { data: owners = [] } = useQuery({
    queryKey: ['trunk-owners', form.owner_type],
    enabled: needsOwner,
    queryFn: () => api<any[]>(form.owner_type === 'tenant' ? '/tenants' : '/resellers'),
  });

  const save = useAction({
    request: (body: any) =>
      trunk
        ? patch(`/platform/trunks/${trunk.id}`, body)
        : // envelope, because what happened at the carrier sits beside the
          // trunk row rather than inside it -- and api() unwraps `data` by
          // default, which threw it away and made every message below read
          // "Trunk added" however the carrier half went.
          api('/platform/trunks', { method: 'POST', body, envelope: true }),
    // A trunk made for a customer records its connection on that customer's
    // account, so the account lists are stale as soon as this returns.
    invalidate: [['trunks'], ['tenants'], ['customers']],
    // What happened at the carrier, said here rather than left in the API
    // response. Adopting an existing connection means the password could not
    // be read back and has to be entered by hand, and a missing outbound
    // voice profile means outbound calls will be rejected -- both are things
    // somebody has to act on now, not discover on the first call.
    success: (res: any) =>
      res?.carrier?.warning
        ? res.carrier.warning
        : res?.carrier?.state === 'created'
          ? 'Trunk added, and created at the carrier'
          : res?.carrier?.state === 'adopted'
            ? 'Trunk added, using the connection already at the carrier'
            : trunk
              ? 'Trunk updated'
              : 'Trunk added',
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      wide
      title={trunk ? `Edit ${trunk.name}` : 'Add SIP trunk'}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(form)}>Save</Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Trunk name">
            <Input value={form.name} onChange={(e) => set({ name: e.target.value })} placeholder="Bandwidth Primary" />
          </Field>
          <Field label="Carrier">
            <Input value={form.provider} onChange={(e) => set({ provider: e.target.value })} placeholder="Bandwidth" />
          </Field>
          <Field label="SIP host">
            <Input value={form.host} onChange={(e) => set({ host: e.target.value })} placeholder="sip.carrier.com" />
          </Field>
          <Field label="Port">
            <Input type="number" value={form.port} onChange={(e) => set({ port: Number(e.target.value) })} />
          </Field>
          <Field label="Auth username">
            <Input value={form.username} onChange={(e) => set({ username: e.target.value })} />
          </Field>
          <Field label="Auth password">
            <Input type="password" value={form.password ?? ''} onChange={(e) => set({ password: e.target.value })} placeholder={trunk ? 'unchanged' : ''} />
          </Field>
          <Field label="Transport">
            <Select value={form.transport} onChange={(e) => set({ transport: e.target.value })}>
              <option value="transport-udp">UDP — signalling and audio in clear</option>
              <option value="transport-tcp">TCP — signalling and audio in clear</option>
              <option value="transport-tls-carrier">TLS + SRTP (encrypted, verifies the carrier)</option>
              <option value="transport-tls">TLS (handset transport — no server verification)</option>
            </Select>
            {form.transport?.includes('tls') ? (
              <p className="mt-1 text-xs text-slate-500">
                The audio is encrypted and a carrier that will not do SRTP fails rather than
                falling back. The carrier side has to have TLS and SRTP enabled too — on Telnyx
                that is the connection's Encrypted Media setting, on port 5061.
              </p>
            ) : (
              <p className="mt-1 text-xs text-amber-600">
                Every call to and from the PSTN crosses the public internet as plain RTP. Anyone
                on the path can record it.
              </p>
            )}
          </Field>
          <Field label="Concurrent channels">
            <Input type="number" value={form.max_channels} onChange={(e) => set({ max_channels: Number(e.target.value) })} />
          </Field>
          {isSuper && !trunk && (
            <Field label="Owner">
              <Select
                value={form.owner_type}
                onChange={(e) => set({ owner_type: e.target.value, owner_id: '' })}
              >
                <option value="platform">Platform (shared)</option>
                <option value="reseller">Specific reseller</option>
                <option value="tenant">Specific customer</option>
              </Select>
            </Field>
          )}
          {/* Which one. Without this the owner picker could only ever fail:
              it sent a kind with no id, and the API has nothing to attach the
              trunk to. A customer-owned trunk is also what puts its inbound
              calls in that customer's context rather than the shared one. */}
          {isSuper && !trunk && form.owner_type !== 'platform' && (
            <Field
              label={form.owner_type === 'tenant' ? 'Customer' : 'Reseller'}
              hint={
                form.owner_type === 'tenant'
                  ? 'Inbound calls on this trunk land in that customer’s context'
                  : undefined
              }
            >
              <Select value={form.owner_id ?? ''} onChange={(e) => set({ owner_id: e.target.value })}>
                <option value="">Select…</option>
                {owners.map((o: any) => (
                  <option key={o.id} value={o.id}>{o.name}</option>
                ))}
              </Select>
            </Field>
          )}
          {/* Whether to configure this trunk at all. Registration state is
              not a setting -- it is reported by the switch, in the table. The
              picker used to offer "registered" and "offline" as though they
              were choices, which is how the column became something people
              set and then believed. */}
          <Field label="In service" hint="Disabled removes it from the switch entirely">
            <Select value={form.status} onChange={(e) => set({ status: e.target.value })}>
              <option value="registered">Enabled</option>
              <option value="disabled">Disabled</option>
            </Select>
          </Field>
        </div>
      </div>
    </Modal>
  );
}
