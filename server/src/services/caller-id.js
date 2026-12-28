import { db } from '../db/index.js';
import { siteOfLine } from '../lib/line-site.js';

/**
 * Caller ID: the number a call presents, and the name shown against it.
 *
 * These are two different things carried by two different mechanisms, and
 * treating them as one field is the mistake this module exists to prevent.
 *
 *   The *number* (CID) travels with the call, in the From and
 *   P-Asserted-Identity headers. We choose it, and it goes out.
 *
 *   The *name* (CNAM) does not travel with the call at all in North America.
 *   The terminating carrier takes the calling number, looks it up in a
 *   CNAM/LIDB database, and displays whatever that database says. Setting
 *   CALLERID(name) on the way out is close to decorative: most carriers
 *   discard it and dip anyway. The only way to change what somebody sees is
 *   to publish the name to the database, keyed by the number.
 *
 * Two consequences run through everything below.
 *
 * A name belongs to a *number*, not to a person. Two extensions presenting
 * the same number get the same displayed name, and no setting can separate
 * them -- that is a property of how the lookup works, not a limitation of
 * this portal. So CNAM lives on the DID.
 *
 * Publishing is asynchronous and slow. A listing takes 24-72 hours to reach
 * the carriers doing the dipping, and some cache for longer. So what we asked
 * for and what is actually being served are stored separately; see
 * services/cnam-provider.js for the pushing and dids.cnam_registered for the
 * distinction.
 *
 * The other rule here is authorisation. An account may only present a number
 * it holds. That is not house style -- 47 U.S.C. s.227(e) and 47 CFR 64.1604
 * make transmitting misleading caller ID unlawful, and STIR/SHAKEN gives a
 * call presenting a number its originating carrier cannot vouch for a lower
 * attestation, which is increasingly the difference between ringing and being
 * labelled a nuisance. So presentable numbers come from the account's own
 * inventory and are re-checked at config-generation time, not just on save.
 */

// ---------------------------------------------------------------- numbers ---

/** E.164, loosely: a leading + and 7-15 digits. */
export const normalizeE164 = (value) => {
  const digits = String(value ?? '').replace(/[^\d+]/g, '');
  if (!digits) return '';
  return digits.startsWith('+') ? digits : `+${digits}`;
};

export const isE164 = (value) => /^\+\d{7,15}$/.test(String(value ?? ''));

/**
 * The numbers this account may present, which is exactly the numbers it
 * holds and has not had suspended.
 *
 * A suspended number is excluded on purpose: it is usually suspended because
 * of non-payment or a dispute, and a call still going out under it is a call
 * the account is no longer entitled to make look like theirs.
 */
export function presentableNumbers(tenantId) {
  // Every field cnamState() reads, including the error and the timestamps:
  // a rejection whose reason is not carried along is a red badge with nothing
  // behind it, and the reason is the only part anyone can act on.
  return db
    .prepare(
      `SELECT id, e164, label, cnam, cnam_registered, cnam_status, cnam_enabled,
              cnam_error, cnam_provider, cnam_submitted_at, cnam_registered_at
         FROM dids
        WHERE tenant_id = ? AND status = 'active'
        ORDER BY e164`,
    )
    .all(Number(tenantId));
}

export const holdsNumber = (tenantId, e164) =>
  Boolean(
    e164 &&
      db
        .prepare(`SELECT 1 FROM dids WHERE tenant_id = ? AND e164 = ? AND status = 'active'`)
        .get(Number(tenantId), normalizeE164(e164)),
  );

/**
 * What one line actually presents, and where that came from: the line's own
 * number, else its site's, else the account's.
 *
 * One outcome is worth surfacing rather than hiding: a line, a site or an
 * account can be configured with a number the account no longer holds. That
 * happens whenever a number is moved to another customer or suspended, and the
 * honest response is to stop presenting it and fall back -- not to keep sending
 * a number that now belongs to somebody else.
 *
 * A line on no site, or on a site with no caller ID, gets exactly the answer it
 * got before sites could have one.
 */
export function presentedBy(extension, tenant) {
  const own = normalizeE164(extension?.outbound_cid);
  if (own && holdsNumber(tenant.id, own)) return { e164: own, source: 'extension', warning: null };

  const at = extension ? siteCallerId(extension, tenant) : null;
  if (at?.e164) {
    return {
      e164: at.e164,
      source: 'site',
      site: at.name,
      warning: own ? `${own} is no longer one of this account's numbers, so it is not being presented` : null,
    };
  }
  const without = presentedWithoutSite(own, tenant);
  return at?.warning ? { ...without, warning: [at.warning, without.warning].filter(Boolean).join('. ') } : without;
}

