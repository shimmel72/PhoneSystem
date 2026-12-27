import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  knownZone, timeFanvil, timeFanvilLegacy, timeGrandstream, timePolycom, timeYealink, zoneRules,
} from '../src/lib/phone-time.js';
import { STARTER_PHONE_MODELS } from '../src/data/phone-models.js';

/**
 * A phone's clock, from the account's time zone.
 *
 * Found as "the time on the phone is wrong": the Yealink templates wrote
 * "America/New_York" into a setting that takes a pick from Yealink's own
 * list of places, never wrote the offset, and the other vendors' templates
 * set no zone at all. A phone does not refuse a zone it cannot place. It
 * keeps the one it left the factory with.
 */

// Fixed, so a test run in March and one in November agree.
const NOW = new Date('2026-12-03T12:00:00Z');

describe('a time zone as numbers', () => {
  test('the United States: the offset in standard time, and the second Sunday of March to the first of November', () => {
    for (const [zone, offset] of [
      ['America/New_York', -300], ['America/Chicago', -360], ['America/Denver', -420],
      ['America/Los_Angeles', -480], ['America/Anchorage', -540],
    ]) {
      const z = zoneRules(zone, NOW);
      assert.equal(z.offset, offset, zone);
      assert.deepEqual(
        { saving: z.dst.saving, start: [z.dst.start.month, z.dst.start.week, z.dst.start.weekday, z.dst.start.hour],
          end: [z.dst.end.month, z.dst.end.week, z.dst.end.weekday, z.dst.end.hour] },
        { saving: 60, start: [3, 2, 0, 2], end: [11, 1, 0, 2] },
        zone,
      );
    }
  });

  test('the offset is standard time whichever half of the year it is asked in', () => {
    // Asked in July, New York is four hours behind. The phone is told five,
    // and that the clock is forward: told four, it would be an hour out all
    // winter.
    assert.equal(zoneRules('America/New_York', new Date('2027-07-04T12:00:00Z')).offset, -300);
    assert.equal(zoneRules('Australia/Sydney', new Date('2027-01-04T12:00:00Z')).offset, 600);
  });

  test('a place whose clocks do not change has no rule', () => {
    for (const [zone, offset] of [['America/Phoenix', -420], ['Pacific/Honolulu', -600], ['Asia/Kolkata', 330], ['UTC', 0]]) {
      const z = zoneRules(zone, NOW);
      assert.equal(z.offset, offset, zone);
      assert.equal(z.dst, null, zone);
    }
  });

  test('the last Sunday of a month is written as the last, not as the fourth or fifth it happens to be', () => {
    const z = zoneRules('Europe/London', NOW);
    assert.equal(z.offset, 0);
    assert.equal(z.dst.start.week, 5);
    assert.equal(z.dst.end.week, 5);
    assert.deepEqual([z.dst.start.month, z.dst.end.month], [3, 10]);
  });

  test('south of the equator the clocks go forward in spring there, which is the end of the year', () => {
    const z = zoneRules('Australia/Sydney', NOW);
    assert.equal(z.offset, 600);
    assert.deepEqual([z.dst.start.month, z.dst.end.month], [10, 4]);
  });

  test('an account with no zone, or one nobody has heard of, is read as the portal default', () => {
    assert.equal(knownZone('America/New_York'), true);
    assert.equal(knownZone('Not/AZone'), false);
    for (const zone of ['', null, undefined, 'Not/AZone', 'America/New_York\nlocal_time.x = 1']) {
      assert.equal(zoneRules(zone, NOW).zone, 'America/New_York', String(zone));
    }
  });
});

