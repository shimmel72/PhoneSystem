import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { requireRole } from '../middleware/auth.js';
import { HttpError, wrap, parse, optionalId } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { listRates, rateFor, rateReview, upsertRate } from '../services/tax.js';
import { stateChecked } from '../services/tenant-tax.js';
import {
  addSurcharge, citiesOf, countiesForZip, countiesOf, isItemised, itemisedStates, listSurcharges, removeSurcharge,
  resolveBillingPlace, surchargeReview, updateSurcharge,
} from '../services/tax-surcharges.js';
import { wholesaleDeck, rerateTenant, tenantsPricedBy, pricedAsRungFrom } from '../services/rating.js';
import { asterisk } from '../services/asterisk.js';
import { loadTrunkProvider, adoptConnectionForTenant, outboundProfileId } from '../services/trunk-provider.js';
import { numberProvider } from '../services/number-provider.js';
import { sweepVoiceBilling, channelBillingEnabled } from '../services/voice-billing.js';
import { recentHits } from '../services/ceiling-alerts.js';
import { CSV_SECTIONS, taxReport, taxReportCsv, taxReportFiles } from '../services/tax-report.js';
import { defaultRange, form499Csv, form499Report } from '../services/form-499.js';
import { tar } from '../lib/tar.js';
import { listAgreements, readAgreement } from '../services/agreements.js';
import { renderSamples } from '../services/email-samples.js';
import { isWholesale } from '../services/branding.js';
import { providerReport, e911Unsent } from '../lib/provider-report.js';

export const router = Router();

// ----------------------------------------------------------------- trunks ---
//
// Trunks and rate decks are the platform's, and only the platform's.
//
// Both describe what the platform pays to carry a call, and a reseller
// reading either can work backwards to their own cost -- a rate deck is the
// wholesale price of every destination, laid out. They were visible to
// resellers because the tables carry an owner and the idea was that a
// reseller might bring their own carrier; that is a real thing to want and it
// is not what this exposed.

/** Carrier trunks: platform-owned, or a reseller bringing their own. */
router.get(
  '/trunks',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const s = req.scope;
    // Who each trunk belongs to, by name. Per-customer trunks made the id on
    // its own useless -- a list of "tenant 14" is not something anybody can
    // act on, and it is the customer name that says whose calls stop if the
    // trunk is down.
    const owned = `SELECT t.*,
                          CASE t.owner_type
                            WHEN 'tenant'   THEN (SELECT name FROM tenants   WHERE id = t.owner_id)
                            WHEN 'reseller' THEN (SELECT name FROM resellers WHERE id = t.owner_id)
                          END AS owner_name
                     FROM trunks t`;
    // Inside one customer: its own trunks first, then the shared ones that
    // carry its calls when it has none -- its reseller's and the platform's.
    // A customer's trunk is part of that customer's phone system, and a
    // screen inside one that showed "no trunks" with the account's own trunk
    // in the table was the reason this filter exists.
    const tenantId = req.query.tenantId ? s.assertTenant(req.query.tenantId).id : null;
    const rows = tenantId
      ? db
          .prepare(
            `${owned}
              WHERE (t.owner_type='tenant' AND t.owner_id=?)
                 OR t.owner_type='platform'
                 OR (t.owner_type='reseller' AND t.owner_id=(SELECT reseller_id FROM tenants WHERE id=?))
              ORDER BY CASE t.owner_type WHEN 'tenant' THEN 0 WHEN 'reseller' THEN 1 ELSE 2 END, t.name`,
          )
          .all(tenantId, tenantId)
      : s.unbounded
        ? db.prepare(`${owned} ORDER BY t.name`).all()
        : // Inside a reseller: the platform's, theirs, and every one of their
          // customers' -- the trunks that carry that book's calls.
          db
            .prepare(
              `${owned}
                WHERE t.owner_type='platform'
                   OR (t.owner_type='reseller' AND t.owner_id=?)
                   OR (t.owner_type='tenant' AND t.owner_id IN (SELECT id FROM tenants WHERE reseller_id=?))
                ORDER BY t.name`,
            )
            .all(s.resellerId, s.resellerId);
    // What the switch says, not what the column says.
    //
    // trunks.status defaults to 'registered', so a trunk reads as up from the
    // moment it is created and goes on saying so whatever the carrier thinks.
    // Registration state changes without anybody touching the portal -- that
    // is precisely why it has to be watched rather than recorded.
    const pbx = asterisk();

    // The reason listTrunks could not answer, kept rather than discarded.
    // `.catch(() => [])` threw away the one thing the page needed.
    let live = new Map();
    let listError = null;
    try {
      live = new Map((await pbx.listTrunks()).map((t) => [t.id, t]));
    } catch (err) {
      listError = err.message;
    }

    // Why the switch could not be asked, when that is what happened.
    //
    // listTrunks catches each AMI action separately and returns rows with a
    // null live_state, so "the portal cannot reach Asterisk" and "Asterisk
    // has never heard of this trunk" arrive here looking identical -- and the
    // page rendered the first as a shrug. The connection is what tells them
    // apart, and it already knows the reason: refused, timed out and
    // authentication failed are three different faults with three different
    // fixes, and a badge saying "unreachable" sends somebody to read logs for
    // something this process was told directly.
    //
    // Every path that ends in a null live_state has to end in a reason too.
    // The first version asked only whether the connection was down, so a
    // switch that was connected but not answering actions -- and a status()
    // call that failed outright -- both came back as "unreachable, no idea",
    // which is the shrug this was written to remove.
    const health = await pbx.status().catch((err) => ({ failed: err.message }));
    const switchError = health.failed
      ? `the portal could not read the switch status: ${health.failed}`
      : health.connected === false
        ? health.error || 'the portal is not connected to Asterisk'
        : listError
          ? `Asterisk is connected but did not answer: ${listError}`
          : null;

    // Never hand carrier passwords to a reseller console.
    res.json({
      data: rows.map((t) => {
        const now = live.get(t.id);
        return {
          ...t,
          password: s.isSuper ? t.password : '********',
          // Kept separate from `status` rather than overwriting it: one is
          // what somebody configured, the other is what is happening, and
          // conflating them is how the original became decorative.
          live_state: now?.live_state ?? null,
          registered: now?.registered ?? null,
          on_switch: now?.on_switch ?? null,
          live_detail: now?.detail ?? null,
          switch_error: switchError,
          simulated: now?.simulated ?? false,
        };
      }),
    });
  }),
);

