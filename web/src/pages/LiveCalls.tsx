import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { may } from '../lib/may';
import { post, useAction } from '../lib/hooks';
import { duration, phone } from '../lib/format';
import { StatTile } from '../components/charts';
import {
  Badge, Button, Card, CardHeader, DataTable, LoadingBlock, PageHeader, StatusDot, statusTone,
} from '../components/ui';
import { CallFrom, CallTo, PhoneNumber } from '../components/PhoneNumber';

/**
 * Live switch view. Polls rather than streams -- a WebSocket/SSE feed is the
 * obvious upgrade, but polling keeps the demo dependency-free.
 */
export function LiveCalls() {
  const { isPlatform, canEdit } = useAuth();

  const { data: status } = useQuery({
    queryKey: ['pbx-status'],
    queryFn: () => api<any>('/system/status'),
    refetchInterval: 5000,
  });
  const { data: channels = [], isLoading } = useQuery({
    queryKey: ['channels'],
    queryFn: () => api<any[]>('/system/channels'),
    refetchInterval: 3000,
  });
  const { data: registrations = [] } = useQuery({
    queryKey: ['registrations'],
    queryFn: () => api<any[]>('/system/registrations'),
    refetchInterval: 15000,
  });

  const hangup = useAction({
    request: (c: any) => post(`/system/channels/${c.uniqueid}/hangup`),
    invalidate: [['channels']],
    success: 'Channel hung up',
  });

  // Recording a call that is already in progress -- the same act as dialling
  // the feature code on a handset, for the person on a headset with no keypad
  // in reach. Both parties hear it start, which is the whole reason this is
  // lawful on a conversation that has been going on unrecorded.
  const record = useAction({
    request: (c: any) => post(`/system/channels/${c.uniqueid}/record`),
    invalidate: [['channels']],
    success: 'Recording started — both parties were told',
  });

  const stopRecording = useAction({
    request: (c: any) => post(`/system/channels/${c.uniqueid}/record/stop`),
    invalidate: [['channels'], ['recordings'], ['recordings-summary']],
    success: 'Recording stopped',
  });

  // Pausing writes silence for the paused stretch, for a card number read
  // out. Only offered where the account has turned it on.
  const pauseRecording = useAction({
    request: ({ c, paused }: { c: any; paused: boolean }) => post(`/system/channels/${c.uniqueid}/record/${paused ? 'pause' : 'resume'}`),
    invalidate: [['channels']],
    success: (_d: any, v: any) => (v.paused ? 'Recording paused' : 'Recording resumed'),
  });

  // Apply the configuration now, gracefully -- every admin's button. The
  // switch takes changes on its own within a minute; this is the same act,
  // now, and calls in progress are not touched. The answer says what was
  // written and reloaded, or that the files could not be written first
  // because the apply unit is not installed.
  const reload = useAction({
    request: () => post('/system/reload'),
    success: (d: any) => d.message ?? 'Applied',
    tone: (d: any) => (d?.ok ? 'good' : 'warning'),
  });

  // A test phone is on the switch like any other and is nobody's phone.
  const phones = registrations.filter((r) => r.kind !== 'test_phone');
  const online = phones.filter((r) => r.state === 'Reachable').length;

  return (
    <>
      <PageHeader
        title="Live calls"
        subtitle="Channels currently up on the switch, refreshed every few seconds"
        actions={
          canEdit && (
            <Button needs="POST /api/system/reload"
              onClick={() => reload.mutate(undefined)}
              disabled={reload.isPending}
              title="Write the configuration to the switch and reload what changed. Calls in progress carry on."
            >
              {reload.isPending ? 'Applying…' : 'Apply changes to the switch'}
            </Button>
          )
        }
      />

      <div className="mb-6 grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        <StatTile
          label="Active channels"
          value={channels.length}
          sub={status?.driver === 'mock' ? 'Simulated PBX driver' : 'Live from Asterisk AMI'}
        />
        <StatTile label="Calls in progress" value={Math.max(1, Math.ceil(channels.length / 2)) * (channels.length ? 1 : 0)} sub="Two channels per bridged call" />
        <StatTile label="Phones registered" value={`${online}/${phones.length}`}
          tone={online === phones.length ? 'good' : 'warning'} sub="Endpoints reachable right now" />
        {/* The version, or why it is not known. A switch that reports
            "unknown" with no reason looks like one that cannot be reached,
            and sends somebody to check a switch that is working fine. */}
        <StatTile label="Asterisk" value={status?.connected ? 'Connected' : 'Down'}
          tone={status?.connected ? 'good' : 'critical'}
          sub={status?.version ?? (status?.connected ? (status?.version_error ?? 'version not reported') : '—')} />
      </div>

      <Card className="mb-6">
        <CardHeader title="Channels" subtitle={`${channels.length} up right now`} />
        {isLoading ? (
          <LoadingBlock />
        ) : (
          <DataTable
            rows={channels}
            rowKey={(c) => c.uniqueid}
            dense
            paginate="live-channels"
            empty="The switch is quiet — no calls in progress"
            columns={[
              ...(isPlatform
                ? [{ key: 'tenant', header: 'Account', render: (c: any) => c.tenant ?? `#${c.tenant_id}` }]
                : []),
              { key: 'from', header: 'From', render: (c: any) => <CallFrom call={{ src: c.caller, dst: c.connected, direction: c.direction }} /> },
              { key: 'to', header: 'To', render: (c: any) => <CallTo call={{ src: c.caller, dst: c.connected, direction: c.direction }} /> },
              {
                key: 'dir', header: 'Direction',
                render: (c: any) => <Badge tone={c.direction === 'inbound' ? 'info' : 'neutral'}>{c.direction}</Badge>,
              },
              {
                key: 'state', header: 'State',
                render: (c: any) => (
                  <div className="flex items-center gap-1.5">
                    <Badge tone={statusTone(c.state)}>
                      <StatusDot tone={statusTone(c.state)} />
                      {c.state}
                    </Badge>
                    {/* Only what this portal started. A feature code pressed
                        on a handset never reaches us, so the absence of this
                        is not a promise that nothing is recording. */}
                    {(c.recording || c.recording_paused) && (
                      <span title="Recording started here, or paused here or with the key on a phone">
                        <Badge tone="warning">{c.recording_paused ? 'recording paused' : 'recording'}</Badge>
                      </span>
                    )}
                  </div>
                ),
              },
              { key: 'dur', header: 'Duration', align: 'right', render: (c: any) => <span className="tnum">{duration(c.duration)}</span> },
              {
                key: 'channel', header: 'Channel',
                render: (c: any) => <code className="text-[11px] text-slate-500 dark:text-neutral-400">{c.channel}</code>,
              },
              {
                key: 'act', header: '', align: 'right' as const,
                render: (c: any) => (
                  <div className="flex justify-end gap-1">
                    {/* can_record comes from the API, which knows the
                        account's policy and whose call this is. A plain user
                        sees their colleagues' calls on this page and may
                        record only their own. */}
                    {/* recording is null when the portal did not start it (the
                        account's automatic recording, a handset's code) or has
                        restarted since; pausing works on those too, and says
                        so when there is nothing to pause. Whether it is paused
                        is known either way, whoever paused it. */}
                    {c.recording !== false && c.can_pause &&
                      [!c.recording_paused].map((p: boolean) => (
                        <Button needs="POST /api/system/channels/:uniqueid/record/pause"
                          key={String(p)}
                          size="sm"
                          variant="ghost"
                          disabled={pauseRecording.isPending}
                          title={p ? 'Records silence until resumed, for card numbers and the like' : 'Records again from now'}
                          onClick={() => pauseRecording.mutate({ c, paused: p })}
                        >
                          {p ? 'Pause recording' : 'Resume recording'}
                        </Button>
                      ))}
                    {c.recording ? (
                      <Button needs="POST /api/system/channels/:uniqueid/record/stop"
                        size="sm"
                        variant="ghost"
                        disabled={stopRecording.isPending}
                        onClick={() => stopRecording.mutate(c)}
                      >
                        Stop recording
                      </Button>
                    ) : (
                      c.can_record && (
                        <Button needs="POST /api/system/channels/:uniqueid/record"
                          size="sm"
                          variant="ghost"
                          disabled={record.isPending}
                          title="Starts recording from now. Both parties hear a tone."
                          onClick={() => record.mutate(c)}
                        >
                          Record
                        </Button>
                      )
                    )}
                    {/* The API says which calls may be ended, and why one may
                        not: a 911 call, or the dispatcher ringing back. */}
                    {canEdit &&
                      (c.can_end ? (
                        <Button needs="POST /api/system/channels/:uniqueid/hangup" size="sm" variant="ghost" onClick={() => hangup.mutate(c)}>
                          Hang up
                        </Button>
                      ) : (
                        <span className="max-w-xs whitespace-normal text-left text-xs text-slate-500 dark:text-neutral-400">
                          {c.end_refused}
                        </span>
                      ))}
                  </div>
                ),
              },
            ]}
          />
        )}
      </Card>

      {may('GET /api/system/parked') && <ParkOrbits isSuper={isPlatform} />}

      <Card>
        <CardHeader title="Endpoint registrations" subtitle="Which phones are reachable" />
        <DataTable
          rows={registrations}
          rowKey={(r) => r.endpoint}
          dense
          paginate="registrations"
          empty="No endpoints provisioned"
          columns={[
            { key: 'ext', header: 'Extension', render: (r: any) => <PhoneNumber value={r.extension} is="extension" name={r.display_name} className="font-medium" /> },
            { key: 'name', header: 'User', render: (r: any) => r.display_name },
            {
              key: 'state', header: 'State',
              render: (r: any) => (
                <Badge tone={statusTone(r.state)}>
                  <StatusDot tone={statusTone(r.state)} />
                  {r.state}
                </Badge>
              ),
            },
            { key: 'ua', header: 'Device', render: (r: any) => <span className="text-xs">{r.user_agent || '—'}</span> },
            {
              key: 'contact', header: 'Contact',
              render: (r: any) => <code className="text-[11px] text-slate-500 dark:text-neutral-400">{r.contact || '—'}</code>,
            },
            {
              key: 'lat', header: 'Latency', align: 'right',
              render: (r: any) => <span className="tnum text-xs">{r.latency_ms ? `${r.latency_ms} ms` : '—'}</span>,
            },
          ]}
        />
      </Card>
    </>
  );
}

