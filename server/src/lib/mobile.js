import crypto from 'node:crypto';
import { db } from '../db/index.js';
import { HttpError } from './http.js';
import { encrypt, decrypt } from './secrets.js';
import { sipSecret, randomText } from './slug.js';
import {
  sipPort, registrarHost, isEncrypted, sdesTransport, srtpRequired, switchHasTls,
  isWebSocket, websocketUri, iceServers, APP_RELAY_DAYS, switchKnowsEndpoint, mobileCodecs,
  appQualifySeconds,
  appRegisterSeconds,
  transportProtocol,
} from './sip.js';
import { impliedExtensionFor } from './device-lines.js';
import { assertHoldsLine, membership } from './endpoint-users.js';
// The one place that knows whether a push can be sent. Asked rather than
// re-derived from environment variables here, so the app's settings screen and
// the doctor cannot disagree about it.
import { pushStatus, explainPushError } from '../services/push-provider.js';
import { configurationTouched } from '../services/auto-apply.js';
import { addressLiteral } from './known-addresses.js';
import { deviceEmergency } from '../services/e911.js';
import { queueCarrierRemoval } from '../services/e911-leftovers.js';

/**
 * The mobile app, as the switch sees it.
 *
 * Somebody signs in to the app with the same address and password that is on
 * their row under Users, and the phone in their hand then rings when their
 * desk phone rings. That last part is not a special case: a device is a thing
 * that registers, an extension is a number that rings every device on it, and
 * an app is one more device on the person's own line. Nothing in the dialplan
 * has to know a mobile from a desk phone -- renderTenantDialplan already dials
 * every device on the line at once.
 *
 * What is different is everything around it.
 *
 * *A credential per installation, not per person.* Two installs of the app --
 * a phone and a tablet -- are two things that register, and PJSIP needs one
 * endpoint and one AOR for each. Sharing one credential means the second
 * registration evicts the first, so the tablet signing in silently stops the
 * phone from ringing, and nothing anywhere reports it.
 *
 * *The install has to be recognised.* The app generates an identifier once and
 * keeps it, so signing in again returns the credential that handset already
 * has. Without it every sign-in mints another endpoint, they all ring forever,
 * and nobody can tell which of the eleven `mobile` rows is the phone somebody
 * just lost.
 *
 * *An app is revoked, not un-provisioned.* Deleting the device row cuts the
 * credential and takes the push token with it, which is the whole of "wipe my
 * stolen phone" and has to be one action an administrator can find.
 */

/** How many installs one person may have signed in at once. */
const MAX_INSTALLS = Math.max(1, Number(process.env.MOBILE_MAX_INSTALLS || 5));

/** A stable fingerprint of a push token, for finding it without decrypting. */
export const tokenFingerprint = (token) =>
  crypto.createHash('sha256').update(String(token ?? '')).digest('hex');

/**
 * Whether this account may sign in to the app at all.
 *
 * Deliberately not the portal's rule. The portal refuses a phone account --
 * `customer_user`, whose whole purpose is to hold a line -- and admitting only
 * portal accounts here would be exactly backwards: the people most likely to
 * want a softphone are the ones who have nothing else.
 *
 * What is required is a *company*, and membership of its phone system. Staff
 * are refused whatever their rank: a platform or reseller administrator
 * belongs to no company's dialplan and has no line to ring, so an app signed
 * in as one would register and then sit there, unable to be called, with a
 * screen full of somebody else's account.
 */
export function assertCanUseApp(user) {
  if (user.is_staff) {
    throw new HttpError(
      403,
      'That is a staff login, which has no phone line. The app signs in with a login from ' +
        'the Users tab of a customer account: add one there with this same address, give it ' +
        'service, and sign in here with that login\u2019s password.',
    );
  }
  if (!user.tenant_id) {
    throw new HttpError(403, 'That login is not on a customer account, so it has no line to ring.');
  }
  const listed = membership(user.id, user.tenant_id);
  // A phone account is inherently an endpoint user of its own company -- see
  // isInherent() -- so only a portal account has to actually be listed. And
  // a line is service, and service includes the app: an administrator who
  // holds an extension on the account is in, listed or not, which covers
  // accounts given service before the listing existed.
  const inherent = (user.account_kind ?? 'portal') === 'phone';
  const holdsLine = Boolean(
    db.prepare('SELECT 1 FROM extensions WHERE user_id = ? AND tenant_id = ?').get(user.id, user.tenant_id),
  );
  if (!inherent && !holdsLine && (!listed || listed.status !== 'active')) {
    throw new HttpError(
      403,
      'That login is not on this account’s phone system, so it has no line to ring. ' +
        'An administrator can add it under People > Endpoint users.',
    );
  }
  return true;
}

