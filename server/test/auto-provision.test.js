import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { autoProvisionPolycom, autoProvisionYealink, repeatMinutes } from '../src/lib/auto-provision.js';

/**
 * Telling a phone where to fetch from next time.
 *
 * A vendor cloud redirects a handset once; after that the phone uses whatever
 * it stored. So a config file that writes no server address produces a device
 * that provisions perfectly on the day it is installed and then never checks
 * again -- silently, with nothing to see but a "last fetched" date that stops
 * moving.
 *
 * The whole of the danger here is in the *empty* cases, which is why they are
 * most of this file. A parameter left out leaves the phone on what it already
 * had and is recoverable. A parameter written *blank* takes it away: the
 * handset stores an empty server address, asks nothing on every later boot,
 * and has already spent its one redirection at the vendor -- so it cannot be
 * reached again from here at all, only by hand at whatever site it was posted
 * to. That asymmetry is the reason these render to nothing rather than to a
 * value, and it is what the mutations below are aimed at.
 */

const URL_A = 'https://portal.example.com/prov/aaaabbbbccccddddeeeeffff00001111/';
const CREDS = { user: 'prov-acme', password: 'a-long-random-secret' };

describe('what gets written, and what deliberately does not', () => {
  test('a Yealink is told the address, the credential and to keep checking', () => {
    const out = autoProvisionYealink({ url: URL_A, ...CREDS });
    assert.match(out, /^static\.auto_provision\.server\.url = https:\/\/portal\.example\.com\/prov\//m);
    assert.match(out, /^static\.auto_provision\.server\.username = prov-acme$/m);
    assert.match(out, /^static\.auto_provision\.server\.password = a-long-random-secret$/m);
    // Without the repeat pair a phone re-reads only at boot, and a desk phone
    // may not be power-cycled for a year -- so an edit made here would reach
    // the handset at some unknowable future date, or never.
    assert.match(out, /^static\.auto_provision\.repeat\.enable = 1$/m);
    assert.match(out, /^static\.auto_provision\.repeat\.minutes = 1440$/m);
  });

  test('a Polycom gets the .set companion each parameter needs', () => {
    const out = autoProvisionPolycom({ url: URL_A, ...CREDS });
    // Not decoration. A device. parameter without its .set="1" is parsed and
    // then ignored, so a file carrying only the values reads as correct,
    // applies nothing, and leaves the phone exactly where it was.
    for (const name of ['serverName', 'user', 'password']) {
      assert.match(out, new RegExp(`device\\.prov\\.${name}="`));
      assert.match(out, new RegExp(`device\\.prov\\.${name}\\.set="1"`));
    }
  });

  test('a Polycom password is escaped for the attribute it lands in', () => {
    // A VVX that cannot parse its config file does not report a parse error:
    // it ignores the file and boots with what it had.
    const out = autoProvisionPolycom({ url: URL_A, user: 'u', password: 'a&b"c<d' });
    assert.match(out, /device\.prov\.password="a&amp;b&quot;c&lt;d"/);
    assert.doesNotMatch(out, /password="a&b"c/);
  });
});

describe('how often a phone comes back', () => {
  /**
   * The number behind "the phone is not picking up my change". A handset
   * re-reads at boot and then on this schedule, so one that fetched an hour
   * ago is not broken -- it is waiting, and nothing on any screen distinguishes
   * the two. An operator who edits often should be able to shorten the leash
   * without a release.
   */
  test('a day by default', () => {
    delete process.env.PROVISIONING_REPEAT_MINUTES;
    assert.equal(repeatMinutes(), 1440);
    assert.match(autoProvisionYealink({ url: URL_A, ...CREDS }), /repeat\.minutes = 1440$/m);
  });

  test('and whatever was asked for', () => {
    process.env.PROVISIONING_REPEAT_MINUTES = '15';
    assert.equal(repeatMinutes(), 15);
    assert.match(autoProvisionYealink({ url: URL_A, ...CREDS }), /repeat\.minutes = 15$/m);
    delete process.env.PROVISIONING_REPEAT_MINUTES;
  });

  test('nonsense falls back rather than writing it into a fleet', () => {
    // A phone told to re-read every zero minutes, or every NaN, is a phone
    // that either hammers the portal or stops checking -- and the value would
    // reach every handset before anybody noticed.
    for (const bad of ['0', '-5', 'soon', '']) {
      process.env.PROVISIONING_REPEAT_MINUTES = bad;
      assert.equal(repeatMinutes(), 1440, `accepted ${JSON.stringify(bad)}`);
    }
    delete process.env.PROVISIONING_REPEAT_MINUTES;
  });
});

describe('the address is written even when there is no credential', () => {
  /**
   * This block required a URL *and* a username *and* a password, and that was
   * wrong in the direction that produces the exact symptom it exists to
   * prevent.
   *
   * An account served through a window, or with "let phones fetch at any time"
   * switched on, has no provisioning credential at all -- and on those a phone
   * needs the address and nothing else. Demanding a password too meant the
   * block rendered empty, the file told the handset nothing about where to
   * fetch from, and a phone that had provisioned once never came back. From
   * every screen here that is indistinguishable from a phone sitting idle.
   *
   * Reported from a live deployment: always-available on, the phone fetching
   * once and then never again, and a reboot changing nothing.
   */
  for (const [what, args] of [
    ['no credential has ever been issued for the account', { url: URL_A, user: '', password: '' }],
    ['a username but no password', { url: URL_A, user: 'prov-acme', password: '' }],
    ['a password but no username', { url: URL_A, user: '', password: 'secret' }],
  ]) {
    test(`${what}: the phone is still told where to fetch from`, () => {
      const yealink = autoProvisionYealink(args);
      assert.match(yealink, /^static\.auto_provision\.server\.url = https:/m);
      // A half credential is no credential: writing a username with no
      // password would have the phone offer one it cannot complete.
      assert.doesNotMatch(yealink, /server\.username/);
      assert.doesNotMatch(yealink, /server\.password/);
      // And it still comes back on a schedule, which is the other half of not
      // provisioning exactly once.
      assert.match(yealink, /repeat\.enable = 1/);

      const polycom = autoProvisionPolycom(args);
      assert.match(polycom, /device\.prov\.serverName="https:/);
      assert.match(polycom, /device\.prov\.serverName\.set="1"/);
      assert.doesNotMatch(polycom, /device\.prov\.user=/);
      assert.doesNotMatch(polycom, /device\.prov\.password=/);
    });
  }

  test('and with a credential, all of it is written', () => {
    const out = autoProvisionYealink({ url: URL_A, ...CREDS });
    assert.match(out, /server\.url = https:/);
    assert.match(out, /server\.username = prov-acme/);
    assert.match(out, /server\.password = a-long-random-secret/);
  });
});

describe('nothing at all, rather than something blank', () => {
  /**
   * The address is the one that is never written empty. A parameter left out
   * leaves the phone on what it already had; a blank *address* takes it away --
   * the handset stores nothing, asks nowhere on every later boot, and has
   * already spent its one redirection at the vendor.
   */
  for (const [what, args] of [
    ['no provisioning URL, because PUBLIC_BASE_URL is unset', { url: '', ...CREDS }],
    ['nothing at all', {}],
  ]) {
    test(`${what}: Yealink`, () => assert.equal(autoProvisionYealink(args), ''));
    test(`${what}: Polycom`, () => assert.equal(autoProvisionPolycom(args), ''));
  }
});

describe('a template that asks for an address there is none of', () => {
  /**
   * The guard that stops a fleet being told to fetch from nowhere.
   *
   * `{{provisioning_url}}` is available to a hand-written template as a plain
   * value, and unlike the block above it cannot decline to render. So the file
   * is refused instead: a phone left on its old settings is recoverable, and
   * one that stored a blank address is not.
   */
  let db;
  let renderForDevice;
  let MODEL;

  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoprov-'));
    process.env.DB_PATH = path.join(dir, 'test.db');
    process.env.SECRET_KEY = 'k'.repeat(48);
    process.env.SIP_REGISTRAR_HOST = 'sip.example.com';
    // Deliberately unset: this is the deployment this guard exists for.
    delete process.env.PUBLIC_BASE_URL;

    const dbmod = await import('../src/db/index.js');
    db = dbmod.db;
    dbmod.migrate();
    ({ renderForDevice } = await import('../src/services/provisioning.js'));

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
    db.prepare(
      `INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,provisioning_token)
       VALUES (1,1,'Acme','acme','a.x','${'a'.repeat(32)}')`,
    ).run();
    db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (11,1,'1001','Dana')").run();
    MODEL = Number(
      db.prepare(
        `INSERT INTO phone_models (vendor,model,file_pattern,format,template)
         VALUES ('Yealink','T54W','{mac}.cfg','text','user = {{sip_username}}
static.auto_provision.server.url = {{provisioning_url}}')`,
      ).run().lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO devices (id,tenant_id,extension_id,label,mac_address,phone_model_id,
                            sip_username,sip_password)
       VALUES (1,1,11,'Dana desk','001565aabbcc',?,'acme-aa11bb','x')`,
    ).run(MODEL);
  });

  test('the file is refused rather than built with a blank address', () => {
    const res = renderForDevice(1);
    assert.ok(res.problems.length, 'a file was built telling the phone to fetch from nothing');
    assert.match(res.problems[0], /where to fetch from next time/);
    assert.match(res.problems[0], /PUBLIC_BASE_URL/);
    assert.equal(res.body, undefined);
  });

  test('and a template that does not ask for it is unaffected', () => {
    // The guard must be about what the template actually wants. Refusing every
    // file on a deployment with no PUBLIC_BASE_URL would take provisioning
    // away from the installer-window flow, which never needed one.
    db.prepare('UPDATE phone_models SET template = ? WHERE id = ?')
      .run('user = {{sip_username}}\n', MODEL);
    const res = renderForDevice(1);
    assert.deepEqual(res.problems, []);
    assert.match(res.body, /user = acme-aa11bb/);
  });

  test('with an address, it builds', () => {
    process.env.PUBLIC_BASE_URL = 'https://portal.example.com';
    db.prepare('UPDATE phone_models SET template = ? WHERE id = ?')
      .run('url = {{provisioning_url}}\n', MODEL);
    const res = renderForDevice(1);
    assert.deepEqual(res.problems, []);
    assert.match(res.body, /^url = https:\/\/portal\.example\.com\/prov\/a{32}\/$/m);
    delete process.env.PUBLIC_BASE_URL;
  });
});
