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
        <StatTile label="Asterisk" value={status?.connected ? 'Connected' : 'Down'}
          tone={status?.connected ? 'good' : 'critical'} sub={status?.version ?? '--'} />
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
                  <Badge tone={statusTone(c.state)}>
                    <StatusDot tone={statusTone(c.state)} />
                    {c.state}
                  </Badge>
                ),
              },
              { key: 'dur', header: 'Duration', align: 'right', render: (c: any) => <span className="tnum">{duration(c.duration)}</span> },
              {
                key: 'channel', header: 'Channel',
                render: (c: any) => <code className="text-[11px] text-slate-500 dark:text-neutral-400">{c.channel}</code>,
              },
              ...(canEdit
                ? [
                    {
                      key: 'act', header: '', align: 'right' as const,
                      render: (c: any) => (
                        <Button size="sm" variant="ghost" onClick={() => hangup.mutate(c)}>
                          Hang up
                        </Button>
                      ),
                    },
                  ]
                : []),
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
