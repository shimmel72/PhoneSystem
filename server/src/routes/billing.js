import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { requireRole, requireCapability, can } from '../middleware/auth.js';
import { HttpError, wrap, parse, optionalId } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { withoutPolyProfile } from '../lib/own-lines.js';
import {
  generateInvoice,
  payInvoice,
  usageSummary,
  usageFor,
  resellerEarnings,
  monthStart,
  addMonths,
  invoiceSurcharges,
  billAccount,
  billingSchedule,
  deleteInvoice,
  issueInvoice,
} from '../services/billing.js';
import { taxCheck } from '../services/tenant-tax.js';
import { requireCustomerAdmin } from './extensions.js';
import {
  cardOnFile,
  chargeInvoice,
  confirmCheckout,
  processorStatus,
  refundPayment,
  removeCard,
  sendInvoice,
  setAutopay,
  startCardSetup,
  startInvoiceCheckout,
} from '../services/payments.js';
import { ProcessorError } from '../services/payment-processor.js';
import {
  assertAtOrAboveBuyPrice, assertMayBill, cutStatements, markStatementPaid, payoutsFor, payoutsOverview,
  statementWithLines,
} from '../services/reseller-payouts.js';
import { runResellerNotices } from '../services/reseller-notices.js';
import { brandForTenant } from '../services/branding.js';
import {
  addCharge, applyCreditToInvoice, chargesFor, creditBalance, creditsFor, issueCredit, keepStranded, removeCharge,
  strandedOn, usageDetailFor, voidInvoice,
} from '../services/account-billing.js';
import { RETURN_METHODS, returnCredit, returnsFor, undoPayment, undoReturn } from '../services/payment-corrections.js';
import { prorationPreview, prorationStatus, setProration } from '../services/proration.js';
import { csvRow } from '../lib/csv.js';
import { billingSettings, saveBillingSettings } from '../services/billing-settings.js';
import { invoicePdf } from '../services/invoice-pdf.js';
import { collectionsFor, liftIfPaid, liftRestriction, restrictAccount } from '../services/collections.js';
import { billingBounce } from '../services/mail-bounces.js';
import { mailer } from '../services/mailer.js';
import { invoiceEmailsFrom } from '../services/payments.js';

export const router = Router();

// ------------------------------------------------------------------ plans ---

/**
 * Subscription plans a caller may sell or be on: platform plans + their
 * reseller's. `user_count` is how many people hold the plan -- a plan is a
 * per-person subscription, so that is the number that matters.
 *
 * One entry per *sellable* plan, never two for the same thing. The platform
 * publishes a shelf; a reseller may put their own price on any of it, and that
 * priced version is a row of its own built on the platform's (see
 * /plans/:id/resell). Returning both would put "Business" on the list twice --
 * the platform's at its price and theirs at theirs -- and the picker on the
 * Service dialog would offer a choice between them that means nothing, with
 * the money quietly different depending on which was clicked. So a platform
 * plan the caller's reseller has priced is represented by that priced version
 * and is dropped from the list.
 *
 * A platform plan nobody has priced stays on the list and sells at the
 * platform's own retail price. That is what makes the whole shelf sellable the
 * day it is published, rather than invisible until somebody prices it.
 */
// The usage terms that bill on a plan. A reseller's priced plan bills usage
// on its platform plan's terms (they are the platform's to set), so that is
// what its card shows.
const USAGE_TERMS = ['usage_billed', 'call_markup_pct', 'ai_minute_cents', 'transcription_minute_cents']
  .map((f) => `CASE WHEN p.reseller_id IS NOT NULL AND src.id IS NOT NULL THEN src.${f} ELSE p.${f} END AS ${f},`)
  .join(' ');

router.get(
  '/plans',
  wrap(async (req, res) => {
    const s = req.scope;
    let where = '1=1';
    const params = [];
    // Whose overrides hide a platform plan. A reseller's own; for a customer,
    // the reseller that sells to them, since that is whose price they pay.
    const overrider = s.byReseller
      ? '?'
      : s.isCustomer
        ? '(SELECT reseller_id FROM tenants WHERE id = ?)'
        : null;
    const overriderParams = s.byReseller ? [s.resellerId] : s.isCustomer ? [s.tenantId] : [];
    // How many people are on the plan -- counted over the caller's own book,
    // never platform-wide. A customer learning how many seats every other
    // account runs is a cross-tenant read by another name.
    let subscribers = 'SELECT count(*) FROM users u WHERE u.plan_id = p.id';
    const countParams = [];
    if (s.byReseller) {
      where = '(p.reseller_id IS NULL OR p.reseller_id = ?)';
      params.push(s.resellerId);
      subscribers += ` AND u.tenant_id IN (SELECT id FROM tenants WHERE reseller_id = ?)`;
      countParams.push(s.resellerId);
    } else if (s.isCustomer) {
      where = '(p.reseller_id IS NULL OR p.reseller_id = (SELECT reseller_id FROM tenants WHERE id = ?))';
      params.push(s.tenantId);
      subscribers += ' AND u.tenant_id = ?';
      countParams.push(s.tenantId);
    }
    // Wholesale is what the reseller pays the platform: their cost, not
    // something a customer gets to see.
    // What the reseller pays is a cost, so it follows the pricing capability
    // rather than the tenancy rank: a technician provisioning seats needs the
    // plan names, not the margin behind them.
    const cost = s.isCustomer || !can(req.user, 'pricing') ? '' : 'p.wholesale_price_cents,';
    // The platform's own retail price, carried on a reseller's priced version
    // of it. Shown beside their price as the number the platform lists at, so
    // pricing against the shelf is not done from memory.
    const listed = s.isCustomer ? '' : 'src.monthly_price_cents AS platform_price_cents,';
    // A platform plan this caller's reseller has already priced is represented
    // by that priced version, so it is not also listed on its own.
    const notOverridden = overrider
      ? ` AND NOT (p.reseller_id IS NULL AND EXISTS (
             SELECT 1 FROM plans o WHERE o.reseller_id = ${overrider} AND o.source_plan_id = p.id))`
      : '';
    const rows = db
      .prepare(
        `SELECT p.id, p.reseller_id, p.name, p.description, p.monthly_price_cents,
                ${cost} p.max_extensions, p.status, p.created_at,
                ${USAGE_TERMS}
                r.name AS reseller_name,
                p.source_plan_id, src.name AS source_plan_name, ${listed}
                (${subscribers}) AS user_count
           FROM plans p
           LEFT JOIN resellers r ON r.id = p.reseller_id
           LEFT JOIN plans src   ON src.id = p.source_plan_id
          WHERE ${where}${notOverridden}
          ORDER BY p.monthly_price_cents`,
      )
      .all(...countParams, ...params, ...overriderParams);
    res.json({ data: rows });
  }),
);

const planSchema = z.object({
  name: z.string().min(2, 'Plan name is required'),
  description: z.string().optional(),
  // One all-inclusive price per user per month. Calling is included with no
  // allowance and no cap, so there is nothing metered to price here.
  monthly_price_cents: z.coerce.number().min(0),
  wholesale_price_cents: z.coerce.number().min(0).optional(),
  // The platform plan a reseller's plan is built on. It is where the
  // wholesale price comes from, so it is required of a reseller and meaningless
  // for the platform's own plans.
  source_plan_id: optionalId(),
  max_extensions: z.coerce.number().min(1),
  reseller_id: optionalId(),
  status: z.enum(['active', 'retired']).optional(),
  // Whether an account on this plan is billed for its usage, and at what:
  // calls at their rated cost plus a markup, AI receptionist and
  // transcription minutes at a price a minute. Off and nothing unless the
  // platform sets them -- a plan has always been all-inclusive.
  // A plan read from this API carries it as 0 or 1, and the plan form sends
  // back what it read.
  usage_billed: z.union([z.boolean(), z.literal(0), z.literal(1)]).transform(Boolean).optional(),
  call_markup_pct: z.coerce.number().min(0).max(1000).optional(),
  ai_minute_cents: z.coerce.number().int().min(0).max(100_00).optional(),
  transcription_minute_cents: z.coerce.number().int().min(0).max(100_00).optional(),
});

/** The plan fields only the platform sets: what usage costs is its price, not a reseller's. */
const USAGE_FIELDS = ['usage_billed', 'call_markup_pct', 'ai_minute_cents', 'transcription_minute_cents'];

/**
 * The platform plan a reseller's plan is built on.
 *
 * Required, because it is the only place a reseller's cost can honestly come
 * from. Refused rather than defaulted: a plan that quietly cost nothing would
 * look identical on screen and pay out the entire price on a markup
 * agreement.
 */
function sourcePlanFor(id) {
  if (!id) {
    throw new HttpError(422, 'Choose the platform plan this is based on — it sets what you pay for it', {
      source_plan_id: 'Choose the platform plan this is based on',
    });
  }
  const source = db.prepare('SELECT * FROM plans WHERE id = ? AND reseller_id IS NULL').get(id);
  if (!source) throw new HttpError(404, 'That platform plan was not found');
  return source;
}

