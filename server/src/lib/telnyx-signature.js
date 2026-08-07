import crypto from 'node:crypto';

/**
 * Telnyx webhook signature verification.
 *
 * A webhook endpoint is unauthenticated by definition -- anyone on the
 * internet can POST to it -- so the signature is the only thing standing
 * between a stranger and "your port completed, here are your numbers". It is
 * checked before the body is parsed for meaning, and a failure is a silent
 * 401 rather than an explanation of what was wrong with the signature.
 *
 * Telnyx signs with Ed25519. The signed message is `{timestamp}|{body}` over
 * the *raw* body -- re-serialising the parsed JSON would change the bytes and
 * fail every time.
 *
 *   telnyx-signature-ed25519: base64 signature
 *   telnyx-timestamp:         unix seconds
 */

/** Rejects a replay of a genuinely-signed old delivery. */
const DEFAULT_TOLERANCE_SECONDS = 300;

export function verifyTelnyxSignature({
  rawBody,
  signature,
  timestamp,
  publicKey = process.env.TELNYX_PUBLIC_KEY,
  toleranceSeconds = DEFAULT_TOLERANCE_SECONDS,
}) {
  if (!publicKey) return { ok: false, reason: 'TELNYX_PUBLIC_KEY is not configured' };
  if (!signature || !timestamp) return { ok: false, reason: 'missing signature headers' };

  const age = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));
  if (!Number.isFinite(age) || age > toleranceSeconds) {
    return { ok: false, reason: 'timestamp outside tolerance' };
  }

  try {
    // Telnyx publishes the key base64-encoded and raw; Node wants it wrapped
    // as a SPKI DER, which for Ed25519 is a fixed 12-byte prefix.
    const key = crypto.createPublicKey({
      key: Buffer.concat([
        Buffer.from('302a300506032b6570032100', 'hex'),
        Buffer.from(publicKey, 'base64'),
      ]),
      format: 'der',
      type: 'spki',
    });

    const signed = Buffer.concat([
      Buffer.from(`${timestamp}|`, 'utf8'),
      Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody ?? '', 'utf8'),
    ]);

    const ok = crypto.verify(null, signed, key, Buffer.from(signature, 'base64'));
    return ok ? { ok: true } : { ok: false, reason: 'signature does not match' };
  } catch (err) {
    return { ok: false, reason: `signature check failed: ${err.message}` };
  }
}
