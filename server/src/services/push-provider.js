import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import jwt from 'jsonwebtoken';
import { db, hasColumn } from '../db/index.js';
import { ENV_FILE } from '../lib/env.js';
import { decrypt } from '../lib/secrets.js';

/**
 * Where a relative credential path is measured from: the .env file's own
 * directory, and never the process's working directory.
 *
 * ---------------------------------------------------------------------------
 * Why the working directory is the wrong answer
 *
 * The same .env is read by two processes with two different working
 * directories. The portal service runs from the checkout root
 * (WorkingDirectory=/opt/phonesystem/app). scripts/sync-asterisk.mjs chdirs
 * into server/ before it loads anything. So `FCM_SERVICE_ACCOUNT=secrets/fcm.json`
 * is readable by one of them and ENOENT for the other -- and which one depends
 * on where the file happens to sit.
 *
 * That asymmetry is not a theoretical one. The sync is what renders the
 * dialplan, and renderMobileWake() writes the wake step only when a push
 * provider is configured *in the sync's environment*. A path the service can
 * read and the sync cannot produces a portal that reports push as configured,
 * passes the settings screen's wake-up test, and a dialplan with no wake in
 * it -- every call to a mobile line rings out with nothing logged anywhere.
 *
 * Measuring from the .env file gives both processes the same answer, and it
 * is the one an operator editing that file would expect: "next to this".
 * ---------------------------------------------------------------------------
 *
 * @param given  What the variable holds, already known not to be inline
 *               content (JSON or a PEM).
 * @param base   Overridable for tests; the .env directory otherwise.
 */
export function resolveSecretPath(given, base = path.dirname(ENV_FILE)) {
  const text = String(given ?? '').trim();
  if (!text || path.isAbsolute(text)) return text;
  return path.resolve(base, text);
}

/**
 * Waking a mobile app so it can take a call.
 *
 * The problem this exists for is not SIP's. A phone in somebody's pocket has
 * its app suspended by the operating system, which closes the socket the app
 * was registered on. From the switch's side the endpoint simply has no
 * contact: `Dial(PJSIP/their-app)` fails immediately, the caller hears the
 * call ring out, and the handset never lit up. Nothing in that sequence is an
 * error anywhere, which is why a softphone that "works on wifi with the app
 * open" is the normal first result of building one.
 *
 * So the call is announced out of band. The switch asks Apple or Google to
 * wake the app, the app registers, and the dialplan waits the moment that
 * takes before dialling -- see renderMobileWake() in services/asterisk.js.
 *
 * Two platforms, and they are not interchangeable, so this is a registry
 * keyed by platform rather than one configured provider. An estate has iOS and
 * Android handsets on the same line and both have to ring.
 *
 * iOS needs a *VoIP* push (PushKit), not an ordinary notification. Only a VoIP
 * push is delivered to a suspended app with the priority to register and
 * answer in time, and Apple requires an app receiving one to report the call
 * to CallKit immediately -- an app that takes them and does not is terminated
 * and stops receiving them at all. That is the app's side of the contract, and
 * it is written down here because the failure it causes looks like a server
 * problem: pushes reported as delivered, and a phone that stops ringing after
 * a few days.
 */

const APNS_HOST = {
  production: 'https://api.push.apple.com',
  sandbox: 'https://api.sandbox.push.apple.com',
};

/** Never send, just say what would have been sent. */
class SimulatedPush {
  get name() {
    return 'simulated';
  }
  get configured() {
    return true;
  }
  get describe() {
    return 'written to the log, nothing is sent';
  }

  async send({ platform, token, payload }) {
    // Truncated on purpose. A push token is a credential -- whoever holds it
    // can make that handset ring -- and a log file is not where credentials
    // belong, even in a simulated driver whose whole output is a log line.
    const short = `${String(token).slice(0, 8)}...${String(token).slice(-4)}`;
    console.log(`[push] (simulated) ${platform} ${short}: ${JSON.stringify(payload)}`);
    return { id: `sim-${Date.now()}`, detail: 'simulated' };
  }
}

