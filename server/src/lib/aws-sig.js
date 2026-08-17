import crypto from 'node:crypto';

/**
 * Signature Version 4, which is how a request proves who sent it to AWS
 * without ever sending the secret.
 *
 * That is the whole reason for preferring this over SMTP. An SMTP password
 * travels on every connection and is only as safe as the TLS around it; a
 * signed request carries a hash of the secret, the exact bytes being sent,
 * and the minute it was sent -- so the credential is never on the wire, and
 * a captured request cannot be replayed tomorrow or edited in flight.
 *
 * Written out rather than pulled in. The AWS SDK is a large dependency tree
 * for one POST, and this file is the whole of what that tree would be doing:
 * four HMACs and a canonical string. It is also the part worth being able to
 * read when a signature is rejected, which is the failure this has instead of
 * "authentication failed".
 *
 * The specification is exact about ordering and whitespace and unforgiving
 * about all of it -- a header out of order or a trailing space in a value
 * produces a valid-looking request that AWS refuses -- so each step below
 * matches the published algorithm step for step.
 */

const hash = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();

/** AWS wants two shapes of the same instant: 20260817T093000Z and 20260817. */
export function amzDate(when = new Date()) {
  const iso = when.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return { amz: iso, day: iso.slice(0, 8) };
}

/**
 * The key the signature is made with.
 *
 * Derived per day, per region, per service -- so a signing key that leaked
 * would be useless tomorrow, against another region, or for another service.
 * That is why there are four HMACs rather than one.
 */
export function signingKey(secret, day, region, service) {
  return hmac(hmac(hmac(hmac(`AWS4${secret}`, day), region), service), 'aws4_request');
}

/**
 * Signs a request and returns the headers to send with it.
 *
 * Only what this codebase sends: a POST with a JSON body to a path with no
 * query string. Enough for SES, and small enough to check by eye -- the
 * general case brings query canonicalisation and multi-value headers, neither
 * of which would ever run here and both of which are places to be subtly
 * wrong for years.
 */
export function signRequest({
  method = 'POST',
  host,
  path: uri,
  body = '',
  region,
  service,
  accessKeyId,
  secretAccessKey,
  sessionToken,
  when = new Date(),
}) {
  const { amz, day } = amzDate(when);
  const payloadHash = hash(body);

  // Signed headers must be lower-cased, sorted, and their values trimmed.
  // The session token is signed when present: leaving it out of the signature
  // while sending it makes the request self-contradictory, and temporary
  // credentials then fail in a way that looks like the wrong secret.
  const headers = {
    host,
    'content-type': 'application/json',
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amz,
    ...(sessionToken ? { 'x-amz-security-token': sessionToken } : {}),
  };
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => `${n}:${String(headers[n]).trim()}\n`).join('');
  const signedHeaders = names.join(';');

  const canonicalRequest = [method, uri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amz, scope, hash(canonicalRequest)].join('\n');
  const signature = crypto
    .createHmac('sha256', signingKey(secretAccessKey, day, region, service))
    .update(stringToSign)
    .digest('hex');

  return {
    ...headers,
    authorization:
      `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}
