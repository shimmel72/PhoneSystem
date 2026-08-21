import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useTenant, useTenantParam } from '../lib/tenant';
import { del, patch, post, useAction } from '../lib/hooks';
import {
  Badge, Button, Card, CardHeader, DataTable, ErrorNote, Field, Input, LoadingBlock, Modal,
  PageHeader, Select, cx,
} from '../components/ui';

type Tab = 'ring-groups' | 'queues' | 'ivrs' | 'ai-receptionists';

// `one` is spelled out rather than derived by trimming the plural and
// lowercasing it, which produced "New ivr menu" and "New ai receptionist" --
// an acronym is not a word, and the button naming the thing you are about to
// create is a poor place to discover that.
const TABS: { id: Tab; label: string; one: string; blurb: string }[] = [
  { id: 'ring-groups', label: 'Ring groups', one: 'ring group', blurb: 'Ring several phones at once for a department' },
  { id: 'queues', label: 'Call queues', one: 'call queue', blurb: 'Hold callers in line and distribute to agents' },
  { id: 'ivrs', label: 'IVR menus', one: 'IVR menu', blurb: '"Press 1 for sales" auto-attendant menus' },
  {
    id: 'ai-receptionists',
    label: 'AI receptionists',
    one: 'AI receptionist',
    blurb: 'A caller says what they want instead of pressing their way through a menu',
  },
];

