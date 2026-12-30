import { useEffect, useState, type CSSProperties } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, phoneBusy } from '../lib/api';
import { useAuth } from '../lib/auth';
import { put, useAction } from '../lib/hooks';
import { useLive } from '../lib/live';
import { phone } from '../lib/format';
import { useSoftphone } from './softphone';
import { Card, CardHeader, ErrorNote, Toggle } from './ui';

/**
 * Who is calling, in the corner of the page while a phone of this person's rings
 * (server/src/services/ring-notice.js).
 *
 * A notice, and no more. It answers nothing and has no button that touches the
 * call, takes no focus and makes no sound. It sits under the header, at the
 * other end from the browser phone's own panel and beneath it, and is gone
 * altogether while that phone is on a call with 911 or may be rung back by it,
 * and on the page with the dial pad. On the chat page that panel moves up to
 * the header, out of the way of where one types, so the notice goes under it
 * there instead of being hidden behind it.
 */

type Contact = { name: string; company: string; link: string; service: string };
type Ring = {
  call: string; line: string; number: string; name: string; direction: 'inbound' | 'internal'; at: string;
  via: { kind: 'ring_group' | 'queue'; name: string } | null; contacts: Contact[];
};
type Data = { on: boolean; line: boolean; ringing: Ring[] };

/** By person: another who signs in on this page has their own. */
const keyOf = (user: { id: number } | null | undefined) => ['ring-notice', user?.id ?? 0];
const idOf = (r: { call: string; line: string }) => `${r.call} ${r.line}`;
/** While something is shown: whether it still rings, should the word that it stopped have been lost. */
const STILL_MS = 5000;
/** An answer that is this late is not coming, and nobody knows whether it still rings. */
const SILENT_MS = 15_000;

const useRinging = (user: { id: number; is_staff?: boolean } | null | undefined) =>
  useQuery({
    queryKey: keyOf(user),
    queryFn: () => api<Data>('/my/ring-notice', { background: true }),
    enabled: Boolean(user && !user.is_staff),
    retry: false,
    // Asked without a network too: an answer that fails takes the notice away, and one that waits for the network does not.
    networkMode: 'always',
    refetchInterval: (q) => (q.state.data?.on && q.state.data.ringing.length && !q.state.error ? STILL_MS : false),
    refetchIntervalInBackground: true,
  });

/** How far down the page the browser phone's panel reaches while it sits at the top, or 0 while it does not. */
function useDockBottom(on: boolean) {
  const [bottom, setBottom] = useState(0);
  useEffect(() => {
    if (!on) return void setBottom(0);
    const measure = () => {
      const dock = document.querySelector('[role="dialog"][aria-label="Browser phone call"]');
      setBottom(dock ? Math.ceil(dock.getBoundingClientRect().bottom) : 0);
    };
    measure();
    const seen = new ResizeObserver(measure);
    const watch = new MutationObserver(() => {
      measure();
      const dock = document.querySelector('[role="dialog"][aria-label="Browser phone call"]');
      if (dock) seen.observe(dock);
    });
    watch.observe(document.body, { childList: true, subtree: true });
    window.addEventListener('resize', measure);
    return () => { seen.disconnect(); watch.disconnect(); window.removeEventListener('resize', measure); };
  }, [on]);
  return bottom;
}

export function RingNotice({ hidden, underCall }: { hidden?: boolean; underCall?: boolean }) {
  const { user } = useAuth();
  const softphone = useSoftphone();
  const queries = useQueryClient();
  const [closed, setClosed] = useState<string[]>([]);
  const { data, error, dataUpdatedAt } = useRinging(user);
  const [late, setLate] = useState(0);
  const some = Boolean(data?.ringing.length);
  useEffect(() => {
    if (!some) return;
    const t = setTimeout(() => setLate(dataUpdatedAt), SILENT_MS);
    return () => clearTimeout(t);
  }, [some, dataUpdatedAt]);
  const KEY = keyOf(user);
  const on = Boolean(data?.on);
  // An answer still on its way is older than what is heard now, so it is let go
  // of first: giving it up puts back what was there before it.
  const now = async (change: (ringing: Ring[]) => Ring[]) => {
    await queries.cancelQueries({ queryKey: KEY });
    queries.setQueryData<Data>(KEY, (had) => had && { ...had, ringing: change(had.ringing) });
  };
  useLive('ring', (d: { ringing: Ring[] }) => void now(() => d.ringing), on);
  useLive('ring.contact', (d: { call: string; line: string; contacts: Contact[] }) =>
    void now((ringing) => ringing.map((r) => (idOf(r) === idOf(d) ? { ...r, contacts: d.contacts } : r))), on);
  // The connection is there, or there again: what it did not say meanwhile.
  useLive('live', () => void queries.invalidateQueries({ queryKey: KEY }), on);

  const emergency = Boolean(softphone?.onEmergency || (softphone && softphone.ringBackUntil > Date.now()) || phoneBusy('911') || phoneBusy('callback'));
  // An answer that did not come: better nothing than a call that has long been over.
  const ringing = on && !error && late !== dataUpdatedAt && !emergency && !hidden ? (data?.ringing ?? []).filter((r) => !closed.includes(idOf(r))) : [];
  const dockBottom = useDockBottom(Boolean(underCall && softphone?.call && ringing.length));
  const below: CSSProperties | undefined = dockBottom ? { top: dockBottom + 8 } : undefined;
  return (
    <div aria-live="polite" style={below} className="pointer-events-none fixed top-16 right-4 z-30 flex w-[min(20rem,calc(100vw-2rem))] flex-col gap-2">
      {ringing.slice(0, 3).map((r) => <Notice key={idOf(r)} ring={r} onClose={() => setClosed([...closed.slice(-20), idOf(r)])} />)}
    </div>
  );
}

