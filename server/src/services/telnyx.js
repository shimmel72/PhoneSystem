import { HttpError } from '../lib/http.js';

/**
 * Telnyx emergency services.
 *
 * Telnyx offers two shapes of E911 and only one of them fits a per-device
 * location:
 *
 *   Static  -- an address is attached to a phone number, and the number must
 *              be the caller ID presented on the 911 call. Fine when a whole
 *              office shares one address; useless when a desk phone and a
 *              home softphone share a number.
 *
 *   Dynamic -- an address and an *endpoint* are provisioned in advance. The
 *              endpoint returns a sip_from_id and a sip_geolocation_id, which
 *              travel in the From/P-Asserted-Identity and Geolocation headers
 *              of the INVITE to 911@sip.telnyx.com. One endpoint per device,
 *              so each device carries its own location.
 *
 * We use dynamic. Provisioning is therefore a two-step conversation --
 * address first, endpoint second -- and both ids are stored, because
 * de-provisioning and re-pointing need them.
 *
 * Docs: developers.telnyx.com/docs/voice/sip-trunking/emergency-calling-dynamic-e911
 */

const API = process.env.TELNYX_API_URL || 'https://api.telnyx.com/v2';

/** Which field of the request an error is about, in either of the ways Telnyx says it. */
const fieldOf = (e) => String(e?.field ?? e?.source?.pointer ?? '').split('/').filter((p) => p && !/^\d+$/.test(p) && p !== 'body').shift() ?? '';

/**
 * One request to Telnyx.
 *
 * Shared with the CNAM driver rather than copied: the part worth having in
 * one place is the error handling. Telnyx returns
 * `{ errors: [{ detail, title }] }` and their words are specific -- "address
 * not found in the MSAG", "listing rejected by the LIDB provider" -- so they
 * are surfaced rather than flattened into "the request failed".
 */
