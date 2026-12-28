import { CODECS, GRANDSTREAM_VOCODER_P, YEALINK_CODEC_TABLE } from './codecs.js';
import { effective } from './phone-file-readers.js';
import { PICKUP_PREFIX_P, grandstreamModel, grandstreamSlots } from '../data/grandstream-keys.js';

/**
 * What a phone would be, having read its file.
 *
 * One shape for every make: the lines it would register, over what, with which
 * codecs, what its keys do and where it looks next time. It is worked out from
 * the file and nothing else. The portal knows what it *meant* the phone to be,
 * and this must not be told, because the whole use of it is to be compared: a
 * template that says something other than what was intended looks perfect to
 * anything that already knows the intention.
 *
 *   interpret(read, { model }) -> { state, secrets }
 *
 * `state` is safe to show and to store. Passwords are in it only as "there is
 * one". The passwords themselves are in `secrets`, apart, for the one thing
 * that needs them: a virtual phone that is about to register.
 *
 *   state = {
 *     label, lines: [{
 *       index, enabled, user, auth_user, has_password, display_name, label,
 *       server, port, transport, srtp, expires, codecs, voicemail, assumed,
 *       not_understood }],
 *     clock: { offset_minutes, dst, ntp_server, hours },
 *     keys: [{ position, type, label, target, pickup, line, code }],
 *     fetch: { url, user, has_password, every_minutes, never },
 *     admin_password_set }
 *
 *   transport   udp | tcp | tls | dns
 *   srtp        off | optional | required
 *   codecs      this project's names for them (lib/codecs.js), in the phone's
 *               order of preference
 *   key types   line | speed_dial | blf | park | mailbox | intercom | other
 *   assumed     names of the line's settings the file did not give, where the
 *               value shown is the phone's own documented default. A setting
 *               with no documented default is null instead.
 *   not_understood   names of the ones the file gives a value this phone has
 *               no meaning for, where nothing published says what it does then
 *   never       the file tells the phone not to fetch anything again
 */

const byVendorName = (field) =>
  new Map(CODECS.filter((c) => c[field] !== undefined).map((c) => [String(c[field]).toLowerCase(), c.name]));

const int = (value) => (/^\d+$/.test(String(value ?? '')) ? Number(value) : null);

/** A blank line of every field, so a reader only fills in what its file says. */
const blankLine = (index) => ({
  index, enabled: null, user: '', auth_user: '', has_password: false, display_name: '', label: '',
  server: '', port: null, transport: null, srtp: null, expires: null, codecs: [], voicemail: '', assumed: [],
  not_understood: [],
});
const blankState = () => ({
  label: '',
  lines: [],
  clock: { offset_minutes: null, dst: null, ntp_server: '', hours: null },
  keys: [],
  fetch: { url: '', user: '', has_password: false, every_minutes: null, never: false },
  admin_password_set: false,
});

/** Takes a setting from the file, or the phone's documented default and says so. */
function orDefault(line, field, value, fallback) {
  if (value !== undefined && value !== null && value !== '') line[field] = value;
  else {
    line[field] = fallback;
    line.assumed.push(field);
  }
}

/** "host:5061;transport=tls" as its parts. An IPv6 address keeps its brackets. */
function address(value) {
  const [where = '', ...params] = String(value ?? '').split(';');
  const m = /^(?:sips?:)?(\[[^\]]+\]|[^:]*)(?::(\d+))?$/i.exec(where.trim());
  const transport = params.map((p) => /^transport=(\w+)$/i.exec(p.trim())?.[1]?.toLowerCase()).find(Boolean);
  return { host: m ? m[1] : where.trim(), port: int(m?.[2]), transport: transport ?? null };
}

/** Line numbers a file mentions, from names like account.2.enable. */
const numbered = (map, pattern) =>
  [...new Set([...map.keys()].map((k) => pattern.exec(k)?.[1]).filter(Boolean).map(Number))].sort((a, b) => a - b);

/** Ranked codecs, best first: priority 1 before 2, and zero meaning off. */
const ranked = (pairs) =>
  pairs.filter(([, rank]) => rank > 0).sort((a, b) => a[1] - b[1]).map(([name]) => name);

/* -------------------------------------------------------------- Yealink -- */

