import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { requireRole } from '../middleware/auth.js';
import { HttpError, wrap, parse, optionalId } from '../lib/http.js';
import { assertAtOrAboveBuyPrice } from '../services/reseller-payouts.js';
import { audit } from '../lib/audit.js';
import { assertTenantServed } from '../lib/service.js';
import { checkDidDestination, didDestinationLabel } from '../lib/did-destination.js';
import { requireCustomerAdmin } from './extensions.js';
import { cnamState } from '../services/caller-id.js';
import { withoutBuyPrice } from '../lib/own-lines.js';
import { numberProvider } from '../services/number-provider.js';
import { syncOwnedNumbers, carrierInventory, claimCarrierNumber } from '../services/number-sync.js';
import { idleNumbers } from '../services/idle-numbers.js';
import {
  applyVoiceBilling,
  reconcileTenantBilling,
  channelBillingEnabled,
  intendedBilling,
} from '../services/voice-billing.js';
import { ensureConnection } from './tenants.js';
import { throttle } from '../middleware/throttle.js';

export const router = Router();

/**
 * Phone numbers.
 *
 * Three states, and they are not the same question:
 *
 *   tenant_id IS NULL          reseller stock -- bought, owned by nobody yet
 *   tenant_id = X, unrouted    account X's, sitting in their bank
 *   tenant_id = X, routed      account X's, and it rings somewhere
 *
 * `?unassigned=true` asks the first, `?unrouted=true` the second. Conflating
 * them is how a number belonging to a customer turns up in the pool offered
 * to a different one: "spare" means spare *within an account* here, and the
 * account is not optional.
 */
router.get(
  '/',
  wrap(async (req, res) => {
    const s = req.scope;
    let sql = `SELECT d.*, t.name AS tenant_name, r.name AS reseller_name
                 FROM dids d
                 LEFT JOIN tenants t   ON t.id = d.tenant_id
                 LEFT JOIN resellers r ON r.id = d.reseller_id`;
    const params = [];

    if (s.isCustomer) {
      sql += ' WHERE d.tenant_id = ?';
      params.push(s.tenantId);
    } else {
      const f = s.resellerFilter('d.reseller_id');
      sql += ` WHERE ${f.sql}`;
      params.push(...f.params);
      if (req.query.tenantId) {
        s.assertTenant(req.query.tenantId);
        // Scoped to one account means that account, and nothing else.
        //
        // This used to have a `withStock` mode that also returned the
        // reseller's unassigned inventory, on the reasoning that a screen
        // inside a customer answers two questions: what have they got, and
        // what can I give them. The second answer does not belong in the
        // first list. Mixed together they read as one inventory -- a number
        // held for another customer but never assigned to them shows up
        // inside every account on the platform, which is not a fact anybody
        // in that account should be reading, and is easy to act on by
        // mistake.
        //
        // Giving somebody a spare is a deliberate act with its own picker,
        // asking for `unassigned` below, so nothing has been lost by
        // separating them.
        sql += ' AND d.tenant_id = ?';
        params.push(Number(req.query.tenantId));
      }
      if (req.query.unassigned === 'true') sql += ' AND d.tenant_id IS NULL';
    }

    // In the bank: held by an account and pointed at nothing. What a picker
    // offering "a spare number for this person" has to ask for, and the one
    // filter that must never be answered across accounts -- so it only ever
    // narrows a query that is already scoped to one, above.
    if (req.query.unrouted === 'true') {
      sql += " AND d.destination_type = 'unrouted' AND d.status = 'active'";
    }

    const rows = db.prepare(sql + ' ORDER BY d.e164').all(...params);
    // The listing state travels with the number: what a called party sees is
    // a property of the number, and "CNAM" as a bare badge never said whether
    // anything had actually been published.
    res.json({ data: rows.map((d) => ({ ...withDestinationLabel(withoutBuyPrice(req, d)), ...cnamState(d) })) });
  }),
);