/** A SIP username for an app install. Never collides with a handset's. */
function nextSipUsername(slug) {
  for (let i = 0; i < 20; i++) {
    const candidate = `${slug}-app-${randomText(8).toLowerCase()}`;
    if (!db.prepare('SELECT 1 FROM devices WHERE sip_username = ?').get(candidate)) return candidate;
  }
  throw new HttpError(500, 'Could not allocate a SIP username for this app');
}

/**
 * Which transport an app is issued. TLS, unless somebody says otherwise.
 *
 * Deliberately *not* SIP_DEFAULT_TRANSPORT. A desk phone sits on the office
 * LAN, which is why the handset default can reasonably be UDP; the app is on
 * hotel wifi, a conference network and a mobile carrier, and on any of those
 * plain SIP puts the digest exchange, the numbers dialled and the caller id in
 * front of everybody on the path. Those are two different questions and
 * answering both with one setting got the mobile one wrong.
 *
 * The cost of this default is real and worth being plain about: a switch
 * listens only on the transports it has been configured with, so on a
 * deployment with no TLS transport the app is handed something it cannot
 * register on -- and the symptom is silence rather than an error. Which is why
 * preflight reads the deployed transports and says so at boot, and why
 * appConfig() puts it in `warnings`, where the app can show it on its own
 * settings screen instead of somebody discovering it by missing calls.
 *
 * MOBILE_TRANSPORT overrides it, for a deployment that cannot do TLS yet.
 */
export const appTransport = () => process.env.MOBILE_TRANSPORT || 'transport-tls';

/**
 * What the app says on its sign-in screen to somebody whose phone an
 * administrator switched off. The app shows it as it is, so it says what to
 * do: "refused" alone sends people to type their password again.
 */
export const SWITCHED_OFF_BY_ADMIN =
  'This phone was switched off on the phone system by an administrator. ' +
  'Ask them to switch it back on, then sign in again.';

/**
 * Whether a device is off because somebody switched it off on the Devices
 * page, as against its holder signing out on the app.
 *
 * Only 'admin' counts. A row switched off before disabled_by existed has ''
 * and nobody knows which it was, so it keeps the behaviour every such row
 * always had -- signing in turns it back on -- rather than locking people out
 * of phones on the strength of a guess.
 */
export const switchedOffByAdmin = (device) =>
  device?.status === 'disabled' && device.disabled_by === 'admin';

/**
 * The install this sign-in is about, if it has been here before.
 *
 * One lookup for deviceForInstall and assertNotSwitchedOff, so the refusal
 * can never be asked of a different row from the one sign-in would turn on.
 */
function findInstall(user, installId) {
  return installId
    ? db
        .prepare('SELECT * FROM devices WHERE tenant_id = ? AND install_id = ?')
        .get(user.tenant_id, installId)
    : // No identifier: fall back to this person's single app install, so an
      // app that has not implemented one still works rather than minting a
      // device per sign-in. Documented as the lesser path -- with two
      // handsets and no identifier, they share one credential and evict each
      // other's registration.
      db
        .prepare(
          `SELECT * FROM devices WHERE tenant_id = ? AND user_id = ? AND kind = 'mobile'
             AND install_id = '' ORDER BY id LIMIT 1`,
        )
        .get(user.tenant_id, user.id);
}

const cleanInstallId = (installId) => String(installId ?? '').trim().slice(0, 64);

/**
 * Refuses a sign-in on a phone an administrator switched off.
 *
 * deviceForInstall refuses it too; this is for the sign-in routes to ask
 * before they have done anything a refusal would have to undo -- before a
 * session is opened for a second-factor challenge, and before a code is
 * accepted, which marks the session as through and spends a backup code. An
 * install that belongs to somebody else is left to deviceForInstall's own
 * refusal, which says that instead.
 */
