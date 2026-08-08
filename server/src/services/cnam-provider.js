import { HttpError } from '../lib/http.js';
import { telnyxRequest } from './telnyx.js';
import { MAX_CNAM, normalizeCnam } from './caller-id.js';

/**
 * Publishing a caller name to the CNAM databases.
 *
 * This is the part of caller ID that leaves the building. In North America
 * the name is not carried on the call: the terminating carrier dips a
 * CNAM/LIDB database keyed by the calling number and shows what it finds. So
 * changing what somebody sees means writing to that database, through a
 * carrier or CNAM provider who has access to it.
 *
 * Two things about it shape this interface, and both are unusual enough to be
 * worth stating.
 *
 * *It is not immediate.* A listing is accepted at once and takes 24-72 hours
 * to reach the carriers doing the dipping, longer for the ones that cache. So
 * submit() returns `pending`, never `registered`, and there is a separate
 * check() for asking what is actually being served now. A driver that
 * reported success on submission would be the reason a customer is told their
 * name is live while every carrier still shows the old one.
 *
 * *It can be refused after being accepted.* The provider validates, and the
 * downstream LIDB administrator can still reject -- most often for a listing
 * that misrepresents who is calling, which is the thing the rules exist to
 * stop. So `rejected` is a state a number can reach without anybody here
 * doing something new, and check() is what surfaces it.
 */

class TelnyxCnam {
  get name() {
    return 'telnyx';
  }

  constructor({ apiKey } = {}) {
    this.apiKey = apiKey;
  }

  #call(method, path, body) {
    return telnyxRequest({ apiKey: this.apiKey, method, path, body, what: 'CNAM provisioning' });
  }

  /**
   * Telnyx keys everything by its own id for a number, not by the number, so
   * every operation starts by finding it. A number that is not on the account
   * is the common failure here and it deserves its own message: it usually
   * means the number was bought somewhere else, and no amount of retrying
   * will publish a listing for it.
   */
  async #numberId(e164) {
    const rows = await this.#call('GET', `/phone_numbers?filter[phone_number]=${encodeURIComponent(e164)}`);
    const found = Array.isArray(rows) ? rows[0] : rows;
    if (!found?.id) {
      throw new HttpError(
        422,
        `${e164} is not on the Telnyx account, so a caller name cannot be published for it`,
      );
    }
    return found.id;
  }

  async submit({ e164, name, enabled = true }) {
    const listing = normalizeCnam(name);
    if (enabled && !listing) throw new HttpError(422, 'A caller name is required to publish a listing');

    const id = await this.#numberId(e164);
    await this.#call('PATCH', `/phone_numbers/${id}/voice`, {
      cnam_listing: {
        cnam_listing_enabled: Boolean(enabled),
        // Only sent when enabled: Telnyx rejects details on a disabled
        // listing, and "remove my listing" is a real thing to want.
        ...(enabled ? { cnam_listing_details: listing } : {}),
      },
    });

    // Deliberately not 'registered'. Telnyx has accepted it; the databases
    // that callers' carriers read have not seen it yet.
    return { provider_id: id, status: 'pending', submitted: listing };
  }

  /** What the provider says is on the number now. */
  async check({ e164 }) {
    const id = await this.#numberId(e164);
    const voice = await this.#call('GET', `/phone_numbers/${id}/voice`);
    const listing = voice?.cnam_listing ?? {};
    return {
      provider_id: id,
      enabled: Boolean(listing.cnam_listing_enabled),
      name: normalizeCnam(listing.cnam_listing_details ?? ''),
      // Telnyx reports the listing it holds, not the propagation state of
      // every downstream database -- so a name coming back matching what we
      // asked for is the best confirmation available, and it is not a promise
      // that every carrier is serving it yet.
      status: listing.cnam_listing_enabled ? 'registered' : 'unset',
    };
  }

  async withdraw({ e164 }) {
    return this.submit({ e164, name: '', enabled: false });
  }
}

/**
 * Stand-in, so the screens work with no carrier account.
 *
 * It models the two things about CNAM that a UI has to cope with and that a
 * simulator returning instant success would hide:
 *
 *   Submitting yields `pending`, and only becomes `registered` once enough
 *   time has passed. Real propagation is 24-72 hours; here it is
 *   CNAM_SIMULATED_PROPAGATION_SECONDS (default 90) so the state change can
 *   actually be watched during a demo rather than described in a caption.
 *
 *   Listings get refused. The rule modelled is the real one -- a listing
 *   that misrepresents who is calling -- using the handful of names that
 *   would obviously fail. It is a stand-in for a human reviewer, not a
 *   complete one, and a portal whose reject path has never once run is a
 *   portal that will mishandle its first rejection.
 */
const PROPAGATION_MS = Number(process.env.CNAM_SIMULATED_PROPAGATION_SECONDS || 90) * 1000;

const REFUSED = [
  '911', 'EMERGENCY', 'POLICE', 'FBI', 'IRS', 'SOCIAL SECURITY', 'MEDICARE',
  'UNKNOWN', 'ANONYMOUS', 'PRIVATE', 'RESTRICTED', 'NO CALLER ID',
];

class SimulatedCnam {
  get name() {
    return 'simulated';
  }

  async submit({ e164, name, enabled = true }) {
    const listing = normalizeCnam(name);
    if (enabled && !listing) throw new HttpError(422, 'A caller name is required to publish a listing');
    if (listing.length > MAX_CNAM) throw new HttpError(422, `A caller name record holds ${MAX_CNAM} characters`);

    const refused = REFUSED.find((word) => listing === word || listing.startsWith(`${word} `));
    if (enabled && refused) {
      // The provider's own words, because they are what the customer has to
      // act on -- "pick a different name" is not the same instruction as
      // "prove you are who you say you are".
      throw new HttpError(
        422,
        `The listing "${listing}" was refused: a caller name may not suggest the caller is an emergency service, a government agency, or an unidentified caller`,
      );
    }

    return {
      provider_id: `sim-cnam-${e164.replace(/\D/g, '')}`,
      status: 'pending',
      submitted: listing,
    };
  }

  async check({ e164, name, submittedAt, enabled = true }) {
    const listing = normalizeCnam(name);
    if (!enabled || !listing) {
      return { provider_id: `sim-cnam-${e164.replace(/\D/g, '')}`, enabled: false, name: '', status: 'unset' };
    }
    const since = submittedAt ? Date.now() - new Date(submittedAt).getTime() : Infinity;
    const live = Number.isFinite(since) ? since >= PROPAGATION_MS : true;
    return {
      provider_id: `sim-cnam-${e164.replace(/\D/g, '')}`,
      enabled: true,
      name: live ? listing : '',
      status: live ? 'registered' : 'pending',
    };
  }

  async withdraw({ e164 }) {
    return { provider_id: `sim-cnam-${e164.replace(/\D/g, '')}`, status: 'unset', submitted: '' };
  }
}

let driver;
export function cnamProvider() {
  if (!driver) {
    const kind = (process.env.CNAM_PROVIDER || 'simulated').toLowerCase();
    driver =
      kind === 'telnyx'
        ? new TelnyxCnam({ apiKey: process.env.TELNYX_API_KEY })
        : new SimulatedCnam();
  }
  return driver;
}

/** Test seam: forget the cached driver so the env can be changed. */
export function resetCnamProvider() {
  driver = undefined;
}