/**
 * Numbers being paid for that carry nothing.
 *
 * Every row here is rented monthly whether or not a call ever arrives, and
 * until now nothing said which ones were earning it. The ways a number goes
 * quiet are all silent -- a close leaves behind whatever the carrier refused
 * to release, a destination gets deleted, an account is cancelled -- and each
 * one keeps invoicing.
 *
 * Scoped exactly like the list above, and for the same reason: a reseller who
 * cannot see another's inventory there must not see it here either. Customers
 * are not offered it at all. What a number costs and whether it is worth
 * keeping is the reseller's question, and the answer for one account is
 * meaningless without the stock beside it.
 *
 * A report, never a sweep. Every category has a legitimate version -- stock
 * held for next month, a number parked during a migration -- so it lists them
 * with what they cost and leaves the decision to a person.
 */
router.get(
  '/idle',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const f = req.scope.resellerFilter('d.reseller_id');
    res.json({ data: idleNumbers({ where: f.sql, params: f.params }) });
  }),
);

const didSchema = z.object({
  e164: z.string().regex(/^\+?\d{7,15}$/, 'Enter a number in E.164 form, e.g. +12125550100'),
  label: z.string().optional(),
  reseller_id: z.coerce.number().optional(),
  tenant_id: optionalId(),
  monthly_price_cents: z.coerce.number().min(0).optional(),
  // What the reseller pays the platform for it. Platform staff set it; a
  // reseller does not set their own cost.
  wholesale_price_cents: z.coerce.number().min(0).optional(),
  cnam_enabled: z.coerce.boolean().optional(),
  // No emergency address on a number. A 911 call carries the registered
  // address of the device that dialled (Emergency, E911): each device has
  // its own, and a number has none. The column stays in the table for old
  // installs; nothing reads or writes it.
  status: z.enum(['active', 'suspended']).optional(),
});

/** Adding numbers to inventory is a reseller/platform action. */
/**
 * Bring in the numbers the carrier says we own but the portal has never heard
 * of.
 *
 * The portal only ever knew about numbers bought through it. A number ported
 * in, bought in the carrier's own console, or moved between accounts existed
 * on the trunk and nowhere here -- so it could not be assigned to anybody, and
 * an inbound call on it landed in from-pstn with no matching row and no
 * explanation on any screen.
 *
 * Imported unrouted, and assigned to a customer only where the carrier
 * connection it is attached to already belongs to one -- that is a fact the
 * portal recorded when it created the connection, not a guess about whose the
 * number is. Anything on no known connection appears under Phone numbers as
 * spare, which is the same state a released number lands in and the state
 * somebody already knows how to act on.
 *
 * Unrouted either way: being assigned says whose the number is, never what it
 * should ring. Until somebody points it somewhere a caller hears "not in
 * service", rather than an extension chosen by a reconcile.
 *
 * Idempotent: a number already recorded is left exactly as it is, including
 * its routing. Re-running this must never re-point a working number.
 */
router.post(
  '/sync',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const resellerId = req.scope.isSuper
      ? (req.body?.reseller_id ?? req.scope.resellerId)
      : req.user.reseller_id;
    if (!resellerId) throw new HttpError(400, 'Which reseller owns these numbers?');
    req.scope.assertReseller(resellerId);

    const result = await syncOwnedNumbers({ resellerId });

    audit(req, {
      action: 'did.synced',
      entity: 'reseller',
      entityId: resellerId,
      detail: result,
    });
    res.json({ data: result });
  }),
);

/**
 * What the carrier holds, beside what the portal thinks.
 *
 * The screen that answers "the number is on a trunk in Telnyx and it is not on
 * this page -- why not?". Every way that happens is silent; see
 * carrierInventory() for the list of them.
 *
 * Platform only, and that is the tenancy answer rather than a caution. There
 * is one carrier account and it is the platform's -- a reseller looking at its
 * raw inventory would be reading numbers that are about to be attributed to
 * somebody else, which is the exact confusion this is here to end. What a
 * reseller sees is their own inventory, on the list above.
 */