export function assertNotSwitchedOff(user, { install_id } = {}) {
  const existing = findInstall(user, cleanInstallId(install_id));
  if (existing && (!existing.user_id || existing.user_id === user.id) && switchedOffByAdmin(existing)) {
    throw new HttpError(403, SWITCHED_OFF_BY_ADMIN);
  }
}

/**
 * The install's device row, made if this is the first time.
 *
 * `install_id` is what makes this idempotent. Signing in twice on one handset
 * returns one credential; signing in on a second handset makes a second.
 *
 * `seen.ip` is the address the sign-in came from (req.ip, so the portal's
 * proxy trust decides it, never a raw header). Kept beside app_seen_at,
 * because the app registers the moment it is signed in -- often before the
 * switch has its endpoint -- and the SIP jail is told this address is one of
 * ours (lib/known-addresses.js). Taken as its own argument, not from the
 * request body the other options come from, which the app writes.
 */
export function deviceForInstall(user, { install_id, label, platform } = {}, seen = {}) {
  const tenantId = user.tenant_id;
  const installId = cleanInstallId(install_id);
  const seenIp = addressLiteral(seen.ip);

  /**
   * No line, no app.
   *
   * The same rule as a desk phone, reached from the other end: the person
   * signs themselves in rather than an administrator assigning them. Without
   * it the install succeeded, the app said it was signed in, a SIP credential
   * was minted and registered -- and no call ever arrived, because
   * `extension_id` comes from a line they do not hold.
   *
   * Refused at sign-in rather than allowed and left mute, because "you have
   * no phone line yet" is something somebody can act on and a phone that
   * never rings is not.
   */
  assertHoldsLine(user.id, tenantId, { doing: 'sign in on the app' });

  const existing = findInstall(user, installId);

  if (existing) {
    // An install belonging to somebody else at the same company is not this
    // person's to take over. Only reachable by guessing another install's
    // identifier, and the answer is a refusal rather than a re-assignment.
    if (existing.user_id && existing.user_id !== user.id) {
      throw new HttpError(409, 'That installation is already signed in as somebody else.');
    }
    // Switched off on the Devices page: the administrator's decision, and
    // not the person's to reverse by signing in. This used to set the row
    // back to active like any other, so switching off a phone lasted only
    // until its holder next opened the app. Refused before anything below
    // touches the row or asks the switch to sync -- the install stays as the
    // administrator left it, credential and all.
    //
    // A phone its holder signed out of is the other kind of switched off,
    // and signing in is exactly what brings that one back.
    if (switchedOffByAdmin(existing)) {
      throw new HttpError(403, SWITCHED_OFF_BY_ADMIN);
    }
    // An install nobody holds -- its login was deleted, or moved to the
    // staff table at an upgrade, which leaves devices.user_id empty -- is
    // adopted by the person who just proved they hold the handset. It used to
    // be adopted without being bound: sign-in succeeded, and every request
    // after it was refused as "no longer registered", so the push token was
    // never saved and nothing could wake the phone.
    // The line follows the person, and their line may have changed since the
    // last sign-in -- they were given an extension, or handed a different one.
    const line = impliedExtensionFor(user.id, tenantId);
    // And so does the transport. Unlike a handset, an app is not provisioned
    // once and left: it re-fetches its configuration on every launch, so the
    // platform's answer is the one that should apply rather than the one that
    // happened to be current when somebody first signed in. Without this,
    // moving apps to TLS would move only the installs made after the change,
    // and the ones already in people's pockets would stay in clear forever
    // with nothing on any screen saying so.
    db.prepare(
      `UPDATE devices SET extension_id = ?, transport = ?, status = 'active', disabled_by = '',
              user_id = coalesce(user_id, ?), app_seen_at = datetime('now'),
              app_seen_ip = coalesce(nullif(?, ''), app_seen_ip)
        WHERE id = ?`,
    ).run(line, appTransport(), user.id, seenIp, existing.id);
    // A signed-out install was taken off the switch with a new password; this
    // puts it back. See toTheSwitch below.
    toTheSwitch();
    return { device: db.prepare('SELECT * FROM devices WHERE id = ?').get(existing.id), created: false };
  }

  const tenant = db.prepare('SELECT slug FROM tenants WHERE id = ?').get(tenantId);
  const line = impliedExtensionFor(user.id, tenantId);
  evictOldestInstalls(user, tenantId);

  const info = db
    .prepare(
      `INSERT INTO devices (tenant_id, user_id, extension_id, label, kind, vendor, model,
                            sip_username, sip_password, transport, codecs, max_contacts,
                            status, install_id, app_seen_at, app_seen_ip)
       VALUES (?,?,?,?,'mobile',?,?,?,?,?,?,1,'active',?,datetime('now'),?)`,
    )
    .run(
      tenantId,
      user.id,
      line,
      String(label ?? '').trim().slice(0, 60) || `${user.name}'s mobile app`,
      // Free text describing the hardware, same as a desk phone's. Useful on
      // the Devices page when somebody is deciding which install to revoke.
      platform === 'ios' ? 'Apple' : platform === 'android' ? 'Android' : '',
      '',
      nextSipUsername(tenant.slug),
      // Encrypted on the way in. A SIP credential handed to an app on a
      // handset is exactly the kind that should not also be sitting in clear
      // in a database backup.
      encrypt(sipSecret()),
      appTransport(),
      // opus first, deliberately: it is the codec that survives a mobile
      // network, and a phone offering it last will be answered in G.711 by a
      // switch that reads preference in order.
      mobileCodecs(),
      installId,
      seenIp,
    );

  toTheSwitch();
  return { device: db.prepare('SELECT * FROM devices WHERE id = ?').get(info.lastInsertRowid), created: true };
}

