import { test, describe, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
    assert.match(res.reason, /polycom/i);
    assert.equal(stub.calls.length, 0);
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
   */
  const pending = (mac) => db.prepare('SELECT * FROM redirect_orphans WHERE mac = ?').get(mac) ?? null;
  const unregistered = (mac) => stub.calls.filter((c) => c.op === 'unregister' && c.mac === mac);

  /** A phone that was registered and then had its redirect taken away. */
  async function removed(mac) {
    const id = makeDevice({ mac });
    await svc.syncDeviceRedirect(id);
    assert.equal(rowOf(id).redirect_status, 'registered');
    stub.calls = [];
    await svc.removeDeviceRedirect(id);
    return id;
  }

  test('the vendor is told, and the row says removed rather than never attempted', async () => {
    const id = await removed('001565ab0001');

    assert.equal(unregistered('001565ab0001').length, 1, 'the vendor was not asked to stop');
    const row = rowOf(id);
    assert.equal(row.redirect_status, svc.REDIRECT_REMOVED);
    assert.equal(row.redirect_error, '');
    // When, because "removed" with no date is the first thing somebody asks.
    assert.ok(row.redirect_at);
    assert.equal(pending('001565ab0001'), null, 'a removal the vendor accepted left a forget queued');
  });

  test('the sweep leaves it alone, however many times it runs', async () => {
    // The failure itself. With the row at '' this registered on the first pass.
    const id = await removed('001565ab0002');
    stub.calls = [];

    await svc.sweepDeviceRedirects({ limit: 500 });
    await svc.sweepDeviceRedirects({ limit: 500 });

    assert.equal(stub.registered('001565ab0002').length, 0, 'the sweep registered a removed phone again');
    assert.equal(rowOf(id).redirect_status, 'removed');
  });

  test('an edit does not put it back either', async () => {
    // Every change to a device calls the sync. That is the portal keeping the
    // cloud in step, not somebody asking for this phone to be registered.
    const id = await removed('001565ab0003');
    stub.calls = [];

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
    stub.calls = [];

    const res = await svc.syncDeviceRedirect(id, { reason: 'requested', explicit: true });

    assert.equal(res.ok, true);
    assert.equal(stub.registered('001565ab0005').length, 1);
    assert.equal(rowOf(id).redirect_status, 'registered');
    // A plain add, not a replace: the vendor was told to drop this MAC, so
    // there is no record of it there to replace.
    assert.equal(stub.registered('001565ab0005')[0].replace, false);
  });

  test('a vendor that was down for the removal is asked again, and the row says so meanwhile', async () => {
    // The unregister used to be attempted once with its failure swallowed, so
    // a vendor that was unreachable at that moment went on pointing the phone
    // here and the portal reported it as done.
    const id = makeDevice({ mac: '001565ab0006' });
    await svc.syncDeviceRedirect(id);
    stub.fail = 'vendor unavailable';
    const res = await svc.removeDeviceRedirect(id);

    assert.equal(res.ok, false);
    assert.equal(rowOf(id).redirect_status, 'removed', 'a refusal must not stop the removal being recorded');
    assert.match(rowOf(id).redirect_error, /not confirmed the removal yet \(vendor unavailable\)/);
    assert.ok(pending('001565ab0006'), 'nothing remembered to ask the vendor again');

    // The drain drops a queued MAC that a live device still carries, on the
    // assumption that a live device should be registered. Not this one.
    stub.fail = null;
    stub.calls = [];
    await svc.drainForgotten({ limit: 500 });

    assert.equal(unregistered('001565ab0006').length, 1, 'the drain dropped the forget instead of sending it');
    assert.equal(pending('001565ab0006'), null);
    assert.equal(rowOf(id).redirect_status, 'removed');
    assert.equal(rowOf(id).redirect_error, '', 'the row still says the vendor has not confirmed it');

    await svc.sweepDeviceRedirects({ limit: 500 });
    assert.equal(stub.registered('001565ab0006').length, 0);
  });

  test('registering it again before the vendor was reached does not get it unregistered later', async () => {
    // Removed while the vendor was down, so a forget is queued; then somebody
    // changes their mind and presses Register. The Register route writes the
    // row directly, which is what this imitates. The queued forget must not
    // then take away the registration they just asked for.
    const id = makeDevice({ mac: '001565ab0007' });
    await svc.syncDeviceRedirect(id);
    stub.fail = 'vendor unavailable';
    await svc.removeDeviceRedirect(id);
    assert.ok(pending('001565ab0007'));

    stub.fail = null;
    db.prepare("UPDATE devices SET redirect_status = 'registered', redirect_error = '' WHERE id = ?").run(id);
    stub.calls = [];
    await svc.drainForgotten({ limit: 500 });

    assert.equal(unregistered('001565ab0007').length, 0, 'the drain unregistered a phone somebody registered again');
    assert.equal(pending('001565ab0007'), null);
  });

  test('removing one that was never registered still stops the sweep registering it', async () => {
    // Removal is a decision about the phone, not only an undo of a
    // registration: a handset that is not to be pointed here must not be
    // picked up as "never attempted" either.
    const id = makeDevice({ mac: '001565ab0008' });
    await svc.removeDeviceRedirect(id);
    stub.calls = [];

    await svc.sweepDeviceRedirects({ limit: 500 });

    assert.equal(stub.registered('001565ab0008').length, 0);
    assert.equal(rowOf(id).redirect_status, 'removed');
  });

  test('deleting a removed phone is still forgotten at the vendor', async () => {
    // The deletion path is separate and must go on working: with the row gone
    // there is no `removed` left to exempt the MAC from anything.
    const id = await removed('001565ab0009');
    stub.calls = [];
    stub.fail = 'vendor unavailable';
    await svc.forgetDeviceRedirect({ tenantId: 1, vendor: 'yealink', mac: '001565ab0009' });
    db.prepare('DELETE FROM devices WHERE id = ?').run(id);
    assert.ok(pending('001565ab0009'));

    stub.fail = null;
    await svc.drainForgotten({ limit: 500 });
    assert.equal(pending('001565ab0009'), null);
    assert.ok(unregistered('001565ab0009').length >= 2);
  });
});