const trunkSchema = z.object({
  name: z.string().min(2),
  provider: z.string().optional(),
  host: z.string().min(3, 'Carrier host is required'),
  port: z.coerce.number().min(1).max(65535).optional(),
  username: z.string().optional(),
  password: z.string().optional(),
  // transport-tls-carrier is the one to pick for an encrypted carrier leg: it
  // is a transport of its own in pjsip-transports.conf because it needs
  // verify_server, which the handset transport (the server side of a TLS
  // connection) has no use for. Anything with "tls" in the name gets SDES with
  // optimistic off -- see renderTrunks.
  transport: z
    .enum([
      'transport-udp', 'transport-tcp', 'transport-tls', 'transport-tls-carrier', 'transport-wss',
    ])
    .optional(),
  max_channels: z.coerce.number().min(1).optional(),
  registration: z.coerce.boolean().optional(),
  status: z.enum(['registered', 'offline', 'disabled']).optional(),
  owner_type: z.enum(['platform', 'reseller', 'tenant']).optional(),
  owner_id: optionalId(),
});

router.post(
  '/trunks',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const body = parse(trunkSchema, req.body);
    const ownerType = req.scope.isSuper ? (body.owner_type ?? 'platform') : 'reseller';
    // A tenant-owned trunk needs its owner as much as a reseller-owned one
    // does: the owner is what decides which context its calls land in, and a
    // tenant trunk owned by nobody renders into from-pstn for every account.
    const ownerId =
      ownerType === 'platform'
        ? null
        : ownerType === 'reseller' && !req.scope.isSuper
          ? req.scope.resellerId
          : body.owner_id;
    if (ownerType !== 'platform' && !ownerId) throw new HttpError(400, 'Choose who this trunk belongs to');
    if (ownerType === 'tenant') req.scope.assertTenant(ownerId);

    // The carrier's half.
    //
    // A trunk has two ends and this only ever built one of them: somebody
    // filled in credentials here and created the matching connection in the
    // carrier console by hand, and any difference between the two showed up
    // as a registration refused with nothing to say which side was wrong.
    //
    // Adopt before creating. A connection with this name already existing is
    // the normal case on an account that has been used before, and making a
    // second one leaves the numbers on one and the switch registering to the
    // other.
    const carrier = await provisionAtCarrier(body);

    const info = db
      .prepare(
        `INSERT INTO trunks (owner_type, owner_id, name, provider, host, port, username, password,
                             transport, max_channels, registration, status,
                             provider_connection_id, provider_state)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        ownerType,
        ownerId,
        body.name,
        body.provider ?? '',
        body.host,
        body.port ?? 5060,
        // What the carrier accepted, never what was asked for -- a row
        // carrying a credential the carrier never agreed to is a
        // registration that fails for a reason neither side explains.
        carrier.username ?? body.username ?? '',
        carrier.password ?? body.password ?? '',
        body.transport ?? 'transport-udp',
        body.max_channels ?? 100,
        body.registration === false ? 0 : 1,
        body.status ?? 'registered',
        carrier.id ?? '',
        carrier.state,
      );
    audit(req, {
      action: 'trunk.created',
      entity: 'trunk',
      entityId: info.lastInsertRowid,
      // The connection id, never the secret it came with.
      detail: { name: body.name, carrier: carrier.state, connection_id: carrier.id ?? null },
    });

    // A trunk made for one customer tells that customer's account which
    // connection its numbers terminate on -- the same thing creating an
    // account does, because this screen is the other way a customer ends up
    // with a trunk, and an account whose connection field is empty orders its
    // first number onto a second connection nobody asked for.
    const adopted =
      ownerType === 'tenant'
        ? adoptConnectionForTenant({ db, tenantId: ownerId, connectionId: carrier.id, state: carrier.state })
        : { adopted: false };
    if (adopted.adopted) {
      audit(req, {
        action: 'tenant.connection_created',
        entity: 'tenant',
        entityId: ownerId,
        tenantId: ownerId,
        detail: { connection_id: adopted.connectionId, from: 'trunk' },
      });
    }

    res.status(201).json({
      data: db.prepare('SELECT * FROM trunks WHERE id=?').get(info.lastInsertRowid),
      carrier: {
        state: carrier.state,
        id: carrier.id ?? null,
        connection_assigned: adopted.adopted ? ownerId : null,
        warning: [carrier.warning, adopted.warning].filter(Boolean).join(' ') || null,
      },
    });
  }),
);

router.patch(
  '/trunks/:id',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const trunk = loadTrunk(req);
    const body = parse(trunkSchema.partial(), req.body);
    const sets = [];
    const params = [];
    for (const [k, v] of Object.entries(body)) {
      if (v === undefined || ['owner_type', 'owner_id'].includes(k)) continue;
      sets.push(`${k} = ?`);
      params.push(typeof v === 'boolean' ? (v ? 1 : 0) : v);
    }
    if (!sets.length) throw new HttpError(400, 'Nothing to change');
    params.push(trunk.id);
    db.prepare(`UPDATE trunks SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    audit(req, { action: 'trunk.updated', entity: 'trunk', entityId: trunk.id, detail: body });
    res.json({ data: db.prepare('SELECT * FROM trunks WHERE id=?').get(trunk.id) });
  }),
);

