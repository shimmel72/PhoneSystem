import { Router } from 'express';
import { db } from '../db/index.js';
import { wrap } from '../lib/http.js';
import { ownCallsFilter, isPlainUser, tenantForPlainUser, withoutPolyProfile, withoutSpendLimit } from '../lib/own-lines.js';
import { callCostFor } from '../lib/call-cost.js';
import { realDevices } from '../lib/ring-set.js';
import { asterisk } from '../services/asterisk.js';
import {
  usageFor, usageSummary, resellerEarnings, monthStart, addMonths, OUTSTANDING_SQL,
} from '../services/billing.js';

export const router = Router();

/**
 * One endpoint, three answers. Each console asks for /dashboard and gets
 * the aggregate that matches its role, already scoped.
 */
router.get(
  '/',
  wrap(async (req, res) => {
    const s = req.scope;

    // An account named in the request wins over the caller's own rank.
    //
    // Staff who have entered an account are shown that account's home page --
    // the same page a customer sees -- and it asks this endpoint for the
    // numbers on it. Dispatching on rank alone answered the question the
    // caller *is* rather than the one they asked: a platform login got the
    // platform shape back, the page correctly refused to render somebody
    // else's totals through a customer's tiles, and every tile on the first
    // screen after signing in showed an em dash. Nothing was broken except
    // which account was being asked about.
    //
    // assertTenant is what keeps this from being a way in: it is the same
    // check every other scoped route makes, so naming an account you may not
    // see is refused here exactly as it is there.
    const asked = req.query.tenantId;
    if (asked !== undefined && asked !== '') {
      // assertTenant answers the row; this wants its id.
      return res.json({ data: await customerDashboard(s.assertTenant(asked).id, req) });
    }

    if (s.unbounded) return res.json({ data: await platformDashboard() });
    if (s.byReseller) return res.json({ data: await resellerDashboard(s.resellerId) });
    return res.json({ data: await customerDashboard(s.tenantId, req) });
  }),
);

