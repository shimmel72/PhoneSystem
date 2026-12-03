import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The shipped fail2ban filter, checked against real log lines.
 *
 * This exists because the first version of that file matched nothing at all.
 * It was installed, it looked right, and it would have banned nobody -- which
 * is the worst outcome available: a security control that reports healthy and
 * does nothing.
 *
 * The cause is worth remembering. fail2ban strips the timestamp from a line
 * before applying failregex, so a pattern anchored on the timestamp can never
 * match. Nothing about that is visible without running the real tool, which
 * is why these lines are here verbatim.
 */

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FILTER = path.join(ROOT, 'deploy/fail2ban/filter.d/phonesystem-asterisk.conf');

// Captured from a switch on a public address. The addresses are the scanners'.
const LINES = {
  invalidAccount:
    '[2026-08-15 13:52:00] SECURITY[581048] res_security_log.c: SecurityEvent="InvalidAccountID",' +
    'EventTV="2026-08-15T13:52:00.764-0400",Severity="Error",Service="PJSIP",EventVersion="1",' +
    'AccountID="6798",SessionID="e5f4a233471286e4f7a6798",' +
    'LocalAddress="IPV4/UDP/207.90.216.22/5060",RemoteAddress="IPV4/UDP/96.73.246.49/5060"',
  // Trailing fields after RemoteAddress: an end-anchored pattern misses this,
  // which is how a working-looking filter caught two failures out of three.
  challengeFailed:
    '[2026-08-15 13:51:57] SECURITY[581048] res_security_log.c: SecurityEvent="ChallengeResponseFailed",' +
    'EventTV="2026-08-15T13:51:57.249-0400",Severity="Error",Service="PJSIP",EventVersion="1",' +
    'AccountID="<unknown>",SessionID="e5f4a325845549e4f7a652",' +
    'LocalAddress="IPV4/UDP/207.90.216.22/5060",RemoteAddress="IPV4/UDP/173.251.97.110/5060",' +
    'Challenge="1786816317/82d6",Response="8a2e09ca",ExpectedResponse=""',
  // Must NOT match: Asterisk challenges every unknown caller, which is
  // correct behaviour and the first packet of a legitimate registration.
  challengeSent:
    '[2026-08-15 13:52:00] SECURITY[581048] res_security_log.c: SecurityEvent="ChallengeSent",' +
    'EventTV="2026-08-15T13:52:00.764-0400",Severity="Informational",Service="PJSIP",' +
    'EventVersion="1",AccountID="<unknown>",SessionID="x",' +
    'LocalAddress="IPV4/UDP/207.90.216.22/5060",RemoteAddress="IPV4/UDP/96.73.246.49/5060",Challenge=""',
};

/** The filter's failregex, with fail2ban's placeholders resolved. */
function failregex() {
  const text = fs.readFileSync(FILTER, 'utf8');
  const line = text.split('\n').find((l) => l.startsWith('failregex ='));
  assert.ok(line, 'the filter has no failregex');
  return line
    .slice('failregex ='.length)
    .trim()
    // fail2ban's <HOST> is an address, optionally bracketed. Named here so
    // the test can assert *which* address was captured.
    .replace('<HOST>', '(?<host>[\\w\\-.:]+)');
}

/**
 * fail2ban removes the timestamp before matching, so the test has to as well
 * or it is testing something the real tool never sees.
 */
const stripDate = (line) => line.replace(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\]/, '');

describe('the shipped fail2ban filter', () => {
  test('matches a guessed extension, and bans the caller not the server', () => {
    const m = new RegExp(failregex()).exec(stripDate(LINES.invalidAccount));
    assert.ok(m, 'InvalidAccountID did not match -- this filter would ban nobody');
    // LocalAddress comes first on every line and is the switch's own address.
    // A pattern loose enough to take it would ban the server from itself.
    assert.equal(m.groups.host, '96.73.246.49');
  });

  test('matches a password guess with fields after the address', () => {
    const m = new RegExp(failregex()).exec(stripDate(LINES.challengeFailed));
    assert.ok(m, 'ChallengeResponseFailed did not match');
    assert.equal(m.groups.host, '173.251.97.110');
  });

  test('ignores the challenge Asterisk sends every unknown caller', () => {
    assert.equal(new RegExp(failregex()).exec(stripDate(LINES.challengeSent)), null);
  });

  test('does not anchor on the timestamp fail2ban has already removed', () => {
    // The original fault, stated directly: the pattern must match a line with
    // its date stripped, and must not require one.
    const rx = new RegExp(failregex());
    assert.ok(rx.exec(stripDate(LINES.invalidAccount)));
    assert.equal(rx.exec(LINES.invalidAccount), null,
      'the pattern still matches an unstripped line, which means it expects the date');
  });

  test('the filter states the timestamp format, so fail2ban need not guess', () => {
    // Without it fail2ban tries every detector it knows on every line, which
    // on a real log is slow enough to look like a hang.
    assert.match(fs.readFileSync(FILTER, 'utf8'), /^datepattern\s*=/m);
  });
});

