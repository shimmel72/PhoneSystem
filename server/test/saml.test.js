import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { demoPortal, ADMIN, SUPER } from './helpers/demo.js';
import { allMail } from './helpers/mail.js';
import { RSA_SHA1, SHA1, assertionXml, encode, makeIdentity, readRequest, responseXml, signRoot } from './helpers/saml-idp.js';

/**
 * SAML sign-on, against a stand-in identity provider whose keys are made for
 * the test, through the real routes.
 *
 * What has to hold: an answer is believed only when its one assertion is
 * signed, with RSA and SHA-256 or longer, by a certificate the account gave,
 * for this account's address and audience, in answer to the request this
 * server sent for this sign-in, within its time, once; and every way of
 * dressing an answer up to say something its signature does not is refused.
 * A sign-in is finished only in the browser that started it, the second step
 * is asked as after a password, and passwords work whatever happens --
 * including when the SAML package is missing.
 */

const outbox = fs.mkdtempSync(path.join(os.tmpdir(), 'saml-outbox-'));
const keys = fs.mkdtempSync(path.join(os.tmpdir(), 'saml-keys-'));
// Set here so that the snippets run against the database (portal.inDb) send
// their mail to the same place, and may fetch from this machine.
process.env.MAIL_DRIVER = 'file';
process.env.MAIL_OUTBOX = outbox;
process.env.OIDC_ALLOW_HTTP_FOR_TESTS = '1';

const IDP = 'https://sts.acme-idp.example/7f2c';
const SSO_URL = 'https://login.acme-idp.example/saml2';
const idp = makeIdentity(keys, 'acme-idp');
const rotated = makeIdentity(keys, 'acme-idp-next');
const stranger = makeIdentity(keys, 'stranger');
const sunriseIdp = makeIdentity(keys, 'sunrise-idp');

let portal;
// The provider's metadata address: a process of its own, since the snippets
// run against the database (portal.inDb) hold this one up while they run.
let metadataServer;
let metadataPort;
const metadataFile = path.join(keys, 'federationmetadata.xml');
const setMetadata = (xml) => fs.writeFileSync(metadataFile, xml);
before(async () => {
  portal = await demoPortal({ prefix: 'saml-', env: { PUBLIC_BASE_URL: 'http://portal.test' } });
  setMetadata('');
  metadataServer = spawn(process.execPath, ['-e', `
    const http = require('node:http'); const fs = require('node:fs');
    const s = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/samlmetadata+xml' }); res.end(fs.readFileSync(${JSON.stringify(metadataFile)})); });
    s.listen(0, '127.0.0.1', () => console.log(s.address().port));`], { stdio: ['ignore', 'pipe', 'inherit'] });
  metadataPort = await new Promise((resolve) => metadataServer.stdout.once('data', (d) => resolve(Number(String(d).trim()))));
});
after(() => {
  portal?.stop();
  metadataServer?.kill();
  fs.rmSync(outbox, { recursive: true, force: true });
  fs.rmSync(keys, { recursive: true, force: true });
});

const as = async (email, p, opts = {}) => portal.call(p, { ...opts, token: await portal.login(email) });
const pathOf = (url) => new URL(url).pathname.replace(/^\/api/, '');
const bare = (pem) => pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
const metadataOf = ({ entityId = IDP, ssoUrl = SSO_URL, certs = [idp.cert] } = {}) =>
  `<?xml version="1.0" encoding="UTF-8"?><md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${entityId}">` +
  `<md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">` +
  certs.map((c) => `<md:KeyDescriptor use="signing"><ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ds:X509Data><ds:X509Certificate>${bare(c)}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>`).join('') +
  `<md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${ssoUrl}"/>` +
  `</md:IDPSSODescriptor></md:EntityDescriptor>`;

let acme; // the account's SAML addresses, from the set-up page
const SAML = { provider: 'saml', domains: 'acme.demo.com', idp_entity_id: IDP, idp_sso_url: SSO_URL, idp_cert: idp.cert, enabled: true };

/** The browser's first half: the sign-in page asks, and is sent to the provider with a request. */
async function start(email = ADMIN) {
  const res = await portal.call(`/sso/start?email=${encodeURIComponent(email)}`);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.data.sso, true, res.text);
  const cookie = String(res.headers.get('set-cookie') ?? '').split(';')[0];
  return { ...readRequest(res.body.data.url), cookie, url: res.body.data.url };
}

/** The provider's page posts its answer to the account's address. No cookie: it comes from another site. */
async function post(acsUrl, form) {
  const res = await fetch(`${portal.base}${pathOf(acsUrl)}`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
  });
  const location = res.headers.get('location') ?? '';
  return { status: res.status, location, hash: new URLSearchParams(new URL(location || '/', 'http://x').hash.slice(1)), text: await res.text() };
}

/** What a correct answer to `req` is made of, for the variants below to change. */
const parts = (req, o = {}) => ({ email: ADMIN, issuer: IDP, acs: acme.acs_url, audience: acme.entity_id, inResponseTo: req.id, ...o });
const signedAssertion = (req, o = {}, who = idp) => signRoot(assertionXml(parts(req, o)), who);
const wrapped = (req, inner, o = {}) => responseXml({ inner, issuer: IDP, acs: acme.acs_url, inResponseTo: req.id, ...o });