router.get(
  '/carrier',
  requireRole('super_admin'),
  wrap(async (_req, res) => {
    res.json({ data: await carrierInventory() });
  }),
);

const claimSchema = z.object({
  e164: z.string().regex(/^\+?\d{7,15}$/, 'Enter a number in E.164 form'),
  reseller_id: z.coerce.number(),
  tenant_id: optionalId(),
});

/**
 * Takes one number the carrier holds into the inventory.
 *
 * One number, one named owner. The sweep leaves these alone precisely because
 * it cannot tell whose they are, and an "import everything" button would be
 * the same guess with a nicer surface -- on a multi-reseller platform that is
 * one reseller silently receiving another's numbers and their monthly charge.
 */
router.post(
  '/carrier/claim',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const body = parse(claimSchema, req.body);
    const e164 = body.e164.startsWith('+') ? body.e164 : `+${body.e164}`;
    req.scope.assertReseller(body.reseller_id);
    if (body.tenant_id) {
      const tenant = req.scope.assertTenant(body.tenant_id);
      assertTenantServed(tenant, 'give it this number');
      // A number filed under one reseller and given to another's customer
      // would be billed to one and ring for the other.
      if (tenant.reseller_id !== body.reseller_id) {
        throw new HttpError(422, 'That account does not belong to the reseller this number is filed under');
      }
    }

    const result = claimCarrierNumber({
      e164,
      resellerId: body.reseller_id,
      tenantId: body.tenant_id ?? null,
    });
    if (!result.claimed) throw new HttpError(409, `${e164} is ${result.reason}`);

    audit(req, {
      action: 'did.claimed_from_carrier',
      entity: 'did',
      entityId: e164,
      tenantId: body.tenant_id ?? null,
      detail: { reseller_id: body.reseller_id },
    });
    res.status(201).json({ data: { e164, claimed: true } });
  }),
);