/** What the line's site has to say about it, or null when no site has a caller ID that concerns it. */
function siteCallerId(extension, tenant) {
  const { site, split } = siteOfLine(tenant?.id, extension);
  if (!site) {
    // Two sites, and nobody to say which: neither is guessed at.
    return split.some((s) => s.caller_id)
      ? { e164: '', warning: `Its phones are on more than one site (${split.map((s) => s.name).join(', ')}), so no site's caller ID is used` }
      : null;
  }
  const wanted = normalizeE164(site.caller_id);
  if (!wanted) return null;
  if (holdsNumber(tenant.id, wanted)) return { e164: wanted, name: site.name, warning: null };
  return { e164: '', warning: `${wanted}, the caller ID of the site ${site.name}, is no longer one of this account's numbers, so it is not being presented` };
}

/** The account's half: `own` is the line's number when it has one the account no longer holds. */
function presentedWithoutSite(own, tenant) {
  const fallback = normalizeE164(tenant?.default_outbound_cid);

  if (own) {
    // Deliberately not an error that blocks the call: the account still has a
    // default, and refusing to place outbound calls because a number moved
    // would be a far worse failure than presenting the main number.
    const warning = `${own} is no longer one of this account's numbers, so it is not being presented`;
    if (fallback && holdsNumber(tenant.id, fallback)) {
      return { e164: fallback, source: 'account', warning };
    }
    return { e164: '', source: 'none', warning };
  }

  if (fallback) {
    if (holdsNumber(tenant.id, fallback)) return { e164: fallback, source: 'account', warning: null };
    return {
      e164: '',
      source: 'none',
      warning: `The account default ${fallback} is not one of its numbers`,
    };
  }

  // Nothing chosen. Present one of the account's own numbers rather than
  // nothing at all.
  //
  // This used to return empty, on the reasoning that the carrier substitutes
  // its own default. It does not. Asterisk sends the channel's caller id --
  // the *extension number* -- as the origination number, and a carrier asked
  // to originate a call from "100" refuses it: Telnyx answers
  // `403 Caller Origination Number is Invalid`, and the account cannot call
  // out at all. The comment that said otherwise was a guess, and it cost a
  // deployment its outbound service.
  //
  // The lowest-numbered active DID is arbitrary but it is *theirs*, which is
  // the part that matters: an account may only present a number it holds, and
  // any number it holds is lawful to present. Said out loud in the warning,
  // because a number nobody chose showing on the far end is worth knowing
  // about even though the call now works.
  const [held] = presentableNumbers(tenant?.id);
  if (held) {
    return {
      e164: held.e164,
      source: 'account number',
      warning:
        `No caller ID is set for this line or the account, so its first number (${held.e164}) is ` +
        'being presented. Set one under the account to choose deliberately.',
    };
  }

  return {
    e164: '',
    source: 'none',
    // Now genuinely fatal for outbound, and said as such. An account with no
    // numbers has nothing lawful to present, and the carrier will reject
    // every call it places.
    warning:
      'This account holds no number it can present, so the carrier will reject its outbound ' +
      'calls. Assign it a number before it can call out.',
  };
}

// ------------------------------------------------------------------- CNAM ---

/**
 * Fifteen characters, upper case. Not a house style: the CNAM record in LIDB
 * is a 15-character field, and carriers truncate rather than reject, so a
 * longer name reaches somebody's handset cut off mid-word.
 */
export const MAX_CNAM = 15;

/**
 * What a listing may contain. Letters, digits, space and a few marks that
 * survive the databases in practice -- ampersand for "SMITH & CO", period and
 * hyphen for abbreviations. Anything else is dropped rather than rejected,
 * because a customer typing an accent should get a listing, not an error.
 */
