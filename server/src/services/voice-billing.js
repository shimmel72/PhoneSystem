import { db } from '../db/index.js';
import { numberProvider } from './number-provider.js';
import { normalizeE164, presentedBy } from './caller-id.js';

/**
 * Which numbers are billed by the channel, and which by the minute.
 *
 * Telnyx sells inbound voice two ways. Pay-per-minute charges for every
 * inbound minute. Channel billing charges a flat monthly fee per *channel* --
 * one channel carrying one simultaneous inbound call -- and then nothing at
 * all for the minutes. For a hosted PBX selling unlimited calling that second
 * shape is obviously the one you want: it converts an open-ended liability
 * into a fixed cost, which is the same transformation being sold to the
 * customer.
 *
 * There is one catch, and it is the whole reason this file exists rather than
 * a line in the ordering route:
 *
 *   **Telnyx refuses outbound calls originated from a number whose billing
 *   method is channel.** The call is rejected before it is placed.
 *
 * Channels are an inbound product -- the endpoint that provisions them is
 * `/inbound_channels` -- and a number on channel billing is inbound-only.
 * So "put every number on channel billing" is not a saving, it is an outage:
 * every account here presents one of its own numbers on outbound calls, so
 * blanket-enabling it would stop every customer calling out, and the people
 * who found out would be their customers rather than us.
 *
 * Hence the rule, which is the only thing in here worth remembering:
 *
 *   A number is billed by the channel unless the account can present it on an
 *   outbound call. Numbers it can present stay on pay-per-minute.
 *
 * That gets the flat inbound cost on every number where it is safe -- IVR and
 * fax numbers, published main lines nobody dials out from, unassigned stock --
 * and never on one where it would break dialling out.
 *
 * The set of presentable numbers is not guessed at here. It is asked of
 * `presentedBy`, the same function the dialplan uses to decide what actually
 * goes out, so the two cannot drift. That matters more than it looks: the
 * fallback in `presentedBy` -- present the account's first number when nothing
 * is configured -- means a number can become the presented one without anybody
 * choosing it, and a rule written by hand here would have missed exactly that.
 */

export const CHANNEL = 'channel';
export const PER_MINUTE = 'pay-per-minute';

/**
 * Every number this account could present on an outbound call.
 *
 * Every line is asked, not just the ones with a caller ID configured,
 * because the answer for an unconfigured line is not "nothing" -- it is the
 * account default, or failing that the account's first number.
 */
export function presentableSet(tenantId) {
  const out = new Set();
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(Number(tenantId));
  if (!tenant) return out;

  const add = (e164) => {
    const n = normalizeE164(e164);
    if (n) out.add(n);
  };

  add(tenant.default_outbound_cid);

  const extensions = db
    .prepare('SELECT * FROM extensions WHERE tenant_id = ?')
    .all(Number(tenantId));

  // Every site's caller ID, whether or not anybody is on the site yet: putting
  // a person or a phone there makes it the number they show from the next call,
  // and nobody waits for a carrier's billing method then. And what a line that
  // comes off a site falls back to, for the same reason. An account whose sites
  // have no caller ID is as it was.
  const bySite = db.prepare('SELECT * FROM sites WHERE tenant_id = ?').all(Number(tenantId)).filter((s) => s.caller_id);
  for (const site of bySite) add(site.caller_id);
  if (bySite.length) add(presentedBy(null, tenant).e164);

  // An account with no lines yet still has a default, and will have lines
  // later. Asking with a null extension gets the fallback answer, which is
  // what a line created tomorrow would present before anybody configures it.
  for (const extension of extensions.length ? extensions : [null]) {
    add(presentedBy(extension, tenant).e164);
    add(extension?.outbound_cid);
  }

  return out;
}

/**
 * How this number should be billed, and why.
 *
 * The reason travels with the answer because it is what makes the state
 * explicable on screen. "Pay-per-minute" against a number with no explanation
 * looks like something nobody got round to; "presented as caller ID by 3
 * lines" is a fact somebody can act on.
 */