/**
 * Apple, over HTTP/2 with a signed token.
 *
 * The ES256 key is the modern way in: one key for every app in the team, no
 * annual certificate to forget to renew. The signed token is valid for an hour
 * and Apple refuses one refreshed more than once every twenty minutes, so it
 * is cached rather than minted per call -- a busy switch would otherwise be
 * rate-limited into failing pushes at exactly the moment calls are arriving.
 */
class ApnsPush {
  get name() {
    return 'apns';
  }

  constructor({ keyId, teamId, key, bundleId, environment } = {}) {
    this.keyId = keyId;
    this.teamId = teamId;
    // Accept the key itself or a path to it. A .p8 is a small file operators
    // usually have on disk, and pasting a PEM with newlines into an
    // environment variable is where this goes wrong -- so \n is un-escaped.
    //
    // A value with no BEGIN in it is a path, and if nothing is there it used
    // to be kept *as the key*: the driver called itself configured, the
    // settings screen agreed, and the failure landed inside jwt.sign once per
    // call and nowhere else. Now it is said once, here.
    const given = String(key ?? '');
    this.trouble = null;
    if (given && !given.includes('BEGIN')) {
      // Resolved against the .env file, not the working directory -- see
      // resolveSecretPath. Quoted resolved in the message so a typo is read
      // back as the path that was actually tried.
      const file = resolveSecretPath(given);
      try {
        this.key = fs.readFileSync(file, 'utf8');
      } catch (err) {
        this.trouble =
          `APNS_KEY is ${file} and there is no readable file there (${err.code || err.message}), ` +
          'so no iOS push can be signed. Check the path, and that the user the portal runs as can ' +
          'read the .p8.';
        this.key = '';
      }
    } else {
      this.key = given.replace(/\\n/g, '\n');
    }
    this.bundleId = bundleId;
    this.environment = environment === 'sandbox' ? 'sandbox' : 'production';
    this.cached = null;
  }

  get configured() {
    return Boolean(this.keyId && this.teamId && this.key);
  }
  get describe() {
    return `Apple push (${this.environment}${this.bundleId ? `, ${this.bundleId}` : ''})`;
  }

