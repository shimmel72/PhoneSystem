import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { exemptionPrerequisites } from '../../scripts/lib/switch-logs.mjs';

/**
 * The helper fail2ban asks before it counts a failure.
 *
 * deploy/bin/phonesystem-f2b-ignore runs as root, inside fail2ban, once for
 * each failure the SIP jail finds and each ban the repeat jail reads. Its
 * whole vocabulary is two exit codes: 0 leaves the failure out, 1 counts it.
 * Anything else fail2ban logs as an error and counts anyway, so it must never
 * say anything else -- and everything it cannot answer has to come out as 1,
 * which is what the jails did before it existed.
 *
 * Driven here exactly as fail2ban drives it, with fixture files standing in
 * for the portal's list and the install date.
 */

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HELPER = path.join(ROOT, 'deploy/bin/phonesystem-f2b-ignore');
const LOCAL = path.join(ROOT, 'deploy/fail2ban/jail.d/phonesystem-exemptions.local');

let dir;
let known;

/**
 * Runs the helper under /bin/sh with the list at `file`; returns its exit
 * status, or null if it had to be killed. `bin` goes ahead of PATH, for
 * stand-ins for the commands the helper runs.
 */
function ask(args, { file = known, shell = 'sh', bin, timeout = 10_000 } = {}) {
  const r = spawnSync(shell, [HELPER, ...args], {
    encoding: 'utf8',
    env: { PATH: bin ? `${bin}:${process.env.PATH}` : process.env.PATH, KNOWN_ADDRESSES_FILE: file },
    timeout,
  });
  if (r.error && r.error.code !== 'ETIMEDOUT') throw r.error;
  return r.status;
}

/** A word for the shell, quoted. */
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** Where a command really is, for a stand-in that wraps it. */
const real = (cmd) => spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).stdout.trim();

/** install, without the -o and -g that only root can give. */
const installAsAnybody = () => [
  'n=$#',
  'while [ "$n" -gt 0 ]; do',
  '  a=$1; shift; n=$((n - 1))',
  '  case $a in',
  '    -o|-g) shift; n=$((n - 1)) ;;',
  '    *) set -- "$@" "$a" ;;',
  '  esac',
  'done',
  `exec ${q(real('install'))} "$@"`,
].join('\n');

/** A directory of stand-in commands, each a shell script, to put ahead of PATH. */
function fakeBin(name, scripts) {
  const bin = path.join(dir, name);
  fs.mkdirSync(bin);
  for (const [cmd, body] of Object.entries(scripts)) {
    fs.writeFileSync(path.join(bin, cmd), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  return bin;
}

const LIST =
  '# phonesystem known addresses, written 2026-12-08T12:00:00.000Z\n' +
  '203.0.113.7\tregistered,app\n' +
  '2001:db8::1\tprovisioned\n' +
  '198.51.100.10\tapp\n';

/** Sets a file's modification time `minutes` ago. */
const age = (file, minutes) => {
  const t = new Date(Date.now() - minutes * 60_000);
  fs.utimesSync(file, t, t);
};

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-f2b-ignore-'));
  known = path.join(dir, 'known-addresses');
  fs.writeFileSync(known, LIST);
});

