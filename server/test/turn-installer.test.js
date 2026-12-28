import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { iceServers, turnPassword, turnUrls } from '../src/lib/sip.js';
import { askRelay, checkRelays, NEVER, parseTurnUrl, relayVerdict, turnSettingProblems } from '../src/lib/turn-check.js';
import { mediaAddresses } from '../../scripts/lib/media-addresses.mjs';
import { preflight } from '../src/lib/preflight.js';

/**
 * The media relay: its installer, the passwords the portal makes for it, and
 * the check that asks it what it would do.
 *
 * The danger is not a relay that does not work. It is one that works for
 * everybody, or that sends anywhere: nothing about it looks wrong, and it is
 * a way into the network it stands in.
 */

const ROOT = path.join(import.meta.dirname, '..', '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');

// ------------------------------------------------------------- installer ---

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-install-'));
const etc = path.join(dir, 'etc');
const state = path.join(dir, 'state');
const script = path.join(dir, 'install-turn.sh');
const set = (name, text = '') => fs.writeFileSync(path.join(state, name), text);
const has = (name) => fs.existsSync(path.join(state, name));
const conf = () => fs.readFileSync(path.join(etc, 'phonesystem-turn', 'turnserver.conf'), 'utf8');

/** The script as it is, with /etc moved here and the commands that would touch this machine replaced. */
before(() => {
  fs.mkdirSync(path.join(dir, 'bin'));
  for (const f of ['turnserver.conf', 'phonesystem-turn.service']) fs.copyFileSync(path.join(ROOT, 'deploy', 'turn', f), path.join(dir, f));
  fs.writeFileSync(
    script,
    read('deploy', 'turn', 'install-turn.sh')
      .replaceAll('=/etc/', `=${etc}/`)
      .replaceAll('/run/systemd/system', dir)
      .replaceAll(' -o root -g "$WHO"', '').replaceAll(' -o root -g $WHO', '')
      .replace(/^chown .*$/gm, ':'),
  );
  const bin = (name, body) => fs.writeFileSync(path.join(dir, 'bin', name), `#!/bin/bash\ncd '${state}'\n${body}\n`, { mode: 0o755 });
  bin('id', '[ "$1" = -u ] && { [ -f notroot ] && echo 1000 || echo 0; exit 0; }; [ -f user ]');
  bin('useradd', 'touch user');
  bin('sleep', 'exit 0');
  bin('hostname', 'cat addresses');
  bin('ip', 'echo "1.1.1.1 via 203.0.113.1 dev eth0 src $(cut -d" " -f1 addresses) uid 0"');
  bin('getent', 'cat dns 2>/dev/null');
  bin('journalctl', 'echo "the reason, from the journal"');
  bin('dnf', 'touch "ran-dnf"; echo "$@" >> dnf-args; case "$*" in *coturn*) touch installed ;; esac');
  bin('rpm', 'exit 0');
  // Both kinds of program: one that knows the old options and one that does not.
  bin('turnserver', '[ "$1" = --version ] && { cat version; exit 0; }; [ "$1" = --help ] && { [ -f old ] && echo " --no-dtls --no-cli"; exit 0; }; exit 0');
  bin('ss', 'case "$1" in *u) cat udp 2>/dev/null ;; *) cat tcp 2>/dev/null ;; esac; if [ -f running ]; then a=$(sed -n "s/^listening-ip=//p" \'' + etc + '/phonesystem-turn/turnserver.conf\'); echo "x 0 0 $a:3478 *:*"; fi; true');
  bin('systemctl', `v="$1"; shift; [ "$1" = --quiet ] && shift; echo "$v $*" >> calls
case "$v" in
  is-active) [ "$1" = coturn ] && { [ -f theirs ]; exit; }; [ -f running ] ;;
  is-enabled) [ -f theirs ] ;;
  restart) [ -f dies ] || touch running ;;
  disable) rm -f running ;;
esac`);
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));
beforeEach(() => {
  for (const d of [state, etc]) {
    fs.rmSync(d, { recursive: true, force: true });
    fs.mkdirSync(d, { recursive: true });
  }
  fs.mkdirSync(path.join(etc, 'systemd', 'system'), { recursive: true });
  set('addresses', '203.0.113.20 \n');
  set('version', '4.19.2\n');
  set('dns', '203.0.113.20   STREAM turn.example.com\n');
});