  #authToken() {
    // Apple rejects a token refreshed more often than every 20 minutes and
    // expires one after 60. Fifty minutes sits inside both.
    if (this.cached && Date.now() - this.cached.at < 50 * 60_000) return this.cached.token;
    const token = jwt.sign({ iss: this.teamId, iat: Math.floor(Date.now() / 1000) }, this.key, {
      algorithm: 'ES256',
      header: { alg: 'ES256', kid: this.keyId },
    });
    this.cached = { token, at: Date.now() };
    return token;
  }

  async send({ token, payload, bundleId, voip = true, ttlSeconds = 30 }) {
    const topic = bundleId || this.bundleId;
    if (!topic) {
      throw new PushError(
        'No bundle id for this app, so Apple has nothing to deliver to. Set APNS_BUNDLE_ID, or ' +
          'have the app send bundle_id when it registers its token.',
        { permanent: true },
      );
    }
    const res = await fetch(`${APNS_HOST[this.environment]}/3/device/${token}`, {
      method: 'POST',
      headers: {
        authorization: `bearer ${this.#authToken()}`,
        // A VoIP push goes to <bundle>.voip and is a different topic from the
        // app's own. Getting this wrong is a 400 BadTopic, not a silent drop.
        'apns-topic': voip ? `${topic}.voip` : topic,
        'apns-push-type': voip ? 'voip' : 'alert',
        // 10 is "now". A VoIP push must be immediate; anything else may be
        // held by the OS until it feels like delivering it, which for a
        // ringing phone is the same as not delivering it.
        'apns-priority': '10',
        // How long Apple keeps trying. Thirty seconds for a call, which does
        // not want to be announced two minutes after it stopped ringing --
        // and much longer for anything else, because a voicemail left while a
        // handset was out of signal is still worth knowing about when it
        // comes back. See notifyInstalls.
        'apns-expiration': String(Math.floor(Date.now() / 1000) + ttlSeconds),
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    if (res.ok) return { id: res.headers.get('apns-id') ?? '', detail: 'apns' };

    const body = await res.json().catch(() => ({}));
    const reason = body.reason || `HTTP ${res.status}`;
    // Apple names the two that mean "stop pushing here". Anything else is
    // worth retrying at the next call; these are not, and a platform that
    // keeps trying is pushing at handsets that no longer exist.
    const gone = res.status === 410 || reason === 'BadDeviceToken' || reason === 'Unregistered';
    throw new PushError(`Apple refused the push: ${reason}`, { permanent: gone });
  }
}

/**
 * Google, over FCM v1.
 *
 * v1 rather than the legacy server key, which Google turned off. It costs an
 * OAuth2 exchange: a JWT signed with the service account's key, traded for an
 * access token that lasts an hour. Cached for the same reason Apple's is.
 *
 * Android does not have PushKit's equivalent, so this is a high-priority data
 * message and the app is expected to have a foreground service or to use
 * `setForegroundServiceBehavior`. What it must not do is rely on a
 * notification: the app has to be woken to register before the INVITE can be
 * sent to it.
 */
class FcmPush {
  get name() {
    return 'fcm';
  }

  /**
   * The service account key, or a path to the file holding it.
   *
   * Every way this can be wrong ends in the same place -- a handset that does
   * not ring -- so each one is told apart here and named. A path with a typo
   * in it used to read exactly like an unset variable: no account, no log
   * line, push quietly off, and an operator with no reason to doubt the file
   * they just pointed at.
   */
  constructor({ serviceAccount } = {}) {
    const given = String(serviceAccount ?? '').trim();
    let parsed = null;
    let trouble = null;

    if (!given) {
      // Not set. Not a fault -- an estate with no mobile apps needs none of
      // this -- so nothing is said. preflight covers the case where installs
      // exist and this is empty.
    } else if (given.startsWith('{')) {
      try {
        parsed = JSON.parse(given);
      } catch (err) {
        trouble = `FCM_SERVICE_ACCOUNT holds JSON that will not parse: ${err.message}`;
      }
    } else {
      // Same rule as the APNs key: measured from the .env file, so the portal
      // service and the sync script read the same file whatever their working
      // directories are. See resolveSecretPath.
      const file = resolveSecretPath(given);
      try {
        parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (err) {
        trouble =
          err.code === 'ENOENT'
            ? `FCM_SERVICE_ACCOUNT is ${file} and there is no file there, so Android push is off.`
            : `FCM_SERVICE_ACCOUNT is ${file} and it could not be read (${err.code || err.message}), ` +
              'so Android push is off. Check the path, and that the user the portal runs as can read it.';
      }
    }

    if (parsed && !(parsed.client_email && parsed.private_key && parsed.project_id)) {
      // Nearly always google-services.json -- the file the app is *built*
      // with, which the Firebase console offers first and which contains none
      // of these. It is not a credential and cannot send anything.
      trouble =
        `FCM_SERVICE_ACCOUNT (${given.startsWith('{') ? 'inline JSON' : given}) has no ` +
        'client_email/private_key/project_id, so it is not a service account key. Firebase console > ' +
        'Project settings > Service accounts > Generate new private key -- not the ' +
        'google-services.json the app is built with.';
    }

    this.account = parsed;
    this.trouble = trouble;
    this.cached = null;
  }

  get configured() {
    return Boolean(this.account?.client_email && this.account?.private_key && this.account?.project_id);
  }
  get describe() {
    return `Google FCM (${this.account?.project_id ?? 'no project'})`;
  }

  async #accessToken() {
    if (this.cached && Date.now() < this.cached.until) return this.cached.token;
    const now = Math.floor(Date.now() / 1000);
    const assertion = jwt.sign(
      {
        iss: this.account.client_email,
        scope: 'https://www.googleapis.com/auth/firebase.messaging',
        aud: 'https://oauth2.googleapis.com/token',
        iat: now,
        exp: now + 3600,
      },
      this.account.private_key,
      { algorithm: 'RS256' },
    );
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new PushError(
        `Google would not issue an access token: ${body.error_description || body.error || res.status}`,
      );
    }
    // A minute of margin, so a token does not expire between being fetched
    // and being used on a slow call.
    this.cached = { token: body.access_token, until: Date.now() + (body.expires_in - 60) * 1000 };
    return this.cached.token;
  }

  async send({ token, payload, ttlSeconds = 30 }) {
    const res = await fetch(
      `https://fcm.googleapis.com/v1/projects/${this.account.project_id}/messages:send`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${await this.#accessToken()}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          message: {
            token,
            // Data only, no `notification`. A notification block makes the
            // system tray own the message when the app is backgrounded, and
            // the app is never woken -- which is the entire point here.
            data: Object.fromEntries(
              Object.entries(payload).map(([k, v]) => [k, String(v ?? '')]),
            ),
            android: {
              priority: 'HIGH',
              // Matches the APNs expiration above. Thirty seconds for a call
              // that has stopped ringing; longer for everything else, because
              // a message left while a handset was out of signal is still
              // worth knowing about when it comes back. See notifyInstalls.
              ttl: `${ttlSeconds}s`,
            },
          },
        }),
      },
    );
    if (res.ok) {
      const body = await res.json().catch(() => ({}));
      return { id: body.name ?? '', detail: 'fcm' };
    }
    const body = await res.json().catch(() => ({}));
    const status = body.error?.status || `HTTP ${res.status}`;
    // UNREGISTERED is Google's "this token is dead". INVALID_ARGUMENT on a
    // token is the same thing wearing a worse name.
    const gone = status === 'UNREGISTERED' || status === 'NOT_FOUND' || res.status === 404;
    throw new PushError(`Google refused the push: ${body.error?.message || status}`, {
      permanent: gone,
    });
  }
}

