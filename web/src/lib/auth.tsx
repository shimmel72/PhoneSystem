import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  ApiError, api, forgetSession, isTransient, keepSession, leavePage, onSessionOver, sessionChangedElsewhere, sessionOver, startAfresh,
  setToken, getToken, getDeviceToken, setDeviceToken, forgetTenantSelection,
} from './api';
import { setViewerZone } from './format';
import { may, setAccess, type PlatformAccess } from './may';

export type Role =
  | 'super_admin'
  // The platform's own people who may do part of it: see lib/may.ts.
  | 'platform_support'
  | 'platform_billing'
  | 'platform_readonly'
  | 'reseller_admin'
  | 'reseller_tech'
  | 'customer_admin'
  | 'customer_user';

/**
 * A challenge this account can answer.
 *
 * 'totp' is an authenticator app; 'sms' is a code texted to a verified mobile.
 * They are not equivalent — see server/src/lib/mfa-sms.js — and the sign-in
 * screen offers the app first for that reason.
 */
export type MfaMethod = 'totp' | 'sms';

export type User = {
  id: number;
  email: string;
  name: string;
  role: Role;
  reseller_id: number | null;
  tenant_id: number | null;
  can_price?: number;
  /** The platform, not this person's reseller, bills their customers (Co-Op). */
  platform_bills?: boolean;
  /** A platform or reseller login: their own console, never a customer directory. */
  is_staff?: boolean;
  /** Support, Billing and Read-only only: what the server will let them do. */
  platform?: PlatformAccess;
  reseller?: {
    id: number;
    name: string;
    brand_name: string;
    brand_color: string;
    logo_updated_at?: string | null;
    code: string;
  } | null;
  /** Whose name the portal shows this person: their reseller's only where the reseller is their provider. */
  brand?: { platform: boolean; name: string; color: string; logo_url: string | null };
  tenant?: { id: number; name: string; slug: string; status: string; timezone?: string } | null;
  /** The zone this person reads times in: their own, or their account's. */
  timezone?: string;
  /** Their own setting. Empty means they follow the account. */
  timezone_own?: string;
  /** An ordinary person's first time on the web: nothing answers until they choose a password of their own. */
  password_due?: boolean;
};

type AuthValue = {
  user: User | null;
  loading: boolean;
  /**
   * Signs in, and says whether that is the whole of it.
   *
   * 'required' means this account has a second factor and it has not been
   * given yet; 'enrol' means it must set one up before it can go anywhere. In
   * both cases a token is stored and it reaches the two-factor routes and
   * nothing else -- the server refuses everything until the second step, so a
   * client that ignored this would simply find every screen answering 401.
   *
   * `methods` is which challenges this account can actually answer, so the
   * screen offers "text me a code" only where a number is enrolled and the
   * platform can send one. Not a secret: whoever is reading it has already
   * presented the password for the account it describes.
   */
  login: (
    email: string,
    password: string,
    ssoCode?: string,
  ) => Promise<{ next: 'done' | 'required' | 'enrol'; methods: MfaMethod[]; reason: string }>;
  /** The second step: the code, or a backup code. */
  verifyMfa: (code: string, remember?: boolean) => Promise<{ next: 'done' | 'enrol'; methods: MfaMethod[]; reason: string }>;
  /** Turning it on, from the sign-in page or from a profile. */
  completeMfaEnrolment: (user: User) => void;
  /** Take a session the server issued without a sign-in — see below. */
  adopt: (token: string, user: User) => void;
  /** Signs out, and says whether the page may go at once: it stays for a 911 call in the browser phone. */
  logout: () => boolean;
  /** Replace the signed-in user after they change something about themselves. */
  refreshUser: (user: User | null) => void;
  /** True when the caller may change things, not just look at them. */
  canEdit: boolean;
  /** A full administrator of the platform. */
  isSuper: boolean;
  /**
   * Works for the platform, in any of its roles, so sees every reseller and
   * every account. For what is shown; whether somebody may change it is
   * `isSuper`, or `may()` from lib/may.ts.
   */
  isPlatform: boolean;
  isReseller: boolean;
  isCustomer: boolean;
  /** Somebody who only has a phone, on the web page of their own: see pages/MyPhone.tsx. */
  isPersonal: boolean;
  /** Administrator of a reseller, as opposed to working inside one. */
  isResellerAdmin: boolean;
  /** Quotes, margin, and what a plan costs. */
  canPrice: boolean;
};

const AuthContext = createContext<AuthValue>(null!);