after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('known <ip>: one of our phones', () => {
  test('a listed address is left out of the count, IPv4 and IPv6', () => {
    assert.equal(ask(['known', '203.0.113.7']), 0);
    assert.equal(ask(['known', '198.51.100.10']), 0);
    assert.equal(ask(['known', '2001:db8::1']), 0);
  });

  test('anything else is counted', () => {
    assert.equal(ask(['known', '203.0.113.8']), 1);
    assert.equal(ask(['known', '2001:db8::2']), 1);
    // The first field and all of it: not a prefix, not the reasons column.
    assert.equal(ask(['known', '203.0.113.70']), 1);
    assert.equal(ask(['known', '3.0.113.7']), 1);
  });

  test('a match is the address as written, not a looser one', () => {
    // fail2ban hands IPv6 over compressed and in lower case, as the portal
    // writes it; the same address spelled otherwise did not come from it.
    assert.equal(ask(['known', '2001:DB8::1']), 1);
    assert.equal(ask(['known', '2001:db8:0:0:0:0:0:1']), 1);
  });

  test('something that is not an address is counted, without looking at the list', () => {
    for (const ip of [
      '', '#', '1.2.3', '1.2.3.4.5', '256.1.1.1', '01.2.3.4', '203.0.113.7/32',
      '203.0.113.7 ', ' 203.0.113.7', '2001:db8:::1', '2001:db8::1::2', ':1', '1:',
      '1:2:3:4:5:6:7:8:9', 'fe80::1%eth0', 'localhost', '*', '.*', '$(reboot)',
      '203.0.113.7\n198.51.100.10', 'registered', '<ip>',
    ]) {
      assert.equal(ask(['known', ip]), 1, JSON.stringify(ip));
    }
    assert.equal(ask(['known']), 1, 'no address');
    assert.equal(ask(['known', '203.0.113.7', 'extra']), 1, 'more than fail2ban sends');
  });

  test('IPv6 shapes fail2ban writes are accepted', () => {
    const v6 = ['::1', '::', '1::', '2001:db8:0:1:1:1:1:1', '64:ff9b::102:304', '::ffff:1.2.3.4', 'fe80::a:b:c:d'];
    const file = path.join(dir, 'v6');
    fs.writeFileSync(file, `${v6.map((ip) => `${ip}\tregistered`).join('\n')}\n`);
    for (const ip of v6) assert.equal(ask(['known', ip], { file }), 0, ip);
  });

  test('a list nobody has written for fifteen minutes exempts nobody', () => {
    // The portal writes it every minute. A stale one means the portal is
    // down or wedged, and a list nobody is keeping current is not believed.
    const file = path.join(dir, 'stale');
    fs.writeFileSync(file, LIST);
    age(file, 14);
    assert.equal(ask(['known', '203.0.113.7'], { file }), 0);
    age(file, 16);
    assert.equal(ask(['known', '203.0.113.7'], { file }), 1);
  });

  test('no list, an empty one, a directory, or a symlink to a good one: nobody', () => {
    assert.equal(ask(['known', '203.0.113.7'], { file: path.join(dir, 'missing') }), 1);

    const empty = path.join(dir, 'empty');
    fs.writeFileSync(empty, '');
    assert.equal(ask(['known', '203.0.113.7'], { file: empty }), 1);

    const asDir = path.join(dir, 'a-directory');
    fs.mkdirSync(asDir);
    fs.writeFileSync(path.join(asDir, '203.0.113.7'), '');
    assert.equal(ask(['known', '203.0.113.7'], { file: asDir }), 1);

    // The directory belongs to a service account. A symlink there is not a
    // list the portal wrote, whatever it points at.
    const link = path.join(dir, 'link');
    fs.symlinkSync(known, link);
    assert.equal(ask(['known', '203.0.113.7'], { file: link }), 1);
  });

  test('only the two exit codes, whatever the input', () => {
    for (const args of [[], ['nonsense'], ['known'], ['since'], ['known', '-e'], ['--help']]) {
      const status = ask(args);
      assert.ok(status === 0 || status === 1, `${JSON.stringify(args)} exited ${status}`);
      assert.equal(status, 1);
    }
  });
});

