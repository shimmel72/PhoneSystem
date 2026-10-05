import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { slugify, uniqueSlug } from '../src/lib/slug.js';

/**
 * Slugs are made, not asked for.
 *
 * The slug names an account's SIP domain and its endpoints on the switch,
 * and the only property anybody needs from it is that it is distinct. The
 * forms used to ask for one and the server used to refuse a duplicate with
 * a 409, which turned "create a customer" into "invent a spelling of their
 * name nobody else has used". Now the name becomes the slug and a clash
 * becomes a number.
 */
describe('generated slugs', () => {
  test('the name becomes the slug', () => {
    assert.equal(uniqueSlug('Acme Manufacturing', () => false), 'acme-manufacturing');
    assert.equal(uniqueSlug("  O'Brien & Sons, LLC ", () => false), 'o-brien-sons-llc');
  });

  test('a clash is counted, not refused', () => {
    const taken = new Set(['acme', 'acme-2']);
    assert.equal(uniqueSlug('Acme', (s) => taken.has(s)), 'acme-3');
  });

  test('a name with nothing usable in it still gets a slug', () => {
    assert.equal(slugify('★★★'), '');
    assert.equal(uniqueSlug('★★★', () => false), 'account');
    assert.equal(uniqueSlug('★★★', () => false, { fallback: 'reseller' }), 'reseller');
    const taken = new Set(['account']);
    assert.equal(uniqueSlug('★★★', (s) => taken.has(s)), 'account-2');
  });

  test('a long name stays inside the column with its suffix', () => {
    const long = 'x'.repeat(80);
    const first = uniqueSlug(long, () => false);
    assert.equal(first.length, 48);
    const second = uniqueSlug(long, (s) => s === first);
    assert.ok(second.length <= 48, second);
    assert.match(second, /-2$/);
  });
});
