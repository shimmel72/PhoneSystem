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
const { idleLimitFor } = await import('../src/lib/sessions.js');

const ENV_KEYS = ['IDLE_MINUTES', 'APP_IDLE_MINUTES', 'PHI_IDLE_MINUTES'];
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
