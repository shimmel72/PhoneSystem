import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, download, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { put, useAction } from '../lib/hooks';
import { Button, Card, CardHeader, ErrorNote, Toggle } from './ui';

/**
 * The app for Microsoft Teams, under Settings → Integrations
 * (server/src/lib/teams-app.js, docs/teams.md). A tab in Teams where somebody
 * types a number and their own phone calls it. Nothing is shown until the
 * platform's owner has set it up.
 */

type Teams = { offered: false } | { offered: true; calling_on: boolean; problem: string; download: string };

const quiet = 'text-xs text-slate-500 dark:text-neutral-400';

export function TeamsAppCard({ params }: { params: Record<string, any> }) {
  const { data } = useQuery({ queryKey: ['connectors-teams', params], queryFn: () => api<Teams>(`/connectors/teams${qs(params)}`, { background: true }), retry: false });
  const [failed, setFailed] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  if (!data?.offered) return null;
  const get = () => {
    setFailed(null);
    setBusy(true);
    download(`/connectors/teams-app.zip${qs(params)}`, 'teams-app.zip').catch(setFailed).finally(() => setBusy(false));
  };
  return (
    <Card className="lg:col-span-2">
      <CardHeader title="Microsoft Teams" subtitle="A tab in Teams where people type a number, and their own phone calls it" />
      <div className="space-y-4 p-5 text-sm text-slate-700 dark:text-neutral-300">
        {data.problem && <p className="rounded-lg bg-amber-50 px-3 py-2 text-amber-900 dark:bg-amber-950/40 dark:text-amber-100">{data.problem}</p>}
        {!data.problem && !data.calling_on && (
          <p className="rounded-lg bg-amber-50 px-3 py-2 text-amber-900 dark:bg-amber-950/40 dark:text-amber-100">
            The tab connects to a person’s phone the way a browser does. Switch on <strong>Calling from web pages</strong> under Calls first, or nobody can connect it.
          </p>
        )}
        <ol className="list-decimal space-y-2 pl-5">
          <li>Download the app here. It has this portal’s name and address in it.</li>
          <li>In the Teams admin center open <strong>Teams apps → Manage apps</strong>, press <strong>Upload new app</strong> and choose the file.</li>
          <li>Under <strong>Teams apps → Setup policies</strong>, add it to the pinned apps of the people who should have it, or let them find it under <strong>Apps → Built for your org</strong>.</li>
          <li>Each person opens it and types a code. They make one under their own settings with <strong>Connect a browser</strong>; for somebody who has no page here, you make it under <strong>Calls → Calling from web pages</strong>.</li>
        </ol>
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="primary" needs="GET /api/connectors/teams-app.zip" disabled={busy} onClick={get}>Download the Teams app</Button>
        </div>
        <ErrorNote error={failed} />
        <p className={quiet}>
          The call is made on the person’s own desk phone or app, with its caller ID, limits and 911 address; Teams itself places nothing, and the tab has no sound. It never dials 911: that is dialled on the phone. Calls inside Teams to the telephone network are not part of this.
        </p>
      </div>
    </Card>
  );
}

type Mine = { account: boolean; on: boolean };

/**
 * "In a call" in Teams, for oneself: shown where the account has it on, and
 * switched off by the person if they would rather it were not.
 */
export function TeamsPresenceCard() {
  const { user } = useAuth();
  // Only a person on an account is ever shown in Teams: staff are not asked.
  const mine = Boolean(user && !user.is_staff && user.tenant_id);
  const { data } = useQuery({ queryKey: ['my-teams-presence'], queryFn: () => api<Mine>('/my/teams-presence', { background: true }), retry: false, enabled: mine });
  const save = useAction({
    request: (on: boolean) => put('/my/teams-presence', { on }),
    invalidate: [['my-teams-presence']],
    success: (d: Mine) => (d.on ? 'Teams shows “In a call” while you are on your phone' : 'Switched off. Teams is told nothing of your calls'),
  });
  if (!data?.account) return null;
  return (
    <Card>
      <CardHeader title="Microsoft Teams" subtitle="“In a call” in Teams while you are on one of your phones here" />
      <div className="space-y-3 p-5">
        <Toggle checked={data.on} label="Show “In a call” in Teams" disabled={save.isPending} onChange={(on) => save.mutate(on)} />
        <p className={quiet}>
          Teams is told only that you are in a call, for ten minutes at a time while it goes on, and nothing of whom it is with. Nothing is shown for calls with 911, 933, 988 or 711, or for an hour after anybody on your account has called 911.
        </p>
        <ErrorNote error={save.error} />
      </div>
    </Card>
  );
}
