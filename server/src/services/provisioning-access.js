import { timingSafeEqual } from 'node:crypto';
import { db } from '../db/index.js';
import { isTestPhone } from '../lib/ring-set.js';
import { decrypt } from '../lib/secrets.js';
import { renderForDevice } from './provisioning.js';
import { canCall911 } from '../lib/emergency-only.js';
import { dialectOf } from '../lib/phone-dialect.js';
import { bookFor, phonebookKey, phonebookUrl, polycomBookFor } from './phonebook.js';

/**
 * What a phone asking for a file is given, and why.
 *
 * The rules used to live inside the request handler in
 * routes/provisioning-public.js, which was fine while a handset was the only
 * thing that ever asked. A rehearsal asks too now -- "what would this phone
 * get if it booted this minute?" -- and it has to be told by the same rules
 * without leaving the marks a real visit leaves: no fetch recorded, no refusal
 * cleared, nothing in the activity log saying a phone called when none did.
 *
 * So the decision is here and has no effects. It reads, and answers with the
 * response and a list of what a real visit should record; the endpoint applies
 * that list, and a rehearsal shows it. One copy of the rules, because two
 * would agree until the day somebody changed one.
 *
 *   decideFetch({ token, file, authorization })
 *     -> { outcome, status, headers, body,      the answer, headers in order
 *          audit, refusal, fetched,             what a real visit records
 *          result }                             the render, when there was one
 *
 *   decidePhonebook({ token, mac, key, query, visitor })
 *     -> { status, headers, body, read }      the company directory, for one phone
 *
 *   documentFor({ result, file, mac, label })   which document answers a name
 *   mayCarryPassword(scheme)                    whether the answer may be sent
 *   macIn(name)                                 the MAC in a file name
 */

