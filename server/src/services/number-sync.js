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
  // Only where a carrier could actually answer. With the simulated provider
  // this would invent numbers on every install that has not configured one.
  if ((process.env.NUMBER_PROVIDER || 'simulated').toLowerCase() !== 'telnyx') {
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
