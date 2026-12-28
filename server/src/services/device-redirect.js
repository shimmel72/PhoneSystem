import { db } from '../db/index.js';
import { decrypt, encrypt } from '../lib/secrets.js';
import { randomText } from '../lib/slug.js';
import { isMadeUpMac } from '../lib/mac.js';
import { isTestPhone } from '../lib/ring-set.js';
import { withRedirectLock } from '../lib/redirect-lock.js';
import {
  makerReference, normaliseVendorDevice, redirectDriver, redirectDriverOverride, redirectFailure,
} from './redirect-provider.js';

/**
 * Keeping the vendor's cloud told about every handset, automatically.
 *
 * ---------------------------------------------------------------------------
 * What actually happens, because it is easy to get backwards
 *
 * The vendor's cloud does *not* fetch anything from this portal. It holds one
 * fact per MAC: "when this handset asks, send it to <url>". The phone boots,
 * asks the cloud, is told the URL, and then fetches its own configuration
 * directly from here over HTTPS with its own credentials.
 *
 * So the portal must be reachable from wherever the *phone* is -- a customer's
 * office -- and not from the vendor. A firewall that allows the vendor's
 * addresses and nothing else would produce a phone that is redirected
 * correctly and still comes up blank.
 * ---------------------------------------------------------------------------
 *
 * Registration used to be a button somebody had to remember to press, on one
 * screen, after adding the phone. Every other way a device can appear -- a
 * resource created from the Resources page, a MAC typed in later on the edit
 * form, a handset moved to a different person -- left the cloud knowing
 * nothing, and the phone came up blank at a site nobody was standing at.
 *
 * This is the one place that decides. Every path that creates or changes a
 * device calls syncDeviceRedirect and the right thing happens or is recorded
 * as not having happened; nothing has to remember a button.
 *
 * Three rules shape it:
 *
 *   It never fails the action. Adding a phone must work when the vendor's
 *   cloud is down, slow, or misconfigured -- the device row is the portal's
 *   own record and a third party must not be able to stop it being written.
 *   A failure is recorded on the row and retried by the sweep.
 *
 *   It is idempotent. Registering a MAC that is already registered to the same
 *   URL is a no-op at the vendor, and this runs on every edit, so a phone
 *   whose label changed does not churn the cloud.
 *
 *   It says what it did. `redirect_status` is '' (never attempted), pending,
 *   registered, failed, blocked or removed, with the vendor's own words in
 *   `redirect_error` -- because "the phone came up blank" has half a dozen
 *   causes and the portal should be able to rule this one in or out without
 *   anybody running a script.
 *
 * And one exception to "automatically", which is `removed`: somebody asked for
 * this handset to stop being pointed here. Everything automatic -- the sweep,
 * the sync an edit triggers -- leaves such a row alone, and it stays that way
 * until a person asks for registration again. See REDIRECT_REMOVED.
 */

/**
 * The status of a redirect a person took away on purpose.
 *
 * It has to be its own value. Removal used to put the row back to '', which is
 * also the state of a phone nobody has registered *yet* -- and the sweep
 * exists to register exactly those. So a removal lasted until the next pass, a
 * quarter of an hour at most, and the vendor was pointing the handset here
 * again with nothing on any screen saying it had ever been asked not to.
 *
 * What sets it: markRedirectRemoved, and nothing else.
 * What clears it: a person asking for registration -- the Register button, the
 * bulk register, or syncDeviceRedirect called with `explicit: true`.
 */
export const REDIRECT_REMOVED = 'removed';

/**
 * Vendors with a redirection service the portal can talk to.
 *
 * Exported so the manual register button and the automatic paths cannot come
 * to different conclusions about the same handset -- a second copy of this set
 * elsewhere is a button that says "not available for this make" about a phone
 * the sweep is busy registering.
 */
export const REDIRECT_VENDORS = new Set(['yealink', 'fanvil', 'polycom', 'grandstream']);

/**
 * The two makes the platform signs in to for everybody.
 *
 * Yealink and Fanvil give a reseller an API key of its own. Poly's API account
 * and a GDMS sign-in are the owner's, and one of each covers every customer, so
 * only a full administrator sets them up.
 *
 * They also came later, to a portal whose Poly and Grandstream phones already
 * worked. So for these two, nothing at all is different until an account is
 * saved, and saving one does not send the makers the phones that were already
 * here: see leftForAPerson.
 */
export const PLATFORM_VENDORS = new Set(['polycom', 'grandstream']);

/** The make as its maker writes it, for the two whose names the portal shows. */
const MAKER_NAMES = { polycom: 'Poly', grandstream: 'Grandstream' };
export const makerName = (vendor) => MAKER_NAMES[vendor] ?? vendor;

/**
 * Vendors whose cloud identifies a handset by more than its MAC.
 *
 * Yealink's RPS device form takes two identifiers: the MAC and the Machine ID,
 * which is the serial number on the sticker underneath the phone. A handset
 * made before 2018 will not accept a redirection without it.
 *
 * Fanvil's does not. A device record there is a MAC and the configuration
 * group to bind it to, and that is the whole of it -- so this is its own set
 * rather than "every vendor with a redirection service". Deriving it from
 * REDIRECT_VENDORS was right while Yealink was the only one, and the moment a
 * second vendor arrived it would have started demanding a serial number, on
 * the add form, for a field Fanvil is never sent.
 */
const VENDORS_NEEDING_SERIAL = new Set(['yealink']);

/**
 * Whether a handset on this model has to have its serial number recorded.
 *
 * Asked of the *model*, because the form has to know before the device exists.
 *
 * Two conditions, and both matter:
 *
 *   the make's cloud actually wants a serial -- a Polycom with a template
 *   provisions itself perfectly well and has no cloud record at all, and a
 *   Fanvil has one that carries only the MAC, so demanding a serial for either
 *   would block an add over a field nothing reads;
 *
 *   the template can actually render -- a model with an empty or disabled
 *   template provisions nothing, so the phone is set up by hand and there is no
 *   zero-touch flow for the serial to be part of.
 */
export function modelNeedsSerial(model) {
  if (!model) return false;
  const vendor = String(model.vendor || '').trim().toLowerCase().split(/\s+/)[0];
  if (!VENDORS_NEEDING_SERIAL.has(vendor)) return false;
  return model.status === 'active' && Boolean(String(model.template || '').trim());
}

/** The same question about a device, once it exists. */
export function deviceNeedsSerial(device) {
  if (!device || device.kind === 'mobile' || isTestPhone(device) || !device.phone_model_id) return false;
  return modelNeedsSerial(
    db.prepare('SELECT * FROM phone_models WHERE id = ?').get(device.phone_model_id),
  );
}

/** The vendor a device implies: its phone model's make, else its own field. */
export function vendorOfDevice(device) {
  const model = device.phone_model_id
    ? db.prepare('SELECT vendor FROM phone_models WHERE id = ?').get(device.phone_model_id)
    : null;
  const make = String(model?.vendor || device.vendor || '')
    .trim()
    .toLowerCase()
    .split(/\s+/)[0] || '';
  // The one maker with two names: its older templates say Polycom.
  return make === 'poly' ? 'polycom' : make;
}

/** The redirection account that covers this tenant, if one is set up. */
function accountFor(tenant, vendor) {
  return (
    db
      .prepare(
        `SELECT * FROM redirect_accounts
          WHERE vendor = ? AND (reseller_id IS NULL OR reseller_id = ?)
          ORDER BY reseller_id IS NULL LIMIT 1`,
      )
      .get(vendor, tenant.reseller_id ?? -1) ?? null
  );
}

/**
 * Whether the portal has anything to say to this make's cloud for this customer.
 *
 * Always, for Yealink and Fanvil: with no key saved that is a thing somebody
 * has not finished, and the screens say so. For the platform's two makes only
 * once an account is saved, because without one those phones are set up the way
 * they always were and nothing is missing.
 */
