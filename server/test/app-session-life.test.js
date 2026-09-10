import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * How long a handset stays signed in, which is not how long a browser should.
 *
 * Both halves of this were one setting, and the phone got the browser's
 * answer: a twelve-hour token and, on a health account, a fifteen-minute idle
 * clock. A softphone signed out is not a degraded softphone, it is a phone
 * that does not ring -- and both of these were reached without anybody doing
 * anything, which is the worst way to lose calls because there is nothing to
 * notice.
 *
 * Asserted rather than described because the failure is invisible from the
 * app: the phone looks signed in until the moment somebody calls it.
 */

// Before importing anything that reaches for the database: these modules open
// the file named by DB_PATH at import time, and unset it means the real one.
process.env.DB_PATH = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-session-')),
  'sessions.db',
);

const { ttlFor, TOKEN_TTL, APP_TOKEN_TTL } = await import('../src/middleware/auth.js');
const { idleLimitFor, maxLifetimeFor, HANDSET_AUDIENCES } = await import(
  '../src/lib/sessions.js'
);

const ENV_KEYS = [
  'IDLE_MINUTES',
  'APP_IDLE_MINUTES',
  'PHI_IDLE_MINUTES',
  'SESSION_MAX_HOURS',
  'APP_SESSION_MAX_HOURS',
];
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe('how long a token lasts at each door', () => {
  test('a handset is not held to the portal a browser gets', () => {
    assert.notEqual(ttlFor('app'), ttlFor('portal'));
    assert.equal(ttlFor('portal'), TOKEN_TTL);
    assert.equal(ttlFor('app'), APP_TOKEN_TTL);
  });

  test('the portal keeps its short one', () => {
    assert.equal(TOKEN_TTL, '12h');
  });

  /**
   * Generous on purpose. The expiry is not what revokes a token here --
   * authenticate() re-reads the account and the session row on every request,
   * so revoking an install, disabling an account or changing a password all
   * land on the next call whatever the token had left.
   */
  test('a handset gets months rather than hours', () => {
    assert.match(APP_TOKEN_TTL, /^\d+d$/);
    assert.ok(Number(APP_TOKEN_TTL.replace('d', '')) >= 30);
  });

  /**
   * BOTH handset doors, which is the bug this test exists for. The softphone
   * signs in at /auth/mobile/login and gets audience 'mobile'; /auth/app/login
   * stamps 'app'. Covering only 'app' left the phone people actually carry on
   * the portal's twelve-hour clock, and nothing failed -- a shorter session
   * looks exactly like a working one right up until it ends.
   */
  test('covers the mobile door as well as the app one', () => {
    assert.equal(ttlFor('mobile'), APP_TOKEN_TTL);
    assert.equal(ttlFor('app'), APP_TOKEN_TTL);
  });

  test('anything that is not a handset is treated as the portal', () => {
    assert.equal(ttlFor('portal'), TOKEN_TTL);
    assert.equal(ttlFor(undefined), TOKEN_TTL);
    assert.equal(ttlFor('something-new'), TOKEN_TTL);
  });
});

describe('the ceiling an active session cannot dodge', () => {
  /**
   * The third mechanism, and the one that had the same bug as the other two.
   *
   * The idle clock asks whether a session was left alone; this asks how long
   * anybody may stay signed in on one authentication, and it ends a session
   * that is being used. So a handset held to the console's twelve hours is
   * signed out mid-shift no matter how many calls it takes -- and the setting
   * that was supposed to prevent that reads as generous while doing nothing,
   * because it was keyed on the door the phone does not come in by.
   */
  test('a handset gets months, at both doors', () => {
    assert.equal(maxLifetimeFor('app'), maxLifetimeFor('mobile'));
    assert.ok(maxLifetimeFor('mobile') >= 24 * 30, 'a phone should not be capped in hours');
  });

  test('the portal keeps its shift', () => {
    assert.equal(maxLifetimeFor('portal'), 12);
    assert.equal(maxLifetimeFor(undefined), 12);
    assert.equal(maxLifetimeFor('something-new'), 12);
  });

  test('and it is separately settable, without moving the portal', () => {
    process.env.APP_SESSION_MAX_HOURS = '48';
    assert.equal(maxLifetimeFor('mobile'), 48);
    assert.equal(maxLifetimeFor('portal'), 12);
  });
});

