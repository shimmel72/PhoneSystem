import { useEffect, useRef, useState } from 'react';
import { NavLink } from 'react-router-dom';
import { api } from '../../lib/api';
import type { Conversation } from '../../lib/chat';
import { date, dateTime, relative } from '../../lib/format';
import { Button, ErrorNote } from '../ui';

type Found = { message_id: number; conversation_id: number; author: string; created_at: string; before: string; match: string; after: string; file: string };
type Page = { results: Found[]; next: number | null; searched_back_to: string | null };

/**
 * What was found for some words, in the place of the list. The server looks for
 * a second at a time and says how far back it got, so there is a button to go
 * on, also where nothing was found yet.
 */
export function SearchResults({ q, all, onClose }: { q: string; all: Conversation[]; onClose: () => void }) {
  const [pages, setPages] = useState<Page[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const asked = useRef('');
  const last = pages[pages.length - 1];
  const look = async (before: number | null) => {
    setBusy(true);
    setError(null);
    try {
      const page = await api<Page>('/chat/search', { method: 'POST', body: { q, ...(before ? { before } : {}) } });
      if (asked.current === q) setPages((p) => (before ? [...p, page] : [page]));
    } catch (err) {
      if (asked.current === q) setError(err);
    }
    if (asked.current === q) setBusy(false);
  };
  useEffect(() => {
    // Drawn twice in development, and looked for once.
    if (asked.current === q) return;
    asked.current = q;
    void look(null);
  }, [q]);
  const found = pages.flatMap((p) => p.results);
  return (
    <div className="p-2">
      <div className="mb-2 flex items-center gap-2 px-2">
        <h2 role="status" className="min-w-0 flex-1 text-xs font-semibold break-words text-slate-600 dark:text-neutral-300">
          {busy && !pages.length ? `Looking for “${q}”…` : `${found.length || 'No'} ${found.length === 1 ? 'message' : 'messages'} with “${q}”${last?.next ? ' so far' : ''}`}
        </h2>
        <Button size="sm" onClick={onClose}>Back to the list</Button>
      </div>
      <ErrorNote error={error} />
      <ul aria-label="Messages found">
        {found.map((r) => {
          const c = all.find((x) => x.id === r.conversation_id);
          return (
            <li key={r.message_id}>
              <NavLink
                to={`/chat/${r.conversation_id}?m=${r.message_id}`}
                className="mb-0.5 block rounded-lg px-2 py-1.5 hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 dark:hover:bg-neutral-800 [@media(pointer:coarse)]:py-2.5"
              >
                <span className="flex items-baseline gap-2 text-xs text-slate-500 dark:text-neutral-400">
                  <span className="min-w-0 flex-1 truncate">{r.author}{c && c.kind !== 'dm' ? ` in ${c.kind === 'channel' ? '#' : ''}${c.title}` : c ? `, with ${c.title}` : ''}</span>
                  <span className="shrink-0" title={dateTime(r.created_at)}>{relative(r.created_at)}</span>
                </span>
                <span className="line-clamp-3 text-sm break-words text-slate-800 dark:text-neutral-200">
                  {r.before}{r.match && <mark className="rounded bg-amber-200 px-0.5 text-slate-900 dark:bg-amber-900 dark:text-amber-50">{r.match}</mark>}{r.after}
                </span>
                {r.file && <span className="block truncate text-xs text-slate-600 dark:text-neutral-300">File: {r.file}</span>}
              </NavLink>
            </li>
          );
        })}
      </ul>
      {last?.next ? (
        <div className="space-y-1.5 px-2 py-2 text-center text-xs text-slate-500 dark:text-neutral-400">
          {last.searched_back_to && <p>Looked back to {date(last.searched_back_to)}.</p>}
          <Button size="sm" disabled={busy} onClick={() => void look(last.next)}>{busy ? 'Looking…' : 'Keep looking'}</Button>
        </div>
      ) : last && !busy && <p className="px-2 py-2 text-center text-xs text-slate-500 dark:text-neutral-400">That is all, in the conversations you are in.</p>}
    </div>
  );
}