export function speaksTo(vendor, tenant) {
  if (!REDIRECT_VENDORS.has(vendor)) return false;
  return !PLATFORM_VENDORS.has(vendor) || Boolean(accountFor(tenant, vendor)?.access_key_id);
}

/** A live driver for a saved account, its secrets decrypted. */
export function driverForAccount(account) {
  return redirectDriver({
    vendor: account.vendor,
    keyId: account.access_key_id,
    secret: account.access_key ? decrypt(account.access_key) : '',
    baseUrl: account.base_url,
    loginName: account.login_name,
    loginSecret: account.login_secret ? decrypt(account.login_secret) : '',
  });
}

/**
 * Why the platform's two makes are not told about a phone until somebody
 * presses Register. '' when the portal may do it by itself.
 *
 * A phone that has fetched its settings here is set up already. One that was
 * in the portal before the account was saved may be too, with its settings
 * typed in by hand. GDMS hands new settings to a phone that is online, so
 * neither is sent there because an API key was saved.
 *
 * Once somebody has registered it, it is kept in step like any other.
 */
export function leftForAPerson(device, vendor, account) {
  if (!PLATFORM_VENDORS.has(vendor) || device.redirect_status === 'registered') return '';
  if (device.provisioned_at) {
    return `this phone already gets its settings here, so ${makerName(vendor)} is only told about it if somebody presses Register`;
  }
  if (account?.created_at && String(device.created_at) < String(account.created_at)) {
    return `this phone was here before the ${makerName(vendor)} account was, so it is only registered if somebody presses Register`;
  }
  return '';
}

/**
 * Why the sweep does not register this Yealink or Fanvil, or ''.
 *
 * Registering makes the phone a download password (credentialsForPhone), and
 * from then on it is refused without it. One that was set up by hand and
 * fetches its settings with none has no way to learn it short of a factory
 * reset, so it would quietly stop getting changes, and nobody asked for that.
 * A person who presses Register is told so first.
 *
 * Another handset put on the row since has fetched nothing: it is blank until
 * its maker is told about it, so it is not held.
 */
export function heldFromSweep(device, vendor) {
  if (PLATFORM_VENDORS.has(vendor) || !REDIRECT_VENDORS.has(vendor)) return '';
  if (!device.provisioned_at || device.provisioning_user || ['registered', REDIRECT_REMOVED].includes(device.redirect_status)) return '';
  if (device.provisioned_mac && device.provisioned_mac !== device.mac_address) return '';
  return 'this phone already gets its settings here, without a password of its own. Registering it gives it one, '
    + 'so it is only done if somebody presses Register';
}

/**
 * What one of the platform's makes needs that is missing, in a sentence, or ''.
 *
 * Asked before anything is sent and before any login is made, by the automatic
 * paths and the buttons alike.
 */
export function makerNeeds(device, tenant, vendor) {
  if (vendor === 'grandstream' && !String(device.serial_number || '').trim()) {
    return 'Grandstream registers a phone by its MAC and its serial number, and no serial number is recorded for this '
      + 'one. It is on the label under the phone. Add it to the phone under Devices.';
  }
  if (vendor === 'polycom' && !polyProfileReady(tenant)) {
    return tenant.poly_profile
      ? 'This account has a new provisioning login since its Poly ZTP profile was made. Change the login in the '
        + 'profile, then confirm it again under Phone provisioning.'
      : 'Poly needs a ZTP profile for this account, and only a person can make one in Poly\'s console. '
        + 'A full administrator does that once, under Phone provisioning.';
  }
  return '';
}

/**
 * Whether somebody has said this customer's Poly profile exists, and it holds
 * the login the account has now.
 *
 * Poly's API cannot make a profile, or show one. The portal can only take a
 * person's word -- so it takes it for one login, and asks again if that login
 * is replaced.
 */
export function polyProfileReady(tenant) {
  return Boolean(tenant?.poly_profile && tenant.provisioning_user && tenant.poly_profile_login === tenant.provisioning_user);
}

/** What the platform's two makes are told about a phone beyond the usual. */
export function makerDetails(device, tenant, vendor) {
  if (!PLATFORM_VENDORS.has(vendor)) return {};
  return {
    reference: makerReference(tenant),
    ...(vendor === 'polycom' ? { profile: tenant.poly_profile } : { inService: Boolean(device.provisioned_at) }),
  };
}

/**
 * A handset's own download password, where the make's flow gives it one.
 *
 * From the moment a phone has one, nothing without it is served. That suits a
 * maker whose cloud was always in the way. A Poly or a Grandstream may just as
 * well be set up by hand from the same screen, asking with no password at all,
 * and would be locked out of its own file -- so for those two none is made, and
 * the account's, which opens the door without ever closing it, is enough.
 */
export function credentialsForPhone(device, vendor) {
  return PLATFORM_VENDORS.has(vendor) ? { minted: false } : ensureDeviceCredentials(device);
}

/**
 * Whether this device is one the portal should be registering at all, and if
 * not, why -- so a caller can say so rather than silently doing nothing.
 */
export function redirectEligibility(deviceId, { explicit = false } = {}) {
  // Two kinds of "no", and they must not be reported the same way.
  //
  // `ordinary` is a device that is not the sort of thing this registers: an
  // app install, a handset with no MAC typed in yet, a make with no
  // redirection service. Nothing is wrong and nobody needs to act.
  //
  // `blocking` is a deployment or an account that cannot register *anything*
  // -- no API key, no provisioning URL, no address to send a phone to. Every
  // handset on it silently fails to reach the vendor, and somebody has to fix
  // one setting for all of them.
  //
  // Both used to return the same shape and neither was recorded, so a portal
  // with no PUBLIC_BASE_URL added phones, told the vendor nothing, and showed
  // every one of them as queued for ever with no reason anywhere. That is the
  // exact silence this whole feature exists to remove, and it had been left
  // sitting in the gate at the front of it.
  const ordinary = (reason) => ({ ok: false, blocking: false, reason });
  const blocking = (reason) => ({ ok: false, blocking: true, reason });

  const device = db.prepare('SELECT * FROM devices WHERE id = ?').get(Number(deviceId));
  if (!device) return ordinary('no such device');
  // A softphone has no MAC and no cloud to be redirected by; it is configured
  // by signing in.
  if (device.kind === 'mobile') return ordinary('an app install is not redirected');
  // A made-up phone with a made-up MAC. Its maker's cloud must never hear of it.
  if (isTestPhone(device)) return ordinary('a test phone is never registered with its maker');
  if (!device.mac_address) return ordinary('no MAC address yet');

  const vendor = vendorOfDevice(device);
  if (!REDIRECT_VENDORS.has(vendor)) {
    return ordinary(`${vendor || 'this make'} has no redirection service here`);
  }

  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(device.tenant_id);
  if (!tenant) return ordinary('the account no longer exists');
  if (!speaksTo(vendor, tenant)) return ordinary(`no ${makerName(vendor)} account is set up here`);
  if (!explicit) {
    const waits = leftForAPerson(device, vendor, accountFor(tenant, vendor));
    if (waits) return ordinary(waits);
  }
  if (!tenant.provisioning_token) {
    return blocking('this account has no provisioning URL, so there is nowhere to send the phone. '
      + 'Turn it on under Phone provisioning.');
  }

  const base = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
  if (!base) {
    return blocking('PUBLIC_BASE_URL is not set in server/.env, so there is no address to send the '
      + 'phone to. No handset on this deployment can be registered until it is.');
  }

  const account = accountFor(tenant, vendor);
  if (!account?.access_key_id) {
    return blocking(`no ${vendor} API key is set up, so the portal cannot tell them about this phone. `
      + 'Add it under Phone provisioning.');
  }
  const missing = makerNeeds(device, tenant, vendor);
  if (missing) return blocking(missing);

  return {
    ok: true,
    device,
    tenant,
    vendor,
    account,
    url: `${base}/prov/${tenant.provisioning_token}/`,
  };
}