/**
 * Ask for the line to be written to the switch now, not on the next timer.
 *
 * ---------------------------------------------------------------------------
 * Why sign-in has to ask
 *
 * A save in the portal asks the switch to sync by itself (auto-apply.js), but
 * only through the middleware on /api -- and the sign-in routes are mounted
 * before it, under /api/auth, which it skips on purpose: a portal login is not
 * the switch's business. An app sign-in is. It creates the install's SIP
 * account, or puts back one that signing out took off the switch with a new
 * password, and hands it to a phone that registers with it at once.
 *
 * Until the one-minute timer ran, the switch did not have that account, and
 * refused every REGISTER -- each one a failed sign-in the SIP jail counts
 * against the phone's address, which is usually the office's. A couple of
 * people setting the app up in the same hour could get the office banned on
 * every port.
 *
 * Debounced and never blocking, like every other touch. An unchanged line is
 * one render-and-compare with no reload.
 * ---------------------------------------------------------------------------
 */
function toTheSwitch() {
  configurationTouched();
}

/**
 * Said on the handset when the phone system's pushes to it are failing.
 *
 * A push that Google refused was recorded on the token and nowhere a person
 * would look: the doctor printed it, on the server, to somebody who knew to
 * run it. So a phone could go weeks without a single wake-up reaching it
 * while every screen it had looked healthy. Now the last failure, and what
 * it means, is under "Needs attention" on the phone's own Settings screen,
 * until a push gets through again.
 */
function pushNotice(push) {
  if (!push || !pushConfigured()) return null;
  const since = push.last_push_at ? ` The last one that got through was on ${push.last_push_at} UTC.` : '';
  if (push.status === 'rejected') {
    const why = explainPushError(push.last_error);
    return (
      `Google retired this phone's push token, so the phone system stopped sending to it (${push.last_error || 'no reason given'}).` +
      since +
      (why ? ` ${why}` : ' Open the app again: it hands a new token over on the way.')
    );
  }
  if (!push.last_error) return null;
  const why = explainPushError(push.last_error);
  return `The phone system's pushes to this phone are failing: ${push.last_error}.${since}${why ? ` ${why}` : ''}`;
}

