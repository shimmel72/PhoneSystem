import { db } from '../db/index.js';
import { decrypt } from '../lib/secrets.js';

/**
 * A stored secret, or empty when this key cannot read it.
 *
 * Only for values where a blank is survivable. The web password is one: a
 * handset whose file omits it keeps the password it has, which is
 * recoverable. A blank *SIP* password is not survivable and is deliberately
 * left to throw.
 */
const readable = (stored) => {
  if (!stored) return '';
  try {
    return decrypt(stored);
  } catch {
    return '';
  }
};
import { codecsCisco, codecsFanvil, codecsGrandstream, codecsPolycom, codecsSnom, codecsYealink } from '../lib/codecs.js';
import { knownZone, timeCisco, timeFanvil, timeFanvilLegacy, timeGrandstream, timePolycom, timeSnom, timeYealink } from '../lib/phone-time.js';
import { registrarHost, sipPort, sdesTransport, srtpRequired, transportProtocol } from '../lib/sip.js';
import { orbitForPhones, orbitSlots, parkKeysYealink, parkKeysPolycom } from '../lib/parking.js';
import {
  fullKeyPlan, keysYealink, keysPolycom, keysFanvil, keysGrandstream, modelOfGrandstream, savedPositions,
} from '../lib/phone-keys.js';
import { FEATURE_CODES } from '../lib/feature-codes.js';
import { isTestPhone } from '../lib/ring-set.js';
import { autoProvisionFanvil, autoProvisionFanvilLegacy, autoProvisionPolycom, autoProvisionYealink } from '../lib/auto-provision.js';
import { withPhonebook } from './phonebook.js';
import { moveOf, oneConnection, stageFor, withStandby } from '../lib/transport-stage.js';

/**
 * Auto-provisioning: turning a handset's settings into the file it asks for.
 *
 * A phone that supports provisioning boots, asks a server for a file named
 * after its own MAC address, and configures itself from what comes back. Every
 * vendor implements the same idea differently, and the differences are only
 * two: what the file is called, and what the syntax inside it is. So a phone
 * model here is a template plus a file name, and rendering one for a device is
 * substitution -- nothing is generated per vendor in code, because a vendor
 * this codebase has never heard of would then be unprovisionable until
 * somebody shipped a release.
 *
 * Three rules, each of which exists because breaking it fails silently.
 *
 * *A placeholder that is not a variable is refused when the template is
 * saved*, not when a file is generated. `{{sip_pasword}}` renders as those
 * literal characters, the phone stores them as its password, and what you get
 * is a handset that will not register with a config file that looks right.
 * The moment to catch a typo is while somebody is looking at the template.
 *
 * *Values are escaped for the format they land in.* An `&` in a display name
 * makes an XML config file unparseable, and a phone that cannot parse its
 * config file does not report a parse error -- it ignores the file and boots
 * with the settings it already had, which looks exactly like provisioning
 * that has not been tried yet.
 *
 * *Newlines are stripped from every substituted value.* A display name
 * containing a line break would otherwise inject a line into a key=value
 * config file -- `admin.password`, say -- from a field any account
 * administrator can edit.
 */

/**
 * A `datetime('now', …)` value as a moment in time.
 *
 * SQLite writes UTC in a shape that is not ISO -- a space instead of a T, and
 * no timezone marker -- and `Date.parse` reads a string like that as *local*
 * time. On a switch running anywhere but UTC that shifts every provisioning
 * window by the offset: hours early in one direction, and in the other a
 * window that has expired still reading as open, which is the direction that
 * matters. One definition, used by both the portal and the endpoint the
 * phones talk to, because two that disagree is exactly the bug.
 */
export const asMoment = (value) =>
  value ? Date.parse(`${String(value).replace(' ', 'T')}Z`) : null;

/**
 * The ways a handset could be served right now, as one answer.
 *
 * Lives here for the same reason asMoment does, and it is the same lesson
 * learned the harder way. The endpoint decided what to serve from the device
 * row *and* the account row; the screen described the same handset from the
 * device row alone. So an account credential -- minted by registering any one
 * phone with a vendor cloud, and one per account -- silently put every other
 * handset behind a password nothing here could give it, while the screen went
 * on saying the phone was open and needed no credentials. The two answers
 * cannot diverge if there is only one of them.
 *
 * Three ways in, not two, and they are not exclusive:
 *
 *   own      the handset has been issued its own password. If it has one it
 *            is *held* to it -- a window does not let a phone in that its own
 *            credential is refusing.
 *   account  the account's password, which is what the vendor's cloud sends.
 *            It is a key, never a gate: a phone that was never given it is
 *            still served by its window.
 *   window   the account has a URL at all, or somebody opened a window on a
 *            handset before that stopped being the way in.
 *
 * The third one used to be a genuine gate and is now barely one. An account
 * with a provisioning URL is always-available: there is no switch for it any
 * more, because a phone the vendor's cloud redirects here boots at a moment
 * nobody chose -- unboxed at a customer site, or factory reset by somebody who
 * is not us -- and a window it happens to arrive outside of is a handset that
 * comes up blank with nothing on any screen saying why.
 *
 * `provisioning_until` is still honoured so that a window opened before the
 * change, or on an account that has no URL yet, does not become a lie.
 */
export function provisioningWays(device, tenant) {
  const until = asMoment(device.provisioning_until);
  return {
    own: Boolean(device.provisioning_user),
    account: Boolean(tenant.provisioning_user),
    window:
      tenant.provisioning_always === 1
      || Boolean(tenant.provisioning_token)
      || (until !== null && until > Date.now()),
  };
}