const install = (...args) => {
  const r = spawnSync('bash', [script, ...args], { encoding: 'utf8', env: { PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, HOME: dir } });
  return { code: r.status, out: r.stdout + r.stderr };
};
const GOOD = ['--name', 'turn.example.com', '--media', '203.0.113.10'];
const certificate = () => {
  const live = path.join(etc, 'letsencrypt', 'live', 'turn.example.com');
  fs.mkdirSync(live, { recursive: true });
  for (const f of ['fullchain.pem', 'privkey.pem']) fs.writeFileSync(path.join(live, f), `${f} one\n`);
  return live;
};

describe('the relay installer', () => {
  test('a relay that sends to the phone system and to nothing else', () => {
    const r = install(...GOOD);
    assert.equal(r.code, 0, r.out);
    const lines = conf().split('\n').filter((l) => l && !l.startsWith('#'));
    assert.deepEqual(lines.filter((l) => l.startsWith('allowed-peer-ip')), ['allowed-peer-ip=203.0.113.10']);
    for (const l of ['denied-peer-ip=0.0.0.0-255.255.255.255', 'denied-peer-ip=::-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
      'denied-peer-ip=10.0.0.0-10.255.255.255', 'denied-peer-ip=169.254.0.0-169.254.255.255', 'no-tcp-relay', 'use-auth-secret', 'no-tls']) {
      assert.ok(lines.includes(l), l);
    }
    assert.ok(!lines.some((l) => /^(no-auth|allow-loopback|user=|lt-cred-mech)/.test(l)), 'nobody gets in another way');
    assert.ok(!lines.some((l) => l.includes('@')), 'every word is filled in');
    assert.match(lines.find((l) => l.startsWith('static-auth-secret=')), /=[0-9a-f]{64}$/);
    assert.ok(!lines.includes('no-dtls') && !lines.includes('no-cli'), 'a version without these options is not given them');
    assert.equal(fs.statSync(path.join(etc, 'phonesystem-turn', 'turnserver.conf')).mode & 0o007, 0, 'not for everybody to read');
  });

  test('what goes to the portal is in a file only root reads, and not on the screen', () => {
    const r = install(...GOOD);
    const file = path.join(etc, 'phonesystem-turn', 'portal.env');
    const text = fs.readFileSync(file, 'utf8');
    const secret = /^TURN_SECRET=(.+)$/m.exec(text)[1];
    assert.equal(fs.statSync(file).mode & 0o077, 0);
    assert.ok(conf().includes(`static-auth-secret=${secret}`));
    assert.ok(!r.out.includes(secret), 'a password on the screen ends up in somebody’s scrollback');
    const urls = turnUrls(/^TURN_URL=(.+)$/m.exec(text)[1]);
    assert.deepEqual(urls, ['turn:turn.example.com:3478', 'turn:turn.example.com:3478?transport=tcp']);
    assert.ok(urls.every(parseTurnUrl));
  });

  test('running it again keeps the secret, so phones are not cut off', () => {
    install(...GOOD);
    const secret = /^static-auth-secret=.*$/m.exec(conf())[0];
    const r = install('--name', 'turn.example.com', '--media', '203.0.113.11');
    assert.equal(r.code, 0, r.out);
    assert.ok(conf().includes(secret));
    assert.ok(conf().includes('allowed-peer-ip=203.0.113.11'));
  });

  test('with a certificate it answers on 5349, and a renewal is copied without a restart', () => {
    const live = certificate();
    const r = install(...GOOD);
    assert.equal(r.code, 0, r.out);
    assert.match(conf(), /^tls-listening-port=5349$/m);
    assert.match(fs.readFileSync(path.join(etc, 'phonesystem-turn', 'portal.env'), 'utf8'), /turns:turn\.example\.com:5349\?transport=tcp/);
    const hook = path.join(etc, 'letsencrypt', 'renewal-hooks', 'deploy', 'phonesystem-turn.sh');
    const run = (lineage) => spawnSync('sh', [hook], { env: { PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, RENEWED_LINEAGE: lineage } });
    fs.writeFileSync(path.join(live, 'fullchain.pem'), 'two\n');
    run('/etc/letsencrypt/live/another.example.com');
    const copy = path.join(etc, 'phonesystem-turn', 'fullchain.pem');
    assert.match(fs.readFileSync(copy, 'utf8'), /one/, 'another certificate is not this one’s business');
    run(live);
    assert.equal(fs.readFileSync(copy, 'utf8'), 'two\n');
    assert.match(fs.readFileSync(path.join(state, 'calls'), 'utf8'), /^reload phonesystem-turn$/m);
  });

  test('port 443 is refused where the web server has it, with nothing changed', () => {
    certificate();
    // nginx on every address takes the second one too.
    for (const holder of ['0.0.0.0:443', '*:443', '[::]:443', '203.0.113.20:443']) {
      set('tcp', `LISTEN 0 511 ${holder} 0.0.0.0:*\n`);
      const r = install(...GOOD, '--port-443');
      assert.equal(r.code, 1, holder);
      assert.match(r.out, /answers on port 443 here already[\s\S]*Nothing was changed/);
      assert.match(r.out, /second small machine, or a second address/);
      assert.ok(!fs.existsSync(path.join(etc, 'phonesystem-turn')));
      assert.ok(!has('running') && !has('ran-dnf'));
    }
    // On the first address only, the second is free.
    set('addresses', '203.0.113.10 203.0.113.20 \n');
    set('tcp', 'LISTEN 0 511 203.0.113.10:443 0.0.0.0:*\n');
    const r = install(...GOOD, '--listen', '203.0.113.20', '--port-443');
    assert.equal(r.code, 0, r.out);
    assert.match(conf(), /^tls-listening-port=443$/m);
    assert.match(conf(), /^listening-ip=203\.0\.113\.20$/m);
  });

  test('443 without a certificate, or a relay that is there already, changes nothing', () => {
    assert.match(install(...GOOD, '--port-443').out, /needs a certificate/);
    set('theirs');
    const r = install(...GOOD);
    assert.equal(r.code, 1);
    assert.match(r.out, /a relay here already/);
    assert.ok(!fs.existsSync(path.join(etc, 'phonesystem-turn')));
  });

  test('what is typed is held to what it can be', () => {
    for (const args of [
      ['--name', 'turn', '--media', '203.0.113.10'],
      ['--name', 'turn.example.com\nno-auth', '--media', '203.0.113.10'],
      ['--name', 'turn.example.com|e id', '--media', '203.0.113.10'],
      ['--name', 'turn.example.com', '--media', '10.0.0.5'],
      ['--name', 'turn.example.com', '--media', '192.168.1.5'],
      ['--name', 'turn.example.com', '--media', '0.0.0.0'],
      ['--name', 'turn.example.com', '--media', '0.0.0.0-255.255.255.255'],
      ['--name', 'turn.example.com', '--media', '203.0.113.300'],
      ['--name', 'turn.example.com'],
      [...GOOD, '--listen', '198.51.100.7'],
      [...GOOD, '--open-to-all'],
    ]) {
      const r = install(...args);
      assert.equal(r.code, 1, args.join(' '));
      assert.ok(!fs.existsSync(path.join(etc, 'phonesystem-turn')), args.join(' '));
    }
  });

  test('behind a cloud provider’s translation it needs to be told the outside address', () => {
    set('addresses', '10.1.2.3 \n');
    assert.match(install(...GOOD).out, /--public/);
    const r = install(...GOOD, '--public', '203.0.113.20');
    assert.equal(r.code, 0, r.out);
    assert.match(conf(), /^external-ip=203\.0\.113\.20\/10\.1\.2\.3$/m);
    assert.match(conf(), /^listening-ip=10\.1\.2\.3$/m);
  });

  test('one that does not stay up is said so, with the reason, and switched off again', () => {
    set('dies');
    const r = install(...GOOD);
    assert.equal(r.code, 1);
    assert.match(r.out, /did not stay up[\s\S]*the reason, from the journal[\s\S]*switched off again/);
    assert.match(fs.readFileSync(path.join(state, 'calls'), 'utf8'), /^disable --now phonesystem-turn$/m);
  });

  test('an old version is named, and given the options it has', () => {
    set('version', '4.6.1\n');
    set('old');
    const r = install(...GOOD);
    assert.match(r.out, /before 4\.17\.0 has a fault/);
    assert.match(conf(), /^no-cli$/m);
    assert.match(conf(), /^no-dtls$/m);
  });

  test('looking changes nothing, and removing takes away only its own', () => {
    assert.equal(install('--check').code, 0);
    assert.deepEqual(fs.readdirSync(etc), ['systemd']);
    install(...GOOD);
    assert.match(install('--check').out, /sending only to 203\.0\.113\.10/);
    fs.writeFileSync(path.join(etc, 'systemd', 'system', 'coturn.service'), 'theirs\n');
    assert.equal(install('--remove').code, 0);
    assert.ok(!fs.existsSync(path.join(etc, 'phonesystem-turn')) && !has('running'));
    assert.equal(fs.readFileSync(path.join(etc, 'systemd', 'system', 'coturn.service'), 'utf8'), 'theirs\n');
  });

  test('its service keeps to itself', () => {
    const unit = read('deploy', 'turn', 'phonesystem-turn.service');
    assert.match(unit, /^User=phonesystem-turn$/m);
    assert.match(unit, /^CapabilityBoundingSet=CAP_NET_BIND_SERVICE$/m);
    assert.match(unit, /^ProtectSystem=strict$/m);
  });
});

