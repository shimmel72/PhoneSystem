import crypto from 'node:crypto';
import { HttpError } from './http.js';
import { assertPublic, httpAllowedForTests } from './oidc.js';

/**
 * The SAML half of single sign-on: the request that sends somebody to their
 * company's identity provider, and the checks on the answer it posts back.
 *
 * The signature itself is checked by @node-saml/node-saml, at an exact
 * version: writing XML signature checking here would be the larger risk. It
 * is not trusted alone. Tried against crafted answers, it let through five
 * kinds this portal does not want -- an RSA-SHA1 signature, a comment inside
 * the name, a DOCTYPE, an assertion signed for another address, and a
 * holder-of-key confirmation -- so every answer passes the stricter checks
 * below as well, in the order they are written. Each refuses with a reason
 * for the server's log and the administrator's test sign-in, never for the
 * page address.
 *
 * Nothing here holds a private key: requests are not signed, and encrypted
 * assertions are refused rather than decrypted. There is no secret to keep.
 *
 * The package is loaded the first time somebody uses SAML, not when the
 * server starts. A half-finished install then costs SAML sign-in alone:
 * the server starts, passwords and OpenID sign-in work, and SAML answers that
 * it is not available.
 */

const PROTOCOL = 'urn:oasis:names:tc:SAML:2.0:protocol';
const ASSERTION = 'urn:oasis:names:tc:SAML:2.0:assertion';
const DSIG = 'http://www.w3.org/2000/09/xmldsig#';
const METADATA = 'urn:oasis:names:tc:SAML:2.0:metadata';
const BEARER = 'urn:oasis:names:tc:SAML:2.0:cm:bearer';
const REDIRECT_BINDING = 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect';

/** RSA with SHA-256 or longer. SHA-1 is breakable, and ECDSA can be added when a provider is seen to need it. */
const SIGNATURE_METHODS = new Set([
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha384',
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha512',
]);
const DIGEST_METHODS = new Set([
  'http://www.w3.org/2001/04/xmlenc#sha256',
  'http://www.w3.org/2001/04/xmldsig-more#sha384',
  'http://www.w3.org/2001/04/xmlenc#sha512',
]);
/** Canonical forms without comments: a comment is how a signed name is made to read as another. */
const CANONICAL = new Set(['http://www.w3.org/2001/10/xml-exc-c14n#', 'http://www.w3.org/TR/2001/REC-xml-c14n-20010315']);
const TRANSFORMS = new Set([...CANONICAL, 'http://www.w3.org/2000/09/xmldsig#enveloped-signature']);

/** The claim names Entra ID and others put an address under. */
const EMAIL_CLAIM = 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress';
const NAME_CLAIM = 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name';

export const LIMITS = { response: 200 * 1024, metadata: 512 * 1024, certs: 4 };
/** How far apart the provider's clock and ours may be, and how old an assertion may be when it arrives. */
const SKEW_MS = 120_000;
const MAX_AGE_MS = 600_000;

/** A refusal: `reason` is for the log and the test sign-in, `code` one of the sign-in page's fixed words. */
export class SamlRefusal extends Error {
  constructor(reason, code = 'refused') {
    super(reason);
    this.code = code;
  }
}
const refuse = (reason, code) => {
  throw new SamlRefusal(reason, code);
};

// ------------------------------------------------------------- the package ---

let loading = null;
let failedAt = 0;

/**
 * The SAML package and the XML parser it uses, or null when they cannot be
 * loaded. The parser is taken from the package's own dependencies so that the
 * checks here read the message with the same parser that checks the
 * signature. A failure is retried after a minute, and logged each time.
 */
export async function samlLibrary() {
  if (!loading && Date.now() - failedAt > 60_000) {
    loading = (async () => {
      const lib = await import('@node-saml/node-saml');
      const { createRequire } = await import('node:module');
      const near = createRequire(createRequire(import.meta.url).resolve('@node-saml/node-saml'));
      const { DOMParser } = near('@xmldom/xmldom');
      const SAML = lib.SAML ?? lib.default?.SAML;
      if (typeof SAML !== 'function' || typeof DOMParser !== 'function') throw new Error('the package has no SAML class');
      return { SAML, DOMParser };
    })().catch((err) => {
      console.error(`[sso] SAML sign-in is not available: the SAML package could not be loaded (${err.message})`);
      failedAt = Date.now();
      loading = null;
      return null;
    });
  }
  return loading ?? null;
}

