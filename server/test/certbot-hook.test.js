import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseCertificate } from '../../scripts/lib/certificates.mjs';
import { HOW, daysFromNow, makeCertificate, renewalConf } from './helpers/certificates.js';

/**
 * The hook that gives Asterisk its copy of the Let's Encrypt certificate.
 *
 * It ran on every renewal and copied nothing: the host it looked for
 * defaulted to sip.example.com, certbot never says what a certificate is
 * for, so every lineage "did not cover" it and the hook exited 0. Asterisk
 * served its old copy until the day it expired, and every app sat on
 * "Registering..." -- and update.sh never installed the hook anyway.
 *
 * Run here as certbot and update.sh run it, against fixture lineages, with
 * stand-ins for install (whose -o and -g only root can give) and asterisk.
 */

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOK = path.join(ROOT, 'deploy/asterisk/certbot-deploy-hook.sh');

let dir;
let bin;

/** A word for the shell, quoted. */
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** install, without the -o and -g that only root can give. */
const INSTALL_AS_ANYBODY = [
  '#!/bin/sh',
  'n=$#',
  'while [ "$n" -gt 0 ]; do',
  '  a=$1; shift; n=$((n - 1))',
  '  case $a in',
  '    -o|-g) shift; n=$((n - 1)) ;;',
  '    *) set -- "$@" "$a" ;;',
  '  esac',
  'done',
  `exec ${q(spawnSync('sh', ['-c', 'command -v install'], { encoding: 'utf8' }).stdout.trim())} "$@"`,
  '',
].join('\n');

const SIP = 'sip.cloud.test';

/**
 * A server's worth of directories: live/ with the lineages named, keys/ for
 * Asterisk, and somewhere for the portal's .env. Each lineage is
 * [name, { names, from, until }].
 */
function server(name, lineages, { keys, env } = {}) {
  const t = path.join(dir, name);
  fs.mkdirSync(path.join(t, 'live'), { recursive: true });
  // certbot's own README, which the lineage search must skip.
  fs.writeFileSync(path.join(t, 'live', 'README'), 'This directory contains your keys and certificates.\n');
  const certs = {};
  for (const [lineage, spec] of lineages) certs[lineage] = makeCertificate(path.join(t, 'live', lineage), spec);
  if (keys) makeCertificate(path.join(t, 'keys'), keys);
  if (env !== undefined) fs.writeFileSync(path.join(t, 'portal.env'), env);
  const s = {
    t,
    certs,
    live: path.join(t, 'live'),
    keys: path.join(t, 'keys'),
    env: path.join(t, 'portal.env'),
    /** Asterisk's copy, or null. */
    copy: () => (fs.existsSync(path.join(s.keys, 'fullchain.pem'))
      ? fs.readFileSync(path.join(s.keys, 'fullchain.pem'), 'utf8') : null),
    /** What asterisk was asked, a call a line. */
    reloads: () => (fs.existsSync(path.join(t, 'asterisk.log'))
      ? fs.readFileSync(path.join(t, 'asterisk.log'), 'utf8').trim().split('\n') : []),
  };
  return s;
}

/** Runs the hook against a server from server(), with `env` on top. */
function hook(s, env = {}, args = []) {
  return spawnSync('sh', [HOOK, ...args], {
    encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      LETSENCRYPT_LIVE: s.live,
      ASTERISK_KEYS: s.keys,
      PORTAL_ENV: s.env,
      ASTERISK_LOG: path.join(s.t, 'asterisk.log'),
      ...env,
    },
  });
}

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-certbot-hook-'));
  bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'install'), INSTALL_AS_ANYBODY, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'asterisk'), '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$ASTERISK_LOG"\n', { mode: 0o755 });
});