router.delete(
  '/trunks/:id',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const trunk = loadTrunk(req);
    db.prepare('DELETE FROM trunks WHERE id = ?').run(trunk.id);
    audit(req, { action: 'trunk.deleted', entity: 'trunk', entityId: trunk.id });
    res.json({ ok: true });
  }),
);

/**
 * Finds or creates this trunk at the carrier.
 *
 * Never fatal. A carrier that cannot be reached should not stop the trunk
 * being recorded -- the row is still the thing the switch is configured from,
 * and losing the whole save because an API call timed out is worse than
 * saving it and saying the carrier half is outstanding.
 */
async function provisionAtCarrier(body) {
  // Only for a provider this knows how to talk to. A hand-managed carrier is
  // a legitimate thing to have, and inventing a connection at the wrong one
  // is not a recoverable mistake.
  if ((body.provider ?? '').trim().toLowerCase() !== 'telnyx') {
    return { state: 'not_attempted', warning: null };
  }

  const provider = await loadTrunkProvider();
  try {
    const existing = await provider.findByName(body.name);
    if (existing) {
      return {
        state: 'adopted',
        id: existing.id,
        username: existing.username || undefined,
        // Telnyx does not return the password of a connection it already
        // has, so this cannot be filled in and must not be guessed.
        password: undefined,
        warning:
          `A connection named "${body.name}" already existed at the carrier, so it was used ` +
          'rather than creating a second one. Its password cannot be read back -- enter the ' +
          'one you set at the carrier, or reset it there.',
      };
    }

    const made = await provider.create({
      name: body.name,
      username: body.username,
      password: body.password,
      // Same profile as a customer trunk gets. A connection made from this
      // screen and one made with an account should not differ in whether the
      // customer can call out.
      outboundProfileId: outboundProfileId(),
    });
    return {
      state: made.simulated ? 'simulated' : 'created',
      id: made.id,
      username: made.username,
      password: made.password,
      warning: made.outbound_profile
        ? null
        : // Without one, the connection registers and receives calls and
          // every outbound call is rejected. Creating a profile is where
          // outbound spending is configured, so the portal names an existing
          // one rather than making one silently.
          outboundProfileId()
          ? `The outbound voice profile ${outboundProfileId()} was requested and the carrier did not ` +
            'apply it, so outbound calls will be rejected. Check the id belongs to this Telnyx ' +
            'account: npm run telnyx-profiles'
          : 'No outbound voice profile is attached to this connection, so outbound calls will be ' +
            'rejected by the carrier. Set TELNYX_OUTBOUND_VOICE_PROFILE_ID in server/.env -- ' +
            'npm run telnyx-profiles lists the ids on your account.',
    };
  } catch (err) {
    return {
      state: 'failed',
      warning: `The trunk was saved, but the carrier half was not created: ${err.message}`,
    };
  }
}

function loadTrunk(req) {
  const trunk = db.prepare('SELECT * FROM trunks WHERE id = ?').get(Number(req.params.id));
  if (!trunk) throw new HttpError(404, 'Trunk not found');
  if (req.scope.isSuper) return trunk;
  if (trunk.owner_type === 'reseller' && trunk.owner_id === req.scope.resellerId) return trunk;
  throw new HttpError(403, 'Platform trunks can only be changed by the platform operator');
}

