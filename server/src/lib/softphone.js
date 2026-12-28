import { db } from '../db/index.js';
import { HttpError } from './http.js';
import { encrypt, decrypt } from './secrets.js';
import { sipSecret, randomText } from './slug.js';
import { registrarHost, websocketUri, iceServers, switchKnowsEndpoint, mobileCodecs, switchWebSocketReady } from './sip.js';
import { impliedExtensionFor } from './device-lines.js';
import { assertHoldsLine } from './endpoint-users.js';
import { configurationTouched } from '../services/auto-apply.js';
import { deviceEmergency } from '../services/e911.js';
import { wentOffWith } from './leaver.js';
import { personalPortalOn } from './personal-portal.js';

/**
 * The browser phone: somebody on an account making and taking calls from the
 * portal itself, in the browser, with no handset and no app.
 *
 * It is a device like any other -- a row in `devices`, of kind 'webrtc', on
 * the secure WebSocket transport the mobile app already uses -- so it rings
 * with the person's other phones, shows on the Devices page under their name,
 * and has a 911 address of its own exactly as every device does. Nothing here
 * invents a second way for a phone to exist.
 *
 * Two switches decide whether anybody may have one, and both start off:
 *
 *   tenants.softphone_enabled   the account administrator's, for the account
 *   users.softphone_enabled     the account administrator's, for one person
 *
 * Off by default because a browser phone is a new way into the account's
 * lines and a new place a 911 call can come from, and an account should
 * decide to have one rather than discover it has.
 */

export const KIND = 'webrtc';
const TRANSPORT = 'transport-wss';

/**
 * Who switched a browser phone off when the softphone itself was switched
 * off, as against an administrator switching that one device off on the
 * Devices page ('admin'). Kept apart so switching the softphone back on brings
 * back the phones it took away, and never one somebody switched off by hand.
 */
export const OFF_WITH_SOFTPHONE = 'softphone_off';

/**
 * What the person is shown before the browser phone is used for the first
 * time, and asked to accept. Kept here, in one place, because the server
 * records which text was accepted and the page shows the same one.
 */
export const NOTICE_VERSION = '2026-12-1';
export const NOTICE_TEXT = [
  'A 911 call from this browser phone sends the address saved for the browser phone itself, ' +
    'not your desk phone’s and not the office’s.',
  'A browser goes wherever the computer goes. If you use it somewhere else -- at home, at another ' +
    'office, while travelling -- change its 911 address before you do, or emergency services may be ' +
    'sent to the wrong place.',
  'Until it has a registered 911 address, a 911 call from it still connects, but the dispatcher is ' +
    'not told where you are and will have to ask.',
  'A browser phone needs power, an internet connection and this page open. If any of those fails it ' +
    'cannot call 911 at all: keep another way to call for help.',
];

/** The account row, with only what this needs. */
function tenantOf(tenantId) {
  return db.prepare('SELECT id, name, slug, sip_domain, softphone_enabled FROM tenants WHERE id = ?').get(Number(tenantId));
}

/** The person's browser phone on this account, whatever its state, or undefined. */
export function browserPhoneOf(userId, tenantId) {
  return db
    .prepare(`SELECT * FROM devices WHERE tenant_id = ? AND user_id = ? AND kind = ? ORDER BY id LIMIT 1`)
    .get(Number(tenantId), Number(userId), KIND);
}

/**
 * Whether this person may use a browser phone on this account, and if not
 * why, in words that say what to do.
 */
