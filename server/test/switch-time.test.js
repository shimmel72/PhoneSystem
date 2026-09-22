import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { switchTimeToUtc, switchZone } from '../src/lib/switch-time.js';

/**
 * The StartTime on an AMI Cdr event is the switch's local wall clock, and it
 * was stored as if it were UTC. Every call in Recents was hours out on a
 * switch set to a local zone; every voicemail, which carries an epoch, was
 * right.
 */
describe('a time the switch wrote', () => {
  test('is moved from the switch\'s zone to UTC, daylight saving included', () => {
    assert.equal(switchTimeToUtc('2026-01-15 09:00:00', { zone: 'America/New_York' }), '2026-01-15 14:00:00');
    assert.equal(switchTimeToUtc('2026-07-15 09:00:00', { zone: 'America/New_York' }), '2026-07-15 13:00:00');
    assert.equal(switchTimeToUtc('2026-07-15 09:00:00', { zone: 'Europe/Berlin' }), '2026-07-15 07:00:00');
  });

  test('is left alone on a switch whose clock is UTC', () => {
    assert.equal(switchTimeToUtc('2026-09-22 13:50:12', { zone: 'UTC' }), '2026-09-22 13:50:12');
  });

  test('settles the hour a clock change lands on', () => {
    // 01:30 on the morning US clocks fall back reads twice; the first reading
    // (EDT) is the one taken, and the point is that neither is hours out.
    const utc = switchTimeToUtc('2026-11-01 01:30:00', { zone: 'America/New_York' });
    assert.ok(utc === '2026-11-01 05:30:00' || utc === '2026-11-01 06:30:00', utc);
    // Spring forward: 02:30 does not exist. It lands on one side of the gap
    // or the other -- 01:30 EST or 03:30 EDT -- and either is minutes out,
    // where the bug this replaces was hours.
    const gap = switchTimeToUtc('2026-03-08 02:30:00', { zone: 'America/New_York' });
    assert.ok(gap === '2026-03-08 06:30:00' || gap === '2026-03-08 07:30:00', gap);
  });

  test('trusts a time that carries its own zone', () => {
    assert.equal(switchTimeToUtc('2026-09-22T13:50:12Z', { zone: 'America/New_York' }), '2026-09-22 13:50:12');
    assert.equal(switchTimeToUtc('2026-09-22T13:50:12+02:00', { zone: 'America/New_York' }), '2026-09-22 11:50:12');
  });

  test('uses this process\'s own zone when none is named', () => {
    // Whatever the zone, the local constructor and the conversion must agree.
    const local = new Date(2026, 8, 22, 13, 50, 12);
    assert.equal(switchTimeToUtc('2026-09-22 13:50:12', { zone: '' }), local.toISOString().replace('T', ' ').slice(0, 19));
  });

  test('stamps now for nothing, and for nonsense', () => {
    const now = () => new Date('2026-09-22T17:00:00Z');
    assert.equal(switchTimeToUtc('', { now }), '2026-09-22 17:00:00');
    assert.equal(switchTimeToUtc('yesterday-ish', { now }), '2026-09-22 17:00:00');
  });

  test('says which zone it is using', () => {
    assert.ok(switchZone().length > 0);
  });
});
