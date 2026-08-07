import { db } from '../db/index.js';

/**
 * Prepared lazily, not at import time. ESM evaluates every module before the
 * entry point's first statement, so preparing here would hit `audit_log`
 * before index.js gets to call migrate() -- which crashes the server on a
 * database that has not been migrated yet, i.e. a fresh install.
 */
let insert = null;
const statement = () =>
  (insert ??= db.prepare(`
    INSERT INTO audit_log (actor_id, actor_email, actor_role, reseller_id, tenant_id,
                           action, entity, entity_id, detail, ip)
    VALUES (@actor_id, @actor_email, @actor_role, @reseller_id, @tenant_id,
            @action, @entity, @entity_id, @detail, @ip)
  `));

/** Records an administrative action. Never throws into the request path. */
export function audit(req, { action, entity = '', entityId = '', tenantId = null, detail = {} }) {
  try {
    statement().run({
      actor_id: req.user?.id ?? null,
      actor_email: req.user?.email ?? 'anonymous',
      actor_role: req.user?.role ?? '',
      reseller_id: req.user?.reseller_id ?? null,
      tenant_id: tenantId ?? req.user?.tenant_id ?? null,
      action,
      entity,
      entity_id: String(entityId),
      detail: typeof detail === 'string' ? detail : JSON.stringify(detail),
      ip: req.ip || '',
    });
  } catch (err) {
    console.error('[audit] failed to record', action, err.message);
  }
}
