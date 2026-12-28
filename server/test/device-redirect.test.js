import { test, describe, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import express from 'express';

/**
 * Telling the vendor's cloud about a handset without anybody remembering to.
 *
 * Registration used to be a button on the provisioning page. It worked, and it
 * was only ever pressed for phones added on the screen next to it -- so a
 * handset added as a resource, or one whose MAC was typed in a day later,
 * reached the customer's desk pointing at nothing. The phone comes up blank at
 * a site nobody here can reach, which is the failure this whole feature exists
 * to prevent.
 *
 * What is asserted here is the *decision*, not the vendor call: a recording
 * stub stands in for Yealink, so these can say what was sent, how often, and
 * what happened when it refused. The live call has no test and cannot have
 * one; it has the Test connection button instead.
 */

const ROOT = path.join(import.meta.dirname, '..');
let db;
let svc;
let FANVIL_AP_PASSWORD_MAX;
let encryptFor;
let stub;
let YEALINK;
let POLYCOM;

/**
 * A vendor that says what it was asked, and can be told to refuse.
 *
 * Recording every call rather than only the last is what lets the idempotence
 * claim be tested at all -- "registering twice is harmless" is unfalsifiable
 * against a stub that keeps one value.
 */
class RecordingVendor {
  constructor() {
    this.calls = [];
    this.fail = null;
  }

  get vendor() {
    return 'yealink';
  }

  async register(args) {
    this.calls.push({ op: 'register', ...args });
    if (this.fail) throw new Error(this.fail);
    return { ok: true };
  }

  async unregister(args) {
    this.calls.push({ op: 'unregister', ...args });
    if (this.fail) throw new Error(this.fail);
    return { ok: true };
  }

  async test() {
    return { ok: true };
  }

  registered(mac) {
    return this.calls.filter((c) => c.op === 'register' && c.mac === mac);
  }
}

const rowOf = (id) => db.prepare('SELECT * FROM devices WHERE id = ?').get(id);

/** A desk phone, by default a Yealink with a MAC -- the registrable case. */
let nextId = 100;
function makeDevice({ mac = '001565000001', model = YEALINK, kind = 'desk_phone', tenant = 1 } = {}) {
  const id = ++nextId;
  db.prepare(
    `INSERT INTO devices (id,tenant_id,extension_id,label,kind,mac_address,phone_model_id,
                          sip_username,sip_password)
     VALUES (?,?,11,'Phone',?,?,?,?,'x')`,
  ).run(id, tenant, kind, mac, model, `u-${id}`);
  return id;
}

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redirect-'));
  process.env.DB_PATH = path.join(dir, 'test.db');
  process.env.PUBLIC_BASE_URL = 'https://portal.example.com';
  process.env.SECRET_KEY = 'k'.repeat(48);

  const dbmod = await import('../src/db/index.js');
  db = dbmod.db;
  dbmod.migrate();
  svc = await import('../src/services/device-redirect.js');
  const provider = await import('../src/services/redirect-provider.js');
  ({ FANVIL_AP_PASSWORD_MAX } = provider);
  ({ encrypt: encryptFor } = await import('../src/lib/secrets.js'));

  stub = new RecordingVendor();
  provider.__setRedirectDriver(stub);

  db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
  db.prepare(
    `INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,provisioning_token)
     VALUES (1,1,'Acme','acme','a.x','tok-acme-0000000000000000')`,
  ).run();
  // A second account with no provisioning URL switched on: there is nowhere to
  // point a phone, and saying so is better than registering it at a 404.
  db.prepare(
    `INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,provisioning_token)
     VALUES (2,1,'Initech','initech','i.x','')`,
  ).run();
  db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (11,1,'1001','Dana')").run();
  // Ids are looked up, not pinned: migrate() seeds starter templates, so the
  // low ids are already taken and a fixture that assumes otherwise fails in
  // the before hook where nothing explains why.
  YEALINK = Number(
    db.prepare(`INSERT INTO phone_models (vendor,model,file_pattern,format,template)
                VALUES ('Yealink','T54W','{mac}.cfg','text','x')`).run().lastInsertRowid,
  );
  POLYCOM = Number(
    db.prepare(`INSERT INTO phone_models (vendor,model,file_pattern,format,template)
                VALUES ('Polycom','VVX450','{mac}.cfg','text','x')`).run().lastInsertRowid,
  );
  db.prepare(
    `INSERT INTO redirect_accounts (reseller_id,vendor,access_key_id,access_key,status)
     VALUES (1,'yealink','AK-test','key-test','ok')`,
  ).run();
});

beforeEach(() => {
  stub.calls = [];
  stub.fail = null;
});

describe('what gets registered, and what is left alone', () => {
  test('a Yealink with a MAC is registered, pointed at its account URL', async () => {
    const id = makeDevice({ mac: '001565aa0001' });
    const res = await svc.syncDeviceRedirect(id);

    assert.equal(res.ok, true);
    assert.equal(rowOf(id).redirect_status, 'registered');

    const [call] = stub.registered('001565aa0001');
    assert.ok(call, 'the vendor was told about this MAC');
    // The account's own URL, token and all. A phone sent to the wrong
    // account's URL is refused, and looks identical to one never registered.
    assert.equal(call.url, 'https://portal.example.com/prov/tok-acme-0000000000000000/');
    assert.equal(call.model, 'T54W');
  });

  test('every phone on an account is registered with the same credential', async () => {
    // Not a tidiness point -- it is the difference between one working phone
    // and all of them.
    //
    // Both Yealink clouds hold the HTTP credential on the RPS *server entry*,
    // and a server entry is one URL, which means one per account. Sending each
    // handset's own credential put the first phone's password on the shared
    // entry; every later phone was handed that password, presented it, and was
    // refused, because a fetch is checked against the row for the MAC that
    // asked. Redirected perfectly, and blank.
    const one = makeDevice({ mac: '001565a10001' });
    const two = makeDevice({ mac: '001565a10002' });
    await svc.syncDeviceRedirect(one);
    await svc.syncDeviceRedirect(two);

    const [a] = stub.registered('001565a10001');
    const [b] = stub.registered('001565a10002');
    assert.equal(a.user, b.user);
    assert.equal(a.password, b.password);

    // And it is the account's, not either handset's.
    const acme = db.prepare('SELECT * FROM tenants WHERE id = 1').get();
    assert.equal(a.user, acme.provisioning_user);
    assert.notEqual(a.user, db.prepare('SELECT * FROM devices WHERE id = ?').get(one).provisioning_user);
  });

  test('the serial number goes to the vendor with the MAC', async () => {
    // Yealink's RPS record identifies a handset by both. Storing the serial
    // and not sending it would be the worst of the options: the portal shows a
    // complete record and the vendor holds half of one.
    const id = makeDevice({ mac: '001565a20001' });
    db.prepare("UPDATE devices SET serial_number = 'SN-A20001' WHERE id = ?").run(id);
    await svc.syncDeviceRedirect(id);

    const [call] = stub.registered('001565a20001');
    assert.equal(call.serial, 'SN-A20001');
  });

  test('a vendor refusing for a missing serial says where the number lives', async () => {
    /**
     * Reported from a live deployment, once the duplicate fix let the add get
     * far enough to be judged on its contents: Yealink answered "the serial
     * number is empty" and that sentence went onto the row unchanged.
     *
     * It is accurate and it leads nowhere. It does not say the field is on the
     * device record in this portal, it does not say the number is printed on
     * the label underneath the phone, and it does not say that filling it in
     * is the whole of the fix because the sweep picks the row up again by
     * itself. Somebody reading it has a true statement and no next step.
     *
     * The vendor's own words are kept in front, because they are the thing to
     * quote at a supplier.
     */
    const id = makeDevice({ mac: '001565a2ffff' });
    stub.fail = 'the serial number is empty';
    await svc.syncDeviceRedirect(id);
    stub.fail = null;

    const row = rowOf(id);
    assert.equal(row.redirect_status, 'failed');
    assert.match(row.redirect_error, /^the serial number is empty/);
    assert.match(row.redirect_error, /label underneath the phone/);
    assert.match(row.redirect_error, /SN or Machine ID/);
    // And that nothing needs pressing afterwards.
    assert.match(row.redirect_error, /within the quarter hour/);
  });

  test('a refusal about anything else is left in the vendor\'s own words', async () => {
    // The translation is an addition for one specific, actionable refusal --
    // not a layer that rewrites everything a vendor says. "Device not found in
    // your account" is a conversation with a supplier and must arrive intact.
    const id = makeDevice({ mac: '001565a2fffe' });
    stub.fail = 'Device not found in your account';
    await svc.syncDeviceRedirect(id);
    stub.fail = null;

    assert.match(rowOf(id).redirect_error, /^Device not found in your account/);
    assert.doesNotMatch(rowOf(id).redirect_error, /label underneath/);
  });

  test('a device recorded before serials were collected still registers', async () => {
    // The upgrade case. Every handset that predates the field has an empty
    // serial, and the sweep is about to try all of them -- refusing those
    // would turn one new form field into an estate that stops provisioning.
    const id = makeDevice({ mac: '001565a20002' });
    const res = await svc.syncDeviceRedirect(id);

    assert.equal(res.ok, true);
    const [call] = stub.registered('001565a20002');
    assert.equal(call.serial, '');
  });

  test('the phone is given credentials to present, not registered without them', async () => {
    // The failure this prevents: a device registered with an empty password is
    // redirected correctly, asks for its file, and is refused -- which on
    // every screen looks exactly like a redirect that never happened.
    const id = makeDevice({ mac: '001565aa0002' });
    await svc.syncDeviceRedirect(id);

    const [call] = stub.registered('001565aa0002');
    assert.ok(call.user, 'a username was sent');
    assert.ok(call.password && call.password.length >= 16, 'a real password was sent');
    // The handset still gets one of its own as well -- it is what an installer
    // is given for a single phone, and it names the handset in the audit trail.
    assert.ok(rowOf(id).provisioning_user);
    assert.ok(rowOf(id).provisioning_password);
  });

  test('a softphone is not attempted, and is not recorded as failed', async () => {
    // Every app install in the estate would otherwise show as failed forever.
    //
    // Given a MAC on purpose, though a real app install has none: without one
    // this passes on the no-MAC rule and says nothing about the rule it is
    // named for -- which is what it did on the first run, and it went on
    // passing with the softphone check deleted.
    const id = makeDevice({ mac: '001565ee0001', kind: 'mobile' });
    const res = await svc.syncDeviceRedirect(id);

    assert.equal(res.attempted, false);
    assert.equal(stub.calls.length, 0);
    assert.equal(rowOf(id).redirect_status ?? '', '');
  });

  test('a phone with no MAC yet is not attempted', async () => {
    const id = makeDevice({ mac: '' });
    const res = await svc.syncDeviceRedirect(id);
    assert.equal(res.attempted, false);
    assert.match(res.reason, /MAC/);
    assert.equal(stub.calls.length, 0);
  });

  test('another make is refused by name, so the reason is actionable', async () => {
    const id = makeDevice({ mac: '0004f2000001', model: POLYCOM });
    const res = await svc.syncDeviceRedirect(id);
    assert.equal(res.attempted, false);
    assert.match(res.reason, /no Poly account/);
    assert.equal(stub.calls.length, 0);
    assert.equal(rowOf(id).redirect_status, '', 'and nothing is written on a phone that needs nothing');
  });

  test('an account with no provisioning URL is refused, and says so on the row', async () => {
    // A configuration problem, not a device problem: nothing on this account
    // can be registered until somebody switches the provisioning URL on. That
    // has to be recorded, or the phone reads as merely queued for ever and
    // the one setting that fixes every handset is named nowhere.
    const id = makeDevice({ mac: '001565aa0003', tenant: 2 });
    const res = await svc.syncDeviceRedirect(id);

    assert.equal(res.attempted, false);
    assert.equal(res.blocking, true);
    assert.match(res.reason, /provisioning URL/i);
    assert.equal(stub.calls.length, 0);

    const row = rowOf(id);
    assert.equal(row.redirect_status, 'blocked');
    assert.match(row.redirect_error, /provisioning URL/i);
  });

  test('a device that is simply not the sort we register stays silent', async () => {
    // The other half of the same rule, and the reason it is a rule. A Polycom
    // and an app install are in an ordinary state; recording a problem on
    // them would light up most of the estate and bury the accounts that
    // genuinely are misconfigured.
    for (const id of [
      makeDevice({ mac: '0004f2000009', model: POLYCOM }),
      makeDevice({ mac: '001565ee0009', kind: 'mobile' }),
      makeDevice({ mac: '' }),
    ]) {
      const res = await svc.syncDeviceRedirect(id);
      assert.equal(res.blocking, false, res.reason);
      assert.equal(rowOf(id).redirect_status ?? '', '');
    }
  });

  test('a blocked device is picked up again once the account is fixed', async () => {
    // Blocked is a waiting room, not a verdict. Nothing else revisits these,
    // so leaving them out of the sweep would mean switching the setting on
    // fixed nothing until each phone was edited by hand.
    const id = makeDevice({ mac: '001565aa0004', tenant: 2 });
    await svc.syncDeviceRedirect(id);
    assert.equal(rowOf(id).redirect_status, 'blocked');

    db.prepare("UPDATE tenants SET provisioning_token = 'tok-initech-000000000000' WHERE id = 2").run();
    await svc.sweepDeviceRedirects();
    assert.equal(rowOf(id).redirect_status, 'registered');
  });
});