export async function telnyxRequest({ apiKey, method, path, body, what = 'Telnyx', envelope = false, timeoutMs = 0 }) {
  if (!apiKey) {
    throw new HttpError(503, `${what} cannot reach the carrier: this platform has no carrier API key configured (TELNYX_API_KEY)`);
  }
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${apiKey}`,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
  });

  // A bare `null` says as much as a page that is no JSON at all.
  const payload = (await res.json().catch(() => ({}))) ?? {};
  if (!res.ok) {
    const detail =
      payload?.errors?.map((e) => e.detail || e.title || (e.message ? [fieldOf(e), e.message].filter(Boolean).join(': ') : '')).filter(Boolean).join('; ') ||
      // Its messaging service answers some refusals without the list.
      (typeof payload?.detail === 'string' && payload.detail) ||
      `Telnyx returned ${res.status}`;
    const err = new HttpError(res.status === 422 ? 422 : 502, detail);
    // The status we *serve* is not the status Telnyx sent -- a 404 from them
    // becomes our 502, because their not-found is not the caller's fault. But
    // some callers act on the original: an assistant that is 404 was deleted
    // in their console and should be recreated, not retried.
    err.providerStatus = res.status;
    // How long they asked to be left alone for, on a 429.
    err.retryAfter = Number(res.headers?.get('retry-after')) || 0;
    // The carrier's own error codes and words, for a caller that acts on one.
    // The code alone is not always enough: 40300 is both a person who texted
    // STOP and a number that is on no messaging profile (services/texting.js).
    err.providerCodes = (payload?.errors ?? []).map((e) => String(e.code ?? '')).filter(Boolean);
    err.providerErrors = (payload?.errors ?? []).map((e) => ({
      code: String(e.code ?? ''), title: String(e.title ?? ''), detail: String(e.detail ?? e.message ?? ''), field: fieldOf(e),
    }));
    throw err;
  }
  // A list read page by page needs the `meta` beside `data`: how many pages.
  if (envelope) return payload;
  // Most of the v2 API wraps its answer in { data }; the AI endpoints follow
  // OpenAI's shape and return the object bare. `?? payload` only fires when
  // there is no data key, so every existing caller sees exactly what it did.
  return payload.data ?? payload;
}

class TelnyxEmergency {
  get name() {
    return 'telnyx';
  }

  constructor({ apiKey, activationWaitMs, pollMs } = {}) {
    this.apiKey = apiKey;
    // How long one registration waits for Telnyx to activate the address
    // before handing back "still validating". Telnyx usually takes seconds;
    // the wait is bounded so a slow validation is a message, not a hung
    // request. Both are settable for the tests.
    this.activationWaitMs = activationWaitMs ?? Number(process.env.E911_ACTIVATION_WAIT_MS || 20_000);
    this.pollMs = pollMs ?? Number(process.env.E911_ACTIVATION_POLL_MS || 2_000);
  }

  #assertConfigured() {
    if (!this.apiKey) {
      throw new HttpError(
        503,
        'TELNYX_API_KEY is not set -- emergency provisioning cannot reach Telnyx',
      );
    }
  }

  async #call(method, path, body) {
    this.#assertConfigured();
    // A failure to reach Telnyx at all -- DNS, a firewall, a proxy, a timeout
    // -- is said as that. Thrown bare it reached the page as "The server
    // could not complete that", which gave nobody anything to act on.
    let res;
    try {
      res = await fetch(`${API}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      const why = err?.cause?.code || err?.cause?.message || err?.message || 'no response';
      // Said for what was being done: a removal that could not reach Telnyx
      // is not a registration that could not.
      const doing = method === 'DELETE' ? 'remove the emergency registration' : 'register the emergency address';
      throw new HttpError(424, `Could not reach Telnyx to ${doing} (${why}). Check that this server can reach api.telnyx.com, then try again.`);
    }

    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      // Telnyx returns { errors: [{ detail, title, ... }] }. Surface their
      // words rather than ours -- "address not found in the MSAG" means
      // something specific to whoever has to fix it.
      //
      // With the field it is about, when Telnyx says: "A required parameter
      // was missing" alone does not say which.
      //
      // And never as a 5xx. A web server in front of the portal commonly
      // replaces a 502 body with its own error page, so the browser got no
      // message at all and said only "The server could not complete that".
      // Telnyx refusing the request (4xx) is 422; Telnyx failing (5xx) is 424,
      // the request depended on something that failed.
      const detail =
        payload?.errors
          ?.map((e) => {
            const text = e.detail || e.title;
            const field = String(e.source?.pointer ?? e.source?.parameter ?? '').replace(/^\//, '');
            return text && field ? `${text} (${field})` : text;
          })
          .filter(Boolean)
          .join('; ') || `Telnyx returned ${res.status}`;
      const err = new HttpError(res.status >= 500 ? 424 : 422, `Telnyx: ${detail}`);
      err.telnyxStatus = res.status;
      throw err;
    }
    return payload.data;
  }

  /**
   * Checks an address against Telnyx before it is saved anywhere.
   *
   * Worth doing separately: an address that fails validation cannot be used
   * for emergency service at all, and finding that out at provisioning time
   * loses the reason.
   */
  async validateAddress(address) {
    const data = await this.#call('POST', '/addresses/actions/validate', toTelnyxAddress(address));
    return {
      valid: data?.result === 'valid',
      // Telnyx normalises to the postal/MSAG form; showing the customer what
      // it corrected theirs to is how they learn it is right.
      suggested: data?.suggested ? fromTelnyxAddress(data.suggested) : null,
      // In words. Telnyx sends an object for each, and the address form, which
      // lists them, cannot show one: the page went blank instead.
      errors: (data?.errors ?? []).map((e) => (typeof e === 'string' ? e : e?.detail || e?.message || e?.description || e?.title || 'not accepted')),
    };
  }

  /**
   * Registers one device: address, then endpoint. Returns the ids the
   * dialplan needs to put on the INVITE.
   *
   * `callbackNumber` is what a PSAP dials back if the call drops, so it must
   * be a real number that reaches the caller -- not an internal extension.
   */
  /**
   * Registers one device: address, activation, then endpoint.
   *
   * A dynamic emergency address is created "pending" and Telnyx validates it
   * in the background -- seconds, usually -- before it is "activated" or
   * "rejected". An endpoint can only be created on an activated one; asked
   * sooner, Telnyx answers "Dynamic Emergency Address must be activated to
   * use", which is what the first real registration hit. So this waits for
   * the activation, bounded, and if Telnyx is still deciding it hands the
   * address id back (a pending refusal, see below) so the next attempt
   * carries on from that address rather than creating another.
   *
   * The endpoint is waited for too. Telnyx gives an endpoint a status of its
   * own -- pending, activated or rejected -- and says to confirm that both
   * the address and the endpoint are activated, because a 911 call placed
   * before then goes to a national call centre without its address. So the
   * new endpoint is read back until Telnyx says it is activated, bounded
   * like the address. One Telnyx rejects, or has not activated when the time
   * is up, is deleted again -- nothing may be left at the carrier that a
   * phone could be moved onto half-made -- and said as a refusal, which the
   * caller treats like any other: the phone keeps whatever it had.
   */
  async provision({ address, callbackNumber, callerName, existingAddressId = '', acceptPending = false }) {
    let created = null;
    if (existingAddressId) {
      // An earlier attempt left an address Telnyx was still validating. Read
      // it back; one that has since gone is simply created again.
      created = await this.#call('GET', `/dynamic_emergency_addresses/${encodeURIComponent(existingAddressId)}`)
        .catch(() => null);
      if (created?.status === 'rejected') created = null;
    }
    if (!created?.id) {
      created = await this.#call('POST', '/dynamic_emergency_addresses', toTelnyxEmergencyAddress(address));
    }
    // A reply without the id is a reply we cannot use. Read blindly, it was a
    // TypeError, and the page said only that the server could not complete it.
    if (!created?.id) {
      throw new HttpError(424, 'Telnyx accepted the emergency address but returned no id for it, so it cannot be used. Try again; if it repeats, check the address in the Telnyx portal.');
    }
    const activated = await this.#awaitActivation(created);

    let endpoint = await this.#call('POST', '/dynamic_emergency_endpoints', {
      dynamic_emergency_address_id: created.id,
      callback_number: callbackNumber,
      caller_name: callerName,
    });
    if (!endpoint?.id || !endpoint?.sip_from_id) {
      throw new HttpError(424, 'Telnyx created the emergency address but returned no endpoint for it, so a 911 call would carry no location. Try again; if it repeats, check the callback number.');
    }
    endpoint = await this.#awaitEndpoint(endpoint);
    const status = statusOf(endpoint);
    // A phone with no registration at all is not made worse by an endpoint
    // the carrier is still activating: until then its 911 call goes, as it
    // does now, to a national call centre without the address, and once the
    // carrier activates it the address is carried. So for such a phone
    // (acceptPending) one still pending when the time is up is kept, as it
    // always was, and said to be pending. Only a phone that already has a
    // working registration -- which the caller would move off it -- refuses
    // an endpoint that is not activated. A rejected one is refused for both.
    if (status !== 'activated' && !(acceptPending && status !== 'rejected')) {
      // Taken back, so that nothing is left at the carrier for this phone
      // that no 911 call names. If even that fails, the id is said, so that
      // somebody can delete it in the Telnyx portal.
      const path = `/dynamic_emergency_endpoints/${encodeURIComponent(endpoint.id)}`;
      const left = await this.#call('DELETE', path).then(() => '', (err) => String(err?.message ?? err));
      const leftover = left
        ? ` It could not be deleted again (${left}): delete the endpoint ${endpoint.id} in the Telnyx portal.`
        : '';
      throw endpointRefusal(status, { callbackNumber, waitedMs: this.activationWaitMs, leftover });
    }

    return {
      address_id: created.id,
      endpoint_id: endpoint.id,
      sip_from_id: endpoint.sip_from_id,
      // 'activated', or -- only where the caller allowed it -- 'pending'.
      endpoint_status: status,
      // The geolocation id belongs to the address, not the endpoint: it is
      // what identifies the dispatchable location. Read from wherever Telnyx
      // put it -- the first live registration returned it on neither the
      // endpoint nor as a required field, and the save failed on a NOT NULL.
      sip_geolocation_id:
        endpoint.sip_geolocation_id ?? activated?.sip_geolocation_id ?? created.sip_geolocation_id ?? '',
    };
  }

  async #awaitActivation(created) {
    const deadline = Date.now() + this.activationWaitMs;
    let current = created;
    for (;;) {
      const status = String(current?.status ?? '').toLowerCase();
      if (status === 'activated') return current;
      if (status === 'rejected') {
        throw new HttpError(
          422,
          'Telnyx rejected this emergency address: it could not be matched to a dispatchable ' +
            'location. Check the house number, street, city, state and ZIP against the postal ' +
            'address, then save and register again.',
        );
      }
      if (Date.now() >= deadline) {
        throw new HttpError(
          409,
          'Telnyx is still validating this emergency address. It is kept, and nothing is registered ' +
            'yet: press Save & register again in a minute to finish.',
          { pending: true, address_id: created.id },
        );
      }
      await new Promise((r) => setTimeout(r, this.pollMs));
      current = await this.#call('GET', `/dynamic_emergency_addresses/${encodeURIComponent(created.id)}`);
    }
  }

  /**
   * Reads a new endpoint back until Telnyx says it is activated or rejected,
   * or the time -- as long as the address is given -- is up, and returns it
   * as last seen. A read that fails leaves the endpoint as it was last seen
   * and is tried again: it is the carrier's word on the endpoint that
   * counts, and a lost reply is not one.
   */
  async #awaitEndpoint(endpoint) {
    const deadline = Date.now() + this.activationWaitMs;
    let current = endpoint;
    while (!['activated', 'rejected'].includes(statusOf(current)) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, this.pollMs));
      const read = await this.#call('GET', `/dynamic_emergency_endpoints/${encodeURIComponent(endpoint.id)}`)
        .catch(() => null);
      if (read?.id) current = { ...current, ...read };
    }
    return current;
  }

  async deprovision({ endpointId, addressId }) {
    // Endpoint first: an address still referenced by an endpoint cannot go.
    if (endpointId) await this.#call('DELETE', `/dynamic_emergency_endpoints/${endpointId}`);
    if (addressId) await this.#call('DELETE', `/dynamic_emergency_addresses/${addressId}`);
    return { ok: true };
  }

  /**
   * What the carrier holds for this device right now, read back by the ids
   * the portal stored. The portal's own row says what it was told at
   * registration; this says whether it is still true. Dynamic emergency
   * addresses are managed through the API and do not appear where the
   * Telnyx portal lists E911 on numbers, so this is the way to see them.
   */
  async inspect({ addressId, endpointId }) {
    const read = async (path) => {
      try {
        return { found: true, data: await this.#call('GET', path) };
      } catch (err) {
        if (err.telnyxStatus === 404) return { found: false, data: null };
        throw err;
      }
    };
    const address = addressId
      ? await read(`/dynamic_emergency_addresses/${encodeURIComponent(addressId)}`)
      : { found: false, data: null };
    const endpoint = endpointId
      ? await read(`/dynamic_emergency_endpoints/${encodeURIComponent(endpointId)}`)
      : { found: false, data: null };
    const a = address.data ?? {};
    const e = endpoint.data ?? {};
    return {
      address: {
        found: address.found,
        status: a.status ?? '',
        formatted: address.found
          ? [
              [a.house_number, a.house_suffix, a.street_pre_directional, a.street_name, a.street_suffix, a.street_post_directional]
                .filter(Boolean).join(' '),
              a.extended_address, a.locality, a.administrative_area, a.postal_code,
            ].filter(Boolean).join(', ')
          : '',
        sip_geolocation_id: a.sip_geolocation_id ?? '',
      },
      endpoint: {
        found: endpoint.found,
        status: e.status ?? '',
        callback_number: e.callback_number ?? '',
        caller_name: e.caller_name ?? '',
        sip_from_id: e.sip_from_id ?? '',
      },
    };
  }
}