const YEALINK_TRANSPORT = { 0: 'udp', 1: 'tcp', 2: 'tls', 3: 'dns' };
const YEALINK_KEYS = { 10: 'park', 12: 'mailbox', 13: 'speed_dial', 14: 'intercom', 15: 'line', 16: 'blf' };

function yealinkRule(value) {
  const m = /^(\d+)\/(\d+)\/(\d+)\/(\d+)/.exec(value ?? '');
  // Sunday is day 7 to a Yealink and day 0 here.
  return m ? { month: +m[1], week: +m[2], weekday: +m[3] % 7, hour: +m[4] } : null;
}

function yealink(map, state, secrets) {
  const get = (name) => map.get(name)?.value;
  // Opus is the one name both tables spell alike; the rest differ in case only.
  const names = new Map(CODECS.filter((c) => c.yealink).map((c) => [c.yealink, c.name]));
  for (const n of numbered(map, /^account\.(\d+)\./)) {
    const line = blankLine(n);
    const a = (name) => get(`account.${n}.${name}`);
    line.enabled = a('enable') === undefined ? null : a('enable') === '1';
    line.user = a('user_name') ?? '';
    line.auth_user = a('auth_name') ?? '';
    line.display_name = a('display_name') ?? '';
    line.label = a('label') ?? '';
    line.has_password = Boolean(a('password'));
    if (a('password')) secrets.lines[n] = a('password');
    // Both generations of names, the current one first: that is the one the
    // guide describes, and a file carrying both means them to agree.
    line.server = a('sip_server.1.address') ?? a('sip_server_host') ?? '';
    orDefault(line, 'port', int(a('sip_server.1.port') ?? a('sip_server_port')), 5060);
    orDefault(line, 'transport', YEALINK_TRANSPORT[a('sip_server.1.transport_type') ?? a('transport')], 'udp');
    orDefault(line, 'srtp', { 0: 'off', 1: 'optional', 2: 'required' }[a('srtp_encryption')], 'off');
    line.expires = int(a('sip_server.1.expires'));
    line.voicemail = get(`voice_mail.number.${n}`) ?? '';
    const named = YEALINK_CODEC_TABLE.flatMap((row) => row.keys.map((k) => [row, k]))
      .filter(([, k]) => a(`codec.${k}.enable`) !== undefined);
    const rows = named.length
      ? named.map(([row, k]) => [names.get(row.payload), a(`codec.${k}.enable`) === '1' ? int(a(`codec.${k}.priority`)) ?? 0 : 0])
      : YEALINK_CODEC_TABLE.map((row) => [
        names.get(a(`codec.${row.slot}.payload_type`)),
        a(`codec.${row.slot}.enable`) === '1' ? int(a(`codec.${row.slot}.priority`)) ?? 0 : 0,
      ]);
    line.codecs = [...new Set(ranked(rows.filter(([name]) => name)))];
    state.lines.push(line);
  }

  const zone = /^([+-]?)(\d{1,2})(?::(\d{2}))?$/.exec(get('local_time.time_zone') ?? '');
  if (zone) state.clock.offset_minutes = (zone[1] === '-' ? -1 : 1) * (+zone[2] * 60 + Number(zone[3] ?? 0)) || 0;
  if (get('local_time.summer_time') === '1' && get('local_time.dst_time_type') === '1') {
    const start = yealinkRule(get('local_time.start_time'));
    const end = yealinkRule(get('local_time.end_time'));
    if (start && end) state.clock.dst = { saving_minutes: Number(get('local_time.offset_time') || 60), start, end };
  }
  state.clock.ntp_server = get('local_time.ntp_server1') ?? '';
  state.clock.hours = { 0: 12, 1: 24 }[get('local_time.time_format')] ?? null;

  for (const n of numbered(map, /^linekey\.(\d+)\./)) {
    const k = (name) => get(`linekey.${n}.${name}`) ?? '';
    if (k('type') === '0' || k('type') === '') continue;
    state.keys.push({
      position: n,
      type: YEALINK_KEYS[k('type')] ?? 'other',
      code: k('type'),
      label: k('label'),
      target: k('value'),
      pickup: k('extension'),
      line: int(k('line')) ?? 1,
    });
  }

  state.fetch.url = get('static.auto_provision.server.url') ?? '';
  state.fetch.user = get('static.auto_provision.server.username') ?? '';
  secrets.fetch = get('static.auto_provision.server.password') ?? '';
  if (get('static.auto_provision.repeat.enable') === '1') {
    state.fetch.every_minutes = int(get('static.auto_provision.repeat.minutes'));
  }
  const admin = get('static.security.user_password') ?? get('security.user_password') ?? '';
  // "admin:" with nothing after it is a password that was never filled in.
  secrets.admin = admin.replace(/^[^:]*:?/, '');
}