/**
 * What a push failure means, and what fixes it, in words for the person
 * holding the phone -- or null when the far end's own words are all there is.
 *
 * The raw message is what Google or Apple said, and it is kept: it is the
 * thing to search for. But "SenderId mismatch" does not say that the app and
 * the phone system were set up with two different Firebase projects, and
 * "no push driver configured" does not say the portal cannot read its key.
 * A push that has failed for weeks is one nobody could act on from the
 * message alone, so the common ones are explained here, once, and read by
 * the app's Settings screen, its test button and the push doctor alike.
 */
export function explainPushError(message) {
  const m = String(message ?? '');
  if (!m) return null;
  if (/no push driver configured/i.test(m)) {
    return (
      'The phone system has no working Firebase key in its own process, so it cannot send anything. ' +
      'Set FCM_SERVICE_ACCOUNT in server/.env to the service-account file, make sure the phonesystem ' +
      'service can read that file, and restart the portal: sudo systemctl restart phonesystem.'
    );
  }
  if (/would not issue an access token/i.test(m)) {
    return (
      "Google refused the phone system's Firebase key. Usually the key was deleted or disabled in the " +
      "Google Cloud console, or the server's clock is wrong. Make a new key for the Firebase project the " +
      'app was built with, point FCM_SERVICE_ACCOUNT at it, and restart the portal.'
    );
  }
  if (/sender\s*id mismatch|SENDER_ID_MISMATCH/i.test(m)) {
    return (
      'The app was built with a different Firebase project from the one the phone system sends with. ' +
      "The app's google-services.json (the GOOGLE_SERVICES_JSON secret for builds from GitHub) and the " +
      "phone system's FCM_SERVICE_ACCOUNT key must come from the same Firebase project."
    );
  }
  if (/PERMISSION_DENIED|permission/i.test(m)) {
    return (
      'Google refused the phone system permission to send with its key. In the Google Cloud console for ' +
      'the Firebase project, enable the Firebase Cloud Messaging API and give the service account the ' +
      'Firebase Admin SDK role.'
    );
  }
  if (/UNREGISTERED|NOT_FOUND|entity was not found/i.test(m)) {
    return (
      "Google says this phone's push token no longer exists: the app was reinstalled, its data was " +
      'cleared, or it went unused for a long time. Open the app: it hands a new token over.'
    );
  }
  if (/INVALID_ARGUMENT|not a valid FCM registration token/i.test(m)) {
    return (
      'Google does not recognise the token this app gave as one of its own for this project. Usually the ' +
      'app was built with a different Firebase project from the phone system key; the two must match.'
    );
  }
  if (/fetch failed|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ECONNRESET|network|socket/i.test(m)) {
    return (
      "The phone system could not reach Google's servers. The server needs outbound HTTPS to " +
      'oauth2.googleapis.com and fcm.googleapis.com; check its firewall, DNS and any proxy.'
    );
  }
  if (/UNAVAILABLE|INTERNAL|QUOTA_EXCEEDED|HTTP 5\d\d/i.test(m)) {
    return "Google's push service had a temporary problem. It clears on its own; try again in a minute.";
  }
  return null;
}

