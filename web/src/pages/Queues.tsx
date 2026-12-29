import { useState } from 'react';
import { ScheduleLine } from './OpeningHours';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, download, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { onlyWhatMay } from '../lib/may';
import { useTenantScope } from '../lib/tenant';
import { del, fieldErrors, patch, post, put, useAction } from '../lib/hooks';
import { duration, number as fmtNumber, phone, relative } from '../lib/format';
import { BarChart, StatTile } from '../components/charts';
import { PhoneNumberField, applyNumberChange } from '../components/AssignNumber';
import { MediaPicker, MediaProblems } from '../components/media-picker';
import {
  Badge, Button, Card, CardHeader, Column, DataTable, EmptyState, ErrorNote, Field, Input,
  LoadingBlock, Modal, Select, StatusDot, Toggle, useToast,
} from '../components/ui';
import { PhoneNumber } from '../components/PhoneNumber';

type Member = {
  id: number;
  extension_id: number;
  number: string;
  display_name: string;
  user_name: string | null;
  penalty: number;
  paused: 0 | 1;
  paused_reason: string;
  paused_at: string | null;
  position: number;
  device_count: number;
  extension_status: string;
};

type Queue = {
  id: number;
  tenant_id: number;
  name: string;
  number: string;
  description: string;
  strategy: string;
  status: string;
  agents: number;
  reachable: number;
  available: number;
  paused: number;
  unreachable: number;
  ready: boolean;
  reason: string | null;
  waiting_today: number;
  [key: string]: any;
};

type Options = {
  strategies: Record<string, string>;
  join_empty: Record<string, string>;
  leave_when_empty: Record<string, string>;
  announce_position: Record<string, string>;
  announce_hold_time: Record<string, string>;
  autopause: Record<string, string>;
  overflow_types: string[];
};

/**
 * Call queues.
 *
 * A queue has more knobs than anything else on the system, so the form is
 * grouped by the question each group answers — who gets rung, what the caller
 * hears, when the queue gives up — rather than by app_queue's own ordering,
 * which follows the C struct.
 */
export function QueuesPanel({
  creating, onCreatingChange,
}: {
  /** Whether the new-queue dialog is open. Owned by Call routing, whose header button opens it. */
  creating: boolean;
  onCreatingChange: (open: boolean) => void;
}) {
  const { canEdit } = useAuth();
  const { params, ready } = useTenantScope();
  const [open, setOpen] = useState<number | null>(null);
  const setCreating = onCreatingChange;

  // isPending, not isLoading. `isLoading` is `isPending && isFetching`, so a
  // query held back by `enabled` reports false -- and with `data` defaulted to
  // an empty list, the page then states as fact that there is nothing here.
  // "You have no users" when you have two is worse than a spinner.
  const { data: queues = [], isPending: isLoading } = useQuery({
    queryKey: ['queues', params],
    queryFn: () => api<Queue[]>(`/queues${qs(params)}`),
    enabled: ready,
    // Agents pause and unpause through a shift, so a board left open should
    // not be showing this morning's staffing.
    refetchInterval: 30_000,
  });

  const columns: Column<Queue>[] = [
    {
      key: 'q',
      header: 'Queue',
      render: (q) => (
        <div>
          <p className="font-medium text-slate-900 dark:text-neutral-100">
            <span className="tnum">{q.number}</span> {q.name}
          </p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            {q.description || <span className="text-slate-400">no description</span>}
          </p>
        </div>
      ),
    },
    {
      key: 'strategy',
      header: 'Distribution',
      render: (q) => <span className="text-xs">{q.strategy}</span>,
    },
    {
      key: 'agents',
      header: 'Agents',
      render: (q) => (
        <div className="text-xs">
          <span className="text-slate-800 dark:text-neutral-200">
            {q.available} of {q.agents} available
          </span>
          {q.paused > 0 && <span className="ml-1.5 text-amber-600 dark:text-amber-400">{q.paused} paused</span>}
          {q.unreachable > 0 && (
            <span className="ml-1.5 text-red-600 dark:text-red-400" title="No registered device">
              {q.unreachable} unreachable
            </span>
          )}
        </div>
      ),
    },
    {
      key: 'ready',
      header: 'Answering',
      // The question behind most "the queue is broken" reports, and it is
      // nearly always one of three things.
      render: (q) =>
        q.status !== 'active' ? (
          <Badge tone="neutral">disabled</Badge>
        ) : q.ready ? (
          <Badge tone="good">
            <StatusDot tone="good" />
            yes
          </Badge>
        ) : (
          <span title={q.reason ?? ''}>
            <Badge tone="critical">
              <StatusDot tone="critical" />
              {q.reason}
            </Badge>
          </span>
        ),
    },
    {
      key: 'today',
      header: 'Calls today',
      align: 'right',
      render: (q) => <span className="tnum text-xs">{fmtNumber(q.waiting_today)}</span>,
    },
    {
      key: 'numbers',
      header: 'Phone number',
      render: (q) => (
        <div className="flex flex-wrap items-center gap-1">
          {(q.numbers ?? []).map((n: any) => (
            <Badge key={n.id} tone="good">
              {phone(n.e164)}
            </Badge>
          ))}
          {!(q.numbers ?? []).length && (
            <span className="text-xs text-slate-400 dark:text-neutral-500">none</span>
          )}
        </div>
      ),
    },
    {
      key: 'act',
      header: '',
      align: 'right',
      render: (q) => (
        <div className="flex justify-end gap-1.5">
          <Link
            to={`/queues/${q.id}/wallboard`}
            className="inline-flex items-center rounded-md px-2.5 py-1 text-xs font-medium text-brand-600 hover:underline dark:text-brand-400"
          >
            Wallboard
          </Link>
          <Button size="sm" onClick={() => setOpen(q.id)}>
            Open
          </Button>
        </div>
      ),
    },
  ];

  // A tab of Call routing: the page's header and card are Routing's, and
  // this is what goes inside the card.
  return (
    <>
      {isLoading ? (
          <LoadingBlock />
        ) : queues.length === 0 ? (
          <EmptyState
            title="No queues yet"
            hint="A queue holds callers with music and hands them to whichever agent is free, instead of ringing one phone until somebody gives up."
            action={
              canEdit && (
                <Button variant="primary" onClick={() => setCreating(true)}>
                  New queue
                </Button>
              )
            }
          />
        ) : (
          <>
            <QueueFiguresExport />
            <DataTable columns={columns} rows={queues} rowKey={(q) => q.id} paginate="queues" />
          </>
        )}

      {open !== null && <QueueModal id={open} onClose={() => setOpen(null)} />}
      {creating && <NewQueueModal onClose={() => setCreating(false)} onCreated={(id) => setOpen(id)} />}
    </>
  );
}

