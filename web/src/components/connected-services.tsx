import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, qs, untilSignedOut } from '../lib/api';
import { dateTime, number, phone } from '../lib/format';
import { may } from '../lib/may';
import { del, fieldErrors, post, put, useAction } from '../lib/hooks';
import { Badge, Button, Card, CardHeader, ErrorNote, Field, Input, Toggle, cx } from './ui';

/**
 * Connected services (Settings → Integrations): a Slack channel that is told
 * when somebody could not reach the account. And, under System, where the
 * platform's owner registers this portal at each service.
 */

type Lines = { dids: number[]; extensions: number[] };
type Connection = {
  id: number; provider: string; service: string; name: string; company: string; events: string[]; lines: Lines | null;
  status: 'ok' | 'off' | 'stopped'; status_reason: string; status_at: string | null; waiting: number; not_answering: boolean; dropped: number;
  last_ok_at: string | null; connected_by: string; created_at: string;
};
type Service = { id: string; name: string; max: number; by_approval: boolean };
type Choice = { id: number; number: string; name: string };
type Data = {
  available: boolean; checked: boolean; can_connect: boolean; services: Service[]; connections: Connection[];
  notices: { key: string; label: string; hint: string }[];
  lines: { dids: Choice[]; extensions: Choice[] };
};
type Sent = { id: number; kind: string; status: string; attempts: number; reason: string; created_at: string; can_retry: number };

const quiet = 'text-xs text-slate-500 dark:text-neutral-400';
const link = 'text-brand-600 hover:underline dark:text-brand-400';

/** What went wrong on the way back from the service, by the word in the address. */
const ERRORS: Record<string, string> = {
  expired: 'That took too long, or the page was opened twice. Press Connect again.',
  other_browser: 'It was finished in another browser than it was started in. Press Connect again here.',
  refused: 'Nothing was connected: it was not approved in Slack.',
  not_allowed: 'Nothing was connected: your login may not do that any more.',
  off: 'This is not available at the moment.',
  full: 'There is no room for another channel. Disconnect one you no longer use first.',
  failed: 'Slack did not complete it. Try again, and if it stays that way tell your provider.',
};
const REASONS: Record<string, string> = {
  gone: 'the channel is gone, or the app may not post there any more',
  refused: 'Slack would not take it',
  no_answer: 'Slack did not answer',
  busy: 'Slack asked for a pause. Try again in a minute',
  stopped: 'the connection had stopped',
  too_old: 'it was more than three days late',
  not_wanted: 'it was switched off before it was sent',
  health: 'the account holds health information',
  closed: 'the account is not in service',
  unchecked: 'the account has not been checked yet',
};

