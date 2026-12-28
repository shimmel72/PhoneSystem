import { SOURCES, isSecret, lookUp, valueProblem } from '../data/phone-parameters.js';
import { CODECS } from './codecs.js';
import { duplicateRule, duplicates } from './phone-file-readers.js';
import { interpret } from './phone-state.js';
import { zoneRules } from './phone-time.js';

/**
 * Whether one phone, given one file, would work with this switch.
 *
 *   checkFile({ read, model, expect })  -> [check, …]
 *   tally(checks)                       -> { verdict, counts }
 *
 *   check = { id, result, title, detail, source?, parameters? }
 *
 *   result  pass       the file says it, the maker documents it, the switch agrees
 *           problem    the phone would not work
 *           warning    it would work, and something about it is not as intended
 *           not_known  we could not confirm it from what the maker publishes
 *
 * There is no fifth answer, and "not known" is never rounded up to a pass. A
 * check that leans on a setting whose name was not found in the maker's
 * documents says so, whatever the value is: see `sure` below.
 *
 * `expect` is what the switch needs of this line -- the portal's side of the
 * comparison. The other side is the file and only the file, read by
 * lib/phone-state.js, which is never shown `expect`:
 *
 *   { transport, port, srtp: 'off'|'optional'|'required', server, user, password,
 *     codecs, zone, voicemail, fetch_url, mac, keys: [key plan] }
 *
 * No message here repeats a password, the file's or the switch's.
 */

export const RESULTS = ['pass', 'not_known', 'warning', 'problem'];

const name = (codec) => CODECS.find((c) => c.name === codec)?.label ?? codec;
const list = (items, most = 6) =>
  items.length <= most ? items.join(', ') : `${items.slice(0, most).join(', ')} and ${items.length - most} more`;
const transportName = (t) => (t === 'dns' ? 'a DNS lookup' : String(t).toUpperCase());

/** Which phone a finding is about, in the way somebody would say it. */
const called = (model) => (model ? `${model.vendor} ${model.name}` : 'This phone');

