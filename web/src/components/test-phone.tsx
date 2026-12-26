import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { post, useAction } from '../lib/hooks';
import { Badge, Button, Card, ErrorNote, Field, Input, LoadingBlock, Modal, Select, StatusDot, cx, type Tone } from './ui';

/**
 * A virtual phone on the page: what its file says, what it became, and, once
 * it is plugged in, what the switch does with it.
 *
 * The drawing is of a desk phone in general. It is not a picture of any
 * maker's product, and it says only what the file said: a key is on it because
 * the file puts one there.
 */

export type VirtualPhone = { id: string; vendor: string; name: string; starter: string; line_keys: number | null; codecs: string[] | null; in_guide: boolean };
export type Result = 'pass' | 'problem' | 'warning' | 'not_known';
type Check = { id: string; result: Result; title: string; detail: string; parameters?: string[]; source?: { title: string; url?: string } };
type Key = { position: number; type: string; label: string; target: string };
type Line = { index: number; enabled: boolean | null; user: string; display_name: string; label: string; server: string };
type Dst = { saving_minutes: number; start: Change; end: Change };
type Change = { month: number; week: number; weekday: number; hour: number };
export type Report = {
  phone: VirtualPhone;
  phone_guessed: boolean;
  template: { vendor: string; model: string } | null;
  transport: string;
  steps: { name: string; why: string; status: number; outcome: string; note: string }[];
  files: { name: string; kind: string; text: string }[];
  state: { label: string; lines: Line[]; keys: Key[]; clock: { offset_minutes: number | null; dst: Dst | null; hours: number | null } } | null;
  checks: Check[];
  verdict: Result;
  counts: Record<Result, number>;
  limits: string;
};
type Call = {
  id: string; direction: 'in' | 'out'; state: 'ringing' | 'calling' | 'answered' | 'ended'; name: string; number: string;
  secure: boolean; codec: string; heard: string; hearing_now: boolean; reason: string; note: string;
};
type Lamp = { position: number; label: string; target: string; state: 'asking' | 'off' | 'ringing' | 'busy' | 'dark'; note: string };
export type Session = {
  id: string; device_id: number; device_label: string; test_phone: boolean; phone: { id: string; vendor: string; name: string } | null; extension: string;
  status: 'reading' | 'waiting' | 'registering' | 'ready' | 'ended'; ended: string; started_by: string; ends_at: string;
  steps: { at: string; result: Result | 'info'; text: string; sip: string; advice: string }[];
  live: { registered: boolean; lamps: Lamp[]; voicemail: { state: string; waiting: boolean; messages: number | null; note: string }; calls: Call[] } | null;
};
export type Catalogue = {
  data: VirtualPhone[]; limits: string; live_limit: string; transports: string[]; default_transport: string;
  live: { ok: boolean; reason: string; minutes: number; max_minutes: number; hours: number; test_phones: number; account: number };
};

const BASE = '/provisioning/test-phones';

export const useCatalogue = () =>
  useQuery({ queryKey: ['test-phone-catalogue'], queryFn: () => api<Catalogue>(`${BASE}/catalogue`, { envelope: true }) });

export const TRANSPORT_WORDS: Record<string, string> = {
  'transport-udp': 'UDP, not encrypted',
  'transport-tcp': 'TCP, not encrypted',
  'transport-tls': 'TLS, encrypted',
};

const RESULT: Record<Result, { word: string; tone: Tone }> = {
  problem: { word: 'Problem', tone: 'critical' },
  warning: { word: 'Warning', tone: 'warning' },
  not_known: { word: 'Not known', tone: 'info' },
  pass: { word: 'Pass', tone: 'good' },
};
const ORDER: Result[] = ['problem', 'warning', 'not_known', 'pass'];

export function ResultBadge({ result, children }: { result: Result; children?: ReactNode }) {
  return <Badge tone={RESULT[result].tone}>{children ?? RESULT[result].word}</Badge>;
}