describe('the SIP jail counts slowly enough to catch a scanner that paces itself', () => {
  const conf = fs.readFileSync(path.join(ROOT, 'deploy/fail2ban/jail.d/phonesystem-asterisk.conf'), 'utf8')
    .split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  const value = (key) => (new RegExp(`^${key}\\s*=\\s*(.*)$`, 'm').exec(conf) || [])[1];
  const seconds = (text) => {
    const m = /^(\d+)\s*([smhdw]?)$/.exec(String(text).trim());
    assert.ok(m, `not a time fail2ban reads: ${text}`);
    return Number(m[1]) * { '': 1, s: 1, m: 60, h: 3600, d: 86400, w: 604800 }[m[2]];
  };

  test('one probe every ninety seconds is over the line well inside the window', () => {
    // Seen from a dozen addresses at once: an OPTIONS every 70 to 90 seconds
    // each, all morning. Against eight failures in ten minutes that is seven
    // or eight -- on the line, and unbanned as often as not.
    const window = seconds(value('findtime'));
    const allowed = Number(value('maxretry'));
    assert.ok(Math.floor(window / 90) >= allowed * 2,
      `a probe every 90s makes ${Math.floor(window / 90)} failures in the window, against ${allowed} allowed`);
    // And still a window, not a lifetime: a count that never lapses bans an
    // office for the eight mistyped passwords of a year.
    assert.ok(window <= 86400);
    assert.ok(allowed >= 5, 'a single fumbled setup should not be a ban');
  });
});

/**
 * The second filter: bans, read from fail2ban's own log, for the jail that
 * makes the third one permanent.
 *
 * What it must not count matters as much as what it must. A permanent ban
 * is the one that nobody is watching expire, so a line counted twice, or a
 * restart counted as an offence, takes an address out for good on less
 * than it earned.
 */
