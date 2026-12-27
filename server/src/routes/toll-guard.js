import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { requireRole } from '../middleware/auth.js';
import { configurationTouched } from '../services/auto-apply.js';
import { localDate } from '../services/billing.js';
import { tollStatus, platformLimits, num, onOff } from '../services/toll-guard.js';
import { forgetStartingFigure, platformTotal, startingFigure, totalLimitsFor, totalStatus } from '../services/spend-guard.js';
import { platformSetting, setPlatformSetting } from '../lib/platform-settings.js';

export const router = Router();
/** The platform's own figures: /calling-limits, platform administrators only. */
export const platformRouter = Router();

/** Both limits on an account. The second has a field of its own, `total`, beside what this always answered. */
const status = (tenant) => ({ ...tollStatus(tenant), platform: platformLimits(), total: totalStatus(tenant) });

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
 * platform, and is recorded. The limit on every outside call
 * (services/spend-guard.js) is in the same answer, under `total`.
 */

router.get(
  '/:id/toll-guard',
  requireRole('reseller_tech'),
  wrap(async (req, res) => {
    const tenant = req.scope.assertTenant(req.params.id);
    res.json({ data: status(tenant) });
  }),
);

// Dollars and minutes as a person types them; null puts the platform's back.
// Numbers as numbers: a blank or a stray word must not quietly become 0,
// which means no limit at all.
const dollarsField = z.number({ message: 'Enter an amount in dollars, or leave it blank for the platform’s' })
  .finite().min(0, 'Use 0 for no limit').max(100_000)
  .refine((v) => v === 0 || v >= 0.01, 'Use at least one cent, or 0 for no limit')
  .nullable().optional();
const minutesField = z.number({ message: 'Enter a number of minutes, or leave it blank for the platform’s' })
  .int('Whole minutes').min(0, 'Use 0 for no limit').max(1_000_000).nullable().optional();
const blockField = z.boolean().nullable().optional();
const limitsSchema = z.object({
  limit_dollars: dollarsField,
  limit_minutes: minutesField,
  auto_block: blockField,
  total_limit_dollars: dollarsField,
  total_limit_minutes: minutesField,
  total_auto_block: blockField,
});

/** Said when blocking is turned on with nothing it could ever block at. */
const NO_FIGURE = 'Set a figure for the limit on all outside calls first. Blocking never acts on the starting figure, only on one somebody has chosen.';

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
    if (body.total_limit_dollars !== undefined) {
      sets.push('spend_limit_cents = ?');
      values.push(body.total_limit_dollars === null ? null : Math.round(body.total_limit_dollars * 100));
    }
    if (body.total_limit_minutes !== undefined) {
      sets.push('spend_limit_minutes = ?');
      values.push(body.total_limit_minutes);
    }
    if (body.total_auto_block !== undefined) {
      sets.push('spend_auto_block = ?');
      values.push(body.total_auto_block === null ? null : body.total_auto_block ? 1 : 0);
    }
    db.transaction(() => {
      if (sets.length) db.prepare(`UPDATE tenants SET ${sets.join(', ')} WHERE id = ?`).run(...values, tenant.id);
      if (body.total_auto_block && !totalLimitsFor(db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenant.id)).blocks) {
        throw new HttpError(422, NO_FIGURE);
      }
    })();
    audit(req, { action: 'international.limits_changed', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: body });
    res.json({ data: status(db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenant.id)) });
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
    db.prepare("DELETE FROM toll_alerts WHERE tenant_id = ? AND day = ? AND level IN ('threshold', 'limit')").run(tenant.id, localDate(tenant.timezone));
    audit(req, {
      action: 'international.unblocked', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id,
      detail: { was_blocked_at: tenant.toll_blocked_at, was_reason: tenant.toll_blocked_reason, reason: reason ?? '' },
    });
    // The gate is in the rendered dialplan.
    configurationTouched();
    res.json({ data: status(db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenant.id)) });
  }),
);