// ------------------------------------------------------------- rate decks ---
//
// One deck. Every account on the platform is priced from the same wholesale
// rates, and what differs between two of them is the tax for the state each is
// billed in -- resolved onto the account when its trunk is created.
//
// So there is nothing here to create, delete or put in effect. Those routes
// existed to manage a shelf of decks, and every one of them had the same
// failure at the bottom of it: a deck is created empty, an empty deck matches
// no prefix, and a call priced against no prefix costs zero with no error
// anywhere. What is left is the deck itself and the rates in it.

/**
 * The wholesale deck, the accounts it prices, and anything retired.
 *
 * Retired decks are listed rather than hidden. A deployment upgraded from the
 * per-owner arrangement still has those rows, somebody spent time on the rates
 * in them, and a deck that prices nobody sitting unlabelled in a list is
 * exactly the confusion this change was meant to end.
 */
router.get(
  '/rate-decks',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const deck = wholesaleDeck();
    const rows = db.prepare('SELECT * FROM rate_decks ORDER BY id').all();
    const decorate = (d) => ({
      ...d,
      rate_count: db.prepare('SELECT count(*) AS n FROM rates WHERE deck_id=?').get(d.id).n,
      wholesale: d.id === deck.id,
      // Editable by the platform only. A reseller reads the wholesale rates
      // -- they are the cost their margin is measured against -- and does not
      // set them.
      editable: req.scope.isSuper && d.id === deck.id,
      tenant_count: tenantsPricedBy(d.id).length,
    });
    res.json({
      data: decorate(deck),
      retired: rows.filter((d) => d.id !== deck.id).map(decorate),
      // UTC, as call records are. Empty while it has not been decided.
      priced_as_rung_from: pricedAsRungFrom(),
    });
  }),
);

/** Rename the wholesale deck, or change what it is priced in. */
router.put(
  '/rate-decks/:id',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const deck = loadDeck(req, { forWrite: true });
    const body = parse(
      z.object({
        name: z.string().min(1, 'Give the deck a name').max(120).optional(),
        currency: z.string().length(3).optional(),
      }),
      req.body,
    );
    db.prepare('UPDATE rate_decks SET name = ?, currency = ? WHERE id = ?').run(
      (body.name ?? deck.name).trim(),
      body.currency ?? deck.currency,
      deck.id,
    );
    audit(req, {
      action: 'rate_deck.updated',
      entity: 'rate_deck',
      entityId: deck.id,
      detail: { was: deck.name, now: body.name ?? deck.name },
    });
    res.json({ data: db.prepare('SELECT * FROM rate_decks WHERE id=?').get(deck.id) });
  }),
);

router.get(
  '/rate-decks/:id/rates',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const deck = loadDeck(req);
    res.json({
      data: db.prepare('SELECT * FROM rates WHERE deck_id = ? ORDER BY prefix').all(deck.id),
    });
  }),
);

const rateSchema = z.object({
  prefix: z.string().regex(/^\d{1,7}$/, 'Prefix must be digits'),
  description: z.string().optional(),
  millicents_per_min: z.coerce.number().min(0),
  connect_fee_millicents: z.coerce.number().min(0).optional(),
  increment_sec: z.coerce.number().min(1).max(60).optional(),
});

router.post(
  '/rate-decks/:id/rates',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const deck = loadDeck(req, { forWrite: true });
    const body = parse(rateSchema, req.body);
    const existing = db.prepare('SELECT id FROM rates WHERE deck_id=? AND prefix=?').get(deck.id, body.prefix);
    if (existing) {
      db.prepare(
        `UPDATE rates SET description=?, millicents_per_min=?, connect_fee_millicents=?, increment_sec=?
          WHERE id=?`,
      ).run(
        body.description ?? '',
        body.millicents_per_min,
        body.connect_fee_millicents ?? 0,
        body.increment_sec ?? 6,
        existing.id,
      );
    } else {
      db.prepare(
        `INSERT INTO rates (deck_id, prefix, description, millicents_per_min, connect_fee_millicents, increment_sec)
         VALUES (?,?,?,?,?,?)`,
      ).run(
        deck.id,
        body.prefix,
        body.description ?? '',
        body.millicents_per_min,
        body.connect_fee_millicents ?? 0,
        body.increment_sec ?? 6,
      );
    }
    audit(req, { action: 'rate.upserted', entity: 'rate_deck', entityId: deck.id, detail: body });
    res.status(201).json({ data: db.prepare('SELECT * FROM rates WHERE deck_id=? AND prefix=?').get(deck.id, body.prefix) });
  }),
);

router.delete(
  '/rate-decks/:id/rates/:rateId',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const deck = loadDeck(req, { forWrite: true });
    db.prepare('DELETE FROM rates WHERE id = ? AND deck_id = ?').run(Number(req.params.rateId), deck.id);
    audit(req, { action: 'rate.deleted', entity: 'rate_deck', entityId: deck.id });
    res.json({ ok: true });
  }),
);

/**
 * Re-prices historical calls after a rate or a tax rate changes.
 *
 * Both, deliberately. rerateTenant() re-runs the wholesale rate *and* the tax
 * snapshot on the account, so this is also how a corrected state rate reaches
 * calls that were already costed -- which is a decision somebody makes here,
 * with an audit entry, rather than something that happens as a side effect of
 * editing a row in the tax table.
 *
 * It does not carry the change in how a dialled number is looked up back in
 * time: a call from before that is re-priced by the digits as they were typed.
 */