/**
 * The sweep, which exists because the same mistake has now been made three
 * times in three different functions.
 *
 * Each one was written for handsets, each was keyed on the string 'app', and
 * the softphone's sessions are stamped 'mobile' -- so each was correct-looking,
 * generous-sounding and inert. Testing the functions somebody remembered to
 * test is what let the second and third through.
 *
 * So this asserts the property rather than the cases: every policy that takes
 * an audience answers identically for every handset audience there is. A
 * fourth function keyed on one of them fails here the moment it is added to
 * the list, and a fifth audience added to HANDSET_AUDIENCES is covered without
 * anybody editing this.
 */
describe('every handset door is treated the same, everywhere', () => {
  const person = { tenant_id: null };
  const policies = [
    ['ttlFor', (audience) => ttlFor(audience)],
    ['idleLimitFor', (audience) => idleLimitFor(person, audience)],
    ['maxLifetimeFor', (audience) => maxLifetimeFor(audience)],
  ];

  test('the set is not empty, or this whole file proves nothing', () => {
    assert.ok(HANDSET_AUDIENCES.size >= 2);
    assert.ok(HANDSET_AUDIENCES.has('app'));
    assert.ok(HANDSET_AUDIENCES.has('mobile'));
  });

  for (const [name, call] of policies) {
    test(`${name} answers the same for every handset audience`, () => {
      const answers = [...HANDSET_AUDIENCES].map((audience) => [audience, call(audience)]);
      const [, first] = answers[0];
      for (const [audience, answer] of answers) {
        assert.deepEqual(
          answer,
          first,
          `${name}('${audience}') is ${JSON.stringify(answer)} but ` +
            `${name}('${answers[0][0]}') is ${JSON.stringify(first)} -- ` +
            'one handset door is being held to a different rule from another.',
        );
      }
    });

    test(`${name} still answers differently for the portal`, () => {
      // The other half: a sweep that passed because every audience got the
      // same answer would be asserting nothing at all.
      assert.notDeepEqual(call('portal'), call('mobile'));
    });
  }
});

describe('the idle clock, and who it runs for', () => {
  const person = { tenant_id: null };

  test('does not run for a handset, at either door', () => {
    assert.equal(idleLimitFor(person, 'app'), 0);
    assert.equal(idleLimitFor(person, 'mobile'), 0);
  });

  /**
   * The one that matters most. A deployment sets IDLE_MINUTES for its
   * administrators' consoles and has no intention of signing phones out; if
   * that number reached handsets, every phone in the estate would go quiet
   * after it and the setting gives no hint that it would.
   */
  test('a limit set for the consoles does not reach the phones', () => {
    process.env.IDLE_MINUTES = '15';
    assert.equal(idleLimitFor(person, 'portal'), 15);
    assert.equal(idleLimitFor(person, 'app'), 0);
    assert.equal(idleLimitFor(person, 'mobile'), 0);
  });

  test('runs for a handset only when asked for by name', () => {
    process.env.APP_IDLE_MINUTES = '60';
    assert.equal(idleLimitFor(person, 'app'), 60);
  });

  test('and asking for it on the phones does not change the consoles', () => {
    // 60 is the console default, and it is reached here by *not being
    // touched* rather than by APP_IDLE_MINUTES leaking across -- which is
    // what the assertion is for. Setting APP_IDLE_MINUTES to something other
    // than the portal default is what makes the two distinguishable.
    process.env.APP_IDLE_MINUTES = '45';
    assert.equal(idleLimitFor(person, 'app'), 45);
    assert.equal(idleLimitFor(person, 'portal'), 60);
  });

  test('still defaults to the portal when nobody says which door', () => {
    process.env.IDLE_MINUTES = '20';
    assert.equal(idleLimitFor(person), 20);
  });

  test('a nonsense value falls back rather than disabling the clock silently', () => {
    // This test's name only became true when the console default stopped
    // being zero. It used to assert that "soon" and "-5" both produced 0 --
    // which is what the name calls disabling the clock silently, and was
    // indistinguishable from the default. Now the fallback is a real limit,
    // so a typo in the env file loses the setting rather than the control.
    process.env.APP_IDLE_MINUTES = 'soon';
    assert.equal(idleLimitFor(person, 'app'), 0); // the phone default, and it is off on purpose
    process.env.IDLE_MINUTES = '-5';
    assert.equal(idleLimitFor(person, 'portal'), 60);
  });
});
