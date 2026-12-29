import { useEffect, useRef, useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';
import type { ChatFile, Upload } from '../../lib/chat';
import { dropFile, pictureUrl, retryFile, saveFile } from '../../lib/chat-files';
import { fileSize } from '../../lib/chat-text';
import { toastMessage } from '../../lib/errors';
import { relative } from '../../lib/format';
import { Button, cx, ErrorNote, Modal, useToast } from '../ui';

/** Said where a file is saved. It is so, and nothing on the page may suggest otherwise. */
export const NOT_CHECKED = 'Files are not checked for viruses. Open one only if you know who sent it and why.';

const useSave = () => {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const save = async (f: ChatFile) => {
    setBusy(true);
    await saveFile(f).catch((err) => toast(toastMessage(err), 'warning'));
    setBusy(false);
  };
  return { busy, save };
};

/** What a message carries. */
export function Files({ files }: { files: ChatFile[] }) {
  if (!files.length) return null;
  const pictures = files.filter((f) => f.picture);
  return (
    <div className="mt-1 max-w-full space-y-1.5 pr-10">
      {pictures.length > 0 && <div className="flex flex-wrap gap-1.5">{pictures.map((f) => <Picture key={f.id} f={f} />)}</div>}
      {files.filter((f) => !f.picture).map((f) => <FileRow key={f.id} f={f} />)}
    </div>
  );
}

const Paper = () => (
  <svg viewBox="0 0 24 24" className="h-5 w-5 shrink-0 text-slate-500 dark:text-neutral-400" fill="none" stroke="currentColor" strokeWidth={1.75} aria-hidden><path d="M6 2h8l5 5v15H6zM14 2v5h5" /></svg>
);

function FileRow({ f }: { f: ChatFile }) {
  const { busy, save } = useSave();
  return (
    <button
      type="button"
      disabled={busy}
      onClick={() => void save(f)}
      aria-label={`Save ${f.name}, ${fileSize(f.bytes)}`}
      title={NOT_CHECKED}
      className="flex max-w-full items-center gap-2 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-left hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 disabled:opacity-60 dark:border-neutral-700 dark:bg-neutral-900 dark:hover:bg-neutral-800 [@media(pointer:coarse)]:min-h-11"
    >
      <Paper />
      <span className="min-w-0 truncate text-sm text-slate-800 dark:text-neutral-200">{f.name}</span>
      <span className="shrink-0 text-xs text-slate-500 dark:text-neutral-400">{busy ? 'Fetching…' : fileSize(f.bytes)}</span>
    </button>
  );
}

const MOST = { width: 320, height: 240 };

/** Fetched when it is nearly on the screen, and with its place kept from the start, so that nothing moves when it comes. */
function Picture({ f }: { f: ChatFile }) {
  const frame = useRef<HTMLButtonElement>(null);
  const [near, setNear] = useState(false);
  const [url, setUrl] = useState('');
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const { busy, save } = useSave();
  const scale = Math.min(1, MOST.width / f.width, MOST.height / f.height);
  useEffect(() => {
    if (near || !frame.current) return;
    if (typeof IntersectionObserver === 'undefined') return setNear(true);
    const watch = new IntersectionObserver((seen) => seen.some((e) => e.isIntersecting) && setNear(true), { rootMargin: '300px' });
    watch.observe(frame.current);
    return () => watch.disconnect();
  }, [near]);
  useEffect(() => {
    if (!near || failed) return;
    const stop = new AbortController();
    let mine = '';
    pictureUrl(f, stop.signal).then(
      (u) => {
        mine = u;
        if (stop.signal.aborted) URL.revokeObjectURL(u);
        else setUrl(u);
      },
      () => !stop.signal.aborted && setFailed(true),
    );
    return () => {
      stop.abort();
      if (mine) URL.revokeObjectURL(mine);
    };
  }, [near, f.id, failed]);
  if (failed) return <FileRow f={f} />;
  return (
    <>
      <button
        ref={frame}
        type="button"
        aria-label={`Picture: ${f.name}. Show it large`}
        onClick={() => url && setOpen(true)}
        // Its shape and not its height, so that on a narrow page it shrinks as it is.
        style={{ width: Math.max(32, Math.round(f.width * scale)), aspectRatio: `${f.width} / ${f.height}`, maxHeight: MOST.height }}
        className="max-w-full min-h-8 overflow-hidden rounded-lg border border-slate-200 bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 dark:border-neutral-700 dark:bg-neutral-800"
      >
        {url && <img src={url} alt="" onError={() => setFailed(true)} className="h-full w-full object-contain" />}
      </button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={f.name}
        size="wider"
        footer={<><Button onClick={() => setOpen(false)}>Close</Button><Button variant="primary" disabled={busy} onClick={() => void save(f)}>Save it</Button></>}
      >
        <img src={url} alt={f.name} className="mx-auto max-h-[70dvh] max-w-full object-contain" />
      </Modal>
    </>
  );
}

/** What is to go with the message that is being written, and how far along it is. */
export function Waiting({ conversation, files }: { conversation: number; files: Upload[] }) {
  if (!files.length) return null;
  return (
    <ul aria-label="Files to send" className="mb-2 max-h-40 space-y-1 overflow-y-auto">
      {files.map((f) => {
        const done = f.bytes ? Math.floor((f.sent / f.bytes) * 100) : 0;
        const wrong = f.state === 'failed' || f.state === 'refused';
        return (
          <li key={f.key} className={cx('rounded-lg border px-2 py-1 text-xs', wrong ? 'border-red-300 dark:border-red-900' : 'border-slate-200 dark:border-neutral-700')}>
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-slate-800 dark:text-neutral-200">{f.file?.name ?? f.name}</span>
              <span className="shrink-0 text-slate-500 tabular-nums dark:text-neutral-400">{f.state === 'sending' ? `${done}%` : fileSize(f.bytes)}</span>
              {f.state === 'failed' && <Button size="sm" onClick={() => retryFile(conversation, f.key)}>Try again</Button>}
              <Button size="sm" variant="ghost" aria-label={`Leave out ${f.name}`} onClick={() => dropFile(conversation, f)}>✕</Button>
            </div>
            {f.state === 'sending' && (
              <div role="progressbar" aria-label={`Uploading ${f.name}`} aria-valuenow={done} aria-valuemin={0} aria-valuemax={100} className="mt-1 h-1 overflow-hidden rounded bg-slate-200 dark:bg-neutral-700">
                <div className="h-full bg-brand-600 transition-[width] dark:bg-brand-400" style={{ width: `${done}%` }} />
              </div>
            )}
            {wrong && <p role="alert" className="text-red-700 dark:text-red-400">{f.why}</p>}
          </li>
        );
      })}
    </ul>
  );
}

type Listed = ChatFile & { message_id: number; author: string; sent_at: string };

/** Every file in a conversation, for whoever is looking for one. */
export function FilesIn({ conversation }: { conversation: number }) {
  const [open, setOpen] = useState(false);
  const { data, error, isPending, hasNextPage, fetchNextPage, isFetchingNextPage } = useInfiniteQuery({
    queryKey: ['chat', 'files', conversation],
    queryFn: ({ pageParam }) => api<{ files: Listed[]; more: boolean }>(`/chat/conversations/${conversation}/files${pageParam ? `?before=${pageParam}` : ''}`),
    initialPageParam: 0,
    getNextPageParam: (last) => (last.more ? last.files[last.files.length - 1].id : undefined),
    enabled: open,
    gcTime: 0,
  });
  const files = data?.pages.flatMap((p) => p.files) ?? [];
  if (!open) return <Button size="sm" onClick={() => setOpen(true)}>Files in this conversation</Button>;
  return (
    <div>
      <p className="mb-1.5 text-xs font-medium text-slate-700 dark:text-neutral-300">Files</p>
      <ErrorNote error={error} />
      {!isPending && !files.length && <p className="text-sm text-slate-500 dark:text-neutral-400">None have been sent here.</p>}
      {files.length > 0 && (
        <ul className="max-h-60 space-y-1.5 overflow-y-auto">
          {files.map((f) => (
            <li key={f.id}>
              <FileRow f={f} />
              <p className="px-1 text-xs text-slate-500 dark:text-neutral-400">{f.author}, {relative(f.sent_at)}</p>
            </li>
          ))}
        </ul>
      )}
      {hasNextPage && <Button size="sm" className="mt-2" disabled={isFetchingNextPage} onClick={() => void fetchNextPage()}>Show earlier ones</Button>}
      {files.length > 0 && <p className="mt-2 text-xs text-slate-500 dark:text-neutral-400">{NOT_CHECKED}</p>}
    </div>
  );
}
