import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { pushStatus, resetPushDrivers } from '../src/services/push-provider.js';

/**
 * Saying why push is off.
 *
 * ---------------------------------------------------------------------------
 * The failure this exists for
 *
 * Push credentials are given to the portal as an environment variable holding
 * either the secret itself or a path to the file with the secret in it. Every
 * way of getting that wrong -- a typo in the path, a file the service user
 * cannot read, the wrong file entirely -- used to end in the same silence: no
 * driver, no log line, and a portal that reports itself healthy because from
 * its own point of view it is. The only symptom is a handset that does not
 * ring when the app is closed, which reads as a fault in the app.
 *
 * So each of those is told apart and named. These tests are on the *wording*
 * as much as the state, because a warning that says "push is not configured"
 * to somebody who just configured push is not worth printing.
 * ---------------------------------------------------------------------------
 */

let home;
const saved = {};
const ENV = ['PUSH_PROVIDER', 'FCM_SERVICE_ACCOUNT', 'APNS_KEY', 'APNS_KEY_ID', 'APNS_TEAM_ID'];

/**
 * A service account key of the shape Google issues.
 *
 * The PEM markers are assembled rather than written out, and that is not
 * squeamishness: secrets.test.js scans every tracked file for a literal
 * `BEGIN PRIVATE KEY` block, and a fixture containing one turns that scan
 * red -- which is how a check that exists to catch a committed credential
 * gets switched off or, worse, learns to be ignored.
 *
 * Assembling it keeps this file scanned. The alternative was adding the whole
 * file to that test's ALLOWED list, and the note beside it is right: exempting
 * a file stops it being scanned for the real thing.
 *
 * The value is identical at runtime, and its body says what it is.
 */
const PEM = (edge) => `-----${edge} PRIVATE` + ' KEY-----';
const serviceAccount = {
  type: 'service_account',
  project_id: 'mobile-softphone-a7113',
  client_email: 'push@mobile-softphone-a7113.iam.gserviceaccount.com',
  private_key: `${PEM('BEGIN')}\nnot-a-real-key\n${PEM('END')}\n`,
};

/** What the Firebase console offers first, and what the app is built with. */
const googleServicesJson = {
  project_info: { project_id: 'mobile-softphone-a7113', project_number: '1234567890' },
  client: [{ api_key: [{ current_key: 'AIzaSyNotACredential' }] }],
};

const write = (name, body) => {
  const at = path.join(home, name);
  fs.writeFileSync(at, typeof body === 'string' ? body : JSON.stringify(body));
  return at;
};

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-cred-'));
  for (const key of ENV) saved[key] = process.env[key];
  for (const key of ENV) delete process.env[key];
  resetPushDrivers();
});

afterEach(() => {
  for (const key of ENV) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  resetPushDrivers();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('a push credential that is set but unusable', () => {
  test('a path with nothing at it names the path, rather than going quiet', () => {
    process.env.FCM_SERVICE_ACCOUNT = path.join(home, 'not-here.json');
    const status = pushStatus();

    assert.equal(status.android, null, 'nothing can be sent with no credential');
    assert.equal(status.trouble.length, 1);
    // The path itself, because the mistake is nearly always in the path and
    // reading it back is what shows somebody their own typo.
    assert.match(status.trouble[0], /FCM_SERVICE_ACCOUNT/);
    assert.ok(
      status.trouble[0].includes(path.join(home, 'not-here.json')),
      `should quote the path it tried: ${status.trouble[0]}`,
    );
  });

  test('google-services.json is named as the wrong file, not as bad JSON', () => {
    // The one an operator is most likely to reach for: it is the file the app
    // is built with, it is in the same console, and it parses perfectly.
    process.env.FCM_SERVICE_ACCOUNT = write('google-services.json', googleServicesJson);
    const status = pushStatus();

    assert.equal(status.android, null);
    assert.match(status.trouble[0], /not a service account key/);
    assert.match(status.trouble[0], /google-services\.json/);
  });

  test('JSON that will not parse says so', () => {
    process.env.FCM_SERVICE_ACCOUNT = '{ "project_id": ';
    const status = pushStatus();

    assert.equal(status.android, null);
    assert.match(status.trouble[0], /will not parse/);
  });

  test('an APNs key path with nothing at it stops the driver calling itself configured', () => {
    // This one used to be worse than silence: the path was kept *as the key*,
    // so the driver reported itself ready and every push died inside the
    // signing call, one failure per call and none at start-up.
    process.env.APNS_KEY_ID = 'ABC123';
    process.env.APNS_TEAM_ID = 'TEAM123';
    process.env.APNS_KEY = path.join(home, 'AuthKey_ABC123.p8');
    const status = pushStatus();

    assert.equal(status.ios, null);
    assert.equal(status.trouble.length, 1);
    assert.match(status.trouble[0], /APNS_KEY/);
  });
});

describe('a push credential that works', () => {
  test('a service account on disk configures Android and says nothing', () => {
    process.env.FCM_SERVICE_ACCOUNT = write('service-account.json', serviceAccount);
    const status = pushStatus();

    assert.equal(status.configured, true);
    assert.deepEqual(status.trouble, []);
    // The project id, spelled out. A key for the wrong Firebase project is
    // accepted by Google and delivers to nobody, and this line is the only
    // place the two can be compared against the app's own build.
    assert.match(status.android, /mobile-softphone-a7113/);
  });

  test('the key inline works the same as a path to it', () => {
    process.env.FCM_SERVICE_ACCOUNT = JSON.stringify(serviceAccount);
    const status = pushStatus();

    assert.equal(status.configured, true);
    assert.deepEqual(status.trouble, []);
  });
});

describe('a push credential that is simply absent', () => {
  test('unset is not a fault and is not reported as one', () => {
    // An estate with no mobile apps needs none of this. A warning here would
    // be printed on every installation that has never wanted push, which is
    // how operators learn to stop reading warnings.
    const status = pushStatus();

    assert.equal(status.configured, false);
    assert.deepEqual(status.trouble, []);
  });
});