/**
 * The credential this handset can already present, or nothing.
 *
 * Reads; never creates. `provisioning_user` on a device row is what the
 * endpoint uses to decide that the phone must authenticate rather than be
 * served inside an open window, so minting one here would quietly take the
 * installer flow away from every device on the platform -- the Open button
 * disappears and a phone on a desk with no credential yet cannot be served at
 * all. Credentials are created where one is genuinely handed over: registering
 * with a vendor, or reading them off the provisioning screen.
 *
 * The device's own is preferred: it is scoped to one handset and names it in
 * the audit trail. The account's is the fallback because it is what a vendor
 * cloud is given -- a vendor server entry is one per URL, with nowhere to put
 * a per-phone password -- and the endpoint accepts either.
 */
export function provisioningCredential(device) {
  if (device.provisioning_user && device.provisioning_password) {
    return { user: device.provisioning_user, password: decrypt(device.provisioning_password) };
  }
  const tenant = db
    .prepare('SELECT provisioning_user, provisioning_password FROM tenants WHERE id = ?')
    .get(device.tenant_id);
  if (tenant?.provisioning_user && tenant.provisioning_password) {
    return { user: tenant.provisioning_user, password: decrypt(tenant.provisioning_password) };
  }
  // An account still on windows alone. Nothing to write, and the blocks below
  // render to nothing rather than to a blank.
  return { user: '', password: '' };
}

/**
 * The address a phone fetches its own file from, or nothing.
 *
 * Empty rather than partial, deliberately, and the caller refuses to render a
 * template that wanted it -- see the problems list in renderForDevice. A
 * handset that stores half an address is worse than one that stores none: it
 * asks the wrong place on every boot, it has already used up its one
 * redirection from the vendor's cloud, and there is no way to reach it again
 * except by hand, at whatever site it was posted to.
 */
export function provisioningUrl(token) {
  const base = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
  if (!base || !token) return '';
  return `${base}/prov/${token}/`;
}