describe('setting it up', () => {
  test('the addresses to give the provider come from the first save, and the set-up is shown back', async () => {
    const none = await as(ADMIN, '/sso/config');
    assert.equal(none.body.data.saml, null);
    assert.equal(none.body.data.saml_available, true);
    const draft = await as(ADMIN, '/sso/config', { method: 'PUT', body: { provider: 'saml', domains: 'acme.demo.com' } });
    assert.equal(draft.status, 200, draft.text);
    acme = draft.body.data.saml;
    assert.match(acme.entity_id, /^http:\/\/portal\.test\/api\/sso\/saml\/[0-9a-f]{32}$/);
    assert.equal(acme.acs_url, `${acme.entity_id}/acs`);
    // Okta refuses an underscore in the sign-on address.
    assert.ok(!acme.acs_url.includes('_'));
    // Switched on without what the provider gives is refused, field by field.
    const incomplete = await as(ADMIN, '/sso/config', { method: 'PUT', body: { provider: 'saml', domains: 'acme.demo.com', enabled: true } });
    assert.equal(incomplete.status, 422);
    for (const [field, value] of [['idp_sso_url', 'javascript:alert(1)'], ['idp_sso_url', 'ftp://x.example'], ['idp_cert', 'not a certificate'], ['idp_entity_id', 'a"b<c']]) {
      const bad = await as(ADMIN, '/sso/config', { method: 'PUT', body: { ...SAML, [field]: value } });
      assert.equal(bad.status, 422, `${field}=${value}: ${bad.text}`);
      assert.ok(bad.body.details?.[field], bad.text);
    }
    const small = makeIdentity(keys, 'small-key', { bits: 1024 });
    assert.equal((await as(ADMIN, '/sso/config', { method: 'PUT', body: { ...SAML, idp_cert: small.cert } })).status, 422);

    const saved = await as(ADMIN, '/sso/config', { method: 'PUT', body: SAML });
    assert.equal(saved.status, 200, saved.text);
    const d = saved.body.data;
    assert.equal(d.provider, 'saml');
    assert.equal(d.enabled, true);
    assert.equal(d.saml.entity_id, acme.entity_id, 'the addresses stay the same');
    assert.equal(d.certificates.length, 1);
    assert.equal(d.certificates[0].fingerprint, idp.fingerprint);
    assert.match(d.certificates[0].not_after, /^\d{4}-/);
    // Kept empty, so an older version reads this as not set up and people use passwords.
    const row = portal.inDb(`return db.prepare('SELECT issuer, client_id, client_secret, skip_mfa FROM tenant_sso WHERE tenant_id = 1').get()`);
    assert.deepEqual(row, { issuer: '', client_id: '', client_secret: '', skip_mfa: 0 });
    const { issuerFor } = await import('../src/lib/oidc.js');
    assert.throws(() => issuerFor({ provider: 'saml', issuer: '' }), (err) => err.status === 422);
  });

  test('our metadata is published at its address, and an unknown one is not found', async () => {
    const res = await fetch(`${portal.base}${pathOf(acme.metadata_url)}`);
    assert.equal(res.status, 200);
    const xml = await res.text();
    assert.ok(xml.includes(`entityID="${acme.entity_id}"`));
    assert.ok(xml.includes(`Location="${acme.acs_url}"`));
    assert.equal((await fetch(`${portal.base}/sso/saml/${'0'.repeat(32)}/metadata`)).status, 404);
    assert.equal((await fetch(`${portal.base}/sso/saml/not-hex/metadata`)).status, 404);
  });

  test('a plain user cannot read or change it, nor start a test', async () => {
    portal.inDb(`const b = (await import('bcryptjs')).default;
      db.prepare("INSERT INTO users (email, name, password_hash, role, tenant_id, reseller_id, personal_portal) VALUES ('plain.saml@acme.demo.com', 'Plain', ?, 'customer_user', 1, 1, 1)").run(b.hashSync('demo1234', 4)); return 1;`);
    assert.equal((await as('plain.saml@acme.demo.com', '/sso/config')).status, 403);
    assert.equal((await as('plain.saml@acme.demo.com', '/sso/config/test', { method: 'POST' })).status, 403);
    assert.equal((await as('plain.saml@acme.demo.com', '/sso/config', { method: 'PUT', body: SAML })).status, 403);
  });
});

describe('the request', () => {
  test('goes to the provider by redirect, with an ID that starts with an underscore and no name format', async () => {
    const req = await start();
    assert.ok(req.url.startsWith(`${SSO_URL}?`));
    assert.match(req.id, /^_[0-9a-f]{40}$/);
    assert.equal(req.acs, acme.acs_url);
    assert.equal(req.issuer, acme.entity_id);
    assert.ok(!/NameIDPolicy[^>]*Format=/.test(req.xml), 'no NameID format is asked for');
    assert.ok(!req.xml.includes('RequestedAuthnContext'));
    // login_hint is for Entra ID only.
    assert.equal(req.params.get('login_hint'), null);
    assert.match(req.relayState, /^[A-Za-z0-9_-]{40,}$/);
    assert.match(req.cookie, /^sso_bind=/);
  });
});

