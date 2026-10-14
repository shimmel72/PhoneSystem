import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import {
  assertCanUseApp, deviceForInstall, appConfig, savePushToken, signOutInstall,
} from '../lib/mobile.js';
import { pushStatus, notifyInstalls, explainPushError } from '../services/push-provider.js';
import { endSession } from '../lib/sessions.js';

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
  return device;
}

/**
 * Everything the app needs to register, fetched again.
 *
 * The same payload sign-in returned. Called on launch, so an app picks up a
 * line it has been given, a credential that was rotated, or a revocation --
 * without making somebody sign in again to discover any of them.
 */
router.get(
  '/config',
  wrap(async (req, res) => {
    const device = installFor(req, req.query.install_id);
    db.prepare(`UPDATE devices SET app_seen_at = datetime('now') WHERE id = ?`).run(device.id);
    res.json({ data: appConfig(req.user, device) });
  }),
);

/**
 * The line's own call handling, changed from the handset.
 *
 * Do Not Disturb and call forwarding are columns on the extension, the same
 * ones the portal's Extensions page writes and the same ones the dialplan
 * generator reads -- `dnd` becomes a Goto straight to the mailbox on the next
 * sync. So this is not a second implementation of the feature; it is the app
 * reaching the one that already exists.
 *
 * It is here rather than sending the app to PATCH /api/extensions/:id, which a
 * customer_user is already allowed to do, for the reason every route in this
 * file resolves from the session: the app is never told an extension id and
 * must not be able to name one. Its own line is the only line it can reach.
 *
 * The change lands on the switch at the next sync rather than immediately,
 * which is how every other extension edit behaves.
 *
 * The third setting is the install's rather than the line's. "Call
 * controller" says whether this app takes the line's calls in place of the
 * desk phone beside it, or leaves them to the desk phone -- one or the other,
 * never both ringing at once, which is what a person with the app in their
 * pocket and a phone on their desk had before. It is a column on the device
 * row, so two installs on one line each hold their own answer, and the
 * dialplan generator reads it (see ringable() in services/asterisk.js). Same
 * delivery as the other two: the next sync.
 */
router.patch(
  '/settings',
  wrap(async (req, res) => {
    const body = parse(
      z
        .object({
          install_id: z.string().max(64).optional(),
          dnd: z.boolean().optional(),
          // Empty string clears it. A separate "forwarding on/off" flag would
          // be a second source of truth for a question the target already
          // answers.
          call_forward: z.string().max(64).optional(),
          call_controller: z.boolean().optional(),
        })
        // Otherwise a body with nothing in it reports success and changes
        // nothing, which reads on the handset as a switch that will not stay.
        .refine(
          (v) => v.dnd !== undefined || v.call_forward !== undefined || v.call_controller !== undefined,
          { message: 'Send dnd, call_forward, call_controller, or any of them together.' },
        ),
      req.body,
    );

    const device = installFor(req, body.install_id);
    if (!device.extension_id) {
      throw new HttpError(422, 'This install holds no line, so there is nothing to set.');
    }

    const sets = [];
    const params = [];
    if (body.dnd !== undefined) {
      sets.push('dnd = ?');
      params.push(body.dnd ? 1 : 0);
    }
    if (body.call_forward !== undefined) {
      sets.push('call_forward = ?');
      params.push(body.call_forward.trim());
    }
    if (sets.length) {
      params.push(device.extension_id);
      db.prepare(`UPDATE extensions SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    }
    if (body.call_controller !== undefined) {
      db.prepare('UPDATE devices SET call_controller = ? WHERE id = ?').run(
        body.call_controller ? 1 : 0,
        device.id,
      );
    }

    const ext = db
      .prepare('SELECT dnd, call_forward FROM extensions WHERE id = ?')
      .get(device.extension_id);
    const own = db.prepare('SELECT call_controller FROM devices WHERE id = ?').get(device.id);

    audit(req, {
      action: 'mobile.settings_updated',
      entity: 'extension',
      entityId: device.extension_id,
      tenantId: device.tenant_id,
      detail: { ...body, device_id: device.id },
    });

    res.json({
      data: {
        dnd: Boolean(ext.dnd),
        call_forward: ext.call_forward || '',
        call_controller: Boolean(own.call_controller),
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
    const { device, created } = deviceForInstall(req.user, body);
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
