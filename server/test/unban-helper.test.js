import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Unbanning from the portal, through the root helper.
 *
 * The helper exists because the obvious mechanism does not work on a properly
 * hardened install: `NoNewPrivileges=true` makes sudo impossible, so the
 * pinned sudoers grant is correct and inert at the same time. What replaces it
 * is a spool directory and a systemd path unit, and the part worth testing is
 * the contract between the two halves -- the portal writes an address, the
 * helper writes a result, and neither can be made to do anything else.
 *
 * The helper is shell running as root, so its input validation is tested
 * directly rather than through the portal. The portal validates too, but
 * "the only writer is the one we had in mind" is exactly the assumption a
 * root process does not get to make.
 */

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HELPER = path.join(ROOT, 'deploy/bin/phonesystem-unban');

let dir;
let spool;
let fakeClient;
/** Every command the fake fail2ban-client was asked to run. */
const calls = () => {
  try {
    return fs.readFileSync(path.join(dir, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
};

/**
 * A stand-in for fail2ban-client that records what it was asked and answers
 * the way the real one does: two jails, only one of which has the address.
 */
function writeFakeClient(body) {
  fakeClient = path.join(dir, 'fail2ban-client');
  fs.writeFileSync(fakeClient, body, { mode: 0o755 });
}

const NORMAL_CLIENT = `#!/bin/sh
echo "$@" >> "$(dirname "$0")/calls.log"
case "$1" in
  status)
    if [ -z "\${2:-}" ]; then
      # Single quotes: fail2ban draws this list with a backtick, which inside
      # double quotes would be command substitution.
      echo 'Status'
      echo '|- Number of jail:      2'
      echo '\`- Jail list:   phonesystem-asterisk, sshd'
      exit 0
    fi
    exit 0
    ;;
  set)
    # $2 jail, $3 unbanip, $4 address
    if [ "$2" = "phonesystem-asterisk" ]; then
      echo 1
      exit 0
    fi
    echo "IP $4 is not banned"
    exit 255
    ;;
esac
exit 1
`;

function runHelper() {
  return execFileSync('sh', [HELPER], {
    encoding: 'utf8',
    env: { ...process.env, UNBAN_SPOOL: spool, FAIL2BAN_CLIENT: fakeClient },
  });
}

/** Put a request in the spool the way the portal does: write, then rename. */
function request(token, body) {
  const file = path.join(spool, `${token}.req`);
  fs.writeFileSync(`${file}.tmp`, body);
  fs.renameSync(`${file}.tmp`, file);
  return file;
}

const result = (token) => JSON.parse(fs.readFileSync(path.join(spool, `${token}.res`), 'utf8'));

describe('the unban helper', () => {
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unban-'));
    spool = path.join(dir, 'spool');
    fs.mkdirSync(spool);
    writeFakeClient(NORMAL_CLIENT);
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('lifts the ban in the jail that has it, and does not call that a failure elsewhere', () => {
    fs.rmSync(path.join(dir, 'calls.log'), { force: true });
    request('a1', '203.0.113.9\n');
    runHelper();

    const res = result('a1');
    assert.deepEqual(res.lifted, ['phonesystem-asterisk']);
    // sshd said "not banned". That is the ordinary case when several jails
    // are running and one caught them, not something to show an operator.
    assert.deepEqual(res.failed, []);
    assert.equal(res.reason, null);

    // Both jails were asked, because somebody locked out does not know which
    // one caught them.
    assert.ok(calls().includes('set phonesystem-asterisk unbanip 203.0.113.9'));
    assert.ok(calls().includes('set sshd unbanip 203.0.113.9'));
  });

  test('takes the request away once it has acted on it', () => {
    assert.equal(fs.existsSync(path.join(spool, 'a1.req')), false);
  });

  test('refuses anything that is not an address, without running a command', () => {
    fs.rmSync(path.join(dir, 'calls.log'), { force: true });
    request('a2', '203.0.113.9; rm -rf /\n');
    runHelper();

    assert.match(result('a2').reason, /not look like an IP address/);
    assert.deepEqual(result('a2').lifted, []);
    // The point of the test: nothing reached fail2ban-client at all.
    assert.deepEqual(calls(), []);
  });

  test('reads one line, so a request cannot smuggle a second command', () => {
    fs.rmSync(path.join(dir, 'calls.log'), { force: true });
    request('a3', '203.0.113.9\n198.51.100.7\n');
    runHelper();

    const asked = calls().filter((c) => c.startsWith('set'));
    assert.equal(asked.length, 2, 'two jails, one address');
    assert.ok(asked.every((c) => c.endsWith('203.0.113.9')));
  });

  test('says so when fail2ban is not answering, rather than reporting success', () => {
    writeFakeClient('#!/bin/sh\nexit 1\n');
    request('a4', '203.0.113.9\n');
    runHelper();

    const res = result('a4');
    assert.deepEqual(res.lifted, []);
    assert.match(res.reason, /not running|no jails/i);
    writeFakeClient(NORMAL_CLIENT);
  });

  test('reports a real refusal, with a message that cannot break the result file', () => {
    writeFakeClient(`#!/bin/sh
case "$1" in
  status) echo '\`- Jail list:   phonesystem-asterisk' ;;
  set) echo 'ERROR "quoted" and \\\\ backslashed'; exit 255 ;;
esac
`);
    request('a5', '203.0.113.9\n');
    runHelper();

    const res = result('a5');
    assert.deepEqual(res.lifted, []);
    assert.equal(res.failed.length, 1);
    assert.equal(res.failed[0].jail, 'phonesystem-asterisk');
    // Quotes and backslashes are dropped rather than escaped: this only ever
    // carries a fail2ban error, and a message missing a quote is a far smaller
    // problem than a result file the portal cannot parse.
    assert.match(res.failed[0].error, /ERROR/);
    assert.doesNotMatch(res.failed[0].error, /["\\]/);
    writeFakeClient(NORMAL_CLIENT);
  });

  test('handles several requests in one wake-up', () => {
    request('b1', '203.0.113.1\n');
    request('b2', '203.0.113.2\n');
    runHelper();

    assert.deepEqual(result('b1').lifted, ['phonesystem-asterisk']);
    assert.deepEqual(result('b2').lifted, ['phonesystem-asterisk']);
  });

  test('does nothing at all when there is no spool directory', () => {
    const gone = path.join(dir, 'nothing-here');
    const out = execFileSync('sh', [HELPER], {
      encoding: 'utf8',
      env: { ...process.env, UNBAN_SPOOL: gone, FAIL2BAN_CLIENT: fakeClient },
    });
    assert.equal(out.trim(), '');
  });
});

describe('the portal talking to the helper', () => {
  let mod;
  let localDir;
  let localSpool;

  before(async () => {
    localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unban-portal-'));
    localSpool = path.join(localDir, 'spool');
    process.env.UNBAN_SPOOL = localSpool;
    // Short, so the "nobody answered" case does not cost the suite eight
    // seconds. The production default is generous because a cold oneshot
    // start is not instant.
    process.env.UNBAN_TIMEOUT_MS = '1200';
    mod = await import('../src/services/fail2ban.js');
  });

  after(() => {
    delete process.env.UNBAN_SPOOL;
    delete process.env.UNBAN_TIMEOUT_MS;
    fs.rmSync(localDir, { recursive: true, force: true });
  });

  test('rejects an address that is not one before anything is written', async () => {
    await assert.rejects(() => mod.unban('not-an-ip; rm -rf /'), /does not look like an IP address/);
    assert.equal(fs.existsSync(localSpool), false, 'nothing should have been spooled');
  });

  test('creates the spool, waits, and reports what the helper did', async () => {
    fs.mkdirSync(localSpool, { recursive: true });
    const client = path.join(localDir, 'fail2ban-client');
    fs.writeFileSync(client, NORMAL_CLIENT, { mode: 0o755 });

    const pending = mod.unban('203.0.113.9');
    // Stand in for the systemd path unit noticing the directory filled up.
    const tick = setTimeout(() => {
      execFileSync('sh', [HELPER], {
        env: { ...process.env, UNBAN_SPOOL: localSpool, FAIL2BAN_CLIENT: client },
      });
    }, 200);

    const res = await pending;
    clearTimeout(tick);
    assert.deepEqual(res.lifted, ['phonesystem-asterisk']);
    assert.equal(res.reason, null);
  });

  test('says nothing was lifted, and why, when no helper is listening', async () => {
    const res = await mod.unban('198.51.100.4');
    assert.deepEqual(res.lifted, []);
    // Naming all three mechanisms matters: the operator has typically just
    // installed the sudoers grant and is looking at a unit that cannot use it.
    assert.match(res.reason, /NoNewPrivileges/);
    assert.match(res.fix, /phonesystem-unban/);
  });

  test('takes its request back when nobody comes, rather than leaving it to be acted on later', () => {
    const left = fs.readdirSync(localSpool).filter((f) => f.endsWith('.req'));
    assert.deepEqual(left, []);
  });
});