/**
 * A reseller putting their own price on one of the platform's plans.
 *
 * This is what "edit" means for a reseller, and it is the only editing of the
 * shelf they get. The platform decides what a plan *is* -- its name, how many
 * lines it carries, and what a seat costs the reseller. The reseller decides
 * what they charge for it and keeps the difference. Those are two different
 * people's decisions about two different numbers, and the reason a reseller
 * cannot reach the others is not tidiness: wholesale is what they owe the
 * platform, and an edit box around it is an edit box around their own bill.
 *
 * Stored as a plan of their own built on the platform's, which is the shape
 * the table already had for a reseller's plans -- so margin, invoicing and the
 * wholesale cascade all keep working with nothing taught about overrides.
 * Idempotent: pricing a plan twice moves the price rather than making a second
 * version of it.
 *
 * Anyone already subscribed to the platform plan stays on it at the platform's
 * price. Their subscription is what they were sold, and repricing the shelf is
 * not the moment to change what somebody is being charged -- moving them is an
 * act on that person, done under Service on their own row.
 */
router.post(
  '/plans/:id/resell',
  requireCapability('pricing'),
  wrap(async (req, res) => {
    const resellerId = req.scope.resellerId;
    if (req.scope.isSuper || !resellerId) {
      throw new HttpError(
        403,
        'Only a reseller prices a plan for their own book. The platform sets what a plan is and ' +
          'what it costs wholesale, which is what editing the plan itself changes.',
      );
    }
    const body = parse(
      z.object({ monthly_price_cents: z.coerce.number().min(0) }),
      req.body,
    );
    const source = sourcePlanFor(Number(req.params.id));
    assertAtOrAboveBuyPrice(resellerId, body.monthly_price_cents, source.wholesale_price_cents, source.name);

    const existing = db
      .prepare('SELECT * FROM plans WHERE reseller_id = ? AND source_plan_id = ?')
      .get(resellerId, source.id);

    if (existing) {
      db.prepare('UPDATE plans SET monthly_price_cents = ? WHERE id = ?')
        .run(body.monthly_price_cents, existing.id);
      audit(req, {
        action: 'plan.repriced',
        entity: 'plan',
        entityId: existing.id,
        detail: { from: existing.monthly_price_cents, to: body.monthly_price_cents, source_plan_id: source.id },
      });
      return res.json({ data: db.prepare('SELECT * FROM plans WHERE id = ?').get(existing.id) });
    }

    const info = db
      .prepare(
        // Everything but the price is the platform's answer, copied rather
        // than referenced so the reseller's row is a complete plan -- the same
        // as every other row in this table, which is what lets the rest of
        // billing stay ignorant of where it came from. The wholesale cascade
        // in PATCH /plans/:id keeps the cost half in step.
        `INSERT INTO plans (reseller_id, name, description, monthly_price_cents,
                            wholesale_price_cents, source_plan_id, max_extensions, status)
         VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(
        resellerId,
        source.name,
        source.description,
        body.monthly_price_cents,
        source.wholesale_price_cents,
        source.id,
        source.max_extensions,
        source.status,
      );
    audit(req, {
      action: 'plan.resold',
      entity: 'plan',
      entityId: info.lastInsertRowid,
      detail: { source_plan_id: source.id, monthly_price_cents: body.monthly_price_cents },
    });
    res.status(201).json({ data: db.prepare('SELECT * FROM plans WHERE id=?').get(info.lastInsertRowid) });
  }),
);

/**
 * Publishing a plan. The platform's act, and only theirs.
 *
 * The shelf is one shelf: every reseller sells the platform's plans, priced
 * for their own book. A reseller inventing a plan of their own would be
 * inventing something with no wholesale behind it -- there would be nothing it
 * cost, so nothing owed on it, and the margin shown against it would be the
 * whole price. Resellers price the shelf instead: POST /plans/:id/resell.
 *
 * Plans a reseller made before this rule are left alone. They have a source
 * plan and a real wholesale, so they bill correctly; taking them away would
 * cancel subscriptions that are being paid for.
 */
router.post(
  '/plans',
  requireCapability('pricing'),
  wrap(async (req, res) => {
    if (!req.scope.isSuper) {
      throw new HttpError(
        403,
        'Plans are published by the platform. To sell one, set your own price on it from the ' +
          'Plans page -- you keep the difference between that and what it costs you.',
      );
    }
    const body = parse(planSchema, req.body);
    // Only the platform publishes plans everyone can sell.
    const resellerId = body.reseller_id ?? null;
    // The platform sets wholesale; a reseller sets retail and keeps the
    // difference. So a reseller's plan takes its cost from the platform plan
    // it is built on, and never from the request -- a reseller who could name
    // their own cost could name zero, and on a markup agreement that is the
    // whole price kept and nothing owed.
    const source = resellerId ? sourcePlanFor(body.source_plan_id) : null;
    const wholesale = resellerId ? source.wholesale_price_cents : (body.wholesale_price_cents ?? 0);
    const info = db
      .prepare(
        `INSERT INTO plans (reseller_id, name, description, monthly_price_cents,
                            wholesale_price_cents, source_plan_id, max_extensions, status)
         VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(
        resellerId,
        body.name,
        body.description ?? '',
        body.monthly_price_cents,
        wholesale,
        source?.id ?? null,
        body.max_extensions,
        body.status ?? 'active',
      );
    const usage = USAGE_FIELDS.filter((k) => body[k] !== undefined);
    if (usage.length) {
      db.prepare(`UPDATE plans SET ${usage.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(
        ...usage.map((k) => (typeof body[k] === 'boolean' ? (body[k] ? 1 : 0) : body[k])),
        info.lastInsertRowid,
      );
    }
    audit(req, { action: 'plan.created', entity: 'plan', entityId: info.lastInsertRowid, detail: body });
    res.status(201).json({ data: db.prepare('SELECT * FROM plans WHERE id=?').get(info.lastInsertRowid) });
  }),
);

router.patch(
  '/plans/:id',
  requireCapability('pricing'),
  wrap(async (req, res) => {
    const plan = loadPlan(req);
    const body = parse(planSchema.partial(), req.body);

    // What a plan *is* stays the platform's answer, on a reseller's priced
    // version of it as much as on the platform's own row. A reseller raising
    // the line count would be selling more than they bought, and the platform
    // plan it is built on would go on charging them for the smaller one -- so
    // this is refused rather than clamped, because a plan that silently sold
    // fewer lines than the screen promised is the worse of the two failures.
    if (!req.scope.isSuper && plan.source_plan_id) {
      const source = db.prepare('SELECT * FROM plans WHERE id = ?').get(plan.source_plan_id);
      if (source && body.max_extensions !== undefined && body.max_extensions !== source.max_extensions) {
        throw new HttpError(
          422,
          `${source.name} carries ${source.max_extensions} line(s) per user, which is what the ` +
            'platform sells you. Your price is yours to set; what the plan includes is not.',
          { max_extensions: 'Set by the platform plan this is built on' },
        );
      }
    }

    // A reseller's own price for it, held to what it costs them under Co-Op.
    // Against the plan it is being moved onto, when that is changing too.
    if (!req.scope.isSuper && plan.reseller_id && body.monthly_price_cents !== undefined) {
      const buy = body.source_plan_id !== undefined ? sourcePlanFor(body.source_plan_id).wholesale_price_cents : plan.wholesale_price_cents;
      assertAtOrAboveBuyPrice(plan.reseller_id, body.monthly_price_cents, buy, plan.name);
    }

    // Dropped silently below, which is safe and says nothing. A reseller who
    // sent only this got "no updatable fields were provided" -- true of the
    // request and useless about the reason, when the reason is that wholesale
    // is what they owe the platform and is not theirs to set.
    if (body.wholesale_price_cents !== undefined && !req.scope.isSuper) {
      throw new HttpError(
        403,
        'Wholesale is what this plan costs you, and the platform sets it. Your own price is yours.',
        { wholesale_price_cents: 'Set by the platform' },
      );
    }

    // What usage costs is the platform's to set, on its own plans; a
    // reseller's priced version of one bills usage as the platform plan does.
    // Sent back unchanged, as a form that read the plan would, is not a change.
    // (The list shows a priced plan with its platform plan's terms, so those
    // are what "unchanged" is measured against.)
    const terms =
      plan.reseller_id && plan.source_plan_id
        ? db.prepare('SELECT * FROM plans WHERE id = ?').get(plan.source_plan_id) ?? plan
        : plan;
    if (!req.scope.isSuper && USAGE_FIELDS.some((k) => body[k] !== undefined && Number(body[k]) !== Number(terms[k]))) {
      throw new HttpError(
        403,
        'Whether a plan bills usage, and at what price, is set by the platform on its own plans. Your version of a plan follows it.',
        { usage_billed: 'Set by the platform' },
      );
    }

    const sets = [];
    const params = [];
    for (const [k, v] of Object.entries(body)) {
      if (v === undefined || k === 'reseller_id') continue;
      if (k === 'wholesale_price_cents' && !req.scope.isSuper) continue;
      if (USAGE_FIELDS.includes(k) && !req.scope.isSuper) continue;
      if (k === 'usage_billed') {
        sets.push('usage_billed = ?');
        params.push(v ? 1 : 0);
        continue;
      }
      if (k === 'source_plan_id') continue; // handled below, with its price
      sets.push(`${k} = ?`);
      params.push(v);
    }
    // Rebasing onto a different platform plan changes what this costs, so the
    // two move together. Anything else would leave a plan claiming a wholesale
    // its source does not charge.
    if (body.source_plan_id !== undefined && plan.reseller_id) {
      const source = sourcePlanFor(body.source_plan_id);
      sets.push('source_plan_id = ?', 'wholesale_price_cents = ?');
      params.push(source.id, source.wholesale_price_cents);
    }
    if (!sets.length) throw new HttpError(400, 'Nothing to change');
    params.push(plan.id);
    db.prepare(`UPDATE plans SET ${sets.join(', ')} WHERE id = ?`).run(...params);

    // A platform plan's wholesale is what every reseller plan built on it
    // pays. Changing it here and nowhere else would leave those plans on a
    // price the platform no longer charges, and their margin overstated by
    // the difference.
    if (!plan.reseller_id && body.wholesale_price_cents !== undefined && req.scope.isSuper) {
      const { changes } = db
        .prepare('UPDATE plans SET wholesale_price_cents = ? WHERE source_plan_id = ?')
        .run(body.wholesale_price_cents, plan.id);
      if (changes) {
        audit(req, {
          action: 'plan.wholesale_cascaded',
          entity: 'plan',
          entityId: plan.id,
          detail: { plans: changes, wholesale_price_cents: body.wholesale_price_cents },
        });
      }
    }
    audit(req, { action: 'plan.updated', entity: 'plan', entityId: plan.id, detail: body });
    res.json({ data: db.prepare('SELECT * FROM plans WHERE id=?').get(plan.id) });
  }),
);

router.delete(
  '/plans/:id',
  requireCapability('pricing'),
  wrap(async (req, res) => {
    const plan = loadPlan(req);
    const inUse = db.prepare('SELECT count(*) AS n FROM users WHERE plan_id = ?').get(plan.id).n;
    if (inUse) throw new HttpError(409, `${inUse} user(s) are still subscribed to this plan`);
    db.prepare('DELETE FROM plans WHERE id = ?').run(plan.id);
    audit(req, { action: 'plan.deleted', entity: 'plan', entityId: plan.id });
    res.json({ ok: true });
  }),
);

function loadPlan(req) {
  const plan = db.prepare('SELECT * FROM plans WHERE id = ?').get(Number(req.params.id));
  if (!plan) throw new HttpError(404, 'Plan not found');
  if (req.scope.isSuper) return plan;
  if (plan.reseller_id === req.scope.resellerId) return plan;
  throw new HttpError(403, 'Platform plans can only be changed by the platform operator');
}

// -------------------------------------------------------- reseller plans ---

/**
 * The agreements a reseller can be on -- how they earn, not what they sell.
 * Resellers may read the catalogue (they need to see their own terms); only
 * the platform writes it.
 */
router.get(
  '/reseller-plans',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const rows = db
      .prepare(
        `SELECT rp.*, (SELECT count(*) FROM resellers r WHERE r.reseller_plan_id = rp.id) AS reseller_count
           FROM reseller_plans rp
          -- A deliberate order, because the first is what a new reseller
          -- defaults to: Co-Op, which is how the platform sells through
          -- resellers. Flat margin needs a figure agreed with the reseller,
          -- so it is the worst thing to land on by accident.
          ORDER BY CASE rp.model
                     WHEN 'coop' THEN 0
                     WHEN 'revshare' THEN 1
                     WHEN 'markup' THEN 2
                     WHEN 'fixed_margin' THEN 3
                     ELSE 4
                   END, rp.name`,
      )
      .all();
    res.json({ data: rows });
  }),
);

/** What this reseller is on and what it earns them this month. */
router.get(
  '/reseller-earnings',
  requireCapability('pricing'),
  wrap(async (req, res) => {
    const id = req.scope.isSuper && req.query.resellerId ? Number(req.query.resellerId) : req.scope.resellerId;
    if (!id) throw new HttpError(400, 'Choose a reseller first');
    req.scope.assertReseller(id);
    res.json({ data: resellerEarnings(id) });
  }),
);

/**
 * The agreements are fixed, so there is nothing here to create or edit.
 *
 * They are seeded by the migration and read above. Adding a fourth way for
 * the platform to pay resellers is a commercial decision that changes what
 * gets paid out on every existing account -- it belongs in a deploy, beside
 * the arithmetic in earningsOn(), not behind a form where a mis-typed rate
 * silently re-prices the whole book.
 *
 * The one number that does vary is a flat-margin reseller's per-user amount,
 * and that is negotiated per reseller, so it lives on the reseller row.
 */

// --------------------------------------------------------------- invoices ---

/** Which invoices a caller may read, narrowed by what the page asks for: the list's rule, and the spreadsheet's. */
function invoiceFilter(req) {
  const { sql, params } = req.scope.tenantFilter('i.tenant_id');
  const extra = [];
  const extraParams = [];
  if (req.query.tenantId) {
    req.scope.assertTenant(req.query.tenantId);
    extra.push('i.tenant_id = ?');
    extraParams.push(Number(req.query.tenantId));
  }
  if (req.query.status) (extra.push('i.status = ?'), extraParams.push(req.query.status));
  return { sql, params, extra, extraParams };
}

/**
 * The invoices the list shows, as a spreadsheet: the same filters and the
 * same rule about whose, and all of them rather than the newest 200. What an
 * account may read is its own bill -- nothing here says what a line costs
 * the platform or the reseller, for anybody.
 */
router.get(
  '/invoices.csv',
  wrap(async (req, res) => {
    const { sql, params, extra, extraParams } = invoiceFilter(req);
    const staff = !req.scope.isCustomer;
    const rows = db
      .prepare(
        `SELECT i.*, t.name AS tenant_name, r.name AS reseller_name,
                (SELECT coalesce(sum(p.amount_cents),0) FROM payments p
                  WHERE p.invoice_id = i.id AND p.status='succeeded') AS paid_cents
           FROM invoices i
           JOIN tenants t   ON t.id = i.tenant_id
           JOIN resellers r ON r.id = i.reseller_id
          WHERE ${sql} ${extra.length ? 'AND ' + extra.join(' AND ') : ''}
          ORDER BY i.period_start DESC, i.id DESC`,
      )
      .all(...params, ...extraParams);
    const usd = (cents) => (cents / 100).toFixed(2);
    const lines = [csvRow([
      'Invoice', ...(staff ? ['Account', 'Reseller'] : []), 'Period from', 'Period to', 'Issued', 'Due', 'Status', 'Paid on',
      'Before tax (USD)', 'Tax (USD)', 'Total (USD)', 'Paid (USD)', 'Balance (USD)',
    ])];
    for (const i of rows) {
      lines.push(csvRow([
        i.number, ...(staff ? [i.tenant_name, i.reseller_name] : []), i.period_start, i.period_end, i.issued_at, i.due_date,
        i.status, String(i.paid_at ?? '').slice(0, 10),
        usd(i.subtotal_cents), usd(i.tax_cents), usd(i.total_cents), usd(i.paid_cents),
        // Nothing is owed on a void invoice, whatever it came to.
        usd(i.status === 'void' ? 0 : Math.max(0, i.total_cents - i.paid_cents)),
      ]));
    }
    audit(req, {
      action: 'invoices.exported',
      entity: 'invoice',
      tenantId: req.query.tenantId ? Number(req.query.tenantId) : req.scope.tenantId,
      detail: { rows: rows.length, status: String(req.query.status ?? '').slice(0, 20) },
    });
    res
      .type('text/csv; charset=utf-8')
      .set('content-disposition', `attachment; filename="invoices-${new Date().toISOString().slice(0, 10)}.csv"`)
      .set('cache-control', 'no-store')
      .send(`${lines.join('\r\n')}\r\n`);
  }),
);

router.get(
  '/invoices',
  wrap(async (req, res) => {
    const { sql, params, extra, extraParams } = invoiceFilter(req);

    const rows = db
      .prepare(
        `SELECT i.*, t.name AS tenant_name, r.name AS reseller_name,
                (SELECT coalesce(sum(p.amount_cents),0) FROM payments p
                  WHERE p.invoice_id = i.id AND p.status='succeeded') AS paid_cents
           FROM invoices i
           JOIN tenants t   ON t.id = i.tenant_id
           JOIN resellers r ON r.id = i.reseller_id
          WHERE ${sql} ${extra.length ? 'AND ' + extra.join(' AND ') : ''}
          ORDER BY i.period_start DESC, i.id DESC
          LIMIT 200`,
      )
      .all(...params, ...extraParams);
    res.json({ data: rows });
  }),
);

router.get(
  '/invoices/:id',
  wrap(async (req, res) => {
    const invoice = loadInvoice(req);
    // An item's buy price follows the same rule as a charge's (chargeFor), and
    // the account is told who it is billed by, not their terms or its own
    // settings.
    const items = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ?').all(invoice.id).map((i) => chargeFor(req, i));
    const payments = db.prepare('SELECT * FROM payments WHERE invoice_id = ?').all(invoice.id);
    const own = req.scope.isCustomer;
    const tenant = db
      .prepare(`SELECT ${own ? 'id, name, slug, status, billing_email, phone, address, timezone' : '*'} FROM tenants WHERE id = ?`)
      .get(invoice.tenant_id);
    const reseller = db
      .prepare(`SELECT ${own ? 'id, name, slug, brand_name, brand_color, support_email, support_phone' : '*'} FROM resellers WHERE id = ?`)
      .get(invoice.reseller_id);
    // The taxes and surcharges as they were charged, line by line. Empty on
    // an invoice from before they were itemised, which shows its one figure.
    const surcharges = invoiceSurcharges(invoice.id);
    // Whose invoice it is: the platform's, or a wholesale reseller's own --
    // the same name its email carries.
    const billed_by = brandForTenant(invoice.tenant_id).brand.name;
    // How many calls and minute records its usage lines were made of (their
    // CSV is /invoices/:id/usage.csv), and the account's credit still to be
    // used, for the button that applies it.
    const usage_records = db.prepare('SELECT count(*) AS n FROM invoice_usage WHERE invoice_id = ?').get(invoice.id).n;
    const credit_cents = creditBalance(invoice.tenant_id);
    // Money recorded on it before payments kept what a bill did not need:
    // still there, doing nothing, for whoever bills the account to rescue.
    const stranded_cents = strandedOn(invoice);
    res.json({ data: { ...invoice, items, surcharges, payments, tenant: withoutPolyProfile(req, tenant), reseller, billed_by, usage_records, credit_cents, stranded_cents } });
  }),
);

/**
 * Billing by hand, for one account or the whole visible book.
 *
 * With no period named, each account is billed for the period it is in --
 * the one its own billing day began. That is what the automatic run does on
 * the day; this does it now, for an account whose first bill should not wait
 * until morning, or to put back an invoice that was deleted. With a period
 * named, every account is billed for a month from that date.
 *
 * An account whose period already has an invoice is reported as already
 * billed, not as generated.
 */
router.post(
  '/invoices/generate',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const body = parse(
      z.object({
        tenant_id: z.coerce.number().optional(),
        period_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        status: z.enum(['open', 'draft']).optional(),
      }),
      req.body ?? {},
    );
    if (body.period_start && Number.isNaN(Date.parse(`${body.period_start}T00:00:00Z`))) {
      throw new HttpError(422, 'That is not a date', { period_start: 'Not a date' });
    }
    const targets = body.tenant_id ? [req.scope.assertTenant(body.tenant_id).id] : req.scope.tenantIds();
    // Under Co-Op the platform bills. One account asked for by name is
    // refused outright; a run of the whole book by a reseller whose book is
    // Co-Op is refused the same way, not quietly turned into a run of nothing.
    for (const id of body.tenant_id ? targets : targets.slice(0, 1)) assertMayBill(req, id);
    const account = db.prepare('SELECT name, status FROM tenants WHERE id = ?');

    const created = [];
    const existing = [];
    const skipped = [];
    for (const id of targets) {
      const { name = '', status = '' } = account.get(id) ?? {};
      // "Every account" means every account in service, as it does for the
      // automatic run: a suspended account or one on trial is billed when
      // somebody chooses it, not swept up with the rest.
      if (!body.tenant_id && status !== 'active') {
        skipped.push({ tenant_id: id, name, reason: `${name} is ${status === 'trial' ? 'on trial' : status} — choose it by name to bill it` });
        continue;
      }
      try {
        const run = billAccount(id, { periodStart: body.period_start, status: body.status ?? 'open' });
        (run.created ? created : existing).push({ ...run.invoice, tenant_name: name });
      } catch (err) {
        skipped.push({ tenant_id: id, name, reason: err.message });
      }
    }
    audit(req, {
      action: 'invoice.batch_generated',
      entity: 'invoice',
      tenantId: body.tenant_id ?? null,
      detail: {
        period: body.period_start ?? "each account's current period",
        created: created.map((i) => i.number),
        already_billed: existing.length,
        skipped: skipped.length,
      },
    });
    res.json({ data: { period: body.period_start ?? null, created, existing, skipped } });
  }),
);

/**
 * When each account is billed: its day, the period it is in, whether that
 * period has an invoice, and when the automatic run next acts on it.
 */
router.get(
  '/schedule',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const { sql, params } = req.scope.tenantFilter('t.id');
    const rows = db.prepare(`SELECT t.* FROM tenants t WHERE ${sql} ORDER BY t.name`).all(...params);
    const billed = new Set(db.prepare("SELECT DISTINCT tenant_id FROM invoices WHERE status NOT IN ('draft','void')").all().map((r) => r.tenant_id));
    res.json({
      data: rows.map((t) => ({
        name: t.name, status: t.status, ...billingSchedule(t),
        // The state whose tax nobody has checked, on an account that has
        // never had a bill: said before the first one and not on every one.
        first_bill_tax_unchecked: (billed.has(t.id) ? null : taxCheck(t))?.checked === false ? taxCheck(t).state_name : null,
      })),
    });
  }),
);

/** Issues a draft, or several: each becomes a bill its account owes. */
router.post(
  '/invoices/issue',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const { ids } = parse(z.object({ ids: z.array(z.coerce.number().int()).min(1).max(500) }), req.body);
    const issued = [];
    const refused = [];
    for (const id of ids) {
      try {
        const invoice = loadInvoiceById(req, id);
        assertMayBill(req, invoice.tenant_id);
        const now = issueInvoice(invoice.id);
        issued.push(now.number);
        audit(req, { action: 'invoice.issued', entity: 'invoice', entityId: invoice.id, tenantId: invoice.tenant_id, detail: { number: invoice.number } });
      } catch (err) {
        refused.push({ id, reason: err.message });
      }
    }
    res.json({ data: { issued, refused } });
  }),
);

/**
 * Deletes invoices made by accident -- one, or a whole mistaken run.
 *
 * Each is refused on its own if it has a payment against it, so one settled
 * invoice in a selection does not stop the rest. What was deleted goes to
 * the audit log in full: number, account, period and amount are the only
 * record left that it existed.
 */
router.post(
  '/invoices/delete',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const { ids } = parse(z.object({ ids: z.array(z.coerce.number().int()).min(1).max(500) }), req.body);
    const deleted = [];
    const refused = [];
    for (const id of ids) {
      try {
        const invoice = loadInvoiceById(req, id);
        assertMayBill(req, invoice.tenant_id);
        deleteInvoice(invoice.id);
        deleted.push(invoice.number);
        auditDeleted(req, invoice);
      } catch (err) {
        refused.push({ id, reason: err.message });
      }
    }
    res.json({ data: { deleted, refused } });
  }),
);

router.delete(
  '/invoices/:id',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const invoice = loadInvoice(req);
    assertMayBill(req, invoice.tenant_id);
    deleteInvoice(invoice.id);
    auditDeleted(req, invoice);
    res.json({ ok: true });
  }),
);

function auditDeleted(req, invoice) {
  audit(req, {
    action: 'invoice.deleted',
    entity: 'invoice',
    entityId: invoice.id,
    tenantId: invoice.tenant_id,
    detail: {
      number: invoice.number,
      status: invoice.status,
      period_start: invoice.period_start,
      period_end: invoice.period_end,
      subtotal_cents: invoice.subtotal_cents,
      tax_cents: invoice.tax_cents,
      total_cents: invoice.total_cents,
      issued_at: invoice.issued_at,
    },
  });
}

// ------------------------------------------------------- reseller payouts ---

/**
 * What a Co-Op reseller has earned and been paid.
 *
 * A reseller sees their own. The platform sees one reseller's when it is
 * inside that reseller (or names one), and otherwise everybody's: who is
 * owed what, and which statements are waiting to be paid.
 */
router.get(
  '/payouts',
  requireCapability('pricing'),
  wrap(async (req, res) => {
    const asked = optionalId().parse(req.query.resellerId);
    if (req.scope.isSuper && !asked && !req.scope.resellerId) {
      return res.json({ data: { overview: payoutsOverview() } });
    }
    const reseller = req.scope.assertReseller(req.scope.isSuper ? (asked ?? req.scope.resellerId) : req.scope.resellerId);
    res.json({ data: payoutsFor(reseller.id) });
  }),
);

router.get(
  '/payouts/statements/:id',
  requireCapability('pricing'),
  wrap(async (req, res) => {
    const statement = statementWithLines(req.params.id);
    // Not found, not forbidden: whether another reseller has a statement
    // with this number is theirs to know.
    try {
      req.scope.assertReseller(statement.reseller_id);
    } catch {
      throw new HttpError(404, 'Statement not found');
    }
    res.json({ data: statement });
  }),
);

/**
 * Cuts statements now, for the operator who is paying somebody before the
 * end of the month. The automatic run does this on the last day; this is
 * the same thing on another day, and it still pays nothing under the
 * minimum.
 */
router.post(
  '/payouts/run',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const { reseller_id } = parse(z.object({ reseller_id: optionalId() }), req.body ?? {});
    if (reseller_id) req.scope.assertReseller(reseller_id);
    const cut = cutStatements({ force: true, resellerId: reseller_id });
    for (const s of cut) {
      audit(req, { action: 'payout.statement_cut', entity: 'reseller_statement', entityId: s.id, detail: { number: s.number, reseller_id: s.reseller_id, total_cents: s.total_cents, by: 'hand' } });
    }
    // Emailed to the resellers who get them. Not waited for: the statements
    // are cut, and an email that could not go is tried again within the hour.
    if (cut.length) runResellerNotices().catch((err) => console.error(`[payouts] reseller notices failed: ${err.message}`));
    res.json({ data: { cut } });
  }),
);

/** Records that a statement was paid. The money itself moved at the bank. */
router.post(
  '/payouts/statements/:id/paid',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const { reference, another_way } = parse(z.object({ reference: z.string().max(200).optional(), another_way: z.boolean().optional() }), req.body ?? {});
    const statement = markStatementPaid(req.params.id, { reference: reference ?? '', by: req.user.name || req.user.email, another_way });
    audit(req, {
      action: 'payout.statement_paid',
      entity: 'reseller_statement',
      entityId: statement.id,
      detail: { number: statement.number, reseller_id: statement.reseller_id, total_cents: statement.total_cents, reference: statement.paid_reference, ...(another_way ? { while_details_on_hold: 'paid another way' } : {}) },
    });
    res.json({ data: statement });
  }),
);

// ---------------------------------------------------------- card payments ---

/** The portal's own address, for the page a processor sends people back to. */
const originOf = (req) => `${req.protocol}://${req.get('host')}`;

/** A refusal from the processor, as something a screen can show. */
function asHttp(err, what) {
  if (err instanceof ProcessorError) {
    return new HttpError(err.retryable ? 502 : 409, `${what}: ${err.message}`);
  }
  return err;
}

/**
 * Whether cards can be taken, and how this account pays: its card on file
 * and whether it is on autopay. What is misconfigured is the operator's to
 * read, not a customer's.
 */
router.get(
  '/card-payments',
  wrap(async (req, res) => {
    const status = processorStatus();
    const hasAccount = req.scope.isCustomer || req.query.tenantId;
    const tenant = hasAccount ? req.scope.resolveTenant(req) : null;
    const card = tenant ? cardOnFile(tenant.id) : null;
    res.json({
      data: {
        enabled: status.enabled,
        test_mode: status.test_mode,
        retry_days: status.retry_days,
        ...(req.scope.isSuper ? { provider: status.provider, webhook: status.webhook, problems: status.problems } : {}),
        ...(tenant
          ? {
              autopay: Boolean(tenant.autopay),
              autopay_since: tenant.autopay_since ?? null,
              card: card ? { id: card.id, brand: card.brand, last4: card.last4, exp_month: card.exp_month, exp_year: card.exp_year } : null,
            }
          : {}),
      },
    });
  }),
);

/**
 * Opens the processor's page to pay an invoice. The account's own
 * administrators can, as well as whoever bills them: unlike recording a
 * payment, this moves money, so there is nothing for anybody to claim.
 */
router.post(
  '/invoices/:id/checkout',
  wrap(async (req, res) => {
    const invoice = loadInvoice(req);
    if (req.scope.isCustomer) requireCustomerAdmin(req);
    const { return_path } = parse(z.object({ return_path: z.string().max(300).optional() }), req.body ?? {});
    try {
      const page = await startInvoiceCheckout(invoice.id, { base: originOf(req), returnPath: return_path });
      audit(req, { action: 'invoice.payment_started', entity: 'invoice', entityId: invoice.id, tenantId: invoice.tenant_id, detail: { number: invoice.number, amount_cents: page.amount_cents } });
      res.json({ data: page });
    } catch (err) {
      throw asHttp(err, 'The payment page could not be opened');
    }
  }),
);

/** Opens the processor's page to save a card. Nothing is charged. */
router.post(
  '/payment-methods/setup',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    if (req.scope.isCustomer) requireCustomerAdmin(req);
    const body = parse(z.object({ return_path: z.string().max(300).optional(), autopay: z.coerce.boolean().optional() }), req.body ?? {});
    try {
      const page = await startCardSetup(tenant.id, { base: originOf(req), returnPath: body.return_path, autopay: Boolean(body.autopay) });
      audit(req, { action: 'payment_method.setup_started', entity: 'payment_method', tenantId: tenant.id, detail: { autopay: Boolean(body.autopay) } });
      res.json({ data: page });
    } catch (err) {
      throw asHttp(err, 'The card page could not be opened');
    }
  }),
);

/**
 * The customer is back from the processor's page: record what happened
 * there. The account it was for is read from the processor, and whoever is
 * asking must be allowed to act for that account -- a session id from
 * another account's payment tells its asker nothing.
 */
router.post(
  '/checkout/confirm',
  wrap(async (req, res) => {
    const { session_id } = parse(z.object({ session_id: z.string().min(8).max(200) }), req.body);
    try {
      const outcome = await confirmCheckout(session_id, { allow: (tenantId) => req.scope.assertTenant(tenantId) });
      if (outcome.done && outcome.kind === 'payment' && outcome.applied) {
        audit(req, { action: 'invoice.paid', entity: 'invoice', entityId: outcome.invoice_id ?? '', tenantId: outcome.tenant_id, detail: { number: outcome.number, amount_cents: outcome.amount_cents, by: 'card, on the payment page' } });
      } else if (outcome.done && outcome.kind === 'card') {
        audit(req, { action: 'payment_method.added', entity: 'payment_method', tenantId: outcome.tenant_id, detail: { brand: outcome.brand, last4: outcome.last4, autopay: outcome.autopay } });
      } else {
        req.audited = true; // Nothing changed: there is nothing to record.
      }
      res.json({ data: outcome });
    } catch (err) {
      throw asHttp(err, 'The payment could not be confirmed');
    }
  }),
);

/**
 * Autopay: the account's consent to have its card charged for each invoice.
 * Theirs to give or withdraw, and their provider's to set with it.
 */
router.put(
  '/autopay',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    if (req.scope.isCustomer) requireCustomerAdmin(req);
    const { enabled } = parse(z.object({ enabled: z.coerce.boolean() }), req.body);
    const now = setAutopay(tenant.id, enabled);
    audit(req, { action: enabled ? 'autopay.enabled' : 'autopay.disabled', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id });
    res.json({ data: now });
  }),
);

/** Charges the card on file for an invoice, now. Whoever bills the account. */
router.post(
  '/invoices/:id/charge',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const invoice = loadInvoice(req);
    assertMayBill(req, invoice.tenant_id);
    let result;
    try {
      result = await chargeInvoice(invoice.id);
    } catch (err) {
      throw asHttp(err, 'The card was not charged');
    }
    audit(req, {
      action: result.ok ? 'invoice.paid' : 'invoice.charge_failed',
      entity: 'invoice',
      entityId: invoice.id,
      tenantId: invoice.tenant_id,
      detail: { number: invoice.number, by: 'card on file', ...(result.ok ? { amount_cents: result.amount_cents } : { error: result.error }) },
    });
    if (!result.ok) throw new HttpError(result.transient ? 502 : 409, `The card was not charged: ${result.error}`);
    res.json({ data: result.invoice });
  }),
);

