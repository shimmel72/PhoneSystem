import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse, optionalId } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { giveAccountTrunk } from '../services/account-trunk.js';
import { throttle } from '../middleware/throttle.js';
import { listRates } from '../services/tax.js';
import {
  ITEM_KINDS, STATUSES, acceptUrl, convertQuote, createQuote, decideByToken, deleteQuote,
  detailFor, emailQuote, issueAcceptLink, listQuotes, proposalFor, publicView, setStatus,
  sweepQuoteReminders,
  updateQuote,
} from '../services/quotes.js';

export const router = Router();

/**
 * The prospect's side, mounted *outside* the session check.
 *
 * Whoever is reading a quote has no account here and will not be made to
 * create one to answer it -- the same reason the fax document route sits
 * outside: the person who needs it cannot present a session. The link's own
 * randomness is the credential, and it opens exactly one quote.
 *
 * Nothing here takes an id. A route that accepted `/public/:id?token=` would
 * be one missing check away from serving quote 7 with quote 8's token; the
 * token *is* the identifier, so there is no second thing to get wrong.
 */
export const publicRouter = Router();

/**
 * Generous, and on these two routes only.
 *
 * A prospect reads their quote, thinks, and answers. This is for a scanner
 * walking the token space -- which the token's own 256 bits already make
 * hopeless -- so it exists to stop that costing anything, not to stop an
 * attack that could otherwise succeed.
 */
const publicLimit = throttle({ name: 'quote-public', limit: 60, windowMs: 60_000 });

publicRouter.get(
  '/public/:token',
  publicLimit,
  wrap(async (req, res) => {
    res.json({ data: publicView(req.params.token) });
  }),
);

publicRouter.post(
  '/public/:token/answer',
  publicLimit,
  wrap(async (req, res) => {
    const body = parse(
      z.object({
        decision: z.enum(['accepted', 'declined']),
        name: z.string().max(120).optional(),
        // The documents the page showed and the prospect ticked: each by its
        // version and the hash of its text. See checkQuoteAcknowledgement.
        acknowledged: z
          .array(
            z.object({
              document: z.string().max(32),
              version: z.string().max(64),
              content_hash: z.string().max(64),
            }),
          )
          .max(4)
          .optional(),
      }),
      req.body,
    );

    const view = await decideByToken(req.params.token, {
      decision: body.decision,
      name: body.name ?? '',
      // Evidence, not authentication. `trust proxy` is on, so this is the
      // client address rather than the load balancer's.
      ip: req.ip ?? '',
      userAgent: req.get('user-agent') ?? '',
      acknowledged: body.acknowledged,
    });
    res.json({ data: view });
  }),
);

/**
 * Quoting.
 *
 * A selling tool, so it belongs to the two roles that sell: the platform and
 * its resellers. A customer administers what they already bought and has no
 * business seeing a pipeline -- least of all somebody else's, and least of
 * all the margin on their own account.
 */
function sellersOnly(req) {
  if (!req.scope.isSuper && !req.scope.isReseller) {
    throw new HttpError(403, 'Quoting is for the platform and its resellers');
  }
}

/**
 * Which reseller's book this request touches.
 *
 * A reseller is pinned to their own regardless of what they send -- the same
 * rule the tenant scope follows. The platform picks, and defaults to nothing,
 * because "every reseller" is a sensible listing and a nonsensical quote.
 */
function sellingReseller(req, raw) {
  if (req.scope.isReseller) return req.scope.resellerId;
  // The operator inside a reseller is quoting for that reseller unless they
  // say otherwise.
  if (req.scope.viewingReseller && (raw === undefined || raw === null || raw === '')) return req.scope.resellerId;
  if (raw === undefined || raw === null || raw === '') {
    throw new HttpError(400, 'Choose who is selling this quote');
  }
  return req.scope.assertReseller(raw).id;
}