router.post(
  '/rate-decks/:id/rerate',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    loadDeck(req, { forWrite: true });
    const body = parse(
      z.object({ tenant_id: z.coerce.number().optional(), from: z.string().optional(), to: z.string().optional() }),
      req.body ?? {},
    );
    const targets = body.tenant_id ? [req.scope.assertTenant(body.tenant_id).id] : req.scope.tenantIds();
    let total = 0;
    for (const id of targets) total += rerateTenant(id, { from: body.from, to: body.to });
    audit(req, { action: 'cdr.rerated', entity: 'rate_deck', entityId: req.params.id, detail: { calls: total } });
    res.json({ data: { rerated_calls: total, tenants: targets.length } });
  }),
);

function loadDeck(req, { forWrite = false } = {}) {
  const deck = db.prepare('SELECT * FROM rate_decks WHERE id = ?').get(Number(req.params.id));
  if (!deck) throw new HttpError(404, 'Rate deck not found');
  if (!forWrite) return deck;
  if (!req.scope.isSuper) {
    throw new HttpError(403, 'The wholesale rates can only be changed by the platform operator');
  }
  // A retired deck is read-only for everybody. Editing rates that price
  // nobody is work that quietly does nothing.
  if (deck.id !== wholesaleDeck().id) {
    throw new HttpError(
      409,
      `"${deck.name}" is a retired deck and prices no accounts. Every account is priced from the ` +
        'wholesale deck -- edit that one.',
    );
  }
  return deck;
}

/**
 * The tax actually riding on wholesale, by state, with the accounts behind it.
 *
 * Built from the snapshots on the accounts rather than from the tax table, and
 * that is the whole value of it. The tax table lists fifty states, most of
 * which price nobody; this lists the handful in use and, crucially, the
 * accounts sitting on no rate at all -- costed at bare wholesale, which is
 * understated by whatever their state charges and looks exactly like a correct
 * number everywhere else in the portal.
 */
router.get(
  '/call-tax',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const rows = db
      .prepare(
        `SELECT coalesce(tax_state,'') AS state, coalesce(tax_pct,0) AS tax_pct, count(*) AS accounts
           FROM tenants
          GROUP BY coalesce(tax_state,''), coalesce(tax_pct,0)
          ORDER BY count(*) DESC, state`,
      )
      .all();
    res.json({
      data: rows.map((r) => ({
        state: r.state,
        // Named from the tax table rather than stored twice: a state renamed
        // there would otherwise keep its old name here forever.
        name: r.state ? (rateFor(r.state)?.name ?? '') : 'No billing state',
        tax_pct: r.tax_pct,
        accounts: r.accounts,
        known: Boolean(r.state),
      })),
    });
  }),
);

// ------------------------------------------------------------- tax rates ---

/**
 * What a quote and an invoice are taxed at, by state.
 *
 * Readable by anybody who sells, because a reseller quoting into Texas needs
 * to see the rate they are quoting. Writable only by the platform: a reseller
 * editing their own tax rate is a reseller deciding how much tax to collect,
 * which is not theirs to decide.
 */
router.get(
  '/tax-rates',
  wrap(async (req, res) => {
    if (!req.scope.isSuper && !req.scope.isReseller) {
      throw new HttpError(403, 'Tax rates are for the platform and its resellers');
    }
    // `checked`: everything an account in the state pays has been verified,
    // for whoever is putting one there (Customers).
    res.json({ data: listRates().map((r) => ({ ...r, checked: stateChecked(r) })), review: rateReview() });
  }),
);

router.put(
  '/tax-rates/:state',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const body = parse(
      z.object({
        name: z.string().min(1).max(60),
        tax_pct: z.coerce.number().min(0).max(100),
        e911_cents: z.coerce.number().int().min(0).max(10000),
        note: z.string().max(400).optional(),
        basis: z.enum(['communications', 'sales-tax proxy']).optional(),
        // Ticking this is a person saying they checked it against a source.
        // Never inferred from the fact that somebody edited the row.
        verified: z.boolean().optional(),
        // Bill this state line by line -- federal and state universal
        // service, state, county and city surcharges -- in place of the one
        // percentage. See services/tax-surcharges.js.
        itemised: z.boolean().optional(),
      }),
      req.body,
    );
    const rate = upsertRate({
      itemised: body.itemised,
      state: req.params.state,
      name: body.name,
      taxPct: body.tax_pct,
      e911Cents: body.e911_cents,
      note: body.note ?? '',
      basis: body.basis,
      verifiedBy: body.verified ? req.user.email : undefined,
    });

    audit(req, {
      action: 'tax_rate.updated',
      entity: 'tax_rate',
      detail: {
        state: rate.state,
        tax_pct: rate.tax_pct,
        e911_cents: rate.e911_cents,
        verified: Boolean(body.verified),
        ...(body.itemised !== undefined ? { itemised: body.itemised } : {}),
      },
    });
    res.json({ data: rate });
  }),
);

