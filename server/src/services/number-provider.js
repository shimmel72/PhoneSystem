import { HttpError } from '../lib/http.js';
import { db } from '../db/index.js';
import { telnyxRequest } from './telnyx.js';

/**
 * Buying phone numbers from a carrier.
 *
 * The one operation here that differs in kind from the rest of this codebase:
 * ordering a number spends money and cannot be undone by clicking again.
 * Searching is free and idempotent; ordering bills a monthly rental from the
 * moment it succeeds, and a number released later does not come back.
 *
 * That shapes the interface in three ways.
 *
 * *Search and order are separate calls*, so nothing is ever bought as a side
 * effect of looking. The portal shows what is available, a person picks, and
 * the order is a second deliberate act.
 *
 * *An order names its numbers explicitly.* Telnyx will happily take a search
 * filter and buy whatever matches; this never does. The numbers ordered are
 * the ones that were on screen when somebody chose them, so a race with
 * another buyer fails the order rather than silently buying a different
 * number in a different city.
 *
 * *Nothing is recorded as owned until the carrier says so.* A number that
 * failed to order is reported as failed, with the carrier's reason. The
 * alternative -- writing the row optimistically -- gives an inventory listing
 * numbers that route nowhere, which is discovered when a customer's calls do
 * not arrive.
 */

class TelnyxNumbers {
  get name() {
    return 'telnyx';
  }

  constructor({ apiKey } = {}) {
    this.apiKey = apiKey;
  }

