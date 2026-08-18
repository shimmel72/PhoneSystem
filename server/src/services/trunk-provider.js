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

/**
 * The driver that can speak for a named carrier, or null.
 *
 * Null means "this is managed by hand" -- a legitimate way to run a carrier,
 * and inventing a connection at the wrong one is not a recoverable mistake.
 *
 * The simulated carrier counts as one this can talk to. It has to: it is the
 * default on a fresh install, and treating it as unknown left every customer
 * created on a default install with a trunk row carrying no credentials --
 * nothing to register with, nothing to authenticate an inbound call against.
 */
async function providerFor(name) {
  const want = (name ?? '').trim().toLowerCase();
  if (want !== 'telnyx' && want !== 'simulated') return null;

  const loaded = await loadTrunkProvider();
  // A stub has no name and is whatever the test asked for. Otherwise the
  // configured driver is only used when it is the carrier being asked for --
  // a portal configured for Telnyx must not answer a request for a simulated
  // trunk with a real connection, or the other way round.
  if (!loaded?.name || loaded.name === want) return loaded;
  return want === 'simulated' ? new SimulatedTrunks() : null;
}

/**
 * Records the trunk's carrier connection on the account it belongs to.
 *
 * The trunk creates a connection at the carrier and, until now, kept its id
 * only on the trunk row. The account row has a connection id of its own, and
 * everything to do with *numbers* reads that one: ordering a number attaches
 * it to the account's connection, the nightly import decides whose a number
 * is by it, and closing an account tears that one down.
 *
 * So an account created with a trunk had two halves that did not know about
 * each other. Ordering the first number found the account's field empty and
 * created a *second* connection at the carrier -- and a second connection is
 * not a duplicate row to tidy up later, it is a second place their calls can
 * arrive, with the switch registered to one and the numbers attached to the
 * other. Half the calls ring nowhere and nothing on either screen says why.
 *
 * Filling it in from the trunk closes that: one connection per account, made
 * once, when the account is.
 *
 * Deliberately narrow about when it writes:
 *
 *   - only a connection the carrier confirmed. A simulated one is not
 *     something a real number can ever be attached to, and writing it would
 *     leave an install that later moves to a live carrier ordering numbers
 *     onto a connection id no carrier has heard of.
 *   - never over an id the account already has. That one is what its existing
 *     numbers are attached to; replacing it silently moves the account off its
 *     own inbound calls.
 *   - never an id another account holds, which is the tenancy breach the
 *     unique index exists to stop. Reported rather than thrown: the trunk is
 *     already created at this point and losing it over this would be worse.
 */
export function adoptConnectionForTenant({ db, tenantId, connectionId, state }) {
  const id = String(connectionId ?? '').trim();
  if (!id) return { adopted: false, reason: 'none' };
  if (state !== 'created' && state !== 'adopted') return { adopted: false, reason: 'not_real' };

  const tenant = db.prepare('SELECT id, telnyx_connection_id FROM tenants WHERE id = ?').get(tenantId);
  if (!tenant) return { adopted: false, reason: 'no_tenant' };
  if (tenant.telnyx_connection_id) {
    return { adopted: false, reason: tenant.telnyx_connection_id === id ? 'already' : 'different' };
  }

  const held = db
    .prepare('SELECT id FROM tenants WHERE telnyx_connection_id = ? AND id != ?')
    .get(id, tenant.id);
  if (held) {
    return {
      adopted: false,
      reason: 'held',
      warning:
        `The carrier connection for this trunk (${id}) is already recorded against another ` +
        'account, so it was not attached to this one. Two accounts on one connection means one ' +
        "customer's inbound calls landing in the other's phone system -- check the carrier console.",
    };
  }

  db.prepare('UPDATE tenants SET telnyx_connection_id = ? WHERE id = ?').run(id, tenant.id);
  return { adopted: true, reason: 'set', connectionId: id };
}

