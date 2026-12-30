import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { currentZone, dateTime, fromLocalInput, localInput, timeOfDay } from '../lib/format';
import { put, useAction } from '../lib/hooks';
import { isLive, useLive } from '../lib/live';
import { PRESENCE, TEXT_MAX, usePersonPresence, usePresence, type Chosen, type PersonPresence, type Presence } from '../lib/presence';
import { useTenantScope } from '../lib/tenant';
import { Button, Card, CardHeader, cx, ErrorNote, Field, Input, Modal, Select, Toggle } from './ui';

/**
 * Who is available: the sign beside a name, what somebody shows of themselves,
 * and the account's switch for it (server/src/services/presence.js).
 */

/**
 * A shape of its own for each, and not a colour alone, for where the sign is
 * all there is room for: a dot, half a dot, a square, a hollow square with a
 * dot in it, a dot with a bar across, and rings. The words are beside it or in its title, and read out.
 */
const SIGN: Record<PersonPresence['state'], ReactNode> = {
  available: <circle cx="5" cy="5" r="4" className="fill-emerald-500" />,
  away: <><circle cx="5" cy="5" r="3.5" fill="none" strokeWidth="1" className="stroke-amber-500" /><path d="M5 1.5a3.5 3.5 0 0 0 0 7z" className="fill-amber-500" /></>,
  on_call: <rect x="1" y="1" width="8" height="8" rx="1.5" className="fill-red-500" />,
  meeting: <><rect x="1.5" y="1.5" width="7" height="7" rx="1.5" fill="none" strokeWidth="1.2" className="stroke-violet-600 dark:stroke-violet-400" /><circle cx="5" cy="5" r="1.6" className="fill-violet-600 dark:fill-violet-400" /></>,
  dnd: <><circle cx="5" cy="5" r="4" className="fill-red-500" /><rect x="2.5" y="4.25" width="5" height="1.5" className="fill-white" /></>,
  phone: <circle cx="5" cy="5" r="3.5" fill="none" strokeWidth="1" className="stroke-emerald-600 dark:stroke-emerald-400" />,
  offline: <circle cx="5" cy="5" r="3.5" fill="none" strokeWidth="1" className="stroke-slate-400 dark:stroke-neutral-500" />,
};
const Sign = ({ state }: { state: PersonPresence['state'] }) => (
  <svg viewBox="0 0 10 10" aria-hidden className="inline-block h-2.5 w-2.5 shrink-0">{SIGN[state]}</svg>
);

/** Until when, in as few words as say it. */
const until = (at: string) => (localInput(at).slice(0, 10) === localInput(new Date().toISOString()).slice(0, 10) ? timeOfDay(at) : dateTime(at));
/** To the hour, because that is all the server says. */
const lastActive = (at: string) => `last active around ${until(at)}`;

/** All of it in words, for the sign alone. */
const inWords = (p: PersonPresence) =>
  [p.says, p.text && `“${p.text}”`, p.text && p.until && `until ${until(p.until)}`, p.last_active && lastActive(p.last_active)].filter(Boolean).join(', ');

/**
 * What somebody shows, beside their name. Nothing at all where the account
 * does not show it. `brief` is the state alone, `sign` only its colour, with
 * the words for whoever does not see it.
 */
export function PresenceOf({ id, as = 'all', className }: { id: number | null | undefined; as?: 'all' | 'brief' | 'sign'; className?: string }) {
  const p = usePersonPresence(id);
  if (!p) return null;
  if (as === 'sign') {
    return (
      <span title={inWords(p)} className={cx('inline-flex shrink-0', className)}>
        <Sign state={p.state} /><span className="sr-only">{inWords(p)}</span>
      </span>
    );
  }
  return (
    <span title={inWords(p)} className={cx('flex min-w-0 items-baseline gap-1.5 text-xs text-slate-600 dark:text-neutral-300', className)}>
      <Sign state={p.state} />
      <span className={as === 'all' ? 'min-w-0 break-words' : 'truncate'}>
        {p.says}
        {as === 'all' && p.text && <span> · {p.text}{p.until && ` (until ${until(p.until)})`}</span>}
        {as === 'all' && !p.text && p.last_active && <span className="text-slate-500 dark:text-neutral-400"> · {lastActive(p.last_active)}</span>}
      </span>
    </span>
  );
}