export function ConnectedServicesCard({ params }: { params: Record<string, any> }) {
  const key = ['connectors', params];
  const [address, setAddress] = useSearchParams();
  const { data, error } = useQuery({ queryKey: key, queryFn: () => api<Data>(`/connectors${qs(params)}`, { background: true }), refetchInterval: untilSignedOut(30_000) });
  const failed = address.get('connect_error');
  const made = address.get('connected');
  if (error) return <ErrorNote error={error} />;
  // Nothing is said of a service the provider has not set up.
  if (!data || (!data.connections.length && (!data.services.length || !data.available || !data.checked))) return null;
  const read = () => setAddress({ tab: 'integrations' }, { replace: true });

  return (
    <Card className="lg:col-span-2">
      <CardHeader title="Connected services" subtitle="Have a Slack channel told when somebody rang and nobody was there, or left a message." />
      <div className="space-y-4 p-5">
        {(failed || made) && (
          <div
            role="status"
            className={cx(
              'flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-sm',
              failed
                ? 'border-red-300 bg-red-50 text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200'
                : 'border-emerald-300 bg-emerald-50 text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200',
            )}
          >
            {failed ? ERRORS[failed] ?? ERRORS.failed : 'Connected. Send a test to see it arrive, and choose below what it is told.'}
            <Button size="sm" variant="ghost" onClick={read}>OK</Button>
          </div>
        )}
        {!data.available && <p className="text-sm text-slate-600 dark:text-neutral-300">Nothing is sent any more: this account holds health information.</p>}
        {data.connections.map((c) => (
          <ConnectionRow key={c.id} c={c} data={data} params={params} queryKey={key} />
        ))}
        {data.available && data.checked && (data.can_connect
          ? data.services.map((s) => <Connect key={s.id} service={s} count={data.connections.filter((c) => c.provider === s.id).length} params={params} queryKey={key} />)
          : <p className={quiet}>Connected by the account's own administrators.{may('DELETE /api/connectors/:id') && data.connections.length > 0 && ' You can disconnect one here.'}</p>)}
      </div>
    </Card>
  );
}

function Connect({ service, count, params, queryKey }: { service: Service; count: number; params: Record<string, any>; queryKey: any[] }) {
  const [paste, setPaste] = useState(false);
  const [form, setForm] = useState({ name: '', webhook_secret: '' });
  const start = useAction({
    request: () => post(`/connectors/${service.id}/start${qs(params)}`),
    onDone: (d: any) => { window.location.href = d.url; },
  });
  const save = useAction({
    request: () => post(`/connectors/${service.id}/address${qs(params)}`, form),
    invalidate: [queryKey],
    success: 'Connected. Send a test to see it arrive.',
    onDone: () => { setForm({ name: '', webhook_secret: '' }); setPaste(false); },
  });
  const wrong = fieldErrors(save.error);
  if (count >= service.max) return <p className={quiet}>An account can have {service.max} {service.name} channels. Disconnect one to connect another.</p>;
  const pasting = paste || !service.by_approval;
  return (
    <div className="space-y-3 rounded-lg border border-dashed border-slate-300 p-3 dark:border-neutral-700">
      <p className="text-sm text-slate-600 dark:text-neutral-300">
        {service.name} is then told who rang, on which number and when. That is kept by {service.name} under your own agreement with them, and cannot be deleted there from here. Calls to and from 911, 933, 988 and 711 are never told.
      </p>
      {service.by_approval && (
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="primary" disabled={start.isPending || start.isSuccess} onClick={() => start.mutate(undefined)}>
            {count ? 'Connect another channel' : `Connect ${service.name}`}
          </Button>
          {!paste && <button type="button" className={cx('text-sm', link)} onClick={() => setPaste(true)}>or paste an incoming webhook address</button>}
        </div>
      )}
      {pasting && (
        <form className="grid gap-3 sm:grid-cols-[1fr_2fr_auto] sm:items-start" onSubmit={(e) => { e.preventDefault(); save.mutate(undefined); }}>
          <Field label="Channel" error={wrong.name} hint="So you know which one it is">
            <Input value={form.name} placeholder="#front-desk" onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </Field>
          <Field label="Incoming webhook address" error={wrong.webhook_secret} hint="From your own app in Slack. It is a secret, and not shown again">
            <Input type="password" autoComplete="off" value={form.webhook_secret} placeholder="https://hooks.slack.com/services/…" onChange={(e) => setForm({ ...form, webhook_secret: e.target.value })} />
          </Field>
          <Button type="submit" className="sm:mt-6" disabled={!form.name.trim() || !form.webhook_secret.trim() || save.isPending}>Add</Button>
        </form>
      )}
      {(start.error || save.error) && <ErrorNote error={start.error ?? save.error} />}
    </div>
  );
}

function ConnectionRow({ c, data, params, queryKey }: { c: Connection; data: Data; params: Record<string, any>; queryKey: any[] }) {
  const [open, setOpen] = useState<'settings' | 'activity' | null>(null);
  const base = `/connectors/${c.id}`;
  const activityKey = ['connector-activity', c.id, params];
  const test = useAction({
    request: () => post(`${base}/test${qs(params)}`),
    invalidate: [queryKey, activityKey],
    success: (d: Sent) => (d.status === 'done' ? `Test sent to ${c.name}` : `The test did not arrive: ${REASONS[d.reason] ?? 'try again in a moment'}.`),
    tone: (d: Sent) => (d.status === 'done' ? 'good' : 'critical'),
  });
  const remove = useAction({ request: () => del(`${base}${qs(params)}`), invalidate: [queryKey], success: 'Disconnected. Nothing more is sent.' });
  const told = data.notices.filter((n) => c.events.includes(n.key)).map((n) => n.label.toLowerCase());
  const chosen = c.lines ? c.lines.dids.length + c.lines.extensions.length : 0;
  const toggle = (what: 'settings' | 'activity') => setOpen(open === what ? null : what);

  return (
    <div className="rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium break-words text-slate-800 dark:text-neutral-100">{c.service}: {c.name}</span>
        {c.company && <span className={quiet}>{c.company}</span>}
        <Badge tone={c.status === 'stopped' ? 'critical' : c.status === 'off' ? 'neutral' : c.not_answering ? 'warning' : 'good'}>
          {c.status === 'stopped' ? 'Stopped' : c.status === 'off' ? 'Off' : c.not_answering ? 'Not answering' : 'On'}
        </Badge>
      </div>
      <p className={cx('mt-1', quiet)}>
        {told.length ? `Told of ${told.join(', ')}${c.lines ? `, for ${number(chosen)} chosen number${chosen === 1 ? '' : 's'} or line${chosen === 1 ? '' : 's'}` : ''}. ` : 'Told of nothing: choose below what it is told. '}
        Connected by {c.connected_by} on {dateTime(c.created_at)}.{c.last_ok_at ? ` Last sent ${dateTime(c.last_ok_at)}.` : ''}
      </p>
      {c.status === 'stopped' && (
        <p className="mt-1 text-sm text-red-700 dark:text-red-300">
          Stopped {dateTime(c.status_at)}: {REASONS[c.status_reason] ?? REASONS.gone}. Connect it again, or if you have mended it in {c.service}, send a test: when it arrives, notices go on from then.
        </p>
      )}
      {c.status === 'off' && <p className={cx('mt-1', quiet)}>Your provider has switched {c.service} off. Nothing is sent until it is on again.</p>}
      {c.status === 'ok' && c.not_answering && (
        <p className="mt-1 text-sm text-amber-800 dark:text-amber-300">{c.service} is not answering. {number(c.waiting)} waiting, for up to three days.</p>
      )}
      {c.dropped > 0 && <p className="mt-1 text-sm text-amber-800 dark:text-amber-300">{number(c.dropped)} not kept, because too many were waiting.</p>}
      <div className="mt-2 flex flex-wrap gap-2">
        {data.can_connect && (
          <>
            {data.available && data.checked && c.status !== 'off' && <Button size="sm" disabled={test.isPending} onClick={() => test.mutate(undefined)}>Send a test</Button>}
            <Button size="sm" onClick={() => toggle('settings')}>{open === 'settings' ? 'Cancel' : 'What it is told'}</Button>
            <Button size="sm" onClick={() => toggle('activity')}>{open === 'activity' ? 'Hide' : 'Recently sent'}</Button>
          </>
        )}
        <Button needs="DELETE /api/connectors/:id" size="sm" variant="danger" disabled={remove.isPending} onClick={() => confirm(`Disconnect ${c.name}? What is waiting is not sent. Messages already in ${c.service} stay there.`) && remove.mutate(undefined)}>
          Disconnect
        </Button>
      </div>
      {open === 'settings' && <Told c={c} data={data} params={params} queryKey={queryKey} onDone={() => setOpen(null)} />}
      {open === 'activity' && <Activity c={c} params={params} queryKey={activityKey} />}
    </div>
  );
}

/** What a channel is told, and for which numbers and lines. */
function Told({ c, data, params, queryKey, onDone }: { c: Connection; data: Data; params: Record<string, any>; queryKey: any[]; onDone: () => void }) {
  const [events, setEvents] = useState(c.events);
  const [some, setSome] = useState(Boolean(c.lines));
  // One that has left the account since is not in the list, and cannot be unticked: leave it out.
  const [lines, setLines] = useState<Lines>({
    dids: c.lines?.dids.filter((id) => data.lines.dids.some((d) => d.id === id)) ?? [],
    extensions: c.lines?.extensions.filter((id) => data.lines.extensions.some((e) => e.id === id)) ?? [],
  });
  const save = useAction({
    request: () => put(`/connectors/${c.id}${qs(params)}`, { events, lines: some ? lines : null }),
    invalidate: [queryKey], success: 'Saved', onDone,
  });
  const lists: { key: keyof Lines; title: string; all: Choice[]; shown: (x: Choice) => string }[] = [
    { key: 'dids', title: 'Numbers people ring, text or fax', all: data.lines.dids, shown: (d) => phone(d.number) },
    { key: 'extensions', title: 'Lines that ring, and their voicemail', all: data.lines.extensions, shown: (e) => e.number },
  ];
  const radio = 'flex items-center gap-2 text-sm text-slate-700 dark:text-neutral-300 [@media(pointer:coarse)]:min-h-11';
  return (
    <form className="mt-3 space-y-4 border-t border-slate-100 pt-3 dark:border-neutral-800" onSubmit={(e) => { e.preventDefault(); save.mutate(undefined); }}>
      <div className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
        {data.notices.map((n) => (
          <div key={n.key}>
            <Toggle checked={events.includes(n.key)} label={n.label} onChange={(v) => setEvents(v ? [...events, n.key] : events.filter((k) => k !== n.key))} />
            <p className={cx('mt-0.5 pl-[2.875rem]', quiet)}>{n.hint}</p>
          </div>
        ))}
      </div>
      <fieldset className="space-y-2">
        <legend className="mb-1 text-xs font-medium text-slate-600 dark:text-neutral-300">For which</legend>
        <label className={radio}><input type="radio" name={`lines-${c.id}`} checked={!some} onChange={() => setSome(false)} /> Every number and line, new ones too</label>
        <label className={radio}><input type="radio" name={`lines-${c.id}`} checked={some} onChange={() => setSome(true)} /> Only these</label>
        {some && (
          <div className="grid gap-4 sm:grid-cols-2">
            {lists.map((list) => (
              <fieldset key={list.key} className="min-w-0">
                <legend className={cx('mb-1', quiet)}>{list.title}</legend>
                <div className="max-h-56 overflow-y-auto rounded-lg border border-slate-200 p-2 dark:border-neutral-800">
                  {list.all.map((x) => (
                    <label key={x.id} className="flex items-start gap-2 rounded px-1 py-1 text-sm text-slate-700 dark:text-neutral-300 [@media(pointer:coarse)]:min-h-11">
                      <input
                        type="checkbox"
                        className="mt-1"
                        checked={lines[list.key].includes(x.id)}
                        onChange={(e) => setLines({ ...lines, [list.key]: e.target.checked ? [...lines[list.key], x.id] : lines[list.key].filter((id) => id !== x.id) })}
                      />
                      <span className="min-w-0 break-words"><span className="tnum">{list.shown(x)}</span> {x.name}</span>
                    </label>
                  ))}
                  {!list.all.length && <p className={quiet}>None on this account.</p>}
                </div>
              </fieldset>
            ))}
          </div>
        )}
      </fieldset>
      <Button type="submit" variant="primary" size="sm" disabled={save.isPending || (some && !lines.dids.length && !lines.extensions.length)}>Save</Button>
      {save.error && <ErrorNote error={save.error} />}
    </form>
  );
}

const KIND: Record<string, string> = { missed: 'Missed call', voicemail: 'Voicemail', text: 'Text', fax: 'Fax', test: 'Test' };
const STATUS: Record<string, { label: string; tone: 'good' | 'warning' | 'critical' | 'neutral' }> = {
  done: { label: 'Sent', tone: 'good' },
  pending: { label: 'Waiting', tone: 'warning' },
  sending: { label: 'Sending', tone: 'warning' },
  failed: { label: 'Not sent', tone: 'critical' },
  skipped: { label: 'Not sent', tone: 'neutral' },
};

function Activity({ c, params, queryKey }: { c: Connection; params: Record<string, any>; queryKey: any[] }) {
  const { data, error } = useQuery({ queryKey, queryFn: () => api<Sent[]>(`/connectors/${c.id}/activity${qs(params)}`) });
  const retry = useAction({ request: (id: number) => post(`/connectors/${c.id}/activity/${id}/retry${qs(params)}`), invalidate: [queryKey], success: 'It is sent again in a moment' });
  if (error) return <ErrorNote error={error} />;
  if (!data) return null;
  if (!data.length) return <p className={cx('mt-3', quiet)}>Nothing sent yet.</p>;
  return (
    <ul className="mt-3 divide-y divide-slate-100 text-sm dark:divide-neutral-800">
      {data.map((s) => (
        <li key={s.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5">
          <span className={quiet}>{dateTime(s.created_at)}</span>
          <span className="text-slate-700 dark:text-neutral-300">{KIND[s.kind] ?? s.kind}</span>
          <Badge tone={STATUS[s.status]?.tone ?? 'neutral'}>{STATUS[s.status]?.label ?? s.status}</Badge>
          {s.reason && <span className={quiet}>{REASONS[s.reason] ?? s.reason}</span>}
          {Boolean(s.can_retry) && c.status === 'ok' && <Button size="sm" variant="ghost" disabled={retry.isPending} onClick={() => retry.mutate(s.id)}>Try again</Button>}
        </li>
      ))}
    </ul>
  );
}

// ------------------------------------------------------- the owner's side ---

type App = {
  provider: string; name: string; enabled: boolean; client_id: string; has_secret: boolean; offered: boolean; redirect_address: string; help: string; accounts: number; stopped: number;
};

/** Where this portal is registered at each service customers can connect. For the platform's administrators. */
export function ConnectorAppsCard() {
  const { data, error } = useQuery({ queryKey: ['connector-apps'], queryFn: () => api<App[]>('/platform/connectors') });
  if (error) return <ErrorNote error={error} />;
  if (!data) return null;
  return (
    <Card className="lg:col-span-2">
      <CardHeader title="Services customers can connect" subtitle="Register this portal at the service, and paste what it gives you. Customers see nothing of it until you switch it on." />
      <div className="space-y-6 p-5">
        {data.map((a) => <AppForm key={`${a.provider}-${a.client_id}-${a.enabled}-${a.has_secret}`} app={a} />)}
      </div>
    </Card>
  );
}

function AppForm({ app }: { app: App }) {
  const [form, setForm] = useState({ client_id: app.client_id, client_secret: '' });
  const [copied, setCopied] = useState(false);
  const save = useAction({
    request: (enabled: boolean) => put(`/platform/connectors/${app.provider}`, { enabled, client_id: form.client_id, ...(form.client_secret ? { client_secret: form.client_secret } : {}) }),
    invalidate: [['connector-apps'], ['connectors']],
    success: (d: App) => (d.offered ? `Saved. Customers can connect ${app.name}.` : 'Saved'),
  });
  const wrong = fieldErrors(save.error);
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); save.mutate(app.enabled); }}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold text-slate-900 dark:text-neutral-100">{app.name}</h3>
        <Badge tone={app.offered ? 'good' : 'neutral'}>{app.offered ? 'On' : 'Off'}</Badge>
        <span className={quiet}>
          {app.accounts ? `${number(app.accounts)} account${app.accounts === 1 ? '' : 's'} connected${app.stopped ? `, ${number(app.stopped)} with one that has stopped` : ''}` : 'Nobody has connected it yet'}
        </span>
      </div>
      <ol className="list-decimal space-y-1 pl-5 text-sm text-slate-600 dark:text-neutral-300">
        <li>Make an app at <a className={link} href={app.help} target="_blank" rel="noreferrer">{app.help.replace('https://', '')}</a> and switch on Incoming Webhooks.</li>
        <li>
          Under OAuth and Permissions add this redirect address:{' '}
          {app.redirect_address ? (
            <>
              <code className="rounded bg-slate-100 px-1 text-xs break-all dark:bg-neutral-800">{app.redirect_address}</code>{' '}
              <button type="button" className={cx('text-xs', link)} onClick={() => navigator.clipboard?.writeText(app.redirect_address).then(() => setCopied(true), () => undefined)}>{copied ? 'Copied' : 'Copy'}</button>
            </>
          ) : (
            <span className="text-amber-800 dark:text-amber-300">not known yet. Set PUBLIC_BASE_URL in server/.env and restart. Until then customers can only paste an address of their own.</span>
          )}
        </li>
        <li>Under Manage Distribution switch on public distribution, or only your own company can approve it.</li>
        <li>Copy the client ID and secret from Basic Information to here.</li>
      </ol>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Client ID" error={wrong.client_id}>
          <Input value={form.client_id} autoComplete="off" onChange={(e) => setForm({ ...form, client_id: e.target.value })} />
        </Field>
        <Field label="Client secret" error={wrong.client_secret} hint={app.has_secret ? 'One is saved. Leave empty to keep it' : 'Kept encrypted, and never shown again'}>
          <Input type="password" autoComplete="new-password" value={form.client_secret} onChange={(e) => setForm({ ...form, client_secret: e.target.value })} />
        </Field>
      </div>
      <div className="flex flex-wrap gap-2">
        {app.enabled && <Button type="submit" variant="primary" size="sm" disabled={save.isPending}>Save</Button>}
        <Button size="sm" type="button" variant={app.enabled ? 'secondary' : 'primary'} disabled={save.isPending} onClick={() => save.mutate(!app.enabled)}>
          {app.enabled ? 'Switch off for everybody' : 'Save and switch on'}
        </Button>
      </div>
      {save.error && <ErrorNote error={save.error} />}
    </form>
  );
}