export function eligibility(user, tenantId) {
  if (!user || user.is_staff) {
    return { allowed: false, reason: 'A staff login has no phone line. Sign in as somebody on the account to use the browser phone.' };
  }
  const tenant = tenantOf(tenantId ?? user.tenant_id);
  if (!tenant || Number(user.tenant_id) !== tenant.id) {
    return { allowed: false, reason: 'That login is not on this account.' };
  }
  if (!tenant.softphone_enabled) {
    return {
      allowed: false,
      reason: 'The browser phone is switched off for this account. An account administrator can switch it on under Settings → Calls.',
    };
  }
  const row = db.prepare('SELECT softphone_enabled, status, account_kind FROM users WHERE id = ?').get(Number(user.id));
  if (!row || row.status !== 'active') return { allowed: false, reason: 'This login is not active.' };
  // A phone account signs in to the desktop and mobile apps and not to the
  // portal, so it has nowhere to run a browser phone; its apps are its phone.
  // Unless it has the web page of its own (lib/personal-portal.js).
  if (row.account_kind === 'phone' && !personalPortalOn(user)) {
    return { allowed: false, reason: 'This is a phone account: use the desktop or mobile app to make calls.' };
  }
  if (!row.softphone_enabled) {
    return {
      allowed: false,
      reason: 'The browser phone has not been switched on for you. Ask an account administrator to switch it on for you under Settings → Calls.',
    };
  }
  if (!impliedExtensionFor(user.id, tenant.id)) {
    return {
      allowed: false,
      reason: 'You have no phone line, so a browser phone would have nothing to ring. Ask an account administrator to give you service under Users.',
    };
  }
  return { allowed: true, reason: '' };
}

/** A SIP username for a browser phone. Never collides with a handset's or an app's. */
function nextSipUsername(slug) {
  for (let i = 0; i < 20; i++) {
    const candidate = `${slug}-web-${randomText(8).toLowerCase()}`;
    if (!db.prepare('SELECT 1 FROM devices WHERE sip_username = ?').get(candidate)) return candidate;
  }
  throw new HttpError(500, 'Could not allocate a SIP username for the browser phone');
}

/**
 * The person's browser phone, made the first time and switched back on if the
 * softphone switch took it away. Refuses, with the reason, when the person
 * may not have one -- and refuses to undo an administrator switching this one
 * phone off on the Devices page, which is theirs to reverse.
 */
export function ensureBrowserPhone(user) {
  const tenantId = Number(user.tenant_id);
  const ok = eligibility(user, tenantId);
  if (!ok.allowed) throw new HttpError(403, ok.reason);
  assertHoldsLine(user.id, tenantId, { doing: 'set up the browser phone' });
  const line = impliedExtensionFor(user.id, tenantId);
  const existing = browserPhoneOf(user.id, tenantId);

  if (existing) {
    // Nor one that went off with a line: they hold one in service now, or the
    // check above would have said so.
    if (existing.status === 'disabled' && existing.disabled_by !== OFF_WITH_SOFTPHONE && !wentOffWith(existing)) {
      throw new HttpError(
        403,
        'Your browser phone was switched off on the Devices page by an administrator. Ask them to switch it back on.',
      );
    }
    // The line follows the person, as it does for an app: they may have been
    // given a different extension since the phone was made.
    const changed = existing.status !== 'active' || existing.extension_id !== line;
    if (changed) {
      db.prepare(`UPDATE devices SET status = 'active', disabled_by = '', extension_id = ? WHERE id = ?`).run(line, existing.id);
      configurationTouched();
    }
    return { device: db.prepare('SELECT * FROM devices WHERE id = ?').get(existing.id), created: false };
  }

  const tenant = tenantOf(tenantId);
  const person = db.prepare('SELECT name FROM users WHERE id = ?').get(Number(user.id));
  const info = db
    .prepare(
      `INSERT INTO devices (tenant_id, user_id, extension_id, label, kind, vendor, model,
                            sip_username, sip_password, transport, codecs, max_contacts, status)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,1,'active')`,
    )
    .run(
      tenantId,
      user.id,
      line,
      `${person?.name || 'Browser'}'s browser phone`.slice(0, 60),
      KIND,
      'Browser',
      '',
      nextSipUsername(tenant.slug),
      // Encrypted like every other SIP credential; it is handed only to the
      // person it belongs to, signed in to the portal.
      encrypt(sipSecret()),
      TRANSPORT,
      // opus first: what a browser speaks best, with G.711 behind it. Which of
      // them the switch really offers is settled as its files are written,
      // because it depends on what the switch can convert (switch-codecs.js).
      mobileCodecs(),
    );
  configurationTouched();
  return { device: db.prepare('SELECT * FROM devices WHERE id = ?').get(info.lastInsertRowid), created: true };
}

/**
 * Switches off the browser phones the softphone switch is taking away: every
 * one on the account, or one person's. Returns how many went off. Phones an
 * administrator already switched off by hand are left as they are, so
 * switching the softphone on again does not bring them back.
 */
