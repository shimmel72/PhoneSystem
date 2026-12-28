import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { NO_SWITCH } from './helpers/real-switch.js';
import {
  addressRefusal, ceiling, inUse, mayRing, readDevices, readOptions, readSound, readTimes, readTotals, report, rounds, shortfalls, soundBetween, switchesRunning, whereIs,
} from '../../scripts/lib/sip-load.mjs';

/**
 * The load test of the switch: above all what it will not do. It can start
 * hundreds of calls, so an address that is not this machine, a switch that
 * customers' phones are on, and any number that is somebody's are all refused
 * before the first packet.
 */

const ROOT = path.join(import.meta.dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'sip-load-test.mjs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sip-load-plan-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const options = (...argv) => {
  const { options: o, error } = readOptions(argv);
  assert.equal(error, undefined, error);
  return o;
};

describe('which address it will load', () => {
  test('this machine, by any of its addresses or a name for one', async () => {
    const own = ['192.0.2.10'];
    const lookup = async (h) => ({ localhost: [{ address: '127.0.0.1' }, { address: '::1' }], 'pbx.example.com': [{ address: '192.0.2.10' }], 'split.example.com': [{ address: '127.0.0.1' }, { address: '198.51.100.7' }] })[h] ?? [];
    for (const [host, here] of [['127.0.0.1', true], ['127.9.9.9', true], ['::1', true], ['192.0.2.10', true], ['localhost', true], ['pbx.example.com', true], ['198.51.100.7', false], ['split.example.com', false]]) {
      assert.equal((await whereIs(host, { own, lookup })).here, here, host);
    }
    await assert.rejects(whereIs('nowhere.example.com', { own, lookup }), /no address/);
  });

  test('another one only when told that it is theirs, and that nobody is using it', () => {
    const at = { host: 'pbx.example.com', here: false };
    assert.match(addressRefusal(at, {}), /not this machine.*--i-own-this-server/);
    assert.match(addressRefusal(at, { 'nobody-is-using-it': true }), /--i-own-this-server/);
    assert.match(addressRefusal(at, { 'i-own-this-server': true }), /cannot be seen from here.*--nobody-is-using-it/);
    assert.equal(addressRefusal(at, { 'i-own-this-server': true, 'nobody-is-using-it': true }), '');
    assert.equal(addressRefusal({ host: 'localhost', here: true }, {}), '');
  });

  test('the command refuses before it looks for anything else to do', () => {
    const file = path.join(dir, 'devices');
    fs.writeFileSync(file, 'a;pw;1001\nb;pw;1002\n');
    // A stand-in that says when it is run: nothing may be sent.
    const sipp = path.join(dir, 'bin', 'sipp');
    fs.mkdirSync(path.dirname(sipp), { recursive: true });
    fs.writeFileSync(sipp, `#!/bin/sh\necho ran >> ${dir}/ran\n`, { mode: 0o755 });
    const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 20_000, env: { PATH: `${path.dirname(sipp)}:${process.env.PATH}`, TMPDIR: dir } });
    const far = run('--server', '203.0.113.9', '--devices', file);
    assert.equal(far.status, 2);
    assert.match(far.stderr, /203\.0\.113\.9 is not this machine/);
    assert.match(run('--server', '203.0.113.9', '--devices', file, '--i-own-this-server').stderr, /cannot be seen from here/);
    assert.match(run('--sever', '203.0.113.9').stderr, /--sever is not an option/);
    fs.writeFileSync(file, 'a;pw;1001\nb;pw;911\n');
    assert.match(run('--server', '203.0.113.9', '--devices', file, '--i-own-this-server', '--nobody-is-using-it').stderr, /911 is never rung/);
    assert.equal(fs.existsSync(path.join(dir, 'ran')), false);
  });
});