describe('known <ip>: what it reads, and for how long', () => {
  // The list's directory belongs to the portal's service account, and the
  // helper is root. Whatever stands at that name when it is read, the read
  // has to end quickly, end small, and not go anywhere else.

  test('what is put at the name after the checks is not read through', () => {
    // The checks each look the name up for themselves; find is the last of
    // them. This find swaps the list for something else the moment it has
    // answered, every time, where a real one would only win the race now and
    // then.
    const target = path.join(dir, 'somebody-elses');
    fs.writeFileSync(target, LIST);
    const findCmd = real('find');
    for (const [n, [what, swap]] of [
      ['a symlink to a list with the address in it', `ln -sfn ${q(target)} "$f"`],
      ['a symlink to /dev/zero', 'ln -sfn /dev/zero "$f"'],
      ['a FIFO nobody writes to', 'rm -f "$f" && mkfifo "$f"'],
    ].entries()) {
      const file = path.join(dir, `swapped-${n}`);
      fs.writeFileSync(file, '# phonesystem known addresses\n198.51.100.1\tapp\n');
      const bin = fakeBin(`swap-${n}`, {
        find: `f=${q(file)}\nout=$(${q(findCmd)} "$@")\ns=$?\n${swap}\nprintf '%s\\n' "$out"\nexit $s`,
      });
      const started = Date.now();
      assert.equal(ask(['known', '203.0.113.7'], { file, bin }), 1, what);
      // At once: nothing waits for a writer, or reads until it is stopped.
      const took = Date.now() - started;
      assert.ok(took < 4000, `${what}: answered after ${took} ms`);
    }
  });

  test('it reads the first megabyte and no more, and a line cut short there matches nothing', () => {
    const CAP = 1024 * 1024;
    let body = '# phonesystem known addresses\n198.51.100.10\tapp\n';
    // Comment lines up to eleven bytes short of the limit, so that it falls
    // in the middle of the next line, after "203.0.113.7" and before the "0"
    // that makes it a different address.
    const cut = '203.0.113.7';
    while (CAP - cut.length - body.length > 200) body += `#${'-'.repeat(98)}\n`;
    body += `#${'-'.repeat(CAP - cut.length - body.length - 2)}\n`;
    body += '203.0.113.70\tregistered\n198.51.100.99\tapp\n';
    assert.equal(body.slice(CAP - cut.length - 1, CAP), `\n${cut}`);

    const file = path.join(dir, 'large');
    fs.writeFileSync(file, body);
    assert.equal(ask(['known', '198.51.100.10'], { file }), 0, 'listed inside the first megabyte');
    assert.equal(ask(['known', '203.0.113.7'], { file }), 1, 'what is left of a line the limit cut');
    assert.equal(ask(['known', '203.0.113.70'], { file }), 1, 'the line the limit cut');
    assert.equal(ask(['known', '198.51.100.99'], { file }), 1, 'past the limit');
  });

  test('a line with no tab after the address is not one the portal wrote', () => {
    // Every line it writes has one, so a line without is one that was cut
    // short, and may be the start of a longer address.
    const file = path.join(dir, 'no-tab');
    fs.writeFileSync(file, '# phonesystem known addresses\n203.0.113.7\n198.51.100.10\t\n');
    assert.equal(ask(['known', '203.0.113.7'], { file }), 1);
    assert.equal(ask(['known', '198.51.100.10'], { file }), 0);
  });

  test('a read that does not finish is given up on, and the failure counted', () => {
    // Nothing the service account can put there should make the read hang,
    // but the helper is inside fail2ban, and a hang there stops the jail
    // banning anybody until fail2ban's own minute is up. This dd never ends.
    const bin = fakeBin('slow-read', { dd: 'exec sleep 30' });
    const started = Date.now();
    assert.equal(ask(['known', '203.0.113.7'], { bin, timeout: 20_000 }), 1);
    const took = Date.now() - started;
    assert.ok(took < 10_000, `answered after ${took} ms`);
  });
});