/**
 * The trunk a customer account carries its calls on.
 *
 * One trunk per customer, created with the account rather than afterwards.
 * Before this a reseller could open an account, provision extensions, assign
 * numbers and hand it over, and the account had no carrier at all -- the
 * portal had a complete-looking customer whose calls could not leave the
 * building. The trunk was a separate, platform-only screen that nobody
 * creating a customer had reason to visit.
 *
 * Per customer rather than shared, for two reasons that both matter:
 *
 *   - an inbound call arriving on this trunk can only belong to this account,
 *     so the switch can land it straight in that tenant's context. A shared
 *     trunk has to work out whose call it is from the number dialled, and a
 *     number missing from the map reaches the wrong account or none.
 *   - a customer who leaves takes their connection with them. Disabling one
 *     account cannot interrupt another's calls.
 *
 * Idempotent. Called again for an account that already has one, it returns
 * what is there rather than creating a second.
 */
export async function ensureTenantTrunk({ db, tenant, provider = 'telnyx' }) {
  const existing = db
    .prepare(`SELECT * FROM trunks WHERE owner_type='tenant' AND owner_id=?`)
    .get(tenant.id);
  if (existing) return { trunk: existing, state: 'existing', warning: null };

  // Named so somebody reading the carrier console can tell which customer it
  // belongs to without opening the portal. The slug is unique per platform
  // already, which is what stops two customers of the same name colliding.
  const name = `${tenant.name} (${tenant.slug})`;
  const host = process.env.TRUNK_HOST || 'sip.telnyx.com';

  let carrier = { state: 'not_attempted', warning: null };
  const driver = await providerFor(provider);
  if (!driver) {
    carrier.warning =
      `This platform is configured for "${provider}", which the portal cannot provision. ` +
      'Create the connection at the carrier by hand and enter its credentials on the trunk, ' +
      'or the account will have no way to place or receive an outside call.';
  } else {
    try {
      const found = await driver.findByName(name);
      carrier = found
        ? {
            state: 'adopted',
            id: found.id,
            username: found.username,
            password: null,
            warning:
              `A connection named "${name}" already existed at the carrier and was used. ` +
              'Its password cannot be read back -- set it on the trunk by hand.',
          }
        : await driver.create({ name }).then((made) => ({
            state: made.simulated ? 'simulated' : 'created',
            id: made.id,
            username: made.username,
            password: made.password,
            warning: made.simulated
              ? 'This is a simulated carrier connection. It exercises the portal end to end ' +
                'and will not carry a call.'
              : made.outbound_profile
                ? null
                : 'No outbound voice profile is attached, so outbound calls will be rejected ' +
                  'by the carrier. Attach one in the Telnyx console.',
          }));
    } catch (err) {
      // The account is still created. A carrier that could not be reached is
      // a trunk to finish later, not a reason to lose the customer record --
      // and the trunk row is what the switch is configured from either way.
      carrier = { state: 'failed', warning: `The carrier connection was not created: ${err.message}` };
    }
  }

  const info = db
    .prepare(
      `INSERT INTO trunks (owner_type, owner_id, name, provider, host, port, username, password,
                           transport, max_channels, registration, status,
                           provider_connection_id, provider_state)
       VALUES ('tenant',?,?,?,?,?,?,?,?,?,?,'registered',?,?)`,
    )
    .run(
      tenant.id,
      name,
      provider ?? '',
      host,
      Number(process.env.TRUNK_PORT || 5060),
      carrier.username ?? '',
      carrier.password ?? '',
      process.env.SIP_TRUNK_TRANSPORT || 'transport-udp',
      tenant.max_channels || 20,
      // A credential connection registers; without credentials there is
      // nothing to register with and the carrier must identify us by address.
      carrier.username ? 1 : 0,
      carrier.id ?? '',
      carrier.state,
    );

  // The account's numbers terminate on the connection this trunk just made,
  // so the account is told which one that is. Without this the first number
  // ordered creates a second connection -- see adoptConnectionForTenant.
  const adopted = adoptConnectionForTenant({
    db,
    tenantId: tenant.id,
    connectionId: carrier.id,
    state: carrier.state,
  });

  return {
    trunk: db.prepare('SELECT * FROM trunks WHERE id=?').get(info.lastInsertRowid),
    state: carrier.state,
    connection: adopted.adopted ? adopted.connectionId : null,
    warning: [carrier.warning, adopted.warning].filter(Boolean).join(' ') || null,
  };
}