describe('the answer', () => {
  /** Each kind of answer, as the stand-in provider or an attacker makes it, and whether it may sign anybody in. */
  const CASES = [
    ['correct, the assertion signed', true, (req) => wrapped(req, signedAssertion(req))],
    ['correct, the assertion and the response signed', true, (req) => signRoot(wrapped(req, signedAssertion(req)), idp)],
    ['correct, with the XML declaration in front', true, (req) => `<?xml version="1.0" encoding="UTF-8"?>${wrapped(req, signedAssertion(req))}`],
    ['the address in an attribute, the NameID not one', true, (req) => wrapped(req, signedAssertion(req, { email: 'x7Hq0opaque', attributes: { 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress': ADMIN } }))],
    ['nothing signed', false, (req) => wrapped(req, assertionXml(parts(req)))],
    ['a signed assertion in an answer whose status is not Success', false, (req) => wrapped(req, signedAssertion(req)).replace('status:Success', 'status:Requester')],
    ['a signed assertion in an answer with no status', false, (req) => wrapped(req, signedAssertion(req)).replace(/<samlp:Status>[\s\S]*?<\/samlp:Status>/, '')],
    ['an unsigned assertion in a signed response', false, (req) => signRoot(wrapped(req, assertionXml(parts(req))), idp)],
    ['signed with a key the account did not give, its certificate in the message', false, (req) => wrapped(req, signedAssertion(req, {}, stranger))],
    ['the name changed after signing', false, (req) => wrapped(req, signedAssertion(req, { email: 'nobody.real@acme.demo.com' }).replace('nobody.real@acme.demo.com', ADMIN))],
    ['a forged assertion before the signed one', false, (req) => wrapped(req, assertionXml(parts(req)) + signedAssertion(req, { email: 'user@acme.demo.com' }))],
    ['a forged assertion after the signed one', false, (req) => wrapped(req, signedAssertion(req, { email: 'user@acme.demo.com' }) + assertionXml(parts(req)))],
    ['a forged assertion around the signed one', false, (req) => {
      const signed = signedAssertion(req, { email: 'user@acme.demo.com' });
      return wrapped(req, assertionXml(parts(req)).replace('<saml:Conditions', `<saml:Advice>${signed}</saml:Advice><saml:Conditions`));
    }],
    ['the signed assertion hidden in an Object of the signature', false, (req) => {
      const signed = signedAssertion(req, { email: 'user@acme.demo.com' });
      const id = /ID="([^"]+)"/.exec(signed)[1];
      const sig = /<ds:Signature[\s\S]*<\/ds:Signature>/.exec(signed)[0];
      const forged = assertionXml(parts(req, { id })).replace('</saml:Issuer>', `</saml:Issuer>${sig.replace('</ds:Signature>', `<ds:Object>${signed}</ds:Object></ds:Signature>`)}`);
      return wrapped(req, forged);
    }],
    ['the signed assertion in Extensions, a forged one with its ID in its place', false, (req) => {
      const signed = signedAssertion(req, { email: 'user@acme.demo.com' });
      const id = /ID="([^"]+)"/.exec(signed)[1];
      return wrapped(req, assertionXml(parts(req, { id })), { before: `<samlp:Extensions>${signed}</samlp:Extensions>` });
    }],
    ['the same ID twice', false, (req) => {
      const signed = signedAssertion(req, { email: 'user@acme.demo.com' });
      const id = /ID="([^"]+)"/.exec(signed)[1];
      return wrapped(req, assertionXml(parts(req, { id })), { after: `<saml:Foo xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">${signed}</saml:Foo>` });
    }],
    ['the whole signed response nested in a forged one', false, (req) => {
      const real = signRoot(wrapped(req, signedAssertion(req, { email: 'user@acme.demo.com' })), idp);
      return wrapped(req, assertionXml(parts(req)), { after: real });
    }],
    ['a signature over a different part of the message', false, (req) => {
      const signedResponse = signRoot(wrapped(req, assertionXml(parts(req))), idp);
      const sig = /<ds:Signature[\s\S]*?<\/ds:Signature>/.exec(signedResponse)[0];
      const moved = signedResponse.replace(sig, '');
      return moved.replace(/(<saml:Assertion[^>]*>\s*<saml:Issuer>[^<]*<\/saml:Issuer>)/, `$1${sig}`);
    }],
    ['for another audience', false, (req) => wrapped(req, signedAssertion(req, { audience: 'https://another-app.example/' }))],
    ['from another issuer', false, (req) => wrapped(req, signedAssertion(req, { issuer: 'https://sts.other-idp.example/' }))],
    ['expired', false, (req) => {
      const past = Date.now() - 30 * 60_000;
      return wrapped(req, signedAssertion(req, { now: past }), { now: past });
    }],
    ['not valid yet', false, (req) => {
      const later = Date.now() + 15 * 60_000;
      return wrapped(req, signedAssertion(req, { now: later }), { now: later });
    }],
    ['more than ten minutes old though not expired', false, (req) => wrapped(req, signedAssertion(req, { issueInstant: Date.now() - 15 * 60_000, notBefore: Date.now() - 16 * 60_000 }))],
    ['an answer to another request', false, (req) => wrapped(req, signedAssertion(req, { inResponseTo: '_someone-elses-request' }), { inResponseTo: '_someone-elses-request' })],
    ['the request ID only on the unsigned response', false, (req) => wrapped(req, signedAssertion(req, { inResponseTo: null }))],
    ['signed with RSA-SHA1', false, (req) => wrapped(req, signRoot(assertionXml(parts(req)), { ...idp, algorithm: RSA_SHA1 }))],
    ['a SHA-1 digest', false, (req) => wrapped(req, signRoot(assertionXml(parts(req)), { ...idp, digest: SHA1 }))],
    ['a comment inside the name', false, (req) => wrapped(req, signedAssertion(req, { nameIdRaw: 'admin@acme.demo.com<!---->.evil.example' }))],
    ['a comment inside the digest', false, (req) => wrapped(req, signedAssertion(req).replace(/(<ds:DigestValue>)/, '$1<!---->'))],
    // Put in after signing: a CDATA section's canonical form is its text, so the signature still holds.
    ['a CDATA section inside the name', false, (req) => wrapped(req, signedAssertion(req, { email: 'admin@acme.demo.com.evil.example' }).replace('admin@acme.demo.com.evil.example', 'admin@acme.demo.com<![CDATA[]]>.evil.example'))],
    ['a DOCTYPE', false, (req) => `<!DOCTYPE samlp:Response [<!ENTITY who "${ADMIN}">]>${wrapped(req, signedAssertion(req))}`],
    ['a processing instruction', false, (req) => wrapped(req, signedAssertion(req)).replace('<samlp:Status>', '<?evil x?><samlp:Status>')],
    ['signed for another recipient address', false, (req) => wrapped(req, signedAssertion(req, { recipient: 'https://another-app.example/acs' }))],
    ['a holder-of-key confirmation', false, (req) => wrapped(req, signedAssertion(req, { method: 'urn:oasis:names:tc:SAML:2.0:cm:holder-of-key' }))],
    ['a bearer and a holder-of-key confirmation', false, (req) => wrapped(req, signedAssertion(req, {
      confirmations: [
        { method: 'urn:oasis:names:tc:SAML:2.0:cm:bearer', recipient: acme.acs_url, inResponseTo: req.id, notOnOrAfter: Date.now() + 300_000 },
        { method: 'urn:oasis:names:tc:SAML:2.0:cm:holder-of-key', recipient: acme.acs_url, inResponseTo: req.id, notOnOrAfter: Date.now() + 300_000 },
      ],
    }))],
    ['an encrypted assertion', false, (req) => wrapped(req, '<saml:EncryptedAssertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"><xenc:EncryptedData xmlns:xenc="http://www.w3.org/2001/04/xmlenc#"/></saml:EncryptedAssertion>')],
    ['an encrypted assertion beside the signed one', false, (req) => wrapped(req, signedAssertion(req), { after: '<saml:EncryptedAssertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"><xenc:EncryptedData xmlns:xenc="http://www.w3.org/2001/04/xmlenc#"/></saml:EncryptedAssertion>' })],
    ['another element with the assertion\'s ID', false, (req) => {
      const signed = signedAssertion(req);
      const id = /ID="([^"]+)"/.exec(signed)[1];
      return wrapped(req, signed).replace('<samlp:Status>', `<samlp:Status ID="${id}">`);
    }],
    ['signed with RSA-SHA512', true, (req) => wrapped(req, signRoot(assertionXml(parts(req)), { ...idp, algorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha512', digest: 'http://www.w3.org/2001/04/xmlenc#sha512' }))],
    ['no statement that anybody signed in', false, (req) => wrapped(req, signedAssertion(req, { noAuthn: true }))],
    ['not well-formed', false, (req) => wrapped(req, signedAssertion(req)).replace('</samlp:Response>', '')],
  ];

  for (const [name, ok, make] of CASES) {
    test(`${ok ? 'signs in' : 'refused'}: ${name}`, async () => {
      const req = await start();
      const back = await post(acme.acs_url, { SAMLResponse: encode(make(req)), RelayState: req.relayState });
      assert.equal(back.status, 303, back.text);
      assert.match(back.location, /^\/login#/);
      if (ok) {
        assert.ok(back.hash.get('sso'), `${name}: ${back.location}`);
        const ex = await portal.call('/sso/exchange', { method: 'POST', body: { code: back.hash.get('sso') }, headers: { cookie: req.cookie } });
        assert.equal(ex.status, 200, ex.text);
        assert.equal(ex.body.user.email, ADMIN);
      } else {
        assert.equal(back.hash.get('sso'), null, `${name} signed somebody in`);
        assert.ok(['refused', 'expired', 'failed', 'no_email'].includes(back.hash.get('sso_error')), back.location);
      }
      // Only one of the fixed words: nothing of the message is in the address.
      assert.ok(/^\/login#(sso=[A-Za-z0-9_-]+|sso_error=[a-z_]+)$/.test(back.location), back.location);
    });
  }

  test('why an answer was refused goes to the server log, and never the assertion', async () => {
    const req = await start();
    const secretName = `log-check-${crypto.randomBytes(4).toString('hex')}@acme.demo.com`;
    await post(acme.acs_url, { SAMLResponse: encode(wrapped(req, signedAssertion(req, { email: secretName, audience: 'https://elsewhere.example/' }))), RelayState: req.relayState });
    const log = portal.output.join('');
    assert.match(log, /a SAML sign-in for account 1 was refused: .*audience/i);
    assert.ok(!log.includes(secretName), 'the assertion is not logged');
  });
});

describe('around the answer', () => {
  test('the sign-in is finished only in the browser that started it, and only once', async () => {
    const req = await start();
    const body = { SAMLResponse: encode(wrapped(req, signedAssertion(req))), RelayState: req.relayState };
    const back = await post(acme.acs_url, body);
    const code = back.hash.get('sso');
    assert.ok(code);
    // Somebody posting their own good answer into another person's browser
    // gets a code that is no use there.
    assert.equal((await portal.call('/sso/exchange', { method: 'POST', body: { code } })).status, 401);
    // The code is gone with that try, cookie or not.
    assert.equal((await portal.call('/sso/exchange', { method: 'POST', body: { code }, headers: { cookie: req.cookie } })).status, 401);
    // The same answer again: its sign-in was used.
    const again = await post(acme.acs_url, body);
    assert.equal(again.hash.get('sso_error'), 'expired');
  });

  test('a session comes of it, the same as after a password', async () => {
    const req = await start();
    const back = await post(acme.acs_url, { SAMLResponse: encode(wrapped(req, signedAssertion(req))), RelayState: req.relayState });
    const ex = await portal.call('/sso/exchange', { method: 'POST', body: { code: back.hash.get('sso') }, headers: { cookie: req.cookie } });
    assert.equal(ex.status, 200, ex.text);
    assert.equal((await portal.call('/auth/me', { token: ex.body.token })).status, 200);
    const logged = portal.inDb(`return db.prepare("SELECT detail FROM audit_log WHERE action = 'auth.login' ORDER BY id DESC LIMIT 1").get().detail`);
    assert.match(logged, /sso/);
  });

  test('an assertion is never taken twice, even under another sign-in', async () => {
    const req = await start();
    const id = `_${crypto.randomBytes(12).toString('hex')}`;
    const hash = crypto.createHash('sha256').update(`${IDP}\n${id}`).digest('hex');
    portal.inDb(`db.prepare("INSERT INTO saml_used (tenant_id, assertion_hash, expires_at) VALUES (1, ?, '2999-01-01T00:00:00.000Z')").run('${hash}'); return 1`);
    const back = await post(acme.acs_url, { SAMLResponse: encode(wrapped(req, signedAssertion(req, { id }))), RelayState: req.relayState });
    assert.equal(back.hash.get('sso_error'), 'expired');
    // And one that worked is remembered.
    const n = portal.inDb(`return db.prepare('SELECT count(*) AS n FROM saml_used WHERE tenant_id = 1').get().n`);
    assert.ok(n >= 3, `${n} used assertions remembered`);
  });

  test('no RelayState, or one never given, signs nobody in', async () => {
    const req = await start();
    const xml = encode(wrapped(req, signedAssertion(req)));
    assert.equal((await post(acme.acs_url, { SAMLResponse: xml })).hash.get('sso_error'), 'expired');
    assert.equal((await post(acme.acs_url, { SAMLResponse: xml, RelayState: 'made-up-state-value-0123456789abcdefghij' })).hash.get('sso_error'), 'expired');
    // Sign-in started from the provider's own page is not offered.
    assert.equal((await post(acme.acs_url, { SAMLResponse: encode(wrapped({ id: '' }, signedAssertion({ id: '' }, { inResponseTo: null }), { inResponseTo: null })) })).hash.get('sso_error'), 'expired');
  });

  test('an address outside the account\'s domains, or with no login there, gets nobody', async () => {
    let req = await start();
    let back = await post(acme.acs_url, { SAMLResponse: encode(wrapped(req, signedAssertion(req, { email: 'admin@sunrise.demo.com' }))), RelayState: req.relayState });
    assert.equal(back.hash.get('sso_error'), 'no_email');
    req = await start();
    back = await post(acme.acs_url, { SAMLResponse: encode(wrapped(req, signedAssertion(req, { email: 'nobody@acme.demo.com' }))), RelayState: req.relayState });
    assert.equal(back.hash.get('sso_error'), 'no_login');
    req = await start();
    back = await post(acme.acs_url, { SAMLResponse: encode(wrapped(req, signedAssertion(req, { noNameId: true }))), RelayState: req.relayState });
    assert.equal(back.hash.get('sso_error'), 'no_email');
  });

  test('the second step is asked for as after a password', async () => {
    portal.inDb(`db.prepare("UPDATE users SET mfa_enabled = 1, mfa_secret = 'JBSWY3DPEHPK3PXP' WHERE email = '${ADMIN}'").run(); return 1`);
    try {
      const req = await start();
      const back = await post(acme.acs_url, { SAMLResponse: encode(wrapped(req, signedAssertion(req))), RelayState: req.relayState });
      const ex = await portal.call('/sso/exchange', { method: 'POST', body: { code: back.hash.get('sso') }, headers: { cookie: req.cookie } });
      assert.equal(ex.body.mfa, 'required', ex.text);
    } finally {
      portal.inDb(`db.prepare("UPDATE users SET mfa_enabled = 0, mfa_secret = '' WHERE email = '${ADMIN}'").run(); return 1`);
    }
  });

  test('an answer for another account is refused at either door', async () => {
    // A second account with SAML of its own and its own provider.
    const sunrise = await as('admin@sunrise.demo.com', '/sso/config', {
      method: 'PUT',
      body: { provider: 'saml', domains: 'sunrise.demo.com', idp_entity_id: 'https://sts.sunrise-idp.example/', idp_sso_url: 'https://login.sunrise-idp.example/saml', idp_cert: sunriseIdp.cert, enabled: true },
    });
    assert.equal(sunrise.status, 200, sunrise.text);
    const theirs = sunrise.body.data.saml;
    assert.notEqual(theirs.entity_id, acme.entity_id);

    // Acme's good answer, with acme's sign-in, posted to sunrise's address.
    let req = await start();
    let back = await post(theirs.acs_url, { SAMLResponse: encode(wrapped(req, signedAssertion(req))), RelayState: req.relayState });
    assert.equal(back.hash.get('sso'), null);
    assert.equal(back.hash.get('sso_error'), 'expired');
    // ... and that sign-in is used up by it.
    back = await post(acme.acs_url, { SAMLResponse: encode(wrapped(req, signedAssertion(req))), RelayState: req.relayState });
    assert.equal(back.hash.get('sso_error'), 'expired');

    // Sunrise's provider vouching for acme's administrator at acme's door.
    req = await start();
    const forged = responseXml({
      inner: signRoot(assertionXml({ email: ADMIN, issuer: 'https://sts.sunrise-idp.example/', acs: acme.acs_url, audience: acme.entity_id, inResponseTo: req.id }), sunriseIdp),
      issuer: 'https://sts.sunrise-idp.example/', acs: acme.acs_url, inResponseTo: req.id,
    });
    back = await post(acme.acs_url, { SAMLResponse: encode(forged), RelayState: req.relayState });
    assert.equal(back.hash.get('sso_error'), 'refused');

    // Sunrise's sign-in used at acme's door, with an answer made for sunrise.
    const theirStart = await start('admin@sunrise.demo.com');
    const forSunrise = responseXml({
      inner: signRoot(assertionXml({ email: 'admin@sunrise.demo.com', issuer: 'https://sts.sunrise-idp.example/', acs: theirs.acs_url, audience: theirs.entity_id, inResponseTo: theirStart.id }), sunriseIdp),
      issuer: 'https://sts.sunrise-idp.example/', acs: theirs.acs_url, inResponseTo: theirStart.id,
    });
    back = await post(acme.acs_url, { SAMLResponse: encode(forSunrise), RelayState: theirStart.relayState });
    assert.equal(back.hash.get('sso_error'), 'expired');
    assert.equal((await as('admin@sunrise.demo.com', '/sso/config', { method: 'DELETE' })).status, 200);
  });

  test('a body larger than an answer can be is refused', async () => {
    const req = await start();
    const res = await fetch(`${portal.base}${pathOf(acme.acs_url)}`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ SAMLResponse: 'A'.repeat(300 * 1024), RelayState: req.relayState }).toString(),
    });
    assert.equal(res.status, 413);
    const big = await post(acme.acs_url, { SAMLResponse: encode(`<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol">${' '.repeat(190 * 1024)}</samlp:Response>`), RelayState: req.relayState });
    assert.ok(big.hash.get('sso_error'));
  });
});