/* -------------------------------------------------------------- Polycom -- */

const POLYCOM_TRANSPORT = { UDPOnly: 'udp', TCPOnly: 'tcp', TCPpreferred: 'tcp', TLS: 'tls', DNSnaptr: 'dns' };

function polycom(map, state, secrets) {
  const get = (name) => map.get(name)?.value;
  // A device.* setting counts only with its own .set and the global one.
  const device = (name) =>
    get('device.set') === '1' && get(`${name}.set`) === '1' ? get(name) ?? '' : '';

  for (const n of numbered(map, /^reg\.(\d+)\./)) {
    const line = blankLine(n);
    const r = (name) => get(`reg.${n}.${name}`);
    line.user = r('address') ?? '';
    // A registration has no on and off: one with an address is one.
    line.enabled = Boolean(line.user);
    line.auth_user = r('auth.userId') ?? '';
    line.display_name = r('displayName') ?? '';
    line.label = r('label') ?? '';
    line.has_password = Boolean(r('auth.password'));
    if (r('auth.password')) secrets.lines[n] = r('auth.password');
    line.server = r('server.1.address') ?? '';
    orDefault(line, 'port', int(r('server.1.port')) || null, 5060);
    // The default looks the transport up in DNS, unless there is a port, when
    // it uses UDP. That second half is what a phone meant for TLS falls into.
    const given = int(r('server.1.port')) ? 'udp' : 'dns';
    const transport = POLYCOM_TRANSPORT[r('server.1.transport')];
    orDefault(line, 'transport', transport === 'dns' ? given : transport, given);
    const srtp = r('srtp.require') === '1' ? 'required' : r('srtp.offer') === '1' ? 'optional'
      : r('srtp.offer') === '0' || r('srtp.require') === '0' ? 'off' : null;
    orDefault(line, 'srtp', srtp, 'off');
    line.expires = int(r('server.1.expires'));
    line.voicemail = get(`msg.mwi.${n}.callBackMode`) === 'contact' ? get(`msg.mwi.${n}.callBack`) ?? '' : '';
    line.codecs = ranked(CODECS.filter((c) => c.polycom)
      .map((c) => [c.name, int(get(`voice.codecPref.${c.polycom}`)) ?? 0]));
    state.lines.push(line);
  }

  const offset = get('tcpIpApp.sntp.gmtOffset');
  if (/^-?\d+$/.test(offset ?? '')) state.clock.offset_minutes = Number(offset) / 60;
  const D = 'tcpIpApp.sntp.daylightSavings';
  if (get(`${D}.enable`) === '1' && get(`${D}.fixedDayEnable`) !== '1') {
    const rule = (side) => ({
      month: int(get(`${D}.${side}.month`)),
      week: get(`${D}.${side}.dayOfWeek.lastInMonth`) === '1' ? 5 : Math.ceil((int(get(`${D}.${side}.date`)) ?? 1) / 7),
      weekday: (int(get(`${D}.${side}.dayOfWeek`)) ?? 1) - 1,
      hour: int(get(`${D}.${side}.time`)),
    });
    // Always an hour: the phone has no setting for how much.
    state.clock.dst = { saving_minutes: 60, start: rule('start'), end: rule('stop') };
  }
  state.clock.ntp_server = device('device.sntp.serverName') || (get('tcpIpApp.sntp.address') ?? '');
  state.clock.hours = { 0: 12, 1: 24 }[get('lcl.datetime.time.24HourClock')] ?? null;

  const line = int(get('attendant.reg')) ?? 1;
  for (const n of numbered(map, /^attendant\.resourceList\.(\d+)\./)) {
    const k = (name) => get(`attendant.resourceList.${n}.${name}`) ?? '';
    // Placed after the lines, in order: there is no position to give.
    state.keys.push({
      position: n + state.lines.length,
      type: k('type') === 'automata' ? 'park' : 'blf',
      code: k('type'),
      label: k('label'),
      target: k('address').replace(/^sips?:/i, '').replace(/@.*$/, ''),
      pickup: '',
      line,
    });
  }

  state.fetch.url = device('device.prov.serverName');
  state.fetch.user = device('device.prov.user');
  secrets.fetch = device('device.prov.password');
  secrets.admin = device('device.auth.localAdminPassword');
}