/** Every queue's figures over a period, one row each, as a spreadsheet. */
function QueueFiguresExport() {
  const { params } = useTenantScope();
  const toast = useToast();
  const [days, setDays] = useState('30');
  return (
    <div className="flex flex-wrap items-center justify-end gap-2 border-b border-slate-200 px-4 py-3 text-xs text-slate-500 dark:border-neutral-800 dark:text-neutral-400">
      <span>Figures for every queue</span>
      <div className="w-40">
        <Select value={days} onChange={(e) => setDays(e.target.value)} aria-label="Period">
          <option value="1">Last day</option>
          <option value="7">Last 7 days</option>
          <option value="30">Last 30 days</option>
          <option value="90">Last 90 days</option>
        </Select>
      </div>
      <Button needs="GET /api/queues/export.csv"
        size="sm"
        onClick={() =>
          download(`/queues/export.csv${qs({ ...params, days })}`, 'queues.csv').catch((err) =>
            toast(err?.message ?? 'Could not download the figures', 'critical'),
          )
        }
      >
        Export CSV
      </Button>
    </div>
  );
}

const TABS = ['agents', 'distribution', 'callers', 'limits', 'performance'] as const;
type Tab = (typeof TABS)[number];

const TAB_LABEL: Record<Tab, string> = {
  agents: 'Agents',
  distribution: 'Distribution',
  callers: 'What callers hear',
  limits: 'Limits & overflow',
  performance: 'Performance',
};

