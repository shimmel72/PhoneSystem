import { useQuery, type QueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { accountOf, api, onSessionOver, pageToken, sessionOver, untilSignedOut } from './api';
import { useAuth } from './auth';

/**
 * Team chat, as the page has it (server/src/services/chat.js is the rest).
 *
 * What was written is kept by the server and by an open conversation, and
 * nowhere else in the browser: a draft lives as long as the page does and is
 * gone with the person who signed in, because the computer may be shared.
 */

export type ChatMe = {
  allowed: boolean;
  enabled: boolean;
  can_set_up: boolean;
  user_id: number;
  can_create_channels: boolean;
  can_send_files: boolean;
  /** Whether the phone app says that there is a message, to whoever is not at a page. */
  phone_notices: boolean;
  /** Days what is written is kept, or 0 for until somebody deletes it. */
  retention_days: number;
  limits: { text: number; people: number; mentions: number; name: number; topic: number; file_bytes: number; files: number };
  unread_total: number;
  last_event: number;
};
export type Notify = 'all' | 'mentions' | 'none';
export type Conversation = {
  id: number;
  kind: 'dm' | 'group' | 'channel';
  name: string;
  title: string;
  topic: string;
  is_private: boolean;
  archived: boolean;
  member_count: number;
  others: { id: number; name: string; can_chat: boolean }[];
  notify: Notify;
  hidden: boolean;
  /** Whether this person runs it: adds and removes people, renames, deletes. */
  runs: boolean;
  unread: number;
  mentioned: boolean;
  last_read_id: number;
  last_activity: string;
  last_message: { id: number; author: string; mine: boolean; kind: string; text: string; created_at: string } | null;
  can_write: boolean;
  notice: string;
};
/** `picture`: one a page may draw. Anything else is only ever saved. */
export type ChatFile = { id: number; name: string; bytes: number; type: string; picture: boolean; width: number; height: number };
export type Reaction = { reaction: string; count: number; mine: boolean; names: string[] };
export type Message = {
  id: number;
  conversation_id: number;
  user_id: number | null;
  author: string;
  mine: boolean;
  kind: 'text' | 'system';
  text: string;
  files: ChatFile[];
  reply_to: { id: number | null; author: string; text: string } | null;
  mentions: number[];
  everyone: boolean;
  mentions_me: boolean;
  reactions: Reaction[];
  edited: boolean;
  deleted: boolean;
  created_at: string;
  client_key: string;
  can_edit: boolean;
  can_delete: boolean;
};
export type MessagePage = { messages: Message[]; more_before: boolean; more_after: boolean; last_read_id: number };
export type ChatPerson = { id: number; name: string; job_title: string; extension: string; can_chat: boolean };
export type Member = { id: number; name: string; job_title: string; role: 'member' | 'manager'; can_chat: boolean };
export type ChatEvent = {
  id: number;
  kind: 'message' | 'edited' | 'deleted' | 'reaction' | 'conversation' | 'read' | 'removed' | 'reset';
  conversation_id: number;
  message_id: number;
  alert?: boolean;
};

export const REACTIONS: [name: string, sign: string, said: string][] = [
  ['thumbs_up', '👍', 'Thumbs up'],
  ['heart', '❤️', 'Heart'],
  ['laugh', '😂', 'Laughing'],
  ['tada', '🎉', 'Celebration'],
  ['eyes', '👀', 'Looking at it'],
  ['check', '✅', 'Done'],
  ['thanks', '🙏', 'Thank you'],
  ['sad', '😢', 'Sad'],
];

/** Said wherever there is a place to type, and before chat is turned on. */
export const NOT_911 = 'Chat does not reach 911. In an emergency, call 911 from a phone.';

/** Somebody on an account, signed in all the way: the only people chat is for. */
export function useChatMe() {
  const { user } = useAuth();
  const over = useSyncExternalStore(onSessionOver, sessionOver);
  const forMe = Boolean(user && !user.is_staff && user.tenant_id && !user.password_due) && !over;
  const query = useQuery({
    queryKey: ['chat', 'me'],
    queryFn: () => api<ChatMe>('/chat/me', { background: true }),
    enabled: forMe,
    // While it is off nothing asks again: whoever turns it on is on this page,
    // and everybody else sees it the next time they open the portal.
    staleTime: 60_000,
  });
  return { ...query, me: forMe ? query.data : undefined };
}

export const useChatPeople = (on = true) =>
  useQuery({ queryKey: ['chat', 'people'], queryFn: () => api<ChatPerson[]>('/chat/people'), enabled: on, staleTime: 5 * 60_000 });

export const useConversations = (on: boolean) =>
  useQuery({
    queryKey: ['chat', 'list'],
    queryFn: () => api<Conversation[]>('/chat/conversations', { background: true }),
    enabled: on,
    refetchInterval: untilSignedOut(5 * 60_000),
  });

/**
 * The count in the menu and the list beside the conversation, after something
 * happened in a conversation (or 0: anywhere).
 *
 * Gathered for two seconds and then asked about once, and for the
 * conversations it was in rather than for the whole list. Every open page of
 * everybody in a conversation asks after each message, so in a busy channel
 * this is most of what the portal is asked. What an open conversation or a
 * notice has asked meanwhile is not asked again (`patchConversation`).
 */
const GATHER_MS = 2000;
/** Conversation -> when something last happened in it. */
const changed = new Map<number, number>();
let soon: ReturnType<typeof setTimeout> | undefined;
export function chatChanged(qc: QueryClient, conversationId = 0) {
  changed.set(conversationId, Date.now());
  soon ??= setTimeout(() => {
    soon = undefined;
    void askAgain(qc);
  }, GATHER_MS);
}

/** A conversation as GET /chat/conversations/:id answers it, with the count over all of them. */
export type Counted = Conversation & { unread_total: number };

async function askAgain(qc: QueryClient) {
  const ids = [...changed.keys()];
  changed.clear();
  if (!ids.length) return;
  const everything = () => {
    void qc.invalidateQueries({ queryKey: ['chat', 'list'] });
    void qc.invalidateQueries({ queryKey: ['chat', 'me'] });
  };
  const list = qc.getQueryData<Conversation[]>(['chat', 'list']);
  // Without the list on the page, the count is all there is to know.
  if (!qc.getQueryCache().find({ queryKey: ['chat', 'list'] })?.isActive()) return void qc.invalidateQueries({ queryKey: ['chat', 'me'] });
  if (!list || ids.length > 3 || ids.some((id) => !list.some((c) => c.id === id))) return everything();
  for (const id of ids) {
    const asked = Date.now();
    const c = await api<Counted>(`/chat/conversations/${id}`, { background: true }).catch(() => null);
    if (!c) return everything();
    patchConversation(qc, c, asked);
  }
}

/** What the server said of one conversation at `asked` or later: into the list and the count, and not asked for again. */
export function patchConversation(qc: QueryClient, c: Counted, asked: number) {
  const { unread_total: total, ...one } = c;
  qc.setQueryData<Conversation[]>(['chat', 'list'], (all) =>
    all?.some((x) => x.id === one.id)
      ? all.map((x) => (x.id === one.id ? one : x)).sort((a, b) => b.last_activity.localeCompare(a.last_activity) || b.id - a.id)
      : all,
  );
  qc.setQueryData<ChatMe>(['chat', 'me'], (me) => me && { ...me, unread_total: total });
  if ((changed.get(one.id) ?? Infinity) <= asked) changed.delete(one.id);
}

/** Read as far as this, said by this tab: the word of it that comes back is no news here. */
const readHere = new Map<number, number>();
export const noteRead = (conversationId: number, messageId: number) =>
  void readHere.set(conversationId, Math.max(readHere.get(conversationId) ?? 0, messageId));
export const readByThisTab = (e: ChatEvent) => e.kind === 'read' && (readHere.get(e.conversation_id) ?? 0) >= e.message_id;

// ------------------------------------------------------------ what happened ---

const hearing = new Set<(e: ChatEvent) => void>();
/** An open conversation listens here; components/chat/watcher.tsx tells it, whichever way it heard. */
export function onChatEvent(listener: (e: ChatEvent) => void) {
  hearing.add(listener);
  return () => void hearing.delete(listener);
}
export const tellOfChat = (e: ChatEvent) => [...hearing].forEach((listener) => listener(e));

/** The conversation that is on the screen of this tab, at its end, for not announcing what is there to see. */
let looking = 0;
export const setLookingAt = (id: number) => {
  looking = id;
};
export const lookingAt = () => (document.visibilityState === 'visible' ? looking : 0);

// --------------------------------------------------- what is not sent yet ---

/** A file chosen for the message that is being written. `failed` can be tried again, `refused` cannot. */
export type Upload = { key: string; name: string; bytes: number; sent: number; state: 'sending' | 'ready' | 'failed' | 'refused'; why: string; file: ChatFile | null };
export type Unsent = { key: string; text: string; files: ChatFile[]; reply: Message | null; mentions: number[]; everyone: boolean; state: 'sending' | 'failed'; why: string };
type Held = { text: string; reply: Message | null; files: Upload[]; unsent: Unsent[] };
const held = new Map<string, Held>();
const nothing: Held = { text: '', reply: null, files: [], unsent: [] };
const waiting = new Set<() => void>();
/** By person as well as conversation: two people can use one page after the other. */
const slot = (conversation: number) => `${accountOf(pageToken())}/${conversation}`;

export function hold(conversation: number, change: (h: Held) => Partial<Held>) {
  const key = slot(conversation);
  const now = held.get(key) ?? nothing;
  held.set(key, { ...now, ...change(now) });
  waiting.forEach((tell) => tell());
}
export const useHeld = (conversation: number) =>
  useSyncExternalStore((tell) => (waiting.add(tell), () => void waiting.delete(tell)), () => held.get(slot(conversation)) ?? nothing);

const whenOver = new Set<() => void>();
/** For what goes with a draft and cannot be kept in it: lib/chat-files.ts. */
export const onHeldOver = (listener: () => void) => void whenOver.add(listener);
onSessionOver(() => {
  if (!sessionOver()) return;
  held.clear();
  whenOver.forEach((tell) => tell());
});

// ----------------------------------------------------- being told out loud ---

/** On this computer, for this person: whether to be notified while another window is in front, and whether of the words. */
export type Aloud = { on: boolean; words: boolean };
const aloudKey = (id: number) => `phonesystem.chatnotify.${id}`;
export function aloud(id: number): Aloud {
  try {
    const { on, words } = JSON.parse(localStorage.getItem(aloudKey(id)) ?? '{}');
    return { on: Boolean(on) && canNotify() && Notification.permission === 'granted', words: Boolean(words) };
  } catch {
    return { on: false, words: false };
  }
}
export function setAloud(id: number, next: Aloud) {
  try {
    localStorage.setItem(aloudKey(id), JSON.stringify(next));
  } catch {
    // Nowhere to remember it: the page says it is still off.
  }
}
export const canNotify = () => typeof Notification !== 'undefined' && window.isSecureContext;
