import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { db } from '../db/index.js';
import { requireRole } from '../middleware/auth.js';
import { HttpError, wrap, parse, optionalId, signInPassword } from '../lib/http.js';
import { newPassword, NEW_PASSWORD_MIN, refusePersonalPassword } from '../lib/password-rules.js';
import { audit } from '../lib/audit.js';
import { withoutPolyProfile } from '../lib/own-lines.js';
import { uniqueSlug } from '../lib/slug.js';
import { sendWelcome } from '../services/user-welcome.js';
import { resellerAgreement, resellerEarnings } from '../services/billing.js';
import { setHouse, unpaidTo } from '../services/reseller-payouts.js';
import { taxFormsOfReseller } from '../services/reseller-tax-forms.js';

export const router = Router();

/** Super admins see every reseller; a reseller admin sees only their own. */
router.get(
  '/',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const { sql, params } = req.scope.resellerFilter('r.id');
    const rows = db
      .prepare(
        `SELECT r.*, rp.name AS agreement_name, rp.model AS agreement_model, rp.rate AS agreement_rate,
                (SELECT count(*) FROM tenants t WHERE t.reseller_id = r.id)                    AS tenant_count,
                (SELECT count(*) FROM tenants t WHERE t.reseller_id = r.id AND t.status='active') AS active_tenants,
                (SELECT count(*) FROM extensions e
                   JOIN tenants t ON t.id = e.tenant_id WHERE t.reseller_id = r.id)            AS extension_count,
                (SELECT count(*) FROM dids d WHERE d.reseller_id = r.id)                       AS did_count,
                (SELECT coalesce(sum(i.total_cents),0) FROM invoices i
                   WHERE i.reseller_id = r.id AND i.status='paid')                             AS revenue_cents,
                (SELECT count(*) FROM users u JOIN tenants t ON t.id = u.tenant_id
                   WHERE t.reseller_id = r.id AND u.plan_id IS NOT NULL
                     AND u.status='active' AND t.status='active')                              AS seat_count
           FROM resellers r
           LEFT JOIN reseller_plans rp ON rp.id = r.reseller_plan_id
          WHERE ${sql}
          ORDER BY r.name`,
      )
      .all(...params);
    res.json({ data: rows });
  }),
);

router.get(
  '/:id',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const reseller = req.scope.assertReseller(req.params.id);
    const tenants = db
      .prepare('SELECT * FROM tenants WHERE reseller_id = ? ORDER BY name')
      .all(reseller.id)
      .map((t) => withoutPolyProfile(req, t));
    /**
     * Who can sign in as this reseller.
     *
     * A reseller is an account, and an account whose logins are managed on a
     * different page is one whose logins do not get managed: somebody
     * changing a reseller's details had no way to see, from here, whether it
     * even had a login -- let alone correct the address a welcome email had
     * gone to. They are administered through /staff, which is where the
     * writes still happen; this is the reading half, so the page that owns
     * the reseller can show and edit them.
     *
     * Never the hash, and never a password. Neither is recoverable and both
     * would be a credential in a response that several people can fetch.
     */
    const logins = db
      .prepare(
        `SELECT id, email, name, role, status, last_login_at, created_at,
                welcome_status, welcome_at
           FROM staff WHERE reseller_id = ? ORDER BY role DESC, name`,
      )
      .all(reseller.id);
    res.json({
      data: {
        ...reseller,
        tenants,
        logins,
        agreement: resellerAgreement(reseller),
        earnings: resellerEarnings(reseller.id),
      },
    });
  }),
);

const resellerBase = z.object({
  name: z.string().min(2, 'Name is required'),
  // No slug: it is made from the company name. See uniqueSlug.
  brand_name: z.string().optional(),
  brand_color: z.string().optional(),
  support_email: z.string().email().or(z.literal('')).optional(),
  support_phone: z.string().optional(),
  // How they earn. The platform picks this with them; it is not self-serve.
  reseller_plan_id: optionalId(),
  wholesale_discount_pct: z.coerce.number().min(0).max(90).optional(),
  // Cents per subscribed user per month, for a reseller on the flat-margin
  // agreement. Ignored by every other model.
  margin_cents: z.coerce.number().int().min(0).optional(),
  status: z.enum(['active', 'suspended']).optional(),
  // Optional owner login created alongside the reseller.
  admin_email: z.string().email().or(z.literal('')).optional(),
  admin_name: z.string().optional(),
  admin_password: newPassword().or(z.literal('')).optional(),
});