/**
 * Said on the handset when Do Not Disturb is on for the whole line.
 *
 * The app's own Do Not Disturb silences that phone and nothing else. The
 * line's -- set on the portal's Extensions page, and by older versions of
 * the app -- sends every call to the mailbox before anything rings, desk
 * phone included, and the app's switch cannot turn it off. Said here, where
 * the person holding the phone will read it, rather than left to look like
 * a phone that has stopped ringing.
 */
function lineDndNotice(ext) {
  if (!ext?.dnd) return null;
  return (
    `Do not disturb is on for your whole line (${ext.number}), so every call goes straight to voicemail ` +
    'and your desk phone does not ring either. Turn off the moon in this app to clear it; turning it on ' +
    'again silences only this phone.'
  );
}
/**
 * Keeps one person's app installs to a sane number.
 *
 * The identifier comes from the app, so a reinstall that forgets it makes a
 * new one, and nothing stops that happening repeatedly. Left alone, one person
 * accumulates endpoints that all ring -- every call ringing a dozen dead
 * installs and their pushes -- and the estate slowly fills with credentials
 * nobody can account for.
 *
 * The oldest by *last use* goes, not by creation: the install somebody signs
 * in to every day is the one to keep, however long ago they set it up.
 * Refusing instead would be the wrong way round -- it would lock somebody out
 * of their own phone because of installs they cannot see, which is a support
 * call rather than a decision.
 */
function evictOldestInstalls(user, tenantId) {
  const mine = db
    .prepare(
      // Signed-out installs are retired first, whenever they were last used.
      // They are the ones nobody is holding: an install that has been signed
      // out is a handset somebody put down, and keeping it in preference to a
      // phone in daily use would be exactly backwards. Without this ordering,
      // keeping signed-out rows around would let them push live installs over
      // the limit.
      //
      // "Last used" is the later of the two times anything heard from it:
      // the app opening (app_seen_at) or the switch hearing it register
      // (last_seen_at). Only the first used to count -- app_seen_at is set the
      // moment an install is made, so coalesce never reached last_seen_at --
      // and a tablet answering calls from the lock screen every day, but not
      // opened in a month, was the one retired. It then stopped ringing, and
      // its refused REGISTERs counted against the office's address in the
      // SIP jail.
      //
      // An install an administrator switched off is neither counted nor
      // retired. It cannot ring and is not a credential anybody has lost
      // track of -- somebody decided about it -- and retiring it would erase
      // that decision: the same handset could then sign in again as an
      // install nobody had switched off.
      `SELECT id, label, status FROM devices
        WHERE tenant_id = ? AND user_id = ? AND kind = 'mobile'
          AND NOT (status = 'disabled' AND disabled_by = 'admin')
        ORDER BY (status = 'active') DESC,
                 max(coalesce(app_seen_at, ''), coalesce(last_seen_at, ''), created_at) DESC, id DESC`,
    )
    .all(tenantId, user.id);
  // -1 because the one about to be created takes a slot.
  const surplus = mine.slice(Math.max(0, MAX_INSTALLS - 1));
  for (const d of surplus) {
    // Its 911 registration, if it had one, is written down before the row
    // goes and then removed at the carrier (services/e911-leftovers.js).
    queueCarrierRemoval([d.id], { reason: 'app install retired: over the limit of installs per person' });
    db.prepare('DELETE FROM devices WHERE id = ?').run(d.id);
    console.log(`[mobile] retired app install ${d.id} (${d.label}) for user ${user.id}: over the limit`);
  }
  return surplus.length;
}

/**
 * Signing an install out, without forgetting it exists.
 *
 * This used to delete the device row, and the reasoning was sound as far as
 * it went: a phone somebody has handed back or lost must stop ringing, and
 * its credential must stop working. What it missed is that the row is also
 * the install's *identity*. Deleting it meant the next sign-in from the same
 * phone found nothing to reuse and made a second device -- a new id, a new
 * SIP credential, a new row on the Devices page -- so an ordinary log out and
 * back in left a duplicate behind, and doing it a few times filled the
 * person's install list with ghosts of one handset.
 *
 * So the row stays and the access goes. Every part of what made the old
 * behaviour safe is done explicitly:
 *
 *   status disabled -- the pjsip and dialplan renderers build endpoints only
 *   for active devices, so a signed-out install is not registerable and is
 *   not dialled. This is the part that actually stops it ringing.
 *
 *   push token deleted -- it cannot be woken, and the token is a credential
 *   of its own that should not outlive the session that got it.
 *
 *   SIP password rotated -- whatever the app cached is now wrong. Without
 *   this, keeping the row would keep a working credential on a handset
 *   somebody has given back, which is the thing the delete was protecting
 *   against.
 *
 * Signing back in reactivates it and hands over the new password, because the
 * app re-fetches its configuration on every launch.
 *
 * Recorded as signed out, which is what tells sign-in it may do that. Except
 * on a phone an administrator had already switched off: an app told it is no
 * longer signed in here signs itself out, and if that turned the
 * administrator's decision into the person's own, the very next sign-in
 * would undo it.
 */
