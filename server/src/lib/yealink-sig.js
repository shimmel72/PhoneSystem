import { createHmac, createHash, randomUUID } from 'node:crypto';

/**
 * Signing a request to Yealink's management API.
 *
 * Yealink's cloud runs on Alibaba Cloud's API Gateway, and its "open API"
 * carries that scheme's `X-Ca-*` headers: an access key id in the clear, a
 * timestamp, a nonce, and an HMAC-SHA256 signature over a canonical form of
 * the request. The secret signs the request and never travels on it -- which
 * is the whole reason getting the canonical form exactly right matters, and
 * why it lives here in one testable piece rather than inline in the driver.
 *
 * A signer that is subtly wrong does not leak anything. It produces a request
 * Yealink refuses with a message about the signature, and no amount of
 * re-checking the key in the console explains it -- the same failure mode as
 * the SES signer, and handled the same way: isolate it, and give the operator
 * a Test connection button that makes a real call and shows what came back.
 *
 * The canonical string is the API Gateway v1 form:
 *
 *   METHOD\n
 *   Accept\n
 *   Content-MD5\n
 *   Content-Type\n
 *   Date\n
 *   {each signed x-ca / lowercased header}:{value}\n   (sorted by name)
 *   {path}?{sorted query and form params}
 *
 * Empty header lines are still present as blank lines -- dropping them is the
 * commonest way an implementation of this scheme ends up signing a string the
 * gateway did not.
 */

/** RFC-1123-ish timestamp the gateway expects in the Date header. */
export const httpDate = (d = new Date()) => d.toUTCString();

/** Milliseconds since the epoch, as the X-Ca-Timestamp header wants. */
export const caTimestamp = (d = new Date()) => String(d.getTime());

const md5Base64 = (body) =>
  body ? createHash('md5').update(body, 'utf8').digest('base64') : '';

/**
 * The string the gateway signs, and the list of headers that went into it.
 *
 * Returned together because the request has to carry X-Ca-Signature-Headers
 * naming exactly the headers that were signed, in the order they were signed,
 * or the gateway rebuilds a different string and rejects a correct signature.
 */
export function canonicalString({ method, path, headers = {}, query = {}, form = null }) {
  const h = {};
  for (const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = v;

  // Only x-ca-* headers (other than the signature itself) are signed, plus the
  // four fixed ones below. Sorted by name, which is what the gateway does.
  const signed = Object.keys(h)
    .filter((k) => k.startsWith('x-ca-') && k !== 'x-ca-signature' && k !== 'x-ca-signature-headers')
    .sort();
  const signedLines = signed.map((k) => `${k}:${h[k] ?? ''}`);

  // Query and form parameters share one sorted list in this scheme. A form
  // body is signed by its fields, not by its bytes, so JSON bodies are carried
  // by Content-MD5 instead and contribute nothing here.
  const params = { ...query, ...(form ?? {}) };
  const paramString = Object.keys(params)
    .sort()
    .map((k) => (params[k] === '' || params[k] === undefined ? k : `${k}=${params[k]}`))
    .join('&');
  const resource = paramString ? `${path}?${paramString}` : path;

  const lines = [
    method.toUpperCase(),
    h['accept'] ?? '',
    h['content-md5'] ?? '',
    h['content-type'] ?? '',
    h['date'] ?? '',
    ...signedLines,
    resource,
  ];
  return { stringToSign: lines.join('\n'), signedHeaders: signed };
}

/** Base64 HMAC-SHA256, the gateway's signature. */
export function sign(secret, stringToSign) {
  return createHmac('sha256', secret).update(stringToSign, 'utf8').digest('base64');
}

/**
 * Everything to put on an outgoing request: the headers, signature included.
 *
 * `body` is the exact JSON string that will be sent, so its MD5 matches what
 * the gateway computes. Nonce is any unique value; the current time in
 * microseconds is plenty and needs no extra dependency.
 */
export function signedHeaders({ method, path, keyId, secret, query = {}, form = null, body = '', now = new Date() }) {
  const contentType = body ? 'application/json; charset=utf-8' : '';
  const headers = {
    'x-ca-key': keyId,
    'x-ca-timestamp': caTimestamp(now),
    // Any unique value; the gateway only checks it is not reused. A UUID from
    // the crypto source keeps this file off the "issues a credential with
    // Math.random" list even though a nonce is not a credential.
    'x-ca-nonce': randomUUID(),
    accept: 'application/json',
    date: httpDate(now),
    ...(contentType ? { 'content-type': contentType } : {}),
    ...(body ? { 'content-md5': md5Base64(body) } : {}),
  };

  const { stringToSign, signedHeaders: signed } = canonicalString({ method, path, headers, query, form });
  headers['x-ca-signature'] = sign(secret, stringToSign);
  headers['x-ca-signature-headers'] = signed.join(',');
  return headers;
}