// An address with no password would have hashed the empty string into a
// working login. Asked for together or not at all, so the half-made state
// cannot be reached.
//
// Kept apart from the base object because .refine() returns something without
// .partial(), and the PATCH below needs the plain shape.
const resellerSchema = resellerBase.refine(
  (v) => !v.admin_email || (v.admin_password && v.admin_password.length >= NEW_PASSWORD_MIN),
  { message: `A login needs a password of at least ${NEW_PASSWORD_MIN} characters`, path: ['admin_password'] },
);

router.post(
  '/',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const body = parse(resellerSchema, req.body, signInPassword);
    if (body.admin_email) refusePersonalPassword(body.admin_password, [body.admin_name, body.admin_email, body.name, body.brand_name], 'admin_password');
    // Generated from the name and made unique by counting; nobody is asked
    // to invent one.
    const slug = uniqueSlug(body.name, (s) => db.prepare('SELECT 1 FROM resellers WHERE slug = ?').get(s), {
      fallback: 'reseller',
    });

    const create = db.transaction(() => {
      let staffId = null;
      if (body.reseller_plan_id) assertAgreementExists(body.reseller_plan_id);
      // Co-Op unless another agreement is named. With none, a reseller used
      // to land on the legacy discount terms by saying nothing -- a 30% cut
      // of retail that nobody had agreed to.
      const planId = body.reseller_plan_id ?? db.prepare("SELECT id FROM reseller_plans WHERE model = 'coop'").get()?.id ?? null;
      const onCoop = planId != null && db.prepare('SELECT model FROM reseller_plans WHERE id = ?').get(planId)?.model === 'coop';
      const info = db
        .prepare(
          `INSERT INTO resellers (name, slug, brand_name, brand_color, support_email,
                                  support_phone, reseller_plan_id, wholesale_discount_pct,
                                  margin_cents, status, coop_since, statement_emails_since)
           VALUES (?,?,?,?,?,?,?,?,?,?, CASE WHEN ? THEN date('now') ELSE NULL END, datetime('now'))`,
        )
        .run(
          body.name,
          slug,
          body.brand_name ?? body.name,
          body.brand_color ?? '#4f46e5',
          body.support_email ?? '',
          body.support_phone ?? '',
          planId,
          body.wholesale_discount_pct ?? 30,
          body.margin_cents ?? 0,
          body.status ?? 'active',
          onCoop ? 1 : 0,
        );
      const id = info.lastInsertRowid;
      if (body.admin_email) {
        // Staff, not `users`. A reseller admin written to the customer table
        // is a login that authenticates and then lands in the wrong portal --
        // and the staff migration would move it on the next restart, so it
        // half-worked in a way that changed under you.
        if (db.prepare('SELECT 1 FROM staff WHERE lower(email) = lower(?)').get(body.admin_email)) {
          throw new HttpError(409, 'That email address already has a staff login');
        }
        staffId = Number(db.prepare(
          `INSERT INTO staff (email, name, password_hash, role, reseller_id)
           VALUES (?,?,?,'reseller_admin',?)`,
        ).run(
          body.admin_email,
          body.admin_name || body.name + ' Admin',
          // No default. A blank password field used to mint a reseller whose
          // password was the string "changeme123" -- a known credential on a
          // login that administers a book of customers, created by leaving a
          // field empty and never told to anybody.
          bcrypt.hashSync(body.admin_password, 10),
          id,
        ).lastInsertRowid);
      }
      return { id, staffId };
    });

    const { id, staffId } = create();

    // Outside the transaction, because sending mail is I/O and a transaction
    // held open across it is a write lock held for as long as a mail server
    // takes to answer. The row is committed by now, which is also why
    // sendWelcome can never fail the creation.
    const welcome = staffId
      ? await sendWelcome(staffId, { kind: 'staff', invitedBy: req.user.name || req.user.email, password: body.admin_password })
      : null;

    audit(req, {
      action: 'reseller.created',
      entity: 'reseller',
      entityId: id,
      detail: { name: body.name, welcome: welcome?.status ?? 'no login' },
    });
    res.status(201).json({
      data: { ...db.prepare('SELECT * FROM resellers WHERE id=?').get(id), ...(welcome ? { welcome } : {}) },
    });
  }),
);