/** Everything a template may refer to, and what it means. */
export const VARIABLES = [
  ['mac', 'MAC address, lower case, no separators — 001565abcdef'],
  ['mac_upper', 'MAC address, upper case, no separators — 001565ABCDEF'],
  ['mac_colons', 'MAC address with colons — 00:15:65:ab:cd:ef'],
  ['sip_username', 'SIP username, for both the user ID and the auth ID'],
  ['sip_password', 'SIP password for this device alone'],
  ['extension', 'The number people dial to reach this phone'],
  ['display_name', 'What shows on the called party’s screen'],
  ['label', 'The device’s name in the portal — "Dana’s desk phone"'],
  ['server', 'The host the phone registers to'],
  ['port', 'The SIP port for this device’s transport'],
  ['transport', 'udp, tcp, tls or wss'],
  ['transport_yealink', 'Yealink’s numbering for the transport: 0 UDP, 1 TCP, 2 TLS'],
  ['transport_fanvil', 'Fanvil’s numbering for the transport in the older <VOIP_CONFIG_FILE> dialect: 0 UDP, 1 TCP, 2 TLS'],
  [
    'transport_fanvil_sysconf',
    'The same in the <sysConf> dialect the X303, the U series and later speak, which numbers TLS 3: 0 UDP, 1 TCP, 3 TLS',
  ],
  ['pickup_prefix', 'What a phone dials in front of a colleague’s number to answer their ringing call'],
  [
    'srtp_yealink',
    'Yealink’s numbering for media encryption, matched to this device’s transport: ' +
      '0 off, 1 optional, 2 compulsory',
  ],
  [
    'srtp_fanvil',
    'Fanvil’s numbering for media encryption (SRTP), matched to this device’s transport: ' +
      '0 off, 1 optional, 2 compulsory',
  ],
  ['transport_snom', 'Snom’s transport, written after the registrar: udp, tcp or tls'],
  ['srtp_snom', 'Whether a Snom offers encrypted audio (SRTP), matched to this device’s transport: on or off'],
  ['savp_snom', 'Whether a Snom insists on it: off, optional or mandatory'],
  ['transport_polycom', 'Polycom’s name for the transport: UDPOnly, TCPOnly or TLS'],
  ['srtp_offer_polycom', 'Whether a Polycom offers encrypted audio (SRTP), matched to this device’s transport: 1 or 0'],
  ['srtp_require_polycom', 'Whether a Polycom insists on it: 1 where the switch requires SRTP, otherwise 0'],
  ['transport_grandstream', 'Grandstream’s numbering for the transport (P130): 0 UDP, 1 TCP, 2 TLS'],
  [
    'srtp_grandstream',
    'Grandstream’s SRTP mode (P183), matched to this device’s transport: 0 off, 1 enabled but not ' +
      'forced, 2 enabled and forced',
  ],
  ['transport_cisco', 'Cisco multiplatform firmware’s transport: UDP, TCP or TLS'],
  ['srtp_cisco', 'Cisco multiplatform firmware’s secure-call option, matched to this device’s transport: Optional or Required'],
  ['domain', 'The account’s SIP domain'],
  ['codecs', 'Allowed codecs, comma separated — exactly what the switch will answer with'],
  [
    'codecs_yealink',
    "This device's codecs as a Yealink codec table, in the chosen order, with the rest of the " +
      'table turned off',
  ],
  [
    'codecs_polycom',
    "This device's codecs as Polycom voice.codecPref attributes — the chosen ones ranked, the " +
      'rest zeroed',
  ],
  [
    'codecs_grandstream',
    "This device's codecs as Grandstream preferred-vocoder P-values, P57 onward",
  ],
  [
    'codecs_fanvil',
    "This device's codecs as a Fanvil VoiceCodecMap, in the chosen order — the list is the "
      + 'preference, so nothing else is ranked or turned off',
  ],
  ['tenant_name', 'The customer account this phone belongs to'],
  [
    'timezone',
    'The account’s timezone as a name — America/New_York. No phone reads this form; it is for a '
      + 'comment or a custom template. The time_ variables below are what set a phone’s clock',
  ],
  [
    'time_yealink',
    'The account’s timezone as Yealink settings: the offset from UTC and the daylight-saving '
      + 'rule (local_time.time_zone, summer_time, start_time, end_time)',
  ],
  [
    'time_fanvil',
    'The account’s timezone as a Fanvil <phone><date> block: time server, offset and the '
      + 'daylight-saving rule',
  ],
  [
    'time_fanvil_legacy',
    'The same for the older Fanvil dialect, as a <GLOBAL_CONFIG_MODULE>',
  ],
  [
    'time_polycom',
    'The account’s timezone as Polycom tcpIpApp.sntp attributes: the offset in seconds and the '
      + 'daylight-saving rule',
  ],
  [
    'time_grandstream',
    'The account’s timezone as Grandstream P64 and P246: a self-defined zone with its '
      + 'daylight-saving rule',
  ],
  ['time_snom', 'The account’s timezone as Snom utc_offset and dst settings'],
  ['time_cisco', 'The account’s timezone as Cisco Time_Zone and daylight-saving rule'],
  ['codecs_snom', 'This device’s codecs as a Snom codec_priority_list, in the chosen order'],
  ['codecs_cisco', 'This device’s codecs for Cisco line 1: the first three as preferences, each switched on or off'],
  ['voicemail_number', 'What this phone dials to reach voicemail'],
  ['ntp_server', 'Time server, from NTP_SERVER (default pool.ntp.org)'],
  [
    'provisioning_url',
    'Where this phone fetches its own config file — the account’s provisioning URL. Put it in the '
      + 'template so the handset keeps checking after the vendor cloud has redirected it once',
  ],
  ['provisioning_user', 'The HTTP username this phone presents when it fetches its file'],
  ['provisioning_password', 'The HTTP password that goes with it — this device’s alone'],
  [
    'autoprovision_yealink',
    'The whole block that tells a Yealink where to fetch from next time and how to authenticate, '
      + 'as static.auto_provision parameters. Empty when the account has no provisioning '
      + 'credential, so nothing blank is ever written into a phone',
  ],
  [
    'autoprovision_polycom',
    'The same for a Polycom, as device.prov attributes with the .set="1" companions each one needs',
  ],
  [
    'autoprovision_fanvil',
    'The same for a Fanvil in the <sysConf> dialect, as its <ap> section: server, credential, and '
      + 'fetch at every restart',
  ],
  [
    'autoprovision_fanvil_legacy',
    'The same for a Fanvil in the older <VOIP_CONFIG_FILE> dialect, as its AUTOUPDATE_CONFIG_MODULE',
  ],
  ['admin_password', 'This handset’s own web-interface password — generated, one per device, and readable under its SIP details'],
  ['park_ext', 'What this account transfers a call to in order to park it — blank if it has no orbit'],
  ['park_slots', 'The orbit’s slot numbers, comma separated — 71,72,73'],
  ['park_slot_count', 'How many slots the orbit has'],
  [
    'park_keys_yealink',
    'A Yealink BLF line key per park slot, starting at PARK_KEY_START (default 2)',
  ],
  [
    'park_keys_polycom',
    'A Polycom attendant.resourceList entry per park slot, as park orbits (type automata)',
  ],
  [
    'keys_yealink',
    'Every key on this phone in Yealink’s syntax — the ones set under Devices → Keys, ' +
      'plus the park orbit in whatever positions are left',
  ],
  [
    'keys_polycom',
    'The same, as a Polycom attendant.resourceList. Speed dials are left out: a VVX watches ' +
      'everything in that list, and a key watching something that publishes nothing sits dark',
  ],
  [
    'keys_poly_edge',
    'The same for a Poly Edge E, where a parking slot is a lamp that collects and never a ' +
      'transfer to it',
  ],
  [
    'keys_fanvil',
    'The same, as Fanvil <sysConf> DSS keys: key 1 the line, a watched key a BLF, anything else a ' +
      'speed dial, written for the side keys, the screen keys and the X3U’s spelling alike',
  ],
  [
    'keys_grandstream',
    'The same, as Grandstream P-values for the exact model the phone is: only keys saved under ' +
      'Devices, and nothing at all while the model is not known, since the numbers differ by model',
  ],
];

const NAMES = new Set(VARIABLES.map(([name]) => name));