// ------------------------------------------------------------ surcharges ---

/**
 * The itemised surcharges: federal and state universal service, and the
 * state, county and city lines of the states billed that way.
 *
 * Read by anybody who sells, like the rates above -- a reseller quoting into
 * Jefferson County needs to see what the quote will carry. Written by the
 * platform alone: what tax to collect is not a reseller's to decide.
 */
const sells = (req) => {
  if (!req.scope.isSuper && !req.scope.isReseller) {
    throw new HttpError(403, 'Tax rates are for the platform and its resellers');
  }
};

router.get(
  '/tax-surcharges',
  wrap(async (req, res) => {
    sells(req);
    res.json({ data: listSurcharges(), states: itemisedStates(), review: surchargeReview() });
  }),
);

/**
 * The counties and cities an account or a quote in this state is chosen
 * from, and -- given a ZIP code -- which county that ZIP is in, so the form
 * can fill the county in when there is only one it could be.
 */
router.get(
  '/tax-places',
  wrap(async (req, res) => {
    sells(req);
    const state = String(req.query.state ?? '').toUpperCase().slice(0, 2);
    const zip = /^\d{5}/.exec(String(req.query.zip ?? ''))?.[0] ?? '';
    // For an account that exists, what the invoice would work out with no
    // county chosen -- its verified 911 address first, then the ZIP being
    // typed -- so the form says what will be charged, not a guess of its own.
    let resolved = null;
    if (req.query.tenantId) {
      req.scope.assertTenant(req.query.tenantId);
      resolved = resolveBillingPlace({
        id: Number(req.query.tenantId),
        billing_state: state,
        billing_county: '',
        address: zip ? `x ${zip}` : '',
      });
    }
    res.json({
      data: {
        state,
        itemised: isItemised(state),
        counties: countiesOf(state),
        cities: citiesOf(state),
        zip_counties: resolved ? resolved.candidates : zip ? countiesForZip(state, zip) : [],
        resolved: resolved ? { county: resolved.county, source: resolved.source } : null,
      },
    });
  }),
);

const surchargeFields = {
  name: z.string().trim().min(1).max(80),
  // A percentage of the bill, or cents per line -- which, the row says.
  rate: z.coerce.number().min(0).max(10000),
  applies_to_pct: z.coerce.number().min(0).max(100),
  enabled: z.boolean(),
  note: z.string().max(600),
  // A person saying they checked the figure against its source.
  verified: z.boolean(),
};

router.put(
  '/tax-surcharges/:id',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const body = parse(z.object(surchargeFields).partial().strict(), req.body);
    if (body.rate !== undefined && body.rate > 100) {
      const row = listSurcharges().find((r) => r.id === Number(req.params.id));
      if (row?.kind !== 'per_line') throw new HttpError(422, 'A percentage cannot be more than 100');
    }
    const row = updateSurcharge(Number(req.params.id), {
      name: body.name,
      rate: body.rate,
      appliesToPct: body.applies_to_pct,
      enabled: body.enabled,
      note: body.note,
      verifiedBy: body.verified ? req.user.email : undefined,
    });
    audit(req, {
      action: 'tax_surcharge.updated',
      entity: 'tax_surcharge',
      entityId: row.id,
      detail: { code: row.code, name: row.name, rate: row.rate, applies_to_pct: row.applies_to_pct, enabled: Boolean(row.enabled), verified: Boolean(body.verified) },
    });
    res.json({ data: row });
  }),
);

router.post(
  '/tax-surcharges',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const body = parse(
      z
        .object({
          state: z.string().trim().length(2),
          level: z.enum(['state', 'county', 'city']),
          jurisdiction: z.string().trim().max(60).optional(),
          name: surchargeFields.name,
          kind: z.enum(['percent', 'per_line']).optional(),
          rate: surchargeFields.rate,
          applies_to_pct: surchargeFields.applies_to_pct.optional(),
          note: surchargeFields.note.optional(),
        })
        .strict(),
      req.body,
    );
    if ((body.kind ?? 'percent') === 'percent' && body.rate > 100) throw new HttpError(422, 'A percentage cannot be more than 100');
    const row = addSurcharge({
      state: body.state,
      level: body.level,
      jurisdiction: body.jurisdiction ?? '',
      name: body.name,
      kind: body.kind ?? 'percent',
      rate: body.rate,
      appliesToPct: body.applies_to_pct ?? 100,
      note: body.note ?? '',
    });
    audit(req, {
      action: 'tax_surcharge.created',
      entity: 'tax_surcharge',
      entityId: row.id,
      detail: { code: row.code, name: row.name, kind: row.kind, rate: row.rate },
    });
    res.status(201).json({ data: row });
  }),
);

router.delete(
  '/tax-surcharges/:id',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const row = removeSurcharge(Number(req.params.id));
    audit(req, { action: 'tax_surcharge.deleted', entity: 'tax_surcharge', entityId: row.id, detail: { code: row.code, name: row.name, rate: row.rate } });
    res.json({ data: { id: row.id } });
  }),
);