/** Whose extension this is and whether they are free, beside a place to type one. */
export function PresenceOfExtension({ number }: { number: string }) {
  const on = Boolean(usePresence());
  const { params } = useTenantScope();
  const typed = number.trim();
  const { data } = useQuery({
    queryKey: ['directory', params],
    queryFn: () => api<{ people: { id: number; name: string; extensions: string[] }[] }>(`/organisation/directory${qs(params)}`),
    enabled: on && /^\d{2,6}$/.test(typed),
    staleTime: 5 * 60_000,
  });
  const person = on ? data?.people.find((p) => p.extensions.includes(typed)) : undefined;
  if (!person) return null;
  return (
    <span role="status" className="flex min-w-0 items-center gap-1.5 text-xs text-slate-600 dark:text-neutral-300">
      <span className="truncate">{person.name}</span>
      <PresenceOf id={person.id} as="brief" className="shrink-0" />
    </span>
  );
}

// -------------------------------------------------------- hearing and saying ---

/** Somebody is at the page: said at most this often, and only on a key, a click or the pointer moving. */
const SAY_MS = 45_000;
const LOOK_MS = 3000;
const SIGNS_OF_LIFE = ['pointerdown', 'pointermove', 'keydown', 'wheel'] as const;

/**
 * On every page of somebody whose account shows presence or has chat: hears
 * who changed, and says that somebody is here. Chat has to know as well, so
 * that it does not tell a phone of what its owner is looking at.
 */
export function PresenceWatcher() {
  const qc = useQueryClient();
  const said = useRef(0);
  useLive('presence', ({ people, again }: { people?: PersonPresence[]; again?: boolean }) => {
    const now = qc.getQueryData<Presence>(PRESENCE);
    // Of oneself there is more than the others are told.
    if (again || !now?.enabled || people?.some((p) => p.user_id === now.user_id)) void qc.invalidateQueries({ queryKey: PRESENCE });
    if (!people || !now?.enabled) return;
    const changed = new Map(people.map((p) => [p.user_id, p]));
    const known = new Set(now.people.map((p) => p.user_id));
    qc.setQueryData<Presence>(PRESENCE, {
      ...now,
      people: [...now.people.map((p) => changed.get(p.user_id) ?? p), ...people.filter((p) => !known.has(p.user_id))],
    });
  });
  useEffect(() => {
    const here = () => {
      if (document.visibilityState !== 'visible' || Date.now() - said.current < SAY_MS) return;
      said.current = Date.now();
      void api('/presence/active', { method: 'POST', background: true }).catch(() => undefined);
    };
    here();
    for (const sign of SIGNS_OF_LIFE) window.addEventListener(sign, here, { passive: true });
    document.addEventListener('visibilitychange', here);
    // What changed while nobody could tell this page.
    let was = isLive();
    const timer = setInterval(() => {
      const live = isLive();
      if (live !== was) void qc.invalidateQueries({ queryKey: PRESENCE });
      was = live;
    }, LOOK_MS);
    return () => {
      for (const sign of SIGNS_OF_LIFE) window.removeEventListener(sign, here);
      document.removeEventListener('visibilitychange', here);
      clearInterval(timer);
    };
  }, [qc]);
  return null;
}

// -------------------------------------------------------------- one's own ---

/** What colleagues see of the person signed in, in the corner of every page. */
export function MyPresence() {
  const presence = usePresence();
  const [open, setOpen] = useState(false);
  const mine = presence?.people.find((p) => p.user_id === presence.user_id);
  if (!presence?.me || !mine) return null;
  return (
    <>
      <Button variant="ghost" size="sm" className="max-sm:min-w-8 max-sm:px-1" onClick={() => setOpen(true)} aria-label={`You are shown as: ${inWords(mine)}. Change it`} title="What your colleagues see. Press to change it">
        <Sign state={mine.state} />
        <span className="hidden max-w-40 truncate sm:inline">{mine.says}</span>
      </Button>
      {/*
        Not inside the bar at the top of the page: its blur would hold a dialog
        within it. In the page, as every other dialog is, and not at the end of
        it: a browser phone call in the corner comes after the page and stays
        above the dialog, where Answer and Hang up can be pressed.
      */}
      {open && createPortal(<Choose me={presence.me} onClose={() => setOpen(false)} />, document.getElementById('main') ?? document.body)}
    </>
  );
}

const CHOICES: [value: Chosen['manual'], said: string, hint: string][] = [
  ['', 'As it is', 'Available while you are at this page, on a call while you are on one'],
  ['away', 'Away', 'On a call is still shown while you are on one'],
  ['dnd', 'Do not disturb', 'And Team chat makes no sound or notice, here or on your phone app'],
];

