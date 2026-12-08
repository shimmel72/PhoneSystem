import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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

describe('the shipped http.conf', () => {
  test('allows a thousand, and no longer calls it per address', () => {
    assert.match(SHIPPED, /^sessionlimit = 1000$/m);
    assert.doesNotMatch(SHIPPED, /^sessionlimit = 100$/m);
    assert.doesNotMatch(SHIPPED, /Sessions from one address/);
    assert.match(SHIPPED, /in all, not per address/);
    assert.match(SHIPPED, /LimitNOFILE/);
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
