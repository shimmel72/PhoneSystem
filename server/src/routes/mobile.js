import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import {
  assertCanUseApp, deviceForInstall, appConfig, savePushToken, signOutInstall, switchedOffByAdmin,
  adoptInstall, holdInstall,
} from '../lib/mobile.js';
import { pushStatus, notifyInstalls, explainPushError } from '../services/push-provider.js';
import { appUpdates } from '../services/app-update.js';
import { endSession, HANDSET_AUDIENCES } from '../lib/sessions.js';
import { addressLiteral } from '../lib/known-addresses.js';
import { OFF_WITH_LINE } from '../lib/leaver.js';
import { locationSchema, saveLocation } from './e911.js';
import { checkForwardTarget } from '../lib/forwarding.js';
import { deviceEmergency, locationFor, phoneFor } from '../services/e911.js';
import { throttle } from '../middleware/throttle.js';
import {
  carrier, textingOn, assertTextingOn, numbersFor, numberForUser, sendText, conversationsOf, threadOf, sendability,
  dailyLimit, sentTodayBy, pictureFor, readStoredMedia,
} from '../services/texting.js';

export const router = Router();

/**
 * What the mobile app talks to.
 *
 * Small on purpose. Everything else the app needs -- call history, voicemail,
 * the company directory -- is already an API, scoped to whoever is signed in,
 * and giving the app parallel copies of those would be two implementations of
 * each drifting apart. What lives here is only what is peculiar to being an
 * app: which credential this installation registers with, and where to knock
 * to wake it.
 *
 * Every route resolves the device from the *session*, never from an id in the
 * path. An app is a phone in somebody's pocket, and the one thing it must not
 * be able to do is name a device that is not its own.
 */

/** This session's install, or a plain refusal. */
function currentInstall(req) {
  assertCanUseApp(req.user);
  const device = db
    .prepare(
      `SELECT * FROM devices
        WHERE tenant_id = ? AND user_id = ? AND kind = 'mobile' AND status = 'active'
        ORDER BY coalesce(app_seen_at, created_at) DESC, id DESC LIMIT 1`,
    )
    .get(req.user.tenant_id, req.user.id);

  // Reachable, and it is the case worth being clear about: an administrator
  // revoked this install while the app was signed in. The token is still
  // valid, so a 401 would send the app round a sign-in loop it cannot win.
  if (!device) {
    throw new HttpError(
      410,
      'This installation is no longer registered on the account. Sign in again to set it up.',
    );
  }
  return device;
}

/**
 * The install identified by the identifier the app holds.
 *
 * Preferred over the "most recent" guess above whenever the app sends one:
 * somebody with a phone and a tablet has two installs, and each has to be able
 * to say which of them it is.
 */
function installFor(req, installId) {
  if (!installId) return currentInstall(req);
  assertCanUseApp(req.user);
  const device = db
    .prepare(
      `SELECT * FROM devices WHERE tenant_id = ? AND install_id = ? AND kind = 'mobile'`,
    )
    .get(req.user.tenant_id, String(installId));
  // An install nobody holds is bound to the session that names it, the same
  // rule sign-in applies (deviceForInstall). Its login was deleted, or moved
  // to the staff table at an upgrade, and the app signed in again as the
  // same person under a new row. Before sign-in bound it, every request from
  // such an app was refused here, so its push token was never saved and
  // nothing could wake the phone; this lets the apps already in that state
  // recover on their next request rather than at their next sign-in.
  if (device && device.user_id == null) {
    db.prepare('UPDATE devices SET user_id = ? WHERE id = ? AND user_id IS NULL').run(req.user.id, device.id);
    device.user_id = req.user.id;
  }
  if (!device || device.user_id !== req.user.id) {
    throw new HttpError(410, 'This installation is no longer registered on the account.');
  }
  // An install signed in before installs knew their session is taken up by
  // the one its app is using, so that it is signed out when that session
  // ends like any install signed in since. Only an install the app names,
  // never the guess currentInstall() makes, and only by a handset's session.
  // See adoptInstall().
  if (!device.session_id && HANDSET_AUDIENCES.has(req.tokenAudience)) adoptInstall(device, req.sessionId);
  return device;
}

