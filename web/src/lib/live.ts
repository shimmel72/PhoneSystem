import { useEffect, useRef } from 'react';
import { accountOf, askAboutSession, onSessionOver, pageToken, sessionOver } from './api';

/**
 * The live connection: the server says something happened, instead of the page
 * asking every few seconds (server/src/lib/live-stream.js).
 *
 * Never the only way to find something out. Whatever listens here goes on
 * asking as well, less often while `isLive()`. A proxy that holds answers back,
 * a server from before this, or one with no room for another connection: then
 * the page is as fast as it was without this, and nobody is told anything.
 *
 * There is a connection only while something on the page listens, and one for
 * all the tabs of a browser: a browser allows six to a server that speaks the
 * older protocol, and six tabs that each held one would leave none for the
 * pages themselves. The tabs settle between them which one holds it, and that
 * one passes on what it hears. Where a browser offers no way to settle it (a
 * portal opened without https), a tab has one only while it is being looked at.
 */

type Told = { event: string; data: any };
type Say = Told | { up: boolean } | { who: true };

/** A connection that says nothing for this long is dead: the server speaks every 20 seconds. */
const SILENT_MS = 50_000;
/** The server's first word comes at once. Without it, something on the way is keeping the answer. */
const FIRST_WORD_MS = 10_000;
/** After an answer that will be the same for a while. */
const NOT_NOW_MS = 10 * 60_000;
/** Kept open after the last listener has gone, for the next one. */
const LINGER_MS = 30_000;
const AGAIN_MS = [1000, 2000, 5000, 10_000, 30_000];

/** For whoever listens for `live`: it is there, or there again, and what was said meanwhile has to be asked for. */
const CONNECTED: Told = { event: 'live', data: {} };

const listeners = new Map<string, Set<(data: any) => void>>();
let up = false;
let running = false;
let failures = 0;
let notBefore = 0;
let linger: ReturnType<typeof setTimeout> | undefined;
/** Stops whatever is going on: the connection, the wait for one, the pause before the next. */
let stop = new AbortController();

/** Whether what is listened for arrives by itself just now. */
export const isLive = () => up;

const seen = () => typeof document === 'undefined' || document.visibilityState === 'visible';
const locks = () => (typeof navigator !== 'undefined' && navigator.locks && typeof BroadcastChannel !== 'undefined' ? navigator.locks : null);
const wanted = () => Boolean(listeners.size || linger) && !sessionOver() && Boolean(pageToken()) && (Boolean(locks()) || seen());
/** That long or somewhat longer: when the portal has just started again, not every page in the same moment. */
const some = (ms: number) => ms * (1 + Math.random());

function hear({ event, data }: Told) {
  for (const listener of [...(listeners.get(event) ?? [])]) {
    try {
      listener(data);
    } catch (err) {
      console.error(err);
    }
  }
}

/** Calls `listener` whenever the server says `event`. Returns what stops it. */
export function listen(event: string, listener: (data: any) => void) {
  const theirs = listeners.get(event) ?? new Set();
  listeners.set(event, theirs.add(listener));
  clearTimeout(linger);
  linger = undefined;
  void run();
  return () => {
    theirs.delete(listener);
    if (theirs.size || listeners.get(event) !== theirs) return;
    listeners.delete(event);
    if (listeners.size) return;
    clearTimeout(linger);
    linger = setTimeout(() => {
      linger = undefined;
      stop.abort();
    }, LINGER_MS);
  };
}

/** The same, while a component is on the page and `on`. */
export function useLive(event: string, listener: (data: any) => void, on = true) {
  const latest = useRef(listener);
  latest.current = listener;
  useEffect(() => (on ? listen(event, (data) => latest.current(data)) : undefined), [event, on]);
}

const pause = (ms: number, { signal }: AbortController) =>
  new Promise<void>((done) => {
    if (signal.aborted) return void done();
    const over = () => (clearTimeout(t), signal.removeEventListener('abort', over), done());
    const t = setTimeout(over, ms);
    signal.addEventListener('abort', over);
  });

async function run() {
  if (running) return;
  running = true;
  while (wanted()) {
    stop = new AbortController();
    const mine = stop;
    const token = pageToken()!;
    if (notBefore > Date.now()) await pause(notBefore - Date.now(), mine);
    else await inTurn(token, mine).catch(() => undefined);
    // Never round and round in one breath, whatever went wrong.
    await pause(20, new AbortController());
  }
  running = false;
}