export function Routing() {
  const { canEdit } = useAuth();
  const { current, switchable } = useTenant();
  const params = useTenantParam();
  const [tab, setTab] = useState<Tab>('ring-groups');
  const [editing, setEditing] = useState<any | null>(null);
  const [creating, setCreating] = useState(false);

  const key = [tab, params];
  const { data: rows = [], isLoading } = useQuery({
    queryKey: key,
    queryFn: () => api<any[]>(`/routing/${tab}${qs(params)}`),
  });
  const { data: extensions = [] } = useQuery({
    queryKey: ['extensions', params],
    queryFn: () => api<any[]>(`/extensions${qs(params)}`),
  });

  const remove = useAction({
    request: (row: any) => del(`/routing/${tab}/${row.id}`),
    invalidate: [key, ['dashboard']],
    success: 'Deleted',
  });

  if (switchable && !current) {
    return <PageHeader title="Call routing" subtitle="Pick a customer account in the top bar" />;
  }

  const columns = {
    'ring-groups': [
      { key: 'num', header: 'Dial', render: (r: any) => <span className="tnum font-medium">{r.number}</span> },
      { key: 'name', header: 'Group', render: (r: any) => r.name },
      { key: 'strategy', header: 'Strategy', render: (r: any) => <Badge>{r.strategy}</Badge> },
      {
        key: 'members', header: 'Members',
        render: (r: any) => <span className="text-xs">{r.members.join(', ') || 'none'}</span>,
      },
      { key: 'ring', header: 'Rings for', align: 'right' as const, render: (r: any) => `${r.ring_time}s` },
    ],
    queues: [
      { key: 'num', header: 'Dial', render: (r: any) => <span className="tnum font-medium">{r.number}</span> },
      { key: 'name', header: 'Queue', render: (r: any) => r.name },
      { key: 'strategy', header: 'Strategy', render: (r: any) => <Badge>{r.strategy}</Badge> },
      {
        key: 'members', header: 'Agents',
        render: (r: any) => <span className="text-xs">{r.members.join(', ') || 'none'}</span>,
      },
      { key: 'wait', header: 'Max wait', align: 'right' as const, render: (r: any) => `${Math.round(r.max_wait / 60)}m` },
    ],
    ivrs: [
      { key: 'num', header: 'Dial', render: (r: any) => <span className="tnum font-medium">{r.number}</span> },
      { key: 'name', header: 'Menu', render: (r: any) => r.name },
      { key: 'greeting', header: 'Greeting', render: (r: any) => <code className="text-xs">{r.greeting}</code> },
      {
        key: 'options', header: 'Options',
        render: (r: any) => (
          <div className="flex flex-wrap gap-1">
            {r.options.map((o: any) => (
              <Badge key={o.digit} tone="info">
                {o.digit} → {o.label || o.dest_label || o.dest_type}
              </Badge>
            ))}
          </div>
        ),
      },
    ],
    'ai-receptionists': [
      { key: 'num', header: 'Dial', render: (r: any) => <span className="tnum font-medium">{r.number}</span> },
      {
        key: 'name',
        header: 'Receptionist',
        render: (r: any) => (
          <div>
            <p className="font-medium text-slate-900 dark:text-neutral-100">{r.name}</p>
            {r.status !== 'active' && <Badge tone="neutral">{r.status}</Badge>}
          </div>
        ),
      },
      {
        key: 'greeting',
        header: 'Opens with',
        render: (r: any) => (
          <span className="text-xs text-slate-600 dark:text-neutral-300">
            {r.greeting ? `“${r.greeting.slice(0, 60)}${r.greeting.length > 60 ? '…' : ''}”` : '—'}
          </span>
        ),
      },
      {
        key: 'options',
        header: 'A caller can ask for',
        render: (r: any) => (
          <div className="flex flex-wrap gap-1">
            {r.options.length ? (
              r.options.map((o: any, i: number) => (
                <Badge key={i} tone="info">
                  {o.label || o.intent} → {o.dest_label || o.dest_type}
                </Badge>
              ))
            ) : (
              // A receptionist with nothing to offer can only take a message,
              // whatever it says on the call.
              <span className="text-xs text-amber-600 dark:text-amber-400">nothing yet</span>
            )}
          </div>
        ),
      },
      {
        key: 'agent',
        header: 'Agent',
        // Whether the thing at Telnyx matches this row. Saved-but-not-pushed
        // is the state worth surfacing: the routing works, the agent is stale
        // or absent, and nothing on the call sounds wrong until an option is
        // missing from what it offers.
        render: (r: any) =>
          r.assistant_id ? (
            <Badge tone="neutral">yours</Badge>
          ) : r.agent_sync === 'synced' ? (
            <Badge tone="good">synced</Badge>
          ) : r.agent_sync === 'failed' ? (
            <span title={r.agent_sync_error}>
              <Badge tone="critical">push failed</Badge>
            </span>
          ) : (
            <span title={r.agent_sync_error || undefined}>
              <Badge tone="neutral">not pushed</Badge>
            </span>
          ),
      },
      {
        key: 'out',
        header: 'If it cannot help',
        render: (r: any) => (
          <span className="text-xs">
            {r.unresolved_dest || r.fallback_dest ? (
              <span className="text-slate-600 dark:text-neutral-300">routed</span>
            ) : (
              // The default, and the one worth flagging: a provider outage
              // then means every caller to the business gets silence.
              <span className="text-amber-600 dark:text-amber-400">hangs up</span>
            )}
          </span>
        ),
      },
    ],
  }[tab];

  const allColumns = [
    ...columns,
    {
      key: 'actions',
      header: '',
      align: 'right' as const,
      render: (r: any) =>
        canEdit && (
          <div className="flex justify-end gap-1.5">
            <Button size="sm" onClick={() => setEditing(r)}>
              Edit
            </Button>
            <Button size="sm" variant="ghost" onClick={() => confirm(`Delete ${r.name}?`) && remove.mutate(r)}>
              Delete
            </Button>
          </div>
        ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Call routing"
        subtitle={switchable ? `Inbound call flow for ${current?.name}` : 'How inbound calls find the right person'}
        actions={
          canEdit && (
            <Button variant="primary" onClick={() => setCreating(true)}>
              New {TABS.find((t) => t.id === tab)!.one}
            </Button>
          )
        }
      />

      <div className="mb-4 flex flex-wrap gap-1 rounded-lg border border-slate-200 bg-white p-1 dark:border-neutral-800 dark:bg-neutral-900">
        {TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={cx(
              'rounded-md px-3 py-1.5 text-sm font-medium transition',
              tab === t.id
                ? 'bg-indigo-600 text-white'
                : 'text-slate-600 hover:bg-slate-100 dark:text-neutral-400 dark:hover:bg-neutral-800',
            )}
          >
            {t.label}
          </button>
        ))}
      </div>

      <Card>
        <CardHeader title={TABS.find((t) => t.id === tab)!.label} subtitle={TABS.find((t) => t.id === tab)!.blurb} />
        {isLoading ? (
          <LoadingBlock />
        ) : (
          <DataTable columns={allColumns} rows={rows} rowKey={(r: any) => r.id} empty="Nothing configured yet" paginate="routing" />
        )}
      </Card>

      {(creating || editing) && (
        <RoutingForm
          tab={tab}
          row={editing}
          extensions={extensions}
          params={params}
          invalidate={key}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
        />
      )}
    </>
  );
}

