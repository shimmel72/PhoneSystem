import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, api, qs, untilSignedOut } from '../lib/api';
import { dateTime, number, phone } from '../lib/format';
import { may } from '../lib/may';
import { del, fieldErrors, post, put, useAction } from '../lib/hooks';
import { Badge, Button, Card, CardHeader, ErrorNote, Field, Input, Select, Toggle, cx } from './ui';

/**
 * Connected services (Settings → Integrations): a Slack channel that is told
 * when somebody could not reach the account, HubSpot, Zoho CRM and Salesforce,
 * where each call is written down beside the contact, and Zendesk, where a
 * missed one is a ticket.
 * And, under System, where the platform's owner registers this portal at each
 * service.
 */

type Lines = { dids: number[]; extensions: number[] };
type Notice = { key: string; label: string; hint: string };
/** How a CRM is told. A channel has none of it. */
type Crm = { unknown: 'skip' | 'log' | 'create'; recording_link: boolean; words: boolean };
type Connection = {
  id: number; provider: string; service: string; name: string; company: string; events: string[]; lines: Lines | null;
  crm?: Crm; notices?: Notice[]; place?: string;
  /** Whether "In a call" is shown in Teams: only on a Microsoft Teams connection. */
  presence?: boolean;
  status: 'ok' | 'off' | 'stopped' | 'reconnect'; status_reason: string; status_at: string | null; waiting: number; not_answering: boolean; dropped: number;
  last_ok_at: string | null; connected_by: string; created_at: string;
};
type Service = {
  id: string; name: string; max: number; by_approval: boolean; by_address?: boolean; crm?: boolean; by_place?: boolean; presence?: boolean;
  /** Where one signs in, to choose from before anything is typed (Salesforce). */
  place_choices?: { value: string; label: string }[];
};
type Choice = { id: number; number: string; name: string };
type Data = {
  available: boolean; checked: boolean; can_connect: boolean; services: Service[]; connections: Connection[];
  notices: Notice[];
  lines: { dids: Choice[]; extensions: Choice[] };
};
/** Which account of the service it was approved for, before anything is connected. */
type Asking = { confirm: string; service: string; name: string; company: string; account: string; presence?: boolean };
type Sent = { id: number; kind: string; status: string; attempts: number; reason: string; created_at: string; can_retry: number };

const quiet = 'text-xs text-slate-500 dark:text-neutral-400';
const link = 'text-brand-600 hover:underline dark:text-brand-400';

/** What a service is told becomes there. An entry beside a contact, unless it is said here. */
const makesTickets = (provider: string) => provider === 'zendesk';
/** Where somebody may be a contact or a lead. */
const hasLeads = (provider: string) => provider === 'zoho' || provider === 'salesforce';
/** Whom an entry stands beside there. */
const somebody = (provider: string) => (hasLeads(provider) ? 'a contact or lead' : 'a contact');

/** The choice of a place of one's own to sign in, beside the ones a service offers. */
const OWN = 'own';

/** Which service the person was sent to, for the words on the way back. */
const SENT_TO = 'connecting';
const sentTo = () => {
  try {
    return sessionStorage.getItem(SENT_TO) || 'Slack';
  } catch {
    return 'Slack';
  }
};
/**
 * What the server gave this window when Connect was pressed, and asks for on
 * the way back. It is in no address, so an address somebody else sends connects
 * nothing. Good once, and forgotten when it did not work out.
 */
const SECRET = 'connecting.secret';
const takeSecret = () => {
  try {
    const kept = sessionStorage.getItem(SECRET) ?? '';
    sessionStorage.removeItem(SECRET);
    return kept;
  } catch {
    return '';
  }
};
/** Off to the service, to approve it there. */
async function goTo(service: string, path: string, body?: unknown) {
  const { url, back_to, window_secret } = await post(path, body) as { url: string; back_to: string; window_secret: string };
  // The way back goes to the portal's own name, where nobody may be signed in
  // and what this window keeps is not to be had.
  const home = new URL(back_to).origin;
  if (home !== window.location.origin) throw new Error(`You are using the portal at another address than its own. Open ${home}, sign in there, and connect ${service} from there.`);
  try {
    sessionStorage.setItem(SENT_TO, service);
    sessionStorage.setItem(SECRET, window_secret);
  } catch {
    throw new Error('This browser does not let the portal keep anything, so it could not finish. Allow it to store data for this page, or use another browser.');
  }
  window.location.href = url;
}

