import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, getToken } from '../lib/api';
import { post, useAction } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { phone as fmtPhone, dateTime, relative } from '../lib/format';
import {
  Badge, Button, Card, CardHeader, EmptyState, ErrorNote, Input, LoadingBlock, PageHeader, cx,
} from '../components/ui';
import { PhoneNumber } from '../components/PhoneNumber';
import { TextingSetup } from '../components/texting-setup';

/**
 * Business texting: an account's people texting customers from the
 * account's own numbers (server/src/services/texting.js).
 *
 * Staff never see conversations -- what a business texts its customers is
 * the business's -- so for them this page is the account's set-up only.
 */

export type TextingNumber = {
  id: number;
  e164: string;
  label: string;
  kind: 'local' | 'toll_free';
  can_send: boolean;
  reason: string;
  unread: number;
};
type Overview = {
  enabled: boolean;
  carrier: { simulated: boolean; configured: boolean; describe: string };
  numbers: TextingNumber[];
  daily_limit: number;
  sent_today: number;
  can_set_up: boolean;
};
type Conversation = {
  peer: string;
  messages: number;
  unread: number;
  opted_out: boolean;
  last: { body: string; direction: 'in' | 'out'; status: string; at: string; media_count: number };
};
type Media = { id: number; content_type: string; bytes: number; stored: boolean };
type Message = {
  id: number;
  direction: 'in' | 'out';
  body: string;
  status: string;
  error: string;
  created_at: string;
  sent_by: string;
  media: Media[];
};
type Thread = {
  peer: string;
  opted_out: { opted_out_at: string } | null;
  messages: Message[];
  can_send: boolean;
  reason: string;
};

export function Texting() {
  const { user } = useAuth();
  const [tab, setTab] = useState<'messages' | 'setup'>('messages');
  if (!user) return null;
  if (user.is_staff) {
    return (
      <div className="space-y-6">
        <PageHeader title="Texting" subtitle="Business texting for this account, and its 10DLC registration" />
        <TextingSetup />
      </div>
    );
  }
  const admin = user.role === 'customer_admin';
  return (
    <div className="space-y-6">
      <PageHeader
        title="Texting"
        subtitle="Text your customers from the account’s own numbers, and read their replies"
        actions={
          admin ? (
            <div className="flex gap-2" role="tablist">
              <Button size="sm" variant={tab === 'messages' ? 'primary' : 'secondary'} role="tab" aria-selected={tab === 'messages'} onClick={() => setTab('messages')}>
                Messages
              </Button>
              <Button size="sm" variant={tab === 'setup' ? 'primary' : 'secondary'} role="tab" aria-selected={tab === 'setup'} onClick={() => setTab('setup')}>
                Set-up
              </Button>
            </div>
          ) : undefined
        }
      />
      {tab === 'setup' && admin ? <TextingSetup /> : <Messages onSetUp={admin ? () => setTab('setup') : undefined} />}
    </div>
  );
}

