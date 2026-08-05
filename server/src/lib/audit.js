import { db } from '../db/index.js';

const insert = db.prepare(`
  INSERT INTO audit_log (actor_id, actor_email, actor_role, reseller_id, tenant_id,
                         action, entity, entity_id, detail, ip)
  VALUES (@actor_id, @actor_email, @actor_role, @reseller_id, @tenant_id,
          @action, @entity, @entity_id, @detail, @ip)
`);

/** Records an administrative action. Never throws into the request path. */
export function audit(req, { action, entity = '', entityId = '', tenantId = null, detail = {} }) {
  try {
    insert.run({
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