describe('certificates', () => {
  test('a new one is added beside the old; either works until the old is removed', async () => {
    const res = await as(ADMIN, '/sso/config', { method: 'PUT', body: { ...SAML, idp_cert: rotated.cert } });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.body.data.certificates.map((c) => c.fingerprint), [idp.fingerprint, rotated.fingerprint]);
    for (const who of [idp, rotated]) {
      const req = await start();
      const back = await post(acme.acs_url, { SAMLResponse: encode(wrapped(req, signedAssertion(req, {}, who))), RelayState: req.relayState });
      assert.ok(back.hash.get('sso'), back.location);
    }
    const removed = await as(ADMIN, '/sso/config', { method: 'PUT', body: { provider: 'saml', domains: 'acme.demo.com', remove_certs: [idp.fingerprint], enabled: true } });
    assert.equal(removed.status, 200, removed.text);
    assert.deepEqual(removed.body.data.certificates.map((c) => c.fingerprint), [rotated.fingerprint]);
    const req = await start();
    const back = await post(acme.acs_url, { SAMLResponse: encode(wrapped(req, signedAssertion(req, {}, idp))), RelayState: req.relayState });
    assert.equal(back.hash.get('sso_error'), 'refused');
  });

  test('at most four', async () => {
    for (let i = 0; i < 3; i += 1) {
      const extra = makeIdentity(keys, `extra-${i}`);
      const res = await as(ADMIN, '/sso/config', { method: 'PUT', body: { ...SAML, idp_cert: extra.cert } });
      assert.equal(res.status, 200, res.text);
    }
    const fifth = makeIdentity(keys, 'fifth');
    assert.equal((await as(ADMIN, '/sso/config', { method: 'PUT', body: { ...SAML, idp_cert: fifth.cert } })).status, 422);
  });
});

