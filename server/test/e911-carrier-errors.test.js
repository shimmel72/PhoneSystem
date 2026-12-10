import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';

/**
 * What the person registering an emergency address sees when the carrier
 * step fails in a way nobody planned for.
 *
 * Reported as "The server could not complete that. Try again in a moment."
 * on the E911 dialog: a failure with no HTTP status -- the network call to
 * Telnyx throwing, or a reply read for an id that was not there -- reached
 * the error handler as an unplanned error, and that sentence is all an
 * unplanned error is allowed to say. The carrier's refusals were always
 * passed through; these were not.
 */

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

async function provider() {
  process.env.E911_PROVIDER = 'telnyx';
  process.env.TELNYX_API_KEY = 'test-key';
  // Activation is polled; the tests must not wait twenty real seconds.
  process.env.E911_ACTIVATION_WAIT_MS = '300';
  process.env.E911_ACTIVATION_POLL_MS = '20';
  const mod = await import(`../src/services/telnyx.js?case=${Math.random().toString(36).slice(2)}`);
  return mod.emergencyProvider();
}

const ADDRESS = {
  street: '1400 Carnegie Ave', unit: '', city: 'Cleveland', state: 'OH', postal_code: '44115', country: 'US',
};

describe('registering with the carrier, when it goes wrong', () => {
  test('Telnyx unreachable is said as that, with a status, and with the reason', async () => {
    globalThis.fetch = async () => {
      const err = new TypeError('fetch failed');
      err.cause = { code: 'ENOTFOUND' };
      throw err;
    };
    const p = await provider();
    await assert.rejects(
      p.provision({ address: ADDRESS, callbackNumber: '+12165550123', callerName: 'Acme' }),
      (err) => {
        assert.equal(err.status, 424);
        assert.match(err.message, /Could not reach Telnyx/);
        assert.match(err.message, /ENOTFOUND/);
        return true;
      },
    );
  });

  test('a reply with no id is refused by name, not read blindly', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ data: {} }), { status: 200 });
    const p = await provider();
    await assert.rejects(
      p.provision({ address: ADDRESS, callbackNumber: '+12165550123', callerName: 'Acme' }),
      (err) => {
        assert.equal(err.status, 424);
        assert.match(err.message, /returned no id/);
        return true;
      },
    );
  });

  test("an address with no endpoint is refused too: a 911 call would carry no location", async () => {
    let n = 0;
    globalThis.fetch = async () => {
      n += 1;
      const data = n === 1 ? { id: 'addr-1', status: 'activated' } : { id: 'ep-1' };
      return new Response(JSON.stringify({ data }), { status: 200 });
    };
    const p = await provider();
    await assert.rejects(
      p.provision({ address: ADDRESS, callbackNumber: '+12165550123', callerName: 'Acme' }),
      (err) => {
        assert.equal(err.status, 424);
        assert.match(err.message, /no endpoint/);
        return true;
      },
    );
  });

  test("the carrier's own refusal still comes through in its own words", async () => {
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ errors: [{ detail: 'Address not found in the MSAG' }] }), { status: 422 });
    const p = await provider();
    await assert.rejects(
      p.provision({ address: ADDRESS, callbackNumber: '+12165550123', callerName: 'Acme' }),
      (err) => {
        assert.equal(err.status, 422);
        assert.equal(err.message, 'Telnyx: Address not found in the MSAG');
        return true;
      },
    );
  });

  test("a refusal that names a field says which one, and a Telnyx outage is not a 5xx of ours", async () => {
    // "A required parameter was missing" alone does not say which; Telnyx
    // usually says in source.pointer. And a 5xx from the portal is a status a
    // web server in front of it commonly replaces with its own page, so the
    // browser got no message at all.
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ errors: [{ detail: 'A required parameter was missing.', source: { pointer: '/house_number' } }] }), { status: 422 });
    let p = await provider();
    await assert.rejects(
      p.provision({ address: ADDRESS, callbackNumber: '+12165550123', callerName: 'Acme' }),
      (err) => {
        assert.equal(err.status, 422);
        assert.equal(err.message, 'Telnyx: A required parameter was missing. (house_number)');
        return true;
      },
    );
    globalThis.fetch = async () => new Response('<html>bad gateway</html>', { status: 502 });
    p = await provider();
    await assert.rejects(
      p.provision({ address: ADDRESS, callbackNumber: '+12165550123', callerName: 'Acme' }),
      (err) => {
        assert.equal(err.status, 424);
        assert.match(err.message, /Telnyx returned 502/);
        return true;
      },
    );
  });
});