/**
 * Records the outcome on the row, which is what every screen reads.
 *
 * The vendor's message *and which call produced it*. The drivers already carry
 * the path and the vendor's own code on the error, and this used to keep only
 * the sentence -- so "YMCS refused the request" was recorded identically
 * whether the account listing, the server entry or the device record was what
 * it refused. Those are three different problems with three different fixes,
 * and the one field that separates them was being dropped on the floor.
 */
function record(deviceId, status, err = '') {
  // The vendor's own sentence, plus the part only this portal knows: which
  // field it means here, where somebody types it -- and whether it is already
  // typed there, which changes the advice entirely. See redirectFailure.
  const serial = db.prepare('SELECT serial_number FROM devices WHERE id = ?').get(deviceId)?.serial_number ?? '';
  const message = redirectFailure(typeof err === 'string' ? err : String(err?.message ?? ''), { serial });
  const d = typeof err === 'string' ? null : err?.details;
  const where = [d?.path, d?.vendor_code ? `code ${d.vendor_code}` : '', d?.http_status ? `HTTP ${d.http_status}` : '']
    .filter(Boolean)
    .join(', ');
  db.prepare(
    `UPDATE devices SET redirect_status = ?, redirect_error = ?, redirect_at = datetime('now')
      WHERE id = ?`,
  ).run(status, `${message}${where ? ` [${where}]` : ''}`.slice(0, 500), deviceId);
}

/**
 * The credentials the phone will present back when it fetches its config,
 * minted on first use and kept.
 *
 * They have to be *created* here, not merely read. This is what makes the
 * provisioning URL safe to leave permanently reachable: the URL alone is a
 * token in a path, and a phone that presented nothing could be any phone. The
 * first version of this read the columns and registered whatever it found, so
 * a device that had never been through the provisioning screen was registered
 * with an empty password -- the phone would be redirected correctly, ask for
 * its file, and be refused. Which looks exactly like a redirect that never
 * happened.
 *
 * Lives here rather than in the provisioning route because both that route and
 * every automatic path need it, and two places inventing credentials for one
 * device is two places that can disagree about what the phone was told.
 */
export function ensureDeviceCredentials(device) {
  if (device.provisioning_user) {
    return { user: device.provisioning_user, password: decrypt(device.provisioning_password), minted: false };
  }
  const user = device.sip_username;
  const password = randomText(24);
  db.prepare('UPDATE devices SET provisioning_user = ?, provisioning_password = ? WHERE id = ?')
    .run(user, encrypt(password), device.id);
  // Say whether this call is what created it. A credential that already
  // existed belongs to the vendor and to whoever was handed it; one minted a
  // moment ago for a registration that then failed belongs to nobody, and
  // leaving it behind changes how the phone is served for a call that
  // achieved nothing. See the rollback in syncDeviceRedirect.
  return { user, password, minted: true };
}

/**
 * Undoes a handset's own credential that this call minted, for a registration
 * that then failed. The account's is given back by releaseTenantCredentials,
 * which has more to check.
 */
function unmint(creds, table, id) {
  if (!creds?.minted) return;
  db.prepare(`UPDATE ${table} SET provisioning_user = '', provisioning_password = '' WHERE id = ?`).run(id);
}

/**
 * The longest account provisioning password every vendor cloud will accept.
 *
 * Twenty rather than the twenty-four this used to mint, because Fanvil's FDPS
 * refuses the group outright:
 *
 *     apPassword exceeds maximum limit of 22
 *
 * That was every Fanvil registration on every account, since the length was
 * fixed in code and nothing here ever asked what a vendor would take. Our own
 * stub answered whatever it was sent, so the suite was green and the limit
 * only existed at Fanvil.
 *
 * Deliberately under the limit rather than at it. A cap is the shortest one of
 * these across every cloud the portal talks to, and the next vendor's is not
 * knowable from here; leaving room means the next one costs a constant rather
 * than a migration for every account that already minted one.
 *
 * Twenty characters of the alphabet in slug.js is about 117 bits, so nothing
 * is given up for it.
 */
export const VENDOR_PASSWORD_MAX = 20;

/**
 * The credentials handed to the *vendor*, which are the account's, not a
 * handset's.
 *
 * This is forced by how both Yealink clouds are shaped. Credentials live on
 * the RPS *server entry*, and a server entry is one URL -- which carries the
 * account's provisioning token, so there is one per account no matter how many
 * phones it has. There is nowhere to put a per-phone password.
 *
 * The first version of this sent the registering device's own credential, and
 * it looked right because the first phone worked. It could only ever be the
 * first: that phone's password went onto the shared server entry, and every
 * later handset was sent it, presented it, and was refused -- because a fetch
 * is checked against the row for the MAC that asked. A second phone on an
 * account was redirected perfectly and came up blank, which is the exact
 * failure this whole feature exists to prevent.
 *
 * Minted once per account and then stable. Stability matters: the entry is
 * matched by URL and reused, so a credential that changed would leave the
 * vendor handing out an old password with nothing here saying so.
 */
export function ensureTenantCredentials(tenant) {
  if (tenant.provisioning_user) {
    const held = decrypt(tenant.provisioning_password);
    /*
     * A credential minted under the old rule, which no longer fits every cloud.
     *
     * Accounts from before VENDOR_PASSWORD_MAX hold twenty-four characters and
     * Fanvil's FDPS takes twenty-two, so those accounts could not register a
     * Fanvil at all. The portal used to stop and tell somebody to clear the
     * credential by hand -- an instruction I got wrong twice, and one the
     * portal is better placed to carry out than a person is.
     *
     * Replacing it is safe for phones in service, which is the part that is
     * not obvious. The account credential is only ever the *first* one: a cloud
     * hands it over at zero-touch, the phone fetches its file with it, and that
     * file writes the handset's own credential into the phone. From the second
     * fetch onwards this is not what a phone presents -- see
     * provisioningCredential().
     *
     * What it costs is a factory reset on a handset whose cloud entry still
     * holds the old password, so the caller is told to register the rest again.
     * That cost is the same whoever does the replacing, and it is smaller than
     * an account that cannot provision a Fanvil.
     */
    if (held.length > VENDOR_PASSWORD_MAX) {
      const replacement = mintTenantCredentials(tenant);
      return { ...replacement, minted: false, replaced: true, was: held.length };
    }
    return { user: tenant.provisioning_user, password: held, minted: false };
  }
  /*
   * The username carries a random tail, and that is not decoration.
   *
   * Neither cloud can edit a credential once it is stored. Yealink matches an
   * existing server entry on URL *and username* and reuses it; FDPS can add and
   * delete a configuration group but not change one. So re-minting under the
   * same username -- which is exactly what Clear the account credential does --
   * left the vendor still handing out the old password, with the portal holding
   * a new one and nothing anywhere saying they had diverged. The remedy for a
   * bad credential quietly did not remedy it.
   *
   * A username that differs every mint makes the entry not match, so the next
   * registration creates a fresh one carrying the new password, and a phone
   * factory-reset later is sent something that works.
   */
  return { ...mintTenantCredentials(tenant), minted: true };
}

/**
 * Handsets on this account whose cloud entry still holds the old credential.
 *
 * Reported after a replacement so the count in front of somebody is the work
 * left, rather than a general instruction to re-register everything.
 */
function otherRegistered(tenantId, exceptDeviceId) {
  return db
    .prepare(
      `SELECT COUNT(*) AS n FROM devices
        WHERE tenant_id = ? AND id != ? AND status IN ('active', 'emergency_only') AND redirect_status = 'registered'`,
    )
    .get(tenantId, exceptDeviceId).n;
}

/** Writes a fresh account credential. See ensureTenantCredentials for the why. */
function mintTenantCredentials(tenant) {
  const user = `prov-${tenant.slug}-${randomText(6)}`;
  const password = randomText(VENDOR_PASSWORD_MAX);
  // A new credential is one no vendor has been handed yet, whatever was true
  // of the one it replaces.
  db.prepare(
    `UPDATE tenants SET provisioning_user = ?, provisioning_password = ?, provisioning_sent_at = NULL
      WHERE id = ?`,
  ).run(user, encrypt(password), tenant.id);
  return { user, password };
}