/** Constant-time compare of two secrets, safe on different lengths. */
function sameSecret(a, b) {
  const left = Buffer.from(String(a ?? ''), 'utf8');
  const right = Buffer.from(String(b ?? ''), 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * A stored credential, or null when this key cannot read it.
 *
 * decrypt() throws on a row the current key cannot authenticate, and that is
 * right everywhere else -- a config file generated with a blank password is a
 * phone that registers as nobody, which is worse than a loud failure.
 *
 * Here it is wrong twice over. This is the one route with no session and no
 * error handler above it, so the throw escaped as a 500 whose body named
 * SECRET_KEY to whatever asked; and because both credentials are read before
 * either is compared, one unreadable row also destroyed the account
 * credential's chance to match. An unreadable secret is simply a secret this
 * request cannot have presented, so it is a mismatch -- recorded as one, on
 * the phone's own row, where somebody will see it.
 */
function readSecret(stored) {
  try {
    return decrypt(stored);
  } catch (err) {
    console.error('[provisioning] could not read a stored credential:', err.message);
    return null;
  }
}

/**
 * Whether an answer may go out over this scheme. It contains a SIP password,
 * so only an encrypted one will do -- unless the deployment has said, in as
 * many words, that plain HTTP is acceptable there.
 */
export const mayCarryPassword = (scheme) =>
  scheme === 'https' || String(process.env.PROVISIONING_ALLOW_HTTP || '').toLowerCase() === 'true';

/**
 * The 12 hex digits in a requested file name.
 *
 * Every vendor buries the MAC in a different shape -- `<mac>.cfg`,
 * `cfg<mac>.xml`, `<mac>-phone.cfg`, `y000000000000.cfg` -- so the name is not
 * parsed against a pattern. The MAC is simply the twelve-hex-digit run in it,
 * which is unambiguous in practice and does not need the portal to know the
 * vendor's naming before it can find the handset.
 */
export function macIn(name) {
  const runs = String(name).toLowerCase().match(/[0-9a-f]{12}/g) ?? [];
  return runs.length === 1 ? runs[0] : null;
}

/**
 * A Yealink boot file: the list of configuration files to go and read.
 *
 * V81 and later ask for `<mac>.boot` before anything else and then fetch only
 * what it references, so this is the document that decides whether a handset
 * provisions at all. The header line is not decoration -- Yealink requires it
 * verbatim as the first line and ignores a file without it.
 *
 * `overwrite_mode` is deliberately not set. At 1 the phone resets every
 * parameter the file does not mention back to factory default, and these
 * templates deliberately leave things alone: the DECT pairing on a T58W, the
 * Wi-Fi credentials, the admin password. Turning those off across a fleet, to
 * make one setting stick, is not a trade this should make on somebody's behalf.
 */
function bootFile(configName, label) {
  return [
    // Verbatim, and first. Yealink checks for exactly this.
    '#!version:1.0.0.1',
    `## ${label} -- generated by Skyway.`,
    '## The phone reads this first and then fetches whatever is included below.',
    `include:config <${configName}>`,
    '',
  ].join('\n');
}

/**
 * Names a Polycom keeps for itself.
 *
 * It writes its own overrides, logs and licence under these, so a master file
 * may not list one as a configuration to read.
 */
const POLYCOM_RESERVED = /-(phone|web|app|boot|license|directory|calls)\.[a-z]+$/i;

/** Whether a rendered file is Polycom configuration, judged by its root element. */
const isPolycomConfig = (body) =>
  /^\s*(<\?xml[^>]*\?>)?\s*<PHONE_CONFIG[\s>]/.test(String(body).replace(/<!--[\s\S]*?-->/g, ''));

/**
 * The name the list gives.
 *
 * The file it lists is the template's own name for it, unless that is a name
 * the phone keeps for itself. `<mac>-phone.cfg`, which the VVX template has
 * always generated, is one: the phone stores its user's own changes there.
 * The substitute has a hyphen before the MAC because `phone0004f2...` would
 * put the "e" of phone against it, and "e" is a hex digit.
 */
function nameToList(filename, mac) {
  const taken = POLYCOM_RESERVED.test(filename) || filename.toLowerCase() === `${mac}.cfg` || macIn(filename) !== mac;
  return taken ? `phone-${mac}.cfg` : filename;
}

/**
 * The master file a Polycom asks for first.
 *
 * A VVX does not read its configuration out of `<mac>.cfg`. That name is its
 * *master* file: a list of the files to go and fetch, and settings put in it
 * are not settings. Answered with the configuration itself, as this endpoint
 * used to, the phone found no list, fetched nothing, and came up blank after a
 * 200 -- the same silence as a Yealink's boot file, and for the same reason.
 *
 * Polycom's documentation has the phone look for `<mac>.cfg` and only then for
 * the shared `000000000000.cfg`. Only the first is answered: a name without a
 * MAC says nothing about which phone is asking, and this answer has to name
 * one phone's file.
 */
function masterFile(filename, mac) {
  const listed = nameToList(filename, mac);
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<!-- Generated by Skyway. The phone reads this first, then the file it lists. -->',
    `<APPLICATION APP_FILE_PATH="sip.ld" CONFIG_FILES="${listed}" MISC_FILES="" `
      + 'LOG_FILE_DIRECTORY="" OVERRIDES_DIRECTORY="" CONTACTS_DIRECTORY="" LICENSE_DIRECTORY="" />',
    '',
  ].join('\n');
}

const NO_STORE = ['cache-control', 'no-store, no-cache, must-revalidate, private'];

/**
 * Which document answers a name, for a phone already allowed to have one.
 *
 * Its own function because a template being edited has no device behind it and
 * still has to be rehearsed the way it would be served.
 *
 * @returns {{ kind: 'boot'|'master'|'config', includes?: string, headers: string[][], body: string }}
 */
export function documentFor({ result, file, mac, label }) {
  // A Yealink asks for its *boot* file first, and downloads only the
  // configuration files that boot file names.
  //
  // This is the whole of a failure that looked like nothing at all: the file
  // name is matched on the twelve hex digits in it, so `<mac>.boot` found the
  // right handset and was answered with the *configuration*. The phone read
  // that as a boot file, found no `include` statements in it, and therefore
  // downloaded no configuration -- having reached the portal, been answered
  // 200, and applied nothing. Reported as "reached out on a factory reset but
  // it never grabbed the file", and from this side it looked like a healthy
  // serve.
  //
  // So a request for a boot file gets a boot file, pointing at the name this
  // device's template actually generates.
  if (/\.boot$/i.test(file)) {
    return {
      kind: 'boot',
      includes: result.filename,
      headers: [['content-type', 'text/plain'], NO_STORE],
      body: bootFile(result.filename, label),
    };
  }

  // The same for a Polycom's master file. By what the file *is* rather than by
  // the vendor's name on the row, so a reseller's own copy is covered -- and a
  // template that already writes a master file of its own is left to it.
  if (file.toLowerCase() === `${mac}.cfg` && isPolycomConfig(result.body)) {
    return {
      kind: 'master',
      includes: nameToList(result.filename, mac),
      headers: [['content-type', 'application/xml'], NO_STORE],
      body: masterFile(result.filename, mac),
    };
  }

  // Served under whatever name was asked for rather than the name the template
  // would generate: some phones ask for a general file first and their own
  // second, and answering a request with a different file name is how a
  // provisioning server ends up serving one handset's config to another.
  return {
    kind: 'config',
    // A config file is a credential. Nothing between here and the phone should
    // keep a copy, and nothing should be handed a stale one later.
    headers: [['content-type', result.contentType], NO_STORE, ['pragma', 'no-cache']],
    body: result.body,
  };
}

/** Never says which of the several reasons applied. */
const refuse = (outcome, extra = {}) => ({
  outcome,
  status: 404,
  headers: [['content-type', 'text/plain']],
  body: 'Not found\n',
  audit: null,
  refusal: null,
  fetched: null,
  ...extra,
});

/**
 * The decision. Reads only: see the note at the top of this file.
 *
 * `visitor` is a request that came in over the network. A test phone is only
 * ever read from inside the portal, so to a visitor it does not exist: its file
 * would be a working account on the switch for whoever has the address.
 *
 * `agent` is what the phone calls itself. It decides nothing about who is
 * served; a Grandstream's keys are numbered by model, and this is how the file
 * knows which one is asking.
 */
export function decideFetch({ token = '', file = '', authorization = '', visitor = false, agent = '' }) {
  // Length-checked first so a short guess never reaches the database, and the
  // lookup is by an indexed exact match -- there is nothing to walk.
  if (!/^[0-9a-f]{32}$/i.test(token)) return refuse('unknown_token');
  const tenant = db
    .prepare(`SELECT * FROM tenants WHERE provisioning_token = ? AND provisioning_token != ''`)
    .get(token);
  if (!tenant) {
    return refuse('unknown_token', { audit: { action: 'provisioning.unknown_token', detail: { file } } });
  }
  if (tenant.status === 'cancelled') return refuse('cancelled');

  const mac = macIn(file);
  if (!mac) {
    return refuse('no_mac', {
      audit: { action: 'provisioning.no_mac', tenantId: tenant.id, detail: { file } },
    });
  }

  const device = db
    .prepare(`SELECT * FROM devices WHERE tenant_id = ? AND mac_address = ?`)
    .get(tenant.id, mac);
  if (!device || !canCall911(device.status) || (visitor && isTestPhone(device))) {
    return refuse('unknown_device', {
      audit: { action: 'provisioning.unknown_device', tenantId: tenant.id, detail: { file, mac } },
    });
  }

  // Two ways a phone is allowed to be served. They are not alternatives, and
  // treating them as alternatives is what this used to get wrong.
  //
  // *A credential* -- the shipped, zero-touch case. The phone was registered
  // with the vendor's redirection service and given an HTTP password, so it
  // may fetch whenever it boots, which is the point: a phone posted to a
  // customer boots for the first time at a moment nobody here chose.
  //
  // *A window* -- the installer-at-a-desk case. Nothing authenticates the
  // request, so time is the gate: served only inside a window somebody
  // opened, which closes on the first fetch.
  //
  // The credential is checked first, and a request that carries a good one is
  // served whatever the window says. What it must not do is *replace* the
  // window for a handset that has no credential of its own -- see below.
  const header = String(authorization ?? '');
  const [scheme, encoded] = header.split(' ');
  const [user, password] = (scheme?.toLowerCase() === 'basic'
    ? Buffer.from(encoded ?? '', 'base64').toString('utf8')
    : ':'
  ).split(/:(.*)/s);

  // Either the handset's own credential, or the account's.
  //
  // The account's is what the vendor's cloud sends, and it has to be: both
  // Yealink clouds keep credentials on the RPS server entry, which is one
  // per URL and therefore one per account. There is nowhere in their model
  // for a per-phone password, so requiring one here would refuse every
  // handset on an account but the first -- redirected correctly, and blank.
  //
  // The per-device credential is still checked first and still issued,
  // because it is the stronger of the two: it is what the portal hands to an
  // installer for one phone, and it names the handset in the audit trail.
  // What the account credential can reach is bounded by the same rules as
  // before it -- this account's active devices, by MAC, at a URL that
  // already carries this account's token. It is not a way into anybody
  // else's configuration.
  //
  // A stored password this key cannot read is a mismatch, not an exception.
  // readSecret returns null rather than throwing, and a null never matches:
  // letting decrypt() throw from inside this expression took the endpoint
  // down with a 500 that named SECRET_KEY to the handset, recorded nothing
  // against the phone, and -- because both halves are evaluated eagerly --
  // did it even when the *other* credential would have been accepted.
  const matches = (u, p) => Boolean(u) && Boolean(p) && sameSecret(user, u) && sameSecret(password, p);
  const ok =
    matches(device.provisioning_user, readSecret(device.provisioning_password)) ||
    matches(tenant.provisioning_user, readSecret(tenant.provisioning_password));

  // Whose credential it is decides what a failure means.
  //
  // *The handset's own* is a gate. Once a phone has been issued a password it
  // is what lets that phone in, and a leftover window must not: that is the
  // shipped zero-touch case and the whole reason the credential exists.
  //
  // *The account's* is only ever a key. It is minted as a side effect of
  // registering any one handset with a vendor's cloud -- and of merely
  // reading it -- so it appears for every phone on the account at once,
  // including the ones no cloud has ever heard of and that nothing here can
  // hand it to. Treating it as a gate refused every window-provisioned phone
  // on the account the moment the first Fanvil or Yealink was registered,
  // with nobody having touched a phone. Worse, the window and
  // provisioning_always lived in the branch it made unreachable, so an
  // always-available account was refused too and pressing Open did nothing.
  if (!ok && device.provisioning_user) {
    // Which of the two it is, because the remedies are different and because
    // the phone can be locked out for good by the second one.
    //
    // A handset asking with no credential at all is being held to a password
    // it was never given, and there are only two ways it could ever have
    // received one: the vendor's cloud, or the config file it is being refused.
    // If the registration failed -- which is exactly when this happens -- both
    // doors are shut and nothing on the row opens either, because a device
    // with its own credential does not get an Open button. That is a phone
    // that can never provision again, at a site nobody here can reach, and the
    // message has to say how to end it rather than restate the symptom.
    return {
      outcome: 'refused_credentials',
      status: 401,
      headers: [
        ['www-authenticate', 'Basic realm="provisioning", charset="UTF-8"'],
        ['content-type', 'text/plain'],
      ],
      body: 'Unauthorized\n',
      audit: {
        action: 'provisioning.refused_credentials',
        tenantId: tenant.id,
        deviceId: device.id,
        detail: { file },
      },
      refusal: {
        deviceId: device.id,
        reason: header
          ? 'this phone sent a provisioning password that is not the one on its record -- if it was '
            + 'set up before the password was last changed, clear it to let the phone fetch again'
          : 'this phone sent no provisioning password and is being asked for one it has never been '
            + 'given -- clear the password beside it, and it can fetch and pick up the current one',
      },
      fetched: null,
    };
  }
  // There is no window check left, and there is nothing here that could fail
  // one.
  //
  // A tenant is only reached at all by resolving the token in the URL above,
  // so every account that gets this far has a provisioning URL -- and an
  // account with a URL serves its phones whenever they ask. The switch that
  // made this conditional is gone: a phone the vendor's cloud redirects here
  // boots at a moment nobody chose, and a window it happened to arrive outside
  // of was a handset that came up blank at a customer site, refused by a clock
  // nobody had thought about since the day it was installed.
  //
  // What is left standing between this URL and a stranger is the credential
  // checked above -- the handset's own, or the account's -- which is the thing
  // that can still be reissued for one phone without touching anybody else.

  const result = renderForDevice(device.id, { agent });
  if (result.problems.length) {
    // The phone is asking and the portal cannot answer. 404 to the handset,
    // which has nothing useful to do with a reason -- but recorded in full,
    // because this is somebody standing at a desk wondering why the phone came
    // up blank.
    return refuse('not_ready', {
      result,
      audit: {
        action: 'provisioning.not_ready',
        tenantId: tenant.id,
        deviceId: device.id,
        detail: { file, problems: result.problems },
      },
      refusal: { deviceId: device.id, reason: result.problems[0] },
    });
  }

  // A Polycom asks for its contacts by this name at every start, and has no
  // setting to be told anything else. With the directory off, or off for this
  // make, it goes on being answered as it always was.
  if (file.toLowerCase() === `${mac}-directory.xml` && isPolycomConfig(result.body)) {
    const book = polycomBookFor(tenant, device);
    if (book) {
      return {
        outcome: 'directory_served',
        status: 200,
        headers: [['content-type', 'application/xml'], NO_STORE],
        body: book,
        audit: {
          action: 'provisioning.directory_served', tenantId: tenant.id, deviceId: device.id, detail: { file },
        },
        refusal: null,
        // The list, not the settings: "last fetched" is about the settings.
        fetched: null,
        read: device.id,
        result,
      };
    }
  }

  const document = documentFor({ result, file, mac, label: device.label });
  const served = { status: 200, headers: document.headers, body: document.body, refusal: null, result };

  if (document.kind !== 'config') {
    // Deliberately not recorded as a fetch, and deliberately does not close
    // the window. The phone has been told where its configuration is and has
    // not yet asked for it -- so "last fetched" would be a lie, and a window
    // consumed here would refuse the request that matters, which is the next
    // one. A boot file served with the config never collected is a real state
    // and worth being able to see.
    return {
      ...served,
      outcome: `${document.kind}_served`,
      audit: {
        action: `provisioning.${document.kind}_served`,
        tenantId: tenant.id,
        deviceId: device.id,
        detail: { file, includes: document.includes },
      },
      fetched: null,
    };
  }

  return {
    ...served,
    outcome: 'served',
    audit: {
      action: 'provisioning.served',
      tenantId: tenant.id,
      deviceId: device.id,
      detail: { file, model: `${result.model.vendor} ${result.model.model}` },
    },
    fetched: device.id,
  };
}

/**
 * The company directory, for the phone whose own address this is.
 *
 * The same account, the same phones and the same refusals as decideFetch, with
 * the key in the address standing where the password does (services/phonebook.js
 * says why). Every way of being wrong is the one answer, and it says nothing.
 *
 * Nothing is written down for either: a Cisco asks each time somebody opens
 * the list, and a log of that is a log nobody could read anything else in.
 */
export function decidePhonebook({ token = '', mac = '', key = '', query = {}, visitor = false }) {
  const no = { status: 404, headers: [['content-type', 'text/plain']], body: 'Not found\n', read: null };
  if (!/^[0-9a-f]{32}$/i.test(token) || !/^[0-9a-f]{12}$/i.test(mac)) return no;
  const tenant = db.prepare(`SELECT * FROM tenants WHERE provisioning_token = ? AND provisioning_token != ''`).get(token);
  if (!tenant || tenant.status === 'cancelled' || !tenant.phonebook) return no;
  const device = db.prepare('SELECT * FROM devices WHERE tenant_id = ? AND mac_address = ?').get(tenant.id, mac.toLowerCase());
  if (!device || !canCall911(device.status) || (visitor && isTestPhone(device))) return no;
  if (!sameSecret(key, phonebookKey(tenant, device))) return no;

  const model = device.phone_model_id
    ? db.prepare(`SELECT template FROM phone_models WHERE id = ? AND status = 'active'`).get(device.phone_model_id)
    : null;
  const body = bookFor({ tenant, device, dialect: dialectOf(model?.template), url: phonebookUrl(tenant, device), query });
  if (!body) return no;
  return { status: 200, headers: [['content-type', 'application/xml'], NO_STORE], body, read: device.id };
}
