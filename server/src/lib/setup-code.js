import { createHash, randomBytes } from 'node:crypto';
import { db } from '../db/index.js';
import { HttpError } from './http.js';
import { whyOff, whyOffSentence } from './leaver.js';
import { decrypt } from './secrets.js';
import { qrPath } from './qr.js';
import { isWebSocket, registrarHost, sdesTransport, sipPort, transportProtocol } from './sip.js';
import { selfProvisions } from '../services/provisioning.js';
import { mayCarryPassword } from '../services/provisioning-access.js';

/**
 * Setting up a softphone by scanning a picture.
 *
 * What the picture holds is an address and not the password: a picture is
 * photographed, left on a screen and sent to a colleague, and a password in it
 * would be good for as long as the device is. The address works once, within
 * ten minutes, and only for the one program it is meant for. Whoever comes
 * second is told nothing, and the page says that somebody has been there, when
 * and from where, so a code used by the wrong person is seen.
 *
 * One program: Linphone. Its settings file is documented, its scanner takes
 * any web address, and what is written here was checked against the program
 * itself. Other softphones either have no scanner for a file of ours or want
 * an agreement with their maker, so for those the page shows what to type.
 *
 * Only the fingerprint of a code is kept. The code itself is in the picture
 * and nowhere else.
 */

export const MINUTES = 10;
const fingerprint = (code) => createHash('sha256').update(String(code)).digest('hex');

/** What the switch calls itself when it asks for a password. Asterisk's own default; nothing here changes it. */
const REALM = 'asterisk';

/** What a person scans it with, for the page and the refusals. */
export const PROGRAM = 'Linphone';

