import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { calledIn, partsOf, type Named } from '../../lib/chat-text';
import { REACTIONS, type Message } from '../../lib/chat';
import { currentZone, dateTime, moment } from '../../lib/format';
import { del, patch, put, useAction } from '../../lib/hooks';
import { NumbersInText } from '../PhoneNumber';
import { Files } from './files';
import { Button, cx, Modal, useToast } from '../ui';

/** The time beside a message. The whole of it, with the zone, is in its title. */
export const clock = (value: string) => moment(value).toLocaleTimeString('en-US', { timeZone: currentZone(), hour: 'numeric', minute: '2-digit' });

/** What somebody wrote: links to open, numbers to call, and the names it calls. Never anything but text otherwise. */
export function Words({ text, names }: { text: string; names: string[] }) {
  return (
    <>
      {partsOf(text, names).map((p, i) =>
        p.is === 'link' ? (
          <a key={i} href={p.href} target="_blank" rel="noopener noreferrer nofollow" className="text-brand-700 underline dark:text-brand-300">
            {p.text}
          </a>
        ) : p.is === 'name' ? (
          <span key={i} className="rounded bg-brand-50 px-0.5 font-medium text-brand-700 dark:bg-brand-950 dark:text-brand-300">{p.text}</span>
        ) : (
          <NumbersInText key={i} text={p.text} />
        ),
      )}
    </>
  );
}

/**
 * One message, and what can be done with it, behind one button: in reach of a
 * mouse, a finger and the Tab key alike, and one stop for the keyboard to a
 * message and not six.
 */
