import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { requireCustomerAdmin } from './extensions.js';
import {
  MAX_CNAM, cnamProblems, cnamState, coverage, holdsNumber, isE164, normalizeCnam,
  normalizeE164, presentableNumbers,
} from '../services/caller-id.js';
import { refreshListing, submitListing } from '../services/cnam-store.js';
import { reconcileTenantBilling } from '../services/voice-billing.js';
import { withoutBuyPrice } from '../lib/own-lines.js';

export const router = Router();

/**
 * Caller ID: what an outbound call presents, and what name is published
 * against it.
 *
 * Two things are kept apart throughout, because they work differently:
 *
 *   The *number* is ours to choose, from the numbers the account holds, and
 *   it takes effect on the next call.
 *
 *   The *name* is not carried on the call at all in North America -- the far
 *   end's carrier looks the number up in a CNAM database. Changing it means
 *   publishing to that database and waiting a day or three. So the API has a
 *   separate publish step, and separate fields for what was asked for and
 *   what is actually being served.
 *
 * Editing a listing is an administrator's action even though picking which of
 * the account's numbers your own line shows is not: publishing writes a name
 * into a third-party database under the account's identity, which is the same
 * reasoning that makes registering an E911 address an administrator's action.
 */

// ------------------------------------------------------------- the picture ---

router.get(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    res.json({ data: coverage(tenant.id) });
  }),
);

/** The numbers this account may present, for a picker. */
router.get(
  '/numbers',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    res.json({
      data: presentableNumbers(tenant.id).map((n) => ({ ...n, ...cnamState(n) })),
    });
  }),
);

// ------------------------------------------------------- the account default ---

router.put(
  '/default',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    // What the whole company shows when a line has nothing of its own is not
    // one person's decision.
    requireCustomerAdmin(req);
    const body = parse(z.object({ e164: z.string() }), req.body);

    const wanted = normalizeE164(body.e164);
    // Clearing it is allowed: an account may prefer the trunk's own default,
    // and refusing to let them unset it would be worse than the gap.
    if (wanted && !isE164(wanted)) {
      throw new HttpError(422, 'Enter a number in E.164 form, e.g. +12125550100');
    }
    if (wanted && !holdsNumber(tenant.id, wanted)) {
      throw new HttpError(422, `${wanted} is not an active number on this account`);
    }

    const before = tenant.default_outbound_cid;
    db.prepare('UPDATE tenants SET default_outbound_cid = ? WHERE id = ?').run(wanted, tenant.id);

    // The number just chosen has to come off channel billing before the next
    // outbound call, which Telnyx would otherwise reject; the one it replaced
    // can go back on. Both, therefore, and in that order -- which is what
    // reconciling the whole account does.
    await reconcileTenantBilling(tenant.id);

    audit(req, {
      action: 'caller_id.default_changed',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: { from: before, to: wanted },
    });
    res.json({ data: coverage(tenant.id) });
  }),
);

// -------------------------------------------------------------------- CNAM ---

const listingSchema = z.object({
  cnam: z.string().max(64).optional(),
  cnam_enabled: z.coerce.boolean().optional(),
  // Publishing on save is the common case -- somebody typing a name expects
  // it to be on its way -- but it is opt-out, because a reseller staging
  // several numbers may want to review before anything leaves.
  publish: z.coerce.boolean().optional(),
});

/**
 * Sets the listing this number should have.
 *
 * Saving and publishing are separate states in the database even when they
 * happen in one request, so a save that succeeds and a publish that is
 * refused leave the name on screen with the refusal against it, rather than
 * losing the typing.
 */
router.put(
  '/numbers/:didId',
  wrap(async (req, res) => {
    const did = loadNumber(req);
    requireCustomerAdmin(req);
    const body = parse(listingSchema, req.body);

    const enabled = body.cnam_enabled ?? Boolean(did.cnam_enabled);
    const raw = body.cnam ?? did.cnam;

    if (enabled) {
      const problems = cnamProblems(raw);
      if (problems.length) throw new HttpError(422, problems.join(' '));
    }

    const listing = normalizeCnam(raw);
    db.prepare(
      `UPDATE dids
          SET cnam = ?, cnam_enabled = ?,
              -- Back to 'unset' whenever the wanted name changes: it has not
              -- been submitted, and leaving it as 'registered' would say the
              -- new name is live when the old one still is.
              cnam_status = CASE WHEN ? <> cnam OR ? <> cnam_enabled THEN 'unset' ELSE cnam_status END,
              cnam_error = ''
        WHERE id = ?`,
    ).run(listing, enabled ? 1 : 0, listing, enabled ? 1 : 0, did.id);

    audit(req, {
      action: 'cnam.updated',
      entity: 'did',
      entityId: did.id,
      tenantId: did.tenant_id,
      detail: { e164: did.e164, from: did.cnam, to: listing, enabled },
    });

    if (body.publish === false) return res.json({ data: withState(req, loadNumber(req)) });
    return res.json({ data: await publish(req, did.id) });
  }),
);

