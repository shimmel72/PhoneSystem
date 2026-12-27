import { YEALINK_PARAMETER_NAMES } from './yealink-parameter-names.js';
import { CISCO_PARAMETER_NAMES } from './cisco-parameter-names.js';
import { hasPValue } from './grandstream-p-values.js';
import { MAX_LABEL, MAX_VALUE, PICKUP_PREFIX_P, grandstreamModel, grandstreamSlots } from './grandstream-keys.js';
import { FANVIL_PARAMETER_NAMES } from './fanvil-parameter-names.js';

/**
 * What each phone setting may say, and which document says so.
 *
 * The question this answers is the one a phone never does. A Yealink given
 * `account.1.transprot` ignores it; a Grandstream given a number out of range
 * stores it against whatever that number means on its firmware. Neither says a
 * word, so the only way to know a line does anything is to look it up in what
 * the maker published.
 *
 * Every entry names its source. An entry marked `unconfirmed` is one this
 * project writes and could not find in anything the maker has published -- it
 * may well work, and there is a reason beside each one for thinking so -- and
 * the checks report it as "not known" rather than as right. Nothing here was
 * filled in from memory to make a list look complete.
 *
 *   lookUp(dialect, name, { model }) -> { entry, nearest }
 *   valueProblem(entry, value)       -> why the value is wrong, or null
 *   isSecret(dialect, name)          -> whether its value may be shown
 */

export const SOURCES = {
  yealink: {
    title: 'Yealink SIP-T2/T4/T5 Series and CP920 IP Phones Administrator’s Guide (firmware 84)',
    url: 'https://www.ultatel.com/wp-content/uploads/2021/08/exp43.pdf',
  },
  polycom: {
    title: 'Polycom UC Software 5.4.1 Administrator Guide',
    url: 'https://community.polycom.com/psg/attachments/psg/Desk_IP_Conference_Phones/9330/1/Admin_Guide_UCS_5_4_1.pdf',
  },
  poly_edge: {
    title: 'Poly Edge E Series Phones Parameter Reference Guide (PVOS 8.0.1)',
    url: 'https://assets.grandandtoy.com/assets/Additional-pdf5/10/77/1077656228.pdf',
  },
  poly_edge_admin: {
    title: 'Poly Edge E Series Phones Administrator Guide (PVOS 8.5.0)',
    url: 'https://kaas.hpcloud.hp.com/pdf-public/pdf_14004826_en-US-1.pdf',
  },
  polycom_provisioning: {
    title: 'Polycom UC Software Provisioning Guide (August 2019)',
    url: 'https://h30434.www3.hp.com/psg/attachments/psg/Desk_IP_Conference_Phones/8840/1/UC%20Software%20Provisioning%20Guide_August_2019_3725-49128-001A.pdf',
  },
  grandstream: {
    title: 'Grandstream configuration templates, per model',
    url: 'https://documentation.grandstream.com/knowledge-base/configuration-templates/',
  },
  grandstream_provisioning: {
    title: 'Grandstream SIP Device Provisioning Guide',
    url: 'https://documentation.grandstream.com/wp-content/uploads/2021/11/GS_Provisioning_Guide.pdf',
  },
  grandstream_models: {
    title: 'Grandstream GXP21xx and GRP261x administration guides',
    url: 'https://documentation.grandstream.com/knowledge-base/',
  },
  snom: {
    title: 'Snom Service Hub, one page per setting',
    url: 'https://service.snom.com/display/wiki/',
  },
  cisco: {
    title: 'Cisco IP Phone 7800 Series and 7832 Multiplatform Phones Provisioning Guide',
    url: 'https://www.cisco.com/c/en/us/td/docs/voice_ip_comm/cuipph/MPP/7800/english/provisioning/pa2d_b_mpp-7800-provisioning-guide.pdf',
  },
  cisco_admin: {
    title: 'Cisco IP Desk Phone with Multiplatform Firmware Administration Guide',
    url: 'https://www.cisco.com/c/en/us/td/docs/voice_ip_comm/cuipph/MPP/common/ag_desk_mpp_6800_7800_8800/tpcc_b_cisco-ip-desk-phone-multiplatform/p881_m_phone-feature-setup-mpp.html',
  },
  fanvil: {
    title: 'Fanvil Auto Provision Specification (C series, 2013) and V64/V65 user manual',
    url: 'https://www.fanvil.com/upload/files/20240716/1538z2rxvd.pdf',
  },
  snom_compare: {
    title: 'Snom desk phone comparison list and datasheets',
    url: 'https://service.snom.com/spaces/wiki/pages/234329288/Deskphone+Comparison+List',
  },
  cisco_7800: {
    title: 'Cisco IP Phone 7800 Series with Multiplatform Phone Firmware Data Sheet',
    url: 'https://www.cisco.com/c/en/us/products/collateral/collaboration-endpoints/unified-ip-phone-7800-series/datasheet-c78-738031.html',
  },
  cisco_6800: {
    title: 'Cisco IP Phone 6800 Series with Multiplatform Phone Firmware Data Sheet',
    url: 'https://www.cisco.com/c/en/us/products/collateral/collaboration-endpoints/ip-phone-6800-series-multiplatform-firmware/ip-phone-6800-multiplatform-firmware-ds.html',
  },
  cisco_8800: {
    title: 'Cisco IP Phone 8800 Series with Multiplatform Phone Firmware Data Sheet',
    url: 'https://www.cisco.com/c/en/us/products/collateral/collaboration-endpoints/unified-ip-phone-8800-series/ip-phone_8800-multiplatform-firmware-ds.html',
  },
  yealink_compare: {
    title: 'Yealink product comparison pages',
    url: 'https://www.yealink.com/en/product-campare/ip-phone-t31_ip-phone-t44w_ip-phone-t58w',
  },
};

