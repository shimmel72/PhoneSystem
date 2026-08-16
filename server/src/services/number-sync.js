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
 * Imported unassigned and unrouted, never guessed onto a customer: which
 * account a number belongs to is a commercial fact the carrier does not know.
 *
 * Idempotent, and that is the property that matters more than the import. A
 * number already recorded is left exactly as it is, routing included --
 * re-running this must never re-point a working number, and it runs every
 * few minutes.
 */
export async function syncOwnedNumbers({ resellerId }) {
  const owned = await numberProvider().listOwned();
  const known = new Set(db.prepare('SELECT e164 FROM dids').all().map((d) => d.e164));

  const insert = db.prepare(
    `INSERT INTO dids (reseller_id, tenant_id, e164, label, status, destination_type)
     VALUES (?, NULL, ?, '', 'active', 'unrouted')`,
  );
  let imported = 0;
  db.transaction(() => {
    for (const n of owned) {
      if (!n.e164 || known.has(n.e164)) continue;
      insert.run(resellerId, n.e164);
      imported++;
    }
  })();

  return { carrier: owned.length, imported, already_known: owned.length - imported };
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
 * The same reconcile, for every reseller, on a timer.
 *
 * A number bought in the carrier's own console appears in the portal within a
 * sweep instead of never. That is not real time -- a webhook would be -- but
 * it is the difference between a page that self-corrects and one that is
 * wrong until somebody thinks to press something.
 *
 * Failures are logged and swallowed per reseller. One carrier account with a
 * bad key must not stop the others being reconciled, and a sweep that throws
 * takes the timer down with it.
 */
export async function sweepOwnedNumbers() {
  if (!carrierConfigured()) {
    return { skipped: 'no carrier configured' };
  }
  const resellers = db.prepare("SELECT id, name FROM resellers WHERE status = 'active'").all();
  let imported = 0;
  for (const r of resellers) {
    try {
      const res = await syncOwnedNumbers({ resellerId: r.id });
      imported += res.imported;
      if (res.imported) {
        console.log(`[numbers] imported ${res.imported} number(s) the carrier owns for ${r.name}`);
      }
    } catch (err) {
      console.error(`[numbers] could not reconcile ${r.name} with the carrier: ${err.message}`);
    }
  }
  return { resellers: resellers.length, imported };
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
