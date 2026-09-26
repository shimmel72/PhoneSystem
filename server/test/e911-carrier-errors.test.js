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
        assert.equal(err.status, 502);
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
        assert.equal(err.status, 502);
        assert.match(err.message, /returned no id/);
        return true;
      },
    );
  });

  test("an address with no endpoint is refused too: a 911 call would carry no location", async () => {
    let n = 0;
    globalThis.fetch = async () => {
      n += 1;
      const data = n === 1 ? { id: 'addr-1' } : { id: 'ep-1' };
      return new Response(JSON.stringify({ data }), { status: 200 });
    };
    const p = await provider();
    await assert.rejects(
      p.provision({ address: ADDRESS, callbackNumber: '+12165550123', callerName: 'Acme' }),
      (err) => {
        assert.equal(err.status, 502);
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
        assert.equal(err.message, 'Address not found in the MSAG');
        return true;
      },
    );
  });
});
