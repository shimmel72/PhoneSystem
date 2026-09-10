import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { serverTimeouts, applyServerTimeouts, DEFAULT_KEEPALIVE_MS } from '../src/lib/server-timeouts.js';

/**
 * The setting that decides whether a proxy in front of this app invents 502s.
 *
 * Node closes an idle keep-alive connection after five seconds by default.
 * Every proxy likely to sit in front of this holds one for sixty. In that
 * gap the proxy reuses a socket this app is closing, sees the reset, has no
 * response to relay, and answers 502 -- with nothing logged on this side,
 * because closing an idle socket on schedule is not an error.
 *
 * What can be pinned here is the *policy*, not the race: that idle connections
 * are held longer than any proxy default, that headersTimeout stays above
 * keepAliveTimeout, and that neither can be configured back into the danger
 * zone. The race itself needs a proxy and a stopwatch, and a test that tried
 * to stage it would be a test that passes when the machine is quiet.
 */
describe('how long an idle connection is held', () => {
  test('longer than the proxy defaults it will sit behind', () => {
    const { keepAliveTimeout } = serverTimeouts({});
    // 60s is nginx's upstream keepalive default, Cloudflare's, and an ALB's;
    // 75s is nginx's client-side default. Above all of them, not equal to any
    // -- equal is the same race with a narrower window.
    assert.ok(keepAliveTimeout > 75_000, `${keepAliveTimeout}ms does not clear a 75s proxy`);
  });

  test('headers are always given longer than the idle window', () => {
    // headersTimeout runs from when the connection is accepted, so a value
    // below keepAliveTimeout kills a socket that waited out the idle window
    // for slow headers it was never given the chance to send.
    for (const env of [{}, { KEEPALIVE_TIMEOUT_MS: '120000' }, { KEEPALIVE_TIMEOUT_MS: '999' }]) {
      const { keepAliveTimeout, headersTimeout } = serverTimeouts(env);
      assert.ok(
        headersTimeout > keepAliveTimeout,
        `headers ${headersTimeout} must exceed keep-alive ${keepAliveTimeout}`,
      );
    }
  });

  test('an operator can raise it but not lower it into the race', () => {
    // Raising is a real need: something more patient than nginx sits in front
    // of some deployments. Lowering is only ever how this bug comes back, and
    // it would come back somewhere nobody would think to look again.
    assert.equal(serverTimeouts({ KEEPALIVE_TIMEOUT_MS: '120000' }).keepAliveTimeout, 120_000);
    assert.equal(serverTimeouts({ KEEPALIVE_TIMEOUT_MS: '1000' }).keepAliveTimeout, DEFAULT_KEEPALIVE_MS);
    assert.equal(serverTimeouts({ KEEPALIVE_TIMEOUT_MS: '0' }).keepAliveTimeout, DEFAULT_KEEPALIVE_MS);
    assert.equal(serverTimeouts({ KEEPALIVE_TIMEOUT_MS: 'soon' }).keepAliveTimeout, DEFAULT_KEEPALIVE_MS);
  });

  test('a value that was raised is said out loud, not silently overridden', () => {
    // A configuration file saying 1000 and a server doing 80000 is a
    // disagreement somebody has to be able to find out about.
    const said = [];
    applyServerTimeouts(new http.Server(), { KEEPALIVE_TIMEOUT_MS: '1000' }, (m) => said.push(m));
    assert.ok(said.some((m) => /1000.*raised|raised.*1000/.test(m)), said.join(' | '));
    assert.ok(said.some((m) => /502/.test(m)), 'the reason it matters should be in the message');
  });

  test('the values actually land on the server, not just in the helper', () => {
    // The bug this prevents is invisible from inside the app, so "we compute
    // the right number" is not the claim worth making -- "the socket is held
    // that long" is.
    const server = new http.Server();
    assert.equal(server.keepAliveTimeout, 5_000, 'Node still defaults to the value that causes this');
    applyServerTimeouts(server, {}, () => {});
    assert.equal(server.keepAliveTimeout, DEFAULT_KEEPALIVE_MS);
    assert.equal(server.headersTimeout, DEFAULT_KEEPALIVE_MS + 1_000);
  });
});