async function platformDashboard() {
  const totals = db
    .prepare(
      `SELECT
        (SELECT count(*) FROM resellers WHERE status='active')  AS resellers,
        (SELECT count(*) FROM tenants)                          AS tenants,
        (SELECT count(*) FROM tenants WHERE status='active')    AS active_tenants,
        (SELECT count(*) FROM extensions)                       AS extensions,
        (SELECT count(*) FROM dids)                             AS dids,
        (SELECT count(*) FROM dids WHERE tenant_id IS NULL)     AS unassigned_dids,
        (SELECT count(*) FROM users)                            AS users,
        (SELECT count(*) FROM trunks WHERE status='registered') AS trunks_up,
        (SELECT count(*) FROM trunks)                           AS trunks,
        (SELECT count(*) FROM phone_models WHERE status='active') AS phone_models,
        (SELECT count(*) FROM devices WHERE phone_model_id IS NOT NULL AND kind != 'test_phone'
                                        AND mac_address != '')  AS provisionable`,
    )
    .get();

  // Recurring revenue is the sum of what every subscribed person pays, plus
  // the numbers the accounts hold: a plan is per user, so seats -- not
  // accounts -- are what move it, and a number is billed monthly beside them.
  // Retail and wholesale both, so the margin beside this figure counts the
  // numbers on both sides.
  const mrr = db
    .prepare(
      `SELECT coalesce(sum(p.monthly_price_cents), 0)
              + (SELECT coalesce(sum(d.monthly_price_cents), 0) FROM dids d
                   JOIN tenants t2 ON t2.id = d.tenant_id
                  WHERE t2.status = 'active' AND d.status = 'active')   AS mrr_cents,
              coalesce(sum(p.wholesale_price_cents), 0)
              + (SELECT coalesce(sum(d.wholesale_price_cents), 0) FROM dids d
                   JOIN tenants t2 ON t2.id = d.tenant_id
                  WHERE t2.status = 'active' AND d.status = 'active')   AS wholesale_cents,
              count(*)                                  AS seats
         FROM users u
         JOIN plans p   ON p.id = u.plan_id
         JOIN tenants t ON t.id = u.tenant_id
        WHERE t.status = 'active' AND u.status = 'active'`,
    )
    .get();

  const revenue = db
    .prepare(
      `SELECT substr(period_start,1,7) AS month,
              sum(total_cents) AS billed_cents,
              sum(CASE WHEN status='paid' THEN total_cents ELSE 0 END) AS collected_cents
         FROM invoices GROUP BY month ORDER BY month DESC LIMIT 12`,
    )
    .all()
    .reverse();

  const byReseller = db
    .prepare(
      `SELECT r.id, r.name, r.brand_color, r.house, rp.name AS agreement_name, rp.model AS agreement_model,
              count(t.id) AS tenants,
              (SELECT count(*) FROM extensions e JOIN tenants t2 ON t2.id=e.tenant_id
                WHERE t2.reseller_id = r.id) AS extensions,
              -- Same active-only rule as mrr above, so the seat totals on this
              -- page add up to the platform figure beside them.
              (SELECT count(*) FROM users u JOIN tenants t2 ON t2.id=u.tenant_id
                WHERE t2.reseller_id = r.id AND u.plan_id IS NOT NULL
                  AND u.status='active' AND t2.status='active') AS seats,
              (SELECT coalesce(sum(i.total_cents),0) FROM invoices i
                WHERE i.reseller_id = r.id AND i.status='paid') AS revenue_cents
         FROM resellers r
         LEFT JOIN tenants t ON t.reseller_id = r.id
         LEFT JOIN reseller_plans rp ON rp.id = r.reseller_plan_id
        GROUP BY r.id ORDER BY revenue_cents DESC`,
    )
    .all();

  const calls = db
    .prepare(
      `SELECT date(calldate) AS day, count(*) AS calls, round(sum(billsec)/60.0,1) AS minutes
         FROM cdrs WHERE calldate >= date('now','-30 days')
        GROUP BY day ORDER BY day`,
    )
    .all();

  const arrears = db
    .prepare(
      // What is still owed, not what was billed. Summing total_cents counts a
      // part-paid invoice at its full value, so the arrears list overstated
      // every account that had paid something -- see OUTSTANDING_SQL, which is
      // the one definition of "still owed".
      `SELECT t.id, t.name, r.name AS reseller_name,
              sum(${OUTSTANDING_SQL}) AS due_cents, min(i.due_date) AS oldest_due
         FROM invoices i JOIN tenants t ON t.id=i.tenant_id JOIN resellers r ON r.id=i.reseller_id
        WHERE i.status IN ('open','overdue')
        GROUP BY t.id HAVING due_cents > 0 ORDER BY due_cents DESC LIMIT 8`,
    )
    .all();

  return {
    scope: 'platform',
    totals,
    mrr_cents: mrr.mrr_cents,
    // What the platform keeps of that after the resellers' share.
    wholesale_cents: mrr.wholesale_cents,
    seats: mrr.seats,
    revenue,
    resellers: byReseller,
    calls,
    arrears,
    pbx: await asterisk().status(),
    recent_tenants: db
      .prepare(
        `SELECT t.id, t.name, t.created_at, t.status, r.name AS reseller_name
           FROM tenants t JOIN resellers r ON r.id=t.reseller_id
          ORDER BY t.id DESC LIMIT 6`,
      )
      .all(),
  };
}

