import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { dateTime } from '../lib/format';
import { del, fieldErrors, post, put, useAction } from '../lib/hooks';
import { PRESENCE } from '../lib/presence';
import { Badge, Button, Card, CardHeader, ErrorNote, Field, Input, Toggle } from './ui';

/**
 * A person's own calendar, for "In a meeting" beside their name
 * (server/src/services/calendars.js), and an account's own Google app for it.
 */

type Calendar = {
  id: number; provider: string; service: string; name: string; status: 'ok' | 'reconnect'; status_reason: string;
  connected_at: string; last_ok_at: string | null; busy_now: boolean;
};
type Mine = { available: boolean; why: string; services: { id: string; name: string }[]; connections: Calendar[] };

const MINE = ['my-calendars'];
const quiet = 'text-xs text-slate-500 dark:text-neutral-400';

/** What this window was given when Connect was pressed: in no address, good once. */
const SECRET = 'calendar.secret';
const SENT_TO = 'calendar.service';
const kept = (key: string) => {
  try {
    const v = sessionStorage.getItem(key) ?? '';
    sessionStorage.removeItem(key);
    return v;
  } catch {
    return '';
  }
};

async function goTo(provider: string, name: string) {
  const { url, back_to, window_secret } = await post('/my/calendars', { provider }) as { url: string; back_to: string; window_secret: string };
  const home = new URL(back_to).origin;
  if (home !== window.location.origin) throw new Error(`You are using the portal at another address than its own. Open ${home}, sign in there, and connect your calendar from there.`);
  try {
    sessionStorage.setItem(SECRET, window_secret);
    sessionStorage.setItem(SENT_TO, name);
  } catch {
    throw new Error('This browser does not let the portal keep anything, so it could not finish. Allow it to store data for this page, or use another browser.');
  }
  window.location.href = url;
}

const errorOf = (why: string, service: string) => ({
  expired: 'That took too long, or the page was opened twice. Press Connect again.',
  other_browser: 'Nothing was connected: it was not finished in the window it was started in. Press Connect again here, and stay in this window.',
  refused: `Nothing was connected: it was not allowed in ${service}.`,
  not_allowed: 'Nothing was connected: your login may not do that any more.',
  off: 'Calendars are not available at the moment.',
  failed: `${service} did not complete it. Try again, and if it stays that way tell your administrator.`,
}[why] ?? 'Nothing was connected. Press Connect again.');

const reasonOf = (why: string, service: string) => ({
  signed_out: `${service} no longer lets the portal read it: it was taken away there, or ran out.`,
  no_permission: `${service} no longer gives the portal what it needs.`,
  other_app: 'Your account changed the app calendars are read with.',
}[why] ?? `${service} no longer lets the portal read it.`);

