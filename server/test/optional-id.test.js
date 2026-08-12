import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';

import { optionalId, parse } from '../src/lib/http.js';

/**
 * Nullable foreign keys arriving from a form.
 *
 * An unselected <select> submits '', and the obvious spelling --
 * z.coerce.number().nullable().optional() -- turns that into 0 rather than
 * null. 0 is a number, so it validates; `?? null` keeps it, because ?? only
 * replaces null and undefined; and the insert fails on a foreign key, three
 * layers away from the empty dropdown that caused it.
 *
 * It cannot happen on the demo database, where every list has options and
 * somebody always picks one. It happens on the first reseller created on a
 * fresh install, where the lists are empty and '' is all the form can send.
 */

const schema = z.object({ plan_id: optionalId() });

describe('a foreign key that may be left unset', () => {
  test('an empty dropdown becomes null, not zero', () => {
    // The whole bug in one assertion: 0 is what reaches the database and
    // there is no row with id 0.
    assert.equal(parse(schema, { plan_id: '' }).plan_id, null);
  });

  for (const [label, value] of [
    ['an absent field', undefined],
    ['an explicit null', null],
    ['a zero', 0],
    ['a zero as text', '0'],
  ]) {
    test(`${label} becomes null`, () => {
      assert.equal(parse(schema, { plan_id: value }).plan_id, null);
    });
  }

  test('a real choice is kept, as a number', () => {
    assert.equal(parse(schema, { plan_id: '7' }).plan_id, 7);
    assert.equal(parse(schema, { plan_id: 7 }).plan_id, 7);
  });

  test('a nonsense id is a 422 naming the field, not a constraint violation', () => {
    // Better to be refused by the API, which can say which field, than by
    // SQLite, which says "FOREIGN KEY constraint failed" and nothing else.
    for (const bad of ['abc', -1, 1.5]) {
      assert.throws(
        () => parse(schema, { plan_id: bad }),
        (err) => err.status === 422 && 'plan_id' in err.details,
        `${JSON.stringify(bad)} was accepted`,
      );
    }
  });
});