describe('metadata', () => {
  test('from a file: the Entity ID, the sign-in address and the certificates are taken', async () => {
    const res = await as(ADMIN, '/sso/config', { method: 'PUT', body: { provider: 'saml', domains: 'acme.demo.com', idp_metadata: metadataOf(), enabled: true } });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.idp_entity_id, IDP);
    assert.equal(res.body.data.idp_sso_url, SSO_URL);
    assert.deepEqual(res.body.data.certificates.map((c) => c.fingerprint), [idp.fingerprint]);
    for (const bad of [`<!DOCTYPE x [<!ENTITY e "x">]>${metadataOf()}`, '<x/>', `<md:EntitiesDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata">${metadataOf().replace(/^<\?xml[^>]*>/, '')}${metadataOf({ entityId: 'https://two.example/' }).replace(/^<\?xml[^>]*>/, '')}</md:EntitiesDescriptor>`]) {
      assert.equal((await as(ADMIN, '/sso/config', { method: 'PUT', body: { provider: 'saml', domains: 'acme.demo.com', idp_metadata: bad } })).status, 422);
    }
  });

  test('from an address on a private network: never fetched on a live server', async () => {
    const saved = process.env.OIDC_ALLOW_HTTP_FOR_TESTS;
    delete process.env.OIDC_ALLOW_HTTP_FOR_TESTS;
    try {
      const { fetchMetadata } = await import('../src/lib/saml.js');
      for (const url of ['https://127.0.0.1/metadata', 'https://10.0.0.8/m', 'https://169.254.169.254/latest', 'https://[::1]/m', 'https://localhost/m', 'http://idp.example/m']) {
        await assert.rejects(fetchMetadata(url), (err) => err.status === 422, url);
      }
    } finally {
      process.env.OIDC_ALLOW_HTTP_FOR_TESTS = saved;
    }
  });

  test('from an address: fetched at once, then daily; a new certificate is added beside and the administrators told', async () => {
    setMetadata(metadataOf());
    const url = `http://127.0.0.1:${metadataPort}/federationmetadata.xml`;
    const res = await as(ADMIN, '/sso/config', { method: 'PUT', body: { provider: 'saml', domains: 'acme.demo.com', idp_metadata_url: url, enabled: true } });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.idp_metadata_url, url);
    assert.ok(res.body.data.idp_metadata_at);

    // The provider publishes its next certificate beside the current one.
    setMetadata(metadataOf({ certs: [idp.cert, rotated.cert] }));
    const sweep = (at) =>
      portal.inDb(`const { runSsoSweep } = await import('./src/routes/sso.js');
        const errs = []; console.error = (...a) => errs.push(a.join(' '));
        const { noticesSettled } = await import('./src/services/account-notices.js');
        await runSsoSweep({ now: ${at} }); await noticesSettled(); return errs`);
    sweep(Date.now()); // the same day: nothing fetched
    let certs = (await as(ADMIN, '/sso/config')).body.data.certificates;
    assert.equal(certs.length, 1);
    assert.deepEqual(sweep(Date.now() + 25 * 3600_000), []);
    certs = (await as(ADMIN, '/sso/config')).body.data.certificates;
    assert.deepEqual(certs.map((c) => c.fingerprint), [idp.fingerprint, rotated.fingerprint]);
    const told = allMail(outbox).filter((m) => /new certificate was added/i.test(String(m.subject)));
    assert.ok(told.length >= 1, 'the administrators are told of a new certificate');
    assert.ok(String(told[0].text).includes(rotated.fingerprint));

    // The old one goes from the metadata: kept a day, then dropped.
    setMetadata(metadataOf({ certs: [rotated.cert] }));
    sweep(Date.now() + 50 * 3600_000);
    certs = (await as(ADMIN, '/sso/config')).body.data.certificates;
    assert.equal(certs.length, 2);
    assert.ok(certs.find((c) => c.fingerprint === idp.fingerprint).gone_at);
    sweep(Date.now() + 75 * 3600_000);
    certs = (await as(ADMIN, '/sso/config')).body.data.certificates;
    assert.deepEqual(certs.map((c) => c.fingerprint), [rotated.fingerprint]);

    // A changed sign-in address is not taken: the administrators are asked.
    setMetadata(metadataOf({ certs: [rotated.cert], ssoUrl: 'https://evil.example/saml' }));
    sweep(Date.now() + 100 * 3600_000);
    const after = (await as(ADMIN, '/sso/config')).body.data;
    assert.equal(after.idp_sso_url, SSO_URL);
    assert.equal(after.metadata_note.sso_url, 'https://evil.example/saml');
    assert.ok(allMail(outbox).some((m) => /metadata changed/i.test(String(m.subject)) && String(m.text).includes('https://evil.example/saml')));

    // A metadata address that stops answering keeps the certificates.
    metadataServer.kill();
    sweep(Date.now() + 125 * 3600_000);
    assert.deepEqual((await as(ADMIN, '/sso/config')).body.data.certificates.map((c) => c.fingerprint), [rotated.fingerprint]);
  });

  test('the administrators are told 30, 7 and 1 days before the certificate runs out, once each', async () => {
    const soon = makeIdentity(keys, 'soon', { days: 40 });
    const res = await as(ADMIN, '/sso/config', { method: 'PUT', body: { ...SAML, idp_metadata_url: '', idp_cert: undefined, idp_metadata: metadataOf({ certs: [soon.cert] }) } });
    assert.equal(res.status, 200, res.text);
    const expiring = () => allMail(outbox).filter((m) => /about to expire/.test(String(m.subject)));
    const admins = portal.inDb(`return db.prepare("SELECT count(*) AS n FROM users WHERE tenant_id = 1 AND role = 'customer_admin' AND status = 'active'").get().n`);
    const at = (days) =>
      portal.inDb(`const { runSsoSweep } = await import('./src/routes/sso.js');
        const { noticesSettled } = await import('./src/services/account-notices.js');
        await runSsoSweep({ now: ${Date.now() + days * 86400_000} }); await noticesSettled(); return 1`);
    at(0);
    assert.equal(expiring().length, 0);
    at(11);
    assert.equal(expiring().length, admins);
    at(12);
    assert.equal(expiring().length, admins, 'not twice');
    at(34);
    at(39.5);
    assert.equal(expiring().length, admins * 3);
    assert.ok(String(expiring()[0].text).includes(soon.fingerprint));
  });
});

