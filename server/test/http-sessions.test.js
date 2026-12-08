import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_SESSION_LIMIT, FD_MARGIN, establishedOn, httpSettings, openFileLimit, plainPort, sessionChecks, sessionLimit,
  sessionsTurnedAway, tlsEndpoint, websocketContacts,
} from '../../scripts/lib/asterisk-http.mjs';

/**
 * Asterisk's HTTP session limit.
 *
 * Every connected app's SIP WebSocket is one HTTP session for as long as it
 * is connected, and Asterisk holds `sessionlimit` of them in all -- the
 * shipped http.conf set 100 and called it a limit per address. So the
 * hundred-and-first app could not open its socket or register. 100 is also
 * Asterisk's default when the line is absent, which is why the limit is read
 * as Asterisk reads it rather than looked for.
 */

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SHIPPED = fs.readFileSync(path.join(ROOT, 'deploy/asterisk/http.conf'), 'utf8');

let dir;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-http-sessions-'));
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('the limit, as Asterisk reads http.conf', () => {
  test('the shipped file allows a thousand, and no longer calls it per address', () => {
    const http = httpSettings(SHIPPED);
    assert.equal(sessionLimit(http), 1000);
    assert.doesNotMatch(SHIPPED, /Sessions from one address/);
    assert.match(SHIPPED, /in all, not per address/);
    assert.match(SHIPPED, /LimitNOFILE/);
    assert.deepEqual(tlsEndpoint(http), { host: '127.0.0.1', port: 8089 });
    assert.equal(plainPort(http), 8088);
  });

  test('absent, it is Asterisk\'s default of 100; otherwise what it says', () => {
    assert.equal(sessionLimit(httpSettings('[general]\nenabled = yes\n')), DEFAULT_SESSION_LIMIT);
    assert.equal(DEFAULT_SESSION_LIMIT, 100);
    assert.equal(sessionLimit(httpSettings('[general]\nsessionlimit = 100\n')), 100);
    assert.equal(sessionLimit(httpSettings('[general]\nsessionlimit=250 ; ours\n')), 250);
    // Asterisk falls back to its default for a value it cannot use.
    assert.equal(sessionLimit(httpSettings('[general]\nsessionlimit = 0\n')), 100);
    assert.equal(sessionLimit(httpSettings('[general]\nsessionlimit = lots\n')), 100);
    // Only [general] counts, a comment is not a setting, and the last line wins.
    assert.equal(sessionLimit(httpSettings('[general]\n;sessionlimit = 5\n[post_mappings]\nsessionlimit = 7\n')), 100);
    assert.equal(sessionLimit(httpSettings('[general]\nsessionlimit = 300\nsessionlimit = 400\n')), 400);
  });

  test('the TLS address to ask, from tlsbindaddr', () => {
    assert.deepEqual(tlsEndpoint({ tlsbindaddr: '203.0.113.10:8443' }), { host: '203.0.113.10', port: 8443 });
    assert.deepEqual(tlsEndpoint({ tlsbindaddr: '[::]:8089' }), { host: '::1', port: 8089 });
    assert.deepEqual(tlsEndpoint({ tlsbindaddr: '10.0.0.5' }), { host: '10.0.0.5', port: 8089 });
    assert.deepEqual(tlsEndpoint({}), { host: '127.0.0.1', port: 8089 });
  });
});