/* ------------------------------------------------------------ the kinds -- */

const oneOf = (values, extra = {}) => ({ kind: 'oneOf', values, ...extra });
const whole = (min, max, extra = {}) => ({ kind: 'whole', min, max, ...extra });
const text = (max, extra = {}) => ({ kind: 'text', max, ...extra });
const like = (pattern, says, extra = {}) => ({ kind: 'like', pattern, says, ...extra });
const listOf = (values, extra = {}) => ({ kind: 'listOf', values, ...extra });
const secret = { secret: true };
const onOff = { 0: 'off', 1: 'on' };
const port = (extra = {}) => whole(0, 65535, extra);

/** A name in use here that no published document of the maker's was found to contain. */
const unconfirmed = (why, extra = {}) => ({ kind: 'any', unconfirmed: why, ...extra });

/* -------------------------------------------------------------- Yealink -- */

const OLD_YEALINK = 'It is the spelling firmware before version 81 reads; the guide for that firmware could not be reached to check it. Newer firmware ignores it. This is normal: every Yealink file from here has both spellings.';
const CODEC_SPELLING = 'Yealink’s guide spells the iLBC names differently (ilbc_13_33kpbs, ilbc_15_2kpbs), so this one could not be confirmed.';

const YEALINK = {
  'account.X.enable': oneOf(onOff),
  'account.X.label': text(99),
  'account.X.display_name': text(99),
  'account.X.auth_name': text(99),
  'account.X.user_name': text(99),
  'account.X.password': text(99, secret),
  'account.X.sip_server.Y.address': text(256),
  'account.X.sip_server.Y.port': port(),
  'account.X.sip_server.Y.transport_type': oneOf({ 0: 'UDP', 1: 'TCP', 2: 'TLS', 3: 'looked up in DNS' }),
  'account.X.sip_server.Y.expires': whole(30, 2147483647),
  'account.X.srtp_encryption': oneOf({ 0: 'off', 1: 'optional', 2: 'compulsory' }),
  'account.X.dtmf.type': oneOf({ 0: 'in the audio', 1: 'RFC 2833', 2: 'SIP INFO', 3: 'RFC 2833 and SIP INFO' }),
  'account.X.dtmf.dtmf_payload': whole(96, 127),
  'account.X.subscribe_mwi': oneOf(onOff),
  'account.X.codec.C.enable': oneOf(onOff),
  'account.X.codec.C.priority': whole(0, 13),
  'voice_mail.number.X': text(99),
  'local_time.time_zone': like(/^(?:0|[+-]?(?:\d|1[0-4])(?::\d{2})?)$/, 'hours from UTC, from -12 to +14'),
  'local_time.time_zone_name': text(32),
  'local_time.summer_time': oneOf({ 0: 'off', 1: 'use the rule given', 2: 'automatic' }),
  'local_time.dst_time_type': oneOf({ 0: 'by date', 1: 'by week' }),
  'local_time.start_time': like(/^\d{1,2}\/\d{1,2}\/\d{1,2}(\/\d{1,2})?(\/-[1-6])?$/, 'Month/Day/Hour, or Month/Week/Day of week/Hour'),
  'local_time.end_time': like(/^\d{1,2}\/\d{1,2}\/\d{1,2}(\/\d{1,2})?(\/-[1-6])?$/, 'Month/Day/Hour, or Month/Week/Day of week/Hour'),
  'local_time.offset_time': whole(-300, 300),
  'local_time.ntp_server1': text(256),
  'local_time.time_format': oneOf({ 0: '12-hour', 1: '24-hour' }),
  'linekey.X.type': oneOf({
    0: 'nothing', 1: 'conference', 2: 'forward', 3: 'transfer', 4: 'hold', 5: 'do not disturb', 7: 'recall', 8: 'SMS',
    9: 'pickup', 10: 'call park', 11: 'DTMF', 12: 'voicemail', 13: 'speed dial', 14: 'intercom', 15: 'line', 16: 'BLF',
    17: 'URL', 18: 'group listening', 20: 'private hold', 22: 'XML group', 23: 'group pickup', 24: 'paging', 25: 'record',
    27: 'XML browser', 34: 'hot desking', 35: 'URL record', 38: 'LDAP', 39: 'BLF list', 40: 'prefix', 41: 'zero touch',
    42: 'ACD', 45: 'local group', 47: 'XML directory', 50: 'phone lock', 56: 'retrieve park', 61: 'directory',
    66: 'paging list', 73: 'custom', 77: 'mobile account', 104: 'Google contacts', 150: 'extend', 310: 'DECT intercom',
  }),
  'linekey.X.line': whole(0, 16),
  'linekey.X.value': text(99),
  'linekey.X.label': text(99),
  'linekey.X.extension': text(256),
  'features.missed_call_popup.enable': oneOf(onOff),
  'features.remote_phonebook.enable': oneOf(onOff),
  'features.remote_phonebook.enter_update_enable': oneOf(onOff),
  'directory_setting.remote_phone_book.enable': oneOf(onOff),
  'search_in_dialing.remote_phone_book.enable': oneOf(onOff),
  'remote_phonebook.data.X.url': text(511),
  'remote_phonebook.data.X.name': text(99),
  'features.voice_mail_popup.enable': oneOf(onOff),
  'features.intercom.allow': oneOf(onOff),
  'static.security.user_password': text(null, { ...secret, says: 'user:password' }),
  'static.auto_provision.server.url': text(511),
  'static.auto_provision.server.username': text(32),
  'static.auto_provision.server.password': text(32, secret),
  'static.auto_provision.repeat.enable': oneOf(onOff),
  'static.auto_provision.repeat.minutes': whole(1, 43200),

  'account.X.sip_server_host': unconfirmed(OLD_YEALINK),
  'account.X.sip_server_port': unconfirmed(OLD_YEALINK),
  'account.X.transport': unconfirmed(OLD_YEALINK),
  'account.X.codec.Y.enable': unconfirmed(OLD_YEALINK),
  'account.X.codec.Y.payload_type': unconfirmed(OLD_YEALINK),
  'account.X.codec.Y.priority': unconfirmed(OLD_YEALINK),
  'account.X.codec.Y.rtpmap': unconfirmed(OLD_YEALINK),
  'custom.handset.time_format': unconfirmed('It belongs to a DECT base’s handsets, which the guide at hand does not cover.'),
  'security.user_password': unconfirmed(
    'A DECT base’s own template uses it without the "static." the desk phones’ guide has; that guide does not cover a base.',
    secret,
  ),
};
const YEALINK_CODECS = new Set([
  'pcmu', 'pcma', 'g722', 'g729', 'g726_16', 'g726_24', 'g726_32', 'g726_40', 'g723_53', 'g723_63', 'opus',
  'ilbc_15_2kpbs', 'ilbc_13_33kpbs', 'g722_1c_48kpbs', 'g722_1c_32kpbs', 'g722_1c_24kpbs', 'g722_1_24kpbs',
]);

