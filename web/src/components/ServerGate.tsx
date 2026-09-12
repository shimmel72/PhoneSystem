import { useEffect, useState, type ReactNode } from 'react';

/**
 * Nothing of the portal is drawn until the server has answered.
 *
 * A browser that was open through a restart -- or that opens a shell the
 * proxy handed it while the service behind it was still coming up -- used to
 * paint the whole interface and then ask the server questions it could not
 * answer yet. The session check got a 502 and was read as "not signed in", so
 * the person was sent to the login page; they signed in against a server still
 * starting, and the landing page fired six requests into it and reported each
 * one as broken. None of that was the server being wrong. It was the page
 * being early.
 *
 * So the first request the page makes is the only one that can tell it
 * whether to make any others: /api/health, which needs no session and no
 * database work. Until that answers, nothing below this is mounted -- not the
 * providers, not the session check, not a page. When it answers, everything
 * proceeds as it always did. If it does not, this asks again, backing off to
 * ten seconds and never giving up, because the thing it is waiting for is a
 * service that is restarting and will be back.
 *
 * A fast server shows none of this. The panel appears only after the server
 * has had 400ms to answer, so on an ordinary load there is no flash of
 * "connecting" before the page.
 */
export function ServerGate({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [last, setLast] = useState<string | null>(null);
  const [nextIn, setNextIn] = useState(0);
  const [slow, setSlow] = useState(false);
  // Bumped by "Try now" to start the attempts over from a one-second wait.
  const [kick, setKick] = useState(0);

  useEffect(() => {
    if (ready) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const patience = setTimeout(() => !cancelled && setSlow(true), 400);

    const wait = (n: number) => Math.min(10_000, 1000 * 2 ** Math.min(n, 4));

    const schedule = (n: number, why: string) => {
      if (cancelled) return;
      setAttempt(n + 1);
      setLast(why);
      setNextIn(wait(n));
      timer = setTimeout(() => ask(n + 1), wait(n));
    };

    const ask = async (n: number) => {
      try {
        // cache: 'no-store' so a proxy cannot answer this from a copy it kept
        // of a server that has since gone away.
        const res = await fetch('/api/health', { cache: 'no-store', headers: { accept: 'application/json' } });
        if (cancelled) return;
        if (res.ok) {
          setReady(true);
          return;
        }
        // 502 and 503 are what a proxy says for a service that is not up yet;
        // anything else 5xx is the service itself failing to answer. Both are
        // "not yet", said with the number so somebody watching knows which.
        schedule(n, `The server answered ${res.status}`);
      } catch {
        schedule(n, 'The server did not answer');
      }
    };

    ask(0);
    return () => {
      cancelled = true;
      clearTimeout(patience);
      if (timer) clearTimeout(timer);
    };
  }, [ready, kick]);

  if (ready) return <>{children}</>;
  // The first few hundred milliseconds are silence: a spinner that appears and
  // vanishes on every load is noise, and most loads never get this far.
  if (!slow) return null;

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-50 px-6 text-slate-700 dark:bg-neutral-950 dark:text-neutral-300">
      <div className="w-full max-w-sm text-center">
        <div className="mx-auto mb-4 h-6 w-6 animate-spin rounded-full border-2 border-slate-300 border-t-brand-600" />
        <p className="text-sm font-medium">Connecting to the phone system</p>
        {attempt > 0 && (
          <p className="mt-2 text-xs text-slate-500 dark:text-neutral-400">
            {last}. Trying again in {Math.round(nextIn / 1000)}s
            {attempt > 1 ? ` · attempt ${attempt}` : ''}.
          </p>
        )}
        {attempt >= 3 && (
          <p className="mt-3 text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
            This usually means the service is restarting and will be back on its own. If it stays
            like this, the proxy in front of the portal cannot reach it.
          </p>
        )}
        {attempt > 0 && (
          <button
            type="button"
            onClick={() => {
              setAttempt(0);
              setLast(null);
              setKick((k) => k + 1);
            }}
            className="mt-4 rounded-md border border-slate-300 px-3 py-1.5 text-xs text-slate-700 hover:bg-white dark:border-neutral-700 dark:text-neutral-200 dark:hover:bg-neutral-900"
          >
            Try now
          </button>
        )}
      </div>
    </div>
  );
}