/**
 * Everything the app needs to register, fetched again.
 *
 * The same payload sign-in returned. Called on launch, so an app picks up a
 * line it has been given, a credential that was rotated, or a revocation --
 * without making somebody sign in again to discover any of them.
 */
/**
 * "This phone is no longer signed in here", in the words each build acts on.
 *
 * 410 is the right answer, and builds from 1.2.0 sign out on it. Earlier
 * builds do not: they ask this route again after the switch refuses them,
 * log the 410, and go back to registering with an account the switch no
 * longer has -- every refusal counted by the SIP jail, until the address the
 * phone is on (usually the office's) is banned on every port. A 401 is the one
 * answer every build signs out on, so that is what a build that does not say
 * its version is given, with the same sentence.
 */
function noLongerHere(req, message) {
  return new HttpError(req.get('x-skyway-version') ? 410 : 401, message);
}

router.get(
  '/config',
  wrap(async (req, res) => {
    let device;
    try {
      device = installFor(req, req.query.install_id);
    } catch (err) {
      // Revoked on the Devices page, or retired by the install cap.
      if (err instanceof HttpError && err.status === 410) throw noLongerHere(req, err.message);
      throw err;
    }
    /*
     * An install switched off -- by an administrator on the Devices page, or
     * by signing out -- is not on the switch: the generated config includes
     * only active devices. This route used to hand it its credentials all the
     * same, with nothing to say they would not work, so the app registered,
     * was refused, asked again here, got the same answer, and kept trying --
     * each refusal counted by the SIP jail against the phone's address.
     *
     * Here and not in installFor: signing out, and the other install routes,
     * must still find a switched-off row.
     *
     * Said differently for the two ways it happens, because they are undone
     * differently: a phone its holder signed out of comes back by signing in,
     * and one an administrator switched off does not -- sign-in refuses it --
     * so the person has to be told it is them to ask. A row switched off
     * before anybody recorded which it was gets the sentence that is true of
     * both.
     */
    if (device.status !== 'active') {
      throw noLongerHere(
        req,
        switchedOffByAdmin(device)
          ? 'This phone was switched off on the phone system by an administrator, so it is no longer ' +
              'signed in here. Ask them to switch it back on, then sign in again.'
          : device.disabled_by === 'signed_out'
            ? 'This phone was signed out, so it is no longer signed in here. Sign in again to use it.'
            : device.disabled_by === OFF_WITH_LINE
              ? 'Your line has been switched off by an administrator, so this phone is no longer signed in here. ' +
                'Ask them to switch it back on, then sign in again.'
            : 'This phone has been switched off on the phone system, so it is no longer signed in here.',
      );
    }
    // And from where, for the SIP jail: an app asks for this on every
    // launch, so its address is listed as one of ours before it registers
    // (lib/known-addresses.js). req.ip, so a forwarded address counts only
    // from a proxy the portal trusts.
    db.prepare(
      `UPDATE devices SET app_seen_at = datetime('now'), app_seen_ip = coalesce(nullif(?, ''), app_seen_ip)
        WHERE id = ?`,
    ).run(addressLiteral(req.ip), device.id);
    res.json({ data: appConfig(req.user, device) });
  }),
);

/**
 * The line's own call handling, changed from the handset.
 *
 * Call forwarding is a column on the extension, the same one the portal's
 * Extensions page writes and the dialplan generator reads, so this is not a
 * second implementation of it; it is the app reaching the one that exists.
 *
 * Do Not Disturb is this install's own, on its device row: on, the line does
 * not ring or wake this phone, and every other device on the line -- the
 * desk phone above all -- goes on ringing. It used to write the line's
 * extensions.dnd, which sent every call to the mailbox and silenced the desk
 * phone with it; that one is still the Extensions page's to set.
 *
 * It is here rather than sending the app to PATCH /api/extensions/:id, which a
 * customer_user is already allowed to do, for the reason every route in this
 * file resolves from the session: the app is never told an extension id and
 * must not be able to name one. Its own line is the only line it can reach.
 *
 * The change lands on the switch at the next sync rather than immediately,
 * which is how every other extension edit behaves.
 *
 * "Call controller", which an older app still sends, is accepted and
 * ignored: every device on a line rings now, and Do Not Disturb is how this
 * phone is left out. See ringable() in lib/ring-set.js.
 */
