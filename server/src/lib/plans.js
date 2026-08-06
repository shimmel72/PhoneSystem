import { db } from '../db/index.js';
import { HttpError } from './http.js';

/**
 * A plan is sellable to a reseller's customers when it is either
 * platform-wide (reseller_id NULL) or that reseller's own. Shared by the
 * places a plan gets attached to something -- an account's default, and a
 * user's subscription -- so one rule covers both.
 */
export function assertPlanUsable(planId, resellerId) {
  const plan = db.prepare('SELECT * FROM plans WHERE id = ?').get(Number(planId));
  if (!plan) throw new HttpError(404, 'Plan not found');
  if (plan.reseller_id && plan.reseller_id !== resellerId) {
    throw new HttpError(403, 'That plan belongs to a different reseller');
  }
  if (plan.status !== 'active') throw new HttpError(409, `The ${plan.name} plan has been retired`);
  return plan;
}
