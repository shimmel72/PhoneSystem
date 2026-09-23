import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { problemsIn, headlineFor, toastMessage, fieldLabel, fieldError } from '../../web/src/lib/errors.ts';

/**
 * What a person is told when a form is refused.
 *
 * The server has always said exactly which field was wrong and why. The
 * screen rendered `error.message`, which for every validation failure is the
 * string "Validation failed" -- so somebody who mistyped one address in a
 * form of fifteen fields was told that something, somewhere, was not
 * accepted, and left to go and find it.
 *
 * The payloads below are real: each one was produced by POSTing to the API
 * and copying what came back, rather than imagined from reading the schema.
 */

const apiError = (message, details) => Object.assign(new Error(message), { status: 422, details });

describe('telling somebody which field to fix', () => {
  test('every rejected field gets its own line', () => {
    // Straight from POST /api/resellers with a bad email and 150% discount.
    const problems = problemsIn(
      apiError('Validation failed', {
        name: 'Name is required',
        support_email: 'Invalid email',
        wholesale_discount_pct: 'Number must be less than or equal to 90',
      }),
    );
    assert.deepEqual(
      problems.map((p) => p.text),
      [
        'Name is required',
        'Support email must be a valid email address, like name@company.com',
        'Wholesale discount must be 90 or less',
      ],
    );
  });

  test('a schema that already names the field is not made to say it twice', () => {
    // "Company name — Company name is required" is how a form starts reading
    // like it was generated rather than written.
    const [only] = problemsIn(apiError('Validation failed', { name: 'Company name is required' }));
    assert.equal(only.text, 'Company name is required');
  });

  test('the headline says how many, instead of that something failed', () => {
    assert.equal(headlineFor(apiError('Validation failed', { a: 'Required' }), 1), 'One field needs attention:');
    assert.equal(
      headlineFor(apiError('Validation failed', { a: 'Required', b: 'Required' }), 2),
      '2 fields need attention:',
    );
  });

  test('an error that is not about fields is left exactly as the server wrote it', () => {
    // These are already sentences meant for a person -- rephrasing them would
    // lose information the server took trouble to provide.
    for (const message of [
      'The slug "acme" is already taken',
      '3 reseller(s) are still on this agreement',
      'Extension 1001 is set never to be recorded, so this call cannot be recorded either',
    ]) {
      const err = apiError(message, undefined);
      assert.equal(headlineFor(err, 0), message);
      assert.equal(toastMessage(err), message);
      assert.deepEqual(problemsIn(err), []);
    }
  });

  test('a toast names the fields rather than counting them', () => {
    // One line of room: "3 fields need attention" still leaves you hunting.
    assert.equal(
      toastMessage(apiError('Validation failed', { support_email: 'Invalid email' })),
      'Support email must be a valid email address, like name@company.com',
    );
    assert.equal(
      toastMessage(
        apiError('Validation failed', { name: 'Required', support_email: 'Invalid email', pin: 'Required' }),
      ),
      'Check Name, Support email and PIN',
    );
  });

  test('field names are read the way their label is, not the way the column is', () => {
    assert.equal(fieldLabel('support_email'), 'Support email');
    assert.equal(fieldLabel('e164'), 'Phone number');
    assert.equal(fieldLabel('pin'), 'PIN');
    assert.equal(fieldLabel('default_outbound_cid'), 'Outbound caller ID');
    // Units are an implementation detail of the column, not of the question
    // being asked.
    assert.equal(fieldLabel('monthly_price_cents'), 'Monthly price');
    assert.equal(fieldLabel('tax_pct'), 'Tax rate');
    // Nested paths name the leaf, which is the box on the screen.
    assert.equal(fieldLabel('items.0.quantity'), 'Quantity');
  });

  test('validator phrasing is rewritten, and anything unrecognised survives intact', () => {
    const cases = {
      'String must contain at least 8 character(s)': 'must be at least 8 characters long',
      'Expected number, received nan': 'must be a number',
      'Number must be greater than or equal to 0': 'must be 0 or more',
      Required: 'is required',
    };
    for (const [raw, expected] of Object.entries(cases)) {
      const [p] = problemsIn(apiError('Validation failed', { pin: raw }));
      assert.equal(p.text, `PIN ${expected}`, raw);
    }
    // A message the rewrites do not know is shown rather than swallowed.
    const [p] = problemsIn(apiError('Validation failed', { pin: 'must not be a birthday' }));
    assert.equal(p.text, 'PIN must not be a birthday');
  });

  test('the note under one field is that field\'s own detail, and nothing when there is none', () => {
    const err = apiError('Validation failed', { name: 'Name is required', email: 'Invalid email' });
    assert.equal(fieldError(err, 'name'), 'Name is required');
    assert.equal(fieldError(err, 'email'), 'Invalid email');
    assert.equal(fieldError(err, 'phone'), undefined);
    // A mutation's error is unknown until it arrives; none of these carry detail.
    assert.equal(fieldError(null, 'name'), undefined);
    assert.equal(fieldError(undefined, 'name'), undefined);
    assert.equal(fieldError(new Error('fetch failed'), 'name'), undefined);
  });

  test('an error carrying no detail still produces something sayable', () => {
    assert.equal(toastMessage(new Error('Network request failed')), 'Network request failed');
    assert.equal(toastMessage(null), 'Something went wrong');
    assert.deepEqual(problemsIn(null), []);
    assert.deepEqual(problemsIn(undefined), []);
  });
});
