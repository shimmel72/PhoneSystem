import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { throttle, resetThrottles } from '../src/middleware/throttle.js';

/**
 * Slowing down guesses at one account, however many places they come from.
 *
 * /api/auth is throttled per address, which stops one host hammering the door
 * and does nothing about the attack that actually happens: a list of stolen
 * passwords tried against one known account from a thousand hosts. Each host
 * makes a single request and passes the per-address limit every time.
 *
 * Tested here rather than over HTTP because the property is about *different*
 * addresses, and the integration suite reaches the server from exactly one --
 * so an end-to-end version could only ever prove the limiter it is not about.
 */
describe('the per-account login limiter', () => {
  const limiter = throttle({
    name: 'test-login-account',
    limit: 10,
    windowMs: 60_000,
    keyBy: (req) => String(req.body?.email ?? '').trim().toLowerCase() || req.ip,
  });

  /** One request through the middleware, answering whether it was allowed. */
  const attempt = ({ email, ip }) =>
    new Promise((resolve) => {
      const res = { setHeader() {} };
      limiter({ body: { email }, ip }, res, (err) => resolve(err ? err.status : 200));
    });

  beforeEach(() => resetThrottles());

  test('one account is limited even when every guess comes from a new address', async () => {
    const seen = [];
    for (let i = 0; i < 12; i++) {
      seen.push(await attempt({ email: 'victim@acme.example', ip: `203.0.113.${i}` }));
    }
    assert.deepEqual(seen.slice(0, 10), Array(10).fill(200), 'the first ten should pass');
    assert.deepEqual(seen.slice(10), [429, 429], 'and the rest should not');
  });

  test('changing the capitalisation does not buy another window', async () => {
    for (let i = 0; i < 10; i++) await attempt({ email: 'victim@acme.example', ip: '203.0.113.1' });
    assert.equal(await attempt({ email: 'VICTIM@ACME.EXAMPLE', ip: '203.0.113.2' }), 429);
    assert.equal(await attempt({ email: '  Victim@Acme.Example  ', ip: '203.0.113.3' }), 429);
  });

  test('one account being attacked does not lock anybody else out', async () => {
    // The obvious way to get this wrong is a global counter, which turns a
    // stuffing run against one customer into an outage for every customer.
    for (let i = 0; i < 12; i++) await attempt({ email: 'victim@acme.example', ip: '203.0.113.9' });
    assert.equal(await attempt({ email: 'somebody@else.example', ip: '203.0.113.9' }), 200);
  });

  test('a request with no email falls back to the address', async () => {
    // Otherwise every malformed request in the world shares one bucket, and
    // one script sending rubbish locks the door for everybody.
    for (let i = 0; i < 12; i++) await attempt({ email: '', ip: '198.51.100.1' });
    assert.equal(await attempt({ email: '', ip: '198.51.100.2' }), 200);
  });
});