/** Holds the connection for this browser, or listens to the tab that does until it is this one's turn. */
async function inTurn(token: string, mine: AbortController) {
  const manager = locks();
  if (!manager) return connect(token, mine, () => undefined);
  // For one person: another who signs in in this browser has their own.
  const name = `phonesystem.live.${accountOf(token)}`;
  const tabs = new BroadcastChannel(name);
  let holding = false;
  tabs.onmessage = ({ data: said }: MessageEvent<Say>) => {
    if ('who' in said) {
      if (holding && up) tabs.postMessage({ up });
    } else if ('up' in said) {
      if (holding) return;
      const was = up;
      up = said.up;
      if (up && !was) hear(CONNECTED);
    } else hear(said);
  };
  tabs.postMessage({ who: true });
  try {
    await manager.request(name, { signal: mine.signal }, async () => {
      holding = true;
      up = false;
      await connect(token, mine, (said) => tabs.postMessage(said));
      // The others wait as well while the portal is starting again. Of anything
      // longer they find out for themselves: it may be only this tab's.
      const wait = notBefore - Date.now();
      if (wait < NOT_NOW_MS / 4) await pause(wait, mine);
    });
  } finally {
    up = false;
    tabs.close();
  }
}

/** One connection, from beginning to end, and when to try the next. */
async function connect(token: string, mine: AbortController, tell: (said: Say) => void) {
  const began = Date.now();
  let again = 0;
  let silent = false;
  const cut = () => {
    silent = true;
    mine.abort();
  };
  let quiet = setTimeout(cut, FIRST_WORD_MS);
  // How much came through: nothing, the first word, or more than that.
  let heard = 0;
  try {
    const res = await fetch('/api/live/stream', {
      headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream', 'x-background': '1' },
      cache: 'no-store',
      signal: mine.signal,
    });
    if (!res.ok || !res.headers.get('content-type')?.startsWith('text/event-stream') || !res.body) {
      const { session } = await res.json().catch(() => ({ session: '' }));
      if (res.status === 401 || session) void askAboutSession({ background: true });
      const later = Number(res.headers.get('retry-after')) * 1000;
      if (later > 0) again = Math.min(later, NOT_NOW_MS);
      else if (res.status < 500) again = NOT_NOW_MS;
      return;
    }
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let text = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      if (heard) {
        heard = 2;
        clearTimeout(quiet);
        quiet = setTimeout(cut, SILENT_MS);
      }
      text += value;
      for (let at = text.indexOf('\n\n'); at >= 0; at = text.indexOf('\n\n')) {
        const said = read(text.slice(0, at));
        text = text.slice(at + 2);
        if (!said) continue;
        if (said.event === 'hello') {
          heard = 1;
          clearTimeout(quiet);
          quiet = setTimeout(cut, SILENT_MS);
          up = true;
          tell({ up });
          hear(CONNECTED);
        } else if (said.event === 'end') {
          if (said.data.why === 'restart') again = 3000;
          else if (said.data.why === 'too_many') again = NOT_NOW_MS;
          // The page finds out why at once, and not at the next click.
          else void askAboutSession({ background: true });
        } else {
          hear(said);
          tell(said);
        }
      }
    }
  } catch {
    // No connection, or it was hung up here. The next try is as good as this one,
    // unless answers do not come through at all.
    if (silent && heard < 2) again = NOT_NOW_MS;
  } finally {
    clearTimeout(quiet);
    up = false;
    tell({ up });
    if (mine.signal.aborted && !silent) notBefore = 0; // nobody was listening any more
    else {
      failures = Date.now() - began > 60_000 ? 1 : failures + 1;
      notBefore = Date.now() + some(again || AGAIN_MS[Math.min(failures, AGAIN_MS.length) - 1]);
    }
  }
}

/** One message as it is sent: `event: name`, `data: {…}`. A line that begins with a colon is only a sign of life. */
function read(block: string): Told | null {
  let event = '';
  let data = '';
  for (const line of block.split('\n')) {
    if (line.startsWith('event: ')) event = line.slice(7);
    else if (line.startsWith('data: ')) data += line.slice(6);
  }
  if (!event) return null;
  try {
    return { event, data: JSON.parse(data || '{}') };
  } catch {
    return null;
  }
}

// Signed out, or in again: not one connection longer in the old one's name.
onSessionOver(() => {
  stop.abort();
  if (!sessionOver()) notBefore = 0;
  void run();
});
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (locks()) return;
    if (!seen()) stop.abort();
    else void run();
  });
}
