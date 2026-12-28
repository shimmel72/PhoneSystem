import crypto from 'node:crypto';

/**
 * Whether a message really came from Amazon's notification service (SNS), and
 * from the one topic it is expected from.
 *
 * The address it arrives at is open to anybody, and what a message says goes
 * on an account ("this customer's email is bouncing"). SNS signs each message
 * with a certificate it names in the message itself, so the name has to be
 * held to Amazon before anything is fetched from it: a forger would name a
 * certificate of their own.
 *
 * In this order, cheapest first, so a stranger costs nothing and cannot make
 * the server fetch anything until they have named the operator's own topic:
 * the topic, the age, the certificate's address, then the signature.
 *
 * https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message-verify-message-signature.html
 */

// us-east-2, us-gov-west-1. Not "s3-us-west-2": sns.s3-us-west-2.amazonaws.com
// is a storage bucket named "sns", which anybody could have.
const REGION = '[a-z]{2}(?:-[a-z]+)+-\\d';
const TOPIC = new RegExp(`^arn:aws(?:-us-gov)?:sns:(${REGION}):\\d{12}:[A-Za-z0-9_-]{1,256}$`);
const CERT_HOST = new RegExp(`^sns\\.${REGION}\\.amazonaws\\.com$`);
const CERT_PATH = /^\/SimpleNotificationService-[A-Za-z0-9]+\.pem$/;

/** SNS gives up on a message after an hour of trying, so a real one is never older. */
const MAX_AGE_MS = 75 * 60_000;
const MAX_AHEAD_MS = 5 * 60_000;

const SIGNED = {
  Notification: ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'],
  SubscriptionConfirmation: ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'],
};
SIGNED.UnsubscribeConfirmation = SIGNED.SubscriptionConfirmation;

/** The region in a topic's name, or null when it is not the name of a standard topic. */
export const topicRegion = (arn) => TOPIC.exec(String(arn ?? ''))?.[1] ?? null;

/** What was signed: each field's name and value on lines of their own, in this order. */
export function signedText(message) {
  return SIGNED[message.Type]
    .filter((k) => k !== 'Subject' || message.Subject != null)
    .map((k) => `${k}\n${message[k]}\n`)
    .join('');
}

function certificateAddress(value) {
  try {
    const url = new URL(value);
    const good = url.protocol === 'https:' && !url.port && !url.username && !url.password && CERT_HOST.test(url.hostname) && CERT_PATH.test(url.pathname) && !url.search;
    return good ? url.href : null;
  } catch {
    return null;
  }
}

const certificates = new Map();

/** The key in Amazon's certificate. Kept, because it is the same one for months. */
async function keyAt(address, mayFetch, now) {
  const kept = certificates.get(address);
  if (kept && now < kept.until) return kept.key;
  if (!mayFetch()) throw Object.assign(new Error('too many certificates asked for'), { temporary: true });
  let res;
  try {
    // A redirect would leave Amazon, so there are none.
    res = await fetch(address, { redirect: 'error', signal: AbortSignal.timeout(5000) });
  } catch (err) {
    throw Object.assign(new Error(`could not fetch the certificate: ${err.message}`), { temporary: true });
  }
  if (!res.ok) throw Object.assign(new Error(`the certificate answered ${res.status}`), { temporary: res.status >= 500 });
  const cert = new crypto.X509Certificate(await res.text());
  const until = Date.parse(cert.validTo);
  if (now > until || now < Date.parse(cert.validFrom)) throw new Error('the certificate is out of date');
  if (certificates.size >= 8) certificates.clear();
  certificates.set(address, { key: cert.publicKey, until });
  return cert.publicKey;
}

export const forgetCertificates = () => certificates.clear();

/**
 * @returns {ok: true} or {ok: false, reason, temporary}. `temporary` is this
 * end or Amazon's being unable to check, which is worth Amazon's sending the
 * message again; anything else is a refusal.
 */
export async function verifySnsMessage(message, { topic, mayFetch = () => true, now = Date.now() }) {
  const no = (reason) => ({ ok: false, reason });
  if (!topicRegion(topic)) return no('no topic is set');
  if (!message || typeof message !== 'object' || !Object.hasOwn(SIGNED, message.Type)) return no('not a message from SNS');
  if (message.TopicArn !== topic) return no('from another topic');
  if (SIGNED[message.Type].some((k) => (k === 'Subject' ? message[k] != null && typeof message[k] !== 'string' : typeof message[k] !== 'string'))) return no('a field is missing');
  const age = now - Date.parse(message.Timestamp);
  if (!(age <= MAX_AGE_MS && age >= -MAX_AHEAD_MS)) return no('too old, or from the future');
  const algorithm = { 1: 'RSA-SHA1', 2: 'RSA-SHA256' }[message.SignatureVersion];
  if (!algorithm || typeof message.Signature !== 'string') return no('not signed');
  const address = certificateAddress(message.SigningCertURL);
  if (!address) return no('the certificate is not Amazon’s');
  try {
    const key = await keyAt(address, mayFetch, now);
    const good = crypto.verify(algorithm, Buffer.from(signedText(message), 'utf8'), key, Buffer.from(message.Signature, 'base64'));
    return good ? { ok: true } : no('the signature does not match');
  } catch (err) {
    return { ok: false, reason: err.message, temporary: Boolean(err.temporary) };
  }
}

/**
 * Tells SNS this address wants the topic. The address is built here from the
 * topic that was checked, rather than visiting the one in the message.
 */
export async function confirmSubscription({ topic, token }) {
  const url = `https://sns.${topicRegion(topic)}.amazonaws.com/?${new URLSearchParams({ Action: 'ConfirmSubscription', TopicArn: topic, Token: token })}`;
  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`Amazon answered ${res.status} to the confirmation`);
}