describe('the clock in each vendor\'s words', () => {
  test('Yealink: the offset and a rule by week, with Sunday as day 7', () => {
    assert.equal(
      timeYealink('America/New_York', NOW),
      [
        'local_time.time_zone = -5',
        'local_time.summer_time = 1',
        'local_time.dst_time_type = 1',
        'local_time.start_time = 3/2/7/2',
        'local_time.end_time = 11/1/7/2',
        'local_time.offset_time = 60',
      ].join('\n'),
    );
    assert.equal(timeYealink('America/Phoenix', NOW), 'local_time.time_zone = -7\nlocal_time.summer_time = 0');
    assert.match(timeYealink('Asia/Kolkata', NOW), /^local_time\.time_zone = \+5:30$/m);
    assert.match(timeYealink('America/St_Johns', NOW), /^local_time\.time_zone = -3:30$/m);
    assert.match(timeYealink('UTC', NOW), /^local_time\.time_zone = 0$/m);
    // Never the zone's name, which is what a Yealink cannot read.
    assert.doesNotMatch(timeYealink('America/New_York', NOW), /America|time_zone_name/);
  });

  test('Fanvil: quarter hours from UTC, the time server, and the rule with Sunday as weekday 0', () => {
    const text = timeFanvil('America/Chicago', 'pool.ntp.org', NOW);
    assert.match(text, /^ {2}<phone>\n {4}<date>\n/);
    assert.match(text, /<SNTPServer>pool\.ntp\.org<\/SNTPServer>/);
    assert.match(text, /<TimeZone>-24<\/TimeZone>\s*<TimeZoneName>UTC-6<\/TimeZoneName>/);
    assert.match(text, /<Enable_DST>2<\/Enable_DST>\s*<DST_Fixed_Type>2<\/DST_Fixed_Type>\s*<DSTMinOffset>60<\/DSTMinOffset>/);
    assert.match(text, /<DSTStartMon>3<\/DSTStartMon>\s*<DSTStartWeek>2<\/DSTStartWeek>\s*<DSTStartWday>0<\/DSTStartWday>\s*<DSTStartHour>2<\/DSTStartHour>/);
    assert.match(text, /<DSTEndMon>11<\/DSTEndMon>\s*<DSTEndWeek>1<\/DSTEndWeek>\s*<DSTEndWday>0<\/DSTEndWday>\s*<DSTEndHour>2<\/DSTEndHour>/);
    assert.match(text, /<\/date>\n {2}<\/phone>$/);

    const still = timeFanvil('America/Phoenix', 'pool.ntp.org', NOW);
    assert.match(still, /<TimeZone>-28<\/TimeZone>/);
    assert.match(still, /<Enable_DST>0<\/Enable_DST>/);
    assert.doesNotMatch(still, /DSTStart/);
    assert.match(timeFanvil('Asia/Kolkata', 'x', NOW), /<TimeZone>22<\/TimeZone>\s*<TimeZoneName>UTC\+5:30<\/TimeZoneName>/);
    assert.match(timeFanvil('UTC', 'x', NOW), /<TimeZone>0<\/TimeZone>\s*<TimeZoneName>UTC<\/TimeZoneName>/);
  });

  test('Fanvil, older dialect: the same numbers under that dialect\'s names', () => {
    const text = timeFanvilLegacy('America/New_York', 'pool.ntp.org', NOW);
    assert.match(text, /^ {2}<GLOBAL_CONFIG_MODULE>\n/);
    assert.match(text, /<Time_Zone>-20<\/Time_Zone>\s*<Time_Zone_Name>UTC-5<\/Time_Zone_Name>/);
    assert.match(text, /<DST_Start_Mon>3<\/DST_Start_Mon>\s*<DST_Start_Week>2<\/DST_Start_Week>/);
    assert.match(text, /<\/GLOBAL_CONFIG_MODULE>$/);
  });

  test('the time server is the one value here that is not a number, and cannot break out of its element', () => {
    const text = timeFanvil('America/New_York', 'ntp.example.com</SNTPServer><Evil>1</Evil>\n<x>', NOW);
    assert.doesNotMatch(text, /<Evil>/);
    assert.match(text, /&lt;Evil&gt;/);
    assert.equal(text.split('\n').filter((l) => l.includes('SNTPServer')).length, 1);
  });

  test('Polycom: seconds from UTC, Sunday as day 1, and the week as the first date it can fall on', () => {
    const text = timePolycom('America/Denver', NOW);
    assert.match(text, /tcpIpApp\.sntp\.gmtOffset="-25200"/);
    assert.match(text, /daylightSavings\.enable="1"/);
    assert.match(text, /daylightSavings\.fixedDayEnable="0"/);
    assert.match(text, /start\.month="3"\n.*start\.date="8"\n.*start\.dayOfWeek="1"\n.*start\.dayOfWeek\.lastInMonth="0"\n.*start\.time="2"/);
    assert.match(text, /stop\.month="11"\n.*stop\.date="1"\n.*stop\.dayOfWeek="1"/);
    assert.match(timePolycom('Europe/London', NOW), /start\.dayOfWeek\.lastInMonth="1"/);
    assert.match(timePolycom('America/Phoenix', NOW), /daylightSavings\.enable="0"/);
    // Attributes of an element that is already open, so nothing but attributes.
    for (const line of text.split('\n')) assert.match(line, /^ {4}[A-Za-z.]+="-?\d+"$/, line);
  });

  test('Grandstream: a self-defined zone, with hours behind UTC written as positive', () => {
    assert.equal(
      timeGrandstream('America/New_York', NOW),
      '    <P64>customize</P64>\n    <P246>STD+5DST+4,M3.2.0,M11.1.0</P246>',
    );
    assert.match(timeGrandstream('Asia/Kolkata', NOW), /<P246>STD-5:30<\/P246>/);
    assert.match(timeGrandstream('Europe/London', NOW), /<P246>STD\+0DST-1,M3\.5\.0,M10\.5\.0<\/P246>/);
    // The phone takes at most 64 characters here.
    for (const zone of Intl.supportedValuesOf('timeZone')) {
      const value = /<P246>(.*)<\/P246>/.exec(timeGrandstream(zone, NOW))[1];
      assert.ok(value.length <= 64, `${zone}: ${value}`);
    }
  });

  test('every zone an account can choose gives every vendor something well formed', () => {
    for (const zone of Intl.supportedValuesOf('timeZone')) {
      assert.match(timeYealink(zone, NOW), /^local_time\.time_zone = (0|[+-]\d{1,2}(:\d{2})?)\nlocal_time\.summer_time = [01]/, zone);
      assert.match(timeFanvil(zone, 'x', NOW), /<TimeZone>-?\d+<\/TimeZone>/, zone);
      assert.match(timePolycom(zone, NOW), /gmtOffset="-?\d+"/, zone);
    }
  });
});