export function Counts({ counts }: { counts: Record<Result, number> }) {
  return (
    <span className="flex flex-wrap gap-1.5">
      {ORDER.filter((r) => counts[r]).map((r) => (
        <ResultBadge key={r} result={r}>
          {counts[r]} {RESULT[r].word.toLowerCase()}
        </ResultBadge>
      ))}
    </span>
  );
}

/** What a virtual phone cannot prove. On every screen that shows a result. */
export function Limits({ children }: { children: ReactNode }) {
  return (
    <p className="rounded-lg bg-slate-50 px-3 py-2.5 text-xs leading-relaxed text-slate-600 dark:bg-neutral-950 dark:text-neutral-400">
      {children}
    </p>
  );
}

/* ----------------------------------------------------------- the results -- */

function CheckRow({ check }: { check: Check }) {
  return (
    <li className="flex flex-col gap-1 py-2.5 sm:flex-row sm:gap-3">
      <span className="shrink-0 sm:w-20">
        <ResultBadge result={check.result} />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium break-words text-slate-900 dark:text-neutral-100">{check.title}</p>
        <p className="mt-0.5 text-xs leading-relaxed break-words text-slate-600 dark:text-neutral-400">{check.detail}</p>
        {check.source && (
          <p className="mt-0.5 text-[11px] break-words text-slate-500 dark:text-neutral-500">
            From:{' '}
            {check.source.url ? (
              <a className="underline underline-offset-2 hover:text-brand-600" href={check.source.url} target="_blank" rel="noreferrer">
                {check.source.title}
              </a>
            ) : (
              check.source.title
            )}
          </p>
        )}
      </div>
    </li>
  );
}

export function Checks({ checks }: { checks: Check[] }) {
  const [passes, setPasses] = useState(false);
  const rest = ORDER.filter((r) => r !== 'pass').flatMap((r) => checks.filter((c) => c.result === r));
  const good = checks.filter((c) => c.result === 'pass');
  return (
    <div>
      {!rest.length && <p className="py-2 text-sm text-slate-600 dark:text-neutral-400">Nothing wrong was found.</p>}
      <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
        {rest.map((c, i) => <CheckRow key={`${c.id}-${i}`} check={c} />)}
        {passes && good.map((c, i) => <CheckRow key={`${c.id}-p${i}`} check={c} />)}
      </ul>
      {good.length > 0 && (
        <Button size="sm" variant="ghost" className="mt-1" aria-expanded={passes} onClick={() => setPasses((v) => !v)}>
          {passes ? 'Hide' : 'Show'} the {good.length} that passed
        </Button>
      )}
    </div>
  );
}

/** The settings a phone passes over, or may: a phone never says so itself. */
function Ignored({ checks }: { checks: Check[] }) {
  const groups = [
    { ids: ['misspelt', 'value'], title: 'It would ignore these' },
    { ids: ['unknown', 'unconfirmed'], title: 'It may ignore these: we could not find them in the maker’s documents' },
  ]
    .map((g) => ({ ...g, names: [...new Set(checks.filter((c) => g.ids.includes(c.id)).flatMap((c) => c.parameters ?? []))] }))
    .filter((g) => g.names.length);
  if (!groups.length) return <p className="text-sm text-slate-600 dark:text-neutral-400">Nothing. Every setting in the file is one the maker documents.</p>;
  return (
    <div className="space-y-3">
      {groups.map((g) => (
        <div key={g.title}>
          <p className="mb-1 text-xs font-medium text-slate-700 dark:text-neutral-300">{g.title} ({g.names.length})</p>
          <p className="max-h-40 overflow-y-auto rounded-lg bg-slate-50 px-3 py-2 font-mono text-[11px] leading-relaxed break-all text-slate-700 dark:bg-neutral-950 dark:text-neutral-300">
            {g.names.join(', ')}
          </p>
        </div>
      ))}
    </div>
  );
}