/** A push that failed, and whether it is worth trying that token again. */
export class PushError extends Error {
  constructor(message, { permanent = false } = {}) {
    super(message);
    this.permanent = permanent;
  }
}

let registry = null;
/**
 * Why a driver that was configured is not usable, if it is not.
 *
 * Held beside the registry rather than in it: the registry is keyed by
 * platform and is iterated as such, so a diagnostic sitting in it reads as a
 * driver to anything looping over the values.
 */
let troubleFound = [];

/**
 * The driver for each platform.
 *
 * Built once and cached, because both drivers hold a cached credential and
 * rebuilding them per call would mint a new one every time -- which Apple
 * rate-limits and Google charges for.
 */
export function pushDrivers() {
  if (registry) return registry;

  const forced = String(process.env.PUSH_PROVIDER || '').toLowerCase();
  if (forced === 'simulated') {
    const sim = new SimulatedPush();
    registry = { ios: sim, android: sim };
    troubleFound = [];
    return registry;
  }

  const apns = new ApnsPush({
    keyId: process.env.APNS_KEY_ID,
    teamId: process.env.APNS_TEAM_ID,
    key: process.env.APNS_KEY,
    bundleId: process.env.APNS_BUNDLE_ID,
    environment: process.env.APNS_ENV,
  });
  const fcm = new FcmPush({ serviceAccount: process.env.FCM_SERVICE_ACCOUNT });

  // Said once, when the drivers are built, rather than per push. By the time a
  // call fails to ring, a misconfigured driver and an unconfigured one look
  // identical from every screen in the portal -- so the difference has to be
  // stated here or it is never stated at all.
  //
  // Kept afterwards as well as logged, so the doctor and the portal's warnings
  // can repeat it: a line printed at boot is read by whoever happened to be
  // watching the log at boot.
  troubleFound = [apns.trouble, fcm.trouble].filter(Boolean);
  for (const line of troubleFound) console.error(`[push] ${line}`);

  registry = {
    ios: apns.configured ? apns : null,
    android: fcm.configured ? fcm : null,
  };
  return registry;
}

/** Forgets the cached drivers. For tests, and for a config reload. */
export function resetPushDrivers() {
  registry = null;
  troubleFound = [];
}

/** What is configured, for the doctor and for the app's own settings screen. */
export function pushStatus() {
  const drivers = pushDrivers();
  return {
    ios: drivers.ios ? drivers.ios.describe : null,
    android: drivers.android ? drivers.android.describe : null,
    configured: Boolean(drivers.ios || drivers.android),
    // Set, but unusable. Never sent to a handset: these name paths on the
    // portal's own disk, which is an operator's business and nobody else's.
    trouble: [...troubleFound],
  };
}

/**
 * Wakes every app install on a line.
 *
 * Returns a summary rather than throwing, because the caller is a call in
 * progress: one dead token must not stop the other handset being woken, and
 * nothing here is worth failing a call over. What it does do is *record* the
 * failure, so a token that has stopped working is visible as something other
 * than a phone that mysteriously does not ring.
 */