describe('the address as the dynamic emergency endpoint wants it', () => {
  // /dynamic_emergency_addresses takes house_number and street_name apart,
  // with the directionals and the type beside them, and has no street_address
  // at all. Sending the general address shape got every registration refused
  // with "A required parameter was missing."
  test('one street line is split into the fields Telnyx requires', async () => {
    const { splitStreet } = await import('../src/services/telnyx.js');
    assert.deepEqual(splitStreet('600 Congress Ave'), { house_number: '600', street_name: 'Congress', street_suffix: 'AVE' });
    assert.deepEqual(splitStreet('1400 Carnegie Avenue'), { house_number: '1400', street_name: 'Carnegie', street_suffix: 'AVE' });
    assert.deepEqual(splitStreet('123 N Main St.'), {
      house_number: '123', street_pre_directional: 'N', street_name: 'Main', street_suffix: 'ST',
    });
    assert.deepEqual(splitStreet('77 Euclid Ave NW'), {
      house_number: '77', street_name: 'Euclid', street_suffix: 'AVE', street_post_directional: 'NW',
    });
    assert.deepEqual(splitStreet('12 1/2 Elm Street'), { house_number: '12', house_suffix: '1/2', street_name: 'Elm', street_suffix: 'ST' });
    // A name that looks like a direction or a type is kept when nothing else
    // would be left for the name.
    assert.deepEqual(splitStreet('5 North Ave'), { house_number: '5', street_name: 'North', street_suffix: 'AVE' });
    assert.deepEqual(splitStreet('9 Park Pl'), { house_number: '9', street_name: 'Park', street_suffix: 'PL' });
    assert.deepEqual(splitStreet('100 Broadway'), { house_number: '100', street_name: 'Broadway' });
    assert.deepEqual(splitStreet('10-12 Hudson Yards'), { house_number: '10-12', street_name: 'Hudson Yards' });
    // No house number is no emergency address.
    assert.equal(splitStreet('PO Box 12'), null);
    assert.equal(splitStreet('Main St'), null);
    assert.equal(splitStreet(''), null);
  });

  test('the request carries the split fields, the unit only when there is one, and never street_address', async () => {
    const { toTelnyxEmergencyAddress } = await import('../src/services/telnyx.js');
    assert.deepEqual(
      toTelnyxEmergencyAddress({ street: '1400 Carnegie Ave', unit: 'Suite 200', city: 'Cleveland', state: 'OH', postal_code: '44115', country: 'us' }),
      {
        house_number: '1400', street_name: 'Carnegie', street_suffix: 'AVE', extended_address: 'Suite 200',
        locality: 'Cleveland', administrative_area: 'OH', postal_code: '44115', country_code: 'US',
      },
    );
    const bare = toTelnyxEmergencyAddress({ street: '600 Congress Ave', unit: '', city: 'Austin', state: 'TX', postal_code: '78701' });
    assert.ok(!('extended_address' in bare));
    assert.ok(!('street_address' in bare));
    assert.throws(
      () => toTelnyxEmergencyAddress({ street: 'Congress Ave', city: 'Austin', state: 'TX', postal_code: '78701' }),
      (err) => err.status === 422 && /house number/.test(err.message),
    );
  });

  test('and that is what a registration sends', async () => {
    const seen = [];
    globalThis.fetch = async (url, init) => {
      seen.push({ url: String(url), body: JSON.parse(init.body) });
      const data = seen.length === 1 ? { id: 'addr-1', status: 'activated' } : { id: 'ep-1', sip_from_id: 'from-1', sip_geolocation_id: 'geo-1', status: 'activated' };
      return new Response(JSON.stringify({ data }), { status: 200 });
    };
    const p = await provider();
    const result = await p.provision({ address: ADDRESS, callbackNumber: '+12165550123', callerName: 'Acme' });
    assert.match(seen[0].url, /\/dynamic_emergency_addresses$/);
    assert.equal(seen[0].body.house_number, '1400');
    assert.equal(seen[0].body.street_name, 'Carnegie');
    assert.equal(seen[0].body.street_suffix, 'AVE');
    assert.ok(!('street_address' in seen[0].body));
    assert.equal(seen[1].body.dynamic_emergency_address_id, 'addr-1');
    assert.equal(result.sip_from_id, 'from-1');
  });
});