// ------------------------------------------------- the portal's passwords ---

describe('the relay passwords the portal makes', () => {
  const KEYS = ['SIP_REGISTRAR_HOST', 'STUN_URL', 'TURN_URL', 'TURN_SECRET', 'TURN_USERNAME', 'TURN_PASSWORD'];
  const was = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  const env = (values) => {
    for (const k of KEYS) delete process.env[k];
    Object.assign(process.env, values);
  };
  after(() => {
    env({});
    for (const [k, v] of Object.entries(was)) if (v !== undefined) process.env[k] = v;
  });

  test('a fixed name and password go on working exactly as they did', () => {
    env({ STUN_URL: 'stun:s.example.com', TURN_URL: 'turn:t.example.com:3478?transport=udp', TURN_USERNAME: 'u', TURN_PASSWORD: 'p' });
    assert.deepEqual(iceServers(), [{ urls: 'stun:s.example.com' }, { urls: 'turn:t.example.com:3478?transport=udp', username: 'u', credential: 'p' }]);
    env({ STUN_URL: 'stun:s.example.com' });
    assert.deepEqual(iceServers(), [{ urls: 'stun:s.example.com' }]);
    env({});
    assert.deepEqual(iceServers(), []);
  });

  test('with a secret each phone gets its own, and it runs out', () => {
    env({ TURN_URL: 'turn:t.example.com, turns:t.example.com:443?transport=tcp', TURN_SECRET: 'x'.repeat(64), TURN_USERNAME: 'u', TURN_PASSWORD: 'p' });
    const [a, b] = iceServers({ who: 7 });
    assert.equal(a.urls, 'turn:t.example.com');
    assert.equal(b.urls, 'turns:t.example.com:443?transport=tcp');
    assert.deepEqual([a.username, a.credential], [b.username, b.credential]);
    const [until, who] = a.username.split(':');
    assert.equal(who, '7');
    const left = Number(until) - Date.now() / 1000;
    assert.ok(left > 86_000 && left < 86_500, `${left} seconds`);
    assert.equal(a.credential, createHmac('sha1', 'x'.repeat(64)).update(a.username).digest('base64'));
    assert.notEqual(iceServers({ who: 8 })[0].credential, a.credential);
    assert.ok(!JSON.stringify(iceServers()).includes('x'.repeat(64)), 'the secret itself goes to nobody');
  });

  test('settings that cannot work are said at start, and never stop it', () => {
    const none = turnSettingProblems({});
    assert.deepEqual(none, []);
    assert.deepEqual(turnSettingProblems({ TURN_URL: 'turn:a.example.com', TURN_USERNAME: 'u', TURN_PASSWORD: 'p' }), []);
    assert.match(turnSettingProblems({ TURN_SECRET: 'x'.repeat(64) })[0], /TURN_URL is not/);
    assert.match(turnSettingProblems({ TURN_URL: 'https://a.example.com', TURN_SECRET: 'x'.repeat(64) })[0], /browsers will not read/);
    assert.match(turnSettingProblems({ TURN_URL: 'turn:a.example.com' })[0], /no password/);
    const short = turnSettingProblems({ TURN_URL: 'turn:a.example.com', TURN_SECRET: 'short-one' })[0];
    assert.match(short, /short enough to guess/);
    assert.ok(!short.includes('short-one'));
    const report = preflight({ TURN_URL: 'turn:a.example.com', JWT_SECRET: 'y'.repeat(48) });
    assert.ok(report.incomplete.some((l) => /refuse every phone/.test(l)));
    assert.ok(!report.unsafe.some((l) => /relay/.test(l)));
  });
});