/** Emails an invoice to its account, now rather than with the next run. */
router.post(
  '/invoices/:id/send',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const invoice = loadInvoice(req);
    assertMayBill(req, invoice.tenant_id);
    if (invoice.status === 'draft' || invoice.status === 'void') {
      throw new HttpError(409, `${invoice.number} is ${invoice.status === 'draft' ? 'a draft — issue it first' : 'void'}`);
    }
    const result = await sendInvoice(invoice.id, { paid: invoice.status === 'paid' });
    audit(req, { action: 'invoice.emailed', entity: 'invoice', entityId: invoice.id, tenantId: invoice.tenant_id, detail: { number: invoice.number, sent: result.sent, reason: result.reason ?? '' } });
    if (!result.sent) {
      throw new HttpError(409, result.reason === 'no billing address' ? 'The account has no billing email to send it to' : `It was not sent: ${result.reason}`);
    }
    res.json({ data: { sent: true } });
  }),
);

/**
 * Refunds a card payment, in full or in part. The platform's alone: the
 * money comes out of the platform's account at the processor.
 */
router.post(
  '/payments/:id/refund',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const payment = db.prepare('SELECT * FROM payments WHERE id = ?').get(Number(req.params.id));
    if (!payment) throw new HttpError(404, 'Payment not found');
    req.scope.assertTenant(payment.tenant_id);
    const { amount_cents } = parse(z.object({ amount_cents: z.coerce.number().int().min(1).optional() }), req.body ?? {});
    const done = await refundPayment(payment.id, { amountCents: amount_cents });
    audit(req, {
      action: 'payment.refunded',
      entity: 'payment',
      entityId: payment.id,
      tenantId: payment.tenant_id,
      detail: { amount_cents: done.amount_cents, invoice_id: payment.invoice_id, refund: done.refund_id },
    });
    res.json({ data: done });
  }),
);

