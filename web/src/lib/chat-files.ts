import { api, ApiError, fetchFile, sendBytes } from './api';
import { hold, onHeldOver, type ChatFile, type Upload } from './chat';
import { toastMessage } from './errors';

/**
 * Files on their way into a conversation, and out of one.
 *
 * A file is sent in parts, one after the other, before the message it goes
 * with is: so that what is written can be read again meanwhile, and a line
 * that drops loses one part and not the whole. What is on its way belongs to
 * the draft in lib/chat.ts and goes on while another conversation is open.
 */

const TRIES = 3;
const chosen = new Map<string, { file: File; stop: AbortController }>();
/** One at a time: two would be no sooner there, and the browser phone shares the line. */
let turn: Promise<void> = Promise.resolve();

// Whoever signed in is gone, and what they were sending with them.
onHeldOver(() => {
  for (const { stop } of chosen.values()) stop.abort();
  chosen.clear();
});

const change = (conversation: number, key: string, with_: Partial<Upload>) =>
  hold(conversation, (h) => ({ files: h.files.map((f) => (f.key === key ? { ...f, ...with_ } : f)) }));

export function addFiles(conversation: number, files: File[], most: { files: number; file_bytes: number }): string {
  let why = '';
  hold(conversation, (h) => {
    const room = most.files - h.files.length;
    if (files.length > room) why = `A message can carry ${most.files} files. The rest were left out.`;
    const next = files.slice(0, Math.max(0, room)).map((file): Upload => {
      const key = Math.random().toString(36).slice(2);
      const no = !file.size ? 'It is empty, or a folder.' : file.size > most.file_bytes ? `It is too large: ${Math.round(most.file_bytes / 1024 / 1024)} MB at most.` : '';
      if (!no) chosen.set(key, { file, stop: new AbortController() });
      return { key, name: file.name, bytes: file.size, sent: 0, state: no ? 'refused' : 'sending', why: no, file: null };
    });
    queueMicrotask(() => next.forEach((f) => f.state === 'sending' && start(conversation, f.key)));
    return { files: [...h.files, ...next] };
  });
  return why;
}

export function retryFile(conversation: number, key: string) {
  change(conversation, key, { state: 'sending', why: '', sent: 0 });
  start(conversation, key);
}

export function dropFile(conversation: number, f: Upload) {
  chosen.get(f.key)?.stop.abort();
  chosen.delete(f.key);
  hold(conversation, (h) => ({ files: h.files.filter((x) => x.key !== f.key) }));
  if (f.file) forget(f.file.id);
}

/** Uploaded and not to be sent after all. If this does not arrive, the server does it in a day. */
export const forget = (id: number) => void api(`/chat/files/${id}`, { method: 'DELETE', background: true }).catch(() => undefined);

function start(conversation: number, key: string) {
  turn = turn.then(() => upload(conversation, key)).catch(() => undefined);
}

async function upload(conversation: number, key: string) {
  const it = chosen.get(key);
  if (!it) return;
  const { file, stop } = it;
  let id = 0;
  try {
    const begun = await api<{ id: number; parts: number; part_bytes: number }>(`/chat/conversations/${conversation}/files`, { method: 'POST', body: { name: file.name, bytes: file.size } });
    id = begun.id;
    for (let n = 0; n < begun.parts; n += 1) {
      const from = n * begun.part_bytes;
      const part = file.slice(from, from + begun.part_bytes);
      await again(() => sendBytes(`/chat/files/${id}/parts/${n}`, part, stop.signal), stop.signal);
      change(conversation, key, { sent: Math.min(file.size, from + begun.part_bytes) });
    }
    const done = await again(() => api<ChatFile>(`/chat/files/${id}/done`, { method: 'POST' }), stop.signal);
    if (stop.signal.aborted) throw new DOMException('', 'AbortError');
    chosen.delete(key);
    change(conversation, key, { state: 'ready', file: done });
  } catch (err) {
    if (id) forget(id);
    if (stop.signal.aborted) return;
    const refused = err instanceof ApiError && err.status > 0 && err.status < 500 && err.status !== 429;
    // Changed or moved on this computer since it was chosen, a browser cannot read it.
    const why = err instanceof ApiError ? toastMessage(err) : 'It could not be sent. Is the connection there?';
    if (refused) chosen.delete(key);
    change(conversation, key, { state: refused ? 'refused' : 'failed', why });
  }
}

/** A part that got lost is sent again; one that was refused is not. */
async function again<T>(what: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let n = 1; ; n += 1) {
    try {
      return await what();
    } catch (err) {
      const lost = !(err instanceof ApiError) || err.status === 0 || err.status >= 500 || err.status === 429;
      if (!lost || n >= TRIES || signal.aborted) throw err;
      await new Promise((r) => setTimeout(r, n * 1500));
    }
  }
}

/** The address of a picture for this page alone. Whoever asks gives it back with URL.revokeObjectURL. */
export async function pictureUrl(f: ChatFile, signal: AbortSignal): Promise<string> {
  const { blob } = await fetchFile(`/chat/files/${f.id}`, { signal, background: true });
  return URL.createObjectURL(blob);
}

export async function saveFile(f: ChatFile) {
  const { blob } = await fetchFile(`/chat/files/${f.id}`);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = f.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