/** For the set-up page: whether SAML can be used on this server at all. */
export const samlAvailable = async () => Boolean(await samlLibrary());

async function library() {
  const lib = await samlLibrary();
  if (!lib) refuse('The SAML package is not installed on this server, so SAML sign-in is not available.', 'not_set_up');
  return lib;
}

// ------------------------------------------------------------ certificates ---

/**
 * A certificate as the provider gave it -- a PEM block, or the bare base64
 * inside one, as metadata and some providers' pages show it -- as PEM, with
 * what the set-up page shows about it. Only RSA keys of 2048 bits or more,
 * since only RSA signatures are taken.
 */
export function readCertificate(text) {
  const body = String(text ?? '')
    .replace(/-----(BEGIN|END) CERTIFICATE-----/g, '')
    .replace(/\s+/g, '');
  if (!body || !/^[A-Za-z0-9+/]+=*$/.test(body) || body.length > 16_000) {
    throw new HttpError(422, 'Validation failed', { idp_cert: 'The certificate, as the identity provider gives it: a block that starts -----BEGIN CERTIFICATE-----' });
  }
  const pem = `-----BEGIN CERTIFICATE-----\n${body.match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
  let cert;
  try {
    cert = new crypto.X509Certificate(pem);
  } catch {
    throw new HttpError(422, 'Validation failed', { idp_cert: 'That is not a certificate that could be read. Copy the whole block from the identity provider.' });
  }
  const key = cert.publicKey;
  if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
    throw new HttpError(422, 'Validation failed', { idp_cert: 'The certificate must have an RSA key of at least 2048 bits. Ask the identity provider for one.' });
  }
  return { pem, ...describeCertificate(cert) };
}

function describeCertificate(cert) {
  return {
    fingerprint: cert.fingerprint256,
    subject: String(cert.subject ?? '').split('\n').find((l) => l.startsWith('CN='))?.slice(3) ?? '',
    not_after: new Date(cert.validTo).toISOString(),
  };
}

/** The certificates kept for an account: [{ pem, from, gone_at }], newest last. */
export function storedCertificates(config) {
  try {
    const list = JSON.parse(config?.idp_certs || '[]');
    return Array.isArray(list) ? list.filter((c) => c && typeof c.pem === 'string') : [];
  } catch {
    return [];
  }
}

/** The kept certificates with what the page shows about each. One that cannot be read is shown as such and never used. */
export function shownCertificates(config) {
  return storedCertificates(config).map((c) => {
    try {
      return { ...describeCertificate(new crypto.X509Certificate(c.pem)), from: c.from ?? 'typed', gone_at: c.gone_at ?? null };
    } catch {
      return { fingerprint: '', subject: '', not_after: null, from: c.from ?? 'typed', gone_at: c.gone_at ?? null };
    }
  });
}

/** When the last of an account's certificates stops being valid, or null. */
export function lastExpiry(config) {
  const times = shownCertificates(config).map((c) => Date.parse(c.not_after ?? '')).filter(Number.isFinite);
  return times.length ? new Date(Math.max(...times)) : null;
}

// ---------------------------------------------------------------- reading XML ---

/**
 * Text that is refused before anything parses it. A DOCTYPE can define
 * entities that grow without end or reach files; a comment or a CDATA section
 * inside a signed value is how one address is made to read as another to a
 * reader that takes only part of the text; and a processing instruction has
 * no business in a sign-in. The XML declaration at the very start is allowed.
 */
function screenText(xml, what) {
  if (/<!DOCTYPE/i.test(xml) || /<!ENTITY/i.test(xml)) refuse(`The ${what} has a DOCTYPE or an entity declaration.`);
  if (xml.includes('<!--')) refuse(`The ${what} has a comment in it.`);
  if (xml.includes('<![CDATA[')) refuse(`The ${what} has a CDATA section in it.`);
  const body = xml.replace(/^\uFEFF?\s*<\?xml\s[^?]*\?>/, '');
  if (body.includes('<?')) refuse(`The ${what} has a processing instruction in it.`);
  if (/[\u0000\uFFFD]/.test(xml)) refuse(`The ${what} is not readable text.`);
}

/** Parses, and refuses anything the parser had to warn about or recover from. */
function parseStrict(DOMParser, xml, what) {
  const problems = [];
  const parser = new DOMParser({
    locator: {},
    errorHandler: {
      warning: (m) => problems.push(m),
      error: (m) => problems.push(m),
      fatalError: (m) => problems.push(m),
    },
  });
  let doc;
  try {
    doc = parser.parseFromString(xml, 'text/xml');
  } catch (err) {
    problems.push(err.message);
  }
  if (problems.length || !doc?.documentElement) refuse(`The ${what} is not well-formed XML (${String(problems[0] ?? 'no root').slice(0, 120)}).`);
  return doc;
}

/** Every element under (and including) `node`, in document order. */
function elementsOf(node) {
  const out = [];
  const walk = (n) => {
    if (n.nodeType === 1) out.push(n);
    for (let c = n.firstChild; c; c = c.nextSibling) walk(c);
  };
  walk(node);
  return out;
}

const childElements = (node, ns, name) => {
  const out = [];
  for (let c = node.firstChild; c; c = c.nextSibling) {
    if (c.nodeType === 1 && c.localName === name && (ns === '*' || c.namespaceURI === ns)) out.push(c);
  }
  return out;
};
const one = (list, what) => {
  if (list.length !== 1) refuse(`The assertion has ${list.length} ${what}, not exactly one.`);
  return list[0];
};

/** The text of an element that holds only text: a value with an element inside it is refused rather than read in part. */
function textOf(el) {
  let text = '';
  for (let c = el.firstChild; c; c = c.nextSibling) {
    if (c.nodeType !== 3) refuse(`The ${el.localName} holds something other than text.`);
    text += c.data;
  }
  return text.trim();
}

// ------------------------------------------------------------ the request ---

/** The addresses of an account's SAML sign-in on this server: what its identity provider is given. */
export function addressesFor(base, publicId) {
  const entityId = `${base}/api/sso/saml/${publicId}`;
  return { entityId, acs: `${entityId}/acs`, metadata: `${entityId}/metadata` };
}

/**
 * A request ID. It starts with a letter-like underscore because Entra ID
 * refuses one that starts with a digit, and is long enough not to be guessed.
 */
export const newRequestId = () => `_${crypto.randomBytes(20).toString('hex')}`;

/** Where to send the browser: the provider's sign-in address with a SAMLRequest and our RelayState. */
export async function authorizeUrl(config, { base, requestId, relayState, loginHint = '' }) {
  const { SAML } = await library();
  const { entityId, acs } = addressesFor(base, config.public_id);
  const saml = new SAML({
    entryPoint: config.idp_sso_url,
    issuer: entityId,
    callbackUrl: acs,
    idpCert: storedCertificates(config).map((c) => c.pem),
    // No NameIDPolicy format: Okta requires it to match its own setting, and
    // the address is read from what the assertion says, whatever the format.
    identifierFormat: null,
    // Asking for a password would refuse people who sign in some other way
    // (a passkey, a certificate): how they sign in is the provider's to decide.
    disableRequestedAuthnContext: true,
    generateUniqueId: () => requestId,
    // The ID is kept by the route with the sign-in it belongs to.
    validateInResponseTo: 'never',
    // Entra ID documents login_hint to fill in the address; other providers are not sent it.
    additionalAuthorizeParams: loginHint && isMicrosoft(config.idp_sso_url) ? { login_hint: loginHint } : {},
  });
  return saml.getAuthorizeUrlAsync(relayState, {});
}

const isMicrosoft = (url) => {
  try {
    return new URL(url).hostname === 'login.microsoftonline.com';
  } catch {
    return false;
  }
};

/** The metadata this server publishes for an account, for providers that read it rather than have it typed. */
export function serviceMetadata(base, publicId) {
  const { entityId, acs } = addressesFor(base, publicId);
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  return `<?xml version="1.0" encoding="UTF-8"?>
<md:EntityDescriptor xmlns:md="${METADATA}" entityID="${esc(entityId)}">
  <md:SPSSODescriptor protocolSupportEnumeration="${PROTOCOL}" AuthnRequestsSigned="false" WantAssertionsSigned="true">
    <md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${esc(acs)}" index="0" isDefault="true"/>
  </md:SPSSODescriptor>
</md:EntityDescriptor>
`;
}

// ------------------------------------------------------------- the answer ---

/**
 * Checks the answer an identity provider posted, for one sign-in this server
 * started. Answers { email, assertionId, keepUntil } or throws a SamlRefusal.
 *
 * `config` is the account's row in tenant_sso, `requestId` the ID of the
 * request this sign-in sent, `base` this server's public address. Steps 2 to
 * 6 and 8 of the design, in order; the route does step 1 (the sign-in it
 * belongs to) before and step 7 (used once) after.
 */
export async function verifyResponse(config, { samlResponse, requestId, base, now = Date.now() }) {
  const { SAML, DOMParser } = await library();
  const { entityId, acs } = addressesFor(base, config.public_id);

  // 1. Size, and text a parser can read the same way twice.
  const raw = String(samlResponse ?? '').replace(/\s+/g, '');
  if (!raw) refuse('The provider sent no SAMLResponse.', 'failed');
  if (!/^[A-Za-z0-9+/]+=*$/.test(raw)) refuse('The SAMLResponse is not base64.');
  const bytes = Buffer.from(raw, 'base64');
  if (bytes.length > LIMITS.response) refuse(`The SAMLResponse is ${bytes.length} bytes, more than ${LIMITS.response}.`);
  const xml = bytes.toString('utf8');

  // 2. Text checks before any parsing.
  screenText(xml, 'answer');

  // 3. Shape.
  const doc = parseStrict(DOMParser, xml, 'answer');
  const root = doc.documentElement;
  if (root.localName !== 'Response' || root.namespaceURI !== PROTOCOL) refuse('The answer is not a SAML Response.');
  // The provider's own verdict. The package reads only the assertion when
  // there is one, but an answer that says anything other than Success is
  // not one to sign anybody in on (SAML core, section 3.2.2). First, so that a
  // provider that refused somebody is said to have refused them.
  const statuses = childElements(root, PROTOCOL, 'Status');
  const codes = statuses.length === 1 ? childElements(statuses[0], PROTOCOL, 'StatusCode') : [];
  if (codes.length !== 1 || codes[0].getAttribute('Value') !== 'urn:oasis:names:tc:SAML:2.0:status:Success') {
    refuse('The provider did not answer Success.');
  }
  const all = elementsOf(root);
  const named = (name) => all.filter((el) => el.localName === name);
  const assertions = named('Assertion');
  if (assertions.length !== 1) refuse(`The answer holds ${assertions.length} assertions, not exactly one.`);
  const assertion = assertions[0];
  if (assertion.parentNode !== root || assertion.namespaceURI !== ASSERTION) refuse('The assertion is not directly in the response.');
  for (const name of ['EncryptedAssertion', 'EncryptedID', 'EncryptedAttribute', 'EncryptedData', 'Object', 'Extensions']) {
    if (named(name).length) refuse(`The answer has an element this portal does not take: ${name}.`);
  }
  const signatures = named('Signature');
  if (signatures.length > 2) refuse(`The answer has ${signatures.length} signatures.`);
  for (const sig of signatures) {
    if (sig.namespaceURI !== DSIG || (sig.parentNode !== root && sig.parentNode !== assertion)) {
      refuse('A signature is somewhere other than directly in the response or the assertion.');
    }
    // A signature names what it covers. It must be the element it sits in, by
    // that element's own ID: a signature over some other part of the message
    // says nothing about this one.
    const refs = elementsOf(sig).filter((el) => el.localName === 'Reference' && el.namespaceURI === DSIG);
    const id = sig.parentNode.getAttribute('ID');
    if (refs.length !== 1 || !id || refs[0].getAttribute('URI') !== `#${id}`) refuse('A signature does not cover the element it is in.');
  }
  if (!childElements(assertion, DSIG, 'Signature').length) refuse('The assertion is not signed.');
  const ids = new Set();
  for (const el of all) {
    for (const attr of ['ID', 'Id', 'id']) {
      const v = el.getAttribute(attr);
      if (!v) continue;
      if (ids.has(v)) refuse('Two elements in the answer have the same ID.');
      ids.add(v);
    }
  }

  // 4. Algorithms.
  for (const el of named('SignatureMethod')) {
    if (!SIGNATURE_METHODS.has(el.getAttribute('Algorithm'))) refuse(`The answer is signed with ${el.getAttribute('Algorithm') || 'no algorithm'}; RSA with SHA-256 or longer is needed.`);
  }
  for (const el of named('DigestMethod')) {
    if (!DIGEST_METHODS.has(el.getAttribute('Algorithm'))) refuse(`The answer uses the digest ${el.getAttribute('Algorithm') || 'none'}; SHA-256 or longer is needed.`);
  }
  for (const el of named('CanonicalizationMethod')) {
    if (!CANONICAL.has(el.getAttribute('Algorithm'))) refuse(`The answer uses the canonical form ${el.getAttribute('Algorithm') || 'none'}.`);
  }
  for (const el of named('Transform')) {
    if (!TRANSFORMS.has(el.getAttribute('Algorithm'))) refuse(`The answer uses the transform ${el.getAttribute('Algorithm') || 'none'}.`);
  }

  // 5. The package: the signature, against the certificates this account gave
  // and never one in the message; the issuer, audience, times and request.
  const certs = storedCertificates(config).map((c) => c.pem);
  if (!certs.length) refuse('No certificate is set up for this account.', 'not_set_up');
  // The one request this sign-in sent, and no other: an answer to any other
  // request, of this account or another, is refused by the package.
  let consumed = false;
  const asked = new Date(now).toISOString();
  const answering = {
    saveAsync: async () => null,
    getAsync: async (key) => (!consumed && key === requestId ? asked : null),
    removeAsync: async (key) => {
      if (key === requestId) consumed = true;
      return null;
    },
    consumeAsync: async (key) => {
      if (consumed || key !== requestId) return null;
      consumed = true;
      return asked;
    },
  };
  const saml = new SAML({
    idpCert: certs,
    idpIssuer: config.idp_entity_id,
    issuer: entityId,
    audience: entityId,
    callbackUrl: acs,
    wantAssertionsSigned: true,
    wantAuthnResponseSigned: false,
    validateInResponseTo: 'always',
    cacheProvider: answering,
    acceptedClockSkewMs: SKEW_MS,
    maxAssertionAgeMs: MAX_AGE_MS,
  });
  let profile;
  try {
    ({ profile } = await saml.validatePostResponseAsync({ SAMLResponse: bytes.toString('base64') }));
  } catch (err) {
    const message = String(err?.message ?? err).slice(0, 200);
    refuse(`The SAML check refused it: ${message}`, /expired|NotOnOrAfter|too old|NotBefore/i.test(message) ? 'expired' : 'refused');
  }
  const verified = profile?.getAssertionXml?.();
  if (!verified) refuse('The SAML check gave back no assertion.');

  // 6. Only the verified text from here on.
  screenText(verified, 'assertion');
  const signed = parseStrict(DOMParser, verified, 'assertion').documentElement;
  if (signed.localName !== 'Assertion' || signed.namespaceURI !== ASSERTION) refuse('The verified part is not an assertion.');
  const issuer = textOf(one(childElements(signed, ASSERTION, 'Issuer'), 'issuers'));
  if (issuer !== config.idp_entity_id) refuse(`The assertion is from ${issuer.slice(0, 120)}, not the identity provider set up.`);
  const subject = one(childElements(signed, ASSERTION, 'Subject'), 'subjects');
  const confirmation = one(childElements(subject, ASSERTION, 'SubjectConfirmation'), 'subject confirmations');
  if (confirmation.getAttribute('Method') !== BEARER) refuse(`The subject is confirmed by ${confirmation.getAttribute('Method') || 'nothing'}, not bearer.`);
  const data = one(childElements(confirmation, ASSERTION, 'SubjectConfirmationData'), 'confirmation data');
  if (data.getAttribute('Recipient') !== acs) refuse(`The assertion was made for ${String(data.getAttribute('Recipient')).slice(0, 160)}, not this account's sign-on address.`);
  if (data.getAttribute('InResponseTo') !== requestId) refuse('The assertion answers another request.');
  const until = Date.parse(data.getAttribute('NotOnOrAfter') ?? '');
  if (!Number.isFinite(until)) refuse('The assertion does not say until when it is good.');
  if (now - SKEW_MS >= until) refuse('The assertion had expired.', 'expired');
  const conditions = one(childElements(signed, ASSERTION, 'Conditions'), 'Conditions');
  const restriction = one(childElements(conditions, ASSERTION, 'AudienceRestriction'), 'audience restrictions');
  const audiences = childElements(restriction, ASSERTION, 'Audience').map(textOf);
  if (!audiences.includes(entityId)) refuse('The assertion is for another audience.');
  if (!childElements(signed, ASSERTION, 'AuthnStatement').length) refuse('The assertion does not say anybody signed in.');
  const notBefore = Date.parse(conditions.getAttribute('NotBefore') ?? '');
  if (Number.isFinite(notBefore) && now + SKEW_MS < notBefore) refuse('The assertion is not valid yet.', 'expired');
  const conditionsUntil = Date.parse(conditions.getAttribute('NotOnOrAfter') ?? '');
  if (Number.isFinite(conditionsUntil) && now - SKEW_MS >= conditionsUntil) refuse('The assertion had expired.', 'expired');
  const assertionId = signed.getAttribute('ID');
  if (!assertionId) refuse('The assertion has no ID.');

  // 8. The address it vouches for.
  const email = emailOf(signed, config.email_attribute);
  const keepUntil = new Date(Math.max(until, Number.isFinite(conditionsUntil) ? conditionsUntil : 0, now + MAX_AGE_MS) + SKEW_MS);
  return { email, issuer, assertionId, keepUntil };
}