describe('when the vendor will not play', () => {
  test('the failure is recorded in the vendor\'s own words', async () => {
    const id = makeDevice({ mac: '001565bb0001' });
    stub.fail = 'device not found in your account';
    const res = await svc.syncDeviceRedirect(id);

    assert.equal(res.ok, false);
    const row = rowOf(id);
    assert.equal(row.redirect_status, 'failed');
    // Kept verbatim: "register failed" sends somebody to the wrong place,
    // "device not found in your account" is a conversation with a supplier.
    assert.equal(row.redirect_error, 'device not found in your account');
  });

  test('it never throws, so the action that triggered it still succeeds', async () => {
    const id = makeDevice({ mac: '001565bb0002' });
    stub.fail = 'the cloud is on fire';
    // No rejection: adding a phone must work when a third party is down.
    await assert.doesNotReject(() => svc.syncDeviceRedirect(id));
  });

  /**
   * The account credential goes to a vendor's cloud, so it has to be something
   * every one of them will store.
   *
   * This minted twenty-four characters, and Fanvil's FDPS refuses anything over
   * twenty-two -- "apPassword exceeds maximum limit of 22" -- so no Fanvil on
   * any account could ever be registered. The length was written in code and
   * nothing asked what a vendor would take; our own stub stored whatever it was
   * handed, so every test passed and the limit existed only at Fanvil.
   */
  test('a freshly minted account credential is short enough for every cloud', async () => {
    db.prepare("UPDATE tenants SET provisioning_user = '', provisioning_password = '' WHERE id = 1").run();
    const { password, minted } = svc.ensureTenantCredentials(
      db.prepare('SELECT * FROM tenants WHERE id = 1').get(),
    );

    assert.equal(minted, true, 'this asserts nothing unless it minted one');
    assert.equal(password.length, svc.VENDOR_PASSWORD_MAX);
    assert.ok(
      password.length <= FANVIL_AP_PASSWORD_MAX,
      `${password.length} characters is more than Fanvil's ${FANVIL_AP_PASSWORD_MAX}`,
    );

    // Read back through the same path a registration uses, so an encrypt or
    // decrypt that changed the length would be caught here rather than at a
    // vendor.
    const again = svc.ensureTenantCredentials(db.prepare('SELECT * FROM tenants WHERE id = 1').get());
    assert.equal(again.minted, false);
    assert.equal(again.password, password);
  });

  /**
   * Re-minting has to produce a credential the vendor will actually take up.
   *
   * Neither cloud can edit one. Yealink matches a server entry on URL and
   * username and reuses it; FDPS can add and delete a group but not change one.
   * So a re-mint under the same username left the vendor handing out the old
   * password while the portal held a new one -- and Clear the account
   * credential, which is the documented fix for a bad credential, did not fix
   * it. A Yealink factory-reset a year later is sent a password this endpoint
   * no longer accepts, and comes up blank.
   */
  test('re-minting changes the username, so the vendor cannot reuse the old entry', async () => {
    const first = svc.ensureTenantCredentials(db.prepare('SELECT * FROM tenants WHERE id = 1').get());

    db.prepare("UPDATE tenants SET provisioning_user = '', provisioning_password = '' WHERE id = 1").run();
    const second = svc.ensureTenantCredentials(db.prepare('SELECT * FROM tenants WHERE id = 1').get());

    assert.notEqual(second.user, first.user, 'the vendor would match this to the old entry and reuse it');
    assert.notEqual(second.password, first.password);
    assert.match(second.user, /^prov-acme-/, 'still says which account it belongs to');
  });

  /**
   * And what a *working* phone uses, which is what decides whether re-minting
   * costs an outage.
   *
   * The account credential is only ever the first one: a cloud hands it over at
   * zero-touch, the phone fetches its file with it, and that file writes the
   * handset's *own* credential into the phone's provisioning settings. From the
   * second fetch onwards the account credential is not what it presents.
   *
   * Which is why replacing it does not break an estate that is already up --
   * the opposite of what I told somebody earlier today.
   */
  test('a phone that has provisioned once no longer depends on the account credential', async () => {
    const id = makeDevice({ mac: '001565cc0001' });
    await svc.syncDeviceRedirect(id);

    const prov = await import('../src/services/provisioning.js');
    const device = rowOf(id);
    const used = prov.provisioningCredential(device);
    const account = db.prepare('SELECT * FROM tenants WHERE id = 1').get();

    assert.equal(used.user, device.provisioning_user, 'the file should carry this handset’s own');
    assert.notEqual(used.user, account.provisioning_user);
    assert.ok(used.user, 'a registered phone must have been given its own credential');
  });

  /**
   * The account this shipped to: a credential minted at twenty-four characters,
   * which Fanvil's FDPS will not store.
   *
   * The portal used to stop and tell somebody to clear it by hand. That is an
   * instruction, it was wrong the first two times I wrote it down, and it is
   * work the portal can do itself -- so registering now replaces the credential
   * and carries on.
   */
  describe('an account still holding a credential no cloud will take', () => {
    const longOne = () => {
      db.prepare('UPDATE tenants SET provisioning_user = ?, provisioning_password = ? WHERE id = 1')
        .run('prov-acme', encryptFor('x'.repeat(24)));
    };

    test('registering replaces it instead of refusing', async () => {
      longOne();
      const id = makeDevice({ mac: '001565dd0001' });
      const res = await svc.syncDeviceRedirect(id);

      assert.equal(res.ok, true, `registration still failed: ${res.error ?? ''}`);
      assert.equal(res.credential_replaced, true);

      const account = db.prepare('SELECT * FROM tenants WHERE id = 1').get();
      const [call] = stub.registered('001565dd0001');
      assert.ok(call.password.length <= svc.VENDOR_PASSWORD_MAX);
      assert.equal(call.password.length, svc.VENDOR_PASSWORD_MAX);
      // The vendor was told the new one, not the one that was stored.
      assert.notEqual(call.password, 'x'.repeat(24));
      assert.equal(call.user, account.provisioning_user);
      // And the username changed, or the cloud would match the old entry and
      // go on handing out the password that could not be stored.
      assert.notEqual(call.user, 'prov-acme');
    });

    test('and says how many other phones need registering again', async () => {
      // Not an instruction to re-register everything: the number in front of
      // somebody is the work actually left. Their cloud entries hold the old
      // password, which only matters on a factory reset.
      longOne();
      const already = makeDevice({ mac: '001565dd0010' });
      await svc.syncDeviceRedirect(already);
      db.prepare("UPDATE devices SET redirect_status = 'registered' WHERE id = ?").run(already);

      longOne();
      const id = makeDevice({ mac: '001565dd0011' });
      const res = await svc.syncDeviceRedirect(id);

      assert.equal(res.credential_replaced, true);
      assert.ok(res.others_to_register >= 1, 'the phones already registered were not counted');
    });

    test('a replacement is kept even when the registration then fails', async () => {
      // unmint() clears a credential this call invented, so that a failure
      // leaves nothing behind. A *replacement* must not go down that path: the
      // old value is one no cloud would take, and clearing to nothing changes
      // how the whole account is served.
      longOne();
      const id = makeDevice({ mac: '001565dd0002' });
      stub.fail = 'the cloud is on fire';
      await svc.syncDeviceRedirect(id);

      const account = db.prepare('SELECT * FROM tenants WHERE id = 1').get();
      assert.ok(account.provisioning_user, 'the account was left with no credential at all');
      assert.notEqual(account.provisioning_user, 'prov-acme');
      const { password } = svc.ensureTenantCredentials(account);
      assert.equal(password.length, svc.VENDOR_PASSWORD_MAX);
    });

    test('a credential that already fits is left exactly as it is', async () => {
      // The other half. Replacing one that works would churn every account's
      // cloud entries on every registration, which is the runaway the username
      // match exists to prevent.
      const before = svc.ensureTenantCredentials(db.prepare('SELECT * FROM tenants WHERE id = 1').get());
      const after = svc.ensureTenantCredentials(db.prepare('SELECT * FROM tenants WHERE id = 1').get());
      assert.equal(after.user, before.user);
      assert.equal(after.password, before.password);
      assert.equal(after.replaced, undefined);
    });
  });

  test('a registration that failed leaves no credentials behind', async () => {
    // The account's credential is one per account, and the endpoint offers it
    // to every handset on it. Minting it and then failing to give it to the
    // vendor used to leave a password nobody holds sitting on the account --
    // off the back of a call that achieved nothing.
    db.prepare("UPDATE tenants SET provisioning_user = '', provisioning_password = '' WHERE id = 1").run();
    const id = makeDevice({ mac: '001565bb0009' });
    stub.fail = 'the cloud is on fire';
    await svc.syncDeviceRedirect(id);

    assert.equal(db.prepare('SELECT * FROM tenants WHERE id = 1').get().provisioning_user, '');
    assert.equal(rowOf(id).provisioning_user, '');
    assert.equal(rowOf(id).redirect_status, 'failed');
  });

  test('a credential the vendor already holds survives a later failure', async () => {
    // The other direction, and the one that matters more: clearing a
    // credential the cloud is already handing out would break every phone
    // that is working, to tidy up after a call that did not create it.
    stub.fail = null;
    const first = makeDevice({ mac: '001565bb000a' });
    await svc.syncDeviceRedirect(first);
    const held = db.prepare('SELECT * FROM tenants WHERE id = 1').get().provisioning_user;
    assert.ok(held);

    const second = makeDevice({ mac: '001565bb000b' });
    stub.fail = 'the cloud is on fire again';
    await svc.syncDeviceRedirect(second);

    assert.equal(db.prepare('SELECT * FROM tenants WHERE id = 1').get().provisioning_user, held);
    // And the handset that did register keeps its own.
    assert.ok(rowOf(first).provisioning_user);
  });

  test('the sweep retries what failed, and stops once it takes', async () => {
    const id = makeDevice({ mac: '001565bb0003' });
    stub.fail = 'temporary';
    await svc.syncDeviceRedirect(id);
    assert.equal(rowOf(id).redirect_status, 'failed');

    stub.fail = null;
    stub.calls = [];
    const first = await svc.sweepDeviceRedirects();
    assert.ok(first.registered >= 1);
    assert.equal(rowOf(id).redirect_status, 'registered');

    // And is not touched again: a registered device leaves the query, which is
    // what keeps a quarter-hourly sweep from being a standing load on the
    // vendor's API.
    stub.calls = [];
    await svc.sweepDeviceRedirects();
    assert.equal(stub.registered('001565bb0003').length, 0);
  });

  test('the sweep picks up devices that predate any of this', async () => {
    // redirect_status '' is the state of every row that existed before the
    // feature was written. These are exactly the ones that used to sit
    // unregistered forever, because nothing ever looked at them again.
    const id = makeDevice({ mac: '001565cc0001' });
    assert.equal(rowOf(id).redirect_status ?? '', '');
    await svc.sweepDeviceRedirects();
    assert.equal(rowOf(id).redirect_status, 'registered');
  });

  test('a phone in use that was set up by hand is not locked out of its own settings', async () => {
    // Registering makes a phone a password, and it is refused without it from
    // then on. This one asks with none, and nobody pressed anything. Behind
    // fifty the sweep can do nothing for, which used to keep it from ever
    // getting there.
    const others = [];
    for (let i = 0; i < 50; i += 1) others.push(makeDevice({ mac: `0004f25000${String(i).padStart(2, '0')}`, model: POLYCOM }));
    db.prepare(`UPDATE devices SET created_at = '2020-01-01 00:00:00' WHERE id IN (${others.join(',')})`).run();
    const inUse = makeDevice({ mac: '001565cc0010' });
    const stuck = makeDevice({ mac: '001565cc0011' });
    const failed = makeDevice({ mac: '001565cc0012' });
    const hasOne = makeDevice({ mac: '001565cc0013' });
    const fresh = makeDevice({ mac: '001565cc0014' });
    db.prepare(`UPDATE devices SET provisioned_at = datetime('now') WHERE id IN (${[inUse, stuck, failed, hasOne].join(',')})`).run();
    db.prepare("UPDATE devices SET redirect_status = 'blocked', redirect_error = 'no yealink API key is set up' WHERE id = ?").run(stuck);
    db.prepare("UPDATE devices SET redirect_status = 'failed', redirect_error = 'busy' WHERE id = ?").run(failed);
    db.prepare("UPDATE devices SET provisioning_user = 'u', provisioning_password = ? WHERE id = ?").run(encryptFor('its own'), hasOne);

    for (let pass = 0; pass < 3; pass += 1) await svc.sweepDeviceRedirects();
    for (const id of [inUse, stuck, failed]) {
      const d = rowOf(id);
      assert.equal(stub.registered(d.mac_address).length, 0, d.mac_address);
      assert.equal(d.provisioning_user, '', 'and it can fetch as it always did');
      assert.match(svc.heldFromSweep(d, 'yealink'), /presses Register/);
    }
    // What the row says is still true of it.
    assert.deepEqual([rowOf(stuck).redirect_status, rowOf(stuck).redirect_error], ['', '']);
    assert.equal(rowOf(failed).redirect_error, 'busy');
    // One that has a password already loses nothing, and a new one is the
    // reason there is a sweep.
    assert.equal(rowOf(hasOne).redirect_status, 'registered');
    assert.equal(rowOf(fresh).redirect_status, 'registered');

    // And a person who presses Register gets what they asked for.
    assert.equal((await svc.syncDeviceRedirect(inUse, { explicit: true })).ok, true);
    assert.ok(rowOf(inUse).provisioning_user);
    assert.equal(svc.heldFromSweep(rowOf(inUse), 'yealink'), '');
  });
});