function QueueModal({ id, onClose }: { id: number; onClose: () => void }) {
  const { canEdit } = useAuth();
  const { params } = useTenantScope();
  const [tab, setTab] = useState<Tab>('agents');
  const [form, setForm] = useState<any>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // Not a column on the queue: it lives on the number, pointing back. Held
  // beside the form and applied on save, once there is something to point at.
  const [numberId, setNumberId] = useState<number | '' | null>(null);

  const { data: queue, isLoading } = useQuery({
    queryKey: ['queue', id],
    queryFn: () => api<any>(`/queues/${id}`),
    refetchInterval: 30_000,
  });
  const { data: options } = useQuery({
    queryKey: ['queue-options'],
    queryFn: () => api<Options>('/queues/options'),
    staleTime: Infinity,
  });

  const values = { ...(queue ?? {}), ...(form ?? {}) };
  const set = (p: any) => setForm((f: any) => ({ ...(f ?? {}), ...p }));
  // Once the queue has loaded, the select starts on whatever already rings it.
  const assignedNow: number | '' = queue?.numbers?.[0]?.id ?? '';
  const chosen = numberId === null ? assignedNow : numberId;

  // The number counts as a change like any other field. Without it, choosing
  // one and pressing nothing else left Save disabled over an edit that had
  // plainly been made.
  const dirty = Boolean(
    (form && Object.keys(form).length > 0) || (numberId !== null && numberId !== assignedNow),
  );

  const save = useAction({
    request: async (body: any) => {
      const out = await patch(`/queues/${id}`, onlyWhatMay('PATCH /api/queues/:id', body ?? {}));
      await applyNumberChange({ didType: 'queue', rowId: id, before: assignedNow, after: chosen });
      return out;
    },
    invalidate: [['queues'], ['queue', id], ['dids']],
    success: 'Queue updated',
    onDone: () => {
      setForm(null);
      setNumberId(null);
    },
  });

  const remove = useAction({
    request: () => del(`/queues/${id}`),
    invalidate: [['queues']],
    success: 'Queue deleted',
    onDone: onClose,
  });

  if (isLoading || !queue || !options) {
    return (
      <Modal open onClose={onClose} title="Queue" wide>
        <LoadingBlock />
      </Modal>
    );
  }

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={`${queue.number} — ${queue.name}`}
      description={queue.description || 'Call queue'}
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          {canEdit && (
            <Button needs="DELETE /api/queues/:id"
              variant={confirmDelete ? 'danger' : 'secondary'}
              disabled={remove.isPending}
              onClick={() => (confirmDelete ? remove.mutate(undefined) : setConfirmDelete(true))}
            >
              {confirmDelete ? 'Delete permanently' : 'Delete'}
            </Button>
          )}
          {canEdit && (
            <Button variant="primary" disabled={!dirty || save.isPending} onClick={() => save.mutate(form)}>
              {save.isPending ? 'Saving…' : dirty ? 'Save changes' : 'Saved'}
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error || remove.error} />

        <ScheduleLine type="queue" id={queue.id} />

        <MediaProblems problems={queue.media_problems} />
        {queue.warnings?.length > 0 && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 dark:border-amber-900 dark:bg-amber-950">
            <p className="text-xs font-medium text-amber-900 dark:text-amber-300">
              Settings worth a second look
            </p>
            <ul className="mt-1 space-y-1 text-xs text-amber-800 dark:text-amber-300">
              {queue.warnings.map((w: string) => (
                <li key={w}>• {w}</li>
              ))}
            </ul>
          </div>
        )}

        <div className="flex flex-wrap gap-1 border-b border-slate-200 dark:border-neutral-800">
          {TABS.map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => setTab(t)}
              className={
                tab === t
                  ? 'border-b-2 border-brand-600 px-3 py-2 text-sm font-medium text-brand-700 dark:border-brand-400 dark:text-brand-300'
                  : 'border-b-2 border-transparent px-3 py-2 text-sm text-slate-500 hover:text-slate-800 dark:text-neutral-400 dark:hover:text-neutral-200'
              }
            >
              {TAB_LABEL[t]}
            </button>
          ))}
        </div>

        {tab === 'agents' && <AgentsTab queue={queue} />}
        {tab === 'distribution' && <DistributionTab values={values} set={set} options={options} save={save} />}
        {tab === 'callers' && (
          <CallersTab
            values={values}
            set={set}
            options={options}
            params={params}
            numberId={numberId}
            setNumberId={setNumberId}
          />
        )}
        {tab === 'limits' && <LimitsTab values={values} set={set} options={options} queue={queue} />}
        {tab === 'performance' && <PerformanceTab id={id} />}
      </div>
    </Modal>
  );
}

/**
 * Agents, grouped by penalty tier — because that is how the queue behaves.
 * It exhausts one tier before touching the next, and a flat list hides the
 * only thing penalties do.
 */