describe('test sign-in', () => {
  test('runs the real thing, signs nobody in, and shows what the provider sent', async () => {
    assert.equal((await as(ADMIN, '/sso/config', { method: 'PUT', body: { ...SAML, enabled: false, idp_metadata: metadataOf() } })).status, 200);
    const started = await as(ADMIN, '/sso/config/test', { method: 'POST' });
    assert.equal(started.status, 200, started.text);
    const req = readRequest(started.body.data.url);
    const exchanges = () => portal.inDb(`return db.prepare('SELECT count(*) AS n FROM sso_exchanges').get().n`);
    const before = exchanges();
    const res = await fetch(`${portal.base}${pathOf(acme.acs_url)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ SAMLResponse: encode(wrapped(req, signedAssertion(req, { email: 'nobody@acme.demo.com' }))), RelayState: req.relayState }).toString(),
    });
    assert.equal(res.status, 200);
    const page = await res.text();
    assert.match(page, /The test sign-in worked/);
    assert.ok(!page.includes('nobody@acme.demo.com'), 'nothing the provider sent is on the page');
    assert.equal(exchanges(), before, 'nobody signed in');
    const shown = (await as(ADMIN, '/sso/config')).body.data.last_test;
    assert.equal(shown.ok, true);
    assert.equal(shown.email, 'nobody@acme.demo.com');

    const again = readRequest((await as(ADMIN, '/sso/config/test', { method: 'POST' })).body.data.url);
    const failed = await fetch(`${portal.base}${pathOf(acme.acs_url)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ SAMLResponse: encode(wrapped(again, signedAssertion(again, { audience: 'https://wrong.example/' }))), RelayState: again.relayState }).toString(),
    });
    assert.match(await failed.text(), /did not work/);
    const problem = (await as(ADMIN, '/sso/config')).body.data.last_test;
    assert.equal(problem.ok, false);
    assert.match(problem.problem, /audience/i);
  });

  test('switched off, nobody signs in through it', async () => {
    const res = await portal.call(`/sso/start?email=${encodeURIComponent(ADMIN)}`);
    assert.equal(res.body.data.sso, false);
  });
});

