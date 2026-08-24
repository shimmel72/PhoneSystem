import { db } from '../db/index.js';
import { numberProvider } from './number-provider.js';

/**
 * Bring in the numbers the carrier says we own but the portal has not recorded.
 *
 * One implementation, called from two places: the button an operator presses,
 * and the sweep that runs whether or not anybody is watching. Two copies of
 * "what does importing mean" would eventually disagree about which state a
 * number lands in, and that disagreement would only show up on somebody's
 * phone bill.
 *
 * Imported unrouted, always, and that part is not negotiable. Assigning a
 * number to an account says whose it is; it does not say what it should ring,
 * and nothing here is in a position to. The dialplan answers an unrouted DID
 * with `Playback(ss-noservice)`, so a caller hears "not in service" until a
 * person points it at an extension. A number that starts ringing somebody's
 * desk the moment a reconcile notices it is the failure this refuses to have.
 *
 * Assigned to a customer where the connection says so. That used to be
 * refused outright, on the grounds that which account a number belongs to is
 * a commercial fact the carrier does not know -- true of the carrier, but the
 * connection is not the carrier's opinion. The portal created it for one
 * account and recorded the id, and an inbound call on it already lands in
 * that account's context on the switch. Leaving the number unassigned while
 * knowing that made the portal disagree with the switch, and hid the number
 * from the only people who would recognise it.
 *
 * Which *reseller* it belongs to is not a guess, though, and used to be
 * treated as one. Every number the carrier owned was filed under whichever
 * reseller happened to be asking -- and since the sweep asked on behalf of
 * each reseller in turn, that meant the lowest id absorbed the lot. On a
 * multi-reseller install one reseller quietly ended up holding another's
 * numbers, complete with the monthly charge, and nothing about the inventory
 * page said it had been a coin toss.
 *
 * The carrier already answers the question. A number is attached to a
 * connection, `listOwned` reports which, and connections are ours: the portal
 * created them per account and recorded the id. So a number on a customer's
 * connection is filed under that customer's reseller no matter who asked.
 *
 * `resellerId` is now only who claims what is left over -- numbers on no
 * connection, or on one we have no record of. That is a real state (a number
 * bought in the carrier's console and not yet attached to anything) and
 * somebody has to hold it, but it is the only case where the answer comes
 * from the caller rather than from the data.
 *
 * Idempotent, and that is the property that matters more than the import. A
 * number already recorded is left exactly as it is, routing included --
 * re-running this must never re-point a working number, and it runs every
 * few minutes.
 */
export async function syncOwnedNumbers({ resellerId = null } = {}) {
  const owned = await numberProvider().listOwned();
  const known = new Set(db.prepare('SELECT e164 FROM dids').all().map((d) => d.e164));
  const byConnection = connectionOwners();

  const insert = db.prepare(
    `INSERT INTO dids (reseller_id, tenant_id, e164, label, status, destination_type)
     VALUES (?, ?, ?, '', 'active', 'unrouted')`,
  );
  // Adopting an existing row onto the account its connection names. Only ever
  // from *unassigned*: a number already given to somebody is never re-pointed
  // here, however loudly the carrier disagrees -- that is `mismatched`, and it
  // is a report rather than an action because moving a number between accounts
  // moves who is billed for it.
  const adopt = db.prepare(
    `UPDATE dids SET tenant_id = ? WHERE e164 = ? AND tenant_id IS NULL AND reseller_id = ?`,
  );
  let imported = 0;
  let adopted = 0;
  let alreadyKnown = 0;
  let unattributed = 0;
  db.transaction(() => {
    for (const n of owned) {
      if (!n.e164) continue;
      if (known.has(n.e164)) {
        alreadyKnown++;
        // Already here, and that used to be the end of it -- the connection was
        // consulted only when inserting, so a number imported before its
        // connection was recognised stayed unassigned for ever. The portal
        // could hold the number, know the connection, know whose account that
        // connection is, and still show the number as nobody's stock.
        //
        // Which is not a cosmetic disagreement: an inbound call on that
        // connection already lands in that account's context on the switch. So
        // the portal was saying "spare inventory" about a number that was, in
        // every way that matters to a caller, already the customer's.
        //
        // Same judgement as the insert below, applied to a row that is already
        // here: the connection is not the carrier's opinion about ownership,
        // it is a fact the portal recorded when it created it.
        const owner = n.connection_id ? byConnection.get(String(n.connection_id)) : undefined;
        if (owner?.tenantId && owner.resellerId) {
          // Guarded on the reseller matching, so this can never move a number
          // -- and its monthly charge -- from one reseller's book to another's.
          // That crosses a commercial boundary and needs a person; it shows up
          // in the reconciliation instead.
          const moved = adopt.run(owner.tenantId, n.e164, owner.resellerId).changes;
          if (moved) {
            adopted++;
            console.log(`[numbers] ${n.e164} belongs to the account its trunk names -- assigned`);
          }
        }
        continue;
      }
      const owner = n.connection_id ? byConnection.get(String(n.connection_id)) : undefined;
      const claim = owner?.resellerId ?? resellerId;
      if (!claim) {
        // Nobody can be shown to own it and nobody asked for it. Counted and
        // reported rather than handed to a reseller picked by sort order,
        // which is the whole failure being fixed -- but counted loudly,
        // because a number nobody holds is still a number nobody can route.
        unattributed++;
        continue;
      }
      // Only the connection can name a customer. A number claimed by the
      // caller falls back to unassigned inventory, because "this reseller
      // asked" says nothing about which of their accounts it is for.
      insert.run(claim, owner?.tenantId ?? null, n.e164);
      imported++;
    }
  })();

  return { carrier: owned.length, imported, adopted, already_known: alreadyKnown, unattributed };
}