/** Loads a quote the caller is allowed to see, 404 either way if not. */
function loadQuote(req) {
  const quote = db.prepare('SELECT * FROM quotes WHERE id = ?').get(Number(req.params.id));
  const denied = new HttpError(404, 'Quote not found');
  if (!quote) throw denied;
  if (req.scope.byReseller && quote.reseller_id !== req.scope.resellerId) throw denied;
  return quote;
}

const itemSchema = z.object({
  kind: z.enum(ITEM_KINDS),
  plan_id: optionalId(),
  description: z.string().max(200).optional(),
  quantity: z.coerce.number().min(0).max(100000),
  unit_cents: z.coerce.number().min(0).optional(),
  wholesale_unit_cents: z.coerce.number().min(0).optional(),
  recurring: z.boolean().optional(),
});

const quoteSchema = z.object({
  reseller_id: z.coerce.number().optional(),
  prospect_name: z.string().min(1).max(120),
  prospect_contact: z.string().max(120).optional(),
  prospect_email: z.string().email().or(z.literal('')).optional(),
  tenant_id: optionalId(),
  valid_until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  term_months: z.coerce.number().int().min(1).max(120).optional(),
  discount_pct: z.coerce.number().min(0).max(100).optional(),
  billing_state: z.string().length(2).or(z.literal('')).optional(),
  // Where in the state, for a state whose surcharges are itemised.
  billing_county: z.string().trim().max(60).optional(),
  billing_city: z.string().trim().max(60).optional(),
  notes: z.string().max(4000).optional(),
  items: z.array(itemSchema).max(100).optional(),
});

router.get(
  '/',
  wrap(async (req, res) => {
    sellersOnly(req);
    res.json(
      listQuotes({
        // Undefined means no restriction, which is only ever the platform.
        resellerIds: req.scope.byReseller ? [req.scope.resellerId] : undefined,
        status: req.query.status,
        q: req.query.q,
        limit: Math.min(Number(req.query.limit) || 100, 500),
        offset: Number(req.query.offset) || 0,
      }),
    );
  }),
);

/**
 * What can go on a quote: the plans this seller may sell, and the earning
 * models. Served rather than hard-coded in the page, so the form cannot offer
 * a plan that would be refused on save.
 */
router.get(
  '/options',
  wrap(async (req, res) => {
    sellersOnly(req);
    const resellerId = req.scope.byReseller ? req.scope.resellerId : Number(req.query.reseller_id) || null;
    if (resellerId) req.scope.assertReseller(resellerId);

    const plans = db
      .prepare(
        `SELECT id, reseller_id, name, description, monthly_price_cents, wholesale_price_cents, max_extensions
           FROM plans
          WHERE status = 'active' AND (reseller_id IS NULL ${resellerId ? 'OR reseller_id = ?' : ''})
          ORDER BY monthly_price_cents`,
      )
      .all(...(resellerId ? [resellerId] : []));

    res.json({
      data: {
        plans,
        // Only the platform picks who is selling; a reseller is always
        // themselves, so the form has nothing to choose from.
        resellers: req.scope.unbounded
          ? db.prepare(`SELECT id, name, brand_name FROM resellers WHERE status = 'active' ORDER BY name`).all()
          : req.scope.viewingReseller
            ? db.prepare('SELECT id, name, brand_name FROM resellers WHERE id = ?').all(req.scope.resellerId)
            : [],
        // Somewhere to point a quote at an existing customer, for an expansion
        // rather than a new logo.
        tenants: db
          .prepare(
            `SELECT id, name, reseller_id FROM tenants ${req.scope.byReseller ? 'WHERE reseller_id = ?' : ''} ORDER BY name`,
          )
          .all(...(req.scope.byReseller ? [req.scope.resellerId] : [])),
        statuses: STATUSES,
        item_kinds: ITEM_KINDS,
        // Where the service is billed decides the tax, so the form needs the
        // list -- and it comes from the same table the arithmetic uses,
        // rather than a copy in the page that could drift from it.
        states: listRates().map((r) => ({ state: r.state, name: r.name, tax_pct: r.tax_pct, e911_cents: r.e911_cents, itemised: Boolean(r.itemised) })),
        // A typical local number, so a quote does not start with a blank
        // price for the one line every deal has.
        default_number_cents:
          db.prepare(`SELECT monthly_price_cents AS c FROM dids WHERE monthly_price_cents > 0 LIMIT 1`).get()?.c ?? 100,
      },
    });
  }),
);