/** Why this device cannot be set up from a code, as a sentence that says what to do, or ''. */
export function whyNoCode(device) {
  if (device.kind !== 'softphone') return 'Only a softphone is set up by scanning a code.';
  const auto = selfProvisions(device);
  if (auto.yes) return `There is nothing to scan. ${auto.how}`;
  if (device.status !== 'active') return 'This device is switched off. Switch it on first, under Edit.';
  // Their login or their line. The softphone's own row stays as it was then.
  const off = whyOff(device);
  if (off) return whyOffSentence(off);
  if (isWebSocket(device.transport)) {
    return `${PROGRAM} cannot use the WebSocket transport this device is set to. Choose TLS under Edit first.`;
  }
  const registrar = registrarHost();
  if (!registrar.host) {
    return `No registrar address is configured${registrar.problem ? ` (${registrar.problem})` : ''}. The platform operator sets SIP_REGISTRAR_HOST in server/.env.`;
  }
  const base = String(process.env.PUBLIC_BASE_URL || '').trim();
  if (!base) return 'The portal does not know its own web address, so it cannot make a code. The platform operator sets PUBLIC_BASE_URL in server/.env.';
  if (!mayCarryPassword(/^https:\/\//i.test(base) ? 'https' : 'http')) {
    return 'The portal’s web address (PUBLIC_BASE_URL) is not https, and a phone password is not sent without encryption.';
  }
  return '';
}

/**
 * A new code for this device. One at a time: an earlier one stops working, so
 * that a picture somebody forgot on a screen is dead once another is made.
 */
export function makeSetupCode(device, madeBy) {
  const why = whyNoCode(device);
  if (why) throw new HttpError(409, why);
  // Read now, so that a password this key cannot open is said here and not to a phone.
  decrypt(device.sip_password);
  const code = randomBytes(24).toString('base64url');
  db.transaction(() => {
    db.prepare(`DELETE FROM setup_codes WHERE device_id = ? OR created_at < datetime('now', '-7 days')`).run(device.id);
    db.prepare(
      `INSERT INTO setup_codes (tenant_id, device_id, user_id, code_hash, made_by, expires_at)
       VALUES (?, ?, ?, ?, ?, datetime('now', '+${MINUTES} minutes'))`,
    ).run(device.tenant_id, device.id, device.user_id ?? null, fingerprint(code), String(madeBy ?? '').slice(0, 200));
  })();
  const url = `${String(process.env.PUBLIC_BASE_URL).trim().replace(/\/+$/, '')}/prov/app/${code}`;
  return { ...setupCodeState(device), url, picture: qrPath(url) };
}

/** What became of the last code made for this device. Never the code. */
export function setupCodeState(device) {
  const row = db
    .prepare(
      `SELECT expires_at, used_at, used_ip, used_agent, expires_at > datetime('now') AS fresh,
              max(0, unixepoch(expires_at) - unixepoch('now')) AS seconds_left
         FROM setup_codes WHERE device_id = ? AND tenant_id = ? ORDER BY id DESC LIMIT 1`,
    )
    .get(device.id, device.tenant_id);
  return {
    state: !row ? 'none' : row.used_at ? 'used' : row.fresh ? 'waiting' : 'expired',
    expires_at: row?.expires_at ?? null,
    // Counted here, because the clock on the computer looking may be wrong.
    seconds_left: row && !row.used_at ? row.seconds_left : 0,
    used_at: row?.used_at ?? null,
    used_ip: row?.used_ip ?? '',
    used_agent: row?.used_agent ?? '',
    program: PROGRAM,
    minutes: MINUTES,
    problem: whyNoCode(device),
  };
}

/** Ends whatever code is out for this device: its password was changed, or somebody pressed the button. */
export function dropSetupCodes(deviceId) {
  return db.prepare('DELETE FROM setup_codes WHERE device_id = ? AND used_at IS NULL').run(Number(deviceId)).changes;
}

/**
 * Uses up a code and answers with the settings file, or null.
 *
 * Everything that was true when the code was made has to be true still: the
 * device is there, switched on and with the same person, their login and line
 * are in service, and so is the account. The one statement that marks it used is what makes it one use: two
 * phones asking in the same moment cannot both change the same row.
 */
export function redeemSetupCode(code, { ip = '', agent = '' } = {}) {
  if (!/^[A-Za-z0-9_-]{32}$/.test(String(code ?? ''))) return null;
  const row = db
    .prepare(
      `SELECT c.id, c.user_id AS made_for, d.id AS device_id
         FROM setup_codes c
         JOIN devices d ON d.id = c.device_id AND d.tenant_id = c.tenant_id
         JOIN tenants t ON t.id = c.tenant_id AND t.status != 'cancelled'
        WHERE c.code_hash = ? AND c.used_at IS NULL AND c.expires_at > datetime('now')`,
    )
    .get(fingerprint(code));
  if (!row) return null;
  const device = db.prepare('SELECT * FROM devices WHERE id = ?').get(row.device_id);
  if ((device.user_id ?? null) !== (row.made_for ?? null) || whyNoCode(device)) return null;
  // Written before it is used up: a file that cannot be made costs nobody their code.
  const body = linphoneFile(device);
  const took = db
    .prepare(
      `UPDATE setup_codes SET used_at = datetime('now'), used_ip = ?, used_agent = ?
        WHERE id = ? AND used_at IS NULL AND expires_at > datetime('now')`,
    )
    .run(String(ip).slice(0, 60), String(agent).slice(0, 200), row.id).changes;
  return took ? { device, body } : null;
}

const xml = (v) =>
  String(v ?? '')
    // Nothing a settings file has a use for, and some of it an XML reader refuses the whole file over.
    .replace(/[\u0000-\u001f\u007f\ufffe\uffff]/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/**
 * Linphone's settings file: https://www.linphone.org/remote-provisioning, and
 * the sections and names its library reads an account from.
 *
 * `overwrite` on every line, because Linphone otherwise keeps what it has, and
 * scanning again after a password change is one of the reasons to scan. For the
 * same reason `ha1`, which it writes itself once a password has worked, is
 * emptied, and the realm is named: of two passwords it holds for one name it
 * prefers one with the right realm, which would be the old one.
 *
 * Its first account is the one written. The file has no way to say "add one",
 * so an account already first in that app is replaced, and the page says so.
 */
export function linphoneFile(device) {
  const ext = device.extension_id
    ? db.prepare('SELECT number, display_name FROM extensions WHERE id = ? AND tenant_id = ?').get(device.extension_id, device.tenant_id)
    : null;
  const { host } = registrarHost();
  const route = `<sip:${host}:${sipPort(device.transport)};transport=${transportProtocol(device.transport)}>`;
  const name = String(ext?.display_name || device.label || '').replace(/["\\]/g, '').trim();
  const sections = {
    misc: {
      // Asks once. Without it Linphone fetches the file again at every start,
      // and this address answers once.
      transient_provisioning: 1,
    },
    sip: {
      // The switch insists on encrypted sound where the signalling is
      // encrypted, and has no key to offer where it is not.
      media_encryption: sdesTransport(device.transport) ? 'srtp' : 'none',
      default_proxy: 0,
    },
    proxy_0: {
      reg_proxy: route,
      // Calls go where the registration went, whatever the name looks up to.
      reg_route: route,
      reg_identity: `${name ? `"${name}" ` : ''}<sip:${device.sip_username}@${host}>`,
      reg_expires: 600,
      reg_sendregister: 1,
      publish: 0,
      avpf: 0,
    },
    auth_info_0: {
      username: device.sip_username,
      userid: device.sip_username,
      passwd: decrypt(device.sip_password),
      ha1: '',
      realm: REALM,
      domain: host,
    },
  };
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<config xmlns="http://www.linphone.org/xsds/lpconfig.xsd">'];
  for (const [section, entries] of Object.entries(sections)) {
    lines.push(`  <section name="${section}">`);
    for (const [key, value] of Object.entries(entries)) lines.push(`    <entry name="${key}" overwrite="true">${xml(value)}</entry>`);
    lines.push('  </section>');
  }
  lines.push('</config>', '');
  return lines.join('\n');
}
