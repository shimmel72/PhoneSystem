import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { relative } from '../lib/format';
import { post, useAction } from '../lib/hooks';
import {
  Badge, Button, Card, CardHeader, Column, DataTable, Input, LoadingBlock, PageHeader, StatusDot,
} from '../components/ui';
import { StatTile } from '../components/charts';
import { TestCallsCard } from '../components/test-calls';

type Jail = {
  name: string;
  enabled: boolean;
  currently_failed: number | null;
  total_failed: number | null;
  currently_banned: number | null;
  total_banned: number | null;
  files: string[];
};

type Ban = {
  ip: string;
  jail: string;
  banned_at: string | null;
  expires_at: string | null;
  permanent: boolean | null;
  count: number | null;
};

type Status = {
  available: boolean;
  source: 'fail2ban-client' | 'database' | null;
  reason: string | null;
  fix: string | null;
  jails: Jail[];
  bans: Ban[];
};

type WatchdogCheck = {
  id: string;
  name: string;
  level: 'ok' | 'warn' | 'fail' | 'skip';
  title: string;
  detail: string;
  impact: string;
  fix: string;
  since: string | null;
  alerted: boolean;
  // Older servers' results do not say.
  ignored?: boolean;
};

type WatchdogRoute = {
  route: 'email' | 'sms' | 'webhook' | 'ping';
  configured: boolean;
  to: string;
  why: string;
  last_ok_at: string | null;
  last_error: string;
  last_error_at: string | null;
};

type Watchdog = {
  status: 'working' | 'problems' | 'stale' | 'never' | 'unreadable' | 'not_installed';
  installed: boolean | null;
  headline: string;
  fix: string | null;
  ran_at: string | null;
  age_seconds: number | null;
  host: string;
  summary: { ok: number; warn: number; fail: number; skip: number };
  checks: WatchdogCheck[];
  routes: WatchdogRoute[];
  waiting_to_send: number;
};

const ROUTE_NAMES: Record<WatchdogRoute['route'], string> = {
  email: 'Email',
  sms: 'Text',
  webhook: 'Webhook',
  ping: 'Outside check',
};

/**
 * What the watchdog last found, and whether it is running at all.
 *
 * The watchdog is a timer on the server that checks the service every five
 * minutes and emails somebody when it breaks. This is the same list for
 * whoever is already here. The state worth shouting about is not a failed
 * check -- the watchdog has already sent that -- but the watchdog having
 * stopped or never been installed, because that is the one thing it cannot
 * tell anybody itself.
 *
 * Only what is wrong is listed. What is working is a count: nine green rows
 * would bury the one that matters.
 */
