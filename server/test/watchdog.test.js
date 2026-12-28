import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import {
  ALERT_AFTER_RUNS, CERTIFICATE, CHECK_IDS, DISK, FLAP_RECOVERIES, FLAP_SETTLE_MS, MAX_MESSAGES_PER_DAY, OUTBOX_MAX_PER_ROUTE,
  REMIND_AFTER_MS, advance, askHealth, certificateEndpoints, checkAsterisk, checkBackups, checkCertificates, checkDisk,
  checkFail2ban, checkManagerLink, checkPhones, checkPortal, checkSync, checkTrunks, composeMessage, countPhones, dispatch,
  fetchPing, ignoreSettings, loadState, phonesVerdict, postWebhook, saveState, scrub, secretsOf, settleFor, testMessage,
  validatePingUrl, validateWebhookUrl, watchdogSettings, webhookPayload,
} from '../../scripts/lib/watchdog.mjs';
import { watchdogPaths } from '../src/lib/watchdog-state.js';
import { makeCertificate, daysFromNow } from './helpers/certificates.js';
import { contactsText, makeBox, phones, registrationsText } from './helpers/watchdog-box.js';

/**
 * The watchdog: what it checks, when it tells somebody, and how.
 *
 * Nothing used to tell anybody when the service broke. What can go wrong
 * with the thing that now does is worse than not having it in two ways: it
 * can cry wolf until its mail is filtered, or it can be broken itself and
 * say nothing. So the tests here are mostly about those two -- what is "not
 * checked" and never alerts, what takes two runs, what is said once -- and
 * about the script never being a failed unit of its own.
 *
 * The checks are run against what the commands print (the text is Asterisk's
 * and systemd's own), and the script itself is run whole against a server in
 * a directory (helpers/watchdog-box.js). How it gets onto a server, and what
 * the portal and the doctor show of it, is server/test/watchdog-install.test.js.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = new Date('2026-03-10T15:00:00Z');
const later = (ms) => new Date(NOW.getTime() + ms);
const unix = (date) => Math.floor(date.getTime() / 1000);

let dir;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-watchdog-'));
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

/**
 * A command runner that answers from a table: 'asterisk -rx pjsip show
 * contacts' -> what it printed. A command with no entry at all for its name
 * is a command that is not installed.
 */
const runner = (table) => (command, args = []) => {
  const key = `${command} ${args.join(' ')}`;
  const answer = (found) => ({ missing: false, timedOut: false, status: 0, stdout: '', stderr: '', ...(typeof found === 'string' ? { stdout: found } : found) });
  for (const [pattern, found] of Object.entries(table)) if (key.startsWith(pattern)) return answer(found);
  if (Object.keys(table).some((pattern) => pattern.split(' ')[0] === command)) return answer({ status: 1 });
  return { missing: true, timedOut: false, status: null, stdout: '', stderr: '' };
};
const unit = (props) => Object.entries(props).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
const ACTIVE = unit({ LoadState: 'loaded', ActiveState: 'active', Result: 'success' });
const STOPPED = unit({ LoadState: 'loaded', ActiveState: 'failed', Result: 'exit-code' });
const NO_UNIT = unit({ LoadState: 'not-found', ActiveState: 'inactive' });
// What a container's systemctl does: there, and able to ask nothing.
const NO_SYSTEMD = { 'systemctl show': { status: 1, stderr: 'Failed to connect to bus: Host is down' } };
const GARBAGE = '\u0000\u0001 %%% not what was asked for\n<html>502 Bad Gateway</html>\n';

/** Never alerts: the property every "cannot tell" has to have. */
const notChecked = (result, why) => {
  assert.equal(result.level, 'skip', `${why}: expected "not checked", got ${result.level} (${result.detail})`);
  assert.match(result.detail, /^not checked/);
};
/** What an alert must be able to say about anything it reports. */
const alertable = (result, level = 'fail') => {
  assert.equal(result.level, level, result.detail);
  for (const field of ['title', 'detail', 'impact', 'fix']) {
    assert.ok(result[field] && result[field].length > 10, `a ${level} needs ${field}: ${JSON.stringify(result)}`);
  }
};

describe('the portal', () => {
  const url = 'http://127.0.0.1:4000/api/health';
  const up = { ok: true, body: { ok: true, asterisk_driver: 'ami', asterisk_connected: true } };

  test('answering, with its service active: working', () => {
    const r = checkPortal({ health: up, url, run: runner({ 'systemctl show phonesystem.service': ACTIVE }) });
    assert.equal(r.level, 'ok');
    assert.equal(r.id, 'portal');
  });

  test('not answering is a failure that says what customers lose and what to run', () => {
    const r = checkPortal({ health: { ok: false, error: 'nothing is listening there' }, url, run: runner({ 'systemctl show phonesystem.service': STOPPED }) });
    alertable(r);
    assert.match(r.detail, /nothing is listening there/);
    assert.match(r.detail, /failed \(exit-code\)/);
    assert.match(r.impact, /sign in/);
    assert.match(r.fix, /^sudo systemctl status phonesystem/);
  });

  test('not answering is a failure with no systemctl to ask, too: the health check is the evidence', () => {
    alertable(checkPortal({ health: { ok: false, error: 'no answer in 5 seconds' }, url, run: runner({}) }));
    alertable(checkPortal({ health: { ok: false, error: 'it answered 502' }, url, run: runner(NO_SYSTEMD) }));
  });

  test('answering with no systemd to ask is still working', () => {
    assert.equal(checkPortal({ health: up, url, run: runner({}) }).level, 'ok');
    assert.equal(checkPortal({ health: up, url, run: runner(NO_SYSTEMD) }).level, 'ok');
    assert.equal(checkPortal({ health: up, url, run: runner({ 'systemctl show': GARBAGE }) }).level, 'ok');
  });

  test('answering while its service is stopped is a warning: somebody started it by hand', () => {
    alertable(checkPortal({ health: up, url, run: runner({ 'systemctl show phonesystem.service': STOPPED }) }), 'warn');
  });

  test('the health check: refused, an error page, garbage and a hang are each "not answering", never a throw', async () => {
    const answers = (status, body) => async () => ({ ok: status >= 200 && status < 300, status, json: async () => JSON.parse(body) });
    assert.deepEqual(await askHealth({ url, fetch: answers(200, '{"ok":true,"asterisk_driver":"ami"}') }), { ok: true, body: { ok: true, asterisk_driver: 'ami' } });
    assert.equal((await askHealth({ url, fetch: answers(502, '{}') })).error, 'it answered 502');
    assert.equal((await askHealth({ url, fetch: answers(200, GARBAGE) })).ok, false);
    assert.equal((await askHealth({ url, fetch: answers(200, '{"ok":false}') })).ok, false);
    const refused = async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    };
    assert.equal((await askHealth({ url, fetch: refused })).error, 'nothing is listening there');
    const hangs = (_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    // The timer behind a timeout does not hold the process open by itself;
    // a real request's socket does, and here this stands in for it.
    const socket = setTimeout(() => {}, 5000);
    try {
      assert.match((await askHealth({ url, fetch: hangs, timeoutMs: 50 })).error, /no answer in/);
    } finally {
      clearTimeout(socket);
    }
  });
});

describe("the portal's link to Asterisk", () => {
  const health = (body) => ({ ok: true, body: { ok: true, ...body } });

  test('connected is working, and lost is a failure', () => {
    assert.equal(checkManagerLink({ health: health({ asterisk_driver: 'ami', asterisk_connected: true }) }).level, 'ok');
    const lost = checkManagerLink({ health: health({ asterisk_driver: 'ami', asterisk_connected: false }) });
    alertable(lost);
    assert.match(lost.impact, /call history/);
  });

  test('a simulated switch, a portal that does not say, and a portal that is down are all "not checked"', () => {
    notChecked(checkManagerLink({ health: health({ asterisk_driver: 'mock', asterisk_connected: true }) }), 'simulated');
    // A portal from before this change: it says nothing, which is not "down".
    notChecked(checkManagerLink({ health: health({ asterisk_driver: 'ami' }) }), 'an older portal');
    notChecked(checkManagerLink({ health: health({ asterisk_driver: 'ami', asterisk_connected: null }) }), 'a cluster follower');
    notChecked(checkManagerLink({ health: health({ asterisk_driver: 'ami', asterisk_connected: 'no' }) }), 'garbage');
    // Reported once, by the portal check, not twice.
    notChecked(checkManagerLink({ health: { ok: false, error: 'nothing is listening there' } }), 'the portal is down');
  });
});

describe('Asterisk', () => {
  const UP = 'System uptime: 3605\nLast reload: 12\n';
  const REFUSED = { status: 1, stderr: 'Unable to connect to remote asterisk (does /var/run/asterisk/asterisk.ctl exist?)' };

  test('answering its console: working', () => {
    assert.equal(checkAsterisk({ run: runner({ 'asterisk -rx core show uptime seconds': UP }) }).level, 'ok');
  });

  test('no asterisk command on the machine: not checked', () => {
    notChecked(checkAsterisk({ run: runner({}) }), 'no binary');
    notChecked(checkAsterisk({ run: runner({ 'systemctl show': ACTIVE }) }), 'no binary, systemd there');
  });

  test('not answering its console is a failure: no calls at all', () => {
    const r = checkAsterisk({ run: runner({ 'asterisk -rx': REFUSED, 'systemctl show asterisk.service': STOPPED }) });
    alertable(r);
    assert.equal(r.title, 'Asterisk is not running');
    assert.match(r.impact, /No phone can make or receive a call/);
    // And with no systemd to say so, as root, the console is the evidence.
    alertable(checkAsterisk({ run: runner({ 'asterisk -rx': REFUSED }), isRoot: true }));
  });

  test('somebody who is not root cannot ask, and that is "not checked" -- unless systemd says it is stopped', () => {
    notChecked(checkAsterisk({ run: runner({ 'asterisk -rx': REFUSED, 'systemctl show asterisk.service': ACTIVE }), isRoot: false }), 'not root');
    notChecked(checkAsterisk({ run: runner({ 'asterisk -rx': REFUSED }), isRoot: false }), 'not root, no systemd');
    alertable(checkAsterisk({ run: runner({ 'asterisk -rx': REFUSED, 'systemctl show asterisk.service': STOPPED }), isRoot: false }));
  });

  test('a console that hangs is "not answering", and garbage is "not checked"', () => {
    const hung = checkAsterisk({ run: runner({ 'asterisk -rx': { timedOut: true, status: null } }) });
    alertable(hung);
    assert.equal(hung.title, 'Asterisk is not answering');
    notChecked(checkAsterisk({ run: runner({ 'asterisk -rx': GARBAGE }) }), 'garbage');
  });
});

describe('the carrier trunk', () => {
  const trunk = { aor: 'trunk-1', uri: 'sip:sip.telnyx.com:5060' };
  const run = ({ registrations = [{ name: 'trunk-1-reg' }], contacts = [trunk, ...phones(3)] } = {}) => runner({
    'asterisk -rx pjsip show registrations': typeof registrations === 'string' ? registrations : registrationsText(registrations),
    'asterisk -rx pjsip show contacts': typeof contacts === 'string' ? contacts : contactsText(contacts),
  });

  test('registered and answering: working', () => {
    const r = checkTrunks({ run: run() });
    assert.equal(r.level, 'ok', r.detail);
    assert.match(r.detail, /1 registration/);
  });

  test('a registration the carrier rejected is a failure that names it', () => {
    const r = checkTrunks({ run: run({ registrations: [{ name: 'trunk-1-reg', status: 'Rejected' }] }) });
    alertable(r);
    assert.equal(r.title, 'The carrier trunk is down');
    assert.match(r.detail, /trunk-1-reg .* is Rejected: the carrier refused the username and password/);
    assert.match(r.impact, /outside numbers/);
    assert.match(r.fix, /^sudo asterisk -rx "pjsip show registrations"/);
  });

  test('a carrier that stopped answering is a failure, on a trunk that does not register as well', () => {
    const r = checkTrunks({ run: run({ registrations: 'No objects found.\n', contacts: [{ ...trunk, status: 'Unavail' }, ...phones(3)] }) });
    alertable(r);
    assert.match(r.detail, /trunk-1 .* is not answering/);
  });

  test('the road kept for 911 not answering is said as that, not as "the trunk is down"', () => {
    const r = checkTrunks({ run: run({ contacts: [trunk, { aor: 'telnyx-emergency-aor', uri: 'sip:sip.telnyx.com:5060', status: 'Unavail' }] }) });
    alertable(r);
    assert.equal(r.title, 'The emergency route to the carrier is not answering');
    assert.match(r.impact, /911/);
  });

  test('a phone that is unreachable is not the carrier', () => {
    const r = checkTrunks({ run: run({ contacts: [trunk, { aor: 't1-1001', status: 'Unavail' }] }) });
    assert.equal(r.level, 'ok', r.detail);
  });

  test('one customer\'s own trunk that WATCHDOG_IGNORE names is said, and is not a failure; the platform\'s still is', () => {
    const byo = { aor: 'trunk-7', uri: 'sip:sip.other-carrier.test:5060', status: 'Unavail' };
    const registrations = [{ name: 'trunk-1-reg' }, { name: 'trunk-7-reg', status: 'Rejected' }];
    // Without the setting it is the failure the reviewer saw, for good.
    alertable(checkTrunks({ run: run({ registrations, contacts: [trunk, byo] }) }));
    const left = checkTrunks({ run: run({ registrations, contacts: [trunk, byo] }), ignore: ['trunk-7'] });
    assert.equal(left.level, 'ok', left.detail);
    assert.match(left.detail, /1 registration with the carrier in place, 1 carrier address answering/);
    assert.match(left.detail, /trunk-7-reg is Rejected; trunk-7 is not answering, which WATCHDOG_IGNORE says to leave alone/);
    // The platform's own trunk dropping is still a failure, with the other said beside it.
    const both = checkTrunks({ run: run({ registrations: [{ name: 'trunk-1-reg', status: 'Rejected' }, registrations[1]], contacts: [trunk, byo] }), ignore: ['trunk-7'] });
    alertable(both);
    assert.match(both.detail, /^trunk-1-reg .* is Rejected/);
    assert.doesNotMatch(both.detail.split('(')[0], /trunk-7/);
    // trunk-1 is not trunk-10.
    alertable(checkTrunks({ run: run({ registrations: [{ name: 'trunk-10-reg', status: 'Rejected' }], contacts: [] }), ignore: ['trunk-1'] }));
  });

  test('Asterisk down or not asked: not checked, because that is already reported', () => {
    notChecked(checkTrunks({ run: run(), asterisk: 'fail' }), 'asterisk down');
    notChecked(checkTrunks({ run: run(), asterisk: 'skip' }), 'asterisk not asked');
    notChecked(checkTrunks({ run: runner({}) }), 'no binary');
  });

  test('no trunk loaded, and garbage, are "not checked"', () => {
    notChecked(checkTrunks({ run: run({ registrations: 'No objects found.\n', contacts: phones(2) }) }), 'no trunk');
    notChecked(checkTrunks({ run: run({ registrations: GARBAGE, contacts: GARBAGE }) }), 'garbage');
    notChecked(checkTrunks({ run: run({ registrations: '', contacts: '' }) }), 'nothing printed');
  });

  test('Asterisk up with no SIP module is a failure of its own', () => {
    const none = 'No such command \'pjsip show contacts\' (type \'core show help pjsip show\' for other possible commands)\n';
    const r = checkTrunks({ run: run({ registrations: none.replace('contacts', 'registrations'), contacts: none }) });
    alertable(r);
    assert.match(r.title, /no SIP loaded/);
  });
});