/** What went wrong on the way back from the service, by the word in the address. */
const errorsOf = (service: string): Record<string, string> => ({
  expired: 'That took too long, or the page was opened twice. Press Connect again.',
  other_browser: 'Nothing was connected: it was not finished in the window it was started in. Press Connect again here, and stay in this window.',
  refused: `Nothing was connected: it was not approved in ${service}.`,
  not_allowed: 'Nothing was connected: your login may not do that any more.',
  off: 'This is not available at the moment.',
  full: service === 'Slack' ? 'There is no room for another channel. Disconnect one you no longer use first.' : `Another ${service} account is connected already. Disconnect it first.`,
  failed: `${service} did not complete it. Try again, and if it stays that way tell your provider.`,
  taken: `That ${service} organization is connected to another account on this portal. Disconnect it there first.`,
  not_admin: 'Nothing was connected: only a Global Administrator or Privileged Role Administrator of your Microsoft 365 can grant it. Press Connect again and have one of them sign in at Microsoft.',
  not_granted: 'Nothing was connected: your Microsoft 365 has not granted it for the organization yet. An administrator there opens Microsoft Entra, Enterprise applications, our app, Permissions, and presses Grant admin consent. Then press Connect again.',
  declined: 'Nothing was connected.',
});
const reasonsOf = (service: string): Record<string, string> => ({
  gone: 'the channel is gone, or the app may not post there any more',
  refused: `${service} would not take it`,
  no_answer: `${service} did not answer`,
  busy: `${service} asked for a pause. Try again in a minute`,
  signed_out: `${service} does not let your phone system in any more`,
  no_permission: 'our app was not given a permission it needs. Connect it again and approve everything it asks for',
  no_contact: `nobody in ${service} has that number`,
  stopped: 'the connection had stopped',
  too_old: 'it was more than three days late',
  not_wanted: 'it was switched off before it was sent',
  health: 'the account holds health information',
  closed: 'the account is not in service',
  unchecked: 'the account has not been checked yet',
});

