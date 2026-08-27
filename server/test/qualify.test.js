import assert from 'node:assert/strict';
import { describe, test, beforeEach } from 'node:test';

/**
 * How often the switch checks a handset is still there.
 *
 * Cheap on a desk phone and expensive on a mobile: the reply goes over a
 * cellular radio, and a radio does not answer a packet cheaply -- it leaves
 * idle and runs at power for seconds afterwards. Once a minute, all night, is
 * hours a day of radio awake to say "still here" about a phone in a pocket.
 *
 * The bounds are the point. Too low and this is the battery drain it exists to
 * avoid; too high and the switch stops noticing that a phone has gone, while
 * the app's own watchdog -- which is derived from this number -- waits three
 * times as long again before rebuilding.
 */

const ORIGINAL = { ...process.env };

async function sip() {
  return import(`../src/lib/sip.js?case=${Math.random().toString(36).slice(2)}`);
}

beforeEach(() => {
  delete process.env.MOBILE_QUALIFY_SECONDS;
  Object.assign(process.env, ORIGINAL);
  delete process.env.MOBILE_QUALIFY_SECONDS;
  delete process.env.MOBILE_REGISTER_SECONDS;
});

describe('how often an app is asked', () => {
  test('five minutes by default, not the one a desk phone gets', async () => {
    assert.equal((await sip()).appQualifySeconds(), 300);
  });

  test('an operator may choose their own', async () => {
    process.env.MOBILE_QUALIFY_SECONDS = '120';
    assert.equal((await sip()).appQualifySeconds(), 120);
  });

  /**
   * Below about a minute this stops being a liveness check and becomes the
   * thing it is meant to avoid.
   */
  test('never often enough to be the drain itself', async () => {
    for (const value of ['1', '5', '30', '-60']) {
      process.env.MOBILE_QUALIFY_SECONDS = value;
      assert.equal((await sip()).appQualifySeconds(), 60, `MOBILE_QUALIFY_SECONDS=${value}`);
    }
  });

  /** A switch that has not checked in ten minutes is not checking. */
  test('never rare enough to stop being a check', async () => {
    for (const value of ['900', '86400']) {
      process.env.MOBILE_QUALIFY_SECONDS = value;
      assert.equal((await sip()).appQualifySeconds(), 600, `MOBILE_QUALIFY_SECONDS=${value}`);
    }
  });

  test('nonsense falls back rather than writing NaN into pjsip.conf', async () => {
    for (const value of ['', 'often', 'true']) {
      process.env.MOBILE_QUALIFY_SECONDS = value;
      assert.equal((await sip()).appQualifySeconds(), 300, `MOBILE_QUALIFY_SECONDS=${value}`);
    }
  });

  test('is a whole number, because pjsip.conf takes seconds', async () => {
    process.env.MOBILE_QUALIFY_SECONDS = '90.7';
    assert.equal((await sip()).appQualifySeconds(), 91);
  });
});

/**
 * How long an app's registration lasts before it has to be renewed.
 *
 * The same cost as qualify and paid twice, because a renewal is a digest
 * challenge and then the real request. It was ten minutes when the
 * registration was the only way the switch could reach the app; with push in
 * front of the dial, a stale binding is recovered rather than fatal, so the
 * renewals can be an order of magnitude rarer than the calls they exist for.
 */
describe('how long an app stays registered for', () => {
  test('half an hour by default, so renewal is a quarter-hourly event', async () => {
    assert.equal((await sip()).appRegisterSeconds(), 1800);
  });

  test('an operator may choose their own', async () => {
    process.env.MOBILE_REGISTER_SECONDS = '900';
    assert.equal((await sip()).appRegisterSeconds(), 900);
  });

  test('an unset-looking value falls back rather than clamping to the floor', async () => {
    // `MOBILE_REGISTER_SECONDS=` is how people write "unset" in a .env file,
    // and Number('') is 0, which is finite. Without the check that reads as a
    // deliberate zero and clamps to the minimum -- turning a line somebody
    // meant to disable into the most expensive setting available.
    for (const value of ['', '   ', 'soon']) {
      process.env.MOBILE_REGISTER_SECONDS = value;
      assert.equal((await sip()).appRegisterSeconds(), 1800, `MOBILE_REGISTER_SECONDS=${value}`);
    }
  });

  test('is floored, because renewing every few seconds costs more than it buys', async () => {
    for (const value of ['1', '30', '-600']) {
      process.env.MOBILE_REGISTER_SECONDS = value;
      assert.equal((await sip()).appRegisterSeconds(), 60, `MOBILE_REGISTER_SECONDS=${value}`);
    }
  });

  test('is capped, because a binding nothing has confirmed for hours is trust', async () => {
    for (const value of ['7200', '86400']) {
      process.env.MOBILE_REGISTER_SECONDS = value;
      assert.equal((await sip()).appRegisterSeconds(), 3600, `MOBILE_REGISTER_SECONDS=${value}`);
    }
  });
});