/* ---------------------------------------------------------- Grandstream -- */

/** `STD+5DST+4,M3.2.0,M11.1.0`: hours behind UTC are the positive ones. */
function posixZone(value) {
  const m = /^[A-Za-z]+([+-]?)(\d{1,2})(?::(\d{2}))?(?:([A-Za-z]+)(?:([+-]?)(\d{1,2})(?::(\d{2}))?)?(?:,M(\d+)\.(\d)\.(\d)(?:\/(\d+))?,M(\d+)\.(\d)\.(\d)(?:\/(\d+))?)?)?$/.exec(value ?? '');
  if (!m) return null;
  const behind = (sign, h, min) => (sign === '-' ? 1 : -1) * (Number(h) * 60 + Number(min ?? 0));
  const offset = behind(m[1], m[2], m[3]) || 0;
  if (!m[4] || !m[8]) return { offset, dst: null };
  const summer = m[6] === undefined ? offset + 60 : behind(m[5], m[6], m[7]);
  const rule = (i) => ({ month: +m[i], week: +m[i + 1], weekday: +m[i + 2], hour: Number(m[i + 3] ?? 2) });
  return { offset, dst: { saving_minutes: summer - offset, start: rule(8), end: rule(12) } };
}

/** "Account Active" of accounts 2 to 16; the server, user, sign-in name and password follow it at fixed distances. */
const GRANDSTREAM_ACCOUNTS = [401, 501, 601, 1701, 1801, 50601, 50701, 50801, 50901, 51001, 51101, 51201, 51301, 51401, 51501];

function grandstream(map, state, secrets, model) {
  const get = (p) => map.get(`P${p}`)?.value;
  const line = blankLine(1);
  line.enabled = get(271) === undefined ? null : get(271) === '1';
  line.label = get(270) ?? '';
  line.user = get(35) ?? '';
  line.auth_user = get(36) ?? '';
  line.has_password = Boolean(get(34));
  if (get(34)) secrets.lines[1] = get(34);
  line.display_name = get(3) ?? '';
  const server = address(get(47));
  line.server = server.host;
  orDefault(line, 'transport', { 0: 'udp', 1: 'tcp', 2: 'tls' }[get(130)], 'udp');
  // With no port the phone uses the transport's usual one.
  orDefault(line, 'port', server.port, line.transport === 'tls' ? 5061 : 5060);
  // "Enabled but not forced" and "optional" are both an offer the other end may decline.
  orDefault(line, 'srtp', { 0: 'off', 1: 'optional', 2: 'required', 3: 'optional' }[get(183)], 'off');
  line.expires = int(get(32)) === null ? null : int(get(32)) * 60;
  line.voicemail = get(33) ?? '';
  const names = byVendorName('grandstream');
  line.codecs = [...new Set(GRANDSTREAM_VOCODER_P.map((p) => names.get(get(p))).filter(Boolean))];
  state.lines.push(line);
  // The other accounts, only where the file sets one up: a template from
  // somewhere else may name all sixteen and leave them empty.
  GRANDSTREAM_ACCOUNTS.forEach((on, i) => {
    const other = blankLine(i + 2);
    other.enabled = get(on) === undefined ? null : get(on) === '1';
    other.server = address(get(on + 1)).host;
    other.user = get(on + 3) ?? '';
    other.auth_user = get(on + 4) ?? '';
    other.has_password = Boolean(get(on + 5));
    if (get(on + 5)) secrets.lines[i + 2] = get(on + 5);
    if (other.server || other.user) state.lines.push(other);
  });

  const zone = get(64) === 'customize' ? posixZone(get(246)) : null;
  if (zone) Object.assign(state.clock, { offset_minutes: zone.offset, dst: zone.dst });
  // Its published template gives this as what the phone has when told nothing.
  state.clock.ntp_server = get(30) ?? 'pool.ntp.org';
  // Which key a number belongs to differs by model, so none is read for a
  // phone whose model is not known. Position 1 is its own line.
  for (const slot of grandstreamSlots(grandstreamModel(model?.name)).slice(1)) {
    const mode = get(slot.p.mode);
    const does = Object.entries(slot.modes).find(([, number]) => String(number) === mode)?.[0];
    if (mode === undefined || does === 'none') continue;
    state.keys.push({
      position: slot.position,
      type: { speed_dial: 'speed_dial', blf: 'blf', call_park: 'park' }[does] ?? 'other',
      code: `${slot.key} ${mode}`,
      label: get(slot.p.label) ?? '',
      target: get(slot.p.value) ?? '',
      pickup: does === 'blf' ? get(PICKUP_PREFIX_P) ?? '' : '',
      line: (int(get(slot.p.account)) ?? 0) + 1,
    });
  }
  const scheme = { 0: 'tftp', 1: 'http', 2: 'https', 3: 'ftp', 4: 'ftps' }[get(212)];
  if (get(237)) state.fetch.url = /^\w+:\/\//.test(get(237)) || !scheme ? get(237) : `${scheme}://${get(237)}`;
  state.fetch.user = get(1360) ?? '';
  secrets.fetch = get(1361) ?? '';
  secrets.admin = get(2) ?? '';
}