  #call(method, path, body) {
    return telnyxRequest({ apiKey: this.apiKey, method, path, body, what: 'Number ordering' });
  }

  /**
   * What is available to buy.
   *
   * `best_effort` is deliberately off. With it on, a search for one area code
   * returns numbers from wherever Telnyx has stock, so somebody asking for 216
   * is shown numbers in another state and only finds out from the customer.
   */
  /**
   * The numbers this account already owns at the carrier.
   *
   * Missing until now, and its absence is why the Phone numbers page only ever
   * showed numbers bought *through* the portal. A number ported in, bought in
   * the Telnyx console, or moved between accounts existed on the trunk and
   * nowhere in the portal -- so it could not be assigned, and inbound calls on
   * it landed nowhere the portal could explain.
   *
   * Paged, because an account with a few hundred numbers is ordinary and the
   * default page is 20. Capped so a runaway pagination bug cannot walk the
   * carrier's whole inventory.
   */
  async listOwned({ max = 1000 } = {}) {
    const out = [];
    for (let page = 1; out.length < max && page <= 50; page++) {
      const params = new URLSearchParams({
        'page[number]': String(page),
        'page[size]': '100',
      });
      const res = await this.#call('GET', `/phone_numbers?${params}`);
      // `telnyxRequest` has already unwrapped Telnyx's `{ data: [...] }`, so
      // what comes back is the array itself. Reaching for `.data` a second
      // time found `undefined` on every page, which reads as "the carrier owns
      // nothing" rather than as an error -- the sync reported success, imported
      // nothing, and the Phone numbers page stayed empty however many numbers
      // the account actually held.
      const rows = Array.isArray(res) ? res : (res?.data ?? []);
      for (const r of rows) {
        out.push({
          e164: r.phone_number,
          provider_id: r.id ?? '',
          status: r.status ?? '',
          connection_id: r.connection_id ?? '',
        });
      }
      if (rows.length < 100) break;
    }
    return out;
  }

  async search({ areaCode, contains, country = 'US', limit = 20 }) {
    const params = new URLSearchParams({
      'filter[country_code]': country,
      'filter[features][]': 'voice',
      'filter[best_effort]': 'false',
      'filter[limit]': String(Math.min(limit, 50)),
    });
    if (areaCode) params.set('filter[national_destination_code]', areaCode);
    if (contains) params.set('filter[phone_number][contains]', contains);

    const rows = await this.#call('GET', `/available_phone_numbers?${params}`);
    return (Array.isArray(rows) ? rows : []).map((r) => ({
      e164: r.phone_number,
      city: r.region_information?.find((i) => i.region_type === 'location')?.region_name ?? '',
      state: r.region_information?.find((i) => i.region_type === 'state')?.region_name ?? '',
      // Telnyx quotes money as decimal strings in a nested object. Converted
      // once, here, so nothing downstream has to know that.
      setup_cents: money(r.cost_information?.upfront_cost),
      monthly_cents: money(r.cost_information?.monthly_cost),
      reservable: r.reservable !== false,
    }));
  }

  /**
   * Buys the named numbers. Billable, and not reversible by retrying.
   *
   * Telnyx settles an order asynchronously: the response comes back
   * `pending` and the numbers are usable shortly after. Each number carries
   * its own status, because a single order can succeed for three numbers and
   * fail for the fourth -- somebody else bought it a second earlier -- and
   * reporting the order as a whole would either lose three numbers or claim
   * one that was never bought.
   */
  async order({ numbers, connectionId, messagingProfileId }) {
    const body = { phone_numbers: numbers.map((e164) => ({ phone_number: e164 })) };
    if (connectionId) body.connection_id = connectionId;
    if (messagingProfileId) body.messaging_profile_id = messagingProfileId;

    const order = await this.#call('POST', '/number_orders', body);
    return {
      order_id: order?.id ?? '',
      status: order?.status ?? 'pending',
      numbers: (order?.phone_numbers ?? []).map((n) => ({
        e164: n.phone_number,
        status: n.status ?? 'pending',
        error: n.errors?.map((e) => e.detail || e.title).filter(Boolean).join('; ') ?? '',
      })),
    };
  }

  /** Where an order got to, for the numbers that were still settling. */
  async orderStatus(orderId) {
    const order = await this.#call('GET', `/number_orders/${encodeURIComponent(orderId)}`);
    return {
      order_id: order?.id ?? orderId,
      status: order?.status ?? 'pending',
      numbers: (order?.phone_numbers ?? []).map((n) => ({
        e164: n.phone_number,
        status: n.status ?? 'pending',
        error: n.errors?.map((e) => e.detail || e.title).filter(Boolean).join('; ') ?? '',
      })),
    };
  }

  /**
   * Moves a number onto a connection, which is where its calls will arrive.
   *
   * Telnyx keys phone numbers by its own id, so this finds it first. A number
   * that is not on the account is worth its own message: it usually means the
   * number was bought elsewhere and no retry will attach it.
   */
  async attach({ e164, connectionId }) {
    const rows = await this.#call(
      'GET',
      `/phone_numbers?filter[phone_number]=${encodeURIComponent(e164)}`,
    );
    const found = Array.isArray(rows) ? rows[0] : rows;
    if (!found?.id) {
      throw new HttpError(422, `${e164} is not on the Telnyx account, so it cannot be attached to a connection`);
    }
    // An empty connection id detaches, which is what an unassigned number
    // should be: owned, paid for, and deliberately routing nowhere.
    await this.#call('PATCH', `/phone_numbers/${found.id}`, { connection_id: connectionId || null });
    return { e164, connection_id: connectionId || '' };
  }

  /**
   * Creates a connection for one customer, and points it at this switch.
   *
   * Two calls, because that is how Telnyx models it: the connection is the
   * authentication and routing policy, and an FQDN record is what says where
   * calls for it should be delivered. A connection without one is created
   * successfully and delivers nothing, which is the failure this pairing
   * exists to avoid -- so if the second call fails the first is removed
   * again rather than left as a connection that looks fine and drops every
   * call.
   *
   * FQDN rather than credential auth: the switch does not register outward,
   * it sits at a known address and answers. That is also why the host has to
   * be configured -- Telnyx needs somewhere to send the INVITE, and there is
   * no sensible default for where somebody else's Asterisk lives.
   */
  async createConnection({ name, host, port = 5060 }) {
    if (!host) {
      throw new HttpError(
        422,
        'TELNYX_INBOUND_HOST is not set, so a new connection would have nowhere to deliver calls. ' +
          'Set it to the address Telnyx should send this switch its calls.',
      );
    }

    const connection = await this.#call('POST', '/fqdn_connections', {
      connection_name: name,
      active: true,
      // Calls arrive from Telnyx and are answered here; nothing registers out.
      transport_protocol: 'UDP',
      encrypted_media: null,
    });
    if (!connection?.id) throw new HttpError(502, 'Telnyx created a connection without returning an id');

    try {
      await this.#call('POST', '/fqdns', {
        connection_id: connection.id,
        fqdn: host,
        port,
        dns_record_type: 'a',
      });
    } catch (err) {
      // Leaving it would put an account on a connection that accepts numbers
      // and delivers none of their calls.
      await this.#call('DELETE', `/fqdn_connections/${connection.id}`).catch(() => {});
      throw err;
    }

    return { id: String(connection.id), name: connection.connection_name ?? name, host, port };
  }

  /**
   * Every number sitting on one connection, asked of the carrier.
   *
   * Asked rather than taken from our own rows, because the question is about
   * the connection and the portal is not the only thing that can put a number
   * on one. A number bought in the Telnyx console and attached by hand is on
   * that connection and in no table here -- and when the connection goes it
   * is the numbers the carrier knows about that get stranded, not the ones we
   * happen to have recorded.
   */
  async numbersOnConnection(connectionId) {
    if (!connectionId) return [];
    const rows = await this.#call(
      'GET',
      `/phone_numbers?filter[connection_id]=${encodeURIComponent(connectionId)}&page[size]=250`,
    );
    return (Array.isArray(rows) ? rows : []).map((r) => ({ id: String(r.id), e164: r.phone_number }));
  }

  /**
   * Gives a number back to the carrier, for good.
   *
   * The only call in the portal that destroys something outside it. The
   * number returns to Telnyx's pool, billing stops, and somebody else can buy
   * it minutes later -- so there is no getting it back, and no version of
   * "undo" that means anything. Kept as its own method rather than folded
   * into a delete path so that the one place it is called is easy to find.
   */
  async release({ e164, id }) {
    let numberId = id;
    if (!numberId) {
      const rows = await this.#call(
        'GET',
        `/phone_numbers?filter[phone_number]=${encodeURIComponent(e164)}`,
      );
      const found = Array.isArray(rows) ? rows[0] : rows;
      // Already gone is the outcome we wanted. Failing here would abandon a
      // close halfway through over a number that is not there.
      if (!found?.id) return { e164, released: false, reason: 'not on the account' };
      numberId = found.id;
    }
    await this.#call('DELETE', `/phone_numbers/${numberId}`);
    return { e164, released: true };
  }

  /**
   * Removes a connection.
   *
   * Telnyx refuses this while numbers are still attached, which is a useful
   * guard rather than an obstacle: it means the ordering below cannot be got
   * wrong quietly. Numbers first, then the connection.
   */
  async deleteConnection(connectionId) {
    if (!connectionId) return { deleted: false };
    await this.#call('DELETE', `/fqdn_connections/${connectionId}`);
    return { deleted: true, id: String(connectionId) };
  }

  /**
   * Numbers already on the account.
   *
   * For an account that bought numbers before this portal existed, or through
   * the Telnyx console. Importing beats re-buying: the numbers are already
   * being paid for.
   */
  async owned({ limit = 250 } = {}) {
    const rows = await this.#call('GET', `/phone_numbers?page[size]=${Math.min(limit, 250)}`);
    return (Array.isArray(rows) ? rows : []).map((r) => ({
      e164: r.phone_number,
      status: r.status ?? '',
      connection_id: r.connection_id ?? '',
    }));
  }
}

