import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { calledIn, namingAt, type Named } from '../../lib/chat-text';
import { hold, NOT_911, useHeld, type ChatFile, type ChatMe, type Conversation, type Unsent } from '../../lib/chat';
import { api } from '../../lib/api';
import { Button, cx } from '../ui';
import { Waiting } from './files';

/** A finger types with a keyboard that has a key for the next line and none for "send". */
const byFinger = () => window.matchMedia?.('(pointer: coarse)').matches ?? false;
const TYPING_MS = 3000;

/**
 * Where a message is written. Enter sends, Shift and Enter begins a line, and
 * "@" offers the people in the conversation. What is not sent yet is kept while
 * the page is open and nowhere else.
 */
export function Composer({ c, people, me, add, send }: { c: Conversation; people: Named[]; me: ChatMe; add: (files: File[]) => void; send: (u: Omit<Unsent, 'state' | 'why' | 'key'>) => void }) {
  const { text, reply, files } = useHeld(c.id);
  const limit = me.limits.text;
  const picker = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const [cursor, setCursor] = useState(0);
  const [at, setAt] = useState(0);
  const [dismissed, setDismissed] = useState(-1);
  const toldAt = useRef(0);
  const goTo = useRef<number | null>(null);
  const listId = useId();
  const setText = (next: string) => hold(c.id, () => ({ text: next }));

  const naming = namingAt(text, cursor);
  const offered = useMemo(() => {
    if (!naming || naming.from === dismissed) return [];
    const wanted = naming.words.toLowerCase();
    // Nothing more to offer once the whole name is there and a space after it.
    const all: (Named & { hint?: string })[] = [
      ...people.filter((p) => p.name.toLowerCase().split(/\s+/).some((w, i, words) => words.slice(i).join(' ').startsWith(wanted))),
      ...(c.kind !== 'dm' && 'everyone'.startsWith(wanted) ? [{ id: 0, name: 'everyone', hint: 'Everybody in this conversation' }] : []),
    ];
    return all.slice(0, 8);
  }, [naming?.from, naming?.words, people, dismissed, c.kind]);
  useEffect(() => setAt(0), [naming?.from, naming?.words]);

  // As it is drawn and not after, or the next letter typed lands in front of it.
  useLayoutEffect(() => {
    if (goTo.current === null) return;
    box.current?.focus();
    box.current?.setSelectionRange(goTo.current, goTo.current);
    goTo.current = null;
  }, [text]);
  // As tall as what is in it, up to a third of the screen.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight + 2, window.innerHeight / 3)}px`;
  }, [text]);
  // Straight to the keyboard, except where that brings one up over the page.
  useEffect(() => {
    if (!byFinger() || reply) box.current?.focus();
  }, [c.id, reply?.id]);

  const choose = (p: Named) => {
    if (!naming) return;
    const next = `${text.slice(0, naming.from)}@${p.name} ${text.slice(cursor)}`;
    const to = naming.from + p.name.length + 2;
    setText(next);
    setCursor(to);
    goTo.current = to;
  };
  const tooLong = text.length > limit;
  const ready = files.flatMap((f): ChatFile[] => (f.file ? [f.file] : []));
  const wait = ready.length < files.length;
  const can = (Boolean(text.trim()) || ready.length > 0) && !tooLong && !wait;
  const go = () => {
    if (!can) return;
    send({ text, files: ready, reply, ...calledIn(text, people) });
    hold(c.id, () => ({ text: '', reply: null, files: [] }));
    toldAt.current = 0;
    box.current?.focus();
  };

  if (!c.can_write) return <p className="border-t border-slate-200 px-4 py-3 text-sm text-slate-600 dark:border-neutral-800 dark:text-neutral-300">{c.notice}</p>;
  return (
    <div className="relative border-t border-slate-200 p-3 dark:border-neutral-800">
      {c.notice && <p className="mb-2 text-xs text-slate-600 dark:text-neutral-300">{c.notice}</p>}
      {reply && (
        <div className="mb-2 flex items-center gap-2 rounded border-l-2 border-brand-500 bg-slate-50 py-1 pr-1 pl-2 text-xs text-slate-600 dark:bg-neutral-800/60 dark:text-neutral-300">
          <span className="min-w-0 flex-1 truncate">Replying to {reply.mine ? 'yourself' : reply.author}: {reply.text}</span>
          <Button size="sm" variant="ghost" aria-label="Do not reply to it" onClick={() => hold(c.id, () => ({ reply: null }))}>✕</Button>
        </div>
      )}
      {offered.length > 0 && (
        <ul id={listId} role="listbox" aria-label="People to name" className="absolute bottom-full left-3 z-20 mb-1 max-h-56 w-64 max-w-[calc(100%-1.5rem)] overflow-y-auto rounded-lg border border-slate-200 bg-white p-1 shadow-lg dark:border-neutral-700 dark:bg-neutral-900">
          {offered.map((p, i) => (
            <li
              key={p.id}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === at}
              // Before the box loses the keyboard to it.
              onPointerDown={(e) => (e.preventDefault(), choose(p))}
              className={cx('cursor-pointer rounded px-3 py-1.5 text-sm text-slate-800 dark:text-neutral-200 [@media(pointer:coarse)]:py-2.5', i === at && 'bg-brand-50 dark:bg-brand-950')}
            >
              @{p.name}{p.hint && <span className="ml-2 text-xs text-slate-500 dark:text-neutral-400">{p.hint}</span>}
            </li>
          ))}
        </ul>
      )}
      <Waiting conversation={c.id} files={files} />
      <div className="flex items-end gap-2">
        {me.can_send_files && (
          <>
            <input
              ref={picker}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                add(Array.from(e.target.files ?? []));
                // The same one again is a choice too.
                e.target.value = '';
              }}
            />
            <Button aria-label="Add files" title="Add files, or drop them on the conversation" onClick={() => picker.current?.click()}>
              <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" aria-hidden><path d="M20 11.5l-8.3 8.3a5.2 5.2 0 01-7.4-7.4l8.7-8.7a3.5 3.5 0 015 5l-8.6 8.6a1.7 1.7 0 01-2.5-2.5l7.8-7.8" /></svg>
            </Button>
          </>
        )}
        <textarea
          ref={box}
          rows={1}
          value={text}
          aria-label={`Write to ${c.kind === 'channel' ? '#' : ''}${c.title}`}
          aria-autocomplete="list"
          aria-controls={offered.length ? listId : undefined}
          aria-activedescendant={offered.length ? `${listId}-${at}` : undefined}
          placeholder={`Write to ${c.kind === 'channel' ? '#' : ''}${c.title}`}
          onChange={(e) => {
            setText(e.target.value);
            setCursor(e.target.selectionStart);
            setDismissed(-1);
            if (e.target.value.trim() && Date.now() - toldAt.current > TYPING_MS) {
              toldAt.current = Date.now();
              void api(`/chat/conversations/${c.id}/typing`, { method: 'POST', background: true }).catch(() => undefined);
            }
          }}
          onPaste={(e) => {
            const some = Array.from(e.clipboardData.files);
            // A table copied from a spreadsheet is words and a picture of them.
            if (!me.can_send_files || !some.length || e.clipboardData.getData('text/plain')) return;
            e.preventDefault();
            add(some);
          }}
          onSelect={(e) => setCursor(e.currentTarget.selectionStart)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (offered.length) {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') setAt((n) => (n + (e.key === 'ArrowDown' ? 1 : -1) + offered.length) % offered.length);
              else if (e.key === 'Enter' || e.key === 'Tab') choose(offered[at] ?? offered[0]);
              else if (e.key === 'Escape') setDismissed(naming!.from);
              else return;
              e.preventDefault();
              return;
            }
            if (e.key === 'Enter' && !e.shiftKey && !byFinger()) {
              e.preventDefault();
              go();
            }
          }}
          className={cx(
            'min-w-0 flex-1 resize-none rounded-lg border bg-white px-3 py-2 text-sm text-slate-900 placeholder:truncate placeholder:text-slate-400 focus:outline-none focus:ring-1 dark:bg-neutral-950 dark:text-neutral-100 dark:placeholder:text-neutral-500',
            tooLong ? 'border-red-500 focus:ring-red-500' : 'border-slate-300 focus:border-brand-500 focus:ring-brand-500 dark:border-neutral-700',
          )}
        />
        <Button variant="primary" disabled={!can} onClick={go}>Send</Button>
      </div>
      {wait && (
        <p role="status" className="mt-1 text-xs text-slate-600 dark:text-neutral-300">
          {files.some((f) => f.state === 'sending') ? 'You can send it when the files are there.' : 'Leave out what could not be uploaded, and send the rest.'}
        </p>
      )}
      {text.length > limit - 500 && (
        <p role="status" className={cx('mt-1 text-xs', tooLong ? 'text-red-700 dark:text-red-400' : 'text-slate-500 dark:text-neutral-400')}>
          {tooLong ? `${(text.length - limit).toLocaleString('en-US')} characters too many` : `${(limit - text.length).toLocaleString('en-US')} characters left`}
        </p>
      )}
      <p className="mt-1.5 text-xs font-medium text-slate-600 dark:text-neutral-300">{NOT_911}</p>
    </div>
  );
}