/* --------------------------------------------------------------- Fanvil -- */

/** `1002@1/bb`: the number, the line, and what pressing it does. */
function fanvilKey(position, type, value, title) {
  if (type === '2') return { position, type: 'line', code: type, label: title, target: value, pickup: '', line: int(value.replace(/\D/g, '')) ?? 1 };
  const [, target = value, line = '1', sub = ''] = /^([^@]*)@(\d+)\/(\w+)$/.exec(value) ?? [];
  return {
    position,
    type: { f: 'speed_dial', bb: 'blf', bc: 'blf', ba: 'blf', bf: 'blf', c: 'park', i: 'intercom', m: 'mailbox' }[sub] ?? 'other',
    code: `${type}/${sub}`,
    label: title,
    target,
    pickup: '',
    line: Number(line),
  };
}

/** The two dialects differ in where a setting is and what it is called, and in how TLS is numbered. */
const FANVIL_AT = {
  fanvil: {
    line: (n, name) => `sip.line[${n}].${name}`,
    lines: /^sip\.line\[(\d+)\]\./,
    names: {
      enabled: 'EnableReg', user: 'PhoneNumber', auth: 'RegisterUser', password: 'RegisterPswd', display: 'DisplayName',
      server: 'RegisterAddr', port: 'RegisterPort', expires: 'RegisterTTL', transport: 'Transport', srtp: 'MediaCrypto',
      voicemail: 'MWINum', codecs: 'VoiceCodecMap', pickup: 'PickupNum',
    },
    transport: { 0: 'udp', 1: 'tcp', 3: 'tls' },
    date: (name) => `phone.date.${name}`,
    ap: { url: 'ap.FlashServerIP', user: 'ap.DefaultUsername', password: 'ap.DefaultPassword' },
  },
  'fanvil-legacy': {
    line: (n, name) => `SIP_CONFIG_MODULE.SIP_Line_List.SIP_Line_List_Entry[${n}].${name}`,
    lines: /^SIP_CONFIG_MODULE\.SIP_Line_List\.SIP_Line_List_Entry\[(\d+)\]\./,
    names: {
      enabled: 'Enable_Reg', user: 'Phone_Number', auth: 'Register_User', password: 'Register_Pswd', display: 'Display_Name',
      server: 'Register_Addr', port: 'Register_Port', expires: 'Register_TTL', transport: 'Transport', srtp: 'Media_Crypto',
      voicemail: 'MWI_Num', codecs: 'VoiceCodecMap', pickup: 'Pickup_Num',
    },
    transport: { 0: 'udp', 1: 'tcp', 2: 'tls' },
    date: (name) => `GLOBAL_CONFIG_MODULE.${{
      EnableSNTP: 'Enable_SNTP', SNTPServer: 'SNTP_Server', TimeZone: 'Time_Zone', DSTMinOffset: 'DST_Min_Offset',
      DSTStartMon: 'DST_Start_Mon', DSTStartWeek: 'DST_Start_Week', DSTStartWday: 'DST_Start_Wday', DSTStartHour: 'DST_Start_Hour',
      DSTEndMon: 'DST_End_Mon', DSTEndWeek: 'DST_End_Week', DSTEndWday: 'DST_End_Wday', DSTEndHour: 'DST_End_Hour',
    }[name] ?? name}`,
    ap: {
      url: 'AUTOUPDATE_CONFIG_MODULE.Download_Server_IP',
      user: 'AUTOUPDATE_CONFIG_MODULE.Download_Username',
      password: 'AUTOUPDATE_CONFIG_MODULE.Download_Password',
    },
  },
};