export function switchOffBrowserPhones(tenantId, userId = null) {
  const args = [OFF_WITH_SOFTPHONE, Number(tenantId), KIND];
  let sql = `UPDATE devices SET status = 'disabled', disabled_by = ? WHERE tenant_id = ? AND kind = ? AND status = 'active'`;
  if (userId) {
    sql += ' AND user_id = ?';
    args.push(Number(userId));
  }
  const n = db.prepare(sql).run(...args).changes;
  if (n) configurationTouched();
  return n;
}

/**
 * Notes which browser the person's phone is connected in, or that it no
 * longer is.
 *
 * The switch keeps one registration for a browser phone, so of two browsers
 * that both think they have it only one rings, and the other says "ready" and
 * stays silent. Pressing Connect says which one it is to be: that one connects
 * by itself after a reload, and any other one steps back when it finds out.
 * Disconnecting takes the note away only for the browser that holds it.
 *
 * Answers whether anything changed. Nothing the switch reads depends on it.
 */
export function claimForBrowser(device, browser, connected) {
  if (connected) {
    return db.prepare('UPDATE devices SET webrtc_browser = ? WHERE id = ? AND webrtc_browser != ?').run(browser, device.id, browser).changes > 0;
  }
  return db.prepare(`UPDATE devices SET webrtc_browser = '' WHERE id = ? AND webrtc_browser = ?`).run(device.id, browser).changes > 0;
}

/** Whether this person has accepted the 911 notice for this browser phone, in its current wording. */
export const noticeAccepted = (device) =>
  Boolean(device?.webrtc_notice_at) && device.webrtc_notice_version === NOTICE_VERSION;

/**
 * Everything the browser phone needs to register and call, for the person it
 * belongs to. The password is in it: this is only ever answered to the
 * device's own holder, signed in to the portal.
 */
export function browserPhoneConfig(user, device) {
  const tenant = tenantOf(device.tenant_id);
  const ext = device.extension_id
    ? db.prepare('SELECT number, display_name FROM extensions WHERE id = ?').get(device.extension_id)
    : null;
  const registrar = registrarHost();
  const ws = websocketUri();
  const emergency = deviceEmergency(device);
  const known = switchKnowsEndpoint(device.sip_username);
  return {
    device_id: device.id,
    label: device.label,
    sip: {
      username: device.sip_username,
      password: decrypt(device.sip_password),
      // The account's SIP domain is what the switch knows the person by in a
      // URI; the WebSocket is where packets go. Both, as for the app.
      domain: tenant.sip_domain || registrar.host || '',
      ws_uri: ws,
      ice_servers: iceServers({ who: device.id }),
      extension: ext?.number ?? '',
      display_name: ext?.display_name || user.name || '',
    },
    emergency,
    // The browser the phone was last connected in; see claimForBrowser().
    browser: device.webrtc_browser ?? '',
    notice: {
      accepted: noticeAccepted(device),
      version: NOTICE_VERSION,
      text: NOTICE_TEXT,
    },
    warnings: [
      !ws
        ? 'No SIP server address is set on this platform (SIP_REGISTRAR_HOST), so the browser phone has nowhere to connect. The platform operator sets it in server/.env.'
        : null,
      registrar.problem || null,
      ...switchSocketProblems(),
      known === false
        ? 'The phone system has not picked up your browser phone yet. Give it a minute and press Connect again.'
        : null,
      emergency.dispatchable
        ? null
        : 'Your browser phone has no registered 911 address. A 911 call from it will still connect, but the dispatcher will not be told where you are. Set its address below.',
    ].filter(Boolean),
  };
}

/**
 * What is missing on the switch for a browser phone to connect, as sentences;
 * empty when it is ready or when the switch's files cannot be read from here.
 */
export function switchSocketProblems() {
  const { ready, missing } = switchWebSocketReady();
  if (ready !== false) return [];
  return [
    `The phone system is not ready for browser phones yet: ${missing.join(', and ')}. ` +
      'The platform operator sets this up on the server; the steps are under "The browser phone" in docs/deploy-centos10.md.',
  ];
}
