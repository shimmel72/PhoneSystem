import { useMemo, useState } from 'react';
import { NavLink } from 'react-router-dom';
import { shownCount } from '../../lib/chat-text';
import { aloud, canNotify, setAloud, type ChatMe, type Conversation } from '../../lib/chat';
import { relative } from '../../lib/format';
import { PresenceOf } from '../presence';
import { Button, cx, Input } from '../ui';
import { SearchResults } from './search';

/** Who this person talks with, and what is new. */
export function ConversationList({ me, all, onMessage, onChannel, onBrowse }: { me: ChatMe; all: Conversation[]; onMessage: () => void; onChannel: () => void; onBrowse: () => void }) {
  const [q, setQ] = useState('');
  /** The words that were looked for in what was written, while that is shown. */
  const [searched, setSearched] = useState('');
  const words = q.trim();
  const groups = useMemo(() => {
    const wanted = q.trim().toLowerCase();
    // One that was taken off the list is still found by its name.
    const shown = all.filter((c) => (wanted ? `${c.title} ${c.topic} ${c.others.map((o) => o.name).join(' ')}`.toLowerCase().includes(wanted) : !c.hidden));
    const unread = shown.filter((c) => c.unread > 0 && c.notify !== 'none' && !c.archived);
    const rest = shown.filter((c) => !unread.includes(c) && !c.archived);
    return [
      { name: 'Unread', items: unread },
      { name: 'Channels', items: rest.filter((c) => c.kind === 'channel') },
      { name: 'Direct messages', items: rest.filter((c) => c.kind !== 'channel') },
      { name: 'Archived', items: shown.filter((c) => c.archived) },
    ].filter((g) => g.items.length);
  }, [all, q]);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="space-y-2 border-b border-slate-200 p-3 dark:border-neutral-800">
        <div className="flex gap-2">
          <Button size="sm" variant="primary" className="flex-1" onClick={onMessage}>New message</Button>
          {me.can_create_channels && <Button size="sm" className="flex-1" onClick={onChannel}>New channel</Button>}
        </div>
        <form onSubmit={(e) => (e.preventDefault(), words && setSearched(words))}>
          <Input
            type="search"
            value={q}
            maxLength={200}
            onChange={(e) => (setQ(e.target.value), setSearched(''))}
            placeholder="Find a conversation or a message"
            aria-label="Find a conversation or a message"
          />
        </form>
        {words && !searched && (
          <Button size="sm" className="w-full" onClick={() => setSearched(words)}><span className="truncate">Search messages for “{words}”</span></Button>
        )}
      </div>
      {searched ? <div className="min-h-0 flex-1 overflow-y-auto"><SearchResults q={searched} all={all} onClose={() => (setSearched(''), setQ(''))} /></div> : <nav aria-label="Conversations" className="min-h-0 flex-1 overflow-y-auto p-2">
        {groups.map((g) => (
          <div key={g.name} className="mb-3">
            <h2 className="px-2 pb-1 text-xs font-semibold text-slate-500 dark:text-neutral-400">{g.name}</h2>
            <ul>{g.items.map((c) => <Row key={c.id} c={c} />)}</ul>
          </div>
        ))}
        {!groups.length && (
          <p className="px-2 py-6 text-center text-sm text-slate-500 dark:text-neutral-400">{words ? 'No conversation by that name' : 'No conversations yet. Press New message to write to somebody.'}</p>
        )}
        <Button size="sm" variant="ghost" className="w-full justify-start" onClick={onBrowse}>Open channels to join</Button>
      </nav>}
      <Aloud userId={me.user_id} phone={me.phone_notices} />
    </div>
  );
}