/**
 * Pushes the listing to the CNAM database.
 *
 * Its own endpoint as well as part of the save, because a rejected listing
 * has to be retryable without retyping it, and because a reseller staging
 * numbers wants to review first.
 */
router.post(
  '/numbers/:didId/publish',
  wrap(async (req, res) => {
    const did = loadNumber(req);
    requireCustomerAdmin(req);
    res.json({ data: await publish(req, did.id) });
  }),
);

/**
 * Asks the provider what the number is actually serving.
 *
 * This is what moves a listing from "waiting to propagate" to live. There is
 * a sweep on a timer doing the same thing, because nobody comes back two days
 * later to press a button.
 */
router.post(
  '/numbers/:didId/refresh',
  wrap(async (req, res) => {
    const did = loadNumber(req);
    const after = await refreshListing(did.id);
    // Only worth an audit entry when the answer changed -- polling a carrier
    // is not an act anybody needs a record of.
    if (after.cnam_registered !== did.cnam_registered || after.cnam_status !== did.cnam_status) {
      audit(req, {
        action: 'cnam.status_changed',
        entity: 'did',
        entityId: did.id,
        tenantId: did.tenant_id,
        detail: {
          e164: did.e164,
          status: after.cnam_status,
          now_showing: after.cnam_registered,
          was_showing: did.cnam_registered,
        },
      });
    }
    res.json({ data: withState(req, after) });
  }),
);

/** Removes the listing. The number then shows whatever the carrier defaults to. */
router.delete(
  '/numbers/:didId',
  wrap(async (req, res) => {
    const did = loadNumber(req);
    requireCustomerAdmin(req);
    db.prepare(`UPDATE dids SET cnam_enabled = 0, cnam = '', cnam_error = '' WHERE id = ?`).run(did.id);
    const after = await submitListing(did.id);
    audit(req, {
      action: 'cnam.withdrawn',
      entity: 'did',
      entityId: did.id,
      tenantId: did.tenant_id,
      detail: { e164: did.e164, was: did.cnam },
    });
    res.json({ data: withState(req, after) });
  }),
);

// ------------------------------------------------------------------- utils ---

async function publish(req, didId) {
  const before = db.prepare('SELECT * FROM dids WHERE id = ?').get(didId);
  try {
    const after = await submitListing(didId);
    audit(req, {
      action: 'cnam.published',
      entity: 'did',
      entityId: didId,
      tenantId: after.tenant_id,
      detail: {
        e164: after.e164,
        listing: after.cnam,
        provider: after.cnam_provider,
        // Naming what callers still see is the useful part of this entry: it
        // is the answer to "why has my name not changed" a day later.
        still_showing: after.cnam_registered || '(nothing published before)',
      },
    });
    return withState(req, after);
  } catch (err) {
    audit(req, {
      action: 'cnam.rejected',
      entity: 'did',
      entityId: didId,
      tenantId: before?.tenant_id ?? null,
      detail: { e164: before?.e164, listing: before?.cnam, error: err.message },
    });
    throw err;
  }
}

/** A number and the state of its listing, as whoever asked may see it. */
const withState = (req, did) => ({ ...withoutBuyPrice(req, did), ...cnamState(did) });

/**
 * A number this caller may work with. 404 rather than 403 across the
 * boundary, as everywhere else.
 *
 * A listing can only be set on a number that belongs to an account: an
 * unassigned number in a reseller's inventory has no company to be listed
 * under, and publishing a name against one would be exactly the kind of
 * misattribution the caller ID rules exist to stop.
 */
function loadNumber(req) {
  const did = db.prepare('SELECT * FROM dids WHERE id = ?').get(Number(req.params.didId));
  const missing = new HttpError(404, 'Number not found');
  if (!did) throw missing;
  if (!did.tenant_id) {
    throw new HttpError(
      422,
      'This number is not assigned to an account, so there is nobody to list it under',
    );
  }
  req.scope.assertTenant(did.tenant_id);
  return did;
}

export { MAX_CNAM };