async function resellerDashboard(resellerId) {
  const reseller = db.prepare('SELECT * FROM resellers WHERE id = ?').get(resellerId);
  const totals = db
    .prepare(
      `SELECT
        (SELECT count(*) FROM tenants WHERE reseller_id = @id)                       AS tenants,
        (SELECT count(*) FROM tenants WHERE reseller_id = @id AND status='active')   AS active_tenants,
        (SELECT count(*) FROM tenants WHERE reseller_id = @id AND status='trial')    AS trials,
        (SELECT count(*) FROM tenants WHERE reseller_id = @id AND status='suspended') AS suspended,
        (SELECT count(*) FROM tenants WHERE reseller_id = @id AND status='cancelled') AS cancelled,
        (SELECT count(*) FROM extensions e JOIN tenants t ON t.id=e.tenant_id
          WHERE t.reseller_id = @id)                                                 AS extensions,
        (SELECT count(*) FROM dids WHERE reseller_id = @id)                          AS dids,
        (SELECT count(*) FROM dids WHERE reseller_id = @id AND tenant_id IS NULL)    AS spare_dids,
        -- Templates this reseller can use: the platform's, plus their own.
        (SELECT count(*) FROM phone_models
          WHERE status='active' AND (reseller_id IS NULL OR reseller_id = @id))      AS phone_models,
        (SELECT count(*) FROM devices d JOIN tenants t ON t.id = d.tenant_id
          WHERE t.reseller_id = @id AND d.kind != 'test_phone' AND d.phone_model_id IS NOT NULL
            AND d.mac_address != '')                                                 AS provisionable,
        (SELECT count(*) FROM devices d JOIN tenants t ON t.id = d.tenant_id
          WHERE t.reseller_id = @id AND d.kind != 'test_phone' AND d.status='active'
            AND (d.phone_model_id IS NULL OR d.mac_address = ''))                    AS unprovisionable`,
    )
    .get({ id: resellerId });

  // Retail, wholesale and what the reseller actually keeps, under whichever
  // earning model they are on.
  const earnings = resellerEarnings(resellerId);

  const outstanding = db
    .prepare(
      `SELECT coalesce(sum(total_cents),0) AS cents, count(*) AS count
         FROM invoices WHERE reseller_id = ? AND status IN ('open','overdue')`,
    )
    .get(resellerId);

  const tenants = db
    .prepare(
      `SELECT t.id, t.name, t.status, p.name AS default_plan_name,
              (SELECT count(*) FROM users u WHERE u.tenant_id=t.id AND u.plan_id IS NOT NULL
                 AND u.status='active') AS seats,
              (SELECT coalesce(sum(p2.monthly_price_cents),0) FROM users u
                 JOIN plans p2 ON p2.id=u.plan_id
                WHERE u.tenant_id=t.id AND u.status='active')
              + (SELECT coalesce(sum(d.monthly_price_cents),0) FROM dids d
                  WHERE d.tenant_id=t.id AND d.status='active') AS mrr_cents,
              (SELECT count(*) FROM extensions e WHERE e.tenant_id=t.id) AS extensions,
              (SELECT count(*) FROM cdrs c WHERE c.tenant_id=t.id
                 AND c.calldate >= date('now','-30 days')) AS calls_30d,
              (SELECT coalesce(round(sum(c.billsec)/60.0,0),0) FROM cdrs c
                WHERE c.tenant_id=t.id AND c.calldate >= date('now','-30 days')) AS minutes_30d,
              (SELECT coalesce(sum(${OUTSTANDING_SQL}),0) FROM invoices i
                WHERE i.tenant_id=t.id AND i.status IN ('open','overdue')) AS due_cents
         FROM tenants t LEFT JOIN plans p ON p.id=t.plan_id
        WHERE t.reseller_id = ? ORDER BY minutes_30d DESC`,
    )
    .all(resellerId);

  const calls = db
    .prepare(
      `SELECT date(c.calldate) AS day, count(*) AS calls, round(sum(c.billsec)/60.0,1) AS minutes
         FROM cdrs c JOIN tenants t ON t.id=c.tenant_id
        WHERE t.reseller_id = ? AND c.calldate >= date('now','-30 days')
        GROUP BY day ORDER BY day`,
    )
    .all(resellerId);

  const revenue = db
    .prepare(
      `SELECT substr(period_start,1,7) AS month, sum(total_cents) AS billed_cents,
              sum(CASE WHEN status='paid' THEN total_cents ELSE 0 END) AS collected_cents
         FROM invoices WHERE reseller_id = ? GROUP BY month ORDER BY month DESC LIMIT 12`,
    )
    .all(resellerId)
    .reverse();

  return {
    scope: 'reseller',
    reseller,
    totals,
    mrr_cents: earnings.mrr_cents,
    // What the reseller keeps, and the agreement that decides it.
    margin_cents: earnings.earnings_cents,
    earnings,
    outstanding,
    tenants,
    calls,
    revenue,
    pbx: await asterisk().status(),
  };
}