/* -------------------------------------------------------------- Polycom -- */

const FLAG = oneOf(onOff);
const POLYCOM_DST = (side) => ({
  [`tcpIpApp.sntp.daylightSavings.${side}.month`]: whole(1, 12),
  [`tcpIpApp.sntp.daylightSavings.${side}.date`]: whole(1, 31),
  [`tcpIpApp.sntp.daylightSavings.${side}.dayOfWeek`]: whole(1, 7),
  [`tcpIpApp.sntp.daylightSavings.${side}.dayOfWeek.lastInMonth`]: FLAG,
  [`tcpIpApp.sntp.daylightSavings.${side}.time`]: whole(0, 23),
});
const POLYCOM = {
  'reg.X.address': text(null),
  'reg.X.label': text(null),
  'reg.X.displayName': text(null),
  'reg.X.type': oneOf({ private: 'private', shared: 'shared' }),
  'reg.X.auth.userId': text(null),
  'reg.X.auth.password': text(null, secret),
  'reg.X.server.Y.address': text(null),
  'reg.X.server.Y.port': port(),
  'reg.X.server.Y.expires': whole(1, 2147483647),
  'reg.X.server.Y.transport': oneOf({
    DNSnaptr: 'looked up in DNS', TCPpreferred: 'TCP, then UDP', UDPOnly: 'UDP', TLS: 'TLS', TCPOnly: 'TCP',
  }),
  'reg.X.outboundProxy.address': text(null),
  'reg.X.outboundProxy.port': port(),
  'reg.X.lineKeys': whole(1, 48),
  'reg.X.srtp.enable': FLAG,
  'reg.X.srtp.offer': FLAG,
  'reg.X.srtp.require': FLAG,
  'reg.X.srtp.simplifiedBestEffort': FLAG,
  'msg.mwi.X.subscribe': text(null),
  'msg.mwi.X.callBackMode': oneOf({ contact: 'dial the number', registration: 'dial itself', disabled: 'off' }),
  'msg.mwi.X.callBack': text(null),
  'msg.mwi.X.led': FLAG,
  'device.set': FLAG,
  'device.sntp.serverName': text(null),
  'device.sntp.serverName.set': FLAG,
  'device.sntp.gmtOffset': whole(-43200, 46800),
  'device.sntp.gmtOffset.set': FLAG,
  'device.auth.localAdminPassword': text(32, secret),
  'device.auth.localAdminPassword.set': FLAG,
  'device.prov.serverName': text(null),
  'device.prov.serverName.set': FLAG,
  'device.prov.serverType': oneOf({ FTP: 'FTP', TFTP: 'TFTP', HTTP: 'HTTP', HTTPS: 'HTTPS', FTPS: 'FTPS' }),
  'device.prov.serverType.set': FLAG,
  'device.prov.user': text(null),
  'device.prov.user.set': FLAG,
  'device.prov.password': text(null, secret),
  'device.prov.password.set': FLAG,
  'tcpIpApp.sntp.address': text(null),
  'tcpIpApp.sntp.address.overrideDHCP': FLAG,
  'tcpIpApp.sntp.gmtOffset': whole(-43200, 46800),
  'tcpIpApp.sntp.gmtOffset.overrideDHCP': FLAG,
  'tcpIpApp.sntp.daylightSavings.enable': FLAG,
  'tcpIpApp.sntp.daylightSavings.fixedDayEnable': FLAG,
  ...POLYCOM_DST('start'),
  ...POLYCOM_DST('stop'),
  'tone.dtmf.rfc2833Control': FLAG,
  'tone.dtmf.viaRtp': FLAG,
  'attendant.reg': whole(1, 34),
  'attendant.uri': text(null),
  'attendant.resourceList.X.address': text(null),
  'attendant.resourceList.X.label': text(null),
  'attendant.resourceList.X.type': oneOf({ normal: 'a colleague', automata: 'a park slot or other service' }),
  'lcl.datetime.time.24HourClock': oneOf({ 0: '12-hour', 1: '24-hour' }),
  'voIpProt.SIP.alertInfo.X.value': text(null),
  'voIpProt.SIP.alertInfo.X.class': oneOf(Object.fromEntries([
    'default', 'visual', 'answerMute', 'autoAnswer', 'ringAnswerMute', 'ringAutoAnswer', 'internal', 'external',
    'emergency', 'precedence', 'splash', ...Array.from({ length: 17 }, (_, i) => `custom${i + 1}`),
  ].map((n) => [n, n]))),
  ...Object.fromEntries([
    'G711_A', 'G711_Mu', 'G719.32kbps', 'G719.48kbps', 'G719.64kbps', 'G722', 'G7221.16kbps', 'G7221.24kbps',
    'G7221.32kbps', 'G7221_C.24kbps', 'G7221_C.32kbps', 'G7221_C.48kbps', 'G729_AB', 'iLBC.13_33kbps',
    'iLBC.15_2kbps', 'Siren14.24kbps', 'Siren14.32kbps', 'Siren14.48kbps',
  ].map((c) => [`voice.codecPref.${c}`, whole(0, 27)])),
  'voice.codecPref.Opus': unconfirmed(
    'The guide lists Opus among the VVX 500 and 600 codecs and gives no parameter of this name for ranking it.',
  ),
};