describe('waiting for Telnyx to activate the address', () => {
  // A dynamic emergency address is created pending and validated in the
  // background. An endpoint on a pending one is refused: "Dynamic Emergency
  // Address must be activated to use" -- the first real registration.
  const endpoint = { id: 'ep-1', sip_from_id: 'from-1', sip_geolocation_id: 'geo-1', status: 'activated' };
  const reply = (data, status = 200) => new Response(JSON.stringify({ data }), { status });

  test('the endpoint is only created once the address is activated', async () => {
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push(`${init?.method ?? 'GET'} ${String(url).replace(/^.*\/v2/, '')}`);
      if (calls.length === 1) return reply({ id: 'addr-1', status: 'pending' });
      if (calls.length === 2) return reply({ id: 'addr-1', status: 'pending' });
      if (calls.length === 3) return reply({ id: 'addr-1', status: 'activated' });
      return reply(endpoint);
    };
    const p = await provider();
    const result = await p.provision({ address: ADDRESS, callbackNumber: '+12165550123', callerName: 'Acme' });
    assert.deepEqual(calls, [
      'POST /dynamic_emergency_addresses',
      'GET /dynamic_emergency_addresses/addr-1',
      'GET /dynamic_emergency_addresses/addr-1',
      'POST /dynamic_emergency_endpoints',
    ]);
    assert.equal(result.address_id, 'addr-1');
    assert.equal(result.sip_from_id, 'from-1');
  });

  test('the geolocation id is read from the address when the endpoint does not carry it', async () => {
    // It identifies the dispatchable location, which is the address's. The
    // first live registration returned it on the address alone, and the save
    // failed on a NOT NULL for it.
    let n = 0;
    globalThis.fetch = async () => {
      n += 1;
      if (n === 1) return reply({ id: 'addr-1', status: 'pending' });
      if (n === 2) return reply({ id: 'addr-1', status: 'activated', sip_geolocation_id: 'geo-from-address' });
      return reply({ id: 'ep-1', sip_from_id: 'from-1', status: 'activated' });
    };
    const p = await provider();
    const result = await p.provision({ address: ADDRESS, callbackNumber: '+12165550123', callerName: 'Acme' });
    assert.equal(result.sip_geolocation_id, 'geo-from-address');
    // And an empty string, never undefined, when neither has it: the row
    // refuses NULL.
    n = 0;
    globalThis.fetch = async () => {
      n += 1;
      if (n === 1) return reply({ id: 'addr-1', status: 'activated' });
      return reply({ id: 'ep-1', sip_from_id: 'from-1', status: 'activated' });
    };
    const q = await provider();
    assert.equal((await q.provision({ address: ADDRESS, callbackNumber: '+12165550123', callerName: 'Acme' })).sip_geolocation_id, '');
  });

  test("a rejection during validation is Telnyx's answer, said as one", async () => {
    let n = 0;
    globalThis.fetch = async () => reply({ id: 'addr-1', status: ++n === 1 ? 'pending' : 'rejected' });
    const p = await provider();
    await assert.rejects(
      p.provision({ address: ADDRESS, callbackNumber: '+12165550123', callerName: 'Acme' }),
      (err) => err.status === 422 && /rejected this emergency address/.test(err.message),
    );
  });

  test('still pending when the wait runs out hands the address back to finish later', async () => {
    globalThis.fetch = async () => reply({ id: 'addr-1', status: 'pending' });
    const p = await provider();
    await assert.rejects(
      p.provision({ address: ADDRESS, callbackNumber: '+12165550123', callerName: 'Acme' }),
      (err) => {
        assert.equal(err.status, 409);
        assert.match(err.message, /still validating/);
        assert.deepEqual(err.details, { pending: true, address_id: 'addr-1' });
        return true;
      },
    );
  });

  test('the next attempt carries on from that address rather than creating another', async () => {
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push(`${init?.method ?? 'GET'} ${String(url).replace(/^.*\/v2/, '')}`);
      if (calls.length === 1) return reply({ id: 'addr-1', status: 'activated' });
      return reply(endpoint);
    };
    const p = await provider();
    const result = await p.provision({
      address: ADDRESS, callbackNumber: '+12165550123', callerName: 'Acme', existingAddressId: 'addr-1',
    });
    assert.deepEqual(calls, ['GET /dynamic_emergency_addresses/addr-1', 'POST /dynamic_emergency_endpoints']);
    assert.equal(result.address_id, 'addr-1');
  });

  test('an earlier address that has gone, or was rejected, is created afresh', async () => {
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push(`${init?.method ?? 'GET'} ${String(url).replace(/^.*\/v2/, '')}`);
      if (calls.length === 1) return reply({ id: 'addr-old', status: 'rejected' });
      if (calls.length === 2) return reply({ id: 'addr-2', status: 'activated' });
      return reply(endpoint);
    };
    const p = await provider();
    const result = await p.provision({
      address: ADDRESS, callbackNumber: '+12165550123', callerName: 'Acme', existingAddressId: 'addr-old',
    });
    assert.equal(calls[1], 'POST /dynamic_emergency_addresses');
    assert.equal(result.address_id, 'addr-2');
  });
});

