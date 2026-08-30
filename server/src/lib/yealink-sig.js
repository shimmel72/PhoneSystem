import { createHmac, createHash, randomUUID } from 'node:crypto';

/**
 * Signing a request to Yealink's RPS management API.
 *
 * -------------------------------------------------------------------------
 * This was written twice. The first version signed the *Alibaba Cloud API
 * Gateway v1* scheme, on the reasonable-looking grounds that Yealink's cloud
 * runs on that gateway and its headers are the gateway's `X-Ca-*` ones. That
 * inference was wrong in every detail that matters, and produced a request
 * Yealink answered with "invalid request header" and a complaint about the
 * key -- two errors that between them describe a request whose headers it did
 * not expect carrying a signature over a string it never built.
 *
 * What is implemented now is what Yealink's own reference client does, read
 * from their published demo (github.com/yealink/RpsJsonOpenApiDemo, classes
 * BodyParamHeaderBuilder and QueryFormParamHeaderBuilder). Their scheme
 * resembles the gateway's and is not it:
 *
 *   - Only five headers exist: X-Ca-Key, X-Ca-Timestamp, X-Ca-Nonce,
 *     X-Ca-Signature, and Content-MD5 when there is a body. There is *no*
 *     X-Ca-Signature-Headers. Sending one is itself the invalid header.
 *   - Accept, Content-Type and Date are neither sent as signed values nor
 *     present in the string to sign. The gateway scheme opens with four fixed
 *     lines for them, blank if unset; Yealink's has none of them.
 *   - Header names appear in the signed string in their original case --
 *     `X-Ca-Key:`, not `x-ca-key:`.
 *   - The path is signed with its leading slash *removed*
 *     (`apiUrl.substring(1)` in their code).
 *   - Query parameters follow the path after a newline, not after a `?`.
 *
 * So the string to sign is, for a POST carrying JSON:
 *
 *   POST\n
 *   Content-MD5:{base64 md5 of the exact body bytes}\n   (omitted with no body)
 *   X-Ca-Key:{key}\n
 *   X-Ca-Nonce:{uuid}\n
 *   X-Ca-Timestamp:{ms since epoch}\n
 *   api/open/v1/server/list
 *
 * and for a GET carrying query parameters:
 *
 *   GET\n
 *   X-Ca-Key:{key}\n
 *   X-Ca-Nonce:{uuid}\n
 *   X-Ca-Timestamp:{ms since epoch}\n
 *   api/open/v1/device/checkMac\n
 *   mac=805e0c123456
 *
 * A body request signs no query, and a query request has no Content-MD5 --
 * that is not a simplification here, it is the shape of their two builders.
 *
 * The secret signs the request and never travels on it, which is exactly why
 * the canonical form has to be right to the character and why it lives here
 * in one testable piece: a signer that is subtly wrong leaks nothing and fails
 * in a way no amount of re-checking the key in the console explains.
 * -------------------------------------------------------------------------
 */

/** Milliseconds since the epoch, as X-Ca-Timestamp wants it. */
export const caTimestamp = (d = new Date()) => String(d.getTime());

/** Base64 of the MD5 digest of the body, as Content-MD5 wants it. */
export const bodyMd5 = (body) =>
  body ? createHash('md5').update(body, 'utf8').digest('base64') : '';

/**
 * Yealink's sorted parameter string.
 *
 * Sorted by key -- their builder puts them through a TreeMap -- and a
 * parameter whose value is blank contributes its bare name with no `=`. Values
 * are signed raw, exactly as the reference client does: it hands the map
 * straight to the signer and separately to the HTTP client, so what is signed
 * is the unencoded value even where the wire carries a percent-encoded one.
 */
export function paramString(params = {}) {
  return Object.keys(params)
    .sort()
    .map((k) => {
      const v = params[k];
      const blank = v === undefined || v === null || String(v).trim() === '';
      return blank ? k : `${k}=${v}`;
    })
    .join('&');
}

/**
 * The exact string Yealink hashes.
 *
 * `contentMd5` and `query` are the two mutually exclusive shapes above. Passing
 * both is a caller error rather than something to reconcile here -- their API
 * has no request that is both.
 */
export function canonicalString({
  method,
  path,
  keyId,
  nonce,
  timestamp,
  contentMd5 = '',
  query = null,
}) {
  const lines = [method.toUpperCase()];
  if (contentMd5) lines.push(`Content-MD5:${contentMd5}`);
  lines.push(`X-Ca-Key:${keyId}`);
  lines.push(`X-Ca-Nonce:${nonce}`);
  lines.push(`X-Ca-Timestamp:${timestamp}`);
  // Leading slash removed. Signing "/api/open/..." produces a valid-looking
  // signature over a string the far end never builds.
  lines.push(String(path).replace(/^\/+/, ''));

  let out = lines.join('\n');
  const qs = query ? paramString(query) : '';
  if (qs) out += `\n${qs}`;
  return out;
}

/** Base64 HMAC-SHA256, which is the signature. */
export function sign(secret, stringToSign) {
  return createHmac('sha256', secret).update(stringToSign, 'utf8').digest('base64');
}

/**
 * Every header to put on an outgoing request, signature included.
 *
 * `body` is the exact JSON string that will be sent, so its MD5 is over the
 * same bytes the far end hashes -- re-serialising it anywhere between here and
 * fetch() would change the digest and nothing would say so.
 *
 * `nonce` and `now` are injectable so a test can pin the whole thing to a
 * known vector; nothing else should pass them.
 */
export function signedHeaders({
  method,
  path,
  keyId,
  secret,
  query = null,
  body = '',
  now = new Date(),
  nonce = randomUUID(),
}) {
  const timestamp = caTimestamp(now);
  const contentMd5 = bodyMd5(body);

  const stringToSign = canonicalString({
    method,
    path,
    keyId,
    nonce,
    timestamp,
    contentMd5,
    // A body request signs no query parameters -- see the note above.
    query: body ? null : query,
  });

  return {
    // Original case, because it is what their client sends and what any
    // proxy in between will pass through unchanged. Node lowercases header
    // names on the wire regardless; this is for readability and for the
    // diagnostic, which prints them.
    'X-Ca-Key': keyId,
    'X-Ca-Timestamp': timestamp,
    'X-Ca-Nonce': nonce,
    'X-Ca-Signature': sign(secret, stringToSign),
    ...(contentMd5 ? { 'Content-MD5': contentMd5 } : {}),
    ...(body ? { 'Content-Type': 'application/json' } : {}),
    // Deliberately absent: X-Ca-Signature-Headers, Accept, Date. See above --
    // the first of those is what Yealink rejects as an invalid request header.
  };
}
