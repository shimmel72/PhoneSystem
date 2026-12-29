import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, onSessionOver, sessionOver } from '../lib/api';
import { useAuth } from '../lib/auth';
import { numberToCall } from '../lib/dial';
import { toastMessage } from '../lib/errors';
import { phone as shown } from '../lib/format';
import { post } from '../lib/hooks';
import { isLive, useLive } from '../lib/live';
import { useSoftphone, useSoftphoneStatus } from './softphone';
import { Button, Field, Select, cx, useToast } from './ui';

/**
 * A phone number on the page is a button that calls it.
 *
 * With the browser phone connected in this tab, the call is made there, the way
 * the keypad on the Browser phone page makes one (softphone.tsx `dial`, so 911
 * rules and the question whether the person is still signed in are the same).
 * Otherwise the person's own phone rings, and calls the number when it is
 * picked up (server/src/lib/click-call.js decides which phone and whether).
 *
 * Never 911 or its kind, in any form: see numberToCall in lib/dial.ts. The
 * server refuses them as well, but the browser phone would place such a call,
 * and it is asked here, at the moment of the press, and not only when the
 * number is drawn.
 *
 * Staff looking at a customer's account have no phone on it, so for them, and
 * for somebody with no phone, a number is plain text, as it always was.
 */

type Mine = { line: string | null; lines: string[]; phones: { id: number; label: string; kind: string; line: string }[] };

/** The answer to placing a call, and to asking how it went. */
type Placed = { call_id: string; state: string; message: string; device: { id: number; label: string } };

type Is = 'outside' | 'extension' | undefined;

type Shown = {
  number: string;
  name: string;
  is: Is;
  state: 'asking' | 'ringing' | 'answered' | 'failed';
  message: string;
  id: string;
};

type Ctx = {
  /** Whether this person can call at all from here. */
  ready: boolean;
  /** Their own lines: nobody rings themselves. */
  own: string[];
  call: (number: string, name: string, is: Is) => void;
  phones: Mine['phones'];
  choice: string;
  choose: (choice: string) => void;
};

const ClickToCall = createContext<Ctx | null>(null);

/** Asked of the server for a little longer than the phone rings. */
const ASK_FOR_MS = 32_000;
/** How long that the phone was picked up stays to be read. */
const READ_MS = 7000;

/** Which phone this browser calls with: at the desk another one than on the road. */
const choiceKey = (user: { id: number }) => `phonesystem.callwith.${user.id}`;
const remembered = (key: string) => {
  try {
    return localStorage.getItem(key) ?? '';
  } catch {
    return ''; // storage is blocked: the choice lasts as long as the page
  }
};