/**
 * Gives back an account credential this call minted, for a registration that
 * then failed -- unless a vendor is holding it after all.
 *
 * The account's credential is one per account, so "this call minted it" does
 * not mean "only this call used it". A second registration that began while
 * this one was waiting on the vendor read the same credential and may have
 * sent it; clearing it then leaves the vendor handing out a password the
 * portal no longer has, on a row that says registered.
 *
 * So it is cleared only while it is still the one this call minted and
 * nothing has recorded a vendor accepting it. The other order -- cleared
 * here first, accepted by a vendor afterwards -- is settleTenantCredentials'
 * to put right.
 */
export function releaseTenantCredentials(creds, tenantId) {
  if (!creds?.minted) return false;
  return db
    .prepare(
      `UPDATE tenants SET provisioning_user = '', provisioning_password = ''
        WHERE id = ? AND provisioning_user = ? AND provisioning_sent_at IS NULL`,
    )
    .run(tenantId, creds.user).changes > 0;
}

/**
 * Squares the account with what a vendor has just accepted.
 *
 * Called in the same turn as the vendor's answer, with the credential that
 * was sent. Three things can be true of the account by then:
 *
 *   `held`        it still holds that credential. Noted as handed to a
 *                 vendor, which is what stops a failure elsewhere clearing it.
 *
 *   `restored`    it holds none: a registration that minted this credential
 *                 failed in the meantime and gave it back, not knowing it was
 *                 on its way to a vendor. The vendor has it now, so the
 *                 account has it again.
 *
 *   `superseded`  it holds a different one, minted since. Two cannot both be
 *                 the account's, and the newer is the one every later phone
 *                 will be sent -- so the caller registers this phone again
 *                 with `current`.
 */
export function settleTenantCredentials(tenantId, sent) {
  const row = db
    .prepare('SELECT provisioning_user, provisioning_password FROM tenants WHERE id = ?')
    .get(tenantId);
  if (!row) return { state: 'held' };
  if (row.provisioning_user === sent.user) {
    db.prepare(
      `UPDATE tenants SET provisioning_sent_at = coalesce(provisioning_sent_at, datetime('now')) WHERE id = ?`,
    ).run(tenantId);
    return { state: 'held' };
  }
  if (!row.provisioning_user) {
    db.prepare(
      `UPDATE tenants
          SET provisioning_user = ?, provisioning_password = ?, provisioning_sent_at = datetime('now')
        WHERE id = ?`,
    ).run(sent.user, encrypt(sent.password), tenantId);
    return { state: 'restored' };
  }
  return {
    state: 'superseded',
    current: { user: row.provisioning_user, password: decrypt(row.provisioning_password), minted: false },
  };
}

/**
 * Registers one MAC, and returns once the credential the vendor was given is
 * the one the account holds.
 *
 * The one place the account credential is sent from, so that the register
 * button, Register all and the automatic sync cannot come to different
 * conclusions about what the vendor is holding.
 *
 * `args` is everything `driver.register` takes except the credential. Returns
 * the vendor's answer and the credential that ended up at the vendor, which
 * is not always the one passed in -- see `superseded` above. One further
 * attempt is made for that, and a second replacement inside the same
 * registration is thrown: something is minting credentials in a loop, and the
 * caller's ordinary failure path records it for the sweep to retry.
 */
export async function registerWithAccountCredentials(driver, tenantId, creds, args) {
  let using = creds;
  for (let attempt = 0; ; attempt += 1) {
    const outcome = await driver.register({
      ...args,
      user: using.user,
      password: using.password,
      // A second attempt is for a MAC the vendor accepted a moment ago.
      ...(attempt ? { replace: true } : {}),
    });
    const settled = settleTenantCredentials(tenantId, using);
    if (settled.state !== 'superseded') return { outcome, creds: using };
    if (attempt) {
      throw new Error(
        'the account\'s provisioning credential was replaced twice while this phone was being registered',
      );
    }
    using = settled.current;
  }
}

/**
 * Tells the vendor's cloud about this device. Never throws.
 *
 * Returns what happened so a route can put it in its response, and records the
 * same on the row so a screen opened later says the same thing.
 *
 * `explicit` is for a caller acting on a person's request to register *this*
 * phone. Everything else -- an edit, a create, the sweep -- is the portal
 * keeping the cloud in step by itself, and that must not undo a removal
 * somebody asked for.
 *
 * `follow` is an edit that gave a registered phone another MAC: the new one is
 * the same phone as far as the person is concerned, so it is registered as the
 * old one was. See leftForAPerson.
 *
 * Takes its turn for the phone's MAC first -- see lib/redirect-lock.js -- so
 * that it is never part-way through while a Register, a Deregister or a
 * forget for the same MAC is. Everything it decides, it decides from the row
 * as it stands once that turn has come.
 */
export async function syncDeviceRedirect(deviceId, options = {}) {
  const macNow = () =>
    db.prepare('SELECT mac_address FROM devices WHERE id = ?').get(Number(deviceId))?.mac_address ?? '';
  // The turn is for a MAC, and the phone's MAC is what an edit changes. One
  // that moved while this waited means the turn taken is for the wrong
  // handset, so it is given up and taken again for the right one. Twice is
  // enough: a phone being edited faster than that is left to the sweep.
  for (let turn = 0; turn < 2; turn += 1) {
    const mac = macNow();
    const moved = Symbol('moved');
    const res = await withRedirectLock(mac, () => (macNow() === mac ? syncInTurn(deviceId, options) : moved));
    if (res !== moved) return res;
  }
  return {
    attempted: false,
    ok: false,
    blocking: false,
    reason: 'the phone was being changed while this waited its turn; the sweep picks it up',
  };
}