function Files({ report }: { report: Report }) {
  return (
    <div className="space-y-4">
      <ol className="space-y-1.5">
        {report.steps.map((s, i) => (
          <li key={i} className="text-xs text-slate-600 dark:text-neutral-400">
            <span className="font-mono break-all text-slate-900 dark:text-neutral-100">{s.name}</span>{' '}
            <Badge tone={s.status === 200 ? 'good' : 'neutral'}>{s.status === 200 ? 'got it' : `not there (${s.status})`}</Badge>
            <span className="block">{s.why} {s.note}</span>
          </li>
        ))}
      </ol>
      {report.files.map((f) => (
        <div key={f.name}>
          <p className="mb-1.5 font-mono text-xs break-all text-slate-700 dark:text-neutral-300">{f.name}</p>
          <pre tabIndex={0} className="max-h-80 overflow-auto rounded-lg bg-slate-900 px-3 py-2.5 font-mono text-[11px] leading-relaxed text-slate-100">
            {f.text}
          </pre>
        </div>
      ))}
      {report.files.length > 0 && <p className="text-xs text-slate-500 dark:text-neutral-400">Passwords are hidden here. The phone gets the real ones.</p>}
    </div>
  );
}

const SECTIONS = [
  { id: 'results', label: 'Results' },
  { id: 'ignored', label: 'What it ignored' },
  { id: 'file', label: 'Its files' },
] as const;

export function ReportView({ report }: { report: Report }) {
  const [section, setSection] = useState<(typeof SECTIONS)[number]['id']>('results');
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-2" role="tablist" aria-label="What the test found">
        {SECTIONS.map((s) => (
          <button
            key={s.id}
            type="button"
            role="tab"
            aria-selected={section === s.id}
            onClick={() => setSection(s.id)}
            className={cx(
              'rounded-md px-2.5 py-1.5 text-xs font-medium transition focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 [@media(pointer:coarse)]:min-h-11',
              section === s.id
                ? 'bg-slate-200 text-slate-900 dark:bg-neutral-700 dark:text-neutral-50'
                : 'text-slate-600 hover:bg-slate-100 dark:text-neutral-400 dark:hover:bg-neutral-800',
            )}
          >
            {s.label}
          </button>
        ))}
        <span className="sm:ml-auto"><Counts counts={report.counts} /></span>
      </div>
      {section === 'results' && <Checks checks={report.checks} />}
      {section === 'ignored' && <Ignored checks={report.checks} />}
      {section === 'file' && <Files report={report} />}
    </div>
  );
}

/* ----------------------------------------------------------- the drawing -- */

/** The nth weekday of a month at an hour, as the phone's rule words it. Five means the last. */
function changeAt(year: number, { month, week, weekday, hour }: Change) {
  const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  let day = 1 + ((weekday - first + 7) % 7) + (week - 1) * 7;
  while (day > new Date(Date.UTC(year, month, 0)).getUTCDate()) day -= 7;
  return Date.UTC(year, month - 1, day, hour);
}

/** The time the phone would show, by the clock rules in its file and not this computer's. */
function phoneTime(clock: NonNullable<Report['state']>['clock'], now: number) {
  if (clock?.offset_minutes == null) return '--:--';
  let local = now + clock.offset_minutes * 60_000;
  if (clock.dst) {
    const year = new Date(local).getUTCFullYear();
    const [start, end] = [changeAt(year, clock.dst.start), changeAt(year, clock.dst.end)];
    if (start < end ? local >= start && local < end : local >= start || local < end) local += clock.dst.saving_minutes * 60_000;
  }
  return new Date(local).toLocaleTimeString('en-US', { timeZone: 'UTC', hour: 'numeric', minute: '2-digit', hour12: clock.hours !== 24 });
}

const LAMP: Record<Lamp['state'], { word: string; dot: string }> = {
  asking: { word: 'asking', dot: 'bg-slate-500' },
  off: { word: 'free', dot: 'bg-emerald-500' },
  ringing: { word: 'ringing', dot: 'bg-red-400 motion-safe:animate-pulse' },
  busy: { word: 'in use', dot: 'bg-red-500' },
  dark: { word: 'no light', dot: 'border border-slate-500' },
};
const KEY_WORDS: Record<string, string> = {
  line: 'line', speed_dial: 'speed dial', blf: 'watches', park: 'parking', mailbox: 'voicemail', intercom: 'intercom', other: 'key',
};
const HEARD: Record<string, string> = {
  nothing: 'No sound has arrived yet',
  silence: 'Audio arrives, and it is silent',
  sound: 'Sound arrived',
  unreadable: 'Audio arrives and cannot be decrypted',
  unknown: 'Audio arrives and could not be measured',
};

