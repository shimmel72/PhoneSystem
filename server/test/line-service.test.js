import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { lineHasService } from '../src/lib/service.js';

/**
 * Whether a line can carry a call, which is not the same as whether it exists.
 *
 * ---------------------------------------------------------------------------
 * The failure this exists for
 *
 * A person's service is their login. Disable it and the pjsip renderer stops
 * emitting endpoints for their devices, so their handsets cannot REGISTER at
 * all, and the dialplan answers their number with the not-in-service prompt.
 *
 * The extension row is untouched by any of that. It still says 'active',
 * because nothing about the line changed -- only its holder did. So every
 * client that read `status` and believed it listed people who could not be
 * reached, and the app's directory did exactly that: a name somebody taps and
 * a call that reaches a recording.
 *
 * These assertions are the same rule the renderers spell out in SQL:
 *
 *   AND d.status = 'active'
 *   AND (d.user_id IS NULL OR (SELECT status FROM users u WHERE u.id = d.user_id) = 'active')
 *
 * Kept in step deliberately. If the switch and this disagree, one of them is
 * lying to somebody about whether a phone will ring.
 * ---------------------------------------------------------------------------
 */

describe('whether a line has service', () => {
  test('an active line held by an active login does', () => {
    assert.equal(lineHasService({ status: 'active', user_id: 7, user_status: 'active' }), true);
  });

  test('a disabled line does not, whoever holds it', () => {
    assert.equal(lineHasService({ status: 'disabled', user_id: 7, user_status: 'active' }), false);
  });

  test('an active line whose holder is disabled does not', () => {
    // The case the extension row cannot express, and the whole reason this
    // function exists rather than a `status === 'active'` at each call site.
    assert.equal(lineHasService({ status: 'active', user_id: 7, user_status: 'disabled' }), false);
  });

  test('a line nobody holds does', () => {
    // A lobby phone, a conference room, a ring group. These have no user by
    // design and the switch rings them for exactly that reason -- treating
    // "no holder" as "no service" would empty a directory of everything
    // shared.
    assert.equal(lineHasService({ status: 'active', user_id: null, user_status: null }), true);
  });

  test('a holder whose status did not come back is not assumed to be fine', () => {
    // A query that forgot to join users leaves user_status undefined while
    // user_id is set. Reading that as "in service" would restore the bug
    // silently the next time somebody writes a new query.
    assert.equal(lineHasService({ status: 'active', user_id: 7 }), false);
  });

  test('a line with nowhere to send the call is not in service', () => {
    // 'unassigned' is not a shared line, however much the row looks like one:
    // the dialplan generator renders Playback(ss-noservice) for it, so a
    // caller hears an intercept recording. Listing it invites a dead call --
    // the exact thing this function exists to prevent.
    assert.equal(
      lineHasService({ status: 'active', user_id: null, assigned_type: 'unassigned' }),
      false,
    );
  });

  test('a shared line that answers is still in service', () => {
    // The contrast that keeps the rule above honest. Both rows have no
    // holder; only one of them has nowhere to send the call.
    assert.equal(lineHasService({ status: 'active', user_id: null, assigned_type: 'user' }), true);
    // Absent is 'user' -- the column's own default, and what every row had
    // before it existed.
    assert.equal(lineHasService({ status: 'active', user_id: null }), true);
  });

  test('a ring group or menu is in service, holder or no holder', () => {
    // Named after what answers it rather than after anybody, and it answers.
    assert.equal(
      lineHasService({ status: 'active', user_id: null, assigned_type: 'ring_group' }),
      true,
    );
  });

  test('nothing at all is not in service', () => {
    assert.equal(lineHasService(null), false);
    assert.equal(lineHasService(undefined), false);
  });
});