function RoutingForm({
  tab, row, extensions, params, invalidate, onClose,
}: {
  tab: Tab;
  row: any | null;
  extensions: any[];
  params: any;
  invalidate: any[];
  onClose: () => void;
}) {
  const defaults =
    tab === 'ring-groups'
      ? { name: '', number: '', strategy: 'ringall', ring_time: 20, members: [] }
      : tab === 'queues'
        ? { name: '', number: '', strategy: 'leastrecent', timeout: 30, max_wait: 300, members: [] }
        : tab === 'ivrs'
          ? {
              name: '', number: '', greeting: 'custom/welcome', timeout: 8, invalid_retries: 3,
              options: [], timeout_dest: null, invalid_dest: null,
            }
          : {
              name: '', number: '', greeting: '', instructions: '', voice: '', language: 'en',
              assistant_id: '', max_seconds: 300, options: [],
              fallback_dest: null, unresolved_dest: null, status: 'active',
            };

  const [form, setForm] = useState<any>(row ?? defaults);
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));

  const save = useAction({
    request: (body: any) =>
      row ? patch(`/routing/${tab}/${row.id}`, body) : post(`/routing/${tab}${qs(params)}`, body),
    invalidate: [invalidate, ['dashboard']],
    // The save and the push to the provider are two different things that can
    // end two different ways, and "Saved" in green over a failed push is the
    // lie the agent_sync column exists to catch.
    success: (d: any) =>
      d?.agent_sync === 'failed'
        ? `Saved — but the agent could not be pushed to Telnyx: ${d.agent_sync_error}`
        : row
          ? 'Saved'
          : 'Created',
    tone: (d: any) => (d?.agent_sync === 'failed' ? 'warning' : 'good'),
    onDone: onClose,
  });

  const toggleMember = (number: string) =>
    set({
      members: form.members.includes(number)
        ? form.members.filter((m: string) => m !== number)
        : [...form.members, number],
    });

  return (
    <Modal
      open
      onClose={onClose}
      wide
      title={row ? `Edit ${row.name}` : `New ${TABS.find((t) => t.id === tab)!.one}`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(form)}>
            {save.isPending ? 'Saving...' : 'Save'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name">
            <Input value={form.name} onChange={(e) => set({ name: e.target.value })} placeholder="Sales Team" />
          </Field>
          <Field label="Dial number" hint="Internal number staff and IVRs use to reach it">
            <Input value={form.number} onChange={(e) => set({ number: e.target.value })} placeholder="600" />
          </Field>
        </div>

        {tab === 'ring-groups' && (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Ring strategy">
              <Select value={form.strategy} onChange={(e) => set({ strategy: e.target.value })}>
                <option value="ringall">Ring all at once</option>
                <option value="hunt">Hunt (one after another)</option>
                <option value="memoryhunt">Memory hunt (adds each phone)</option>
              </Select>
            </Field>
            <Field label="Ring time (seconds)">
              <Input type="number" value={form.ring_time} onChange={(e) => set({ ring_time: Number(e.target.value) })} />
            </Field>
          </div>
        )}

        {tab === 'queues' && (
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Distribution">
              <Select value={form.strategy} onChange={(e) => set({ strategy: e.target.value })}>
                <option value="leastrecent">Least recently called</option>
                <option value="fewestcalls">Fewest calls</option>
                <option value="ringall">Ring all agents</option>
                <option value="rrmemory">Round robin</option>
                <option value="random">Random</option>
              </Select>
            </Field>
            <Field label="Agent timeout (s)">
              <Input type="number" value={form.timeout} onChange={(e) => set({ timeout: Number(e.target.value) })} />
            </Field>
            <Field label="Max wait (s)">
              <Input type="number" value={form.max_wait} onChange={(e) => set({ max_wait: Number(e.target.value) })} />
            </Field>
          </div>
        )}

        {tab === 'ivrs' && <IvrOptions form={form} set={set} extensions={extensions} params={params} />}

        {tab === 'ai-receptionists' && (
          <AiReceptionistFields form={form} set={set} extensions={extensions} params={params} />
        )}

        {/* A ring group and a queue ring a list of people. A menu and a
            receptionist route to one, which is a different question and is
            asked above. */}
        {(tab === 'ring-groups' || tab === 'queues') && (
          <Field label={tab === 'queues' ? 'Agents' : 'Members'} hint="Extensions that ring when this is called">
            <div className="mt-1 grid max-h-56 gap-1 overflow-y-auto rounded-lg border border-slate-200 p-2 sm:grid-cols-2 dark:border-neutral-800">
              {extensions.map((e) => (
                <label
                  key={e.id}
                  className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-slate-50 dark:hover:bg-neutral-800"
                >
                  <input
                    type="checkbox"
                    checked={form.members.includes(e.number)}
                    onChange={() => toggleMember(e.number)}
                    className="h-4 w-4 rounded border-slate-300 text-indigo-600"
                  />
                  <span className="tnum text-xs text-slate-500">{e.number}</span>
                  <span className="truncate">{e.display_name}</span>
                </label>
              ))}
            </div>
          </Field>
        )}
      </div>
    </Modal>
  );
}