export const normalizeCnam = (value) =>
  String(value ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9 &.\-']/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_CNAM);

/**
 * Reasons a listing would not be accepted, in the customer's terms.
 *
 * Separate from normalizeCnam because silently truncating somebody's company
 * name to something they did not choose is worse than telling them it will
 * not fit and letting them pick the abbreviation themselves.
 */
export function cnamProblems(raw) {
  const problems = [];
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    problems.push('A caller name is required');
    return problems;
  }
  if (normalizeCnam(trimmed).length === 0) {
    problems.push('That name has no characters a caller ID database can carry');
    return problems;
  }
  if (trimmed.length > MAX_CNAM) {
    problems.push(
      `Caller name records hold ${MAX_CNAM} characters -- "${trimmed}" is ${trimmed.length}, and carriers truncate rather than reject. Shorten it yourself so you choose where it cuts.`,
    );
  }
  const dropped = [...new Set(trimmed.toUpperCase().replace(/[A-Z0-9 &.\-']/g, '').split(''))];
  if (dropped.length) {
    problems.push(`These characters cannot be carried and would be dropped: ${dropped.join(' ')}`);
  }
  return problems;
}

/**
 * Where a number's listing stands, told honestly.
 *
 * `live` is what a called party sees *now*; `pending` is what they will see
 * once it propagates. A screen that shows only the second is the reason
 * people ring up saying their new name is not working -- it is working, it is
 * simply not there yet.
 */
export function cnamState(did) {
  const wanted = String(did?.cnam ?? '');
  const live = String(did?.cnam_registered ?? '');
  const status = did?.cnam_status ?? 'unset';

  // Deliberately named cnam_* rather than status/enabled. These get spread
  // over a DID row to make a response, and `status` on that row already means
  // whether the *number* is active -- a listing state landing on top of it
  // silently turns a suspended number into a "registered" one on screen.
  return {
    cnam_status: status,
    wanted,
    live,
    cnam_enabled: Boolean(did?.cnam_enabled),
    // Asked for, accepted, and not yet what the databases are serving.
    propagating: status === 'pending' && wanted !== live,
    // Changed here and never sent anywhere. This is the CNAM equivalent of an
    // E911 address that the carrier has never seen: it looks finished on
    // screen and no called party will ever see it.
    unsubmitted: Boolean(wanted) && status === 'unset',
    // The listing is live but somebody has since edited the name.
    drifted: status === 'registered' && wanted !== live,
    rejected: status === 'rejected',
    error: did?.cnam_error ?? '',
    submitted_at: did?.cnam_submitted_at ?? null,
    registered_at: did?.cnam_registered_at ?? null,
  };
}

/** One line for a UI: what a called party sees on a call from this number. */
export function displayedName(did) {
  const state = cnamState(did);
  if (!state.cnam_enabled) return '';
  return state.live;
}

// --------------------------------------------------------------- coverage ---

/**
 * What every line on the account presents, including the lines that present
 * nothing. That second group is the point: an extension with no caller ID is
 * invisible until somebody complains that their calls show up as a number the
 * customer does not recognise, and it should be on the same screen as the
 * ones that are configured rather than something to be derived.
 */
export function coverage(tenantId) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(Number(tenantId));
  if (!tenant) return null;

  const numbers = presentableNumbers(tenant.id);
  const byNumber = new Map(numbers.map((n) => [n.e164, n]));
  const extensions = db
    .prepare(`SELECT * FROM extensions WHERE tenant_id = ? ORDER BY number`)
    .all(tenant.id);

  const lines = extensions.map((e) => {
    const presented = presentedBy(e, tenant);
    const did = presented.e164 ? byNumber.get(presented.e164) : null;
    return {
      extension_id: e.id,
      number: e.number,
      display_name: e.display_name,
      user_id: e.user_id,
      configured: normalizeE164(e.outbound_cid),
      presents: presented.e164,
      source: presented.source,
      site: presented.site ?? null,
      warning: presented.warning,
      // What the far end actually sees, which is the listing on the number
      // being presented -- not this extension's display name.
      shows_name: did ? displayedName(did) : '',
    };
  });

  const listings = numbers.map((n) => ({ ...n, ...cnamState(n) }));

  return {
    tenant_id: tenant.id,
    default_outbound_cid: normalizeE164(tenant.default_outbound_cid),
    default_is_held: holdsNumber(tenant.id, tenant.default_outbound_cid),
    lines,
    numbers: listings,
    total_lines: lines.length,
    // Lines nobody chose a number for.
    //
    // Counts the fallback as well as the empty case, because "it works" and
    // "somebody decided" are different states and only the second is what a
    // coverage report is for. A line falling back presents the account's
    // first number, which is lawful and connects -- and is also not
    // necessarily the number the customer wants their calls to come from.
    unset: lines.filter((l) => l.source === 'none' || l.source === 'account number').length,
    // The subset that cannot call out at all: nothing set and nothing held to
    // fall back on, so the carrier refuses every call.
    unpresentable: lines.filter((l) => l.source === 'none').length,
    // Configured with a number the account does not hold any more.
    stale: lines.filter((l) => l.warning && l.configured).length,
    // Held numbers with a name typed in and never published.
    unsubmitted: listings.filter((l) => l.unsubmitted).length,
    propagating: listings.filter((l) => l.propagating).length,
    rejected: listings.filter((l) => l.rejected).length,
  };
}
