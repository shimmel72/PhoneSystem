import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from './api';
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
  enter: (id: number) => void;
  leave: () => void;
};

const TenantContext = createContext<TenantValue>(null!);
const STORE_KEY = 'phonesystem.tenant';
const ENTERED_KEY = 'phonesystem.entered';

/**
 * Admins work "inside" one customer at a time. This holds that selection so
 * every tenant-scoped page sends the same ?tenantId=, and remembers it
 * across reloads.
 */
export function TenantProvider({ children }: { children: ReactNode }) {
  const { user, isCustomer } = useAuth();
  const [tenantId, setTenantIdState] = useState<number | null>(() => {
    const saved = localStorage.getItem(STORE_KEY);
    return saved ? Number(saved) : null;
  });

  const { data: tenants = [], isLoading } = useQuery({
    queryKey: ['tenants'],
    queryFn: () => api<TenantSummary[]>('/tenants'),
    enabled: !!user,
  });

  useEffect(() => {
    if (isCustomer && user?.tenant_id) {
      setTenantIdState(user.tenant_id);
      return;
    }
    // Default admins into their first customer so the PBX pages aren't blank.
    if (!isCustomer && tenants.length && !tenants.some((t) => t.id === tenantId)) {
      setTenantIdState(tenants[0].id);
    }
  }, [isCustomer, user?.tenant_id, tenants, tenantId]);

  const setTenantId = (id: number | null) => {
    setTenantIdState(id);
    if (id) localStorage.setItem(STORE_KEY, String(id));
    else localStorage.removeItem(STORE_KEY);
  };

  // Whether staff are *inside* a customer's phone system rather than looking
  // at their own console. Not the same question as which account is selected:
  // a reseller always has one selected, and being in their own console with a
  // customer highlighted is a different place from being in that customer's
  // PBX. Remembered, so a reload does not throw you out of an account you
  // were working in.
  const [entered, setEntered] = useState(() => localStorage.getItem(ENTERED_KEY) === '1');
  const enter = (id: number) => {
    setTenantId(id);
    setEntered(true);
    localStorage.setItem(ENTERED_KEY, '1');
  };
  const leave = () => {
    setEntered(false);
    localStorage.removeItem(ENTERED_KEY);
  };

  const value = useMemo<TenantValue>(
    () => ({
      tenantId,
      setTenantId,
      tenants,
      current: tenants.find((t) => t.id === tenantId) ?? null,
      switchable: !isCustomer,
      loading: isLoading,
      // A customer is always inside their own phone system; there is nowhere
      // else for them to be.
      entered: isCustomer || entered,
      enter,
      leave,
    }),
    [tenantId, tenants, isCustomer, isLoading, entered],
  );

  return <TenantContext.Provider value={value}>{children}</TenantContext.Provider>;
}

export const useTenant = () => useContext(TenantContext);

/** Query-string fragment for tenant-scoped endpoints. */
export function useTenantParam() {
  const { tenantId, switchable } = useTenant();
  return switchable && tenantId ? { tenantId } : {};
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
  const { tenantId, switchable } = useTenant();
  return {
    params: switchable && tenantId ? { tenantId } : {},
    ready: !switchable || tenantId !== null,
  };
}