router.post(
  '/',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const body = parse(didSchema, req.body);
    const resellerId = req.scope.isSuper ? (body.reseller_id ?? req.scope.resellerId ?? null) : req.scope.resellerId;
    if (!resellerId) throw new HttpError(400, 'Choose which reseller owns this number');
    req.scope.assertReseller(resellerId);
    if (body.tenant_id) assertTenantServed(req.scope.assertTenant(body.tenant_id), 'give it this number');

    const e164 = body.e164.startsWith('+') ? body.e164 : `+${body.e164}`;
    if (db.prepare('SELECT 1 FROM dids WHERE e164 = ?').get(e164)) {
      throw new HttpError(409, `${e164} is already in the inventory`);
    }

    // A number costs a reseller what the platform charges for it, and under
    // Co-Op they cannot sell it for less.
    if (!req.scope.isSuper) assertAtOrAboveBuyPrice(resellerId, body.monthly_price_cents, 100, e164);

    const info = db
      .prepare(
        `INSERT INTO dids (reseller_id, tenant_id, e164, label, monthly_price_cents,
                           wholesale_price_cents, cnam_enabled, status)
         VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(
        resellerId,
        body.tenant_id ?? null,
        e164,
        body.label ?? '',
        body.monthly_price_cents ?? 100,
        req.scope.isSuper && body.wholesale_price_cents !== undefined ? body.wholesale_price_cents : 100,
        body.cnam_enabled ? 1 : 0,
        body.status ?? 'active',
      );
    audit(req, { action: 'did.created', entity: 'did', entityId: info.lastInsertRowid, detail: { e164 } });
    res.status(201).json({ data: db.prepare('SELECT * FROM dids WHERE id=?').get(info.lastInsertRowid) });
  }),
);

// --------------------------------------------------- buying from a carrier ---

const searchSchema = z.object({
  area_code: z.string().regex(/^\d{3}$/, 'An area code is three digits').optional(),
  contains: z.string().regex(/^\d{2,7}$/, 'Digits only').optional(),
  // The town, spelled as the carrier holds it. Not validated beyond a length:
  // "Winston-Salem" and "St. Louis" are both real and a pattern tight enough
  // to look tidy would refuse one of them.
  locality: z.string().trim().min(2).max(60).optional(),
  // The two-letter state or province. Upper-cased here rather than asked for
  // in capitals, because "il" and "IL" are the same question.
  state: z.string().trim().length(2).transform((v) => v.toUpperCase()).optional(),
  country: z.string().length(2).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});

/**
 * What the carrier has available. Free, and buys nothing.
 *
 * Throttled because it reaches a third party on every call and a page that
 * searched on each keystroke would spend somebody's rate limit rather than
 * ours.
 */
router.get(
  '/available',
  requireRole('reseller_admin'),
  throttle({ name: 'number-search', limit: 30, windowMs: 60_000 }),
  wrap(async (req, res) => {
    const q = parse(searchSchema, req.query);
    const provider = numberProvider();
    // At least one of them, because a bare search returns the carrier's whole
    // inventory in whatever order it feels like -- twenty numbers from nowhere
    // in particular, which reads as "this is what is near me" and is not.
    if (!q.area_code && !q.contains && !q.locality && !q.state) {
      throw new HttpError(
        422,
        'Search by area code, or by town and state — otherwise the carrier answers with numbers '
          + 'from anywhere, which is no use for choosing a local one.',
      );
    }

    const numbers = await provider.search({
      areaCode: q.area_code,
      contains: q.contains,
      locality: q.locality,
      state: q.state,
      country: q.country ?? 'US',
      limit: q.limit ?? 20,
    });

    // A number already in inventory is not available to anybody, whoever holds
    // it. Marked rather than hidden, so a search for a number somebody already
    // owns explains itself instead of returning nothing.
    const held = new Set(
      db
        .prepare(`SELECT e164 FROM dids WHERE e164 IN (${numbers.map(() => '?').join(',') || "''"})`)
        .all(...numbers.map((n) => n.e164))
        .map((r) => r.e164),
    );

    res.json({
      data: numbers.map((n) => ({ ...n, already_held: held.has(n.e164) })),
      provider: provider.name,
      // Said plainly, because the difference is whether the next click spends
      // money. A simulated search returns numbers nobody can dial.
      live: provider.name !== 'simulated',
    });
  }),
);

/**
 * The Telnyx connection an account's numbers belong on, made if it has none.
 *
 * A number bought with no connection is owned and unroutable: it bills from
 * the moment it is ordered and rings nowhere, while the portal shows it
 * assigned and healthy. Refusing the purchase was one answer, and making the
 * connection is the better one -- there is exactly one right value, the
 * portal can obtain it, and asking somebody to go and fetch it from a console
 * is asking them to paste an id they have no way to check.
 *
 * ensureConnection is idempotent, so a second purchase reuses the first
 * connection instead of creating another. That matters more than it sounds:
 * two connections for one account is two places their calls could arrive,
 * with their numbers split between them.
 */
async function connectionFor(tenantId) {
  const { id } = await ensureConnection(tenantId);
  return id;
}

const orderSchema = z.object({
  // The numbers chosen, named explicitly. Never a filter: ordering by search
  // criteria buys whatever matches at the carrier's end, which is not what was
  // on screen when somebody picked.
  numbers: z.array(z.string().regex(/^\+\d{7,15}$/)).min(1).max(10),
  reseller_id: optionalId(),
  tenant_id: optionalId(),
  monthly_price_cents: z.coerce.number().min(0).optional(),
  label: z.string().optional(),
});

/**
 * Buys numbers and puts the ones the carrier confirmed into inventory.
 *
 * The only route in the portal that spends money on the way through, so:
 * every number is checked against inventory first, the carrier's per-number
 * result decides what gets written, and a number the carrier refused is
 * reported with its reason rather than recorded as owned. An inventory row
 * for a number nobody bought is worse than an error -- it is assigned to a
 * customer, and their calls go nowhere.
 */
router.post(
  '/order',
  requireRole('reseller_admin'),
  throttle({ name: 'number-order', limit: 10, windowMs: 60_000 }),
  wrap(async (req, res) => {
    const body = parse(orderSchema, req.body);
    const resellerId = req.scope.isSuper ? (body.reseller_id ?? req.scope.resellerId ?? null) : req.scope.resellerId;
    if (!resellerId) throw new HttpError(400, 'Choose which reseller owns this number');
    req.scope.assertReseller(resellerId);
    if (body.tenant_id) req.scope.assertTenant(body.tenant_id);

    const wanted = [...new Set(body.numbers)];
    const taken = db
      .prepare(`SELECT e164 FROM dids WHERE e164 IN (${wanted.map(() => '?').join(',')})`)
      .all(...wanted)
      .map((r) => r.e164);
    if (taken.length) {
      throw new HttpError(409, `Already in the inventory: ${taken.join(', ')}`);
    }

    // Which connection these numbers terminate on. The buying account's own,
    // never a platform-wide default: a connection is where calls for its
    // numbers arrive, so attaching one customer's number to another's
    // connection routes their calls into the wrong account's dialplan.
    //
    // Unassigned stock has no customer yet and so no connection. Those numbers
    // are attached when they are handed to an account, which is what the
    // assignment path below does.
    const connectionId = body.tenant_id ? await connectionFor(body.tenant_id) : '';
    const provider = numberProvider();
    const result = await provider.order({
      numbers: wanted,
      connectionId: connectionId || undefined,
    });

    // What the carrier said about each number, defaulting to the order's own
    // status for a provider that reports only at the order level.
    const perNumber = new Map(result.numbers.map((n) => [n.e164, n]));
    const insert = db.prepare(
      `INSERT INTO dids (reseller_id, tenant_id, e164, label, monthly_price_cents, status)
       VALUES (?,?,?,?,?, 'active')`,
    );

    const bought = [];
    const failed = [];
    db.transaction(() => {
      for (const e164 of wanted) {
        const outcome = perNumber.get(e164) ?? { status: result.status, error: '' };
        // 'pending' counts as bought: Telnyx settles an order after replying,
        // and the number is ours from the point the order is accepted. Only an
        // explicit failure is treated as not owned.
        if (/fail|error|rejected/i.test(outcome.status)) {
          failed.push({ e164, reason: outcome.error || outcome.status });
          continue;
        }
        const info = insert.run(
          resellerId,
          body.tenant_id ?? null,
          e164,
          body.label ?? '',
          body.monthly_price_cents ?? 100,
        );
        bought.push(db.prepare('SELECT * FROM dids WHERE id=?').get(info.lastInsertRowid));
      }
    })();

    // Put what was just bought onto the right billing method.
    //
    // After the rows are committed, and unable to fail the request. The
    // numbers are bought and paid for the moment the carrier accepts the
    // order; a follow-up call that times out must not be able to lose them.
    // What it can do is report, which is what `billing` carries back -- and
    // the sweep picks up anything that did not land.
    const billing = [];
    for (const did of bought) billing.push(await applyVoiceBilling(did));

    audit(req, {
      action: 'did.ordered',
      entity: 'did',
      detail: {
        provider: provider.name,
        order_id: result.order_id,
        bought: bought.map((d) => d.e164),
        failed,
        billing: billing.filter((b) => b.changed || b.error),
      },
    });

    res.status(bought.length ? 201 : 502).json({
      data: bought,
      failed,
      order_id: result.order_id,
      provider: provider.name,
      billing,
      // The order is accepted, not necessarily finished. Said out loud so a
      // number that is not routable for another minute is not a surprise.
      settling: /pending|processing/i.test(result.status),
    });
  }),
);

const routeSchema = z.object({
  // Deliberately its own list rather than destinationEnum(): what a *number*
  // can be pointed at is not the same set as what a menu option can reach. A
  // DID can be left unrouted and can land on a fax line, and neither of those
  // is somewhere a menu option goes; a menu option can hang up or dial an
  // outside number, and neither of those is a thing to own a phone number for.
  //
  // Two lists is still two places to forget, which is exactly what happened
  // when receptionists were added -- so anything appearing in one is worth a
  // moment's thought about the other.
  destination_type: z.enum([
    'extension', 'ivr', 'ring_group', 'queue', 'ai_receptionist', 'voicemail', 'fax', 'conference', 'unrouted',
  ]),
  destination_id: optionalId(),
  label: z.string().optional(),
  tenant_id: optionalId(),
  monthly_price_cents: z.coerce.number().min(0).optional(),
  wholesale_price_cents: z.coerce.number().min(0).optional(),
  status: z.enum(['active', 'suspended']).optional(),
});

router.patch(
  '/:id',
  wrap(async (req, res) => {
    const did = loadDid(req);
    const body = parse(routeSchema.partial(), req.body);

    // Reassigning a number between tenants is an upstream action; the
    // customer can only change where their own number rings. Echoing back
    // the unchanged tenant_id is fine -- only a real move is refused.
    const movingTenant = body.tenant_id !== undefined && body.tenant_id !== did.tenant_id;
    if (req.scope.isCustomer) {
      if (movingTenant) throw new HttpError(403, 'Contact your provider to move this number');
      requireCustomerAdmin(req);
    } else if (movingTenant && body.tenant_id !== null) {
      // Given to an account with service behind it, or not given at all. A
      // number assigned to a cancelled account looks placed and rings nothing
      // -- the dialplan renders no contexts for the account it now belongs to.
      assertTenantServed(req.scope.assertTenant(body.tenant_id), 'give it this number');
    }

    // Which account the destination has to belong to.
    //
    // The account it is *becoming*, not the one it is leaving. Checked
    // against did.tenant_id, handing a spare number to somebody was refused
    // as "that destination does not exist for this account" -- because the
    // number belonged to no account yet, so nothing in any account matched.
    // That is the one move somebody makes constantly: take a number out of
    // stock and give it to a person, which is a claim and a route in one act.
    const owner = body.tenant_id !== undefined ? body.tenant_id : did.tenant_id;

    // The same check the idle-number report makes, in one place rather than
    // two. It used to live here only, which meant the question "does this
    // number still reach anything" could only be asked by trying to save it --
    // and nothing re-asks after the save, which is exactly when destinations
    // get deleted and disabled.
    const problem = checkDidDestination(owner, {
      type: body.destination_type,
      id: body.destination_id,
    });
    if (problem) throw new HttpError(422, problem);

    // cnam_enabled is deliberately not here. Switching a listing on is not a
    // column edit: it has to reach a CNAM database before any caller sees a
    // difference, and setting the flag alone would show "CNAM" against a
    // number nothing has been published for. PUT /caller-id/numbers/:didId
    // owns it, and publishes.
    if (!req.scope.isSuper) {
      assertAtOrAboveBuyPrice(did.reseller_id, body.monthly_price_cents, did.wholesale_price_cents, did.e164);
    }
    const fields = [
      'destination_type', 'destination_id', 'label',
      'tenant_id', 'monthly_price_cents', 'wholesale_price_cents', 'status',
    ];
    const sets = [];
    const params = [];
    for (const key of fields) {
      if (body[key] === undefined) continue;
      if (req.scope.isCustomer && ['tenant_id', 'monthly_price_cents', 'status'].includes(key)) continue;
      // The price a reseller pays is the platform's to set, not the reseller's.
      if (key === 'wholesale_price_cents' && !req.scope.isSuper) continue;
      sets.push(`${key} = ?`);
      params.push(typeof body[key] === 'boolean' ? (body[key] ? 1 : 0) : body[key]);
    }
    /*
     * A number that changes hands stops ringing what it used to.
     *
     * destination_id names a row on the account that is losing it, and ids are
     * global -- so left alone, a number given to Initech goes on pointing at
     * Acme's ring group, and renders a Goto into a context the new owner does
     * not have. The Phone numbers screen used to clear it as a side effect of
     * its own destination picker, which meant the rule lived in a form; taking
     * the picker off that screen took the rule with it.
     *
     * Here instead, where it holds however the move was made -- the screen, the
     * API, or a bulk assignment -- and where the audit line below records it.
     */
    if (movingTenant && body.destination_type === undefined) {
      sets.push('destination_type = ?', 'destination_id = ?');
      params.push('unrouted', null);
    }
    // Its texting goes the same way. A toll-free verification and a 10DLC
    // campaign were the old account's paperwork, filed in its name; the new
    // owner starts unregistered and switched off, and has its own to do.
    // (sms_enabled is only cleared where texting set it: before texting it
    // was the operator's, and an operator moving a notice sender moves it.)
    if (movingTenant) {
      const texted = db
        .prepare('SELECT texting_used FROM tenants WHERE id = ?')
        .get(Number(did.tenant_id));
      if (texted?.texting_used) sets.push('sms_enabled = 0');
      sets.push(
        'sms_campaign_id = NULL', "sms_assignment_status = ''", "tollfree_status = 'not_started'",
        "tollfree_reason = ''", "tollfree_request_id = ''", "tollfree_mode = 'manual'", 'tollfree_checked_at = NULL',
        "tollfree_provider_status = ''",
        // An opening-hours schedule belongs to the account the number leaves.
        'schedule_id = NULL',
      );
    }

    if (!sets.length) throw new HttpError(400, 'Nothing to change');

    // Handing a number to a customer moves it onto that customer's connection
    // at the carrier, and taking it back detaches it. Done before the row is
    // written, and allowed to fail the request: a number recorded against an
    // account whose connection it is not on is one whose calls arrive at the
    // previous owner's dialplan -- or nowhere -- while the portal shows it
    // assigned and healthy.
    if (movingTenant) {
      const connectionId = body.tenant_id ? await connectionFor(body.tenant_id) : '';
      const provider = numberProvider();
      if (provider.name !== 'simulated') {
        await provider.attach({ e164: did.e164, connectionId });
      }
      audit(req, {
        action: 'did.attached',
        entity: 'did',
        entityId: did.id,
        tenantId: body.tenant_id ?? null,
        detail: { e164: did.e164, connection_id: connectionId, provider: provider.name },
      });
    }

    params.push(did.id);
    db.prepare(`UPDATE dids SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    // Who could text from it were the old account's people.
    if (movingTenant) db.prepare('DELETE FROM sms_number_people WHERE did_id = ?').run(did.id);
    // And the form it was verified with is about the old account's business.
    if (movingTenant) db.prepare('DELETE FROM sms_tollfree_forms WHERE did_id = ?').run(did.id);

    // Moving a number between accounts, or suspending it, changes what each
    // side can present outbound -- so both sides are re-checked, not just the
    // number that moved. The account that lost it may now be falling back to a
    // different number, which has to come off channel billing before its next
    // outbound call is rejected.
    if (movingTenant || body.status !== undefined) {
      for (const tenantId of new Set([did.tenant_id, body.tenant_id].filter(Boolean))) {
        await reconcileTenantBilling(tenantId);
      }
      if (!did.tenant_id && !body.tenant_id) {
        await applyVoiceBilling(db.prepare('SELECT * FROM dids WHERE id=?').get(did.id));
      }
    }

    audit(req, {
      action: 'did.updated',
      entity: 'did',
      entityId: did.id,
      tenantId: did.tenant_id,
      detail: body,
    });
    res.json({ data: withDestinationLabel(withoutBuyPrice(req, db.prepare('SELECT * FROM dids WHERE id=?').get(did.id))) });
  }),
);

