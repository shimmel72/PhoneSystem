import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useTenant, useTenantParam } from '../lib/tenant';
import { del, patch, post, useAction } from '../lib/hooks';
import { phone } from '../lib/format';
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
  device_count: number;
  voicemail_enabled: number;
  vm_to_email: number;
  call_forward: string;
  dnd: number;
  call_recording: string;
  // Resolved by the API: what actually applies once the account default and
  // this line's own setting are combined.
  effective_recording: string;
  account_recording: string;
  outbound_cid: string;
  // Also resolved by the API: what this line actually presents once the
  // account default is applied and the number is re-checked against the
  // numbers the account still holds.
  presents_cid: string;
  cid_source: 'extension' | 'account' | 'none';
  cid_warning: string | null;
  status: string;
};

const BLANK = {
  number: '',
  display_name: '',
  email: '',
  call_recording: 'inherit',
  voicemail_enabled: true,
  vm_to_email: true,
  dnd: false,
  call_forward: '',
  // Blank means "follow the account default", which is a real choice and
  // what a new line should start on.
  outbound_cid: '',
};

export function Extensions() {
  const { canEdit } = useAuth();
  const { current, switchable } = useTenant();
  const params = useTenantParam();
  const toast = useToast();
  const [editing, setEditing] = useState<Extension | null>(null);
  const [creating, setCreating] = useState(false);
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
          {/* The effective policy, not the field: 'inherit' on its own does
              not tell anyone whether this line is being recorded. */}
          {e.effective_recording && e.effective_recording !== 'off' ? (
            <span title={e.call_recording === 'inherit' ? `Following the account (${e.account_recording})` : 'Set on this line'}>
              <Badge tone="info">rec: {e.effective_recording}</Badge>
            </span>
          ) : e.call_recording === 'off' && e.account_recording !== 'off' ? (
            <span title="This line is excluded from the account's recording policy">
              <Badge tone="neutral">not recorded</Badge>
            </span>
          ) : null}
        </div>
      ),
    },
    {
      key: 'cid',
      header: 'Shows as',
      // What goes out when this line calls, resolved by the API. A line
      // configured with a number the account has since lost is the case
      // worth surfacing: it looks set and presents something else.
      render: (e) =>
        e.cid_warning ? (
          <span title={e.cid_warning}>
            <Badge tone="warning">{e.presents_cid ? phone(e.presents_cid) : 'unset'}</Badge>
          </span>
        ) : e.presents_cid ? (
          <div>
            <p className="tnum text-slate-800 dark:text-neutral-200">{phone(e.presents_cid)}</p>
            {e.cid_source === 'account' && (
              <p className="text-xs text-slate-500 dark:text-neutral-400">account default</p>
            )}
          </div>
        ) : (
          <span className="text-xs text-slate-400 dark:text-neutral-500" title="The carrier will substitute one of its own">
            not set
          </span>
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
          {/* Credentials belong to the devices that ring on this line. */}
          {(canEdit || e.is_mine) && (
            <Link to="/devices">
              <Button size="sm">Devices</Button>
            </Link>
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
            paginate="extensions"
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
          {/* Which of the account's own numbers this line shows when it calls
              out. Self-service on purpose -- wanting your calls to show the
              main office number rather than your direct line is an ordinary
              thing to want. The list is the constraint that matters: you may
              only present a number the account actually holds. */}
          <CallerIdField form={form} set={set} params={params} />
        </div>

        {!selfServiceOnly && (
          <div className="grid gap-4 border-t border-slate-200 pt-4 sm:grid-cols-2 dark:border-neutral-800">
            <Field
              label="Call recording"
              hint={
                form.call_recording === 'off'
                  ? 'Excluded even if the account records everything'
                  : form.call_recording === 'inherit'
                    ? 'Follows the account setting on the Call recordings page'
                    : 'Overrides the account setting for this line'
              }
            >
              <Select value={form.call_recording} onChange={(e) => set({ call_recording: e.target.value })}>
                <option value="inherit">Follow the account</option>
                <option value="off">Never record this line</option>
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

/**
 * Which number this line presents when it calls out.
 *
 * A picker rather than a text box, because the rule is not a format rule: you
 * may only present a number the account holds. Typing one in freehand is how
 * a line ends up presenting a number that was never theirs, which is unlawful
 * (47 U.S.C. §227(e)) and, more immediately, gets the call marked as spam by
 * the analytics every carrier now runs.
 *
 * The published caller name is shown against each option because that is what
 * the person being called actually sees — the number is only half the answer,
 * and the name belongs to the number rather than to this line.
 */
function CallerIdField({ form, set, params }: { form: any; set: (p: any) => void; params?: any }) {
  const { data: numbers = [] } = useQuery({
    queryKey: ['caller-id-numbers', params],
    queryFn: () => api<any[]>(`/caller-id/numbers${qs(params ?? {})}`),
  });

  const chosen = numbers.find((n) => n.e164 === form.outbound_cid);
  // Configured with something that is not on the list any more: the number
  // has been moved away or suspended since. Saying so beats a picker that
  // silently snaps back to "follow the account".
  const orphaned = form.outbound_cid && !chosen;

  return (
    <Field
      label="Caller ID"
      hint={
        chosen?.live
          ? `Shows as "${chosen.live}" — the name published against this number`
          : chosen
            ? 'No caller name is published for this number, so it shows on its own'
            : 'Follows the account default, set on the Phone numbers page'
      }
    >
      <Select value={form.outbound_cid ?? ''} onChange={(e) => set({ outbound_cid: e.target.value })}>
        <option value="">Use the account default</option>
        {orphaned && (
          <option value={form.outbound_cid}>{form.outbound_cid} — no longer on this account</option>
        )}
        {numbers.map((n) => (
          <option key={n.id} value={n.e164}>
            {phone(n.e164)}
            {n.live ? ` — ${n.live}` : ''}
            {n.label ? ` (${n.label})` : ''}
          </option>
        ))}
      </Select>
    </Field>
  );
}