/** For oneself: connect, see whether it says busy, take it away. */
export function CalendarsCard() {
  const qc = useQueryClient();
  const [address, setAddress] = useSearchParams();
  const { user } = useAuth();
  // Only a person on an account has a calendar here: the platform's and a
  // provider's staff are refused, and are not asked for one on every page.
  const mine = Boolean(user && !user.is_staff && user.tenant_id);
  const { data } = useQuery({ queryKey: MINE, queryFn: () => api<Mine>('/my/calendars', { background: true }), retry: false, enabled: mine });
  const [note, setNote] = useState<{ tone: 'good' | 'bad'; text: string } | null>(null);
  const [problem, setProblem] = useState<unknown>(null);
  const finish = address.get('calendar_finish');
  const failed = address.get('calendar_error');
  const begun = useRef<string | null>(null);
  const without = (...keys: string[]) => {
    const next = new URLSearchParams(address);
    keys.forEach((k) => next.delete(k));
    setAddress(next, { replace: true });
  };
  useEffect(() => {
    if (!finish || begun.current === finish) return;
    begun.current = finish;
    // Out of the address first: it is good once.
    without('calendar_finish');
    const service = kept(SENT_TO) || 'Your calendar';
    post('/my/calendars/finish', { finish, window_secret: kept(SECRET) }).then((r: { calendar_error?: string }) => {
      setNote(r.calendar_error ? { tone: 'bad', text: errorOf(r.calendar_error, service) } : { tone: 'good', text: `${service} is connected. “In a meeting” shows beside your name while it says you are busy.` });
      qc.invalidateQueries({ queryKey: MINE });
      qc.invalidateQueries({ queryKey: PRESENCE });
    }, (err) => setProblem(err instanceof ApiError ? err : new Error('The portal did not answer. If your calendar is not listed in a minute, press Connect again.')));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [finish]);
  useEffect(() => {
    if (!failed) return;
    setNote({ tone: 'bad', text: errorOf(failed, kept(SENT_TO) || 'Your calendar') });
    kept(SECRET);
    without('calendar_error');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [failed]);
  const connect = useAction({ request: ({ id, name }: { id: string; name: string }) => goTo(id, name) });
  const remove = useAction({
    request: (c: Calendar) => del(`/my/calendars/${c.id}`),
    invalidate: [MINE, PRESENCE],
    success: (_d, c) => `${c.service} disconnected. Nothing more is read from it`,
  });
  // Nothing is said of it where nobody can connect one.
  if (!data || (!data.services.length && !data.connections.length)) return note || problem ? <div>{note && <p>{note.text}</p>}<ErrorNote error={problem} /></div> : null;
  const have = new Set(data.connections.map((c) => c.provider));

  return (
    <Card>
      <CardHeader title="Your calendar" subtitle="“In a meeting” beside your name while your calendar says you are busy" />
      <div className="space-y-4 p-5">
        {note && (
          <p role="status" className={note.tone === 'good' ? 'rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200' : 'rounded-lg bg-red-50 px-3 py-2 text-sm text-red-900 dark:bg-red-950/40 dark:text-red-200'}>
            {note.text}
          </p>
        )}
        <ErrorNote error={problem ?? connect.error ?? remove.error} />
        {!data.available && <p className="text-sm text-amber-800 dark:text-amber-300">{data.why} Nothing is read from your calendar meanwhile.</p>}
        {data.connections.map((c) => (
          <div key={c.id} className="space-y-2 rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-slate-900 dark:text-neutral-100">{c.service}</span>
              {c.name && <span className="min-w-0 break-all text-sm text-slate-600 dark:text-neutral-300">{c.name}</span>}
              {c.status === 'ok' && c.busy_now && <Badge tone="info">In a meeting now</Badge>}
              {c.status === 'reconnect' && <Badge tone="warning">Connect again</Badge>}
            </div>
            <p className={quiet}>
              {c.status === 'reconnect'
                ? `${reasonOf(c.status_reason, c.service)} Nothing is shown from it until it is connected again.`
                : c.last_ok_at ? `Read every ten minutes. Last read ${dateTime(c.last_ok_at)}.` : 'Read every ten minutes. Not read yet.'}
            </p>
            <div className="flex flex-wrap gap-2">
              {c.status === 'reconnect' && data.services.some((s) => s.id === c.provider) && (
                <Button size="sm" variant="primary" disabled={connect.isPending} onClick={() => connect.mutate({ id: c.provider, name: c.service })}>Connect again</Button>
              )}
              <Button size="sm" variant="danger" disabled={remove.isPending} onClick={() => remove.mutate(c)}>Disconnect</Button>
            </div>
          </div>
        ))}
        {data.available && data.services.some((s) => !have.has(s.id)) && (
          <div className="flex flex-wrap gap-2">
            {data.services.filter((s) => !have.has(s.id)).map((s) => (
              <Button key={s.id} variant={data.connections.length ? 'secondary' : 'primary'} disabled={connect.isPending} onClick={() => connect.mutate({ id: s.id, name: s.name })}>Connect {s.name}</Button>
            ))}
          </div>
        )}
        <p className={quiet}>
          Only when you are busy is read, for the next day: not what a meeting is called, where it is or who is in it. Tentative, free, out-of-office and all-day entries are left out. It changes what your colleagues see beside your name and nothing else: your phones ring as they did, and do not disturb, a call and 911 are not affected.
        </p>
      </div>
    </Card>
  );
}

type OwnApp = { provider: string; name: string; enabled: boolean; client_id: string; has_secret: boolean; platform: boolean; people: number };
type OwnApps = { can_change: boolean; redirect_address: string; apps: OwnApp[] };

/**
 * An account on Google Workspace can have its people's calendars read with an
 * app of its own, which Google does not have to check. For its administrators.
 */
export function OwnCalendarAppCard({ params }: { params: Record<string, any> }) {
  const query = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)])).toString();
  const { data } = useQuery({ queryKey: ['calendar-apps', params], queryFn: () => api<OwnApps>(`/connectors/calendar-apps${query ? `?${query}` : ''}`, { background: true }), retry: false });
  const app = data?.apps.find((a) => a.provider === 'google_calendar');
  const [clientId, setClientId] = useState<string | null>(null);
  const [secret, setSecret] = useState('');
  const save = useAction({
    request: (enabled: boolean) => put('/connectors/calendar-apps/google_calendar', { enabled, client_id: (clientId ?? app?.client_id ?? '').trim(), ...(secret.trim() && { client_secret: secret.trim() }) }),
    invalidate: [['calendar-apps']],
    success: (d: OwnApp) => (d.enabled ? 'Your people’s Google calendars are read with your own app' : 'Your own app is switched off'),
    onDone: () => setSecret(''),
  });
  if (!data || !app || (!data.can_change && !app.enabled)) return null;
  const errors = fieldErrors(save.error);
  return (
    <Card>
      <CardHeader title="Your own Google app for calendars" subtitle="For an account on Google Workspace: “In a meeting” from your people’s Google calendars, with an app of your own" />
      <div className="space-y-3 p-5">
        <p className={quiet}>
          {app.platform ? 'Your provider’s app is offered already. Yours is used instead where it is on.' : 'Your provider offers no Google app, so your people can connect Google Calendar only with yours.'}{' '}
          In Google Cloud make an OAuth client of type <em>Web application</em> in a project whose consent screen is <em>Internal</em>, with the Google Calendar API, the scope <code>calendar.freebusy</code> and this redirect address:
        </p>
        <p className="break-all rounded bg-slate-50 px-2 py-1 font-mono text-xs dark:bg-neutral-900">{data.redirect_address || 'This portal has not been told its own address yet. Ask your provider.'}</p>
        {data.can_change ? (
          <>
            <Field label="Client ID" error={errors.client_id}>
              <Input value={clientId ?? app.client_id} placeholder="123456789012-abc.apps.googleusercontent.com" autoCapitalize="none" spellCheck={false} onChange={(e) => setClientId(e.target.value)} />
            </Field>
            <Field label="Client secret" error={errors.client_secret} hint={app.has_secret ? 'Saved. Leave empty to keep it' : undefined}>
              <Input type="password" value={secret} autoComplete="off" onChange={(e) => setSecret(e.target.value)} />
            </Field>
            <Toggle checked={app.enabled} label="Read my people’s Google calendars with this app" disabled={save.isPending} onChange={(on) => save.mutate(on)} />
            <ErrorNote error={save.error && !Object.keys(errors).length ? save.error : null} />
          </>
        ) : (
          <p className="text-sm">On, with client ID <code className="break-all">{app.client_id}</code>.</p>
        )}
        {app.people > 0 && <p className={quiet}>{app.people === 1 ? 'One person has' : `${app.people} people have`} connected Google Calendar. Changing the app means they connect it again.</p>}
      </div>
    </Card>
  );
}