/**
 * Stand-in for Telnyx, so the screens and the demo work with no credentials.
 *
 * It rejects the addresses a real MSAG lookup rejects -- a missing street
 * number, a PO box -- because an emergency UI that has only ever seen
 * validation succeed is one that will mis-handle its first rejection.
 */
class SimulatedEmergency {
  get name() {
    return 'simulated';
  }

  async validateAddress(address) {
    const problems = [];
    if (!/\d/.test(address.street ?? '')) problems.push('Street address needs a house or building number');
    if (/\bp\.?o\.? box\b/i.test(address.street ?? '')) problems.push('A PO box is not a dispatchable location');
    if (!/^\d{5}(-\d{4})?$/.test(address.postal_code ?? '')) problems.push('ZIP code looks wrong');
    return { valid: problems.length === 0, suggested: null, errors: problems };
  }

  /**
   * What this stand-in says of a new endpoint. Activated, as Telnyx says of
   * one in service; Telnyx's other two words -- pending, rejected -- can be
   * asked for with E911_SIMULATED_ENDPOINT_STATUS, so that what the portal
   * does with each can be seen without a carrier. Nothing has to set it.
   */
  get endpointStatus() {
    const said = String(process.env.E911_SIMULATED_ENDPOINT_STATUS || '').toLowerCase();
    return said === 'pending' || said === 'rejected' ? said : 'activated';
  }