/** The sync itself, for a caller that holds the turn for this phone's MAC. */
async function syncInTurn(deviceId, { reason = 'changed', explicit = false, follow = false } = {}) {
  // Before anything is looked up or recorded. The eligibility check below
  // writes `blocked` on an account that cannot register, and `blocked` is a
  // state the sweep retries -- so a removed phone that was merely edited on a
  // half-configured account would have been quietly put back in the queue.
  if (!explicit) {
    const held = db.prepare('SELECT redirect_status FROM devices WHERE id = ?').get(Number(deviceId));
    if (held?.redirect_status === REDIRECT_REMOVED) {
      return {
        attempted: false,
        ok: false,
        blocking: false,
        removed: true,
        reason: 'its redirect was removed on purpose, so it is left alone until somebody registers it again',
      };
    }
  }

  const check = redirectEligibility(deviceId, { explicit: explicit || follow });
  if (!check.ok) {
    // A device with no MAC yet, or a Polycom, is in a perfectly ordinary
    // state and writes no status -- otherwise every softphone in the estate
    // would show as a problem.
    //
    // Something that stops the whole account registering is recorded, because
    // it is actionable and it is the answer to "why is nothing reaching the
    // vendor". Left silent it was invisible on every screen.
    if (check.blocking) record(deviceId, 'blocked', check.reason);
    return { attempted: false, ...check };
  }

  const { device, tenant, vendor, account, url } = check;
  const driver = redirectDriverOverride() || driverForAccount(account);
  if (!driver) return { attempted: false, ok: false, reason: `No redirection service is set up for ${vendor}` };

  // The account's credential goes to the vendor -- see ensureTenantCredentials
  // for why it cannot be the handset's. The handset still gets its own, which
  // is what the portal hands to an installer and what keeps a phone servable
  // if somebody configures it by hand.
  const creds = ensureTenantCredentials(tenant);
  const deviceCreds = credentialsForPhone(device, vendor);
  const model = device.phone_model_id
    ? db.prepare('SELECT model FROM phone_models WHERE id = ?').get(device.phone_model_id)?.model
    : undefined;

  // Whether the phone was deregistered while this call was away asking the
  // vendor. The check at the top of this function only covers a removal that
  // had already happened; one that lands during the await below would be
  // overwritten by whatever this writes when it comes back -- `registered` or
  // `failed`, both of which put the phone back among the ones the portal
  // keeps registered. Read again after the await, and in the same turn as the
  // write that follows, so nothing can come between the two.
  //
  // Not asked of an explicit call. That is a person registering the phone,
  // and of two people's actions on one handset the later one stands.
  const removedMeanwhile = () =>
    !explicit
    && db.prepare('SELECT redirect_status FROM devices WHERE id = ?').get(device.id)?.redirect_status
      === REDIRECT_REMOVED;

  try {
    const { outcome, creds: sent } = await registerWithAccountCredentials(driver, tenant.id, creds, {
      mac: device.mac_address,
      url,
      model,
      // The vendor's second identifier for the same handset. Sent when known
      // and left out when not, so a device recorded before this existed still
      // registers exactly as it did rather than being refused for a field it
      // never had.
      serial: device.serial_number || '',
      // This MAC already has a record at the vendor and something about it has
      // changed. The driver tries a plain add first and only replaces the
      // record if the vendor refuses one -- see YmcsRedirect.register. Read
      // from the row rather than passed in, so every caller gets it right
      // without having to know the rule.
      replace: device.redirect_status === 'registered',
      ...makerDetails(device, tenant, vendor),
    });
    if (removedMeanwhile()) {
      // The row stays removed. But this registration may have reached the
      // vendor after the removal did, in which case the vendor is pointing the
      // handset here again -- so it is taken away once more. Harmless if the
      // order was the other way round: a vendor that no longer holds the MAC
      // is a removal that has happened. See removeAtVendor.
      const why = await removeAtVendor(driver, device.mac_address, makerDetails(device, tenant, vendor));
      // And one more look, because that took time too. If somebody pressed
      // Register while the MAC was being taken away again, the row now says
      // registered -- and the removal just sent may have reached the vendor
      // after their registration did. Theirs is the later request and it is
      // the one that stands, so it is sent again rather than left to chance.
      // Explicit, so this cannot come back round to here.
      const now = db.prepare('SELECT redirect_status FROM devices WHERE id = ?').get(device.id);
      if (now?.redirect_status === 'registered') {
        return syncDeviceRedirect(deviceId, { reason: 'registered again during a sync', explicit: true });
      }
      if (why) {
        db.prepare('UPDATE devices SET redirect_error = ? WHERE id = ? AND redirect_status = ?').run(
          (`A registration that was already under way finished after this phone was deregistered, and `
            + `${vendor} could not be asked to undo it: ${why}. Deregister it again.`).slice(0, 500),
          device.id,
          REDIRECT_REMOVED,
        );
      }
      console.log(`[redirect] ${device.mac_address} was deregistered during a sync (${reason}); left removed`);
      return {
        attempted: true,
        ok: false,
        removed: true,
        reason: 'it was deregistered while this was under way, so it is left removed',
        ...(why ? { error: why } : {}),
      };
    }
    // Registered, but say so with the caveat when there is one. The phone will
    // be redirected either way, so this is not a failure -- but a handset that
    // needed its Machine ID and did not get it will refuse, and this row is
    // the only place that could ever explain why.
    record(deviceId, 'registered', outcome?.warning ?? '');
    // A MAC that is in service is not one to forget. Without this, a handset
    // deleted and re-added while the vendor was unreachable could be
    // unregistered by the drain right after being registered here.
    unqueueForget({ tenantId: device.tenant_id, vendor, mac: device.mac_address });
    console.log(`[redirect] ${device.mac_address} -> ${tenant.name} (${reason})`);
    // The username, never the password. It is what the vendor's server entry
    // should show, so it is the one field that lets somebody compare the two
    // consoles without either of them printing a secret.
    return {
      attempted: true,
      ok: true,
      mac: device.mac_address,
      url,
      credential_user: sent.user,
      // Set only when this call had to replace an account credential no cloud
      // would take. Nothing about this handset is wrong, but the *other*
      // registered phones now have cloud entries holding the old password, and
      // a factory reset on one of those needs them registered again first.
      ...(creds.replaced
        ? { credential_replaced: true, others_to_register: otherRegistered(tenant.id, device.id) }
        : {}),
    };
  } catch (err) {
    // The vendor's own words, kept. "Register failed" sends somebody to the
    // wrong place; "device not found in your account" is a conversation with
    // a supplier, and the two look identical once summarised.
    //
    // Unless the phone was deregistered in the meantime. `failed` is a state
    // the sweep retries, so recording it would undo the removal a quarter of
    // an hour later; and a registration that did not happen is exactly what a
    // removed phone wants.
    const removed = removedMeanwhile();
    if (!removed) record(deviceId, 'failed', err);
    // Give back the credentials this call invented. The vendor was never told
    // them, so nothing holds them -- but an account credential is one per
    // account and the endpoint offers it to every handset on it, so a
    // registration that failed used to leave a password behind that changed
    // how the whole account was served. A credential that already existed is
    // left alone: the cloud is holding that one. So is one this call minted
    // that another registration has sent in the meantime.
    releaseTenantCredentials(creds, tenant.id);
    unmint(deviceCreds, 'devices', device.id);
    console.error(`[redirect] ${device.mac_address} failed: ${err.message}`);
    return { attempted: true, ok: false, error: err.message, ...(removed ? { removed: true } : {}) };
  }
}

/**
 * What one vendor account holds, by whichever means that account supports.
 *
 * Two ways to ask, and they answer different amounts of the question:
 *
 *   *Enumerate.* `listDevices()` returns everything the account holds, which
 *   is the only way to find a MAC the cloud points here that this portal has
 *   no device for. Fanvil and YMCS both do this properly.
 *
 *   *Ask about the MACs we already know.* `checkMac()` answers "do you hold
 *   this one" for a MAC we name. It settles whether a row claiming to be
 *   registered really is -- which is the more serious of the two findings --
 *   and it cannot discover anything we did not already ask about.
 *
 * The fallback exists because of one specific gap: on the Yealink RPS JSON
 * API, `device/list` is inferred from `server/list` rather than read from
 * Yealink's documentation, which is not reachable from here. If that inference
 * is wrong the call 404s. Falling back to checkMac means a wrong guess costs
 * the orphan half of one screen instead of the whole screen, and the console
 * says which half it got rather than quietly reporting no orphans.
 *
 * checkMac is bounded because it is one request per handset: an estate of two
 * thousand phones must not become two thousand calls to a vendor because
 * somebody opened a tab.
 */
export async function vendorDevicesFor({ driver, owner = '', macs = [], claimed = macs, limit = 400 } = {}) {
  if (driver && typeof driver.listDevices !== 'function' && typeof driver.checkMac === 'function') {
    return askedOneByOne({ driver, owner, macs: claimed });
  }
  if (typeof driver?.listDevices === 'function') {
    try {
      const rows = await driver.listDevices();
      return {
        devices: rows.map((raw) => ({ ...normaliseVendorDevice(raw), account: owner })),
        // Everything this account holds, so orphans can be found.
        enumerated: true,
        // An answer was obtained, so "not at the vendor" may be claimed.
        readable: true,
        error: '',
      };
    } catch (err) {
      // Only worth falling back when there is another way to ask. A network
      // failure is not one -- checkMac would fail identically, several hundred
      // times, and turn a slow screen into an unusable one.
      if (err.details?.retry || typeof driver.checkMac !== 'function') {
        return { devices: [], enumerated: false, readable: false, error: err.message };
      }
      const found = [];
      for (const mac of macs.slice(0, limit)) {
        // One refusal must not lose the answers already gathered.
        const held = await driver.checkMac(mac).catch(() => ({ known: false }));
        if (held.known) found.push({ ...normaliseVendorDevice(held.detail ?? {}), mac, account: owner });
      }
      return {
        devices: found,
        // Only the MACs we named, so an orphan cannot be seen from here.
        enumerated: false,
        // But every MAC this portal knows was asked about, which settles the
        // "not at the vendor" question exactly.
        readable: true,
        error:
          `${err.message} -- so this account was checked one MAC at a time instead. That settles `
          + 'which phones are missing at the vendor, but cannot find MACs the vendor holds that this '
          + 'portal does not know about.',
      };
    }
  }
  return {
    devices: [],
    enumerated: false,
    readable: false,
    error: 'This portal cannot list devices for that make',
  };
}