describe('a phone of an account with the word emergency in its name', () => {
  test('switched off at night, it is not the 911 route being down', () => {
    const r = checkTrunks({
      run: runner({
        'asterisk -rx pjsip show contacts': contactsText([{ aor: 'trunk-1', uri: 'sip:sip.telnyx.com:5060' }, { aor: 'emergency-vet-clinic-1001', status: 'Unavail' }]),
        'asterisk -rx pjsip show registrations': 'No objects found.\n',
      }),
    });
    assert.equal(r.level, 'ok', JSON.stringify(r));
  });
});

describe('registered phones', () => {
  const run = (contacts) => runner({ 'asterisk -rx pjsip show contacts': typeof contacts === 'string' ? contacts : contactsText(contacts) });

  test('counts phones and apps: not the carrier, not the AI agent, not what is unreachable', () => {
    assert.equal(countPhones(contactsText([
      { aor: 'trunk-1', uri: 'sip:sip.telnyx.com:5060' },
      { aor: 'telnyx-emergency-aor', uri: 'sip:sip.telnyx.com:5060' },
      { aor: 'ai-agent', uri: 'sip:127.0.0.1:5080' },
      { aor: 't1-1001' }, { aor: 't1-1002', status: 'NonQual' }, { aor: 't1-1003', status: 'Unavail' },
    ])), 2);
    assert.equal(countPhones(contactsText([{ aor: 'emergency-vet-clinic-1001' }])), 1, 'the word in an account’s name does not make its phones the carrier’s');
    assert.equal(countPhones('No objects found.\n'), 0);
    assert.equal(countPhones(GARBAGE), 0);
  });

  test('the first run only remembers; a small change is nothing', () => {
    const first = checkPhones({ run: run(phones(10)), memory: {}, now: NOW });
    assert.equal(first.result.level, 'ok');
    assert.deepEqual(first.memory, { baseline: 10, droppedAt: null });
    const second = checkPhones({ run: run(phones(6)), memory: first.memory, now: later(5 * MINUTE) });
    assert.equal(second.result.level, 'ok', 'six of ten is not "more than half gone"');
    assert.equal(second.memory.baseline, 6);
  });

  test('falling by more than half between runs is a failure, and stays one while it lasts', () => {
    const dropped = checkPhones({ run: run(phones(4)), memory: { baseline: 10, droppedAt: null }, now: NOW });
    alertable(dropped.result);
    assert.match(dropped.result.detail, /only 4 .* there were 10/);
    // The number it fell from is kept, or the second run would compare four
    // with four and call it recovered -- before anybody had been told.
    assert.equal(dropped.memory.baseline, 10);
    const still = checkPhones({ run: run(phones(4)), memory: dropped.memory, now: later(5 * MINUTE) });
    assert.equal(still.result.level, 'fail');
    const back = checkPhones({ run: run(phones(9)), memory: still.memory, now: later(10 * MINUTE) });
    assert.equal(back.result.level, 'ok');
    assert.deepEqual(back.memory, { baseline: 9, droppedAt: null });
  });

  test('falling to zero is a failure', () => {
    const r = checkPhones({ run: run('No objects found.\n'), memory: { baseline: 12, droppedAt: null }, now: NOW });
    alertable(r.result);
    assert.equal(r.result.title, 'No phone is registered');
  });

  test('a handful of phones coming and going is not an alarm', () => {
    for (const [before_, now_] of [[4, 0], [3, 1], [2, 0], [0, 0]]) {
      const r = checkPhones({ run: run(phones(now_)), memory: { baseline: before_, droppedAt: null }, now: NOW });
      assert.equal(r.result.level, 'ok', `${before_} -> ${now_}`);
    }
  });

  test('a drop that has lasted a day is the new normal; none at all never is', () => {
    const memory = { baseline: 20, droppedAt: NOW.toISOString() };
    assert.equal(checkPhones({ run: run(phones(6)), memory, now: later(23 * HOUR) }).result.level, 'fail');
    const accepted = checkPhones({ run: run(phones(6)), memory, now: later(25 * HOUR) });
    assert.equal(accepted.result.level, 'ok');
    assert.equal(accepted.memory.baseline, 6);
    assert.equal(checkPhones({ run: run('No objects found.\n'), memory, now: later(25 * HOUR) }).result.level, 'fail');
  });

  test('what cannot be asked is "not checked" and forgets nothing', () => {
    const memory = { baseline: 10, droppedAt: null };
    for (const [why, r] of [
      ['asterisk down', checkPhones({ run: run(phones(0)), asterisk: 'fail', memory, now: NOW })],
      ['no binary', checkPhones({ run: runner({}), memory, now: NOW })],
      ['garbage', checkPhones({ run: run(GARBAGE), memory, now: NOW })],
      ['nothing printed', checkPhones({ run: run(''), memory, now: NOW })],
    ]) {
      notChecked(r.result, why);
      assert.deepEqual(r.memory, memory, why);
    }
  });

  test('memory that is not what was written is started again, not believed', () => {
    for (const memory of [{ baseline: 'lots' }, { baseline: -4 }, { baseline: 10, droppedAt: 'yesterday' }, null, 7]) {
      const r = phonesVerdict({ count: 8, memory: memory ?? undefined, now: NOW });
      assert.equal(r.result.level, 'ok', JSON.stringify(memory));
    }
  });
});

describe('disk space', () => {
  const GB = 1024 ** 3;
  const places = [
    { label: 'the database', path: '/opt/phonesystem/data' },
    { label: 'call recordings', path: '/var/spool/asterisk/monitor' },
    { label: 'the logs', path: '/var/log' },
  ];
  const disks = (table) => (target) => table[target] ?? table['*'];

  test('the thresholds are the documented ones', () => {
    assert.deepEqual([DISK.warnPercent, DISK.failPercent], [15, 7]);
  });

  test('plenty free: working, and one filesystem is said once however many things are on it', () => {
    const r = checkDisk({ places, statfs: disks({ '*': { id: 'a', free: 40 * GB, total: 100 * GB } }) });
    assert.equal(r.level, 'ok');
    assert.equal(r.detail.match(/free of/g).length, 1);
    assert.match(r.detail, /the database, call recordings, the logs/);
  });

  test('under 15% free is a warning and under 7% a failure, naming the filesystem that is short', () => {
    const warn = checkDisk({ places, statfs: disks({ '*': { id: 'a', free: 40 * GB, total: 100 * GB }, '/var/log': { id: 'b', free: 6 * GB, total: 50 * GB } }) });
    alertable(warn, 'warn');
    assert.match(warn.detail, /the logs/);
    assert.doesNotMatch(warn.detail, /the database/);
    assert.match(warn.fix, /^df -h \/var\/log/);
    const fail = checkDisk({ places, statfs: disks({ '*': { id: 'a', free: 3 * GB, total: 50 * GB } }) });
    alertable(fail);
    assert.match(fail.impact, /voicemail/);
  });

  test('a small disk is broken under 1 GB whatever the percentage, and a huge one is not at 5%', () => {
    assert.equal(checkDisk({ places, statfs: disks({ '*': { id: 'a', free: 0.8 * GB, total: 4 * GB } }) }).level, 'fail');
    // 5% of 2 TB is 100 GB: nobody should be woken for that.
    assert.equal(checkDisk({ places, statfs: disks({ '*': { id: 'a', free: 102 * GB, total: 2048 * GB } }) }).level, 'ok');
    assert.equal(checkDisk({ places, statfs: disks({ '*': { id: 'a', free: 30 * GB, total: 1024 * GB } }) }).level, 'warn');
  });

  test('a directory that is not there is left out, and none at all is "not checked"', () => {
    const some = checkDisk({ places, statfs: (target) => {
      if (target !== '/var/log') throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      return { id: 'b', free: 30 * GB, total: 50 * GB };
    } });
    assert.equal(some.level, 'ok');
    notChecked(checkDisk({ places, statfs: () => null }), 'nothing answers');
    notChecked(checkDisk({ places, statfs: () => ({ id: 'x', free: NaN, total: 0 }) }), 'garbage');
  });

  test('the real thing answers for a directory that exists', () => {
    const r = checkDisk({ places: [{ label: 'the test directory', path: dir }, { label: 'nowhere', path: path.join(dir, 'not', 'made', 'yet') }] });
    assert.ok(['ok', 'warn', 'fail'].includes(r.level), r.detail);
  });
});

describe('certificates', () => {
  const endpoints = [
    { what: "the switch's certificate, as apps are given it", host: '127.0.0.1', port: 8089, servername: 'sip.example.test', who: 'switch' },
    { what: "the portal's certificate (portal.example.test)", host: '127.0.0.1', port: 443, servername: 'portal.example.test', who: 'portal' },
  ];
  const cert = (days, names = ['sip.example.test', 'portal.example.test']) => {
    const x509 = { checkHost: (host) => (names.includes(host) ? host : undefined) };
    return { cert: { notBefore: later(-30 * DAY), notAfter: later(days * DAY + HOUR), names, x509 } };
  };
  const served = (table) => async ({ port }) => table[port] ?? { error: 'nothing is listening' };

  test('the thresholds are the documented ones', () => {
    assert.deepEqual(CERTIFICATE, { warnDays: 21, failDays: 7 });
  });

  test('good for months: working', async () => {
    const r = await checkCertificates({ endpoints, served: served({ 8089: cert(60), 443: cert(60) }), now: NOW });
    assert.equal(r.level, 'ok', r.detail);
  });

  test('under 21 days is a warning, under 7 a failure, and run out says so', async () => {
    const warn = await checkCertificates({ endpoints, served: served({ 8089: cert(20), 443: cert(60) }), now: NOW });
    alertable(warn, 'warn');
    assert.equal(warn.title, 'A certificate runs out in 20 days');
    assert.match(warn.impact, /Registering/);
    assert.doesNotMatch(warn.detail, /portal/);
    const fail = await checkCertificates({ endpoints, served: served({ 8089: cert(60), 443: cert(6) }), now: NOW });
    alertable(fail);
    assert.match(fail.impact, /portal/);
    const gone = await checkCertificates({ endpoints, served: served({ 8089: cert(-3), 443: cert(60) }), now: NOW });
    alertable(gone);
    assert.equal(gone.title, 'A certificate has run out');
    assert.match(gone.detail, /RAN OUT/);
    assert.equal((await checkCertificates({ endpoints, served: served({ 8089: cert(21), 443: cert(22) }), now: NOW })).level, 'ok');
  });

  test('nothing listening, a reader that throws, and no TLS at all are "not checked"', async () => {
    notChecked(await checkCertificates({ endpoints, served: served({}), now: NOW }), 'nothing listening');
    notChecked(await checkCertificates({ endpoints, served: async () => {
      throw new Error('socket hang up');
    }, now: NOW }), 'a throw');
    notChecked(await checkCertificates({ endpoints, served: async () => GARBAGE, now: NOW }), 'garbage');
    notChecked(await checkCertificates({ endpoints: [], now: NOW }), 'no TLS');
  });

  test('another site on port 443 is not the portal, so its certificate is not ours to report', async () => {
    const r = await checkCertificates({ endpoints, served: served({ 443: cert(2, ['somebody-else.example.test']) }), now: NOW });
    notChecked(r, 'another name');
  });

  test('where to look comes from what the switch and the portal are set to', () => {
    const none = certificateEndpoints({ httpConf: null, registrarHost: 'sip.example.test', portal: null });
    assert.deepEqual(none, []);
    const all = certificateEndpoints({
      httpConf: '[general]\nenabled=yes\ntlsenable=yes\ntlsbindaddr=0.0.0.0:8089\n',
      registrarHost: 'sip.example.test', sipTlsPort: 5061, portal: { host: 'portal.example.test', port: 443 },
    });
    assert.deepEqual(all.map((e) => [e.who, e.port, e.servername]), [
      ['switch', 8089, 'sip.example.test'], ['switch', 5061, 'sip.example.test'], ['portal', 443, 'portal.example.test'],
    ]);
  });

  test('a real certificate handed out on a real port is read, and one about to run out is reported', async () => {
    const tls = makeCertificate(path.join(dir, 'tls-soon'), { names: ['portal.example.test'], until: daysFromNow(4) });
    const server = https.createServer({ cert: tls, key: fs.readFileSync(path.join(dir, 'tls-soon', 'privkey.pem')) }, (_req, res) => res.end('ok'));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const r = await checkCertificates({
        endpoints: [{ what: "the portal's certificate (portal.example.test)", host: '127.0.0.1', port: server.address().port, servername: 'portal.example.test', who: 'portal' }],
      });
      alertable(r);
      assert.match(r.title, /A certificate runs out in [34] days/);
    } finally {
      server.close();
    }
  });
});

