import { useState } from 'react';
import { ScheduleLine } from './OpeningHours';
import { useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { may, onlyWhatMay } from '../lib/may';
import { useTenant, useTenantParam } from '../lib/tenant';
import { phone as formatPhone } from '../lib/format';
import { PhoneNumberField, applyNumberChange } from '../components/AssignNumber';
import {
  RingGroupAgents, RingGroupGreetings, RingGroupMailboxSettings, RingGroupReports, RingGroupVoicemails,
} from '../components/ring-group-panels';
import { GreetingState, IvrGreeting, IvrMailboxSettings, IvrReports, KEYPAD, Keypad } from '../components/ivr-panels';
import { PagingResults } from '../components/paging-panels';
import {
  AgentPanel, CallSettingsPanel, ExtraToolsPanel, InsightsPanel, TestPanel, TranscriptionPanel,
  VoicePanel, useAiCatalog, type Applied,
} from '../components/ai-receptionist-panels';
import { TemplateDialog, type TemplateChoice } from '../components/ai-template-dialog';
import { QueuesPanel } from './Queues';
import { del, patch, post, useAction } from '../lib/hooks';
import {
  Badge, Button, Card, CardHeader, DataTable, ErrorNote, Field, Input, LoadingBlock, Modal,
  PageHeader, Select, Toggle, cx,
} from '../components/ui';

/**
 * Call queues are a tab here, after AI receptionists, and the one tab that
 * is not this page's generic table.
 *
 * A queue is a routing object like the rest -- something a number or a menu
 * sends callers to -- so it belongs with them rather than on a page of its
 * own in the sidebar. But it has more to it than the others: live staffing,
 * agents pausing through a shift, a five-part editor. So the tab mounts the
 * queue panel (pages/Queues.tsx) inside this page's card, and the generic
 * list and form are not used for it. Queues live under their own API,
 * /queues, not /routing/queues -- an earlier tab here asked the wrong one and
 * showed every account as having no queues, which is why the generic path is
 * kept well away from this tab.
 */
type Tab =
  | 'ring-groups'
  | 'pickup-groups'
  | 'park-groups'
  | 'paging-groups'
  | 'ivrs'
  | 'ai-receptionists'
  | 'queues';

/** Tabs whose resource has no dial number of its own. */
const NUMBERLESS: Tab[] = ['pickup-groups', 'park-groups'];

// `one` is spelled out rather than derived by trimming the plural and
// lowercasing it, which produced "New ivr menu" and "New ai receptionist" --
// an acronym is not a word, and the button naming the thing you are about to
// create is a poor place to discover that.
const TABS: { id: Tab; label: string; one: string; blurb: string }[] = [
  { id: 'ring-groups', label: 'Ring groups', one: 'ring group', blurb: 'Ring several phones at once for a department' },
  {
    id: 'pickup-groups',
    label: 'Pickup groups',
    one: 'pickup group',
    blurb: 'Answer a colleague’s ringing phone with *8 — or **their extension for one in particular',
  },
  {
    id: 'park-groups',
    label: 'Park groups',
    one: 'park group',
    blurb: 'Put a call down on one phone and collect it from another',
  },
  {
    id: 'paging-groups',
    label: 'Paging groups',
    one: 'paging group',
    blurb: 'Announce to a set of desk phones, which answer themselves',
  },
  { id: 'ivrs', label: 'IVR menus', one: 'IVR menu', blurb: '"Press 1 for sales" auto-attendant menus' },
  {
    id: 'ai-receptionists',
    label: 'AI receptionists',
    one: 'AI receptionist',
    blurb: 'A caller says what they want instead of pressing their way through a menu',
  },
  {
    id: 'queues',
    label: 'Call queues',
    one: 'queue',
    blurb: 'Hold callers in line with music and hand each to whichever agent is free',
  },
];

const isTab = (v: string | null): v is Tab => TABS.some((t) => t.id === v);

export function Routing() {
  const { canEdit } = useAuth();
  const { current, switchable } = useTenant();
  const params = useTenantParam();
  // The tab is in the URL, so a link can open one -- /routing?tab=queues is
  // where the old Call queues page sends anybody who bookmarked it.
  const [search, setSearch] = useSearchParams();
  const tab: Tab = isTab(search.get('tab')) ? (search.get('tab') as Tab) : 'ring-groups';
  const setTab = (id: Tab) =>
    setSearch(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (id === 'ring-groups') next.delete('tab');
        else next.set('tab', id);
        return next;
      },
      { replace: true },
    );
  const [editing, setEditing] = useState<any | null>(null);
  const [creating, setCreating] = useState(false);
  // A new AI receptionist starts the way a Telnyx assistant does: how it is
  // written, then a template. The dialog comes first; the form opens filled
  // from what was chosen.
  const [choosingTemplate, setChoosingTemplate] = useState(false);
  const [aiStart, setAiStart] = useState<{ form: any; applied: Applied } | null>(null);

  /*
   * 'envelope' is part of the key, and leaving it out took every one of these
   * forms down.
   *
   * A React Query key is a promise about the *shape* of what is cached under
   * it, and two queries that share a key share one cached value -- whichever
   * fetched first. This one keeps the envelope; useTargets below asks for the
   * same three endpoints unwrapped, under the bare keys ['ring-groups', params],
   * ['ivrs', params] and ['ai-receptionists', params]. Identical keys, two
   * shapes.
   *
   * The page opens on the ring-groups tab, so this query always won that race
   * and every one of those keys held `{ data, did_type }` where a consumer
   * expected an array. The destination picker then did groups.map(...) on an
   * object and threw, which in React takes the whole tree down: opening Edit
   * on a ring group, a park group, a paging group, a menu or a receptionist
   * showed a blank dialog. Nothing was logged server-side, because nothing
   * was wrong server-side.
   *
   * Naming the shape in the key is what keeps it fixed. Nothing stops somebody
   * adding another consumer of ['ivrs', params] tomorrow -- but they will get
   * the unwrapped array everyone else gets, because the enveloped copy is not
   * living under that name any more.
   */
  // Invalidation stays on the bare key, which prefix-matches both this
  // resource's enveloped copy and the unwrapped one useTargets holds -- so a
  // group that is created, renamed or deleted refreshes the list *and* the
  // picker that offers it as a destination. Invalidating the longer key would
  // leave a deleted ring group on offer in every menu on the account.
  const key = [tab, params];
  const isQueues = tab === 'queues';
  const { data: listed, isLoading } = useQuery({
    queryKey: [...key, 'envelope'],
    // Not for queues: they are not a /routing resource, and asking would be
    // the "Unknown routing resource" the old tab rendered as an empty list.
    enabled: !isQueues,
    // The envelope: `did_type` travels beside `data` and says what an inbound
    // number calls this kind. Read from the server rather than kept as a
    // second copy here -- two lists of which tabs can own a number is two
    // places to forget one.
    queryFn: () =>
      api<{ data: any[]; did_type: string | null }>(`/routing/${tab}${qs(params)}`, { envelope: true }),
  });
  const rows = listed?.data ?? [];
  const didType = listed?.did_type ?? null;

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
      {
        key: 'ring',
        header: 'Rings for',
        align: 'right' as const,
        // "20s" beside a group that never gives up is the column stating the
        // opposite of what the group does.
        render: (r: any) =>
          r.ring_timeout_enabled === 0 || r.ring_timeout_enabled === false
            ? <span className="text-xs">until answered</span>
            : `${r.ring_time}s`,
      },
      {
        key: 'waiting',
        header: 'Holds',
        align: 'right' as const,
        render: (r: any) =>
          Number(r.max_waiting) > 0
            ? <span className="tnum text-xs">{r.max_waiting} waiting</span>
            : <span className="text-xs text-slate-400">—</span>,
      },
      {
        key: 'wrap',
        header: 'Wrap-up',
        align: 'right' as const,
        render: (r: any) =>
          Number(r.wrap_up_seconds) > 0
            ? <span className="tnum text-xs">{r.wrap_up_seconds}s</span>
            : <span className="text-xs text-slate-400">—</span>,
      },
    ],
    'pickup-groups': [
      { key: 'name', header: 'Group', render: (r: any) => r.name },
      {
        key: 'members',
        header: 'Members',
        render: (r: any) => <span className="text-xs">{r.members.join(', ') || 'none'}</span>,
      },
      {
        key: 'how',
        header: 'Answered with',
        // Said on the row because it is the thing people forget. A group
        // exists and nobody knows the code, so it never gets used.
        render: () => <code className="text-xs">*8</code>,
      },
    ],
    'park-groups': [
      { key: 'name', header: 'Lot', render: (r: any) => r.name },
      {
        key: 'park',
        header: 'Park on',
        render: (r: any) => <span className="tnum font-medium">{r.park_ext}</span>,
      },
      {
        key: 'slots',
        header: 'Collected from',
        render: (r: any) => (
          <span className="tnum text-xs">
            {r.start_slot}–{r.start_slot + r.slots - 1}
          </span>
        ),
      },
      {
        key: 'timeout',
        header: 'Comes back after',
        align: 'right' as const,
        render: (r: any) => `${r.timeout}s`,
      },
      {
        key: 'back',
        header: 'Back to',
        render: (r: any) =>
          r.return_type === 'origin' ? (
            <div>
              <p className="text-xs text-slate-600 dark:text-neutral-300">whoever parked it</p>
              {/* The half nobody thinks about until a caller is lost: what
                  happens when that phone rings out. */}
              <p className="text-xs text-slate-400">
                then {r.no_answer_type === 'operator' ? 'the operator' : r.no_answer_type || 'the operator'}
              </p>
            </div>
          ) : (
            <Badge tone="info">{r.return_type}</Badge>
          ),
      },
    ],
    'paging-groups': [
      { key: 'num', header: 'Dial', render: (r: any) => <span className="tnum font-medium">{r.number}</span> },
      { key: 'name', header: 'Group', render: (r: any) => r.name },
      {
        key: 'members',
        header: 'Phones',
        render: (r: any) => <span className="text-xs">{r.members.join(', ') || 'none'}</span>,
      },
    ],
    ivrs: [
      { key: 'num', header: 'Dial', render: (r: any) => <span className="tnum font-medium">{r.number}</span> },
      { key: 'name', header: 'Menu', render: (r: any) => r.name },
      // Which greeting a caller would hear now, not the path the row holds.
      { key: 'greeting', header: 'Greeting', render: (r: any) => <GreetingState state={r.greeting_state} file={r.greeting} /> },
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
          r.agent_sync === 'failed' ? (
            <span title={r.agent_sync_error}>
              <Badge tone="critical">push failed</Badge>
            </span>
          ) : r.assistant_id ? (
            <span title={r.agent_sip_uri ? `the switch dials ${r.agent_sip_uri}` : undefined}>
              <Badge tone="neutral">yours</Badge>
            </span>
          ) : r.agent_sync === 'synced' ? (
            <span title={r.agent_sip_uri ? `the switch dials ${r.agent_sip_uri}` : undefined}>
              <Badge tone="good">synced</Badge>
            </span>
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
  }[tab as Exclude<Tab, 'queues'>] ?? [];

  /**
   * The outside numbers that ring this row, and a way to give it one.
   *
   * Assigning a number used to live only on the Phone numbers page, so
   * building a menu meant going there afterwards, finding the number, and
   * remembering which menu you had just made. Worse, nothing here ever said
   * whether a menu had a number at all -- a ring group nobody outside can
   * reach looked identical to one answering the main line.
   *
   * The write is a PATCH on the *number*, not on the row, because that is
   * where the destination lives and it is the path that checks the target
   * still exists and audits who pointed what where. This is a second door to
   * it, not a second implementation.
   */
  const numbersColumn = {
    key: 'numbers',
    header: 'Phone number',
    render: (r: any) => (
      <div className="flex flex-wrap items-center gap-1">
        {(r.numbers ?? []).map((n: any) => (
          <Badge key={n.id} tone="good">
            {formatPhone(n.e164)}
          </Badge>
        ))}
        {!(r.numbers ?? []).length && (
          <span className="text-xs text-slate-400 dark:text-neutral-500">none</span>
        )}
      </div>
    ),
  };

  const allColumns = [
    ...columns,
    ...(didType ? [numbersColumn] : []),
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
            <Button needs="DELETE /api/routing/:resource/:id" size="sm" variant="ghost" onClick={() => confirm(`Delete ${r.name}?`) && remove.mutate(r)}>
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
            <Button
              variant="primary"
              onClick={() => (tab === 'ai-receptionists' && may(AGENT) ? setChoosingTemplate(true) : setCreating(true))}
            >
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
                ? 'bg-brand-600 text-white'
                : 'text-slate-600 hover:bg-slate-100 dark:text-neutral-400 dark:hover:bg-neutral-800',
            )}
          >
            {t.label}
          </button>
        ))}
      </div>

      <Card>
        <CardHeader title={TABS.find((t) => t.id === tab)!.label} subtitle={TABS.find((t) => t.id === tab)!.blurb} />
        {isQueues ? (
          <QueuesPanel creating={creating} onCreatingChange={setCreating} />
        ) : isLoading ? (
          <LoadingBlock />
        ) : (
          <DataTable columns={allColumns} rows={rows} rowKey={(r: any) => r.id} empty="Nothing configured yet" paginate="routing" />
        )}
      </Card>

      {!isQueues && (creating || editing) && (
        <RoutingForm
          tab={tab}
          didType={didType}
          row={editing}
          extensions={extensions}
          params={params}
          invalidate={key}
          initial={!editing && tab === 'ai-receptionists' ? aiStart?.form : undefined}
          initialApplied={!editing && tab === 'ai-receptionists' ? aiStart?.applied : undefined}
          onClose={() => {
            setCreating(false);
            setEditing(null);
            setAiStart(null);
          }}
        />
      )}

      <TemplateDialog
        open={choosingTemplate}
        onClose={() => setChoosingTemplate(false)}
        onChosen={(choice: TemplateChoice) => {
          const fields = { ...choice.form, agent_settings: { ...(choice.form.agent_settings ?? {}), mode: choice.mode } };
          setAiStart({
            form: { ...fields, ...(/^blank/i.test(choice.source.name) ? {} : { name: choice.source.name }) },
            applied: { name: choice.source.name, skipped: choice.skipped, variables: choice.variables, setup: choice.setup },
          });
          setChoosingTemplate(false);
          setCreating(true);
        }}
      />
    </>
  );
}

