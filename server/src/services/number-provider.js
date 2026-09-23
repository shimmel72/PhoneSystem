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

/**
 * Telnyx has a delete endpoint per connection kind and no generic one, so a
 * connection cannot be removed without first knowing which it is. The keys are
 * the `record_type` values `GET /connections/{id}` reports.
 */
const CONNECTION_PATHS = {
  credential_connection: 'credential_connections',
  fqdn_connection: 'fqdn_connections',
  ip_connection: 'ip_connections',
};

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

  /**
   * What the carrier has, by the three questions somebody actually asks.
   *
   * Telnyx names them its own way and the names are not guessable, so they are
   * written down here rather than left to be inferred from the portal's:
   *
   *   national_destination_code   the area code, North America only
   *   locality                    the town or city -- "Chicago"
   *   administrative_area         the state or province, two letters -- "IL"
   *
   * There is deliberately no ZIP. The carrier has no postal-code filter, and a
   * box that took one and quietly searched on something else would be worse
   * than not offering it -- somebody would read the results as local when they
   * are not. City and state answer the same question and the carrier can
   * actually honour them.
   *
   * A city with no state is passed anyway rather than refused: Telnyx accepts
   * locality on its own, and the results simply span every state with a town
   * of that name. Narrowing that is what the state box is for.
   */
  async search({ areaCode, contains, locality, state, country = 'US', limit = 20 }) {
    const params = new URLSearchParams({
      'filter[country_code]': country,
      'filter[features][]': 'voice',
      'filter[best_effort]': 'false',
      'filter[limit]': String(Math.min(limit, 50)),
    });
    if (areaCode) params.set('filter[national_destination_code]', areaCode);
    if (contains) params.set('filter[phone_number][contains]', contains);
    if (locality) params.set('filter[locality]', locality);
    if (state) params.set('filter[administrative_area]', state);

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
    // An unassigned number is a detach, and detaching is its own operation
    // rather than an attach to nothing -- see below for why the two cannot
    // share a request body.
    if (!connectionId) {
      await this.detach({ e164 });
      return { e164, connection_id: '' };
    }

    const rows = await this.#call(
      'GET',
      `/phone_numbers?filter[phone_number]=${encodeURIComponent(e164)}`,
    );
    const found = Array.isArray(rows) ? rows[0] : rows;
    if (!found?.id) {
      throw new HttpError(422, `${e164} is not on the Telnyx account, so it cannot be attached to a connection`);
    }
    await this.#call('PATCH', `/phone_numbers/${found.id}`, { connection_id: connectionId });
    return { e164, connection_id: connectionId };
  }

  /**
   * Takes a number off whatever connection it is on, leaving it owned.
   *
   * Distinct from `release`, and the distinction is the point. Releasing gives
   * the number back to Telnyx and stops the bill; detaching keeps it and stops
   * only the routing. Closing an account wants the first for every number it
   * can, and the second for every number it cannot -- because a number still
   * sitting on a connection is what stops that connection being deleted.
   *
   * Takes the carrier's id when the caller has one. `numbersOnConnection`
   * returns it, and using it skips a lookup that can fail for its own reasons
   * -- a number mid-port answers the id filter and not always the number one.
   *
   * The empty string, not null. Telnyx types `connection_id` as a string and
   * rejects a null with a 422 naming a field the caller never set; `""` is
   * what their API documents for disassociating. This mattered more than it
   * looks: the detach path had been writing null since it was first added, so
   * "unassign this number" had never once worked against a real account.
   */
  async detach({ e164, id } = {}) {
    let numberId = id;
    if (!numberId) {
      const rows = await this.#call(
        'GET',
        `/phone_numbers?filter[phone_number]=${encodeURIComponent(e164)}`,
      );
      const found = Array.isArray(rows) ? rows[0] : rows;
      // Not on the account is the state we were asking for. A close must not
      // stall over a number the carrier has already let go of.
      if (!found?.id) return { e164, detached: false, reason: 'not on the account' };
      numberId = found.id;
    }
    await this.#call('PATCH', `/phone_numbers/${numberId}`, { connection_id: '' });
    return { e164, detached: true };
  }

  /**
   * How a number's inbound minutes are paid for.
   *
   * Telnyx bills voice one of two ways per number, and this is the switch:
   * `pay-per-minute` charges for every inbound minute, `channel` charges
   * nothing per minute and draws on the account's pool of inbound channels
   * instead. It is its own sub-resource -- `/phone_numbers/{id}/voice`, not
   * the number itself -- so it cannot be set in the same PATCH that attaches
   * a connection.
   *
   * The thing to know before calling this with 'channel': **Telnyx rejects
   * outbound calls originated from a number whose billing method is channel**,
   * before the call is placed. Channels are an inbound product -- the endpoint
   * that provisions them is literally `/inbound_channels` -- and a number set
   * this way is inbound-only. Deciding which numbers may safely take it is
   * therefore not this driver's business; see services/voice-billing.js, which
   * owns that rule and is the only thing that should call this.
   */
  async setVoiceBilling({ e164, id, method }) {
    if (method !== 'channel' && method !== 'pay-per-minute') {
      throw new HttpError(422, `Unknown voice billing method: ${method}`);
    }
    const numberId = id || (await this.#idOf(e164));
    if (!numberId) {
      return { e164, method: '', changed: false, reason: 'not on the account' };
    }
    const voice = await this.#call('PATCH', `/phone_numbers/${numberId}/voice`, {
      usage_payment_method: method,
    });
    return { e164, id: String(numberId), method: voice?.usage_payment_method ?? method, changed: true };
  }

  /** How this number is billed today, or '' if the carrier does not have it. */
  async voiceBillingOf({ e164, id }) {
    const numberId = id || (await this.#idOf(e164));
    if (!numberId) return '';
    const voice = await this.#call('GET', `/phone_numbers/${numberId}/voice`);
    return voice?.usage_payment_method ?? '';
  }

  /** Telnyx keys numbers by its own id; everything here is given an E.164. */
  async #idOf(e164) {
    if (!e164) return '';
    const rows = await this.#call(
      'GET',
      `/phone_numbers?filter[phone_number]=${encodeURIComponent(e164)}`,
    );
    const found = Array.isArray(rows) ? rows[0] : rows;
    return found?.id ? String(found.id) : '';
  }

  /**
   * How many concurrent inbound calls the account has bought.
   *
   * One channel carries **one** simultaneous inbound call -- not ten. Ten
   * channels carry ten. This is worth stating in the code because Telnyx's
   * price list reads "first 10 channels $12.00 each", which is easy to read as
   * a channel costing $12 and carrying 10 calls, and that misreading sizes a
   * platform at a tenth of the capacity it needs.
   */
  async inboundChannels() {
    const found = await this.#call('GET', '/inbound_channels');
    return Number(found?.channels ?? 0);
  }

  /**
   * Buys or releases inbound channels. Billable, and takes effect at once.
   *
   * Not called automatically anywhere. Capacity is the one number here whose
   * correct value is a business decision -- too few is busy signals, too many
   * is money -- so it is set deliberately by a person, not inferred by a sweep
   * that watched traffic for an afternoon.
   */
  async setInboundChannels(channels) {
    const n = Math.max(0, Math.floor(Number(channels) || 0));
    const found = await this.#call('PATCH', '/inbound_channels', { channels: n });
    return Number(found?.channels ?? n);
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
   * guard rather than an obstacle: it means the ordering cannot be got wrong
   * quietly. Numbers off first, then the connection.
   *
   * The kind has to be resolved before it can be deleted, and getting that
   * wrong is why closing an account used to leave the connection behind. There
   * is a delete endpoint per kind and no generic one, and this used to assume
   * every connection was an FQDN connection -- but the id an account actually
   * carries is normally a *credential* connection, adopted from the trunk that
   * was created with the account. `DELETE /fqdn_connections/<credential id>`
   * is a 404, reported as "the connection could not be removed" and no clue
   * that it was asked about the wrong kind of object.
   *
   * `GET /connections/{id}` answers for all three kinds and names which one it
   * is, so it is asked first. If it cannot answer, each endpoint is tried in
   * turn -- a 404 means "not this kind" and is the only error worth continuing
   * past. Anything else, notably the 422 for numbers still attached, stops
   * here and is reported.
   */
  async deleteConnection(connectionId) {
    if (!connectionId) return { deleted: false };

    const known = await this.#connectionPath(connectionId);
    for (const path of known ? [known] : Object.values(CONNECTION_PATHS)) {
      try {
        await this.#call('DELETE', `/${path}/${connectionId}`);
        return { deleted: true, id: String(connectionId), kind: path };
      } catch (err) {
        if (err.providerStatus !== 404) throw err;
      }
    }

    // Every kind says it is not there. Nothing is left at the carrier, which
    // is the outcome the caller wanted -- distinguished from a deletion this
    // performed so the audit does not claim to have removed something that
    // somebody had already removed in the console.
    return { deleted: false, absent: true, id: String(connectionId), reason: 'not at the carrier' };
  }

  /** Which endpoint owns this connection, or null if Telnyx will not say. */
  async #connectionPath(connectionId) {
    const found = await this.#call('GET', `/connections/${connectionId}`).catch(() => null);
    return CONNECTION_PATHS[found?.record_type] ?? null;
  }

  /**
   * What a connection is called at the carrier.
   *
   * For reconciliation, where the useful fact about a number the portal does
   * not recognise is which trunk somebody put it on. A bare connection id is
   * not something anybody can act on; "David test trunk" is the thing they
   * named it in the console ten minutes ago.
   *
   * Never throws. This runs while listing an inventory, and one connection
   * that has since been deleted -- leaving numbers still pointing at its id --
   * must not take the whole listing down. That state is exactly what a
   * reconciliation exists to show.
   */
  async describeConnection(connectionId) {
    if (!connectionId) return null;
    const found = await this.#call('GET', `/connections/${connectionId}`).catch(() => null);
    if (!found) return null;
    return {
      id: String(found.id ?? connectionId),
      name: found.connection_name ?? '',
      kind: found.record_type ?? '',
    };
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
/**
 * Numbers the simulated carrier no longer has on a connection -- released or
 * detached. In memory and per process, which is all it needs to be: it exists
 * so one close can observe its own earlier steps, and a restart with nothing
 * in it is indistinguishable from a carrier that never held them.
 */
const simOff = new Set();

/**
 * How the simulated carrier bills each number, and how many channels the
 * account has bought. In memory for the same reason as `simOff`: it exists so
 * one request can observe an earlier one, and a fresh process is
 * indistinguishable from an account nobody has configured yet.
 */
const simBilling = new Map();
let simChannels = 0;

class SimulatedNumbers {
  get name() {
    return 'simulated';
  }

  /**
   * The simulated carrier owns whatever the portal has already recorded, plus
   * one number it does not -- so a sync has something to find and the feature
   * can be exercised without a carrier account.
   *
   * NUMBER_SIMULATED_OWNED replaces that with an inventory of your choosing,
   * as `+1555…@connection-id` entries separated by commas; the connection is
   * optional and empty means attached to nothing.
   *
   * It exists because *which connection a number is on* is the whole of how
   * an imported number is attributed, and with a fixed one-number inventory
   * every interesting case was unreachable without a carrier account: a
   * number on an account's own connection, one on a trunk somebody made by
   * hand in the carrier's console, one attached to nothing at all. Those
   * three land in three different places, and an unreachable path is an
   * untested one.
   */
  async listOwned() {
    const configured = String(process.env.NUMBER_SIMULATED_OWNED || '').trim();
    if (!configured) {
      return [{ e164: '+12125550000', provider_id: 'sim-owned-1', status: 'active', connection_id: '' }];
    }
    return configured
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry, i) => {
        const at = entry.indexOf('@');
        const e164 = at >= 0 ? entry.slice(0, at) : entry;
        return {
          e164,
          provider_id: `sim-owned-${i + 1}`,
          status: 'active',
          connection_id: at >= 0 ? entry.slice(at + 1) : '',
        };
      });
  }

  /**
   * Names a simulated connection after itself, so a reconciliation listing has
   * something to show. NUMBER_SIMULATED_CONNECTIONS gives real names, as
   * `id=Name` pairs separated by commas; an id not listed is one the carrier
   * has no record of, which is its own state worth being able to reach.
   */
  async describeConnection(connectionId) {
    if (!connectionId) return null;
    const named = String(process.env.NUMBER_SIMULATED_CONNECTIONS || '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => p.split('='));
    const hit = named.find(([id]) => id === String(connectionId));
    if (named.length && !hit) return null;
    return {
      id: String(connectionId),
      name: hit ? hit[1] : `Simulated ${connectionId}`,
      kind: 'credential_connection',
    };
  }

  /**
   * The same three questions, answered without a carrier.
   *
   * The city and state asked for are echoed back on every row rather than
   * ignored. A stub that answers "Simulated" to a search for Chicago cannot
   * show that the filter reached it at all -- which is exactly the kind of
   * fake that lets a dropped parameter pass every test and fail once, live.
   */
  async search({ areaCode = '212', contains, locality, state, limit = 20 }) {
    const out = [];
    for (let i = 0; i < Math.min(limit, 20); i++) {
      const line = String(100 + i).padStart(4, '0');
      const e164 = `+1${areaCode}555${line}`;
      if (contains && !e164.includes(contains)) continue;
      out.push({
        e164,
        city: locality || 'Simulated',
        state: state || '--',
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
   * Records the billing method, and can be told to refuse.
   *
   * NUMBER_SIMULATED_UNBILLABLE is a comma-separated list of numbers or
   * endings the simulated carrier will not move onto channel billing -- a real
   * one refuses for toll-free and international numbers, which have no channel
   * product. Without a way to provoke that, the path where a purchase succeeds
   * and its billing change does not is only reachable by buying a toll-free
   * number at a real carrier, and an unreachable path is an untested one.
   */
  async setVoiceBilling({ e164, method }) {
    if (method !== 'channel' && method !== 'pay-per-minute') {
      throw new HttpError(422, `Unknown voice billing method: ${method}`);
    }
    const refuse = (process.env.NUMBER_SIMULATED_UNBILLABLE || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (method === 'channel' && refuse.some((r) => e164 === r || e164.endsWith(r))) {
      throw new HttpError(422, `${e164} cannot use channel billing`);
    }
    simBilling.set(e164, method);
    return { e164, method, changed: true, simulated: true };
  }

  async voiceBillingOf({ e164 }) {
    return simBilling.get(e164) ?? 'pay-per-minute';
  }

  async inboundChannels() {
    return simChannels;
  }

  async setInboundChannels(channels) {
    simChannels = Math.max(0, Math.floor(Number(channels) || 0));
    return simChannels;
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
      // Anything already released or detached is off the connection, even
      // though its row survives until the close commits. Without this the
      // simulated carrier reports numbers it has just given up, and the
      // emptiness check below could never pass.
      .filter((r) => !simOff.has(r.e164))
      .map((r) => ({ id: r.e164, e164: r.e164 }));
  }

  /**
   * Releases, and can be told to refuse.
   *
   * NUMBER_SIMULATED_UNRELEASABLE is a comma-separated list of numbers or
   * endings the simulated carrier will not give back -- the counterpart of
   * NUMBER_SIMULATED_UNAVAILABLE, and there for the same reason. A real
   * carrier refuses to release a number that is mid-port or inside a bundle,
   * and that refusal is what leaves a number attached to a connection somebody
   * is trying to delete. Without a way to provoke it the whole detach path is
   * only reachable at a real carrier on a bad day.
   */
  async release({ e164 }) {
    const refuse = (process.env.NUMBER_SIMULATED_UNRELEASABLE || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (refuse.some((r) => e164 === r || e164.endsWith(r))) {
      throw new HttpError(422, `${e164} cannot be released while it is mid-port`);
    }
    simOff.add(e164);
    return { e164, released: true, simulated: true };
  }

  async detach({ e164 }) {
    // A carrier has no *business* reason to refuse a detach -- it is forgetting
    // a routing association, not giving up an asset, which is exactly why it is
    // the fallback when release fails. It can still fail: the request has to
    // reach Telnyx, and an API that is down or a key that has been rotated
    // fails it like anything else.
    //
    // NUMBER_SIMULATED_UNDETACHABLE reaches that. It matters because the delete
    // path refuses to remove a number it could not take off the connection --
    // deleting the row anyway is how a number ends up receiving a customer's
    // calls with nothing anywhere recording that it exists -- and a guard that
    // is never exercised is a guard nobody knows is inverted.
    const refuse = (process.env.NUMBER_SIMULATED_UNDETACHABLE || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (refuse.some((r) => e164 === r || e164.endsWith(r))) {
      throw new HttpError(502, `The carrier did not answer for ${e164}`);
    }
    simOff.add(e164);
    return { e164, detached: true, simulated: true };
  }

  /**
   * Refuses while numbers are still on it, as Telnyx does.
   *
   * Simulating the refusal rather than always succeeding is the point: the
   * ordering this whole path exists to get right -- numbers off, then the
   * connection -- is only worth testing against a carrier that enforces it.
   */
  async deleteConnection(connectionId) {
    if (!connectionId) return { deleted: false };
    const left = await this.numbersOnConnection(connectionId);
    if (left.length) {
      throw new HttpError(
        422,
        `The connection still has ${left.length} number(s) attached: ${left.map((n) => n.e164).join(', ')}`,
      );
    }
    return { deleted: true, id: String(connectionId), simulated: true };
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
        throw new HttpError(500, 'Numbers are set to come from Telnyx, but this platform has no carrier API key configured (TELNYX_API_KEY)');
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
  simOff.clear();
  simBilling.clear();
  simChannels = 0;
}