function WatchdogCard() {
  const { data } = useQuery({
    queryKey: ['watchdog'],
    queryFn: () => api<Watchdog>('/system/watchdog'),
    // It runs every five minutes; asking every minute keeps "4 minutes ago"
    // honest without pretending to be live.
    refetchInterval: 60_000,
  });
  // Nothing while it loads, and nothing if it cannot be asked: this card is
  // an addition to the page, and must not be what stops the bans showing.
  if (!data) return null;

  const stopped = data.status === 'stale' || data.status === 'never' || data.status === 'not_installed';
  const broken = data.checks.some((c) => c.level === 'fail');
  const tone = data.status === 'working' ? 'good' : stopped || broken ? 'critical' : 'warning';
  const wrong = data.checks.filter((c) => c.level === 'fail' || c.level === 'warn');
  const going = data.routes.filter((r) => r.route !== 'ping' && r.configured);
  const ping = data.routes.find((r) => r.route === 'ping');
  const failing = data.routes.filter((r) => r.configured && r.last_error);
  const { ok, skip } = data.summary;

  return (
    <Card className="mb-6">
      <CardHeader
        title="Watchdog"
        subtitle="Checks the service every five minutes and tells somebody when it breaks"
        action={
          <Badge tone={tone}>
            <StatusDot tone={tone} />
            {data.status === 'working'
              ? 'working'
              : data.status === 'problems'
                ? broken ? 'something is broken' : 'warnings'
                : data.status === 'unreadable' ? 'not known' : 'not running'}
          </Badge>
        }
      />
      <div className="space-y-3 p-5 text-sm">
        <p className="text-slate-700 dark:text-neutral-300">{data.headline}</p>
        {data.status !== 'problems' && data.fix && (
          <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs text-slate-700 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-300">
            {data.fix}
          </p>
        )}

        {wrong.map((c) => (
          <div key={c.id} className="rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={c.level === 'fail' ? 'critical' : 'warning'}>{c.level === 'fail' ? 'broken' : 'warning'}</Badge>
              <span className="font-medium text-slate-900 dark:text-neutral-100">{c.title || c.name}</span>
              {c.since && (
                <span className="text-xs text-slate-500 dark:text-neutral-400" title={c.since}>
                  since {relative(c.since)}
                  {c.ignored ? ' · never alerted (WATCHDOG_IGNORE)' : c.alerted ? ' · alert sent' : ' · no alert sent yet'}
                </span>
              )}
            </div>
            <p className="mt-2 text-slate-600 dark:text-neutral-400">{c.detail}</p>
            {c.impact && <p className="mt-1 text-slate-600 dark:text-neutral-400">For customers: {c.impact}</p>}
            {c.fix && (
              <p className="mt-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs text-slate-700 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-300">
                {c.fix}
              </p>
            )}
          </div>
        ))}

        {data.ran_at && (
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            <span title={data.ran_at}>Last run {relative(data.ran_at)}</span>
            {data.host ? ` on ${data.host}` : ''}: {ok} working
            {skip ? `, ${skip} could not be checked on this server` : ''}.{' '}
            {going.length
              ? `Alerts go by ${going.map((r) => `${ROUTE_NAMES[r.route].toLowerCase()}${r.to ? ` (${r.to})` : ''}`).join(', ')}.`
              : 'Alerts go nowhere: no address is set, so nobody is told. Set ALERT_EMAIL in server/.env.'}{' '}
            {ping?.configured
              ? 'An outside check is told after every healthy run.'
              : 'No outside check is set, so if this whole server dies nothing will tell you.'}
          </p>
        )}
        {failing.map((r) => (
          <p key={r.route} className="text-xs text-amber-700 dark:text-amber-400">
            {ROUTE_NAMES[r.route]} did not go through{r.last_error_at ? ` (${relative(r.last_error_at)})` : ''}: {r.last_error}
          </p>
        ))}
        {data.waiting_to_send > 0 && (
          <p className="text-xs text-amber-700 dark:text-amber-400">
            {data.waiting_to_send} alert{data.waiting_to_send === 1 ? ' is' : 's are'} waiting to be sent again on the next run.
          </p>
        )}
      </div>
    </Card>
  );
}

/**
 * What is currently being blocked at the network edge.
 *
 * Platform operator only: one jail protects the whole switch, and the banned
 * list is a running account of who is attacking the platform.
 *
 * The thing worth seeing here is not the ban count. It is whether the jail is
 * running at all — a fail2ban that is installed but whose filter matches
 * nothing looks exactly like a quiet night, and the only way to tell them
 * apart is that a switch on a public address is never quiet.
 */