/** Lets an account's outside calls go on after its limit on all of them stopped it. */
router.post(
  '/:id/toll-guard/total/unblock',
  mayDecide,
  wrap(async (req, res) => {
    const tenant = req.scope.assertTenant(req.params.id);
    if (!tenant.spend_blocked_at) throw new HttpError(409, 'Outside calls on this account are not stopped.');
    const { reason } = parse(z.object({ reason: z.string().max(300).optional() }), req.body ?? {});
    const today = localDate(tenant.timezone);
    db.transaction(() => {
      db.prepare("UPDATE tenants SET spend_blocked_at = NULL, spend_blocked_reason = '', spend_unblocked_on = ? WHERE id = ?").run(today, tenant.id);
      // The warning at the threshold may be sent again today, and the one past
      // the limit: that it is still going on is news. The day stays out of the
      // starting figure only while a mark says it was over, so that one goes
      // back on when the next call ends.
      db.prepare("DELETE FROM toll_alerts WHERE tenant_id = ? AND day = ? AND level IN ('total-threshold', 'total-limit')").run(tenant.id, today);
    })();
    audit(req, {
      action: 'outside_calls.unblocked', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id,
      detail: { was_blocked_at: tenant.spend_blocked_at, was_reason: tenant.spend_blocked_reason, reason: reason ?? '' },
    });
    configurationTouched();
    res.json({ data: status(db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenant.id)) });
  }),
);

// ----------------------------------------------------------- the platform ---

/**
 * What applies to every account with nothing of its own. Each setting can also
 * be in server/.env, and then the file wins and the page says so: `env` has
 * the name of each one that is there.
 */
const SETTINGS = {
  limit_dollars: ['TOLL_DAILY_LIMIT_DOLLARS', 'toll_limit_dollars', num],
  limit_minutes: ['TOLL_DAILY_LIMIT_MINUTES', 'toll_limit_minutes', num],
  auto_block: ['TOLL_AUTO_BLOCK', 'toll_auto_block', onOff],
  total_limit_dollars: ['SPEND_DAILY_LIMIT_DOLLARS', 'spend_limit_dollars', num],
  total_limit_minutes: ['SPEND_DAILY_LIMIT_MINUTES', 'spend_limit_minutes', num],
  total_auto_block: ['SPEND_AUTO_BLOCK', 'spend_auto_block', onOff],
};

function platformStatus() {
  const saved = {};
  const env = {};
  for (const [field, [variable, key, read]] of Object.entries(SETTINGS)) {
    saved[field] = read(platformSetting(key));
    if (read(process.env[variable]) !== null) env[field] = variable;
  }
  return { saved, env, international: platformLimits(), total: platformTotal(), starting: startingFigure() };
}

platformRouter.get('/', requireRole('super_admin'), wrap(async (_req, res) => res.json({ data: platformStatus() })));

platformRouter.put(
  '/',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const body = parse(limitsSchema, req.body ?? {});
    for (const field of Object.keys(body)) {
      const [variable, , read] = SETTINGS[field];
      if (read(process.env[variable]) !== null) {
        throw new HttpError(409, `${variable} is set in server/.env, and that comes first. Change it there, or take the line out to set it here.`);
      }
    }
    db.transaction(() => {
      for (const [field, value] of Object.entries(body)) {
        setPlatformSetting(SETTINGS[field][1], value === null ? '' : value === true ? 'on' : value === false ? 'off' : value, req.user.email);
      }
      const now = platformTotal();
      if (body.total_auto_block && !((now.chosen.cents && now.limit_cents > 0) || (now.chosen.minutes && now.limit_minutes > 0))) throw new HttpError(422, NO_FIGURE);
    })();
    forgetStartingFigure();
    if (Object.keys(body).length) audit(req, { action: 'calling_limits.changed', entity: 'platform', detail: body });
    res.json({ data: platformStatus() });
  }),
);