/**
 * Where one menu option, or one fallback, sends the caller.
 *
 * Every destination the dialplan can render is offered here, which is the
 * change: an option could reach an extension, a ring group or a queue and
 * nothing else, so "press 2 to leave a message" was not something the product
 * could express. The list comes from the same vocabulary the server validates
 * against, so a type offered here is a type that will save.
 */
const DEST_TYPES = [
  { value: 'extension', label: 'Extension' },
  { value: 'ring_group', label: 'Ring group' },
  { value: 'queue', label: 'Queue' },
  { value: 'voicemail', label: 'Voicemail' },
  { value: 'ivr', label: 'Another menu' },
  { value: 'ai_receptionist', label: 'AI receptionist' },
  { value: 'directory', label: 'Dial by name' },
  { value: 'external', label: 'Outside number' },
  { value: 'hangup', label: 'Hang up' },
];

function DestinationPicker({
  value, onChange, targets, labelled,
}: {
  value: any;
  onChange: (patch: any) => void;
  targets: (type: string) => { id: number; label: string }[];
  labelled: boolean;
}) {
  const type = value?.dest_type ?? '';
  // Only these two need a second field, and they need different ones -- a row
  // to point at, or a number to dial.
  const wantsTarget = ['extension', 'ring_group', 'queue', 'voicemail', 'ivr', 'ai_receptionist'].includes(type);
  const wantsNumber = type === 'external';

  return (
    <>
      <Field label={labelled ? 'Goes to' : undefined}>
        <Select
          value={type}
          onChange={(e) => onChange({ dest_type: e.target.value, dest_id: null, dest_value: '' })}
        >
          {DEST_TYPES.map((t) => (
            <option key={t.value} value={t.value}>
              {t.label}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={labelled ? 'Destination' : undefined}>
        {wantsTarget ? (
          <Select value={value?.dest_id ?? ''} onChange={(e) => onChange({ dest_id: Number(e.target.value) })}>
            <option value="">Choose...</option>
            {targets(type).map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
          </Select>
        ) : wantsNumber ? (
          <Input
            value={value?.dest_value ?? ''}
            onChange={(e) => onChange({ dest_value: e.target.value })}
            placeholder="+1 216 555 0134"
          />
        ) : (
          // Nothing more to say: the type is the whole answer. An empty box
          // here would read as a field somebody forgot to fill in.
          <p className="px-1 py-2 text-xs text-slate-500 dark:text-neutral-400">Nothing more to choose</p>
        )}
      </Field>
    </>
  );
}

/**
 * Everything a destination can point at, on this account.
 *
 * A hook rather than a copy in each editor: a menu option and a receptionist
 * option answer the same question, and two lists of what can be chosen is two
 * places for a destination type to be added to one and forgotten in the other
 * -- which shows up as a type that saves fine and cannot be picked.
 */
function useTargets(params: any, extensions: any[]) {
  const { data: groups = [] } = useQuery({
    queryKey: ['ring-groups', params],
    queryFn: () => api<any[]>(`/routing/ring-groups${qs(params)}`),
  });
  const { data: queues = [] } = useQuery({
    queryKey: ['queues', params],
    queryFn: () => api<any[]>(`/queues${qs(params)}`),
  });
  const { data: boxes = [] } = useQuery({
    queryKey: ['vm-boxes', params],
    queryFn: () => api<any[]>(`/voicemail/boxes${qs(params)}`),
  });
  const { data: menus = [] } = useQuery({
    queryKey: ['ivrs', params],
    queryFn: () => api<any[]>(`/routing/ivrs${qs(params)}`),
  });
  const { data: bots = [] } = useQuery({
    queryKey: ['ai-receptionists', params],
    queryFn: () => api<any[]>(`/routing/ai-receptionists${qs(params)}`),
  });

  const targets = (type: string) =>
    type === 'extension'
      ? extensions.map((e) => ({ id: e.id, label: `${e.number} ${e.display_name}` }))
      : type === 'ring_group'
        ? groups.map((g) => ({ id: g.id, label: `${g.number} ${g.name}` }))
        : type === 'queue'
          ? queues.map((q) => ({ id: q.id, label: `${q.number} ${q.name}` }))
          : type === 'voicemail'
            ? boxes.map((b: any) => ({ id: b.id, label: `${b.mailbox} ${b.name}` }))
            : type === 'ivr'
              // A menu may point at itself -- "press 9 to hear this again" is a
              // real option and the dialplan handles it, so it is not filtered
              // out. What it must not do is be the only way out, which is what
              // the fallbacks below are for.
              ? menus.map((m: any) => ({ id: m.id, label: `${m.number} ${m.name}` }))
              : type === 'ai_receptionist'
                ? bots.map((b: any) => ({ id: b.id, label: `${b.number} ${b.name}` }))
                : [];

  return targets;
}

/**
 * What the receptionist says, what it knows, and what a caller can ask for.
 *
 * The last of those is the same question a menu asks -- "and then what?" -- so
 * it uses the same destination picker and the same vocabulary. What differs is
 * how the caller says which one they want, and that changes two things on this
 * form: an option is named by a word rather than a digit, and there is a
 * keypad shortcut beside it because a caller who has given up on talking will
 * press something.
 */
function AiReceptionistFields({
  form, set, extensions, params,
}: { form: any; set: (p: any) => void; extensions: any[]; params: any }) {
  const targets = useTargets(params, extensions);

  const update = (i: number, patchObj: any) =>
    set({ options: form.options.map((o: any, idx: number) => (idx === i ? { ...o, ...patchObj } : o)) });

  const fallback = (field: string) => (patchObj: any) =>
    set({ [field]: { ...(form[field] ?? { dest_type: 'extension' }), ...patchObj } });

  /** Shown live, because what the agent may transfer to is not what was typed. */
  const slug = (v: string) =>
    String(v ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);

  return (
    <>
      <Field
        label="What it says first"
        hint="Spoken, not a recording — so it can name the company and the time of day"
      >
        <Input
          value={form.greeting ?? ''}
          onChange={(e) => set({ greeting: e.target.value })}
          placeholder="Thanks for calling Acme Manufacturing — how can I help?"
        />
      </Field>

      <Field
        label="What it knows"
        hint="Opening hours, how to describe the business, and anything it must never say. This is what makes it sound like the company rather than a robot."
      >
        <textarea
          className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 outline-none focus:border-indigo-500 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
          rows={5}
          value={form.instructions ?? ''}
          onChange={(e) => set({ instructions: e.target.value })}
          placeholder={
            'You are the receptionist for Acme Manufacturing in Cleveland.\n' +
            'We are open 8am to 5pm Eastern, Monday to Friday.\n' +
            'Be brief. Never quote prices or promise a delivery date.'
          }
        />
      </Field>

      <div className="grid gap-4 sm:grid-cols-3">
        <Field label="Voice" hint="Whatever your provider calls it">
          <Input value={form.voice ?? ''} onChange={(e) => set({ voice: e.target.value })} placeholder="alloy" />
        </Field>
        <Field label="Language">
          <Input value={form.language ?? 'en'} onChange={(e) => set({ language: e.target.value })} />
        </Field>
        <Field
          label="Hang up after"
          hint="Seconds. A stuck agent must not hold the call open."
        >
          <Input
            type="number"
            value={form.max_seconds ?? 300}
            onChange={(e) => set({ max_seconds: Number(e.target.value) })}
          />
        </Field>
      </div>

      <Field
        label="Status"
        hint={
          form.status === 'active'
            ? 'Disabling stops it answering, and it stops being offered as a destination'
            : 'Disabled: callers sent here reach nothing until this is set back'
        }
      >
        <Select value={form.status ?? 'active'} onChange={(e) => set({ status: e.target.value })}>
          <option value="active">Active</option>
          <option value="disabled">Disabled</option>
        </Select>
      </Field>

      <Field
        label="Agent id"
        hint="Only if this account has its own agent at the provider. Blank uses the platform's."
      >
        <Input
          value={form.assistant_id ?? ''}
          onChange={(e) => set({ assistant_id: e.target.value })}
          placeholder="assistant-4f2c…"
        />
      </Field>

      <div className="border-t border-slate-200 pt-4 dark:border-neutral-800">
        <div className="mb-2 flex items-center justify-between">
          <div>
            <span className="text-xs font-medium text-slate-700 dark:text-neutral-300">
              What a caller can ask for
            </span>
            {/* The part people get wrong: the agent can only ever transfer to
                one of these. It is not a hint to a model, it is the whole list
                of doors that exist in the dialplan. */}
            <p className="text-xs text-slate-500 dark:text-neutral-400">
              These are the only places the agent can send a caller. Anything else it is talked into
              reaches nothing.
            </p>
          </div>
          <Button
            size="sm"
            onClick={() =>
              set({
                options: [
                  ...form.options,
                  { intent: '', label: '', digit: '', dest_type: 'extension', dest_id: null },
                ],
              })
            }
          >
            Add option
          </Button>
        </div>

        <div className="space-y-2">
          {form.options.map((o: any, i: number) => (
            <div key={i} className="grid items-end gap-2 sm:grid-cols-[1fr_60px_1fr_1fr_auto]">
              <Field
                label={i === 0 ? 'Caller asks for' : undefined}
                hint={o.intent && slug(o.intent) !== o.intent ? `the agent transfers to “${slug(o.intent)}”` : undefined}
              >
                <Input
                  value={o.intent ?? ''}
                  onChange={(e) => update(i, { intent: e.target.value })}
                  placeholder="billing"
                />
              </Field>
              <Field label={i === 0 ? 'Key' : undefined}>
                <Input
                  value={o.digit ?? ''}
                  maxLength={1}
                  onChange={(e) => update(i, { digit: e.target.value })}
                />
              </Field>
              <DestinationPicker
                value={o}
                onChange={(patchObj) => update(i, patchObj)}
                targets={targets}
                labelled={i === 0}
              />
              <Button
                size="sm"
                variant="ghost"
                onClick={() => set({ options: form.options.filter((_: any, idx: number) => idx !== i) })}
              >
                Remove
              </Button>
            </div>
          ))}
          {!form.options.length && (
            <p className="rounded-lg border border-dashed border-slate-300 px-4 py-6 text-center text-sm text-slate-500 dark:border-neutral-700 dark:text-neutral-400">
              No options yet — the agent can talk to callers and has nowhere to put them through to.
            </p>
          )}
        </div>
      </div>

      {/* The two ways this ends badly, and they are genuinely different. One
          is a conversation that did not land anywhere; the other is a provider
          outage, where leaving the default means every caller to the business
          gets silence and nobody is told. */}
      <div className="mt-5 space-y-3 border-t border-slate-200 pt-4 dark:border-neutral-800">
        <p className="text-xs font-medium text-slate-700 dark:text-neutral-300">When it cannot help</p>
        {[
          {
            field: 'unresolved_dest',
            label: 'It could not help',
            hint: 'The agent talked and none of the options fitted',
          },
          {
            field: 'fallback_dest',
            label: 'It could not answer',
            hint: 'No agent configured, or the provider is down — leave this on hang up and an outage is silent',
          },
        ].map(({ field, label, hint }) => (
          <div key={field} className="grid items-end gap-2 sm:grid-cols-[190px_1fr_1fr]">
            <Field label={label} hint={hint}>
              <Select
                value={form[field] ? 'route' : 'hangup'}
                onChange={(e) =>
                  set({ [field]: e.target.value === 'route' ? { dest_type: 'extension', dest_id: null } : null })
                }
              >
                <option value="hangup">Hang up</option>
                <option value="route">Send them somewhere</option>
              </Select>
            </Field>
            {form[field] ? (
              <DestinationPicker
                value={form[field]}
                onChange={fallback(field)}
                targets={targets}
                labelled={false}
              />
            ) : null}
          </div>
        ))}
      </div>
    </>
  );
}

/** The "press N for ..." table, and where a caller goes when they press nothing. */
function IvrOptions({ form, set, extensions, params }: { form: any; set: (p: any) => void; extensions: any[]; params: any }) {
  const targets = useTargets(params, extensions);

  const update = (i: number, patchObj: any) =>
    set({ options: form.options.map((o: any, idx: number) => (idx === i ? { ...o, ...patchObj } : o)) });

  const fallback = (field: string) => (patchObj: any) =>
    set({ [field]: { ...(form[field] ?? { dest_type: 'extension' }), ...patchObj } });

  return (
    <div>
      <div className="mb-2 flex items-center justify-between">
        <span className="text-xs font-medium text-slate-700 dark:text-neutral-300">Menu options</span>
        <Button
          size="sm"
          onClick={() =>
            set({ options: [...form.options, { digit: '', dest_type: 'extension', dest_id: null, label: '' }] })
          }
        >
          Add option
        </Button>
      </div>

      <div className="space-y-2">
        {form.options.map((o: any, i: number) => (
          <div key={i} className="grid items-end gap-2 sm:grid-cols-[70px_1fr_1fr_1fr_auto]">
            <Field label={i === 0 ? 'Digit' : undefined}>
              <Input value={o.digit} maxLength={1} onChange={(e) => update(i, { digit: e.target.value })} />
            </Field>
            <DestinationPicker
              value={o}
              onChange={(patchObj) => update(i, patchObj)}
              targets={targets}
              labelled={i === 0}
            />
            <Field label={i === 0 ? 'Caller hears' : undefined}>
              <Input value={o.label ?? ''} onChange={(e) => update(i, { label: e.target.value })} placeholder="Sales" />
            </Field>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => set({ options: form.options.filter((_: any, idx: number) => idx !== i) })}
            >
              Remove
            </Button>
          </div>
        ))}
        {!form.options.length && (
          <p className="rounded-lg border border-dashed border-slate-300 px-4 py-6 text-center text-sm text-slate-500 dark:border-neutral-700 dark:text-neutral-400">
            No options yet -- callers would hear the greeting and then be hung up on.
          </p>
        )}
      </div>

      {/* The two callers a menu forgets about: the one who pressed something
          that is not on it, and the one who pressed nothing at all. Both used
          to be hung up on once the retries ran out, with no way to say
          otherwise -- which is the one outcome no receptionist would choose. */}
      <div className="mt-5 space-y-3 border-t border-slate-200 pt-4 dark:border-neutral-800">
        <p className="text-xs font-medium text-slate-700 dark:text-neutral-300">
          When the caller does not choose
        </p>
        {[
          { field: 'timeout_dest', label: 'They press nothing' },
          { field: 'invalid_dest', label: 'They press something else' },
        ].map(({ field, label }) => (
          <div key={field} className="grid items-end gap-2 sm:grid-cols-[190px_1fr_1fr]">
            <Field label={label} hint={`After ${form.invalid_retries ?? 3} tries`}>
              <Select
                value={form[field] ? 'route' : 'hangup'}
                onChange={(e) =>
                  set({ [field]: e.target.value === 'route' ? { dest_type: 'extension', dest_id: null } : null })
                }
              >
                <option value="hangup">Hang up</option>
                <option value="route">Send them somewhere</option>
              </Select>
            </Field>
            {form[field] ? (
              <DestinationPicker
                value={form[field]}
                onChange={fallback(field)}
                targets={targets}
                labelled={false}
              />
            ) : (
              <p className="text-xs text-slate-500 sm:col-span-2 dark:text-neutral-400">
                The caller hears a goodbye and the call ends.
              </p>
            )}
          </div>
        ))}
      </div>

      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <Field label="Greeting file" hint="Asterisk sound file, without extension">
          <Input value={form.greeting} onChange={(e) => set({ greeting: e.target.value })} />
        </Field>
        <Field label="Wait for input (seconds)">
          <Input type="number" value={form.timeout} onChange={(e) => set({ timeout: Number(e.target.value) })} />
        </Field>
      </div>
    </div>
  );
}