describe('the sync', () => {
  const timer = (props) => unit({ LoadState: 'loaded', ActiveState: 'active', UnitFileState: 'enabled', LastTriggerUSec: `@${unix(NOW) - 40}`, ...props });
  const run = ({ timerText = timer({}), service = unit({ Result: 'success', ActiveState: 'inactive' }) } = {}) => runner({
    'systemctl show phonesystem-sync.timer': timerText,
    'systemctl show phonesystem-sync.service': service,
  });

  test('running, recent and successful: working', () => {
    const r = checkSync({ run: run(), now: NOW });
    assert.equal(r.level, 'ok', r.detail);
  });

  test('a timer that is switched off is a failure', () => {
    const r = checkSync({ run: run({ timerText: timer({ ActiveState: 'inactive', UnitFileState: 'disabled' }) }), now: NOW });
    alertable(r);
    assert.match(r.fix, /enable --now phonesystem-sync\.timer/);
    assert.match(r.impact, /not reaching the phones/);
  });

  test('a last run that failed is a failure', () => {
    const r = checkSync({ run: run({ service: unit({ Result: 'exit-code', ActiveState: 'failed' }) }), now: NOW });
    alertable(r);
    assert.match(r.detail, /exit-code/);
  });

  test('a timer that says it is active and has not fired for ten minutes is a failure', () => {
    const r = checkSync({ run: run({ timerText: timer({ LastTriggerUSec: `@${unix(NOW) - 45 * 60}` }) }), now: NOW });
    alertable(r);
    assert.match(r.detail, /45 minutes/);
  });

  test('no systemd, no timer and garbage are "not checked"; a time it cannot read is not a failure', () => {
    notChecked(checkSync({ run: runner({}), now: NOW }), 'no systemctl');
    notChecked(checkSync({ run: runner(NO_SYSTEMD), now: NOW }), 'no systemd');
    notChecked(checkSync({ run: run({ timerText: NO_UNIT }), now: NOW }), 'no timer');
    notChecked(checkSync({ run: runner({ 'systemctl show': GARBAGE }), now: NOW }), 'garbage');
    // An older systemd prints the time in words. Not read, and not alarmed about.
    assert.equal(checkSync({ run: run({ timerText: timer({ LastTriggerUSec: 'Tue 2026-03-10 14:59:20 UTC' }) }), now: NOW }).level, 'ok');
    assert.equal(checkSync({ run: run({ timerText: timer({ LastTriggerUSec: 'n/a' }) }), now: NOW }).level, 'ok');
  });
});

describe('backups', () => {
  const statusFile = '/var/lib/phonesystem/backup-status.json';
  const status = (s) => () => ({ state: 'ok', status: s });
  const good = (agoMs) => ({ at: later(-agoMs).toISOString(), file: '/var/backups/phonesystem/x.tar.gz', bytes: 1 });

  test('a good one last night: working', () => {
    assert.equal(checkBackups({ statusFile, now: NOW, read: status({ ok: true, lastGood: good(11 * HOUR) }) }).level, 'ok');
  });

  test('the last good one more than two days old is a failure, with why the last run failed', () => {
    const r = checkBackups({ statusFile, now: NOW, read: status({ ok: false, error: 'No space left on device', lastGood: good(3 * DAY) }) });
    alertable(r);
    assert.equal(r.title, 'The backups have stopped');
    assert.match(r.detail, /3 days old/);
    assert.match(r.detail, /No space left on device/);
    assert.match(r.fix, /^sudo systemctl start phonesystem-backup/);
  });

  test('last night refused or failed, with a recent good one, is a warning', () => {
    const refused = checkBackups({ statusFile, now: NOW, read: status({ ok: false, refused: true, error: 'it would leave less than 2 GB free', lastGood: good(30 * HOUR) }) });
    alertable(refused, 'warn');
    assert.match(refused.detail, /was refused/);
    const failed = checkBackups({ statusFile, now: NOW, read: status({ ok: false, error: 'rsync: connection refused', lastGood: good(30 * HOUR) }) });
    alertable(failed, 'warn');
    assert.match(failed.detail, /failed: rsync/);
  });

  test('runs and never a good one is a failure', () => {
    alertable(checkBackups({ statusFile, now: NOW, read: status({ ok: false, error: 'the database could not be read' }) }));
  });

  test('no status yet: not checked on the day it was installed, a failure two days later', () => {
    const timerFile = path.join(dir, 'phonesystem-backup.timer');
    fs.writeFileSync(timerFile, '[Timer]\n');
    const missing = () => ({ state: 'missing', status: null });
    assert.equal(checkBackups({ statusFile, timerFile, now: new Date(), read: missing }).level, 'skip');
    alertable(checkBackups({ statusFile, timerFile, now: new Date(Date.now() + 3 * DAY), read: missing }));
    // No backup installed at all is the doctor's to say, not an alert every six hours.
    notChecked(checkBackups({ statusFile, timerFile: path.join(dir, 'no-such.timer'), now: NOW, read: missing }), 'not installed');
  });

  test('a backup timer somebody switched off is their decision: "not checked", never "the backups have stopped"', () => {
    const stale = status({ ok: true, lastGood: good(9 * DAY) });
    const timer = (props) => runner({ 'systemctl show phonesystem-backup.timer': unit({ LoadState: 'loaded', ...props }) });
    for (const props of [{ UnitFileState: 'disabled', ActiveState: 'inactive' }, { UnitFileState: 'masked', ActiveState: 'inactive' }, { UnitFileState: 'enabled', ActiveState: 'inactive' }]) {
      const r = checkBackups({ statusFile, now: NOW, read: stale, run: timer(props) });
      notChecked(r, JSON.stringify(props));
      assert.match(r.detail, /switched off/);
      assert.match(r.detail, /sudo systemctl enable --now phonesystem-backup\.timer/);
    }
    // Never taken one, timer off: the same.
    const timerFile = path.join(dir, 'phonesystem-backup-off.timer');
    fs.writeFileSync(timerFile, '[Timer]\n');
    notChecked(checkBackups({ statusFile, timerFile, now: new Date(Date.now() + 3 * DAY), read: () => ({ state: 'missing', status: null }), run: timer({ UnitFileState: 'disabled', ActiveState: 'inactive' }) }), 'never, off');
    // Switched on, or a systemd that cannot say, or one that has no such timer: the status file decides, as before.
    for (const run of [timer({ UnitFileState: 'enabled', ActiveState: 'active' }), timer({ UnitFileState: 'enabled', ActiveState: 'failed' }), runner(NO_SYSTEMD), runner({}), runner({ 'systemctl show': NO_UNIT }), runner({ 'systemctl show': GARBAGE })]) {
      const r = checkBackups({ statusFile, now: NOW, read: stale, run });
      alertable(r);
      assert.equal(r.title, 'The backups have stopped');
    }
  });

  test('a status file that cannot be read or understood is "not checked"', () => {
    notChecked(checkBackups({ statusFile, now: NOW, read: () => ({ state: 'unreadable', status: null }) }), 'unreadable');
    notChecked(checkBackups({ statusFile, now: NOW, read: () => ({ state: 'invalid', status: null }) }), 'garbage');
    const garbage = path.join(dir, 'backup-status-garbage.json');
    fs.writeFileSync(garbage, GARBAGE);
    notChecked(checkBackups({ statusFile: garbage, now: NOW }), 'garbage on disk');
  });
});

describe('fail2ban', () => {
  const JAILS = 'Status\n|- Number of jail:\t2\n`- Jail list:\tphonesystem-asterisk, sshd\n';
  const DOWN = { status: 255, stderr: 'ERROR Failed to access socket path: /var/run/fail2ban/fail2ban.sock. Is fail2ban running?' };

  test('running with the SIP jail: working', () => {
    const r = checkFail2ban({ run: runner({ 'systemctl show fail2ban.service': ACTIVE, 'fail2ban-client status': JAILS }), ourJail: true });
    assert.equal(r.level, 'ok', r.detail);
    assert.match(r.detail, /phonesystem-asterisk/);
  });

  test('stopped is a failure', () => {
    const r = checkFail2ban({ run: runner({ 'systemctl show fail2ban.service': STOPPED, 'fail2ban-client status': DOWN }), ourJail: true });
    alertable(r);
    assert.match(r.impact, /guess SIP passwords/);
    alertable(checkFail2ban({ run: runner({ 'fail2ban-client status': DOWN }), isRoot: true }));
  });

  test('running without the jail that watches the switch is a failure -- only where that jail is installed', () => {
    const run = runner({ 'systemctl show fail2ban.service': ACTIVE, 'fail2ban-client status': 'Status\n|- Number of jail:\t1\n`- Jail list:\tsshd\n' });
    const r = checkFail2ban({ run, ourJail: true });
    alertable(r);
    assert.equal(r.title, 'The SIP jail is not running');
    assert.equal(checkFail2ban({ run, ourJail: false }).level, 'ok');
  });

  test('not installed, not root, and nothing to ask are "not checked"; garbage is not a failure', () => {
    notChecked(checkFail2ban({ run: runner({}) }), 'nothing to ask');
    notChecked(checkFail2ban({ run: runner({ 'systemctl show fail2ban.service': NO_UNIT }) }), 'not installed');
    notChecked(checkFail2ban({ run: runner({ 'fail2ban-client status': DOWN }), isRoot: false }), 'not root');
    assert.equal(checkFail2ban({ run: runner({ 'systemctl show fail2ban.service': ACTIVE, 'fail2ban-client status': GARBAGE }), ourJail: true }).level, 'ok');
    assert.notEqual(checkFail2ban({ run: runner({ 'systemctl show': GARBAGE, 'fail2ban-client status': GARBAGE }), isRoot: false }).level, 'fail');
  });
});

// ------------------------------------------------------------- alerting ---