const PADS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];

/** A desk phone, showing what its file and the switch say it would. */
export function PhoneDrawing({ report, session, children }: { report: Report; session?: Session | null; children?: ReactNode }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);
  const { state } = report;
  const live = session && session.status !== 'ended' ? session.live : null;
  const lines = (state?.lines ?? []).filter((l) => l.user && l.enabled !== false);
  const keys = [...(state?.keys ?? [])].sort((a, b) => a.position - b.position);
  const lineKeys = keys.some((k) => k.type === 'line') ? [] : lines;
  const lamps = new Map((live?.lamps ?? []).map((l) => [l.position, l]));
  const call = live?.calls.filter((c) => c.state !== 'ended').at(-1);
  const waiting = live?.voicemail.waiting;
  const online = Boolean(live?.registered);

  const lineKey = (key: string, label: string) => (
    <li key={key} className="flex items-center gap-2 rounded bg-slate-800 px-2 py-1.5">
      <span aria-hidden className={cx('h-2 w-2 shrink-0 rounded-full', online ? 'bg-emerald-500' : 'border border-slate-500')} />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <span className="shrink-0 text-[10px] text-slate-400">{live ? (online ? 'registered' : 'not yet') : 'line'}</span>
    </li>
  );

  return (
    <figure aria-label={`Drawing of a phone set up as this ${report.phone.vendor} ${report.phone.name} would be`} className="mx-auto w-full max-w-lg">
      <div className="flex gap-3 rounded-3xl border border-slate-300 bg-slate-200 p-3 shadow-inner sm:gap-4 sm:p-4 dark:border-neutral-700 dark:bg-neutral-800">
        <div aria-hidden className="hidden w-11 shrink-0 flex-col justify-between rounded-3xl bg-slate-400 p-1.5 sm:flex dark:bg-neutral-600">
          <span className="h-14 rounded-2xl bg-slate-500 dark:bg-neutral-500" />
          <span className="h-14 rounded-2xl bg-slate-500 dark:bg-neutral-500" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="mb-2 flex items-center justify-end gap-1.5 text-[11px] text-slate-600 dark:text-neutral-300">
            <span>{waiting ? `Voicemail light on${live?.voicemail.messages ? ` (${live.voicemail.messages})` : ''}` : 'Voicemail light off'}</span>
            <span aria-hidden className={cx('h-2 w-8 rounded-full', waiting ? 'bg-red-500' : 'bg-slate-400 dark:bg-neutral-600')} />
          </div>
          <div className="rounded-xl bg-slate-900 p-3 text-xs text-slate-100">
            <div className="flex items-center justify-between gap-3 text-[11px] text-slate-300">
              <span className="truncate">{state?.label || 'No settings'}</span>
              <span className="tnum shrink-0">{state ? phoneTime(state.clock, now) : '--:--'}</span>
            </div>
            <div className="my-3 min-h-14 text-center" aria-live="polite">
              {call ? (
                <>
                  <p className="text-[11px] text-slate-300">
                    {{ ringing: 'Incoming call', calling: 'Calling', answered: 'On a call', ended: '' }[call.state]}
                  </p>
                  <p className="truncate text-base font-semibold">{call.name || call.number}</p>
                  {call.name && call.name.toLowerCase() !== call.number.toLowerCase() && <p className="tnum text-slate-300">{call.number}</p>}
                </>
              ) : (
                <>
                  <p className="truncate text-base font-semibold">{lines[0]?.display_name || lines[0]?.label || 'No line'}</p>
                  <p className="text-[11px] text-slate-300">
                    {!lines.length ? 'The file gives it nothing to call from' : live ? (online ? 'Ready' : 'Registering…') : session ? 'Unplugged' : 'Not plugged in'}
                  </p>
                </>
              )}
            </div>
            <ul className="grid max-h-56 grid-cols-1 gap-1 overflow-y-auto min-[420px]:grid-cols-2" aria-label="Line keys" tabIndex={keys.length > 12 ? 0 : undefined}>
              {lineKeys.map((l) => lineKey(`line-${l.index}`, l.label || l.display_name || l.user))}
              {keys.map((k) => {
                if (k.type === 'line') return lineKey(`key-${k.position}`, k.label || lines[0]?.label || `Line ${k.position}`);
                const lamp = lamps.get(k.position);
                return (
                  <li key={`key-${k.position}-${k.target}`} title={lamp?.note || k.target} className="flex items-center gap-2 rounded bg-slate-800 px-2 py-1.5">
                    <span aria-hidden className={cx('h-2 w-2 shrink-0 rounded-full', lamp ? LAMP[lamp.state].dot : 'border border-slate-500')} />
                    <span className="min-w-0 flex-1 truncate">{k.label || k.target}</span>
                    <span className="shrink-0 text-[10px] text-slate-400">{lamp ? LAMP[lamp.state].word : KEY_WORDS[k.type] ?? 'key'}</span>
                  </li>
                );
              })}
            </ul>
          </div>
          {children}
          <div aria-hidden className="mx-auto mt-3 grid w-40 grid-cols-3 gap-1.5">
            {PADS.map((p) => (
              <span key={p} className="rounded-md bg-slate-300 py-1 text-center text-[11px] text-slate-600 dark:bg-neutral-700 dark:text-neutral-300">{p}</span>
            ))}
          </div>
        </div>
      </div>
      <figcaption className="mt-2 text-center text-[11px] text-slate-500 dark:text-neutral-400">
        A desk phone in general, not a picture of this model.
      </figcaption>
    </figure>
  );
}

