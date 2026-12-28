import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useTenantScope } from '../lib/tenant';
import { post, put, useAction } from '../lib/hooks';
import { duration, phone } from '../lib/format';
import { StatTile } from '../components/charts';
import { Badge, Button, Card, CardHeader, EmptyState, ErrorNote, LoadingBlock, PageHeader, StatusDot } from '../components/ui';
import { PhoneNumber } from '../components/PhoneNumber';

type Agent = {
  extension_id: number;
  number: string;
  name: string;
  state: 'available' | 'on_call' | 'ringing' | 'paused' | 'logged_out' | 'unreachable' | 'unknown';
  paused: boolean;
  paused_reason: string;
  /** Why they cannot be reached. Absent from an older server. */
  state_note?: string;
  calls_taken: number | null;
  mine: boolean;
};

type Live = {
  queue: { id: number; name: string; number: string; service_level: number; status: string };
  live: boolean;
  live_note: string;
  waiting: { position: number; caller: string; name: string; wait_seconds: number }[];
  longest_wait_seconds: number;
  agents: Agent[];
  counts: { available: number; on_call: number; paused: number; logged_out: number; unreachable: number };
  today: { offered: number; answered: number; abandoned: number; overflowed: number; avg_wait: number; service_level_pct: number | null };
  monitoring: { enabled: boolean; can_monitor: boolean };
  updated_at: string;
};

type Monitoring = {
  enabled: boolean;
  can_monitor: boolean;
  codes: Record<string, string>;
  advice: { warnings: string[]; all_party_states: { state: string; statute: string }[] };
};

const STATE: Record<Agent['state'], { label: string; tone: 'good' | 'warning' | 'critical' | 'neutral' | 'info' }> = {
  available: { label: 'Available', tone: 'good' },
  on_call: { label: 'On a call', tone: 'info' },
  ringing: { label: 'Ringing', tone: 'info' },
  paused: { label: 'On a break', tone: 'warning' },
  logged_out: { label: 'Logged out', tone: 'neutral' },
  unreachable: { label: 'Not reachable', tone: 'critical' },
  unknown: { label: 'Not known', tone: 'neutral' },
};

/**
 * One queue, live: who is waiting, what every agent is doing, and how today
 * has gone. Built to be left open on a screen on the wall, so it refreshes
 * itself every few seconds and says plainly when what it shows is not live.
 */