const EMAIL = /^[^@\s<>"',;]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/**
 * The address in a verified assertion: the attribute the administrator chose;
 * else the NameID, if it is an address; else the usual email claim, then the
 * name claim. One value, or nothing.
 */
function emailOf(assertion, chosen) {
  const attributes = elementsOf(assertion).filter((el) => el.localName === 'Attribute' && el.namespaceURI === ASSERTION);
  const valueOf = (name) => {
    const matches = attributes.filter((a) => a.getAttribute('Name') === name);
    if (!matches.length) return null;
    const values = matches.flatMap((a) => childElements(a, ASSERTION, 'AttributeValue')).map(textOf);
    if (values.length !== 1) refuse(`The attribute ${name.slice(0, 80)} has ${values.length} values, not one.`, 'no_email');
    return values[0].toLowerCase();
  };
  if (chosen) {
    const v = valueOf(chosen);
    if (!v || !EMAIL.test(v)) refuse(`The attribute ${chosen.slice(0, 80)} holds no email address.`, 'no_email');
    return v;
  }
  const subject = childElements(assertion, ASSERTION, 'Subject')[0];
  const nameId = subject ? childElements(subject, ASSERTION, 'NameID') : [];
  if (nameId.length === 1) {
    const v = textOf(nameId[0]).toLowerCase();
    if (EMAIL.test(v)) return v;
  }
  for (const claim of [EMAIL_CLAIM, NAME_CLAIM]) {
    const v = valueOf(claim);
    if (v && EMAIL.test(v)) return v;
  }
  refuse('The assertion gives no email address.', 'no_email');
}

// --------------------------------------------------------------- metadata ---

/**
 * What a provider's metadata says: its Entity ID, its sign-in address for
 * the redirect binding, and its signing certificates. One provider only.
 */
export async function readMetadata(xml) {
  const lib = await samlLibrary();
  if (!lib) throw new HttpError(503, 'SAML sign-in is not available on this server: its package is not installed. Ask the platform operator.');
  const text = String(xml ?? '');
  if (Buffer.byteLength(text) > LIMITS.metadata) throw new HttpError(422, 'Validation failed', { idp_metadata: 'The metadata is larger than 512 KB.' });
  let doc;
  try {
    screenText(text, 'metadata');
    doc = parseStrict(lib.DOMParser, text, 'metadata');
  } catch (err) {
    throw new HttpError(422, 'Validation failed', { idp_metadata: `The metadata could not be used: ${err.message}` });
  }
  const all = elementsOf(doc.documentElement);
  const entities = all.filter((el) => el.localName === 'EntityDescriptor' && el.namespaceURI === METADATA && childElements(el, METADATA, 'IDPSSODescriptor').length);
  if (entities.length !== 1) {
    throw new HttpError(422, 'Validation failed', { idp_metadata: 'The metadata must describe exactly one identity provider. Use the metadata of this one application.' });
  }
  const entity = entities[0];
  const idp = childElements(entity, METADATA, 'IDPSSODescriptor')[0];
  const sso = childElements(idp, METADATA, 'SingleSignOnService').find((s) => s.getAttribute('Binding') === REDIRECT_BINDING);
  const certs = [];
  for (const kd of childElements(idp, METADATA, 'KeyDescriptor')) {
    const use = kd.getAttribute('use');
    if (use && use !== 'signing') continue;
    for (const el of elementsOf(kd)) {
      if (el.localName !== 'X509Certificate' || el.namespaceURI !== DSIG) continue;
      try {
        const cert = readCertificate(el.textContent);
        if (!certs.some((c) => c.fingerprint === cert.fingerprint)) certs.push(cert);
      } catch {
        // A certificate this portal cannot use (an old key) is left out; if none is left, that is said below.
      }
    }
  }
  const entityId = String(entity.getAttribute('entityID') ?? '').trim();
  if (!entityId) throw new HttpError(422, 'Validation failed', { idp_metadata: 'The metadata has no entityID.' });
  if (!sso) throw new HttpError(422, 'Validation failed', { idp_metadata: 'The metadata has no sign-in address for the HTTP-Redirect binding.' });
  if (!certs.length) throw new HttpError(422, 'Validation failed', { idp_metadata: 'The metadata has no signing certificate with an RSA key of 2048 bits or more.' });
  return { entityId, ssoUrl: String(sso.getAttribute('Location') ?? '').trim(), certs: certs.slice(0, LIMITS.certs) };
}

/**
 * The provider's metadata from its address, through the same guard as an
 * OpenID provider: https, a public address, no redirects, eight seconds, and
 * no more than 512 KB read.
 */
export async function fetchMetadata(url) {
  let u;
  try {
    u = new URL(String(url ?? '').trim());
  } catch {
    throw new HttpError(422, 'Validation failed', { idp_metadata_url: 'The metadata address, starting https://' });
  }
  if (u.protocol !== 'https:' && !(httpAllowedForTests() && u.protocol === 'http:')) {
    throw new HttpError(422, 'Validation failed', { idp_metadata_url: 'The metadata address, starting https://' });
  }
  await assertPublic(u.toString());
  let res;
  try {
    res = await fetch(u, { signal: AbortSignal.timeout(8000), redirect: 'error' });
  } catch (err) {
    console.error(`[sso] fetching SAML metadata failed: ${err.message}`);
    throw new HttpError(502, 'Could not get the identity provider\'s metadata from that address.');
  }
  if (!res.ok) {
    console.error(`[sso] the provider answered ${res.status} for its SAML metadata`);
    throw new HttpError(502, 'Could not get the identity provider\'s metadata from that address.');
  }
  const reader = res.body?.getReader();
  const parts = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > LIMITS.metadata) {
      await reader.cancel().catch(() => {});
      throw new HttpError(422, 'Validation failed', { idp_metadata_url: 'The metadata at that address is larger than 512 KB.' });
    }
    parts.push(value);
  }
  return readMetadata(Buffer.concat(parts).toString('utf8'));
}

/** A sign-in address the browser may be sent to: https, or http on a test machine only. */
export function checkSignInAddress(url) {
  let u;
  try {
    u = new URL(String(url ?? '').trim());
  } catch {
    u = null;
  }
  if (!u || !(u.protocol === 'https:' || (httpAllowedForTests() && u.protocol === 'http:')) || u.username || u.password) {
    throw new HttpError(422, 'Validation failed', { idp_sso_url: 'The identity provider\'s sign-in (SSO) address, starting https://' });
  }
  return u.toString();
}