export function Security() {
  // Held here rather than in the URL: this list changes under you every
  // fifteen seconds, so a shared link to a filtered view would show somebody
  // else a different set of rows and mean nothing.
  const [search, setSearch] = useState('');

  const { data, isLoading } = useQuery({
    queryKey: ['security-bans'],
    queryFn: () => api<Status>('/system/security/bans'),
    // Bans come and go on their own; this is a live view or it is misleading.
    refetchInterval: 15_000,
  });

  const jails = data?.jails ?? [];
  const bans = data?.bans ?? [];
  const active = jails.filter((j) => j.enabled);

  /**
   * Which rows to show.
   *
   * Substring rather than prefix, on the address and the jail both. The two
   * questions asked of this table are "is this address banned" and "what has
   * this jail caught", and a substring answers a third that matters as much:
   * typing 203.0.113 finds the whole /24, which is how a scan looks when it
   * comes from one network rather than one host.
   */
  const query = search.trim().toLowerCase();
  const shown = query
    ? bans.filter((b) => b.ip.toLowerCase().includes(query) || b.jail.toLowerCase().includes(query))
    : bans;
  const banned = jails.reduce((sum, j) => sum + (j.currently_banned ?? 0), 0);

  const jailColumns: Column<Jail>[] = [
    {
      key: 'name',
      header: 'Jail',
      render: (j) => <span className="font-medium text-slate-900 dark:text-neutral-100">{j.name}</span>,
    },
    {
      key: 'state',
      header: 'State',
      render: (j) => (
        <Badge tone={j.enabled ? 'good' : 'neutral'}>
          <StatusDot tone={j.enabled ? 'good' : 'neutral'} />
          {j.enabled ? 'running' : 'stopped'}
        </Badge>
      ),
    },
    {
      key: 'banned',
      header: 'Banned now',
      align: 'right',
      render: (j) => <span className="tnum">{j.currently_banned ?? '—'}</span>,
    },
    {
      key: 'failed',
      header: 'Failures seen',
      align: 'right',
      // Null rather than zero when read from the database: fail2ban keeps
      // these counters in memory, and showing 0 would claim it has seen
      // nothing when the truth is that we cannot see them from here.
      render: (j) => (
        <span className="tnum" title={j.total_failed === null ? 'Not available when read from the database' : undefined}>
          {j.total_failed ?? '—'}
        </span>
      ),
    },
    {
      key: 'files',
      header: 'Watching',
      render: (j) => (
        <span className="text-xs text-slate-500 dark:text-neutral-400">
          {j.files.length ? j.files.join(', ') : '—'}
        </span>
      ),
    },
  ];

  // Lifting a ban is the platform operator's decision about the whole switch,
  // so the list refreshes from the source afterwards rather than assuming it
  // worked -- the server can only report what fail2ban actually did.
  const lift = useAction({
    request: (ip: string) => post('/system/security/unban', { ip }),
    invalidate: [['security-bans']],
    success: 'Ban lifted',
  });

  const banColumns: Column<Ban>[] = [
    {
      key: 'ip',
      header: 'Address',
      render: (b) => <span className="tnum font-medium text-slate-900 dark:text-neutral-100">{b.ip}</span>,
    },
    { key: 'jail', header: 'Jail', render: (b) => <span className="text-xs">{b.jail}</span> },
    {
      key: 'since',
      header: 'Banned',
      render: (b) => (
        <span className="text-xs" title={b.banned_at ?? undefined}>
          {b.banned_at ? relative(b.banned_at) : '—'}
        </span>
      ),
    },
    {
      key: 'until',
      header: 'Until',
      render: (b) =>
        b.permanent ? (
          <Badge tone="critical">permanent</Badge>
        ) : (
          <span className="text-xs" title={b.expires_at ?? undefined}>
            {b.expires_at ? relative(b.expires_at) : '—'}
          </span>
        ),
    },
    {
      key: 'count',
      header: 'Offences',
      align: 'right',
      // A repeat offender is the interesting row: most scanners rotate
      // addresses and are never seen twice.
      render: (b) => (
        <span className="tnum">
          {b.count ?? '—'}
          {(b.count ?? 0) > 1 ? <span className="ml-1 text-amber-600 dark:text-amber-400">repeat</span> : null}
        </span>
      ),
    },
    {
      key: 'unban',
      header: '',
      align: 'right',
      // Confirmed, because this is the one control on this page that makes the
      // platform less safe. The address is in the prompt so somebody who
      // clicked the wrong row sees it before it happens rather than after.
      render: (b) => (
        <Button needs="POST /api/system/security/unban"
          size="sm"
          disabled={lift.isPending}
          onClick={() =>
            confirm(`Let ${b.ip} back in? It was banned for attacking the switch.`) &&
            lift.mutate(b.ip)
          }
        >
          Unban
        </Button>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Security"
        subtitle="What fail2ban is blocking at the edge of this switch"
      />

      <WatchdogCard />

      <TestCallsCard />

      {isLoading ? (
        <LoadingBlock />
      ) : !data?.available ? (
        <Card className="p-5">
          <div className="flex items-start gap-3">
            <StatusDot tone="warning" />
            <div className="space-y-2">
              <p className="font-medium text-slate-900 dark:text-neutral-100">
                fail2ban cannot be read from here
              </p>
              <p className="text-sm text-slate-600 dark:text-neutral-400">{data?.reason}</p>
              {data?.fix && (
                <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs text-slate-700 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-300">
                  {data.fix}
                </p>
              )}
              {/* Said explicitly, because an empty screen would otherwise read
                  as "nothing is attacking us" -- which on a public address is
                  never the answer. */}
              <p className="text-xs text-slate-500 dark:text-neutral-400">
                This is not the same as no attacks. It means the portal cannot see whether anything
                is being blocked.
              </p>
            </div>
          </div>
        </Card>
      ) : (
        <>
          <div className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4">
            <StatTile
              label="Jails running"
              value={`${active.length}/${jails.length}`}
              tone={active.length ? 'good' : 'critical'}
              sub={active.length ? 'Watching the security log' : 'Nothing is being blocked'}
            />
            <StatTile label="Addresses blocked" value={String(banned)} sub="Right now" />
            <StatTile
              label="Read from"
              value={data.source === 'database' ? 'state file' : 'fail2ban'}
              sub={
                data.source === 'database'
                  ? 'Live counters are not visible this way'
                  : 'Asked directly'
              }
            />
          </div>

          <Card className="mb-6">
            <CardHeader
              title="Jails"
              subtitle="A jail watches a log and blocks the addresses that keep failing"
            />
            <DataTable
              columns={jailColumns}
              rows={jails}
              rowKey={(j) => j.name}
              empty="No jails are configured — nothing is being blocked"
            />
          </Card>

          <Card>
            <CardHeader
              title="Blocked now"
              // The count follows the filter. Leaving the total under a
              // filtered table states a number that is not what is on screen,
              // and on this page that number is the answer to "how bad is it".
              subtitle={
                query
                  ? `${shown.length} of ${bans.length} shown`
                  : `${bans.length} address${bans.length === 1 ? '' : 'es'} currently refused at the firewall`
              }
              // Boxed at a fixed width rather than sized by a class on the
              // input itself: Input carries w-full, and which of w-full and
              // w-56 wins is decided by the order the two land in the
              // generated stylesheet, not by the order they are written here.
              // w-full won, the field filled the header, and the title beside
              // it truncated to "Blocked ...".
              action={
                <div className="w-56 shrink-0">
                  <Input
                    placeholder="Search address or jail"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                </div>
              }
            />
            <DataTable
              columns={banColumns}
              rows={shown}
              rowKey={(b) => `${b.jail}:${b.ip}`}
              paginate="bans"
              // Two different facts, and saying the wrong one here is worse
              // than on most screens: an operator who searches for an address
              // and reads "nothing is blocked" concludes the switch is not
              // being attacked, when all they have found is that this
              // particular address is not among the ones that are.
              empty={
                query
                  ? `No banned address or jail matches "${search.trim()}"`
                  : 'Nothing is blocked at the moment'
              }
            />
          </Card>
        </>
      )}
    </>
  );
}