export function MessageRow({
  m, first, names, people, canWrite, lit, onReply, onChanged,
}: {
  m: Message;
  /** The first of several in a row from the same person: it carries the name. */
  first: boolean;
  names: string[];
  people: Named[];
  canWrite: boolean;
  /** Come to by a link: shown which one. */
  lit: boolean;
  onReply: () => void;
  onChanged: (m: Message) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [asking, setAsking] = useState(false);
  const row = useRef<HTMLDivElement>(null);
  // Done with changing it: the keyboard goes back to the message, and not to the top of the page.
  const wasEditing = useRef(false);
  useEffect(() => {
    if (wasEditing.current && !editing) row.current?.querySelector<HTMLButtonElement>('button[aria-expanded]')?.focus({ preventScroll: true });
    wasEditing.current = editing;
  }, [editing]);
  const toast = useToast();
  const react = useAction({
    request: ({ reaction, on }: { reaction: string; on: boolean }) =>
      on ? put(`/chat/messages/${m.id}/reactions/${reaction}`) : del(`/chat/messages/${m.id}/reactions/${reaction}`),
    onDone: onChanged,
  });
  const remove = useAction({ request: () => del(`/chat/messages/${m.id}`), onDone: (d) => (setAsking(false), onChanged(d)) });
  const copy = (text: string, said: string) =>
    navigator.clipboard?.writeText(text).then(() => toast(said), () => toast('This browser did not allow copying', 'warning'))
    ?? toast('This browser does not allow copying here', 'warning');

  if (m.kind === 'system') {
    return <p className="px-4 py-1 text-center text-xs break-words text-slate-500 dark:text-neutral-400">{m.text}</p>;
  }
  return (
    <div
      id={`message-${m.id}`}
      ref={row}
      className={cx(
        'group relative px-4 py-0.5 hover:bg-slate-50 dark:hover:bg-neutral-800/40 [@media(pointer:coarse)]:py-2.5',
        first && 'mt-2.5',
        m.mentions_me && !m.deleted && 'border-l-2 border-amber-500 bg-amber-50/60 dark:bg-amber-950/30',
        lit && 'bg-brand-50 dark:bg-brand-950/60',
      )}
    >
      {first && (
        <p className="flex items-baseline gap-2">
          <span className="truncate text-sm font-semibold text-slate-900 dark:text-neutral-100">{m.mine ? 'You' : m.author}</span>
          <time className="shrink-0 text-xs text-slate-500 dark:text-neutral-400" title={dateTime(m.created_at)}>{clock(m.created_at)}</time>
        </p>
      )}
      {m.reply_to && !m.deleted && (
        <p className="mb-0.5 truncate border-l-2 border-slate-300 pl-2 text-xs text-slate-500 dark:border-neutral-600 dark:text-neutral-400">
          {m.reply_to.author && <span className="font-medium">{m.reply_to.author}: </span>}{m.reply_to.text}
        </p>
      )}
      {editing ? (
        <EditBox m={m} people={people} onDone={(next) => (setEditing(false), next && onChanged(next))} />
      ) : m.deleted ? (
        <p className="pr-10 text-sm text-slate-500 italic dark:text-neutral-400">This message was deleted</p>
      ) : (m.text || m.edited) && (
        <p className="pr-10 text-sm break-words whitespace-pre-wrap text-slate-800 dark:text-neutral-200">
          {/* The name is shown once over several in a row, and read out with each of them. */}
          {!first && <span className="sr-only">{m.mine ? 'You' : m.author}: </span>}
          <Words text={m.text} names={names} />
          {m.edited && <span className="ml-1.5 text-xs whitespace-nowrap text-slate-500 dark:text-neutral-400">(edited)</span>}
        </p>
      )}
      {!m.deleted && <Files files={m.files} />}
      {m.reactions.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-1">
          {m.reactions.map((r) => {
            const [, sign, said] = REACTIONS.find(([name]) => name === r.reaction) ?? ['', '?', r.reaction];
            return (
              <button
                key={r.reaction}
                type="button"
                disabled={!canWrite || react.isPending}
                aria-pressed={r.mine}
                aria-label={`${said}, ${r.count}: ${r.names.join(', ')}`}
                title={r.names.join(', ')}
                onClick={() => react.mutate({ reaction: r.reaction, on: !r.mine })}
                className={cx(
                  'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 [@media(pointer:coarse)]:min-h-9',
                  r.mine
                    ? 'border-brand-500 bg-brand-50 text-brand-700 dark:bg-brand-950 dark:text-brand-300'
                    : 'border-slate-300 text-slate-700 dark:border-neutral-700 dark:text-neutral-300',
                )}
              >
                <span aria-hidden>{sign}</span>{r.count}
              </button>
            );
          })}
        </div>
      )}
      {!m.deleted && !editing && (
        <Actions label={`Message from ${m.mine ? 'you' : m.author} at ${clock(m.created_at)}`}>
          {(close) => (
            <>
              {canWrite && (
                <div className="flex gap-0.5 border-b border-slate-200 p-1 dark:border-neutral-700">
                  {REACTIONS.map(([name, sign, said]) => (
                    <button
                      key={name}
                      type="button"
                      aria-label={said}
                      title={said}
                      className="h-8 w-8 rounded text-base [@media(pointer:coarse)]:h-10 hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 dark:hover:bg-neutral-800"
                      onClick={() => {
                        close();
                        react.mutate({ reaction: name, on: !m.reactions.find((r) => r.reaction === name)?.mine });
                      }}
                    >
                      <span aria-hidden>{sign}</span>
                    </button>
                  ))}
                </div>
              )}
              {canWrite && <Item onClick={() => (close(), onReply())}>Reply</Item>}
              {m.can_edit && <Item onClick={() => (close(), setEditing(true))}>Edit</Item>}
              {m.text && <Item onClick={() => (close(), copy(m.text, 'Copied'))}>Copy the text</Item>}
              <Item onClick={() => (close(), copy(`${location.origin}/chat/${m.conversation_id}?m=${m.id}`, 'Link copied. It opens only for people in this conversation'))}>Copy a link to it</Item>
              {m.can_delete && <Item danger onClick={() => (close(), setAsking(true))}>Delete</Item>}
            </>
          )}
        </Actions>
      )}
      <Modal open={asking} onClose={() => setAsking(false)} title="Delete this message?">
        <div className="space-y-4 text-sm text-slate-700 dark:text-neutral-300">
          <p>It goes for everybody in this conversation{m.files.length > 0 && `, with the ${m.files.length === 1 ? 'file' : `${m.files.length} files`} on it`}. What stays is that there was a message.</p>
          <div className="flex justify-end gap-2">
            <Button onClick={() => setAsking(false)}>Keep it</Button>
            <Button variant="danger" disabled={remove.isPending} onClick={() => remove.mutate(undefined)}>Delete</Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

const Item = ({ danger, ...p }: { danger?: boolean; onClick: () => void; children: ReactNode }) => (
  <button
    type="button"
    {...p}
    className={cx(
      'block w-full rounded px-3 py-1.5 text-left text-sm hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 dark:hover:bg-neutral-800 [@media(pointer:coarse)]:py-2.5',
      danger ? 'text-red-700 dark:text-red-400' : 'text-slate-700 dark:text-neutral-200',
    )}
  />
);

/** The button on a message and the small list it opens, above it where there is no room below. */
function Actions({ label, children }: { label: string; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const [up, setUp] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const close = () => {
    setOpen(false);
    button.current?.focus({ preventScroll: true });
  };
  useLayoutEffect(() => {
    if (!open) return;
    const frame = box.current!.closest('[data-messages]')!.getBoundingClientRect();
    const at = button.current!.getBoundingClientRect();
    const tall = list.current!.offsetHeight + 8;
    setUp(frame.bottom - at.bottom < tall && at.top - frame.top > frame.bottom - at.bottom);
    list.current!.querySelector('button')?.focus({ preventScroll: true });
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  return (
    <div
      ref={box}
      className={cx('absolute top-0.5 right-2', open && 'z-10')}
      onKeyDown={(e) => {
        if (!open) return;
        const all = Array.from(list.current?.querySelectorAll('button') ?? []);
        const at = all.indexOf(document.activeElement as HTMLButtonElement);
        if (e.key === 'Escape') close();
        else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') all[(at + 1) % all.length]?.focus();
        else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') all[(at - 1 + all.length) % all.length]?.focus();
        else return;
        e.preventDefault();
        e.stopPropagation();
      }}
      onBlur={(e) => open && e.relatedTarget && !box.current?.contains(e.relatedTarget as Node) && setOpen(false)}
    >
      <button
        ref={button}
        type="button"
        aria-label={`${label}: what to do with it`}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={cx(
          'flex h-7 w-8 [@media(pointer:coarse)]:h-9 [@media(pointer:coarse)]:w-10 items-center justify-center rounded border border-slate-300 bg-white text-slate-600 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300',
          'focus:opacity-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 group-hover:opacity-100',
          open ? 'opacity-100' : 'opacity-0 [@media(pointer:coarse)]:border-transparent [@media(pointer:coarse)]:bg-transparent [@media(pointer:coarse)]:opacity-100',
        )}
      >
        <svg viewBox="0 0 24 24" className="h-4 w-4" fill="currentColor" aria-hidden><circle cx="5" cy="12" r="2" /><circle cx="12" cy="12" r="2" /><circle cx="19" cy="12" r="2" /></svg>
      </button>
      {open && (
        <div
          ref={list}
          className={cx(
            'absolute right-0 w-max rounded-lg border border-slate-200 bg-white p-1 shadow-lg dark:border-neutral-700 dark:bg-neutral-900',
            up ? 'bottom-full mb-1' : 'top-full mt-1',
          )}
        >
          {children(close)}
        </div>
      )}
    </div>
  );
}

function EditBox({ m, people, onDone }: { m: Message; people: Named[]; onDone: (next?: Message) => void }) {
  const [text, setText] = useState(m.text);
  const save = useAction({
    request: () => patch(`/chat/messages/${m.id}`, { text, ...calledIn(text, people) }),
    onDone: (d: Message) => onDone(d),
  });
  return (
    <div className="space-y-1.5 py-1">
      <textarea
        autoFocus
        // At the end of what is there, to go on writing, and not before its first letter.
        onFocus={(e) => e.currentTarget.setSelectionRange(e.currentTarget.value.length, e.currentTarget.value.length)}
        aria-label="Change your message"
        value={text}
        rows={Math.min(8, text.split('\n').length + 1)}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onDone();
          else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            if (text.trim() || m.files.length) save.mutate(undefined);
          }
        }}
        className="w-full resize-none rounded-lg border border-brand-500 bg-white px-3 py-2 text-sm text-slate-900 focus:outline-none focus:ring-1 focus:ring-brand-500 dark:bg-neutral-950 dark:text-neutral-100"
      />
      <div className="flex gap-2">
        <Button size="sm" variant="primary" disabled={(!text.trim() && !m.files.length) || save.isPending} onClick={() => save.mutate(undefined)}>Save</Button>
        <Button size="sm" onClick={() => onDone()}>Leave it as it was</Button>
      </div>
    </div>
  );
}