const paymentSchema = z.object({
  amount_cents: z.coerce.number().int('Enter the amount in whole cents').min(1).optional(),
  // How the money came: a card run through a terminal, a bank transfer, a
  // cheque, cash. 'credit' is kept for what already sends it; account credit
  // is applied with /invoices/:id/apply-credit, which says which credit.
  method: z.enum(['card', 'ach', 'transfer', 'check', 'cash', 'other', 'credit']).optional(),
  payment_method_id: z.coerce.number().optional(),
  // What finds the money at the bank: the cheque number, the transfer's id.
  reference: z.string().trim().max(200, 'Keep the reference under 200 characters').optional(),
});

/**
 * Records a payment against an invoice. The operator's act, not the customer's.
 *
 * This route does not charge anything. There is no processor behind it: it
 * writes a payments row and, when the invoice is covered, marks it paid. So
 * what it records is money that arrived some other way -- a transfer, a cheque,
 * a card run through a terminal -- and only somebody who can see that the money
 * arrived may record it.
 *
 * It used to admit customer administrators, on the reading that a customer pays
 * their own bill. With a real processor that would be right. Without one it
 * meant a customer could open their own overdue invoice, press a button
 * labelled "Pay", and have the portal mark it settled and thank them -- no
 * money, no record anywhere of a real transaction, and an arrears report that
 * had just been told a debt was cleared by the person who owed it.
 *
 * Customers can still see every invoice and what is outstanding. Paying is a
 * conversation with whoever bills them.
 *
 * More than the invoice comes to is taken: customers round up and pay ahead.
 * All of it is recorded, and what the invoice does not need becomes the
 * account's credit (`credited_cents` in the answer says how much), used at
 * once on anything else owed and otherwise on the next invoice.
 */