/**
 * The same for a maker that has no list at all, which is Poly.
 *
 * Only about the phones this portal says are registered: those are the ones
 * whose rows could be wrong, and it is one question each. A few at a time, and
 * not without end, because somebody is waiting for the page.
 */
const ONE_BY_ONE = 200;
async function askedOneByOne({ driver, owner, macs }) {
  const asked = macs.slice(0, ONE_BY_ONE);
  const devices = [];
  let unsure = macs.length > asked.length ? `only the first ${ONE_BY_ONE} phones were asked about` : '';
  let stopped = '';
  const queue = [...asked];
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (queue.length && !stopped) {
      const mac = queue.shift();
      try {
        const held = await driver.checkMac(mac);
        if (held.known) devices.push({ ...normaliseVendorDevice(held.detail ?? {}), mac, account: owner });
        // Neither a yes nor a no. The phone cannot be called missing on it.
        else if (!held.absent) unsure = String(held.detail || 'it did not say whether it holds a phone');
      } catch (err) {
        unsure = err.message;
        // It did not answer, or did not accept the login: nor will it for the rest.
        if (err.details?.retry || err.details?.http_status === 401) stopped = err.message;
      }
    }
  }));
  const readable = !unsure;
  return {
    devices,
    enumerated: false,
    readable,
    error: `${makerName(driver.vendor)} has no list of the phones it holds, so it was asked about each phone this portal says is `
      + 'registered. Phones it holds that this portal does not know about cannot be found this way.'
      + (unsure ? ` Not every phone could be settled: ${unsure}.` : ''),
  };
}

/**
 * What the vendor holds, matched against what the portal believes.
 *
 * Pure, and separate from the route that feeds it, because the join is the
 * whole substance of the console and it has three outcomes that are easy to
 * get subtly wrong:
 *
 *   `linked`       both sides have this MAC. Nothing to do.
 *
 *   `vendor_only`  the cloud still points this MAC here and no device on this
 *                  portal has it. It accumulates in silence -- a phone deleted
 *                  while the vendor was unreachable, a MAC corrected on a row,
 *                  hardware moved between platforms -- and is discovered when
 *                  somebody plugs the handset in and it is refused.
 *
 *   `portal_only`  a row that says `registered` about a MAC the vendor has
 *                  never heard of. The record here is simply wrong, and every
 *                  other screen reports the phone as fine.
 *
 *   `removed_here` both sides have this MAC, and this portal's row says the
 *                  redirect was removed on purpose. Not `linked`: that reads
 *                  as agreement and is hidden by default, and this is the
 *                  opposite -- the vendor is still sending a handset here
 *                  that somebody asked it to stop sending. Either the MAC
 *                  came back after the vendor agreed to drop it -- put there
 *                  again by hand in the vendor's own console, or by another
 *                  system using the same account -- or the vendor could not
 *                  be asked at the time, which the row then says. See
 *                  markRedirectRemoved.
 *
 * The asymmetry in that last one is deliberate and is the part worth stating:
 * only devices *claiming* to be registered count. A handset that has never
 * been registered, or whose registration failed and says so on its row, is
 * already being reported honestly and is not a disagreement.
 *
 * @param vendorDevices  normalised rows, each carrying the `account` it came
 *   from. A MAC may appear more than once -- two resellers' accounts can both
 *   hold it, which is itself worth seeing rather than resolving silently.
 * @param portalDevices  device rows joined to their model, tenant and reseller.
 * @param complete  whether every configured account for this make was actually
 *   read. `portal_only` is a claim about absence, and absence can only be
 *   claimed from a complete answer: if one reseller's key had expired, or no
 *   account is set up at all, then a MAC we did not find might be sitting in
 *   the account we could not ask. Saying "missing at the vendor" there is
 *   worse than saying nothing -- it is a screenful of red about phones that
 *   are very likely fine, and the one thing that would destroy trust in this
 *   console is it crying wolf. `vendor_only` and `linked` are claims about
 *   what we *did* see, so they stand either way.
 */
export function reconcileVendorDevices({
  vendorDevices = [], portalDevices = [], complete = true,
} = {}) {
  const byMac = new Map(portalDevices.map((r) => [r.mac_address, r]));

  // Collected rather than mapped, so a MAC in two accounts keeps both.
  const held = new Map();
  for (const row of vendorDevices) {
    if (!row?.mac) continue;
    const already = held.get(row.mac);
    if (already) {
      // Only a *different* account is a second holder. One account listing a
      // MAC twice is not a conflict and must not be drawn as one -- these
      // lists are paged, and a cloud that shifts a row between pages returns
      // the same MAC twice as a matter of course.
      if (row.account && row.account !== already.account && !already.also_in.includes(row.account)) {
        already.also_in.push(row.account);
      }
      continue;
    }
    held.set(row.mac, { ...row, also_in: [] });
  }

  const line = (mac, vendorSide, portalSide) => ({
    mac,
    state:
      vendorSide && portalSide
        ? portalSide.redirect_status === REDIRECT_REMOVED ? 'removed_here' : 'linked'
        : vendorSide ? 'vendor_only' : 'portal_only',
    vendor_account: vendorSide?.account ?? '',
    vendor_model: vendorSide?.model ?? '',
    vendor_ip: vendorSide?.ip ?? '',
    vendor_points_at: vendorSide?.points_at ?? '',
    vendor_owner: vendorSide?.owner ?? '',
    vendor_created: vendorSide?.created ?? '',
    vendor_serial: vendorSide?.serial ?? '',
    also_in: vendorSide?.also_in ?? [],
    device_id: portalSide?.id ?? null,
    label: portalSide?.label ?? '',
    tenant_name: portalSide?.tenant_name ?? '',
    reseller_name: portalSide?.reseller_name ?? '',
    // Always the portal's. FDPS carries no serial at all, and where a cloud
    // does return one it is reported beside this rather than instead of it --
    // the two disagreeing is the interesting case and one column would hide it.
    serial_number: portalSide?.serial_number ?? '',
    model: portalSide
      ? `${portalSide.model_vendor ?? portalSide.device_vendor ?? ''} ${portalSide.model_name ?? ''}`.trim()
      : '',
    device_status: portalSide?.status ?? '',
    redirect_status: portalSide?.redirect_status ?? '',
    redirect_error: portalSide?.redirect_error ?? '',
    redirect_at: portalSide?.redirect_at ?? null,
    provisioned_at: portalSide?.provisioned_at ?? null,
    provisioned_ip: portalSide?.provisioned_ip ?? '',
    provisioned_agent: portalSide?.provisioned_agent ?? '',
    refused_at: portalSide?.refused_at ?? null,
    refused_reason: portalSide?.refused_reason ?? '',
  });

  const rows = [];
  for (const [mac, vendorSide] of held) rows.push(line(mac, vendorSide, byMac.get(mac) ?? null));
  if (complete) {
    for (const portalSide of portalDevices) {
      if (held.has(portalSide.mac_address)) continue;
      if (portalSide.redirect_status !== 'registered') continue;
      rows.push(line(portalSide.mac_address, null, portalSide));
    }
  }

  // Worst first. A console somebody opens to find a problem should not make
  // them page through the phones that are fine to reach it.
  const order = { portal_only: 0, vendor_only: 1, removed_here: 2, linked: 3 };
  rows.sort((a, b) => order[a.state] - order[b.state] || a.mac.localeCompare(b.mac));
  return rows;
}