/**
 * Carrier connection id -> who is behind it.
 *
 * A trunk is owned at one of three levels, and every one of them can carry a
 * connection the portal created and recorded. *Platform* was missing here,
 * which is the bug this comment exists to stop coming back: a trunk made on
 * the Trunks page is platform-owned by default, so its connection was absent
 * from this map -- and a number attached to it at the carrier then looked
 * exactly like one on a trunk somebody made by hand in the console. It could
 * not be attributed, so on an install with more than one reseller the sweep
 * dropped it: rented monthly, on no page, with the trunk that owns it sitting
 * in the portal that created it.
 *
 * What each level can answer differs, and that difference is the whole of what
 * the caller does next:
 *
 *   tenant    names an account. A number on it is filed against that account,
 *             which is not a guess -- the portal created the connection for
 *             them, and an inbound call on it already lands in their context
 *             on the switch.
 *   reseller  names a reseller and no account. Lands in their stock.
 *   platform  names neither. Nothing can decide whose the number is, so it
 *             waits for a person to say -- see `unassignable` above.
 *
 * Tenants are read last so that if the same id somehow appears twice, the
 * account wins: it is the most specific claim.
 */
function connectionOwners() {
  const map = new Map();
  for (const t of db.prepare(
    `SELECT provider_connection_id AS cid, owner_type, owner_id, name FROM trunks
      WHERE provider_connection_id != ''`,
  ).all()) {
    if (t.owner_type === 'platform') {
      // Known, and deliberately naming nobody. A null resellerId is what makes
      // syncOwnedNumbers fall through to whoever asked rather than invent an
      // owner -- but being *in* this map at all is what stops the number being
      // reported as sitting on a stranger's trunk.
      map.set(String(t.cid), { resellerId: null, tenantId: null, kind: 'platform', label: t.name });
    }
    if (t.owner_type === 'reseller') {
      map.set(String(t.cid), { resellerId: t.owner_id, tenantId: null, kind: 'reseller', label: t.name });
    }
    if (t.owner_type === 'tenant') {
      const tenant = db.prepare('SELECT reseller_id FROM tenants WHERE id = ?').get(t.owner_id);
      if (tenant) {
        map.set(String(t.cid), {
          resellerId: tenant.reseller_id,
          tenantId: t.owner_id,
          kind: 'tenant',
          label: t.name,
        });
      }
    }
  }
  for (const t of db.prepare(
    `SELECT telnyx_connection_id AS cid, id, reseller_id, name FROM tenants
      WHERE telnyx_connection_id != ''`,
  ).all()) {
    map.set(String(t.cid), {
      resellerId: t.reseller_id,
      tenantId: t.id,
      kind: 'tenant',
      label: t.name,
    });
  }
  return map;
}

/**
 * Whether reconciling against a carrier means anything on this install.
 *
 * Only where a carrier could actually answer. With the simulated provider
 * this would invent numbers on every install that has not configured one.
 *
 * Shared by the timer and the webhook rather than tested in each, because the
 * two must agree about when importing is allowed. TELNYX_PUBLIC_KEY and
 * NUMBER_PROVIDER are separate switches, and porting through Telnyx while
 * numbers stay simulated is a real configuration -- a signed port webhook
 * arriving on such an install must not pull the simulated driver's invented
 * numbers into a live inventory.
 */