export async function wakeInstalls({ extensionId, caller = {}, tenantId, deviceId } = {}) {
  // A call wakes every install on the line, because every one of them is about
  // to be dialled. `deviceId` narrows it to one, which is what the settings
  // screen's test button wants: pressing "does my phone ring" on a handset
  // should not also buzz the tablet in somebody's bag.
  // Not an install on Do Not Disturb: the line does not ring it, so waking it
  // would light up a phone that was asked to stay quiet, for a call it will
  // never be offered. The test button names its install and is not a call.
  const rows = installRows({ extensionId, deviceId }).filter((r) => deviceId || !Number(r.dnd));
  if (!rows.length) return { woken: 0, failed: 0, tokens: 0 };

  return deliver(rows, { build: (row) => payloadFor({ row, caller, tenantId }), voip: true });
}

/**
 * The switch woke this line's apps for a call and none of them registered
 * before its wait ran out.
 *
 * Raised by the dialplan (wakeEntry's gaveup label) rather than inferred:
 * the wait is the switch's, so only the switch knows it ended empty. Stamped
 * on every active token on the line, because the wake went to every one of
 * them. Read back by the app's Settings screen and by the doctor, which is
 * how "the phone did not ring on Tuesday" stops being a mystery: the push
 * was sent, and Android or the phone's maker did not let the app run.
 */
export function markWakeMissed({ extensionId }) {
  if (!extensionId) return { marked: 0 };
  const { changes } = db
    .prepare(
      // Not an install on Do Not Disturb: it was never woken, so it did not
      // miss anything.
      `UPDATE push_tokens SET last_wake_missed_at = datetime('now')
        WHERE status = 'active'
          AND device_id IN (SELECT id FROM devices
                             WHERE extension_id = ? AND kind = 'mobile' AND status = 'active'
                               ${hasDnd() ? 'AND dnd = 0' : ''})`,
    )
    .run(Number(extensionId));
  return { marked: changes };
}

/**
 * Everything that is not a call.
 *
 * ---------------------------------------------------------------------------
 * Why this is separate from wakeInstalls rather than a flag on it
 *
 * A call push and every other push are different things to both operating
 * systems, and treating them alike breaks one of them.
 *
 * On iOS a VoIP push is a promise: the app is woken with elevated privileges
 * and *must* report a call to CallKit almost immediately, or the system kills
 * it -- and repeated offences stop VoIP pushes being delivered to that app at
 * all. So a voicemail must never travel as one. It goes as an ordinary alert
 * push, on the app's own topic rather than <bundle>.voip.
 *
 * And the lifetime is opposite. A call push that arrives late is worse than
 * useless -- it announces a phone that stopped ringing two minutes ago -- so
 * it expires in thirty seconds. A voicemail left while somebody was in a lift
 * is still worth knowing about when they come out, so it is kept for an hour.
 *
 * What stays the same is that this is a *data* message with no notification
 * block. The tray owning the message would mean the app is never woken, and
 * being woken is what lets it show something accurate rather than whatever
 * the switch guessed an hour ago -- see the note in FcmPush.send.
 * ---------------------------------------------------------------------------
 *
 * @param notification  `{ type, ... }`. `type` is what the app routes on; the
 *                      rest is whatever that type needs. Values are
 *                      stringified on the way out, so keep them flat.
 * @param personId      Instead of a line: the apps this one person is signed in
 *                      on, whichever line each is on.
 */
export async function notifyInstalls({ extensionId, tenantId, deviceId, personId, notification } = {}) {
  const rows = personId ? installsOf({ personId, tenantId }) : installRows({ extensionId, deviceId });
  if (!rows.length) return { woken: 0, failed: 0, tokens: 0 };

  return deliver(rows, {
    build: (row) => ({
      ...notification,
      type: String(notification?.type ?? 'notice'),
      account_id: String(tenantId ?? row.tenant_id),
      // The app discards anything older than it is willing to show, the same
      // way it does for a late call wake.
      sent_at: new Date().toISOString(),
    }),
    voip: false,
    ttlSeconds: NOTICE_TTL_SECONDS,
  });
}