  async provision({ address, callbackNumber, acceptPending = false }) {
    const check = await this.validateAddress(address);
    if (!check.valid) throw new HttpError(422, check.errors.join('; '));
    // Refused as Telnyx's is: rejected always, pending unless the caller
    // has no registration to lose (see TelnyxEmergency.provision).
    const said = this.endpointStatus;
    if (said !== 'activated' && !(acceptPending && said === 'pending')) {
      throw endpointRefusal(said, { callbackNumber, waitedMs: 0 });
    }
    // Stable ids so re-provisioning the same device twice does not invent a
    // new identity each time.
    const seed = hash(`${address.street}|${address.unit}|${callbackNumber}`);
    return {
      address_id: `sim-addr-${seed}`,
      endpoint_id: `sim-ep-${seed}`,
      sip_from_id: `sim-from-${seed}`,
      sip_geolocation_id: `sim-geo-${seed}`,
      endpoint_status: said,
    };
  }

  /**
   * Removes nothing -- it never held anything -- and says it did, as Telnyx
   * does. What the portal does when the carrier cannot be reached, or will
   * not remove one, can be asked for with E911_SIMULATED_REMOVAL set to
   * `unreachable` or `refused`, in the words the real driver uses. Nothing
   * has to set it.
   */
  async deprovision() {
    const said = String(process.env.E911_SIMULATED_REMOVAL || '').toLowerCase();
    if (said === 'unreachable') {
      throw new HttpError(424, 'Could not reach Telnyx to remove the emergency registration (ECONNREFUSED). Check that this server can reach api.telnyx.com, then try again.');
    }
    if (said === 'refused') {
      const err = new HttpError(422, 'Telnyx: The emergency endpoint could not be deleted');
      err.telnyxStatus = 422;
      throw err;
    }
    return { ok: true };
  }

