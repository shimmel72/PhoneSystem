import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import {
  assertCanUseApp, deviceForInstall, appConfig, savePushToken, primaryDeviceFor,
} from '../lib/mobile.js';
import { fullKeyPlan } from '../lib/phone-keys.js';
import { pushStatus, wakeInstalls } from '../services/push-provider.js';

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
 * The keys on this person's desk phone, for the app to draw the same wall.
 *
 * ---------------------------------------------------------------------------
 * Why the app is handed somebody else's layout
 *
 * A softphone has no buttons beside the screen to program, so it has no keys
 * of its own and no editor offering to give it any. What it has is the same
 * line as the handset on the desk, and the keys on that handset are already a
 * list somebody arranged and learned. See primaryDeviceFor for which device
 * that is and why it is derived rather than stored.
 *
 * fullKeyPlan is used rather than the raw rows, so the app gets exactly what
 * the phone gets: the keys somebody set, plus the park orbit filled in from
 * PARK_KEY_START, in the same positions. A slot in the third position on the
 * desk phone is in the third position in the app.
 *
 * Keys pointing at something that no longer exists are already dropped by
 * fullKeyPlan -- a deleted colleague subscribes to nothing and sits dark,
 * which on a screen with no printed labels beside it is just a blank tile.
 *
 * ---------------------------------------------------------------------------
 * Why the app is never told what kind of key it is
 *
 * There are sixteen kinds and the app understands none of them, deliberately.
 * Every kind already resolves to the same few facts -- see the note at the top
 * of key-kinds.js -- and those facts are the whole of what a handset is given:
 *
 *   dial    what to send when the key is pressed
 *   watch   what to subscribe to for a lamp, or nothing for a key that never
 *           lights
 *   pickup  what to send *instead* while the lamp is flashing, which is what
 *           makes a busy key answer a colleague's phone rather than ring it
 *
 * A vendor renderer takes that and nothing else, and so does this. It means a
 * seventeenth kind of key works in the app on the day it is added to the
 * portal, with no release, because the app was never deciding anything: it
 * draws the label and sends the digits it was handed.
 *
 * `kind` is passed anyway, for the icon and for anything the app wants to say
 * about a key it cannot do -- but nothing it *does* is chosen from it.
 * ---------------------------------------------------------------------------
 */
router.get(
  '/keys',
  wrap(async (req, res) => {
    const install = installFor(req, req.query.install_id);
    const primary = primaryDeviceFor(req.user, install);

    res.json({
      data: {
        // Named so the app can say whose keys these are. Somebody looking at a
        // wall they did not arrange should be able to see which phone it came
        // from -- and somebody with no keys at all needs to know whether the
        // answer is "no handset" or "a handset nobody has programmed".
        device: primary
          ? {
              id: primary.id,
              label: primary.label,
              kind: primary.kind,
              vendor: primary.vendor,
              model: primary.model,
            }
          : null,
        // Projected rather than passed through: the plan carries the editor's
        // own bookkeeping -- source, note, missing, the device-state name the
        // dialplan hint is registered under -- and none of it means anything
        // on a handset. Sending it would invite the app to start depending on
        // the editor's internals.
        keys: (primary ? fullKeyPlan(primary.id) : []).map((key) => ({
          position: key.position,
          kind: key.kind,
          label: key.label,
          dial: key.dial ?? '',
          // null rather than '' for the two that are genuinely absent: a key
          // that never lights, and one that cannot intercept.
          watch: key.watch || null,
          pickup: key.pickup || null,
        })),
      },
    });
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
        })
        // Otherwise a body with nothing in it reports success and changes
        // nothing, which reads on the handset as a switch that will not stay.
        .refine((v) => v.dnd !== undefined || v.call_forward !== undefined, {
          message: 'Send dnd, call_forward, or both.',
        }),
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
    params.push(device.extension_id);
    db.prepare(`UPDATE extensions SET ${sets.join(', ')} WHERE id = ?`).run(...params);

    const ext = db
      .prepare('SELECT dnd, call_forward FROM extensions WHERE id = ?')
      .get(device.extension_id);

    audit(req, {
      action: 'mobile.settings_updated',
      entity: 'extension',
      entityId: device.extension_id,
      tenantId: device.tenant_id,
      detail: body,
    });

    res.json({ data: { dnd: Boolean(ext.dnd), call_forward: ext.call_forward || '' } });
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
 * Deletes the install: the credential stops working, the push token goes with
 * it, and the endpoint stops being dialled. Anything less is a phone somebody
 * has handed back, or lost, that still rings.
 *
 * The session token is not revoked here and cannot be -- it is a signed JWT
 * with an expiry -- so the app discards it. What matters is that the thing it
 * would let them do is gone.
 */
router.post(
  '/logout',
  wrap(async (req, res) => {
    const device = installFor(req, req.body?.install_id ?? req.query.install_id);
    db.prepare('DELETE FROM devices WHERE id = ?').run(device.id);
    audit(req, {
      action: 'mobile.signed_out',
      entity: 'device',
      entityId: device.id,
      tenantId: device.tenant_id,
      detail: { label: device.label },
    });
    res.json({ data: { signed_out: true } });
  }),
);

/**
 * Sends this install a push, now.
 *
 * A settings-screen button, and the only way to answer "will this phone
 * actually ring" without asking somebody to call you. Every part of the chain
 * is exercised except the dialplan: the token, the credential Apple or Google
 * wants, the app's own handling of a wake.
 *
 * The result says what happened rather than reporting success on a push that
 * was refused, because a test that always passes is worse than none.
 */
router.post(
  '/push-test',
  wrap(async (req, res) => {
    const device = installFor(req, req.body?.install_id);
    if (!device.extension_id) {
      throw new HttpError(422, 'This install holds no line, so there is nothing to wake it for.');
    }
    const result = await wakeInstalls({
      // This install and no other. A call wakes every app on the line because
      // every one of them is about to be dialled; a test button should not
      // buzz the tablet in somebody's bag to answer a question about the
      // phone in their hand.
      deviceId: device.id,
      tenantId: device.tenant_id,
      caller: { number: 'test', name: 'Push test', extension: '' },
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
        // The far end's own words. "Push failed" sends somebody to the wrong
        // place; "BadDeviceToken" tells them the app registered a token from
        // a different build.
        error: row?.last_error || null,
      },
    });
  }),
);