describe('whether anybody is using the switch', () => {
  const contacts = (...rows) => ['', '  Contact:  <Aor/ContactUri..............................> <Hash....> <Status> <RTT(ms)..>', '==========', '', ...rows.map((r) => `  Contact:  ${r}`), '', `Objects found: ${rows.length}`].join('\n');
  const NONE = 'No objects found.\n';
  const quiet = '0 active channels\n0 active calls\n12 calls processed\n';
  const one = [{ pid: 7, conf: '' }];
  const ask = (c, ch = quiet) => (_conf, command) => (command.startsWith('pjsip') ? c : ch);

  test('a phone signed in stops it, reachable at this moment or not', () => {
    assert.match(inUse({ switches: one, ask: ask(contacts('acme-1001/sip:acme-1001@198.51.100.4:5060 0a1b2c3d4e Avail 12.3')) }), /^1 phone is signed in/);
    assert.match(inUse({ switches: one, ask: ask(contacts('acme-1001/sip:acme-1001@198.51.100.4:5060 0a1b2c3d4e Avail 12.3', 'acme-1002/sip:acme-1002@198.51.100.4:5061 0a1b2c3d4f Unavail nan')) }), /^2 phones are signed in/);
  });
  test('one of the portal’s own test phones stops it as a real phone does: somebody is trying a call', () => {
    assert.match(inUse({ switches: one, ask: ask(contacts('acme-test-k3v9qz/sip:acme-test-k3v9qz@127.0.0.1:40112 0a1b2c3d4e Avail 0.4')) }), /^1 phone is signed in/);
  });
  test('the carrier, the 911 route and the AI provider are not phones', () => {
    const ours = contacts('trunk-1/sip:sip.telnyx.com:5060 0a1b2c3d4e Avail 9', 'telnyx-emergency-aor/sip:sip.telnyx.com:5060 0a1b2c3d4f Avail 9', 'ai-agent/sip:sip.telnyx.com:5061 0a1b2c3d50 Avail 9');
    assert.equal(inUse({ switches: one, ask: ask(ours) }), '');
    assert.equal(inUse({ switches: one, ask: ask(NONE) }), '');
    // A customer's phone whose name merely begins like a trunk's is a phone.
    // And so is one whose account has the word in its own name.
    for (const aor of ['emergency-vet-clinic-1001', 'telnyx-emergency-1001', 'st-mary-emergency-1001']) assert.match(inUse({ switches: one, ask: ask(contacts(`${aor}/sip:x@198.51.100.4:5060 0a1b2c3d4e Avail 9`)) }), /1 phone/, aor);
    assert.match(inUse({ switches: one, ask: ask(contacts('trunk-1-office/sip:x@198.51.100.4:5060 0a1b2c3d4e Avail 9')) }), /1 phone/);
  });
  test('the test’s own phones on the switch it is testing are not customers', () => {
    const rows = ['load-1/sip:load-1@127.0.0.1:5060 0a1b2c3d4e Avail 9', 'load-2/sip:load-2@127.0.0.1:5060 0a1b2c3d4f Avail 9'];
    assert.equal(inUse({ switches: one, mine: ['load-1', 'load-2'], ask: ask(contacts(...rows)) }), '');
    assert.match(inUse({ switches: one, mine: ['load-1'], ask: ask(contacts(...rows)) }), /^1 phone is/);
  });
  test('a call that is up stops it, and so does a switch that will not say', () => {
    assert.match(inUse({ switches: one, ask: ask(NONE, '2 active channels\n1 active call\n') }), /call up/);
    for (const answers of [ask(''), ask(NONE, ''), ask("No such command 'pjsip show contacts'")]) assert.match(inUse({ switches: one, ask: answers }), /could not be asked.*sudo/);
  });
  test('every switch on the machine is asked, except the test’s own', () => {
    const asked = [];
    const said = inUse({ switches: [{ pid: 1, conf: '/own' }, { pid: 2, conf: '' }, { pid: 3, conf: '/etc/other.conf' }], not: [1], ask: (conf, c) => (asked.push(conf), c.startsWith('pjsip') ? NONE : quiet) });
    assert.equal(said, '');
    assert.deepEqual([...new Set(asked)], ['', '/etc/other.conf']);
    assert.equal(inUse({ switches: [], ask: () => assert.fail('nothing to ask') }), '');
  });
  test('switches are found among what is running, and their consoles are not', () => {
    const proc = path.join(dir, 'proc');
    const put = (pid, comm, ...args) => {
      fs.mkdirSync(path.join(proc, String(pid)), { recursive: true });
      fs.writeFileSync(path.join(proc, String(pid), 'comm'), `${comm}\n`);
      fs.writeFileSync(path.join(proc, String(pid), 'cmdline'), `${args.join('\0')}\0`);
    };
    put(10, 'asterisk', '/usr/sbin/asterisk', '-f', '-C', '/etc/asterisk/asterisk.conf');
    put(11, 'asterisk', '/usr/sbin/asterisk', '-g', '-f', '-p', '-U', 'asterisk');
    put(12, 'asterisk', 'asterisk', '-rvvv');
    put(13, 'asterisk', 'asterisk', '-C', '/x', '-rx', 'core show channels');
    put(14, 'node', 'node', 'asterisk');
    fs.mkdirSync(path.join(proc, '15'));
    assert.deepEqual(switchesRunning({ proc }), [{ pid: 10, conf: '/etc/asterisk/asterisk.conf' }, { pid: 11, conf: '' }]);
  });
});