/* ---------------------------------------------------------- Grandstream -- */

const VOCODER = oneOf({
  0: 'PCMU', 2: 'G.726-32', 4: 'G.723.1', 8: 'PCMA', 9: 'G.722', 18: 'G.729A/B', 98: 'iLBC', 123: 'Opus',
  103: 'G.726-16', 104: 'G.726-24', 105: 'G.726-40',
});
const GRANDSTREAM = {
  P271: oneOf(onOff),
  P270: text(null),
  P47: text(null),
  P35: text(null),
  P36: text(null),
  P34: text(null, secret),
  P3: text(null),
  P33: text(null),
  P48: text(null),
  P31: oneOf(onOff),
  P130: oneOf({ 0: 'UDP', 1: 'TCP', 2: 'TLS' }),
  P183: oneOf({ 0: 'off', 1: 'on, not forced', 2: 'on and forced', 3: 'optional' }),
  P2: text(null, secret),
  P30: text(null),
  P64: text(null),
  P246: text(64),
  P79: whole(96, 127),
  P2301: oneOf(onOff),
  P2302: oneOf(onOff),
  P2303: oneOf(onOff),
  P212: oneOf({ 0: 'TFTP', 1: 'HTTP', 2: 'HTTPS', 3: 'FTP', 4: 'FTPS' }),
  P237: text(null),
  P330: oneOf({ 0: 'off', 1: 'HTTP', 2: 'TFTP', 3: 'HTTPS' }),
  P331: text(256),
  P332: like(/^0$|^[5-9]$|^[1-9]\d$|^[1-6]\d\d$|^7[01]\d$|^720$/, 'a number of minutes from 5 to 720, or 0 for never'),
  P333: oneOf(onOff),
  P1360: text(null),
  P1361: text(null, secret),
  [`P${PICKUP_PREFIX_P}`]: text(null),
  ...Object.fromEntries([57, 58, 59, 60, 61, 62, 46, 98].map((n) => [`P${n}`, VOCODER])),
};