export function QueueWallboard() {
  const { id } = useParams();
  const { user } = useAuth();
  const { params, ready } = useTenantScope();
  const isAccountAdmin = user?.role === 'customer_admin';

  const live = useQuery({
    queryKey: ['queue-live', id],
    queryFn: () => api<Live>(`/queues/${id}/live`),
    refetchInterval: 5_000,
  });
  const monitoring = useQuery({
    queryKey: ['queue-monitoring', params],
    queryFn: () => api<Monitoring>(`/queues/monitoring${qs(params)}`),
    enabled: ready,
  });

  const agentAction = useAction({
    request: ({ extensionId, paused, state }: { extensionId: number; paused: boolean; state?: string }) =>
      put(`/queues/${id}/members/${extensionId}/pause`, { paused, state }),
    invalidate: [['queue-live', id], ['queue', Number(id)], ['queues']],
    success: (d: any, v) =>
      d?.switch_applied === false
        ? `Saved, but the switch did not take it yet: ${d.switch_message || 'not connected'}`
        : !v.paused
          ? 'Logged in and taking calls'
          : v.state === 'logged_out'
            ? 'Logged out of this queue'
            : 'On a break',
    tone: (d: any) => (d?.switch_applied === false ? 'warning' : 'good'),
  });
  const monitor = useAction({
    request: ({ extensionId, mode }: { extensionId: number; mode: string }) =>
      post(`/queues/${id}/monitor`, { extension_id: extensionId, mode }),
    success: (d: any) => `Your phone (${d.ringing}) is ringing. Answer it to ${d.mode} on ${d.target}.`,
  });

  if (live.isPending) return <LoadingBlock />;
  if (live.error || !live.data) return <ErrorNote error={live.error} />;
  const d = live.data;
  const canMonitor = d.monitoring.enabled && d.monitoring.can_monitor;
  const sl = d.today.service_level_pct;

  return (
    <div className="space-y-6">
      <PageHeader
        title={`${d.queue.number} ${d.queue.name}`}
        subtitle={
          <span className="inline-flex items-center gap-1.5">
            <StatusDot tone={d.live ? 'good' : 'warning'} />
            {d.live ? `Live from the switch · updated ${new Date(d.updated_at).toLocaleTimeString()}` : d.live_note}
          </span>
        }
        actions={
          <Link
            to="/routing?tab=queues"
            className="text-sm font-medium text-brand-600 hover:underline dark:text-brand-400"
          >
            All queues
          </Link>
        }
      />
      <ErrorNote error={agentAction.error || monitor.error} />

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <StatTile label="Waiting now" value={String(d.waiting.length)} tone={d.waiting.length ? 'warning' : undefined} />
        <StatTile
          label="Longest wait"
          value={d.waiting.length ? duration(d.longest_wait_seconds) : '—'}
          tone={d.longest_wait_seconds > d.queue.service_level ? 'critical' : undefined}
        />
        <StatTile label="Available" value={String(d.counts.available)} tone={d.counts.available ? 'good' : 'critical'} />
        <StatTile label="On a call" value={String(d.counts.on_call)} />
        <StatTile label="On a break" value={String(d.counts.paused)} sub={`${d.counts.logged_out} logged out`} />
        <StatTile
          label="Service level today"
          value={sl === null ? '—' : `${sl}%`}
          sub={`answered within ${d.queue.service_level}s`}
          tone={sl === null ? undefined : sl >= 80 ? 'good' : sl >= 60 ? 'warning' : 'critical'}
        />
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <StatTile label="Calls today" value={String(d.today.offered)} />
        <StatTile label="Answered" value={String(d.today.answered)} />
        <StatTile label="Gave up waiting" value={String(d.today.abandoned)} tone={d.today.abandoned ? 'warning' : undefined} />
        <StatTile label="Average wait" value={d.today.answered ? duration(d.today.avg_wait) : '—'} />
      </div>

      <div className="grid items-start gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader title="Callers waiting" subtitle="In the order they will be answered" />
          {d.waiting.length === 0 ? (
            <p className="px-5 py-6 text-sm text-slate-500 dark:text-neutral-400">Nobody is waiting.</p>
          ) : (
            <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
              {d.waiting.map((w) => (
                <li key={`${w.position}-${w.caller}`} className="flex items-center gap-3 px-5 py-2.5 text-sm">
                  <span className="tnum w-6 text-slate-400">{w.position}</span>
                  <span className="min-w-0 flex-1 truncate text-slate-800 dark:text-neutral-200">
                    {w.name || (w.caller ? phone(w.caller) : 'Withheld number')}
                    {w.name && w.caller ? <span className="ml-1.5 text-xs text-slate-500">{phone(w.caller)}</span> : null}
                  </span>
                  <span className={`tnum ${w.wait_seconds > d.queue.service_level ? 'text-red-600 dark:text-red-400' : 'text-slate-600 dark:text-neutral-300'}`}>
                    {duration(w.wait_seconds)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card>
          <CardHeader
            title="Agents"
            subtitle={
              canMonitor
                ? 'Listen, whisper or barge rings your own phone first; answer it to join the call.'
                : 'Who is taking calls right now'
            }
          />
          {d.agents.length === 0 ? (
            <EmptyState title="No agents" hint="Add agents on the queue's Agents tab." />
          ) : (
            <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
              {d.agents.map((a) => {
                const s = STATE[a.state] ?? STATE.unknown;
                const mayControl = a.mine || user?.role !== 'customer_user';
                return (
                  <li key={a.extension_id} className="flex flex-wrap items-center gap-2 px-5 py-2.5">
                    <div className="min-w-0 flex-1">
                      <p className="text-sm text-slate-800 dark:text-neutral-200">
                        <PhoneNumber value={a.number} is="extension" name={a.name} /> {a.name}
                        {a.mine ? <span className="ml-1.5 text-xs text-slate-500">(you)</span> : null}
                      </p>
                      {a.state_note && <p className="text-xs text-red-600 dark:text-red-400">{a.state_note}</p>}
                      {a.calls_taken !== null && (
                        <p className="text-xs text-slate-500 dark:text-neutral-400">{a.calls_taken} calls taken since the switch started</p>
                      )}
                    </div>
                    <Badge tone={s.tone}>{s.label}</Badge>
                    {mayControl && (
                      <div className="flex gap-1">
                        {a.paused ? (
                          <Button size="sm" disabled={agentAction.isPending} onClick={() => agentAction.mutate({ extensionId: a.extension_id, paused: false })}>
                            Log in
                          </Button>
                        ) : (
                          <Button size="sm" disabled={agentAction.isPending} onClick={() => agentAction.mutate({ extensionId: a.extension_id, paused: true, state: 'break' })}>
                            Break
                          </Button>
                        )}
                        {a.state !== 'logged_out' && (
                          <Button size="sm" disabled={agentAction.isPending} onClick={() => agentAction.mutate({ extensionId: a.extension_id, paused: true, state: 'logged_out' })}>
                            Log out
                          </Button>
                        )}
                      </div>
                    )}
                    {canMonitor && (a.state === 'on_call' || !d.live) && !a.mine && (
                      <div className="flex gap-1">
                        {(['listen', 'whisper', 'barge'] as const).map((mode) => (
                          <Button needs="POST /api/queues/:id/monitor" key={mode} size="sm" disabled={monitor.isPending} onClick={() => monitor.mutate({ extensionId: a.extension_id, mode })}>
                            {mode[0].toUpperCase() + mode.slice(1)}
                          </Button>
                        ))}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      </div>

      <PhoneCodes queueNumber={d.queue.number} monitoring={monitoring.data} />
      {isAccountAdmin && monitoring.data && <MonitoringSettings data={monitoring.data} />}
    </div>
  );
}

function PhoneCodes({ queueNumber, monitoring }: { queueNumber: string; monitoring?: Monitoring }) {
  const rows: [string, string][] = [
    [`*48${queueNumber}`, 'Log in to or out of this queue from your phone'],
    ['*46', 'Start or end a break in every queue you answer'],
  ];
  if (monitoring?.enabled && monitoring.can_monitor) {
    rows.push(
      [`${monitoring.codes.listen ?? '*51'} + extension`, 'Listen to that extension\'s call (nobody hears you)'],
      [`${monitoring.codes.whisper ?? '*52'} + extension`, 'Whisper: only the agent hears you'],
      [`${monitoring.codes.barge ?? '*53'} + extension`, 'Barge: both the agent and the caller hear you'],
    );
  }
  return (
    <Card>
      <CardHeader title="Codes to dial from a desk phone" />
      <dl className="grid gap-x-6 gap-y-2 px-5 py-4 text-sm sm:grid-cols-[auto_1fr]">
        {rows.map(([code, what]) => (
          <div key={code} className="contents">
            <dt className="tnum font-medium text-slate-800 dark:text-neutral-200">{code}</dt>
            <dd className="text-slate-600 dark:text-neutral-400">{what}</dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}

function MonitoringSettings({ data }: { data: Monitoring }) {
  const { params } = useTenantScope();
  const [ack, setAck] = useState(false);
  const save = useAction({
    request: (enabled: boolean) => put(`/queues/monitoring${qs(params)}`, { enabled, acknowledge_consent: enabled ? ack : undefined }),
    invalidate: [['queue-monitoring'], ['queue-live']],
    success: (d: any) => (d.enabled ? 'Call monitoring is on' : 'Call monitoring is off'),
  });
  return (
    <Card>
      <CardHeader
        title="Supervisor monitoring"
        subtitle="Lets account administrators, and people you make supervisors on the Users page, listen to, whisper to or barge into this account's calls."
        action={<Badge tone={data.enabled ? 'good' : 'neutral'}>{data.enabled ? 'On' : 'Off'}</Badge>}
      />
      <div className="space-y-3 px-5 py-4 text-sm">
        <ErrorNote error={save.error} />
        <ul className="list-disc space-y-1 pl-5 text-slate-600 dark:text-neutral-400">
          {data.advice.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
        {data.enabled ? (
          <Button needs="PUT /api/queues/monitoring" disabled={save.isPending} onClick={() => save.mutate(false)}>
            Switch monitoring off
          </Button>
        ) : (
          <div className="space-y-3">
            <label className="flex items-start gap-2 text-slate-700 dark:text-neutral-300">
              <input type="checkbox" className="mt-0.5" checked={ack} onChange={(e) => setAck(e.target.checked)} />
              <span>The people on these calls are told they may be monitored, where the law asks for it.</span>
            </label>
            <Button needs="PUT /api/queues/monitoring" variant="primary" disabled={!ack || save.isPending} onClick={() => save.mutate(true)}>
              Switch monitoring on
            </Button>
          </div>
        )}
      </div>
    </Card>
  );
}