export function checkFile({ read, model = null, expect = {} }) {
  const checks = [];
  const add = (id, result, title, detail, extra = {}) => checks.push({ id, result, title, detail, ...extra });
  const phone = called(model);
  // The document its settings are looked up in: the model's own, where it has one.
  const guide = model?.guide ?? SOURCES[read.dialect];

  /* ---------------------------------------------- can it be read at all -- */

  if (!read.ok) {
    const [first] = read.errors;
    add('readable', 'problem', 'The phone would refuse this file',
      `Line ${first.line}: ${first.message} The phone would keep whatever settings it already had.`);
    return checks;
  }
  if (read.errors.length) {
    const [first] = read.errors;
    add('readable', 'warning', 'Part of the file is skipped',
      `Line ${first.line}: ${first.message}${read.errors.length > 1 ? ` (${read.errors.length} lines like it.)` : ''}`);
  } else {
    add('readable', 'pass', 'The file can be read', `${read.settings.length} settings, and nothing malformed.`);
  }

  const holes = new Set();
  for (const s of read.settings) {
    for (const m of `${s.name} ${s.value}`.matchAll(/\{\{\s*([A-Za-z0-9_.-]*)\s*\}\}/g)) holes.add(m[1]);
  }
  if (holes.size) {
    add('placeholders', 'problem', 'A placeholder was never filled in',
      `${list([...holes].map((h) => `{{${h}}}`))} would reach the phone exactly as written.`);
  }

  if (read.declared_mac && expect.mac && read.declared_mac !== expect.mac) {
    add('mac', 'problem', 'The file is for a different phone',
      `It says it is for ${read.declared_mac}, and this phone is ${expect.mac}. The phone compares the two and ignores the file.`);
  }

  /* --------------------------------------------- the settings themselves -- */

  if (model && !model.in_guide && !read.dialect.startsWith('fanvil')) {
    add('guide', 'not_known', `The guide this was checked against does not cover the ${model.name}`,
      `Names and values were looked up in "${guide.title}", which describes other models of the maker’s. `
      + 'The same firmware family normally reads the same names, and that has not been confirmed for this one.',
      { source: guide });
  }

  const unsure = new Map();
  const unknown = [];
  const misspelt = [];
  const unvalued = [];
  const replaced = [];
  let confirmed = 0;
  const doubtful = new Set();
  for (const s of read.settings) {
    const { entry, nearest } = lookUp(read.dialect, s.name, { model });
    if (!entry) {
      doubtful.add(s.name);
      if (nearest) misspelt.push({ name: s.name, line: s.line, nearest });
      else unknown.push(s.name);
      continue;
    }
    if (entry.unconfirmed) {
      doubtful.add(s.name);
      unsure.set(entry.unconfirmed, [...(unsure.get(entry.unconfirmed) ?? []), s.name]);
      continue;
    }
    if (entry.unchecked) {
      unvalued.push(s.name);
      continue;
    }
    if (model && entry.replaced?.on.test(model.name)) {
      replaced.push({ name: s.name, line: s.line, by: entry.replaced.by });
      continue;
    }
    // A value still holding a placeholder has been reported already.
    const wrong = s.value.includes('{{') ? null : valueProblem(entry, s.value);
    if (wrong) {
      add('value', 'problem', `${s.name} has a value the phone does not take`,
        `Line ${s.line}: ${wrong}.`, { parameters: [s.name], source: entry.source });
    } else confirmed += 1;
  }
  const fanvil = read.dialect.startsWith('fanvil');
  const last = (path) => path.split('.').at(-1);
  for (const m of fanvil ? misspelt : []) {
    // Not a problem: Fanvil publishes no list, so the name may be a real one.
    add('misspelt', 'warning', `${last(m.name)} is not a name this system has seen in a Fanvil file`,
      `Line ${m.line}. Close to ${last(m.nearest)}. Fanvil publishes no list to look it up in, and a phone ignores a name it does not know, without saying so.`,
      { parameters: [m.name], source: SOURCES[read.dialect.replace('-legacy', '')] });
  }
  for (const m of fanvil ? [] : misspelt) {
    add('misspelt', 'problem', `${m.name} looks misspelt`,
      `Line ${m.line}: the maker documents "${m.nearest}" and nothing called this. A phone ignores a name it does not know, without saying so.`,
      { parameters: [m.name], source: guide });
  }
  if (unknown.length && fanvil) {
    add('unknown', 'not_known', `${unknown.length === 1 ? 'A name' : `${unknown.length} names`} this system has not seen in a Fanvil file`,
      `${list(unknown.map(last))}. Fanvil publishes no list to look ${unknown.length === 1 ? 'it' : 'them'} up in. If the phone does not know a name it ignores it, without saying so.`,
      { parameters: unknown, source: SOURCES.fanvil });
  } else if (unknown.length) {
    add('unknown', 'not_known', `${unknown.length === 1 ? 'A setting is' : `${unknown.length} settings are`} not in the maker’s documents`,
      `${list(unknown)}. If the phone does not know a name it ignores it, without saying so.`,
      { parameters: unknown, source: guide });
  }
  for (const old of replaced) {
    add('replaced', 'warning', `The ${model.name} no longer reads ${old.name}`,
      `Line ${old.line}: on this model Snom replaced it with ${old.by}. The phone’s own web page keeps the login it had.`,
      { parameters: [old.name], source: SOURCES.snom });
  }
  for (const [why, names] of unsure) {
    add('unconfirmed', 'not_known', `${names.length === 1 ? names[0] : `${names.length} settings`} could not be confirmed`,
      `${why}${names.length === 1 ? '' : ` (${list(names, 4)})`}`, { parameters: names, source: guide });
  }
  if (unvalued.length) {
    add('unvalued', 'not_known', `${unvalued.length === 1 ? `The value of ${unvalued[0]} was` : `${unvalued.length} values were`} not checked`,
      `${list(unvalued)}: the name is the maker’s, and what it may be set to is not recorded here.`,
      { parameters: unvalued, source: guide });
  }
  if (confirmed) {
    add('settings', 'pass', `${confirmed} settings are documented by the maker${model && !model.in_guide ? ', for other models of its range' : ''}`,
      'Each is a name the maker publishes, with a value it allows.', { source: guide });
  }

  for (const twice of duplicates(read)) {
    const { keep, documented } = duplicateRule(read.dialect);
    const winner = keep === 'first' ? twice[0] : twice.at(-1);
    const shown = isSecret(read.dialect, winner.name) ? '' : ` ("${winner.value}")`;
    add('duplicate', 'warning', `${winner.name} is written ${twice.length} times, differently`,
      `On lines ${twice.map((s) => s.line).join(', ')}. ${documented
        ? `This phone keeps the ${keep} one, line ${winner.line}${shown}.`
        : `The maker does not say which one counts; it was read here as the last, line ${winner.line}${shown}.`}`,
      { parameters: [winner.name] });
  }

  if (read.dialect === 'snom') {
    const bad = read.settings.filter((s) => s.attributes?.perm !== undefined && !['', ' ', 'R', 'RW', 'V', '!', '&', '$'].includes(s.attributes.perm));
    if (bad.length) {
      add('attribute', 'warning', 'A perm attribute has a value Snom does not list',
        `${list(bad.map((s) => `${s.name} (line ${s.line})`))}. It decides whether the user may change the setting afterwards.`);
    }
  }
  if (read.dialect === 'cisco') {
    const bad = read.settings.filter((s) => s.attributes?.ua !== undefined && !['na', 'ro', 'rw'].includes(s.attributes.ua));
    if (bad.length) {
      add('attribute', 'warning', 'A ua attribute has a value Cisco does not list',
        `${list(bad.map((s) => `${s.name} (line ${s.line})`))}. It should be na, ro or rw.`);
    }
  }

  /* ----------------------------------------------- what the phone becomes -- */

  const { state, secrets } = interpret(read, { model });
  // The same file with everything unconfirmed taken out. Whatever still reads
  // the same is known from documented settings alone; whatever changes was
  // resting on one that is not, and cannot be called a pass.
  const { state: firm } = interpret({ ...read, settings: read.settings.filter((s) => !doubtful.has(s.name)) }, { model });
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const good = (id, sure, title, detail) =>
    (sure
      ? add(id, 'pass', title, detail)
      : add(id, 'not_known', `Not confirmed: ${title[0].toLowerCase()}${title.slice(1)}`, `${detail} That rests on a setting name we could not find in the maker’s documents.`));

  const line = state.lines.find((l) => l.enabled !== false && l.user) ?? state.lines[0];
  if (!line) {
    add('line', 'problem', 'The file gives the phone no line', `${phone} would come up with nothing to call from.`);
    return checks;
  }
  const firmLine = firm.lines.find((l) => l.index === line.index) ?? {};
  const sure = (...fields) => fields.every((f) => same(line[f], firmLine[f]));

  /* Lines the phone does not have. A file can write line 99 as easily as line
     1, and everything about it reads perfectly well. */
  const most = model?.lines ?? null;
  const absent = (l) => l.index < 1 || (most !== null && l.index > most);
  const noSuchLine = (id, l) => {
    const modules = model?.lines_with_modules ?? 0;
    const it = `The ${model?.name ?? 'phone'}`;
    const source = model?.lines_source ?? model?.source;
    if (l.index >= 1 && l.index <= modules) {
      add(id, 'warning', `Line ${l.index} needs an expansion module`, `${it} has ${most} lines by itself, and up to ${modules} with expansion modules.`, { source });
    } else {
      add(id, 'problem', `${it} has no line ${l.index}`,
        `${l.index < 1 ? 'Lines are counted from 1.' : `It has ${most === 1 ? 'one line' : `${most} lines`}.`} The phone ignores what the file says about line ${l.index}.`, source && { source });
    }
  };

  if (absent(line)) noSuchLine('enabled', line);
  else if (line.enabled === false) {
    add('enabled', 'problem', 'The line is switched off', `Line ${line.index} is in the file and is not turned on.`);
  } else if (line.enabled === null) {
    // Yealink documents the default as off; nobody else's was found.
    if (read.dialect === 'yealink') {
      add('enabled', 'problem', 'The line is never switched on', 'A Yealink leaves an account off unless account.1.enable is 1.');
    } else {
      add('enabled', 'not_known', 'The file does not say the line is on', 'It relies on how the phone left the factory.');
    }
  } else good('enabled', sure('enabled'), 'The line is on', `Line ${line.index} is switched on.`);

  // Every other line the file turns on. Yealink documents that one it does not
  // mention turning on is off; for the rest that is not known, so it is said.
  const others = state.lines.filter((l) => l !== line && (l.user || l.server) && (l.enabled || (l.enabled === null && read.dialect !== 'yealink')));
  for (const other of others) {
    if (absent(other)) {
      noSuchLine('other_line', other);
      continue;
    }
    const who = other.user ? ` as "${other.user}"` : '';
    if (other.server && expect.server && other.server.toLowerCase() !== expect.server.toLowerCase()) {
      add('other_line', 'warning', `Line ${other.index} registers somewhere else`,
        `The file also sets up line ${other.index}${who} on ${other.server}, which is not this switch. Its calls would go that way, and nothing here would know of them.`);
    } else {
      add('other_line', 'warning', `Line ${other.index} is set up as well`,
        `The file also sets up line ${other.index}${who}. The portal gives a phone one line, so nothing else here is about this one.`);
    }
  }
  if (model && most === null && [line, ...others].some((l) => l.index > 1)) {
    add('lines', 'not_known', `How many lines the ${model.name} has is not known`,
      `The file sets up line ${Math.max(...[line, ...others].map((l) => l.index))}. No document of the maker’s giving a count was found.`);
  }

  const missing = [
    ['the SIP username', line.user],
    ['the name it signs in with', line.auth_user || (read.dialect === 'yealink' ? '' : line.user)],
    ['the password', line.has_password],
    ['the server', line.server],
  ].filter(([, v]) => !v).map(([what]) => what);
  if (missing.length) {
    add('credentials', 'problem', 'The phone could not register', `The file leaves out ${missing.join(', ')}.`);
  } else if (expect.user && line.user !== expect.user) {
    add('credentials', 'problem', 'The file signs in as somebody else',
      `It registers as "${line.user}", and the switch knows this phone as "${expect.user}".`);
  } else if (expect.user && line.auth_user && line.auth_user !== expect.user) {
    add('credentials', 'problem', 'The sign-in name is not the switch’s',
      `It proves itself as "${line.auth_user}", and the switch expects "${expect.user}".`);
  } else if (expect.password && secrets.lines[line.index] !== expect.password) {
    add('credentials', 'problem', 'The password in the file is not this phone’s password',
      'The switch would refuse the phone every time it tried. Put {{sip_password}} back where the line’s password goes.');
  } else if (!absent(line)) {
    good('credentials', sure('user', 'auth_user', 'has_password', 'server'), 'It has what it needs to register',
      `Username, sign-in name, password and server (${line.server}).`);
  }
  if (line.server && expect.server && line.server.toLowerCase() !== expect.server.toLowerCase()) {
    add('server', 'problem', 'It would register somewhere else',
      `The file says ${line.server}, and this switch is ${expect.server}.`);
  }

  /* transport, port and SRTP, which only work as a set */
  const unsaid = (f) => (line.not_understood.includes(f) ? 'The file has a value this phone does not know' : 'The file does not say');
  const guessed = (f) => (line.assumed.includes(f) ? ' (the file does not say, so that is the phone’s own default)' : '');
  if (line.transport === null) {
    add('transport', 'not_known', 'What the phone connects over is not known', `${unsaid('transport')}, and the phone’s default is not documented.`);
  } else if (expect.transport && line.transport !== expect.transport) {
    add('transport', 'problem', 'The phone and the switch would not meet',
      `The phone would use ${transportName(line.transport)}${guessed('transport')}, and this line is on ${transportName(expect.transport)}.`);
  } else {
    good('transport', sure('transport'), `It connects over ${transportName(line.transport)}`, 'The same as the switch has this line on.');
  }
  if (line.port === null) {
    add('port', 'not_known', 'The port is not in the file', 'The phone would use one of its own.');
  } else if (expect.port && line.port !== expect.port) {
    add('port', 'problem', 'It would knock on the wrong port',
      `The phone would use port ${line.port}${guessed('port')}, and the switch listens for this line on ${expect.port}.`);
  } else good('port', sure('port'), `It uses port ${line.port}`, 'Where the switch listens for this line.');

  const wants = expect.srtp;
  if (line.srtp === null) {
    add('srtp', 'not_known', 'Whether calls are encrypted is not known', `${unsaid('srtp')}, and the phone’s default is not documented.`);
  } else if (wants === 'required' && line.srtp === 'off') {
    add('srtp', 'problem', 'Every call would be refused',
      `The switch requires encrypted audio on this line and the phone would offer it plain${guessed('srtp')}: 488 Not Acceptable Here.`);
  } else if (wants === 'off' && line.srtp === 'required') {
    add('srtp', 'problem', 'Every call would be refused',
      'The phone insists on encrypted audio and the switch does not offer it on this line.');
  } else if (wants === 'required' && line.srtp === 'optional') {
    add('srtp', 'warning', 'Encryption is offered, not insisted on',
      'Calls through this switch are encrypted all the same, because the switch insists. The phone would also accept a plain call.');
  } else if (wants === 'optional' && line.srtp === 'off') {
    add('srtp', 'warning', 'Calls would not be encrypted', 'The switch would encrypt this line’s audio if the phone offered to, and it does not.');
  } else {
    good('srtp', sure('srtp'), line.srtp === 'off' ? 'Audio is not encrypted' : 'Audio is encrypted',
      `The phone and the switch agree${guessed('srtp')}.`);
  }

  /* codecs */
  if (expect.codecs?.length) {
    const common = line.codecs.filter((c) => expect.codecs.includes(c));
    const able = model?.codecs ? common.filter((c) => model.codecs.includes(c)) : common;
    if (!line.codecs.length) {
      add('codecs', 'not_known', 'The file sets no codecs', 'The phone would offer the ones it left the factory with.');
    } else if (!able.length) {
      add('codecs', 'problem', 'No codec in common with the switch',
        `The file asks for ${list(line.codecs.map(name))}; the switch takes ${list(expect.codecs.map(name))} from this line`
        + `${common.length ? `, and the ${model.name} has none of those they share` : ''}.`);
    } else {
      const lacks = model?.codecs ? common.filter((c) => !model.codecs.includes(c)) : [];
      const order = expect.codecs.filter((c) => common.includes(c));
      if (!same(order, common)) {
        add('codecs', 'warning', 'The codecs are in a different order',
          `The phone would prefer ${name(common[0])}, and this line asks for ${name(order[0])} first.`);
      } else {
        const sureOfOne = firmLine.codecs?.some((c) => able.includes(c));
        good('codecs', sureOfOne, 'It shares a codec with the switch', `In order: ${list(able.map(name))}.`);
      }
      if (lacks.length) {
        add('codecs_model', 'warning', `The ${model.name} has no ${list(lacks.map(name))}`,
          `The file asks for it and the phone skips it, starting from ${name(able[0])}.`, { source: model.source });
      }
      if (model && !model.codecs) {
        add('codecs_model', 'not_known', `Which codecs the ${model.name} has is not known`,
          'No document of the maker’s that lists them for this model was found.');
      }
    }
  }

  if (!line.voicemail) {
    add('voicemail', 'warning', 'The voicemail button has no number', 'The file does not give the phone one to dial.');
  } else if (expect.voicemail && line.voicemail !== expect.voicemail) {
    add('voicemail', 'warning', 'The voicemail button dials something else',
      `It dials ${line.voicemail}, and voicemail here is ${expect.voicemail}.`);
  } else good('voicemail', sure('voicemail'), `Voicemail is ${line.voicemail}`, 'What the voicemail button dials.');

  /* the clock */
  if (expect.zone) {
    const rules = zoneRules(expect.zone);
    const { offset_minutes: offset, dst } = state.clock;
    const day = (r) => [r.month, r.week, r.weekday].join('/');
    if (offset === null) {
      add('clock', 'warning', 'The file sets no time zone', 'The phone would show the time where it was made.');
    } else if (offset !== rules.offset) {
      add('clock', 'warning', 'The clock would be wrong',
        `The file puts the phone ${offset} minutes from UTC, and ${expect.zone} is ${rules.offset}.`);
    } else if (Boolean(dst) !== Boolean(rules.dst)) {
      add('clock', 'warning', 'The clock would be wrong for part of the year',
        rules.dst ? `${expect.zone} changes its clocks and the file does not say so.` : `The file changes the clocks and ${expect.zone} does not.`);
    } else if (dst && (day(dst.start) !== day(rules.dst.start) || day(dst.end) !== day(rules.dst.end) || dst.saving_minutes !== rules.dst.saving)) {
      add('clock', 'warning', 'The clocks would change on the wrong day',
        `The file’s rule for daylight saving is not ${expect.zone}’s.`);
    } else if (dst && (dst.start.hour !== rules.dst.start.hour || dst.end.hour !== rules.dst.end.hour)) {
      add('clock', 'warning', 'The clocks would change at the wrong hour',
        `The right two nights a year, at ${dst.start.hour}:00 and ${dst.end.hour}:00; ${expect.zone} changes at ${rules.dst.start.hour}:00 and ${rules.dst.end.hour}:00. The clock is wrong only in between.`);
    } else {
      good('clock', same(state.clock, firm.clock), 'The clock is right', `${expect.zone}, ${dst ? 'with its clock changes' : 'which has no clock changes'}.`);
    }
    if (!state.clock.ntp_server) {
      add('time_server', 'warning', 'No time server', 'The phone would have to be given the time by the network.');
    }
  }

  /* where it goes next time */
  const trim = (u) => String(u ?? '').trim().replace(/\/(\$MA|\{mac\}|[^/]*\$MA[^/]*)?$/i, '').toLowerCase();
  if (state.fetch.never) {
    add('next_fetch', 'problem', 'It would never fetch its settings again',
      'update_policy is never_update, which is Snom’s setting for fetching nothing at all. No later change here would reach the phone. settings_only fetches the settings and leaves the firmware alone.',
      { parameters: ['update_policy'], source: SOURCES.snom });
  } else if (!state.fetch.url) {
    add('next_fetch', 'warning', 'The file does not say where to fetch from next time',
      'The phone goes on using whatever address it was set up with. If that came from a one-time redirection it may never ask again.');
  } else if (expect.fetch_url && trim(state.fetch.url) !== trim(expect.fetch_url)) {
    add('next_fetch', 'problem', 'It would fetch from somewhere else next time',
      'The address in the file is not this account’s provisioning address.');
  } else {
    good('next_fetch', same(state.fetch, firm.fetch), 'It knows where to fetch from next time',
      state.fetch.every_minutes ? `And asks again every ${state.fetch.every_minutes} minutes.` : 'It asks again when it restarts.');
  }

  /* the keys */
  const keys = state.keys;
  if (keys.length) {
    const count = model?.line_keys ?? null;
    if (model?.watched_keys) {
      if (keys.length > model.watched_keys) {
        add('keys', 'warning', 'More keys than the phone takes', `${keys.length} watched numbers, and it takes ${model.watched_keys}.`);
      } else {
        good('keys', same(keys, firm.keys), `${keys.length} keys`,
          'The phone fills its keys from this list in order; how many are visible at once differs by model.');
      }
    } else if (count === null) {
      add('keys', 'not_known', `How many keys the ${model?.name ?? 'phone'} has is not known`,
        `The file sets ${keys.length}, up to key ${Math.max(...keys.map((k) => k.position))}. No document of the maker’s giving a count was found.`);
    } else {
      const beyond = keys.filter((k) => k.position > count);
      if (beyond.length) {
        add('keys', 'warning', count ? `The ${model.name} has ${count} keys` : `The ${model.name} has no line keys`,
          `${beyond.length === 1 ? 'One key is' : `${beyond.length} keys are`} past the last: ${list(beyond.map((k) => `key ${k.position}${k.label ? ` (${k.label})` : ''}`))}. Nothing would show for ${beyond.length === 1 ? 'it' : 'them'}.`,
          { source: model.source });
      } else {
        good('keys', same(keys, firm.keys), `${keys.length} keys, all on the phone`, `The ${model.name} has ${count}.`);
      }
    }
  }
  if (expect.keys?.length) {
    const on = new Set(keys.map((k) => k.target));
    const absent = expect.keys.filter((k) => ![k.watch, k.dial, k.mailbox].some((t) => t && on.has(String(t).replace(/[^0-9*#+]/g, ''))));
    if (absent.length) {
      add('keys_missing', 'warning', absent.length === expect.keys.length ? 'The keys set in the portal are not in the file' : 'Some keys set in the portal are not in the file',
        `Missing: ${list(absent.map((k) => k.label || `key ${k.position}`))}. This template or this make does not write them.`);
    }
  }
  return checks;
}

/** The worst answer, and how many of each. Never better than "not known" while anything is. */
export function tally(checks) {
  const counts = Object.fromEntries(RESULTS.map((r) => [r, checks.filter((c) => c.result === r).length]));
  const verdict = [...RESULTS].reverse().find((r) => counts[r]) ?? 'not_known';
  return { verdict, counts };
}