export function signOutInstall(device) {
  const done = db.transaction(() => {
    db.prepare('DELETE FROM push_tokens WHERE device_id = ?').run(device.id);
    db.prepare(
      `UPDATE devices
          SET disabled_by = CASE WHEN status = 'disabled' AND disabled_by = 'admin'
                                 THEN 'admin' ELSE 'signed_out' END,
              status = 'disabled', sip_password = ?
        WHERE id = ?`,
    ).run(encrypt(sipSecret()), device.id);
  });
  done();
  return db.prepare('SELECT * FROM devices WHERE id = ?').get(device.id);
}

/**
 * Everything the app needs to register and to know what it is.
 *
 * One payload rather than four calls. An app fetching credentials from one
 * endpoint, the server address from another and the extension from a third can
 * be half-configured, and half-configured looks like a phone that registers
 * and never rings.
 */
export function appConfig(user, device) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(device.tenant_id);
  const ext = device.extension_id
    ? db
        .prepare('SELECT number, display_name, dnd, call_forward FROM extensions WHERE id = ?')
        .get(device.extension_id)
    : null;
  const registrar = registrarHost();
  const server = registrar.host || tenant.sip_domain || '';
  const push = db
    .prepare(
      `SELECT platform, status, updated_at, last_error, last_push_at, last_wake_at,
              last_wake_reported_at, last_wake_missed_at
         FROM push_tokens WHERE device_id = ?`,
    )
    .get(device.id);

  return {
    // Who the app is signed in as, so it can show it without a second call.
    user: { id: user.id, name: user.name, email: user.email },
    account: { id: tenant.id, name: tenant.name, timezone: tenant.timezone || 'America/New_York' },
    install: {
      device_id: device.id,
      install_id: device.install_id,
      label: device.label,
      created_at: device.created_at,
    },
    sip: {
      username: device.sip_username,
      password: decrypt(device.sip_password),
      // Both, and they are not the same thing. `server` is the machine to
      // send packets to; `domain` is the account's SIP identity and belongs
      // in the URI. A client given the domain as its server tries to resolve
      // a name nothing creates DNS for, and reports only that it cannot build
      // a proxy address.
      server,
      domain: tenant.sip_domain,
      port: sipPort(device.transport),
      transport: transportProtocol(device.transport),
      codecs: device.codecs.split(',').filter(Boolean),
      // What to do about the *media*, which is a separate decision from the
      // signalling and the one that is quietly got wrong. TLS encrypts who
      // called whom and the digest exchange; the audio travels beside it as
      // plain RTP unless the client offers SRTP. Under the switch's default
      // optimistic setting a client that does not offer it still connects --
      // so the call is up, the app shows a padlock for its TLS registration,
      // and the conversation is in clear.
      //
      // Read from the same pair the dialplan generator and the Yealink
      // template read, so all three cannot disagree.
      //
      //   required   the switch will not carry the call without it
      //   preferred  offer it; the switch takes it if you do
      //   off        the switch will not offer it on this transport, because
      //              the key would travel in clear beside the audio
      // WebRTC first, because it is not a preference the client may override:
      // the endpoint is generated with webrtc=yes, and a browser or React
      // Native stack refuses a call without DTLS-SRTP either way.
      srtp: isWebSocket(device.transport)
        ? 'required'
        : sdesTransport(device.transport)
          ? srtpRequired()
            ? 'required'
            : 'preferred'
          : 'off',
      // Only for a WebSocket client, and both are useless to any other kind.
      // A WebRTC softphone opens this URI rather than sending SIP to a port,
      // and without a relay a share of its calls answer and carry no audio --
      // which reads as a codec fault and is neither.
      ...(isWebSocket(device.transport)
        ? { ws_uri: websocketUri(), ice_servers: iceServers({ who: device.id, days: APP_RELAY_DAYS }) }
        : {}),
      // What people dial to reach this person. Not a credential, and every
      // client has a field that invites you to put one of them in the other.
      extension: ext?.number ?? '',
      display_name: ext?.display_name || user.name,
      // Registering more often than the switch expects is the commonest cause
      // of a mobile client that drops off between calls.
      register_seconds: appRegisterSeconds(),
      // How often the switch will check this contact is still there. Sent so
      // the app's own connection watchdog is derived from it: the app decides
      // the socket has died by noticing this traffic stop, and a watchdog that
      // guessed the interval would either fire on a healthy connection or take
      // minutes to notice a dead one. See lib/sip.js appQualifySeconds().
      qualify_seconds: appQualifySeconds(),
    },
    // The line's own call handling, as it stands right now.
    //
    // Sent with the configuration rather than fetched separately so the app's
    // switches show the truth on the first frame. A toggle that renders off and
    // corrects itself a moment later is one somebody has already pressed.
    //
    // Both are settable at PATCH /api/mobile/settings. Do Not Disturb is
    // this install's own: on, this phone does not ring and every other phone
    // on the line still does (see ringable() in lib/ring-set.js). It reads as
    // on while the line's own is on too -- the phone is not ringing either
    // way -- so that turning it off in the app clears both; see the route.
    // Forwarding is the line's, the column the Extensions page writes.
    settings: {
      dnd: Boolean(device.dnd || ext?.dnd),
      call_forward: ext?.call_forward || '',
    },
    features: {
      voicemail: process.env.VOICEMAIL_FEATURE_CODE || '*97',
      // Whether the switch can wake this app for a call at all. An app that
      // knows the answer is no can say so on its own settings screen instead
      // of leaving somebody to discover it by missing calls.
      push_supported: pushConfigured(),
      push_registered: push?.status === 'active',
      push_platform: push?.platform ?? null,
      // The switch's own record of its last wake-up to this install: when it
      // was sent, when the app last reported back, and when the switch last
      // waited its whole window and no app came. The last is the one a phone
      // that Android put to sleep cannot know about itself, so it is the one
      // the Settings screen shows a person whose phone did not ring.
      push_last_wake_at: push?.last_wake_at ?? null,
      push_last_wake_reported_at: push?.last_wake_reported_at ?? null,
      push_last_wake_missed_at: push?.last_wake_missed_at ?? null,
    },
    // This install's own 911 address: a 911 address belongs to a device, and
    // an install is one. Added beside the keys an app already reads, none of
    // which changed. See "Emergency address" in docs/mobile-softphone.md.
    emergency: deviceEmergency(device),
    // Said rather than left to be discovered. Both of these produce a phone
    // that behaves oddly in ways whose cause is nowhere on the screen.
    warnings: [
      registrar.problem,
      lineDndNotice(ext),
      pushNotice(push),
      !registrar.host && server
        ? `SIP_REGISTRAR_HOST is not set, so this is ${tenant.name}'s own SIP domain -- a name the ` +
          'portal invented and nothing creates DNS for. The app cannot reach the switch with it.'
        : null,
      !server ? 'No registrar address is configured, so there is nothing for the app to register to.' : null,
      !ext ? 'This login holds no line, so the app can place calls and nothing will ring it.' : null,
      isEncrypted(device.transport)
        ? null
        : 'This app is registering over an unencrypted transport, so the numbers dialled and the ' +
          'caller id travel in clear on whatever network the handset is on. Apps are issued TLS by ' +
          'default; something has set MOBILE_TRANSPORT to override that.',
      // The other half of the same worry, and the more likely one now that TLS
      // is the default: an app handed a transport the switch does not listen
      // on cannot register at all, and reports nothing anybody can act on.
      isEncrypted(device.transport) && !isWebSocket(device.transport) && switchHasTls() === false
        ? 'This app is registering over TLS and the switch does not appear to have a TLS transport ' +
          'configured, so the registration will fail with nothing in its log to say why. See ' +
          'deploy/asterisk/pjsip-transports.conf.'
        : null,
      // A WebRTC client that gets no relay is the loudest silent failure here:
      // it registers, calls connect, and a share of them carry no audio one
      // way. Said where somebody will read it rather than left to be blamed
      // on a codec.
      isWebSocket(device.transport) && !process.env.TURN_URL
        ? 'No TURN relay is configured (TURN_URL). Mobile networks sit behind carrier-grade NAT, so ' +
          'without one a share of calls will connect and carry no audio in one or both directions.'
        : null,
      pushConfigured()
        ? null
        : 'Push is not configured on this platform, so the app will only ring while it is open and ' +
          'in the foreground.',
      // The line exists here and nowhere else yet. See switchKnowsEndpoint:
      // nothing in the portal pushes to Asterisk, and this line was minted a
      // moment ago by the act of signing in -- so unless the sync has run
      // since, the handset is about to register with credentials the switch
      // has never heard of. It fails as an authentication error, or as calls
      // that die the instant they are placed, and nothing anywhere connects
      // that to a config file.
      switchKnowsEndpoint(device.sip_username) === false
        ? 'This line has not been pushed to the switch yet, so the app cannot register with it and ' +
          'calls will fail as soon as they are placed. Nothing in the portal pushes to Asterisk: ' +
          'run `sudo node scripts/sync-asterisk.mjs` on the switch, or install the timer with ' +
          '`sudo ./scripts/install-sync.sh` so every new install is pushed automatically.'
        : null,
    ].filter(Boolean),
  };
}

