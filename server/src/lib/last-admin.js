import { db } from '../db/index.js';
import { HttpError } from './http.js';

/**
 * Nobody can lock the last administrator out.
 *
 * An account whose only administrator was switched off, deleted or made an
 * ordinary user has nobody left who can add one: every page that could is an
 * administrator's page. The people there found out by asking their provider.
 * The platform's own operators had it worse, since above them there is nobody
 * to ask.
 *
 * Asked before the change is made, on the row as it stands. The two tables
 * number their rows separately, so the id is only ever looked for in one of
 * them.
 */

/**
 * Refuses if this is the only person left who can run the account. Somebody
 * from outside it -- the platform, a reseller -- may still remove the last one
 * on an account that is cancelled: there is nothing left there to run.
 */
export function assertNotLastAdmin(userId, { actor, doing }) {
  const user = db.prepare('SELECT id, name, role, status, tenant_id FROM users WHERE id = ?').get(Number(userId));
  if (!user?.tenant_id || user.role !== 'customer_admin' || user.status !== 'active') return;
  const others = db
    .prepare("SELECT count(*) AS n FROM users WHERE tenant_id = ? AND id != ? AND role = 'customer_admin' AND status = 'active'")
    .get(user.tenant_id, user.id).n;
  if (others) return;
  const account = db.prepare('SELECT status FROM tenants WHERE id = ?').get(user.tenant_id);
  if (actor?.is_staff && account?.status === 'cancelled') return;
  throw new HttpError(
    409,
    `${user.name} is the only administrator on this account, so nobody would be left to run it. ` +
      `Make somebody else an administrator first, then ${doing}.`,
  );
}

/** The same for the people who run the platform. */
export function assertNotLastOperator(staffId, { doing }) {
  const person = db.prepare('SELECT id, name, role, status FROM staff WHERE id = ?').get(Number(staffId));
  if (!person || person.role !== 'super_admin' || person.status !== 'active') return;
  const others = db
    .prepare("SELECT count(*) AS n FROM staff WHERE id != ? AND role = 'super_admin' AND status = 'active'")
    .get(person.id).n;
  if (others) return;
  throw new HttpError(
    409,
    `${person.name} is the only platform administrator, so nobody would be left to run the platform. ` +
      `Make somebody else a platform administrator first, then ${doing}.`,
  );
}