router.patch(
  '/settings',
  wrap(async (req, res) => {
    const body = parse(
      z
        .object({
          install_id: z.string().max(64).optional(),
          // This install's own Do Not Disturb. See ringable() in
          // lib/ring-set.js.
          dnd: z.boolean().optional(),
          // Empty string clears it. A separate "forwarding on/off" flag would
          // be a second source of truth for a question the target already
          // answers.
          call_forward: z.string().max(64).optional(),
          // Accepted and ignored: an older app still sends it, and refusing
          // the request would take Do Not Disturb down with it. See the note
          // on the column in schema.sql.
          call_controller: z.boolean().optional(),
        })
        // Otherwise a body with nothing in it reports success and changes
        // nothing, which reads on the handset as a switch that will not stay.
        .refine(
          (v) => v.dnd !== undefined || v.call_forward !== undefined || v.call_controller !== undefined,
          { message: 'Send dnd, call_forward, or both.' },
        ),
      req.body,
    );

    const device = installFor(req, body.install_id);
    if (!device.extension_id) {
      throw new HttpError(422, 'This install holds no line, so there is nothing to set.');
    }

    // Do Not Disturb is this phone's: the desk phone and every other device
    // on the line go on ringing. It used to be the line's, which silenced the
    // desk phone too and could only be told apart from a broken phone by
    // somebody who knew.
    //
    // Off clears the line's as well. An older app set the line's, and the
    // person it belongs to may have no way into the portal to clear it --
    // a phone account cannot sign in there -- so the switch that reads as on
    // while it is on (see appConfig) is the one that turns it off.
    //
    // An older app names no install. With more than one install on the line
    // under this login, the "most recent" one is a guess that could silence
    // the tablet while the phone in hand keeps ringing, so the request then
    // applies to all of them: the nearest thing to what it used to mean.
    if (body.dnd !== undefined) {
      const targets = body.install_id
        ? [device.id]
        : db
            .prepare(
              `SELECT id FROM devices
                WHERE tenant_id = ? AND user_id = ? AND kind = 'mobile' AND status = 'active'
                  AND extension_id = ?`,
            )
            .all(device.tenant_id, req.user.id, device.extension_id)
            .map((r) => r.id);
      const set = db.prepare('UPDATE devices SET dnd = ? WHERE id = ?');
      for (const id of targets.length ? targets : [device.id]) set.run(body.dnd ? 1 : 0, id);
      if (!body.dnd) db.prepare('UPDATE extensions SET dnd = 0 WHERE id = ?').run(device.extension_id);
    }
    if (body.call_forward !== undefined) {
      // Checked like the portal checks it: an extension on the account or an
      // outside number the account may dial -- never 911, another country it
      // may not call, or one of its own numbers. An unchanged value is left
      // alone, so an app re-sending what it read still saves.
      const current = db.prepare('SELECT call_forward FROM extensions WHERE id = ?').get(device.extension_id)?.call_forward ?? '';
      const typed = body.call_forward.trim();
      const value = typed === current ? current : (checkForwardTarget(device.tenant_id, typed, { label: 'Forwarding' })?.value ?? '');
      db.prepare('UPDATE extensions SET call_forward = ? WHERE id = ?').run(value, device.extension_id);
    }

    const ext = db.prepare('SELECT dnd, call_forward FROM extensions WHERE id = ?').get(device.extension_id);
    const own = db.prepare('SELECT dnd FROM devices WHERE id = ?').get(device.id);

    audit(req, {
      action: 'mobile.settings_updated',
      entity: 'extension',
      entityId: device.extension_id,
      tenantId: device.tenant_id,
      detail: { ...body, device_id: device.id },
    });

    res.json({
      data: {
        // As appConfig reads it: on while either is on.
        dnd: Boolean(own.dnd || ext.dnd),
        call_forward: ext.call_forward || '',
      },
    });
  }),
);