describe('waiting for Telnyx to activate the endpoint', () => {
  // An endpoint has a status of its own, and Telnyx says a 911 call placed
  // before it is activated reaches a national call centre without the
  // address. So nothing is handed back as registered until it is activated,
  // and an endpoint that never gets there is not left at the carrier.
  const reply = (data, status = 200) => new Response(JSON.stringify({ data }), { status });
  /** Telnyx, with the endpoint saying each of `said` in turn as it is read back. */
  const carrier = (said, { failDelete = false } = {}) => {
    const calls = [];
    let reads = 0;
    globalThis.fetch = async (url, init) => {
      const call = `${init?.method ?? 'GET'} ${String(url).replace(/^.*\/v2/, '')}`;
      calls.push(call);
      if (call === 'POST /dynamic_emergency_addresses') return reply({ id: 'addr-1', status: 'activated' });
      if (call === 'POST /dynamic_emergency_endpoints') return reply({ id: 'ep-1', sip_from_id: 'from-1', status: said[0] });
      if (call === 'GET /dynamic_emergency_endpoints/ep-1') {
        reads += 1;
        return reply({ id: 'ep-1', sip_from_id: 'from-1', status: said[Math.min(reads, said.length - 1)] });
      }
      if (call === 'DELETE /dynamic_emergency_endpoints/ep-1') {
        return failDelete
          ? new Response(JSON.stringify({ errors: [{ detail: 'Try again later' }] }), { status: 500 })
          : reply({ id: 'ep-1' });
      }
      return reply({}, 404);
    };
    return calls;
  };
  const register = async () =>
    (await provider()).provision({ address: ADDRESS, callbackNumber: '+12165550123', callerName: 'Acme' });

  test('a pending endpoint is read back until it is activated, and only then handed back', async () => {
    const calls = carrier(['pending', 'pending', 'activated']);
    const result = await register();
    assert.equal(result.endpoint_id, 'ep-1');
    assert.deepEqual(calls, [
      'POST /dynamic_emergency_addresses',
      'POST /dynamic_emergency_endpoints',
      'GET /dynamic_emergency_endpoints/ep-1',
      'GET /dynamic_emergency_endpoints/ep-1',
    ]);
  });

  test('one Telnyx rejects is deleted again and said as a refusal', async () => {
    const calls = carrier(['pending', 'rejected']);
    await assert.rejects(register(), (err) => {
      assert.equal(err.status, 422);
      assert.match(err.message, /^Telnyx rejected the emergency endpoint for this phone, so it was not registered\. Check the callback number \(\+12165550123\)/);
      assert.deepEqual(err.details, { endpoint_rejected: true });
      return true;
    });
    assert.equal(calls.at(-1), 'DELETE /dynamic_emergency_endpoints/ep-1');
  });

  test('one still not activated when the wait runs out is deleted again, and nothing is registered', async () => {
    const calls = carrier(['pending']);
    await assert.rejects(register(), (err) => {
      assert.equal(err.status, 409);
      assert.match(err.message, /had not activated it after 1 second\(s\) \(it said "pending"\)\. A 911 call under an endpoint that is not activated would not carry the address, so it was deleted again and nothing was registered\./);
      assert.deepEqual(err.details, { endpoint_not_activated: true }, 'not the pending address, which the next attempt would carry on from');
      return true;
    });
    assert.equal(calls.at(-1), 'DELETE /dynamic_emergency_endpoints/ep-1');
    assert.ok(calls.filter((c) => c.startsWith('GET /dynamic_emergency_endpoints/')).length >= 2, 'not read back');
  });

  test('for a phone with nothing to lose, one still pending is kept and said to be pending; a rejected one is not', async () => {
    let calls = carrier(['pending']);
    const kept = await (await provider()).provision({
      address: ADDRESS, callbackNumber: '+12165550123', callerName: 'Acme', acceptPending: true,
    });
    assert.deepEqual([kept.endpoint_id, kept.endpoint_status], ['ep-1', 'pending']);
    assert.ok(!calls.some((c) => c.startsWith('DELETE ')), 'not deleted');

    calls = carrier(['pending', 'rejected']);
    await assert.rejects(
      (await provider()).provision({ address: ADDRESS, callbackNumber: '+12165550123', callerName: 'Acme', acceptPending: true }),
      (err) => err.status === 422 && err.details.endpoint_rejected,
    );
    assert.equal(calls.at(-1), 'DELETE /dynamic_emergency_endpoints/ep-1');

    calls = carrier(['activated']);
    const done = await register();
    assert.equal(done.endpoint_status, 'activated');
  });

  test('a carrier that says no status is not taken as having activated it', async () => {
    const calls = carrier([undefined]);
    await assert.rejects(register(), (err) => err.status === 409 && /it said "nothing"/.test(err.message));
    assert.equal(calls.at(-1), 'DELETE /dynamic_emergency_endpoints/ep-1');
  });

  test('one that cannot be deleted again is named, so somebody can delete it', async () => {
    carrier(['rejected'], { failDelete: true });
    await assert.rejects(register(), (err) => err.status === 422 && /delete the endpoint ep-1 in the Telnyx portal\./.test(err.message));
  });
});