describe('forgetting a MAC', () => {
  test('a deleted handset stops being pointed here', async () => {
    await svc.forgetDeviceRedirect({ tenantId: 1, vendor: 'yealink', mac: '001565dd0001' });
    const [call] = stub.calls;
    assert.equal(call.op, 'unregister');
    assert.equal(call.mac, '001565dd0001');
  });

  test('a vendor that refuses does not stop the portal removing its own record', async () => {
    stub.fail = 'no such device';
    const res = await svc.forgetDeviceRedirect({ tenantId: 1, vendor: 'yealink', mac: '001565dd0002' });
    // A stale pointer at the vendor is untidy. A portal that cannot delete a
    // row because a supplier said no is worse.
    assert.equal(res.ok, false);
  });

  test('nothing is sent for a make with no redirection service', async () => {
    await svc.forgetDeviceRedirect({ tenantId: 1, vendor: 'polycom', mac: '0004f2000002' });
    assert.equal(stub.calls.length, 0);
  });
});

describe('MACs that could not be forgotten yet', () => {
  /**
   * The part that used to be impossible. Unregistering happened inside the
   * delete and its failure was swallowed -- and it had to be, because a portal
   * that cannot remove its own record while a supplier is down is worse than a
   * stale pointer. But the device row was gone by then, so nothing remembered
   * the MAC and no retry could ever happen: the vendor went on redirecting a
   * handset the customer no longer has, permanently, with nothing anywhere
   * saying so.
   */
  // Scoped to one MAC rather than counting the whole table: these share a
  // database with the suites above, and a queue that is not empty for reasons
  // of their own is not this test's business.
  const pending = (mac) => db.prepare('SELECT * FROM redirect_orphans WHERE mac = ?').get(mac) ?? null;

  test('a refused unregister is kept, and drained later', async () => {
    stub.fail = 'vendor unavailable';
    await svc.forgetDeviceRedirect({ tenantId: 1, vendor: 'yealink', mac: '001565ff0001' });
    assert.equal(pending('001565ff0001')?.last_error, 'vendor unavailable');

    stub.fail = null;
    await svc.drainForgotten();
    assert.equal(pending('001565ff0001'), null);
  });

  test('a successful unregister leaves nothing behind', async () => {
    await svc.forgetDeviceRedirect({ tenantId: 1, vendor: 'yealink', mac: '001565ff0002' });
    assert.equal(pending('001565ff0002'), null);
  });

  test('a MAC back in service is dropped from the queue, not unregistered', async () => {
    // The race that would otherwise cost a customer a working phone: a handset
    // deleted while the vendor was down, then re-added and registered, then
    // unregistered by the drain moments later -- and every screen here would
    // go on saying it was registered.
    stub.fail = 'vendor unavailable';
    await svc.forgetDeviceRedirect({ tenantId: 1, vendor: 'yealink', mac: '001565ff0003' });
    assert.ok(pending('001565ff0003'));

    stub.fail = null;
    const id = makeDevice({ mac: '001565ff0003' });
    await svc.syncDeviceRedirect(id);
    assert.equal(pending('001565ff0003'), null, 'registering it again cleared the pending forget');

    stub.calls = [];
    await svc.drainForgotten();
    assert.equal(
      stub.calls.filter((c) => c.op === 'unregister').length,
      0,
      'the drain unregistered a MAC that is back in service',
    );
  });

  test('deleting a phone through the teardown helpers queues its MAC', async () => {
    // These run deep inside synchronous transactions -- deleting the person who
    // held the line -- so they cannot await the vendor. They queue instead, and
    // used to do nothing at all.
    const teardown = await import('../src/lib/line-teardown.js');
    db.prepare(
      `INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,account_kind)
       VALUES (900,'gone@a.x','Gone','x','customer_user',1,1,'phone')`,
    ).run();
    const id = makeDevice({ mac: '001565ff0004' });
    db.prepare('UPDATE devices SET user_id = 900 WHERE id = ?').run(id);

    teardown.deleteLinesHeldBy(900, 1);
    assert.equal(db.prepare('SELECT * FROM devices WHERE id = ?').get(id), undefined);
    assert.ok(pending('001565ff0004'), 'the deleted handset was left pointing here forever');
  });
});