router.post(
  '/invoices/:id/pay',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const invoice = loadInvoice(req);
    assertMayBill(req, invoice.tenant_id);
    const body = parse(paymentSchema, req.body ?? {});

    // The reference the person typed. Without one, what this always stored:
    // the card on file's name, or a made-up id -- so a caller that sends
    // neither gets the same answer it always did.
    let reference = body.reference ?? '';
    if (!reference && body.payment_method_id) {
      const pm = db
        .prepare('SELECT * FROM payment_methods WHERE id = ? AND tenant_id = ?')
        .get(body.payment_method_id, invoice.tenant_id);
      if (!pm) throw new HttpError(404, 'Payment method not found');
      reference = `${pm.brand} ****${pm.last4}`;
    }

    const updated = payInvoice(invoice.id, {
      amountCents: body.amount_cents,
      method: body.method ?? 'card',
      reference,
    });
    audit(req, {
      action: 'invoice.paid',
      entity: 'invoice',
      entityId: invoice.id,
      tenantId: invoice.tenant_id,
      detail: {
        amount_cents: body.amount_cents ?? invoice.total_cents,
        method: body.method ?? 'card',
        ...(body.reference ? { reference: body.reference } : {}),
        ...(updated.credited_cents ? { credited_cents: updated.credited_cents } : {}),
      },
    });
    // Calling restricted for non-payment comes back the moment it is paid,
    // rather than at the next hourly run.
    liftIfPaid(invoice.tenant_id, { req });
    res.json({ data: updated });
  }),
);