export function ConnectedServicesCard({ params }: { params: Record<string, any> }) {
  const key = ['connectors', params];
  const [address, setAddress] = useSearchParams();
  const { data, error } = useQuery({ queryKey: key, queryFn: () => api<Data>(`/connectors${qs(params)}`, { background: true }), refetchInterval: untilSignedOut(30_000) });
  // Back from the service. Whoever is signed in here is shown which account of
  // the service it was approved for, and it is connected only when they say yes:
  // the server refuses anybody but the one who pressed Connect, but cannot tell
  // their approval from a stranger's whose way back they were sent.
  const qc = useQueryClient();
  const finish = address.get('connect_finish');
  const begun = useRef<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [problem, setProblem] = useState<unknown>(null);
  const [asking, setAsking] = useState<Asking | null>(null);
  const said = (result: Record<string, string>) => {
    setConnecting(false);
    setAddress({ tab: 'integrations', ...result }, { replace: true });
    qc.invalidateQueries({ queryKey: ['connectors'] });
  };
  const lost = (err: unknown) => {
    setProblem(err instanceof ApiError ? err : new Error('The portal did not answer. If it is not listed below in a minute, press Connect again.'));
    said({});
  };
  const decide = (yes: boolean) => {
    if (!asking) return;
    setAsking(null);
    setConnecting(yes);
    post('/connectors/confirm', { confirm: asking.confirm, connect: yes }).then(said, lost);
  };
  useEffect(() => {
    if (!finish || begun.current === finish) return;
    begun.current = finish;
    // Out of the address first: it is good once, and a page loaded again in the
    // meantime would say that it failed.
    setAddress({ tab: 'integrations' }, { replace: true });
    setConnecting(true);
    post('/connectors/finish', { finish, window_secret: takeSecret() }).then((result: Asking | Record<string, string>) => {
      if (!('confirm' in result)) return said(result);
      setConnecting(false);
      setAsking(result as Asking);
    }, lost);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [finish]);
  const failed = address.get('connect_error');
  const made = address.get('connected');
  useEffect(() => {
    if (failed) takeSecret();
  }, [failed]);
  if (error) return <ErrorNote error={error} />;
  // Nothing is said of a service the provider has not set up.
  if (!data || (!data.connections.length && (!data.services.length || !data.available || !data.checked))) return problem ? <ErrorNote error={problem} /> : null;
  const read = () => setAddress({ tab: 'integrations' }, { replace: true });

  return (
    <Card className="lg:col-span-2">
      <CardHeader title="Connected services" subtitle={subtitleOf(data)} />
      <div className="space-y-4 p-5">
        {connecting && <p role="status" className="text-sm text-slate-600 dark:text-neutral-300">Connecting {sentTo()}…</p>}
        {asking && (
          <div role="alertdialog" aria-label={`Connect ${asking.service}?`} className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-3 text-sm text-amber-950 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100">
            {asking.presence ? (
              <p>
                Connect the Microsoft 365 organization <strong>{asking.company}</strong> to {asking.account}? Teams will show “In a call” for the people you match, once you switch it on.
              </p>
            ) : (
              <p>
                Connect {asking.service} <strong>{asking.name}</strong>{asking.company && ` (${asking.company})`} to {asking.account}? From then on what happens on this account is written there.
              </p>
            )}
            <p>
              Only if that is your own and you approved it {asking.presence ? 'at Microsoft' : `in ${asking.service}`} yourself just now. If somebody sent you the address you came back with, press <em>Do not connect</em>.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="primary" onClick={() => decide(true)}>Connect</Button>
              <Button size="sm" variant="ghost" onClick={() => decide(false)}>Do not connect</Button>
            </div>
          </div>
        )}
        {Boolean(problem) && <ErrorNote error={problem} />}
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
            {failed ? errorsOf(sentTo())[failed] ?? errorsOf(sentTo()).failed : made === 'slack' ? 'Connected. Send a test to see it arrive, and choose below what it is told.' : made && (data.services.some((s) => s.id === made && s.presence) || data.connections.some((c) => c.provider === made && c.presence !== undefined)) ? 'Connected. Nothing is shown in Teams yet: tick Show “In a call” in Teams below, and check Who is who.' : made && makesTickets(made) ? 'Connected. Missed calls and voicemail are tickets there from now on. Choose below what else is.' : 'Connected. Calls are written there from now on. Choose below which.'}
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

/** Only of what this account can connect or has connected. */
function subtitleOf({ services, connections }: Data) {
  const slack = services.some((s) => !s.crm && !s.presence) || connections.some((c) => !c.crm && c.presence === undefined);
  const teams = services.some((s) => s.presence) || connections.some((c) => c.presence !== undefined);
  const crms = [...new Map([...services.filter((s) => s.crm).map((s) => [s.id, s.name] as const), ...connections.filter((c) => c.crm).map((c) => [c.provider, c.service] as const)])];
  const beside = crms.filter(([id]) => !makesTickets(id)).map(([, name]) => name);
  const tickets = crms.filter(([id]) => makesTickets(id)).map(([, name]) => name);
  const channel = 'Have a Slack channel told when somebody rang and nobody was there, or left a message.';
  const calls = `Have each call written down in ${beside.join(' or ')}, beside the person it was with.`;
  const ticket = `Have missed calls and voicemail made into tickets in ${tickets.join(' or ')}.`;
  const inACall = 'Have Microsoft Teams show “In a call” while somebody is on their phone here.';
  return [slack && channel, beside.length && calls, tickets.length && ticket, teams && inACall].filter(Boolean).join(' ') || channel;
}

/** What goes to a CRM, before anybody presses the button. */
function CrmTerms({ id, name }: { id: string; name: string }) {
  if (makesTickets(id)) {
    return (
      <div className="space-y-2 text-sm text-slate-600 dark:text-neutral-300">
        <p>
          From then on a missed call or a voicemail from somebody who is a customer in {name} makes a ticket there, with an internal note: both numbers, which lines rang and when. Not the voicemail or its words. Once it is connected you can choose calls that were answered or made as well, and texts.
        </p>
        <p>
          The customer is not written to. Everybody who can see their tickets in {name} can read it. It is kept by {name} under your own agreement with them, and cannot be deleted there from here. Calls to and from 911, 933, 988 and 711 are never written.
        </p>
        <p>Whoever connects it has to be an agent or administrator there. {name} also lets us see your customers and tickets. We ask only for the number of a call.</p>
      </div>
    );
  }
  return (
    <div className="space-y-2 text-sm text-slate-600 dark:text-neutral-300">
      <p>
        From then on each call with somebody who is {somebody(id)} in {name} is written there: both numbers, which lines rang, who answered, when, how long you talked, and whether a voicemail was left. Not the recording, the voicemail or its words. You choose which calls once it is connected.
      </p>
      <p>
        Everybody who can see {hasLeads(id) ? 'them' : 'that contact'} in {name} can read it. It is kept by {name} under your own agreement with them, and cannot be deleted there from here. Calls to and from 911, 933, 988 and 711 are never written.
      </p>
      {hasLeads(id)
        ? <p>Let an administrator there connect it: we can only find and write what that person is allowed to. {name} also shows us your contacts and leads, which are only searched for the number of a call.</p>
        : <p>{name} asks whoever connects it to be an administrator there. It also shows us your contacts, which are only searched for the number of a call.</p>}
    </div>
  );
}

function Connect({ service, count, params, queryKey }: { service: Service; count: number; params: Record<string, any>; queryKey: any[] }) {
  const [paste, setPaste] = useState(false);
  const [place, setPlace] = useState(service.place_choices?.[0]?.value ?? '');
  const [own, setOwn] = useState(''); // a My Domain, where that was chosen
  const [form, setForm] = useState({ name: '', webhook_secret: '' });
  const start = useAction({
    request: () => goTo(service.name, `/connectors/${service.id}/start${qs(params)}`, service.by_place ? { place: place === OWN ? own : place } : undefined),
  });
  const save = useAction({
    request: () => post(`/connectors/${service.id}/address${qs(params)}`, form),
    invalidate: [queryKey],
    success: 'Connected. Send a test to see it arrive.',
    onDone: () => { setForm({ name: '', webhook_secret: '' }); setPaste(false); },
  });
  const wrong = fieldErrors(save.error);
  if (count >= service.max && (service.crm || service.presence)) return null;
  if (count >= service.max) return <p className={quiet}>An account can have {service.max} {service.name} channels. Disconnect one to connect another.</p>;
  const canPaste = service.by_address !== false;
  const pasting = canPaste && (paste || !service.by_approval);
  return (
    <div className="space-y-3 rounded-lg border border-dashed border-slate-300 p-3 dark:border-neutral-700">
      {service.presence ? (
        <p className="text-sm text-slate-600 dark:text-neutral-300">
          An administrator of your company’s Microsoft 365 grants it there, for the whole organization. Teams then shows “In a call” while somebody is on one of their phones here, for the people you match below, once you switch it on. Teams is told nothing of whom a call is with, and nothing at all of calls with 911, 933, 988 or 711.
        </p>
      ) : service.crm ? <CrmTerms id={service.id} name={service.name} /> : (
        <p className="text-sm text-slate-600 dark:text-neutral-300">
          {service.name} is then told who rang, on which number and when. That is kept by {service.name} under your own agreement with them, and cannot be deleted there from here. Calls to and from 911, 933, 988 and 711 are never told.
        </p>
      )}
      {!service.by_approval && !canPaste && <p className={quiet}>It cannot be connected yet: your provider has to tell this portal its own address first.</p>}
      {service.by_approval && service.place_choices && (
        <form className="flex flex-wrap items-start gap-3" onSubmit={(e) => { e.preventDefault(); start.mutate(undefined); }}>
          <Field label={`Where you sign in to ${service.name}`} error={place !== OWN ? fieldErrors(start.error).place : undefined}>
            <Select value={place} onChange={(e) => setPlace(e.target.value)}>
              {service.place_choices.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              <option value={OWN}>Our company’s My Domain</option>
            </Select>
          </Field>
          {place === OWN && (
            <Field label="My Domain" error={fieldErrors(start.error).place} hint="As in the address bar when you are signed in there">
              <Input value={own} placeholder="yourcompany.my.salesforce.com" autoCapitalize="none" autoCorrect="off" spellCheck={false} onChange={(e) => setOwn(e.target.value)} />
            </Field>
          )}
          <Button type="submit" className="sm:mt-6" variant="primary" disabled={(place === OWN && !own.trim()) || start.isPending || start.isSuccess}>Connect {service.name}</Button>
        </form>
      )}
      {service.by_approval && service.by_place && !service.place_choices && (
        <form className="flex flex-wrap items-start gap-3" onSubmit={(e) => { e.preventDefault(); start.mutate(undefined); }}>
          <Field label={`Your ${service.name} address`} error={fieldErrors(start.error).place} hint="As in the address bar when you are signed in there">
            <span className="flex items-center gap-1.5">
              <Input value={place} placeholder="yourcompany" autoCapitalize="none" autoCorrect="off" spellCheck={false} onChange={(e) => setPlace(e.target.value)} />
              <span className="text-sm text-slate-600 dark:text-neutral-300">.zendesk.com</span>
            </span>
          </Field>
          <Button type="submit" className="sm:mt-6" variant="primary" disabled={!place.trim() || start.isPending || start.isSuccess}>Connect {service.name}</Button>
        </form>
      )}
      {service.by_approval && !service.by_place && (
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="primary" disabled={start.isPending || start.isSuccess} onClick={() => start.mutate(undefined)}>
            {count ? 'Connect another channel' : `Connect ${service.name}`}
          </Button>
          {canPaste && !paste && <button type="button" className={cx('text-sm', link)} onClick={() => setPaste(true)}>or paste an incoming webhook address</button>}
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
      {((start.error && !fieldErrors(start.error).place) || save.error) && <ErrorNote error={start.error ?? save.error} />}
    </div>
  );
}

function ConnectionRow({ c, data, params, queryKey }: { c: Connection; data: Data; params: Record<string, any>; queryKey: any[] }) {
  const [open, setOpen] = useState<'settings' | 'activity' | 'people' | null>(null);
  const reasons = reasonsOf(c.service);
  const base = `/connectors/${c.id}`;
  const activityKey = ['connector-activity', c.id, params];
  const test = useAction({
    request: () => post(`${base}/test${qs(params)}`),
    invalidate: [queryKey, activityKey],
    success: (d: Sent) => (d.status === 'done' ? (c.crm ? `${c.service} lets us in. Nothing was written there` : `Test sent to ${c.name}`) : `The test did not ${c.crm ? 'work' : 'arrive'}: ${reasons[d.reason] ?? 'try again in a moment'}.`),
    tone: (d: Sent) => (d.status === 'done' ? 'good' : 'critical'),
  });
  const reconnect = useAction({ request: () => goTo(c.service, `/connectors/${c.provider}/start${qs(params)}`, c.place ? { place: c.place } : undefined) });
  const remove = useAction({ request: () => del(`${base}${qs(params)}`), invalidate: [queryKey], success: 'Disconnected. Nothing more is sent.' });
  const told = (c.notices ?? data.notices).filter((n) => c.events.includes(n.key)).map((n) => n.label.toLowerCase());
  const shows = c.presence !== undefined;
  const people = c.crm || shows;
  const presence = useAction({
    request: (on: boolean) => put(`${base}${qs(params)}`, { events: [], lines: null, presence: on }),
    invalidate: [queryKey],
    success: (d: Connection) => (d.presence ? 'Teams shows “In a call” for the people matched' : 'Switched off. Teams is told nothing'),
  });
  const chosen = c.lines ? c.lines.dids.length + c.lines.extensions.length : 0;
  const toggle = (what: 'settings' | 'activity' | 'people') => setOpen(open === what ? null : what);

  return (
    <div className="rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium break-words text-slate-800 dark:text-neutral-100">{c.service}: {c.name}</span>
        {c.company && <span className={quiet}>{c.company}</span>}
        <Badge tone={c.status === 'stopped' || c.status === 'reconnect' ? 'critical' : c.status === 'off' ? 'neutral' : c.not_answering ? 'warning' : 'good'}>
          {c.status === 'stopped' ? 'Stopped' : c.status === 'reconnect' ? 'Connect again' : c.status === 'off' ? 'Off' : c.not_answering ? 'Not answering' : 'On'}
        </Badge>
      </div>
      {shows ? (
        <div className="mt-2 space-y-1">
          <Toggle checked={Boolean(c.presence)} label="Show “In a call” in Teams" disabled={!data.can_connect || presence.isPending || c.status !== 'ok'} onChange={(on) => presence.mutate(on)} />
          <p className={quiet}>For the people matched under Who is who, while they are on one of their phones here. Each person can switch it off for themselves. Connected by {c.connected_by} on {dateTime(c.created_at)}.</p>
          {presence.error && <ErrorNote error={presence.error} />}
        </div>
      ) : (
      <p className={cx('mt-1', quiet)}>
        {told.length ? `${c.crm ? 'Written there:' : 'Told of'} ${told.join(', ')}${c.lines ? `, for ${number(chosen)} chosen number${chosen === 1 ? '' : 's'} or line${chosen === 1 ? '' : 's'}` : ''}. ` : c.crm ? 'Nothing is written there: choose below what is. ' : 'Told of nothing: choose below what it is told. '}
        Connected by {c.connected_by} on {dateTime(c.created_at)}.{c.last_ok_at ? ` Last sent ${dateTime(c.last_ok_at)}.` : ''}
      </p>
      )}
      {c.status === 'stopped' && (
        <p className="mt-1 text-sm text-red-700 dark:text-red-300">
          Stopped {dateTime(c.status_at)}: {reasons[c.status_reason] ?? reasons.gone}. Connect it again, or if you have mended it in {c.service}, send a test: when it {c.crm ? 'works, calls are written again' : 'arrives, notices go on'} from then.
        </p>
      )}
      {c.status === 'reconnect' && (
        <p className="mt-1 text-sm text-red-700 dark:text-red-300">
          {c.service} does not let your phone system in any more, since {dateTime(c.status_at)}. Connect it again within three days and nothing is lost: {c.waiting ? `${number(c.waiting)} waiting` : 'calls wait for that'}.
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
            {people && data.available && data.checked && (c.status === 'reconnect' || c.status === 'stopped') && (
              <Button size="sm" variant="primary" disabled={reconnect.isPending || reconnect.isSuccess} onClick={() => reconnect.mutate(undefined)}>Connect again</Button>
            )}
            {data.available && data.checked && c.status !== 'off' && <Button size="sm" disabled={test.isPending} onClick={() => test.mutate(undefined)}>Send a test</Button>}
            {!shows && <Button size="sm" onClick={() => toggle('settings')}>{open === 'settings' ? 'Cancel' : c.crm ? 'What is written' : 'What it is told'}</Button>}
            {people && data.available && c.status === 'ok' && <Button size="sm" onClick={() => toggle('people')}>{open === 'people' ? 'Cancel' : 'Who is who'}</Button>}
            {!shows && <Button size="sm" onClick={() => toggle('activity')}>{open === 'activity' ? 'Hide' : 'Recently sent'}</Button>}
          </>
        )}
        <Button needs="DELETE /api/connectors/:id" size="sm" variant="danger" disabled={remove.isPending} onClick={() => confirm(shows ? `Disconnect ${c.service}? “In a call” stops being shown at once. Our app stays in your organization until an administrator there removes it under Enterprise applications in Microsoft Entra.` : makesTickets(c.provider) ? `Disconnect ${c.service}? What is waiting is not written. Tickets already in ${c.service} stay there.` : c.crm ? `Disconnect ${c.service}? What is waiting is not written. Calls already in ${c.service} stay there${c.provider === 'hubspot' ? ', and our app stays in its list of connected apps until you remove it there' : ''}.` : `Disconnect ${c.name}? What is waiting is not sent. Messages already in ${c.service} stay there.`) && remove.mutate(undefined)}>
          Disconnect
        </Button>
      </div>
      {open === 'settings' && <Told c={c} data={data} params={params} queryKey={queryKey} onDone={() => setOpen(null)} />}
      {reconnect.error && <ErrorNote error={reconnect.error} />}
      {open === 'people' && <People c={c} params={params} onDone={() => setOpen(null)} />}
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
  const [crm, setCrm] = useState(c.crm);
  const save = useAction({
    request: () => put(`/connectors/${c.id}${qs(params)}`, { events, lines: some ? lines : null, ...(crm && { crm }) }),
    invalidate: [queryKey], success: 'Saved', onDone,
  });
  const lists: { key: keyof Lines; title: string; all: Choice[]; shown: (x: Choice) => string }[] = [
    { key: 'dids', title: c.crm ? 'Numbers called, calling or texting' : 'Numbers people ring, text or fax', all: data.lines.dids, shown: (d) => phone(d.number) },
    { key: 'extensions', title: c.crm ? 'Lines that rang or made the call' : 'Lines that ring, and their voicemail', all: data.lines.extensions, shown: (e) => e.number },
  ];
  const radio = 'flex items-center gap-2 text-sm text-slate-700 dark:text-neutral-300 [@media(pointer:coarse)]:min-h-11';
  return (
    <form className="mt-3 space-y-4 border-t border-slate-100 pt-3 dark:border-neutral-800" onSubmit={(e) => { e.preventDefault(); save.mutate(undefined); }}>
      {makesTickets(c.provider) && <p className={quiet}>Each of these makes a ticket of its own in {c.service}.</p>}
      <div className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
        {(c.notices ?? data.notices).map((n) => (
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
      {crm && (
        <div className="space-y-3">
          <Field label={`When nobody in ${c.service} has the number`} hint={hasLeads(c.provider) && crm.unknown === 'log' && events.includes('text') ? 'A text is written only beside somebody' : undefined}>
            <Select value={crm.unknown} onChange={(e) => setCrm({ ...crm, unknown: e.target.value as Crm['unknown'] })}>
              <option value="skip">Write nothing</option>
              <option value="log">{makesTickets(c.provider) ? 'Make the ticket anyway, in the name of whoever connected it' : 'Write the call, beside nobody'}</option>
              <option value="create">{makesTickets(c.provider) ? 'Make a customer of the number, and the ticket for them' : 'Make a contact of the number, and write the call there'}</option>
            </Select>
          </Field>
          <div>
            <Toggle checked={crm.recording_link} label="Add a link to the recording" onChange={(v) => setCrm({ ...crm, recording_link: v })} />
            <p className={cx('mt-0.5 pl-[2.875rem]', quiet)}>To the page in this portal, which asks for a sign-in and shows it to whoever may hear it. Never the recording itself.</p>
          </div>
          {events.includes('text') && (
            <div>
              <Toggle checked={crm.words} label="Include the words of texts" onChange={(v) => setCrm({ ...crm, words: v })} />
              <p className={cx('mt-0.5 pl-[2.875rem]', quiet)}>Everybody who can see the {makesTickets(c.provider) ? 'ticket' : hasLeads(c.provider) ? 'contact or lead' : 'contact'} in {c.service} can then read them.</p>
            </div>
          )}
        </div>
      )}
      <Button type="submit" variant="primary" size="sm" disabled={save.isPending || (some && !lines.dids.length && !lines.extensions.length)}>Save</Button>
      {save.error && <ErrorNote error={save.error} />}
    </form>
  );
}

type People = { owners: { id: string; name: string; email: string }[]; people: { id: number; name: string; email: string; chosen: string; by_email: string }[] };

/** Whose call it is in the CRM: whoever has the same email address there, or as is chosen here. */
function People({ c, params, onDone }: { c: Connection; params: Record<string, any>; onDone: () => void }) {
  const at = `/connectors/${c.id}/people${qs(params)}`;
  const key = ['connector-people', c.id, params];
  const { data, error } = useQuery({ queryKey: key, queryFn: () => api<People>(at), staleTime: 0 });
  const [changed, setChanged] = useState<Record<number, string>>({});
  const save = useAction({
    request: () => put(at, { people: Object.entries(changed).map(([user_id, owner_id]) => ({ user_id: Number(user_id), owner_id })) }),
    invalidate: [key], success: 'Saved', onDone,
  });
  if (error) return <ErrorNote error={error} />;
  if (!data) return <p className={cx('mt-3', quiet)}>Asking {c.service} who works there…</p>;
  const called = (id: string) => { const o = data.owners.find((x) => x.id === id); return o?.name || o?.email || ''; };
  return (
    <form className="mt-3 space-y-3 border-t border-slate-100 pt-3 dark:border-neutral-800" onSubmit={(e) => { e.preventDefault(); save.mutate(undefined); }}>
      <p className={quiet}>{c.presence !== undefined ? `“In a call” is shown in ${c.service} for whoever has the same email address there, unless you choose somebody else or Nobody.` : <>{makesTickets(c.provider) ? `A ticket is assigned in ${c.service} to` : `A call belongs in ${c.service} to`} whoever answered or made it, or to the one person whose line rang. That is whoever has the same email address there, unless you choose somebody else.</>}{hasLeads(c.provider) && ` In ${c.service} everything belongs to somebody: a call that is nobody's here belongs to whoever connected it.`}</p>
      <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
        {data.people.map((p) => (
          <li key={p.id} className="grid gap-1 py-2 sm:grid-cols-2 sm:items-center sm:gap-4">
            <span className="min-w-0 text-sm break-words text-slate-700 dark:text-neutral-300">{p.name} <span className={quiet}>{p.email}</span></span>
            <Select aria-label={`${p.name} in ${c.service}`} value={changed[p.id] ?? p.chosen} onChange={(e) => setChanged({ ...changed, [p.id]: e.target.value })}>
              <option value="">{p.by_email ? `Same email: ${called(p.by_email)}` : 'Same email: nobody'}</option>
              <option value="none">Nobody</option>
              {data.owners.map((o) => <option key={o.id} value={o.id}>{o.name || o.email}</option>)}
              {p.chosen && p.chosen !== 'none' && !called(p.chosen) && <option value={p.chosen} disabled>Somebody who has left {c.service}</option>}
            </Select>
          </li>
        ))}
      </ul>
      <Button type="submit" variant="primary" size="sm" disabled={save.isPending || !Object.keys(changed).length}>Save</Button>
      {save.error && <ErrorNote error={save.error} />}
    </form>
  );
}

const KIND: Record<string, string> = { missed: 'Missed call', answered: 'Call answered', outbound: 'Call made', voicemail: 'Voicemail', text: 'Text', fax: 'Fax', test: 'Test' };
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
          {s.reason && <span className={quiet}>{reasonsOf(c.service)[s.reason] ?? s.reason}</span>}
          {Boolean(s.can_retry) && c.status === 'ok' && <Button size="sm" variant="ghost" disabled={retry.isPending} onClick={() => retry.mutate(s.id)}>Try again</Button>}
        </li>
      ))}
    </ul>
  );
}

// ------------------------------------------------------- the owner's side ---

type App = {
  provider: string; name: string; enabled: boolean; client_id: string; has_secret: boolean; offered: boolean; redirect_address: string; help: string; accounts: number; stopped: number;
  /** A person's own calendar: connected by each person, and counted by account. */
  calendar?: boolean;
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

/** What has to be done at each service before its client ID and secret are there to paste. */
function stepsOf(app: App) {
  const there = (words: string) => <a className={link} href={app.help} target="_blank" rel="noreferrer">{words}</a>;
  const nobody = 'Until then nobody can connect it.';
  if (app.provider === 'hubspot') {
    return {
      make: <>Make an app with HubSpot's own tool as {there('their guide')} says, with OAuth and for more than one account. The file it needs is in docs/integrations.md.</>,
      where: 'In that file the redirect address is',
      known: nobody,
      more: 'HubSpot lets a private app into ten customers you name, and one marked for its marketplace into 25 before it is listed there.',
      copy: 'Copy the client ID and secret from the Auth page of the app to here.',
    };
  }
  if (app.provider === 'zoho') {
    return {
      make: <>At {there('api-console.zoho.com')} add a client and choose Server-based Applications.</>,
      where: 'As its authorized redirect URI enter',
      known: nobody,
      more: 'On its Settings page switch on every data center and the same credentials for all of them, or only customers in your own can connect.',
      copy: 'Copy the client ID and secret from its Client Secret page to here.',
    };
  }
  if (app.provider === 'salesforce') {
    return {
      make: <>In your own Salesforce, Setup, External Client App Manager, make a new external client app with OAuth and the scopes api and refresh_token, as {there('their guide')} and docs/integrations.md say.</>,
      where: 'As its callback URL enter',
      known: nobody,
      more: 'Require the secret and a proof key (PKCE) for the web server flow. For your customers’ organizations the app has to be packaged and distributed as Salesforce describes; a local one works for your own organization only.',
      copy: 'Copy its consumer key, which is the client ID here, and its consumer secret.',
    };
  }
  if (app.provider === 'zendesk') {
    return {
      make: <>In your own Zendesk open Admin Center, Apps and integrations, APIs, OAuth clients, and add a confidential one. What to fill in is in docs/integrations.md.</>,
      where: 'As its redirect URL enter',
      known: nobody,
      more: <>That one works for your own Zendesk only. For your customers' Zendesk has to make it a global one, which you ask for as {there('their guide')} says.</>,
      copy: 'Copy its identifier, which is the client ID here, and its secret, which Zendesk shows once.',
    };
  }
  if (app.provider === 'google_calendar') {
    return {
      make: <>In {there('Google Cloud')}, in a project with the Google Calendar API, make an OAuth client of type Web application. Its consent screen asks for the one scope calendar.freebusy.</>,
      where: 'As an authorized redirect URI enter',
      known: nobody,
      more: 'Each person connects their own calendar under Settings → You, for “In a meeting” beside their name. Until Google has checked the app it warns the people who connect it, stops at 100 of them, and while it is “Testing” lets go of each every seven days: ask Google to verify it early. An account on Google Workspace can use its own app instead, with none of that.',
      copy: 'Copy the client ID and the client secret of the OAuth client to here.',
    };
  }
  if (app.provider === 'microsoft_calendar') {
    return {
      make: <>In {there('Microsoft Entra')}, under App registrations, use the one for Teams or make a New registration for accounts in any organizational directory.</>,
      where: 'Under Authentication add the Web platform, with this redirect URI',
      known: nobody,
      more: 'Under API permissions add the Microsoft Graph delegated permissions Calendars.ReadBasic, User.Read and offline_access. Each person connects their own work calendar under Settings → You, for “In a meeting” beside their name. Their organization may ask an administrator there to allow it first.',
      copy: 'Copy the Application (client) ID and the Value of a client secret to here: the same as for Teams, if it is the same registration.',
    };
  }
  if (app.provider === 'microsoft') {
    return {
      make: <>In {there('Microsoft Entra')}, under App registrations, make a New registration for accounts in any organizational directory.</>,
      where: 'Under Authentication add the Web platform, with this redirect URI',
      known: 'The Teams app works without it; “In a call” cannot be connected until then.',
      more: 'Under API permissions add Microsoft Graph application permissions Presence.ReadWrite.All and User.Read.All, for “In a call”. Under Certificates and secrets add a client secret. The registration’s ID is the Teams app’s own as well, so keep it for as long as customers use the app.',
      copy: 'Copy the Application (client) ID from its Overview, and the Value of the secret, which Microsoft shows once, to here. Customers can then download the Teams app under Settings → Integrations.',
    };
  }
  return {
    make: <>Make an app at {there(app.help.replace('https://', ''))} and switch on Incoming Webhooks.</>,
    where: 'Under OAuth and Permissions add this redirect address',
    known: 'Until then customers can only paste an address of their own.',
    more: 'Under Manage Distribution switch on public distribution, or only your own company can approve it.',
    copy: 'Copy the client ID and secret from Basic Information to here.',
  };
}

function AppForm({ app }: { app: App }) {
  const { make, where, known, more, copy } = stepsOf(app);
  const [form, setForm] = useState({ client_id: app.client_id, client_secret: '' });
  const [copied, setCopied] = useState(false);
  const save = useAction({
    request: (enabled: boolean) => put(`/platform/connectors/${app.provider}`, { enabled, client_id: form.client_id, ...(form.client_secret ? { client_secret: form.client_secret } : {}) }),
    invalidate: [['connector-apps'], ['connectors']],
    success: (d: App) => (d.offered ? (app.provider === 'microsoft' ? 'Saved. Customers can download the Teams app.' : app.calendar ? `Saved. People can connect their ${app.name}.` : `Saved. Customers can connect ${app.name}.`) : 'Saved'),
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
        <li>{make}</li>
        {where && <li>
          {where}:{' '}
          {app.redirect_address ? (
            <>
              <code className="rounded bg-slate-100 px-1 text-xs break-all dark:bg-neutral-800">{app.redirect_address}</code>{' '}
              <button type="button" className={cx('text-xs', link)} onClick={() => navigator.clipboard?.writeText(app.redirect_address).then(() => setCopied(true), () => undefined)}>{copied ? 'Copied' : 'Copy'}</button>
            </>
          ) : (
            <span className="text-amber-800 dark:text-amber-300">not known yet. Set PUBLIC_BASE_URL in server/.env and restart. {known}</span>
          )}
        </li>}
        <li>{more}</li>
        <li>{copy}</li>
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
