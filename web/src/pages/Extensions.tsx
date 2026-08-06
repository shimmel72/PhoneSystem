import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useTenant, useTenantParam } from '../lib/tenant';
import { del, patch, post, useAction } from '../lib/hooks';
import {
  Badge, Button, Card, Column, DataTable, ErrorNote, Field, Input, LoadingBlock, Modal,
  PageHeader, Select, StatusDot, statusTone, Toggle, useToast,
} from '../components/ui';

type Extension = {
  id: number;
  user_id: number | null;
  user_name: string | null;
  user_email: string | null;
  is_mine: boolean;
  number: string;
  display_name: string;
  email: string;
  sip_username: string;
  voicemail_enabled: number;
  vm_to_email: number;
  call_forward: string;
  dnd: number;
  call_recording: string;
  status: string;
  transport: string;
  codecs: string;
  max_contacts: number;
};

const BLANK = {
  number: '',
  display_name: '',
  email: '',
  transport: 'transport-udp',
  call_recording: 'off',
  voicemail_enabled: true,
  vm_to_email: true,
  dnd: false,
  call_forward: '',
};

export function Extensions() {
  const { canEdit } = useAuth();
  const { current, switchable } = useTenant();
  const params = useTenantParam();
  const toast = useToast();
  const [editing, setEditing] = useState<Extension | null>(null);
  const [creating, setCreating] = useState(false);
  const [credentialsFor, setCredentialsFor] = useState<Extension | null>(null);
  const [search, setSearch] = useState('');

  const key = ['extensions', params];
  const { data: extensions = [], isLoading } = useQuery({
    queryKey: key,
    queryFn: () => api<Extension[]>(`/extensions${qs(params)}`),
  });

  const remove = useAction({
    request: (ext: Extension) => del(`/extensions/${ext.id}`),
    invalidate: [key, ['dashboard']],
    success: 'Extension deleted',
  });

  const rows = extensions.filter(
    (e) =>
      !search ||
      e.number.includes(search) ||
      e.display_name.toLowerCase().includes(search.toLowerCase()),
  );

  const columns: Column<Extension>[] = [
    {
      key: 'number',
      header: 'Ext',
      render: (e) => <span className="tnum font-medium text-slate-900 dark:text-neutral-100">{e.number}</span>,
    },
    {
      key: 'name',
      header: 'Caller ID',
      render: (e) => (
        <div>
          <p className="font-medium text-slate-800 dark:text-neutral-200">{e.display_name}</p>
          {e.email && <p className="text-xs text-slate-500 dark:text-neutral-400">{e.email}</p>}
        </div>
      ),
    },
    {
      key: 'owner',
      header: 'Assigned to',
      render: (e) =>
        e.user_id ? (
          <div>
            <p className="text-slate-800 dark:text-neutral-200">
              {e.user_name}
              {e.is_mine && <span className="ml-1.5 text-xs text-indigo-600 dark:text-indigo-400">you</span>}
            </p>
            <p className="text-xs text-slate-500 dark:text-neutral-400">{e.user_email}</p>
          </div>
        ) : (
          <Badge tone="info">shared line</Badge>
        ),
    },
    {
      key: 'features',
      header: 'Call handling',
      render: (e) => (
        <div className="flex flex-wrap gap-1">
          {e.dnd ? <Badge tone="warning">DND</Badge> : null}
          {e.call_forward ? <Badge tone="info">→ {e.call_forward}</Badge> : null}
          {e.voicemail_enabled ? <Badge>voicemail</Badge> : <Badge tone="neutral">no voicemail</Badge>}
          {e.call_recording !== 'off' ? <Badge tone="info">rec: {e.call_recording}</Badge> : null}
        </div>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      render: (e) => (
        <Badge tone={statusTone(e.status)}>
          <StatusDot tone={statusTone(e.status)} />
          {e.status}
        </Badge>
      ),
    },
    {
      key: 'actions',
      header: '',
      align: 'right',
      render: (e) => (
        <div className="flex justify-end gap-1.5">
          {/* Only the holder of a line may read its credentials or change it. */}
          {(canEdit || e.is_mine) && (
            <Button size="sm" onClick={() => setCredentialsFor(e)}>
              SIP setup
            </Button>
          )}
          {(canEdit || e.is_mine) && (
            <Button size="sm" onClick={() => setEditing(e)}>
              Edit
            </Button>
          )}
          {canEdit && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                if (confirm(`Delete extension ${e.number} (${e.display_name})?`)) remove.mutate(e);
              }}
            >
              Delete
            </Button>
          )}
        </div>
      ),
    },
  ];

  if (switchable && !current) {
    return <PageHeader title="Extensions" subtitle="Pick a customer account in the top bar to manage its extensions" />;
  }

  return (
    <>
      <PageHeader
        title="Extensions"
        subtitle={
          switchable
            ? `SIP seats for ${current?.name}`
            : 'Desk phones, softphones and the people behind them'
        }
        actions={
          <>
            <Input
              placeholder="Search name or number"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-56"
            />
            {canEdit && (
              <Button variant="primary" onClick={() => setCreating(true)}>
                Add extension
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
            rows={rows}
            rowKey={(e) => e.id}
            empty={search ? 'No extensions match that search' : 'No extensions yet -- add the first one'}
          />
        )}
      </Card>

      {creating && (
        <ExtensionForm
          title="Add extension"
          initial={BLANK}
          invalidate={key}
          onClose={() => setCreating(false)}
          params={params}
          submit={(body) => post(`/extensions${qs(params)}`, { ...body, ...params })}
        />
      )}

      {editing && (
        <ExtensionForm
          title={`Extension ${editing.number}`}
          initial={{
            ...editing,
            voicemail_enabled: !!editing.voicemail_enabled,
            vm_to_email: !!editing.vm_to_email,
            dnd: !!editing.dnd,
          }}
          invalidate={key}
          editing
          params={params}
          onClose={() => setEditing(null)}
          submit={(body) => patch(`/extensions/${editing.id}`, body)}
        />
      )}

      {credentialsFor && (
        <CredentialsModal ext={credentialsFor} onClose={() => setCredentialsFor(null)} onRotate={() => toast('SIP password rotated -- reconfigure the device', 'warning')} />
      )}
    </>
  );
}

