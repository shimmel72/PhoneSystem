/**
 * An account's time zone, in the words each phone vendor understands.
 *
 * The portal keeps a zone the way everything else does: "America/New_York".
 * No desk phone reads that. A Yealink wants an offset from UTC and a rule
 * for when the clocks change; a Fanvil wants the offset in quarter hours; a
 * Polycom wants it in seconds; a Grandstream wants a rule written out in
 * its own shorthand. Given a name it does not recognise, a phone does not
 * complain -- it keeps the zone it left the factory with, which for most of
 * them is Beijing's.
 *
 * That is how this was found: the Yealink templates wrote the zone's name
 * into `local_time.time_zone_name`, which is a pick from Yealink's own list
 * of places ("United States-Eastern Time") and not a zone name at all, and
 * never set the offset. Every phone fetched its file, took its line from
 * it, and showed the wrong time. The other vendors' templates set a time
 * server and no zone whatever.
 *
 * So the zone is turned into numbers here, once, and each vendor's block is
 * written from the same numbers:
 *
 *   - the offset from UTC in standard time, and
 *   - if the clocks change, the rule: which Sunday of which month, at what
 *     hour, and by how much.
 *
 * The rule is worked out from the zone itself (the runtime's own time zone
 * data), not kept in a table of places -- so it is right for any zone an
 * account can choose, and stays right when a rule changes and the runtime
 * is updated. It is written to the phone as a rule, not as this year's
 * dates, so a phone that is not re-provisioned for years still changes its
 * clock on the right day.
 *
 * Nothing an account types reaches these blocks. The zone is validated
 * against the runtime's list before use, and everything written is a number
 * computed from it.
 */

const DAY = 86_400_000;

/** Whether the runtime knows this zone. */
export function knownZone(zone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: String(zone) });
    return true;
  } catch {
    return false;
  }
}

const formatters = new Map();
function partsAt(zone, instant) {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23',
      year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
    formatters.set(zone, f);
  }
  const out = {};
  for (const p of f.formatToParts(new Date(instant))) if (p.type !== 'literal') out[p.type] = Number(p.value);
  return out;
}

/** Minutes ahead of UTC a zone is at an instant. */
function offsetAt(zone, instant) {
  const p = partsAt(zone, instant);
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((wall - Math.floor(instant / 1000) * 1000) / 60_000);
}

/**
 * One clock change, as a rule: the Nth weekday of a month, at an hour.
 *
 * `week` is 1 to 4, or 5 for "the last one" -- which is how every vendor
 * here writes it, and what the rule usually is when the day falls in the
 * month's final week. `weekday` is 0 for Sunday. `hour` is what the clock
 * on the wall says at the moment it changes.
 */
function ruleFor(zone, instant, offsetBefore) {
  // The wall clock a moment before the change, read as if it were UTC.
  const wall = new Date(instant + offsetBefore * 60_000);
  const month = wall.getUTCMonth() + 1;
  const day = wall.getUTCDate();
  const daysInMonth = new Date(Date.UTC(wall.getUTCFullYear(), month, 0)).getUTCDate();
  const nth = Math.ceil(day / 7);
  const last = day + 7 > daysInMonth;
  return {
    month,
    day,
    week: last && nth >= 4 ? 5 : nth,
    weekday: wall.getUTCDay(),
    hour: wall.getUTCHours(),
  };
}

const cache = new Map();

/**
 * A zone as numbers.
 *
 *   { zone, offset, dst }
 *
 * `offset` is minutes ahead of UTC in standard time (-300 for New York).
 * `dst` is null where the clocks do not change, and otherwise
 * `{ saving, start, end }`: minutes added, and the two rules.
 *
 * An unknown zone is read as the portal's default, America/New_York, as an
 * account with no zone set already is.
 */
