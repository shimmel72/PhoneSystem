import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useAction } from '../lib/hooks';
import { phone } from '../lib/format';
import { Link } from 'react-router-dom';
import {
  Badge, Button, Column, DataTable, ErrorNote, Field, Input, Modal, Select, StatusDot,
  statusTone, Toggle,
} from './ui';
import { PhoneNumber } from './PhoneNumber';

/**
 * A line, and the form for one.
 *
 * Lifted out of a page of its own. Extensions used to be a tab, which put the
 * two halves of one job on two screens: you made a person under Users, then
 * went somewhere else to give them a number, and nothing on either screen said
 * the first half was incomplete without the second. They live together now, so
 * this is shared rather than belonging to a page.
 */

export type Extension = {
  id: number;
  user_id: number | null;
  user_name: string | null;
  user_email: string | null;
  is_mine: boolean;
  number: string;
  display_name: string;
  email: string;
  device_count: number;
  /** Outside numbers routed to this line, space separated. */
  direct_numbers: string | null;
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
  // What answers when this number is dialled. 'user' rings the handsets
  // registered on the line; everything else is a signpost somewhere.
  assigned_type: AssignmentType;
  assigned_id: number | null;
  assigned_value: string;
  // Resolved by the API: the name of the thing it points at, and a warning
  // when it points at something that has since been deleted.
  assigned_label: string;
  assigned_target: string | null;
  assigned_warning: string | null;
  status: string;
};

export type AssignmentType =
  | 'user'
  | 'ring_group'
  | 'queue'
  | 'ivr'
  | 'voicemail'
  | 'fax'
  | 'external'
  | 'unassigned';

export type TargetOption = { id: number; name: string; hint?: string };

export type Assignable = {
  types: { type: AssignmentType; label: string }[];
  targets: Partial<Record<AssignmentType, TargetOption[]>>;
};