/** Makes the numbers inside it buttons, and says how a call went. Around the pages, in the layout. */
export function ClickToCallProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const toast = useToast();
  const softphone = useSoftphone();
  const over = useSyncExternalStore(onSessionOver, sessionOver);
  const onAccount = Boolean(user && !user.is_staff && user.tenant_id && !user.password_due);
  const { data: mine } = useQuery({
    queryKey: ['my-phones', user?.id],
    queryFn: () => api<Mine>('/my/phones', { background: true }),
    enabled: onAccount && !over,
    staleTime: 5 * 60_000,
  });

  const key = choiceKey(user ?? { id: 0 });
  const [chosen, setChosen] = useState(() => remembered(key));
  const choose = useCallback((next: string) => {
    setChosen(next);
    try {
      if (next) localStorage.setItem(key, next);
      else localStorage.removeItem(key);
    } catch {
      // Nothing to remember it in.
    }
  }, [key]);

  const [call, setCall] = useState<Shown | null>(null);
  const [touched, setTouched] = useState(false);
  // Read when a number is pressed, not when it was drawn: a table of calls
  // does not have to be drawn again for the browser phone to have connected.
  const now = useRef({ softphone, mine, call, chosen });
  now.current = { softphone, mine, call, chosen };

  const place = useCallback((shownNumber: string, name: string, is: Is) => {
    const number = numberToCall(shownNumber, is);
    if (!number) return;
    const { softphone: web, mine: own, call: last, chosen: wish } = now.current;
    const device = own?.phones.find((p) => String(p.id) === wish);
    if ((web?.call && web.call.phase !== 'ended') || web?.waiting) {
      toast('You are on a call in the browser phone. Finish it, or pass it on, before you call somebody else.', 'warning');
      return;
    }
    // The browser phone, unless another phone was chosen that is still there.
    if (web?.line === 'ready' && !device) {
      setCall(null);
      web.dial(number);
      return;
    }
    if (last && (last.state === 'asking' || last.state === 'ringing')) {
      toast('Your phone is already ringing for another call. Pick it up, or wait until it stops.', 'warning');
      return;
    }
    const say = (patch: Partial<Shown>) => setCall({ number: shownNumber, name, is, state: 'failed', message: '', id: '', ...patch });
    // With no line of their own, the phone they carry says which line it is.
    const from = device ?? (own?.line ? null : own?.phones[0]);
    const line = from?.line ?? own?.line;
    if (!line) return void say({ message: 'Your browser phone is not connected in this tab.' });
    setTouched(false);
    say({ state: 'asking', message: 'Asking your phone to ring…' });
    void post('/system/originate', { from: line, to: number, ...(from ? { device_id: from.id } : {}) }).then(
      (d: Placed) => say(
        d.state === 'ringing'
          ? { state: 'ringing', id: d.call_id, message: `${d.device.label} is ringing. Pick it up to place the call.` }
          : { message: d.message },
      ),
      (err) => say({ message: toastMessage(err) }),
    );
  }, [toast]);

  // Did they pick it up? The answer to placing the call cannot say. The server
  // does, at once, over the live connection, and it is asked as well: at the
  // pace it always was where there is no such connection.
  const id = call?.state === 'ringing' ? call.id : '';
  const early = useRef<Placed | null>(null);
  const became = useCallback((d: Placed) => {
    if (d.state === 'ringing') return;
    setCall((c) => (c?.id === d.call_id && c.state === 'ringing' ? { ...c, state: d.state === 'answered' ? 'answered' : 'failed', message: d.message } : c));
  }, []);
  useLive('click.result', (d: Placed) => {
    early.current = d;
    became(d);
  }, call?.state === 'asking' || call?.state === 'ringing');
  useEffect(() => {
    if (!id) return;
    // It can be over before the answer to placing it is here.
    if (early.current?.call_id === id) return became(early.current);
    const until = Date.now() + ASK_FOR_MS;
    let turn = 0;
    const t = window.setInterval(() => {
      if (Date.now() > until) {
        return setCall((c) => (c?.id === id ? { ...c, state: 'failed', message: 'The phone system did not say what became of this call.' } : c));
      }
      // The first time always: the connection may be newer than the answer.
      if (turn++ % 4 && isLive()) return;
      api<Placed>(`/system/originate/${id}`, { background: true }).then(became, () => undefined); // asked again in a moment
    }, 1500);
    return () => window.clearInterval(t);
  }, [id, became]);
  const done = call?.state === 'answered' && !touched;
  useEffect(() => {
    if (!done) return;
    const t = window.setTimeout(() => setCall(null), READ_MS);
    return () => window.clearTimeout(t);
  }, [done]);

  const phones = mine?.phones;
  const web = Boolean(softphone?.status?.config) || softphone?.line === 'ready';
  const value = useMemo<Ctx>(
    () => ({
      ready: onAccount && !over && (Boolean(phones?.length) || web),
      own: mine?.lines ?? [],
      call: place,
      phones: phones ?? [],
      choice: phones?.some((p) => String(p.id) === chosen) ? chosen : '',
      choose,
    }),
    [onAccount, over, phones, web, mine, place, chosen, choose],
  );

  return (
    <ClickToCall.Provider value={value}>
      {children}
      {/* Under the browser phone's own corner: a call in it comes first. */}
      {call && !over && !softphone?.call && (
        <div
          role="region"
          aria-label="Call from your phone"
          className="fixed right-4 bottom-4 z-40 w-[min(22rem,calc(100vw-2rem))] space-y-3 rounded-xl border border-slate-200 bg-white p-4 shadow-lg dark:border-neutral-700 dark:bg-neutral-900"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs font-medium tracking-wide text-slate-500 uppercase dark:text-neutral-400">{WORDS[call.state]}</p>
              <p className="text-base font-semibold break-words text-slate-900 dark:text-neutral-100">
                {call.name ? `${call.name} ` : ''}
                <span className="tnum whitespace-nowrap">{shown(call.number)}</span>
              </p>
            </div>
            <Button size="sm" variant="ghost" className="shrink-0" onClick={() => setCall(null)}>
              Close
            </Button>
          </div>
          <p role="status" className={cx('text-sm', call.state === 'failed' ? 'text-red-700 dark:text-red-400' : 'text-slate-700 dark:text-neutral-300')}>
            {call.message}
          </p>
          {call.state === 'failed' && (
            <div className="flex flex-wrap items-center gap-3">
              <Button size="sm" variant="primary" onClick={() => place(call.number, call.name, call.is)}>
                Try again
              </Button>
              {web && softphone?.line !== 'ready' && (
                <Link to="/phone" className="text-sm text-brand-600 hover:underline dark:text-brand-400" onClick={() => setCall(null)}>
                  Connect the browser phone
                </Link>
              )}
            </div>
          )}
          <div onFocus={() => setTouched(true)}>
            <CallWith />
          </div>
        </div>
      )}
    </ClickToCall.Provider>
  );
}