/**
 * The settings of a Grandstream's keys, which are other numbers on another
 * model: looked up for the one it is, and only for the kinds of key this
 * project writes. A key set to something else is reported as unchecked.
 */
const grandstreamKeys = new Map();
function grandstreamKeySetting(name, model) {
  const which = grandstreamModel(model?.name);
  if (!which) return null;
  if (!grandstreamKeys.has(which)) {
    const says = { none: 'none', speed_dial: 'speed dial', blf: 'busy lamp', dial_dtmf: 'tones', call_park: 'call park' };
    grandstreamKeys.set(which, new Map(grandstreamSlots(which).flatMap(({ modes, p }) => [
      [`P${p.mode}`, oneOf(Object.fromEntries(Object.entries(modes).map(([kind, number]) => [number, says[kind]])))],
      [`P${p.account}`, whole(0, 15)],
      [`P${p.label}`, text(MAX_LABEL)],
      [`P${p.value}`, text(MAX_VALUE)],
    ])));
  }
  return grandstreamKeys.get(which).get(name) ?? null;
}

/* --------------------------------------------------------------- Fanvil -- */

const NO_FANVIL_LIST = 'Fanvil publishes no list of these names. They are the ones the phone writes when its own configuration is exported, as open-source template sets carry them.';

/* ----------------------------------------------------------------- Snom -- */

