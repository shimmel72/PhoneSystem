import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, setToken, getToken } from './api';

export type Role = 'super_admin' | 'reseller_admin' | 'customer_admin' | 'customer_user';

export type User = {
  id: number;
  email: string;
  name: string;
  role: Role;
  reseller_id: number | null;
  tenant_id: number | null;
  reseller?: { id: number; name: string; brand_name: string; brand_color: string } | null;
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
      isReseller: user?.role === 'reseller_admin',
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
  customer_admin: 'Account admin',
  customer_user: 'User',
};