export function intendedBilling(did) {
  if (!did) return { method: PER_MINUTE, reason: 'no such number' };

  // Stock nobody holds cannot be presented by anybody.
  if (!did.tenant_id) {
    return { method: CHANNEL, reason: 'unassigned stock — nothing can present it' };
  }
  if (did.status !== 'active') {
    return { method: CHANNEL, reason: `not active (${did.status}) — nothing can present it` };
  }

  const presentable = presentableSet(did.tenant_id);
  if (presentable.has(normalizeE164(did.e164))) {
    return {
      method: PER_MINUTE,
      reason: 'the account presents this number on outbound calls, and Telnyx rejects outbound ' +
        'calls from a channel-billed number',
    };
  }
  return { method: CHANNEL, reason: 'inbound only — nothing presents it outbound' };
}

/**
 * Puts one number onto the billing method it should have.
 *
 * Never throws. Every caller is doing something else -- buying a number,
 * saving a caller ID -- and a billing method is not worth failing that work
 * over: the number is still bought, the caller ID is still what the customer
 * asked for, and the cost of being on the wrong method for an hour is some
 * metered minutes. Losing a purchase because a follow-up PATCH timed out is
 * the far worse trade.
 *
 * What it does instead is report, so `sweepVoiceBilling` can finish the job
 * and the portal can show which numbers are not where they should be.
 */
export async function applyVoiceBilling(did, { force = false } = {}) {
  const want = intendedBilling(did);
  if (!channelBillingEnabled()) {
    return { e164: did?.e164 ?? '', changed: false, skipped: 'channel billing is off' };
  }

  const provider = numberProvider();
  try {
    if (!force) {
      const current = await provider.voiceBillingOf({ e164: did.e164 });
      if (current === want.method) {
        return { e164: did.e164, method: current, changed: false, reason: want.reason };
      }
    }
    const result = await provider.setVoiceBilling({ e164: did.e164, method: want.method });
    return { e164: did.e164, method: want.method, changed: Boolean(result?.changed), reason: want.reason };
  } catch (err) {
    return { e164: did.e164, method: want.method, changed: false, error: err.message, reason: want.reason };
  }
}

/** Same, given a number rather than a row. Used by the caller-ID paths. */
export async function applyVoiceBillingTo(tenantId, e164) {
  const did = db
    .prepare('SELECT * FROM dids WHERE tenant_id = ? AND e164 = ?')
    .get(Number(tenantId), normalizeE164(e164));
  return did ? applyVoiceBilling(did) : { e164, changed: false, skipped: 'not one of this account\'s numbers' };
}

/**
 * Re-checks every number on one account.
 *
 * Called after a caller-ID change, because one such change moves *two*
 * numbers: the one that has stopped being presented can go onto channels, and
 * the one that has started being presented must come off them before the next
 * outbound call is rejected. Doing only the number that was edited fixes half
 * of it and leaves an account that cannot dial out.
 */
export async function reconcileTenantBilling(tenantId) {
  const dids = db.prepare('SELECT * FROM dids WHERE tenant_id = ?').all(Number(tenantId));
  const out = [];
  for (const did of dids) out.push(await applyVoiceBilling(did));
  return out;
}

/**
 * Every number in the inventory, checked against the carrier.
 *
 * The backstop for all of the above being best-effort. Numbers arrive by
 * routes that never touch the ordering path -- ported in, bought in the Telnyx
 * console and imported by the sync -- and those are on whatever billing method
 * the carrier defaulted them to, which is pay-per-minute. Without this they
 * would sit there quietly costing metered minutes on a platform whose whole
 * pricing model assumes they do not.
 */
export async function sweepVoiceBilling({ limit = 500 } = {}) {
  if (!channelBillingEnabled()) {
    return { swept: 0, changed: [], failed: [], skipped: 'channel billing is off' };
  }
  const dids = db.prepare('SELECT * FROM dids ORDER BY id LIMIT ?').all(Number(limit));
  const changed = [];
  const failed = [];
  for (const did of dids) {
    const result = await applyVoiceBilling(did);
    if (result.error) failed.push({ e164: did.e164, error: result.error });
    else if (result.changed) changed.push({ e164: did.e164, method: result.method, reason: result.reason });
  }
  return { swept: dids.length, changed, failed };
}

/**
 * Off unless asked for, and deliberately so.
 *
 * Channel billing only saves money once channels have actually been bought --
 * an account with numbers set to `channel` and no channels provisioned has
 * nowhere to put an inbound call. Buying those channels is a spending decision
 * nobody should make as a side effect of upgrading this portal, so the feature
 * announces itself rather than switching on.
 */
export const channelBillingEnabled = () =>
  String(process.env.TELNYX_CHANNEL_BILLING || '').toLowerCase() === 'true';
