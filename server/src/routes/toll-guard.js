import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { requireRole } from '../middleware/auth.js';
import { configurationTouched } from '../services/auto-apply.js';
import { localDate } from '../services/billing.js';
import { tollStatus, platformLimits } from '../services/toll-guard.js';

export const router = Router();

/**
 * Changing a limit or lifting a block: a reseller administrator or the
 * platform. requireRole('reseller_admin') alone admits technical staff too
 * (they rank level with it), and this is a decision about money and fraud.
 */
function mayDecide(req, _res, next) {
  if (req.user.role === 'super_admin' || req.user.role === 'reseller_admin') return next();
  next(new HttpError(403, 'Only a reseller administrator or the platform can change this.'));
}

/**
 * An account's daily international and premium limit, as its provider sees
 * it: today's usage, the limits that apply, and whether it is blocked
 * (services/toll-guard.js). The reseller's staff and the platform read it;
 * changing it, and unblocking, is for a reseller administrator or the
 * platform, and is recorded.
 */

router.get(
  '/:id/toll-guard',
  requireRole('reseller_tech'),
  wrap(async (req, res) => {
    const tenant = req.scope.assertTenant(req.params.id);
    res.json({ data: { ...tollStatus(tenant), platform: platformLimits() } });
  }),
);

// Dollars and minutes as a person types them; null puts the platform's back.
// Numbers as numbers: a blank or a stray word must not quietly become 0,
// which means no limit at all.
const limitsSchema = z.object({
  limit_dollars: z.number({ message: 'Enter an amount in dollars, or leave it blank for the platform’s' })
    .finite().min(0, 'Use 0 for no limit').max(100_000)
    .refine((v) => v === 0 || v >= 0.01, 'Use at least one cent, or 0 for no limit')
    .nullable().optional(),
  limit_minutes: z.number({ message: 'Enter a number of minutes, or leave it blank for the platform’s' })
    .int('Whole minutes').min(0, 'Use 0 for no limit').max(100_000).nullable().optional(),
  auto_block: z.boolean().nullable().optional(),
});

router.patch(
  '/:id/toll-guard',
  mayDecide,
  wrap(async (req, res) => {
    const tenant = req.scope.assertTenant(req.params.id);
    const body = parse(limitsSchema, req.body);
    const sets = [];
    const values = [];
    if (body.limit_dollars !== undefined) {
      sets.push('toll_limit_cents = ?');
      values.push(body.limit_dollars === null ? null : Math.round(body.limit_dollars * 100));
    }
    if (body.limit_minutes !== undefined) {
      sets.push('toll_limit_minutes = ?');
      values.push(body.limit_minutes);
    }
    if (body.auto_block !== undefined) {
      sets.push('toll_auto_block = ?');
      values.push(body.auto_block === null ? null : body.auto_block ? 1 : 0);
    }
    if (sets.length) db.prepare(`UPDATE tenants SET ${sets.join(', ')} WHERE id = ?`).run(...values, tenant.id);
    audit(req, { action: 'international.limits_changed', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: body });
    const fresh = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenant.id);
    res.json({ data: { ...tollStatus(fresh), platform: platformLimits() } });
  }),
);

router.post(
  '/:id/toll-guard/unblock',
  mayDecide,
  wrap(async (req, res) => {
    const tenant = req.scope.assertTenant(req.params.id);
    if (!tenant.toll_blocked_at) throw new HttpError(409, 'International calling on this account is not blocked.');
    const { reason } = parse(z.object({ reason: z.string().max(300).optional() }), req.body ?? {});
    db.prepare(
      `UPDATE tenants SET toll_blocked_at = NULL, toll_blocked_reason = '', toll_unblocked_on = ? WHERE id = ?`,
    ).run(localDate(tenant.timezone), tenant.id);
    // The day's emails start again: if it goes on past the limit after this,
    // that is news, and the alert already sent today must not swallow it.
    db.prepare('DELETE FROM toll_alerts WHERE tenant_id = ? AND day = ?').run(tenant.id, localDate(tenant.timezone));
    audit(req, {
      action: 'international.unblocked', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id,
      detail: { was_blocked_at: tenant.toll_blocked_at, was_reason: tenant.toll_blocked_reason, reason: reason ?? '' },
    });
    // The gate is in the rendered dialplan.
    configurationTouched();
    const fresh = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenant.id);
    res.json({ data: { ...tollStatus(fresh), platform: platformLimits() } });
  }),
);