  async inspect({ addressId, endpointId }) {
    const found = (id) => Boolean(id && String(id).startsWith('sim-'));
    return {
      address: { found: found(addressId), status: found(addressId) ? 'activated' : '', formatted: '', sip_geolocation_id: '' },
      endpoint: { found: found(endpointId), status: found(endpointId) ? this.endpointStatus : '', callback_number: '', caller_name: '', sip_from_id: '' },
    };
  }
}

/** The carrier's word for where an address or an endpoint stands, in lower case, or ''. */
const statusOf = (thing) => String(thing?.status ?? '').toLowerCase();

/**
 * The refusal for a new endpoint that is not activated: rejected by the
 * carrier, or still not activated when the wait ran out. Both carriers say it
 * in the same words, and the details tell the caller which it was -- one not
 * yet activated was not refused, and is not marked as if it had been.
 */
function endpointRefusal(status, { callbackNumber, waitedMs, leftover = '' }) {
  if (status === 'rejected') {
    return new HttpError(
      422,
      `Telnyx rejected the emergency endpoint for this phone, so it was not registered. Check the callback number (${callbackNumber}) ` +
        `and the name sent with it, then register again; if it repeats, ask Telnyx why the endpoint was rejected.${leftover}`,
      { endpoint_rejected: true },
    );
  }
  return new HttpError(
    409,
    `Telnyx took the emergency endpoint for this phone but had not activated it after ${Math.max(1, Math.round(waitedMs / 1000))} ` +
      `second(s) (it said "${status || 'nothing'}"). A 911 call under an endpoint that is not activated would not carry the ` +
      'address, so it was deleted again and nothing was registered. Register again in a few minutes; if it keeps ' +
      `happening, ask Telnyx how long their endpoints take to activate.${leftover}`,
    { endpoint_not_activated: true },
  );
}

