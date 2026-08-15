import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { post, useAction } from '../lib/hooks';
import { duration, phone } from '../lib/format';
import { StatTile } from '../components/charts';
import {
  Badge, Button, Card, CardHeader, DataTable, LoadingBlock, PageHeader, StatusDot, statusTone,
} from '../components/ui';

/**
 * Live switch view. Polls rather than streams -- a WebSocket/SSE feed is the
 * obvious upgrade, but polling keeps the demo dependency-free.
 */
export function LiveCalls() {
  const { isSuper, canEdit } = useAuth();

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

  const reload = useAction({
    request: () => post('/system/reload'),
    success: (d: any) => d.message ?? 'Asterisk reloaded',
  });

  const online = registrations.filter((r) => r.state === 'Reachable').length;

  return (
    <>
      <PageHeader
        title="Live calls"
        subtitle="Channels currently up on the switch, refreshed every few seconds"
        actions={
          isSuper && (
            <Button onClick={() => reload.mutate(undefined)} disabled={reload.isPending}>
              Reload PJSIP config
            </Button>
          )
        }
      />

      <div className="mb-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatTile
          label="Active channels"
          value={channels.length}
          sub={status?.driver === 'mock' ? 'Simulated PBX driver' : 'Live from Asterisk AMI'}
        />
        <StatTile label="Calls in progress" value={Math.max(1, Math.ceil(channels.length / 2)) * (channels.length ? 1 : 0)} sub="Two channels per bridged call" />
        <StatTile label="Phones registered" value={`${online}/${registrations.length}`}
          tone={online === registrations.length ? 'good' : 'warning'} sub="Endpoints reachable right now" />
        {/* The version, or why it is not known. A switch that reports
            "unknown" with no reason looks like one that cannot be reached,
            and sends somebody to check a switch that is working fine. */}
        <StatTile label="Asterisk" value={status?.connected ? 'Connected' : 'Down'}
          tone={status?.connected ? 'good' : 'critical'}
          sub={status?.version ?? (status?.connected ? (status?.version_error ?? 'version not reported') : '--')} />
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
            empty="The switch is quiet -- no calls in progress"
            columns={[
              ...(isSuper
                ? [{ key: 'tenant', header: 'Account', render: (c: any) => c.tenant ?? `#${c.tenant_id}` }]
                : []),
              { key: 'from', header: 'From', render: (c: any) => <span className="tnum">{phone(c.caller)}</span> },
              { key: 'to', header: 'To', render: (c: any) => <span className="tnum">{phone(c.connected)}</span> },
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
                    {c.recording && (
                      <span title="Recording started from the portal">
                        <Badge tone="warning">recording</Badge>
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
                    {c.recording ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={stopRecording.isPending}
                        onClick={() => stopRecording.mutate(c)}
                      >
                        Stop recording
                      </Button>
                    ) : (
                      c.can_record && (
                        <Button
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
                    {canEdit && (
                      <Button size="sm" variant="ghost" onClick={() => hangup.mutate(c)}>
                        Hang up
                      </Button>
                    )}
                  </div>
                ),
              },
            ]}
          />
        )}
      </Card>

      <Card>
        <CardHeader title="Endpoint registrations" subtitle="Which phones are reachable" />
        <DataTable
          rows={registrations}
          rowKey={(r) => r.endpoint}
          dense
          paginate="registrations"
          empty="No endpoints provisioned"
          columns={[
            { key: 'ext', header: 'Extension', render: (r: any) => <span className="tnum font-medium">{r.extension}</span> },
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
            { key: 'ua', header: 'Device', render: (r: any) => <span className="text-xs">{r.user_agent || '--'}</span> },
            {
              key: 'contact', header: 'Contact',
              render: (r: any) => <code className="text-[11px] text-slate-500 dark:text-neutral-400">{r.contact || '--'}</code>,
            },
            {
              key: 'lat', header: 'Latency', align: 'right',
              render: (r: any) => <span className="tnum text-xs">{r.latency_ms ? `${r.latency_ms} ms` : '--'}</span>,
            },
          ]}
        />
      </Card>
    </>
  );
}
