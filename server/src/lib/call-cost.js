import { db } from '../db/index.js';
import { usagePlanFor } from '../services/account-billing.js';
import { withoutLegCost } from './own-lines.js';

/**
 * What a customer is told a call cost.
 *
 * `cdrs.cost_cents` is what the platform pays to carry the call. Calling is
 * included in a plan unless the platform has set the plan to bill it, so on
 * most accounts that figure is nobody's bill: it is the provider's own cost,
 * and it is left out of what the customer is given. Where the plan does bill
 * calls, the customer sees the price that will be on the invoice, which is
 * the cost with the plan's markup (usageLines in services/account-billing.js).
 *
 * Whoever provides the service sees the records as they are.
 */
export function callCostFor(req) {
  if (!req.scope.isCustomer) return { shown: true, row: withoutLegCost, total: (r) => r, cents: Number };

  const plan = usagePlanFor(db.prepare('SELECT plan_id FROM tenants WHERE id = ?').get(req.scope.tenantId));
  const shown = Boolean(plan?.usage_billed);
  const markup = 1 + (Number(plan?.call_markup_pct) || 0) / 100;
  const cents = (n) => Math.round(Number(n || 0) * markup * 10000) / 10000;
  const total = ({ cost_cents: cost, ...rest }) => (shown ? { ...rest, cost_cents: cents(cost) } : rest);
  return {
    shown,
    cents,
    /** Totals over many calls. */
    total,
    /** One call. The rate and the tax are the platform's on every plan. */
    row: (r) => {
      const { rate_millicents: _rate, tax_cents: _tax, ...rest } = withoutLegCost(r);
      return total(rest);
    },
  };
}