after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('which certificate the hook copies', () => {
  test('the host given as SIP_HOST: its lineage is copied and Asterisk\'s HTTP server reloaded', () => {
    const s = server('sip-host', [
      ['cloud.test', { names: ['cloud.test', SIP] }],
      ['portal.cloud.test', { names: ['portal.cloud.test'] }],
    ]);
    const r = hook(s, { SIP_HOST: SIP });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(s.copy(), s.certs['cloud.test']);
    assert.equal(fs.readFileSync(path.join(s.keys, 'privkey.pem'), 'utf8'),
      fs.readFileSync(path.join(s.live, 'cloud.test', 'privkey.pem'), 'utf8'));
    assert.equal(fs.statSync(path.join(s.keys, 'privkey.pem')).mode & 0o777, 0o640);
    assert.deepEqual(s.reloads(), ['-rx module reload http']);
    assert.match(r.stdout, /installed .*cloud\.test into .* for sip\.cloud\.test/);
    // The transport on 5061 is not reloaded by this, and certbot's log says so.
    assert.match(r.stdout, /5061.*sudo systemctl restart asterisk/);
  });

  test('SIP_REGISTRAR_HOST from the portal\'s .env, read as dotenv reads it', () => {
    const s = server('dot-env', [
      ['wild', { names: ['*.cloud.test'] }],
      ['other', { names: ['other.test'] }],
    ], {
      env: [
        '# the portal',
        'SIP_REGISTRAR_HOST=other.test',
        'PUBLIC_URL=https://portal.cloud.test',
        // The last one counts, quoted, with a comment, as a URI with a port:
        // the portal takes the host out of that, and so does the hook.
        `export SIP_REGISTRAR_HOST="sips:${SIP}:5061"   # the app's server\r`,
        '',
      ].join('\n'),
    });
    const r = hook(s);
    assert.equal(r.status, 0, r.stderr);
    // A wildcard covers the host without being named for it.
    assert.equal(s.copy(), s.certs.wild);
  });

  test('the .env is read, never run', () => {
    const marker = path.join(dir, 'sourced');
    const s = server('not-sourced', [['cloud.test', { names: [SIP] }]], {
      env: `SIP_REGISTRAR_HOST=${SIP}\ntouch ${marker}\nX=$(touch ${marker})\nSIP_REGISTRAR_HOST=$(touch ${marker})\n`,
    });
    const r = hook(s);
    assert.ok(!fs.existsSync(marker), 'a line of the .env was run');
    // The last setting is not a host, so there is nothing from the .env and
    // no certificate in keys/ to go by.
    assert.equal(r.status, 1);
    assert.equal(s.copy(), null);
  });

  test('with no setting, the names in the certificate Asterisk has now', () => {
    // The live switch: its copy expired on the day, with the renewal of the
    // same certificate sitting in live/.
    const s = server('served-names', [
      ['cloud.test', { names: ['cloud.test', SIP] }],
      // Shares one of its names, and is not it.
      ['portal', { names: ['cloud.test', 'www.cloud.test'], until: daysFromNow(85) }],
    ], {
      keys: { names: ['cloud.test', SIP], from: daysFromNow(-100), until: daysFromNow(-16) },
      env: 'SIP_REGISTRAR_HOST=\n',
    });
    const r = hook(s);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(s.copy(), s.certs['cloud.test']);
  });

  test('a lineage certbot renewed that does not cover the host is left alone, exit 0', () => {
    // certbot runs the hook once per lineage it renews, so most runs on a
    // host with several certificates are about somebody else's.
    const s = server('other-lineage', [
      ['cloud.test', { names: [SIP] }],
      ['portal.cloud.test', { names: ['portal.cloud.test'] }],
    ], { keys: { names: [SIP], until: daysFromNow(20) }, env: `SIP_REGISTRAR_HOST=${SIP}\n` });
    const before = s.copy();
    const r = hook(s, { RENEWED_LINEAGE: path.join(s.live, 'portal.cloud.test') });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(s.copy(), before);
    assert.deepEqual(s.reloads(), []);
    assert.match(r.stdout, /not for sip\.cloud\.test .*nothing to do/);

    // And the one that does is copied, trailing slash and all.
    const ours = hook(s, { RENEWED_LINEAGE: `${path.join(s.live, 'cloud.test')}/` });
    assert.equal(ours.status, 0, ours.stderr);
    assert.equal(s.copy(), s.certs['cloud.test']);
  });

  test('no host from anywhere: exit 1, said, nothing copied', () => {
    const s = server('no-host', [['cloud.test', { names: [SIP] }]]);
    const r = hook(s);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /no SIP host to find a certificate for: SIP_REGISTRAR_HOST is not set/);
    assert.equal(s.copy(), null);
    assert.deepEqual(s.reloads(), []);
  });

  test('a host no lineage covers: exit 1, with the certbot command', () => {
    const s = server('uncovered', [['apex', { names: ['cloud.test'] }]], { env: `SIP_REGISTRAR_HOST=${SIP}\n` });
    const r = hook(s);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /no certificate under .* covers sip\.cloud\.test/);
    assert.match(r.stderr, /certbot --expand -d <your other domains> -d sip\.cloud\.test/);
  });

  test('a host with no Asterisk: nothing to do, exit 0, whatever certbot renewed', () => {
    // A portal-only host whose own certificate is a wildcard covering the SIP
    // host as well. A hook put there by hand runs after each of its renewals,
    // and used to fail every time: copying into an /etc/asterisk that is not
    // there, with an asterisk group that does not exist, or, with no SIP host
    // set, finding nothing to look for.
    const s = server('portal-only', [['cloud.test', { names: ['cloud.test', '*.cloud.test'] }]], {
      env: `SIP_REGISTRAR_HOST=${SIP}\n`,
    });
    const noAsterisk = { ASTERISK_KEYS: path.join(s.t, 'etc-asterisk', 'keys') };
    for (const env of [
      { RENEWED_LINEAGE: path.join(s.live, 'cloud.test') },
      { RENEWED_LINEAGE: path.join(s.live, 'cloud.test'), PORTAL_ENV: path.join(s.t, 'no.env') },
      {},
    ]) {
      const r = hook(s, { ...noAsterisk, ...env });
      assert.equal(r.status, 0, `${JSON.stringify(env)}: ${r.stderr}`);
      assert.match(r.stdout, /no Asterisk on this host \(.*etc-asterisk is missing\); nothing to do/);
    }
    assert.ok(!fs.existsSync(path.join(s.t, 'etc-asterisk')), 'the hook made a directory for an Asterisk that is not there');
    assert.deepEqual(s.reloads(), []);
    // Asked which certificate is Asterisk's, it has none to name.
    assert.equal(hook(s, noAsterisk, ['--lineage']).status, 1);
  });

  test('of two lineages that cover it, the one that expires last; --lineage only says which', () => {
    const s = server('two', [
      ['cloud.test', { names: [SIP], until: daysFromNow(30) }],
      ['cloud.test-0001', { names: [SIP], until: daysFromNow(85) }],
      ['cloud.test-0002', { names: [SIP], until: daysFromNow(60) }],
    ], { env: `SIP_REGISTRAR_HOST=${SIP}\n` });
    const r = hook(s, {}, ['--lineage']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), path.join(s.live, 'cloud.test-0001'));
    assert.equal(s.copy(), null);
    assert.deepEqual(s.reloads(), []);
  });
});

