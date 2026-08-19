import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { requireRole } from '../middleware/auth.js';
import { HttpError, wrap, parse, optionalId } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { listRates, rateReview, upsertRate } from '../services/tax.js';
import { defaultDeckFor, rerateTenant, tenantsPricedBy } from '../services/rating.js';
import { asterisk } from '../services/asterisk.js';
import { loadTrunkProvider, adoptConnectionForTenant, outboundProfileId } from '../services/trunk-provider.js';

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
    const rows = s.isSuper
      ? db.prepare(`${owned} ORDER BY t.name`).all()
      : db
          .prepare(
            `${owned}
              WHERE t.owner_type='platform' OR (t.owner_type='reseller' AND t.owner_id=?)
              ORDER BY t.name`,
          )
          .all(s.resellerId);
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
  transport: z.enum(['transport-udp', 'transport-tcp', 'transport-tls']).optional(),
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
    if (ownerType !== 'platform' && !ownerId) throw new HttpError(400, 'owner_id is required');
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
    if (!sets.length) throw new HttpError(400, 'No updatable fields were provided');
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

router.get(
  '/rate-decks',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const s = req.scope;
    const rows = s.isSuper
      ? db.prepare('SELECT * FROM rate_decks ORDER BY name').all()
      : db
          .prepare(
            `SELECT * FROM rate_decks
              WHERE owner_type='platform' OR (owner_type='reseller' AND owner_id=?) ORDER BY name`,
          )
          .all(s.resellerId);
    const withCounts = rows.map((d) => ({
      ...d,
      rate_count: db.prepare('SELECT count(*) AS n FROM rates WHERE deck_id=?').get(d.id).n,
      editable: s.isSuper || d.owner_type === 'reseller',
      owner_name: ownerName(d),
      // How many accounts this deck actually prices. A deck that exists and
      // prices nobody looks identical to one in use until this is on screen,
      // which is exactly the confusion adding a second deck creates.
      tenant_count: tenantsPricedBy(d.id).length,
    }));
    res.json({ data: withCounts });
  }),
);

/** Whose deck this is, in words, for a list that mixes platform and resellers. */
function ownerName(deck) {
  if (deck.owner_type !== 'reseller') return 'Platform';
  return (
    db.prepare('SELECT name FROM resellers WHERE id=?').get(deck.owner_id)?.name ??
    // A deck whose reseller has been deleted. Worth naming rather than
    // showing blank: it is a deck nothing can reach and somebody should
    // remove it.
    `Reseller ${deck.owner_id} (gone)`
  );
}

const deckSchema = z.object({
  name: z.string().min(1, 'Give the deck a name').max(120),
  currency: z.string().length(3).optional(),
  // Only a super admin may aim a deck at somebody; a reseller creating one
  // gets their own, and the route ignores what they asked for.
  owner_type: z.enum(['platform', 'reseller']).optional(),
  owner_id: z.coerce.number().nullish(),
});

/**
 * A new rate deck.
 *
 * Created stood down, never in effect, and that is the important part. A deck
 * is created empty, so a new one that took over pricing on the spot would
 * make every call free the moment it was saved -- findRate() matches nothing
 * and rateCall() returns a cost of zero, on live calls, with no error
 * anywhere. Putting it in effect is a separate, deliberate act once the rates
 * are in it.
 *
 * The exception is an owner who has no deck at all: there is nothing to
 * displace, they are already falling through to the platform's wholesale
 * rates, and a deck that cannot be reached is not a safer state than one that
 * can.
 */
router.post(
  '/rate-decks',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const body = parse(deckSchema, req.body);
    const owner = req.scope.isSuper
      ? {
          type: body.owner_type ?? 'platform',
          id: body.owner_type === 'reseller' ? body.owner_id ?? null : null,
        }
      : { type: 'reseller', id: req.scope.resellerId };

    if (owner.type === 'reseller') {
      if (!owner.id) throw new HttpError(422, 'Say which reseller this deck belongs to');
      if (!db.prepare('SELECT id FROM resellers WHERE id=?').get(owner.id)) {
        throw new HttpError(422, 'No such reseller');
      }
    }

    const hasOne = db
      .prepare(
        `SELECT count(*) AS n FROM rate_decks
          WHERE owner_type=? AND coalesce(owner_id,-1)=coalesce(?,-1) AND active=1`,
      )
      .get(owner.type, owner.id).n;

    const info = db
      .prepare('INSERT INTO rate_decks (owner_type, owner_id, name, currency, active) VALUES (?,?,?,?,?)')
      .run(owner.type, owner.id, body.name.trim(), body.currency ?? 'USD', hasOne ? 0 : 1);

    const deck = db.prepare('SELECT * FROM rate_decks WHERE id=?').get(info.lastInsertRowid);
    audit(req, {
      action: 'rate_deck.created',
      entity: 'rate_deck',
      entityId: deck.id,
      detail: { name: deck.name, owner: ownerName(deck), in_effect: !hasOne },
    });
    res.status(201).json({ data: deck });
  }),
);