function Row({ c }: { c: Conversation }) {
  const muted = c.notify === 'none';
  const unread = c.unread > 0 && !muted;
  const last = c.last_message;
  return (
    <li>
      <NavLink
        to={`/chat/${c.id}`}
        className={({ isActive }) =>
          cx(
            'mb-0.5 block rounded-lg px-2 py-1.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 [@media(pointer:coarse)]:py-2.5',
            isActive ? 'bg-brand-50 dark:bg-brand-950/60' : 'hover:bg-slate-100 dark:hover:bg-neutral-800',
          )
        }
      >
        <span className="flex items-center gap-2">
          {c.kind === 'dm' && <PresenceOf id={c.others[0]?.id} as="sign" />}
          <span className={cx('min-w-0 flex-1 truncate text-sm', unread ? 'font-semibold text-slate-900 dark:text-neutral-50' : 'text-slate-700 dark:text-neutral-300')}>
            {c.kind === 'channel' && <span aria-hidden>#</span>}{c.title}
          </span>
          {c.kind === 'channel' && c.is_private && <Lock />}
          {muted && <span className="shrink-0 text-xs text-slate-500 dark:text-neutral-400">Silenced</span>}
          {unread && (
            <span className={cx('shrink-0 rounded-full px-1.5 py-0.5 text-xs leading-none font-semibold text-white', c.mentioned || c.kind !== 'channel' ? 'bg-red-600' : 'bg-slate-600 dark:bg-neutral-600')}>
              {c.mentioned && <span title="You are called by name">@ </span>}{shownCount(c.unread)}<span className="sr-only"> to read{c.mentioned && ', and you are called by name'}</span>
            </span>
          )}
        </span>
        {last && (
          <span className="flex items-baseline gap-2 text-xs text-slate-500 dark:text-neutral-400">
            <span className="min-w-0 flex-1 truncate">{last.kind === 'text' && (last.mine ? 'You: ' : c.kind !== 'dm' && `${last.author}: `)}{last.text}</span>
            <span className="shrink-0">{relative(last.created_at)}</span>
          </span>
        )}
      </NavLink>
    </li>
  );
}

const Lock = () => (
  <svg viewBox="0 0 24 24" role="img" aria-label="Private" className="h-3 w-3 shrink-0 text-slate-500 dark:text-neutral-400" fill="none" stroke="currentColor" strokeWidth={2}><path d="M5 11h14v10H5zM8 11V7a4 4 0 018 0v4" /></svg>
);

/** A notice from this computer while the portal is behind another window. Only once somebody has pressed for it. */
function Aloud({ userId, phone }: { userId: number; phone: boolean }) {
  const [how, setHow] = useState(() => aloud(userId));
  const [refused, setRefused] = useState(false);
  const elsewhere = phone && 'A phone app that knows of chat also says that there is a message when you are not at the portal.';
  if (!canNotify()) return elsewhere ? <p className="border-t border-slate-200 p-3 text-xs text-slate-500 dark:border-neutral-800 dark:text-neutral-400">{elsewhere}</p> : null;
  const save = (next: typeof how) => {
    setAloud(userId, next);
    setHow(aloud(userId));
  };
  const turnOn = async () => {
    const said = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
    setRefused(said !== 'granted');
    if (said === 'granted') save({ ...how, on: true });
  };
  return (
    <div className="space-y-1.5 border-t border-slate-200 p-3 text-xs text-slate-600 dark:border-neutral-800 dark:text-neutral-300">
      {how.on ? (
        <>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={how.words} onChange={(e) => save({ ...how, words: e.target.checked })} />
            Show message text in the notice
          </label>
          <button type="button" className="rounded underline focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500" onClick={() => save({ ...how, on: false })}>
            Stop notifying me on this computer
          </button>
        </>
      ) : (
        <Button size="sm" className="w-full" onClick={() => void turnOn()}>Notify me on this computer</Button>
      )}
      {refused && !how.on && <p role="alert">Your browser does not allow notices from this page. Allow them in its settings for this site, then press again.</p>}
      <p className="text-slate-500 dark:text-neutral-400">Notices on this computer come only while the portal is open in a tab. {elsewhere}</p>
    </div>
  );
}