function RoutingForm({
  tab, didType, row, extensions, params, invalidate, onClose, initial, initialApplied,
}: {
  tab: Tab;
  didType: string | null;
  row: any | null;
  extensions: any[];
  params: any;
  invalidate: any[];
  onClose: () => void;
  /** Fields to start a new row from -- a receptionist's chosen template. */
  initial?: any;
  initialApplied?: Applied | null;
}) {
  const defaults =
    tab === 'ring-groups'
      ? {
          name: '', number: '', strategy: 'ringall', ring_time: 20, members: [],
          // The defaults are today's behaviour, deliberately: a new group
          // should not start holding callers or resting members because the
          // settings now exist.
          ring_timeout_enabled: true, max_waiting: 0, wrap_up_seconds: 0,
          options: [], menu_timeout: 5, fallback_type: 'voicemail', fallback_id: null,
        }
      : tab === 'pickup-groups'
        ? { name: '', members: [] }
        : tab === 'park-groups'
          ? {
              name: '',
              // 70 to park and 71-80 to collect is the arrangement almost
              // every phone system ships with, so a lot made without thinking
              // about it behaves the way somebody expects.
              park_ext: '70',
              start_slot: 71,
              slots: 10,
              timeout: 120,
              return_type: 'origin',
              return_id: null,
              // Never silence: Asterisk drops a caller whose parker does not
              // answer the way back, so this always has a destination.
              no_answer_type: 'operator',
              no_answer_id: null,
              music_class: 'default',
            }
          : tab === 'paging-groups'
            ? { name: '', number: '', members: [], duplex: false, skip_busy: true, announce: true }
            : tab === 'ivrs'
          ? {
              name: '', number: '', greeting: 'custom/welcome', timeout: 8, invalid_retries: 3,
              options: [], timeout_dest: null, invalid_dest: null, direct_dial: true, digit_timeout: 2, repeat_digit: '',
            }
          : {
              name: '', number: '', greeting: '', instructions: '', voice: '', language: 'en',
              assistant_id: '', max_seconds: 300, options: [],
              fallback_dest: null, unresolved_dest: null, status: 'active',
            };

  const [form, setForm] = useState<any>(row ?? { ...defaults, ...(initial ?? {}) });
  const [applied, setApplied] = useState<Applied | null>(initialApplied ?? null);
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));

  /**
   * The sections of a ring group's dialog.
   *
   * A group used to be one form, and everything it owns was somewhere else:
   * its messages on the Voicemail page under whichever member's mailbox they
   * had landed in, its greeting nowhere, its history nowhere at all. Each of
   * those is a tab here now. Only the first three are about the row itself;
   * the rest are about things the group owns and need it to exist first,
   * which NeedsSaving says in one place.
   */
  const [section, setSection] = useState<Section>('settings');
  const show = (s: Section) => tab !== 'ring-groups' || section === s;

  /**
   * The outside number, held beside the form rather than in it.
   *
   * It is not a column on this row -- it lives on the number, pointing back --
   * so putting it in `form` would send a field the routing endpoint does not
   * know and rely on it being ignored. Applied after the save instead, when a
   * newly created row finally has an id to point at.
   */
  const numbersHere: { id: number; e164: string }[] = row?.numbers ?? [];
  const [numberId, setNumberId] = useState<number | ''>(numbersHere[0]?.id ?? '');
  const [numberError, setNumberError] = useState<unknown>(null);
  const qc = useQueryClient();
  // Where a park group's timed-out call can come back to. Loaded here rather
  // than inside the branch, because a hook cannot be called conditionally.
  const targets = useTargets(params, extensions);

  const save = useAction({
    request: (body: any) =>
      row
        ? patch(`/routing/${tab}/${row.id}`, onlyWhatMay('PATCH /api/routing/:resource/:id', body))
        : post(`/routing/${tab}${qs(params)}`, onlyWhatMay('POST /api/routing/:resource', body)),
    invalidate: [invalidate, ['dashboard'], ['dids']],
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
    // Deliberately not closing here. The number is pointed at the row after
    // the row exists, and closing on the save would take the dialog away
    // before that had happened -- or, if it failed, before it could be said.
  });

  /**
   * Save the row, then point the number at it.
   *
   * In that order because a row being created has no id until it is saved, and
   * the number's destination_id is that id. A failure in either half leaves the
   * dialog open with the message on it: the mutation toasts its own, and the
   * second half is caught here so a number that could not be pointed does not
   * look like a save that worked.
   */
  const submit = async () => {
    let saved;
    try {
      saved = await save.mutateAsync(form);
    } catch {
      return; // already reported by the mutation
    }
    const id = saved?.data?.id ?? saved?.id ?? row?.id;
    try {
      if (id) {
        await applyNumberChange({
          didType, rowId: id, before: numbersHere[0]?.id ?? '', after: numberId,
        });
      }
    } catch (err) {
      setNumberError(err);
      return;
    }
    // After the number is pointed, not before. The mutation invalidates on its
    // own success, which is one request too early: the list refetched while the
    // number was still unrouted and the new row read "none" until somebody
    // navigated away and back.
    qc.invalidateQueries({ queryKey: invalidate });
    qc.invalidateQueries({ queryKey: ['dids'] });
    onClose();
  };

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
      // A ring group's dialog holds tables -- its people, its messages, its
      // report -- and a two-column form's width clips all three.
      size={tab === 'ring-groups' || tab === 'ivrs' || tab === 'ai-receptionists' ? 'wider' : undefined}
      title={row ? `Edit ${row.name}` : `New ${TABS.find((t) => t.id === tab)!.one}`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending} onClick={submit}>
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <ErrorNote error={numberError} />
        {tab === 'ivrs' && row?.id && <ScheduleLine type="ivr" id={row.id} />}

        {tab === 'ring-groups' && (
          <div className="-mx-1 flex flex-wrap gap-1 border-b border-slate-200 pb-3 dark:border-neutral-800" role="tablist">
            {SECTIONS.filter((s) => s.id !== 'voicemails' || may('GET /api/voicemail')).map((s) => (
              <button
                key={s.id}
                type="button"
                role="tab"
                aria-selected={section === s.id}
                onClick={() => setSection(s.id)}
                className={cx(
                  'rounded-md px-3 py-1.5 text-sm transition',
                  section === s.id
                    ? 'bg-brand-600 text-white'
                    : 'text-slate-600 hover:bg-slate-100 dark:text-neutral-300 dark:hover:bg-neutral-800',
                )}
              >
                {s.label}
              </button>
            ))}
          </div>
        )}

        {show('settings') && (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name">
            <Input value={form.name} onChange={(e) => set({ name: e.target.value })} placeholder="Sales Team" />
          </Field>
          {/* A pickup group is not somewhere you dial, and a park group's
              numbers are a block rather than one number -- both asked for
              below, in the shape they actually take. */}
          {!NUMBERLESS.includes(tab) && (
            <Field
              label="Dial number"
              hint={
                tab === 'ring-groups'
                  ? 'Internal number staff and IVRs use to reach it. Its mailbox has the same number.'
                  : 'Internal number staff and IVRs use to reach it'
              }
            >
              <Input value={form.number} onChange={(e) => set({ number: e.target.value })} placeholder="600" />
            </Field>
          )}
          {/* Beside the internal number, because they are the same question
              asked from the two sides: what staff dial, and what the outside
              world dials. */}
          <PhoneNumberField
            didType={didType}
            params={params}
            current={numbersHere}
            value={numberId}
            onChange={setNumberId}
          />
        </div>
        )}

        {tab === 'ring-groups' && section === 'settings' && (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Ring strategy">
              <Select value={form.strategy} onChange={(e) => set({ strategy: e.target.value })}>
                <option value="ringall">Ring all at once</option>
                <option value="hunt">Hunt (one after another)</option>
                <option value="memoryhunt">Memory hunt (adds each phone)</option>
              </Select>
            </Field>
            <Field
              label="Ring time (seconds)"
              hint={
                form.ring_timeout_enabled === false
                  ? 'Not used while the group rings until answered'
                  : 'How long a caller spends here before the fallback below'
              }
            >
              <Input
                type="number"
                value={form.ring_time}
                disabled={form.ring_timeout_enabled === false}
                onChange={(e) => set({ ring_time: Number(e.target.value) })}
              />
            </Field>
          </div>
        )}

        {tab === 'ring-groups' && section === 'settings' && (
          <div className="space-y-4 border-t border-slate-200 pt-4 dark:border-neutral-800">
            {/* Ringing for ever is a real requirement and the group could not
                express it: ring_time was always applied, so every unanswered
                call ended at the fallback whether or not anybody wanted it
                to. A small office would rather the phone kept ringing than
                have a caller leave a message in a mailbox nobody empties. */}
            <Toggle
              checked={form.ring_timeout_enabled !== false}
              onChange={(v) => set({ ring_timeout_enabled: v })}
              label="Give up after the ring time and use the fallback"
            />
            {form.ring_timeout_enabled === false && (
              <p className="text-xs text-amber-700 dark:text-amber-300">
                This group will ring until somebody answers or the caller hangs up. The fallback below
                is never reached, so nothing here takes a message.
              </p>
            )}

            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                label="Most callers waiting"
                hint="When every member is busy. 0 sends them straight to the fallback."
              >
                <Input
                  type="number"
                  min={0}
                  max={10}
                  value={form.max_waiting ?? 0}
                  onChange={(e) => set({ max_waiting: Number(e.target.value) })}
                />
              </Field>
              <Field
                label="Wrap-up time (seconds)"
                hint="A member is not rung again until this has passed. 0 is off."
              >
                <Input
                  type="number"
                  min={0}
                  max={300}
                  value={form.wrap_up_seconds ?? 0}
                  onChange={(e) => set({ wrap_up_seconds: Number(e.target.value) })}
                />
              </Field>
            </div>

            {/* Said once somebody has actually asked for holding, because it
                is the point at which a ring group starts behaving like a
                queue -- and the platform has queues, which do this properly
                with agents, reporting and a position announcement. */}
            {Number(form.max_waiting) > 0 && (
              <p className="text-xs text-slate-500 dark:text-neutral-400">
                Callers wait on hold music and the group is retried every 10 seconds
                {form.ring_timeout_enabled !== false
                  ? `, until the ring time of ${form.ring_time || 0}s is up`
                  : ', for as long as they stay on the line'}
                . If you need more than a handful waiting, or callers told their position, use a call
                queue instead.
              </p>
            )}

            {/* Where a call goes when the group does not take it. This had no
                control at all: every group fell back to voicemail, and the
                mailbox it fell into was the first member's personal one. The
                default is the group's own mailbox now, numbered like the
                group, whose greetings the Greetings tab records. */}
            <div className="grid gap-4 border-t border-slate-200 pt-4 sm:grid-cols-2 dark:border-neutral-800">
              <Field label="When nobody answers">
                <Select
                  value={form.fallback_type ?? 'voicemail'}
                  onChange={(e) => set({ fallback_type: e.target.value, fallback_id: null })}
                  disabled={form.ring_timeout_enabled === false}
                >
                  <option value="voicemail">Take a message</option>
                  <option value="extension">Ring an extension</option>
                  <option value="hangup">Hang up</option>
                </Select>
              </Field>
              {(form.fallback_type ?? 'voicemail') === 'voicemail' && (
                <Field label="In which mailbox" hint="Its own is the one callers hear this group's greetings from">
                  <Select
                    value={form.fallback_id ?? ''}
                    onChange={(e) => set({ fallback_id: e.target.value ? Number(e.target.value) : null })}
                  >
                    <option value="">This group's own mailbox{form.number ? ` (${form.number})` : ''}</option>
                    {targets('voicemail').map((t: any) => (
                      <option key={t.id} value={t.id}>{t.label}</option>
                    ))}
                  </Select>
                </Field>
              )}
              {form.fallback_type === 'extension' && (
                <Field label="Which extension">
                  <Select
                    value={form.fallback_id ?? ''}
                    onChange={(e) => set({ fallback_id: e.target.value ? Number(e.target.value) : null })}
                  >
                    <option value="">Choose…</option>
                    {targets('extension').map((t: any) => (
                      <option key={t.id} value={t.id}>{t.label}</option>
                    ))}
                  </Select>
                </Field>
              )}
            </div>
          </div>
        )}

        {tab === 'pickup-groups' && (
          <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs leading-relaxed text-slate-600 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400">
            Members answer each other's ringing phones by dialling <code>*8</code>. Anyone on the account can
            answer one particular line with <code>**</code> and its extension, whether or not they share a
            group — that one needs no group at all.
          </div>
        )}

        {tab === 'park-groups' && (
          <>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Park on" hint="Transfer a call here to park it">
                <Input value={form.park_ext} onChange={(e) => set({ park_ext: e.target.value })} placeholder="70" />
              </Field>
              <Field label="First slot" hint="The switch announces the slot to whoever parked it">
                <Input
                  type="number"
                  value={form.start_slot}
                  onChange={(e) => set({ start_slot: Number(e.target.value) })}
                />
              </Field>
              <Field label="How many slots" hint="One key per slot on each desk phone">
                <Input type="number" value={form.slots} onChange={(e) => set({ slots: Number(e.target.value) })} />
              </Field>
            </div>
            <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs leading-relaxed text-slate-600 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400">
              This lot takes <code>{form.park_ext}</code> and{' '}
              <code>
                {form.start_slot}–{Number(form.start_slot) + Number(form.slots) - 1}
              </code>{' '}
              out of the dial plan. Nothing else on the account can use those numbers — an extension on a
              parking slot would answer instead of the parked call.
              {/* The slot count is the one field with a consequence off this
                  page: each slot is provisioned as a lamp on every handset,
                  and a phone has eight to sixteen keys. Slots past that are
                  real, dialable, and invisible to everybody. */}
              <div className="mt-1.5">
                Each slot becomes a lit key on the phones this account provisions, so a parked call is
                visible on every desk. Most handsets have 8 to 16 keys — slots past that still work, but
                nobody can see them.
              </div>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                label="Comes back after (seconds)"
                hint="A parked call nobody collects. Left too long, the caller is holding in silence."
              >
                <Input
                  type="number"
                  value={form.timeout}
                  onChange={(e) => set({ timeout: Number(e.target.value) })}
                />
              </Field>
              <Field label="Music while parked">
                <Input
                  value={form.music_class}
                  onChange={(e) => set({ music_class: e.target.value })}
                  placeholder="default"
                />
              </Field>
            </div>
            <Field
              label="Where it comes back to"
              hint="Whoever parked it is what an office expects — unless they have gone home, in which case the caller comes back to a dead phone."
            >
              <Select
                value={form.return_type}
                onChange={(e) => set({ return_type: e.target.value, return_id: null })}
              >
                <option value="origin">Back to whoever parked it</option>
                <option value="extension">An extension</option>
                <option value="ring_group">A ring group</option>
                <option value="queue">A queue</option>
                <option value="ivr">An IVR menu</option>
                <option value="voicemail">Voicemail</option>
                <option value="hangup">Hang up</option>
              </Select>
            </Field>
            {/* The type is already chosen above, so this asks only which one
                -- a second type dropdown would be two controls for one fact. */}
            {!['origin', 'hangup'].includes(form.return_type) && (
              <Field label="Which one">
                <Select
                  value={form.return_id ?? ''}
                  onChange={(e) => set({ return_id: e.target.value ? Number(e.target.value) : null })}
                >
                  <option value="">Choose one</option>
                  {targets(form.return_type).map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.label}
                    </option>
                  ))}
                </Select>
              </Field>
            )}
            {/* Only for a lot that rings the parker back -- for any other
                destination there is no callback to go unanswered. */}
            {form.return_type === 'origin' && (
              <>
                <Field
                  label="And if they do not answer"
                  hint="Left unset, the switch hangs up on the caller, in silence, after they have already held for the whole parking time. This is the setting that stops that."
                >
                  <Select
                    value={form.no_answer_type}
                    onChange={(e) => set({ no_answer_type: e.target.value, no_answer_id: null })}
                  >
                    <option value="operator">The operator (where pressing 0 goes)</option>
                    <option value="extension">An extension</option>
                    <option value="ring_group">A ring group</option>
                    <option value="queue">A queue</option>
                    <option value="ivr">An IVR menu</option>
                    <option value="voicemail">Voicemail</option>
                    <option value="hangup">Say goodbye and hang up</option>
                  </Select>
                </Field>
                {!['operator', 'hangup'].includes(form.no_answer_type) && (
                  <Field label="Which one">
                    <Select
                      value={form.no_answer_id ?? ''}
                      onChange={(e) =>
                        set({ no_answer_id: e.target.value ? Number(e.target.value) : null })
                      }
                    >
                      <option value="">Choose one</option>
                      {targets(form.no_answer_type).map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.label}
                        </option>
                      ))}
                    </Select>
                  </Field>
                )}
              </>
            )}
          </>
        )}

        {tab === 'paging-groups' && (
          <div className="space-y-3">
            {/* One-way only: each phone gets its own call that listens to you.
                Nothing a paged phone sends reaches anybody. */}
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Phones already on a call">
                <Select
                  value={form.skip_busy ? '1' : '0'}
                  onChange={(e) => set({ skip_busy: e.target.value === '1' })}
                >
                  <option value="1">Skip them</option>
                  <option value="0">Interrupt</option>
                </Select>
              </Field>
              <Field label="Tone before you speak" hint="So you know the phones have answered">
                <Select value={form.announce ? '1' : '0'} onChange={(e) => set({ announce: e.target.value === '1' })}>
                  <option value="1">Play a tone</option>
                  <option value="0">Straight through</option>
                </Select>
              </Field>
            </div>
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
              The phones have to be set to auto-answer for a page to work. A handset that has not been told to
              obey the auto-answer header simply rings, which is nearly always why a page reaches nobody. What
              each phone did on the last pages is listed below.
            </div>
            <PagingResults groupId={row?.id ?? null} />
          </div>
        )}

        {tab === 'ivrs' && <IvrOptions form={form} set={set} extensions={extensions} params={params} row={row} />}

        {tab === 'ai-receptionists' && (
          <AiReceptionistFields
            form={form}
            set={set}
            extensions={extensions}
            params={params}
            row={row}
            applied={applied}
            onApplied={setApplied}
          />
        )}

        {/* A ring group and a queue ring a list of people. A menu and a
            receptionist route to one, which is a different question and is
            asked above. */}
        {tab === 'ring-groups' && section === 'agents' && (
          <RingGroupAgents groupId={row?.id ?? null} />
        )}

        {((tab === 'ring-groups' && section === 'agents') || tab === 'pickup-groups' || tab === 'paging-groups') && (
          <Field
            label={tab === 'paging-groups' ? 'Phones' : tab === 'ring-groups' ? 'Agents' : 'Members'}
            hint={
              tab === 'pickup-groups'
                ? 'Lines whose calls these members may answer, and whose calls they may have answered — membership works both ways'
                : tab === 'paging-groups'
                  ? 'Phones that answer themselves when this group is paged'
                  : 'The people who ring when this is called. Only active users are offered: a disabled login never rings, so it cannot be an agent.'
            }
          >
            <div className="mt-1 grid max-h-56 gap-1 overflow-y-auto rounded-lg border border-slate-200 p-2 sm:grid-cols-2 dark:border-neutral-800">
              {(tab === 'ring-groups' ? eligibleAgents(extensions) : extensions).map((e) => (
                <label
                  key={e.id}
                  className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-slate-50 dark:hover:bg-neutral-800"
                >
                  <input
                    type="checkbox"
                    checked={form.members.includes(e.number)}
                    onChange={() => toggleMember(e.number)}
                    className="h-4 w-4 rounded border-slate-300 text-brand-600"
                  />
                  <span className="tnum text-xs text-slate-500">{e.number}</span>
                  <span className="truncate">{e.display_name}</span>
                </label>
              ))}
            </div>
          </Field>
        )}

        {tab === 'ring-groups' && section === 'menu' && (
          <RingGroupMenuOptions form={form} set={set} targets={targets} />
        )}
        {tab === 'ring-groups' && section === 'greetings' && (
          <RingGroupGreetings groupId={row?.id ?? null} number={String(form.number ?? '')} />
        )}
        {tab === 'ring-groups' && section === 'voicemails' && (
          <RingGroupVoicemails groupId={row?.id ?? null} />
        )}
        {tab === 'ring-groups' && section === 'mailbox' && (
          <RingGroupMailboxSettings groupId={row?.id ?? null} />
        )}
        {tab === 'ring-groups' && section === 'reports' && (
          <RingGroupReports groupId={row?.id ?? null} />
        )}
      </div>
    </Modal>
  );
}