/* ------------------------------------------------------------ plugged in -- */

const STEP_TONE: Record<string, Tone> = { info: 'neutral', pass: 'good', problem: 'critical', warning: 'warning', not_known: 'info' };
const STEP_WORD: Record<string, string> = { info: 'Note', pass: 'Done', problem: 'Problem', warning: 'Warning', not_known: 'Not known' };

function Steps({ session }: { session: Session }) {
  return (
    <ol className="space-y-2.5" aria-live="polite" aria-label="What the phone did">
      {session.steps.map((s, i) => (
        <li key={i} className="flex gap-2.5">
          <span className="flex h-5 shrink-0 items-center"><StatusDot tone={STEP_TONE[s.result]} /></span>
          <div className="min-w-0 text-sm">
            <p className="break-words text-slate-800 dark:text-neutral-200">
              <span className="sr-only">{STEP_WORD[s.result]}: </span>
              {s.text}
              {s.sip && <span className="ml-1.5 font-mono text-[11px] text-slate-500 dark:text-neutral-400">{s.sip}</span>}
            </p>
            {s.advice && <p className="mt-0.5 text-xs leading-relaxed break-words text-slate-600 dark:text-neutral-400">{s.advice}</p>}
          </div>
        </li>
      ))}
    </ol>
  );
}

const STATUS: Record<Session['status'], { word: string; tone: Tone }> = {
  reading: { word: 'Reading its file', tone: 'info' },
  waiting: { word: 'Waiting for the switch', tone: 'info' },
  registering: { word: 'Registering', tone: 'info' },
  ready: { word: 'Ready', tone: 'good' },
  ended: { word: 'Unplugged', tone: 'neutral' },
};

