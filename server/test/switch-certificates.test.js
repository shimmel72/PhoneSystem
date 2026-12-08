import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import {
  EXPIRING_DAYS, certificateChecks, certificateHosts, copyNowCommand, covers, findLineage, parseCertificate,
  servedCertificate,
} from '../../scripts/lib/certificates.mjs';
import { daysFromNow, makeCertificate } from './helpers/certificates.js';

/**
 * asterisk-doctor's certificate checks.
 *
 * The switch's copy of its certificate expired with the renewal sitting in
 * /etc/letsencrypt beside it: the deploy hook had never copied anything. The
 * WebSocket on 8089 went on answering, every TLS handshake with it failed,
 * and every app sat on "Registering..." -- with nothing in Asterisk's log and
 * a successful renewal in certbot's. These are the questions that would have
 * said so, asked of fixture certificates.
 */

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SIP = 'sip.cloud.test';
const FILE = '/etc/asterisk/keys/fullchain.pem';
const HOOK = '/etc/letsencrypt/renewal-hooks/deploy/asterisk-keys.sh';
const ENV = '/opt/phonesystem/app/server/.env';
const REPO_HOOK = '/opt/phonesystem/app/deploy/asterisk/certbot-deploy-hook.sh';
/** The copy made with the repository's hook, when the installed one will not do. */
const REPO_COPY = `sudo PORTAL_ENV=${ENV} sh ${REPO_HOOK}`;
const FIXES = {
  update: 'sudo scripts/update.sh installs the hook',
  doctor: 'sudo node scripts/asterisk-doctor.mjs',
};

let dir;
/** A parsed certificate for `names`, valid from..until, written under `name`. */
const cert = (name, spec) => {
  const pem = makeCertificate(path.join(dir, name), spec);
  return parseCertificate(pem);
};

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-certs-'));
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

/**
 * The checks for one state of a switch, with everything not given healthy,
 * and the copy to make chosen for its hook as the doctor chooses it.
 */
function check({ copy, copyState = copy ? 'ok' : 'missing', lineage = null, hook, served, present = true, readable = true }) {
  const theHook = hook === undefined ? { path: HOOK, present: true, executable: true, old: false } : hook;
  return certificateChecks({
    now: new Date(),
    file: FILE,
    copy,
    copyState,
    hosts: [SIP],
    letsencrypt: { present, readable, live: '/etc/letsencrypt/live', lineage },
    hook: theHook,
    served,
    fixes: { ...FIXES, copyNow: copyNowCommand(theHook, { envFile: ENV, repoHook: REPO_HOOK }) },
  });
}
const named = (results, name) => results.filter((r) => r.name === name);
const levels = (results) => results.map((r) => `${r.level} ${r.name}`);