describe('telling the account', () => {
  const ssoMail = () => allMail(outbox).filter((m) => /single sign-on/i.test(String(m.subject)) && /was (set up|changed|switched off)/.test(String(m.subject)));
  test('its reseller sets up SAML: every administrator is told who, the provider\'s host, and the certificate', async () => {
    const reseller = portal.inDb(`return db.prepare("SELECT email FROM staff WHERE role = 'reseller_admin' AND reseller_id = (SELECT reseller_id FROM tenants WHERE id = 1)").get()`);
    const before = ssoMail().length;
    const other = makeIdentity(keys, 'resellers-own');
    const res = await as(reseller.email, '/sso/config?tenantId=1', { method: 'PUT', body: { ...SAML, idp_metadata: undefined, idp_sso_url: 'https://login.resellers-own.example/saml', idp_cert: other.cert, enabled: true } });
    assert.equal(res.status, 200, res.text);
    for (let i = 0; i < 50 && ssoMail().length === before; i += 1) await new Promise((r) => setTimeout(r, 100));
    const sent = ssoMail().slice(before);
    assert.ok(sent.length >= 1);
    const text = String(sent[0].text);
    assert.ok(text.includes(reseller.email));
    assert.match(text, /Signs in through: +login\.resellers-own\.example/);
    assert.match(text, /Kind: +SAML/);
    assert.ok(text.includes(other.fingerprint.slice(0, 23)), 'the new certificate, by fingerprint');
    const detail = JSON.parse(portal.inDb(`return db.prepare("SELECT detail FROM audit_log WHERE action = 'sso.configured' ORDER BY id DESC LIMIT 1").get().detail`));
    assert.equal(detail.by_outside_the_account, true);
    assert.equal(detail.issuer_host, 'login.resellers-own.example');
    assert.ok(!JSON.stringify(detail).includes('BEGIN CERTIFICATE'));
  });

  test('a change names which settings changed, and never a value', async () => {
    const reseller = portal.inDb(`return db.prepare("SELECT email FROM staff WHERE role = 'reseller_admin' AND reseller_id = (SELECT reseller_id FROM tenants WHERE id = 1)").get()`);
    const other = makeIdentity(keys, 'resellers-next');
    const before = ssoMail().length;
    const res = await as(reseller.email, '/sso/config?tenantId=1', {
      method: 'PUT', body: { ...SAML, idp_metadata: undefined, idp_sso_url: 'https://login.resellers-next.example/saml', idp_cert: other.cert, email_attribute: 'mail', enabled: true },
    });
    assert.equal(res.status, 200, res.text);
    for (let i = 0; i < 50 && ssoMail().length === before; i += 1) await new Promise((r) => setTimeout(r, 100));
    const text = String(ssoMail().slice(before)[0]?.text ?? '');
    assert.match(text, /Changed: +provider's sign-in address, certificates, email attribute/);
    assert.doesNotMatch(text, /Changed:[^\n]*(email domains|client secret|Microsoft organization)/, 'only what changed');
    assert.ok(!text.includes('BEGIN CERTIFICATE') && !text.includes(bare(other.cert).slice(0, 40)), 'a certificate by its fingerprint only');
  });
});

describe('who may have it', () => {
  test('the operator can close it: set-up and sign-in stop, passwords work', async () => {
    assert.equal((await as(ADMIN, '/sso/config', { method: 'PUT', body: { ...SAML, idp_metadata: metadataOf() } })).status, 200);
    portal.inDb(`db.prepare("INSERT INTO platform_settings (key, value) VALUES ('directory_access', 'off') ON CONFLICT(key) DO UPDATE SET value = 'off'").run(); return 1`);
    try {
      assert.equal((await as(ADMIN, '/sso/config', { method: 'PUT', body: SAML })).status, 403);
      assert.equal((await as(ADMIN, '/sso/config')).body.data.saml_available, false);
      const start = await portal.call(`/sso/start?email=${encodeURIComponent(ADMIN)}`);
      assert.equal(start.status, 503);
      assert.match(start.body.error, /Use your password/);
      const pw = await portal.call('/auth/login', { method: 'POST', body: { email: ADMIN, password: 'demo1234' } });
      assert.equal(pw.status, 200);
    } finally {
      portal.inDb(`db.prepare("DELETE FROM platform_settings WHERE key = 'directory_access'").run(); return 1`);
    }
    assert.equal((await portal.call(`/sso/start?email=${encodeURIComponent(ADMIN)}`)).body.data.sso, true);
  });

  test('a superuser may set it up for the account, as for OpenID', async () => {
    const res = await as(SUPER, '/sso/config?tenantId=1', { method: 'PUT', body: { ...SAML, idp_metadata: metadataOf() } });
    assert.equal(res.status, 200, res.text);
  });
});

describe('without the SAML package', () => {
  // A server whose module loader cannot find the package, as after a
  // half-finished install.
  let broken;
  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'saml-missing-'));
    const hooks = path.join(dir, 'hooks.mjs');
    fs.writeFileSync(hooks, `export async function resolve(specifier, context, next) {
  if (specifier === '@node-saml/node-saml') throw Object.assign(new Error('Cannot find package @node-saml/node-saml'), { code: 'ERR_MODULE_NOT_FOUND' });
  return next(specifier, context);
}\n`);
    const register = path.join(dir, 'register.mjs');
    fs.writeFileSync(register, `import { register } from 'node:module';\nregister(${JSON.stringify(pathToFileURL(hooks).href)});\n`);
    broken = await demoPortal({ prefix: 'saml-missing-', env: { PUBLIC_BASE_URL: 'http://portal.test', NODE_OPTIONS: `--import=${pathToFileURL(register).href}` } });
    broken.inDb(`db.prepare("INSERT INTO tenant_sso (tenant_id, provider, domains, enabled, public_id, idp_entity_id, idp_sso_url, idp_certs) VALUES (1, 'saml', 'acme.demo.com', 1, '${'b'.repeat(32)}', '${IDP}', '${SSO_URL}', ?)").run(JSON.stringify([{ pem: ${JSON.stringify(idp.cert)} }])); return 1`);
  });
  after(() => broken?.stop());

  test('the server starts, passwords work, and SAML says it is not available', async () => {
    const pw = await broken.call('/auth/login', { method: 'POST', body: { email: ADMIN, password: 'demo1234' } });
    assert.equal(pw.status, 200, pw.text);
    const start = await broken.call(`/sso/start?email=${encodeURIComponent(ADMIN)}`);
    assert.equal(start.status, 503);
    assert.match(start.body.error, /not available.*Use your password/);
    const shown = await broken.call('/sso/config', { token: pw.body.token });
    assert.equal(shown.status, 200, shown.text);
    assert.equal(shown.body.data.saml_available, false);
    assert.equal((await broken.call('/sso/config', { method: 'PUT', token: pw.body.token, body: SAML })).status, 503);
    const acs = await fetch(`${broken.base}/sso/saml/${'b'.repeat(32)}/acs`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'SAMLResponse=PHg%2B&RelayState=x' });
    assert.equal(acs.status, 303);
    assert.match(broken.output.join(''), /SAML sign-in is not available: the SAML package could not be loaded/);
  });
});