/**
 * The park orbits, drawn as the slots they are.
 *
 * A table of parked calls was the obvious shape and it is the wrong one: an
 * empty table cannot tell you whether nothing is parked, whether this account
 * has an orbit at all, or whether the switch simply did not answer. Those are
 * three different mornings. So every slot is drawn whether or not it holds
 * anything -- the same eight boxes somebody is looking at on their desk phone
 * -- and the switch's silence is said out loud rather than shown as calm.
 */
function ParkOrbits({ isSuper }: { isSuper: boolean }) {
  // The envelope rather than the rows: `switch_answered` is the difference
  // between "nothing is parked" and "we could not ask", and only one of those
  // means somebody is being kept waiting.
  const { data, isLoading } = useQuery({
    queryKey: ['parked'],
    queryFn: () => api<{ data: any[]; switch_answered: boolean }>('/system/parked', { envelope: true }),
    refetchInterval: 4000,
  });

  const orbits: any[] = data?.data ?? [];
  const answered = data?.switch_answered !== false;

  if (isLoading) return null;
  if (!orbits.length) {
    return (
      <Card className="mb-6">
        <CardHeader
          title="Park orbits"
          subtitle="Somewhere to put a call down that anybody else can pick back up"
        />
        <p className="px-4 pb-4 text-sm text-slate-500 dark:text-neutral-400">
          No park orbit on this account. Add one under Routing → Park groups; the slots then appear
          here and can be watched as BLF keys on the desk phones.
        </p>
      </Card>
    );
  }

  return (
    <Card className="mb-6">
      <CardHeader
        title="Park orbits"
        subtitle={
          answered
            ? 'Every slot, and who is waiting in it'
            : 'The switch did not answer — these slots are shown as configured, not as they are'
        }
      />
      <div className="space-y-5 px-4 pb-4">
        {orbits.map((o) => (
          <div key={o.lot}>
            <div className="mb-2 flex flex-wrap items-baseline gap-x-2 text-sm">
              <span className="font-medium">
                {isSuper ? `${o.tenant_name} — ${o.name}` : o.name}
              </span>
              <span className="text-slate-500 dark:text-neutral-400">
                transfer a call to <span className="tnum font-medium">{o.park_ext}</span> to park it;
                it comes back after {duration(o.timeout)}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-8">
              {o.slots.map((s: any) => (
                <div
                  key={s.slot}
                  className={[
                    'rounded-lg border p-2 text-center',
                    s.call
                      ? 'border-amber-300 bg-amber-50 dark:border-amber-700/60 dark:bg-amber-900/20'
                      : 'border-slate-200 bg-slate-50 dark:border-neutral-800 dark:bg-neutral-900/40',
                  ].join(' ')}
                  title={
                    s.call
                      ? `Parked by ${s.call.parked_by || 'somebody'} — dial ${s.slot} to collect`
                      : `Free — a call parked here is collected by dialling ${s.slot}`
                  }
                >
                  <div className="tnum text-sm font-semibold">{s.slot}</div>
                  {s.call ? (
                    <>
                      <div className="truncate text-xs">
                        {s.call.caller_name || phone(s.call.caller) || 'unknown caller'}
                      </div>
                      {/* Held and remaining, because one without the other
                          says nothing: forty seconds in is only worth
                          worrying about if it comes back at forty-five. */}
                      <div className="tnum text-[11px] text-amber-700 dark:text-amber-500">
                        {duration(s.call.duration)}
                        {s.call.timeout > s.call.duration
                          ? ` · ${duration(s.call.timeout - s.call.duration)} left`
                          : ''}
                      </div>
                    </>
                  ) : (
                    <div className="text-[11px] text-slate-400 dark:text-neutral-500">free</div>
                  )}
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </Card>
  );
}