describe('when somebody is told', () => {
  const trunkDown = { id: 'trunks', name: 'The carrier trunk', level: 'fail', title: 'The carrier trunk is down', detail: 'trunk-1-reg is Rejected', impact: 'No outside calls.', fix: 'sudo asterisk -rx "pjsip show registrations"' };
  const trunkUp = { id: 'trunks', name: 'The carrier trunk', level: 'ok', detail: '1 registration in place' };
  const diskWarn = { id: 'disk', name: 'Disk space', level: 'warn', title: 'The disk is filling up', detail: '6 GB free', impact: 'Nothing yet.', fix: 'df -h /var/log' };
  const diskFail = { ...diskWarn, level: 'fail', title: 'The disk is almost full' };
  const diskOk = { id: 'disk', name: 'Disk space', level: 'ok', detail: '40 GB free' };
  const notAsked = { id: 'trunks', name: 'The carrier trunk', level: 'skip', detail: 'not checked: Asterisk could not be asked' };

  /** Runs every five minutes from NOW, one list of results per run. Returns what each run would send. */
  const simulate = (runs, { deliverable = true, everyMs = 5 * MINUTE, ignore = [] } = {}) => {
    let open = {};
    let flaps = {};
    return runs.map((results, i) => {
      const now = later(i * everyMs);
      const step = advance({ open, results, now, flaps, ignore, deliverable: typeof deliverable === 'function' ? deliverable(i) : deliverable });
      open = step.open;
      flaps = step.flaps;
      const message = composeMessage({ notify: step.notify, host: 'pbx1', brand: 'Skyway', now });
      return { message, kind: message?.kind ?? null, notify: step.notify, open, flaps };
    });
  };
  const kinds = (sent) => sent.map((s) => s.kind);

  test('two runs in a row, as documented', () => assert.equal(ALERT_AFTER_RUNS, 2));

  test('one bad run tells nobody; the second tells them, once', () => {
    const sent = simulate([[trunkUp], [trunkDown], [trunkDown], [trunkDown], [trunkDown]]);
    assert.deepEqual(kinds(sent), [null, null, 'problem', null, null]);
    assert.match(sent[2].message.subject, /^\[Skyway\] PROBLEM: The carrier trunk is down \(pbx1\)$/);
  });

  test('a blip -- wrong once, right the next run -- is never mentioned', () => {
    const sent = simulate([[trunkDown], [trunkUp], [trunkDown], [trunkUp], [trunkUp]]);
    assert.deepEqual(kinds(sent), [null, null, null, null, null]);
  });

  test('a reminder every six hours while it stays wrong, and not before', () => {
    assert.equal(REMIND_AFTER_MS, 6 * HOUR);
    // An hour between runs, to keep the list short: told at hour 1.
    const sent = simulate(Array.from({ length: 16 }, () => [trunkDown]), { everyMs: HOUR });
    assert.deepEqual(kinds(sent), [null, 'problem', null, null, null, null, null, 'reminder', null, null, null, null, null, 'reminder', null, null]);
    assert.match(sent[7].message.subject, /STILL WRONG: The carrier trunk is down/);
    assert.match(sent[7].message.text, /Since: .*\(7 hours ago\)/);
  });

  test('one "recovered" when it passes, and then nothing', () => {
    const sent = simulate([[trunkDown], [trunkDown], [trunkDown], [trunkUp], [trunkUp], [trunkUp]]);
    assert.deepEqual(kinds(sent), [null, 'problem', null, 'recovered', null, null]);
    assert.match(sent[3].message.subject, /^\[Skyway\] RECOVERED: The carrier trunk \(pbx1\)$/);
    assert.match(sent[3].message.text, /WORKING AGAIN/);
    assert.match(sent[3].message.text, /It lasted: +15 minutes/);
    assert.deepEqual(sent[3].open, {}, 'nothing is left open once it has recovered');
  });

  test('what recovered before anybody was told is not announced as recovered', () => {
    const sent = simulate([[trunkDown], [trunkUp]]);
    assert.deepEqual(kinds(sent), [null, null]);
  });

  test('breaking again after recovering starts over: two runs, then told', () => {
    const sent = simulate([[trunkDown], [trunkDown], [trunkUp], [trunkDown], [trunkDown]]);
    assert.deepEqual(kinds(sent), [null, 'problem', 'recovered', null, 'problem']);
  });

  test('several findings travel in one message', () => {
    const sent = simulate([[trunkDown, diskWarn], [trunkDown, diskWarn]]);
    assert.deepEqual(kinds(sent), [null, 'problem']);
    const { message } = sent[1];
    assert.match(message.subject, /PROBLEM: The carrier trunk is down, and 1 more/);
    assert.match(message.text, /2 THINGS ARE WRONG/);
    assert.match(message.text, /The disk is filling up {2}\(a warning: not broken yet\)/);
    assert.equal(message.problems.length, 2);
  });

  test('a second thing breaking later gets its own two runs, and its message mentions what is still wrong', () => {
    const sent = simulate([[trunkDown, diskOk], [trunkDown, diskOk], [trunkDown, diskWarn], [trunkDown, diskWarn], [trunkDown, diskWarn]]);
    assert.deepEqual(kinds(sent), [null, 'problem', null, 'problem', null]);
    assert.match(sent[3].message.subject, /PROBLEM: The disk is filling up \(pbx1\)/);
    assert.match(sent[3].message.text, /ALSO STILL WRONG \(reported earlier\)\n\n- {2}The carrier trunk is down/);
  });

  test('a warning that becomes a failure is told again, at once', () => {
    const sent = simulate([[diskWarn], [diskWarn], [diskWarn], [diskFail], [diskFail]]);
    assert.deepEqual(kinds(sent), [null, 'problem', null, 'problem', null]);
    assert.match(sent[3].message.text, /reported earlier as a warning\. It is now a failure/);
    // And a failure easing to a warning is not news.
    assert.deepEqual(kinds(simulate([[diskFail], [diskFail], [diskWarn], [diskWarn]])), [null, 'problem', null, null]);
  });

  test('a check that cannot be made neither alerts nor counts as recovered', () => {
    assert.deepEqual(kinds(simulate([[notAsked], [notAsked], [notAsked]])), [null, null, null]);
    // Asterisk went down mid-outage: the trunk cannot be asked. It has not recovered.
    const sent = simulate([[trunkDown], [trunkDown], [notAsked], [notAsked], [trunkDown], [trunkUp]]);
    assert.deepEqual(kinds(sent), [null, 'problem', null, null, null, 'recovered']);
    // And being unable to ask does not count towards "two in a row".
    assert.deepEqual(kinds(simulate([[trunkDown], [notAsked], [notAsked]])), [null, null, null]);
  });

  test('with nowhere to send it, nobody is marked as told -- so the first run with an address tells them', () => {
    const sent = simulate([[trunkDown], [trunkDown], [trunkDown], [trunkDown]], { deliverable: (i) => i >= 3 });
    assert.equal(sent[1].open.trunks.alertedAt, null);
    assert.equal(sent[2].open.trunks.alertedAt, null);
    assert.ok(sent[3].open.trunks.alertedAt);
    assert.equal(sent[3].kind, 'problem');
  });

  test('every alert says what is wrong, since when, what customers are experiencing, and the first command to run', () => {
    const { message } = simulate([[trunkDown], [trunkDown]])[1];
    assert.match(message.text, /What is wrong: {2}trunk-1-reg is Rejected/);
    assert.match(message.text, /Since: {10}Tue, Mar 10, 3:00 PM UTC \(5 minutes ago\)/);
    assert.match(message.text, /For customers: {2}No outside calls\./);
    assert.match(message.text, /Run first: {6}sudo asterisk -rx "pjsip show registrations"/);
    // The text for a phone: short, and with the command.
    assert.ok(message.short.length <= 300);
    assert.match(message.short, /PROBLEM - The carrier trunk is down\. Run first: sudo asterisk -rx/);
  });

  test('times are said in the platform\'s time zone when it has one, and a bad one is not fatal', () => {
    const notify = advance({ open: { trunks: { since: NOW.toISOString(), runs: 1 } }, results: [trunkDown], now: later(5 * MINUTE) }).notify;
    assert.match(composeMessage({ notify, now: later(5 * MINUTE), timeZone: 'America/New_York' }).text, /11:00 AM E[DS]T/);
    assert.match(composeMessage({ notify, now: later(5 * MINUTE), timeZone: 'Mars/Olympus' }).text, /3:00 PM UTC/);
  });

  test('state from an earlier run that is not what was written does not throw', () => {
    for (const open of [{ trunks: null }, { trunks: 'down' }, { trunks: { runs: 'many', since: 'then', alertedAt: 'never' } }, []]) {
      const step = advance({ open, results: [trunkDown, diskOk], now: NOW });
      assert.ok(step.open.trunks.runs >= 1, JSON.stringify(open));
      composeMessage({ notify: step.notify, now: NOW });
    }
    for (const flaps of [null, 'x', [], { trunks: 'often' }, { trunks: [null, 4, 'then', later(DAY).toISOString()] }]) {
      const told = { trunks: { since: later(-HOUR).toISOString(), runs: 9, alertedAt: later(-HOUR).toISOString(), okSince: 'yesterday', bounces: 'lots' } };
      const step = advance({ open: told, results: [trunkUp], now: NOW, flaps });
      assert.equal(step.notify.recovered.length, 1, JSON.stringify(flaps));
      assert.deepEqual(step.flaps.trunks, [NOW.toISOString()]);
      composeMessage({ notify: step.notify, now: NOW });
      assert.equal(advance({ open: told, results: [trunkDown], now: NOW, flaps }).open.trunks.bounces, 0);
    }
  });

  // A check going wrong and right all day -- a carrier address that drops
  // out on a lossy line, phones that come and go -- used to use up the
  // day's 24 messages in three hours, and then nothing at all was sent, for
  // anything, until the day was up.
  const flapping = (cycles) => Array.from({ length: cycles }, () => [[trunkDown], [trunkDown], [trunkUp]]).flat();

  test('a check that flaps is told twice, then quietened: its "working again" waits until it stays working', () => {
    const sent = simulate([...flapping(6), ...Array.from({ length: 14 }, () => [trunkUp])]);
    // fail, fail, ok: twice through it is said as it happens.
    assert.deepEqual(kinds(sent.slice(0, 6)), [null, 'problem', 'recovered', null, 'problem', 'recovered']);
    // The third time it goes wrong is said; its coming right is not, nor
    // is anything after, while it keeps coming and going.
    assert.deepEqual(kinds(sent.slice(6, 18)), [null, 'problem', null, null, null, null, null, null, null, null, null, null]);
    assert.ok(sent[8].open.trunks.okSince, 'held, not forgotten: as far as anybody knows it is still wrong');
    assert.equal(sent[17].notify.held.length, 1);
    // It stays working from run 17: an hour later it is said, once, with how it went.
    const after = sent.slice(18).map((s) => s.kind);
    assert.deepEqual(after.filter(Boolean), ['recovered']);
    const back = sent.find((s, i) => i >= 18 && s.kind === 'recovered');
    assert.equal(sent.indexOf(back), 17 + 12, 'an hour (twelve runs) after it last came right');
    assert.match(back.message.text, /Working since: .*It had come and gone 2 times in the day before, so this waited until it had stayed working/);
    assert.deepEqual(back.open, {});
    assert.equal(sent.filter((s) => s.kind).length, 6, 'six messages for two hours of flapping, not twenty-four');
  });

  test('each further time in a day it waits twice as long, up to six hours', () => {
    assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 9].map(settleFor), [0, 0, HOUR, 2 * HOUR, 4 * HOUR, 6 * HOUR, 6 * HOUR, 6 * HOUR]);
    assert.equal(FLAP_RECOVERIES, 2);
    assert.equal(FLAP_SETTLE_MS, HOUR);
    // And a day after, it has stopped flapping: told as it happens again.
    const old = { trunks: [later(-25 * HOUR).toISOString(), later(-24.5 * HOUR).toISOString()] };
    const told = { trunks: { since: later(-HOUR).toISOString(), runs: 9, alertedAt: later(-HOUR).toISOString() } };
    assert.equal(advance({ open: told, results: [trunkUp], now: NOW, flaps: old }).notify.recovered.length, 1);
    const recent = { trunks: [later(-3 * HOUR).toISOString(), later(-2 * HOUR).toISOString()] };
    assert.equal(advance({ open: told, results: [trunkUp], now: NOW, flaps: recent }).notify.held.length, 1);
  });

  test('a flapping check that is held back is still in the reminders, said as on and off', () => {
    // Held, then wrong again: no new PROBLEM, and six hours on, a reminder that says how it has been.
    const runs = [...flapping(3), [trunkDown], [trunkUp], [trunkDown]];
    const quick = simulate(runs);
    assert.deepEqual(kinds(quick).filter(Boolean), ['problem', 'recovered', 'problem', 'recovered', 'problem']);
    const last = quick.at(-1).open.trunks;
    assert.equal(last.bounces, 2);
    const step = advance({ open: quick.at(-1).open, results: [trunkDown], now: later(7 * HOUR), flaps: quick.at(-1).flaps });
    const reminder = composeMessage({ notify: step.notify, now: later(7 * HOUR) });
    assert.equal(reminder.kind, 'reminder');
    assert.match(reminder.text, /On and off: +it has come right and gone wrong again 2 times since then/);
  });

  test('a flapping check never keeps something else from being told: Asterisk stopping still goes out at once', () => {
    const asteriskDown = { id: 'asterisk', name: 'Asterisk', level: 'fail', title: 'Asterisk is not running', detail: 'it does not answer', impact: 'No calls.', fix: 'sudo systemctl status asterisk' };
    const asteriskUp = { id: 'asterisk', name: 'Asterisk', level: 'ok', detail: 'running' };
    const runs = flapping(8).map((r, i) => [...r, i >= 20 ? asteriskDown : asteriskUp]);
    const sent = simulate(runs);
    const told = sent.findIndex((s) => s.message?.problems.some((p) => p.id === 'asterisk'));
    assert.equal(told, 21, 'on its second run wrong, as anything else');
    assert.match(sent[told].message.subject, /PROBLEM: Asterisk is not running/);
  });

  test('what WATCHDOG_IGNORE names is never told, and what was already told is let go without a "working again"', () => {
    assert.deepEqual(kinds(simulate([[trunkDown], [trunkDown], [trunkDown]], { ignore: ['trunks'] })), [null, null, null]);
    const sent = simulate([[trunkDown, diskOk], [trunkDown, diskOk], [trunkDown, diskOk]]);
    const step = advance({ open: sent[2].open, results: [trunkUp, diskOk], now: later(15 * MINUTE), ignore: ['trunks'] });
    assert.equal(composeMessage({ notify: step.notify, now: later(15 * MINUTE) }), null);
    assert.deepEqual(step.open, {});
    // The rest is told as ever.
    assert.deepEqual(kinds(simulate([[trunkDown, diskWarn], [trunkDown, diskWarn]], { ignore: ['trunks'] })), [null, 'problem']);
  });
});

// -------------------------------------------------------------- delivery ---