/**
 * A vendor API address saved before addresses were checked.
 *
 * It is refused where it would be used -- the portal fetches from that
 * address with the account's key -- and the first way of refusing it was to
 * throw while the driver was being made. Nothing here expects that: the
 * functions below promise not to throw, and the sweep stopped at the same
 * device every quarter hour. It is refused by a driver that fails each call
 * instead, which is the failure all of this already knows how to record.
 */
describe('an account whose saved address is not the vendor\'s', () => {
  let provider;
  let asked;
  let realFetch;

  before(async () => {
    provider = await import('../src/services/redirect-provider.js');
  });

  beforeEach(() => {
    provider.__setRedirectDriver(null);
    db.prepare("UPDATE redirect_accounts SET base_url = 'https://169.254.169.254/latest/meta-data' WHERE vendor = 'yealink'").run();
    asked = [];
    realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      asked.push(String(url));
      throw new Error('nothing should have been fetched');
    };
  });

  const restore = () => {
    globalThis.fetch = realFetch;
    db.prepare("UPDATE redirect_accounts SET base_url = '' WHERE vendor = 'yealink'").run();
    provider.__setRedirectDriver(stub);
  };

  test('the driver is made, and refuses everything it is asked', async () => {
    try {
      const driver = provider.redirectDriver({ vendor: 'yealink', keyId: 'k', secret: 's', baseUrl: 'https://169.254.169.254' });
      assert.ok(driver instanceof provider.RefusedRedirect);
      assert.equal(driver.vendor, 'yealink');
      for (const call of ['register', 'unregister', 'checkMac', 'listDevices', 'listServers', 'listGroups', 'test']) {
        await assert.rejects(() => driver[call]({ mac: '001565aa0001' }), /cannot be used/, call);
      }
      assert.deepEqual(asked, []);
    } finally {
      restore();
    }
  });

  test('registering a phone fails on its row, in words that say why, and does not throw', async () => {
    try {
      const id = makeDevice({ mac: '001565ee0001' });
      const res = await svc.syncDeviceRedirect(id);
      assert.equal(res.attempted, true);
      assert.equal(res.ok, false);
      const row = rowOf(id);
      assert.equal(row.redirect_status, 'failed');
      assert.match(row.redirect_error, /saved vendor API address cannot be used/);
      assert.deepEqual(asked, [], 'the address was fetched from');
    } finally {
      restore();
    }
  });

  test('the sweep gets past it to every other device', async () => {
    try {
      const first = makeDevice({ mac: '001565ee0002' });
      const second = makeDevice({ mac: '001565ee0003' });
      const res = await svc.sweepDeviceRedirects({ limit: 500 });
      assert.ok(res.failed >= 2, `only ${res.failed} failed`);
      assert.equal(rowOf(first).redirect_status, 'failed');
      assert.equal(rowOf(second).redirect_status, 'failed');
      assert.deepEqual(asked, []);
    } finally {
      restore();
    }
    // And once the address is put right, the same sweep registers them.
    await svc.sweepDeviceRedirects({ limit: 500 });
    assert.ok(stub.registered('001565ee0002').length >= 1);
  });

  test('a deleted handset is still forgotten here, and queued for the vendor', async () => {
    try {
      const res = await svc.forgetDeviceRedirect({ tenantId: 1, vendor: 'yealink', mac: '001565ee0004' });
      assert.equal(res.attempted, true);
      assert.equal(res.ok, false);
      const queued = db.prepare("SELECT * FROM redirect_orphans WHERE mac = '001565ee0004'").get();
      assert.ok(queued, 'the MAC was not kept for later');
      assert.match(queued.last_error, /cannot be used/);
      assert.deepEqual(asked, []);
    } finally {
      restore();
    }
  });
});

/**
 * The queue of MACs waiting to be forgotten is shared by every account, and
 * worked fifty at a time.
 */
describe('a queue that some of cannot be forgotten', () => {
  const queued = (mac) => db.prepare('SELECT * FROM redirect_orphans WHERE mac = ?').get(mac) ?? null;
  const queue = (mac, age) =>
    db.prepare("INSERT INTO redirect_orphans (tenant_id, vendor, mac, created_at) VALUES (1, 'yealink', ?, datetime('now', ?))").run(mac, `-${age} minutes`);
  let unregister;

  beforeEach(() => {
    db.prepare('DELETE FROM redirect_orphans').run();
    unregister = stub.unregister;
  });

  const restore = () => {
    stub.unregister = unregister;
    db.prepare('DELETE FROM redirect_orphans').run();
  };

  test('the ones that fail do not keep the rest from ever being reached', async () => {
    // Oldest first, fifty at a time, took the same fifty every pass: a row
    // that fails stays the oldest. Anything queued after them waited for ever.
    try {
      for (let i = 0; i < 55; i++) queue(`0015650a${String(i).padStart(4, '0')}`, 1000 - i);
      queue('0015650b0001', 1);
      stub.unregister = async function refuse(args) {
        this.calls.push({ op: 'unregister', ...args });
        if (args.mac.startsWith('0015650a')) throw new Error('the vendor refuses this one');
        return { ok: true };
      };

      const first = await svc.drainForgotten();
      assert.equal(first.considered, 50);
      assert.equal(first.failed, 50);
      assert.ok(queued('0015650b0001'), 'not reached yet: fifty older ones were ahead of it');

      const second = await svc.drainForgotten();
      assert.equal(queued('0015650b0001'), null, 'the newer MAC was never reached');
      assert.equal(second.forgotten, 1);
      // And the five the first pass did not get to have had their turn too.
      assert.equal(db.prepare('SELECT count(*) AS n FROM redirect_orphans WHERE attempts = 0').get().n, 0);
    } finally {
      restore();
    }
  });

  test('a vendor that cannot be reached is asked once in a pass, not once for every MAC', async () => {
    // Each of these would wait out the same timeout to learn the same thing.
    try {
      for (let i = 0; i < 6; i++) queue(`0015650c${String(i).padStart(4, '0')}`, 100 - i);
      stub.unregister = async function down(args) {
        this.calls.push({ op: 'unregister', ...args });
        throw Object.assign(new Error('Could not reach Yealink: timed out'), { details: { retry: true } });
      };
      const res = await svc.drainForgotten();
      assert.equal(res.failed, 6);
      assert.equal(stub.calls.filter((c) => c.op === 'unregister').length, 1);
      // Every one of them is counted as tried, with the reason, so they take
      // their place behind what has been tried less.
      const rows = db.prepare("SELECT attempts, last_error FROM redirect_orphans WHERE mac LIKE '0015650c%'").all();
      assert.equal(rows.length, 6);
      for (const row of rows) {
        assert.equal(row.attempts, 1);
        assert.match(row.last_error, /Could not reach Yealink/);
      }
    } finally {
      restore();
    }
  });

  test('a vendor that answers no about one MAC is still asked about the next', async () => {
    try {
      queue('0015650d0001', 10);
      queue('0015650d0002', 9);
      stub.unregister = async function picky(args) {
        this.calls.push({ op: 'unregister', ...args });
        if (args.mac === '0015650d0001') throw new Error('no such device');
        return { ok: true };
      };
      const res = await svc.drainForgotten();
      assert.equal(res.failed, 1);
      assert.equal(res.forgotten, 1);
      assert.equal(queued('0015650d0002'), null);
    } finally {
      restore();
    }
  });

  test('an address that cannot be used is the account\'s trouble and nobody else\'s', async () => {
    // The refusing driver, for real: nothing is fetched, each of its MACs is
    // counted as tried, and the pass goes on.
    const provider = await import('../src/services/redirect-provider.js');
    const realFetch = globalThis.fetch;
    const asked = [];
    try {
      for (let i = 0; i < 4; i++) queue(`0015650e${String(i).padStart(4, '0')}`, 50 - i);
      provider.__setRedirectDriver(null);
      db.prepare("UPDATE redirect_accounts SET base_url = 'https://169.254.169.254/latest' WHERE vendor = 'yealink'").run();
      globalThis.fetch = async (url) => {
        asked.push(String(url));
        throw new Error('nothing should have been fetched');
      };
      const res = await svc.drainForgotten();
      assert.equal(res.failed, 4);
      assert.deepEqual(asked, []);
      assert.equal(db.prepare("SELECT count(*) AS n FROM redirect_orphans WHERE attempts = 1 AND last_error LIKE '%cannot be used%'").get().n, 4);
    } finally {
      globalThis.fetch = realFetch;
      db.prepare("UPDATE redirect_accounts SET base_url = '' WHERE vendor = 'yealink'").run();
      provider.__setRedirectDriver(stub);
      restore();
    }
  });
});