describe('reading certificates', () => {
  test('the first certificate in a full chain, its dates and names', () => {
    const from = daysFromNow(-10);
    const until = daysFromNow(80);
    const c = cert('read', { names: [SIP, '*.cloud.test'], from, until });
    assert.deepEqual(c.names, [SIP, '*.cloud.test']);
    assert.ok(Math.abs(c.notAfter - until) < 2000);
    assert.ok(Math.abs(c.notBefore - from) < 2000);
    assert.match(c.fingerprint, /^[0-9A-F:]+$/);
    assert.equal(parseCertificate('not a certificate'), null);
    assert.equal(parseCertificate('-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n'), null);
  });

  test('covering a host by TLS\'s rules, and a wildcard name as written', () => {
    const c = cert('covers', { names: ['cloud.test', '*.cloud.test'] });
    assert.ok(covers(c, SIP));
    assert.ok(covers(c, 'cloud.test'));
    assert.ok(!covers(c, 'a.b.cloud.test'), 'a wildcard covers one label');
    assert.ok(!covers(c, 'cloud.test.example'));
    assert.ok(covers(c, '*.cloud.test'));
    assert.ok(!covers(c, '*.other.test'));
  });

  test('the hosts are the registrar host, or every name Asterisk\'s copy has', () => {
    const c = cert('hosts', { names: ['cloud.test', SIP] });
    assert.deepEqual(certificateHosts({ registrarHost: SIP, copy: c }), [SIP]);
    assert.deepEqual(certificateHosts({ registrarHost: '', copy: c }), ['cloud.test', SIP]);
    // An address is not what a certificate from Let's Encrypt names.
    assert.deepEqual(certificateHosts({ registrarHost: '203.0.113.10', copy: c }), ['cloud.test', SIP]);
    assert.deepEqual(certificateHosts({ registrarHost: '', copy: null }), []);
  });

  test('certbot\'s lineage: the one covering every host that runs out last', () => {
    const lineages = [
      { dir: 'live/portal', cert: cert('l-portal', { names: ['portal.cloud.test'], until: daysFromNow(89) }) },
      { dir: 'live/cloud.test', cert: cert('l-old', { names: [SIP], until: daysFromNow(20) }) },
      { dir: 'live/cloud.test-0001', cert: cert('l-new', { names: [SIP, 'cloud.test'], until: daysFromNow(85) }) },
      { dir: 'live/broken', cert: null },
    ];
    assert.equal(findLineage(lineages, [SIP]).dir, 'live/cloud.test-0001');
    assert.equal(findLineage(lineages, ['cloud.test', SIP]).dir, 'live/cloud.test-0001');
    assert.equal(findLineage(lineages, ['other.test']), null);
    assert.equal(findLineage(lineages, []), null);
  });
});