describe('delivery', () => {
  const message = { kind: 'problem', subject: '[Skyway] PROBLEM: The carrier trunk is down (pbx1)', text: 'body', short: 'short', problems: [], recovered: [] };
  const route = (send) => ({ configured: true, send });

  test('each route that is set gets it; one failing does not stop the others, and is kept for the next run', async () => {
    const got = { email: [], webhook: [] };
    const routes = {
      email: route(async (m) => {
        got.email.push(m.subject);
        return 'accepted by mail.example.test';
      }),
      sms: route(async () => {
        throw new Error('the carrier answered 503');
      }),
      webhook: route(async (m) => {
        got.webhook.push(m.subject);
        return 'answered 200';
      }),
      unset: { configured: false, why: 'not set' },
    };
    const first = await dispatch({ message, routes, now: NOW });
    assert.deepEqual(first.sent.map((s) => s.route), ['email', 'webhook']);
    assert.deepEqual(first.failed.map((f) => [f.route, f.error, f.attempts]), [['sms', 'the carrier answered 503', 1]]);
    assert.deepEqual(first.outbox.map((o) => [o.route, o.attempts, o.message.subject]), [['sms', 1, message.subject]]);

    // The next run: nothing new to say, and the text goes.
    routes.sms = route(async () => 'the carrier took it');
    const second = await dispatch({ outbox: first.outbox, routes, now: later(5 * MINUTE) });
    assert.deepEqual(second.sent.map((s) => [s.route, s.late]), [['sms', true]]);
    assert.deepEqual(second.outbox, []);
    assert.deepEqual(got, { email: [message.subject], webhook: [message.subject] }, 'what went the first time is not sent again');
  });

  test('a route that fails keeps what is waiting in order, and is tried once a run, not once a message', async () => {
    let attempts = 0;
    const routes = { email: route(async () => {
      attempts += 1;
      throw new Error('connection refused');
    }) };
    let outbox = [];
    for (let i = 0; i < 3; i++) {
      const r = await dispatch({ outbox, message: { ...message, subject: `message ${i}` }, routes, now: later(i * 5 * MINUTE) });
      outbox = r.outbox;
    }
    assert.equal(attempts, 3, 'one attempt a run while the mail server is down');
    assert.deepEqual(outbox.map((o) => o.message.subject), ['message 0', 'message 1', 'message 2']);
  });

  test('what is waiting is bounded: a day, and ten a route', async () => {
    const down = { email: route(async () => {
      throw new Error('down');
    }) };
    let outbox = [];
    for (let i = 0; i < 30; i++) outbox = (await dispatch({ outbox, message: { ...message, subject: `message ${i}` }, routes: down, now: later(i * MINUTE) })).outbox;
    assert.equal(outbox.length, OUTBOX_MAX_PER_ROUTE);
    assert.equal(outbox.at(-1).message.subject, 'message 29', 'the newest is what is kept');
    const old = await dispatch({ outbox, routes: down, now: later(26 * HOUR) });
    assert.deepEqual(old.outbox, []);
    assert.equal(old.dropped.length, OUTBOX_MAX_PER_ROUTE);
    // And what is waiting for a route that has since been unset is dropped, not kept for ever.
    const unset = await dispatch({ outbox, routes: { email: { configured: false } }, now: later(31 * MINUTE) });
    assert.deepEqual(unset.outbox, []);
  });

  test('a send that never comes back is given up on, and a broken outbox is not fatal', async () => {
    const hung = await dispatch({ message, routes: { email: route(() => new Promise(() => {})) }, now: NOW, timeoutMs: 40 });
    assert.equal(hung.failed.length, 1);
    assert.match(hung.failed[0].error, /40|second|answer|time/i);
    for (const outbox of [null, 'x', [null, 7, { route: 'email' }, { route: 5, message: {} }], {}]) {
      const r = await dispatch({ outbox, routes: { email: route(async () => 'ok') }, now: NOW });
      assert.deepEqual(r.outbox, []);
    }
    const thrower = await dispatch({ message, routes: { email: route(() => {
      throw null;
    }) }, now: NOW });
    assert.equal(thrower.failed.length, 1);
  });

  test('the webhook refuses anything that is not https, at the setting and again at the send', async () => {
    for (const bad of ['http://hooks.example.test/x', 'ftp://hooks.example.test/x', 'hooks.example.test/x', 'javascript:alert(1)', 'file:///etc/passwd']) {
      const checked = validateWebhookUrl(bad);
      assert.equal(checked.url, '', bad);
      assert.match(checked.problem, /https:\/\//, bad);
      let asked = 0;
      await assert.rejects(postWebhook({ url: bad, message, fetch: async () => {
        asked += 1;
        return { status: 200 };
      } }), /https/);
      assert.equal(asked, 0, `${bad} was fetched`);
    }
    assert.equal(validateWebhookUrl('').problem, '', 'unset is not a problem');
    assert.match(validateWebhookUrl('https://user:pass@hooks.example.test/x').problem, /username or password/);
    assert.equal(validateWebhookUrl('https://hooks.example.test/services/T0/B0/x').host, 'hooks.example.test');
  });

  test('the webhook is sent JSON, follows no redirect, and a refusal is a failure', async () => {
    const calls = [];
    const fetcher = (status) => async (url, options) => {
      calls.push({ url, options });
      return { status };
    };
    const full = composeMessage({
      notify: { fresh: [{ id: 'trunks', name: 'The carrier trunk', level: 'fail', title: 'The carrier trunk is down', detail: 'd', impact: 'i', fix: 'f', since: NOW.toISOString() }] },
      host: 'pbx1', brand: 'Skyway', now: NOW,
    });
    assert.match(await postWebhook({ url: 'https://hooks.example.test/x', message: full, fetch: fetcher(200) }), /answered 200/);
    const { options } = calls[0];
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers['content-type'], 'application/json');
    const body = JSON.parse(options.body);
    assert.equal(Object.keys(body)[0], 'text', 'Slack and its kind read "text"');
    assert.equal(body.source, 'phonesystem-watchdog');
    assert.equal(body.kind, 'problem');
    assert.equal(body.host, 'pbx1');
    assert.deepEqual(body.problems.map((p) => [p.id, p.state, p.title, p.run_first]), [['trunks', 'new', 'The carrier trunk is down', 'f']]);
    assert.deepEqual(webhookPayload(full), body);
    await assert.rejects(postWebhook({ url: 'https://hooks.example.test/x', message: full, fetch: fetcher(302) }), /answered 302/);
    await assert.rejects(postWebhook({ url: 'https://hooks.example.test/x', message: full, fetch: fetcher(500) }), /answered 500/);
    await assert.rejects(postWebhook({ url: 'https://hooks.example.test/x', message: full, fetch: async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    } }), /hooks\.example\.test could not be reached/);
  });

  test('the outside check: any web address without a password in it, and a bad answer is a failure', async () => {
    assert.equal(validatePingUrl('https://hc-ping.com/abc').host, 'hc-ping.com');
    assert.equal(validatePingUrl('http://uptime.internal.example.test/ping').problem, '');
    assert.equal(validatePingUrl('').problem, '');
    assert.match(validatePingUrl('hc-ping.com/abc').problem, /WATCHDOG_PING_URL/);
    assert.match(validatePingUrl('https://u:p@hc-ping.com/abc').problem, /username or password/);
    assert.match(await fetchPing({ url: 'https://hc-ping.com/abc', fetch: async () => ({ status: 200 }) }), /hc-ping\.com answered 200/);
    await assert.rejects(fetchPing({ url: 'https://hc-ping.com/abc', fetch: async () => ({ status: 404 }) }), /answered 404/);
    await assert.rejects(fetchPing({ url: 'gopher://x', fetch: async () => ({ status: 200 }) }));
  });

  test('the test message is plainly a test', () => {
    const m = testMessage({ host: 'pbx1', brand: 'Skyway', now: NOW, routes: ['email to owner@phones.test'] });
    assert.equal(m.kind, 'test');
    assert.match(m.subject, /^\[Skyway\] TEST from the watchdog -- nothing is wrong \(pbx1\)$/);
    assert.match(m.text, /^THIS IS A TEST\. Nothing is wrong/);
    assert.match(m.short, /THIS IS A TEST/);
  });
});

describe('secrets', () => {
  const env = {
    TELNYX_API_KEY: 'KEY0123456789ABCDEFsecret',
    AMI_PASSWORD: 'correct-horse-battery',
    SMTP_PASS: 'smtp-pass-0001',
    JWT_SECRET: 'x'.repeat(48),
    ALERT_WEBHOOK_URL: 'https://hooks.slack.test/services/T000/B000/XXXXTOKENXXXX',
    WATCHDOG_PING_URL: 'https://hc-ping.test/2f1c9a-uuid-of-the-check',
    PARK_KEY_START: '2',
    ALERT_EMAIL: 'owner@phones.test',
    PLATFORM_NAME: 'Skyway',
  };

  test('every credential in the settings is found, and nothing that is not one', () => {
    const secrets = secretsOf(env);
    for (const value of [env.TELNYX_API_KEY, env.AMI_PASSWORD, env.SMTP_PASS, env.JWT_SECRET, '/services/T000/B000/XXXXTOKENXXXX', '/2f1c9a-uuid-of-the-check']) {
      assert.ok(secrets.some((s) => s.includes(value) || value.includes(s)), `${value} is not treated as a secret`);
    }
    assert.ok(!secrets.includes('2'), 'a one-character setting would blank every 2 in every message');
    assert.ok(!secrets.includes('owner@phones.test'));
    assert.ok(!secrets.includes('Skyway'));
  });

  test('a credential that turns up in what a command or a server said is blanked', () => {
    const secrets = secretsOf(env);
    const said = `535 5.7.8 authentication failed for password ${env.SMTP_PASS}; POST ${env.ALERT_WEBHOOK_URL} answered 404; key ${env.TELNYX_API_KEY}`;
    const clean = scrub(said, secrets);
    assert.doesNotMatch(clean, /smtp-pass-0001|XXXXTOKENXXXX|KEY0123456789/);
    assert.match(clean, /\[hidden\]/);
    assert.match(clean, /535 5\.7\.8 authentication failed/);
    assert.equal(scrub('nothing secret here', secrets), 'nothing secret here');
    assert.equal(scrub(null, secrets), '');
  });

  test('what delivery writes down about a failure is scrubbed before it is kept', async () => {
    const secrets = secretsOf(env);
    const r = await dispatch({
      message: { kind: 'problem', subject: 's', text: 't', short: 't' },
      routes: { webhook: { configured: true, send: async () => {
        throw new Error(`POST ${env.ALERT_WEBHOOK_URL} answered 403 (Authorization: Bearer ${env.TELNYX_API_KEY})`);
      } } },
      now: NOW, secrets,
    });
    const kept = JSON.stringify(r);
    assert.doesNotMatch(kept, /XXXXTOKENXXXX|KEY0123456789/);
    assert.match(r.failed[0].error, /answered 403/);
  });

  test('where alerts go is shown without the part that is a credential', () => {
    const s = watchdogSettings({ env: { ...env, ALERT_SMS: '+14155550123' }, serverDir: '/opt/phonesystem/app/server' });
    assert.equal(s.webhook.host, 'hooks.slack.test');
    assert.equal(s.ping.host, 'hc-ping.test');
  });
});