/**
 * Whose session this browser holds, if it is still one.
 *
 * With the password alone behind it, it opens nothing but the second step on
 * the sign-in form, and /auth/me does not say so. Every other page sends such a
 * person back to that form. The page behind a welcome or reset-password link
 * is for somebody who may not be able to sign in at all, so it asks, and opens
 * without that session.
 */
async function stillGood() {
  const r = await api<{ user: User }>('/auth/me', { opening: true });
  if (location.pathname === '/set-password') {
    await api('/softphone', { opening: true }).catch((err) => {
      if (err instanceof ApiError && err.status === 401) throw err;
    });
  }
  return r;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  /**
   * One place that both stores who is signed in and tells the formatters what
   * zone to render in.
   *
   * Every path that changes the user has to do both, and there are four of
   * them -- restoring a session, signing in, signing out, changing the
   * setting. Three of the four doing it is how somebody changes their zone,
   * sees it take effect, and finds the old one back after a refresh.
   */
  const qc = useQueryClient();
  const signedInAs = useRef<string | null>(null);
  const arrive = (next: User | null) => {
    // A different person (or nobody) starts from an empty cache. Data fetched
    // for the last person -- a browser phone's credential among it -- must
    // not be shown to, or used by, whoever signs in next in the same tab.
    const id = next ? `${next.is_staff ? 's' : 'u'}${next.id}` : null;
    if (id !== signedInAs.current) {
      if (signedInAs.current !== null) qc.clear();
      signedInAs.current = id;
    }
    // Before the pages are drawn for them.
    setAccess(next?.platform);
    setUser(next);
    setViewerZone(next?.timezone);
  };

  useEffect(() => {
    if (!getToken()) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    /*
     * Restoring the session, and the one reason to give it up.
     *
     * This was `.catch(() => setToken(null))`: every failure to reach
     * /auth/me, whatever the failure, threw the token away. A portal
     * restarting behind a proxy answers 502 for a few seconds, and a browser
     * open through it read that as "you are not signed in" and sent the
     * person to the login page -- to sign in again, against a server still
     * starting, and to watch the landing page fail. The server had refused
     * nothing.
     *
     * A refused session is a 401, and api() has already let go of the token
     * by the time it reaches here; any other answer from the server is
     * treated the same way. A non-answer -- 5xx, or no connection -- is
     * asked again, backing off, with the page still saying it is starting.
     * The token is kept because nothing has said it is wrong.
     */
    const restore = (attempt: number) => {
      stillGood()
        .then((r) => {
          if (cancelled) return;
          arrive(r.user);
          setLoading(false);
        })
        .catch((err) => {
          if (cancelled) return;
          // Too many requests from this address is not an answer about the
          // session either: an office behind one address can be there for the
          // rest of a minute, and the browser phone goes with the token.
          if (!isTransient(err) && !(err instanceof ApiError && err.status === 429)) {
            setToken(null);
            setLoading(false);
            return;
          }
          timer = setTimeout(() => restore(attempt + 1), Math.min(10_000, 1_000 * 2 ** Math.min(attempt, 4)));
        });
    };
    restore(0);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, []);

  // Signed out in another tab, or signed in again: this one hears of it. Looked
  // at again when somebody comes back to the tab, because a second step given in
  // another one changes nothing that is stored.
  useEffect(() => {
    if (!user) return;
    const changed = () => void sessionChangedElsewhere();
    window.addEventListener('storage', changed);
    window.addEventListener('focus', changed);
    // Signed in again there: what was refused meanwhile is asked for again.
    const back = onSessionOver(() => void (sessionOver() || qc.invalidateQueries()));
    return () => {
      window.removeEventListener('storage', changed);
      window.removeEventListener('focus', changed);
      back();
    };
  }, [user, qc]);

  const value = useMemo<AuthValue>(
    () => ({
      user,
      loading,
      async login(email, password, ssoCode?: string) {
        const res = await api<{
          token: string;
          user: User;
          mfa?: 'required' | 'enrol';
          mfa_methods?: MfaMethod[];
          mfa_reason?: string;
        }>(
          // Single sign-on ends the same way a password does: the one-time
          // code from the identity provider's round trip is traded for the
          // same answer, second factor included.
          ssoCode ? '/sso/exchange' : '/auth/login',
          // The remembered-browser token rides along with the password. The
          // server ignores it unless this account has an authenticator
          // enrolled, and a stale or forgotten one simply produces the code
          // prompt -- there is no error state to handle here.
          ssoCode
            ? { method: 'POST', body: { code: ssoCode } }
            : { method: 'POST', body: { email, password, device_token: getDeviceToken() } },
        );
        setToken(res.token);
        // Signing in starts at your own console, never inside a customer.
        //
        // The stored selection is keyed to the person who made it, so it was
        // never anybody else's to resume -- but it outlived the session that
        // made it, and that is the part that was wrong. Somebody who opens an
        // account, closes the browser and signs in again the next morning is
        // starting a new day, not resuming a sentence: they were dropped
        // straight into whichever customer they had last been looking at,
        // with the platform console they actually came for one click away and
        // no indication they were anywhere else.
        //
        // Sign-out already cleared it. Sign-*in* is the other end of the same
        // idea, and the one that catches a session that simply expired or a
        // browser that was closed without pressing anything.
        //
        // Cleared here rather than in arrive(), which is also how somebody
        // comes back from an MFA prompt or a change to their own profile --
        // clearing there would throw them out of an account mid-session for
        // changing their timezone.
        forgetTenantSelection();
        // Not signed in yet when a second factor is outstanding: the user is
        // held back until it is presented, so nothing renders a console the
        // server will refuse to answer for.
        if (res.mfa) {
          return {
            next: res.mfa,
            methods: res.mfa_methods ?? ['totp'],
            reason: res.mfa_reason ?? '',
          };
        }
        arrive(res.user);
        return { next: 'done', methods: [], reason: '' };
      },
      async verifyMfa(code, remember = false) {
        const res = await api<{ user: User; device_token?: string; mfa?: 'enrol'; mfa_reason?: string }>('/auth/mfa/verify', {
          method: 'POST',
          body: { code, remember },
        });
        // Only ever replaces what is stored -- never cleared here. Somebody
        // who verified a code without ticking the box on a machine they had
        // already remembered has not asked to be forgotten on it.
        if (res.device_token) setDeviceToken(res.device_token);
        // A texted code, on a login that has to have an app and has none:
        // the app is set up next, and nobody is signed in until it is.
        if (res.mfa) return { next: res.mfa, methods: [], reason: res.mfa_reason ?? '' };
        keepSession();
        arrive(res.user);
        return { next: 'done', methods: [], reason: '' };
      },
      completeMfaEnrolment(next: User) {
        keepSession();
        arrive(next);
      },
      /**
       * Take a session the server has just handed us, without a sign-in.
       *
       * For the set-password page, where the person has proved they hold the
       * address the link was sent to and has just chosen a password. Making
       * them type it again on a sign-in form is a step that only ever loses
       * people, and there is nothing left to prove.
       */
      adopt(token: string, next: User) {
        setToken(token);
        arrive(next);
      },
      logout() {
        // And forget which customer was being worked in. The stored selection
        // is keyed to the person who made it and would be ignored for anybody
        // else anyway -- this is so it is not sitting on a shared machine at
        // all, and so signing back in as yourself starts from the console
        // rather than wherever you happened to leave off.
        forgetTenantSelection();
        // The session is over at once. The page, with the browser phone in it,
        // goes when a 911 call on it is.
        forgetSession();
        return leavePage(() => {
          arrive(null);
          startAfresh();
        });
      },
      /** After the person changes their own zone, so screens re-render in it. */
      refreshUser: arrive,
      // Of the platform's limited roles only Support changes a customer's phone
      // system. Billing's own buttons say what they need one by one.
      canEdit: user?.role !== 'customer_user' && may('PATCH /api/extensions/:id'),
      isSuper: user?.role === 'super_admin',
      isPlatform: user?.role === 'super_admin' || Boolean(user?.platform),
      isReseller: user?.role === 'reseller_admin' || user?.role === 'reseller_tech',
      // Administrator of a reseller, as distinct from working inside one.
      // Making logins and granting pricing belong to the first.
      isResellerAdmin: user?.role === 'reseller_admin',
      // Quotes, margin and what a plan costs. A technician has none of it
      // unless their administrator says so.
      canPrice:
        user?.role === 'super_admin' ||
        // Then `may()` settles which of it.
        Boolean(user?.platform) ||
        user?.role === 'reseller_admin' ||
        (user?.role === 'reseller_tech' && !!user?.can_price),
      isPersonal: user?.role === 'customer_user',
      isCustomer: user?.role === 'customer_admin' || user?.role === 'customer_user',
    }),
    [user, loading],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export const useAuth = () => useContext(AuthContext);

export const ROLE_LABEL: Record<Role, string> = {
  super_admin: 'Platform admin',
  platform_support: 'Support',
  platform_billing: 'Billing',
  platform_readonly: 'Read-only',
  reseller_admin: 'Reseller admin',
  reseller_tech: 'Reseller technician',
  customer_admin: 'Account admin',
  customer_user: 'User',
};
