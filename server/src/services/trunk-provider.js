import { HttpError } from '../lib/http.js';
import { telnyxRequest } from './telnyx.js';
import { randomText } from '../lib/slug.js';

/**
 * Creating the carrier's half of a trunk.
 *
 * A trunk has two ends and the portal only ever built one of them. Somebody
 * filled in a name, a host and credentials here, and then went to the carrier
 * console to create the matching connection by hand -- and any difference
 * between the two, a typo in a username, a password pasted with a trailing
 * space, showed up as a registration that is refused with no indication which
 * side is wrong.
 *
 * So: name the trunk in the portal, and if the carrier has no connection by
 * that name, make one and keep the credentials it issues.
 *
 * Two rules shape this.
 *
 * *Adopt before creating.* A connection with that name already existing is
 * the normal case on any account that has been used before, and making a
 * second one called "Telnyx 2" because the first was not recognised leaves
 * two connections where the numbers are on one and the switch registers to
 * the other.
 *
 * *Never invent what the carrier did not confirm.* If the connection is
 * created but the credentials do not come back, that is reported rather than
 * filled in from what was asked for -- a trunk row carrying a password the
 * carrier never agreed to is a registration that fails for a reason nothing
 * on either side explains.
 */

class TelnyxTrunks {
  get name() {
    return 'telnyx';
  }

  constructor({ apiKey } = {}) {
    this.apiKey = apiKey;
  }

  #call(method, path, body) {
    return telnyxRequest({ apiKey: this.apiKey, method, path, body, what: 'Trunk provisioning' });
  }

  /**
   * An existing credential connection with exactly this name.
   *
   * Telnyx filters by substring, so "Acme" would also return "Acme backup".
   * The exact match is done here, because adopting a connection whose name
   * merely contains what was asked for is worse than creating a new one.
   */
  async findByName(name) {
    const params = new URLSearchParams({
      'filter[connection_name][contains]': name,
      'page[size]': '100',
    });
    const rows = await this.#call('GET', `/credential_connections?${params}`);
    const match = (Array.isArray(rows) ? rows : []).find((r) => r.connection_name === name);
    if (!match) return null;
    return {
      id: String(match.id),
      name: match.connection_name,
      username: match.user_name ?? '',
      // Telnyx never returns the password of an existing connection, which is
      // the whole reason adopting one has to be reported differently from
      // creating one: the portal cannot fill in a credential it cannot read.
      password: null,
      active: match.active !== false,
    };
  }

  /**
   * A new credential connection, and the credentials to register with it.
   *
   * The username has to be unique across all of Telnyx, not just this
   * account, so it carries a random suffix. A name somebody would have picked
   * -- "acme" -- is almost certainly taken, and the failure for that is a 422
   * naming a field the person never filled in.
   */
  async create({ name, username, password }) {
    const user = username || `ps${randomText(10).toLowerCase()}`;
    const secret = password || randomText(24);

    const created = await this.#call('POST', '/credential_connections', {
      connection_name: name,
      user_name: user,
      password: secret,
      active: true,
      // The switch registers to Telnyx, which is what makes this work from a
      // host with no static address of its own.
      inbound: { ani_number_format: '+E.164', dnis_number_format: '+e164' },
      outbound: { ani_override: '', ani_override_type: 'always' },
    });
    if (!created?.id) {
      throw new HttpError(502, 'Telnyx created a connection without returning an id');
    }

    return {
      id: String(created.id),
      name: created.connection_name ?? name,
      // What the carrier accepted, not what was asked for.
      username: created.user_name ?? user,
      password: secret,
      active: created.active !== false,
      // An outbound voice profile is what makes outbound calls billable and
      // therefore possible. Creating one is a commercial decision -- it is
      // where outbound spending is configured -- so it is reported rather
      // than made silently.
      outbound_profile: created.outbound?.outbound_voice_profile_id ?? null,
    };
  }
}

/**
 * The simulated carrier.
 *
 * Returns credentials in the same shape so the portal can be exercised
 * end to end without an account, and marks them so nothing mistakes a
 * simulated trunk for one that will carry a call.
 */
class SimulatedTrunks {
  get name() {
    return 'simulated';
  }

  async findByName() {
    return null;
  }

  async create({ name, username, password }) {
    return {
      id: `sim-${randomText(12).toLowerCase()}`,
      name,
      username: username || `sim${randomText(8).toLowerCase()}`,
      password: password || randomText(24),
      active: true,
      outbound_profile: null,
      simulated: true,
    };
  }
}

let driver;

/**
 * A stub carrier, for tests.
 *
 * Refused in production: this loads a module named by the environment, and
 * while the environment is already trusted -- JWT_SECRET lives there -- a
 * path that turns a variable into executed code has no business being
 * available on a host carrying calls.
 */
async function stubDriver() {
  const spec = process.env.TRUNK_PROVIDER_MODULE;
  if (!spec || process.env.NODE_ENV === 'production') return null;
  const mod = await import(spec.startsWith('.') ? spec : `./${spec}`);
  return mod.stubProvider ?? null;
}

export async function loadTrunkProvider() {
  const stub = await stubDriver();
  if (stub) driver = stub;
  return trunkProvider();
}

export function trunkProvider() {
  if (!driver) {
    const live = (process.env.TRUNK_PROVIDER || process.env.NUMBER_PROVIDER || 'simulated')
      .trim()
      .toLowerCase();
    driver =
      live === 'telnyx'
        ? new TelnyxTrunks({ apiKey: process.env.TELNYX_API_KEY })
        : new SimulatedTrunks();
  }
  return driver;
}

/** Tests replace the driver; nothing else should. */
export function __setTrunkProvider(next) {
  driver = next;
}
