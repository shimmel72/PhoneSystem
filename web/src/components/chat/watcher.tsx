import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { api, ApiError, phoneBusy } from '../../lib/api';
import { aloud, chatChanged, lookingAt, patchConversation, readByThisTab, tellOfChat, type ChatEvent, type Counted } from '../../lib/chat';
import { isLive, useLive } from '../../lib/live';
import { setUnreadTitle } from '../../lib/title';
import { useToast } from '../ui';

/** How often it asks what it missed: while it is told, only in case; otherwise this is how it finds out. */
const SURE_MS = 60_000;
const ASK_MS = 15_000;
const LOOK_MS = 3000;
/** For whoever is reading it on another screen to have read it first. */
const READ_FIRST_MS = 1500;

/**
 * Listens for chat on every page of somebody whose account has it: keeps the
 * count in the menu and the tab's title, passes on what happened to the
 * conversation that is open, and says that there is a message.
 *
 * It never says so on the browser phone's page or during a call there, where
 * something appearing in the corner would be under a finger or over the button
 * that hangs up.
 */
export function ChatWatcher({ userId, unread, from }: { userId: number; unread: number; from: number }) {
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const upTo = useRef(from);
  const heard = useRef(new Set<number>());
  const asked = useRef(Date.now());
  const others = useRef<BroadcastChannel | null>(null);
  const seenElsewhere = useRef(new Set<number>());
  const here = useRef(pathname);
  here.current = pathname;

  useEffect(() => setUnreadTitle(unread), [unread]);

  // Which tab said it: somebody with three open is told once.
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel(`phonesystem.chat.${userId}`);
    channel.onmessage = ({ data }) => seenElsewhere.current.add(Number(data));
    others.current = channel;
    return () => channel.close();
  }, [userId]);

  const say = async (e: ChatEvent) => {
    const visible = document.visibilityState === 'visible';
    const looks = visible && document.hasFocus();
    const shown = lookingAt() === e.conversation_id;
    if (looks) others.current?.postMessage(e.message_id);
    if (looks && shown) return;
    await new Promise((done) => setTimeout(done, READ_FIRST_MS));
    const how = aloud(userId);
    // Behind another window it is the computer that says so, where that was asked
    // for; on a screen beside it, the page can.
    const notice = !looks && how.on;
    if (notice ? seenElsewhere.current.has(e.message_id) : !visible || shown) return;
    const asked = Date.now();
    const c = await api<Counted>(`/chat/conversations/${e.conversation_id}`, { background: true }).catch(() => null);
    // What it says goes into the count as well, which then need not ask.
    if (c) patchConversation(qc, c, asked);
    if (!c?.unread || !c.last_message || c.notify === 'none') return;
    const open = () => navigate(`/chat/${c.id}`);
    const who = c.last_message.author;
    const where = c.kind === 'dm' ? '' : ` in ${c.kind === 'channel' ? '#' : ''}${c.title}`;
    if (!notice) {
      if (here.current === '/phone' || phoneBusy('call') || phoneBusy('911')) return;
      toast(`New message from ${who}${where}`, 'info', { label: 'Open', onClick: open });
      return;
    }
    if (phoneBusy('911')) return;
    try {
      const note = new Notification(`${who}${where}`, { body: how.words ? c.last_message.text : 'New message', tag: `chat-${e.message_id}` });
      note.onclick = () => {
        window.focus();
        open();
        note.close();
      };
    } catch {
      // A phone's browser allows them only from somewhere this page has not got.
    }
  };

  const take = (e: ChatEvent, now = true) => {
    if (heard.current.has(e.id)) return;
    if (heard.current.size > 2000) heard.current.clear();
    heard.current.add(e.id);
    upTo.current = Math.max(upTo.current, e.id);
    tellOfChat(e);
    if (e.kind !== 'reaction' && !readByThisTab(e)) chatChanged(qc, e.conversation_id);
    if (now && e.kind === 'message' && e.alert) void say(e);
  };
  useLive('chat', (e) => take(e));

  const catchUp = async () => {
    asked.current = Date.now();
    try {
      const { last, reset, events } = await api<{ last: number; reset: boolean; events: ChatEvent[] }>(`/chat/sync?after=${upTo.current}`, { background: true });
      const news = events.filter((e) => !heard.current.has(e.id));
      news.forEach((e) => take(e, false));
      // Once for all that was missed, however much there was.
      const latest = news.filter((e) => e.kind === 'message' && e.alert).pop();
      if (latest) void say(latest);
      upTo.current = Math.max(upTo.current, last);
      if (reset) {
        upTo.current = last;
        chatChanged(qc);
        tellOfChat({ id: last, kind: 'reset', conversation_id: 0, message_id: 0 });
      }
    } catch (err) {
      // Turned off meanwhile, for the account or this person: ask where they stand.
      if (err instanceof ApiError && err.status === 403) void qc.invalidateQueries({ queryKey: ['chat', 'me'] });
    }
  };
  const again = useRef(catchUp);
  again.current = catchUp;
  useEffect(() => {
    let was = isLive();
    const timer = setInterval(() => {
      const live = isLive();
      const back = live && !was;
      was = live;
      if (back || Date.now() - asked.current >= (live ? SURE_MS : ASK_MS)) void again.current();
    }, LOOK_MS);
    // A computer that was asleep, or a tab the browser had put to rest.
    const seen = () => document.visibilityState === 'visible' && Date.now() - asked.current > ASK_MS && void again.current();
    document.addEventListener('visibilitychange', seen);
    return () => (clearInterval(timer), document.removeEventListener('visibilitychange', seen));
  }, []);

  return null;
}