const SNOM_CODECS = [
  'g722', 'pcmu', 'pcma', 'gsm', 'g723', 'g726-16', 'g726-24', 'g726-32', 'g726-40', 'aal2-g726-16', 'aal2-g726-24',
  'aal2-g726-32', 'aal2-g726-40', 'g729', 'g729-annexb=no', 'g729-annexb=yes', 'g729-no-fmtp', 'ilbc', 'ilbc-20',
  'ilbc-30', 'opus', 'opus-wb', 'opus-nb', 'opus-wb-fec', 'opus-nb-fec', 'telephone-event',
  'telephone-event-0-16', 'telephone-event-no-fmtp', 'cn', 'cn-wb', 'amrwb',
  ...Array.from({ length: 8 }, (_, i) => `amr-${i}`), ...Array.from({ length: 9 }, (_, i) => `amrwb-${i}`),
];
const NEW_WEB_LOGIN = /^D8[69]/;
const SNOM = {
  user_active: oneOf({ on: 'on', off: 'off' }),
  user_realname: text(null),
  user_name: text(null),
  user_pname: text(null),
  user_pass: text(null, secret),
  user_host: text(null),
  user_outbound: text(null),
  user_srtp: oneOf({ on: 'on', off: 'off' }),
  user_savp: oneOf({ off: 'off', optional: 'optional', mandatory: 'mandatory' }),
  user_mailbox: text(null),
  codec_priority_list: listOf(SNOM_CODECS),
  ntp_server: text(null),
  utc_offset: whole(-43200, 50400),
  dst: like(/^$|^-?\d+( \d{2}\.\d{2}\.\d{2} \d{2}:\d{2}:\d{2}){2}$/, 'the saving in seconds, then MM.WW.DD HH:MM:SS twice'),
  timezone: text(null),
  language: text(null),
  setting_server: text(null),
  // Snom's "Remote XML Directory": idx 1 to 3, firmware 10.1.178 and later.
  extdir_name: text(null),
  extdir_url: text(null),
  extdir_interval: like(/^$|^0$|^\d{4,7}$/, 'a number of seconds, 3600 or more, 0 for once at start, or empty for never'),
  update_policy: oneOf({
    auto_update: 'fetch settings and firmware', ask_for_update: 'fetch settings, and ask before new firmware',
    settings_only: 'fetch settings and no firmware', never_update: 'fetch nothing at all',
  }),
  // The login of the phone's own web page. Its pages say which names took over
  // on the D86x and D89x.
  http_user: text(null, { replaced: { on: NEW_WEB_LOGIN, by: 'webserver_user_name and webserver_admin_name' } }),
  http_pass: text(null, { ...secret, replaced: { on: NEW_WEB_LOGIN, by: 'webserver_user_password and webserver_admin_password' } }),
  webserver_user_name: text(null, { only: NEW_WEB_LOGIN }),
  webserver_admin_name: text(null, { only: NEW_WEB_LOGIN }),
  webserver_user_password: text(null, { ...secret, only: NEW_WEB_LOGIN }),
  webserver_admin_password: text(null, { ...secret, only: NEW_WEB_LOGIN }),
  admin_mode: oneOf({ on: 'on', off: 'off' }),
  admin_mode_password: text(null, secret),
  fkey: like(
    /^(line|dest|icom|orbit|recorder|dtmf|mult|multicast|p2t|url|keyevent|speed|button|blf|ivr|presence|transfer|redirect|autoanswer|starcode|xml|none|contact list buddy)\b/i,
    'a key type Snom lists, then what it acts on',
  ),
};

/* ---------------------------------------------------------------- Cisco -- */