// --------------------------------------------------------------- the check ---

/** A relay that does what it is told, right or wrong. */
function standIn({ secret, open = false, reaches }) {
  const s = dgram.createSocket('udp4');
  const COOKIE = Buffer.from([0x21, 0x12, 0xa4, 0x42]);
  const attr = (t, v) => Buffer.concat([Buffer.from([t >> 8, t & 255, v.length >> 8, v.length & 255]), v, Buffer.alloc((4 - (v.length % 4)) % 4)]);
  s.on('message', (m, from) => {
    const type = m.readUInt16BE(0);
    const attrs = {};
    let at = 20;
    let signedTo = null;
    while (at < m.length) {
      const t = m.readUInt16BE(at);
      const n = m.readUInt16BE(at + 2);
      if (t === 8) signedTo = at;
      attrs[t] = m.subarray(at + 4, at + 4 + n);
      at += 4 + n + ((4 - (n % 4)) % 4);
    }
    const answer = (ok, ...parts) => {
      const body = Buffer.concat(parts);
      const head = Buffer.alloc(4);
      head.writeUInt16BE(type | (ok ? 0x100 : 0x110), 0);
      head.writeUInt16BE(body.length, 2);
      s.send(Buffer.concat([head, m.subarray(4, 20), body]), from.port, from.address);
    };
    const error = (code) => answer(false, attr(9, Buffer.from([0, 0, Math.floor(code / 100), code % 100])), attr(0x14, Buffer.from('r')), attr(0x15, Buffer.from('n')));
    const own = attr(0x16, Buffer.from([0, 1, 0, 0, 203 ^ 0x21, 0 ^ 0x12, 113 ^ 0xa4, 20 ^ 0x42]));
    if (!attrs[6]) return open ? answer(true, own) : error(401);
    const user = attrs[6].toString();
    const password = createHmac('sha1', secret).update(user).digest('base64');
    const key = createHash('md5').update(`${user}:r:${password}`).digest();
    const before_ = Buffer.from(m.subarray(0, signedTo));
    before_.writeUInt16BE(signedTo - 20 + 24, 2);
    if (!createHmac('sha1', key).update(before_).digest().equals(attrs[8]) || Number(user.split(':')[0]) < Date.now() / 1000) return error(401);
    if (type === 8) {
      const ip = [...attrs[0x12].subarray(4, 8)].map((b, i) => b ^ COOKIE[i]).join('.');
      return reaches(ip) ? answer(true) : error(403);
    }
    return answer(true, own);
  });
  return new Promise((resolve) => s.bind(0, '127.0.0.1', () => resolve({ url: `turn:127.0.0.1:${s.address().port}`, close: () => s.close() })));
}