function carrierConfigured() {
  return (process.env.NUMBER_PROVIDER || 'simulated').toLowerCase() === 'telnyx';
}

/**
 * The same reconcile, on a timer.
 *
 * A number bought in the carrier's own console appears in the portal within a
 * sweep instead of never. That is not real time -- a webhook would be -- but
 * it is the difference between a page that self-corrects and one that is
 * wrong until somebody thinks to press something.
 *
 * One pass, not one per reseller. It used to run the reconcile once for each,
 * which was both N walks of the same carrier inventory and the thing that made
 * attribution a race: the first reseller in the loop imported everything, so
 * ownership was decided by primary key order. Now the connection each number
 * is attached to decides, so one pass files every number under whoever it
 * belongs to.
 *
 * Nothing left over is claimed unless there is exactly one active reseller and
 * therefore nothing to get wrong. A number the carrier owns that is attached
 * to nothing is genuinely ambiguous on an install with several resellers, and
 * silently handing it to one of them is what this is fixing -- so it is
 * counted and logged, and "At the carrier" on the Phone numbers page is where
 * a person says which account should hold it.
 *
 * Failures are logged and swallowed. A sweep that throws takes the timer down
 * with it, and then nothing self-corrects at all.
 */
let saidNoCarrier = false;

export async function sweepOwnedNumbers() {
  if (!carrierConfigured()) {
    // Said once, at the point it starts mattering, rather than never.
    //
    // NUMBER_PROVIDER defaults to `simulated`, so a deployment that set
    // TELNYX_API_KEY and not this one has been running a reconcile every five
    // minutes that returns here and does nothing -- with no log line, no
    // screen and no error. From the outside that is indistinguishable from a
    // reconcile that ran and found nothing, which is exactly the wrong
    // conclusion to draw when numbers are not appearing.
    //
    // Once rather than every pass: a line every five minutes forever is a line
    // people filter out.
    if (!saidNoCarrier) {
      saidNoCarrier = true;
      console.warn(
        `[numbers] NUMBER_PROVIDER is "${process.env.NUMBER_PROVIDER || 'simulated'}", so numbers are ` +
          'never reconciled against a carrier and nothing bought or assigned outside this portal ' +
          'will ever appear.' +
          (process.env.TELNYX_API_KEY
            ? ' A TELNYX_API_KEY is set -- did you mean NUMBER_PROVIDER=telnyx?'
            : ''),
      );
    }
    return { skipped: 'no carrier configured' };
  }
  const resellers = db.prepare("SELECT id FROM resellers WHERE status = 'active'").all();
  if (!resellers.length) return { resellers: 0, imported: 0, unattributed: 0 };

  const claimant = resellers.length === 1 ? resellers[0].id : null;
  try {
    const res = await syncOwnedNumbers({ resellerId: claimant });
    if (res.imported) {
      console.log(`[numbers] imported ${res.imported} number(s) the carrier owns`);
    }
    if (res.unattributed) {
      // Worth saying every time rather than once: these are numbers being paid
      // for that no account can route, and the message is the only place that
      // shows up before somebody reads a bill.
      console.warn(
        `[numbers] ${res.unattributed} number(s) at the carrier are on no known connection -- ` +
          'see "At the carrier" on the Phone numbers page, which names the trunk each one is on',
      );
    }
    return { resellers: resellers.length, imported: res.imported, unattributed: res.unattributed };
  } catch (err) {
    console.error(`[numbers] could not reconcile with the carrier: ${err.message}`);
    return { resellers: resellers.length, imported: 0, unattributed: 0, error: err.message };
  }
}