const WORDS: Record<Shown['state'], string> = {
  asking: 'Calling',
  ringing: 'Pick up your phone',
  answered: 'Placing the call',
  failed: 'Not called',
};

/** Which phone pressing a number uses, in this browser. Nothing where there is nothing to choose. */
export function CallWith() {
  const { data: browserPhone } = useSoftphoneStatus(false);
  const ctx = useContext(ClickToCall);
  const web = Boolean(browserPhone?.config);
  // Where the browser phone is somebody's only one, or a desk phone is.
  const others = ctx?.phones.filter((p) => p.kind !== 'webrtc') ?? [];
  if (!ctx?.ready || others.length + (web ? 1 : 0) < 2) return null;
  const several = new Set(others.map((p) => p.line)).size > 1;
  return (
    <Field label="When you press a number, call with">
      <Select value={ctx.choice} onChange={(e) => ctx.choose(e.target.value)}>
        <option value="">{web ? 'The browser phone, or whichever phone is on' : 'Whichever phone is on'}</option>
        {others.map((p) => (
          <option key={`${p.line}-${p.id}`} value={p.id}>
            {p.label}
            {several ? `, extension ${p.line}` : ''}
          </option>
        ))}
      </Select>
    </Field>
  );
}

/**
 * A number, as a button that calls it where it can be called.
 *
 * `is` where the page knows that it belongs to somebody outside, or that only
 * an extension is meant (numberToCall in lib/dial.ts). `children` where it is
 * written another way than phone() has it. Not to be put inside another button
 * or a link.
 */
export function PhoneNumber({
  value, name = '', is, className, children,
}: { value: string | null | undefined; name?: string | null; is?: Is; className?: string; children?: ReactNode }) {
  const ctx = useContext(ClickToCall);
  const words = children ?? shown(value);
  const number = ctx?.ready ? numberToCall(value, is) : null;
  if (!ctx || !number || ctx.own.includes(number)) return <span className={cx('tnum', className)}>{words}</span>;
  const said = /^\d{2,6}$/.test(number) ? `extension ${number}` : shown(value);
  return (
    <button
      type="button"
      title={`Call ${said}`}
      aria-label={`Call ${name ? `${name}, ` : ''}${said}`}
      className={cx(
        'tnum cursor-pointer rounded text-left text-brand-700 underline decoration-brand-700/30 decoration-dotted underline-offset-4 select-text',
        'hover:decoration-solid hover:decoration-current dark:text-brand-300 dark:decoration-brand-300/40',
        'focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500',
        '[@media(pointer:coarse)]:py-1.5',
        className,
      )}
      onClick={(e) => {
        // In a row that opens something, a press on the number is only the number's.
        e.stopPropagation();
        ctx.call(String(value), name ?? '', is);
      }}
    >
      {words}
    </button>
  );
}

/**
 * The two ends of a call in a list of them. Of a call from outside the caller
 * can be rung back, and of a call out the number called; the other end is one
 * of the account's own, and only an extension of it is somebody to ring.
 */
type Listed = { src: string; dst: string; direction: string };
export const CallFrom = ({ call, className }: { call: Listed; className?: string }) => (
  <PhoneNumber value={call.src} is={call.direction === 'inbound' ? 'outside' : 'extension'} className={className} />
);
export const CallTo = ({ call, className }: { call: Listed; className?: string }) => (
  <PhoneNumber value={call.dst} is={call.direction === 'outbound' ? 'outside' : 'extension'} className={className} />
);

/** Numbers in something somebody wrote, as people write them: an order number is not taken for one. */
const WRITTEN = /(?<![\w.+-])(?:\+\d{8,15}|(?:\+?1[ .-]?)?(?:\(\d{3}\) ?|\d{3}[ .-])\d{3}[ .-]\d{4})(?![\w-])/g;

/** Text with the phone numbers in it to press. Its line breaks stay as they are. */
export function NumbersInText({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let at = 0;
  for (const found of text.matchAll(WRITTEN)) {
    parts.push(text.slice(at, found.index), <PhoneNumber key={found.index} value={found[0]} is="outside">{found[0]}</PhoneNumber>);
    at = found.index + found[0].length;
  }
  return <>{parts}{text.slice(at)}</>;
}