/** Rename a deck, or change what it is priced in. */
router.put(
  '/rate-decks/:id',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const deck = loadDeck(req, { forWrite: true });
    const body = parse(deckSchema.partial({ name: true }), req.body);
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

/**
 * Puts one deck in effect, standing down the others its owner has.
 *
 * Exactly one deck per owner prices calls, so this is a swap rather than a
 * toggle -- offering "deactivate" on its own would let somebody leave an
 * owner with none, which is a silent fall-through to wholesale rates rather
 * than an error.
 *
 * Refused for an empty deck. It is the same failure creating one in effect
 * would be: no prefix matches, every call rates at zero, and the first sign
 * of it is an invoice.
 */
router.post(
  '/rate-decks/:id/activate',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const deck = loadDeck(req, { forWrite: true });
    const rates = db.prepare('SELECT count(*) AS n FROM rates WHERE deck_id=?').get(deck.id).n;
    if (!rates) {
      throw new HttpError(
        422,
        `"${deck.name}" has no rates in it. A deck with no prefixes prices every call at zero, so add ` +
          'the rates first and then put it in effect.',
      );
    }

    const moved = db.transaction(() => {
      db.prepare(
        `UPDATE rate_decks SET active = 0
          WHERE owner_type=? AND coalesce(owner_id,-1)=coalesce(?,-1) AND id <> ?`,
      ).run(deck.owner_type, deck.owner_id, deck.id);
      db.prepare('UPDATE rate_decks SET active = 1 WHERE id = ?').run(deck.id);
      return tenantsPricedBy(deck.id).length;
    })();

    audit(req, {
      action: 'rate_deck.activated',
      entity: 'rate_deck',
      entityId: deck.id,
      detail: { name: deck.name, accounts: moved },
    });
    // Existing calls keep the price they were rated at. Repricing history is
    // the re-rate button, which is a separate decision with a separate audit
    // entry -- changing what tomorrow costs and rewriting what last month
    // cost are not the same act.
    res.json({ data: { deck: db.prepare('SELECT * FROM rate_decks WHERE id=?').get(deck.id), accounts: moved } });
  }),
);

/**
 * Removes a deck, and refuses when that would leave calls unpriced.
 *
 * Three outcomes, and the difference between them is what happens to the
 * accounts it prices:
 *
 *   nobody         deleted.
 *   somebody, and
 *   there is
 *   somewhere for
 *   them to fall   deleted, and the response says how many moved and onto
 *                  what, so the screen can have said so first. A reseller's
 *                  customers landing on platform wholesale rates is a real
 *                  repricing and it is also the documented fallback.
 *   somebody, and
 *   nothing to
 *   fall back to   refused. This is the last platform deck: every call on the
 *                  platform would rate at zero -- silently, on live traffic,
 *                  discovered on an invoice.
 */
router.delete(
  '/rate-decks/:id',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const deck = loadDeck(req, { forWrite: true });
    const priced = tenantsPricedBy(deck.id);

    if (priced.length) {
      // What each of them would fall onto once this row is gone. Worked out
      // by asking, rather than reasoned about: the fallback rule lives in
      // defaultDeckFor and having a second copy of it here is how the two
      // start to disagree.
      const stranded = db.transaction(() => {
        db.prepare('UPDATE rate_decks SET active = 0 WHERE id = ?').run(deck.id);
        const out = priced.filter((t) => !defaultDeckFor(t));
        db.prepare('UPDATE rate_decks SET active = ? WHERE id = ?').run(deck.active, deck.id);
        return out;
      })();

      if (stranded.length) {
        throw new HttpError(
          409,
          `"${deck.name}" is the only deck pricing ${stranded.length} account(s), and there is nothing ` +
            'for them to fall back to. Every call they place would be billed at zero. Create a ' +
            'replacement deck and put it in effect first.',
        );
      }
    }

    const name = deck.name;
    // Counted before the delete. `rates` cascades on the foreign key, so
    // asking afterwards records that a deck of nothing was removed however
    // many thousand prefixes went with it.
    const rates = db.prepare('SELECT count(*) AS n FROM rates WHERE deck_id=?').get(deck.id).n;
    db.prepare('DELETE FROM rate_decks WHERE id = ?').run(deck.id);
    audit(req, {
      action: 'rate_deck.deleted',
      entity: 'rate_deck',
      entityId: deck.id,
      detail: { name, rates, repriced_accounts: priced.length },
    });
    res.json({ data: { deleted: name, repriced_accounts: priced.length } });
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

/** Re-prices historical calls after a deck edit. */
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
  if (req.scope.isSuper) return deck;
  if (deck.owner_type === 'reseller' && deck.owner_id === req.scope.resellerId) return deck;
  if (!forWrite && deck.owner_type === 'platform') return deck;
  throw new HttpError(403, 'Platform rate decks can only be changed by the platform operator');
}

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
    res.json({ data: listRates(), review: rateReview() });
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
      }),
      req.body,
    );
    const rate = upsertRate({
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
      },
    });
    res.json({ data: rate });
  }),
);
