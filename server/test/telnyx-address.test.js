import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { toTelnyxAddress } from '../src/services/telnyx.js';

/**
 * The address payload sent to Telnyx for E911.
 *
 * Found by the live smoke test rather than by reasoning: an emergency address
 * with no suite was sending `extended_address: ""`, asking Telnyx to validate
 * a unit the customer deliberately left blank. Most emergency addresses have
 * no suite, so that is the common path, not the edge.
 */

const base = {
  street: '600 Congress Ave',
  city: 'Austin',
  state: 'TX',
  postal_code: '78701',
};

describe('the address payload for E911', () => {
  test('an address with no suite does not send an empty one', () => {
    const out = toTelnyxAddress(base);
    assert.ok(!('extended_address' in out), 'sent an empty extended_address');
    assert.equal(out.street_address, '600 Congress Ave');
  });

  test('a suite is sent when there is one', () => {
    assert.equal(toTelnyxAddress({ ...base, unit: 'Suite 1400' }).extended_address, 'Suite 1400');
  });

  test('blank names are left out rather than sent empty', () => {
    const out = toTelnyxAddress(base);
    for (const key of ['business_name', 'first_name', 'last_name']) {
      assert.ok(!(key in out), `sent an empty ${key}`);
    }
  });

  test('a company name is carried, and caller name stands in for it', () => {
    assert.equal(toTelnyxAddress({ ...base, company_name: 'Acme' }).business_name, 'Acme');
    assert.equal(toTelnyxAddress({ ...base, caller_name: 'Acme Support' }).business_name, 'Acme Support');
  });

  test('a missing required field is still sent, so Telnyx is the one to object', () => {
    // Dropping it here would send a different address than the one on file
    // and let an incomplete emergency record through quietly. An address
    // nobody can be found at is the whole failure this integration exists to
    // avoid.
    const out = toTelnyxAddress({ ...base, city: '' });
    assert.ok('locality' in out);
    assert.equal(out.locality, '');
  });

  test('the country defaults to US and is upper-cased', () => {
    assert.equal(toTelnyxAddress(base).country_code, 'US');
    assert.equal(toTelnyxAddress({ ...base, country: 'ca' }).country_code, 'CA');
  });
});