describe('what it will ring', () => {
  test('never a service number, and outside only the numbers kept for fiction', () => {
    for (const n of ['911', '9911', '933', '988', '711', '411', '611', '1911', '+1911', '+911']) for (const where of ['inside', 'outside']) assert.throws(() => mayRing(n, where), /never rung/, n);
    for (const n of ['1001', '20000', '88']) assert.equal(mayRing(n), n);
    for (const n of ['+12165550100', '13035550199']) assert.equal(mayRing(n, 'outside'), n);
    for (const n of ['+12165551234', '+12025550200', '18005550100x', '+442079460000', '1001']) assert.throws(() => mayRing(n, 'outside'), /may ring/, n);
    for (const n of ['+12165550100', '*97', '9', '12165550100', '1001\nx', '']) assert.throws(() => mayRing(n), /may ring/, n);
  });
  test('a file of phones is read whole or not at all', () => {
    assert.deepEqual(readDevices('# made for this\nacme-9001;pw1;9001\n\nacme-9002;pw2;9002\r\n'), [{ user: 'acme-9001', password: 'pw1', number: '9001' }, { user: 'acme-9002', password: 'pw2', number: '9002' }]);
    for (const [text, why] of [['a;b;9001', /at least two/], ['a;b;9001\na;b;911', /911 is never rung/], ['a;b;9001\nc;d', /Line 2/], ['a;b;9001\nc;d];9002', /Line 2/], ['a;b;9001\nc;d;+12165550100', /may ring/]]) {
      assert.throws(() => readDevices(text), why);
    }
    // The message says which line, and not the password on it.
    assert.throws(() => readDevices('a;secret-word;9001\nb c;secret-word;9002'), (e) => !e.message.includes('secret-word'));
  });
});

describe('what was asked for', () => {
  test('the usual, and the short one', () => {
    const usual = options();
    assert.deepEqual([usual.kinds, usual['max-calls'], usual.step, usual.hold], [['inside', 'out', 'in'], 400, 50, 15]);
    assert.deepEqual([options('--quick')['max-calls'], options('--quick', '--max-calls', '10')['max-calls']], [4, 10]);
    assert.deepEqual([options('--server', '[::1]:5080', '--devices', 'f').host, options('--server', 'pbx.example.com', '--devices', 'f').port], ['::1', 5060]);
  });
  test('a switch in use is only ever given calls inside the account', () => {
    const at = ['--server', '127.0.0.1', '--devices', 'f'];
    assert.deepEqual(options(...at).kinds, ['inside']);
    for (const bad of [[...at, '--kinds', 'inside,out'], [...at, '--record'], ['--server', '127.0.0.1'], ['--devices', 'f'], ['--max-calls', '0'], ['--max-calls', '99999'], ['--hold'], ['--kinds', 'round'], ['--server', '--devices', 'f'], ['--server', 'a:99999', '--devices', 'f'], ['quick']]) {
      assert.ok(readOptions(bad).error, bad.join(' '));
    }
  });
});

