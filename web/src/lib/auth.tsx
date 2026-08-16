import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, setToken, getToken } from './api';

export type Role =
  | 'super_admin'
  | 'reseller_admin'
  | 'reseller_tech'
  | 'customer_admin'
  | 'customer_user';

export type User = {
  id: number;
  email: string;
  name: string;
  role: Role;
  reseller_id: number | null;
  tenant_id: number | null;
  can_price?: number;
  /** A platform or reseller login: their own console, never a customer directory. */
  is_staff?: boolean;
  reseller?: {
    id: number;
    name: string;
    brand_name: string;
    brand_color: string;
    code: string;
  } | null;
  tenant?: { id: number; name: string; slug: string; status: string } | null;
};

type AuthValue = {
  user: User | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<void>;
  logout: () => void;
  /** True when the caller may change things, not just look at them. */
  canEdit: boolean;
  isSuper: boolean;
  isReseller: boolean;
  isCustomer: boolean;
  /** Administrator of a reseller, as opposed to working inside one. */
  isResellerAdmin: boolean;
  /** Quotes, margin, and what a plan costs. */
  canPrice: boolean;
};

const AuthContext = createContext<AuthValue>(null!);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!getToken()) {
      setLoading(false);
      return;
    }
    api<{ user: User }>('/auth/me')
      .then((r) => setUser(r.user))
      .catch(() => setToken(null))
      .finally(() => setLoading(false));
  }, []);

  const value = useMemo<AuthValue>(
    () => ({
      user,
      loading,
      async login(email, password) {
        const res = await api<{ token: string; user: User }>('/auth/login', {
          method: 'POST',
          body: { email, password },
        });
        setToken(res.token);
        setUser(res.user);
      },
      logout() {
        setToken(null);
        setUser(null);
      },
      canEdit: user?.role !== 'customer_user',
      isSuper: user?.role === 'super_admin',
      isReseller: user?.role === 'reseller_admin' || user?.role === 'reseller_tech',
      // Administrator of a reseller, as distinct from working inside one.
      // Making logins and granting pricing belong to the first.
      isResellerAdmin: user?.role === 'reseller_admin',
      // Quotes, margin and what a plan costs. A technician has none of it
      // unless their administrator says so.
      canPrice:
        user?.role === 'super_admin' ||
        user?.role === 'reseller_admin' ||
        (user?.role === 'reseller_tech' && !!user?.can_price),
      isCustomer: user?.role === 'customer_admin' || user?.role === 'customer_user',
    }),
    [user, loading],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export const useAuth = () => useContext(AuthContext);

export const ROLE_LABEL: Record<Role, string> = {
  super_admin: 'Platform admin',
  reseller_admin: 'Reseller admin',
  reseller_tech: 'Reseller technician',
  customer_admin: 'Account admin',
  customer_user: 'User',
};