/**
 * Runs the expiry reminder sweep now.
 *
 * The timer does this on its own; this exists so it can be triggered
 * deliberately -- after fixing a mail server, or to prove it works without
 * waiting for a tick. Platform-only, because it sends mail on behalf of every
 * reseller at once.
 *
 * Mounted above /:id so `reminders` is never read as a quote id.
 */
router.post(
  '/reminders/run',
  wrap(async (req, res) => {
    if (!req.scope.isSuper) throw new HttpError(403, 'Only the platform can run the reminder sweep');
    res.json({ data: await sweepQuoteReminders() });
  }),
);

router.get(
  '/:id',
  wrap(async (req, res) => {
    sellersOnly(req);
    const quote = loadQuote(req);
    res.json({ data: detailFor(quote.id) });
  }),
);

/**
 * The version that goes to the customer.
 *
 * Built by its own function on the server rather than by hiding columns in
 * the browser, because this is the shape that leaves the building.
 */
router.get(
  '/:id/proposal',
  wrap(async (req, res) => {
    sellersOnly(req);
    const quote = loadQuote(req);
    res.json({ data: proposalFor(quote.id) });
  }),
);

router.post(
  '/',
  wrap(async (req, res) => {
    sellersOnly(req);
    const body = parse(quoteSchema, req.body);
    const resellerId = sellingReseller(req, body.reseller_id);
    if (body.tenant_id) req.scope.assertTenant(body.tenant_id);

    const quote = createQuote({
      resellerId,
      prospectName: body.prospect_name,
      prospectContact: body.prospect_contact ?? '',
      prospectEmail: body.prospect_email ?? '',
      tenantId: body.tenant_id ?? null,
      validUntil: body.valid_until ?? null,
      termMonths: body.term_months ?? 12,
      discountPct: body.discount_pct ?? 0,
      billingState: body.billing_state ?? '',
      billingCounty: body.billing_county ?? '',
      billingCity: body.billing_city ?? '',
      notes: body.notes ?? '',
      createdBy: req.user.email,
      items: body.items ?? [],
      byPlatform: req.scope.isSuper,
    });

    audit(req, {
      action: 'quote.created',
      entity: 'quote',
      entityId: quote.id,
      detail: { reference: quote.reference, prospect: quote.prospect_name, monthly_cents: quote.totals.monthly_cents },
    });
    res.status(201).json({ data: quote });
  }),
);

router.patch(
  '/:id',
  wrap(async (req, res) => {
    sellersOnly(req);
    const existing = loadQuote(req);
    const body = parse(quoteSchema.partial({ prospect_name: true }), req.body);
    if (body.tenant_id) req.scope.assertTenant(body.tenant_id);

    const quote = updateQuote(existing.id, body, body.items, { byPlatform: req.scope.isSuper });
    audit(req, {
      action: 'quote.updated',
      entity: 'quote',
      entityId: quote.id,
      detail: { reference: quote.reference, monthly_cents: quote.totals.monthly_cents },
    });
    res.json({ data: quote });
  }),
);

/**
 * Sent, accepted, declined.
 *
 * `sent` here records that *somebody* sent it -- from their own mail client,
 * on a call, however they did it. POST /:id/email is the portal doing the
 * sending, and only that one can claim a mail server took the message.
 * Keeping both is the honest arrangement: a reseller who emailed it
 * themselves really has sent it, and neither route may borrow the other's
 * evidence. Accepting a lapsed quote is refused rather than quietly honoured.
 */