describe('since <marker> <time>: logged before the repeat jail existed', () => {
  const T = 1765190000;
  let marker;

  before(() => {
    marker = path.join(dir, 'repeat-jail-since');
    fs.writeFileSync(marker, `${T}\n`);
  });

  test('a ban logged before the marker is left out; at or after it, counted', () => {
    assert.equal(ask(['since', marker, String(T - 1)]), 0);
    assert.equal(ask(['since', marker, String(T - 86400 * 28)]), 0);
    assert.equal(ask(['since', marker, String(T)]), 1);
    assert.equal(ask(['since', marker, String(T + 1)]), 1);
  });

  test('fail2ban\'s fractional time, either side of the marker', () => {
    // Python prints the float: 1765189999.75 is still before 1765190000.
    assert.equal(ask(['since', marker, `${T - 1}.75`]), 0);
    assert.equal(ask(['since', marker, `${T - 1}.999999`]), 0);
    assert.equal(ask(['since', marker, `${T}.0`]), 1);
    assert.equal(ask(['since', marker, `${T}.25`]), 1);
  });

  test('a missing, empty, malformed or symlinked marker counts everything', () => {
    assert.equal(ask(['since', path.join(dir, 'no-marker'), '1']), 1);
    for (const [name, body] of [
      ['m-empty', ''],
      ['m-words', 'yesterday\n'],
      ['m-negative', '-5\n'],
      ['m-fraction', `${T}.5\n`],
      ['m-huge', `${'9'.repeat(30)}\n`],
    ]) {
      const m = path.join(dir, name);
      fs.writeFileSync(m, body);
      assert.equal(ask(['since', m, '1']), 1, name);
    }
    const link = path.join(dir, 'm-link');
    fs.symlinkSync(marker, link);
    assert.equal(ask(['since', link, '1']), 1);
  });

  test('tolerates the line ending date +%s leaves, and a CRLF', () => {
    const m = path.join(dir, 'm-crlf');
    fs.writeFileSync(m, `${T}\r\n`);
    assert.equal(ask(['since', m, String(T - 1)]), 0);
  });

  test('a time that is not a time is counted -- including the tag fail2ban did not fill in', () => {
    // fail2ban also asks when it restores its bans at start, and then has
    // no time to give: the jail file quotes the tag, so it arrives as it is.
    for (const t of ['<time>', '', 'now', '-1', '1e9', '.5', '5.', '1.2.3', '1765189999 ', '9'.repeat(30)]) {
      assert.equal(ask(['since', marker, t]), 1, JSON.stringify(t));
    }
    assert.equal(ask(['since', marker]), 1, 'no time');
    assert.equal(ask(['since', marker, '1', 'extra']), 1);
  });
});

