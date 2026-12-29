import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, apiPage, qs } from '../lib/api';
import { dateTime, duration, number as fmtNumber, relative } from '../lib/format';
import { BarChart, StatTile } from '../components/charts';
import {
  Badge, Button, Card, CardHeader, DataTable, ErrorNote, Field, LoadingBlock, Select,
} from './ui';
import { PhoneNumber } from './PhoneNumber';
import {
  GROUP_GREETING_LABEL, Greetings, MailboxSettingsFields, PlayerModal, useMailboxSettings,
  type Box, type Message,
} from './voicemail-parts';

/**
 * The tabs on a ring group that are about something other than its settings.
 *
 * Each of these is a thing the group *owns* -- its mailbox, its people, its
 * history -- rather than a field on its row, so each reads its own endpoint
 * and none of them can be shown for a group that has not been saved yet. The
 * form says so in one place rather than five; see NeedsSaving.
 */

export function NeedsSaving({ what }: { what: string }) {
  return (
    <p className="rounded-lg border border-dashed border-slate-300 px-4 py-6 text-center text-sm text-slate-500 dark:border-neutral-700 dark:text-neutral-400">
      Save the group first. {what}
    </p>
  );
}

/** The group's own mailbox, numbered like the group. Created with it, so this only waits. */
export function useGroupMailbox(groupId: number | null) {
  return useQuery({
    queryKey: ['ring-group-mailbox', groupId],
    queryFn: () => api<Box>(`/routing/ring-groups/${groupId}/mailbox`),
    enabled: groupId !== null,
  });
}

// ------------------------------------------------------------------ agents ---

type Agent = {
  number: string;
  extension_id?: number;
  display_name: string | null;
  user_name?: string | null;
  missing?: boolean;
  active: boolean;
  devices?: number;
  registered: boolean | null;
  reachable: boolean | null;
  on_call: boolean | null;
  signed_out: boolean | null;
  resting_until: string | null;
};

/**
 * Who is in the group and whether each of them could take a call right now.
 *
 * Membership is what somebody configured, and it is the one thing that is
 * never the problem. Whether a member's login is active, whether their
 * handset is registered, whether they signed out at half past four -- those
 * are read from the account and from the switch, and a member that fails any
 * of them is in the list and will not ring. This says which.
 */
export function RingGroupAgents({ groupId }: { groupId: number | null }) {
  const { data, isLoading } = useQuery({
    queryKey: ['ring-group-agents', groupId],
    queryFn: () => api<{ live: boolean; agents: Agent[] }>(`/routing/ring-groups/${groupId}/agents`),
    enabled: groupId !== null,
    // Sign-outs and calls change by the minute; a screen left open should
    // not describe the shift as it was when it opened.
    refetchInterval: 15_000,
  });
  if (groupId === null) return null;
  if (isLoading || !data) return <LoadingBlock label="Asking the switch" />;

  const state = (a: Agent) => {
    if (a.missing) return <Badge tone="critical">not on this account</Badge>;
    if (!a.active) return <Badge tone="critical">disabled</Badge>;
    if (a.signed_out) return <Badge tone="warning">signed out</Badge>;
    if (a.resting_until) return <Badge tone="neutral">wrap-up until {dateTime(a.resting_until).split(' ').pop()}</Badge>;
    if (a.on_call) return <Badge tone="info">on a call</Badge>;
    if (a.registered === false) return <Badge tone="warning">no phone registered</Badge>;
    if (a.registered && a.reachable === false) return <Badge tone="warning">registered, not answering</Badge>;
    if (a.registered) return <Badge tone="good">available</Badge>;
    return <span className="text-xs text-slate-400">unknown</span>;
  };

  return (
    <div className="space-y-2">
      {!data.live && (
        <p className="text-xs text-amber-700 dark:text-amber-300">
          The switch could not be asked, so registration, calls, sign-outs and wrap-up are unknown here.
          The account-side facts below are still right.
        </p>
      )}
      <DataTable
        rows={data.agents}
        rowKey={(a) => a.number}
        dense
        empty="Nobody is in this group yet — tick members below"
        columns={[
          {
            key: 'who',
            header: 'Agent',
            render: (a) => (
              <span>
                <span className="tnum text-xs text-slate-500">{a.number}</span>{' '}
                {a.display_name ?? ''}
                {a.user_name && a.user_name !== a.display_name ? (
                  <span className="text-xs text-slate-400"> · {a.user_name}</span>
                ) : null}
              </span>
            ),
          },
          { key: 'phones', header: 'Phones', align: 'right', render: (a) => <span className="tnum text-xs">{a.devices ?? '—'}</span> },
          { key: 'state', header: 'Right now', render: state },
        ]}
      />
      <p className="text-xs text-slate-500 dark:text-neutral-400">
        A member signs out of this group from their handset with the group's sign-out code, and back in the
        same way. Wrap-up is the rest the group gives them after each call.
      </p>
    </div>
  );
}

