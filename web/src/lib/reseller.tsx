import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { VIEWING_RESELLER_KEY } from './api';
import { useAuth } from './auth';

/**
 * Which reseller's business the platform operator is inside.
 *
 * The operator has no customers; their resellers do. So the console reaches
 * an account through the reseller that sells to it -- and once the operator
 * has opened a reseller, everything on screen should be that reseller's:
 * their customers, their quotes, their plans, their numbers, their invoices,
 * their staff, their dashboard. It was not. The reseller's page handed three
 * links a `?reseller=` filter and nothing else knew about it, so the sidebar,
 * the staff home and every other list fell back to the whole platform the
 * moment anybody clicked away from those three. Platform-wide figures on a
 * page that said one reseller's name.
 *
 * So the selection is a thing of its own, like being inside a customer
 * (lib/tenant.tsx): made on the reseller's page, shown in the header, left
 * by choice, and sent on every request (lib/api.ts) so the server narrows
 * the scope itself rather than each screen remembering to. Stored per tab
 * and keyed by who made it, for the same reasons the customer selection is.
 *
 * Only the operator can be inside a reseller. A reseller's own staff already
 * are, by who they are, and the server ignores the header from anyone else.
 */

export type ViewedReseller = { id: number; name: string };

type Stored = ViewedReseller & { who: string };

type ResellerValue = {
  /** The reseller the operator is inside, or null on the platform. */
  current: ViewedReseller | null;
  /** True while the operator is inside one. Always false for anyone else. */
  viewing: boolean;
  enter: (reseller: ViewedReseller) => void;
  leave: () => void;
};

const ResellerContext = createContext<ResellerValue>(null!);

const whoOf = (user: { id: number; is_staff?: boolean } | null | undefined) =>
  user ? `${user.is_staff ? 'staff' : 'user'}:${user.id}` : '';

function readStored(who: string): Stored | null {
  if (!who) return null;
  try {
    const raw = sessionStorage.getItem(VIEWING_RESELLER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Stored;
    if (parsed?.who !== who || !Number.isInteger(parsed.id)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function ResellerProvider({ children }: { children: ReactNode }) {
  // The server lets every role of the platform's own look inside one.
  const { user, isPlatform: isSuper } = useAuth();
  const who = whoOf(user);
  const queryClient = useQueryClient();
  const [current, setCurrent] = useState<ViewedReseller | null>(null);

  // Restore this person's own selection, and only the operator's: a
  // reseller admin who somehow has one stored is inside their own book
  // regardless, and the server would ignore it anyway.
  useEffect(() => {
    if (!who || !isSuper) {
      setCurrent(null);
      return;
    }
    const saved = readStored(who);
    setCurrent(saved ? { id: saved.id, name: saved.name } : null);
  }, [who, isSuper]);

  // Every list on screen changes meaning when the book does, and none of
  // their cache keys know which reseller they were fetched under. Asking
  // again for all of them is simpler than threading the reseller through
  // every key, and it happens once per entry or exit.
  //
  // Anything still on its way is thrown away first. A list asked for a
  // moment before the book changed was asked for under the old one, and
  // asking again does not replace a request that has not come back yet: the
  // cache waits for it and keeps what it brings. Opening a reseller did
  // exactly that -- its page asks for the accounts as it appears, then
  // enters -- and for the next fifteen seconds the Accounts list inside one
  // reseller showed every reseller's accounts, none of which could be saved.
  const refetchAll = () => {
    void queryClient.cancelQueries().then(() => queryClient.invalidateQueries());
  };

  const enter = (reseller: ViewedReseller) => {
    if (!isSuper || !who) return;
    if (current?.id === reseller.id) return;
    const stored: Stored = { who, id: reseller.id, name: reseller.name };
    try {
      sessionStorage.setItem(VIEWING_RESELLER_KEY, JSON.stringify(stored));
    } catch {
      // Storage blocked: the selection lives for this page only.
    }
    setCurrent({ id: reseller.id, name: reseller.name });
    refetchAll();
  };

  const leave = () => {
    if (current === null) return;
    try {
      sessionStorage.removeItem(VIEWING_RESELLER_KEY);
    } catch {
      // Nothing stored to forget.
    }
    setCurrent(null);
    refetchAll();
  };

  const value = useMemo<ResellerValue>(
    () => ({ current, viewing: isSuper && current !== null, enter, leave }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [current, isSuper, who],
  );

  return <ResellerContext.Provider value={value}>{children}</ResellerContext.Provider>;
}

export const useReseller = () => useContext(ResellerContext);