function AgentsTab({ queue }: { queue: any }) {
  const { canEdit } = useAuth();
  const { params } = useTenantScope();
  const [adding, setAdding] = useState('');
  const [penalty, setPenalty] = useState('0');

  const { data: extensions = [] } = useQuery({
    queryKey: ['extensions', params],
    queryFn: () => api<any[]>(`/extensions${qs(params)}`),
  });

  const invalidate = [['queue', queue.id], ['queues']];

  const add = useAction({
    request: (body: any) => post(`/queues/${queue.id}/members`, body),
    invalidate,
    success: 'Agent added',
    onDone: () => setAdding(''),
  });
  const remove = useAction({
    request: (extensionId: number) => del(`/queues/${queue.id}/members/${extensionId}`),
    invalidate,
    success: 'Agent removed',
  });
  const pause = useAction({
    request: ({ extensionId, paused, reason, state }: any) =>
      put(`/queues/${queue.id}/members/${extensionId}/pause`, { paused, reason, state }),
    invalidate,
    success: (d: any, v: any) =>
      d?.switch_applied === false
        ? `Saved, but the switch did not take it yet: ${d.switch_message || 'not connected'}`
        : !v.paused
          ? 'Agent logged in'
          : v.state === 'logged_out'
            ? 'Agent logged out'
            : 'Agent on a break',
    tone: (d: any) => (d?.switch_applied === false ? 'warning' : 'good'),
  });

  const inQueue = new Set(queue.members.map((m: Member) => m.extension_id));
  const candidates = extensions.filter((e) => !inQueue.has(e.id));

  return (
    <div className="space-y-4">
      <ErrorNote error={add.error || remove.error || pause.error} />

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <StatTile label="Available now" value={String(queue.available)} tone={queue.available ? 'good' : 'critical'} sub={queue.ready ? 'Calls will be answered' : (queue.reason ?? '')} />
        <StatTile label="Paused" value={String(queue.paused)} sub="On a break or auto-paused" />
        <StatTile label="Unreachable" value={String(queue.unreachable)} tone={queue.unreachable ? 'warning' : undefined} sub="No registered device" />
      </div>

      {queue.tiers.map((tier: any) => (
        <div key={tier.penalty} className="rounded-lg border border-slate-200 dark:border-neutral-800">
          <div className="flex items-baseline justify-between border-b border-slate-200 px-3 py-2 dark:border-neutral-800">
            <p className="text-sm font-medium text-slate-800 dark:text-neutral-200">
              {tier.penalty === 0 ? 'First to be tried' : `Escalation tier ${tier.penalty}`}
            </p>
            <p className="text-xs text-slate-500 dark:text-neutral-400">
              {tier.available} of {tier.members.length} available
              {tier.penalty > 0 && ' · only tried once the tier above is busy'}
            </p>
          </div>
          <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
            {tier.members.map((m: Member) => {
              return (
                <li key={m.id} className="flex items-center gap-3 px-3 py-2">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm text-slate-800 dark:text-neutral-200">
                      <PhoneNumber value={m.number} is="extension" name={m.display_name} /> {m.display_name}
                    </p>
                    <p className="text-xs text-slate-500 dark:text-neutral-400">
                      {m.user_name ?? 'shared line'}
                      {m.device_count === 0 ? (
                        <span className="ml-1.5 text-red-600 dark:text-red-400">no registered device</span>
                      ) : null}
                      {/* paused is 0 or 1 from SQLite, and `0 && x` renders a
                          literal 0 in JSX -- hence the explicit test. */}
                      {m.paused && m.paused_reason ? (
                        <span className="ml-1.5 text-amber-600 dark:text-amber-400">{m.paused_reason}</span>
                      ) : null}
                    </p>
                  </div>
                  {m.paused ? (
                    <Badge tone="warning">paused {m.paused_at ? relative(m.paused_at) : ''}</Badge>
                  ) : null}
                  {m.paused ? (
                    <Button
                      size="sm"
                      disabled={pause.isPending}
                      onClick={() => pause.mutate({ extensionId: m.extension_id, paused: false })}
                    >
                      Log in
                    </Button>
                  ) : (
                    <>
                      <Button
                        size="sm"
                        disabled={pause.isPending}
                        onClick={() => pause.mutate({ extensionId: m.extension_id, paused: true, state: 'break', reason: 'break' })}
                      >
                        Break
                      </Button>
                      <Button
                        size="sm"
                        disabled={pause.isPending}
                        onClick={() => pause.mutate({ extensionId: m.extension_id, paused: true, state: 'logged_out', reason: 'logged-out' })}
                      >
                        Log out
                      </Button>
                    </>
                  )}
                  {canEdit && (
                    <Button size="sm" onClick={() => remove.mutate(m.extension_id)}>
                      Remove
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      ))}

      {canEdit && (
        <div className="flex flex-wrap items-end gap-2 rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
          <Field label="Add an agent" className="min-w-56 flex-1">
            <Select value={adding} onChange={(e) => setAdding(e.target.value)}>
              <option value="">Choose an extension…</option>
              {candidates.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.number} — {e.display_name}
                </option>
              ))}
            </Select>
          </Field>
          <Field
            label="Tier"
            className="w-40"
            hint="0 is tried first"
          >
            <Select value={penalty} onChange={(e) => setPenalty(e.target.value)}>
              <option value="0">First to be tried</option>
              <option value="1">Escalation tier 1</option>
              <option value="2">Escalation tier 2</option>
              <option value="3">Escalation tier 3</option>
            </Select>
          </Field>
          <Button
            variant="primary"
            disabled={!adding || add.isPending}
            onClick={() => add.mutate({ extension_id: Number(adding), penalty: Number(penalty) })}
          >
            Add
          </Button>
        </div>
      )}
    </div>
  );
}

function DistributionTab({ values, set, options, save }: any) {
  return (
    <div className="space-y-4">
      <Field
        label="Who gets rung"
        hint={options.strategies[values.strategy]}
        error={fieldErrors(save.error).strategy}
      >
        <Select value={values.strategy} onChange={(e) => set({ strategy: e.target.value })}>
          {Object.entries(options.strategies).map(([k, label]) => (
            <option key={k} value={k}>
              {k} — {label as string}
            </option>
          ))}
        </Select>
      </Field>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Ring each agent for" hint="Seconds before moving to the next">
          <Input type="number" value={values.timeout} onChange={(e) => set({ timeout: e.target.value })} />
        </Field>
        <Field label="Pause between agents" hint="Seconds of quiet before the next phone rings">
          <Input type="number" value={values.retry} onChange={(e) => set({ retry: e.target.value })} />
        </Field>
        <Field label="Wrap-up time" hint="Seconds an agent gets after a call before the next is offered">
          <Input type="number" value={values.wrapup_time} onChange={(e) => set({ wrapup_time: e.target.value })} />
        </Field>
        <Field label="Delay before ringing" hint="Seconds to let the agent settle. Usually 0.">
          <Input type="number" value={values.member_delay} onChange={(e) => set({ member_delay: e.target.value })} />
        </Field>
        <Field
          label="Stop after trying"
          hint="Agents, before giving up on lower tiers. 0 = no limit."
        >
          <Input type="number" value={values.penalty_limit} onChange={(e) => set({ penalty_limit: e.target.value })} />
        </Field>
        <Field label="Priority against other queues" hint="Higher wins an agent both queues want">
          <Input type="number" value={values.weight} onChange={(e) => set({ weight: e.target.value })} />
        </Field>
      </div>

      <div className="space-y-3 rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
        <Toggle
          checked={Boolean(values.autofill)}
          onChange={(v) => set({ autofill: v })}
          label="Hand waiting callers to free agents in parallel"
        />
        <p className="text-xs text-slate-500 dark:text-neutral-400">
          Off, the queue delivers one caller at a time even with several agents free — the switch's historical
          default, and it surprises people.
        </p>
        <Toggle
          checked={Boolean(values.ring_in_use)}
          onChange={(v) => set({ ring_in_use: v })}
          label="Offer calls to agents already on a call"
        />
        <Toggle needs="PATCH /api/queues/:id#record_calls"
          checked={Boolean(values.record_calls)}
          onChange={(v) => set({ record_calls: v })}
          label="Record every call answered through this queue"
        />
        <p className="text-xs text-slate-500 dark:text-neutral-400">
          Queue calls never pass through the agent's own extension, so the per-extension recording policy
          cannot see them. This is the only place a queue call gets recorded automatically.
        </p>
        <p className="text-xs text-slate-500 dark:text-neutral-400">
          Leave it off and agents can still record an individual call as it happens, with the feature code
          on their handset — that is set for the whole account, under Recordings. On a queue that records
          everything the key is withheld, because it toggles and would let an agent switch off a recording
          the account asked for.
        </p>
      </div>
    </div>
  );
}

function CallersTab({ values, set, options, params, numberId, setNumberId }: any) {
  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        {/* How a caller from outside reaches this queue at all. On the callers
            tab because that is the question it answers, and here rather than
            on the Phone numbers page because this is where somebody can see
            what the queue does. Saved with the rest of the tab. */}
        <PhoneNumberField
          didType="queue"
          params={params}
          current={values.numbers ?? []}
          value={numberId}
          onChange={setNumberId}
        />
        <Field label="Hold music" hint="Upload your own under Settings, Calls, Hold music and prompts">
          <MediaPicker kind="moh" params={params} value={values.music_class} onChange={(v) => set({ music_class: v })} />
        </Field>
        <Field label="Played on joining" hint="Played to the caller once, before they wait">
          <MediaPicker kind="prompt" params={params} value={values.join_announce} onChange={(v) => set({ join_announce: v })} />
        </Field>
        <Field label="Announce their place in line">
          <Select value={values.announce_position} onChange={(e) => set({ announce_position: e.target.value })}>
            {Object.entries(options.announce_position).map(([k, label]) => (
              <option key={k} value={k}>
                {label as string}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Stop announcing past position" hint="0 = always announce">
          <Input
            type="number"
            value={values.announce_position_limit}
            onChange={(e) => set({ announce_position_limit: e.target.value })}
          />
        </Field>
        <Field label="Announce expected wait">
          <Select value={values.announce_hold_time} onChange={(e) => set({ announce_hold_time: e.target.value })}>
            {Object.entries(options.announce_hold_time).map(([k, label]) => (
              <option key={k} value={k}>
                {label as string}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Repeat announcements every" hint="Seconds. 0 = only on joining.">
          <Input
            type="number"
            value={values.announce_frequency}
            onChange={(e) => set({ announce_frequency: e.target.value })}
          />
        </Field>
        <Field label="Never repeat more often than" hint="Seconds">
          <Input
            type="number"
            value={values.min_announce_frequency}
            onChange={(e) => set({ min_announce_frequency: e.target.value })}
          />
        </Field>
        <Field label="Round spoken times to" hint="Seconds, so callers hear 'about two minutes'">
          <Input
            type="number"
            value={values.announce_round_seconds}
            onChange={(e) => set({ announce_round_seconds: e.target.value })}
          />
        </Field>
        <Field label="Periodic announcement" hint="'Your call is important to us', on a loop">
          <MediaPicker kind="prompt" params={params} value={values.periodic_announce} onChange={(v) => set({ periodic_announce: v })} />
        </Field>
        <Field label="Play it every" hint="Seconds. 0 = never.">
          <Input
            type="number"
            value={values.periodic_announce_frequency}
            onChange={(e) => set({ periodic_announce_frequency: e.target.value })}
          />
        </Field>
        <Field
          label="Announced to the agent"
          className="sm:col-span-2"
          hint="Played to whoever answers, before they speak — so they know which queue it came from"
        >
          <MediaPicker kind="prompt" params={params} value={values.agent_announce} onChange={(v) => set({ agent_announce: v })} />
        </Field>
      </div>
      <Toggle
        checked={Boolean(values.report_hold_time)}
        onChange={(v) => set({ report_hold_time: v })}
        label="Tell the agent how long the caller has been holding"
      />
    </div>
  );
}

function LimitsTab({ values, set, options, queue }: any) {
  const { params } = useTenantScope();
  const { data: destinations = [] } = useQuery({
    queryKey: ['queue-destinations', params, values.overflow_type],
    queryFn: async () => {
      const type = values.overflow_type;
      if (type === 'hangup') return [];
      if (type === 'voicemail') {
        const boxes = await api<any[]>(`/voicemail/boxes${qs(params)}`);
        return boxes.map((b) => ({ id: b.id, label: `${b.mailbox} — ${b.user_name ?? b.name ?? 'shared'}` }));
      }
      const path = type === 'extension' ? '/users' : type === 'ring_group' ? '/routing/ring-groups' : '/queues';
      const rows = await api<any[]>(`${path}${qs(params)}`);
      return rows
        .filter((r) => r.id !== queue.id)
        .map((r) => ({ id: r.id, label: `${r.number} — ${r.display_name ?? r.name}` }));
    },
    enabled: values.overflow_type !== 'hangup',
  });

  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Give up after" hint="Seconds a caller may wait. 0 = wait indefinitely.">
          <Input type="number" value={values.max_wait} onChange={(e) => set({ max_wait: e.target.value })} />
        </Field>
        <Field label="Most callers waiting at once" hint="0 = unlimited">
          <Input type="number" value={values.max_callers} onChange={(e) => set({ max_callers: e.target.value })} />
        </Field>
        <Field
          label="Answer target"
          hint="Seconds. The line the service level is measured against."
        >
          <Input type="number" value={values.service_level} onChange={(e) => set({ service_level: e.target.value })} />
        </Field>
        <Field label="Arriving when nobody can answer">
          <Select value={values.join_empty} onChange={(e) => set({ join_empty: e.target.value })}>
            {Object.entries(options.join_empty).map(([k, label]) => (
              <option key={k} value={k}>
                {label as string}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Already waiting when the last agent goes">
          <Select value={values.leave_when_empty} onChange={(e) => set({ leave_when_empty: e.target.value })}>
            {Object.entries(options.leave_when_empty).map(([k, label]) => (
              <option key={k} value={k}>
                {label as string}
              </option>
            ))}
          </Select>
        </Field>
      </div>

      <div className="space-y-3 rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
        <p className="text-sm font-medium text-slate-800 dark:text-neutral-200">
          Where a caller goes when the queue gives up
        </p>
        <p className="text-xs text-slate-500 dark:text-neutral-400">
          Timed out, queue full, or nobody able to take it. With nowhere to send them they are simply hung
          up on, which is the worst answer available. Currently: {queue.overflow_label}.
        </p>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Send them to">
            <Select value={values.overflow_type} onChange={(e) => set({ overflow_type: e.target.value, overflow_id: null })}>
              {options.overflow_types.map((t: string) => (
                <option key={t} value={t}>
                  {t.replace('_', ' ')}
                </option>
              ))}
            </Select>
          </Field>
          {values.overflow_type !== 'hangup' && (
            <Field label="Which one">
              <Select
                value={values.overflow_id ?? ''}
                onChange={(e) => set({ overflow_id: e.target.value ? Number(e.target.value) : null })}
              >
                <option value="">Choose…</option>
                {destinations.map((d: any) => (
                  <option key={d.id} value={d.id}>
                    {d.label}
                  </option>
                ))}
              </Select>
            </Field>
          )}
        </div>
      </div>

      <div className="space-y-3 rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
        <p className="text-sm font-medium text-slate-800 dark:text-neutral-200">Agents who miss calls</p>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Pause them automatically">
            <Select value={values.autopause} onChange={(e) => set({ autopause: e.target.value })}>
              {Object.entries(options.autopause).map(([k, label]) => (
                <option key={k} value={k}>
                  {label as string}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="After this long" hint="Seconds of not answering. 0 = immediately.">
            <Input
              type="number"
              value={values.autopause_delay}
              onChange={(e) => set({ autopause_delay: e.target.value })}
            />
          </Field>
        </div>
        <p className="text-xs text-slate-500 dark:text-neutral-400">
          Stops the queue offering calls to a phone nobody is sitting at. The agent stays paused until
          somebody puts them back on.
        </p>
      </div>

      <Field label="Queue status">
        <Select value={values.status} onChange={(e) => set({ status: e.target.value })}>
          <option value="active">Active</option>
          <option value="disabled">Disabled — callers go straight to the overflow</option>
        </Select>
      </Field>
    </div>
  );
}

function PerformanceTab({ id }: { id: number }) {
  const toast = useToast();
  const [days, setDays] = useState('7');
  const [what, setWhat] = useState('days');
  const { data: stats, isLoading } = useQuery({
    queryKey: ['queue-stats', id, days],
    queryFn: () => api<any>(`/queues/${id}/stats${qs({ days })}`),
  });

  if (isLoading || !stats) return <LoadingBlock />;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <Field label="Over the last" className="w-40">
          <Select value={days} onChange={(e) => setDays(e.target.value)}>
            <option value="1">Day</option>
            <option value="7">7 days</option>
            <option value="30">30 days</option>
            <option value="90">90 days</option>
          </Select>
        </Field>
        {/* The same period, and no more than this person may see here. */}
        <div className="flex items-end gap-2">
          <Field label="As a spreadsheet" className="w-52">
            <Select value={what} onChange={(e) => setWhat(e.target.value)}>
              <option value="days">A row for each day</option>
              <option value="agents">A row for each agent</option>
              <option value="hours">A row for each hour</option>
              <option value="calls">Every call</option>
            </Select>
          </Field>
          <Button needs="GET /api/queues/:id/export.csv"
            onClick={() =>
              download(`/queues/${id}/export.csv${qs({ days, what })}`, 'queue.csv').catch((err) =>
                toast(err?.message ?? 'Could not download the figures', 'critical'),
              )
            }
          >
            Export CSV
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <StatTile
          label="Service level"
          value={stats.service_level_pct === null ? '—' : `${stats.service_level_pct}%`}
          tone={stats.service_level_pct >= 80 ? 'good' : stats.service_level_pct >= 60 ? 'warning' : 'critical'}
          sub={`Answered within ${stats.service_level}s, counting the ones who gave up`}
        />
        <StatTile
          label="Offered"
          value={fmtNumber(stats.offered)}
          sub={`${fmtNumber(stats.answered)} answered · ${fmtNumber(stats.abandoned)} gave up`}
        />
        <StatTile
          label="Abandon rate"
          value={stats.abandon_rate_pct === null ? '—' : `${stats.abandon_rate_pct}%`}
          tone={stats.abandon_rate_pct > 10 ? 'warning' : undefined}
          sub="Callers who hung up while waiting"
        />
        <StatTile
          label="Average wait"
          value={duration(stats.avg_wait)}
          sub={`Longest ${duration(stats.longest_wait)}`}
        />
      </div>

      {stats.hourly?.length > 0 && (
        <Card>
          <CardHeader title="By hour of day" subtitle="Where the queue actually gets busy" />
          <BarChart
            data={stats.hourly.map((h: any) => ({ ...h, label: `${String(h.hour).padStart(2, '0')}:00` }))}
            x="label"
            series={[
              { key: 'offered', label: 'Offered' },
              { key: 'abandoned', label: 'Gave up' },
            ]}
          />
        </Card>
      )}

      <Card>
        <CardHeader title="Agents" subtitle="Who is carrying this queue" />
        <DataTable
          rows={stats.agents}
          rowKey={(a: any, i) => `${a.extension_id}-${i}`}
          dense
          paginate="queue-agents"
          empty="Nothing answered in this period"
          columns={[
            {
              key: 'who',
              header: 'Agent',
              render: (a: any) => (
                <span>
                  <span className="tnum">{a.agent_number}</span> {a.display_name ?? ''}
                </span>
              ),
            },
            { key: 'n', header: 'Answered', align: 'right', render: (a: any) => <span className="tnum">{fmtNumber(a.answered)}</span> },
            { key: 'talk', header: 'Avg talk', align: 'right', render: (a: any) => <span className="tnum">{duration(a.avg_talk)}</span> },
            { key: 'total', header: 'Total talk', align: 'right', render: (a: any) => <span className="tnum">{duration(a.talk_seconds)}</span> },
          ]}
        />
      </Card>
    </div>
  );
}

function NewQueueModal({ onClose, onCreated }: { onClose: () => void; onCreated: (id: number) => void }) {
  const { params } = useTenantScope();
  const [form, setForm] = useState({ name: '', number: '', description: '', strategy: 'leastrecent' });
  const set = (p: any) => setForm((f) => ({ ...f, ...p }));
  // Not part of the queue row: it lives on the number, pointing back, so it is
  // applied once the queue exists and has an id to point at.
  const [numberId, setNumberId] = useState<number | ''>('');
  const [numberError, setNumberError] = useState<unknown>(null);
  const qc = useQueryClient();

  const { data: options } = useQuery({
    queryKey: ['queue-options'],
    queryFn: () => api<Options>('/queues/options'),
    staleTime: Infinity,
  });

  const save = useAction({
    request: (body: any) => post(`/queues${qs(params)}`, onlyWhatMay('POST /api/queues', body)),
    invalidate: [['queues'], ['dids']],
    success: 'Queue created',
    // Not closing here: the number is pointed at the queue after the queue
    // exists, and closing on the save would take the dialog away before that.
  });

  const submit = async () => {
    let created;
    try {
      created = await save.mutateAsync(form);
    } catch {
      return; // the mutation has already said so
    }
    const id = created?.data?.id ?? created?.id;
    try {
      if (id) await applyNumberChange({ didType: 'queue', rowId: id, before: '', after: numberId });
    } catch (err) {
      setNumberError(err);
      return;
    }
    // See the note in Routing.tsx: the mutation's own invalidation runs before
    // the number is pointed, so the list would show the new queue with none.
    qc.invalidateQueries({ queryKey: ['queues'] });
    qc.invalidateQueries({ queryKey: ['dids'] });
    onClose();
    if (id) onCreated(id);
  };

  return (
    <Modal
      open
      onClose={onClose}
      title="New queue"
      description="The rest of the settings — announcements, limits, overflow — come next"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending} onClick={submit}>
            {save.isPending ? 'Creating…' : 'Create'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <ErrorNote error={numberError} />
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name" error={fieldErrors(save.error).name}>
            <Input value={form.name} onChange={(e) => set({ name: e.target.value })} placeholder="Support" />
          </Field>
          <Field label="Number" hint="What callers and the IVR dial" error={fieldErrors(save.error).number}>
            <Input value={form.number} onChange={(e) => set({ number: e.target.value })} placeholder="700" />
          </Field>
          <PhoneNumberField
            didType="queue"
            params={params}
            value={numberId}
            onChange={setNumberId}
          />
        </div>
        <Field label="Description">
          <Input value={form.description} onChange={(e) => set({ description: e.target.value })} />
        </Field>
        {options && (
          <Field label="Who gets rung" hint={options.strategies[form.strategy]}>
            <Select value={form.strategy} onChange={(e) => set({ strategy: e.target.value })}>
              {Object.entries(options.strategies).map(([k, label]) => (
                <option key={k} value={k}>
                  {k} — {label as string}
                </option>
              ))}
            </Select>
          </Field>
        )}
      </div>
    </Modal>
  );
}
