import { db } from '../db/index.js';
import { lineHasService } from './service.js';

/**
 * Everybody on the account who has a line or a login, with how to reach
 * them. Readable by everyone on the account: it is the office phone list.
 * Only work details -- no personal numbers, no PINs, nothing about devices.
 */
export function directory(tenantId, onlyUserId = null) {
  const people = db
    .prepare(
      `SELECT u.id, u.name, u.email, u.job_title, u.site_id, u.department_id, s.name AS site, d.name AS department
       FROM users u
       LEFT JOIN sites s ON s.id = u.site_id AND s.tenant_id = u.tenant_id
       LEFT JOIN departments d ON d.id = u.department_id AND d.tenant_id = u.tenant_id
       WHERE u.tenant_id = ? AND u.status = 'active' ${onlyUserId ? 'AND u.id = ?' : ''}
       ORDER BY u.name COLLATE NOCASE`,
    )
    .all(...(onlyUserId ? [tenantId, onlyUserId] : [tenantId]));
  // The same rule as the app's directory: a line that rings nothing is not
  // a way to reach anybody.
  const lines = db
    .prepare(
      `SELECT e.id, e.user_id, e.number, e.status, e.assigned_type, u.status AS user_status
       FROM extensions e LEFT JOIN users u ON u.id = e.user_id
       WHERE e.tenant_id = ? AND e.user_id IS NOT NULL ORDER BY e.number`,
    )
    .all(tenantId)
    .filter(lineHasService);
  const direct = db
    .prepare("SELECT e164, destination_id FROM dids WHERE tenant_id = ? AND status = 'active' AND destination_type = 'extension' AND destination_id IS NOT NULL")
    .all(tenantId);
  return people.map((p) => {
    const mine = lines.filter((l) => l.user_id === p.id);
    return {
      ...p,
      extensions: mine.map((l) => l.number),
      direct_numbers: direct.filter((n) => mine.some((l) => l.id === n.destination_id)).map((n) => n.e164),
    };
  });
}