/**
 * Variables whose value is configuration, not text.
 *
 * Every other substitution is a single value going into a field -- a display
 * name, a password -- and is escaped for the format it lands in and stripped
 * of newlines, because a name containing a line break could otherwise add a
 * setting of its own to the file. See escapeValue.
 *
 * These are the exception, and they have to be: their value *is* several
 * lines of settings, generated by lib/parking.js and lib/phone-keys.js.
 * Escaping a Polycom attendant block turns its quotes into &quot; and the
 * phone reads no attributes at all; flattening a Yealink block onto one line
 * makes every key after the first vanish. Both failures look like a phone
 * that ignored the file.
 *
 * The exemption used to rest on nothing typed ever reaching them: a park
 * block is slot numbers and fixed words. That stopped being true when a key
 * gained a label somebody writes, so the escaping moved rather than lapsed --
 * the renderers in lib/phone-keys.js escape each label for the format it is
 * going into and reduce each value to the characters a phone can dial. The
 * rule is unchanged; the place it is enforced is one layer down, where the
 * generator knows which parts are structure and which are text.
 */
const RAW_VALUES = new Set([
  'park_keys_yealink',
  'park_keys_polycom',
  'keys_yealink',
  'keys_polycom',
  'keys_poly_edge',
  'keys_fanvil',
  'keys_grandstream',
  // Same exemption and the same reason it is safe: every character of these
  // comes from lib/codecs.js -- a fixed catalogue of names, numbers and vendor
  // parameters -- and none of it from anything an account can type. What an
  // account chooses is *which* of them, never what they say.
  'codecs_yealink',
  'codecs_polycom',
  'codecs_grandstream',
  'codecs_fanvil',
  'codecs_snom',
  'codecs_cisco',
  // Several lines of settings, generated from the account's own credential and
  // this deployment's own URL -- nothing an account can type reaches them. See
  // lib/auto-provision.js for why they must be able to render to nothing.
  'autoprovision_yealink',
  'autoprovision_polycom',
  'autoprovision_fanvil',
  'autoprovision_fanvil_legacy',
  // A phone's clock settings, every character of which is a number worked
  // out from the account's zone or the deployment's own time server. See
  // lib/phone-time.js.
  'time_yealink',
  'time_fanvil',
  'time_fanvil_legacy',
  'time_polycom',
  'time_grandstream',
  'time_snom',
  'time_cisco',
]);

/** `{{name}}`, with optional spaces inside the braces. */
const PLACEHOLDER = /\{\{\s*([a-z0-9_]+)\s*\}\}/gi;

/**
 * Placeholders in a template that name nothing.
 *
 * Returned rather than thrown so the caller decides -- saving a template is a
 * 422 naming the typo, while the editor shows them as you type.
 */
export function unknownPlaceholders(template) {
  const found = new Set();
  for (const [, name] of String(template ?? '').matchAll(PLACEHOLDER)) {
    if (!NAMES.has(name.toLowerCase())) found.add(name);
  }
  return [...found];
}

/**
 * One substituted value, made safe for where it is going.
 *
 * Newlines go first and unconditionally: they are the only character that can
 * turn a value into an extra setting, and no format escapes them into
 * harmlessness.
 */
