import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../../lib/api';
import {
  chatChanged, hold, noteRead, onChatEvent, patchConversation, setLookingAt, useHeld, type ChatMe, type Counted, type ChatPerson, type Conversation, type Member, type Message, type MessagePage, type Unsent,
} from '../../lib/chat';
import { addFiles, forget } from '../../lib/chat-files';
import { fileSize } from '../../lib/chat-text';
import { toastMessage } from '../../lib/errors';
import { date, moment } from '../../lib/format';
import { useLive } from '../../lib/live';
import { PhoneNumber } from '../PhoneNumber';
import { PresenceOf } from '../presence';
import { Button, ErrorNote, LoadingBlock, useToast } from '../ui';
import { Composer } from './composer';
import { ConversationDetails } from './dialogs';
import { MessageRow } from './message';

/** Messages by one person within this long of each other are under one name. */
const TOGETHER_MS = 5 * 60_000;
/** How near the end counts as being there. */
const NEAR = 80;
const TYPING_SEEN_MS = 5000;

const day = (m: Message) => date(m.created_at);
const today = () => date(new Date().toISOString());
const yesterday = () => date(new Date(Date.now() - 86_400_000).toISOString());
const dayName = (d: string) => (d === today() ? 'Today' : d === yesterday() ? 'Yesterday' : d);

/**
 * One conversation: what was written, and where to write.
 *
 * The messages are held here and nowhere else, and go when another
 * conversation is opened. What happens to it meanwhile arrives by number
 * (onChatEvent), and the message is asked for, so that what is shown is always
 * what the server would show this person now.
 */
