import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { compareTxt, compareMx, compareCname, domainVerified, normalizeTxt } from '../../scripts/lib/dns-records.mjs';

/**
 * The comparison behind `telnyx-email.mjs --domain`.
 *
 * It used to report presence: a TXT under the right name was live whatever
 * it said. A deployment then had five live records and a domain Telnyx
 * called failed, and nothing on screen could say why. The two ways that
 * happens -- a DKIM key cut short by a DNS provider, a verification token
 * left over from creating the domain twice -- both resolve, so both need
 * the value compared, after the normalisation that makes comparing TXT
 * safe at all.
 */

const DKIM =
  'v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAj1k2wdbKmtyU6ixLMFzSW0MA9k+zwyCeWB9ipbvOS5' +
  '+IqFYTrk6V31w6JkHH0/fRJCmceXV863/q98TxW1Mkq/EYabcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ' +
  'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyzQIDAQAB';

describe('a TXT record, compared', () => {
  test('a long key handed back in pieces is the same key', () => {
    // node returns one array of strings per record; a 255-character split
    // is the resolver's business, not a difference.
    const chunks = [[DKIM.slice(0, 200), DKIM.slice(200)]];
    assert.equal(compareTxt(DKIM, chunks).state, 'live');
  });

  test('quotes, spacing and case are not part of the value', () => {
    assert.equal(normalizeTxt('"v=spf1 include:spf.telnyx.com ~all"'), 'v=spf1include:spf.telnyx.com~all');
    assert.equal(compareTxt('v=spf1 include:spf.telnyx.com ~all', [['v=SPF1  include:spf.telnyx.com ~all']]).state, 'live');
  });

  test('the right record among others at the same name is found', () => {
    const chunks = [['google-site-verification=abc'], ['v=spf1 include:spf.telnyx.com ~all'], ['telnyx-domain-verification=4776']];
    assert.equal(compareTxt('telnyx-domain-verification=4776', chunks).state, 'live');
    assert.equal(compareTxt('v=spf1 include:spf.telnyx.com ~all', chunks).state, 'live');
  });

  test('a key cut short is reported as differing, and as cut short', () => {
    const r = compareTxt(DKIM, [[DKIM.slice(0, 255)]]);
    assert.equal(r.state, 'differs');
    assert.equal(r.truncated, true);
  });

  test('a stale verification token is a difference, not an absence', () => {
    // The domain was created twice on the carrier's side and the DNS still
    // carries the first token. It resolves; it is wrong.
    const r = compareTxt('telnyx-domain-verification=new-token', [['telnyx-domain-verification=old-token']]);
    assert.equal(r.state, 'differs');
    assert.equal(r.truncated, false);
    assert.deepEqual(r.found, ['telnyx-domain-verification=old-token']);
  });

  test('an SPF that does not include the sender differs; an unrelated TXT is missing', () => {
    assert.equal(compareTxt('v=spf1 include:spf.telnyx.com ~all', [['v=spf1 include:_spf.google.com ~all']]).state, 'differs');
    assert.equal(compareTxt('v=spf1 include:spf.telnyx.com ~all', [['google-site-verification=abc']]).state, 'missing');
    assert.equal(compareTxt('v=spf1 include:spf.telnyx.com ~all', []).state, 'missing');
  });
});

describe('MX and CNAME, compared', () => {
  test('MX matches by host, ignoring priority, case and a trailing dot', () => {
    assert.equal(compareMx('mx.telnyx.com', [{ exchange: 'MX.telnyx.com.', priority: 10 }]).state, 'live');
    assert.equal(compareMx('mx.telnyx.com', [{ exchange: 'aspmx.l.google.com', priority: 1 }]).state, 'differs');
    assert.equal(compareMx('mx.telnyx.com', []).state, 'missing');
  });

  test('CNAME likewise', () => {
    assert.equal(compareCname('mail.telnyx.com', ['mail.telnyx.com.']).state, 'live');
    assert.equal(compareCname('mail.telnyx.com', ['elsewhere.example.com']).state, 'differs');
  });
});

describe("the carrier's word for the domain", () => {
  test('only the words that mean sending will work count as verified', () => {
    for (const s of ['verified', 'active', 'Verified', 'ok', 'success']) assert.equal(domainVerified(s), true, s);
    for (const s of ['failed', 'pending', 'unverified', 'not_verified', 'verification_failed', '', undefined]) {
      assert.equal(domainVerified(s), false, String(s));
    }
  });
});