/**
 * Removes a number from the inventory, and from the customer's trunk.
 *
 * Deleting the row used to be the whole of this, and that left the number
 * attached to the account's connection at Telnyx. The consequences are all
 * silent: the number keeps arriving at that customer's dialplan with no row
 * here to say why, it keeps being billed, it cannot be handed to anybody else
 * because Telnyx already has it on a connection, and it is what makes the
 * connection undeletable when the account is eventually closed. Nothing in
 * the portal shows any of it -- the number is simply gone from the screen.
 *
 * Detached, not released. Those are different acts and only one of them is
 * reversible: detaching takes the number off the trunk and leaves it owned, so
 * it can be re-imported or given to another account; releasing hands it back
 * to Telnyx, stops the billing, and somebody else can buy it minutes later.
 * "Delete this row" is not authority to give a number away for good, so this
 * takes the reversible half and leaves the number in the account's carrier
 * inventory, where the sync will find it again.
 *
 * The detach runs before the delete and is allowed to fail the request. The
 * alternative -- delete the row, then try -- is how a number ends up on a
 * trunk with nothing anywhere recording that it is there, which is precisely
 * the state this is fixing.
 */
router.delete(
  '/:id',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const did = loadDid(req);

    const provider = numberProvider();
    let detached = null;
    try {
      detached = await provider.detach({ e164: did.e164 });
    } catch (err) {
      throw new HttpError(
        err.status === 422 ? 422 : 502,
        `${did.e164} could not be taken off its connection at ${provider.name}, so it has not been ` +
          `deleted -- it would have kept receiving calls with nothing here recording it. ${err.message}`,
      );
    }

    db.prepare('DELETE FROM dids WHERE id = ?').run(did.id);
    audit(req, {
      action: 'did.deleted',
      entity: 'did',
      entityId: did.id,
      tenantId: did.tenant_id,
      detail: { e164: did.e164, provider: provider.name, detached },
    });

    // The account has one fewer number, so what its lines fall back to
    // presenting may have just changed -- and the number they now present has
    // to be off channel billing.
    if (did.tenant_id) await reconcileTenantBilling(did.tenant_id);

    res.json({ ok: true, detached });
  }),
);