router.post(
  '/invoices/:id/void',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const invoice = loadInvoice(req);
    assertMayBill(req, invoice.tenant_id);
    // What was paid on it is kept: credit goes back where it came from, and
    // money becomes the account's credit.
    const done = voidInvoice(invoice.id);
    audit(req, {
      action: 'invoice.voided',
      entity: 'invoice',
      entityId: invoice.id,
      tenantId: invoice.tenant_id,
      ...(done.credit_returned_cents || done.payment_credited_cents
        ? {
            detail: {
              ...(done.credit_returned_cents ? { credit_returned_cents: done.credit_returned_cents } : {}),
              ...(done.payment_credited_cents ? { payment_credited_cents: done.payment_credited_cents } : {}),
            },
          }
        : {}),
    });
    // Nothing is owed on a void invoice, so a restriction the collections
    // run made for it goes with it.
    liftIfPaid(invoice.tenant_id, { req });
    res.json({
      data: {
        ...done.invoice,
        ...(done.payment_credited_cents ? { credited_cents: done.payment_credited_cents } : {}),
      },
    });
  }),
);

/**
 * Keeps, as the account's credit, money recorded on an invoice that did not
 * need it: an overpayment, or a payment on an invoice since voided.
 *
 * Payments and voiding do this themselves now. This is for what was recorded
 * before they did, and it is a button rather than something an update does by
 * itself: whoever bills the account may have settled it another way since, and
 * credit appearing on its own would then be given twice.
 */
router.post(
  '/invoices/:id/keep-as-credit',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const invoice = loadInvoice(req);
    assertMayBill(req, invoice.tenant_id);
    const done = keepStranded(invoice);
    audit(req, {
      action: 'credit.kept',
      entity: 'invoice',
      entityId: invoice.id,
      tenantId: invoice.tenant_id,
      detail: { number: invoice.number, amount_cents: done.credited_cents, used: done.used },
    });
    liftIfPaid(invoice.tenant_id, { req });
    res.json({ data: { ...db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoice.id), ...done } });
  }),
);

// ---------------------------------------------- charges, credits, usage ---

/**
 * Who may put money on an account's bill or take it off: whoever bills it.
 *
 * The same people who record its payments and void its invoices -- the
 * platform, and a reseller for its own customers -- and, like quoting, only
 * a login with pricing access. Never the account itself: a customer able to
 * credit their own account would be paying their bill with a button. Under
 * Co-Op the platform bills, so a Co-Op reseller is refused here as they are
 * for every other change to the books their pay is worked out from.
 */
const mayChangeBill = [requireRole('reseller_admin'), requireCapability('pricing')];

/** An account that can be given a new charge or credit: one that will be billed again. */
function billableAccount(req, tenantId) {
  const tenant = req.scope.assertTenant(tenantId);
  assertMayBill(req, tenant.id);
  if (tenant.status === 'cancelled') {
    throw new HttpError(409, `${tenant.name} is cancelled, so it will not be invoiced again. Reactivate it first.`);
  }
  return tenant;
}

/** An account's one-time charges: waiting for the next invoice, and billed. */
router.get(
  '/charges',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    res.json({ data: chargesFor(tenant.id).map((c) => chargeFor(req, c)) });
  }),
);

/**
 * A charge as this caller may see it. What a charge is worth to the platform
 * is a reseller's cost, so it follows the pricing permission, as a plan's
 * wholesale price does.
 */
function chargeFor(req, charge) {
  if (!req.scope.isCustomer && can(req.user, 'pricing')) return charge;
  const { wholesale_cents, ...rest } = charge;
  return rest;
}

const chargeSchema = z.object({
  tenant_id: z.coerce.number().int(),
  description: z.string().trim().min(2, 'Say what the charge is for').max(200, 'Keep the description under 200 characters'),
  unit_cents: z.coerce.number().int('Enter the amount in whole cents').min(1, 'Enter an amount').max(10_000_000),
  quantity: z.coerce.number().int('Enter a whole number').min(1).max(10_000).optional(),
  taxable: z.boolean().optional(),
  // What the whole charge is worth to the platform, for a Co-Op reseller's
  // margin. The platform's to say; see below.
  wholesale_cents: z.coerce.number().int().min(0).optional(),
});

/**
 * Adds a one-time charge to an account's next invoice.
 *
 * Whose money it is decides its wholesale value. A reseller charging their
 * own customer -- an installation they did -- keeps all of it. The platform
 * charging one keeps all of it too unless it says how much is the
 * reseller's, by giving a smaller wholesale value; a charge the platform adds
 * does not quietly hand a Co-Op reseller its whole amount.
 */
router.post(
  '/charges',
  ...mayChangeBill,
  wrap(async (req, res) => {
    const body = parse(chargeSchema, req.body);
    const tenant = billableAccount(req, body.tenant_id);
    const quantity = body.quantity ?? 1;
    const total = quantity * body.unit_cents;
    if (body.wholesale_cents !== undefined && !req.scope.isSuper) {
      throw new HttpError(403, 'What a charge is worth to the platform is set by the platform. Your charges are yours in full.', {
        wholesale_cents: 'Set by the platform',
      });
    }
    if (body.wholesale_cents !== undefined && body.wholesale_cents > total) {
      throw new HttpError(422, 'The platform’s share cannot be more than the charge', { wholesale_cents: 'At most the whole charge' });
    }
    const wholesale = req.scope.isSuper ? (body.wholesale_cents ?? total) : 0;
    const charge = addCharge(tenant.id, {
      description: body.description,
      quantity,
      unitCents: body.unit_cents,
      taxable: body.taxable ?? true,
      wholesaleCents: wholesale,
      by: req.user.email,
    });
    audit(req, {
      action: 'charge.added',
      entity: 'billing_charge',
      entityId: charge.id,
      tenantId: tenant.id,
      detail: { description: charge.description, quantity, unit_cents: charge.unit_cents, taxable: Boolean(charge.taxable), wholesale_cents: wholesale },
    });
    // In the same shape the list gives it.
    res.status(201).json({ data: chargesFor(tenant.id).find((c) => c.id === charge.id) ?? charge });
  }),
);

/** Removes a charge that is still waiting. One already on an invoice stays. */
router.delete(
  '/charges/:id',
  ...mayChangeBill,
  wrap(async (req, res) => {
    const charge = db.prepare('SELECT * FROM billing_charges WHERE id = ?').get(Number(req.params.id));
    if (!charge) throw new HttpError(404, 'Charge not found');
    try {
      req.scope.assertTenant(charge.tenant_id);
    } catch {
      throw new HttpError(404, 'Charge not found');
    }
    assertMayBill(req, charge.tenant_id);
    removeCharge(charge.id);
    audit(req, {
      action: 'charge.removed',
      entity: 'billing_charge',
      entityId: charge.id,
      tenantId: charge.tenant_id,
      detail: { description: charge.description, quantity: charge.quantity, unit_cents: charge.unit_cents },
    });
    res.json({ ok: true });
  }),
);

/**
 * A credit as this caller may see it. Who paid for one, and what it takes off
 * the buy price, are between the platform and the reseller, so the account is
 * given named fields rather than what is left after taking some away. The buy
 * price is for working out the next invoice and is nobody's to read here.
 */
function creditFor(req, credit) {
  if (req.scope.isCustomer) {
    const { id, reason, amount_cents, used_cents, remaining_cents, returned_cents, undone_cents, created_at } = credit;
    return {
      id, reason, amount_cents, used_cents, remaining_cents, created_at,
      // Only where there is some: every other credit reads as it always did.
      ...(returned_cents ? { returned_cents } : {}),
      ...(undone_cents ? { undone_cents } : {}),
    };
  }
  const { buy_cents, ...rest } = credit;
  return rest;
}

/** An account's credits, each with what is left, and the total still to use. */
router.get(
  '/credits',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const credits = creditsFor(tenant.id);
    res.json({
      data: {
        credits: credits.map((c) => creditFor(req, c)),
        balance_cents: credits.reduce((t, c) => t + c.remaining_cents, 0),
        // What was sent back to them, for whoever records it.
        ...(req.scope.isCustomer ? {} : { returns: returnsFor(tenant.id) }),
      },
    });
  }),
);

/**
 * Gives an account credit. It comes off the next invoice, or is applied to
 * one already issued from that invoice. Who gave it is who pays for it: the
 * platform's credit leaves a Co-Op reseller's margin alone, a reseller's
 * comes out of theirs.
 */