describe('the settings', () => {
  const serverDir = '/opt/phonesystem/app/server';

  test('none has to be set: the checks still run, and nobody is told', () => {
    const s = watchdogSettings({ env: {}, serverDir });
    assert.deepEqual(s.problems, []);
    assert.deepEqual(s.email, { to: [], source: null });
    assert.equal(s.sms.to, '');
    assert.equal(s.webhook.url, '');
    assert.equal(s.ping.url, '');
    assert.equal(s.healthUrl, 'http://127.0.0.1:4000/api/health');
    assert.equal(s.paths.stateFile, '/var/lib/phonesystem/watchdog-state.json');
    assert.equal(s.paths.fallbackFile, '/run/phonesystem-watchdog/state.json');
    assert.deepEqual(s.places.map((p) => p.path).slice(-2), ['/var/log', '/var/spool/asterisk']);
  });

  test('ALERT_EMAIL is who is told; without it, the address the portal sends from', () => {
    const named = watchdogSettings({ env: { ALERT_EMAIL: 'Owner <owner@phones.test>, oncall@phones.test', MAIL_FROM: 'Skyway <no-reply@phones.test>' }, serverDir });
    assert.deepEqual(named.email, { to: ['owner@phones.test', 'oncall@phones.test'], source: 'ALERT_EMAIL' });
    const fallback = watchdogSettings({ env: { MAIL_FROM: 'Skyway <no-reply@phones.test>' }, serverDir });
    assert.deepEqual(fallback.email, { to: ['no-reply@phones.test'], source: 'MAIL_FROM' });
  });

  test('the address the example file ships with reaches nobody, and is not used', () => {
    // server/.env.example: MAIL_FROM=Skyway <no-reply@example.com>
    assert.deepEqual(watchdogSettings({ env: { MAIL_FROM: 'Skyway <no-reply@example.com>' }, serverDir }).email, { to: [], source: null });
    const s = watchdogSettings({ env: { ALERT_EMAIL: 'you@example.com' }, serverDir });
    assert.deepEqual(s.email.to, []);
    assert.match(s.problems.join(' '), /ALERT_EMAIL is still the example address/);
    assert.match(watchdogSettings({ env: { ALERT_EMAIL: 'the owner' }, serverDir }).problems.join(' '), /no email address in it/);
  });

  test('a text only when the portal\'s texting is live', () => {
    const live = watchdogSettings({ env: { ALERT_SMS: '+1 (415) 555-0123', TELNYX_API_KEY: 'KEY01234567', SMS_FROM_NUMBER: '+14155550100' }, serverDir });
    assert.equal(live.sms.to, '+14155550123');
    assert.equal(live.sms.live, true);
    assert.equal(watchdogSettings({ env: { ALERT_SMS: '+14155550123', TELNYX_API_KEY: 'KEY01234567', TELNYX_MESSAGING_PROFILE_ID: 'profile-1' }, serverDir }).sms.live, true);
    const simulated = watchdogSettings({ env: { ALERT_SMS: '+14155550123', SMS_FROM_NUMBER: '+14155550100' }, serverDir });
    assert.equal(simulated.sms.live, false);
    assert.match(simulated.sms.why, /simulated/);
    assert.equal(watchdogSettings({ env: { ALERT_SMS: '+14155550123', TELNYX_API_KEY: 'KEY01234567', SMS_FROM_NUMBER: '+14155550100', SMS_PROVIDER: 'simulated' }, serverDir }).sms.live, false);
    // A carrier key and no number to send from: the send would be refused,
    // so it is not offered as a route and the reason is one somebody can act on.
    const noSender = watchdogSettings({ env: { ALERT_SMS: '+14155550123', TELNYX_API_KEY: 'KEY01234567' }, serverDir });
    assert.equal(noSender.sms.live, false);
    assert.match(noSender.sms.why, /SMS_FROM_NUMBER .* or TELNYX_MESSAGING_PROFILE_ID/);
    assert.match(watchdogSettings({ env: { ALERT_SMS: 'my mobile' }, serverDir }).problems.join(' '), /ALERT_SMS is not a number/);
  });

  test('a webhook that is not https is a problem to report, not a route', () => {
    const s = watchdogSettings({ env: { ALERT_WEBHOOK_URL: 'http://hooks.example.test/x' }, serverDir });
    assert.equal(s.webhook.url, '');
    assert.match(s.problems.join(' '), /ALERT_WEBHOOK_URL.*https:\/\//);
  });

  test('WATCHDOG_IGNORE: check names and single trunks; nothing by default; a name it does not know is said, not guessed', () => {
    assert.deepEqual(watchdogSettings({ env: {}, serverDir }).ignore, { checks: [], trunks: [] });
    const s = watchdogSettings({ env: { WATCHDOG_IGNORE: ' Backups, trunk-12 ;phones  backups' }, serverDir });
    assert.deepEqual(s.ignore, { checks: ['backups', 'phones'], trunks: ['trunk-12'] });
    assert.deepEqual(s.problems, []);
    const bad = ignoreSettings('backup,asterisk,trunk-x');
    assert.deepEqual(bad.checks, ['asterisk']);
    assert.match(bad.problems[0], /WATCHDOG_IGNORE names "backup", "trunk-x", which are not something the watchdog checks/);
    assert.match(bad.problems[0], new RegExp(`It takes these names: ${CHECK_IDS.join(', ')}`));
    // Every check the script makes has a name it can be ignored by.
    assert.deepEqual(CHECK_IDS, ['portal', 'manager-link', 'asterisk', 'trunks', 'phones', 'disk', 'certificates', 'sync', 'backups', 'fail2ban', 'update-phones', 'test-call', 'outside-call']);
  });

  test('what is watched is found where the portal keeps it', () => {
    const s = watchdogSettings({
      env: {
        PORT: '4100', DB_PATH: '/opt/phonesystem/data/phonesystem.db', RECORDINGS_DIR: '/var/spool/asterisk/monitor',
        PUBLIC_BASE_URL: 'https://portal.example.test', SIP_REGISTRAR_HOST: 'sip.example.test:5061', PLATFORM_NAME: 'Skyway',
      },
      serverDir,
    });
    assert.equal(s.healthUrl, 'http://127.0.0.1:4100/api/health');
    assert.equal(s.places[0].path, '/opt/phonesystem/data');
    assert.equal(s.places[1].path, '/var/spool/asterisk/monitor');
    assert.deepEqual(s.portal, { host: 'portal.example.test', port: 443 });
    assert.equal(s.registrarHost, 'sip.example.test');
    assert.equal(s.brand, 'Skyway');
    assert.equal(watchdogSettings({ env: { PUBLIC_BASE_URL: 'http://10.0.0.5:4000' }, serverDir }).portal, null);
    assert.equal(watchdogSettings({ env: { PUBLIC_BASE_URL: 'not a url', PORT: 'four thousand' }, serverDir }).healthUrl, 'http://127.0.0.1:4000/api/health');
  });
});

// ----------------------------------------------------------------- state ---

describe('the state file', () => {
  const paths = (name) => watchdogPaths({ PHONESYSTEM_HOST_ROOT: path.join(dir, name) }, '');
  const full = { version: 1, host: 'pbx1', ranAt: NOW.toISOString(), checks: [], open: { trunks: { runs: 2 } }, memory: { phones: { baseline: 9 } }, routes: {}, outbox: [], sent: [] };

  test('written whole, readable by the portal, and read back', () => {
    const p = paths('state-ok');
    assert.deepEqual(saveState(p, full), { file: p.stateFile, error: '' });
    assert.equal(fs.statSync(p.stateFile).mode & 0o777, 0o644);
    assert.deepEqual(fs.readdirSync(path.dirname(p.stateFile)), ['watchdog-state.json'], 'no temporary file is left beside it');
    const back = loadState(p);
    assert.equal(back.note, '');
    assert.deepEqual(back.state.open, full.open);
    assert.deepEqual(back.state.memory, full.memory);
  });

  test('no file is a first run, not a fault', () => {
    const back = loadState(paths('state-none'));
    assert.equal(back.note, '');
    assert.deepEqual(back.state, { version: 1, open: {}, memory: {}, routes: {}, outbox: [], sent: [] });
  });

  test('a corrupt file is replaced, not fatal', () => {
    for (const [name, body] of [
      ['cut', '{"version":1,"open":{"trunks":{"ru'], ['garbage', '\u0000\u0001\u0002 not json'], ['empty', ''],
      ['a list', '[1,2,3]'], ['null', 'null'], ['another version', '{"version":99,"open":{"trunks":{}}}'],
    ]) {
      const p = paths(`state-${name.replace(/ /g, '-')}`);
      fs.mkdirSync(path.dirname(p.stateFile), { recursive: true });
      fs.writeFileSync(p.stateFile, body);
      const back = loadState(p);
      assert.deepEqual(back.state.open, {}, name);
      assert.match(back.note, /started again/, name);
      assert.equal(saveState(p, full).error, '', name);
      assert.deepEqual(loadState(p).state.open, full.open, name);
    }
  });

  test('parts of it that are the wrong shape are dropped, the rest kept', () => {
    const p = paths('state-shapes');
    fs.mkdirSync(path.dirname(p.stateFile), { recursive: true });
    fs.writeFileSync(p.stateFile, JSON.stringify({ version: 1, ranAt: NOW.toISOString(), open: 'x', memory: [1], routes: null, outbox: {}, sent: 'many' }));
    assert.deepEqual(loadState(p).state, { version: 1, open: {}, memory: {}, routes: {}, outbox: [], sent: [] });
  });

  test('when the disk will not take it, it is kept in memory, and the newer of the two is what is read', () => {
    const p = paths('state-full-disk');
    saveState(p, { ...full, ranAt: NOW.toISOString(), open: { trunks: { runs: 1 } } });
    // The directory it lives in becomes something that cannot be written: a file.
    fs.rmSync(path.dirname(p.stateFile), { recursive: true });
    fs.writeFileSync(path.dirname(p.stateFile), 'in the way');
    const saved = saveState(p, { ...full, ranAt: later(5 * MINUTE).toISOString(), open: { trunks: { runs: 2, alertedAt: 'x' } } });
    assert.equal(saved.file, p.fallbackFile);
    assert.match(saved.error, /watchdog-state\.json/);
    assert.equal(loadState(p).state.open.trunks.runs, 2, 'the next run still knows somebody has been told');
    // The disk comes back: the first good write puts it where it belongs.
    fs.rmSync(path.dirname(p.stateFile));
    assert.equal(saveState(p, { ...full, ranAt: later(10 * MINUTE).toISOString() }).file, p.stateFile);
    assert.equal(fs.existsSync(p.fallbackFile), false);
  });

  test('nowhere to write at all is reported, not thrown', () => {
    const root = path.join(dir, 'state-nowhere');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'var'), 'in the way');
    fs.writeFileSync(path.join(root, 'run'), 'in the way');
    const saved = saveState(watchdogPaths({ PHONESYSTEM_HOST_ROOT: root }, ''), full);
    assert.equal(saved.file, null);
    assert.ok(saved.error);
  });
});

// ------------------------------------------------------------ the script ---