function Messages({ onSetUp }: { onSetUp?: () => void }) {
  const { data, isLoading, error } = useQuery({
    queryKey: ['texting'],
    queryFn: () => api<Overview>('/texting'),
    refetchInterval: 30_000,
  });
  const [numberId, setNumberId] = useState<number | null>(null);
  const [peer, setPeer] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  const numbers = data?.numbers ?? [];
  const number = numbers.find((n) => n.id === numberId) ?? numbers[0] ?? null;

  if (isLoading) return <LoadingBlock label="Loading texting" />;
  if (error) return <ErrorNote error={error} />;
  if (!data) return null;

  if (!data.enabled) {
    return (
      <Card>
        <div className="space-y-2 p-5 text-sm text-slate-700 dark:text-neutral-300">
          <p>Texting is not turned on for this account. Your provider turns it on once the account is set up for it.</p>
          {onSetUp && (
            <p>
              You can fill in your business details for the carriers’ registration now, under{' '}
              <button type="button" className="font-medium text-brand-700 underline dark:text-brand-300" onClick={onSetUp}>
                Set-up
              </button>
              .
            </p>
          )}
        </div>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      {data.carrier.simulated && (
        <div role="status" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
          <strong>Simulated carrier:</strong> texts sent here are written to the server’s log and are <strong>not</strong> sent to anybody.
        </div>
      )}
      {!numbers.length ? (
        <Card>
          <EmptyState
            title="No numbers to text from yet"
            hint={onSetUp ? 'Turn texting on for one of the account’s numbers under Set-up.' : 'Ask an account administrator to give you a number to text from.'}
            action={onSetUp ? <Button onClick={onSetUp}>Go to set-up</Button> : undefined}
          />
        </Card>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2" aria-label="Numbers you can text from">
            {numbers.map((n) => (
              <Button
                key={n.id}
                size="sm"
                variant={n.id === number?.id ? 'primary' : 'secondary'}
                aria-pressed={n.id === number?.id}
                onClick={() => {
                  setNumberId(n.id);
                  setPeer(null);
                  setStarting(false);
                }}
              >
                {fmtPhone(n.e164)}
                {n.label ? ` · ${n.label}` : ''}
                {n.unread > 0 && <Badge tone="info" className="ml-1">{n.unread} new</Badge>}
              </Button>
            ))}
            <span className="ml-auto text-xs text-slate-500 dark:text-neutral-400">
              {data.sent_today} of {data.daily_limit} texts sent in the last 24 hours
            </span>
          </div>
          {number && !number.can_send && (
            <div role="alert" className="rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
              <strong>This number cannot send texts yet.</strong> {number.reason}
            </div>
          )}
          {number && (
            <div className="grid gap-4 lg:grid-cols-[320px_1fr]">
              <Conversations
                number={number}
                selected={peer}
                onSelect={(p) => {
                  setPeer(p);
                  setStarting(false);
                }}
                onNew={() => {
                  setPeer(null);
                  setStarting(true);
                }}
              />
              {starting ? (
                <NewConversation number={number} onStarted={(p) => { setPeer(p); setStarting(false); }} />
              ) : peer ? (
                <ThreadView number={number} peer={peer} />
              ) : (
                <Card>
                  <EmptyState title="Choose a conversation" hint="Or start a new one." />
                </Card>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function Conversations({
  number, selected, onSelect, onNew,
}: { number: TextingNumber; selected: string | null; onSelect: (peer: string) => void; onNew: () => void }) {
  const { data, isLoading } = useQuery({
    queryKey: ['texting', number.id, 'conversations'],
    queryFn: () => api<Conversation[]>(`/texting/numbers/${number.id}/conversations`),
    refetchInterval: 15_000,
  });
  return (
    <Card className="overflow-hidden">
      <CardHeader title="Conversations" action={<Button size="sm" onClick={onNew}>New</Button>} />
      {isLoading ? (
        <LoadingBlock />
      ) : !data?.length ? (
        <p className="p-5 text-sm text-slate-500 dark:text-neutral-400">No texts on this number yet.</p>
      ) : (
        <ul className="max-h-[60vh] divide-y divide-slate-100 overflow-y-auto dark:divide-neutral-800">
          {data.map((c) => (
            <li key={c.peer}>
              <button
                type="button"
                onClick={() => onSelect(c.peer)}
                aria-current={selected === c.peer}
                className={cx(
                  'block w-full px-4 py-3 text-left text-sm hover:bg-slate-50 dark:hover:bg-neutral-800',
                  selected === c.peer && 'bg-brand-50 dark:bg-brand-950',
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className={cx('font-medium text-slate-900 dark:text-neutral-100', c.unread > 0 && 'font-semibold')}>
                    {fmtPhone(c.peer)}
                  </span>
                  <span className="text-xs text-slate-500 dark:text-neutral-400">{relative(c.last.at)}</span>
                </div>
                <div className="mt-0.5 flex items-center gap-2">
                  <span className="truncate text-xs text-slate-600 dark:text-neutral-400">
                    {c.last.direction === 'out' ? 'You: ' : ''}
                    {c.last.body || (c.last.media_count ? 'Picture' : '')}
                  </span>
                  {c.unread > 0 && <Badge tone="info">{c.unread} new</Badge>}
                  {c.opted_out && <Badge tone="warning">Opted out</Badge>}
                </div>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function NewConversation({ number, onStarted }: { number: TextingNumber; onStarted: (peer: string) => void }) {
  const [to, setTo] = useState('');
  return (
    <Card>
      <CardHeader title="New conversation" subtitle={`From ${fmtPhone(number.e164)}`} />
      <div className="space-y-3 p-5">
        <label className="block text-sm">
          <span className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-neutral-300">Their mobile number</span>
          <Input id="texting-to" value={to} onChange={(e) => setTo(e.target.value)} placeholder="(415) 555-0123" inputMode="tel" />
        </label>
        <Composer number={number} to={to} onSent={(sentTo) => onStarted(sentTo)} />
      </div>
    </Card>
  );
}

function ThreadView({ number, peer }: { number: TextingNumber; peer: string }) {
  const { data, isLoading, error } = useQuery({
    queryKey: ['texting', number.id, 'thread', peer],
    queryFn: () => api<Thread>(`/texting/numbers/${number.id}/conversations/${encodeURIComponent(peer)}`),
    refetchInterval: 10_000,
  });
  const end = useRef<HTMLDivElement | null>(null);
  const count = data?.messages.length ?? 0;
  useEffect(() => {
    // Braced: scrollIntoView returns a promise in newer browsers, and an
    // effect may only return a cleanup function.
    void end.current?.scrollIntoView({ block: 'end' });
  }, [count]);

  return (
    <Card className="flex flex-col">
      <CardHeader
        title={<PhoneNumber value={peer} is="outside" />}
        subtitle={`From ${fmtPhone(number.e164)}`}
        action={data?.opted_out ? <Badge tone="warning">Replied STOP</Badge> : undefined}
      />
      {isLoading ? (
        <LoadingBlock />
      ) : error ? (
        <div className="p-5"><ErrorNote error={error} /></div>
      ) : (
        <>
          <div className="max-h-[55vh] min-h-[200px] space-y-2 overflow-y-auto p-4" aria-live="polite">
            {data?.messages.map((m) => <Bubble key={m.id} m={m} />)}
            <div ref={end} />
          </div>
          <div className="border-t border-slate-200 p-4 dark:border-neutral-800">
            {data?.opted_out ? (
              <p className="text-sm text-amber-800 dark:text-amber-300">
                They replied STOP on {dateTime(data.opted_out.opted_out_at)}, so they cannot be texted from this account until they text START.
              </p>
            ) : (
              <Composer number={number} to={peer} />
            )}
          </div>
        </>
      )}
    </Card>
  );
}

const STATUS_WORDS: Record<string, string> = {
  queued: 'Sending',
  sent: 'Sent',
  delivered: 'Delivered',
  failed: 'Not delivered',
  received: '',
};

function Bubble({ m }: { m: Message }) {
  const out = m.direction === 'out';
  return (
    <div className={cx('flex', out ? 'justify-end' : 'justify-start')}>
      <div
        className={cx(
          'max-w-[80%] rounded-2xl px-3 py-2 text-sm',
          out ? 'bg-brand-600 text-white' : 'bg-slate-100 text-slate-900 dark:bg-neutral-800 dark:text-neutral-100',
        )}
      >
        {m.media.map((media) => <Picture key={media.id} media={media} />)}
        {m.body && <p className="whitespace-pre-wrap break-words">{m.body}</p>}
        <p className={cx('mt-1 text-[11px]', out ? 'text-brand-100' : 'text-slate-500 dark:text-neutral-400')}>
          {dateTime(m.created_at)}
          {out && m.sent_by ? ` · ${m.sent_by}` : ''}
          {out && STATUS_WORDS[m.status] ? ` · ${STATUS_WORDS[m.status]}` : ''}
        </p>
        {m.status === 'failed' && m.error && <p className="mt-1 text-[11px] font-medium">{m.error}</p>}
      </div>
    </div>
  );
}

/** A picture on a message, fetched with the session (an <img> cannot send it). */
function Picture({ media }: { media: Media }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!media.stored) return;
    let gone = false;
    let made: string | null = null;
    fetch(`/api/texting/media/${media.id}`, { headers: { authorization: `Bearer ${getToken() ?? ''}` } })
      .then((r) => (r.ok ? r.blob() : null))
      .then((b) => {
        if (b && !gone) setUrl((made = URL.createObjectURL(b)));
      })
      .catch(() => undefined);
    return () => {
      gone = true;
      if (made) URL.revokeObjectURL(made);
    };
  }, [media.id, media.stored]);
  if (!media.stored) return <p className="text-xs italic">An attachment that could not be kept here</p>;
  return url ? <img src={url} alt="Attached picture" className="mb-1 max-h-64 rounded-lg" /> : <p className="text-xs">Loading picture…</p>;
}

function Composer({ number, to, onSent }: { number: TextingNumber; to: string; onSent?: (to: string) => void }) {
  const [text, setText] = useState('');
  const [picture, setPicture] = useState<{ name: string; data: string } | null>(null);
  const [pictureError, setPictureError] = useState('');
  const send = useAction({
    request: () => post(`/texting/numbers/${number.id}/messages`, { to, text, media: picture ? { data: picture.data } : null }),
    invalidate: [['texting']],
    success: (d: { simulated: boolean }) => (d.simulated ? 'Recorded — the simulated carrier sends nothing real' : 'Text sent'),
    tone: (d: { simulated: boolean }) => (d.simulated ? 'warning' : 'good'),
    onDone: (d: { to: string }) => {
      setText('');
      setPicture(null);
      onSent?.(d.to);
    },
  });
  const segments = useMemo(() => {
    if (!text) return 0;
    const unicode = /[^\x00-\x7F]/.test(text);
    return text.length <= (unicode ? 70 : 160) ? 1 : Math.ceil(text.length / (unicode ? 67 : 153));
  }, [text]);

  const choose = (file: File | undefined) => {
    setPictureError('');
    if (!file) return;
    if (!/^image\/(jpeg|png|gif)$/.test(file.type)) return setPictureError('Only JPEG, PNG and GIF pictures can be sent');
    if (file.size > 1024 * 1024) return setPictureError('Pictures can be up to 1 MB');
    const reader = new FileReader();
    reader.onload = () => setPicture({ name: file.name, data: String(reader.result) });
    reader.readAsDataURL(file);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    send.mutate(undefined);
  };

  return (
    <form onSubmit={submit} className="space-y-2">
      <textarea
        aria-label="Message"
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={3}
        maxLength={1600}
        disabled={!number.can_send}
        placeholder={number.can_send ? 'Write a text…' : 'This number cannot send texts yet'}
        className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 shadow-sm focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500 disabled:bg-slate-50 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:disabled:bg-neutral-900"
      />
      <ErrorNote error={send.error} />
      {pictureError && <p className="text-xs text-red-600 dark:text-red-400">{pictureError}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <label className={cx('cursor-pointer text-xs font-medium text-brand-700 dark:text-brand-300', !number.can_send && 'pointer-events-none opacity-50')}>
          {picture ? `Picture: ${picture.name}` : 'Attach a picture'}
          <input type="file" accept="image/jpeg,image/png,image/gif" className="sr-only" onChange={(e) => choose(e.target.files?.[0])} />
        </label>
        {picture && (
          <button type="button" className="text-xs text-slate-500 underline dark:text-neutral-400" onClick={() => setPicture(null)}>
            Remove picture
          </button>
        )}
        <span className="ml-auto text-xs text-slate-500 dark:text-neutral-400">
          {text.length} characters{segments > 1 ? ` · billed as ${segments} texts` : ''}
        </span>
        <Button type="submit" variant="primary" size="sm" disabled={!number.can_send || send.isPending || !to.trim() || (!text.trim() && !picture)}>
          {send.isPending ? 'Sending…' : 'Send'}
        </Button>
      </div>
      <p className="text-[11px] text-slate-500 dark:text-neutral-400">
        Replies of STOP, START and HELP are handled for you. Only text people who agreed to hear from you.
      </p>
    </form>
  );
}