// --------------------------------------------------------------- greetings ---

export function RingGroupGreetings({ groupId, number }: { groupId: number | null; number: string }) {
  const { data: box, isLoading, error } = useGroupMailbox(groupId);
  if (groupId === null) return <NeedsSaving what="Its mailbox is created with it, and the greetings live there." />;
  if (isLoading) return <LoadingBlock />;
  if (error || !box) return <ErrorNote error={error ?? new Error('The mailbox could not be loaded')} />;

  return (
    <div className="space-y-3">
      {/* The rule, stated where it applies. Somebody who reads this and
          picks up a handset should get the same result as somebody who
          presses Record here. */}
      <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs leading-relaxed text-slate-600 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400">
        Everything this group says to callers is a recording in <strong>mailbox {number}</strong>, so any
        of it can be changed from a phone without coming here: ring the group and press <code>*</code>{' '}
        while the announcement or the voicemail greeting plays — or, from a handset on this account, dial{' '}
        <code>*98</code>. Give mailbox <code>{number}</code> and its PIN, press <code>0</code>, then the
        number beside each greeting below. What a caller hears next is whatever was recorded last, from
        either place.
      </p>
      <Greetings box={box} labels={GROUP_GREETING_LABEL} />
    </div>
  );
}

// -------------------------------------------------------------- voicemails ---

/**
 * Messages left for the group, in the group's own mailbox.
 *
 * The same rows the Voicemail page shows, narrowed to this box, with the same
 * player -- so playing, saving, forwarding and deleting are one
 * implementation rather than a smaller second one that lacks whichever of
 * those somebody needs next.
 */
export function RingGroupVoicemails({ groupId }: { groupId: number | null }) {
  const { data: box } = useGroupMailbox(groupId);
  const [playing, setPlaying] = useState<Message | null>(null);
  const boxId = box?.id ?? null;
  const key = ['voicemail', { boxId }, 'ring-group'];
  const { data: listed, isLoading } = useQuery({
    queryKey: key,
    queryFn: () => apiPage<Message>(`/voicemail${qs({ boxId, limit: 50 })}`),
    enabled: boxId !== null,
  });
  if (groupId === null) return <NeedsSaving what="Messages land in its own mailbox once it exists." />;
  if (!box || isLoading) return <LoadingBlock />;
  const messages = listed?.data ?? [];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3 text-xs text-slate-600 dark:text-neutral-300">
        <span>
          Mailbox <span className="tnum font-medium">{box.mailbox}</span>
        </span>
        {box.unheard ? <Badge tone="info">{box.unheard} new</Badge> : <span className="text-slate-400">nothing new</span>}
        <span className="text-slate-400">{box.total} held · {duration(box.seconds)}</span>
      </div>
      <DataTable
        rows={messages}
        rowKey={(m) => m.id}
        dense
        empty="No messages left for this group"
        onRowClick={(m) => m.playable && setPlaying(m)}
        columns={[
          {
            key: 'from',
            header: 'From',
            render: (m) => (
              <span className={m.unheard ? 'font-semibold' : ''}>
                {m.caller_id_name || <PhoneNumber value={m.caller_id_num} />}
                {m.caller_id_name ? <PhoneNumber value={m.caller_id_num} name={m.caller_id_name} className="ml-2 text-xs" /> : null}
              </span>
            ),
          },
          {
            key: 'when',
            header: 'Received',
            render: (m) => <span className="text-xs" title={dateTime(m.received_at)}>{relative(m.received_at)}</span>,
          },
          { key: 'len', header: 'Length', align: 'right', render: (m) => <span className="tnum text-xs">{duration(m.duration)}</span> },
          {
            key: 'state',
            header: '',
            render: (m) =>
              m.status === 'missing' ? <Badge tone="critical">audio missing</Badge>
                : m.unheard ? <Badge tone="info">new</Badge>
                : <span className="text-xs text-slate-400">heard</span>,
          },
          {
            key: 'act',
            header: '',
            align: 'right',
            render: (m) =>
              m.playable ? (
                <Button size="sm" onClick={() => setPlaying(m)}>Play</Button>
              ) : (
                <span className="text-xs text-slate-400" title={m.denial_reason ?? ''}>no access</span>
              ),
          },
        ]}
      />
      {playing && <PlayerModal message={playing} onClose={() => setPlaying(null)} />}
    </div>
  );
}

// -------------------------------------------------------- mailbox settings ---

export function RingGroupMailboxSettings({ groupId }: { groupId: number | null }) {
  const { data: box, isLoading } = useGroupMailbox(groupId);
  if (groupId === null) return <NeedsSaving what="Its mailbox is created with it." />;
  if (!box || isLoading) return <LoadingBlock />;
  return <NumberedMailboxSettings box={box} owner="group" />;
}

