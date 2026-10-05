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
  const isSuper = role === 'super_admin';

  // The platform operator inside one reseller's business.
  //
  // The operator has no customers; their resellers do. So the console reaches
  // an account through the reseller that sells to it, and once the operator
  // has opened a reseller, every list -- customers, quotes, plans, numbers,
  // invoices, staff, the dashboard -- is that reseller's and nothing else's.
  // The portal sends the reseller on each request while they are inside
  // (lib/reseller.tsx), and the scope narrows to it exactly as it would for
  // that reseller's own administrator. What does not narrow is *permission*:
  // isSuper stays true, so the platform's own tools keep working from
  // inside. Only ever honoured for the operator; anybody else sending the
  // header is ignored, because their scope is already decided by who they
  // are.
  const viewing = isSuper ? viewedReseller(req) : null;

  const scope = {
    role,
    resellerId: viewing ?? reseller_id ?? null,
    tenantId: tenant_id ?? null,
    isSuper,
    // Technical staff sit inside the same book as the administrator they work
    // for -- same customers, same numbers, same devices. What they do not get
    // is the commercial side, and that is a capability rather than a scope.
    isReseller: role === 'reseller_admin' || role === 'reseller_tech',
    isCustomer: role === 'customer_admin' || role === 'customer_user',
    /** The operator, inside one reseller's book. */
    viewingReseller: viewing !== null,
    /**
     * Whether the caller sees the whole platform: the operator, outside any
     * reseller. The question every "super sees everything" branch is really
     * asking, and the one that is false while they are inside one.
     */
    get unbounded() {
      return isSuper && viewing === null;
    },
    /** Whether rows are read through a reseller's book: theirs, or the operator inside one. */
    get byReseller() {
      return scope.isReseller || viewing !== null;
    },

    /**
     * SQL predicate limiting a query to visible tenants.
     * `column` is the expression holding the tenant id, e.g. 'c.tenant_id'.
     */
    tenantFilter(column = 'tenant_id') {
      if (scope.unbounded) return { sql: '1=1', params: [] };
      if (scope.byReseller) {
        return {
          sql: `${column} IN (SELECT id FROM tenants WHERE reseller_id = ?)`,
          params: [scope.resellerId],
        };
      }
      return { sql: `${column} = ?`, params: [scope.tenantId] };
    },

    /** Same idea for reseller-owned rows. */
    resellerFilter(column = 'reseller_id') {
      if (scope.unbounded) return { sql: '1=1', params: [] };
      if (scope.byReseller) return { sql: `${column} = ?`, params: [scope.resellerId] };
      return {
        sql: `${column} = (SELECT reseller_id FROM tenants WHERE id = ?)`,
        params: [scope.tenantId],
      };
    },

    /** Every tenant id the caller can touch. */
    tenantIds() {
      if (scope.unbounded) return db.prepare('SELECT id FROM tenants').all().map((r) => r.id);
      if (scope.byReseller) {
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
      if (!Number.isInteger(tenantId)) throw new HttpError(400, 'Choose a valid customer account');
      const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
      // Same response whether the tenant is missing or simply not yours --
      // otherwise the API leaks which tenant ids exist.
      const denied = new HttpError(404, 'Tenant not found');
      if (!tenant) throw denied;
      // The operator inside a reseller is held to that reseller's book, so a
      // screen inside one cannot quietly act on another's customer.
      if (scope.unbounded) return tenant;
      if (scope.byReseller && tenant.reseller_id === scope.resellerId) return tenant;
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
        throw new HttpError(400, 'Choose a customer account first');
      }
      return scope.assertTenant(raw);
    },
  };

  req.scope = scope;
  next();
}

/** The header the portal sends while the operator is inside a reseller. */
export const VIEW_RESELLER_HEADER = 'x-reseller';

/**
 * The reseller named on the request, if it names a real one.
 *
 * A stale id -- a reseller deleted while a tab was open on it -- is treated
 * as no selection rather than as an error, so the operator lands back on the
 * platform instead of on a console that refuses everything.
 */
function viewedReseller(req) {
  const raw = req.get(VIEW_RESELLER_HEADER);
  if (!raw) return null;
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) return null;
  return db.prepare('SELECT id FROM resellers WHERE id = ?').get(id) ? id : null;
}