type Section = 'settings' | 'agents' | 'menu' | 'greetings' | 'voicemails' | 'mailbox' | 'reports';
const SECTIONS: { id: Section; label: string }[] = [
  { id: 'settings', label: 'Settings' },
  { id: 'agents', label: 'Agents' },
  { id: 'menu', label: 'Menu' },
  { id: 'greetings', label: 'Greetings' },
  { id: 'voicemails', label: 'Voicemails' },
  { id: 'mailbox', label: 'Voicemail settings' },
  { id: 'reports', label: 'Reports' },
];

/**
 * The lines a ring group may ring: active ones held by active people, and
 * lines nobody holds -- a lobby phone is in service on its own account. A
 * disabled login's line is left out rather than shown and refused on save,
 * because the server refuses it and a list that offers what cannot be picked
 * is a list that argues.
 */
const eligibleAgents = (extensions: any[]) =>
  extensions.filter((e) => e.status === 'active' && (e.user_id == null || e.user_status === 'active'));

/**
 * The keys a caller may press while the group's announcement plays -- what
 * turns a ring group into a small menu.
 *
 * The same shape as an IVR's options, checked by the same code on the server
 * and rendered from the same destination vocabulary here, so "press 1 for
 * sales, 0 to leave a message" on a group is not a second implementation of
 * a menu. What it deliberately is not: a way to dial extensions. A digit here
 * means what the group says it means and nothing else.
 */