describe('a failed forget gets its turn again, whatever else is waiting', () => {
  // Least-tried first on its own starves the opposite end: while new rows
  // keep arriving a pass at a time, one that failed while its vendor was
  // down is never at the front again. Part of each pass is kept for whatever
  // has waited longest since it was last tried.
  const queued = (mac) => db.prepare('SELECT * FROM redirect_orphans WHERE mac = ?').get(mac) ?? null;
  const fresh = (mac) =>
    db.prepare("INSERT INTO redirect_orphans (tenant_id, vendor, mac) VALUES (1, 'yealink', ?)").run(mac);
  const failedBefore = (mac, attempts, minutesAgo) =>
    db.prepare(
      `INSERT INTO redirect_orphans (tenant_id, vendor, mac, attempts, last_error, tried_at, created_at)
       VALUES (1, 'yealink', ?, ?, 'the vendor was down', datetime('now', ?), datetime('now', '-3 days'))`,
    ).run(mac, attempts, `-${minutesAgo} minutes`);
  let unregister;

  beforeEach(() => {
    db.prepare('DELETE FROM redirect_orphans').run();
    unregister = stub.unregister;
  });
  const restore = () => {
    stub.unregister = unregister;
    db.prepare('DELETE FROM redirect_orphans').run();
  };

  test('an old one is reached while newer ones fill every pass', async () => {
    try {
      failedBefore('0015650f0001', 4, 600);
      // Enough new ones, every pass, to fill it several times over.
      let n = 0;
      const arrive = (count) => {
        for (let i = 0; i < count; i++) fresh(`0015651a${String(n++).padStart(4, '0')}`);
      };
      arrive(30);
      const first = await svc.drainForgotten({ limit: 10 });
      assert.equal(first.considered, 10);
      assert.equal(queued('0015650f0001'), null, 'the one that had failed never got another turn');
      // And it was a share of the pass, not the pass: the rest went to new ones.
      assert.equal(first.forgotten, 10);
    } finally {
      restore();
    }
  });

  test('the share goes round, not to the same ones each time', async () => {
    try {
      // Three that will go on failing, last tried at different times, behind
      // a steady arrival of new ones that work.
      failedBefore('0015650f0011', 9, 300);
      failedBefore('0015650f0012', 9, 200);
      failedBefore('0015650f0013', 9, 100);
      stub.unregister = async function stuck(args) {
        this.calls.push({ op: 'unregister', ...args });
        if (args.mac.startsWith('0015650f')) throw new Error('still refused');
        return { ok: true };
      };
      let n = 0;
      const tried = [];
      for (let pass = 0; pass < 3; pass++) {
        for (let i = 0; i < 12; i++) fresh(`0015651b${String(n++).padStart(4, '0')}`);
        const before = stub.calls.length;
        await svc.drainForgotten({ limit: 5 });
        tried.push(...stub.calls.slice(before).filter((c) => c.mac.startsWith('0015650f')).map((c) => c.mac));
        // SQLite's clock has one-second steps; what was tried in this pass has
        // to be later than what was tried in the last for the order to show.
        db.prepare("UPDATE redirect_orphans SET tried_at = datetime(tried_at, '-1 minute') WHERE tried_at IS NOT NULL").run();
      }
      // One of five each pass, and a different one each time, longest-waiting first.
      assert.deepEqual(tried, ['0015650f0011', '0015650f0012', '0015650f0013']);
      for (const mac of ['0015650f0011', '0015650f0012', '0015650f0013']) {
        assert.equal(queued(mac).attempts, 10);
        assert.ok(queued(mac).tried_at);
      }
    } finally {
      restore();
    }
  });

  test('a pass of one is still a pass', async () => {
    try {
      fresh('0015651c0001');
      const res = await svc.drainForgotten({ limit: 1 });
      assert.equal(res.forgotten, 1);
    } finally {
      restore();
    }
  });
});

describe('asking a vendor to stop pointing a MAC here', () => {
  const vendor = ({ unregister, checkMac }) => ({ unregister, ...(checkMac ? { checkMac } : {}) });
  const refuses = (message, details) => async () => {
    throw Object.assign(new Error(message), details ? { details } : {});
  };

  test('done is done', async () => {
    assert.equal(await svc.removeAtVendor(vendor({ unregister: async () => ({ ok: true }) }), '001565000001'), '');
  });

  test('a vendor that refuses because it does not have the MAC has nothing left to do', async () => {
    // The commonest refusal there is: the phone was never registered, or
    // somebody removed it in the vendor's own console.
    const asked = [];
    const driver = vendor({
      unregister: refuses('device not found in your account'),
      checkMac: async (mac) => {
        asked.push(mac);
        return { known: false, absent: true };
      },
    });
    assert.equal(await svc.removeAtVendor(driver, '001565000002'), '');
    assert.deepEqual(asked, ['001565000002']);
  });

  test('an answer that does not say either way is not the vendor saying no', async () => {
    // What a reply with the verdict missing comes out as: not known, and not
    // confirmed gone. Taking it for "gone" reported a failed removal as done.
    for (const answer of [{ known: false }, { known: false, absent: false }, { known: false, detail: {} }, {}]) {
      const driver = vendor({ unregister: refuses('the delete failed'), checkMac: async () => answer });
      assert.equal(await svc.removeAtVendor(driver, '001565000007'), 'the delete failed', JSON.stringify(answer));
    }
  });

  test('one that refuses and still has it has not removed it, and the reason is the vendor\'s', async () => {
    const driver = vendor({ unregister: refuses('insufficient permission'), checkMac: async () => ({ known: true }) });
    assert.equal(await svc.removeAtVendor(driver, '001565000003'), 'insufficient permission');
  });

  test('one that cannot be reached is not asked a second question', async () => {
    let asked = 0;
    const driver = vendor({
      unregister: refuses('Could not reach Yealink: timed out', { retry: true }),
      checkMac: async () => {
        asked += 1;
        return { known: false };
      },
    });
    assert.match(await svc.removeAtVendor(driver, '001565000004'), /Could not reach Yealink/);
    assert.equal(asked, 0);
  });

  test('and a second question that fails settles nothing', async () => {
    const driver = vendor({ unregister: refuses('server error'), checkMac: refuses('server error') });
    assert.equal(await svc.removeAtVendor(driver, '001565000005'), 'server error');
    // Nor does a vendor with no way of being asked.
    assert.equal(await svc.removeAtVendor(vendor({ unregister: refuses('no') }), '001565000006'), 'no');
  });
});


describe('a redirect somebody removed on purpose', () => {
  /**
   * Removal used to put the row back to '' -- which is also the state of a
   * phone nobody has registered yet, and the sweep exists to register exactly
   * those. So "stop pointing this handset here" lasted until the next pass, a
   * quarter of an hour at most, and then the vendor was sending it here again
   * with nothing on any screen saying it had ever been asked not to.
   *
   * It is a state of its own now, and these pin the two halves of that: the
   * automatic paths leave it alone, and a person asking is what ends it.
   *
   * The vendor is asked by the route, before any of this, and a vendor that
   * refuses leaves the row as it was -- see the route's own tests. What is
   * here is what happens to a row once it has been marked.
   */
  const pending = (mac) => db.prepare('SELECT * FROM redirect_orphans WHERE mac = ?').get(mac) ?? null;
  const unregistered = (mac) => stub.calls.filter((c) => c.op === 'unregister' && c.mac === mac);

  /** A phone that was registered and then had its redirect taken away. */
  async function removed(mac) {
    const id = makeDevice({ mac });
    await svc.syncDeviceRedirect(id);
    assert.equal(rowOf(id).redirect_status, 'registered');
    svc.markRedirectRemoved(id);
    stub.calls = [];
    return id;
  }

  test('the row says removed rather than never attempted, and when', async () => {
    const id = await removed('001565ab0001');

    const row = rowOf(id);
    assert.equal(row.redirect_status, svc.REDIRECT_REMOVED);
    assert.equal(row.redirect_error, '');
    // When, because "removed" with no date is the first thing somebody asks.
    assert.ok(row.redirect_at);
  });

  test('the sweep leaves it alone, however many times it runs', async () => {
    // The failure itself. With the row at '' this registered on the first pass.
    const id = await removed('001565ab0002');

    await svc.sweepDeviceRedirects({ limit: 500 });
    await svc.sweepDeviceRedirects({ limit: 500 });

    assert.equal(stub.registered('001565ab0002').length, 0, 'the sweep registered a removed phone again');
    assert.equal(rowOf(id).redirect_status, 'removed');
  });

  test('an edit does not put it back either', async () => {
    // Every change to a device calls the sync. That is the portal keeping the
    // cloud in step, not somebody asking for this phone to be registered.
    const id = await removed('001565ab0003');

    const res = await svc.syncDeviceRedirect(id, { reason: 'changed' });

    assert.equal(res.attempted, false);
    assert.equal(res.removed, true);
    assert.match(res.reason, /removed on purpose/);
    assert.equal(stub.calls.length, 0);
    assert.equal(rowOf(id).redirect_status, 'removed');
  });

  test('and is not turned into "blocked" on an account that cannot register', async () => {
    // The quiet way back in. The eligibility check records `blocked` when the
    // deployment cannot register anything, and blocked is a state the sweep
    // retries -- so an edit on a half-configured portal would have put a
    // removed phone back in the queue without registering anything at all.
    const id = await removed('001565ab0004');
    const base = process.env.PUBLIC_BASE_URL;
    process.env.PUBLIC_BASE_URL = '';
    try {
      await svc.syncDeviceRedirect(id, { reason: 'changed' });
    } finally {
      process.env.PUBLIC_BASE_URL = base;
    }
    assert.equal(rowOf(id).redirect_status, 'removed');
  });

  test('a person asking for it again is what ends it', async () => {
    const id = await removed('001565ab0005');

    const res = await svc.syncDeviceRedirect(id, { reason: 'requested', explicit: true });

    assert.equal(res.ok, true);
    assert.equal(stub.registered('001565ab0005').length, 1);
    assert.equal(rowOf(id).redirect_status, 'registered');
    // A plain add, not a replace: the vendor was told to drop this MAC, so
    // there is no record of it there to replace.
    assert.equal(stub.registered('001565ab0005')[0].replace, false);
  });

  test('a forget still queued for its MAC is dropped, because the vendor has agreed', async () => {
    // A handset deleted while the vendor was down leaves its MAC queued. Added
    // again and then deregistered, the vendor has now confirmed the MAC is
    // gone -- and a vendor asked to delete a MAC it no longer holds refuses,
    // so leaving the row would keep it on the queue for ever.
    stub.fail = 'vendor unavailable';
    await svc.forgetDeviceRedirect({ tenantId: 1, vendor: 'yealink', mac: '001565ab0006' });
    assert.ok(pending('001565ab0006'));
    stub.fail = null;

    const id = makeDevice({ mac: '001565ab0006' });
    svc.markRedirectRemoved(id);

    assert.equal(pending('001565ab0006'), null);
  });

  test('removing one that was never registered still stops the sweep registering it', async () => {
    // Removal is a decision about the phone, not only an undo of a
    // registration: a handset that is not to be pointed here must not be
    // picked up as "never attempted" either.
    const id = makeDevice({ mac: '001565ab0008' });
    svc.markRedirectRemoved(id);
    stub.calls = [];

    await svc.sweepDeviceRedirects({ limit: 500 });

    assert.equal(stub.registered('001565ab0008').length, 0);
    assert.equal(rowOf(id).redirect_status, 'removed');
  });

  test('deleting a removed phone is still forgotten at the vendor', async () => {
    // The deletion path is separate and must go on working: with the row gone
    // there is no `removed` left to exempt the MAC from anything.
    const id = await removed('001565ab0009');
    stub.fail = 'vendor unavailable';
    await svc.forgetDeviceRedirect({ tenantId: 1, vendor: 'yealink', mac: '001565ab0009' });
    db.prepare('DELETE FROM devices WHERE id = ?').run(id);
    assert.ok(pending('001565ab0009'));

    stub.fail = null;
    stub.calls = [];
    await svc.drainForgotten({ limit: 500 });
    assert.equal(pending('001565ab0009'), null);
    assert.equal(unregistered('001565ab0009').length, 1);
  });
});