describe('the simulated carrier, which has no endpoint to wait for', () => {
  const simulated = async (status) => {
    delete process.env.E911_PROVIDER;
    if (status) process.env.E911_SIMULATED_ENDPOINT_STATUS = status;
    else delete process.env.E911_SIMULATED_ENDPOINT_STATUS;
    const mod = await import(`../src/services/telnyx.js?case=${Math.random().toString(36).slice(2)}`);
    return mod.emergencyProvider();
  };
  afterEach(() => delete process.env.E911_SIMULATED_ENDPOINT_STATUS);

  test('says activated, as Telnyx does of an endpoint in service, unless asked for another of its words', async () => {
    let p = await simulated('');
    assert.equal(p.name, 'simulated');
    assert.ok((await p.provision({ address: ADDRESS, callbackNumber: '+12165550123' })).endpoint_id);
    assert.equal((await p.inspect({ addressId: 'sim-addr-1', endpointId: 'sim-ep-1' })).endpoint.status, 'activated');

    p = await simulated('rejected');
    await assert.rejects(p.provision({ address: ADDRESS, callbackNumber: '+12165550123' }), (err) => err.status === 422 && err.details.endpoint_rejected);
    assert.equal((await p.inspect({ addressId: 'sim-addr-1', endpointId: 'sim-ep-1' })).endpoint.status, 'rejected');

    p = await simulated('pending');
    await assert.rejects(p.provision({ address: ADDRESS, callbackNumber: '+12165550123' }), (err) => err.status === 409 && err.details.endpoint_not_activated);
    // Kept, as Telnyx's is, for a phone with no registration to lose.
    assert.ok((await p.provision({ address: ADDRESS, callbackNumber: '+12165550123', acceptPending: true })).endpoint_id);
    assert.equal((await p.inspect({ addressId: 'sim-addr-1', endpointId: 'sim-ep-1' })).endpoint.status, 'pending');

    // Anything else is not a word Telnyx uses, and changes nothing.
    p = await simulated('bogus');
    assert.ok((await p.provision({ address: ADDRESS, callbackNumber: '+12165550123' })).endpoint_id);
  });
});