export function zoneRules(zone, now = new Date()) {
  const name = knownZone(zone) && zone ? String(zone) : 'America/New_York';
  const year = new Date(now).getUTCFullYear();
  const key = `${name}\n${year}`;
  if (cache.has(key)) return cache.get(key);

  const from = Date.UTC(year, 0, 1);
  const to = Date.UTC(year + 1, 0, 1);
  const changes = [];
  let before = offsetAt(name, from);
  for (let t = from; t < to; t += DAY) {
    const after = offsetAt(name, t + DAY);
    if (after !== before) {
      // Somewhere in this day. Close in on the minute.
      let lo = t;
      let hi = t + DAY;
      while (hi - lo > 60_000) {
        const mid = lo + Math.floor((hi - lo) / 120_000) * 60_000;
        if (offsetAt(name, mid) === before) lo = mid;
        else hi = mid;
      }
      changes.push({ at: hi, from: before, to: after });
      before = after;
    }
  }

  let result;
  const forward = changes.filter((c) => c.to > c.from);
  const back = changes.filter((c) => c.to < c.from);
  if (changes.length === 2 && forward.length === 1 && back.length === 1 && forward[0].from === back[0].to) {
    result = {
      zone: name,
      offset: forward[0].from,
      dst: {
        saving: forward[0].to - forward[0].from,
        start: ruleFor(name, forward[0].at, forward[0].from),
        end: ruleFor(name, back[0].at, back[0].from),
      },
    };
  } else {
    // No change this year, or something that is not a yearly pair -- a zone
    // that moved for good, or one that changes four times around a holiday.
    // No rule a phone can hold describes those, so it is given the offset in
    // force now and left there until it is next provisioned.
    result = { zone: name, offset: changes.length ? offsetAt(name, new Date(now).getTime()) : before, dst: null };
  }
  cache.set(key, result);
  return result;
}

/** "-5", "+5:30", "0": hours from UTC as a person writes them. */
function hours(minutes, { plus = true, zero = '0' } = {}) {
  if (!minutes) return zero;
  const abs = Math.abs(minutes);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `${minutes < 0 ? '-' : plus ? '+' : ''}${h}${m ? `:${String(m).padStart(2, '0')}` : ''}`;
}

/**
 * Yealink: the offset, and the clock change as a rule by week.
 *
 * `local_time.summer_time = 1` is "use the rule in this file", against 2,
 * "look the place up in your own table" -- which depends on a place name
 * from a list that differs between firmware releases. A rule by week is
 * Month/Week/Day/Hour, with Monday as day 1 and Sunday as day 7, and week 5
 * meaning the last one.
 */
export function timeYealink(zone, now) {
  const z = zoneRules(zone, now);
  const lines = [`local_time.time_zone = ${hours(z.offset)}`];
  if (!z.dst) return [...lines, 'local_time.summer_time = 0'].join('\n');
  const rule = (r) => `${r.month}/${r.week}/${r.weekday === 0 ? 7 : r.weekday}/${r.hour}`;
  return [
    ...lines,
    'local_time.summer_time = 1',
    'local_time.dst_time_type = 1',
    `local_time.start_time = ${rule(z.dst.start)}`,
    `local_time.end_time = ${rule(z.dst.end)}`,
    `local_time.offset_time = ${z.dst.saving}`,
  ].join('\n');
}

const xml = (s) => String(s ?? '').replace(/[\r\n]+/g, ' ').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The settings a Fanvil takes, the same in both of its dialects but for their spelling. */
function fanvilValues(zone, now) {
  const z = zoneRules(zone, now);
  return {
    z,
    // Quarter hours from UTC: -20 is five hours behind.
    zone: Math.round(z.offset / 15),
    name: `UTC${hours(z.offset, { zero: '' })}`,
  };
}

/**
 * Fanvil, in the <sysConf> dialect: a <phone><date> block.
 *
 * The clock change is written as a rule the phone is told to use as given
 * (Enable_DST 2, manual) and by week (DST_Fixed_Type 2), with Sunday as
 * weekday 0 and week 5 meaning the last one. The alternative, automatic,
 * picks the rule by a numbered "location" whose list is the firmware's own.
 */