const fanvil = (dialect) => (map, state, secrets) => {
  const at = FANVIL_AT[dialect];
  const get = (name) => map.get(name)?.value;
  const codecs = byVendorName('fanvil');
  let pickup = '';
  for (const n of numbered(map, at.lines)) {
    const line = blankLine(n);
    const l = (field) => get(at.line(n, at.names[field]));
    line.enabled = l('enabled') === undefined ? null : l('enabled') === '1';
    line.user = l('user') ?? '';
    line.auth_user = l('auth') ?? '';
    line.display_name = l('display') ?? '';
    line.has_password = Boolean(l('password'));
    if (l('password')) secrets.lines[n] = l('password');
    line.server = l('server') ?? '';
    line.port = int(l('port'));
    // No documented default for either, so a file that leaves one out leaves it unknown.
    line.transport = at.transport[l('transport')] ?? null;
    line.srtp = { 0: 'off', 1: 'optional', 2: 'required' }[l('srtp')] ?? null;
    line.not_understood = ['transport', 'srtp'].filter((f) => l(f) && line[f] === null);
    line.expires = int(l('expires'));
    line.voicemail = l('voicemail') ?? '';
    line.codecs = (l('codecs') ?? '').split(',').map((c) => codecs.get(c.trim().toLowerCase())).filter(Boolean);
    pickup ||= l('pickup') ?? '';
    state.lines.push(line);
  }

  const d = (name) => get(at.date(name));
  if (/^-?\d+$/.test(d('TimeZone') ?? '')) state.clock.offset_minutes = Number(d('TimeZone')) * 15;
  if (d('Enable_DST') === '2') {
    const rule = (side) => ({
      month: int(d(`DST${side}Mon`)), week: int(d(`DST${side}Week`)), weekday: int(d(`DST${side}Wday`)), hour: int(d(`DST${side}Hour`)),
    });
    state.clock.dst = { saving_minutes: int(d('DSTMinOffset')) ?? 60, start: rule('Start'), end: rule('End') };
  }
  state.clock.ntp_server = d('SNTPServer') ?? '';

  // The same keys are written in up to three places, because each family reads
  // its own and ignores the others. One wall, not three.
  const wall = [
    ['dsskey.dssSide[1].Fkey', /^dsskey\.dssSide\[1\]\.Fkey\[(\d+)\]\.Type$/],
    ['dsskey.internal[1].Fkey', /^dsskey\.internal\[1\]\.Fkey\[(\d+)\]\.Type$/],
    ['dsskey.SidekeyConfig1', /^dsskey\.SidekeyConfig1\[(\d+)\]\.Type$/],
  ].map(([where, pattern]) => numbered(map, pattern).map((n) => {
    const k = (name) => get(`${where}[${n}].${name}`) ?? '';
    const key = fanvilKey(n, k('Type'), k('Value'), k('Title'));
    return key.type === 'blf' ? { ...key, pickup } : key;
  })).find((keys) => keys.length);
  state.keys.push(...(wall ?? []));

  state.fetch.url = get(at.ap.url) ?? '';
  state.fetch.user = get(at.ap.user) ?? '';
  secrets.fetch = get(at.ap.password) ?? '';
};

/* ----------------------------------------------------------------- Snom -- */

const SNOM_KEYS = { blf: 'blf', dest: 'blf', speed: 'speed_dial', line: 'line', orbit: 'park', icom: 'intercom' };