// ------------------------------------------------------- inbound channels ---

/** Planning figure: peak simultaneous calls per active seat. */
const CONCURRENCY_PER_SEAT = Number(process.env.CONCURRENCY_PER_SEAT || 0.15);

/**
 * Inbound capacity, and whether there is enough of it.
 *
 * Channel billing buys concurrency, not minutes: **one channel carries one
 * simultaneous inbound call**. Unlimited minutes are then free, and the only
 * way to run out is to have more calls arriving at once than channels bought
 * -- at which point Telnyx returns busy to the caller. Nothing in the portal
 * would otherwise show that, because every individual call looks fine and the
 * ones that never connected leave no CDR.
 *
 * So this reports what is bought against what is needed, and the needed figure
 * is deliberately above the mean. Traffic arrives in bursts; a pool sized to
 * the average turns every burst into a busy signal.
 */
router.get(
  '/inbound-channels',
  requireRole('super_admin'),
  wrap(async (_req, res) => {
    const provider = numberProvider();
    const seats = db
      .prepare(`SELECT COUNT(*) AS n FROM extensions WHERE status = 'active'`)
      .get().n;

    let channels = null;
    let error = null;
    try {
      channels = await provider.inboundChannels();
    } catch (err) {
      error = err.message;
    }

    const load = seats * CONCURRENCY_PER_SEAT;
    // Square-root staffing, a close enough stand-in for Erlang-B. The margin
    // over the mean is what absorbs bursts, and it grows more slowly than the
    // load, which is why pooling across the whole platform is cheaper per seat
    // than buying per account.
    const needed = seats ? Math.ceil(load + 1.5 * Math.sqrt(load)) : 0;

    res.json({
      data: {
        provider: provider.name,
        enabled: channelBillingEnabled(),
        channels,
        error,
        seats,
        concurrency_per_seat: CONCURRENCY_PER_SEAT,
        needed,
        short_by: channels === null ? null : Math.max(0, needed - channels),
        calls_per_channel: 1,
      },
    });
  }),
);

router.put(
  '/inbound-channels',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const body = parse(z.object({ channels: z.coerce.number().int().min(0).max(10_000) }), req.body);
    const provider = numberProvider();
    const before = await provider.inboundChannels().catch(() => null);
    const channels = await provider.setInboundChannels(body.channels);
    audit(req, {
      action: 'inbound_channels.set',
      entity: 'platform',
      detail: { provider: provider.name, from: before, to: channels },
    });
    res.json({ data: { channels, provider: provider.name } });
  }),
);

/**
 * Re-checks every number's billing method against the carrier.
 *
 * The backstop for the per-number calls being best-effort, and the only thing
 * that catches numbers which arrived by a route that never ordered them --
 * ported in, or bought in the Telnyx console and picked up by the sync. Those
 * are on whatever the carrier defaulted them to, which is pay-per-minute.
 */
router.post(
  '/voice-billing/sweep',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const result = await sweepVoiceBilling();
    audit(req, { action: 'voice_billing.swept', entity: 'platform', detail: result });
    res.json({ data: result });
  }),
);

/**
 * Recent outbound-ceiling refusals across the platform.
 *
 * The screen behind the email. An alert says one account hit its ceiling; the
 * question that follows is always "which accounts, how often, dialling what",
 * and answering that from the Asterisk log means having shell access at the
 * moment somebody is deciding whether to suspend a customer.
 */
router.get(
  '/ceiling-hits',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const minutes = Math.min(43_200, Math.max(1, Number(req.query.minutes) || 1440));
    const rows = db
      .prepare(
        `SELECT h.tenant_id, t.name AS tenant_name, count(*) AS hits,
                max(h.ceiling) AS ceiling, min(h.at) AS first_at, max(h.at) AS last_at,
                max(h.alerted_at) AS last_alert_at
           FROM outbound_ceiling_hits h
           LEFT JOIN tenants t ON t.id = h.tenant_id
          WHERE h.at >= datetime('now', ?)
          GROUP BY h.tenant_id
          ORDER BY hits DESC`,
      )
      .all(`-${minutes} minutes`);
    res.json({
      data: rows.map((r) => ({ ...r, ...recentHits(r.tenant_id, minutes) })),
      window_minutes: minutes,
    });
  }),
);

// --------------------------------------------------------------- tax tool ---
//
// Everything monetary that went through the portal in a year, for whoever
// prepares the platform's taxes. The platform operator's alone: it lays out
// every reseller's earnings and every customer's bill side by side, which is
// exactly what no reseller may see of another.

const yearOf = (req) => {
  const year = Number(req.query.year ?? new Date().getUTCFullYear());
  if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new HttpError(422, 'Choose a tax year');
  return year;
};

router.get(
  '/tax-report',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    res.json({ data: taxReport(yearOf(req)) });
  }),
);