describe('asking a relay what it would do', () => {
  const secret = 'k'.repeat(64);
  const media = ['203.0.113.10'];
  const ask = async (relay, pass = turnPassword(secret, { who: 'check' })) => {
    const [r] = await checkRelays({ relays: [relay.url], ...pass, media, timeoutMs: 800 });
    relay.close();
    return r;
  };

  test('one that is set up right', async () => {
    const r = await ask(await standIn({ secret, reaches: (ip) => ip === media[0] }));
    assert.equal(r.level, 'ok', r.detail);
    assert.deepEqual(r.answer.reaches, media);
    assert.equal(r.answer.relayed, '203.0.113.20');
  });

  test('one that is open to everybody, or that sends into a network, is a fault although calls work', async () => {
    assert.match((await ask(await standIn({ secret, open: true, reaches: () => true }))).detail, /without a password/);
    const r = await ask(await standIn({ secret, reaches: () => true }));
    assert.equal(r.level, 'bad');
    assert.match(r.detail, /private addresses \(127\.0\.0\.1/);
    assert.deepEqual(r.answer.reaches.filter((ip) => NEVER.includes(ip)), NEVER);
  });

  test('one with another secret, with passwords that ran out, or for another phone system', async () => {
    const right = () => standIn({ secret, reaches: (ip) => ip === media[0] });
    assert.match((await ask(await right(), turnPassword('z'.repeat(64)))).detail, /refused the username and password/);
    assert.match((await ask(await right(), turnPassword(secret, { days: -1 }))).detail, /refused the username and password/);
    assert.match((await ask(await standIn({ secret, reaches: () => false }))).detail, /refuses to send to this phone system/);
  });

  test('one that does not answer is said to, in good time', async () => {
    const gone = await standIn({ secret, reaches: () => true });
    gone.close();
    const started = Date.now();
    const a = await askRelay({ url: gone.url, username: 'u', credential: 'p', timeoutMs: 400 });
    assert.ok(a.problem);
    assert.ok(Date.now() - started < 3000);
    assert.equal(relayVerdict(a, media).level, 'bad');
    assert.match((await askRelay({ url: 'turn:', username: '', credential: '' })).problem, /not a relay address/);
  });

  test('a phone system behind translation is known by the address phones are told', () => {
    const at = fs.mkdtempSync(path.join(os.tmpdir(), 'media-'));
    fs.mkdirSync(path.join(at, 'pjsip.d'));
    const interfaces = { lo: [{ address: '127.0.0.1', internal: true, family: 'IPv4' }], eth0: [{ address: '10.0.0.5', internal: false, family: 'IPv4' }] };
    fs.writeFileSync(path.join(at, 'pjsip.d', '00-transports.conf'), '[t]\n;external_media_address = 198.51.100.1\n');
    assert.deepEqual(mediaAddresses({ etc: at, interfaces }), ['10.0.0.5']);
    fs.appendFileSync(path.join(at, 'pjsip.d', '00-transports.conf'), 'external_media_address = 203.0.113.10\n');
    assert.deepEqual(mediaAddresses({ etc: at, interfaces }), ['203.0.113.10']);
    fs.rmSync(at, { recursive: true });
  });
});