function snom(map, state, secrets) {
  const get = (name) => map.get(name)?.value;
  const codecs = byVendorName('snom');
  for (const n of numbered(map, /^user_\w+\[(\d+)\]$/)) {
    const line = blankLine(n);
    const u = (name) => get(`${name}[${n}]`);
    line.enabled = u('user_active') === undefined ? null : u('user_active') === 'on';
    line.user = u('user_name') ?? '';
    line.auth_user = u('user_pname') ?? '';
    line.display_name = u('user_realname') ?? '';
    line.has_password = Boolean(u('user_pass'));
    if (u('user_pass')) secrets.lines[n] = u('user_pass');
    const host = address(u('user_host'));
    const outbound = address(u('user_outbound'));
    line.server = host.host || outbound.host;
    // The outbound proxy is where the packets go, and the one place Snom
    // documents a port and a transport, so it decides when both are given.
    line.port = outbound.port ?? host.port;
    line.transport = outbound.transport ?? host.transport;
    // SRTP is on by default, and it is user_savp that says whether plain audio
    // will do. Off there, the phone offers encryption in the older way that
    // the switch does not take for a secure call.
    const srtp = u('user_srtp') === 'off' ? 'off' : { off: 'off', optional: 'optional', mandatory: 'required' }[u('user_savp')];
    orDefault(line, 'srtp', srtp, 'off');
    line.voicemail = u('user_mailbox') ?? '';
    line.codecs = (get(`codec_priority_list[${n}]`) ?? '').split(',').map((c) => codecs.get(c.trim().toLowerCase())).filter(Boolean);
    state.lines.push(line);
  }

  const offset = get('utc_offset');
  if (/^[+-]?\d+$/.test(offset ?? '')) state.clock.offset_minutes = Number(offset) / 60;
  const dst = /^(\d+) (\d+)\.(\d+)\.(\d+) (\d+):\S+ (\d+)\.(\d+)\.(\d+) (\d+):/.exec(get('dst') ?? '');
  if (dst) {
    const rule = (i) => ({ month: +dst[i], week: +dst[i + 1], weekday: +dst[i + 2] % 7, hour: +dst[i + 3] });
    state.clock.dst = { saving_minutes: dst[1] / 60, start: rule(2), end: rule(6) };
  }
  state.clock.ntp_server = get('ntp_server') ?? '';

  for (const n of numbered(map, /^fkey\[(\d+)\]$/)) {
    const { value, attributes = {} } = map.get(`fkey[${n}]`);
    const [kind = '', ...rest] = value.split(/\s+/);
    if (!kind || kind === 'none') continue;
    state.keys.push({
      // Counted from 0 by the phone and from 1 by everybody else.
      position: n + 1,
      type: SNOM_KEYS[kind.toLowerCase()] ?? 'other',
      code: kind,
      label: attributes.label ?? '',
      target: rest.join(' ').replace(/^<?sips?:/i, '').replace(/[@>].*$/, ''),
      pickup: '',
      line: int(attributes.context) || 1,
    });
  }

  state.fetch.url = get('setting_server') ?? '';
  // "do not load any settings or updates from settings server at all".
  state.fetch.never = get('update_policy') === 'never_update';
  state.fetch.user = get('http_user') ?? '';
  secrets.fetch = '';
  secrets.admin = get('admin_mode_password') ?? '';
}

/* ---------------------------------------------------------------- Cisco -- */