describe('a phone deregistered while the portal was mid-way through registering it', () => {
  /**
   * The check for `removed` at the top of the sync only covers a removal that
   * had already happened. The sync then waits on the vendor, and whatever it
   * wrote when it came back -- `registered`, or `failed` -- went over a
   * removal that had landed in between. Either one puts the phone back among
   * those the portal keeps registered, and nothing said so.
   */
  const unregistered = (mac) => stub.calls.filter((c) => c.op === 'unregister' && c.mac === mac);

  /**
   * Holds the vendor's answer to a registration until the test lets it go.
   *
   * `asked` settles once the vendor has actually been called. A sync waits its
   * turn behind anything else under way for the same MAC, so it has not
   * necessarily reached the vendor by the time the call to it returns -- and
   * a removal made before that point is the ordinary case, not this one.
   */
  function heldRegistration() {
    let release;
    let refuse;
    let reached;
    const asked = new Promise((resolve) => { reached = resolve; });
    const answer = new Promise((resolve, reject) => {
      release = () => resolve({ ok: true });
      refuse = (why) => reject(new Error(why));
    });
    stub.register = async (args) => {
      stub.calls.push({ op: 'register', ...args });
      reached();
      return answer;
    };
    return { release, refuse, asked };
  }

  beforeEach(() => {
    // Back to the class's own, whatever the test before this one left.
    delete stub.register;
    delete stub.unregister;
  });

  test('the automatic sync does not write "registered" over it, and takes the MAC away again', async () => {
    const id = makeDevice({ mac: '001565ac0001' });
    const vendor = heldRegistration();
    const sync = svc.syncDeviceRedirect(id, { reason: 'sweep' });
    await vendor.asked;
    assert.equal(stub.registered('001565ac0001').length, 1, 'this asserts nothing unless the vendor was being asked');

    svc.markRedirectRemoved(id);
    vendor.release();
    const res = await sync;

    assert.equal(rowOf(id).redirect_status, 'removed', 'a registration already in flight undid the removal');
    assert.equal(rowOf(id).redirect_error, '');
    assert.equal(res.ok, false);
    assert.equal(res.removed, true);
    // The registration may have reached the vendor after the removal did.
    assert.equal(unregistered('001565ac0001').length, 1, 'the vendor was left pointing a removed phone here');
  });

  test('nor "failed", which the sweep would retry', async () => {
    const id = makeDevice({ mac: '001565ac0002' });
    const vendor = heldRegistration();
    const sync = svc.syncDeviceRedirect(id, { reason: 'sweep' });
    await vendor.asked;

    svc.markRedirectRemoved(id);
    vendor.refuse('the cloud is on fire');
    const res = await sync;

    assert.equal(rowOf(id).redirect_status, 'removed');
    assert.equal(res.removed, true);
    delete stub.register;
    stub.calls = [];
    await svc.sweepDeviceRedirects({ limit: 500 });
    assert.equal(stub.registered('001565ac0002').length, 0);
  });

  test('a vendor that cannot be asked to undo it is named on the row', async () => {
    const id = makeDevice({ mac: '001565ac0003' });
    const vendor = heldRegistration();
    const sync = svc.syncDeviceRedirect(id, { reason: 'sweep' });
    await vendor.asked;

    svc.markRedirectRemoved(id);
    stub.unregister = async (args) => {
      stub.calls.push({ op: 'unregister', ...args });
      throw new Error('vendor unavailable');
    };
    vendor.release();
    const res = await sync;

    const row = rowOf(id);
    assert.equal(row.redirect_status, 'removed');
    assert.match(row.redirect_error, /finished after this phone was deregistered/);
    assert.match(row.redirect_error, /vendor unavailable/);
    assert.equal(res.error, 'vendor unavailable');
  });

  test('a person registering it is not second-guessed', async () => {
    // Explicit is somebody asking for this phone to be registered. If it is
    // deregistered while that is under way, two people have asked for
    // opposite things and the later answer from the vendor stands -- the
    // portal does not pick one of them by quietly unregistering.
    const id = makeDevice({ mac: '001565ac0004' });
    const vendor = heldRegistration();
    const sync = svc.syncDeviceRedirect(id, { reason: 'requested', explicit: true });
    await vendor.asked;

    svc.markRedirectRemoved(id);
    vendor.release();
    const res = await sync;

    assert.equal(res.ok, true);
    assert.equal(rowOf(id).redirect_status, 'registered');
    assert.equal(unregistered('001565ac0004').length, 0);
  });

  test('a Register pressed while the MAC was being taken away again is put back', async () => {
    // Three things inside a few seconds: a sync is waiting on the vendor, the
    // phone is deregistered, and then somebody registers it again while the
    // sync is undoing its own late registration. That undo may reach the
    // vendor after their Register did -- and the row would say registered
    // about a MAC the vendor no longer holds.
    const id = makeDevice({ mac: '001565ac0006' });
    const vendor = heldRegistration();
    const sync = svc.syncDeviceRedirect(id, { reason: 'sweep' });
    await vendor.asked;
    svc.markRedirectRemoved(id);

    let undone;
    const undoing = new Promise((resolve) => { undone = resolve; });
    let undoStarted;
    const undoAsked = new Promise((resolve) => { undoStarted = resolve; });
    stub.unregister = async (args) => {
      stub.calls.push({ op: 'unregister', ...args });
      undoStarted();
      await undoing;
      return { ok: true };
    };
    vendor.release();
    await undoAsked;
    // What the Register route writes once the vendor has accepted the phone.
    db.prepare("UPDATE devices SET redirect_status = 'registered', redirect_error = '' WHERE id = ?").run(id);
    undone();
    const res = await sync;

    const ops = stub.calls.filter((c) => c.mac === '001565ac0006').map((c) => c.op);
    assert.deepEqual(ops, ['register', 'unregister', 'register'], 'the vendor was left without a MAC the row calls registered');
    assert.equal(res.ok, true);
    assert.equal(rowOf(id).redirect_status, 'registered');
  });

  test('a removal is not recorded against a MAC the vendor was never asked about', async () => {
    // The route asks the vendor about the MAC it read, and that takes time. A
    // MAC corrected in the meantime has already been registered by the edit,
    // so marking the row would call a handset removed that the vendor is
    // still pointing here.
    const id = makeDevice({ mac: '001565ac0007' });
    await svc.syncDeviceRedirect(id);
    db.prepare("UPDATE devices SET mac_address = '001565ac0077' WHERE id = ?").run(id);

    assert.equal(svc.markRedirectRemoved(id, { mac: '001565ac0007', vendor: 'yealink' }), false);
    assert.equal(rowOf(id).redirect_status, 'registered');

    // Unchanged, it is recorded as before.
    assert.equal(svc.markRedirectRemoved(id, { mac: '001565ac0077', vendor: 'yealink' }), true);
    assert.equal(rowOf(id).redirect_status, 'removed');
  });

  test('a removal the vendor could not be asked about says so on the row', async () => {
    // No account to ask with: the row is still marked, because the portal has
    // to stop registering the phone either way, but "removed" must not stand
    // for a question nobody put.
    const id = makeDevice({ mac: '001565ac0005' });
    svc.markRedirectRemoved(id, { vendorAsked: false });
    assert.equal(rowOf(id).redirect_status, 'removed');
    assert.match(rowOf(id).redirect_error, /yealink was not asked to drop this MAC/);

    // A make with no redirection service has nobody to ask, so nothing to say.
    const other = makeDevice({ mac: '0004f20000c5', model: POLYCOM });
    svc.markRedirectRemoved(other, { vendorAsked: false });
    assert.equal(rowOf(other).redirect_error, '');
  });
});