function loadDid(req) {
  const did = db.prepare('SELECT * FROM dids WHERE id = ?').get(Number(req.params.id));
  if (!did) throw new HttpError(404, 'Number not found');
  if (req.scope.isCustomer) {
    if (did.tenant_id !== req.scope.tenantId) throw new HttpError(404, 'Number not found');
  } else {
    req.scope.assertReseller(did.reseller_id);
  }
  return did;
}

/**
 * Resolves destination_id into something a UI can print, and says how the
 * number is billed.
 *
 * The billing method here is the one the number *should* have, computed from
 * this database, not the one the carrier currently has it on -- asking the
 * carrier is a request per number and this renders a list. The two agree
 * unless something failed, which is what the sweep is for.
 *
 * It carries its reason because "pay-per-minute" with nothing beside it looks
 * like an oversight. It is usually the opposite: a deliberate refusal to put a
 * number on channel billing because the account presents it on outbound calls,
 * and Telnyx rejects outbound calls from a channel-billed number.
 */
function withDestinationLabel(did) {
  if (!did) return did;
  const billing = channelBillingEnabled() ? intendedBilling(did) : null;
  return {
    ...did,
    destination_label: didDestinationLabel(did),
    voice_billing: billing?.method ?? '',
    voice_billing_reason: billing?.reason ?? '',
  };
}