describe('what is in use', () => {
  test('established connections on the HTTP ports, IPv4 and IPv6', () => {
    const tcp = [
      '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 00000000:1F99 00000000:0000 0A 00000000:00000000 00:00000000 00000000   995        0 1 1 0 100 0 0 10 0',
      '   1: 0A00000A:1F99 0B7100CB:C822 01 00000000:00000000 02:000A7D2A 00000000   995        0 2 2 0 20 4 30 10 -1',
      '   2: 0A00000A:1F99 0C7100CB:D001 01 00000000:00000000 02:000A7D2A 00000000   995        0 3 2 0 20 4 30 10 -1',
      // Closing, not holding a session any more.
      '   3: 0A00000A:1F99 0D7100CB:D002 06 00000000:00000000 00:00000000 00000000     0        0 0 3 0 0 0 0 0 0',
      // SSH, which is nothing to do with it.
      '   4: 0A00000A:0016 0E7100CB:E001 01 00000000:00000000 02:000A7D2A 00000000     0        0 4 2 0 20 4 30 10 -1',
    ].join('\n');
    const tcp6 = [
      '  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 0000000000000000FFFF00000A00000A:1F99 0000000000000000FFFF0000CB00710F:C350 01 00000000:00000000 02:000A7D2A 00000000   995        0 5 2 0 20 4 30 10 -1',
    ].join('\n');
    assert.equal(establishedOn([tcp, tcp6], [8089, 8088]), 3);
    assert.equal(establishedOn([tcp], [22]), 1);
    assert.equal(establishedOn([], [8089]), 0);
  });

  test('WebSocket contacts, by the app\'s AOR or a URI showing ws', () => {
    // As `pjsip show contacts` prints them: the URI cut short to fit.
    const listed = `
  Contact:  <Aor/ContactUri..............................> <Hash....> <Status> <RTT(ms)..>
==========================================================================================

  Contact:  acme-app-3f9a2b/sip:x8k2j3h4@203.0.113.7:51234;tr 4f0a1b2c3d NonQual       nan
  Contact:  acme-1001/sip:acme-1001@198.51.100.20:5060         9a8b7c6d5e Avail        12.345
  Contact:  other-9/sip:b@198.51.100.21:40000;transport=ws     1a2b3c4d5e NonQual       nan
  Contact:  acme-1002/sip:acme-1002@198.51.100.22:5061;transport=tls 2a3b4c5d6e Avail 9.1

Objects found: 4
`;
    assert.equal(websocketContacts(listed, new Set(['acme-app-3f9a2b'])), 2);
    assert.equal(websocketContacts(listed), 1);
    assert.equal(websocketContacts(''), 0);
  });

  test('Asterisk\'s open-files limit, from /proc/<pid>/limits', () => {
    const limits = [
      'Limit                     Soft Limit           Hard Limit           Units     ',
      'Max processes             63318                63318                processes ',
      'Max open files            1024                 524288               files     ',
    ].join('\n');
    assert.deepEqual(openFileLimit(limits), { soft: 1024, hard: 524288 });
    assert.deepEqual(openFileLimit('Max open files            unlimited            unlimited            files'), { soft: Infinity, hard: Infinity });
    assert.equal(openFileLimit(''), null);
  });

  test('what Asterisk\'s log says it turned away', () => {
    const log = [
      '[Dec  8 09:58:00] NOTICE[2001] res_pjsip_registrar.c: something else',
      '[Dec  8 10:00:01] WARNING[2101] http.c: HTTP session count exceeded 100 sessions.',
      '[Dec  8 10:00:05] WARNING[2102] http.c: HTTP session count exceeded 100 sessions.',
    ].join('\n');
    assert.deepEqual(sessionsTurnedAway(log), { count: 2, limit: 100, last: 'Dec  8 10:00:05' });
    assert.equal(sessionsTurnedAway('[Dec  8 09:58:00] NOTICE[1] x.c: fine'), null);
  });
});