/**
 * Re-enrolling an install without signing in again.
 *
 * For the app that was revoked, or whose install identifier changed under it
 * -- an OS-level restore gives a handset back its data and not necessarily its
 * identity. The session is already proof of who this is, so making somebody
 * type their password again to recover a working phone would be ceremony.
 */
router.post(
  '/enroll',
  wrap(async (req, res) => {
    const body = parse(
      z.object({
        install_id: z.string().max(64).optional(),
        label: z.string().max(60).optional(),
        platform: z.enum(['ios', 'android']).optional(),
      }),
      req.body,
    );
    assertCanUseApp(req.user);
    const { device, created } = deviceForInstall(req.user, body, { ip: req.ip });
    // A sign-in by another door, so the install is this session's from now
    // on, as it is after /auth/mobile/login. See holdInstall().
    if (HANDSET_AUDIENCES.has(req.tokenAudience)) holdInstall(device, req.sessionId);
    audit(req, {
      action: created ? 'mobile.enrolled' : 'mobile.re_enrolled',
      entity: 'device',
      entityId: device.id,
      tenantId: device.tenant_id,
      detail: { label: device.label },
    });
    res.status(created ? 201 : 200).json({ data: appConfig(req.user, device) });
  }),
);

const tokenSchema = z.object({
  token: z.string().min(8, 'That is not a push token').max(4096),
  platform: z.enum(['ios', 'android']),
  install_id: z.string().max(64).optional(),
  // APNs will not deliver without knowing which app it is for, and rejects a
  // mismatch outright rather than dropping it quietly.
  bundle_id: z.string().max(120).optional(),
  // A VoIP push rather than an ordinary notification. Defaults true because
  // it is the only kind that reliably wakes a suspended app in time, and an
  // app that wants the other kind is doing something deliberate.
  voip: z.boolean().optional(),
  app_version: z.string().max(40).optional(),
});

/**
 * Where to knock so this handset wakes up.
 *
 * Sent on launch and whenever the operating system reissues the token, which
 * it does without warning. An app that registers it once at install time and
 * never again is an app that stops ringing weeks later for no visible reason.
 */
router.post(
  '/push-token',
  wrap(async (req, res) => {
    const body = parse(tokenSchema, req.body);
    const device = installFor(req, body.install_id);
    const row = savePushToken(device, body);

    audit(req, {
      action: 'mobile.push_token_registered',
      entity: 'device',
      entityId: device.id,
      tenantId: device.tenant_id,
      // The token itself is never written to the trail. It is a credential --
      // whoever holds it can ring that handset -- and an audit log is read by
      // more people than a database is.
      detail: { platform: body.platform, voip: row.voip === 1 },
    });

    const status = pushStatus();
    res.json({
      data: {
        platform: row.platform,
        voip: row.voip === 1,
        updated_at: row.updated_at,
        // Whether anything will actually come of it. An app told its token
        // was accepted, on a platform with no push configured, will wait for
        // calls that are never announced.
        deliverable: Boolean(status[row.platform]),
        provider: status[row.platform],
      },
    });
  }),
);

/** Signing out of push without signing out of the app. */
router.delete(
  '/push-token',
  wrap(async (req, res) => {
    const device = installFor(req, req.query.install_id);
    const { changes } = db.prepare('DELETE FROM push_tokens WHERE device_id = ?').run(device.id);
    if (changes) {
      audit(req, {
        action: 'mobile.push_token_cleared',
        entity: 'device',
        entityId: device.id,
        tenantId: device.tenant_id,
      });
    }
    res.json({ data: { cleared: changes > 0 } });
  }),
);

