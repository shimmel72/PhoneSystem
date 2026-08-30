import { useEffect, useRef, useState } from 'react';

/**
 * Light or dark, and the one place that decides.
 *
 * The *first* answer is not given here -- an inline script in index.html puts
 * the class on before the first paint, because doing it in an effect meant a
 * white flash on every load and no dark mode at all on the sign-in screen,
 * which renders before the app shell that used to own this. What this hook
 * does is read that answer back and let somebody change it.
 *
 * Initialised from the class the boot script already set rather than by
 * re-deriving it from storage: two readings of the same thing can disagree
 * (storage cleared mid-session, another tab), and the class is what is
 * actually on screen.
 */
const KEY = 'phonesystem.theme';

export function useTheme() {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'));
  // Whether this render is the first. Without it the effect below writes on
  // mount, so merely opening the portal records a choice nobody made -- and
  // from then on the "follow the operating system" path below can never run
  // again, because a stored value exists.
  const mounted = useRef(false);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    if (!mounted.current) {
      mounted.current = true;
      return;
    }
    try {
      localStorage.setItem(KEY, dark ? 'dark' : 'light');
    } catch {
      // A private window, or a browser set to block site data. The choice
      // holds for this session and is forgotten on the next -- which is worth
      // more than throwing on the way to setting it.
    }
  }, [dark]);

  // Somebody who has never chosen follows their operating system, including
  // when it changes under them at sunset. A stored choice wins and is left
  // alone -- that is what choosing it meant.
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => {
      try {
        if (localStorage.getItem(KEY)) return;
      } catch {
        return;
      }
      setDark(e.matches);
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  return [dark, setDark] as const;
}