/** Telnyx address field names, which are not ours. */
export function toTelnyxAddress(a) {
  const out = {
    business_name: a.company_name || a.caller_name || '',
    first_name: a.first_name || '',
    last_name: a.last_name || '',
    street_address: a.street,
    extended_address: a.unit || '',
    locality: a.city,
    administrative_area: a.state,
    postal_code: a.postal_code,
    country_code: (a.country || 'US').toUpperCase(),
  };

  // An optional field with nothing in it is left out rather than sent empty.
  //
  // Most emergency addresses are a plain street address with no suite, and
  // `extended_address: ""` asks Telnyx to validate a unit that was never
  // given -- which it can answer with a 422 naming a field the customer left
  // blank on purpose. Omitting says the same thing without inviting the
  // question. Both call sites are creates, never updates, so there is no
  // value being cleared by leaving the key out.
  //
  // The required fields are deliberately not filtered: a missing city should
  // come back as Telnyx rejecting an incomplete address, not as this quietly
  // sending a different one.
  for (const key of ['business_name', 'first_name', 'last_name', 'extended_address']) {
    if (!out[key]) delete out[key];
  }
  return out;
}

/*
 * The address as Telnyx's dynamic emergency endpoint wants it, which is not
 * the shape its general address endpoints take.
 *
 * /dynamic_emergency_addresses requires the house number and the street name
 * as separate fields -- house_number, street_name, with the directionals and
 * the suffix optional beside them -- and has no street_address at all. The
 * portal sent street_address, the general form, so every registration was
 * refused with "A required parameter was missing". Found on the first real
 * registration; the simulated provider never checked the shape.
 *
 * So the one street line people type is split: a leading house number (with
 * a fraction like 1/2 as its suffix), a leading or trailing direction, and a
 * trailing street type, normalised to the USPS abbreviation. What is left is
 * the street name. A word is only taken as a direction or a type when
 * something would be left for the name, so "North Ave" stays a street named
 * North and "Park Pl" does not lose the Park.
 */