const YES_NO = oneOf({ Yes: 'yes', No: 'no' });
const CISCO_CODECS = ['G711u', 'G711a', 'G729a', 'G722', 'G722.2', 'iLBC', 'OPUS'];
const CISCO_ZONES = [
  '-12:00', '-11:00', '-10:00', '-09:00', '-08:00', '-07:00', '-06:00', '-05:00', '-04:00', '-03:30', '-03:00',
  '-02:00', '-01:00', '', '+01:00', '+02:00', '+03:00', '+03:30', '+04:00', '+04:30', '+05:00', '+05:30', '+05:45',
  '+06:00', '+06:30', '+07:00', '+08:00', '+09:00', '+09:30', '+10:00', '+11:00', '+12:00', '+13:00', '+14:00',
].map((z) => `GMT${z}`);
const NOT_IN_CISCO = 'It is not in Cisco’s published sample profile for this firmware. A name the phone does not know is ignored.';
const CISCO = {
  Line_Enable_X_: YES_NO,
  Register_X_: YES_NO,
  Make_Call_Without_Reg_X_: YES_NO,
  Password_X_: text(null, secret),
  SIP_Transport_X_: oneOf({ UDP: 'UDP', TCP: 'TCP', TLS: 'TLS', AUTO: 'looked up in DNS' }),
  SIP_Port_X_: port(),
  Secure_Call_Option_X_: oneOf(
    { Optional: 'optional', Required: 'required', Strict: 'only on TLS' },
    { source: 'cisco_admin' },
  ),
  Preferred_Codec_X_: oneOf(Object.fromEntries(CISCO_CODECS.map((c) => [c, c]))),
  Second_Preferred_Codec_X_: oneOf(Object.fromEntries(['Unspecified', ...CISCO_CODECS].map((c) => [c, c]))),
  Third_Preferred_Codec_X_: oneOf(Object.fromEntries(['Unspecified', ...CISCO_CODECS].map((c) => [c, c]))),
  Use_Pref_Codec_Only_X_: YES_NO,
  ...Object.fromEntries(CISCO_CODECS.map((c) => [`${c}_Enable_X_`, YES_NO])),
  DTMF_Tx_Method_X_: oneOf(Object.fromEntries(['InBand', 'AVT', 'INFO', 'Auto', 'InBand+INFO', 'AVT+INFO'].map((m) => [m, m]))),
  Time_Zone: oneOf(Object.fromEntries(CISCO_ZONES.map((z) => [z, z]))),
  Daylight_Saving_Time_Enable: YES_NO,
  Daylight_Saving_Time_Rule: like(
    /^start=\d{1,2}\/-?\d{1,2}\/\d(\/\d{1,2}(:\d{2}){0,2})?;end=\d{1,2}\/-?\d{1,2}\/\d(\/\d{1,2}(:\d{2}){0,2})?;save=-?\d{1,2}(:\d{2}){0,2}$/,
    'start=month/day/weekday/hour;end=month/day/weekday/hour;save=hours',
  ),
  Time_Format: oneOf({ '12hr': '12-hour', '24hr': '24-hour' }),
  Admin_Password: text(null, secret),
  User_Password: text(null, secret),
  Use_Auth_ID_X_: unconfirmed(NOT_IN_CISCO),
  SRTP_Method_X_: unconfirmed(NOT_IN_CISCO),
};

/* -------------------------------------------------------------- look-up -- */

/** Numbers in a dotted name become X, then Y, then Z, as the guides write them. */
function dotted(name) {
  const letters = ['X', 'Y', 'Z'];
  return name.replace(/\.(\d+)(?=\.|$)/g, () => `.${letters.shift() ?? 'Z'}`);
}

/** How many letters apart two names are, given up on past `limit`. */
function distance(a, b, limit) {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      // Two letters the wrong way round is one mistake, not two.
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) next[j] = Math.min(next[j], row[j - 1]);
    }
    if (Math.min(...next) > limit) return limit + 1;
    row = next;
  }
  return row[b.length];
}

/** The nearest published name to one that is not, or null if nothing is close. */
function nearestOf(name, names) {
  let best = null;
  const lower = name.toLowerCase();
  for (const known of names) {
    if (known === name) continue;
    const d = known.toLowerCase() === lower ? 0 : distance(lower, known.toLowerCase(), 2);
    if (d <= 2 && (!best || d < best.d)) best = { name: known, d };
  }
  return best?.name ?? null;
}

const yealinkNames = new Set(YEALINK_PARAMETER_NAMES);
const ciscoNames = new Set(CISCO_PARAMETER_NAMES);

/**
 * What is known about a name, for one dialect.
 *
 * `entry` is null for a name nobody can vouch for. `nearest` is set only when
 * such a name is a letter or two away from one that is published, which is what
 * a typing mistake looks like.
 *
 * @returns {{ entry: object|null, nearest: string|null }}
 */