export function timeFanvil(zone, ntpServer, now) {
  const { z, zone: quarters, name } = fanvilValues(zone, now);
  const lines = [
    '  <phone>',
    '    <date>',
    '      <EnableSNTP>1</EnableSNTP>',
    `      <SNTPServer>${xml(ntpServer)}</SNTPServer>`,
    `      <TimeZone>${quarters}</TimeZone>`,
    `      <TimeZoneName>${name}</TimeZoneName>`,
  ];
  if (!z.dst) lines.push('      <Enable_DST>0</Enable_DST>');
  else {
    lines.push(
      '      <Enable_DST>2</Enable_DST>',
      '      <DST_Fixed_Type>2</DST_Fixed_Type>',
      `      <DSTMinOffset>${z.dst.saving}</DSTMinOffset>`,
      `      <DSTStartMon>${z.dst.start.month}</DSTStartMon>`,
      `      <DSTStartWeek>${z.dst.start.week}</DSTStartWeek>`,
      `      <DSTStartWday>${z.dst.start.weekday}</DSTStartWday>`,
      `      <DSTStartHour>${z.dst.start.hour}</DSTStartHour>`,
      `      <DSTEndMon>${z.dst.end.month}</DSTEndMon>`,
      `      <DSTEndWeek>${z.dst.end.week}</DSTEndWeek>`,
      `      <DSTEndWday>${z.dst.end.weekday}</DSTEndWday>`,
      `      <DSTEndHour>${z.dst.end.hour}</DSTEndHour>`,
    );
  }
  return [...lines, '    </date>', '  </phone>'].join('\n');
}

/** Fanvil, in the older <VOIP_CONFIG_FILE> dialect: a GLOBAL_CONFIG_MODULE. */
export function timeFanvilLegacy(zone, ntpServer, now) {
  const { z, zone: quarters, name } = fanvilValues(zone, now);
  const lines = [
    '  <GLOBAL_CONFIG_MODULE>',
    '    <Enable_SNTP>1</Enable_SNTP>',
    `    <SNTP_Server>${xml(ntpServer)}</SNTP_Server>`,
    `    <Time_Zone>${quarters}</Time_Zone>`,
    `    <Time_Zone_Name>${name}</Time_Zone_Name>`,
  ];
  if (!z.dst) lines.push('    <Enable_DST>0</Enable_DST>');
  else {
    lines.push(
      '    <Enable_DST>2</Enable_DST>',
      '    <DST_Fixed_Type>2</DST_Fixed_Type>',
      `    <DST_Min_Offset>${z.dst.saving}</DST_Min_Offset>`,
      `    <DST_Start_Mon>${z.dst.start.month}</DST_Start_Mon>`,
      `    <DST_Start_Week>${z.dst.start.week}</DST_Start_Week>`,
      `    <DST_Start_Wday>${z.dst.start.weekday}</DST_Start_Wday>`,
      `    <DST_Start_Hour>${z.dst.start.hour}</DST_Start_Hour>`,
      `    <DST_End_Mon>${z.dst.end.month}</DST_End_Mon>`,
      `    <DST_End_Week>${z.dst.end.week}</DST_End_Week>`,
      `    <DST_End_Wday>${z.dst.end.weekday}</DST_End_Wday>`,
      `    <DST_End_Hour>${z.dst.end.hour}</DST_End_Hour>`,
    );
  }
  return [...lines, '  </GLOBAL_CONFIG_MODULE>'].join('\n');
}

/**
 * Polycom: attributes for the <ALL> element.
 *
 * The offset is in seconds. A rule by week has `fixedDayEnable` off, Sunday
 * as day 1, and the week given as the first date it could fall on -- 1, 8,
 * 15 or 22 -- or `lastInMonth`.
 */
export function timePolycom(zone, now) {
  const z = zoneRules(zone, now);
  const lines = [
    'tcpIpApp.sntp.gmtOffset.overrideDHCP="1"',
    `tcpIpApp.sntp.gmtOffset="${z.offset * 60}"`,
  ];
  if (!z.dst) lines.push('tcpIpApp.sntp.daylightSavings.enable="0"');
  else {
    lines.push('tcpIpApp.sntp.daylightSavings.enable="1"', 'tcpIpApp.sntp.daylightSavings.fixedDayEnable="0"');
    for (const [side, r] of [['start', z.dst.start], ['stop', z.dst.end]]) {
      const last = r.week === 5;
      lines.push(
        `tcpIpApp.sntp.daylightSavings.${side}.month="${r.month}"`,
        `tcpIpApp.sntp.daylightSavings.${side}.date="${last ? 1 : (r.week - 1) * 7 + 1}"`,
        `tcpIpApp.sntp.daylightSavings.${side}.dayOfWeek="${r.weekday + 1}"`,
        `tcpIpApp.sntp.daylightSavings.${side}.dayOfWeek.lastInMonth="${last ? 1 : 0}"`,
        `tcpIpApp.sntp.daylightSavings.${side}.time="${r.hour}"`,
      );
    }
  }
  return lines.map((l) => `    ${l}`).join('\n');
}