describe('the starter templates set the clock', () => {
  const VARIABLE = {
    Yealink: 'time_yealink',
    Polycom: 'time_polycom',
    Poly: 'time_polycom',
    Grandstream: 'time_grandstream',
    Snom: 'time_snom',
    Cisco: 'time_cisco',
  };

  test('every starter carries its vendor\'s clock block, once', () => {
    for (const m of STARTER_PHONE_MODELS) {
      const name = m.vendor === 'Fanvil'
        ? (/older firmware/.test(m.model) ? 'time_fanvil_legacy' : 'time_fanvil')
        : VARIABLE[m.vendor];
      assert.ok(name, `${m.vendor}: no clock block is known for this vendor`);
      assert.equal(m.template.split(`{{${name}}}`).length - 1, 1, `${m.vendor} ${m.model}`);
    }
  });

  test('no Yealink starter writes the zone\'s name where a place name belongs', () => {
    for (const m of STARTER_PHONE_MODELS.filter((x) => x.vendor === 'Yealink')) {
      assert.doesNotMatch(m.template, /time_zone_name/, m.model);
      if (!m.supersedes.length) continue; // new since, and never wrote it
      // And the release that did is recorded, so a deployment holding it is
      // brought forward.
      assert.ok(m.supersedes.some((old) => /local_time\.time_zone_name = \{\{timezone\}\}/.test(old)), m.model);
      // The last release that wrote the name, and the one that replaced it --
      // which is the current template or a release since superseded.
      const releases = [...m.supersedes, m.template];
      const at = releases.findLastIndex((t) => /local_time\.time_zone_name = \{\{timezone\}\}/.test(t));
      const previous = releases[at];
      assert.equal(
        releases[at + 1].replace(/## The clock:[\s\S]*?\{\{time_yealink\}\}\n/, 'local_time.time_zone_name = {{timezone}}\n'),
        previous,
        `${m.model}: the release differs from the last by more than the clock`,
      );
    }
  });

  test('the Polycom and Grandstream blocks sit inside the element they belong to', () => {
    const polycom = STARTER_PHONE_MODELS.find((m) => m.vendor === 'Polycom').template;
    assert.match(polycom, /device\.sntp\.serverName="\{\{ntp_server\}\}"\n\{\{time_polycom\}\}\n/);
    assert.ok(polycom.indexOf('{{time_polycom}}') < polycom.indexOf('/>'));
    const grandstream = STARTER_PHONE_MODELS.find((m) => m.vendor === 'Grandstream').template;
    assert.ok(grandstream.indexOf('<config') < grandstream.indexOf('{{time_grandstream}}'));
    assert.ok(grandstream.indexOf('{{time_grandstream}}') < grandstream.indexOf('</config>'));
  });
});