const DIRECTIONS = {
  N: 'N', S: 'S', E: 'E', W: 'W', NE: 'NE', NW: 'NW', SE: 'SE', SW: 'SW',
  NORTH: 'N', SOUTH: 'S', EAST: 'E', WEST: 'W',
  NORTHEAST: 'NE', NORTHWEST: 'NW', SOUTHEAST: 'SE', SOUTHWEST: 'SW',
};
const SUFFIXES = {
  ALLEY: 'ALY', ALY: 'ALY', AVENUE: 'AVE', AVE: 'AVE', AV: 'AVE', BOULEVARD: 'BLVD', BLVD: 'BLVD',
  CIRCLE: 'CIR', CIR: 'CIR', COURT: 'CT', CT: 'CT', COVE: 'CV', CV: 'CV', CROSSING: 'XING', XING: 'XING',
  DRIVE: 'DR', DR: 'DR', EXPRESSWAY: 'EXPY', EXPY: 'EXPY', FREEWAY: 'FWY', FWY: 'FWY',
  HIGHWAY: 'HWY', HWY: 'HWY', LANE: 'LN', LN: 'LN', LOOP: 'LOOP', PARKWAY: 'PKWY', PKWY: 'PKWY',
  PATH: 'PATH', PIKE: 'PIKE', PLACE: 'PL', PL: 'PL', PLAZA: 'PLZ', PLZ: 'PLZ', POINT: 'PT', PT: 'PT',
  ROAD: 'RD', RD: 'RD', RUN: 'RUN', SQUARE: 'SQ', SQ: 'SQ', STREET: 'ST', ST: 'ST',
  TERRACE: 'TER', TER: 'TER', TRAIL: 'TRL', TRL: 'TRL', TURNPIKE: 'TPKE', TPKE: 'TPKE', WAY: 'WAY',
};
const bare = (w) => String(w).replace(/[.,]$/g, '').toUpperCase();

export function splitStreet(street) {
  const words = String(street ?? '').trim().replace(/,/g, ' ').split(/\s+/).filter(Boolean);
  const out = {};
  if (!words.length || !/^\d[\dA-Za-z-]*$/.test(words[0])) return null;
  out.house_number = words.shift();
  if (words.length && /^\d+\/\d+$/.test(words[0])) out.house_suffix = words.shift();
  // The end first, then the start, so a leading direction is only taken when
  // a name is left after the type has come off: "5 North Ave" is a street
  // named North, not an Ave to the north.
  if (words.length > 1 && DIRECTIONS[bare(words[words.length - 1])]) {
    out.street_post_directional = DIRECTIONS[bare(words.pop())];
  }
  if (words.length > 1 && SUFFIXES[bare(words[words.length - 1])]) {
    out.street_suffix = SUFFIXES[bare(words.pop())];
  }
  if (words.length > 1 && DIRECTIONS[bare(words[0])]) {
    out.street_pre_directional = DIRECTIONS[bare(words.shift())];
  }
  if (!words.length) return null;
  out.street_name = words.join(' ');
  return out;
}

export function toTelnyxEmergencyAddress(a) {
  const street = splitStreet(a.street);
  if (!street) {
    throw new HttpError(
      422,
      'The street address has to start with a house number, the way a responder would find it -- ' +
        'for example "600 Congress Ave". Telnyx cannot register an emergency address without one.',
    );
  }
  const out = {
    ...street,
    extended_address: String(a.unit ?? '').trim(),
    locality: a.city,
    administrative_area: a.state,
    postal_code: a.postal_code,
    country_code: (a.country || 'US').toUpperCase(),
  };
  if (!out.extended_address) delete out.extended_address;
  return out;
}

function fromTelnyxAddress(a) {
  return {
    street: a.street_address,
    unit: a.extended_address ?? '',
    city: a.locality,
    state: a.administrative_area,
    postal_code: a.postal_code,
    country: a.country_code,
  };
}

function hash(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

let driver;
export function emergencyProvider() {
  if (!driver) {
    const kind = (process.env.E911_PROVIDER || 'simulated').toLowerCase();
    driver =
      kind === 'telnyx'
        ? new TelnyxEmergency({ apiKey: process.env.TELNYX_API_KEY })
        : new SimulatedEmergency();
  }
  return driver;
}
