import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { landingPath } from './landing';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, WORKING_IN_KEY, forgetTenantSelection } from './api';
import { useAuth } from './auth';

export type TenantSummary = {
  id: number;
  name: string;
  slug: string;
  status: string;
  reseller_name?: string;
  plan_name?: string;
  extension_count?: number;
  did_count?: number;
  user_count?: number;
  balance_due_cents?: number;
  reseller_id?: number;
  /** People holding a subscription, and how many the account may have (null: no limit). */
  subscriptions_held?: number;
  max_subscriptions?: number | null;
};

type TenantValue = {
  /** The tenant whose PBX settings the screens act on. */
  tenantId: number | null;
  setTenantId: (id: number | null) => void;
  tenants: TenantSummary[];
  current: TenantSummary | null;
  /** Customers can't switch -- they only ever have their own account. */
  switchable: boolean;
  loading: boolean;
  /** Staff are inside a customer's phone system rather than their own console. */
  entered: boolean;
  /** Enter an account in *this* tab. The landing route uses it; screens use `open`. */
  enter: (id: number) => void;
  /**
   * Open an account's phone system in a tab of its own, landing on `to`.
   * The console tab stays the console.
   */
  open: (id: number, to?: string) => void;
  leave: () => void;
};

export { landingPath };

/** The URL a new tab is given to open an account. */
export const openUrl = (id: number, to = '/') =>
  `/open/${id}${landingPath(to) !== '/' ? `?to=${encodeURIComponent(landingPath(to))}` : ''}`;

/**
 * A link to one of this account's pages that opens in a new tab *in this
 * account*. A plain `href="/porting"` with `rel="noopener"` starts the new
 * tab with no account open -- the account is per tab -- so a staff login
 * landed in its own console, and a page that needs an account (porting)
 * sent them to the dashboard. Through /open/<id> the new tab opens the same
 * account first; a customer login, always in its own, goes straight there.
 */
export function useAccountHref() {
  const { entered, tenantId } = useTenant();
  return (to: string) => (entered && tenantId ? openUrl(tenantId, to) : to);
}

const TenantContext = createContext<TenantValue>(null!);
const STORE_KEY = WORKING_IN_KEY;

/**
 * Which customer's phone system the screens are acting on.
 *
 * Two rules, and both of them were broken in ways that only show up on a
 * machine somebody else has used.
 *
 * ---------------------------------------------------------------------------
 * 1. Nothing is selected until a person selects it
 * ---------------------------------------------------------------------------
 *
 * Staff used to be dropped into `tenants[0]` on sign-in -- "so the PBX pages
 * aren't blank", which is a real problem solved the wrong way round. It means
 * every reseller opens the portal already standing inside one of their
 * customers, chosen alphabetically by the database, with that customer's
 * extensions and recordings on screen and nothing saying why that one. On a
 * platform where the whole point is that accounts are separate, picking one at
 * random on somebody's behalf is the last thing this should do.
 *
 * The blank-page worry does not arise: the PBX section of the nav only appears
 * once somebody has entered an account, and home is the console until then.
 *
 * ---------------------------------------------------------------------------
 * 2. A selection belongs to the person who made it
 * ---------------------------------------------------------------------------
 *
 * The selection and the "I am inside an account" flag were two bare
 * localStorage keys, and localStorage does not end when a session does. So:
 * one reseller signs in, opens a customer, signs out; a *different* reseller
 * signs in on the same browser and is still inside the first one's customer.
 *
 * It is sessionStorage now, which ends the *same* person resuming it days
 * later as well -- see the note on WORKING_IN_KEY in lib/api.ts. Keyed by who
 * regardless, because a shared machine is a shared machine and the key is
 * cheaper than reasoning about which storage outlives what.
 *
 * The API refuses the data -- every scoped endpoint checks -- so no records
 * cross. What crosses is worse in a way, because it is not obviously wrong:
 * the second reseller lands on a customer home page rendering a *reseller*
 * dashboard, whose payload has none of the fields that page reads, so every
 * tile shows a confident zero. Numbers that are not theirs, for an account
 * they cannot see, with no error anywhere.
 *
 * So the stored selection carries who stored it and is ignored by anybody
 * else, and `entered` is *derived* rather than trusted: you are inside an
 * account only when that account is one your own book actually contains.
 *
 * ---------------------------------------------------------------------------
 * 3. A customer's phone system is a tab
 * ---------------------------------------------------------------------------
 *
 * Opening a customer opens a new tab, and that tab is that customer for as
 * long as it exists. Leave closes it. Closing it, or the browser, leaves the
 * customer -- which sessionStorage gives for free, being per tab: the
 * selection lives in the tab that made it and dies with it. The console tab
 * never enters anybody; it opens tabs. Two customers open are two tabs, each
 * saying whose it is in the header, and nothing in one can land on the other.
 *
 * The tab is opened by script rather than by a link with target=_blank,
 * because a browser lets a script close only a window a script opened (or
 * one with a single page of history, which a portal tab stops being on its
 * first click). Same origin, so the opener reference the new tab keeps gives
 * it nothing it did not already have -- and it is the way back: Leave raises
 * the opener before closing, so leaving a customer lands on the console tab
 * that opened it rather than on whatever tab the browser picks.
 */

type Stored = { who: string; tenantId: number | null; entered: boolean };

/** Who a selection belongs to. Staff and customer ids overlap, so both parts matter. */
const whoOf = (user: { id: number; is_staff?: boolean } | null | undefined) =>
  user ? `${user.is_staff ? 'staff' : 'user'}:${user.id}` : '';