router.post(
  '/:id/status',
  wrap(async (req, res) => {
    sellersOnly(req);
    const existing = loadQuote(req);
    const body = parse(z.object({ status: z.enum(['draft', 'sent', 'accepted', 'declined']) }), req.body);

    const quote = setStatus(existing.id, body.status, { by: req.user.email });
    audit(req, {
      action: `quote.${body.status}`,
      entity: 'quote',
      entityId: quote.id,
      detail: { reference: quote.reference, monthly_cents: quote.totals.monthly_cents },
    });
    res.json({ data: quote });
  }),
);

/**
 * Emails the quote to the prospect.
 *
 * Separate from marking it sent, and the distinction is the point: a reseller
 * who emailed it from their own client has genuinely sent it and may record
 * that, but only this can claim a mail server took the message. The status
 * moves to `sent` when one actually did, and not before.
 */
router.post(
  '/:id/email',
  wrap(async (req, res) => {
    sellersOnly(req);
    const existing = loadQuote(req);
    const quote = await emailQuote(existing.id, { by: req.user.email });

    audit(req, {
      action: 'quote.emailed',
      entity: 'quote',
      entityId: quote.id,
      detail: {
        reference: quote.reference,
        to: quote.prospect_email,
        result: quote.delivery_status,
      },
    });
    res.json({ data: quote });
  }),
);

/**
 * The link to give the prospect, minted on demand.
 *
 * Separate from emailing so a seller can put it in their own message, or hand
 * it over on a call. Rotating is an explicit act with an explicit cost, said
 * out loud: whoever holds the old one is locked out.
 */
router.post(
  '/:id/link',
  wrap(async (req, res) => {
    sellersOnly(req);
    const existing = loadQuote(req);
    const rotate = req.body?.rotate === true;
    const token = issueAcceptLink(existing.id, { rotate });

    audit(req, {
      action: rotate ? 'quote.link_rotated' : 'quote.link_issued',
      entity: 'quote',
      entityId: existing.id,
      // Deliberately no token in the audit detail. The log is read by more
      // people than the quote is.
      detail: { reference: existing.reference },
    });
    res.json({ data: { accept_url: acceptUrl(token), has_link: true } });
  }),
);

/**
 * Opens the account a won quote describes.
 *
 * Separate from accepting on purpose: accepting is the customer's answer, and
 * this creates something. A mis-clicked status should not provision.
 */
router.post(
  '/:id/convert',
  wrap(async (req, res) => {
    sellersOnly(req);
    const existing = loadQuote(req);
    const result = convertQuote(existing.id, { by: req.user.email });

    audit(req, {
      action: 'quote.converted',
      entity: 'quote',
      entityId: existing.id,
      tenantId: result.tenant_id,
      detail: {
        reference: existing.reference,
        seats: result.seats,
        // What it put on the account's first invoice besides the seats.
        ...(result.one_time_charges ? { one_time_charges: result.one_time_charges } : {}),
        ...(result.credits ? { credits: result.credits } : {}),
      },
    });
    // The account's carrier trunk, as for one opened by hand. Without it the
    // account cannot place an outside call, and nothing here would say so.
    const trunk = await giveAccountTrunk(req, result.tenant_id);
    res.status(201).json({
      data: detailFor(existing.id),
      trunk: { id: trunk.trunk?.id ?? null, state: trunk.state, warning: trunk.warning },
    });
  }),
);

router.delete(
  '/:id',
  wrap(async (req, res) => {
    sellersOnly(req);
    const existing = loadQuote(req);
    deleteQuote(existing.id);
    audit(req, {
      action: 'quote.deleted',
      entity: 'quote',
      entityId: existing.id,
      detail: { reference: existing.reference },
    });
    res.json({ ok: true });
  }),
);
