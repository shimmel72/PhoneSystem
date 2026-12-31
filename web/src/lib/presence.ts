import { useQuery } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { api, ApiError, onSessionOver, sessionOver } from './api';
import { useAuth } from './auth';
import { isLive } from './live';

/**
 * Who is available, as the page has it (server/src/services/presence.js works
 * it out). The whole account comes once, and then whoever changed; a browser
 * with no live connection asks again once a minute.
 */

export type PersonPresence = {
  user_id: number;
  /** `meeting`: their own calendar says they are busy now (server/src/services/calendars.js). */
  state: 'available' | 'away' | 'on_call' | 'meeting' | 'dnd' | 'phone' | 'offline';
  /** The state in words, as every page says it. */
  says: string;
  text: string;
  until: string | null;
  last_active: string | null;
};
export type Chosen = { manual: '' | 'away' | 'dnd'; text: string; until: string | null };
export type Presence = {
  enabled: boolean;
  user_id: number;
  me: (Chosen & { lines: { id: number; number: string; dnd: boolean }[] }) | null;
  calls_known: boolean;
  people: PersonPresence[];
};

export const PRESENCE = ['presence'];
export const TEXT_MAX = 80;

/** Only for somebody on an account: nobody else is shown it. */
export function usePresence() {
  const { user } = useAuth();
  const over = useSyncExternalStore(onSessionOver, sessionOver);
  const forMe = Boolean(user && !user.is_staff && user.tenant_id && !user.password_due) && !over;
  const { data } = useQuery({
    queryKey: PRESENCE,
    queryFn: () => api<Presence>('/presence', { background: true }),
    enabled: forMe,
    staleTime: 60_000,
    // A page that cannot be told is taken for closed when it stops asking.
    refetchIntervalInBackground: true,
    refetchInterval: ({ state }) =>
      !state.data?.enabled || (state.error instanceof ApiError && state.error.status === 401) ? false : isLive() ? 5 * 60_000 : 60_000,
  });
  return forMe && data?.enabled ? data : undefined;
}

/** One person, where the account shows it. */
export function usePersonPresence(id: number | null | undefined) {
  return usePresence()?.people.find((p) => p.user_id === id);
}
