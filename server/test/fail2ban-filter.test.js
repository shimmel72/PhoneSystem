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
