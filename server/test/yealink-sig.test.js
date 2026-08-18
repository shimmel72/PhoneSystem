import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalString, sign, signedHeaders } from '../src/lib/yealink-sig.js';

/**
 * Signing a request to Yealink's API.
 *
 * The failure this replaces is silent in the worst way: a signer that is
 * subtly wrong does not leak anything and does not crash -- it produces a
 * request the gateway refuses with a message about the signature, and no
 * amount of re-checking the key explains it. So what is checked here is the
 * shape of the string that gets signed and the invariants that keep the
 * gateway able to rebuild it, because those are what a mistake breaks.
 *
 * There is no published worked example to match a hex against, the way AWS
 * gives one for SigV4 -- so the operator's real safety net is the Test
 * connection button, which makes a live call. These cover the parts that can
 * be pinned without an account.
 */

describe('the Yealink canonical string', () => {
  test('carries the five fixed lines even when they are empty', () => {
    // The commonest way an implementation of this scheme drifts from the
    // gateway is dropping blank header lines, which shifts everything below
    // them and signs a string the gateway never builds.
    const { stringToSign } = canonicalString({
      method: 'GET',
      path: '/api/open/v2/server/list',
      headers: { 'x-ca-key': 'K', 'x-ca-timestamp': '123', 'x-ca-nonce': 'n' },
    });
    const lines = stringToSign.split('\n');
    assert.equal(lines[0], 'GET');
    // Accept is set by the signer, but canonicalString is given only what it
    // is handed -- here, no Accept/Content-MD5/Content-Type/Date, so four
    // blank lines stand in for them.
    assert.equal(lines[1], ''); // Accept
    assert.equal(lines[2], ''); // Content-MD5
    assert.equal(lines[3], ''); // Content-Type
    assert.equal(lines[4], ''); // Date
    // Then the signed x-ca headers, sorted.
    assert.deepEqual(lines.slice(5, 8), ['x-ca-key:K', 'x-ca-nonce:n', 'x-ca-timestamp:123']);
    assert.equal(lines.at(-1), '/api/open/v2/server/list');
  });

  test('signs only x-ca headers, and names them sorted', () => {
    const { signedHeaders: signed } = canonicalString({
      method: 'GET',
      path: '/x',
      headers: {
        'x-ca-timestamp': '2',
        'x-ca-key': '1',
        // Not signed: it is not an x-ca header.
        'user-agent': 'phonesystem',
        // Not signed: the signature cannot sign itself.
        'x-ca-signature': 'nope',
      },
    });
    assert.deepEqual(signed, ['x-ca-key', 'x-ca-timestamp']);
  });

  test('folds query and form params into one sorted list', () => {
    const { stringToSign } = canonicalString({
      method: 'POST',
      path: '/api/device/add',
      headers: {},
      query: { b: '2' },
      form: { a: '1', c: '' },
    });
    // A valueless param appears as its bare name, and the whole set is sorted
    // regardless of which came from the query and which from the form.
    assert.equal(stringToSign.split('\n').at(-1), '/api/device/add?a=1&b=2&c');
  });

  test('the signature is a deterministic base64 HMAC-SHA256', () => {
    // Not matched against a vendor vector -- there is none -- but pinned so a
    // change to the signing turns a test red rather than silently altering
    // every request.
    const s = sign('secret', 'the-string-to-sign');
    assert.equal(s, '+eOUIr2imd2TnNrR65Y53EN/b33RHTbyu6H9nOjt+1M=');
    // Same input, same output.
    assert.equal(sign('secret', 'the-string-to-sign'), s);
    // Different secret, different signature.
    assert.notEqual(sign('other', 'the-string-to-sign'), s);
  });
});

describe('the headers put on a request', () => {
  test('a JSON body is carried by Content-MD5, and the secret is not on the wire', () => {
    const body = JSON.stringify({ mac: '001565aabbcc', server_id: '7' });
    const headers = signedHeaders({
      method: 'POST',
      path: '/api/open/v2/device/add',
      keyId: 'AK',
      secret: 'super-secret-key',
      body,
    });
    assert.equal(headers['x-ca-key'], 'AK');
    assert.ok(headers['content-md5'], 'a JSON body must be covered by Content-MD5');
    assert.match(headers['x-ca-signature'], /^[A-Za-z0-9+/]+=*$/);
    assert.match(headers['x-ca-signature-headers'], /x-ca-key/);

    // The whole point: nothing on the request can be replayed as the key.
    const whole = JSON.stringify(headers);
    assert.ok(!whole.includes('super-secret-key'), 'the secret was on the request');
  });

  test('the signed-headers list matches what was actually signed', () => {
    // The gateway rebuilds the string from exactly the headers this names, in
    // this order -- a mismatch fails a correct signature.
    const headers = signedHeaders({ method: 'GET', path: '/x', keyId: 'AK', secret: 's' });
    const named = headers['x-ca-signature-headers'].split(',');
    for (const name of named) {
      assert.ok(name in headers, `${name} is named as signed but not present`);
      assert.ok(name.startsWith('x-ca-'));
    }
  });
});