router.get(
  '/tax-report.csv',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const section = String(req.query.section ?? 'summary');
    if (!CSV_SECTIONS.includes(section)) throw new HttpError(422, `Choose a section: ${CSV_SECTIONS.join(', ')}`);
    const report = taxReport(yearOf(req));
    audit(req, { action: 'tax_report.exported', entity: 'platform', entityId: report.year, detail: { section } });
    res
      .type('text/csv; charset=utf-8')
      .set('content-disposition', `attachment; filename="tax-${report.year}-${section}.csv"`)
      .send(taxReportCsv(report, section));
  }),
);

router.get(
  '/tax-report.tar',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const report = taxReport(yearOf(req));
    audit(req, { action: 'tax_report.exported', entity: 'platform', entityId: report.year, detail: { section: 'all' } });
    res
      .type('application/x-tar')
      .set('content-disposition', `attachment; filename="tax-${report.year}.tar"`)
      .send(tar(taxReportFiles(report)));
  }),
);

// ------------------------------------------------------------- form 499 ---
//
// The year's revenue split the way the FCC's Form 499-A asks, for whoever
// prepares it (services/form-499.js). The operator's alone, for the same
// reason as the tax tool: it puts every reseller's book side by side.

function form499Query(req) {
  const fallback = defaultRange();
  return {
    from: String(req.query.from ?? fallback.from),
    to: String(req.query.to ?? fallback.to),
    method: String(req.query.method ?? 'records'),
  };
}

router.get(
  '/form-499',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    res.json({ data: form499Report(form499Query(req)) });
  }),
);

router.get(
  '/form-499.csv',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const report = form499Report(form499Query(req));
    audit(req, {
      action: 'form_499.exported',
      entity: 'platform',
      detail: { from: report.from, to: report.to, method: report.method },
    });
    res
      .type('text/csv; charset=utf-8')
      .set('content-disposition', `attachment; filename="form-499-worksheet-${report.from}-to-${report.to}.csv"`)
      .send(form499Csv(report));
  }),
);

/**
 * Which carrier features this server is still only simulating.
 *
 * What the banner at the top of the operator's console is drawn from: on a
 * production server, each provider left on its stand-in driver, what that
 * means for a customer and what to set. `simulated` is empty in demo mode,
 * off a production server, and once everything is live, and the banner draws
 * nothing for an empty list.
 *
 * The platform operator's alone, and that is the point of it having a route
 * of its own. /api/health says the same thing and answers only from the
 * server itself, because how an operator has configured their carrier is not
 * a reseller's business or a customer's -- and "E911 is simulated" shown to
 * either would be the operator's problem announced to the people it affects
 * before the operator had read it. The setting names and what they are set
 * to are in here; no key or credential is.
 *
 * `e911_unsent` is beside the list rather than in it, because it is what is
 * left when the list is empty: 911 addresses registered while E911 was
 * simulated, which going live did not send. Without it the banner went away
 * at the moment the setting was corrected, with every address saved before
 * then still unknown to the carrier. It names accounts, which is one more
 * reason this is the operator's alone.
 */
router.get(
  '/providers',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const report = providerReport();
    res.json({ data: { ...report, e911_unsent: e911Unsent(report, db) } });
  }),
);

/**
 * The agreements, for the platform operator alone.
 *
 * The customer, reseller and master agreements in docs/legal, read from
 * disk so the version on the server is the version shown. Nobody else sees
 * them here: a reseller's copy is what the operator sends them to sign,
 * and a customer accepts the customer agreement through its order.
 */
router.get(
  '/agreements',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    res.json({ data: listAgreements() });
  }),
);

/**
 * Every email the portal sends, rendered with sample data.
 *
 * For checking the look of them in the brand they go out in, which is the
 * question nobody can answer from the code: `reseller` picks whose name is
 * over the door, so a white-labelled reseller's welcome email can be seen
 * as their customer will see it. Nothing is sent. The operator's alone,
 * because the samples show every kind of message the platform produces,
 * including the ones about resellers.
 */
router.get(
  '/email-templates',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const resellerId = optionalId().parse(req.query.reseller);
    const row = resellerId ? db.prepare('SELECT * FROM resellers WHERE id = ?').get(resellerId) ?? null : null;
    // Only a wholesale reseller's customers see the reseller's brand; a
    // revenue-share reseller's customers get the platform's template, and
    // the page says so rather than showing a brand that would never go out.
    const wholesale = isWholesale(row);
    res.json({
      data: {
        templates: renderSamples({ reseller: wholesale ? row : null }),
        reseller: row ? { id: resellerId, name: row.brand_name || row.name, wholesale } : null,
      },
    });
  }),
);

router.get(
  '/agreements/:slug',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const slug = String(req.params.slug).replace(/\.md$/, '');
    const doc = readAgreement(slug);
    if (!doc) throw new HttpError(404, 'No agreement by that name');
    if (req.params.slug.endsWith('.md')) {
      audit(req, { action: 'agreement.downloaded', entity: 'platform', entityId: slug, detail: {} });
      res
        .type('text/markdown; charset=utf-8')
        .set('content-disposition', `attachment; filename="${slug}.md"`)
        .send(doc.markdown);
      return;
    }
    res.json({ data: doc });
  }),
);