describe('what the doctor says about them', () => {
  test('all well: the copy, the hook and what is served, each ok', () => {
    const copy = cert('well', { names: [SIP], until: daysFromNow(70) });
    const results = check({
      copy,
      lineage: { dir: '/etc/letsencrypt/live/cloud.test', cert: copy },
      served: { endpoint: '127.0.0.1:8089', servername: SIP, cert: copy },
    });
    assert.deepEqual(levels(results), ['ok TLS certificate', 'ok Certificate renewal', 'ok Certificate served']);
    assert.match(results[0].detail, /good until \d{4}-\d{2}-\d{2} \(\d+ days\)/);
  });

  test('expired, with the renewal never copied: broken, with both dates and the copy to make', () => {
    // The live switch, on the morning it stopped.
    const copy = cert('expired', { names: [SIP], from: daysFromNow(-106), until: daysFromNow(-16) });
    const renewed = cert('expired-renewal', { names: [SIP], from: daysFromNow(-46), until: daysFromNow(44) });
    const [first, ...rest] = check({
      copy,
      lineage: { dir: '/etc/letsencrypt/live/cloud.test', cert: renewed },
      hook: { path: HOOK, present: true, executable: true, old: true },
    });
    assert.equal(first.level, 'bad');
    assert.equal(first.name, 'TLS certificate');
    assert.match(first.detail, new RegExp(`expired on ${copy.notAfter.toISOString().slice(0, 10)} \\(16 days ago\\)`));
    assert.match(first.detail, /Registering\.\.\./);
    assert.match(first.fix, new RegExp(`certbot renewed it \\(good until ${renewed.notAfter.toISOString().slice(0, 10)}\\) and it was never copied`));
    // The hook was the old one, which copies nothing, so the copy is made
    // with the repository's -- and then the restart for 5061.
    assert.ok(first.fix.includes(`never copied: ${REPO_COPY}; then, at a quiet moment, sudo systemctl restart asterisk`),
      first.fix);
    assert.ok(!first.fix.includes(HOOK), first.fix);
    const hook = named(rest, 'Certificate renewal');
    assert.equal(hook.length, 1, JSON.stringify(rest));
    assert.equal(hook[0].level, 'bad');
    assert.match(hook[0].detail, /is the old hook: .* looks for sip\.example\.com/);
    assert.match(hook[0].detail, /Asterisk's copy ran out on /);
    // Served as it is in the file: re-reading it is not the problem, and no
    // green line goes beside the red one.
    assert.deepEqual(named(check({ copy, lineage: { dir: 'l', cert: renewed }, served: { endpoint: 'x', cert: copy } }),
      'Certificate served'), []);
    assert.match(hook[0].fix, /update\.sh/);
  });

  test('expired with nothing newer: certbot is not renewing', () => {
    const copy = cert('stuck', { names: [SIP], from: daysFromNow(-100), until: daysFromNow(-3) });
    const [first] = check({ copy, lineage: { dir: '/etc/letsencrypt/live/cloud.test', cert: copy } });
    assert.equal(first.level, 'bad');
    assert.match(first.fix, /certbot has not renewed it either: sudo certbot renew/);
  });

  test(`within ${EXPIRING_DAYS} days of running out: a warning, with the date`, () => {
    const copy = cert('expiring', { names: [SIP], from: daysFromNow(-80), until: daysFromNow(9.5) });
    const [first] = check({ copy, lineage: { dir: '/etc/letsencrypt/live/cloud.test', cert: copy } });
    assert.equal(first.level, 'warn');
    assert.match(first.detail, new RegExp(`runs out on ${copy.notAfter.toISOString().slice(0, 10)}, in 9 days`));
    // Nothing newer to copy, and certbot should have renewed by now.
    assert.match(first.fix, /certbot renews thirty days ahead, so it is failing to/);

    const later = cert('not-expiring', { names: [SIP], until: daysFromNow(EXPIRING_DAYS + 2) });
    assert.equal(check({ copy: later })[0].level, 'ok');
  });

  test('renewed and never copied, while the copy still has weeks: broken, the hook is missing or broken', () => {
    const copy = cert('behind', { names: [SIP], from: daysFromNow(-62), until: daysFromNow(28) });
    const renewed = cert('behind-renewal', { names: [SIP], from: daysFromNow(-2), until: daysFromNow(88) });
    const results = check({ copy, lineage: { dir: '/etc/letsencrypt/live/cloud.test', cert: renewed } });
    assert.equal(results[0].level, 'ok');
    const renewal = named(results, 'Certificate renewal');
    assert.equal(renewal.length, 1, JSON.stringify(results));
    assert.equal(renewal[0].level, 'bad');
    assert.match(renewal[0].detail, new RegExp(`renewed the certificate on ${renewed.notBefore.toISOString().slice(0, 10)}`));
    assert.match(renewal[0].detail, /the renewal hook is missing or broken/);
    assert.match(renewal[0].fix, new RegExp(`^sudo ${HOOK}; then, at a quiet moment, sudo systemctl restart asterisk`));
  });

  test('the hook missing or not executable is broken; with no Let\'s Encrypt on the host, not asked', () => {
    const copy = cert('hookless', { names: [SIP], until: daysFromNow(60) });
    const lineage = { dir: '/etc/letsencrypt/live/cloud.test', cert: copy };
    const missing = named(check({ copy, lineage, hook: { path: HOOK, present: false } }), 'Certificate renewal');
    assert.equal(missing[0].level, 'bad');
    assert.match(missing[0].detail, /no deploy hook at .*asterisk-keys\.sh, so certbot renews the certificate and Asterisk never gets it/);
    const stuck = named(check({ copy, lineage, hook: { path: HOOK, present: true, executable: false } }), 'Certificate renewal');
    assert.equal(stuck[0].level, 'bad');
    assert.equal(stuck[0].fix, `sudo chmod 0755 ${HOOK}`);
    assert.deepEqual(named(check({ copy, present: false, hook: null }), 'Certificate renewal'), []);
  });

  test('served differs from the file: Asterisk has not re-read it', () => {
    const copy = cert('reread', { names: [SIP], until: daysFromNow(85) });
    const old = cert('reread-old', { names: [SIP], from: daysFromNow(-95), until: daysFromNow(-5) });
    const lineage = { dir: '/etc/letsencrypt/live/cloud.test', cert: copy };
    const [stale] = named(check({ copy, lineage, served: { endpoint: '127.0.0.1:8089', servername: SIP, cert: old } }), 'Certificate served');
    assert.equal(stale.level, 'bad');
    assert.match(stale.detail, /hands out a certificate that expired .*, not the one in .*fullchain\.pem .* Asterisk has not re-read the copy/);
    assert.match(stale.fix, /^sudo asterisk -rx 'module reload http'/);
    assert.match(stale.fix, /openssl s_client -connect 127\.0\.0\.1:8089 -servername sip\.cloud\.test/);

    // A different one that is still good is a warning, not an outage.
    const other = cert('reread-other', { names: [SIP], until: daysFromNow(30) });
    const [differs] = named(check({ copy, lineage, served: { endpoint: '127.0.0.1:8089', cert: other } }), 'Certificate served');
    assert.equal(differs.level, 'warn');

    const [down] = named(check({ copy, lineage, served: { endpoint: '127.0.0.1:8089', error: 'ECONNREFUSED' } }), 'Certificate served');
    assert.equal(down.level, 'bad');
    assert.match(down.detail, /nothing answered TLS on 127\.0\.0\.1:8089 \(ECONNREFUSED\)/);
  });

  test('the copy to make now: the installed hook only when it is one that copies', () => {
    const installed = { path: HOOK, present: true, executable: true, old: false };
    const repo = { envFile: ENV, repoHook: REPO_HOOK };
    assert.equal(copyNowCommand(installed, repo), `sudo ${HOOK}`);
    // The old hook looks for sip.example.com and copies nothing; one that is
    // missing or not executable cannot be run as it is; and with no
    // /etc/letsencrypt there is no hook at all. Each gets the repository's.
    for (const hook of [
      { ...installed, old: true },
      { ...installed, present: false, executable: false },
      { ...installed, executable: false },
      null,
    ]) {
      assert.equal(copyNowCommand(hook, repo), REPO_COPY, JSON.stringify(hook));
    }
  });

  test('a copy that cannot be read is asked about as root, not called missing', () => {
    const [r] = check({ copy: null, copyState: 'denied' });
    assert.equal(r.level, 'warn');
    assert.match(r.detail, /could not read .* run this as root/);
  });
});

describe('the certificate actually served', () => {
  test('is read off the socket, whatever it is', async () => {
    const pem = makeCertificate(path.join(dir, 'served'), { names: [SIP], from: daysFromNow(-100), until: daysFromNow(-1) });
    const server = tls.createServer({
      cert: pem,
      key: fs.readFileSync(path.join(dir, 'served', 'privkey.pem')),
    }, (socket) => socket.end());
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address();
      const got = await servedCertificate({ host: '127.0.0.1', port, servername: SIP });
      assert.equal(got.error, undefined);
      // Expired, and read all the same: finding that is the point.
      assert.equal(got.cert.fingerprint, parseCertificate(pem).fingerprint);
      assert.ok(got.cert.notAfter < new Date());
    } finally {
      server.close();
    }
  });

  test('nothing listening is an answer, not a throw', async () => {
    const spare = net.createServer();
    await new Promise((resolve) => spare.listen(0, '127.0.0.1', resolve));
    const { port } = spare.address();
    await new Promise((resolve) => spare.close(resolve));
    const got = await servedCertificate({ host: '127.0.0.1', port, servername: SIP, timeoutMs: 2000 });
    assert.equal(got.error, 'ECONNREFUSED');
  });

  test('the doctor asks Asterisk\'s own TLS address, and only while Asterisk runs', () => {
    const doctor = fs.readFileSync(path.join(ROOT, 'scripts/asterisk-doctor.mjs'), 'utf8');
    assert.match(doctor, /await servedCertificate\(\{ host: at\.host, port: at\.port, servername \}\)/);
    assert.match(doctor, /isTrue\(http\.tlsenable\) && running/);
    assert.match(doctor, /certificateChecks\(\{ now: new Date\(\), file, copy, copyState, hosts, letsencrypt, hook, served, fixes \}\)/);
    // The copy it tells somebody to make is chosen as tested above.
    assert.match(doctor, /copyNow: copyNowCommand\(hook, \{ envFile: ENV_FILE, repoHook \}\)/);
  });
});