/**
 * Every number the carrier says we own, beside what the portal thinks.
 *
 * This exists because of a question with no answer anywhere: *a number is on
 * a trunk at the carrier and it is not on the Phone numbers page -- why not?*
 * Every way that happens is silent, and there are several:
 *
 *   The trunk was made by hand in the carrier's console. The portal attributes
 *   an imported number by the connection it is attached to, and it only knows
 *   the connections it created itself. A number on any other connection cannot
 *   be attributed at all -- so on an install with more than one reseller the
 *   timed sweep counts it and moves on, and it never appears anywhere.
 *
 *   It was imported as *stock*. Not attributable to an account, so it lands in
 *   a reseller's unassigned inventory -- which the Phone numbers page does not
 *   show while it is scoped to a customer. Somebody looking inside the account
 *   they just added the number for sees nothing, correctly, and has no way to
 *   tell that from the number being absent entirely.
 *
 *   The connection it is on belongs to a *different* account than the portal
 *   has the number filed under. An inbound call lands in one account's context
 *   on the switch while the portal shows it against another.
 *
 * In all three the number is being rented monthly and nothing on any screen
 * accounts for it. So: ask the carrier, join it against what we hold, and name
 * the state. Read-only -- deciding whose a number is stays a person's job, and
 * `claimCarrierNumber` below is how they say so.
 *
 * The connection is described rather than printed as an id, because the useful
 * fact about an unrecognised number is which trunk somebody put it on, and
 * "David test trunk" is what they called it in the console ten minutes ago.
 * Looked up once per distinct connection, not once per number.
 */
export async function carrierInventory() {
  const owned = await numberProvider().listOwned();
  const byConnection = connectionOwners();
  const held = new Map(
    db
      .prepare(
        `SELECT d.e164, d.reseller_id, d.tenant_id, d.destination_type,
                t.name AS tenant_name, r.name AS reseller_name
           FROM dids d
           LEFT JOIN tenants t   ON t.id = d.tenant_id
           LEFT JOIN resellers r ON r.id = d.reseller_id`,
      )
      .all()
      .map((d) => [d.e164, d]),
  );

  // One lookup per distinct connection. A hundred numbers on one trunk is one
  // call, not a hundred.
  const described = new Map();
  for (const id of new Set(owned.map((n) => String(n.connection_id || '')).filter(Boolean))) {
    described.set(id, await numberProvider().describeConnection(id).catch(() => null));
  }

  const rows = owned.map((n) => {
    const cid = String(n.connection_id || '');
    const owner = cid ? byConnection.get(cid) : undefined;
    const mine = held.get(n.e164);
    const connection = cid
      ? {
          id: cid,
          // The carrier's name for it, or the portal's when the carrier has no
          // record -- numbers outlive the connection they were attached to, and
          // that is worth seeing rather than rendering as a blank name.
          name: described.get(cid)?.name ?? owner?.label ?? null,
          known_to_portal: !!owner,
          // Which trunk in *this* portal it is, so the panel can say "your
          // platform trunk" rather than leaving somebody to match ids by eye.
          owner_kind: owner?.kind ?? null,
          trunk_name: owner?.label ?? null,
        }
      : null;

    return {
      e164: n.e164,
      status: n.status ?? '',
      connection,
      in_portal: !!mine,
      reseller_id: mine?.reseller_id ?? null,
      reseller_name: mine?.reseller_name ?? null,
      tenant_id: mine?.tenant_id ?? null,
      tenant_name: mine?.tenant_name ?? null,
      routed: !!mine && mine.destination_type !== 'unrouted',
      // Who the connection says it belongs to, which is what the switch will
      // actually do with a call on it.
      connection_tenant_id: owner?.tenantId ?? null,
      state: numberState({ mine, owner, cid }),
    };
  });

  const counts = rows.reduce((acc, r) => ({ ...acc, [r.state]: (acc[r.state] ?? 0) + 1 }), {});
  return {
    carrier: rows.length,
    counts,
    numbers: rows,
    // Who actually answered. NUMBER_PROVIDER defaults to `simulated`, so a
    // deployment with a carrier key and that variable unset gets a stub that
    // owns one invented number -- and a screen headed "at the carrier" showing
    // it is worse than a screen showing nothing, because it looks like an
    // answer. The panel says so instead.
    provider: numberProvider().name,
    live: numberProvider().name !== 'simulated',
  };
}

/**
 * What is true about one number, in one word.
 *
 * Ordered from worst to most ordinary, because a number can be several of
 * these at once and the one worth showing is the one somebody has to act on.
 */