router.post(
  '/credits',
  ...mayChangeBill,
  wrap(async (req, res) => {
    const body = parse(
      z.object({
        tenant_id: z.coerce.number().int(),
        amount_cents: z.coerce.number().int('Enter the amount in whole cents').min(1, 'Enter an amount').max(10_000_000),
        reason: z.string().trim().min(2, 'Say why the credit is given — the customer reads it on their invoice').max(200),
      }),
      req.body,
    );
    const tenant = billableAccount(req, body.tenant_id);
    const credit = issueCredit(tenant.id, {
      amountCents: body.amount_cents,
      reason: body.reason,
      fundedBy: req.scope.isSuper ? 'platform' : 'reseller',
      by: req.user.email,
    });
    audit(req, {
      action: 'credit.issued',
      entity: 'account_credit',
      entityId: credit.id,
      tenantId: tenant.id,
      detail: { amount_cents: credit.amount_cents, reason: credit.reason, funded_by: credit.funded_by },
    });
    res.status(201).json({ data: creditFor(req, credit) });
  }),
);

/** A day the calendar has: 2026-02-30 is not one, and JavaScript would make it March 2nd. */
const isRealDate = (v) =>
  /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;

/** The credit, if it is on an account this caller bills. Somebody else's is not there. */
function loadCredit(req) {
  const credit = db.prepare('SELECT * FROM account_credits WHERE id = ?').get(Number(req.params.id));
  if (!credit) throw new HttpError(404, 'Credit not found');
  try {
    req.scope.assertTenant(credit.tenant_id);
  } catch {
    throw new HttpError(404, 'Credit not found');
  }
  assertMayBill(req, credit.tenant_id);
  return credit;
}

/**
 * Records money sent back to a customer who had paid more than their bills.
 *
 * It sends nothing. Somebody posted a cheque or made a transfer, and this is
 * where they write it down, so the same money is not also taken off the next
 * bill. Open to a cancelled account, which is when it is mostly needed.
 */
router.post(
  '/credits/:id/return',
  ...mayChangeBill,
  wrap(async (req, res) => {
    const credit = loadCredit(req);
    const body = parse(
      z.object({
        amount_cents: z.coerce.number().int('Enter the amount in whole cents').min(1, 'Enter an amount').max(10_000_000),
        returned_on: z.string().refine(isRealDate, 'Choose the day it was sent'),
        method: z.enum(RETURN_METHODS),
        reference: z.string().trim().max(200, 'Keep the reference under 200 characters').default(''),
      }),
      req.body,
    );
    const done = returnCredit(credit.id, {
      amountCents: body.amount_cents, on: body.returned_on, method: body.method, reference: body.reference, by: req.user.email,
    });
    audit(req, {
      action: 'credit.returned',
      entity: 'account_credit',
      entityId: credit.id,
      tenantId: credit.tenant_id,
      detail: { amount_cents: done.amount_cents, returned_on: done.returned_on, method: done.method, reference: done.reference },
    });
    res.status(201).json({ data: returnsFor(credit.tenant_id).find((r) => r.id === done.id) });
  }),
);

/** Takes back a record of money returned that was not. A second entry, so both stay on record. */
router.post(
  '/credits/:id/returns/:returnId/undo',
  ...mayChangeBill,
  wrap(async (req, res) => {
    const credit = loadCredit(req);
    const row = db.prepare('SELECT 1 FROM credit_returns WHERE id = ? AND credit_id = ?').get(Number(req.params.returnId), credit.id);
    if (!row) throw new HttpError(404, 'There is no record of that money being returned');
    const done = undoReturn(req.params.returnId, { by: req.user.email });
    audit(req, {
      action: 'credit.return_undone',
      entity: 'account_credit',
      entityId: credit.id,
      tenantId: credit.tenant_id,
      detail: { amount_cents: done.returned.amount_cents, returned_on: done.returned.returned_on, used: done.used },
    });
    liftIfPaid(credit.tenant_id, { req });
    res.json({ data: { used: done.used, returns: returnsFor(credit.tenant_id) } });
  }),
);

/**
 * Takes back a payment somebody recorded by mistake, by writing a second one
 * of minus the amount. Never a card payment: that is refunded.
 */
router.post(
  '/payments/:id/undo',
  // Whoever may record a payment may take one back.
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const payment = db.prepare('SELECT * FROM payments WHERE id = ?').get(Number(req.params.id));
    if (!payment) throw new HttpError(404, 'Payment not found');
    try {
      req.scope.assertTenant(payment.tenant_id);
    } catch {
      throw new HttpError(404, 'Payment not found');
    }
    assertMayBill(req, payment.tenant_id);
    const { reason } = parse(
      z.object({ reason: z.string().trim().min(2, 'Say what was wrong with it').max(200, 'Keep this under 200 characters') }),
      req.body ?? {},
    );
    const done = undoPayment(payment.id, { reason, by: req.user.email });
    audit(req, {
      action: 'payment.undone',
      entity: 'payment',
      entityId: payment.id,
      tenantId: payment.tenant_id,
      detail: {
        amount_cents: done.amount_cents, invoice_id: payment.invoice_id, reason,
        ...(done.credit_taken_back_cents ? { credit_taken_back_cents: done.credit_taken_back_cents } : {}),
        ...(done.owed.length ? { owed_again: done.owed.map((i) => i.number) } : {}),
      },
    });
    res.json({ data: done });
  }),
);

/** Uses the account's credit to pay an invoice already issued, as far as it goes. */
router.post(
  '/invoices/:id/apply-credit',
  ...mayChangeBill,
  wrap(async (req, res) => {
    const invoice = loadInvoice(req);
    assertMayBill(req, invoice.tenant_id);
    const { amount_cents } = parse(z.object({ amount_cents: z.coerce.number().int().min(1).optional() }), req.body ?? {});
    const done = applyCreditToInvoice(invoice.id, { amountCents: amount_cents });
    audit(req, {
      action: 'credit.applied',
      entity: 'invoice',
      entityId: invoice.id,
      tenantId: invoice.tenant_id,
      detail: { number: invoice.number, amount_cents: done.applied_cents, credits: done.applied },
    });
    liftIfPaid(invoice.tenant_id, { req });
    res.json({ data: done.invoice });
  }),
);

/**
 * The calls and minutes behind an invoice's usage lines, for a spreadsheet.
 * Whoever can read the invoice can read this, the account included.
 */
router.get(
  '/invoices/:id/usage.csv',
  wrap(async (req, res) => {
    const invoice = loadInvoice(req);
    const kinds = { calls: 'Call', ai_receptionist: 'AI receptionist', transcription: 'Voicemail transcription' };
    const lines = [csvRow(['Invoice', 'Type', 'When (UTC)', 'Number called', 'Seconds', 'Amount (USD)'])];
    for (const u of usageDetailFor(invoice.id)) {
      lines.push(csvRow([
        invoice.number,
        kinds[u.kind] ?? u.kind,
        u.occurred_at,
        u.kind === 'calls' ? u.detail : '',
        u.seconds,
        (u.amount_cents / 100).toFixed(4),
      ]));
    }
    res
      .type('text/csv; charset=utf-8')
      .set('content-disposition', `attachment; filename="${invoice.number}-usage.csv"`)
      .send(`${lines.join('\r\n')}\r\n`);
  }),
);

/**
 * The invoice as a PDF. Whoever can read the invoice can download it, the
 * account's own people included -- it is their bill.
 */
router.get(
  '/invoices/:id/pdf',
  wrap(async (req, res) => {
    const invoice = loadInvoice(req);
    const pdf = invoicePdf(invoice.id);
    res
      .type('application/pdf')
      .set('content-disposition', `attachment; filename="${pdf.filename}"`)
      .send(pdf.content);
  }),
);

function loadInvoice(req) {
  return loadInvoiceById(req, Number(req.params.id));
}

// ------------------------------------------------------------ collections ---

/**
 * The collection settings: invoice emails with a PDF, how to pay, reminders,
 * a late fee and restricting calling for non-payment. The platform's own, so
 * the platform's alone to read and change. All of them start off.
 */
/**
 * Part months: whether a seat added or removed mid-month is billed by the
 * day. The platform's to decide, for every account at once.
 */
router.get(
  '/proration',
  requireRole('super_admin'),
  wrap(async (_req, res) => {
    res.json({ data: prorationStatus() });
  }),
);

/** Each account's next invoice with and without it, worked out and not kept. */
router.get(
  '/proration/preview',
  requireRole('super_admin'),
  wrap(async (_req, res) => {
    res.json({ data: await prorationPreview() });
  }),
);

router.put(
  '/proration',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const { on } = parse(z.object({ on: z.boolean() }), req.body);
    const { changed, ...status } = setProration(on, { by: req.user.email });
    if (changed) audit(req, { action: on ? 'billing.proration_on' : 'billing.proration_off', entity: 'billing_settings', detail: status });
    res.json({ data: status });
  }),
);

router.get(
  '/collections/settings',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    res.json({ data: { ...billingSettings(), ...collectionsContext() } });
  }),
);

/** What else decides whether the settings can do anything, said beside them. */
function collectionsContext() {
  const m = mailer();
  const env = String(process.env.INVOICE_EMAILS ?? '').trim().toLowerCase();
  return {
    mail: { configured: m.configured, driver: m.name, describe: m.describe },
    // INVOICE_EMAILS in the server's settings file overrides the switch here,
    // either way: true emails every invoice, false emails none.
    invoice_emails_env: /^(true|on|yes|1)$/.test(env) ? 'on' : /^(false|off|no|0)$/.test(env) ? 'off' : '',
    invoice_emails_effective: invoiceEmailsFrom() !== null,
  };
}