/** How long a non-call push is worth delivering. See notifyInstalls. */
const NOTICE_TTL_SECONDS = 3600;

/** The installs a push is going to. Shared by both entry points above. */
/** Whether devices.dnd exists yet -- see deviceDnd() in lib/ring-set.js for why it may not. */
let dndKnown;
function hasDnd() {
  if (dndKnown === undefined) dndKnown = hasColumn('devices', 'dnd');
  return dndKnown;
}

function installRows({ extensionId, deviceId }) {
  return deviceId
    ? db
        .prepare(
          `SELECT p.*, d.sip_username, d.label, ${hasDnd() ? 'd.dnd' : '0 AS dnd'}
             FROM push_tokens p
             JOIN devices d ON d.id = p.device_id
            WHERE d.id = ? AND d.status = 'active' AND p.status = 'active'`,
        )
        .all(deviceId)
    : db
        .prepare(
          `SELECT p.*, d.sip_username, d.label, ${hasDnd() ? 'd.dnd' : '0 AS dnd'}
             FROM push_tokens p
             JOIN devices d ON d.id = p.device_id
            WHERE d.extension_id = ? AND d.status = 'active' AND p.status = 'active'`,
        )
        .all(extensionId);
}

/**
 * For what concerns a person and not their line: a line can have a colleague's
 * app on it as well. Never an install that was put on Do Not Disturb.
 *
 * Nor an iPhone whose token is for calls: Apple refuses anything else on it,
 * and the refusal would stand against the token that makes the phone ring.
 */
function installsOf({ personId, tenantId }) {
  return db
    .prepare(
      `SELECT p.*, d.sip_username, d.label
         FROM push_tokens p
         JOIN devices d ON d.id = p.device_id
        WHERE d.user_id = ? AND d.tenant_id = ? AND d.kind = 'mobile' AND d.status = 'active' AND p.status = 'active'
          AND NOT (p.platform = 'ios' AND p.voip = 1)
          ${hasDnd() ? 'AND d.dnd = 0' : ''}`,
    )
    .all(personId, tenantId);
}

/** Sends one payload to a set of installs, and records what each one did. */
async function deliver(rows, { build, voip, ttlSeconds = 30 }) {
  const drivers = pushDrivers();
  let woken = 0;
  let failed = 0;

  await Promise.all(
    rows.map(async (row) => {
      const driver = drivers[row.platform];
      if (!driver) {
        failed++;
        markToken(row.id, `no push driver configured for ${row.platform}`, false);
        return;
      }
      try {
        const payload = build(row);
        // A programming error in whoever built the payload, not a fault in
        // this token -- but recorded against the token, because that is
        // where somebody reading the doctor's output will look, and the
        // message names the key rather than the row.
        const reserved = fcmReservedKey(payload);
        if (reserved) {
          throw new PushError(
            `the payload uses the data key "${reserved}", which Google reserves and refuses ` +
              'outright -- rename it in the code that built this push (see fcmReservedKey)',
            { permanent: false },
          );
        }
        await driver.send({
          platform: row.platform,
          token: decrypt(row.token),
          bundleId: row.bundle_id,
          // A token registered for VoIP is only a VoIP token for a call. See
          // notifyInstalls: sending anything else on that topic is what gets
          // an iOS app killed.
          voip: voip && !!row.voip,
          ttlSeconds,
          payload,
        });
        // A call wake leaves its id on the token, so the receipt the handset
        // sends back can be matched to it -- and so a receipt can only come
        // from a handset that actually received this push. A new wake clears
        // the last receipt, so a stale one is never read as this one's.
        if (payload.type === 'incoming_call' && payload.call_id) {
          db.prepare(
            `UPDATE push_tokens
                SET last_push_at = datetime('now'), last_error = '',
                    last_wake_id = ?, last_wake_at = datetime('now'),
                    last_wake_report = '', last_wake_reported_at = NULL
              WHERE id = ?`,
          ).run(String(payload.call_id), row.id);
        } else {
          db.prepare(
            `UPDATE push_tokens SET last_push_at = datetime('now'), last_error = '' WHERE id = ?`,
          ).run(row.id);
        }
        woken++;
        // One line per success, because until now a push that worked and a
        // push that was never attempted left the same journal: nothing. The
        // failures were logged and the successes were not, so "push stopped
        // working" could not be told apart from "the dialplan stopped asking".
        console.log(
          `[push] ${voip ? 'woke' : 'notified'} ${row.platform} install ${row.device_id}` +
            `${voip && row.voip ? ' (voip)' : ''}`,
        );
      } catch (err) {
        failed++;
        markToken(row.id, err.message, err instanceof PushError && err.permanent);
      }
    }),
  );

  return { woken, failed, tokens: rows.length };
}