function numberState({ mine, owner, cid }) {
  // In the portal, on a connection that names an account. Three ways that
  // goes, and they used to collapse into two because the mismatch test
  // required the row to already have an account -- so a number the portal held
  // as nobody's stock, on a trunk it knew belonged to a customer, came out as
  // plain `stock`. That is the one case where the portal has every fact it
  // needs and is not using them, and it read as the one where it has none.
  if (mine && owner?.tenantId) {
    if (mine.tenant_id === owner.tenantId) return 'matched';
    // Under a different account than the connection says. The switch follows
    // the connection and every screen follows the portal, so both look
    // healthy. Worst case, and a report rather than an action: moving a number
    // between accounts moves who is billed for it.
    if (mine.tenant_id) return 'mismatched';
    // Unassigned, and the connection says whose it is. The reconcile adopts
    // these, so seeing one means the account belongs to a different reseller
    // than the number is filed under -- a commercial boundary a sweep must not
    // cross on its own.
    return 'adoptable';
  }
  // Not in the portal at all. Rented, ringing nothing here, on no page.
  //
  // Which of three, and the distinction is whether anything will file it
  // without being asked. A connection naming an account or a reseller gives
  // the reconcile somewhere to put the number; a *platform* trunk names
  // neither, so nothing can decide whose it is and it waits for a person --
  // which is the case that used to be indistinguishable from a trunk the
  // portal had never heard of.
  if (!mine) {
    if (!cid) return 'unattached';
    if (!owner) return 'unknown_connection';
    return owner.resellerId ? 'importable' : 'unassignable';
  }
  // Held by a reseller, given to nobody. Legitimate -- stock for next month --
  // but invisible from inside an account, which is where people look.
  if (!mine.tenant_id) return 'stock';
  return 'matched';
}

/**
 * Takes one carrier number into the inventory, under an owner a person named.
 *
 * Deliberately one number and one explicit owner. The whole reason the sweep
 * leaves these alone is that it cannot tell whose they are, and a bulk "import
 * everything" would be the same guess wearing a button.
 *
 * Unrouted, like every other import: being given an owner says whose the
 * number is, never what it should ring.
 */
export function claimCarrierNumber({ e164, resellerId, tenantId = null }) {
  const existing = db.prepare('SELECT id FROM dids WHERE e164 = ?').get(e164);
  if (existing) return { claimed: false, reason: 'already in the inventory' };
  db.prepare(
    `INSERT INTO dids (reseller_id, tenant_id, e164, label, status, destination_type)
     VALUES (?, ?, ?, '', 'active', 'unrouted')`,
  ).run(resellerId, tenantId, e164);
  return { claimed: true };
}

/**
 * In-flight reconciles, keyed by what they cover. See below for why.
 */
const inFlight = new Map();

/**
 * The same reconcile again, this time because the carrier said something
 * changed rather than because five minutes went by.
 *
 * The event is a hint that the carrier's answer has moved, never the new
 * answer itself: what gets imported is whatever `listOwned()` reports, so a
 * forged or malformed body cannot name a number into our inventory. That is
 * also why nothing here reads the payload.
 *
 * Bursts are coalesced, and that is the point of this function existing at
 * all rather than the route calling `syncOwnedNumbers` directly. Buying fifty
 * numbers produces fifty deliveries within a second or two, and every
 * reconcile walks the carrier's entire inventory -- one call per hundred
 * numbers. Firing one per delivery turns an ordinary purchase into fifty
 * concurrent walks of the same list, which the carrier answers with rate
 * limits and which race each other into the same inserts.
 *
 * A reconcile already running is therefore not joined by a second; the later
 * event sets a flag that runs it once more when the first finishes. Running
 * again afterwards rather than simply dropping the event is what keeps the
 * last delivery of a burst -- the one carrying the state nobody has read yet
 * -- from being the one that is discarded.
 */
export function reconcileForCarrierEvent({ resellerId = null } = {}) {
  if (!carrierConfigured()) return Promise.resolve({ skipped: 'no carrier configured' });

  const key = resellerId ?? 'all';
  const running = inFlight.get(key);
  if (running) {
    running.again = true;
    return running.promise;
  }

  const entry = { again: false };
  entry.promise = (async () => {
    try {
      let result;
      do {
        entry.again = false;
        // A reseller we recognise gets the narrow reconcile; an event about a
        // number we have never seen cannot name one, so it falls back to the
        // same pass the timer makes.
        result = resellerId ? await syncOwnedNumbers({ resellerId }) : await sweepOwnedNumbers();
      } while (entry.again);
      return result;
    } finally {
      // In the finally, so a carrier that is down for one delivery does not
      // leave a rejected promise wedged in the map refusing every reconcile
      // afterwards.
      inFlight.delete(key);
    }
  })();

  // Registered after the body has started but before it can have finished:
  // the first await inside is the carrier call, so nothing else runs between
  // here and there.
  inFlight.set(key, entry);
  return entry.promise;
}