export const BLANK = {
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
  // A new extension is a person's line until somebody says otherwise, which
  // is what it always was before it could be anything else.
  assigned_type: 'user' as AssignmentType,
  assigned_id: null as number | null,
  assigned_value: '',
};
export function ExtensionForm({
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

  // Candidates to hold this line: the accounts listed as endpoint users of
  // this company. Not every login -- being on the account is not the same as
  // being somebody who may be given a phone, and an administrator becomes one
  // by being added on the Endpoint users screen.
  const { data: people = [] } = useQuery({
    queryKey: ['endpoint-users', params],
    queryFn: () => api<any[]>(`/endpoint-users${qs(params ?? {})}`),
    enabled: !selfServiceOnly,
  });

  // What a call on this account can land on, and what each is called. Served
  // by the API so this picker cannot offer something the validator refuses.
  const { data: assignable } = useQuery({
    queryKey: ['assignment-targets', params],
    queryFn: () => api<Assignable>(`/extensions/assignment-targets${qs(params ?? {})}`),
    enabled: !selfServiceOnly,
  });

  const landsOnPerson = (form.assigned_type ?? 'user') === 'user';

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
            {action.isPending ? 'Saving…' : 'Save'}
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
            {/* No email field here.
                Voicemail-to-email goes to the address on the account of
                whoever holds the line, and the server takes it from there. It
                used to be typed on this form as well, so the same fact lived
                in two places and drifted the ordinary way -- somebody changes
                their email, voicemail keeps arriving at the old one, and both
                screens look right because each is correct about its own copy.
                The one case that still needs one is below: a line nobody
                holds has no account to read an address from. */}
          </div>
        )}

        {!selfServiceOnly && (
          <div className="space-y-4 border-t border-slate-200 pt-4 dark:border-neutral-800">
            <p className="text-xs font-semibold tracking-wide text-slate-500 uppercase dark:text-neutral-400">
              Where calls land
            </p>
            <AssignmentField form={form} set={set} assignable={assignable} people={people} />
            {/* The one line that still needs an address typed on it: nobody
                holds it, so there is no account to take one from. A lobby
                phone, a department mailbox, a number that opens a menu. */}
            {!landsOnPerson && (
              <Field
                label="Voicemail email"
                hint="Nobody holds this line, so there is no account address to use"
              >
                <Input
                  type="email"
                  value={form.email ?? ''}
                  onChange={(e) => set({ email: e.target.value })}
                />
              </Field>
            )}
          </div>
        )}

        {/* Do-not-disturb, voicemail, forwarding and caller ID are all things
            a *person's* line does. A number that opens a menu or rings a
            queue answers none of those questions, and the switch ignores them
            for it -- so the section is not shown rather than shown and
            quietly disregarded. */}
        {landsOnPerson && (
        <div className="space-y-3 border-t border-slate-200 pt-4 dark:border-neutral-800">
          <p className="text-xs font-semibold tracking-wide text-slate-500 uppercase dark:text-neutral-400">
            Call handling
          </p>
          <Toggle checked={!!form.dnd} onChange={(v) => set({ dnd: v })} label="Do not disturb — send calls straight to voicemail" />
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
        )}

        {/* Both fields in here are conditional, so the section itself has to
            be -- otherwise a new ring-group line ends on a rule with nothing
            under it. */}
        {!selfServiceOnly && (landsOnPerson || editing) && (
          <div className="grid gap-4 border-t border-slate-200 pt-4 sm:grid-cols-2 dark:border-neutral-800">
            {landsOnPerson && (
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
            )}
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
 * What answers when this extension is dialled.
 *
 * An extension is a number in the company's dialplan, and a number can land
 * on anything a call can reach. Before this the only answer was "a person",
 * so a company wanting 100 to reach the front desk group had no way to say
 * so -- they routed an outside number at it and had no internal number at all.
 *
 * The type comes first and decides what the second control is, because the
 * two questions are genuinely nested: "who" only makes sense once the answer
 * is a person. Changing the type clears the previous target rather than
 * carrying it across -- a ring group id is not a queue id, and leaving it
 * behind is how a form submits a target that belongs to the wrong table.
 */
function AssignmentField({
  form, set, assignable, people,
}: {
  form: any;
  set: (p: any) => void;
  assignable?: Assignable;
  people: any[];
}) {
  const type: AssignmentType = form.assigned_type ?? 'user';
  const types = assignable?.types ?? [{ type: 'user' as AssignmentType, label: 'A person' }];
  const options = assignable?.targets?.[type] ?? [];
  const label = types.find((t) => t.type === type)?.label ?? type;

  // The target no longer on the list: the group or queue it named has been
  // deleted since. Saying so beats a picker that silently reads as "choose
  // one" on a line that is already pointing somewhere.
  const orphaned =
    form.assigned_id && options.length && !options.some((o) => o.id === Number(form.assigned_id));

  return (
    <div className="grid gap-4 sm:grid-cols-2">
      {/* No "this extension rings" picker.

          Where a number rings is implied by what you gave it to. A ring
          group, a queue and a menu each carry their own number, so an
          extension pointing at one was a second place to say the same thing --
          and two places that can disagree about where a call goes is a call
          that goes to the wrong place. An extension here belongs to a person;
          everything else is numbered where it is defined.

          The picker only stays visible on a line that already points
          somewhere other than a person, so an existing one can be read and
          moved rather than becoming uneditable. */}
      {type !== 'user' && (
        <Field
          label="This extension rings"
          hint="Set before numbers moved to the thing they ring. Point it at a person, or delete it and number the group itself."
        >
          <Select
            value={type}
            onChange={(e) =>
              set({
                assigned_type: e.target.value,
                assigned_id: null,
                assigned_value: '',
                ...(e.target.value === 'user' ? {} : { user_id: null }),
              })
            }
          >
            {types.map((t) => (
              <option key={t.type} value={t.type}>
                {t.label}
              </option>
            ))}
          </Select>
        </Field>
      )}

      {type === 'user' && (
        <Field
          label="Who"
          hint="Only endpoint users of this company can hold a line. Add one under People > Endpoint users."
        >
          <Select
            value={form.user_id ?? ''}
            onChange={(e) => set({ user_id: e.target.value ? Number(e.target.value) : null })}
          >
            <option value="">Unassigned (shared line)</option>
            {people.map((p: any) => (
              <option key={p.user_id ?? p.id} value={p.user_id ?? p.id}>
                {p.display_name ?? p.name} — {p.email}
              </option>
            ))}
          </Select>
        </Field>
      )}

      {type === 'external' && (
        <Field
          label="Outside number"
          hint="Dialled out over this account's trunk, like any other outside call"
        >
          <Input
            value={form.assigned_value ?? ''}
            onChange={(e) => set({ assigned_value: e.target.value })}
            placeholder="+12125550100"
          />
        </Field>
      )}

      {type !== 'user' && type !== 'external' && type !== 'unassigned' && (
        <Field
          label={label}
          hint={options.length ? undefined : `This account has no ${label.toLowerCase()} to point at yet`}
        >
          <Select
            value={form.assigned_id ?? ''}
            onChange={(e) => set({ assigned_id: e.target.value ? Number(e.target.value) : null })}
          >
            <option value="">Choose one</option>
            {orphaned && (
              <option value={form.assigned_id}>The one this line used to ring — now deleted</option>
            )}
            {options.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
                {o.hint ? ` (${o.hint})` : ''}
              </option>
            ))}
          </Select>
        </Field>
      )}
    </div>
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

/**
 * The lines on an account, as a table.
 *
 * `only` splits one list into the two that read differently: the lines a
 * person holds belong beside that person, and the ones that ring a group, a
 * queue or a menu are the account's own plumbing and belong on their own.
 * Shown together they were one long list where the interesting rows -- a
 * number pointing at something deleted -- were lost among the ordinary ones.
 */
export function LinesTable({
  rows, canEdit, onEdit, onDelete, empty, paginate,
}: {
  rows: Extension[];
  canEdit: boolean;
  onEdit: (e: Extension) => void;
  onDelete: (e: Extension) => void;
  empty: string;
  paginate: string;
}) {
  const columns: Column<Extension>[] = [
    {
      key: 'number',
      header: 'Ext',
      render: (e) => (
        <span className="font-medium text-slate-900 dark:text-neutral-100">
          <PhoneNumber value={e.number} is="extension" name={e.display_name} />
        </span>
      ),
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
      // A line can land on a person, on a group, a queue, a menu, a mailbox,
      // a fax line or a number somewhere else. The person is still the common
      // case and still reads as a person; the rest say what they are and what
      // they point at, because "ring group" alone does not tell anyone which.
      render: (e) => {
        if (e.assigned_warning) {
          return (
            <span title={e.assigned_warning}>
              <Badge tone="warning">{e.assigned_label} — missing</Badge>
            </span>
          );
        }
        if (e.assigned_type !== 'user') {
          return (
            <div>
              <p className="text-slate-800 dark:text-neutral-200">
                {e.assigned_target ?? e.assigned_label}
              </p>
              <p className="text-xs text-slate-500 dark:text-neutral-400">{e.assigned_label}</p>
            </div>
          );
        }
        return e.user_id ? (
          <div>
            <p className="text-slate-800 dark:text-neutral-200">
              {e.user_name}
              {e.is_mine && <span className="ml-1.5 text-xs text-brand-600 dark:text-brand-400">you</span>}
            </p>
            <p className="text-xs text-slate-500 dark:text-neutral-400">{e.user_email}</p>
          </div>
        ) : (
          <Badge tone="info">shared line</Badge>
        );
      },
    },
    {
      key: 'direct',
      header: 'Direct number',
      // What reaches this line from outside. A line with none is reachable
      // only from inside the company, which is a normal thing to be and a
      // surprising thing to discover by accident.
      render: (e) =>
        e.direct_numbers ? (
          <div className="flex flex-wrap gap-1">
            {e.direct_numbers.split(' ').filter(Boolean).map((n) => (
              <span key={n} className="tnum text-xs text-slate-700 dark:text-neutral-300">
                {phone(n)}
              </span>
            ))}
          </div>
        ) : (
          <Link to="/numbers" className="text-xs text-slate-400 hover:underline dark:text-neutral-500">
            internal only
          </Link>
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
            <Button size="sm" onClick={() => onEdit(e)}>
              Edit
            </Button>
          )}
          {canEdit && (
            <Button needs="DELETE /api/extensions/:id"
              size="sm"
              variant="ghost"
              onClick={() => {
                if (confirm(`Delete extension ${e.number} (${e.display_name})?`)) onDelete(e);
              }}
            >
              Delete
            </Button>
          )}
        </div>
      ),
    },
  ];

  return <DataTable columns={columns} rows={rows} rowKey={(e) => e.id} paginate={paginate} empty={empty} />;
}