/**
 * Signing out.
 *
 * The install is signed out, not forgotten. It keeps its row and its
 * identifier, so signing back in on the same handset is the same device --
 * same id, same entry on the Devices page -- rather than a second one beside
 * the first. Deleting the row is what made an ordinary log out and back in
 * leave a duplicate behind.
 *
 * What the delete was protecting is done explicitly instead: the install is
 * disabled so it cannot register and is not dialled, its push token is
 * destroyed so it cannot be woken, and its SIP password is rotated so
 * whatever the app cached stops working. A phone handed back or lost still
 * goes quiet. See signOutInstall.
 *
 * The session goes too, the same way the portal's sign-out ends one: the token
 * names a session row, and ending it is what makes the token stop working
 * rather than leaving it honoured until it expires. Without this the app's
 * discarded token could still be presented -- and /enroll would revive the
 * install it had just signed out of, handing the new SIP password to whoever
 * held it. See lib/sessions.js.
 *
 * An administrator revoking somebody's install is a different act and still
 * deletes: see DELETE /devices/:id, which is what the Revoke button calls.
 */
router.post(
  '/logout',
  wrap(async (req, res) => {
    const device = installFor(req, req.body?.install_id ?? req.query.install_id);
    signOutInstall(device);
    endSession(req.sessionId, 'signed_out');
    audit(req, {
      action: 'mobile.signed_out',
      entity: 'device',
      entityId: device.id,
      tenantId: device.tenant_id,
      detail: { label: device.label, install_id: device.install_id },
    });
    res.json({ data: { signed_out: true, device_id: device.id } });
  }),
);

/**
 * Sends this install a push, now.
 *
 * A settings-screen button, and the only way to answer "will this phone
 * actually ring" without asking somebody to call you. Every part of the chain
 * is exercised except the dialplan: the token, the credential Apple or Google
 * wants, the delivery, and the app being woken to show something.
 *
 * The result says what happened rather than reporting success on a push that
 * was refused, because a test that always passes is worse than none.
 *
 * ---------------------------------------------------------------------------
 * Why this is a notice and not a call wake
 *
 * It used to send one, and that was a test that damaged the thing it was
 * testing. A call wake goes to iOS as a VoIP push, and an app woken by one
 * must report a call to CallKit within moments -- there is no call here, so it
 * cannot, and Apple kills the app for it. Do that a few times and VoIP pushes
 * stop being delivered to that install at all: press "test wake-ups" three
 * times and you have broken wake-ups. On Android it was milder and still
 * wrong, putting a phantom incoming call on somebody's screen.
 *
 * A notice travels the same path -- same token, same credential, same
 * high-priority data message, same background task waking the same bundle --
 * and ends in a banner instead of a phone call. Everything that can be wrong
 * about push is still exercised. See notifyInstalls in push-provider.js.
 * ---------------------------------------------------------------------------
 */
router.post(
  '/push-test',
  wrap(async (req, res) => {
    const device = installFor(req, req.body?.install_id);
    if (!device.extension_id) {
      throw new HttpError(422, 'This install holds no line, so there is nothing to wake it for.');
    }
    const result = await notifyInstalls({
      // This install and no other. A call wakes every app on the line because
      // every one of them is about to be dialled; a test button should not
      // buzz the tablet in somebody's bag to answer a question about the
      // phone in their hand.
      deviceId: device.id,
      tenantId: device.tenant_id,
      notification: {
        type: 'push_test',
        // Wording is the handset's job -- see noticePayload.ts in the app --
        // and these are the fallback a build that has not heard of this type
        // shows instead of nothing. Safe to send in the clear through Apple
        // and Google, unlike a caller's name, because it says nothing about
        // anybody.
        title: 'Wake-up test',
        body: 'The phone system reached this app.',
      },
    });
    const row = db
      .prepare('SELECT status, last_error FROM push_tokens WHERE device_id = ?')
      .get(device.id);

    audit(req, {
      action: 'mobile.push_tested',
      entity: 'device',
      entityId: device.id,
      tenantId: device.tenant_id,
      detail: { woken: result.woken, failed: result.failed },
    });

    res.json({
      data: {
        ...result,
        status: row?.status ?? 'none',
        // The far end's own words, and then what they mean. "Push failed"
        // sends somebody to the wrong place; "BadDeviceToken" tells them the
        // app registered a token from a different build -- and the sentence
        // after it says what to do, which the words alone did not, and which
        // every app already shows because it shows this field whole.
        error: row?.last_error
          ? [row.last_error, explainPushError(row.last_error)].filter(Boolean).join('\n\n')
          : null,
      },
    });
  }),
);