function RingGroupMenuOptions({
  form, set, targets,
}: { form: any; set: (p: any) => void; targets: (type: string) => any[] }) {
  const options: any[] = form.options ?? [];
  const update = (i: number, patchObj: any) =>
    set({ options: options.map((o, idx) => (idx === i ? { ...o, ...patchObj } : o)) });

  return (
    <div className="space-y-4">
      <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs leading-relaxed text-slate-600 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400">
        Keys a caller can press while the announcement plays, before the phones ring. The announcement
        itself is the group's mailbox name recording — see Greetings — so the options should be spoken
        in it. A key that is not listed, or no key at all, rings the group as normal.
      </p>

      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-slate-700 dark:text-neutral-300">Keys</span>
        <Button
          size="sm"
          onClick={() => set({ options: [...options, { digit: '', dest_type: 'extension', dest_id: null, label: '' }] })}
        >
          Add key
        </Button>
      </div>

      <div className="space-y-2">
        {options.map((o: any, i: number) => (
          <div key={i} className="grid items-end gap-2 sm:grid-cols-[70px_1fr_1fr_1fr_auto]">
            <Field label={i === 0 ? 'Key' : undefined}>
              <Input value={o.digit ?? ''} maxLength={1} onChange={(e) => update(i, { digit: e.target.value })} />
            </Field>
            <DestinationPicker value={o} onChange={(patchObj) => update(i, patchObj)} targets={targets} labelled={i === 0} />
            <Field label={i === 0 ? 'Caller hears' : undefined}>
              <Input value={o.label ?? ''} onChange={(e) => update(i, { label: e.target.value })} placeholder="Sales" />
            </Field>
            <Button size="sm" variant="ghost" onClick={() => set({ options: options.filter((_: any, idx: number) => idx !== i) })}>
              Remove
            </Button>
          </div>
        ))}
        {!options.length && (
          <p className="rounded-lg border border-dashed border-slate-300 px-4 py-6 text-center text-sm text-slate-500 dark:border-neutral-700 dark:text-neutral-400">
            No keys — callers hear the announcement, if one is recorded, and then the phones ring.
          </p>
        )}
      </div>

      {options.length > 0 && (
        <Field label="Wait for a key (seconds)" hint="After the announcement ends. Then the group rings." className="max-w-xs">
          <Input
            type="number"
            min={2}
            max={30}
            value={form.menu_timeout ?? 5}
            onChange={(e) => set({ menu_timeout: Number(e.target.value) })}
          />
        </Field>
      )}
    </div>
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
  { value: 'conference', label: 'Conference room' },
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
  const wantsTarget = ['extension', 'ring_group', 'queue', 'voicemail', 'ivr', 'ai_receptionist', 'conference'].includes(type);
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
            <option value="">Choose…</option>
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
  const { data: rooms = [] } = useQuery({
    queryKey: ['conferences', params],
    queryFn: () => api<any[]>(`/conferences${qs(params)}`),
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
                : type === 'conference'
                  ? rooms.map((r: any) => ({ id: r.id, label: `${r.number} ${r.name}` }))
                  : [];

  return targets;
}

/**
 * The sections of a receptionist's dialog, in the order Telnyx's own
 * assistant editor puts the same settings: who the agent is, how it sounds,
 * how it listens, what it can do, how a call is handled, what is kept and
 * analysed afterwards -- then where a caller goes when it cannot help, and a
 * conversation to test it with.
 */
/**
 * The settings of the agent itself: what it may send to other people's servers
 * while it talks to a caller. Support staff write what it says and where it puts
 * callers through, and leave the rest as it is.
 */
const AGENT = 'PATCH /api/routing/:resource/:id#agent_settings';

type AiSection = 'agent' | 'voice' | 'transcription' | 'tools' | 'call' | 'insights' | 'fallbacks' | 'test';
const AI_SECTIONS: { id: AiSection; label: string }[] = [
  { id: 'agent', label: 'Agent' },
  { id: 'voice', label: 'Voice' },
  { id: 'transcription', label: 'Transcription' },
  { id: 'tools', label: 'Tools' },
  { id: 'call', label: 'Call settings' },
  { id: 'insights', label: 'Insights & privacy' },
  { id: 'fallbacks', label: 'When it can’t help' },
  { id: 'test', label: 'Test' },
];

/**
 * What the receptionist says, what it knows, and what a caller can ask for --
 * and, around those, everything else Telnyx's assistant editor sets, from
 * components/ai-receptionist-panels.tsx.
 *
 * What a caller can ask for is the same question a menu asks -- "and then
 * what?" -- so it uses the same destination picker and the same vocabulary.
 * What differs is how the caller says which one they want, and that changes
 * two things on this form: an option is named by a word rather than a digit,
 * and there is a keypad shortcut beside it because a caller who has given up
 * on talking will press something.
 */
function AiReceptionistFields({
  form, set, extensions, params, row, applied, onApplied,
}: {
  form: any;
  set: (p: any) => void;
  extensions: any[];
  params: any;
  row: any | null;
  applied: Applied | null;
  onApplied: (a: Applied) => void;
}) {
  const targets = useTargets(params, extensions);
  const [section, setSection] = useState<AiSection>('agent');
  const { data: catalog } = useAiCatalog();

  const update = (i: number, patchObj: any) =>
    set({ options: form.options.map((o: any, idx: number) => (idx === i ? { ...o, ...patchObj } : o)) });

  const fallback = (field: string) => (patchObj: any) =>
    set({ [field]: { ...(form[field] ?? { dest_type: 'extension' }), ...patchObj } });

  /** Shown live, because what the agent may transfer to is not what was typed. */
  const slug = (v: string) =>
    String(v ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);

  return (
    <>
      <div className="-mx-1 flex flex-wrap gap-1 border-b border-slate-200 pb-3 dark:border-neutral-800" role="tablist">
        {AI_SECTIONS.filter((s) => may(AGENT) || ['agent', 'tools', 'fallbacks'].includes(s.id)).map((s) => (
          <button
            key={s.id}
            type="button"
            role="tab"
            aria-selected={section === s.id}
            onClick={() => setSection(s.id)}
            className={cx(
              'rounded-md px-3 py-1.5 text-sm transition',
              section === s.id
                ? 'bg-brand-600 text-white'
                : 'text-slate-600 hover:bg-slate-100 dark:text-neutral-300 dark:hover:bg-neutral-800',
            )}
          >
            {s.label}
          </button>
        ))}
      </div>

      {section === 'agent' && (
        <div className="space-y-4">
          <AgentPanel form={form} set={set} catalog={catalog} row={row} applied={applied} onApplied={onApplied} />
        </div>
      )}
      {section === 'voice' && <VoicePanel form={form} set={set} />}
      {section === 'transcription' && <TranscriptionPanel form={form} set={set} catalog={catalog} />}
      {section === 'call' && <CallSettingsPanel form={form} set={set} catalog={catalog} />}
      {section === 'insights' && <InsightsPanel form={form} set={set} catalog={catalog} />}
      {section === 'test' && <TestPanel row={row} />}

      {section === 'tools' && (
      <div className="space-y-5">
      <div>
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
      {may(AGENT) && (
        <div className="border-t border-slate-200 pt-4 dark:border-neutral-800">
          <ExtraToolsPanel form={form} set={set} />
        </div>
      )}
      </div>
      )}

      {/* The two ways this ends badly, and they are genuinely different. One
          is a conversation that did not land anywhere; the other is a provider
          outage, where leaving the default means every caller to the business
          gets silence and nobody is told. */}
      {section === 'fallbacks' && (
      <div className="space-y-3">
        <p className="text-xs text-slate-500 dark:text-neutral-400">
          Where a caller goes when the agent does not hand them on. Leaving “It could not answer” on hang up means an
          outage at Telnyx is silence for every caller.
        </p>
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
      )}
    </>
  );
}

/** The "press N for ..." table, and where a caller goes when they press nothing. */
type IvrSection = 'keys' | 'greeting' | 'mailbox' | 'behaviour' | 'reports';
const IVR_SECTIONS: { id: IvrSection; label: string }[] = [
  { id: 'keys', label: 'Keys' },
  { id: 'greeting', label: 'Greeting' },
  // The menu's mailbox: its PIN is what lets the greeting be re-recorded
  // from a handset, so it is set and shown beside the greeting.
  { id: 'mailbox', label: 'Voicemail settings' },
  { id: 'behaviour', label: 'Behaviour' },
  { id: 'reports', label: 'Reports' },
];

/** Keys in the order they sit on a phone, so the rows read like the keypad. */
const keyOrder = (k: string) => {
  const i = (KEYPAD as readonly string[]).indexOf(k);
  return i < 0 ? 99 : i;
};

/**
 * A menu, as four things: its keys, what it says, how it behaves, and what
 * callers did with it.
 *
 * It was one scrolling form -- rows of selects, a greeting given as a path on
 * the switch that nothing here could record, the timing at the very bottom
 * -- and a menu is not one thing. The keys are edited on a keypad and a
 * list that agree with each other; the greeting is a recording in the menu's
 * own mailbox, made here or from a handset; the timing and the fallbacks are
 * together; and the report says which keys callers actually press.
 */
function IvrOptions({
  form, set, extensions, params, row,
}: { form: any; set: (p: any) => void; extensions: any[]; params: any; row: any | null }) {
  const targets = useTargets(params, extensions);
  const [section, setSection] = useState<IvrSection>('keys');
  const [focusKey, setFocusKey] = useState<string | null>(null);

  const options: any[] = form.options ?? [];
  const update = (i: number, patchObj: any) =>
    set({ options: options.map((o: any, idx: number) => (idx === i ? { ...o, ...patchObj } : o)) });

  const fallback = (field: string) => (patchObj: any) =>
    set({ [field]: { ...(form[field] ?? { dest_type: 'extension' }), ...patchObj } });

  // The keypad and the rows are two views of one list. Picking an unused key
  // adds a row for it; picking a used one scrolls to its row.
  const labels: Record<string, string> = {};
  for (const o of options) {
    if (o.digit) labels[o.digit] = o.label || o.dest_label || DEST_TYPES.find((t) => t.value === o.dest_type)?.label || 'an option';
  }
  const pick = (k: string) => {
    if (form.repeat_digit === k) {
      setSection('behaviour');
      return;
    }
    if (!options.some((o) => o.digit === k)) {
      set({ options: [...options, { digit: k, dest_type: 'extension', dest_id: null, label: '' }] });
    }
    setFocusKey(k);
  };
  const sorted = options
    .map((o, i) => ({ o, i }))
    .sort((a, b) => keyOrder(a.o.digit) - keyOrder(b.o.digit));

  // Which keys are also the start of an extension, and so answer only after
  // the digit wait. The same prefix rule the dialplan applies, so the screen
  // and the file agree about which keys those are.
  const usedDigits = options.map((o: any) => String(o.digit ?? '')).filter(Boolean);
  if (form.repeat_digit) usedDigits.push(form.repeat_digit);
  const sharing: string[] = [];
  const waitingKeys = new Set<string>();
  for (const e of extensions) {
    const n = String(e.number);
    const hit = usedDigits.find((d: string) => n.startsWith(d));
    if (hit !== undefined) {
      sharing.push(n);
      waitingKeys.add(hit);
    }
  }
  const wait = Number(form.digit_timeout) || 2;
  const seconds = (n: number) => `${n} second${n === 1 ? '' : 's'}`;

  return (
    <div className="space-y-4">
      <div className="-mx-1 flex flex-wrap gap-1 border-b border-slate-200 pb-3 dark:border-neutral-800" role="tablist">
        {IVR_SECTIONS.map((s) => (
          <button
            key={s.id}
            type="button"
            role="tab"
            aria-selected={section === s.id}
            onClick={() => setSection(s.id)}
            className={cx(
              'rounded-md px-3 py-1.5 text-sm transition',
              section === s.id
                ? 'bg-brand-600 text-white'
                : 'text-slate-600 hover:bg-slate-100 dark:text-neutral-300 dark:hover:bg-neutral-800',
            )}
          >
            {s.label}
          </button>
        ))}
      </div>

      {section === 'keys' && (
        <div className="grid gap-6 lg:grid-cols-[auto_1fr]">
          <div>
            <p className="mb-2 text-xs font-medium text-slate-700 dark:text-neutral-300">What each key does</p>
            <Keypad labels={labels} repeat={form.repeat_digit || undefined} login onPick={pick} />
            <p className="mt-2 max-w-xs text-xs text-slate-500 dark:text-neutral-400">
              Press an unused key to give it something to do. A key with nothing on it plays
              &ldquo;invalid&rdquo; to a caller who presses it.
            </p>
          </div>

          <div className="space-y-2">
            {sorted.map(({ o, i }) => (
              <div
                key={i}
                ref={(el) => {
                  if (el && focusKey === o.digit) {
                    el.scrollIntoView({ block: 'nearest' });
                    el.querySelector('select')?.focus();
                    setFocusKey(null);
                  }
                }}
                className="grid items-end gap-2 rounded-lg border border-slate-200 p-2 sm:grid-cols-[56px_1fr_1fr_1fr_auto] dark:border-neutral-800"
              >
                <div className="flex h-9 items-center justify-center rounded-md bg-slate-100 text-base font-semibold text-slate-900 dark:bg-neutral-800 dark:text-neutral-100">
                  {o.digit || '?'}
                </div>
                <DestinationPicker
                  value={o}
                  onChange={(patchObj) => update(i, patchObj)}
                  targets={targets}
                  labelled={false}
                />
                <Input
                  value={o.label ?? ''}
                  onChange={(e) => update(i, { label: e.target.value })}
                  placeholder="Caller hears: Sales"
                />
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => set({ options: options.filter((_: any, idx: number) => idx !== i) })}
                >
                  Remove
                </Button>
              </div>
            ))}
            {!options.length && (
              <p className="rounded-lg border border-dashed border-slate-300 px-4 py-8 text-center text-sm text-slate-500 dark:border-neutral-700 dark:text-neutral-400">
                No keys yet. Callers would hear the greeting and then be hung up on &mdash; press a key on
                the left to start.
              </p>
            )}
            {options.some((o) => !o.digit) && (
              <p className="text-xs text-amber-700 dark:text-amber-300">
                A row has no key. Pick one on the keypad, or remove the row.
              </p>
            )}
          </div>
        </div>
      )}

      {section === 'greeting' && (
        <IvrGreeting
          ivrId={row?.id ?? null}
          number={String(form.number ?? '')}
          file={form.greeting ?? ''}
          onFileChange={(v) => set({ greeting: v })}
        />
      )}

      {section === 'behaviour' && (
        <div className="space-y-5">
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Wait for a key (seconds)" hint="After the greeting ends">
              <Input type="number" min={1} max={60} value={form.timeout} onChange={(e) => set({ timeout: Number(e.target.value) })} />
            </Field>
            <Field label="Tries" hint="Silences or wrong keys before giving up">
              <Input type="number" min={1} max={10} value={form.invalid_retries ?? 3} onChange={(e) => set({ invalid_retries: Number(e.target.value) })} />
            </Field>
            <Field label="Replay key" hint="Plays the menu again; not a wrong key">
              <Select value={form.repeat_digit ?? ''} onChange={(e) => set({ repeat_digit: e.target.value })}>
                <option value="">None</option>
                {KEYPAD.filter((k) => !options.some((o) => o.digit === k)).map((k) => (
                  <option key={k} value={k}>{k}</option>
                ))}
              </Select>
            </Field>
          </div>

          {/* Direct dial, and the one thing it costs: a key that is also the
              start of an extension has to wait to see whether more digits
              follow. The wait is the setting beside it, and the note says
              which keys it applies to -- only those, because on a 1xxx
              estate 2, 3 and 0 answer at once. */}
          <div className="space-y-3 border-t border-slate-200 pt-4 dark:border-neutral-800">
            <Toggle
              checked={form.direct_dial !== false}
              onChange={(v) => set({ direct_dial: v })}
              label="Let callers dial an extension directly from this menu"
            />
            {form.direct_dial !== false && (
              <div className="grid gap-4 sm:grid-cols-[210px_1fr]">
                <Field label="Wait between digits (seconds)" hint="For a key an extension starts with">
                  <Input
                    type="number"
                    min={1}
                    max={10}
                    value={form.digit_timeout ?? 2}
                    onChange={(e) => set({ digit_timeout: Number(e.target.value) })}
                  />
                </Field>
                <p className="text-xs leading-relaxed text-slate-600 dark:text-neutral-400 sm:pt-6">
                  {waitingKeys.size > 0 ? (
                    <>
                      {waitingKeys.size === 1 ? 'Key' : 'Keys'}{' '}
                      <strong className="text-slate-800 dark:text-neutral-200">{[...waitingKeys].sort().join(', ')}</strong>{' '}
                      {waitingKeys.size === 1 ? 'answers' : 'answer'} {seconds(wait)} after the press:{' '}
                      {sharing.length === 1
                        ? `extension ${sharing[0]} starts`
                        : `${sharing.length} extensions (${sharing.slice(0, 3).join(', ')}${sharing.length > 3 ? ', …' : ''}) start`}{' '}
                      with {waitingKeys.size === 1 ? 'it' : 'them'}, so the switch waits to see whether more digits
                      follow. Every other key answers at once, and a caller typing an extension has the same{' '}
                      {seconds(wait)} between digits.
                    </>
                  ) : (
                    <>
                      No extension starts with a key on this menu, so every key answers at once, and a caller can
                      still type an extension at any point.
                    </>
                  )}
                </p>
              </div>
            )}
          </div>

          {/* The two callers a menu forgets about: the one who pressed
              something that is not on it, and the one who pressed nothing. */}
          <div className="space-y-3 border-t border-slate-200 pt-4 dark:border-neutral-800">
            <p className="text-xs font-medium text-slate-700 dark:text-neutral-300">
              After {form.invalid_retries ?? 3} tries
            </p>
            {[
              { field: 'timeout_dest', label: 'They pressed nothing' },
              { field: 'invalid_dest', label: 'They pressed a wrong key' },
            ].map(({ field, label }) => (
              <div key={field} className="grid items-end gap-2 sm:grid-cols-[190px_1fr_1fr]">
                <Field label={label}>
                  <Select
                    value={form[field] ? 'route' : 'hangup'}
                    onChange={(e) =>
                      set({ [field]: e.target.value === 'route' ? { dest_type: 'extension', dest_id: null } : null })
                    }
                  >
                    <option value="hangup">Say goodbye and hang up</option>
                    <option value="route">Send them somewhere</option>
                  </Select>
                </Field>
                {form[field] ? (
                  <DestinationPicker value={form[field]} onChange={fallback(field)} targets={targets} labelled={false} />
                ) : (
                  <p className="text-xs text-slate-500 sm:col-span-2 dark:text-neutral-400">
                    The caller hears a goodbye and the call ends.
                  </p>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {section === 'mailbox' && <IvrMailboxSettings ivrId={row?.id ?? null} />}

      {section === 'reports' && <IvrReports ivrId={row?.id ?? null} />}
    </div>
  );
}