const left = (until: string) => {
  const s = Math.max(0, Math.round((Date.parse(until) - Date.now()) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** The buttons under the screen: what a hand at the phone would do. */
function Handling({ session, onSession }: { session: Session; onSession: (s: Session) => void }) {
  const [number, setNumber] = useState('');
  const act = useAction({
    request: ({ what, body }: { what: string; body?: any }) => post(`${BASE}/sessions/${session.id}/${what}`, body ?? {}),
    onDone: onSession,
  });
  const call = session.live?.calls.filter((c) => c.state !== 'ended').at(-1);
  if (session.status !== 'ready' || !session.live) return null;
  return (
    <div className="mt-3 space-y-2">
      {call ? (
        <>
          <div className="flex justify-center gap-2">
            {call.state === 'ringing' && (
              <Button variant="primary" disabled={act.isPending} onClick={() => act.mutate({ what: 'answer', body: { call: call.id } })}>Answer</Button>
            )}
            <Button variant="danger" disabled={act.isPending} onClick={() => act.mutate({ what: 'hangup', body: { call: call.id } })}>Hang up</Button>
          </div>
          {call.state === 'answered' && (
            <p className="text-center text-xs text-slate-700 dark:text-neutral-300">
              {call.hearing_now ? 'It hears sound now' : HEARD[call.heard] ?? ''}. It is sending a tone. {call.secure ? 'Encrypted' : 'Not encrypted'}.
            </p>
          )}
        </>
      ) : !session.test_phone ? (
        <p className="text-center text-xs leading-relaxed text-slate-600 dark:text-neutral-400">
          On a real phone’s account it takes calls and does not make them. To try a call from it, make a test phone like it.
        </p>
      ) : (
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (number.trim()) act.mutate({ what: 'dial', body: { number } });
          }}
        >
          <Input aria-label="Extension to call" placeholder="Extension or *97" value={number} onChange={(e) => setNumber(e.target.value)} inputMode="tel" autoComplete="off" />
          <Button type="submit" disabled={act.isPending || !number.trim()}>Call</Button>
        </form>
      )}
      <ErrorNote error={act.error} />
    </div>
  );
}

/**
 * One device, tested: its file read at once, and plugged in when asked.
 *
 * `start` plugs it in on arrival, which is what "Plug it in" on the page
 * means. A real phone is only read until somebody says otherwise.
 */
export function Bench({
  device, start = false, session: first = null, onMakeTest, onSettled,
}: {
  device: { id: number; label: string; test_phone: boolean };
  start?: boolean;
  session?: Session | null;
  /** Offered in place of the real phone when that one is in the way. */
  onMakeTest?: (phone: VirtualPhone, transport: string) => void;
  onSettled?: () => void;
}) {
  const qc = useQueryClient();
  const { data: catalogue } = useCatalogue();
  const [as, setAs] = useState('');
  const [minutes, setMinutes] = useState('10');
  const [session, setSession] = useState<Session | null>(first);
  const [, tick] = useState(0);

  const reading = useQuery({
    queryKey: ['test-phone-report', device.id, as],
    queryFn: () => post(`${BASE}/rehearse/device/${device.id}`, as ? { phone: as } : {}),
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  const report = reading.data;

  const plug = useAction({
    request: () => post(`${BASE}/sessions`, { device_id: device.id, minutes: Number(minutes), ...(as ? { phone: as } : {}) }),
    onDone: (s: Session) => {
      setSession(s);
      qc.invalidateQueries({ queryKey: ['test-phone-report', device.id] });
      onSettled?.();
    },
  });
  const unplug = useAction({
    request: () => post(`${BASE}/sessions/${session?.id}/unplug`, {}),
    onDone: (s: Session) => {
      setSession(s);
      onSettled?.();
    },
  });

  // Once, and not again when a development build mounts everything twice.
  const [asked, setAsked] = useState(!start || Boolean(first));
  useEffect(() => {
    if (asked) return undefined;
    const t = setTimeout(() => {
      setAsked(true);
      plug.mutate(undefined);
    }, 0);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asked]);

  const running = Boolean(session && session.status !== 'ended');
  const watch = useQuery({
    queryKey: ['test-phone-session', session?.id],
    queryFn: () => api<Session>(`${BASE}/sessions/${session!.id}`),
    enabled: running,
    refetchInterval: 1000,
    retry: 1,
  });
  useEffect(() => {
    if (watch.data) setSession((s) => (s && s.id === watch.data.id ? watch.data : s));
  }, [watch.data]);
  // Forgotten by the server: it was restarted, which unplugs everything.
  useEffect(() => {
    if (watch.error) setSession((s) => s && { ...s, status: 'ended', ended: s.ended || 'It is not plugged in any more.' });
  }, [watch.error]);
  useEffect(() => {
    if (!running) return undefined;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [running]);
  useEffect(() => {
    if (session?.status === 'ended') onSettled?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.status]);

  const vendorPhones = useMemo(
    () => (catalogue?.data ?? []).filter((p) => !report || p.vendor === report.phone.vendor || report.phone_guessed),
    [catalogue, report],
  );

  if (reading.isPending) return <LoadingBlock />;
  if (!report) return <ErrorNote error={reading.error} />;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm font-medium text-slate-900 dark:text-neutral-100">{report.phone.vendor} {report.phone.name}</p>
        {device.test_phone && <Badge tone="info">Test phone</Badge>}
        {session && <Badge tone={STATUS[session.status].tone}><StatusDot tone={STATUS[session.status].tone} />{STATUS[session.status].word}</Badge>}
        {running && <span className="tnum text-xs text-slate-500 dark:text-neutral-400">unplugs itself in {left(session!.ends_at)}</span>}
        <div className="flex w-full flex-wrap items-center gap-2 sm:ml-auto sm:w-auto">
          {running ? (
            <Button disabled={unplug.isPending} onClick={() => unplug.mutate(undefined)}>{unplug.isPending ? 'Unplugging…' : 'Unplug'}</Button>
          ) : (
            <>
              {!device.test_phone && (
                <Select aria-label="Try it as this model" className="!w-auto" value={as || report.phone.id} onChange={(e) => setAs(e.target.value)}>
                  {vendorPhones.map((p) => <option key={p.id} value={p.id}>{p.vendor} {p.name}</option>)}
                </Select>
              )}
              <Select aria-label="How long to keep it plugged in" className="!w-auto" value={minutes} onChange={(e) => setMinutes(e.target.value)}>
                {[5, 10, 20, 30].filter((m) => m <= (catalogue?.live.max_minutes ?? 30)).map((m) => <option key={m} value={m}>for {m} minutes</option>)}
              </Select>
              <Button variant="primary" disabled={plug.isPending || catalogue?.live.ok === false} onClick={() => plug.mutate(undefined)}>
                {plug.isPending ? 'Plugging in…' : session ? 'Plug it in again' : 'Plug it in'}
              </Button>
            </>
          )}
        </div>
      </div>
      {catalogue?.live.ok === false && <p className="text-xs text-amber-700 dark:text-amber-400">{catalogue.live.reason}</p>}
      {!device.test_phone && !session && (
        <p className="text-xs leading-relaxed text-slate-600 dark:text-neutral-400">
          Its file was read as this phone would read it. Plugging it in registers with this phone’s own account, so it only works
          while the real one is off.{' '}
          {onMakeTest && (
            <button
              type="button"
              className="font-medium text-brand-700 underline underline-offset-2 dark:text-brand-400"
              onClick={() => onMakeTest(report.phone, report.transport)}
            >
              Make a test phone like it instead
            </button>
          )}
        </p>
      )}
      <ErrorNote error={plug.error ?? unplug.error} />

      <div className="grid gap-6 lg:grid-cols-2">
        <PhoneDrawing report={report} session={session}>
          {session && <Handling session={session} onSession={setSession} />}
        </PhoneDrawing>
        <div className="min-w-0">
          <h4 className="mb-2 text-sm font-semibold text-slate-900 dark:text-neutral-100">What happened</h4>
          {session ? (
            <Steps session={session} />
          ) : (
            <p className="text-sm text-slate-600 dark:text-neutral-400">
              {plug.isPending ? 'Asking for its files…' : 'Plug it in to watch it fetch its files, register and take a call.'}
            </p>
          )}
          {session?.status === 'ready' && !session.live?.calls.length && (
            <p className="mt-3 rounded-lg bg-brand-50 px-3 py-2.5 text-xs leading-relaxed text-brand-700 dark:bg-brand-950 dark:text-brand-300">
              Ring {session.extension || 'its extension'} from any phone to see it ring here. Test calls appear in the call history
              like any other, and a call to a line that records is recorded.
            </p>
          )}
        </div>
      </div>

      <div>
        <h4 className="mb-2 text-sm font-semibold text-slate-900 dark:text-neutral-100">What its file does</h4>
        <ReportView report={report} />
      </div>
      <Limits>{report.limits} {session && catalogue?.live_limit}</Limits>
    </div>
  );
}

/** The Test button on a device. */
export function DeviceTest({ device, onClose, onMade }: {
  device: { id: number; label: string; kind: string; extension_id: number | null; phone_model_id: number | null; tenant?: Record<string, any> };
  onClose: () => void;
  onMade?: () => void;
}) {
  const [target, setTarget] = useState({ id: device.id, label: device.label, test_phone: device.kind === 'test_phone' });
  const make = useAction({
    request: ({ phone, transport }: { phone: VirtualPhone; transport: string }) =>
      post(`${BASE}${device.tenant?.tenantId ? `?tenantId=${device.tenant.tenantId}` : ''}`, {
        phone: phone.id,
        extension_id: device.extension_id,
        phone_model_id: device.phone_model_id,
        ...(transport ? { transport } : {}),
      }),
    invalidate: [['devices'], ['test-phones']],
    onDone: (made: any) => {
      setTarget({ id: made.id, label: made.label, test_phone: true });
      onMade?.();
    },
  });
  return (
    <Modal open size="wider" onClose={onClose} title={`Test ${target.label}`} description="A virtual phone that reads this device’s file by its maker’s rules" footer={<Button onClick={onClose}>Close</Button>}>
      <ErrorNote error={make.error} />
      <Bench
        key={target.id}
        device={target}
        start={target.test_phone && target.id !== device.id}
        onMakeTest={device.extension_id && !make.isPending ? (phone, transport) => make.mutate({ phone, transport }) : undefined}
      />
    </Modal>
  );
}

/** Beside Preview in the template editor: the text on the screen, saved or not. */
export function TemplateTest({ form }: { form: { template: string; format: string; file_pattern: string; vendor: string; model: string } }) {
  const { data: catalogue } = useCatalogue();
  const phones = useMemo(() => {
    const all = catalogue?.data ?? [];
    const covered = all.filter((p) => p.starter === `${form.vendor} ${form.model}`);
    if (covered.length) return covered;
    const make = all.filter((p) => p.vendor.toLowerCase() === form.vendor.trim().toLowerCase());
    return make.length ? make : all;
  }, [catalogue, form.vendor, form.model]);
  const [phone, setPhone] = useState('');
  const [transport, setTransport] = useState('');
  const test = useAction({
    request: () =>
      post(`${BASE}/rehearse/template`, {
        template: form.template,
        format: form.format,
        file_pattern: form.file_pattern,
        vendor: form.vendor,
        model: form.model,
        phone: phone || phones[0]?.id,
        transport: transport || catalogue?.default_transport,
      }),
  });
  const report = test.data as Report | undefined;
  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Try it on" className="min-w-40 flex-1">
          <Select value={phone || phones[0]?.id || ''} onChange={(e) => setPhone(e.target.value)}>
            {phones.map((p) => <option key={p.id} value={p.id}>{p.vendor} {p.name}</option>)}
          </Select>
        </Field>
        <Field label="Connecting by" className="min-w-40 flex-1">
          <Select value={transport || catalogue?.default_transport || ''} onChange={(e) => setTransport(e.target.value)}>
            {(catalogue?.transports ?? []).map((t) => <option key={t} value={t}>{TRANSPORT_WORDS[t]}</option>)}
          </Select>
        </Field>
        <Button variant="primary" disabled={test.isPending || !phones.length} onClick={() => test.mutate(undefined)}>
          {test.isPending ? 'Reading…' : report ? 'Test again' : 'Run the test'}
        </Button>
      </div>
      <p className="mt-2 text-xs text-slate-500 dark:text-neutral-400">Tests the text above as it stands, saved or not, on a made-up phone.</p>
      <ErrorNote error={test.error} />
      {report && (
        <div className="mt-4 space-y-5">
          <PhoneDrawing report={report} />
          <ReportView report={report} />
          <Limits>{report.limits}</Limits>
        </div>
      )}
    </Card>
  );
}