export function ConversationPane({ c, me, people, at, asked, onGone }: { c: Conversation; me: ChatMe; people: ChatPerson[]; at: number | null; asked: string; onGone: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [over, setOver] = useState(false);
  const [messages, setMessages] = useState<Message[] | null>(null);
  const [more, setMore] = useState({ before: false, after: false });
  const [error, setError] = useState<unknown>(null);
  const [newFrom, setNewFrom] = useState(0);
  const [below, setBelow] = useState(false);
  const [details, setDetails] = useState(false);
  const [typists, setTypists] = useState<Record<number, number>>({});
  const { unsent } = useHeld(c.id);
  const { data: members } = useQuery({ queryKey: ['chat', 'members', c.id], queryFn: () => api<Member[]>(`/chat/conversations/${c.id}/members`, { background: true }) });
  const others = useMemo(() => (members ?? []).filter((m) => m.id !== me.user_id), [members, me.user_id]);
  const names = useMemo(() => [...(members ?? []).map((m) => m.name), 'everyone'], [members]);

  const frame = useRef<HTMLDivElement>(null);
  const now = useRef<Message[]>([]);
  now.current = messages ?? [];
  const more_ = useRef(more);
  more_.current = more;
  /** What the next drawing is to do with the place on the page. */
  const place = useRef<'end' | 'new' | 'it' | { from: number } | null>(null);
  const atEnd = useRef(true);
  const readTo = useRef(c.last_read_id);
  /**
   * Everything up to this one is here. One's own that was just sent is put in
   * at once and may be further on, with what others wrote meanwhile between:
   * what is asked for next is after this, so that nothing between is left out.
   */
  const edge = useRef(0);
  const gone = useRef(false);
  /** Asking again after a failure, sooner the first time. */
  const retry = useRef<{ timer?: ReturnType<typeof setTimeout>; n: number }>({ n: 0 });
  useEffect(() => () => {
    gone.current = true;
    clearTimeout(retry.current.timer);
  }, []);
  // The page is drawn twice in development, and the second time it is here.
  useEffect(() => void (gone.current = false), []);

  const failed = useCallback((err: unknown) => {
    if (gone.current) return;
    // Taken out of it, or it is no more.
    if (err instanceof ApiError && err.status === 404) onGone();
    else setError(err);
  }, [onGone]);

  const load = useCallback(async (around: number | null, background = false) => {
    try {
      const page = await api<MessagePage>(`/chat/conversations/${c.id}/messages?${around ? `around=${around}&limit=60` : `limit=${c.unread > 40 ? 100 : 50}`}`, { background });
      if (gone.current) return;
      const unread = page.messages.find((m) => m.id > page.last_read_id && !m.mine && m.kind === 'text');
      if (!around) setNewFrom(unread?.id ?? 0);
      place.current = around ? 'it' : unread ? 'new' : 'end';
      readTo.current = Math.max(readTo.current, page.last_read_id);
      edge.current = page.messages[page.messages.length - 1]?.id ?? 0;
      setError(null);
      setMore({ before: page.more_before, after: page.more_after });
      setMessages(page.messages);
    } catch (err) {
      failed(err);
    }
  }, [c.id, failed]);
  // The same link pressed again goes there again.
  useEffect(() => void load(at), [load, at, at ? asked : '']);

  const put = useCallback((some: Message[]) => {
    if (!some.length || gone.current) return;
    if (atEnd.current) place.current ??= 'end';
    setMessages((all) => {
      const by = new Map((all ?? []).map((m) => [m.id, m]));
      for (const m of some) by.set(m.id, m);
      return [...by.values()].sort((a, b) => a.id - b.id);
    });
  }, []);
  const change = useCallback((m: Message) => {
    if (now.current.some((x) => x.id === m.id)) put([m]);
  }, [put]);

  /**
   * Everything after what is here. Not while an older part is open: it is there
   * when they come to the end. A failure is asked again a few seconds later,
   * until it works: the word that there was something has been heard already,
   * and nothing else would ask for it.
   */
  const newer = useCallback(async (all = false): Promise<void> => {
    if (more_.current.after && !all) return setBelow(true);
    clearTimeout(retry.current.timer);
    for (let n = 0; n < 5; n += 1) {
      const from = edge.current;
      let page: MessagePage;
      try {
        page = await api<MessagePage>(`/chat/conversations/${c.id}/messages?${from ? `after=${from}&` : ''}limit=100`, { background: !all });
      } catch (err) {
        if (gone.current) return;
        if (all || (err instanceof ApiError && err.status === 404)) return failed(err);
        const wait = [3000, 6000, 15_000, 30_000][Math.min(retry.current.n++, 3)];
        retry.current.timer = setTimeout(() => void newer(), wait);
        return;
      }
      if (gone.current) return;
      retry.current.n = 0;
      edge.current = Math.max(edge.current, page.messages[page.messages.length - 1]?.id ?? 0);
      if (!atEnd.current && page.messages.some((m) => !m.mine)) setBelow(true);
      put(page.messages);
      if (!page.more_after) return setMore((m) => ({ ...m, after: false }));
    }
    // More came meanwhile than is worth asking for in pieces: the end, as when it is opened.
    await load(null, true);
  }, [c.id, failed, put, load]);
  // The list beside it knows of a newer one than is here: a word of it was lost.
  const listLast = c.last_message?.id ?? 0;
  useEffect(() => {
    if (messages && listLast > edge.current && !more_.current.after) void newer();
  }, [listLast, Boolean(messages)]);
  const older = async () => {
    const first = now.current[0]?.id;
    if (!first) return;
    try {
      const page = await api<MessagePage>(`/chat/conversations/${c.id}/messages?before=${first}&limit=50`);
      place.current = { from: frame.current ? frame.current.scrollHeight - frame.current.scrollTop : 0 };
      setMore((m) => ({ ...m, before: page.more_before }));
      setMessages((all) => [...page.messages, ...(all ?? [])]);
    } catch (err) {
      failed(err);
    }
  };

  // ------------------------------------------------- what happens meanwhile ---

  useEffect(
    () =>
      onChatEvent((e) => {
        if (e.kind === 'reset') return void load(null, true);
        if (e.conversation_id !== c.id) return;
        if (e.kind === 'removed') return onGone();
        if (e.kind === 'message') return void newer();
        if (e.kind === 'conversation') return void qc.invalidateQueries({ queryKey: ['chat', 'members', c.id] });
        if (e.kind === 'read') readTo.current = Math.max(readTo.current, e.message_id);
        else if (now.current.some((m) => m.id === e.message_id)) {
          api<Message>(`/chat/messages/${e.message_id}`, { background: true }).then(change, () => undefined);
        }
      }),
    [c.id, change, load, newer, onGone, qc],
  );
  useLive('chat.typing', ({ conversation_id, user_id }) => {
    if (conversation_id === c.id) setTypists((t) => ({ ...t, [user_id]: Date.now() }));
  });
  useEffect(() => {
    if (!Object.keys(typists).length) return;
    const t = setTimeout(() => setTypists((all) => Object.fromEntries(Object.entries(all).filter(([, when]) => Date.now() - when < TYPING_SEEN_MS))), 1000);
    return () => clearTimeout(t);
  }, [typists]);
  const typing = others.filter((o) => {
    const when = typists[o.id];
    // What they were typing has arrived.
    return when && !now.current.some((m) => m.user_id === o.id && moment(m.created_at).getTime() >= when - 1000);
  });

  // -------------------------------------------------- the place on the page ---

  useLayoutEffect(() => {
    const el = frame.current;
    const to = place.current;
    if (!el || !messages || !to) return;
    place.current = null;
    if (to === 'end') el.scrollTop = el.scrollHeight;
    else if (to === 'new') {
      const line = el.querySelector<HTMLElement>('[data-new]');
      el.scrollTop = line ? line.offsetTop - 24 : el.scrollHeight;
    } else if (to === 'it') {
      // By its own scrolling, or the whole page moves with it.
      const it = el.querySelector(`#message-${at}`)?.getBoundingClientRect();
      if (it) el.scrollTop += it.top - el.getBoundingClientRect().top - el.clientHeight / 2;
    } else el.scrollTop = el.scrollHeight - to.from;
    settle();
  }, [messages]);
  // One's own that is on its way is at the end too.
  useLayoutEffect(() => {
    if (unsent.length && frame.current) frame.current.scrollTop = frame.current.scrollHeight;
  }, [unsent.length]);

  const settle = () => {
    const el = frame.current;
    if (!el) return;
    atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR;
    if (atEnd.current && !more_.current.after) setBelow(false);
    seen();
  };

  /** Read, when the end of it is on the screen of somebody who is looking. */
  const seen = useCallback(() => {
    const looks = document.visibilityState === 'visible' && document.hasFocus();
    setLookingAt(atEnd.current ? c.id : 0);
    const last = now.current[now.current.length - 1]?.id ?? 0;
    if (!looks || !atEnd.current || more_.current.after || last <= readTo.current) return;
    readTo.current = last;
    noteRead(c.id, last);
    const asked = Date.now();
    api<{ conversation: Counted }>(`/chat/conversations/${c.id}/read`, { method: 'POST', body: { message_id: last }, background: true }).then(
      ({ conversation }) => (conversation ? patchConversation(qc, conversation, asked) : chatChanged(qc, c.id)),
      () => undefined,
    );
  }, [c.id, qc]);
  useEffect(() => {
    seen();
    window.addEventListener('focus', seen);
    document.addEventListener('visibilitychange', seen);
    return () => {
      window.removeEventListener('focus', seen);
      document.removeEventListener('visibilitychange', seen);
      setLookingAt(0);
    };
  }, [seen]);
  // The keyboard of a phone comes and goes, and what is written grows.
  useEffect(() => {
    if (!frame.current || typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(() => {
      if (atEnd.current && frame.current) frame.current.scrollTop = frame.current.scrollHeight;
    });
    watch.observe(frame.current);
    return () => watch.disconnect();
  }, [Boolean(messages)]);

  // ---------------------------------------------------------------- sending ---

  const send = async (u: Omit<Unsent, 'state' | 'why' | 'key'> & { key?: string }) => {
    const key = u.key ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
    const one: Unsent = { ...u, key, state: 'sending', why: '' };
    hold(c.id, (h) => ({ unsent: [...h.unsent.filter((x) => x.key !== key), one] }));
    atEnd.current = true;
    if (more_.current.after) await load(null);
    try {
      const m = await api<Message>(`/chat/conversations/${c.id}/messages`, {
        method: 'POST',
        body: { text: u.text, file_ids: u.files.map((f) => f.id), client_key: key, reply_to: u.reply?.id ?? null, mentions: u.mentions, everyone: u.everyone },
      });
      readTo.current = Math.max(readTo.current, m.id);
      noteRead(c.id, m.id);
      hold(c.id, (h) => ({ unsent: h.unsent.filter((x) => x.key !== key) }));
      setNewFrom(0);
      put([m]);
      // What the others wrote before it and this page has not had yet, while it
      // was away or in the same moment: from where everything is here, up to it.
      void newer();
      chatChanged(qc, c.id);
    } catch (err) {
      hold(c.id, (h) => ({ unsent: h.unsent.map((x) => (x.key === key ? { ...x, state: 'failed' as const, why: err instanceof ApiError ? toastMessage(err) : 'The portal could not be reached.' } : x)) }));
    }
  };
  // It said it failed and had arrived: the answer was what got lost.
  useEffect(() => {
    const arrived = new Set(messages?.map((m) => m.client_key).filter(Boolean));
    if (unsent.some((u) => arrived.has(u.key))) hold(c.id, (h) => ({ unsent: h.unsent.filter((u) => !arrived.has(u.key)) }));
  }, [messages, unsent, c.id]);

  const canDrop = me.can_send_files && c.can_write;
  const add = (files: File[]) => {
    const why = files.length ? addFiles(c.id, files, me.limits) : '';
    if (why) toast(why, 'warning');
  };
  // One let go of beside the conversation would be opened by the browser in
  // the place of the portal, and the browser phone is in this page.
  useEffect(() => {
    const no = (e: DragEvent) => e.dataTransfer?.types.includes('Files') && e.preventDefault();
    window.addEventListener('dragover', no);
    window.addEventListener('drop', no);
    return () => {
      window.removeEventListener('dragover', no);
      window.removeEventListener('drop', no);
    };
  }, []);

  // ------------------------------------------------------------- what it shows ---

  const other = c.kind === 'dm' ? people.find((p) => p.id === c.others[0]?.id) : undefined;
  return (
    <section
      aria-label={`Conversation: ${c.title}`}
      className="relative flex min-h-0 min-w-0 flex-1 flex-col"
      onDragOver={(e) => canDrop && e.dataTransfer.types.includes('Files') && setOver(true)}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setOver(false)}
      onDrop={(e) => {
        setOver(false);
        if (canDrop) add(Array.from(e.dataTransfer.files));
      }}
    >
      {over && (
        <div className="pointer-events-none absolute inset-2 z-30 flex items-center justify-center rounded-lg border-2 border-dashed border-brand-500 bg-white/90 text-sm font-medium text-slate-800 dark:bg-neutral-900/90 dark:text-neutral-100">
          Let go to add it to your message
        </div>
      )}
      <header className="flex items-center gap-2 border-b border-slate-200 px-3 py-2 dark:border-neutral-800">
        <Link to="/chat" aria-label="Back to the list" className="rounded p-1.5 text-slate-600 hover:bg-slate-100 md:hidden dark:text-neutral-300 dark:hover:bg-neutral-800 [@media(pointer:coarse)]:p-3">
          <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden><path d="M15 5l-7 7 7 7" /></svg>
        </Link>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-semibold text-slate-900 dark:text-neutral-100">{c.kind === 'channel' && '#'}{c.title}</h2>
          <p className="truncate text-xs text-slate-500 dark:text-neutral-400">
            {c.kind === 'dm' ? other?.job_title || 'Between the two of you'
              : `${c.kind === 'channel' ? (c.is_private ? 'Private channel' : 'Open channel') : 'Group'}, ${c.member_count} ${c.member_count === 1 ? 'person' : 'people'}${c.topic ? ` · ${c.topic}` : ''}`}
          </p>
          {c.kind === 'dm' && <PresenceOf id={c.others[0]?.id} />}
        </div>
        {other?.extension && <span className="shrink-0 text-xs text-slate-600 dark:text-neutral-300">Ext. <PhoneNumber value={other.extension} is="extension" name={other.name} /></span>}
        <Button size="sm" onClick={() => setDetails(true)}>Details</Button>
      </header>

      <div className="relative min-h-0 flex-1">
        <div
          ref={frame}
          data-messages
          role="log"
          aria-label="Messages"
          tabIndex={0}
          onScroll={settle}
          className="h-full overflow-x-hidden overflow-y-auto pb-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-inset"
        >
          {error ? <div className="space-y-2 p-4"><ErrorNote error={error} /><Button size="sm" onClick={() => void load(at)}>Try again</Button></div> : null}
          {!messages && !error && <LoadingBlock label="Loading the conversation" />}
          {messages && more.before && (
            <div className="p-3 text-center"><Button size="sm" onClick={() => void older()}>Show earlier messages</Button></div>
          )}
          {messages && !more.before && !messages.some((m) => m.kind === 'text') && !unsent.length && (
            <p className="px-4 py-8 text-center text-sm text-slate-500 dark:text-neutral-400">
              {c.kind === 'dm' ? `Nothing here yet. What you write is for you and ${c.title}. Details says who else can come to read it.` : 'Nothing written here yet.'}
            </p>
          )}
          {messages?.map((m, i) => {
            const before = messages[i - 1];
            const newDay = !before || day(before) !== day(m);
            const isNew = m.id === newFrom;
            const first =
              newDay || isNew || before.kind === 'system' || before.user_id !== m.user_id || before.author !== m.author ||
              moment(m.created_at).getTime() - moment(before.created_at).getTime() > TOGETHER_MS;
            return (
              <div key={m.id}>
                {newDay && (
                  <p className="my-3 flex items-center gap-3 px-4 text-xs font-medium text-slate-500 before:h-px before:flex-1 before:bg-slate-200 after:h-px after:flex-1 after:bg-slate-200 dark:text-neutral-400 dark:before:bg-neutral-800 dark:after:bg-neutral-800">
                    {dayName(day(m))}
                  </p>
                )}
                {isNew && (
                  <p data-new className="my-2 flex items-center gap-3 px-4 text-xs font-semibold text-red-700 before:h-px before:flex-1 before:bg-red-300 after:h-px after:w-4 after:bg-red-300 dark:text-red-400 dark:before:bg-red-900 dark:after:bg-red-900">
                    New
                  </p>
                )}
                <MessageRow
                  m={m}
                  first={first}
                  names={names}
                  people={others}
                  canWrite={c.can_write}
                  lit={m.id === at}
                  onReply={() => hold(c.id, () => ({ reply: m }))}
                  onChanged={change}
                />
              </div>
            );
          })}
          {messages && more.after && (
            <div className="p-3 text-center"><Button size="sm" onClick={() => void newer(true)}>Show later messages</Button></div>
          )}
          {unsent.map((u) => (
            <div key={u.key} className="mt-2 px-4">
              <p className="text-sm break-words whitespace-pre-wrap text-slate-500 dark:text-neutral-400">{u.text}</p>
              {u.files.map((f) => <p key={f.id} className="truncate text-xs text-slate-500 dark:text-neutral-400">{f.name}, {fileSize(f.bytes)}</p>)}
              {u.state === 'sending' ? (
                <p className="text-xs text-slate-500 dark:text-neutral-400">Sending…</p>
              ) : (
                <div role="alert" className="mt-1 flex flex-wrap items-center gap-2 text-xs text-red-700 dark:text-red-400">
                  <span>Not sent. {u.why}</span>
                  <Button size="sm" onClick={() => void send(u)}>Try again</Button>
                  <Button size="sm" variant="ghost" onClick={() => (u.files.forEach((f) => forget(f.id)), hold(c.id, (h) => ({ unsent: h.unsent.filter((x) => x.key !== u.key) })))}>Do not send it</Button>
                </div>
              )}
            </div>
          ))}
        </div>
        {(below || more.after) && messages && (
          <Button
            size="sm"
            variant="primary"
            className="absolute bottom-2 left-1/2 -translate-x-1/2 shadow-lg"
            onClick={() => {
              if (more.after) void load(null).then(() => setBelow(false));
              else if (frame.current) frame.current.scrollTop = frame.current.scrollHeight;
            }}
          >
            {below ? 'New messages' : 'To the newest'}
          </Button>
        )}
      </div>
      <p role="status" className="h-5 truncate px-4 text-xs text-slate-500 dark:text-neutral-400">
        {typing.length > 2 ? 'Several people are typing…' : typing.length ? `${typing.map((t) => t.name).join(' and ')} ${typing.length === 1 ? 'is' : 'are'} typing…` : ''}
      </p>
      <Composer c={c} people={others} me={me} add={add} send={(u) => void send(u)} />
      {details && <ConversationDetails c={c} me={me} members={members} people={people} onClose={() => setDetails(false)} onGone={onGone} />}
    </section>
  );
}