/**
 * Grandstream: P64 set to "customize", and the zone written out in P246.
 *
 * The self-defined zone is the POSIX form with Grandstream's sign: hours
 * *behind* UTC are positive, so New York is `EST+5EDT+4,M3.2.0,M11.1.0` --
 * standard time, summer time, then each change as month.week.day with
 * Sunday as day 0. The change is taken to be at two o'clock, which is the
 * form's default and the hour most zones use.
 */
export function timeGrandstream(zone, now) {
  const z = zoneRules(zone, now);
  const behind = (minutes) => {
    const text = hours(-minutes, { zero: '+0' });
    return text.startsWith('-') ? text : `+${text.replace(/^\+/, '')}`;
  };
  let value = `STD${behind(z.offset)}`;
  if (z.dst) {
    const rule = (r) => `M${r.month}.${r.week}.${r.weekday}`;
    value += `DST${behind(z.offset + z.dst.saving)},${rule(z.dst.start)},${rule(z.dst.end)}`;
  }
  return [`    <P64>customize</P64>`, `    <P246>${value}</P246>`].join('\n');
}

/**
 * Snom: the offset in seconds, and the clock change as Snom writes it --
 * "<saving in seconds> MM.WW.DD HH:MM:SS MM.WW.DD HH:MM:SS", week 5 being
 * the last and Monday day 1, Sunday 7.
 */
export function timeSnom(zone, now) {
  const z = zoneRules(zone, now);
  const two = (n) => String(n).padStart(2, '0');
  const at = (r) => `${two(r.month)}.${two(r.week)}.${two(r.weekday === 0 ? 7 : r.weekday)} ${two(r.hour)}:00:00`;
  const lines = [`    <utc_offset perm="">${z.offset * 60}</utc_offset>`];
  lines.push(z.dst ? `    <dst perm="">${z.dst.saving * 60} ${at(z.dst.start)} ${at(z.dst.end)}</dst>` : '    <dst perm=""></dst>');
  return lines.join('\n');
}

/**
 * Cisco multiplatform firmware: the zone as "GMT-05:00", and the change as
 * start=month/day/weekday/hour -- a day of 8 meaning "on or after the 8th",
 * -1 the last one, Monday 1 and Sunday 7 -- with the saving in hours.
 *
 * The zone is a pick from Cisco's own list, where the one with no offset is
 * plain "GMT". "GMT+00:00" is not on it, so London was given a zone the phone
 * has no entry for.
 */
export function timeCisco(zone, now) {
  const z = zoneRules(zone, now);
  const gmt = (m) => (m === 0 ? 'GMT' : `GMT${m < 0 ? '-' : '+'}${String(Math.floor(Math.abs(m) / 60)).padStart(2, '0')}:${String(Math.abs(m) % 60).padStart(2, '0')}`);
  const lines = [`  <Time_Zone>${gmt(z.offset)}</Time_Zone>`];
  if (!z.dst) lines.push('  <Daylight_Saving_Time_Enable>No</Daylight_Saving_Time_Enable>');
  else {
    const rule = (r) => `${r.month}/${r.week === 5 ? -1 : (r.week - 1) * 7 + 1}/${r.weekday === 0 ? 7 : r.weekday}/${r.hour}`;
    const save = `${Math.floor(z.dst.saving / 60)}${z.dst.saving % 60 ? `:${String(z.dst.saving % 60).padStart(2, '0')}` : ''}`;
    lines.push(
      '  <Daylight_Saving_Time_Enable>Yes</Daylight_Saving_Time_Enable>',
      `  <Daylight_Saving_Time_Rule>start=${rule(z.dst.start)};end=${rule(z.dst.end)};save=${save}</Daylight_Saving_Time_Rule>`,
    );
  }
  return lines.join('\n');
}