function escapeValue(value, format, { raw = false } = {}) {
  // Generated configuration, kept as it was generated. See RAW_VALUES.
  if (raw) return String(value ?? '');
  const flat = String(value ?? '').replace(/[\r\n]+/g, ' ');
  if (format !== 'xml') return flat;
  return flat
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Substitutes into a template. Unknown placeholders are left alone and named. */
export function render(template, vars, { format = 'text' } = {}) {
  const unknown = new Set();
  const text = String(template ?? '').replace(PLACEHOLDER, (whole, name) => {
    const key = name.toLowerCase();
    if (!NAMES.has(key)) {
      unknown.add(name);
      return whole;
    }
    return escapeValue(vars[key], format, { raw: RAW_VALUES.has(key) });
  });
  return { text, unknown: [...unknown] };
}

/**
 * The file name the phone will ask for.
 *
 * Single braces rather than double, because it is a name and not a template --
 * and because `{mac}` is how every vendor's own documentation writes it.
 */
export function fileName(pattern, vars) {
  return String(pattern || '{mac}.cfg').replace(/\{([a-z0-9_]+)\}/gi, (whole, name) => {
    const key = name.toLowerCase();
    // No escaping: a file name is not a document, and every variable that
    // sensibly appears in one (mac, extension, sip_username) is already safe.
    return NAMES.has(key) ? String(vars[key] ?? '').replace(/[^A-Za-z0-9._-]/g, '') : whole;
  });
}

/**
 * What a device's config file says, before a template is applied to it.
 *
 * Reads the device, its extension, its account and the switch's own address --
 * the same registrar the credentials panel prints, through the same
 * normalisation, so a handset provisioned by file and one set up by hand are
 * given the identical address. They disagreed once and the difference was a
 * fleet that would not register while the on-screen instructions were right.
 */
export function deviceVariables(deviceId, { agent = '', stage: wanted } = {}) {
  const device = db
    .prepare(
      `SELECT d.*, e.number AS extension_number, e.display_name AS extension_name,
              t.name AS tenant_name, t.sip_domain, t.timezone AS tenant_timezone,
              e.timezone AS extension_timezone,
              t.provisioning_token, t.phonebook,
              u.name AS user_name, m.model AS template_model
         FROM devices d
         LEFT JOIN phone_models m ON m.id = d.phone_model_id
         -- Who a hot desk is signed in to shows on its screen; see services/hotdesk.js.
         LEFT JOIN extensions e ON e.id = COALESCE(d.hotdesk_extension_id, d.extension_id)
         LEFT JOIN users u      ON u.id = d.user_id
         JOIN tenants t         ON t.id = d.tenant_id
        WHERE d.id = ?`,
    )
    .get(Number(deviceId));
  if (!device) return null;
  // The name the phone asking right now gives itself, over the one it gave last
  // time: a handset swapped for another model is the new one from its first fetch.
  if (agent) device.provisioned_agent = agent;
  // A phone being moved to TLS, once it is to be told: lib/transport-stage.js.
  const stage = wanted ?? stageFor(device);
  if (stage === 'both') Object.assign(device, { was_transport: wanted ? device.transport : moveOf(device.id).from_transport, transport: 'transport-tls', srtp_offered: true });
  else if (stage === 'one') device.transport = oneConnection(device);

  const registrar = registrarHost();
  // Whose clock the phone shows: the person's own zone if they have set
  // one -- somebody working from another state than the office -- and the
  // account's otherwise.
  const zone = [device.extension_timezone, device.tenant_timezone].find((z) => z && knownZone(z)) || 'America/New_York';

  // The account's park orbit, if it has one. Everything below renders to an
  // empty string when it has none, which is the right outcome: a template
  // asking for park keys on an account with no orbit produces a file with no
  // park keys, rather than a phone full of buttons that watch nothing.
  const orbit = orbitForPhones(device.tenant_id);
  const server = registrar.host || device.sip_domain || '';
  // Whatever credential this handset can already present, and never a new one.
  //
  // Minting here looked right and was badly wrong: `provisioning_user` on the
  // row is what the endpoint reads to decide that a phone must authenticate,
  // so creating one during a *render* silently switched every device on the
  // platform out of the installer-window flow. The Open button vanishes, and a
  // phone standing on a desk with no credential yet can no longer be served at
  // all. Reading is the only safe thing to do here.
  //
  // The device's own is preferred over the account's because it is scoped to
  // one handset and names it in the audit trail; the account's is what the
  // vendor cloud hands out, and the endpoint takes either.
  const creds = provisioningCredential(device);
  // Keys that point at something no longer on the account are dropped here
  // rather than written: the phone would subscribe to nothing and the key
  // would sit dark, which is indistinguishable from a switch that publishes
  // no state at all. The portal shows them, struck through, on the device.
  const plan = fullKeyPlan(device.id);

  return {
    device,
    registrar,
    stage,
    vars: templateVariables({ device, zone, server, orbit, creds, plan, adminPassword: readable(device.web_password) }),
  };
}

/**
 * Every variable a template may name, worked out from facts already gathered.
 *
 * Reads no database, so a phone that exists nowhere can be given a file too:
 * services/virtual-phone.js builds a sample one to try a template on. It is
 * the only copy of these rules, so what a rehearsal renders is what a handset
 * would be sent.
 *
 * `device` is a row as deviceVariables reads it, with its SIP password as
 * stored (encrypted) or as plain text -- decrypt() takes either.
 */
export function templateVariables({
  device, zone, server, orbit = null, creds = {}, plan = [], adminPassword = '',
  url = provisioningUrl(device.provisioning_token),
}) {
  const mac = (device.mac_address || '').toLowerCase();
  const transport = transportProtocol(device.transport);
  // A phone in the middle of being moved to TLS offers encryption and does not
  // insist, so that its calls work whichever connection it finds.
  const insist = srtpRequired() && !device.srtp_offered;

  return {
    mac,
    mac_upper: mac.toUpperCase(),
    mac_colons: (mac.match(/.{1,2}/g) ?? []).join(':'),
    sip_username: device.sip_username,
    sip_password: decrypt(device.sip_password),
    extension: device.extension_number ?? '',
    display_name: device.extension_name || device.user_name || device.label,
    label: device.label,
    server,
    port: String(sipPort(device.transport)),
    transport,
    // Yealink asks for a number here and a name is silently taken as 0,
    // which is UDP -- so a TLS deployment quietly provisions itself
    // unencrypted.
    transport_yealink: transport === 'tls' ? '2' : transport === 'tcp' ? '1' : '0',
    // Fanvil numbers it identically, and it is a separate variable rather
    // than the same one because that is a coincidence, not a shared rule. A
    // Fanvil template reading transport_yealink would keep working right up
    // until one of the two vendors renumbered, and then provision a TLS
    // fleet over UDP without a word.
    transport_fanvil: transport === 'tls' ? '2' : transport === 'tcp' ? '1' : '0',
    // The newer dialect renumbered TLS to 3 (2 is something else there), so
    // a sysConf template reading transport_fanvil would provision a TLS
    // fleet over whatever 2 means on that firmware.
    transport_fanvil_sysconf: transport === 'tls' ? '3' : transport === 'tcp' ? '1' : '0',
    // A Fanvil dials this in front of a flashing BLF's number to pick the
    // call up, so it is written once on the line rather than per key.
    pickup_prefix: FEATURE_CODES.pickup_direct,
    // The same decision the endpoint makes, so the two sides of one call
    // agree. renderPjsipConf() sets media_encryption=sdes only on a TLS
    // endpoint -- SDES carries the media key inside the SDP, so on an
    // unencrypted transport the key travels in clear beside the audio it
    // protects, which is theatre -- and makes it compulsory only when
    // SRTP_REQUIRED says so.
    //
    // A template with a fixed number here is wrong on one side of that:
    // hardcode 0 and a TLS deployment provisions its handsets to answer an
    // encrypted offer with plain RTP, which under optimistic encryption
    // succeeds and downgrades the call in silence. Hardcode 2 and every UDP
    // phone on the platform stops being able to make a call at all.
    srtp_yealink: sdesTransport(device.transport) ? (insist ? '2' : '1') : '0',
    // Fanvil numbers it the same way. Left out of the Fanvil template until
    // an X303W on TLS was refused every call with 488 Not Acceptable Here:
    // SRTP is required by default, and a phone that was never told to
    // encrypt offers plain audio the switch will not take.
    srtp_fanvil: sdesTransport(device.transport) ? (srtpRequired() ? '2' : '1') : '0',
    // Snom puts the transport on the registrar address (";transport=tls")
    // and takes SRTP as two settings: whether to offer it, and whether the
    // audio may fall back to plain. Same decision as the endpoint's.
    transport_snom: transport === 'tls' ? 'tls' : transport === 'tcp' ? 'tcp' : 'udp',
    srtp_snom: sdesTransport(device.transport) ? 'on' : 'off',
    savp_snom: sdesTransport(device.transport) ? (srtpRequired() ? 'mandatory' : 'optional') : 'off',
    // Cisco's multiplatform (MPP / 3PCC) firmware names them in words. Its
    // secure-call option has no "off"; Optional is what a line the switch
    // does not require encryption on gets.
    transport_cisco: transport === 'tls' ? 'TLS' : transport === 'tcp' ? 'TCP' : 'UDP',
    srtp_cisco: sdesTransport(device.transport) && srtpRequired() ? 'Required' : 'Optional',
    // Polycom names them, and takes "tls" for nothing at all. Named rather than
    // left to the phone: its default looks the transport up in DNS, and given a
    // port it does not look -- it uses UDP, so a phone meant for TLS sent UDP
    // to the TLS port and never registered.
    transport_polycom: transport === 'tls' ? 'TLS' : transport === 'tcp' ? 'TCPOnly' : 'UDPOnly',
    // Polycom splits SRTP into offering it and insisting on it; answering an
    // encrypted offer is on by default and is left alone.
    srtp_offer_polycom: sdesTransport(device.transport) ? '1' : '0',
    srtp_require_polycom: sdesTransport(device.transport) && srtpRequired() ? '1' : '0',
    // Grandstream's own numbers, from the configuration templates it publishes
    // for the GRP and GXP families, where these two are the same on all of them.
    transport_grandstream: transport === 'tls' ? '2' : transport === 'tcp' ? '1' : '0',
    srtp_grandstream: sdesTransport(device.transport) ? (srtpRequired() ? '2' : '1') : '0',
    domain: device.sip_domain,
    codecs: device.codecs,
    codecs_yealink: codecsYealink(device.codecs),
    codecs_polycom: codecsPolycom(device.codecs),
    codecs_grandstream: codecsGrandstream(device.codecs),
    codecs_fanvil: codecsFanvil(device.codecs),
    codecs_snom: codecsSnom(device.codecs),
    codecs_cisco: codecsCisco(device.codecs),
    tenant_name: device.tenant_name,
    timezone: zone,
    // The same zone in each vendor's own terms. A phone given the name
    // above keeps the zone it left the factory with.
    time_yealink: timeYealink(zone),
    time_fanvil: timeFanvil(zone, process.env.NTP_SERVER || 'pool.ntp.org'),
    time_fanvil_legacy: timeFanvilLegacy(zone, process.env.NTP_SERVER || 'pool.ntp.org'),
    time_polycom: timePolycom(zone),
    time_grandstream: timeGrandstream(zone),
    time_snom: timeSnom(zone),
    time_cisco: timeCisco(zone),
    voicemail_number: process.env.VOICEMAIL_FEATURE_CODE || '*97',
    ntp_server: process.env.NTP_SERVER || 'pool.ntp.org',
    // Where this handset fetches from next time, and what it presents when
    // it does.
    //
    // Sending these *in the file* is what makes provisioning survive its own
    // first success. A vendor cloud redirects a phone once -- that is what
    // RPS and FDPS are for -- and after that the handset uses whatever it
    // stored. A file that never wrote a server down leaves a phone that
    // provisioned perfectly on day one and then never checks again: an
    // extension change, a new key layout, a rotated SIP password, none of it
    // reaches the fleet, and nothing reports a failure because nothing
    // failed. The row just shows a "last fetched" date that stops moving.
    //
    // It is also the only way a phone set up by hand or by DHCP option 66
    // ever gets a credential. Those arrive knowing a URL and nothing else,
    // and the moment any handset on the account is registered the endpoint
    // starts demanding Basic auth from all of them -- so without this they
    // are answered 401 for ever, having worked the day before.
    provisioning_url: url,
    // The device's own, not the account's. Both are accepted by the
    // endpoint, and this one is the stronger: it is scoped to one handset
    // and it names that handset in the audit trail. The account credential
    // stays what the vendor's cloud is given, because a vendor server entry
    // is one per URL and has nowhere to put a per-phone password.
    provisioning_user: creds.user,
    provisioning_password: creds.password,
    autoprovision_yealink: autoProvisionYealink({
      url,
      ...creds,
    }),
    autoprovision_polycom: autoProvisionPolycom({
      url,
      ...creds,
    }),
    autoprovision_fanvil: autoProvisionFanvil({
      url,
      ...creds,
    }),
    autoprovision_fanvil_legacy: autoProvisionFanvilLegacy({
      url,
      ...creds,
    }),
    // This handset's own web-interface password, not one shared by the
    // fleet.
    //
    // It used to be PHONE_ADMIN_PASSWORD: one value for the whole platform,
    // which is why the starter templates deliberately never wrote it. A
    // template that sets the admin password from a platform-wide setting
    // puts the same password on every handset the platform provisions, in a
    // file any device on that network can fetch -- so learning one phone's
    // gives you every phone's.
    //
    // Per device removes both halves. Each file carries only its own, and
    // the value is generated rather than typed, so nothing about one says
    // anything about the next.
    admin_password: adminPassword,
    park_ext: orbit ? String(orbit.park_ext) : '',
    park_slots: orbit ? orbitSlots(orbit).join(',') : '',
    park_slot_count: orbit ? String(orbit.slots) : '0',
    park_keys_yealink: parkKeysYealink(orbit),
    park_keys_polycom: parkKeysPolycom(orbit, { server }),
    // The whole key wall: the keys somebody set for this phone, and nothing
    // else -- a button nobody touched stays blank. `park_keys_*` above is
    // the other half of that decision, for a template that wants the whole
    // orbit on every handset without anybody placing it eight times.
    keys_yealink: keysYealink(plan),
    keys_polycom: keysPolycom(plan, { server }),
    keys_poly_edge: keysPolycom(plan, { server, slotType: 'normal' }),
    keys_fanvil: keysFanvil(plan),
    keys_grandstream: keysGrandstream(plan, {
      model: modelOfGrandstream(device, { model: device.template_model }),
      positions: savedPositions(device),
      pickup: FEATURE_CODES.pickup_direct,
    }),
  };
}

/**
 * Whether this device gets its own SIP credential without a human typing it.
 *
 * Two ways that happens, and they are the two cases where printing a password
 * on a screen is all cost and no use:
 *
 *   a handset with a provisioning template -- it fetches a config file that
 *   already contains the credential, so nobody ever reads one off the portal;
 *
 *   an app install -- the credential is issued to the app when somebody signs
 *   in, and there is no field on the phone to type it into.
 *
 * The template has to be usable, not merely chosen: a model with an empty or
 * disabled template provisions nothing, and a phone pointed at one still needs
 * somebody to configure it by hand. Answering "yes" for those would withhold
 * the one thing that could get that handset working.
 *
 * @returns {{ yes: boolean, how: string }} `how` is for saying so on screen --
 *   "it is provisioned automatically" and "the app has it" send somebody to
 *   very different places when a phone will not register.
 */
export function selfProvisions(device) {
  if (!device) return { yes: false, how: '' };
  if (device.kind === 'mobile') {
    return {
      yes: true,
      how: 'The app is given its own credential when somebody signs in, and there is nowhere to type one.',
    };
  }
  // A browser phone's credential is handed only to the person it belongs to,
  // signed in to the portal (lib/softphone.js). Shown to an administrator it
  // would let them register as that person and knock their browser off the
  // line, which only accepts one registration.
  if (device.kind === 'webrtc') {
    return {
      yes: true,
      how: 'This is a browser phone. The portal gives its credential only to the person it belongs to, when they connect.',
    };
  }
  if (isTestPhone(device)) {
    return { yes: true, how: 'This is a test phone. Only this portal plugs one in, so there is nowhere to type its password.' };
  }
  const model = device.phone_model_id
    ? db.prepare('SELECT * FROM phone_models WHERE id = ?').get(device.phone_model_id)
    : null;
  if (model && model.status === 'active' && String(model.template || '').trim()) {
    return {
      yes: true,
      how: `This phone is provisioned automatically from the ${model.vendor} ${model.model} template, `
        + 'so its credential is in the file it fetches.',
    };
  }
  return { yes: false, how: '' };
}

/**
 * The whole file for one device, or the reasons there isn't one.
 *
 * Problems are collected rather than thrown one at a time, because they are
 * all the same kind of thing -- something on the device that has to be filled
 * in before a phone can be provisioned -- and finding them one restart at a
 * time is how provisioning a room full of handsets takes an afternoon.
 */
export function renderForDevice(deviceId, { agent = '', stage: wanted } = {}) {
  let loaded;
  try {
    loaded = deviceVariables(deviceId, { agent, stage: wanted });
  } catch (err) {
    // A stored SIP password this key cannot read. decrypt() throws rather than
    // returning an empty string, which is right -- a config file with a blank
    // password is a phone that registers as nobody -- but an exception from
    // here escapes through the endpoint the *phones* talk to, which has no
    // session and no error handler above it. That turned one unreadable row
    // into a 500 whose body named SECRET_KEY to whatever asked, and it was
    // written down nowhere: the phone's row kept whatever refusal it had last
    // time, so the screen said something else entirely.
    //
    // A problem instead. The handset still gets a 404 it can do nothing with,
    // and the reason lands on its row and in the audit log, where somebody is
    // looking.
    return { problems: [`A stored credential could not be read: ${err.message}`] };
  }
  if (!loaded) return { problems: ['That device does not exist'] };
  const { device, registrar, vars, stage } = loaded;

  const model = device.phone_model_id
    ? db.prepare('SELECT * FROM phone_models WHERE id = ?').get(device.phone_model_id)
    : null;

  const problems = [];
  if (!model) {
    // The device already records a make as free text, typed by whoever
    // entered the handset. Naming the template that matches it turns "set a
    // model on the device" into something somebody can act on without first
    // working out which of six templates applies.
    const candidates = device.vendor
      ? db
          .prepare(
            `SELECT m.vendor, m.model FROM phone_models m
               JOIN tenants t ON t.id = ?
              WHERE m.status = 'active' AND lower(m.vendor) = lower(?)
                AND (m.reseller_id IS NULL OR m.reseller_id = t.reseller_id)
              ORDER BY m.model LIMIT 3`,
          )
          .all(device.tenant_id, device.vendor)
      : [];

    // Phrased without the device's name in it, deliberately. These are listed
    // under the phone they belong to, and an account with twenty phones in the
    // same state produced twenty paragraphs that differed only in the name at
    // the front -- so the screen groups identical reasons, which it can only
    // do if identical reasons are identical strings.
    problems.push(
      'No provisioning template is set, so there is nothing to build a config file from. ' +
        (candidates.length
          ? `Recorded as a ${device.vendor}${device.model ? ` ${device.model}` : ''}, so ` +
            `${candidates.map((c) => `${c.vendor} ${c.model}`).join(' or ')} is probably the one.`
          : 'Add this make and model under Phone provisioning, then set it on the device.'),
    );
    return { device, problems };
  }
  if (model.status !== 'active') {
    problems.push(`The ${model.vendor} ${model.model} template is disabled.`);
  }
  if (!model.template.trim()) {
    problems.push(`The ${model.vendor} ${model.model} template is empty.`);
  }
  // The MAC is only required when the file is named after it -- which is the
  // usual case, and the one where its absence produces a file no phone will
  // ever ask for.
  if (!vars.mac && /\{mac[a-z_]*\}/i.test(model.file_pattern)) {
    problems.push(
      `No MAC address. A ${model.vendor} ${model.model} asks for a file named after its own, so ` +
        'without it there is no name to save this as. It is on the label underneath the phone.',
    );
  }
  if (!vars.extension && /\{\{\s*extension\s*\}\}/i.test(model.template)) {
    problems.push(
      'Not on an extension, so the file would give this phone a blank line to dial from. ' +
        'Assign it a line first.',
    );
  }
  if (!vars.server) {
    problems.push(
      'No registrar address is configured, so the phone would be told to register to nothing. ' +
        'Set SIP_REGISTRAR_HOST in server/.env.',
    );
  }
  // A template that writes the provisioning server into the phone must never
  // write a blank one. The handset would store it, ask nothing on every later
  // boot, and it has already spent its single redirection at the vendor -- so
  // this is one of the few faults here that cannot be fixed from the portal
  // afterwards. Refusing to build the file leaves the phone on whatever it had.
  if (!vars.provisioning_url && /\{\{\s*provisioning_url\s*\}\}/i.test(model.template)) {
    problems.push(
      'This template tells the phone where to fetch from next time, and there is no address to '
      + 'give it. Turn the provisioning URL on for this account, and set PUBLIC_BASE_URL in '
      + 'server/.env.',
    );
  }
  if (problems.length) return { device, model, problems };

  const { text, unknown } = render(model.template, vars, { format: model.format });
  // Where to read the company directory, for an account that has turned it
  // on. For every other account this is the text above, untouched.
  let body = withPhonebook(text, {
    tenant: { phonebook: device.phonebook, provisioning_token: device.provisioning_token },
    device,
  });
  if (stage) {
    const second = withStandby(body, { stage, from: device.was_transport, server: vars.server });
    // A template with no room for two connections: changed under a phone that
    // was moved, or a phone somebody is asking about. The first gets the
    // ordinary file for its old connection, which the switch takes from it
    // still, and is put back at the next pass. Never no file: with a new
    // password, or out of a factory reset, that is a phone with no 911. Nor a
    // file with the encrypted connection and nothing else.
    if (!second && stage === 'both') {
      if (!wanted) return renderForDevice(deviceId, { agent, stage: 'one' });
      // With no address to fetch from it is that, and not the template, which is short of a line.
      return { device, model, no_room: Boolean(vars.provisioning_url), problems: ['Its template has no room for a second connection.'] };
    }
    body = second ?? body;
  }
  return {
    device,
    model,
    problems: [],
    // A template saved before a variable was renamed. Not fatal -- the rest of
    // the file is right and refusing it would strand a fleet -- but it is in
    // the response and on the screen, because those characters go into the
    // phone exactly as written.
    unknown,
    // Only when there is something to say. Silence means the address is good.
    warning: registrar.problem ?? null,
    filename: fileName(model.file_pattern, vars),
    contentType: model.format === 'xml' ? 'application/xml' : 'text/plain',
    body,
    // 'both' or 'one' for a phone that has been in a move to TLS.
    stage: stage ?? null,
  };
}

/**
 * Every device on an account that can be provisioned, and what stops the rest.
 *
 * Both halves matter: a bundle that quietly contains eleven of a customer's
 * twelve phones is worse than one that says which phone is missing and why.
 */
export function renderForTenant(tenantId) {
  const rows = db
    .prepare(`SELECT id FROM devices WHERE tenant_id = ? AND status IN ('active', 'emergency_only') AND kind != 'test_phone' ORDER BY id`)
    .all(Number(tenantId));

  const files = [];
  const skipped = [];
  for (const { id } of rows) {
    const result = renderForDevice(id);
    if (result.problems.length) {
      skipped.push({ device_id: id, label: result.device?.label ?? '', problems: result.problems });
    } else {
      files.push(result);
    }
  }
  return { files, skipped };
}