/**
 * This phone's own 911 address: what it is, and what a 911 call from it
 * carries today.
 *
 * The same `emergency` block /config carries, with the address as fields so
 * an app that offers a form can fill it in. Optional: an app that never asks
 * loses nothing, and the address can always be set in the portal.
 */
router.get(
  '/location',
  wrap(async (req, res) => {
    const device = installFor(req, req.query.install_id);
    res.json({ data: emergencyFor(device) });
  }),
);

/**
 * Sets this phone's 911 address.
 *
 * Saved by the same code the portal's Emergency page uses (saveLocation in
 * routes/e911.js), so the two cannot come to save an address differently;
 * the device is this session's install, never one named in the request.
 *
 * Saving is not registering. The app is a phone that moves with the person
 * holding it, so -- RAY BAUM'S Act -- that person may register it themselves,
 * which a desk phone's holder may not; they do it with the portal's own
 * button, POST /api/e911/:device_id/register, which this session may call
 * for its own install. Not done here as well: one route registers a phone
 * with the carrier, so a second path cannot come to do it differently.
 */
router.put(
  '/location',
  wrap(async (req, res) => {
    const body = parse(
      locationSchema.extend({
        install_id: z.string().max(64).optional(),
      }),
      req.body,
    );
    const install = installFor(req, body.install_id);
    const device = phoneFor(install.id);
    saveLocation(req, device, body);
    // `needs` says 'registration' until the carrier has been told: a saved
    // address is still no address on a 911 call.
    res.json({ data: emergencyFor(device) });
  }),
);

/** deviceEmergency, with the address as the fields the portal's form has. */
function emergencyFor(device) {
  const loc = locationFor(device.id);
  return {
    ...deviceEmergency(device),
    location: loc
      ? {
          street: loc.street,
          unit: loc.unit,
          city: loc.city,
          state: loc.state,
          postal_code: loc.postal_code,
          country: loc.country,
          caller_name: loc.caller_name,
          callback_number: loc.callback_source === 'typed' ? loc.callback_number : '',
        }
      : null,
  };
}

// -------------------------------------------------------------- app updates ---
//
// New builds of the Android app, which is installed from an APK rather than
// a store. The portal fetches each build from the app's release with its own
// token and checks it (services/app-update.js); these hand it to apps that
// are signed in. The shape of both answers is a contract with the app's
// repository, so it does not change here alone.

/**
 * What build this portal holds, if any.
 *
 * "Available" means held and checked, not newer: the app compares the
 * versionCode with its own. Always a 200 for somebody who may use the app,
 * with a reason when there is nothing to offer, so the app can tell "this
 * phone system does not do updates" from "it could not fetch one".
 */
router.get(
  '/app-update',
  wrap(async (req, res) => {
    assertCanUseApp(req.user);
    res.set('cache-control', 'private, no-store');
    res.json(appUpdates().status());
  }),
);

/**
 * The APK itself, with ranges, so a download cut off on a train resumes
 * rather than starting again.
 *
 * `v` is the versionCode the app was told about. A build replaced since then
 * is a 409 rather than the new file under the old name: the app checked the
 * size and hash it was given, and the bytes have to be the ones it checked.
 *
 * Nothing in the request names a file. The file is the one the service
 * holds, under the name it gave it, sent from its own directory.
 */