/** Whether anything can actually send a push. One answer, from the provider. */
const pushConfigured = () => pushStatus().configured;

/** Every app install on a line, for the dialplan and for the portal. */
export function installsForExtension(extensionId) {
  return db
    .prepare(
      `SELECT d.*, p.id AS push_id, p.platform, p.status AS push_status
         FROM devices d
         LEFT JOIN push_tokens p ON p.device_id = d.id
        WHERE d.extension_id = ? AND d.kind = 'mobile' AND d.status = 'active'
        ORDER BY d.id`,
    )
    .all(extensionId);
}

/** Records the token this install wants to be woken at. */
export function savePushToken(device, { token, platform, bundle_id, voip, app_version }) {
  const hash = tokenFingerprint(token);
  const write = db.transaction(() => {
    // The same token arriving for a different install means the operating
    // system moved it, which it only does when the old install is gone.
    // Leaving both would push twice at one handset and ring a device that
    // cannot answer.
    db.prepare('DELETE FROM push_tokens WHERE token_hash = ? AND device_id != ?').run(hash, device.id);
    db.prepare(
      `INSERT INTO push_tokens (tenant_id, user_id, device_id, platform, token, token_hash,
                                bundle_id, voip, app_version, status, last_error, updated_at,
                                confirmed_at)
       VALUES (?,?,?,?,?,?,?,?,?,'active','',datetime('now'),datetime('now'))
       ON CONFLICT(device_id) DO UPDATE SET
         platform = excluded.platform, token = excluded.token, token_hash = excluded.token_hash,
         bundle_id = excluded.bundle_id, voip = excluded.voip, app_version = excluded.app_version,
         -- Back to active on a new token. A rejection belonged to the token
         -- that was replaced, and carrying it forward would leave an app that
         -- has just told us where to find it marked as unreachable.
         status = 'active', last_error = '', updated_at = datetime('now'),
         -- The app just said so, whether or not the token changed: this is
         -- its heartbeat as much as its address.
         confirmed_at = datetime('now')`,
    ).run(
      device.tenant_id,
      device.user_id,
      device.id,
      platform,
      encrypt(token),
      hash,
      String(bundle_id ?? '').slice(0, 120),
      voip === false ? 0 : 1,
      String(app_version ?? '').slice(0, 40),
    );
  });
  write();
  return db.prepare('SELECT * FROM push_tokens WHERE device_id = ?').get(device.id);
}