function ExtensionForm({
  title, initial, submit, onClose, invalidate, editing, params,
}: {
  title: string;
  initial: any;
  submit: (body: any) => Promise<any>;
  onClose: () => void;
  invalidate: any[];
  editing?: boolean;
  params?: any;
}) {
  const { user } = useAuth();
  const [form, setForm] = useState<any>(initial);
  const set = (patchObj: any) => setForm((f: any) => ({ ...f, ...patchObj }));
  const selfServiceOnly = user?.role === 'customer_user';

  // Candidates to hold this line: the logins on this account.
  const { data: people = [] } = useQuery({
    queryKey: ['users', params],
    queryFn: () => api<any[]>(`/users${qs(params ?? {})}`),
    enabled: !selfServiceOnly,
  });

  const action = useAction({
    request: submit,
    invalidate: [invalidate, ['dashboard'], ['users']],
    success: editing ? 'Extension updated' : 'Extension created',
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      title={title}
      description={selfServiceOnly ? 'You can change your own call handling settings' : undefined}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={action.isPending} onClick={() => action.mutate(form)}>
            {action.isPending ? 'Saving...' : 'Save'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={action.error} />

        {!selfServiceOnly && (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Extension number" hint={editing ? 'Numbers cannot be changed after creation' : '2-6 digits'}>
              <Input
                value={form.number ?? ''}
                disabled={editing}
                onChange={(e) => set({ number: e.target.value })}
                placeholder="1001"
              />
            </Field>
            <Field label="Display name">
              <Input value={form.display_name ?? ''} onChange={(e) => set({ display_name: e.target.value })} placeholder="Dana Whitfield" />
            </Field>
            <Field label="Email" hint="Voicemail-to-email is delivered here">
              <Input type="email" value={form.email ?? ''} onChange={(e) => set({ email: e.target.value })} />
            </Field>
            <Field
              label="Assigned to"
              hint="Leave unassigned for a shared line — a lobby or conference phone"
            >
              <Select
                value={form.user_id ?? ''}
                onChange={(e) => set({ user_id: e.target.value ? Number(e.target.value) : null })}
              >
                <option value="">Unassigned (shared line)</option>
                {people.map((p: any) => (
                  <option key={p.id} value={p.id}>
                    {p.name} — {p.email}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Transport">
              <Select value={form.transport} onChange={(e) => set({ transport: e.target.value })}>
                <option value="transport-udp">UDP</option>
                <option value="transport-tcp">TCP</option>
                <option value="transport-tls">TLS (encrypted)</option>
                <option value="transport-wss">WSS (browser phone)</option>
              </Select>
            </Field>
          </div>
        )}

        <div className="space-y-3 border-t border-slate-200 pt-4 dark:border-neutral-800">
          <p className="text-xs font-semibold tracking-wide text-slate-500 uppercase dark:text-neutral-400">
            Call handling
          </p>
          <Toggle checked={!!form.dnd} onChange={(v) => set({ dnd: v })} label="Do not disturb -- send calls straight to voicemail" />
          <Toggle checked={!!form.voicemail_enabled} onChange={(v) => set({ voicemail_enabled: v })} label="Voicemail enabled" />
          <Toggle checked={!!form.vm_to_email} onChange={(v) => set({ vm_to_email: v })} label="Email voicemail recordings" />
          <Field label="Call forward" hint="Leave blank for no forwarding. Accepts an extension or full number.">
            <Input value={form.call_forward ?? ''} onChange={(e) => set({ call_forward: e.target.value })} placeholder="e.g. 1005 or +12165550143" />
          </Field>
        </div>

        {!selfServiceOnly && (
          <div className="grid gap-4 border-t border-slate-200 pt-4 sm:grid-cols-2 dark:border-neutral-800">
            <Field label="Call recording">
              <Select value={form.call_recording} onChange={(e) => set({ call_recording: e.target.value })}>
                <option value="off">Off</option>
                <option value="inbound">Inbound only</option>
                <option value="outbound">Outbound only</option>
                <option value="all">All calls</option>
              </Select>
            </Field>
            {editing && (
              <Field label="Status">
                <Select value={form.status} onChange={(e) => set({ status: e.target.value })}>
                  <option value="active">Active</option>
                  <option value="disabled">Disabled</option>
                </Select>
              </Field>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

function CredentialsModal({ ext, onClose, onRotate }: { ext: Extension; onClose: () => void; onRotate: () => void }) {
  const { data, isLoading, refetch } = useQuery({
    queryKey: ['extension-credentials', ext.id],
    queryFn: () => api<any>(`/extensions/${ext.id}/credentials`),
  });
  const [revealed, setRevealed] = useState(false);

  const rotate = useAction({
    request: () => post(`/extensions/${ext.id}/regenerate-secret`),
    success: 'New SIP password generated',
    onDone: () => {
      refetch();
      onRotate();
    },
  });

  return (
    <Modal
      open
      onClose={onClose}
      title={`SIP setup for extension ${ext.number}`}
      description="Enter these in the phone or softphone. Viewing credentials is recorded in the activity log."
      footer={
        <>
          <Button onClick={() => rotate.mutate(undefined)} disabled={rotate.isPending}>
            Rotate password
          </Button>
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        </>
      }
    >
      {isLoading || !data ? (
        <LoadingBlock />
      ) : (
        <dl className="divide-y divide-slate-100 text-sm dark:divide-neutral-800">
          {[
            ['SIP username', data.sip_username],
            ['Password', revealed ? data.sip_password : '••••••••••••••••'],
            ['Domain / realm', data.domain],
            ['Outbound proxy', data.proxy],
            ['Port', String(data.port)],
            ['Transport', data.transport.toUpperCase()],
            ['Asterisk endpoint', data.endpoint],
          ].map(([label, value]) => (
            <div key={label} className="flex items-center justify-between gap-4 py-2.5">
              <dt className="text-slate-500 dark:text-neutral-400">{label}</dt>
              <dd className="flex items-center gap-2">
                <code className="font-mono text-xs text-slate-900 dark:text-neutral-100">{value}</code>
                {label === 'Password' && (
                  <Button size="sm" variant="ghost" onClick={() => setRevealed((r) => !r)}>
                    {revealed ? 'Hide' : 'Show'}
                  </Button>
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </Modal>
  );
}