router.get(
  '/app-update/apk',
  wrap(async (req, res, next) => {
    assertCanUseApp(req.user);
    const build = appUpdates().heldBuild();
    if (!build) throw new HttpError(404, 'This phone system has no app update to download.');
    if (req.query.v !== undefined && String(req.query.v) !== String(build.versionCode)) {
      throw new HttpError(409, 'That build has been replaced; check for updates again.');
    }
    res.set({
      'content-type': 'application/vnd.android.package-archive',
      // The hash is the file's identity, so it is a strong validator: If-Range
      // with it resumes only the very same bytes.
      etag: `"${build.sha256}"`,
      'cache-control': 'private, no-store',
      'content-disposition': `attachment; filename="skyway-${build.buildId}.apk"`,
    });
    // send's own ETag, Last-Modified and Cache-Control are off so the ones
    // above are the only ones; it still answers Range, If-Range and HEAD, and
    // sets Content-Length and Accept-Ranges.
    res.sendFile(
      build.file,
      { root: build.dir, dotfiles: 'deny', etag: false, lastModified: false, cacheControl: false, acceptRanges: true },
      (err) => {
        if (!err) return;
        // The app hung up part way: nothing to answer, and it will resume.
        if (res.headersSent || err.code === 'ECONNABORTED' || err.code === 'ECONNRESET') return;
        next(err.status === 404 ? new HttpError(404, 'This phone system has no app update to download.') : err);
      },
    );
  }),
);

// ------------------------------------------------------------------ texting ---
//
// Business texting from the app: the same numbers, conversations and rules
// as the portal's Texting page (services/texting.js), resolved from the
// session -- the app is only ever shown numbers this person may text from.
// New routes; nothing the app already calls changes shape.

function mobileTexter(req) {
  assertCanUseApp(req.user);
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(req.user.tenant_id);
  return tenant;
}

router.get(
  '/texting',
  wrap(async (req, res) => {
    const tenant = mobileTexter(req);
    const on = textingOn(tenant);
    const c = carrier();
    res.json({
      data: {
        enabled: on,
        simulated: c.simulated,
        numbers: on ? numbersFor(req.user) : [],
        daily_limit: on ? dailyLimit(tenant) : 0,
        sent_today: on ? sentTodayBy(tenant.id) : 0,
      },
    });
  }),
);

router.get(
  '/texting/:didId/conversations',
  wrap(async (req, res) => {
    assertTextingOn(mobileTexter(req));
    res.json({ data: conversationsOf(numberForUser(req.user, req.params.didId)) });
  }),
);

router.get(
  '/texting/:didId/conversations/:peer',
  wrap(async (req, res) => {
    assertTextingOn(mobileTexter(req));
    const did = numberForUser(req.user, req.params.didId);
    const can = sendability(did);
    res.json({
      data: { ...threadOf(did, req.params.peer, { before: req.query.before ?? null }), can_send: can.ok, reason: can.ok ? '' : can.reason },
    });
  }),
);

router.post(
  '/texting/:didId/messages',
  throttle({ name: 'texting-send', limit: 60, windowMs: 60_000 }),
  wrap(async (req, res) => {
    const tenant = mobileTexter(req);
    assertTextingOn(tenant);
    const did = numberForUser(req.user, req.params.didId);
    const body = parse(
      z.object({
        to: z.string().min(1).max(40),
        text: z.string().max(5000).optional().default(''),
        media: z.object({ data: z.string().max(1_500_000) }).nullable().optional(),
      }),
      req.body,
    );
    const row = await sendText({ tenant, did, user: req.user, to: body.to, text: body.text, media: body.media ?? null });
    audit(req, {
      action: 'texting.sent',
      entity: 'sms_message',
      entityId: row.id,
      tenantId: tenant.id,
      detail: { from: did.e164, to: row.to_number, segments: row.segments, pictures: row.media_count, simulated: row.simulated, via: 'app' },
    });
    res.status(201).json({ data: { id: row.id, status: row.status, to: row.to_number, simulated: row.simulated } });
  }),
);

/** A picture on a message, for the app. */
router.get(
  '/texting/media/:id',
  wrap(async (req, res) => {
    mobileTexter(req);
    const media = pictureFor(req.user, req.params.id);
    const bytes = media ? readStoredMedia(media) : null;
    if (!bytes) throw new HttpError(404, 'Not found');
    res.set('content-type', media.content_type || 'application/octet-stream');
    res.set('x-content-type-options', 'nosniff');
    res.send(bytes);
  }),
);
