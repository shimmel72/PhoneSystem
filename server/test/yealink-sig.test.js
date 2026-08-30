import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalString, paramString, sign, signedHeaders } from '../src/lib/yealink-sig.js';

/**
 * Signing a request to Yealink's RPS API.
 *
 * These were rewritten along with the signer. The previous set asserted the
 * Alibaba Cloud API Gateway v1 scheme in careful detail -- blank Accept and
 * Date lines, a sorted lowercased header block, an X-Ca-Signature-Headers list
 * matching what was signed -- and every one of them passed against a signer
 * that Yealink rejects. They were a faithful test of the wrong specification,
 * which is the failure mode worth naming: the tests agreed with the code
 * because both came from the same inference.
 *
 * What is pinned now comes from Yealink's own reference client
 * (github.com/yealink/RpsJsonOpenApiDemo -- BodyParamHeaderBuilder and
 * QueryFormParamHeaderBuilder), so the string below is theirs, not a
 * restatement of ours. A future refactor that reintroduces any part of the
 * gateway scheme fails here.
 */

const KEY = '2df23f2d9c255e7138dc603b3847b58a';
const SECRET = 'd4a4be460a8d43609d8e8a5e7d0d4ad1';
const NONCE = '11111111-2222-3333-4444-555555555555';
const TS = '1700000000000';

describe('the Yealink canonical string', () => {
  test('a POST with a body is exactly their BodyParamHeaderBuilder shape', () => {
    const s = canonicalString({
      method: 'POST',
      path: '/api/open/v1/server/list',
      keyId: KEY,
      nonce: NONCE,
      timestamp: TS,
      contentMd5: 'abc123==',
    });
    // Written out in full rather than assembled from parts, so this fails on
    // any drift rather than moving with the implementation.
    assert.equal(
      s,
      [
        'POST',
        'Content-MD5:abc123==',
        `X-Ca-Key:${KEY}`,
        `X-Ca-Nonce:${NONCE}`,
        `X-Ca-Timestamp:${TS}`,
        'api/open/v1/server/list',
      ].join('\n'),
    );
  });

  test('the path is signed without its leading slash', () => {
    // `apiUrl.substring(1)` in their client. Signing the slash produces a
    // perfectly valid signature over a string Yealink never builds.
    const s = canonicalString({
      method: 'POST', path: '/api/open/v1/server/add', keyId: KEY, nonce: NONCE, timestamp: TS,
      contentMd5: 'x',
    });
    assert.ok(s.endsWith('\napi/open/v1/server/add'), s);
    assert.ok(!s.includes('\n/api/'), 'the leading slash was signed');
  });

  test('a GET puts its parameters on a new line after the path, not behind a ?', () => {
    const s = canonicalString({
      method: 'GET',
      path: '/api/open/v1/device/checkMac',
      keyId: KEY,
      nonce: NONCE,
      timestamp: TS,
      query: { mac: '805e0c123456' },
    });
    assert.equal(
      s,
      [
        'GET',
        `X-Ca-Key:${KEY}`,
        `X-Ca-Nonce:${NONCE}`,
        `X-Ca-Timestamp:${TS}`,
        'api/open/v1/device/checkMac',
        'mac=805e0c123456',
      ].join('\n'),
    );
    assert.ok(!s.includes('?'), 'the gateway form put the query behind a ?');
  });

  test('no Accept, Content-Type or Date line anywhere', () => {
    // The gateway scheme opens with four fixed lines for these, blank when
    // unset. Yealink's has none of them, and carrying them shifts every line
    // below.
    for (const method of ['GET', 'POST']) {
      const s = canonicalString({
        method, path: '/api/open/v1/server/list', keyId: KEY, nonce: NONCE, timestamp: TS,
        contentMd5: method === 'POST' ? 'md5' : '', query: method === 'GET' ? { a: '1' } : null,
      });
      for (const absent of ['Accept', 'Content-Type', 'Date']) {
        assert.ok(!s.includes(absent), `${absent} is in the ${method} string to sign`);
      }
      // And no blank lines, which is what those four would leave behind.
      assert.ok(!s.includes('\n\n'), `${method} string has an empty line`);
    }
  });

  test('header names keep their original case in the signed string', () => {
    const s = canonicalString({
      method: 'POST', path: '/a/b', keyId: KEY, nonce: NONCE, timestamp: TS, contentMd5: 'm',
    });
    assert.ok(s.includes(`X-Ca-Key:${KEY}`));
    assert.ok(!s.toLowerCase().includes('\nx-ca-key:' + KEY.toLowerCase()) || s.includes('X-Ca-Key:'),
      'names were lowercased');
    assert.ok(!s.includes('x-ca-key:'), 'names were lowercased');
  });

  test('parameters are sorted, and a blank one contributes its bare name', () => {
    assert.equal(paramString({ b: '2', a: '1', c: '3' }), 'a=1&b=2&c=3');
    // `if (!StringUtil.isBlank(value))` in their builder -- null, empty and
    // whitespace-only all take the bare-name branch.
    assert.equal(paramString({ key: '', limit: '10' }), 'key&limit=10');
    assert.equal(paramString({ key: '   ', limit: '10' }), 'key&limit=10');
    assert.equal(paramString({ key: null, limit: '10' }), 'key&limit=10');
  });

  test('the signature is a deterministic base64 HMAC-SHA256 of that string', () => {
    const s = 'POST\nX-Ca-Key:k\nX-Ca-Nonce:n\nX-Ca-Timestamp:1\napi/x';
    const a = sign('secret', s);
    assert.equal(a, sign('secret', s));
    assert.notEqual(a, sign('other', s));
    assert.match(a, /^[A-Za-z0-9+/]+=*$/);
    // Pinned, so a change of algorithm or encoding is caught rather than just
    // a change of input.
    // Computed independently (python hmac/hashlib), not read back from
    // this implementation -- a pin taken from the code it guards proves only
    // that the code has not changed.
    assert.equal(a, 'rjkIAhRH9U+DTvQ0cR0h4f4Gzdat/4p5svlTcN4dL6c=');
  });
});

