import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { SignedXml } from 'xml-crypto';

/**
 * A stand-in SAML identity provider for the tests: keys and certificates made
 * on the spot, and answers built and signed the way Entra ID and Okta build
 * theirs -- or, on request, the ways an attacker would.
 */

export const RSA_SHA256 = 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256';
export const RSA_SHA1 = 'http://www.w3.org/2000/09/xmldsig#rsa-sha1';
export const SHA256 = 'http://www.w3.org/2001/04/xmlenc#sha256';
export const SHA1 = 'http://www.w3.org/2000/09/xmldsig#sha1';
const EXC = 'http://www.w3.org/2001/10/xml-exc-c14n#';
const ENVELOPED = 'http://www.w3.org/2000/09/xmldsig#enveloped-signature';

/** An RSA key and a self-signed certificate for it, by openssl. */
export function makeIdentity(dir, name, { days = 365, bits = 2048 } = {}) {
  const keyFile = path.join(dir, `${name}.key`);
  const certFile = path.join(dir, `${name}.crt`);
  execFileSync('openssl', ['req', '-x509', '-newkey', `rsa:${bits}`, '-nodes', '-keyout', keyFile, '-out', certFile, '-days', String(days), '-subj', `/CN=${name}`], { stdio: 'ignore' });
  const cert = fs.readFileSync(certFile, 'utf8');
  return { key: fs.readFileSync(keyFile, 'utf8'), cert, fingerprint: new crypto.X509Certificate(cert).fingerprint256 };
}

/** What the portal's request said: its ID, where to answer, and the RelayState that came with it. */
export function readRequest(url) {
  const u = new URL(url);
  const xml = zlib.inflateRawSync(Buffer.from(u.searchParams.get('SAMLRequest'), 'base64')).toString('utf8');
  return {
    xml,
    id: /\sID="([^"]+)"/.exec(xml)[1],
    acs: /AssertionConsumerServiceURL="([^"]+)"/.exec(xml)?.[1] ?? '',
    issuer: /<saml:Issuer[^>]*>([^<]+)</.exec(xml)?.[1] ?? '',
    relayState: u.searchParams.get('RelayState'),
    params: u.searchParams,
  };
}

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const newId = () => `_${crypto.randomBytes(16).toString('hex')}`;

/**
 * An assertion, as text. Every part can be changed: `nameId` may be raw XML
 * (a comment, a CDATA section), `extra` goes in after the AuthnStatement.
 */
export function assertionXml(o) {
  const now = o.now ?? Date.now();
  const id = o.id ?? newId();
  const issued = o.issueInstant ?? now;
  const nameId = o.nameIdRaw ?? escape(o.email ?? '');
  const confirmations = o.confirmations ?? [{ method: o.method ?? 'urn:oasis:names:tc:SAML:2.0:cm:bearer', recipient: o.recipient ?? o.acs, inResponseTo: o.inResponseTo, notOnOrAfter: o.subjectNotOnOrAfter ?? now + 5 * 60_000 }];
  const attributes = Object.entries(o.attributes ?? {})
    .map(([name, values]) => `<saml:Attribute Name="${escape(name)}">${[].concat(values).map((v) => `<saml:AttributeValue>${escape(v)}</saml:AttributeValue>`).join('')}</saml:Attribute>`)
    .join('');
  return (
    `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${id}" Version="2.0" IssueInstant="${iso(issued)}">` +
    `<saml:Issuer>${escape(o.issuer)}</saml:Issuer>` +
    `<saml:Subject>${o.noNameId ? '' : `<saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${nameId}</saml:NameID>`}` +
    confirmations
      .map((c) => `<saml:SubjectConfirmation Method="${c.method}"><saml:SubjectConfirmationData${c.inResponseTo ? ` InResponseTo="${c.inResponseTo}"` : ''} NotOnOrAfter="${iso(c.notOnOrAfter)}" Recipient="${escape(c.recipient)}"/></saml:SubjectConfirmation>`)
      .join('') +
    `</saml:Subject>` +
    `<saml:Conditions NotBefore="${iso(o.notBefore ?? now - 60_000)}" NotOnOrAfter="${iso(o.notOnOrAfter ?? now + 5 * 60_000)}"><saml:AudienceRestriction><saml:Audience>${escape(o.audience)}</saml:Audience></saml:AudienceRestriction></saml:Conditions>` +
    (o.noAuthn ? '' : `<saml:AuthnStatement AuthnInstant="${iso(issued)}" SessionIndex="${id}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>`) +
    (attributes ? `<saml:AttributeStatement>${attributes}</saml:AttributeStatement>` : '') +
    `</saml:Assertion>`
  );
}

function escape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Signs the root element of `xml` (an Assertion or a Response), with the signature after its Issuer. */
export function signRoot(xml, { key, cert, algorithm = RSA_SHA256, digest = SHA256 }) {
  const name = /^<(?:\w+:)?(\w+)/.exec(xml)[1];
  const sig = new SignedXml({ privateKey: key, publicCert: cert, signatureAlgorithm: algorithm, canonicalizationAlgorithm: EXC });
  sig.addReference({ xpath: `/*[local-name(.)='${name}']`, digestAlgorithm: digest, transforms: [ENVELOPED, EXC] });
  sig.computeSignature(xml, { prefix: 'ds', location: { reference: `/*[local-name(.)='${name}']/*[local-name(.)='Issuer']`, action: 'after' } });
  return sig.getSignedXml();
}

/** A Response around an assertion (already signed or not). `inner` is put in as it is. */
export function responseXml({ inner, issuer, acs, inResponseTo, now = Date.now(), id = newId(), before = '', after = '' }) {
  return (
    `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" ID="${id}" Version="2.0" IssueInstant="${iso(now)}" Destination="${escape(acs)}"${inResponseTo ? ` InResponseTo="${inResponseTo}"` : ''}>` +
    `<saml:Issuer xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">${escape(issuer)}</saml:Issuer>` +
    `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>` +
    before +
    inner +
    after +
    `</samlp:Response>`
  );
}

export const encode = (xml) => Buffer.from(xml, 'utf8').toString('base64');