/**
 * Notes that a MAC should stop being pointed here, without doing it yet.
 *
 * Synchronous, so it can be called from inside a transaction and from the
 * teardown helpers that delete a person's handsets along with their line --
 * paths that are several layers deep in synchronous code and cannot be made to
 * await a supplier's API.
 *
 * The queue is what makes the unregister survivable. Doing it inline and
 * swallowing the failure -- which is what this used to be -- meant that a
 * vendor that happened to be down at that moment left a permanent stale
 * pointer, because the device row was already gone and nothing remembered the
 * MAC to retry with.
 */
export function queueForget({ tenantId, vendor, mac }) {
  if (!mac || !REDIRECT_VENDORS.has(vendor)) return false;
  // A test phone's address was never sent to anybody, so there is nobody to
  // take it back from, and this is the last place that could tell a maker of it.
  if (isMadeUpMac(mac)) return false;
  // Nor was a phone whose maker the platform has no account with.
  if (PLATFORM_VENDORS.has(vendor)) {
    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
    if (!tenant || !speaksTo(vendor, tenant)) return false;
  }
  db.prepare(
    `INSERT INTO redirect_orphans (tenant_id, vendor, mac) VALUES (?,?,?)
       ON CONFLICT(tenant_id, vendor, mac) DO NOTHING`,
  ).run(tenantId, vendor, mac);
  return true;
}

/** Drops a queued forget, for a MAC that has come back into service. */
function unqueueForget({ tenantId, vendor, mac }) {
  db.prepare('DELETE FROM redirect_orphans WHERE tenant_id = ? AND vendor = ? AND mac = ?')
    .run(tenantId, vendor, mac);
}

/** A live driver for whichever account covers this tenant, or null. */
function driverFor(tenant, vendor) {
  const account = accountFor(tenant, vendor);
  if (!account?.access_key_id) return null;
  return redirectDriverOverride() || driverForAccount(account);
}

/**
 * Stops the cloud pointing a MAC anywhere. Never throws.
 *
 * Takes the MAC rather than a device id because the commonest callers are a
 * device being deleted and a MAC being replaced -- in both, the row either no
 * longer exists or no longer carries the MAC that needs forgetting.
 *
 * Queued first, then attempted. A vendor that refuses leaves the MAC on the
 * queue for the sweep; one that agrees clears it.
 *
 * Queued at once, before waiting for anything, so a process that dies while
 * this waits its turn has still remembered the MAC. The vendor is then asked
 * in turn for that MAC -- see lib/redirect-lock.js -- so an unregister is
 * never in flight while a registration for the same handset is.
 */
export async function forgetDeviceRedirect(item) {
  if (!queueForget(item)) return { attempted: false };
  return withRedirectLock(item.mac, () => forgetInTurn(item));
}

/** The forget itself, for a caller that holds the turn for this MAC. */
async function forgetInTurn({ tenantId, vendor, mac }) {
  // Again, now that the turn has come. A registration that finished while
  // this waited takes the MAC off the queue, as it should for a MAC that is
  // back in service -- but whoever called this has decided the MAC is to go,
  // and if the vendor then refuses, something has to remember to ask again.
  if (!queueForget({ tenantId, vendor, mac })) return { attempted: false };
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
  if (!tenant) return { attempted: false };
  const driver = driverFor(tenant, vendor);
  if (!driver) return { attempted: false };

  try {
    const reference = PLATFORM_VENDORS.has(vendor) ? makerReference(tenant) : '';
    await driver.unregister({ mac, ...(reference ? { reference } : {}) });
    unqueueForget({ tenantId, vendor, mac });
    console.log(`[redirect] ${mac} unregistered`);
    return { attempted: true, ok: true };
  } catch (err) {
    // The maker holds it, and not because of this account: another customer's
    // phone with the same MAC typed in, or one the owner added by hand. There
    // is nothing here to take back, however often it is asked.
    if (err.details?.not_ours) {
      unqueueForget({ tenantId, vendor, mac });
      console.log(`[redirect] ${mac} left where it is: ${err.message}`);
      return { attempted: true, ok: true, left: true };
    }
    // Deliberately not thrown. A handset that could not be unregistered is a
    // stale pointer at the vendor; failing the delete over it would leave the
    // portal unable to remove its own record, which is worse. It stays on the
    // queue, so unlike before, it is not lost.
    db.prepare(
      `UPDATE redirect_orphans
          SET attempts = attempts + 1, last_error = ?, tried_at = datetime('now')
        WHERE tenant_id = ? AND vendor = ? AND mac = ?`,
    ).run(String(err.message).slice(0, 500), tenantId, vendor, mac);
    console.error(`[redirect] ${mac} could not be unregistered: ${err.message}`);
    // `unreachable` is "the vendor was never asked" -- its cloud did not
    // answer, or the account's address is one the portal will not fetch from.
    // It is true of the account, not of this MAC, which is what lets the
    // drain stop asking for the rest of that account's MACs.
    return { attempted: true, ok: false, error: err.message, unreachable: Boolean(err.details?.retry) };
  }
}

/** Counts an attempt that was not made, because its account cannot be asked. */
function markForgetFailed({ tenantId, vendor, mac }, why) {
  db.prepare(
    `UPDATE redirect_orphans
          SET attempts = attempts + 1, last_error = ?, tried_at = datetime('now')
      WHERE tenant_id = ? AND vendor = ? AND mac = ?`,
  ).run(String(why).slice(0, 500), tenantId, vendor, mac);
}

/**
 * Whether the vendor has stopped pointing a MAC here. '' when it has, and
 * otherwise why not.
 *
 * A vendor refusing to delete a MAC it does not have is the commonest
 * refusal there is -- the phone was never registered, or was removed in
 * their console -- and it means the job is done. So a refusal is followed
 * by the question that settles it: do you hold this MAC? Only the vendor
 * saying, in so many words, that it does not (`absent`) makes the removal
 * done. A lookup that failed, or answered without a verdict, or said yes,
 * leaves the refusal standing -- `known: false` is not enough, because it
 * is also what an answer nobody could read comes out as.
 */
export async function removeAtVendor(driver, mac, { reference } = {}) {
  try {
    await driver.unregister({ mac, ...(reference ? { reference } : {}) });
    return '';
  } catch (err) {
    if (!err.details?.retry && typeof driver.checkMac === 'function') {
      const held = await driver.checkMac(mac).catch(() => null);
      if (held?.absent === true) return '';
    }
    return String(err.message || 'the vendor did not answer');
  }
}

/**
 * Records that a handset's redirect was taken away because somebody asked,
 * in the one state nothing automatic acts on.
 *
 * Different from forgetting a deleted phone in the respect that decides
 * everything else: the device row is still here. So the row has to *say* the
 * redirect was removed -- otherwise the sweep, whose whole job is to register
 * rows that are not registered, registers it again on its next pass.
 *
 * Only the record. Asking the vendor is the caller's job, with removeAtVendor,
 * and this is for after the vendor has agreed: a row that says `removed` about
 * a MAC the vendor is still pointing here would be the portal claiming a thing
 * nobody established.
 *
 * Which is also why a forget still queued for this MAC is dropped. The vendor
 * has just confirmed it is gone, so there is nothing left for the drain to do
 * -- and a vendor asked to delete a MAC it no longer holds refuses, which
 * would keep that row on the queue for ever.
 *
 * `vendorAsked` is whether the caller actually put the question. There is one
 * case where it could not: a make with a redirection service and no account
 * set up to reach it -- the API key was never entered, or has been taken away
 * since the phone was registered. The row is still marked, because the portal
 * must stop registering the phone either way, but it says the vendor was not
 * asked rather than letting "removed" stand for something nobody checked.
 *
 * `mac` and `vendor` are what the caller asked the vendor about, when it
 * asked. That took time, and the row is read afresh here: if the phone's MAC
 * was corrected or its make changed in the meantime, the edit has already
 * forgotten the old MAC and registered the new one, and marking the row now
 * would say `removed` about a handset the vendor is still pointing here.
 * Nothing is written and false comes back, as it does for a row that is gone.
 */