/** Telnyx quotes costs as decimal strings: "1.00", "0.50". */
function money(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

/**
 * A carrier that costs nothing and sells nothing.
 *
 * The default, so the portal runs with no credentials and so a demo cannot
 * accidentally spend money. Numbers are generated from the requested area
 * code and are deliberately in the 555-01xx range, which is reserved for
 * fiction -- nobody can dial one, and a simulated number that later escaped
 * into a real dialplan would fail loudly rather than ring a stranger.
 */
class SimulatedNumbers {
  get name() {
    return 'simulated';
  }

  /**
   * The simulated carrier owns whatever the portal has already recorded, plus
   * one number it does not -- so a sync has something to find and the feature
   * can be exercised without a carrier account.
   */
  async listOwned() {
    return [{ e164: '+12125550000', provider_id: 'sim-owned-1', status: 'active', connection_id: '' }];
  }

  async search({ areaCode = '212', contains, limit = 20 }) {
    const out = [];
    for (let i = 0; i < Math.min(limit, 20); i++) {
      const line = String(100 + i).padStart(4, '0');
      const e164 = `+1${areaCode}555${line}`;
      if (contains && !e164.includes(contains)) continue;
      out.push({
        e164,
        city: 'Simulated',
        state: '--',
        setup_cents: 0,
        monthly_cents: 100,
        reservable: true,
      });
    }
    return out;
  }

  /**
   * Buys nothing, and can be told to refuse.
   *
   * NUMBER_SIMULATED_UNAVAILABLE is a comma-separated list of numbers or
   * endings the simulated carrier will not sell. Without it the failure path
   * -- an order where some numbers succeed and one is taken a second earlier
   * by another buyer -- is unreachable without spending money at a real
   * carrier, and an unreachable path is an untested one.
   */
  async order({ numbers }) {
    const refuse = (process.env.NUMBER_SIMULATED_UNAVAILABLE || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const taken = (e164) => refuse.some((r) => e164 === r || e164.endsWith(r));

    return {
      order_id: `sim-${Date.now().toString(36)}`,
      status: 'success',
      numbers: numbers.map((e164) =>
        taken(e164)
          ? { e164, status: 'failure', error: 'That number was bought by somebody else' }
          : { e164, status: 'success', error: '' },
      ),
    };
  }

  async orderStatus(orderId) {
    return { order_id: orderId, status: 'success', numbers: [] };
  }

  async attach({ e164, connectionId }) {
    return { e164, connection_id: connectionId || '' };
  }

  /**
   * A connection id shaped like a real one, so the uniqueness and attachment
   * paths are exercised without creating anything at a carrier.
   */
  async createConnection({ name }) {
    const id = String(Date.now()).slice(-10) + String(Math.floor(Math.random() * 1e6)).padStart(6, '0');
    return { id, name, host: 'simulated', port: 5060 };
  }

  /**
   * The simulated carrier has no connections of its own, so it answers with
   * what the portal recorded against this one. Enough to exercise the
   * ordering -- numbers first, then the connection -- without a carrier.
   */
  async numbersOnConnection(connectionId) {
    if (!connectionId) return [];
    return db
      .prepare(
        `SELECT d.e164 FROM dids d
           JOIN tenants t ON t.id = d.tenant_id
          WHERE t.telnyx_connection_id = ?`,
      )
      .all(String(connectionId))
      .map((r) => ({ id: r.e164, e164: r.e164 }));
  }

  async release({ e164 }) {
    return { e164, released: true, simulated: true };
  }

  async deleteConnection(connectionId) {
    return { deleted: Boolean(connectionId), id: String(connectionId ?? ''), simulated: true };
  }

  async owned() {
    return [];
  }
}

let driver;
export function numberProvider() {
  if (!driver) {
    const kind = (process.env.NUMBER_PROVIDER || 'simulated').toLowerCase();
    if (kind === 'telnyx') {
      if (!process.env.TELNYX_API_KEY) {
        throw new HttpError(500, 'NUMBER_PROVIDER is telnyx but TELNYX_API_KEY is not set');
      }
      driver = new TelnyxNumbers({ apiKey: process.env.TELNYX_API_KEY });
    } else {
      driver = new SimulatedNumbers();
    }
  }
  return driver;
}

/** Tests switch drivers between cases. */
export function resetNumberProvider() {
  driver = null;
}