router.patch(
  '/:id',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const reseller = req.scope.assertReseller(req.params.id);
    const body = parse(resellerBase.partial(), req.body);

    // A reseller admin may rebrand, but not change their own commercial terms
    // -- picking your own earning model would be marking your own homework.
    const allowed = req.scope.isSuper
      ? ['name', 'brand_name', 'brand_color', 'support_email', 'support_phone',
         'reseller_plan_id', 'wholesale_discount_pct', 'margin_cents', 'status']
      : ['brand_name', 'brand_color', 'support_email', 'support_phone'];
    if (body.reseller_plan_id) assertAgreementExists(body.reseller_plan_id);

    const sets = [];
    const params = [];
    for (const key of allowed) {
      if (body[key] !== undefined) (sets.push(`${key} = ?`), params.push(body[key]));
    }
    if (!sets.length) throw new HttpError(400, 'Nothing to change');
    // Going onto Co-Op starts the clock: invoices from this day are the
    // platform's to collect and the reseller's to be paid a margin on.
    // Ones from before were billed under the old terms and stay out of it.
    if (req.scope.isSuper && body.reseller_plan_id && body.reseller_plan_id !== reseller.reseller_plan_id) {
      const model = db.prepare('SELECT model FROM reseller_plans WHERE id = ?').get(body.reseller_plan_id)?.model;
      if (model === 'coop') sets.push("coop_since = date('now')");
    }
    params.push(reseller.id);
    db.prepare(`UPDATE resellers SET ${sets.join(', ')} WHERE id = ?`).run(...params);

    audit(req, { action: 'reseller.updated', entity: 'reseller', entityId: reseller.id, detail: body });
    res.json({ data: db.prepare('SELECT * FROM resellers WHERE id=?').get(reseller.id) });
  }),
);

/**
 * Whether this reseller is the platform's own direct sales: its customers
 * are the platform's, it earns nothing, and it is in no payout or total of
 * what resellers were paid. One reseller at most, and only when the operator
 * says so -- no reseller is ever taken for one by its name.
 */
router.put(
  '/:id/house',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const reseller = req.scope.assertReseller(req.params.id);
    const body = parse(z.object({ house: z.boolean(), leave_unpaid: z.boolean().optional() }), req.body ?? {});
    const { reseller: row, changed, left_cents } = setHouse(reseller.id, body.house, { leaveUnpaid: body.leave_unpaid });
    if (changed) {
      audit(req, {
        action: body.house ? 'reseller.house_on' : 'reseller.house_off',
        entity: 'reseller',
        entityId: reseller.id,
        detail: body.house ? { left_unpaid_cents: left_cents } : { owed_again_cents: unpaidTo(reseller.id) },
      });
    }
    res.json({ data: { ...row, left_unpaid_cents: left_cents } });
  }),
);

router.delete(
  '/:id',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const reseller = req.scope.assertReseller(req.params.id);
    const tenants = db
      .prepare('SELECT count(*) AS n FROM tenants WHERE reseller_id = ?')
      .get(reseller.id).n;
    if (tenants) {
      throw new HttpError(409, `Move or delete this reseller's ${tenants} customer account(s) first`);
    }
    const removeForms = taxFormsOfReseller(reseller.id);
    db.prepare('DELETE FROM resellers WHERE id = ?').run(reseller.id);
    removeForms();
    audit(req, { action: 'reseller.deleted', entity: 'reseller', entityId: reseller.id });
    res.json({ ok: true });
  }),
);

function assertAgreementExists(id) {
  if (!db.prepare('SELECT 1 FROM reseller_plans WHERE id = ?').get(Number(id))) {
    throw new HttpError(404, 'Reseller plan not found');
  }
}