describe('the repeat-offender filter', () => {
  const REPEAT = path.join(ROOT, 'deploy/fail2ban/filter.d/phonesystem-repeat.conf');
  const JAIL = path.join(ROOT, 'deploy/fail2ban/jail.d/phonesystem-repeat.conf');
  const rx = () => {
    const line = fs.readFileSync(REPEAT, 'utf8').split('\n').find((l) => l.startsWith('failregex ='));
    assert.ok(line, 'the filter has no failregex');
    return new RegExp(line.slice('failregex ='.length).trim().replace('<HOST>', '(?<host>[\\w\\-.:]+)'));
  };
  // fail2ban's log, as it writes it. The timestamp is removed before the
  // pattern is applied, as fail2ban does.
  const at = (rest) => `2026-12-02 10:15:01,123 ${rest}`;
  const strip = (line) => line.replace(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2},\d{3}/, '');
  const ban = (jail, what = 'Ban', ip = '185.243.5.164') =>
    strip(at(`fail2ban.actions        [1234]: NOTICE  [${jail}] ${what} ${ip}`));

  test('counts a ban by the SIP jail, and by any other', () => {
    assert.equal(rx().exec(ban('phonesystem-asterisk')).groups.host, '185.243.5.164');
    assert.equal(rx().exec(ban('sshd')).groups.host, '185.243.5.164');
    assert.equal(rx().exec(ban('asterisk', 'Ban', '2001:db8::7')).groups.host, '2001:db8::7');
  });

  test('does not count its own bans, or the stock recidive jail\'s', () => {
    assert.equal(rx().exec(ban('phonesystem-repeat')), null, 'it would be counting itself');
    assert.equal(rx().exec(ban('recidive')), null, 'one offence, banned by both, would count twice');
    // But a jail that merely starts with one of those names is another jail.
    assert.ok(rx().exec(ban('recidive-web')));
  });

  test('does not count a restart, an unban, or an attempt that got through a ban', () => {
    assert.equal(rx().exec(ban('phonesystem-asterisk', 'Restore Ban')), null, 'every restart would count against every banned address');
    assert.equal(rx().exec(ban('phonesystem-asterisk', 'Unban')), null);
    assert.equal(rx().exec(ban('phonesystem-asterisk', 'Increase Ban')), null);
    assert.equal(
      rx().exec(strip(at('fail2ban.actions        [1234]: NOTICE  [phonesystem-asterisk] 185.243.5.164 already banned'))),
      null,
    );
    assert.equal(
      rx().exec(strip(at('fail2ban.filter         [1234]: INFO    [phonesystem-asterisk] Found 185.243.5.164 - 2026-12-02 10:15:00'))),
      null,
    );
    assert.equal(
      rx().exec(strip(at("fail2ban.actions        [1234]: ERROR   Failed to execute ban jail 'phonesystem-asterisk' action 'firewallcmd-rich-rules'"))),
      null,
    );
  });

  test('takes the address from the end of the line and nothing after it', () => {
    assert.equal(rx().exec(`${ban('phonesystem-asterisk')} and more`), null);
    // And, like the other filter, it expects the date to be gone already.
    assert.equal(rx().exec(at('fail2ban.actions        [1234]: NOTICE  [phonesystem-asterisk] Ban 185.243.5.164')), null);
    assert.match(fs.readFileSync(REPEAT, 'utf8'), /^datepattern\s*=\s*\^\{DATE\}$/m);
  });

  test('the jail: the third ban, for good, on every port and both protocols', () => {
    const conf = fs.readFileSync(JAIL, 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    const value = (key) => (new RegExp(`^${key.replace('.', '\\.')}\\s*=\\s*(.*)$`, 'm').exec(conf) || [])[1];
    assert.match(conf, /^\[phonesystem-repeat\]$/m);
    assert.equal(value('enabled'), 'true');
    assert.equal(value('filter'), 'phonesystem-repeat');
    assert.equal(value('maxretry'), '3');
    assert.equal(value('bantime'), '-1', 'a ban with an end date is not what was asked for');
    assert.equal(value('bantime.increment'), 'false');
    // The log file, not the journal: on RHEL-family systems a jail inherits
    // the systemd backend and then ignores logpath.
    assert.equal(value('backend'), 'auto');
    assert.match(conf, /^logpath\s*=\s*\/var\/log\/fail2ban\.log\n\s+\/var\/log\/fail2ban\.log-\?{8}$/m);
    // The action that can carry out a ban on two protocols, and on all ports.
    assert.equal(value('banaction'), 'nftables-allports');
    assert.equal(value('protocol'), 'udp,tcp');
    assert.doesNotMatch(conf, /^port\s*=/m);
    // The window has to be longer than the two bans that come before the
    // third: a day, then a week.
    assert.equal(value('findtime'), '4w');
  });

  test('the update installs it once, with the SIP jail\'s own never-ban list, and backs out if fail2ban objects', () => {
    const update = fs.readFileSync(path.join(ROOT, 'scripts/update.sh'), 'utf8');
    assert.match(update, /deploy\/fail2ban\/jail\.d\/phonesystem-repeat\.conf/);
    assert.match(update, /deploy\/fail2ban\/filter\.d\/phonesystem-repeat\.conf/);
    // Only beside the SIP jail, and never over a copy that is already there.
    assert.match(update, /\[ -f "\$SIP_JAIL" \] && \[ ! -f "\$REPEAT_JAIL" \]/);
    assert.match(update, /\^ignoreip\[\[:space:\]\]\*=/);
    // Checked before fail2ban is asked to take it, and removed if refused.
    const test = update.indexOf('fail2ban-client -t');
    const reload = update.indexOf('fail2ban-client reload');
    assert.ok(test > 0 && reload > test, 'the configuration is reloaded before it is checked');
    assert.match(update, /rm -f "\$REPEAT_JAIL" "\$REPEAT_FILTER"/);
    // The line the update replaces has to be a line the shipped file has.
    assert.match(fs.readFileSync(JAIL, 'utf8'), /^ignoreip = /m);
  });
});