function cisco(map, state, secrets) {
  const get = (name) => map.get(name)?.value;
  const codecs = byVendorName('cisco');
  state.label = get('Station_Display_Name') ?? '';
  const lines = numbered(map, /^(?:User_ID|Proxy|Line_Enable|Password)_(\d+)_$/);
  for (const n of lines) {
    const line = blankLine(n);
    const c = (name) => get(`${name}_${n}_`);
    line.enabled = c('Line_Enable') === undefined ? null : c('Line_Enable') === 'Yes' && c('Register') !== 'No';
    line.user = c('User_ID') ?? '';
    line.auth_user = c('Auth_ID') ?? '';
    line.display_name = c('Display_Name') ?? '';
    line.has_password = Boolean(c('Password'));
    if (c('Password')) secrets.lines[n] = c('Password');
    const proxy = address(c('Proxy'));
    line.server = proxy.host;
    orDefault(line, 'transport', { UDP: 'udp', TCP: 'tcp', TLS: 'tls', AUTO: 'dns' }[c('SIP_Transport')], 'udp');
    orDefault(line, 'port', proxy.port, line.transport === 'tls' ? 5061 : 5060);
    // "If the SIP transport parameter is set as TLS, the phone only allows
    // SRTP", whatever the secure-call option says.
    const option = { Optional: 'off', Required: 'required', Strict: line.transport === 'tls' ? 'required' : 'off' }[c('Secure_Call_Option')];
    orDefault(line, 'srtp', line.transport === 'tls' ? 'required' : option, 'off');
    line.expires = int(c('Register_Expires'));
    line.voicemail = get('Voice_Mail_Number') ?? '';
    const preferred = ['Preferred_Codec', 'Second_Preferred_Codec', 'Third_Preferred_Codec']
      .map((slot) => codecs.get((c(slot) ?? '').toLowerCase())).filter(Boolean);
    const on = CODECS.filter((x) => x.cisco && c(`${x.cisco}_Enable`) === 'Yes').map((x) => x.name);
    line.codecs = [...new Set([...preferred, ...on])];
    state.lines.push(line);
  }

  const zone = /^GMT(?:([+-])(\d{2}):(\d{2}))?$/.exec(get('Time_Zone') ?? '');
  if (zone) state.clock.offset_minutes = zone[1] ? (zone[1] === '-' ? -1 : 1) * (+zone[2] * 60 + +zone[3]) : 0;
  const rule = /^start=(\d+)\/(-?\d+)\/(\d+)\/(\d+)[^;]*;end=(\d+)\/(-?\d+)\/(\d+)\/(\d+)[^;]*;save=(\d+)(?::(\d+))?/.exec(get('Daylight_Saving_Time_Rule') ?? '');
  if (rule && get('Daylight_Saving_Time_Enable') === 'Yes') {
    const side = (i) => ({
      month: +rule[i], week: +rule[i + 1] < 0 ? 5 : Math.ceil(+rule[i + 1] / 7), weekday: +rule[i + 2] % 7, hour: +rule[i + 3],
    });
    state.clock.dst = { saving_minutes: +rule[9] * 60 + Number(rule[10] ?? 0), start: side(1), end: side(5) };
  }
  state.clock.ntp_server = get('Primary_NTP_Server') ?? '';
  state.clock.hours = { '12hr': 12, '24hr': 24 }[get('Time_Format')] ?? null;

  for (const n of numbered(map, /^Extended_Function_(\d+)_$/)) {
    const parts = Object.fromEntries((get(`Extended_Function_${n}_`) ?? '').split(';').map((p) => p.split(/=(.*)/s)).filter(([k]) => k));
    if (!parts.fnc) continue;
    const kinds = parts.fnc.split('+');
    state.keys.push({
      position: n,
      type: kinds.includes('prk') ? 'park' : kinds.includes('blf') ? 'blf' : kinds.includes('sd') ? 'speed_dial' : 'other',
      code: parts.fnc,
      label: parts.nme ?? '',
      target: (parts.ext ?? parts.sub ?? '').replace(/@.*$/, ''),
      pickup: '',
      line: 1,
    });
  }

  state.fetch.url = get('Profile_Rule') ?? '';
  secrets.fetch = '';
  secrets.admin = get('Admin_Password') ?? '';
}

const INTERPRETERS = {
  yealink, polycom, grandstream, snom, cisco, fanvil: fanvil('fanvil'), 'fanvil-legacy': fanvil('fanvil-legacy'),
};

/** See the note at the top. A file the phone would refuse leaves it as it was: blank. */
export function interpret(read, { model = null } = {}) {
  const state = blankState();
  const secrets = { lines: {}, fetch: '', admin: '' };
  if (read.ok) INTERPRETERS[read.dialect](effective(read), state, secrets, model);
  state.label ||= state.lines[0]?.label || state.lines[0]?.display_name || '';
  state.fetch.has_password = Boolean(secrets.fetch);
  state.admin_password_set = Boolean(secrets.admin);
  return { state, secrets };
}