function readStored(who: string): Stored | null {
  if (!who) return null;
  try {
    const raw = sessionStorage.getItem(STORE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Stored;
    // Somebody else's, or from before this was keyed at all. Either way it is
    // not this person's to resume.
    if (parsed?.who !== who) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function TenantProvider({ children }: { children: ReactNode }) {
  const { user, isCustomer, isPersonal } = useAuth();
  const who = whoOf(user);
  const navigate = useNavigate();

  const [tenantId, setTenantIdState] = useState<number | null>(null);
  const [enteredFlag, setEnteredFlag] = useState(false);

  const { data: listed, isLoading } = useQuery({
    queryKey: ['tenants', who],
    queryFn: () => api<TenantSummary[]>('/tenants'),
    // The account's record is not part of an ordinary person's page, and the
    // server refuses it. Its name came with who they are.
    enabled: !!user && !isPersonal,
  });
  const tenants = useMemo<TenantSummary[]>(
    () => (isPersonal ? (user?.tenant ? [user.tenant] : []) : (listed ?? [])),
    [isPersonal, user?.tenant, listed],
  );

  // Restore this person's own selection, and only theirs. Runs on a change of
  // who is signed in, which is what makes signing out and back in as somebody
  // else start from nothing rather than from where the last person was.
  useEffect(() => {
    if (!who) {
      setTenantIdState(null);
      setEnteredFlag(false);
      return;
    }
    const saved = readStored(who);
    setTenantIdState(saved?.tenantId ?? null);
    setEnteredFlag(Boolean(saved?.entered));
  }, [who]);

  // A customer has exactly one account and is always in it. This is not a
  // selection -- there is nothing to choose between -- so it is not stored and
  // not forgettable.
  const effectiveId = isCustomer ? (user?.tenant_id ?? null) : tenantId;

  const current = tenants.find((t) => t.id === effectiveId) ?? null;

  const persist = (next: Partial<Stored>) => {
    if (!who) return;
    const merged: Stored = {
      who,
      tenantId: next.tenantId !== undefined ? next.tenantId : tenantId,
      entered: next.entered !== undefined ? next.entered : enteredFlag,
      ...{},
    };
    if (merged.tenantId === null) sessionStorage.removeItem(STORE_KEY);
    else sessionStorage.setItem(STORE_KEY, JSON.stringify(merged));
  };

  const setTenantId = (id: number | null) => {
    setTenantIdState(id);
    if (id === null) setEnteredFlag(false);
    persist({ tenantId: id, ...(id === null ? { entered: false } : {}) });
  };

  const enter = (id: number) => {
    setTenantIdState(id);
    setEnteredFlag(true);
    persist({ tenantId: id, entered: true });
  };

  const open = (id: number, to = '/') => {
    // Not `noopener`: see rule 3 above -- Leave has to be able to close it.
    const tab = window.open(openUrl(id, to), '_blank');
    if (!tab) {
      // A browser that refused the tab (a blocker that does not trust this
      // click). This tab, then, as it always was, rather than nothing.
      enter(id);
      navigate(landingPath(to));
    }
  };

  const leave = () => {
    // The selection goes with it. Leaving an account and having it stay
    // highlighted in the console is the state that made "which customer am I
    // looking at" ambiguous in the first place.
    setTenantIdState(null);
    setEnteredFlag(false);
    persist({ tenantId: null, entered: false });
  };

  const value = useMemo<TenantValue>(
    () => ({
      tenantId: effectiveId,
      setTenantId,
      tenants,
      current,
      switchable: !isCustomer,
      // Still loading counts as loading: a screen that decides where it is
      // before the list of accounts has arrived decides wrongly, and then
      // flips -- which is how a reseller sees one customer's page for a
      // moment on the way to another's.
      loading: isLoading,
      // Derived, never merely restored. Being *inside* an account requires
      // that account to be one this login can actually see, so a stale or
      // foreign id cannot put anybody anywhere.
      entered: isCustomer || (enteredFlag && current !== null),
      enter,
      open,
      leave,
    }),
    [effectiveId, tenants, current, isCustomer, isLoading, enteredFlag, who],
  );

  return <TenantContext.Provider value={value}>{children}</TenantContext.Provider>;
}

export const useTenant = () => useContext(TenantContext);

/**
 * Query-string fragment for tenant-scoped endpoints.
 *
 * Sends the id only when the account is one this login can see. Sending a
 * remembered id that is not in their book asks a scoped endpoint about
 * somebody else's account -- which is correctly refused, and produces a screen
 * full of errors rather than the honest "nothing is selected".
 */
export function useTenantParam() {
  const { tenantId, switchable, current, loading } = useTenant();
  if (!switchable) return {};
  if (loading || !current) return {};
  return tenantId ? { tenantId } : {};
}

/**
 * The same params, plus whether a request may be sent yet.
 *
 * An admin's tenant selection arrives a tick after the page mounts, so a
 * query that fires immediately asks an account-scoped endpoint "which
 * account?" with no answer, and gets a 400. Endpoints that require a tenant
 * should wait for `ready`.
 */
export function useTenantScope() {
  const { tenantId, switchable, current, loading } = useTenant();
  return {
    params: switchable && current ? { tenantId } : {},
    ready: !switchable || (!loading && current !== null),
  };
}


/** Re-exported so callers reach it from the module that owns the idea. */
export { forgetTenantSelection };
