import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { weakPin, PIN_DIGITS } from '../src/lib/pins.js';

/**
 * Which voicemail PINs are refused, and why it is a list rather than a length.
 *
 * A mailbox answers from any phone in the world and app_voicemail has no
 * lockout -- a caller can keep trying for as long as the switch answers, and
 * nothing in Asterisk stops them or records that it happened. So the PIN is
 * the entire control.
 *
 * Four digits is ten thousand combinations, which sounds survivable and is
 * not: nobody guessing by hand starts at 0000 and counts. They try this list,
 * and it is a few dozen long. Refusing it is worth more than adding digits.
 */
describe('voicemail PIN strength', () => {
  test('the PINs everybody tries first are refused', () => {
    for (const pin of ['1234', '0000', '1111', '9999', '2580', '1212', '4321']) {
      assert.ok(weakPin(pin), `${pin} was allowed`);
    }
  });

  test('runs and repeats are refused however long', () => {
    for (const pin of ['3456', '87654', '555555', '234567']) {
      assert.ok(weakPin(pin), `${pin} was allowed`);
    }
  });

  test('the extension number is refused, because it is written on the phone', () => {
    assert.ok(weakPin('4071', { mailbox: '4071' }));
    // ...and is fine on a different mailbox, since it is only obvious on its own.
    assert.equal(weakPin('4071', { mailbox: '2200' }), null);
  });

  test('a PIN of the wrong shape is refused before anything else looks at it', () => {
    for (const pin of ['', '12', 'abcd', '12 34', '1234567890123']) {
      assert.ok(weakPin(pin), `${JSON.stringify(pin)} was allowed`);
    }
  });

  test('an ordinary PIN passes', () => {
    for (const pin of ['4071', '830592', '7392', '61048'] ) {
      assert.equal(weakPin(pin), null, `${pin} was refused`);
    }
  });

  test('a new mailbox gets six digits, not four', () => {
    // A hundred times the guessing for no cost to anybody: nobody memorises a
    // voicemail PIN they were assigned, they read it off the portal.
    assert.equal(PIN_DIGITS, 6);
  });
});