const settingsSchema = z
  .object({
    invoice_emails: z.boolean(),
    remittance: z.string().trim().max(2000, 'Keep the payment instructions under 2,000 characters'),
    reminders: z.boolean(),
    reminder_days: z
      .array(z.coerce.number().int('Whole days').min(1, 'At least 1 day').max(365, 'At most 365 days'))
      .min(1, 'Give at least one day')
      .max(6, 'At most six reminders'),
    late_fee: z.boolean(),
    late_fee_kind: z.enum(['fixed', 'percent']),
    late_fee_cents: z.coerce.number().int('Whole cents').min(0).max(1_000_000, 'At most $10,000'),
    late_fee_pct: z.coerce.number().min(0).max(25, 'At most 25%'),
    late_fee_days: z.coerce.number().int().min(1).max(365),
    auto_restrict: z.boolean(),
    restrict_notice_days: z.coerce.number().int().min(1).max(365),
    restrict_grace_days: z.coerce.number().int().min(1).max(90),
    contract_reminders: z.boolean(),
    contract_customer_emails: z.boolean(),
    contract_words: z.string().trim().max(2000, 'Keep the words under 2,000 characters'),
  })
  .partial();

router.put(
  '/collections/settings',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const body = parse(settingsSchema, req.body ?? {});
    const next = { ...billingSettings(), ...body };
    // A fee switched on at nothing would look on and do nothing.
    if (next.late_fee && (next.late_fee_kind === 'fixed' ? next.late_fee_cents <= 0 : next.late_fee_pct <= 0)) {
      throw new HttpError(
        422,
        next.late_fee_kind === 'fixed' ? 'Enter the late fee, or turn it off' : 'Enter the late fee percentage, or turn it off',
        next.late_fee_kind === 'fixed' ? { late_fee_cents: 'More than $0.00' } : { late_fee_pct: 'More than 0%' },
      );
    }
    // Customers are told in the owner's words or not at all.
    if (next.contract_customer_emails && !next.contract_words) {
      throw new HttpError(422, 'Write what customers are told when their contract term is nearly up, or turn that email off', {
        contract_words: 'Needed before customers are emailed',
      });
    }
    const { changed, settings } = saveBillingSettings(body, { by: String(req.user.email ?? '') });
    audit(req, { action: 'billing.collections_settings_changed', entity: 'billing_settings', detail: { changed } });
    res.json({ data: { ...settings, ...collectionsContext() } });
  }),
);

/**
 * One account's collections: whether its calling is restricted, whether its
 * billing mail is bouncing, and the reminders and notices it has had. The
 * account's own people see that they are restricted and when; why, and who
 * did it, are the provider's notes.
 */
router.get(
  '/collections/account',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const row = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenant.id);
    const out = { ...collectionsFor(row), bounce: billingBounce(row) };
    if (req.scope.isCustomer) {
      delete out.restricted_by;
      delete out.restricted_reason;
    }
    res.json({ data: out });
  }),
);

/**
 * Restricts an account's outgoing calls, or lifts the restriction. Whoever
 * bills the account, with pricing access -- the people who record its
 * payments. Emergency calls, calls in and voicemail are never affected; the
 * switch has the change within a minute.
 */
router.put(
  '/collections/account/:tenantId/restriction',
  ...mayChangeBill,
  wrap(async (req, res) => {
    const tenant = req.scope.assertTenant(req.params.tenantId);
    assertMayBill(req, tenant.id);
    const body = parse(
      z.object({
        restricted: z.boolean(),
        reason: z.string().trim().max(200, 'Keep the reason under 200 characters').optional(),
        notify: z.boolean().optional(),
      }),
      req.body ?? {},
    );
    if (body.restricted) {
      const reason = body.reason || 'Restricted by staff for non-payment';
      const done = await restrictAccount(tenant.id, { by: String(req.user.email ?? 'staff'), reason, notify: Boolean(body.notify) });
      if (done.changed) {
        audit(req, {
          action: 'tenant.calling_restricted',
          entity: 'tenant',
          entityId: tenant.id,
          tenantId: tenant.id,
          detail: { name: tenant.name, reason, told: done.notified ? done.notified.sent : false },
        });
      } else {
        req.audited = true; // Already restricted: nothing changed.
      }
      return res.json({
        data: {
          ...collectionsFor(done.tenant),
          notified: done.notified ? { sent: done.notified.sent, reason: done.notified.reason ?? '' } : null,
        },
      });
    }
    const done = liftRestriction(tenant.id);
    if (done.changed) {
      audit(req, {
        action: 'tenant.calling_unrestricted',
        entity: 'tenant',
        entityId: tenant.id,
        tenantId: tenant.id,
        detail: { name: tenant.name, why: 'lifted by hand', restricted_by: done.was.restricted_by, restricted_at: done.was.restricted_at },
      });
    } else {
      req.audited = true;
    }
    res.json({ data: collectionsFor(done.tenant) });
  }),
);

function loadInvoiceById(req, id) {
  const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(id);
  if (!invoice) throw new HttpError(404, 'Invoice not found');
  req.scope.assertTenant(invoice.tenant_id);
  return invoice;
}

// ------------------------------------------------------------------ usage ---

/** Live usage for the current (or requested) period. */
router.get(
  '/usage',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    // The period the account is billed for -- from its own billing day --
    // so "this period so far" on the screen is the period on the next bill.
    const cycle = billingSchedule(tenant).period;
    const start = req.query.period_start ?? cycle?.start ?? monthStart();
    const end = !req.query.period_start && cycle ? cycle.end : addMonths(start, 1);
    res.json({ data: usageFor(req, usageSummary(tenant.id, start, end)) });
  }),
);

// -------------------------------------------------------- payment methods ---

router.get(
  '/payment-methods',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    res.json({
      data: db
        .prepare('SELECT * FROM payment_methods WHERE tenant_id = ? ORDER BY is_default DESC, id')
        .all(tenant.id)
        // Whether the connected processor holds it, not its id for it: a card
        // typed in when cards could not be charged, or saved with a processor
        // the portal no longer talks to, is a note of a card, and the screen
        // should say so rather than list it as one.
        .map(({ processor_id, processor, ...card }) => ({
          ...card,
          chargeable: Boolean(processor_id) && processor === processorStatus().provider,
        })),
    });
  }),
);

const cardSchema = z.object({
  // A real deployment tokenizes with the PSP and stores only the token;
  // the demo keeps brand/last4 so the UI has something to render.
  brand: z.enum(['visa', 'mastercard', 'amex', 'discover']).optional(),
  last4: z.string().regex(/^\d{4}$/, 'Enter the last 4 digits'),
  exp_month: z.coerce.number().min(1).max(12),
  exp_year: z.coerce.number().min(new Date().getFullYear()).max(2100),
  holder: z.string().optional(),
  is_default: z.coerce.boolean().optional(),
});

router.post(
  '/payment-methods',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    if (req.scope.isCustomer) requireCustomerAdmin(req);
    // With a processor, a card is added on the processor's page and its
    // details are the processor's. A brand and four digits typed in here
    // would be a card on file that nothing could ever charge.
    if (processorStatus().enabled) {
      throw new HttpError(409, 'Cards are added on the secure card page. Use "Add card".');
    }
    const body = parse(cardSchema, req.body);

    const save = db.transaction(() => {
      if (body.is_default) {
        db.prepare('UPDATE payment_methods SET is_default = 0 WHERE tenant_id = ?').run(tenant.id);
      }
      return db
        .prepare(
          `INSERT INTO payment_methods (tenant_id, brand, last4, exp_month, exp_year, holder, is_default)
           VALUES (?,?,?,?,?,?,?)`,
        )
        .run(
          tenant.id,
          body.brand ?? 'visa',
          body.last4,
          body.exp_month,
          body.exp_year,
          body.holder ?? '',
          body.is_default ? 1 : 0,
        ).lastInsertRowid;
    });

    const id = save();
    audit(req, { action: 'payment_method.added', entity: 'payment_method', entityId: id, tenantId: tenant.id });
    res.status(201).json({ data: db.prepare('SELECT * FROM payment_methods WHERE id=?').get(id) });
  }),
);

router.delete(
  '/payment-methods/:id',
  wrap(async (req, res) => {
    const pm = db.prepare('SELECT * FROM payment_methods WHERE id = ?').get(Number(req.params.id));
    if (!pm) throw new HttpError(404, 'Payment method not found');
    req.scope.assertTenant(pm.tenant_id);
    if (req.scope.isCustomer) requireCustomerAdmin(req);
    try {
      await removeCard(pm);
    } catch (err) {
      throw asHttp(err, 'The card was not removed');
    }
    audit(req, { action: 'payment_method.removed', entity: 'payment_method', entityId: pm.id, tenantId: pm.tenant_id });
    res.json({ ok: true });
  }),
);

// --------------------------------------------------------------- payments ---

router.get(
  '/payments',
  wrap(async (req, res) => {
    const { sql, params } = req.scope.tenantFilter('p.tenant_id');
    const rows = db
      .prepare(
        `SELECT p.*, i.number AS invoice_number, t.name AS tenant_name
           FROM payments p
           LEFT JOIN invoices i ON i.id = p.invoice_id
           JOIN tenants t ON t.id = p.tenant_id
          WHERE ${sql}
          ORDER BY p.created_at DESC LIMIT 200`,
      )
      .all(...params);
    res.json({ data: rows });
  }),
);