describe('what the doctor says', () => {
  const base = { limit: 100, configured: true, file: '/etc/asterisk/http.conf', contacts: null, apps: 0, nofile: null };
  const only = (results, name) => results.filter((r) => r.name === name);

  test('80% of the limit is a warning, the limit itself broken', () => {
    const [under] = sessionChecks({ ...base, connections: 79 });
    assert.equal(under.level, 'ok');
    assert.match(under.detail, /79 of 100 in use \(79 connected\)/);

    const [busy] = sessionChecks({ ...base, connections: 80 });
    assert.equal(busy.level, 'warn');
    assert.match(busy.detail, /80 of the 100 sessions .* in use .* cannot open its WebSocket or register/);
    assert.match(busy.fix, /set sessionlimit = 1000 in \/etc\/asterisk\/http\.conf, then at a quiet time: sudo asterisk -rx 'module reload http' -- apps reconnect on their own/);

    // The contacts count when it is the larger: an app mid-reconnect is
    // still somebody's phone.
    const [full] = sessionChecks({ ...base, connections: 97, contacts: 100 });
    assert.equal(full.level, 'bad');
    assert.match(full.detail, /next app to connect is turned away/);

    // A limit already raised is doubled in the advice, never lowered.
    const [big] = sessionChecks({ ...base, limit: 1000, connections: 900 });
    assert.match(big.fix, /sessionlimit = 2000/);
  });

  test('the default, unset in http.conf, is said to be the default', () => {
    const [r] = sessionChecks({ ...base, configured: false, connections: 85 });
    assert.match(r.detail, /100 \(Asterisk's default; http\.conf does not set it\)/);
  });

  test('more apps switched on than the limit holds is a warning before the day it bites', () => {
    const [r] = sessionChecks({ ...base, connections: 12, contacts: 10, apps: 140 });
    assert.equal(r.level, 'warn');
    assert.match(r.detail, /140 apps are switched on/);
  });

  test('open files below the limit and a margin is a warning, with the drop-in', () => {
    const low = only(sessionChecks({ ...base, limit: 1000, connections: 10, nofile: { soft: 1024, hard: 524288 } }), 'Asterisk open files');
    assert.equal(low.length, 1);
    assert.equal(low[0].level, 'warn');
    assert.match(low[0].detail, /may open 1024 files.* 1000 sessions/);
    assert.match(low[0].fix, /LimitNOFILE=8192/);
    assert.match(low[0].fix, /systemctl restart asterisk/);
    assert.deepEqual(only(sessionChecks({ ...base, limit: 1000, connections: 10, nofile: { soft: 1000 + FD_MARGIN, hard: 1e6 } }), 'Asterisk open files'), []);
    assert.deepEqual(only(sessionChecks({ ...base, limit: 1000, connections: 10, nofile: { soft: Infinity, hard: Infinity } }), 'Asterisk open files'), []);
    assert.deepEqual(only(sessionChecks({ ...base, connections: 10, nofile: { soft: 1024, hard: 4096 } }), 'Asterisk open files'), []);
  });

  test('sessions the log says were turned away count while that is still the limit', () => {
    const turnedAway = { count: 3, limit: 100, last: 'Dec  8 10:00:05' };
    const said = sessionChecks({ ...base, connections: 10, turnedAway });
    assert.deepEqual(said.map((r) => r.level), ['ok', 'warn']);
    assert.match(said[1].detail, /turned away 3 connection\(s\) over its limit of 100, the last at Dec {2}8 10:00:05/);
  });

  test('a lower limit in the log than in http.conf may be a raise never applied, and is said so', () => {
    // update.sh has raised the file to 1000 and left the reload for a quiet
    // time that has not come. Asterisk still holds 100: the morning's 140
    // apps fill it, and the file says there is room for ten times that.
    const turnedAway = { count: 37, limit: 100, last: 'Dec  9 08:14:52' };
    const said = sessionChecks({ ...base, limit: 1000, connections: 100, contacts: 100, apps: 140, turnedAway });
    assert.deepEqual(said.map((r) => r.level), ['ok', 'warn']);
    assert.match(said[1].detail, new RegExp(
      'turned away 37 connection\\(s\\) at a limit of 100, the last at Dec {2}9 08:14:52, and /etc/asterisk/http\\.conf ' +
        'says 1000 -- unless its HTTP server was reloaded after that, Asterisk is still holding 100'));
    // The file is right already; what is missing is Asterisk reading it.
    assert.equal(said[1].fix, 'at a quiet time: sudo asterisk -rx \'module reload http\' -- apps reconnect on their own');

    // With no timestamp to give, the rest is still said.
    const [, undated] = sessionChecks({ ...base, limit: 1000, connections: 10, turnedAway: { ...turnedAway, last: null } });
    assert.match(undated.detail, /at a limit of 100, and \/etc\/asterisk\/http\.conf says 1000/);
  });
});

describe('update.sh raises the shipped limit and nothing else', () => {
  const update = fs.readFileSync(path.join(ROOT, 'scripts/update.sh'), 'utf8');
  const block = update.slice(
    update.indexOf('# ---- room for every app\'s WebSocket'),
    update.indexOf('# ---- keep the switch\'s logs from filling the disk'),
  );
  /** A word for the shell, quoted. */
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

  /** One update over an http.conf saying `text`, with Asterisk's open-files limit `nofile`. */
  function runUpdate(name, text, { nofile = 65536 } = {}) {
    const t = path.join(dir, name);
    fs.mkdirSync(path.join(t, 'proc', '4242'), { recursive: true });
    const conf = path.join(t, 'http.conf');
    fs.writeFileSync(conf, text, { mode: 0o640 });
    fs.writeFileSync(path.join(t, 'asterisk.pid'), '4242\n');
    fs.writeFileSync(path.join(t, 'proc', '4242', 'limits'),
      `Limit                     Soft Limit           Hard Limit           Units     \nMax open files            ${nofile}                 524288               files     \n`);
    let script = block;
    for (const [from, to] of [
      ['HTTP_CONF=/etc/asterisk/http.conf', `HTTP_CONF=${q(conf)}`],
      ['ASTERISK_PIDFILE=/var/run/asterisk/asterisk.pid', `ASTERISK_PIDFILE=${q(path.join(t, 'asterisk.pid'))}`],
      ['PROC=/proc', `PROC=${q(path.join(t, 'proc'))}`],
    ]) {
      assert.equal(script.split(`\n${from}\n`).length, 2, `the update no longer sets ${from}`);
      script = script.replace(`\n${from}\n`, `\n${to}\n`);
    }
    const r = spawnSync('bash', ['-c', `set -euo pipefail\nsay() { printf '%s\\n' "$*"; }\n${script}`], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const backups = fs.readdirSync(t).filter((f) => /^http\.conf\.\d{14}\.bak$/.test(f));
    return { ...r, conf: fs.readFileSync(conf, 'utf8'), mode: fs.statSync(conf).mode & 0o777, backups, t };
  }

  test('the shipped line becomes 1000, with a backup, and the reload is left to the operator', () => {
    const old = SHIPPED.replace('sessionlimit = 1000\n', 'sessionlimit = 100\n');
    assert.notEqual(old, SHIPPED);
    const r = runUpdate('shipped', old);
    assert.equal(r.conf, old.replace('sessionlimit = 100\n', 'sessionlimit = 1000\n'));
    assert.equal(r.mode, 0o640);
    assert.equal(r.backups.length, 1);
    assert.equal(fs.readFileSync(path.join(r.t, r.backups[0]), 'utf8'), old);
    assert.match(r.stdout, /Raised sessionlimit in .* from 100 to 1000/);
    assert.match(r.stdout, /sudo asterisk -rx 'module reload http'/);
    assert.doesNotMatch(r.stdout, /LimitNOFILE/);
  });

  test('any other value, or none, is somebody\'s choice and is kept', () => {
    for (const [name, text] of [
      ['other', '[general]\nsessionlimit = 250\n'],
      ['spelled', '[general]\nsessionlimit=100\n'],
      ['commented', '[general]\n;sessionlimit = 100\n'],
      ['absent', '[general]\nenabled = yes\n'],
    ]) {
      const r = runUpdate(name, text);
      assert.equal(r.conf, text, name);
      assert.equal(r.stdout, '', name);
      assert.deepEqual(r.backups, [], name);
    }
  });

  test('an open-files limit too low for it is said, with the drop-in', () => {
    const r = runUpdate('low-nofile', '[general]\nsessionlimit = 100\n', { nofile: 1024 });
    assert.match(r.stdout, /Asterisk may open only 1024 files/);
    assert.match(r.stdout, /LimitNOFILE=8192/);
    assert.match(r.stdout, /sudo systemctl daemon-reload && sudo systemctl restart asterisk/);
  });
});