async function customerDashboard(tenantId, req) {
  // A plain user's calls are their own lines' calls, and the account's bill is
  // not theirs to read (lib/own-lines.js). The answer keeps its shape: the
  // call figures narrow, the invoices list is empty, and the period's charges
  // -- which are the account's invoice in waiting -- are left out.
  const plain = isPlainUser(req);
  const own = ownCallsFilter(req, 'cdrs');
  const tenant = db
    .prepare(
      `SELECT t.*, p.name AS default_plan_name, p.monthly_price_cents AS default_plan_price_cents,
              r.brand_name, r.brand_color, r.support_email, r.support_phone
         FROM tenants t LEFT JOIN plans p ON p.id=t.plan_id JOIN resellers r ON r.id=t.reseller_id
        WHERE t.id = ?`,
    )
    .get(tenantId);

  const start = monthStart();
  const usage = plain ? null : usageFor(req, usageSummary(tenantId, start, addMonths(start, 1)));

  const today = db
    .prepare(
      `SELECT count(*) AS calls,
              coalesce(sum(CASE WHEN direction='inbound' THEN 1 ELSE 0 END),0) AS inbound,
              coalesce(sum(CASE WHEN direction='outbound' THEN 1 ELSE 0 END),0) AS outbound,
              coalesce(sum(CASE WHEN disposition<>'ANSWERED' THEN 1 ELSE 0 END),0) AS missed,
              coalesce(round(sum(billsec)/60.0,1),0) AS minutes
         FROM cdrs WHERE tenant_id = ? AND date(calldate) = date('now') AND ${own.sql}`,
    )
    .get(tenantId, ...own.params);

  const calls = db
    .prepare(
      `SELECT date(calldate) AS day, count(*) AS calls,
              sum(CASE WHEN direction='inbound' THEN 1 ELSE 0 END)  AS inbound,
              sum(CASE WHEN direction='outbound' THEN 1 ELSE 0 END) AS outbound,
              sum(CASE WHEN disposition<>'ANSWERED' THEN 1 ELSE 0 END) AS missed
         FROM cdrs WHERE tenant_id = ? AND calldate >= date('now','-30 days') AND ${own.sql}
        GROUP BY day ORDER BY day`,
    )
    .all(tenantId, ...own.params);

  const registrations = realDevices(await asterisk().listRegistrations([tenantId]));
  const openInvoices = plain
    ? []
    : db
      .prepare(
        `SELECT * FROM invoices WHERE tenant_id = ? AND status IN ('open','overdue')
          ORDER BY due_date LIMIT 5`,
      )
      .all(tenantId);

  return {
    scope: 'customer',
    tenant: withoutPolyProfile(req, req.scope.isCustomer ? withoutSpendLimit(tenantForPlainUser(req, tenant)) : tenant),
    usage,
    today,
    calls,
    counts: {
      // Provisioned, not billable: this matches the endpoint list and the
      // Extensions page. usage.extensions counts only active seats.
      extensions: db.prepare('SELECT count(*) AS n FROM extensions WHERE tenant_id=?').get(tenantId).n,
      dids: usage ? usage.dids : db.prepare("SELECT count(*) AS n FROM dids WHERE tenant_id=? AND status='active'").get(tenantId).n,
      registered: registrations.filter((r) => r.state === 'Reachable').length,
      total_endpoints: registrations.length,
      ring_groups: db.prepare('SELECT count(*) AS n FROM ring_groups WHERE tenant_id=?').get(tenantId).n,
      queues: db.prepare('SELECT count(*) AS n FROM queues WHERE tenant_id=?').get(tenantId).n,
      ivrs: db.prepare('SELECT count(*) AS n FROM ivrs WHERE tenant_id=?').get(tenantId).n,
      // Phones that could be auto-provisioned, and phones that cannot be yet.
      // Counted from the two things a config file needs and neither of which
      // anything else on this screen would reveal as missing: a template for
      // the make and model, and the MAC the phone names its file after.
      provisionable: db
        .prepare(
          `SELECT count(*) AS n FROM devices
            WHERE tenant_id=? AND status='active' AND kind != 'test_phone' AND phone_model_id IS NOT NULL
              AND mac_address != ''`,
        )
        .get(tenantId).n,
      unprovisionable: db
        .prepare(
          `SELECT count(*) AS n FROM devices
            WHERE tenant_id=? AND status='active' AND kind != 'test_phone'
              AND (phone_model_id IS NULL OR mac_address = '')`,
        )
        .get(tenantId).n,
    },
    open_invoices: openInvoices,
    recent_calls: db
      .prepare(`SELECT * FROM cdrs WHERE tenant_id = ? AND ${own.sql} ORDER BY calldate DESC LIMIT 8`)
      .all(tenantId, ...own.params)
      .map(callCostFor(req).row),
  };
}