describe('the headers actually put on the request', () => {
  const headers = signedHeaders({
    method: 'POST',
    path: '/api/open/v1/server/list',
    keyId: KEY,
    secret: SECRET,
    body: '{"key":""}',
    nonce: NONCE,
    now: new Date(Number(TS)),
  });

  test('exactly the five Yealink sends, and no others', () => {
    assert.deepEqual(
      Object.keys(headers).sort(),
      ['Content-MD5', 'Content-Type', 'X-Ca-Key', 'X-Ca-Nonce', 'X-Ca-Signature', 'X-Ca-Timestamp'],
    );
  });

  test('X-Ca-Signature-Headers is not sent at all', () => {
    // This is the header Yealink answers "invalid request header" to. It
    // belongs to the gateway scheme and has no place in theirs, and sending it
    // was half of why zero-touch provisioning did not work.
    const names = Object.keys(headers).map((k) => k.toLowerCase());
    assert.ok(!names.includes('x-ca-signature-headers'));
    assert.ok(!names.includes('accept'));
    assert.ok(!names.includes('date'));
  });

  test('a JSON body is carried by Content-MD5, and the secret is not on the wire', () => {
    assert.equal(headers['Content-MD5'], '1QnDG9h1NvJXeGe6XMKPLw==');
    for (const v of Object.values(headers)) {
      assert.ok(!String(v).includes(SECRET), 'the secret went out on a header');
    }
  });

  test('the signature matches the string their client would have built', () => {
    const expected = sign(
      SECRET,
      [
        'POST',
        'Content-MD5:1QnDG9h1NvJXeGe6XMKPLw==',
        `X-Ca-Key:${KEY}`,
        `X-Ca-Nonce:${NONCE}`,
        `X-Ca-Timestamp:${TS}`,
        'api/open/v1/server/list',
      ].join('\n'),
    );
    assert.equal(headers['X-Ca-Signature'], expected);
  });

  test('a request with a body does not also sign query parameters', () => {
    // Their two builders are separate: one signs a body, the other signs
    // parameters. A request that did both would sign a string with an extra
    // line on the end.
    const withQuery = signedHeaders({
      method: 'POST', path: '/api/open/v1/server/list', keyId: KEY, secret: SECRET,
      body: '{"key":""}', query: { ignored: 'yes' }, nonce: NONCE, now: new Date(Number(TS)),
    });
    assert.equal(withQuery['X-Ca-Signature'], headers['X-Ca-Signature']);
  });

  test('a GET sends no Content-MD5 and no Content-Type', () => {
    const get = signedHeaders({
      method: 'GET', path: '/api/open/v1/device/checkMac', keyId: KEY, secret: SECRET,
      query: { mac: '805e0c123456' }, nonce: NONCE, now: new Date(Number(TS)),
    });
    assert.deepEqual(
      Object.keys(get).sort(),
      ['X-Ca-Key', 'X-Ca-Nonce', 'X-Ca-Signature', 'X-Ca-Timestamp'],
    );
  });

  test('every request gets its own nonce', () => {
    // Yealink refuses a nonce reused inside five minutes as a replay, so a
    // fixed or slow-moving one turns into intermittent failures under load.
    const a = signedHeaders({ method: 'GET', path: '/a', keyId: KEY, secret: SECRET });
    const b = signedHeaders({ method: 'GET', path: '/a', keyId: KEY, secret: SECRET });
    assert.notEqual(a['X-Ca-Nonce'], b['X-Ca-Nonce']);
    assert.match(a['X-Ca-Nonce'], /^[0-9a-f-]{36}$/);
  });
});