/**
 * What the handset is told.
 *
 * Enough for the app to show a ringing screen before it has registered, which
 * is what makes the wait feel like a phone ringing rather than a lag. No
 * credential, and nothing that would be worth intercepting: this travels
 * through Apple's and Google's infrastructure, and a call notification is a
 * fact about somebody's day that does not need to be more detailed than it is.
 *
 * The identifier lets the app match the push to the INVITE that follows, and
 * ignore a second push for a call it is already showing.
 */
function payloadFor({ row, caller, tenantId }) {
  return {
    type: 'incoming_call',
    // Random per wake, so nothing about the call is derivable from it.
    call_id: crypto.randomUUID(),
    account_id: String(tenantId ?? row.tenant_id),
    // What a person needs to decide whether to answer.
    //
    // `from_number`, never `from`. Google reserves `from` in a data message
    // and refuses the whole push -- "Invalid data payload key: from" -- so
    // every call wake to every Android handset on the platform was refused,
    // while the Settings screen's wake-up test, which sends no caller, went
    // through and reported push as working. See fcmReservedKey.
    from_number: String(caller.number ?? ''),
    from_name: String(caller.name ?? ''),
    // `to` is on Google's reserved list as well.
    to_extension: String(caller.extension ?? ''),
    // So a push that arrives late -- after the caller gave up -- can be
    // discarded rather than ringing a phone about nothing.
    sent_at: new Date().toISOString(),
  };
}

/**
 * The data keys Google will not carry.
 *
 * FCM refuses a data message outright -- the whole push, not the key -- when
 * any key is `from`, `message_type`, `notification`, starts with `google` or
 * `gcm`, or is one of the field names of its legacy protocol. The refusal is
 * an HTTP 400 that reads as one failed token in the log, indistinguishable
 * at a glance from a dead registration, and it happens on every send.
 *
 * Checked in deliver(), before any driver, for every payload this module
 * builds and every notice a caller hands it: the same shape goes to Apple and
 * Google, so a key Google refuses has no business in the payload at all, and
 * a test running against the simulated driver then fails the same way
 * production would -- which is how this went unnoticed for as long as it did.
 */
const FCM_RESERVED = new Set([
  'from',
  'to',
  'notification',
  'message_type',
  'data',
  'collapse_key',
  'priority',
  'content_available',
  'mutable_content',
  'time_to_live',
  'restricted_package_name',
  'dry_run',
  'registration_ids',
  'condition',
  'notification_key',
]);

/** The first key in a payload Google would refuse, or null when there is none. */
export function fcmReservedKey(payload) {
  for (const key of Object.keys(payload ?? {})) {
    const k = String(key).toLowerCase();
    if (FCM_RESERVED.has(k) || k.startsWith('google') || k.startsWith('gcm')) return key;
  }
  return null;
}

/** Records why a push failed, and retires a token the far end says is dead. */
function markToken(id, message, permanent) {
  db.prepare(
    `UPDATE push_tokens SET last_error = ?, status = ?, updated_at = datetime('now') WHERE id = ?`,
  ).run(String(message).slice(0, 300), permanent ? 'rejected' : 'active', id);
  if (permanent) {
    console.log(`[push] token ${id} retired: ${message}`);
  } else {
    console.error(`[push] token ${id} failed: ${message}`);
  }
}
