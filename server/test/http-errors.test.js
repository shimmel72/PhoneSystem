import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { HttpError, SERVER_FAILED, errorHandler } from '../src/lib/http.js';

/**
 * What the API says when something goes wrong.
 *
 * Two kinds of error reach the handler. One was raised on purpose, with a
 * status and a sentence somebody wrote for the person at the screen; its
 * words go out as they are. The other is a failure nobody planned -- the
 * database refusing a constraint, a driver throwing, a bug -- and its message
 * was written for the log: "UNIQUE constraint failed: dids.e164" names a
 * table and a column to a customer. That goes to the log in full and to the
 * response as one sentence that says the server failed and what to do.
 */

const answer = (err) => {
  const out = {};
  const res = {
    status(code) {
      out.status = code;
      return this;
    },
    json(body) {
      out.body = body;
    },
  };
  const quiet = console.error;
  console.error = () => {};
  try {
    errorHandler(err, { method: 'GET', originalUrl: '/api/test' }, res, () => {});
  } finally {
    console.error = quiet;
  }
  return out;
};

describe('an error the code raised on purpose keeps its words', () => {
  test('a 4xx with a sentence', () => {
    const { status, body } = answer(new HttpError(409, 'That number is already in use'));
    assert.equal(status, 409);
    assert.equal(body.error, 'That number is already in use');
  });

  test('a 5xx that was chosen -- a carrier not configured -- is still its own sentence', () => {
    const { status, body } = answer(new HttpError(503, 'No mail transport is configured on this platform'));
    assert.equal(status, 503);
    assert.equal(body.error, 'No mail transport is configured on this platform');
  });

  test('field detail rides along', () => {
    const { body } = answer(new HttpError(422, 'Validation failed', { name: 'Required' }));
    assert.deepEqual(body.details, { name: 'Required' });
  });
});

describe('an error nobody planned is not quoted to the person', () => {
  test('a database constraint is a 500 with the generic sentence', () => {
    const { status, body } = answer(new Error('UNIQUE constraint failed: dids.e164'));
    assert.equal(status, 500);
    assert.equal(body.error, SERVER_FAILED);
    assert.equal(body.details, undefined);
  });

  test('a fetch failure and a TypeError alike', () => {
    for (const err of [new TypeError('fetch failed'), Object.assign(new Error('x'), { details: { a: 'b' } })]) {
      const { status, body } = answer(err);
      assert.equal(status, 500);
      assert.equal(body.error, SERVER_FAILED);
      assert.equal(body.details, undefined, 'nothing internal rides along either');
    }
  });

  test('the sentence tells them what to do, and names nothing internal', () => {
    assert.match(SERVER_FAILED, /try again/i);
    assert.doesNotMatch(SERVER_FAILED, /internal|stack|constraint|sqlite/i);
  });
});