function Notice({ ring, onClose }: { ring: Ring; onClose: () => void }) {
  const number = /\d{3}/.test(ring.number) ? (ring.direction === 'internal' ? ring.number : phone(ring.number)) : '';
  // Theirs first: it is the name somebody here gave them.
  const title = ring.contacts.length === 1 ? ring.contacts[0].name || ring.name : ring.name;
  return (
    <section
      aria-label="Your phone is ringing"
      className="pointer-events-auto rounded-xl border border-slate-200 bg-white p-3 shadow-lg dark:border-neutral-700 dark:bg-neutral-900"
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            {ring.direction === 'internal' ? 'A colleague is calling' : 'Calling'} your line {ring.line}
            {ring.via && `, through ${ring.via.name}`}
          </p>
          <p className="text-sm font-semibold break-words text-slate-900 dark:text-neutral-100">{title || number || 'Hidden number'}</p>
          {title && number && <p className="tnum text-sm text-slate-700 dark:text-neutral-300">{number}</p>}
        </div>
        <button
          type="button"
          aria-label="Close this notice. The phone goes on ringing"
          title="Close this notice. The phone goes on ringing"
          onClick={onClose}
          className="-mt-1 -mr-1 grid h-8 w-8 shrink-0 place-items-center rounded-md text-slate-500 hover:bg-slate-100 dark:text-neutral-400 dark:hover:bg-neutral-800 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11"
        >
          ×
        </button>
      </div>
      {ring.contacts.length > 0 && (
        <ul className="mt-1.5 space-y-1 border-t border-slate-100 pt-1.5 text-sm dark:border-neutral-800">
          {ring.contacts.map((c) => (
            <li key={c.link} className="min-w-0 break-words text-slate-700 dark:text-neutral-300">
              {(ring.contacts.length > 1 || c.company) && <span>{[ring.contacts.length > 1 && c.name, c.company].filter(Boolean).join(', ')} </span>}
              {c.link && <a className="text-brand-600 hover:underline dark:text-brand-400" href={c.link} target="_blank" rel="noopener noreferrer">Open in {c.service}</a>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Under one's own settings. For somebody with no line there is nothing to switch on. */
export function RingNoticeCard() {
  const { user } = useAuth();
  const queries = useQueryClient();
  const { data } = useRinging(user);
  const KEY = keyOf(user);
  // Told once more when it is opened: somebody may have been given a line since.
  useEffect(() => void queries.invalidateQueries({ queryKey: KEY }), [queries, user?.id]);
  const save = useAction({
    request: (on: boolean) => put('/my/ring-notice', { on }),
    invalidate: [KEY],
    success: (d: Data) => (d.on ? 'You see who is calling while your phone rings' : 'Switched off'),
  });
  if (!data?.line) return null;
  return (
    <Card>
      <CardHeader title="Who is calling" subtitle="On this portal's open page, while a phone on your line rings" />
      <div className="space-y-3 p-5">
        <Toggle checked={data.on} label="Show who is calling" disabled={save.isPending} onChange={(on) => save.mutate(on)} />
        <p className="text-xs text-slate-500 dark:text-neutral-400">
          The number, and the name from your Directory or from HubSpot, Zoho CRM, Salesforce or Zendesk if your company connected one. It is a notice: you answer on your phone. It shows on every computer and browser you are signed in to, and nobody else sees it. Nothing is shown of calls with 911, or while 911 may be ringing back.
        </p>
        <ErrorNote error={save.error} />
      </div>
    </Card>
  );
}