describe('an account credential a vendor has been handed', () => {
  /**
   * The account's provisioning credential is minted by the first registration
   * that needs one, and given back if that registration fails -- nothing at
   * the vendor holds it, and leaving it behind changes how the whole account
   * is served.
   *
   * "Nothing holds it" was assumed, not checked. A second registration that
   * started while the first was still waiting on the vendor read the same
   * credential, sent it, and succeeded; the first then failed and cleared it.
   * The vendor was left handing out a password this portal no longer had, the
   * row said registered, and the phone was refused its file at zero-touch.
   */
  const accountRow = () => db.prepare('SELECT * FROM tenants WHERE id = 1').get();
  const lastSent = (mac) => stub.registered(mac).at(-1);

  /** Holds the vendor's answer for the MACs named; every other MAC is accepted at once. */
  function vendorHolding(...macs) {
    const gates = new Map(
      macs.map((mac) => {
        const gate = {};
        gate.asked = new Promise((resolve) => { gate.reached = resolve; });
        gate.answer = new Promise((resolve, reject) => {
          gate.release = () => resolve({ ok: true });
          gate.refuse = (why) => reject(new Error(why));
        });
        return [mac, gate];
      }),
    );
    stub.register = async (args) => {
      stub.calls.push({ op: 'register', ...args });
      const gate = gates.get(args.mac);
      if (!gate) return { ok: true };
      gate.reached();
      return gate.answer;
    };
    return (mac) => gates.get(mac);
  }

  beforeEach(() => {
    delete stub.register;
    delete stub.unregister;
    // An account that has never had a credential, which is the only kind a
    // registration mints one for.
    db.prepare("UPDATE tenants SET provisioning_user = '', provisioning_password = '' WHERE id = 1").run();
  });

  test('a registration that fails does not clear the credential another one has already sent', async () => {
    const first = makeDevice({ mac: '001565ad0001' });
    const second = makeDevice({ mac: '001565ad0002' });
    const gate = vendorHolding('001565ad0001');

    const failing = svc.syncDeviceRedirect(first);
    await gate('001565ad0001').asked;
    // The first has minted the credential and is waiting. The second reads the
    // same one, sends it, and the vendor takes it.
    const other = await svc.syncDeviceRedirect(second);
    assert.equal(other.ok, true);
    const sent = lastSent('001565ad0002');
    assert.ok(sent.user, 'this asserts nothing unless a credential went to the vendor');

    gate('001565ad0001').refuse('the cloud is on fire');
    await failing;

    assert.equal(accountRow().provisioning_user, sent.user, 'the vendor is holding a credential the portal threw away');
    assert.equal(svc.ensureTenantCredentials(accountRow()).password, sent.password);
  });

  test('nor one that is still on its way to the vendor', async () => {
    // The other order. The failure lands while the second registration is
    // still waiting, when nothing yet says the vendor has the credential; it
    // is cleared, and then the vendor accepts it. It has to be put back.
    const first = makeDevice({ mac: '001565ad0003' });
    const second = makeDevice({ mac: '001565ad0004' });
    const gate = vendorHolding('001565ad0003', '001565ad0004');

    const failing = svc.syncDeviceRedirect(first);
    await gate('001565ad0003').asked;
    const succeeding = svc.syncDeviceRedirect(second);
    await gate('001565ad0004').asked;
    const sent = lastSent('001565ad0004');

    gate('001565ad0003').refuse('the cloud is on fire');
    await failing;
    gate('001565ad0004').release();
    assert.equal((await succeeding).ok, true);

    assert.equal(accountRow().provisioning_user, sent.user, 'the vendor is holding a credential the portal threw away');
    assert.equal(svc.ensureTenantCredentials(accountRow()).password, sent.password);
  });

  test('a phone registered with a credential the account has since replaced is registered again with the new one', async () => {
    // And the third: between the failure clearing it and the slow registration
    // being accepted, a different registration minted a new credential. Two
    // cannot both be the account's, and a phone that was handed the old one
    // would be refused -- so it is sent the one the account holds now.
    const first = makeDevice({ mac: '001565ad0005' });
    const slow = makeDevice({ mac: '001565ad0006' });
    const third = makeDevice({ mac: '001565ad0007' });
    const gate = vendorHolding('001565ad0005', '001565ad0006');

    const failing = svc.syncDeviceRedirect(first);
    await gate('001565ad0005').asked;
    const late = svc.syncDeviceRedirect(slow);
    await gate('001565ad0006').asked;
    const old = lastSent('001565ad0006').user;

    gate('001565ad0005').refuse('the cloud is on fire');
    await failing;
    assert.equal((await svc.syncDeviceRedirect(third)).ok, true);
    const current = accountRow().provisioning_user;
    assert.notEqual(current, old, 'this asserts nothing unless a new credential was minted');

    // The held answer covers the second attempt as well; it has already been
    // let go by then.
    gate('001565ad0006').release();
    const res = await late;

    assert.equal(res.ok, true);
    assert.equal(accountRow().provisioning_user, current, 'the newer credential was overwritten by the older one');
    assert.equal(lastSent('001565ad0006').user, current, 'the phone was left holding a credential the account does not have');
    assert.equal(res.credential_user, current);
  });

  test('a credential nobody was handed is still given back when its registration fails', async () => {
    // The original rule, which this must not undo.
    const id = makeDevice({ mac: '001565ad0008' });
    stub.fail = 'the cloud is on fire';
    await svc.syncDeviceRedirect(id);
    assert.equal(accountRow().provisioning_user, '');
  });

  test('clearing the account credential forgets that a vendor was handed it', async () => {
    // Otherwise the next credential minted would inherit "a vendor has this"
    // from the one before it, and never be given back.
    const id = makeDevice({ mac: '001565ad0009' });
    await svc.syncDeviceRedirect(id);
    assert.ok(accountRow().provisioning_sent_at, 'a registration the vendor accepted did not record that');

    db.prepare("UPDATE tenants SET provisioning_user = '', provisioning_password = '' WHERE id = 1").run();
    const again = makeDevice({ mac: '001565ad000a' });
    stub.fail = 'the cloud is on fire';
    await svc.syncDeviceRedirect(again);
    assert.equal(accountRow().provisioning_user, '');
  });
});

describe('two things at once for the same handset', () => {
  /**
   * Register, Deregister, Register all, the sync an edit triggers, the sweep
   * and the queue of MACs to forget each ask the vendor something and then
   * write down the answer. Part-way through at the same time for one MAC, the
   * vendor keeps whichever request it applied last and the row keeps whichever
   * answer came back last -- which need not be the same one. They take turns
   * now; see lib/redirect-lock.js.
   *
   * The vendor here keeps a set of the MACs it holds, and changes it only
   * when a call is *answered*. That is what makes an overlap visible: a call
   * held open is one the vendor has not applied yet, so anything that slips
   * in ahead of it is undone or overwritten when it lands.
   */
  const tick = (ms = 25) => new Promise((resolve) => { setTimeout(resolve, ms); });

  /** The real routes, on a server of their own, as an administrator of Acme. */
  async function portal(t) {
    const { router: provisioning } = await import('../src/routes/provisioning.js');
    const { router: devices } = await import('../src/routes/devices.js');
    const { errorHandler } = await import('../src/lib/http.js');
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { id: 1, role: 'customer_admin', tenant_id: 1, reseller_id: 1, email: 'admin@a.x' };
      req.scope = {
        assertTenant: (id) => assert.equal(id, 1),
        resolveTenant: () => db.prepare('SELECT * FROM tenants WHERE id = 1').get(),
      };
      next();
    });
    app.use('/provisioning', provisioning);
    app.use('/devices', devices);
    app.use(errorHandler);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    // Whatever is still open goes with it. A test that fails with a request
    // waiting on the vendor would otherwise wait here for ever instead of
    // saying what it failed on.
    t.after(() => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    }));
    return async (method, path) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method });
      return { status: res.status, body: await res.json().catch(() => ({})) };
    };
  }

  /**
   * A vendor whose answer to one kind of call for one MAC can be held open.
   * Everything else is answered at once.
   */
  function vendor(t, { holding, mac, starts = [] }) {
    const held = new Set(starts);
    const ops = [];
    let reached;
    const asked = new Promise((resolve) => { reached = resolve; });
    let release;
    const answer = new Promise((resolve) => { release = resolve; });
    let used = false;
    const call = (op, apply) => async (args) => {
      stub.calls.push({ op, ...args });
      if (op === holding && args.mac === mac && !used) {
        used = true;
        reached();
        await answer;
      }
      apply(args.mac);
      if (args.mac === mac) ops.push(op);
      return { ok: true };
    };
    t.mock.method(stub, 'register', call('register', (m) => held.add(m)));
    t.mock.method(stub, 'unregister', call('unregister', (m) => held.delete(m)));
    // Let go of on the way out as well, for the same reason.
    t.after(() => release());
    // What was sent before this vendor stood in is not what a test is about.
    stub.calls = [];
    return { held, ops, asked, release };
  }

  const rowNow = (id) => db.prepare('SELECT * FROM devices WHERE id = ?').get(id);

  beforeEach(() => {
    delete stub.register;
    delete stub.unregister;
  });

  test('Deregister pressed while a sync is asking the vendor waits, then leaves the vendor clear', async (t) => {
    const mac = '001565ae0001';
    const id = makeDevice({ mac });
    const api = await portal(t);
    const cloud = vendor(t, { holding: 'register', mac });

    const syncing = svc.syncDeviceRedirect(id, { reason: 'sweep' });
    await cloud.asked;
    const removing = api('DELETE', `/provisioning/devices/${id}/redirect`);
    await tick();
    assert.equal(
      stub.calls.filter((c) => c.op === 'unregister' && c.mac === mac).length, 0,
      'the removal was sent while the registration was still on its way',
    );

    cloud.release();
    const [sync, removed] = await Promise.all([syncing, removing]);

    assert.equal(sync.ok, true);
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.deepEqual(cloud.ops, ['register', 'unregister']);
    assert.equal(rowNow(id).redirect_status, 'removed');
    assert.equal(cloud.held.has(mac), false, 'the row says removed and the vendor is pointing the phone here');
  });

  test('a sync that arrives while a Deregister is waiting on the vendor does not register it again', async (t) => {
    // The other way round, and the one no re-check could settle: the vendor
    // has the removal and has not answered, an edit starts a sync, and
    // whichever the vendor applied last used to win.
    const mac = '001565ae0002';
    const id = makeDevice({ mac });
    await svc.syncDeviceRedirect(id);
    const api = await portal(t);
    const cloud = vendor(t, { holding: 'unregister', mac, starts: [mac] });

    const removing = api('DELETE', `/provisioning/devices/${id}/redirect`);
    await cloud.asked;
    const syncing = svc.syncDeviceRedirect(id, { reason: 'changed' });
    await tick();

    cloud.release();
    const [removed, sync] = await Promise.all([removing, syncing]);

    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.equal(sync.attempted, false);
    assert.equal(sync.removed, true);
    assert.deepEqual(cloud.ops, ['unregister'], 'the sync went to the vendor about a phone being deregistered');
    assert.equal(rowNow(id).redirect_status, 'removed');
    assert.equal(cloud.held.has(mac), false);
  });

  for (const how of ['Register', 'Register all', 'an explicit sync']) {
    test(`${how} while a forget for the same MAC is in flight waits, and the phone ends registered`, async (t) => {
      // A handset deleted and put back: the unregister for the old row is
      // still on its way when the new one is registered. Sent at once, the
      // registration landed first and the unregister took it away again --
      // with the row saying registered and the phone coming up blank.
      const mac = `001565ae01${String(['Register', 'Register all', 'an explicit sync'].indexOf(how)).padStart(2, '0')}`;
      const api = await portal(t);
      const cloud = vendor(t, { holding: 'unregister', mac, starts: [mac] });

      const forgetting = svc.forgetDeviceRedirect({ tenantId: 1, vendor: 'yealink', mac });
      await cloud.asked;
      const id = makeDevice({ mac });
      const registering =
        how === 'an explicit sync'
          ? svc.syncDeviceRedirect(id, { reason: 'requested', explicit: true })
          : api('POST', how === 'Register' ? `/provisioning/devices/${id}/redirect` : '/provisioning/redirect/bulk');
      await tick(how === 'Register all' ? 400 : 25);
      assert.equal(stub.registered(mac).length, 0, 'the registration was sent while the unregister was still on its way');

      cloud.release();
      const [forgot, registered] = await Promise.all([forgetting, registering]);

      assert.equal(forgot.ok, true);
      if (how === 'an explicit sync') assert.equal(registered.ok, true);
      else assert.equal(registered.status, 200, JSON.stringify(registered.body));
      assert.deepEqual(cloud.ops, ['unregister', 'register']);
      assert.equal(rowNow(id).redirect_status, 'registered');
      assert.equal(cloud.held.has(mac), true, 'the row says registered and the vendor has dropped the phone');
    });
  }

  test('Register pressed while a Deregister is waiting on the vendor is the one that stands', async (t) => {
    // Two people, or one who changed their mind. The later request wins at
    // the vendor and on the row alike, rather than one winning each.
    const mac = '001565ae0003';
    const id = makeDevice({ mac });
    await svc.syncDeviceRedirect(id);
    const api = await portal(t);
    const cloud = vendor(t, { holding: 'unregister', mac, starts: [mac] });

    const removing = api('DELETE', `/provisioning/devices/${id}/redirect`);
    await cloud.asked;
    const registering = api('POST', `/provisioning/devices/${id}/redirect`);
    await tick();
    assert.equal(stub.registered(mac).length, 0);

    cloud.release();
    const [removed, registered] = await Promise.all([removing, registering]);

    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.equal(registered.status, 200, JSON.stringify(registered.body));
    assert.deepEqual(cloud.ops, ['unregister', 'register']);
    assert.equal(rowNow(id).redirect_status, 'registered');
    assert.equal(cloud.held.has(mac), true);
  });

  test('a sync waiting on a phone that is being deleted finds it gone, and registers nothing', async (t) => {
    // Deleting asks the vendor to forget the MAC and then removes the row. A
    // sync that had been waiting for the forget used to be able to run in the
    // moment between the two, and register a phone that no longer existed.
    const mac = '001565ae0004';
    const id = makeDevice({ mac });
    await svc.syncDeviceRedirect(id);
    db.prepare("UPDATE devices SET redirect_status = 'failed' WHERE id = ?").run(id);
    const api = await portal(t);
    const cloud = vendor(t, { holding: 'unregister', mac, starts: [mac] });

    const deleting = api('DELETE', `/devices/${id}`);
    await cloud.asked;
    const syncing = svc.syncDeviceRedirect(id, { reason: 'sweep' });
    await tick();

    cloud.release();
    const [deleted, sync] = await Promise.all([deleting, syncing]);

    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    assert.equal(rowNow(id), undefined);
    assert.equal(sync.attempted, false);
    assert.deepEqual(cloud.ops, ['unregister']);
    assert.equal(cloud.held.has(mac), false, 'the vendor is pointing a deleted phone here');
    assert.equal(db.prepare('SELECT * FROM redirect_orphans WHERE mac = ?').get(mac), undefined);
  });

  test('a MAC corrected while a Register waited its turn is answered, not registered under the old one', async (t) => {
    const mac = '001565ae0005';
    const id = makeDevice({ mac });
    const api = await portal(t);
    const cloud = vendor(t, { holding: 'register', mac });

    const syncing = svc.syncDeviceRedirect(id, { reason: 'sweep' });
    await cloud.asked;
    const registering = api('POST', `/provisioning/devices/${id}/redirect`);
    await tick();
    db.prepare("UPDATE devices SET mac_address = '001565ae0055' WHERE id = ?").run(id);

    cloud.release();
    const [, registered] = await Promise.all([syncing, registering]);

    assert.equal(registered.status, 409, JSON.stringify(registered.body));
    assert.match(registered.body.error, /changed while this was waiting its turn/);
    assert.equal(stub.registered(mac).length, 1, 'the old MAC was registered a second time');
  });

  test('a failed Register does not clear the account credential a Register all has sent', async (t) => {
    // The same overlap as "an account credential a vendor has been handed",
    // through the two routes it was reported against.
    db.prepare(
      "UPDATE tenants SET provisioning_user = '', provisioning_password = '', provisioning_sent_at = NULL WHERE id = 1",
    ).run();
    const mac = '001565ae0006';
    const id = makeDevice({ mac });
    const api = await portal(t);
    let refuse;
    const answer = new Promise((_resolve, reject) => { refuse = () => reject(new Error('the cloud is on fire')); });
    let reached;
    const asked = new Promise((resolve) => { reached = resolve; });
    let first = true;
    t.mock.method(stub, 'register', async (args) => {
      stub.calls.push({ op: 'register', ...args });
      if (args.mac === mac && first) {
        first = false;
        reached();
        return answer;
      }
      return { ok: true };
    });

    const single = api('POST', `/provisioning/devices/${id}/redirect`);
    await asked;
    const minted = db.prepare('SELECT provisioning_user FROM tenants WHERE id = 1').get().provisioning_user;
    assert.ok(minted, 'this asserts nothing unless the single Register minted the credential');
    const all = api('POST', '/provisioning/redirect/bulk');
    await tick(400);
    assert.ok(
      stub.calls.some((c) => c.op === 'register' && c.mac !== mac && c.user === minted),
      'this asserts nothing unless Register all sent the same credential for another phone',
    );

    refuse();
    const [one, bulk] = await Promise.all([single, all]);

    assert.equal(one.status, 502, JSON.stringify(one.body));
    assert.equal(bulk.status, 200, JSON.stringify(bulk.body));
    assert.equal(
      db.prepare('SELECT provisioning_user FROM tenants WHERE id = 1').get().provisioning_user,
      minted,
      'the vendor is holding a credential the portal threw away',
    );
  });
});