describe('reading the registration back from the carrier', () => {
  // "The portal says registered and the carrier's portal shows nothing."
  // Dynamic emergency addresses are not shown where Telnyx lists E911 on
  // numbers, so the portal reads them back through the API by the ids it
  // stored.
  const reply = (data, status = 200) => new Response(JSON.stringify(data), { status });

  test('both found: status, address and callback number as the carrier holds them', async () => {
    globalThis.fetch = async (url) =>
      String(url).includes('/dynamic_emergency_addresses/')
        ? reply({ data: { id: 'addr-1', status: 'activated', house_number: '437', street_name: 'Township Road 286', locality: 'Richmond', administrative_area: 'OH', postal_code: '43944', sip_geolocation_id: 'geo-1' } })
        : reply({ data: { id: 'ep-1', status: 'active', callback_number: '+17405550100', caller_name: 'Acme', sip_from_id: 'from-1' } });
    const p = await provider();
    const held = await p.inspect({ addressId: 'addr-1', endpointId: 'ep-1' });
    assert.equal(held.address.found, true);
    assert.equal(held.address.status, 'activated');
    assert.equal(held.address.formatted, '437 Township Road 286, Richmond, OH, 43944');
    assert.equal(held.endpoint.found, true);
    assert.equal(held.endpoint.callback_number, '+17405550100');
    assert.equal(held.endpoint.sip_from_id, 'from-1');
  });

  test('a 404 from the carrier is "not found", and any other refusal is still an error', async () => {
    globalThis.fetch = async (url) =>
      String(url).includes('/dynamic_emergency_endpoints/')
        ? reply({ errors: [{ title: 'Resource not found', detail: 'The requested resource could not be found.' }] }, 404)
        : reply({ data: { id: 'addr-1', status: 'activated' } });
    const p = await provider();
    const held = await p.inspect({ addressId: 'addr-1', endpointId: 'ep-gone' });
    assert.equal(held.address.found, true);
    assert.equal(held.endpoint.found, false);

    globalThis.fetch = async () => reply({ errors: [{ detail: 'Unauthorized' }] }, 401);
    const q = await provider();
    await assert.rejects(q.inspect({ addressId: 'addr-1', endpointId: 'ep-1' }), /Telnyx: Unauthorized/);
  });
});