describe('what it makes of what it saw', () => {
  test('rounds go up by the step and end at the most asked for', () => {
    assert.deepEqual(rounds({ step: 25, most: 60 }), [25, 50, 60]);
    assert.deepEqual(rounds({ step: 25, most: 50 }), [25, 50]);
    assert.deepEqual(rounds({ step: 25, most: 10 }), [10]);
  });
  test('SIPp’s files and the switch’s own list are read', () => {
    assert.deepEqual(readTimes('Date_ms;response_time_ms;rtd_no\n1.5;12.000000;answered\n2.5;4.000000;answered\n'), [4, 12]);
    assert.deepEqual(readTotals('TotalCallCreated;SuccessfulCall(P);SuccessfulCall(C);FailedCall(C);Retransmissions(C);\n4;1;1;0;0;\n9;3;7;2;1;\n'), { made: 9, ok: 7, failed: 2, resent: 1 });
    assert.deepEqual(readTotals(''), { made: 0, ok: 0, failed: 0, resent: 0 });
    const sound = readSound(`
                                             ...........Receive......... .........Transmit..........
 BridgeId ChannelId ........ UpTime.. Codec.   Count    Lost Pct  Jitter   Count    Lost Pct  Jitter RTT....
 ===========================================================================================================

 0d9bd747 load-20003-0000001 00:00:02 ulaw       90       10   10   0.003     91       0    0   0.003   0.000
 0d9bd747 trunk-1-00000017   00:00:02 ulaw      101K      0    0   0.000     91       0    0   0.003   0.000
          load-20004-0000001 00:00:02 ulaw       100      0    0   0.012     91       0    0   0.003   0.000

Objects found: 3
`);
    assert.deepEqual(sound, { ends: 3, got: 101_190, lost: 10 });
  });
  test('sound that was never sent is told from sound that was lost', () => {
    const [a, at] = [{ ends: 2, got: 100, lost: 0, at: 0 }, 10_000]; // two ends, ten seconds: a thousand packets
    assert.deepEqual(soundBetween(a, { ends: 2, got: 1100, lost: 0, at }), { lostPercent: 0, arrivedPercent: 100 });
    assert.deepEqual(soundBetween(a, { ends: 2, got: 1000, lost: 100, at }), { lostPercent: 10, arrivedPercent: 90 });
    assert.deepEqual(soundBetween(a, { ends: 2, got: 600, lost: 0, at }), { lostPercent: 0, arrivedPercent: 50 });
    assert.deepEqual(soundBetween(a, { ends: 0, got: 0, lost: 0, at }), { lostPercent: 0, arrivedPercent: 0 });
  });
  const good = { size: 50, tried: 50, failed: 0, p50: 8, p95: 20, worst: 30, endsWanted: 100, ends: 100, lostPercent: 0, arrivedPercent: 100, switchCpu: 40, machineCpu: 20 };
  test('a round counts only when its calls connected, quickly, together and with their sound', () => {
    assert.deepEqual(shortfalls(good), []);
    assert.match(shortfalls({ ...good, failed: 1 })[0], /1 of 50 failed/);
    assert.match(shortfalls({ ...good, p95: 1500 })[0], /longer than 1\.5 seconds/);
    assert.match(shortfalls({ ...good, p95: null, failed: 50 })[1], /nothing was answered/);
    // Calls that connect and drop again.
    assert.match(shortfalls({ ...good, ends: 80 })[0], /only 40 of 50/);
    assert.match(shortfalls({ ...good, lostPercent: 2.5 })[0], /2\.5% of the sound/);
    assert.match(shortfalls({ ...good, arrivedPercent: 80 })[0], /80% of the sound arrived.*this machine/);
    assert.match(shortfalls({ size: 100, tried: 1000, failed: 0, p95: 5, speed: 100, took: 30 })[0], /could not be started that fast/);
  });
  test('the most it carried is the last good round before the first bad one', () => {
    const results = [{ ...good, size: 50, why: [] }, { ...good, size: 100, why: [] }, { ...good, size: 150, why: ['3 of 150 failed'] }];
    assert.deepEqual(ceiling(results), { carried: 100, stoppedAt: 150, why: ['3 of 150 failed'] });
    assert.deepEqual(ceiling(results.slice(0, 2)), { carried: 100, stoppedAt: null, why: [] });
    assert.equal(ceiling([results[2]]).carried, 0);
    const machine = { when: '2026-12-27 12:00 UTC', cpu: 'A processor', cores: 4, memoryGb: 16, system: 'Linux', loadBefore: 3, asterisk: '22.8.2', sipp: '3.7.2' };
    const text = report({ machine, ladders: [{ kind: 'inside', results }] });
    assert.match(text, /^Measured 2026-12-27 12:00 UTC on A processor, 4 cores/);
    assert.match(text, /The machine was busy with other work/);
    assert.match(text, /Carried 100\. At 150: 3 of 150 failed\./);
    assert.match(text, /not another server's/);
    assert.doesNotMatch(report({ machine: { ...machine, loadBefore: 0.1 }, ladders: [] }), /busy/);
    // Another server is not this processor.
    const other = report({ machine: { ...machine, against: 'pbx.example.com' }, ladders: [{ kind: 'inside', results: [{ ...good, switchCpu: null, why: [] }] }] });
    assert.match(other, /against pbx\.example\.com/);
    assert.doesNotMatch(other, /this machine's|null/);
  });
});

// Whether SIPp and Asterisk agree with any of the above. Not through the
// command: other suites' switches are running beside this one, and it would
// rightly refuse.
const run = await import('../../scripts/lib/sip-load-run.mjs');
const skip = NO_SWITCH || (run.findSipp() ? false : 'SIPp is not installed here');
describe('a few real calls', { skip }, () => {
  test('phone to phone, out and in, on a switch of its own that is gone afterwards', { timeout: 110_000 }, async () => {
    const at = path.join(dir, 'real');
    fs.mkdirSync(at);
    const pbx = await run.startLoadSwitch({ bin: run.findAsterisk(), dir: at, count: 8 });
    const load = new run.Load({ sipp: run.findSipp(), dir: path.join(at, 'sipp'), target: pbx });
    let asked = 0;
    try {
      const ladders = await run.runLoad({ load, target: pbx, options: options('--quick', '--max-calls', '2'), not: () => (asked++, '') });
      assert.deepEqual(ladders.map((l) => l.kind), ['sign-ins', 'starts', 'inside', 'out', 'in']);
      for (const { kind, results } of ladders) {
        assert.equal(results.length, 1);
        assert.deepEqual(results[0].why, [], `${kind}: ${JSON.stringify(results[0])}`);
        assert.equal(results[0].failed, 0, kind);
      }
      assert.equal(ladders.at(-1).results[0].ends, 4, 'both ends of both calls were seen on the switch');
      assert.equal(asked, 5, 'whether anybody has come back is asked before every round');
      await assert.rejects(run.runLoad({ load, target: pbx, options: options('--quick', '--kinds', 'inside'), not: () => '1 phone is signed in' }), /Stopped: 1 phone/);
    } finally {
      await load.stop();
      await pbx.stop();
    }
    assert.equal(switchesRunning().some((s) => s.pid === pbx.pid), false);
  });
});