describe('the script, run whole against a server in a directory', () => {
  const SECRETS = {
    TELNYX_API_KEY: 'KEY0123456789ABCDEFsecret',
    AMI_PASSWORD: 'correct-horse-battery-staple',
    JWT_SECRET: 'jwt-secret-that-must-never-leave-this-server',
    SMTP_PASS: 'smtp-password-0001',
  };
  const SECRET_TEXT = /KEY0123456789ABCDEFsecret|correct-horse-battery-staple|jwt-secret-that-must-never|smtp-password-0001|hook-token-9f8e7d6c|ping-token-1a2b3c4d/;
  let n = 0;
  let boxes = [];
  const fresh = async (settings = {}) => {
    const box = makeBox(fs.mkdtempSync(path.join(dir, `box-${++n}-`)));
    await box.startPortal();
    box.settings({ ...SECRETS, ...settings });
    box.healthy();
    boxes.push(box);
    return box;
  };
  after(async () => {
    for (const box of boxes) await box.stopPortal();
    boxes = [];
  });
  const trunkDown = (box) => box.scene('asterisk/pjsip-show-registrations', registrationsText([{ name: 'trunk-1-reg', status: 'Rejected' }]));
  /** Moves everything the state remembers `ms` into the past: the same as that long going by. */
  const age = (box, ms) => {
    const shift = (value) => (typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value) ? new Date(Date.parse(value) - ms).toISOString() : value);
    const walk = (value) => (Array.isArray(value) ? value.map(walk)
      : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)])) : shift(value));
    const state = box.state();
    fs.writeFileSync(box.stateFile, JSON.stringify({ ...state, open: walk(state.open), sent: walk(state.sent), outbox: walk(state.outbox) }));
  };
  /** A web server on https with a certificate the watchdog is told to trust, recording what it is sent. */
  const receiver = async (name) => {
    const tlsDir = path.join(dir, `tls-${name}-${++n}`);
    const cert = makeCertificate(tlsDir, { names: ['localhost'] });
    const got = [];
    const state = { status: 200 };
    const server = https.createServer({ cert, key: fs.readFileSync(path.join(tlsDir, 'privkey.pem')) }, (req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        got.push({ method: req.method, url: req.url, type: req.headers['content-type'], body });
        res.writeHead(state.status);
        res.end('ok');
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
      got, state,
      origin: `https://localhost:${server.address().port}`,
      trust: { NODE_EXTRA_CA_CERTS: path.join(tlsDir, 'fullchain.pem') },
      close: () => new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
    };
  };

  test('a healthy server: every check is made, nothing is sent, and what was found is written down', async () => {
    const box = await fresh();
    const r = await box.run();
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /watchdog: 9 working, 0 warnings, 0 broken, 1 not checked/);
    const state = box.state();
    assert.deepEqual(state.checks.map((c) => [c.id, c.level]), [
      ['portal', 'ok'], ['manager-link', 'ok'], ['asterisk', 'ok'], ['trunks', 'ok'], ['phones', 'ok'],
      ['disk', 'ok'], ['certificates', 'skip'], ['sync', 'ok'], ['backups', 'ok'], ['fail2ban', 'ok'],
    ]);
    assert.deepEqual(state.open, {});
    assert.deepEqual(box.mail(), []);
    assert.equal(fs.statSync(box.stateFile).mode & 0o777, 0o644, 'the portal, which is not root, has to be able to read it');
    assert.ok(Math.abs(Date.parse(state.ranAt) - Date.now()) < 60_000);
  });

  test('the trunk drops: nothing on the first run, one email on the second, none on the third, one when it is back', async () => {
    const box = await fresh();
    await box.run();
    trunkDown(box);
    const first = await box.run();
    assert.equal(first.code, 0);
    assert.match(first.stdout, /\[ FAIL \] The carrier trunk -- The carrier trunk is down/);
    assert.deepEqual(box.mail(), [], 'one bad run tells nobody');

    const second = await box.run();
    assert.equal(second.code, 0);
    assert.equal(box.mail().length, 1);
    const alert = box.mail()[0].replace(/=\r?\n/g, '');
    assert.match(alert, /^To: owner@phones\.test$/m);
    assert.match(alert, /^Subject: \[Skyway\] PROBLEM: The carrier trunk is down \(.+\)$/m);
    assert.match(alert, /What is wrong: {2}trunk-1-reg .* is Rejected/);
    assert.match(alert, /Since: /);
    assert.match(alert, /For customers: {2}Calls from outside numbers may not arrive/);
    assert.match(alert, /Run first: {6}sudo asterisk -rx "pjsip show registrations"/);
    assert.ok(box.state().open.trunks.alertedAt);

    await box.run();
    await box.run();
    assert.equal(box.mail().length, 1, 'told once, not every five minutes');

    box.healthy();
    const back = await box.run();
    assert.equal(back.code, 0);
    assert.equal(box.mail().length, 2);
    assert.match(box.mail()[1], /^Subject: \[Skyway\] RECOVERED: The carrier trunk \(.+\)$/m);
    assert.deepEqual(box.state().open, {});
    await box.run();
    assert.equal(box.mail().length, 2, 'and "recovered" is said once');
  });

  test('a reminder after six hours of the same thing, and not after five', async () => {
    const box = await fresh();
    trunkDown(box);
    await box.run();
    await box.run();
    assert.equal(box.mail().length, 1);
    age(box, 5 * HOUR);
    await box.run();
    assert.equal(box.mail().length, 1);
    age(box, 61 * MINUTE);
    await box.run();
    assert.equal(box.mail().length, 2);
    assert.match(box.mail()[1], /^Subject: \[Skyway\] STILL WRONG: The carrier trunk is down/m);
    await box.run();
    assert.equal(box.mail().length, 2, 'and then not again for another six');
  });

  test('Asterisk stopping is one finding, not three: the trunk and the phones are "not checked"', async () => {
    const box = await fresh();
    await box.run();
    box.scene('asterisk/down', '');
    box.scene('systemctl/asterisk.service', 'LoadState=loaded\nActiveState=failed\nResult=signal\n');
    await box.run();
    await box.run();
    const state = box.state();
    assert.deepEqual(state.checks.filter((c) => ['asterisk', 'trunks', 'phones'].includes(c.id)).map((c) => c.level), ['fail', 'skip', 'skip']);
    const mail = box.mail();
    assert.equal(mail.length, 1);
    assert.match(mail[0], /^Subject: \[Skyway\] PROBLEM: Asterisk is not running \(/m);
    assert.match(mail[0].replace(/=\r?\n/g, ''), /No phone can make or receive a call/);
  });

  test('the portal being down does not stop the alert about it: the email is the watchdog\'s own', async () => {
    const box = await fresh();
    await box.run();
    await box.stopPortal();
    box.scene('systemctl/phonesystem.service', 'LoadState=loaded\nActiveState=failed\nResult=exit-code\n');
    await box.run();
    const r = await box.run();
    assert.equal(r.code, 0);
    const mail = box.mail();
    assert.equal(mail.length, 1);
    assert.match(mail[0], /^Subject: \[Skyway\] PROBLEM: The portal is not answering \(/m);
    assert.equal(fs.existsSync(path.join(box.dir, 'data', 'phonesystem.db')), false, 'sending mail must not open (and so create) the portal\'s database');
  });

  test('one route failing: the others still go, the failure is written down, and it is sent on the next run', async () => {
    const hook = await receiver('hook');
    try {
      const box = await fresh({ ALERT_WEBHOOK_URL: `${hook.origin}/services/hook-token-9f8e7d6c` });
      hook.state.status = 503;
      trunkDown(box);
      await box.run([], hook.trust);
      const second = await box.run([], hook.trust);
      assert.equal(second.code, 0);
      assert.equal(box.mail().length, 1, 'the email went although the webhook did not');
      assert.match(second.stdout, /COULD NOT TELL by a webhook at localhost:\d+ \(attempt 1\): localhost:\d+ answered 503/);
      let state = box.state();
      assert.equal(state.outbox.length, 1);
      assert.equal(state.outbox[0].route, 'webhook');
      assert.match(state.routes.webhook.lastError, /answered 503/);
      assert.ok(state.routes.email.lastOkAt);

      hook.state.status = 200;
      const third = await box.run([], hook.trust);
      assert.match(third.stdout, /told by a webhook at localhost:\d+ \(kept from an earlier run\)/);
      state = box.state();
      assert.deepEqual(state.outbox, []);
      assert.ok(state.routes.webhook.lastOkAt);
      assert.equal(box.mail().length, 1, 'and the email is not sent a second time');

      const delivered = hook.got.at(-1);
      assert.equal(delivered.method, 'POST');
      assert.equal(delivered.type, 'application/json');
      const body = JSON.parse(delivered.body);
      assert.equal(body.kind, 'problem');
      assert.match(body.text, /The carrier trunk is down/);
      assert.equal(body.problems[0].id, 'trunks');
      assert.doesNotMatch(delivered.body, SECRET_TEXT);
      assert.doesNotMatch(second.stdout + third.stdout + JSON.stringify(state), /hook-token-9f8e7d6c/, 'the webhook address is a credential and is never printed or kept');
    } finally {
      await hook.close();
    }
  });

  test('a text goes out through the carrier, with the portal down and without opening its database', async () => {
    const got = [];
    const carrier = (await import('node:http')).createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        got.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body });
        res.writeHead(carrier.status ?? 200, { 'content-type': 'application/json' });
        res.end(carrier.status ? '{"errors":[{"detail":"The from number is not enabled for messaging"}]}' : '{"data":{"id":"m1","to":[{"status":"queued"}]}}');
      });
    });
    await new Promise((resolve) => carrier.listen(0, '127.0.0.1', resolve));
    try {
      const box = await fresh({
        ALERT_SMS: '+1 415 555 0123', SMS_FROM_NUMBER: '+14155550100',
        TELNYX_API_URL: `http://127.0.0.1:${carrier.address().port}/v2`,
      });
      await box.run();
      await box.stopPortal();
      await box.run();
      const second = await box.run();
      assert.equal(second.code, 0);
      assert.match(second.stdout, /told by a text to a number ending 0123: .* -- the carrier took it \(queued\)/);
      assert.equal(got.length, 1);
      assert.deepEqual([got[0].method, got[0].url, got[0].authorization], ['POST', '/v2/messages', `Bearer ${SECRETS.TELNYX_API_KEY}`]);
      const sent = JSON.parse(got[0].body);
      assert.deepEqual([sent.to, sent.from], ['+14155550123', '+14155550100']);
      assert.match(sent.text, /^Skyway watchdog, .*: PROBLEM - The portal is not answering\. Run first: sudo systemctl status phonesystem/);
      assert.ok(sent.text.length <= 300);
      assert.equal(box.mail().length, 1, 'and the email went as well');
      assert.equal(fs.existsSync(path.join(box.dir, 'data', 'phonesystem.db')), false, 'the watchdog runs as root and must not open, or make, the portal\'s database');
      assert.doesNotMatch(second.stdout + fs.readFileSync(box.stateFile, 'utf8'), SECRET_TEXT);
      assert.doesNotMatch(fs.readFileSync(box.stateFile, 'utf8'), /4155550123/, 'the number alerts go to is shown by its last four digits');

      // The carrier refusing is written down in its own words, and tried again.
      carrier.status = 422;
      const tested = await box.run(['--test-alert']);
      assert.match(tested.stdout, /NOT SENT {2}A text to a number ending 0123: The from number is not enabled for messaging/);
    } finally {
      carrier.close();
    }
  });

  test('a webhook that is not https is never called, and the run says why', async () => {
    const got = [];
    const plain = (await import('node:http')).createServer((req, res) => {
      got.push(req.url);
      res.end('ok');
    });
    await new Promise((resolve) => plain.listen(0, '127.0.0.1', resolve));
    try {
      const box = await fresh({ ALERT_WEBHOOK_URL: `http://127.0.0.1:${plain.address().port}/hook` });
      trunkDown(box);
      await box.run();
      await box.run();
      assert.equal(box.mail().length, 1);
      assert.deepEqual(got, []);
      const look = await box.run(['--once']);
      assert.match(look.stdout, /ALERT_WEBHOOK_URL .*https:\/\//);
      const tested = await box.run(['--test-alert']);
      assert.match(tested.stdout, /not set {3}A webhook at nowhere: ALERT_WEBHOOK_URL .*https:\/\//);
      assert.deepEqual(got, []);
    } finally {
      plain.close();
    }
  });

  test('the outside check is visited on a run with nothing broken, and not on a run with something broken', async () => {
    const ping = await receiver('ping');
    try {
      const box = await fresh({ WATCHDOG_PING_URL: `${ping.origin}/ping-token-1a2b3c4d` });
      await box.run([], ping.trust);
      assert.deepEqual(ping.got.map((g) => [g.method, g.url]), [['GET', '/ping-token-1a2b3c4d']]);
      assert.ok(box.state().routes.ping.lastOkAt);
      trunkDown(box);
      const bad = await box.run([], ping.trust);
      assert.equal(ping.got.length, 1, 'the visits stop, which is what makes the outside service raise the alarm');
      box.healthy();
      await box.run([], ping.trust);
      assert.equal(ping.got.length, 2);
      // An outside check that is down is written down and is not an alert.
      ping.state.status = 500;
      const r = await box.run([], ping.trust);
      assert.equal(r.code, 0);
      assert.match(r.stdout, /the outside check could not be visited: localhost:\d+ answered 500/);
      assert.match(box.state().routes.ping.lastError, /answered 500/);
      assert.doesNotMatch(bad.stdout + r.stdout + JSON.stringify(box.state()), /ping-token-1a2b3c4d/);
      assert.deepEqual(box.mail(), []);
    } finally {
      await ping.close();
    }
  });

  test('no secret is in any alert, in the state file, or in what the run prints', async () => {
    const hook = await receiver('secrets');
    try {
      const box = await fresh({ ALERT_WEBHOOK_URL: `${hook.origin}/services/hook-token-9f8e7d6c` });
      // Everything that can be wrong, at once, with a credential in what a
      // command printed: the worst a real server could hand it.
      trunkDown(box);
      box.scene('systemctl/phonesystem-sync.service', `Result=exit-code (AMI_PASSWORD=${SECRETS.AMI_PASSWORD})\nActiveState=failed\n`);
      box.backup({ ok: false, error: `rclone: 403 using key ${SECRETS.TELNYX_API_KEY}`, lastGoodAgoMs: 3 * DAY });
      box.scene('fail2ban/status', null);
      box.scene('systemctl/fail2ban.service', 'LoadState=loaded\nActiveState=failed\nResult=exit-code\n');
      const runs = [await box.run([], hook.trust), await box.run([], hook.trust), await box.run(['--once', '--verbose'], hook.trust), await box.run(['--test-alert'], hook.trust)];
      const everything = [
        ...runs.map((r) => r.stdout + r.stderr),
        ...box.mail(),
        fs.readFileSync(box.stateFile, 'utf8'),
        ...hook.got.map((g) => g.body),
      ].join('\n');
      assert.ok(box.mail().length >= 2, 'an alert and the test were sent');
      assert.ok(hook.got.length >= 2);
      assert.match(everything, /The backups have stopped/);
      assert.match(everything, /\[hidden\]/, 'what a command printed did reach the messages, with the credential taken out');
      assert.doesNotMatch(everything, SECRET_TEXT);
      // And the commands it runs are not handed the portal's settings.
      assert.ok(box.calls().every((line) => !SECRET_TEXT.test(line)));
    } finally {
      await hook.close();
    }
  });

  test('the commands it runs inherit none of the portal\'s credentials', async () => {
    const box = await fresh();
    // A stand-in that writes down the environment it was given.
    fs.writeFileSync(path.join(box.bin, 'fail2ban-client'),
      `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(path.join(box.dir, 'seen-env'))}, JSON.stringify(process.env));\n`, { mode: 0o755 });
    await box.run();
    const seen = JSON.parse(fs.readFileSync(path.join(box.dir, 'seen-env'), 'utf8'));
    assert.equal(seen.PATH, box.bin);
    for (const name of [...Object.keys(SECRETS), 'ALERT_EMAIL', 'DB_PATH']) assert.equal(seen[name], undefined, name);
  });

  test('it exits 0 under the timer whatever happens', async () => {
    const cases = {
      'no command on the machine at all': (box) => ['systemctl', 'asterisk', 'fail2ban-client'].forEach(box.without),
      'systemd that cannot be asked': (box) => box.scene('systemctl/absent', ''),
      'every command printing garbage': (box) => {
        for (const file of ['systemctl/phonesystem.service', 'systemctl/asterisk.service', 'systemctl/fail2ban.service', 'systemctl/phonesystem-sync.timer',
          'systemctl/phonesystem-sync.service', 'asterisk/core-show-uptime-seconds', 'asterisk/pjsip-show-registrations', 'asterisk/pjsip-show-contacts', 'fail2ban/status']) {
          box.scene(file, GARBAGE);
        }
      },
      'every command failing': (box) => {
        for (const name of ['systemctl', 'asterisk', 'fail2ban-client']) fs.writeFileSync(path.join(box.bin, name), `#!${process.execPath}\nprocess.exit(3);\n`, { mode: 0o755 });
      },
      'a command that is not runnable': (box) => fs.writeFileSync(path.join(box.bin, 'asterisk'), 'not a program', { mode: 0o755 }),
      'a portal answering nonsense': (box) => {
        box.health.body = '<html>';
        box.health.status = 502;
      },
      'a corrupt state file': (box) => {
        fs.mkdirSync(path.dirname(box.stateFile), { recursive: true });
        fs.writeFileSync(box.stateFile, '{"version":1,"open":{"tru');
      },
      'a state file of the wrong things': (box) => {
        fs.mkdirSync(path.dirname(box.stateFile), { recursive: true });
        fs.writeFileSync(box.stateFile, JSON.stringify({ version: 1, open: { trunks: 7, disk: null }, memory: { phones: 'x' }, routes: [], outbox: [null, { route: 'email', message: 5 }], sent: [{ at: 'x' }, 4] }));
      },
      'a state directory that cannot be written': (box) => {
        fs.rmSync(path.dirname(box.stateFile), { recursive: true, force: true });
        fs.writeFileSync(path.dirname(box.stateFile), 'in the way');
      },
      'nowhere to keep state at all': (box) => {
        fs.rmSync(path.join(box.root, 'var'), { recursive: true, force: true });
        fs.writeFileSync(path.join(box.root, 'var'), 'in the way');
        fs.writeFileSync(path.join(box.root, 'run'), 'in the way');
      },
      'a settings file that cannot be read': (box) => {
        fs.rmSync(box.envFile);
        fs.mkdirSync(box.envFile);
      },
      'no settings file': (box) => fs.rmSync(box.envFile),
      'settings that are all wrong': (box) => box.settings({
        PORT: 'four thousand', ALERT_EMAIL: 'nobody', ALERT_SMS: 'my phone', ALERT_WEBHOOK_URL: 'ftp://x', WATCHDOG_PING_URL: ':::', PUBLIC_BASE_URL: 'https://',
        PLATFORM_TIMEZONE: 'Mars/Olympus', SIP_REGISTRAR_HOST: '%%%', BACKUP_STATUS_FILE: '/dev/null/x', DB_PATH: '/dev/null/db', RECORDINGS_DIR: '\u0001',
      }),
      'mail that cannot be sent': (box) => box.settings({ MAIL_DRIVER: 'smtp', SMTP_HOST: '127.0.0.1', SMTP_PORT: '1', SMTP_USER: 'u', SMTP_PASS: SECRETS.SMTP_PASS }),
      'a mail driver nobody has heard of': (box) => box.settings({ MAIL_DRIVER: 'carrier-pigeon' }),
    };
    for (const [name, arrange] of Object.entries(cases)) {
      const box = await fresh();
      arrange(box);
      // Twice with something wrong, so that alerting and delivery run too.
      trunkDown(box);
      for (let i = 0; i < 2; i++) {
        const r = await box.run();
        assert.equal(r.code, 0, `${name}, run ${i + 1}: exit ${r.code} (${r.signal})\n${r.stdout}\n${r.stderr}`);
        assert.doesNotMatch(r.stderr, /stopped by an error of its own|TypeError|ReferenceError|at .*\.mjs:\d+/, `${name}, run ${i + 1}:\n${r.stderr}`);
        assert.doesNotMatch(r.stdout + r.stderr, SECRET_TEXT, name);
      }
    }
  });

  test('a corrupt state file is replaced by a good one on that run', async () => {
    const box = await fresh();
    fs.mkdirSync(path.dirname(box.stateFile), { recursive: true });
    fs.writeFileSync(box.stateFile, GARBAGE);
    const r = await box.run();
    assert.equal(r.code, 0);
    assert.match(r.stdout, /could not be read as the watchdog's own notes, so they are started again/);
    assert.equal(box.state().version, 1);
    assert.equal(box.state().checks.length, 10);
  });

  test('a full disk: its notes go to memory, so it still tells somebody once and not every five minutes', async () => {
    const box = await fresh();
    fs.rmSync(path.dirname(box.stateFile), { recursive: true, force: true });
    fs.writeFileSync(path.dirname(box.stateFile), 'in the way');
    trunkDown(box);
    const runs = [];
    for (let i = 0; i < 4; i++) runs.push(await box.run());
    assert.ok(runs.every((r) => r.code === 0));
    assert.match(runs[0].stdout, /its notes could not be written .* and are kept in .*run\/phonesystem-watchdog\/state\.json/);
    assert.equal(box.mail().length, 1);
    assert.equal(JSON.parse(fs.readFileSync(box.fallbackFile, 'utf8')).open.trunks.runs, 4);
  });

  test('with no address set it still checks and records, says in the journal that nobody was told, and tells them once there is one', async () => {
    const box = await fresh({ ALERT_EMAIL: null, MAIL_FROM: 'Skyway <no-reply@example.com>' });
    trunkDown(box);
    await box.run();
    const second = await box.run();
    assert.equal(second.code, 0);
    assert.match(second.stdout, /NOBODY WAS TOLD, because no route for alerts is set: \[Skyway\] PROBLEM: The carrier trunk is down/);
    assert.match(second.stdout, /ALERT_EMAIL=you@yourdomain/);
    assert.deepEqual(box.mail(), []);
    assert.equal(box.state().open.trunks.alertedAt, null);
    assert.equal(box.state().routes.email.configured, false);
    box.settings({ ...SECRETS, ALERT_EMAIL: 'owner@phones.test' });
    await box.run();
    assert.equal(box.mail().length, 1, 'the outage that was already going on is reported as soon as there is somebody to tell');
  });

  test('a day of messages from a flapping check does not keep Asterisk stopping from being told; only reminders wait', async () => {
    const box = await fresh();
    await box.run();
    // What a check flapping all morning leaves: the day's 24 already gone.
    const state = box.state();
    state.sent = Array.from({ length: MAX_MESSAGES_PER_DAY }, (_, i) => ({ at: new Date(Date.now() - i * 2 * MINUTE).toISOString(), kind: i % 2 ? 'problem' : 'recovered', subject: 's' }));
    fs.writeFileSync(box.stateFile, JSON.stringify(state));
    box.scene('asterisk/down', '');
    box.scene('systemctl/asterisk.service', 'LoadState=loaded\nActiveState=failed\nResult=signal\n');
    await box.run();
    const second = await box.run();
    assert.doesNotMatch(second.stdout, /NOT sent/);
    assert.equal(box.mail().length, 1, 'the reviewer saw 0 here');
    assert.match(box.mail()[0], /^Subject: \[Skyway\] PROBLEM: Asterisk is not running \(/m);

    // Six hours on, still within the day: the reminder is what waits.
    age(box, 6 * HOUR + MINUTE);
    const remindedAt = box.state().open.asterisk.remindedAt;
    const third = await box.run();
    assert.match(third.stdout, new RegExp(`${MAX_MESSAGES_PER_DAY} messages have gone in the last day, and after that many only what is newly broken or working again is sent, so this reminder was NOT sent \\(it goes once the day is up\\): \\[Skyway\\] STILL WRONG`));
    assert.equal(box.mail().length, 1);
    assert.equal(box.state().open.asterisk.remindedAt, remindedAt, 'not marked as sent, so it goes when the day is up');

    // And it coming back is said, whatever the count.
    box.healthy();
    await box.run();
    assert.equal(box.mail().length, 2);
    assert.match(box.mail()[1], /^Subject: \[Skyway\] RECOVERED: Asterisk \(/m);
    assert.deepEqual(box.state().open, {});
  });

  test('an owner\'s decisions are not outages: a backup timer switched off and WATCHDOG_IGNORE send nothing, and the outside check is still visited', async () => {
    const ping = await receiver('decisions');
    try {
      const PING = { WATCHDOG_PING_URL: `${ping.origin}/ping-token-1a2b3c4d` };
      const box = await fresh({ ...PING, WATCHDOG_IGNORE: 'fail2ban, trunk-7' });
      box.backup({ lastGoodAgoMs: 5 * DAY });
      box.scene('systemctl/phonesystem-backup.timer', 'LoadState=loaded\nActiveState=inactive\nUnitFileState=disabled\n');
      box.scene('asterisk/pjsip-show-registrations', registrationsText([{ name: 'trunk-1-reg' }, { name: 'trunk-7-reg', status: 'Rejected' }]));
      box.scene('fail2ban/status', null);
      box.scene('systemctl/fail2ban.service', 'LoadState=loaded\nActiveState=failed\nResult=exit-code\n');
      const runs = [];
      for (let i = 0; i < 3; i++) runs.push(await box.run([], ping.trust));
      assert.ok(runs.every((r) => r.code === 0));
      assert.deepEqual(box.mail(), []);
      assert.equal(ping.got.length, 3, 'nothing un-ignored is broken, so the outside check hears from it every run');
      const checks = Object.fromEntries(box.state().checks.map((c) => [c.id, c]));
      assert.equal(checks.backups.level, 'skip');
      assert.match(checks.backups.detail, /^not checked: the nightly backup timer is switched off/);
      assert.equal(checks.trunks.level, 'ok');
      assert.match(checks.trunks.detail, /trunk-7-reg is Rejected, which WATCHDOG_IGNORE says to leave alone/);
      assert.equal(checks.fail2ban.level, 'fail', 'still found, and still shown');
      assert.equal(checks.fail2ban.ignored, true);
      assert.deepEqual(box.state().open, {});
      assert.match(runs[2].stdout, /\[ FAIL \] fail2ban -- fail2ban is not running: .*\(WATCHDOG_IGNORE: nobody is told about this\)/);
      assert.match(runs[2].stdout, /watchdog: 7 working, 0 warnings, 0 broken, 2 not checked, 1 wrong and left alone \(WATCHDOG_IGNORE\)/);

      // Taken out of the setting, it is an outage like any other: two runs, then told; and the outside check stops.
      box.settings({ ...SECRETS, ...PING });
      await box.run([], ping.trust);
      await box.run([], ping.trust);
      assert.equal(box.mail().length, 1);
      const alert = box.mail()[0].replace(/=\r?\n/g, '');
      assert.match(alert, /fail2ban is not running/);
      assert.match(alert, /The carrier trunk is down/);
      assert.doesNotMatch(alert, /backups have stopped/i);
      assert.equal(ping.got.length, 3);
    } finally {
      await ping.close();
    }
  });

  test('--once --verbose prints every check for a person, records nothing and tells nobody', async () => {
    const box = await fresh();
    trunkDown(box);
    const r = await box.run(['--once', '--verbose']);
    assert.equal(r.code, 1, 'by hand, the exit code says something is broken');
    for (const name of ['The portal', "The portal's link to Asterisk", 'Asterisk', 'The carrier trunk', 'Registered phones', 'Disk space', 'Certificates', 'Configuration sync', 'Backups', 'fail2ban']) {
      assert.ok(r.stdout.includes(`] ${name} -- `), `${name} is not listed:\n${r.stdout}`);
    }
    assert.match(r.stdout, /\[ FAIL \] The carrier trunk -- The carrier trunk is down/);
    assert.match(r.stdout, /for customers: Calls from outside numbers/);
    assert.match(r.stdout, /run first: sudo asterisk -rx "pjsip show registrations"/);
    assert.match(r.stdout, /\[ {2}-- {2}\] Certificates -- not checked/);
    assert.match(r.stdout, /Alerts go by: email to owner@phones\.test/);
    assert.match(r.stdout, /No outside check is set \(WATCHDOG_PING_URL\): if this whole server dies, nothing will tell you/);
    assert.match(r.stdout, /nothing was recorded and nobody was told/);
    assert.equal(fs.existsSync(box.stateFile), false);
    assert.deepEqual(box.mail(), []);
    // Twice by hand is still not "two runs in a row".
    await box.run(['--once']);
    assert.deepEqual(box.mail(), []);
    box.healthy();
    const fine = await box.run(['--once']);
    assert.equal(fine.code, 0);
    assert.match(fine.stdout, /Nothing that was checked is wrong/);
  });

  test('--test-alert sends one marked test by every route that is set, and says which worked', async () => {
    const hook = await receiver('test-alert');
    const ping = await receiver('test-ping');
    try {
      const box = await fresh({
        ALERT_WEBHOOK_URL: `${hook.origin}/services/hook-token-9f8e7d6c`,
        WATCHDOG_PING_URL: `${ping.origin}/ping-token-1a2b3c4d`,
        ALERT_SMS: '+14155550123',
        SMS_FROM_NUMBER: '+14155550100',
        SMS_PROVIDER: 'simulated',
      });
      hook.state.status = 404;
      const r = await box.run(['--test-alert'], { ...hook.trust });
      assert.equal(r.code, 0, 'one route worked');
      assert.match(r.stdout, /SENT {6}Email to owner@phones\.test/);
      assert.match(r.stdout, /NOT SENT {2}A webhook at localhost:\d+: localhost:\d+ answered 404/);
      assert.match(r.stdout, /not set {3}A text to a number ending 0123: the portal's texting provider is "simulated", which sends nothing/);
      // The certificate of the outside check is not one this run was told to trust.
      assert.match(r.stdout, /NOT VISITED {2}The outside check: localhost:\d+ could not be reached/);
      assert.match(r.stdout, /1 route took the test/);
      assert.doesNotMatch(r.stdout, SECRET_TEXT);
      const mail = box.mail();
      assert.equal(mail.length, 1);
      assert.match(mail[0], /^Subject: \[Skyway\] TEST from the watchdog -- nothing is wrong/m);
      assert.match(mail[0], /THIS IS A TEST/);
      assert.equal(JSON.parse(hook.got[0].body).kind, 'test');
      assert.equal(fs.existsSync(box.stateFile), false, 'a test by hand is not a run');
      assert.deepEqual(box.calls(), [], 'and it checks nothing');
    } finally {
      await hook.close();
      await ping.close();
    }
  });

  test('--test-alert with nothing that works says so, exits 1, and says what to type', async () => {
    const box = await fresh({ ALERT_EMAIL: null, MAIL_FROM: null });
    const r = await box.run(['--test-alert']);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /not set {3}Email to nobody: no address is set: put ALERT_EMAIL=you@yourdomain in server\/\.env/);
    assert.match(r.stdout, /NOTHING WAS SENT/);
    assert.match(r.stdout, /Set ALERT_EMAIL=you@yourdomain in /);

    const noTransport = await fresh({ MAIL_DRIVER: 'none' });
    const none = await noTransport.run(['--test-alert']);
    assert.equal(none.code, 1);
    assert.match(none.stdout, /Email to owner@phones\.test: the portal has no mail transport set up/);
  });

  test('an argument it does not know is refused with the usage, and does nothing', async () => {
    const box = await fresh();
    const r = await box.run(['--delete-everything']);
    assert.equal(r.code, 2);
    assert.match(r.stdout, /--once --verbose/);
    assert.match(r.stdout, /--test-alert/);
    assert.deepEqual(box.calls(), []);
    assert.equal((await box.run(['--help'])).code, 0);
  });

  test('it writes one bounded file and nothing else, however long something stays wrong', async () => {
    const box = await fresh({ MAIL_DRIVER: 'smtp', SMTP_HOST: '127.0.0.1', SMTP_PORT: '1' });
    trunkDown(box);
    let largest = 0;
    for (let i = 0; i < 8; i++) {
      await box.run();
      age(box, 7 * HOUR);
      largest = Math.max(largest, fs.statSync(box.stateFile).size);
    }
    assert.deepEqual(fs.readdirSync(path.dirname(box.stateFile)).sort(), ['backup-status.json', 'watchdog-state.json']);
    assert.ok(largest < 200_000, `the state file reached ${largest} bytes`);
    assert.ok(box.state().outbox.length <= OUTBOX_MAX_PER_ROUTE);
  });
});