describe('the package', () => {
  const lock = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'package-lock.json'), 'utf8')).packages;
  const at = (name) => lock[`node_modules/${name}`]?.version ?? '';
  const atLeast = (have, want) => {
    const a = have.split('.').map(Number);
    const b = want.split('.').map(Number);
    for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
    return true;
  };
  test('is pinned to one exact version, with no override', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8'));
    assert.match(pkg.dependencies['@node-saml/node-saml'], /^\d+\.\d+\.\d+$/);
    const root = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'package.json'), 'utf8'));
    assert.equal(root.overrides, undefined);
    assert.equal(pkg.overrides, undefined);
  });
  for (const [name, fixed, why] of [
    ['@node-saml/node-saml', '5.1.0', 'signature checks could be bypassed (CVE-2025-54419, CVE-2025-54369)'],
    ['xml-crypto', '6.0.1', 'signature checks could be bypassed through comments or several SignedInfo'],
    ['@xmldom/xmldom', '0.8.15', 'injection through DOCTYPE, processing instructions and malformed end tags'],
  ]) {
    test(`${name} is at least ${fixed} (${why})`, () => {
      assert.ok(at(name), `${name} is not installed`);
      assert.ok(atLeast(at(name), fixed), `${name} is ${at(name)}`);
    });
  }
  test('nothing it brings runs a script when it is installed', () => {
    const added = Object.entries(lock).filter(([k]) => /node_modules\/(@node-saml|xml-crypto|@xmldom|xml-encryption|xml2js|xmlbuilder|xpath|sax)/.test(k));
    assert.ok(added.length >= 5);
    for (const [name, entry] of added) assert.ok(!entry.hasInstallScript, `${name} runs an install script`);
  });
});