describe('the helper is POSIX sh', () => {
  test('it answers the same under dash and bash in POSIX mode', (t) => {
    const shells = ['dash', 'bash'].filter((s) => spawnSync('sh', ['-c', `command -v ${s}`]).status === 0);
    if (!shells.length) return t.skip('neither dash nor bash is installed here');
    const marker = path.join(dir, 'm-shells');
    fs.writeFileSync(marker, '1765190000\n');
    for (const shell of shells) {
      const run = (args) =>
        spawnSync(shell, shell === 'bash' ? ['--posix', HELPER, ...args] : [HELPER, ...args], {
          env: { PATH: process.env.PATH, KNOWN_ADDRESSES_FILE: known },
        }).status;
      assert.equal(run(['known', '203.0.113.7']), 0, shell);
      assert.equal(run(['known', '203.0.113.8']), 1, shell);
      assert.equal(run(['known', '2001:db8::1']), 0, shell);
      assert.equal(run(['since', marker, '1765189999.5']), 0, shell);
      assert.equal(run(['since', marker, '1765190000']), 1, shell);
      assert.equal(run([]), 1, shell);
    }
  });

  test('no bash-only constructs', () => {
    const src = fs.readFileSync(HELPER, 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    assert.match(fs.readFileSync(HELPER, 'utf8'), /^#!\/bin\/sh\n/);
    assert.match(src, /^set -u$/m);
    for (const [what, re] of [
      ['[[ ]]', /\[\[/],
      ['local', /\blocal\s/],
      ['arrays', /\w+=\(/],
      ['$(( )) with ++', /\+\+/],
      ['function keyword', /\bfunction\s+\w+\s*\{?\s*$/m],
      ['source', /\bsource\s/],
      ['echo -e', /echo -e/],
      ['$\'..\'', /\$'/],
      ['==', /\[ [^\]]*==/],
    ]) {
      assert.doesNotMatch(src.replace(/awk '[\s\S]*?\n\s*'/g, ''), re, what);
    }
  });

  test('it is installed executable, and never touches the network', () => {
    assert.ok(fs.statSync(HELPER).mode & 0o111, 'not executable in the repository');
    assert.doesNotMatch(fs.readFileSync(HELPER, 'utf8'), /\b(curl|wget|nc|ssh|dig|host|getent)\s/);
  });
});

describe('the jails call it the way it expects', () => {
  const local = fs.readFileSync(LOCAL, 'utf8');
  const section = (name) => {
    const at = local.indexOf(`[${name}]`);
    const next = local.indexOf('\n[', at + 1);
    return local.slice(at, next === -1 ? undefined : next);
  };
  const setting = (text, key) => (new RegExp(`^${key}\\s*=\\s*(.*)$`, 'm').exec(text) ?? [])[1];

  test('the SIP jail asks about the address, cached by address', () => {
    const sip = section('phonesystem-asterisk');
    assert.equal(setting(sip, 'ignorecommand'), '/usr/local/sbin/phonesystem-f2b-ignore known <ip>');
    assert.equal(setting(sip, 'ignorecache'), 'key="<ip>", max-count=1000, max-time=5m');
  });

  test('the repeat jail asks about the time, quoted, with no cache', () => {
    const repeat = section('phonesystem-repeat');
    assert.equal(
      setting(repeat, 'ignorecommand'),
      '/usr/local/sbin/phonesystem-f2b-ignore since /var/lib/phonesystem/repeat-jail-since "<time>"',
    );
    // A cache keyed on anything but the time would answer one ban for all of
    // an address's bans, before and after the marker alike.
    assert.equal(setting(repeat, 'ignorecache'), undefined);
  });

  test('the override sets nothing else, so the admin\'s .conf files keep every other setting', () => {
    const keys = local
      .split('\n')
      .filter((l) => /^[a-z]/i.test(l))
      .map((l) => l.split('=')[0].trim());
    assert.deepEqual(keys, ['ignorecommand', 'ignorecache', 'ignorecommand']);
  });

  test('the quoted tag reaches the helper as one argument, and a real time as a time', () => {
    // What fail2ban runs, through /bin/sh as it does, with and without the
    // tag filled in. Unquoted, the second would be a shell syntax error and
    // an error in fail2ban's log for every permanent ban at every start.
    const marker = path.join(dir, 'm-quoted');
    fs.writeFileSync(marker, '1765190000\n');
    const line = `${HELPER} since ${marker} "<time>"`;
    const run = (cmd) => spawnSync('/bin/sh', ['-c', cmd], { env: { PATH: process.env.PATH } }).status;
    assert.equal(run(line.replace('<time>', '1765189999.5')), 0);
    assert.equal(run(line), 1);
  });
});

describe('the update restarts the repeat jail only when its count is wrong', () => {
  // scripts/update.sh's part for these files, run as it is, with fail2ban,
  // systemctl and the system's directories stood in for. Restarting the
  // repeat jail throws away every ban it has counted, and fail2ban does not
  // read them again: it carries on from where it had got to in each log. So
  // a restart is for a count that is wrong, not for every new copy of the
  // file.
  const update = fs.readFileSync(path.join(ROOT, 'scripts/update.sh'), 'utf8');
  const block = update.slice(
    update.indexOf('# ---- our own phones are not attackers'),
    update.indexOf('# ---- the third ban is for good'),
  );
  const shipped = fs.readFileSync(LOCAL, 'utf8');

  /** The shipped file with one thing in it changed, as an older copy would be. */
  const variant = (...pairs) => {
    let text = shipped;
    for (let i = 0; i < pairs.length; i += 2) {
      assert.ok(text.includes(pairs[i]), pairs[i]);
      text = text.replace(pairs[i], pairs[i + 1]);
    }
    return text;
  };

  /**
   * One update, on a server with `installed` as its copy of the .local (or
   * none) and the date already written or not. Returns what fail2ban-client
   * was asked, a call a line, and what the update said.
   */
  function runUpdate(name, { installed, since = true }) {
    const t = path.join(dir, `update-${name}`);
    for (const d of ['app/deploy/bin', 'app/deploy/fail2ban/jail.d', 'etc/jail.d', 'sbin']) {
      fs.mkdirSync(path.join(t, d), { recursive: true });
    }
    fs.copyFileSync(HELPER, path.join(t, 'app/deploy/bin/phonesystem-f2b-ignore'));
    fs.copyFileSync(LOCAL, path.join(t, 'app/deploy/fail2ban/jail.d/phonesystem-exemptions.local'));
    fs.writeFileSync(path.join(t, 'etc/jail.d/phonesystem-asterisk.conf'), '[phonesystem-asterisk]\nenabled = true\n');
    if (installed !== undefined) fs.writeFileSync(path.join(t, 'etc/jail.d/phonesystem-exemptions.local'), installed);
    if (since) {
      fs.mkdirSync(path.join(t, 'lib/phonesystem'), { recursive: true });
      fs.writeFileSync(path.join(t, 'lib/phonesystem/repeat-jail-since'), '1765190000\n');
    }

    const log = path.join(t, 'fail2ban-client.log');
    const bin = fakeBin(`update-${name}-bin`, {
      // Answers yes to everything: the configuration is good, fail2ban is
      // running, and so is the repeat jail.
      'fail2ban-client': `printf '%s\\n' "$*" >> ${q(log)}`,
      systemctl: 'exit 0',
      install: installAsAnybody(),
    });

    let script = block;
    for (const [from, to] of [
      ['F2B_ETC=/etc/fail2ban', `F2B_ETC=${q(path.join(t, 'etc'))}`],
      ['IGNORE_DST=/usr/local/sbin/phonesystem-f2b-ignore', `IGNORE_DST=${q(path.join(t, 'sbin/phonesystem-f2b-ignore'))}`],
      ['REPEAT_SINCE=/var/lib/phonesystem/repeat-jail-since', `REPEAT_SINCE=${q(path.join(t, 'lib/phonesystem/repeat-jail-since'))}`],
    ]) {
      assert.equal(script.split(`\n${from}\n`).length, 2, `the update no longer sets ${from}`);
      script = script.replace(`\n${from}\n`, `\n${to}\n`);
    }
    const r = spawnSync('bash', ['-c', `set -euo pipefail\nsay() { printf '%s\\n' "$*"; }\nAPP=${q(path.join(t, 'app'))}\n${script}`], {
      encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}` },
    });
    assert.equal(r.status, 0, r.stderr);
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
    // Never a reload of everything, and never the repeat jail reloaded
    // without a restart: a reload after a log rotation counts that week's
    // bans twice.
    assert.ok(!calls.includes('reload'), calls.join(' | '));
    assert.ok(!calls.includes('reload phonesystem-repeat'), calls.join(' | '));
    return {
      calls,
      out: r.stdout,
      restarted: calls.includes('reload --restart phonesystem-repeat'),
      sipReloaded: calls.includes('reload phonesystem-asterisk'),
      installed: fs.readFileSync(path.join(t, 'etc/jail.d/phonesystem-exemptions.local'), 'utf8'),
    };
  }

  test('the date just written: restarted, so bans from before it are no longer counted', () => {
    for (const [name, installed] of [['first', undefined], ['date-only', shipped]]) {
      const r = runUpdate(name, { installed, since: false });
      assert.ok(r.sipReloaded, name);
      assert.ok(r.restarted, name);
      assert.match(r.out, /repeat-offender jail was restarted to count from now/, name);
      assert.doesNotMatch(r.out, /leaves out of its count has changed/, name);
      assert.equal(r.installed, shipped, name);
    }
  });

  test('nothing changed: neither jail is touched', () => {
    const r = runUpdate('unchanged', { installed: shipped });
    assert.deepEqual(r.calls, []);
  });

  test('a comment changed, in either section: the SIP jail is reloaded, the repeat jail left alone', () => {
    const r = runUpdate('comments', {
      installed: variant(
        '# OUR OWN PHONES are not counted.', '# Our own phones are left out.',
        '# BANS FROM BEFORE THIS JAIL EXISTED are not counted.', '# Bans from before this jail are left out.',
      ),
    });
    assert.equal(r.installed, shipped);
    assert.ok(r.sipReloaded);
    assert.ok(!r.restarted, r.calls.join(' | '));
    assert.doesNotMatch(r.out, /restarted/);
  });

  test('only the SIP jail\'s settings changed: the repeat jail is left alone', () => {
    const r = runUpdate('sip-only', { installed: variant('max-time=5m', 'max-time=10m') });
    assert.ok(r.sipReloaded);
    assert.ok(!r.restarted, r.calls.join(' | '));
  });

  test('what the repeat jail leaves out changed: restarted, since it counted by the old rule', () => {
    const r = runUpdate('repeat-changed', {
      installed: variant('repeat-jail-since "<time>"', 'repeat-jail-since <time>'),
    });
    assert.ok(r.restarted);
    assert.match(r.out, /What the repeat-offender jail leaves out of its count has changed/);
    assert.match(r.out, /repeat-offender jail was restarted to count from now/);
  });

  test('no copy before, with the date already written: restarted, since it was counting everything', () => {
    // The date written by hand, or a copy fail2ban refused and the update
    // took back out: the jail has been running without being told what to
    // leave out.
    const r = runUpdate('no-copy', { installed: undefined });
    assert.ok(r.restarted);
  });
});

describe('the doctor\'s fixes put the helper and the date in before the jail files', () => {
  // Two of its fixes copy deploy/fail2ban/jail.d/ as it is, and that now
  // includes the .local that has both jails ask the helper. Copied on its
  // own, every question is an error in fail2ban's log, and the repeat jail
  // counts four weeks of bans from before it was installed.

  /** The commands, run through stand-ins for sudo and install, into `t`. */
  function prepare(t) {
    const helper = path.join(t, 'sbin', 'phonesystem-f2b-ignore');
    const since = path.join(t, 'lib', 'phonesystem', 'repeat-jail-since');
    fs.mkdirSync(path.dirname(helper), { recursive: true });
    const bin = path.join(t, 'bin');
    if (!fs.existsSync(bin)) {
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, 'sudo'), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
      fs.writeFileSync(path.join(bin, 'install'), `#!/bin/sh\n${installAsAnybody()}\n`, { mode: 0o755 });
    }
    const r = spawnSync('sh', ['-c', exemptionPrerequisites(ROOT, { helper, since })], {
      encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}` },
    });
    assert.equal(r.status, 0, r.stderr);
    return { helper, since };
  }

  test('the helper is installed, and the date written', () => {
    const t = path.join(dir, 'doctor-fresh');
    const before = Math.floor(Date.now() / 1000);
    const { helper, since } = prepare(t);
    assert.equal(fs.readFileSync(helper, 'utf8'), fs.readFileSync(HELPER, 'utf8'));
    assert.equal(fs.statSync(helper).mode & 0o777, 0o755);
    const written = fs.readFileSync(since, 'utf8');
    assert.match(written, /^\d+\n$/);
    assert.ok(Number(written) >= before && Number(written) <= before + 60, written);
    assert.equal(fs.statSync(since).mode & 0o777, 0o644);
    // And it is a date the helper reads.
    assert.equal(ask(['since', since, String(Number(written) - 1)]), 0);
  });

  test('a date already there is the one the jail was installed on, and stays', () => {
    const t = path.join(dir, 'doctor-again');
    const { since } = prepare(t);
    fs.writeFileSync(since, '1765190000\n');
    // Its directory as somebody left it, which is theirs.
    fs.chmodSync(path.dirname(since), 0o750);
    prepare(t);
    assert.equal(fs.readFileSync(since, 'utf8'), '1765190000\n');
    fs.rmSync(since);
    prepare(t);
    assert.match(fs.readFileSync(since, 'utf8'), /^\d+\n$/);
    assert.equal(fs.statSync(path.dirname(since)).mode & 0o777, 0o750);
  });

  test('both fixes that copy jail.d copy it after them, and nothing else copies it', () => {
    const doctor = fs.readFileSync(path.join(ROOT, 'scripts/asterisk-doctor.mjs'), 'utf8');
    const copy = 'sudo cp -r ${jailFile}/jail.d/* /etc/fail2ban/jail.d/';
    assert.equal(doctor.split(copy).length, 2, 'jail.d is copied in one place');
    const at = doctor.indexOf(copy);
    const defined = doctor.lastIndexOf('const copyJails = `${exemptionPrerequisites(', at);
    assert.ok(defined !== -1 && at - defined < 200, 'the copy is not the one that comes after the prerequisites');
    for (const fix of ['sudo systemctl enable --now fail2ban', 'sudo systemctl restart fail2ban']) {
      assert.ok(doctor.includes(`\${copyJails} && ${fix}`), fix);
    }
  });
});