function Choose({ me, onClose }: { me: NonNullable<Presence['me']>; onClose: () => void }) {
  const [manual, setManual] = useState(me.manual);
  const [text, setText] = useState(me.text);
  const [ends, setEnds] = useState(me.until ? 'same' : 'never');
  const [at, setAt] = useState('');
  const save = useAction({
    request: (body: Chosen) => put('/presence/me', body),
    invalidate: [PRESENCE],
    onDone: onClose,
  });
  const quiet = me.lines.filter((l) => l.dnd);
  const something = Boolean(manual || text.trim());
  const when = () => {
    if (!something || ends === 'never') return null;
    if (ends === 'same') return me.until;
    if (ends === 'today') return fromLocalInput(`${localInput(new Date().toISOString()).slice(0, 10)}T23:59`);
    if (ends === 'at') return fromLocalInput(at);
    return new Date(Date.now() + Number(ends) * 60_000).toISOString();
  };
  return (
    <Modal open onClose={onClose} title="What your colleagues see" description="Everybody on the account who can open this portal sees it. Nobody is told who you are on a call with">
      <form
        className="space-y-4 text-sm text-slate-700 dark:text-neutral-300"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate({ manual, text: text.trim(), until: when() });
        }}
      >
        <ErrorNote error={save.error} />
        <fieldset className="space-y-2">
          <legend className="mb-1.5 text-xs font-medium">Show me as</legend>
          {CHOICES.map(([value, said, hint]) => (
            <label key={value} className="flex items-start gap-2 [@media(pointer:coarse)]:py-1">
              <input type="radio" name="manual" className="mt-0.5" checked={manual === value} onChange={() => setManual(value)} />
              <span>{said}<span className="block text-xs text-slate-500 dark:text-neutral-400">{hint}</span></span>
            </label>
          ))}
        </fieldset>
        <Field label="A few words, if you like">
          <Input value={text} maxLength={TEXT_MAX} placeholder="At lunch, back at 1" onChange={(e) => setText(e.target.value)} />
        </Field>
        <Field label="Until" hint={ends === 'at' ? `In ${currentZone().replace(/_/g, ' ')} time` : undefined}>
          <Select value={ends} disabled={!something} onChange={(e) => setEnds(e.target.value)}>
            <option value="never">I change it</option>
            {me.until && <option value="same">{until(me.until)}, as it is now</option>}
            <option value="30">30 minutes from now</option>
            <option value="60">An hour from now</option>
            <option value="today">The end of today</option>
            <option value="at">A date and time</option>
          </Select>
        </Field>
        {ends === 'at' && something && (
          <Input type="datetime-local" aria-label="Until this date and time" value={at} min={localInput(new Date().toISOString())} required onChange={(e) => setAt(e.target.value)} />
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={save.isPending}>Save</Button>
        </div>
        <p className="border-t border-slate-200 pt-3 text-xs text-slate-600 dark:border-neutral-800 dark:text-neutral-300">
          {quiet.length > 0
            ? `Extension ${quiet.map((l) => l.number).join(' and ')} is on do not disturb, so its phones do not ring. That is a setting of the line, and nothing here changes it.`
            : 'Nothing here stops your phone ringing. Do not disturb for calls is a setting of your line.'}
        </p>
      </form>
    </Modal>
  );
}

// ------------------------------------------------------- the account's switch ---

export function PresenceSettingsCard({ tenantId, className }: { tenantId: number; className?: string }) {
  const { user, isCustomer } = useAuth();
  const mine = user?.role === 'customer_admin';
  const key = ['presence-settings', tenantId];
  const { data, error } = useQuery({
    queryKey: key,
    queryFn: () => api<{ enabled: boolean; chosen: boolean }>(`/presence/settings${isCustomer ? '' : qs({ tenantId })}`),
  });
  const save = useAction({
    request: (enabled: boolean) => put('/presence/settings', { enabled }),
    invalidate: [key, PRESENCE],
    success: (d: { enabled: boolean }) => (d.enabled ? 'On. It is beside each name in the directory' : 'Off. Nobody sees who is available'),
  });
  return (
    <Card className={className}>
      <CardHeader title="Who is available" subtitle="People on the account see beside each name whether somebody is available, away or on a call" />
      <div className="space-y-3 p-5 text-sm text-slate-700 dark:text-neutral-300">
        <ErrorNote error={error || save.error} />
        <Toggle label="Show who is available" checked={Boolean(data?.enabled)} disabled={!data || !mine || save.isPending} onChange={(v) => save.mutate(v)} />
        {data && !data.chosen && (
          <p className="text-xs text-slate-600 dark:text-neutral-300">
            {data.enabled ? 'On because Team chat is. Turned off here, it stays off.' : 'It comes on with Team chat, and can be on without it.'}
          </p>
        )}
        <p className="text-xs text-slate-500 dark:text-neutral-400">
          Everybody who can open this portal sees everybody else on the account. It says on a call and never with whom, and a call to 911 looks like any
          other. No record is kept of who was available when, and nobody can ask for one. Your phone company does not see it. Calls ring exactly as they
          do without it.
        </p>
      </div>
    </Card>
  );
}