export function markRedirectRemoved(deviceId, { vendorAsked = true, mac, vendor: askedVendor } = {}) {
  const device = db.prepare('SELECT * FROM devices WHERE id = ?').get(Number(deviceId));
  if (!device) return false;
  const vendor = vendorOfDevice(device);
  if (mac !== undefined && device.mac_address !== mac) return false;
  if (askedVendor !== undefined && vendor !== askedVendor) return false;
  // Of the platform's two makes, only a phone they were told about has anything
  // left there to delete.
  const unasked = !vendorAsked && Boolean(device.mac_address) && REDIRECT_VENDORS.has(vendor)
    && (!PLATFORM_VENDORS.has(vendor) || device.redirect_status === 'registered');
  db.prepare(
    `UPDATE devices SET redirect_status = ?, redirect_error = ?, redirect_at = datetime('now')
      WHERE id = ?`,
  ).run(
    REDIRECT_REMOVED,
    unasked
      ? `${makerName(vendor)} was not asked to drop this MAC, because no ${makerName(vendor)} account is set up to ask with. `
        + 'If the MAC is in their console, delete it there.'
      : '',
    device.id,
  );
  // Only when the vendor confirmed it. An unasked removal leaves the queue as
  // it is: the drain is what decides about a MAC nobody could ask about.
  if (device.mac_address && !unasked) {
    unqueueForget({ tenantId: device.tenant_id, vendor, mac: device.mac_address });
  }
  return true;
}

/**
 * Works through the MACs still waiting to be forgotten.
 *
 * A queued MAC that some live device now carries is dropped rather than sent:
 * a handset deleted and re-added while the vendor was unreachable would
 * otherwise be unregistered by the drain moments after being registered by the
 * sync, and the phone would come up blank with every screen here saying it was
 * fine.
 *
 * Least-tried first, then oldest. Oldest first alone took the same fifty rows
 * every time, and a row that fails stays the oldest: fifty MACs on an account
 * whose vendor will not answer were the whole of every pass, and nothing
 * queued after them -- on any account, with any vendor -- was ever reached.
 * A row that has failed now waits behind everything that has been tried
 * fewer times, so one account's trouble is its own.
 *
 * Least-tried first has the opposite hole, though, and it is not left open:
 * while fresh rows keep arriving a pass at a time, a row that failed once
 * while its vendor was down would never be at the front again, and a deleted
 * handset would stay pointed here after the vendor came back. So a fifth of
 * each pass is kept for whatever has waited longest since it was last looked
 * at. Trying a row sends it to the back of that line, which makes it a
 * rotation through the whole queue: every row gets a turn, however many
 * newer ones there are and however often its neighbours fail.
 *
 * And an account that cannot be asked is asked once. When a vendor's cloud
 * does not answer, or the saved address is one the portal will not fetch
 * from, the next MAC on that account would fail the same way after the same
 * wait. The rest of that account's rows in this pass are counted as tried,
 * with the reason, and not sent.
 */
export async function drainForgotten({ limit = 50 } = {}) {
  const kept = limit > 1 ? Math.max(1, Math.floor(limit / 5)) : 0;
  const rows = db
    .prepare('SELECT * FROM redirect_orphans ORDER BY attempts, created_at, id LIMIT ?')
    .all(limit - kept);
  if (kept) {
    const taken = new Set(rows.map((row) => row.id));
    // A pass's worth, so the ones already taken above can be passed over
    // and the share still be filled.
    const longest = db
      .prepare('SELECT * FROM redirect_orphans ORDER BY COALESCE(tried_at, created_at), id LIMIT ?')
      .all(limit);
    for (const row of longest) {
      if (rows.length >= limit) break;
      if (!taken.has(row.id)) rows.push(row);
    }
  }

  let forgotten = 0;
  let failed = 0;
  // account id -> why it could not be asked, for the length of this pass.
  const unreachable = new Map();
  for (const row of rows) {
    // The stored row spells it tenant_id and everything that acts on a MAC
    // takes tenantId. Translated once, here: passing the row straight through
    // silently loses the account, and both the insert and the delete then
    // operate on nothing -- so a queued MAC could never be drained *or*
    // dropped, and the drain would work on the same row every quarter hour
    // forever.
    const item = { tenantId: row.tenant_id, vendor: row.vendor, mac: row.mac };

    // Decided in turn for this MAC, from what is true once the turn has come.
    // Looked at before waiting, a MAC that a registration was half-way
    // through putting back in service would still read as nobody's, and the
    // unregister sent for it would land on top of that registration.
    await withRedirectLock(row.mac, async () => {
      const queued = db.prepare('SELECT id FROM redirect_orphans WHERE id = ?').get(row.id);
      // Forgotten or dropped by somebody else while this waited.
      if (!queued) return;

      const live = db
        .prepare('SELECT id FROM devices WHERE tenant_id = ? AND mac_address = ?')
        .get(row.tenant_id, row.mac);
      if (live) {
        unqueueForget(item);
        return;
      }
      const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(row.tenant_id);
      // No tenant, or no account to ask any more: there is nothing this can ever
      // do about it, and a row that can never be drained would be retried every
      // quarter of an hour forever.
      if (!tenant || !driverFor(tenant, row.vendor)) {
        unqueueForget(item);
        return;
      }
      const account = accountFor(tenant, row.vendor)?.id;
      if (unreachable.has(account)) {
        markForgetFailed(item, unreachable.get(account));
        failed += 1;
        return;
      }
      const res = await forgetDeviceRedirect(item);
      if (res.ok) forgotten += 1;
      else {
        failed += 1;
        if (res.unreachable) unreachable.set(account, res.error);
      }
    });
  }
  return { considered: rows.length, forgotten, failed };
}

/**
 * Retries the ones that did not take.
 *
 * The point of the whole arrangement: a phone added while the vendor's cloud
 * was down is not lost, and nobody has to notice. Also picks up devices that
 * became eligible after the fact -- a MAC typed in before the API key was
 * entered, an account that had no provisioning token yet.
 *
 * `''` (never attempted) is included on purpose: it is the state of every
 * device that existed before this ran, and of any created by a path that does
 * not call the sync. Those are exactly the ones that used to sit unregistered
 * forever.
 *
 * `removed` is left out on purpose, and is the reason it is a status of its
 * own: a redirect somebody took away is not one that "did not take". The list
 * below names what is retried rather than what is not, so a status added later
 * is left alone until somebody decides it should not be.
 *
 * So is a phone that already works and that registering would lock out of its
 * own settings: see heldFromSweep.
 */
export async function sweepDeviceRedirects({ limit = 50 } = {}) {
  const rows = db
    .prepare(
      `SELECT id FROM devices
        WHERE mac_address != '' AND kind NOT IN ('mobile', 'test_phone')
          AND (redirect_status IS NULL OR redirect_status IN ('', 'failed', 'pending', 'blocked'))
        ORDER BY coalesce(redirect_at, created_at)`,
    )
    .all();

  let considered = 0;
  let registered = 0;
  let failed = 0;
  for (const row of rows) {
    if (considered >= limit) break;
    // Nothing is written on a phone this has nothing to say about, so it stays
    // among the oldest. Counted, fifty of them were the whole of every pass,
    // and a new phone behind them was never registered.
    const check = redirectEligibility(row.id);
    if (!check.ok && !check.blocking) continue;
    if (check.ok && heldFromSweep(check.device, check.vendor)) {
      // What stood in the way of the whole account no longer does, and its row
      // would go on saying so.
      if (check.device.redirect_status === 'blocked') {
        db.prepare("UPDATE devices SET redirect_status = '', redirect_error = '' WHERE id = ? AND redirect_status = 'blocked'").run(row.id);
      }
      continue;
    }
    considered += 1;
    const res = await syncDeviceRedirect(row.id, { reason: 'sweep' });
    if (!res.attempted) continue;
    if (res.ok) registered += 1;
    else failed += 1;
  }
  return { considered, registered, failed };
}