export function lookUp(dialect, name, { model } = {}) {
  const found = (entry, source) => ({ entry: { ...entry, source: SOURCES[entry.source ?? source] }, nearest: null });

  if (dialect === 'yealink') {
    const codec = /^account\.\d+\.codec\.([a-z][a-z0-9_]*)\.(enable|priority)$/.exec(name);
    if (codec) {
      if (YEALINK_CODECS.has(codec[1])) return found(YEALINK[`account.X.codec.C.${codec[2]}`], 'yealink');
      return codec[1].startsWith('ilbc')
        ? found(unconfirmed(CODEC_SPELLING), 'yealink')
        : { entry: null, nearest: nearestOf(codec[1], YEALINK_CODECS) };
    }
    const key = dotted(name);
    if (YEALINK[key]) return found(YEALINK[key], 'yealink');
    if (yealinkNames.has(key)) return found({ kind: 'any', unchecked: true }, 'yealink');
    return { entry: null, nearest: nearestOf(key, new Set([...Object.keys(YEALINK), ...yealinkNames])) };
  }
  if (dialect === 'polycom') {
    const key = dotted(name);
    // The Edge E has guides of its own, and they name Opus where the VVX's does not.
    const edge = model?.guide === SOURCES.poly_edge;
    if (edge && key === 'voice.codecPref.Opus') return found(whole(0, 35), 'poly_edge_admin');
    if (POLYCOM[key]) return found(POLYCOM[key], edge ? 'poly_edge' : 'polycom');
    return { entry: null, nearest: nearestOf(key, Object.keys(POLYCOM)) };
  }
  if (dialect === 'grandstream') {
    if (GRANDSTREAM[name]) return found(GRANDSTREAM[name], 'grandstream');
    const key = grandstreamKeySetting(name, model);
    if (key) return found(key, 'grandstream');
    const number = /^P(\d+)$/.exec(name)?.[1];
    if (number && model?.p_values && hasPValue(model.p_values, number)) {
      return found({ kind: 'any', unchecked: true }, 'grandstream');
    }
    // Never "did you mean P48": one digit away from a number is another setting.
    return { entry: null, nearest: null };
  }
  if (dialect === 'snom') {
    const key = name.replace(/\[\d+\]$/, '');
    const known = SNOM[key];
    if (known?.only && model && !known.only.test(model.name)) {
      return found(unconfirmed('Snom’s pages name it for the D86x and D89x, and do not say that other models read it.'), 'snom');
    }
    if (known) return found(known, 'snom');
    return { entry: null, nearest: nearestOf(key, Object.keys(SNOM)) };
  }
  if (dialect === 'cisco') {
    const key = name.replace(/_\d+_$/, '_X_');
    if (CISCO[key]) return found(CISCO[key], 'cisco');
    if (ciscoNames.has(key)) return found({ kind: 'any', unchecked: true }, 'cisco');
    return { entry: null, nearest: nearestOf(key, new Set([...Object.keys(CISCO), ...ciscoNames])) };
  }
  // Fanvil, both dialects: nothing published to look a name up in. What is
  // known is what a Fanvil file from here has in it, which confirms nothing
  // and does show up a typing mistake.
  const key = name.replace(/\[\d+\]/g, '[]');
  if (!FANVIL_PARAMETER_NAMES[dialect].includes(key)) {
    return { entry: null, nearest: nearestOf(key, FANVIL_PARAMETER_NAMES[dialect]) };
  }
  return found(unconfirmed(NO_FANVIL_LIST), 'fanvil');
}

/** Why a value cannot be right, in words, or null. Never repeats a secret. */
export function valueProblem(entry, value) {
  if (!entry || entry.unconfirmed || entry.unchecked) return null;
  const said = entry.secret ? 'its value' : `"${value}"`;
  if (entry.kind === 'oneOf') {
    if (Object.hasOwn(entry.values, value)) return null;
    const options = Object.keys(entry.values);
    return `${said} is not one of its values (${options.slice(0, 12).join(', ')}${options.length > 12 ? ', …' : ''})`;
  }
  if (entry.kind === 'whole') {
    if (/^[+-]?\d+$/.test(value) && Number(value) >= entry.min && Number(value) <= entry.max) return null;
    return `${said} is not a whole number from ${entry.min} to ${entry.max}`;
  }
  if (entry.kind === 'text') {
    if (entry.max && value.length > entry.max) return `${said} is ${value.length} characters, and the phone takes ${entry.max}`;
    return null;
  }
  if (entry.kind === 'like') return entry.pattern.test(value) ? null : `${said} is not in the form ${entry.says}`;
  if (entry.kind === 'listOf') {
    const odd = value.split(',').map((v) => v.trim()).filter((v) => v && !entry.values.includes(v));
    return odd.length ? `it lists ${odd.map((v) => `"${v}"`).join(', ')}, which the maker does not` : null;
  }
  return null;
}

/**
 * Whether a setting's value may be shown.
 *
 * Errs towards hiding: a name this file has never heard of is a secret if it
 * looks like one, because a report is something people paste into a ticket.
 */
export function isSecret(dialect, name) {
  if (/pass(w(or)?d)?|pswd|secret|\bpin\b/i.test(name)) return !/\.set$/.test(name);
  return Boolean(lookUp(dialect, name).entry?.secret);
}