/**
 * The rule, in the order it is lived: a phone that is deleted is taken away
 * at the vendor, and the same phone added back is registered there again, so
 * it sets itself up from the box as it did the first time.
 *
 * Each step is the pair the routes run -- DELETE /devices/:id forgets the
 * MAC and then removes the row; POST /devices writes the row and then syncs
 * it -- so this is the behaviour somebody pressing the buttons gets.
 */
describe('a phone that is deleted, and then added back', () => {
  const ops = (mac) => stub.calls.filter((c) => c.mac === mac).map((c) => c.op);
  const queued = (mac) => db.prepare('SELECT * FROM redirect_orphans WHERE mac = ?').get(mac) ?? null;
  const add = async (mac) => {
    const id = makeDevice({ mac });
    const redirect = await svc.syncDeviceRedirect(id, { reason: 'created' });
    return { id, redirect };
  };
  const remove = async (id) => {
    const row = rowOf(id);
    const res = await svc.forgetDeviceRedirect({ tenantId: row.tenant_id, vendor: svc.vendorOfDevice(row), mac: row.mac_address });
    db.prepare('DELETE FROM devices WHERE id = ?').run(id);
    return res;
  };

  beforeEach(() => {
    stub.calls = [];
    stub.fail = null;
    db.prepare('DELETE FROM redirect_orphans').run();
  });

  test('deleting it removes it at the vendor; adding it back registers it again', async () => {
    const mac = '001565de0001';
    const first = await add(mac);
    assert.equal(first.redirect.ok, true);
    assert.equal(rowOf(first.id).redirect_status, 'registered');

    const gone = await remove(first.id);
    assert.equal(gone.ok, true);
    assert.deepEqual(ops(mac), ['register', 'unregister']);
    // Nothing is left waiting: the vendor agreed.
    assert.equal(queued(mac), null);

    const again = await add(mac);
    assert.equal(again.redirect.ok, true);
    assert.equal(rowOf(again.id).redirect_status, 'registered');
    assert.deepEqual(ops(mac), ['register', 'unregister', 'register']);
    // And it points where the first one did: this account's own address.
    const [one, , three] = stub.calls.filter((c) => c.mac === mac);
    assert.equal(three.url, one.url);
    db.prepare('DELETE FROM devices WHERE id = ?').run(again.id);
  });

  test('deleted while the vendor was down, it is still removed there once the vendor answers', async () => {
    const mac = '001565de0002';
    const { id } = await add(mac);
    stub.fail = 'vendor unavailable';
    const gone = await remove(id);
    // The phone is gone from the portal either way...
    assert.equal(rowOf(id), undefined);
    assert.equal(gone.ok, false);
    // ...and the vendor is owed a removal, which is remembered.
    assert.ok(queued(mac));

    stub.fail = null;
    stub.calls = [];
    await svc.drainForgotten({ limit: 500 });
    assert.deepEqual(ops(mac), ['unregister']);
    assert.equal(queued(mac), null);
  });

  test('added back before the vendor heard of the deletion, it is registered and not then taken away', async () => {
    // The removal that was owed is for a phone that is in service again.
    // Sending it would blank a handset the portal had just registered.
    const mac = '001565de0003';
    const { id } = await add(mac);
    stub.fail = 'vendor unavailable';
    await remove(id);
    assert.ok(queued(mac));

    stub.fail = null;
    stub.calls = [];
    const again = await add(mac);
    assert.equal(rowOf(again.id).redirect_status, 'registered');
    await svc.drainForgotten({ limit: 500 });
    assert.deepEqual(ops(mac), ['register']);
    assert.equal(queued(mac), null);
    db.prepare('DELETE FROM devices WHERE id = ?').run(again.id);
  });

  test('one that had been deregistered on purpose, then deleted, registers again when added back', async () => {
    // "Removed" is a decision about that phone's record, and the record is
    // gone. A new one for the same handset is somebody adding a phone.
    const mac = '001565de0004';
    const { id } = await add(mac);
    db.prepare('UPDATE devices SET redirect_status = ? WHERE id = ?').run(svc.REDIRECT_REMOVED, id);
    await remove(id);

    stub.calls = [];
    const again = await add(mac);
    assert.equal(again.redirect.ok, true);
    assert.equal(rowOf(again.id).redirect_status, 'registered');
    assert.deepEqual(ops(mac), ['register']);
    // And the sweep leaves it registered.
    await svc.sweepDeviceRedirects();
    assert.equal(rowOf(again.id).redirect_status, 'registered');
    db.prepare('DELETE FROM devices WHERE id = ?').run(again.id);
  });
});

