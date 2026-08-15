import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';

/**
 * Tenancy scoping. Every request gets a req.scope describing what the caller
 * may see. Routes ask the scope for a SQL filter or call assertTenant() --
 * they never re-implement the "which rows are mine" rule.
 *
 *   super_admin     -> everything
 *   reseller_admin  -> tenants whose reseller_id is theirs
 *   customer_*      -> exactly their own tenant
 */
export function attachScope(req, _res, next) {
  const { role, reseller_id, tenant_id } = req.user;

  const scope = {
    role,
    resellerId: reseller_id ?? null,
    tenantId: tenant_id ?? null,
    isSuper: role === 'super_admin',
    // Technical staff sit inside the same book as the administrator they work
    // for -- same customers, same numbers, same devices. What they do not get
    // is the commercial side, and that is a capability rather than a scope.
    isReseller: role === 'reseller_admin' || role === 'reseller_tech',
    isCustomer: role === 'customer_admin' || role === 'customer_user',

    /**
     * SQL predicate limiting a query to visible tenants.
     * `column` is the expression holding the tenant id, e.g. 'c.tenant_id'.
     */
    tenantFilter(column = 'tenant_id') {
      if (scope.isSuper) return { sql: '1=1', params: [] };
      if (scope.isReseller) {
        return {
          sql: `${column} IN (SELECT id FROM tenants WHERE reseller_id = ?)`,
          params: [scope.resellerId],
        };
      }
      return { sql: `${column} = ?`, params: [scope.tenantId] };
    },

    /** Same idea for reseller-owned rows. */
    resellerFilter(column = 'reseller_id') {
      if (scope.isSuper) return { sql: '1=1', params: [] };
      if (scope.isReseller) return { sql: `${column} = ?`, params: [scope.resellerId] };
      return {
        sql: `${column} = (SELECT reseller_id FROM tenants WHERE id = ?)`,
        params: [scope.tenantId],
      };
    },

    /** Every tenant id the caller can touch. */
    tenantIds() {
      if (scope.isSuper) return db.prepare('SELECT id FROM tenants').all().map((r) => r.id);
      if (scope.isReseller) {
        return db
          .prepare('SELECT id FROM tenants WHERE reseller_id = ?')
          .all(scope.resellerId)
          .map((r) => r.id);
      }
      return scope.tenantId ? [scope.tenantId] : [];
    },

    /** Throws unless the caller may act on this tenant. Returns the tenant. */
    assertTenant(id) {
      const tenantId = Number(id);
      if (!Number.isInteger(tenantId)) throw new HttpError(400, 'A valid tenant id is required');
      const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
      // Same response whether the tenant is missing or simply not yours --
      // otherwise the API leaks which tenant ids exist.
      const denied = new HttpError(404, 'Tenant not found');
      if (!tenant) throw denied;
      if (scope.isSuper) return tenant;
      if (scope.isReseller && tenant.reseller_id === scope.resellerId) return tenant;
      if (scope.isCustomer && tenant.id === scope.tenantId) return tenant;
      throw denied;
    },

    assertReseller(id) {
      const resellerId = Number(id);
      const reseller = db.prepare('SELECT * FROM resellers WHERE id = ?').get(resellerId);
      const denied = new HttpError(404, 'Reseller not found');
      if (!reseller) throw denied;
      if (scope.isSuper) return reseller;
      if (scope.isReseller && reseller.id === scope.resellerId) return reseller;
      throw denied;
    },

    /**
     * Resolves the tenant a request operates on. Customers are pinned to
     * their own tenant regardless of what they send; admins pick one via
     * ?tenantId= (or a route param).
     */
    resolveTenant(req) {
      if (scope.isCustomer) return scope.assertTenant(scope.tenantId);
      const raw = req.params.tenantId ?? req.query.tenantId ?? req.body?.tenant_id;
      if (raw === undefined || raw === null || raw === '') {
        throw new HttpError(400, 'tenantId is required for this request');
      }
      return scope.assertTenant(raw);
    },
  };

  req.scope = scope;
  next();
}