/**
 * The settings of a routing object's own mailbox: a ring group's, a menu's.
 *
 * Its own component so the settings hook is keyed to the box once it is
 * known, and shared between the dialogs because the mailbox is the same
 * thing in each: the PIN is what lets somebody re-record the greetings from
 * a handset, and it has to be visible and changeable wherever the greetings
 * are.
 */
export function NumberedMailboxSettings({ box, owner }: { box: Box; owner: string }) {
  const s = useMailboxSettings(box);
  return (
    <div className="space-y-4">
      <MailboxSettingsFields box={box} s={s} />
      <div className="flex justify-end">
        <Button variant="primary" disabled={s.save.isPending} onClick={s.submit}>
          {s.save.isPending ? 'Saving…' : 'Save mailbox settings'}
        </Button>
      </div>
      <p className="text-xs text-slate-500 dark:text-neutral-400">
        The mailbox has its own Save: these settings belong to mailbox {box.mailbox}, not to the {owner}'s
        row, and changing the PIN here is what changes it on the handsets.
      </p>
    </div>
  );
}

// ----------------------------------------------------------------- reports ---

/**
 * How the group has been doing. The same tiles a queue shows, on the same
 * vocabulary, so nobody reading both learns two.
 */
export function RingGroupReports({ groupId }: { groupId: number | null }) {
  const [days, setDays] = useState('7');
  const { data: stats, isLoading } = useQuery({
    queryKey: ['ring-group-stats', groupId, days],
    queryFn: () => api<any>(`/routing/ring-groups/${groupId}/stats${qs({ days })}`),
    enabled: groupId !== null,
  });
  if (groupId === null) return <NeedsSaving what="Calls are counted from the moment it exists." />;
  if (isLoading || !stats) return <LoadingBlock />;

  return (
    <div className="space-y-4">
      <Field label="Over the last" className="w-40">
        <Select value={days} onChange={(e) => setDays(e.target.value)}>
          <option value="1">Day</option>
          <option value="7">7 days</option>
          <option value="30">30 days</option>
        </Select>
      </Field>

      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <StatTile
          label="Answer rate"
          value={stats.answer_rate_pct === null ? '—' : `${stats.answer_rate_pct}%`}
          tone={stats.answer_rate_pct === null ? undefined : stats.answer_rate_pct >= 80 ? 'good' : stats.answer_rate_pct >= 60 ? 'warning' : 'critical'}
          sub={`${fmtNumber(stats.answered)} of ${fmtNumber(stats.offered)} answered by a member`}
        />
        <StatTile
          label="Gave up"
          value={stats.abandon_rate_pct === null ? '—' : `${stats.abandon_rate_pct}%`}
          tone={stats.abandon_rate_pct > 10 ? 'warning' : undefined}
          sub={`${fmtNumber(stats.abandoned)} hung up before anybody answered`}
        />
        <StatTile
          label="Sent on"
          value={fmtNumber(stats.overflowed)}
          sub={`${fmtNumber(stats.full)} because the group was full · ${fmtNumber(stats.menu)} pressed a menu key`}
        />
        <StatTile
          label="Time to answer"
          value={duration(stats.avg_wait)}
          sub={`Longest wait ${duration(stats.longest_wait)} · average call ${duration(stats.avg_talk)}`}
        />
      </div>

      {stats.hourly?.length > 0 && (
        <Card>
          <CardHeader title="By hour of day" subtitle="When this group is actually busy" />
          <BarChart
            data={stats.hourly.map((h: any) => ({ ...h, label: `${String(h.hour).padStart(2, '0')}:00` }))}
            x="label"
            series={[
              { key: 'offered', label: 'Calls' },
              { key: 'abandoned', label: 'Gave up' },
            ]}
          />
        </Card>
      )}

      <Card>
        <CardHeader title="Members" subtitle="Who is carrying this group" />
        <DataTable
          rows={stats.agents ?? []}
          rowKey={(a: any, i) => `${a.extension_id}-${i}`}
          dense
          empty="Nobody answered a call to this group in this period"
          columns={[
            {
              key: 'who',
              header: 'Member',
              render: (a: any) => (
                <span>
                  <span className="tnum">{a.agent_number}</span> {a.display_name ?? ''}
                </span>
              ),
            },
            { key: 'n', header: 'Answered', align: 'right', render: (a: any) => <span className="tnum">{fmtNumber(a.answered)}</span> },
            { key: 'wait', header: 'Avg to answer', align: 'right', render: (a: any) => <span className="tnum">{duration(a.avg_wait)}</span> },
            { key: 'talk', header: 'Avg call', align: 'right', render: (a: any) => <span className="tnum">{duration(a.avg_talk)}</span> },
            { key: 'total', header: 'Total talk', align: 'right', render: (a: any) => <span className="tnum">{duration(a.talk_seconds)}</span> },
          ]}
        />
      </Card>
    </div>
  );
}
