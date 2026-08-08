import { db } from '../db/index.js';
import { cnamProvider } from './cnam-provider.js';
import { normalizeCnam } from './caller-id.js';

/**
 * Getting a caller name into the CNAM databases and keeping our record of it
 * honest.
 *
 * services/caller-id.js owns the rules, services/cnam-provider.js owns
 * talking to the carrier, and this is the half in between: the row that says
 * what we asked for, what came back, and what is actually being served.
 *
 * The separation that matters is between `cnam` (what the account wants) and
 * `cnam_registered` (what the database holds). Nothing here ever writes the
 * second from the first. It is only ever written from what the provider says
 * on a check, because the whole point of storing it is to be able to say
 * "your new name is not live yet" truthfully.
 */

const load = (id) => db.prepare('SELECT * FROM dids WHERE id = ?').get(Number(id));

/**
 * Publishes a number's listing.
 *
 * Failure is recorded rather than only thrown: a rejection is a state the
 * number is now in, and the customer needs to find it on the screen tomorrow
 * rather than only in the response to the click they have long since
 * forgotten making.
 */
export async function submitListing(didId) {
  const did = load(didId);
  if (!did) throw new Error(`No such number: ${didId}`);

  const provider = cnamProvider();
  const enabled = Boolean(did.cnam_enabled);
  const wanted = normalizeCnam(did.cnam);

  let result;
  try {
    result = enabled
      ? await provider.submit({ e164: did.e164, name: wanted, enabled: true })
      : await provider.withdraw({ e164: did.e164 });
  } catch (err) {
    db.prepare(
      `UPDATE dids SET cnam_status='rejected', cnam_error=?, cnam_provider=? WHERE id=?`,
    ).run(err.message, provider.name, did.id);
    throw err;
  }

  // Re-publishing a name that is already the live one is a real thing to do --
  // it is the retry path after a rejection, and after a carrier loses a
  // listing. It must not drop the number back to 'pending', because nothing
  // is in flight: what the account asked for is what callers already see, and
  // a screen saying "waiting to propagate" would be waiting for nothing.
  const alreadyLive =
    enabled && did.cnam_status === 'registered' && wanted && wanted === did.cnam_registered;

  db.prepare(
    `UPDATE dids
        SET cnam_provider=?, cnam_provider_id=?, cnam_status=?, cnam_error='',
            cnam_submitted_at=datetime('now'),
            -- Withdrawing takes effect for us immediately: there is no name
            -- to wait for. Publishing does not -- cnam_registered stays as it
            -- was until a check says otherwise, so the screen keeps showing
            -- the old name as the one callers still see.
            cnam_registered = CASE WHEN ? = 0 THEN '' ELSE cnam_registered END,
            cnam_registered_at = CASE WHEN ? = 0 THEN NULL ELSE cnam_registered_at END
      WHERE id=?`,
  ).run(
    provider.name,
    result.provider_id ?? '',
    enabled ? (alreadyLive ? 'registered' : 'pending') : 'unset',
    enabled ? 1 : 0,
    enabled ? 1 : 0,
    did.id,
  );

  return load(did.id);
}

/**
 * Asks the provider what the number is actually serving, and writes that down.
 *
 * This is what moves a listing from pending to registered. Nothing else does:
 * a listing does not become live because time passed on our clock.
 */
export async function refreshListing(didId) {
  const did = load(didId);
  if (!did) throw new Error(`No such number: ${didId}`);

  const provider = cnamProvider();
  let live;
  try {
    live = await provider.check({
      e164: did.e164,
      // The simulated provider needs these to model propagation; the real one
      // ignores them and asks the carrier.
      name: did.cnam,
      enabled: Boolean(did.cnam_enabled),
      submittedAt: did.cnam_submitted_at,
    });
  } catch (err) {
    db.prepare(`UPDATE dids SET cnam_error=? WHERE id=?`).run(err.message, did.id);
    throw err;
  }

  const name = normalizeCnam(live.name);
  const becameLive = name && name !== did.cnam_registered;

  db.prepare(
    `UPDATE dids
        SET cnam_registered=?, cnam_status=?, cnam_error='',
            cnam_provider=?, cnam_provider_id=?,
            cnam_registered_at = CASE WHEN ? THEN datetime('now') ELSE cnam_registered_at END
      WHERE id=?`,
  ).run(
    name,
    live.status,
    provider.name,
    live.provider_id ?? did.cnam_provider_id,
    becameLive ? 1 : 0,
    did.id,
  );

  return load(did.id);
}

/**
 * Re-checks every listing still waiting to propagate.
 *
 * On a timer because nobody comes back to press refresh. A listing submitted
 * on Friday and live on Sunday would otherwise sit on the screen saying
 * "waiting to propagate" until somebody happened to look, which is the same
 * class of failure as a retention policy nothing enforces.
 */
export async function sweepPending({ limit = 200 } = {}) {
  const due = db
    .prepare(
      `SELECT id, e164 FROM dids
        WHERE cnam_status = 'pending' AND cnam_enabled = 1
        ORDER BY cnam_submitted_at
        LIMIT ?`,
    )
    .all(limit);

  let registered = 0;
  let failed = 0;
  for (const row of due) {
    try {
      const after = await refreshListing(row.id);
      if (after.cnam_status === 'registered') registered++;
    } catch (err) {
      // One number the carrier will not answer for must not stop the rest.
      failed++;
      console.error(`[cnam] could not refresh ${row.e164}: ${err.message}`);
    }
  }
  return { checked: due.length, registered, failed };
}
