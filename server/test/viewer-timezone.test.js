import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * What zone a signed-in person reads times in.
 *
 * Every timestamp the API returns is UTC, and the portal rendered all of them
 * in whatever zone the browser happened to be in. That is right often enough
 * to hide how wrong it is the rest of the time: a technician in Denver
 * reading a Boston customer's call history sees times two hours off the ones
 * the customer is describing down the phone, and nothing on either screen
 * suggests the two disagree.
 *
 * The account's zone is the fallback rather than the device's, because on a
 * phone system that is the zone the calls happened in -- and it is the same
 * for everyone looking at the account, which is what lets two people talk
 * about one call. Somebody who wants their own says so.
 */

let db;
let auth;
let dir;

const meFor = (id, staff = false) =>
  auth.publicUser(
    staff
      ? { ...db.prepare('SELECT * FROM staff WHERE id=?').get(id), is_staff: true, tenant_id: null }
      : db.prepare('SELECT * FROM users WHERE id=?').get(id),
  );

describe('the zone a person reads times in', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vtz-'));
    process.env.DB_PATH = path.join(dir, 'v.db');
    delete process.env.PLATFORM_TIMEZONE;
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    auth = await import('../src/routes/auth.js');

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
    db.prepare(
      `INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,timezone)
       VALUES (1,1,'Boston Co','boston','b.x','America/New_York')`,
    ).run();
    db.prepare(
      `INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,timezone)
       VALUES (2,1,'Denver Co','denver','d.x','America/Denver')`,
    ).run();

    const person = db.prepare(
      `INSERT INTO users (id,email,name,password_hash,role,tenant_id,timezone)
       VALUES (?,?,?,'x','customer_admin',?,?)`,
    );
    person.run(1, 'a@boston.x', 'Follows account', 1, '');
    person.run(2, 'b@boston.x', 'Has own zone', 1, 'America/Los_Angeles');
    person.run(3, 'c@denver.x', 'Different account', 2, '');

    db.prepare(
      `INSERT INTO staff (id,email,name,password_hash,role,reseller_id,timezone)
       VALUES (1,'s@r.x','Reseller admin','x','reseller_admin',1,'')`,
    ).run();
    db.prepare(
      `INSERT INTO staff (id,email,name,password_hash,role,reseller_id,timezone)
       VALUES (2,'t@r.x','Travelling tech','x','reseller_tech',1,'America/Chicago')`,
    ).run();
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('with no setting of their own, a person follows their account', () => {
    // Not the device's zone. Two people looking at the same call log should
    // see the same times, or they cannot talk to each other about a call.
    assert.equal(meFor(1).timezone, 'America/New_York');
    assert.equal(meFor(3).timezone, 'America/Denver');
  });

  test('their own setting wins', () => {
    assert.equal(meFor(2).timezone, 'America/Los_Angeles');
  });

  test('the screen can tell "I chose this" from "my account is there"', () => {
    // Different answers, and only one of them is a thing somebody would think
    // to go and change -- so the payload carries both rather than making the
    // UI guess from whether the value matches the account.
    assert.equal(meFor(1).timezone_own, '');
    assert.equal(meFor(2).timezone_own, 'America/Los_Angeles');
  });

  test('staff have no account to follow and fall through to the platform', () => {
    // They are the people most likely to want their own, because they read
    // several accounts in several zones.
    assert.equal(meFor(1, true).timezone, 'America/New_York');
    assert.equal(meFor(2, true).timezone, 'America/Chicago');
  });

  test('the platform default is configurable', () => {
    process.env.PLATFORM_TIMEZONE = 'America/Los_Angeles';
    try {
      assert.equal(meFor(1, true).timezone, 'America/Los_Angeles');
      // ...and never overrides an account that has one.
      assert.equal(meFor(1).timezone, 'America/New_York');
    } finally {
      delete process.env.PLATFORM_TIMEZONE;
    }
  });

  test('the account zone travels with the user, so the UI can name it', () => {
    // The settings screen offers "follow the account — Eastern Time", which
    // it cannot write without knowing which zone that is.
    assert.equal(meFor(1).tenant.timezone, 'America/New_York');
  });

  test('an account with no zone set still resolves to something usable', () => {
    // A blank column would otherwise reach Intl as an empty timeZone and
    // throw inside every date on every screen.
    db.prepare("UPDATE tenants SET timezone='' WHERE id=2").run();
    assert.equal(meFor(3).timezone, 'America/New_York');
    db.prepare("UPDATE tenants SET timezone='America/Denver' WHERE id=2").run();
  });

  test('every zone the portal offers is one this machine can convert into', () => {
    // The picker's list and the server's validation have to agree, or a
    // person picks something from a dropdown and is told it is not a
    // timezone.
    const list = fs.readFileSync(
      path.join(import.meta.dirname, '..', '..', 'web', 'src', 'lib', 'timezones.ts'),
      'utf8',
    );
    const zones = [...list.matchAll(/'([A-Za-z_]+\/[A-Za-z_]+|UTC)'/g)].map((m) => m[1]);
    assert.ok(zones.length >= 8, `only found ${zones.length} zones in the picker list`);
    for (const zone of zones) {
      assert.doesNotThrow(
        () => new Intl.DateTimeFormat('en-US', { timeZone: zone }),
        `the picker offers ${zone}, which this machine cannot convert into`,
      );
    }
  });
});