describe('update.sh installs the hook and refreshes a stale copy', () => {
  // scripts/update.sh's part for the certificate, run as it is, with the
  // system's directories stood in for.
  const update = fs.readFileSync(path.join(ROOT, 'scripts/update.sh'), 'utf8');
  const block = update.slice(
    update.indexOf('# ---- Asterisk\'s copy of the certificate'),
    update.indexOf('# ---- keep the switch\'s logs from filling the disk'),
  );

  /**
   * One update on a server from server(), whose app checkout has the hook
   * and a server/.env saying `envText`. `asterisk: false` is a host with no
   * /etc/asterisk. `renewal` is certbot's renewal configurations, as
   * { lineage: text }.
   */
  function runUpdate(s, { envText = `SIP_REGISTRAR_HOST=${SIP}\n`, asterisk = true, renewal = {} } = {}) {
    const app = path.join(s.t, 'app');
    fs.mkdirSync(path.join(app, 'deploy/asterisk'), { recursive: true });
    fs.mkdirSync(path.join(app, 'server'), { recursive: true });
    fs.copyFileSync(HOOK, path.join(app, 'deploy/asterisk/certbot-deploy-hook.sh'));
    fs.writeFileSync(path.join(app, 'server/.env'), envText);
    const le = path.join(s.t, 'letsencrypt');
    if (!fs.existsSync(le)) {
      fs.mkdirSync(le);
      fs.symlinkSync(s.live, path.join(le, 'live'));
    }
    for (const [lineage, text] of Object.entries(renewal)) {
      fs.mkdirSync(path.join(le, 'renewal'), { recursive: true });
      fs.writeFileSync(path.join(le, 'renewal', `${lineage}.conf`), text);
    }
    const etcAsterisk = path.join(s.t, asterisk ? 'etc-asterisk' : 'no-asterisk');
    if (asterisk) {
      fs.mkdirSync(etcAsterisk, { recursive: true });
      if (fs.existsSync(s.keys) && !fs.existsSync(path.join(etcAsterisk, 'keys'))) {
        fs.renameSync(s.keys, path.join(etcAsterisk, 'keys'));
      }
    }
    s.keys = path.join(etcAsterisk, 'keys');

    let script = block;
    for (const [from, to] of [
      ['LE_ETC=/etc/letsencrypt', `LE_ETC=${q(le)}`],
      ['ASTERISK_KEYS_DIR=/etc/asterisk/keys', `ASTERISK_KEYS_DIR=${q(s.keys)}`],
    ]) {
      assert.equal(script.split(`\n${from}\n`).length, 2, `the update no longer sets ${from}`);
      script = script.replace(`\n${from}\n`, `\n${to}\n`);
    }
    const r = spawnSync('bash', ['-c', `set -euo pipefail\nsay() { printf '%s\\n' "$*"; }\nAPP=${q(app)}\n${script}`], {
      encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}`, ASTERISK_LOG: path.join(s.t, 'asterisk.log') },
    });
    assert.equal(r.status, 0, r.stderr);
    return { ...r, hook: path.join(le, 'renewal-hooks/deploy/asterisk-keys.sh'), app };
  }

  test('an expired copy with the renewal beside it: the hook goes in, and is run now', () => {
    const s = server('update-expired', [['cloud.test', { names: ['cloud.test', SIP] }]], {
      keys: { names: ['cloud.test', SIP], from: daysFromNow(-100), until: daysFromNow(-16) },
    });
    const r = runUpdate(s);
    assert.ok(fs.statSync(r.hook).mode & 0o100, 'the hook is not executable');
    assert.equal(fs.statSync(r.hook).mode & 0o777, 0o755);
    // With this checkout's .env written in, and nothing else changed.
    const installed = fs.readFileSync(r.hook, 'utf8');
    assert.ok(installed.includes(`PORTAL_ENV="\${PORTAL_ENV:-${r.app}/server/.env}"`), installed.slice(0, 3000));
    assert.equal(installed.split('\n').length, fs.readFileSync(HOOK, 'utf8').split('\n').length);

    assert.equal(s.copy(), s.certs['cloud.test']);
    assert.deepEqual(s.reloads(), ['-rx module reload http']);
    assert.match(r.stdout, /Installed .*asterisk-keys\.sh/);
    assert.match(r.stdout, /Copied the certificate in .*cloud\.test to Asterisk \(Asterisk's copy expired /);
    assert.match(r.stdout, /Desk phones on TLS \(5061\) get it/);
    assert.match(r.stdout, /sudo systemctl restart asterisk/);

    // Run again, nothing to do and nothing said.
    const again = runUpdate(s);
    assert.equal(again.stdout, '');
    assert.deepEqual(s.reloads(), ['-rx module reload http']);
  });

  test('a copy older than certbot\'s, or none at all, is refreshed too', () => {
    const older = server('update-older', [['cloud.test', { names: [SIP], until: daysFromNow(85) }]], {
      keys: { names: [SIP], until: daysFromNow(25) },
    });
    const r = runUpdate(older);
    assert.equal(older.copy(), older.certs['cloud.test']);
    assert.match(r.stdout, /Asterisk's copy was older than certbot's/);

    const none = server('update-none', [['cloud.test', { names: [SIP] }]]);
    const n = runUpdate(none);
    assert.equal(none.copy(), none.certs['cloud.test']);
    assert.match(n.stdout, /Asterisk had no copy/);
  });

  test('a current copy is left alone', () => {
    const s = server('update-current', [['cloud.test', { names: [SIP], until: daysFromNow(60) }]]);
    fs.mkdirSync(s.keys, { recursive: true });
    fs.copyFileSync(path.join(s.live, 'cloud.test', 'fullchain.pem'), path.join(s.keys, 'fullchain.pem'));
    const r = runUpdate(s);
    assert.deepEqual(s.reloads(), []);
    assert.doesNotMatch(r.stdout, /Copied/);
  });

  test('a host with no Asterisk gets no hook, and nothing is said', () => {
    // certbot would run it after every renewal of the portal's own
    // certificate, on a host with nothing to copy a certificate to.
    const s = server('update-portal-only', [['cloud.test', { names: [SIP] }]]);
    const r = runUpdate(s, { asterisk: false });
    assert.ok(!fs.existsSync(r.hook), 'the hook was installed on a host with no Asterisk');
    assert.equal(s.copy(), null);
    assert.equal(r.stdout, '');
  });

  test('a switch whose certificate cannot be found is told why', () => {
    const s = server('update-no-host', [['cloud.test', { names: [SIP] }]]);
    const r = runUpdate(s, { envText: '' });
    assert.match(r.stdout, /Could not tell which certificate is Asterisk's/);
    assert.match(r.stdout, /no SIP host to find a certificate for/);
  });

  test('a renewal that has itself expired says certbot is not renewing', () => {
    const s = server('update-certbot-stuck', [['cloud.test', { names: [SIP], from: daysFromNow(-95), until: daysFromNow(-5) }]], {
      keys: { names: [SIP], from: daysFromNow(-120), until: daysFromNow(-30) },
    });
    const r = runUpdate(s);
    assert.match(r.stdout, /certbot's own certificate in .* has expired as well/);
  });

  test('a certificate issued by hand with --manual is said loudly, with the way to make it renew, and the update goes on', () => {
    // The live switch after the hook was mended: certbot had never renewed
    // its certificate, because it could not.
    const s = server('update-manual', [['cloud.test', { names: [SIP], from: daysFromNow(-106), until: daysFromNow(-16) }]], {
      keys: { names: [SIP], from: daysFromNow(-106), until: daysFromNow(-16) },
    });
    const ends = parseCertificate(fs.readFileSync(path.join(s.live, 'cloud.test', 'fullchain.pem'), 'utf8')).notAfter;
    const r = runUpdate(s, { renewal: { 'cloud.test': renewalConf('cloud.test', HOW.manual) } });
    const said = r.stdout;
    assert.match(said, /certbot CANNOT RENEW the switch's certificate, in .*\/live\/cloud\.test\./);
    assert.match(said, /It was issued with certbot --manual, a DNS record put in by hand, and .*renewal\/cloud\.test\.conf\n/);
    assert.match(said, /names no --manual-auth-hook\. It ran out on \d{4}-\d{2}-\d{2}, and every certbot renew/);
    assert.ok(said.includes(`ran out on ${ends.toISOString().slice(0, 10)}`), said);
    assert.match(said, /Until it is renewed, every app sits on "Registering\.\.\."/);
    assert.match(said, new RegExp(`${r.hook.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} copies the renewal to Asterisk`));
    for (const line of [
      '  sudo dnf install python3-certbot-dns-cloudflare    (from EPEL)',
      '    dns_cloudflare_api_token = <token>; then sudo chmod 0600 /etc/letsencrypt/cloudflare.ini',
      '  sudo certbot reconfigure --cert-name cloud.test -a dns-cloudflare \\',
      '    --dns-cloudflare-credentials /etc/letsencrypt/cloudflare.ini --dns-cloudflare-propagation-seconds 30',
      '  sudo certbot renew',
    ]) {
      assert.ok(said.split('\n').includes(line), `${line}\n---\n${said}`);
    }
    assert.match(said, /certbot-dns-\* plugin: docs\/deploy-centos10\.md, 7\.9/);
    assert.match(said, new RegExp(`sudo node ${r.app.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/scripts/asterisk-doctor\.mjs`));
    // Why certbot is not renewing it is known, so the general advice to go
    // and find out is not given beside it.
    assert.doesNotMatch(said, /read what it says/);
    // The update went on: the hook is installed and the copy refreshed all
    // the same (runUpdate has checked the exit status).
    assert.ok(fs.existsSync(r.hook));

    // Still due to be said on the next update, and on every one after it.
    assert.match(runUpdate(s, { renewal: { 'cloud.test': renewalConf('cloud.test', HOW.manual) } }).stdout, /CANNOT RENEW/);
  });

  test('before it runs out, it is said with the date it will', () => {
    const s = server('update-manual-early', [['cloud.test', { names: [SIP], from: daysFromNow(-20), until: daysFromNow(70) }]]);
    fs.mkdirSync(s.keys, { recursive: true });
    fs.copyFileSync(path.join(s.live, 'cloud.test', 'fullchain.pem'), path.join(s.keys, 'fullchain.pem'));
    const r = runUpdate(s, { renewal: { 'cloud.test': renewalConf('cloud.test', HOW.manual) } });
    assert.match(r.stdout, /It runs out on \d{4}-\d{2}-\d{2}, and every certbot renew from a month before that fails on it/);
    assert.match(r.stdout, /When it runs out, every app sits on "Registering\.\.\."/);
    assert.doesNotMatch(r.stdout, /Copied/);
  });

  test('a certificate certbot renews by itself is not mentioned, however its configuration is written', () => {
    const s = server('update-renews', [
      ['cloud.test', { names: [SIP], until: daysFromNow(60) }],
      // The portal's, issued by hand. Not the switch's, so not the update's
      // to talk about; the doctor warns of it.
      ['portal', { names: ['portal.cloud.test'], until: daysFromNow(60) }],
    ]);
    fs.mkdirSync(s.keys, { recursive: true });
    fs.copyFileSync(path.join(s.live, 'cloud.test', 'fullchain.pem'), path.join(s.keys, 'fullchain.pem'));
    runUpdate(s);
    for (const how of [
      HOW.cloudflare,
      HOW.manualWithHook,
      // Quoted, commented and indented as configobj allows.
      ['  authenticator = "manual"   # by hand once', '\'manual_auth_hook\' = \'/usr/local/bin/dns auth.sh\''],
      // In triple quotes, as certbot writes a hook with both kinds of quote
      // in it -- the quote before the closing ones is the value's -- and
      // over several lines, which are the value whatever they look like.
      [...HOW.manual, 'manual_auth_hook = \'\'\'/a.sh "x" \'y\'\'\'\''],
      [...HOW.manual, 'manual_auth_hook = """/a.sh', '[renewalparams]', '# not a comment', 'more"""  # the end'],
    ]) {
      const r = runUpdate(s, { renewal: { 'cloud.test': renewalConf('cloud.test', how), portal: renewalConf('portal', HOW.manual) } });
      assert.equal(r.stdout, '', `${how.join(' / ')}:\n${r.stdout}`);
    }
    // And the ones that do not renew, written the same ways.
    for (const how of [
      [...HOW.manual, 'manual_auth_hook = None'],
      ['authenticator = manual # by hand', 'manual_auth_hook =   # never set'],
      // A subsection's settings are not [renewalparams]'.
      ['authenticator = \'manual\'', '[[not.these]]', 'manual_auth_hook = /not/this/one.sh'],
      // Nor is a line inside another setting's value in triple quotes.
      [...HOW.manual, 'pre_hook = \'\'\'one', 'manual_auth_hook = /in/the/pre/hook.sh', 'two\'\'\''],
      [...HOW.manual, 'manual_auth_hook = \'\'\'\'\'\''],
    ]) {
      const r = runUpdate(s, { renewal: { 'cloud.test': renewalConf('cloud.test', how) } });
      assert.match(r.stdout, /certbot CANNOT RENEW/, how.join(' / '));
    }
  });

  test('no renewal configuration to read: nothing is said by the update, which leaves that to the doctor', () => {
    const s = server('update-no-renewal-conf', [['cloud.test', { names: [SIP], until: daysFromNow(60) }]]);
    fs.mkdirSync(s.keys, { recursive: true });
    fs.copyFileSync(path.join(s.live, 'cloud.test', 'fullchain.pem'), path.join(s.keys, 'fullchain.pem'));
    assert.match(runUpdate(s).stdout, /^Installed [^\n]*\n\n$/);
    assert.equal(runUpdate(s).stdout, '');
  });
});
