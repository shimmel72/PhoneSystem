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
  parseRenewalConf, renewalConfig, renewalDue, servedCertificate, supersededBy,
} from '../../scripts/lib/certificates.mjs';
import { HOW, daysFromNow, makeCertificate, renewalConf } from './helpers/certificates.js';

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
function check({
  copy, copyState = copy ? 'ok' : 'missing', lineage = null, lineages, hook, served, present = true, readable = true,
}) {
  const theHook = hook === undefined ? { path: HOOK, present: true, executable: true, old: false } : hook;
  return certificateChecks({
    now: new Date(),
    file: FILE,
    copy,
    copyState,
    hosts: [SIP],
    letsencrypt: {
      present, readable, live: '/etc/letsencrypt/live', lineage, lineages: lineages ?? (lineage ? [lineage] : []),
    },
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

const ymd = (d) => d.toISOString().slice(0, 10);
const RENEWAL = '/etc/letsencrypt/renewal';
const RECONFIGURE = `sudo certbot reconfigure --cert-name ${SIP} -a dns-cloudflare ` +
  '--dns-cloudflare-credentials /etc/letsencrypt/cloudflare.ini --dns-cloudflare-propagation-seconds 30';
const RELOAD = '--deploy-hook \'systemctl reload nginx\'';
let made = 0;
/**
 * A lineage as the doctor reads it: live/<name>'s certificate, valid as
 * `spec` says, and renewalConfig() of renewal/<name>.conf -- written with
 * `how` under [renewalparams], or as `read` says it was read.
 */
function lineageOf(name, spec, how, read) {
  const file = `${RENEWAL}/${name}.conf`;
  return {
    dir: `/etc/letsencrypt/live/${name}`,
    cert: spec && cert(`renewal-${made++}`, { names: [name], ...spec }),
    renewal: renewalConfig({ file, ...(read ?? { text: renewalConf(name, how) }) }),
  };
}

describe('reading certbot\'s renewal configuration', () => {
  test('the file certbot writes: the files at the top, how it was issued under [renewalparams]', () => {
    const conf = parseRenewalConf(renewalConf(SIP, HOW.manual));
    assert.equal(conf.error, undefined);
    assert.equal(conf.top.fullchain, `/etc/letsencrypt/live/${SIP}/fullchain.pem`);
    assert.equal(conf.top.version, '5.11.0');
    // A comment, as certbot before 2.0 wrote it, and not a setting.
    assert.equal(conf.top.renew_before_expiry, undefined);
    assert.equal(conf.sections.renewalparams.authenticator, 'manual');
    assert.equal(conf.sections.renewalparams.pref_challs, 'dns-01,');
    assert.equal(conf.sections.renewalparams.manual_auth_hook, undefined);
  });

  test('what configobj allows: quotes, comments after a value, CRLF, a byte-order mark, triple quotes, a subsection', () => {
    const conf = parseRenewalConf([
      '\uFEFFversion = 2.11.0',
      '  cert = "/etc/letsencrypt/live/x/cert.pem"   ',
      'renew_before_expiry = 20 days  # sooner than the default',
      '[ renewalparams ]   # how',
      '  authenticator = manual # put in by hand',
      '\'manual_auth_hook\' = \'/usr/local/bin/dns auth.sh # not a comment\'',
      'note = """two',
      'lines"""',
      'empty =',
      '[[nested]]',
      'authenticator = dns-cloudflare',
      '',
    ].join('\r\n'));
    assert.equal(conf.error, undefined, conf.error);
    assert.equal(conf.top.version, '2.11.0');
    assert.equal(conf.top.cert, '/etc/letsencrypt/live/x/cert.pem');
    assert.equal(conf.top.renew_before_expiry, '20 days');
    const params = conf.sections.renewalparams;
    assert.equal(params.authenticator, 'manual', 'a subsection\'s setting is not its parent\'s');
    assert.equal(params.manual_auth_hook, '/usr/local/bin/dns auth.sh # not a comment');
    assert.equal(params.note, 'two\nlines');
    assert.equal(params.empty, '');
  });

  test('triple quotes, as certbot writes them for a hook with both kinds of quote in it, or a newline', () => {
    // What certbot 5.11 wrote for --manual-auth-hook "/a.sh \"x\" 'y'": the
    // value ends at the last of the four quotes, and keeps the one before.
    const conf = parseRenewalConf([
      '[renewalparams]',
      'authenticator = manual',
      'manual_auth_hook = \'\'\'/a.sh "x" \'y\'\'\'\'',
      'manual_cleanup_hook = """/b.sh \'\'\'x\'\'\' "y"""" # a comment, with """ in it',
      'pre_hook = \'\'\'one   ',
      '[not.a.section]',
      '# not a comment',
      'two\'\'\'  # the end',
      'post_hook = \'\'\'\'\'\'',
    ].join('\n'));
    assert.equal(conf.error, undefined, conf.error);
    const params = conf.sections.renewalparams;
    assert.equal(params.manual_auth_hook, '/a.sh "x" \'y\'');
    assert.equal(params.manual_cleanup_hook, '/b.sh \'\'\'x\'\'\' "y"');
    assert.equal(params.pre_hook, 'one   \n[not.a.section]\n# not a comment\ntwo');
    assert.equal(params.post_hook, '');
    assert.deepEqual(Object.keys(conf.sections), ['renewalparams']);
    assert.equal(renewalConfig({ file: 'x.conf', text: renewalConf(SIP, ['authenticator = manual',
      'manual_auth_hook = \'\'\'/a.sh "x" \'y\'\'\'\'']) }).how, 'manual, with /a.sh "x" \'y\'');

    // configobj refuses anything after the closing quotes but a comment.
    assert.match(parseRenewalConf('a = \'\'\'x\'\'\' junk\n').error, /line 1: a's value has something after its closing '''/);
    assert.match(parseRenewalConf('a = \'\'\'x\ny\'\'\' junk\n').error, /line 2: a's value has something after its closing '''/);
  });

  test('a file configobj refuses is an error, as it is certbot\'s "parse failure", and never a throw', () => {
    for (const [text, why] of [
      ['version = 1\nthis line is not a setting\n', /line 2 is neither a setting nor a section/],
      ['[renewalparams]\nauthenticator = manual\nauthenticator = standalone\n', /line 3: authenticator is set twice/],
      ['[renewalparams]\na = 1\n[renewalparams]\n', /line 3: \[renewalparams\] is there twice/],
      ['[renewalparams\n', /line 1 is neither a setting nor a section/],
      ['[[renewalparams]\n', /line 1 is not a section certbot can read/],
      ['a = "no end\n', /line 1: a's value has no closing quote/],
      ['a = """no end\nstill none\n', /line 1: a's value has no closing """/],
    ]) {
      const conf = parseRenewalConf(text);
      assert.match(conf.error ?? '', why, text);
    }
    assert.deepEqual(parseRenewalConf(undefined), { top: {}, sections: {} });
  });

  test('how certbot renews it: by itself, or not at all, and why', () => {
    const file = `${RENEWAL}/${SIP}.conf`;
    const read = (how, opts) => renewalConfig({ file, text: renewalConf(SIP, how, opts) });
    assert.deepEqual(read(HOW.manual), {
      file, state: 'manual', authenticator: 'manual', renewBefore: undefined, installer: undefined, deployHook: undefined,
    });
    assert.equal(read(HOW.manualWithHook).state, 'ok');
    assert.equal(read(HOW.manualWithHook).how, 'manual, with /usr/local/bin/dns-auth.sh');
    // certbot reads "None" back as nothing; an empty one is nothing too.
    assert.equal(read([...HOW.manual, 'manual_auth_hook = None']).state, 'manual');
    assert.equal(read([...HOW.manual, 'manual_auth_hook =']).state, 'manual');
    assert.equal(read(HOW.cloudflare).how, 'dns-cloudflare');
    assert.equal(read(['authenticator = standalone']).state, 'ok');
    assert.equal(read(HOW.manual, { top: ['renew_before_expiry = 3 weeks'] }).renewBefore, '3 weeks');
    // --no-autorenew, which certbot writes as autorenew = False: passed over
    // before anything is tried, however the names are proved.
    assert.deepEqual(read(['authenticator = standalone', 'autorenew = False']), {
      file, state: 'disabled', autorenew: 'False', byHand: false, authenticator: 'standalone', renewBefore: undefined,
      installer: undefined, deployHook: undefined,
    });
    assert.equal(read([...HOW.manual, 'autorenew = off']).byHand, true);
    assert.equal(read([...HOW.manualWithHook, 'autorenew = 0']).byHand, false);
    assert.equal(read([...HOW.cloudflare, 'autorenew = True']).state, 'ok');
    // What a renewal is handed to: certbot --nginx's installer, or a deploy
    // hook, which certbot writes as renew_hook.
    assert.equal(read(['authenticator = nginx', 'installer = nginx']).installer, 'nginx');
    assert.equal(read([...HOW.manual, 'installer = None']).installer, undefined);
    assert.equal(read([...HOW.manual, 'renew_hook = systemctl reload nginx']).deployHook, 'systemctl reload nginx');
    assert.equal(read([...HOW.manual, 'deploy_hook = /usr/local/bin/reload.sh']).deployHook, '/usr/local/bin/reload.sh');

    // What certbot itself skips, each as a parse failure.
    assert.match(renewalConfig({ file, text: renewalConf(SIP, ['x']) }).problem, /neither a setting nor a section/);
    assert.equal(renewalConfig({ file, text: renewalConf(SIP, ['pref_challs = dns-01,']) }).problem,
      'it names no authenticator');
    assert.equal(renewalConfig({ file, text: 'version = 5.11.0\n[renewalparams]\nauthenticator = manual\n' }).problem,
      'it names no cert, privkey, chain, fullchain file');
    assert.equal(renewalConfig({ file, text: renewalConf(SIP, []).replace('[renewalparams]', '') }).state, 'invalid');
    assert.equal(renewalConfig({ file, text: renewalConf(SIP, []).replace('[renewalparams]', '') }).problem,
      'it has no [renewalparams] section');

    // And what could not be read is neither of those.
    assert.deepEqual(renewalConfig({ file, missing: true }), { file, state: 'missing' });
    assert.deepEqual(renewalConfig({ file, denied: true }), { file, state: 'unreadable', problem: 'permission denied' });
    assert.equal(renewalConfig({ file, error: 'EISDIR: illegal operation on a directory' }).state, 'unreadable');
  });

  test('when certbot is due to renew: the last third of its life, or renew_before_expiry ahead of its end', () => {
    const c = cert('due', { names: [SIP], from: daysFromNow(-50), until: daysFromNow(40) });
    const near = (a, b) => Math.abs(a - b) < 60_000;
    const before = (days) => new Date(c.notAfter.getTime() - days * 24 * 60 * 60_000);
    assert.ok(near(renewalDue(c), before(30)), 'thirty days ahead of a 90-day certificate');
    assert.ok(near(renewalDue(c, '10 days'), before(10)));
    assert.ok(near(renewalDue(c, '2 weeks'), before(14)));
    assert.ok(near(renewalDue(c, '20'), before(20)), 'a bare number is days');
    assert.ok(near(renewalDue(c, '1 week 3 days'), before(10)));
    assert.ok(near(renewalDue(c, 'whenever'), before(30)), 'what cannot be read leaves the default');
    const short = cert('due-short', { names: [SIP], from: daysFromNow(-1), until: daysFromNow(5) });
    assert.ok(near(renewalDue(short), daysFromNow(2)), 'half way, for one shorter than ten days');
  });
});

describe('what the doctor says about how they renew', () => {
  test('issued by hand and run out: broken, with the dates, and the reconfigure, the renewal and the copy', () => {
    // The live switch, once the hook was mended: nothing newer to copy,
    // because certbot had never once renewed it.
    const lineage = lineageOf(SIP, { from: daysFromNow(-106), until: daysFromNow(-16) }, HOW.manual);
    const results = check({ copy: lineage.cert, lineage });
    assert.deepEqual(levels(results), ['bad TLS certificate', 'bad Certificate renewal']);
    const [copy, renewal] = results;
    // The copy's own line points at the reason, rather than at a renewal
    // that will only fail the same way again.
    assert.match(copy.fix, /certbot has not renewed it either, and cannot: it was issued with certbot --manual/);
    assert.match(copy.fix, /see "Certificate renewal" below/);
    assert.doesNotMatch(copy.fix, /read what it says/);

    assert.match(renewal.detail, new RegExp(`^certbot cannot renew /etc/letsencrypt/live/${SIP} by itself: it was ` +
      'issued with certbot --manual, a DNS record put in by hand'));
    assert.match(renewal.detail, new RegExp(`${RENEWAL}/${SIP}\\.conf names no --manual-auth-hook`));
    const due = renewalDue(lineage.cert);
    assert.match(renewal.detail, new RegExp(`It ran out on ${ymd(lineage.cert.notAfter)} \\(16 days ago\\), and ` +
      `every certbot renew since ${ymd(due)} has failed on it`));
    const steps = renewal.fix.split('\n');
    assert.match(steps[0], /^with DNS at Cloudflare/);
    assert.ok(steps.includes('sudo dnf install python3-certbot-dns-cloudflare    (from EPEL)'), renewal.fix);
    assert.ok(steps.some((l) => l.includes('dns_cloudflare_api_token = <token>') &&
      l.includes('sudo chmod 0600 /etc/letsencrypt/cloudflare.ini')), renewal.fix);
    // Then reconfigure, renew, and copy -- in that order.
    const at = (line) => steps.indexOf(line);
    assert.ok(at(RECONFIGURE) > 0, renewal.fix);
    assert.equal(at('sudo certbot renew'), at(RECONFIGURE) + 1, renewal.fix);
    assert.equal(at(`sudo ${HOOK}; then, at a quiet moment, sudo systemctl restart asterisk -- TLS on 5061 reads it ` +
      'only at a start'), at(RECONFIGURE) + 2, renewal.fix);
    assert.match(steps.at(-1), /another DNS provider has its own certbot-dns-\* plugin: docs\/deploy-centos10\.md, 7\.9/i);
  });

  test('inside the renewal window, before it runs out: broken already, since every renewal is failing', () => {
    const lineage = lineageOf(SIP, { from: daysFromNow(-80), until: daysFromNow(10) }, HOW.manual);
    const [copy, renewal] = check({ copy: lineage.cert, lineage });
    assert.equal(copy.level, 'warn');
    assert.match(copy.fix, /^certbot cannot renew it by itself: it was issued with certbot --manual/);
    assert.equal(renewal.level, 'bad');
    assert.match(renewal.detail, new RegExp(`Every certbot renew since ${ymd(renewalDue(lineage.cert))} has failed on ` +
      `it, and it runs out on ${ymd(lineage.cert.notAfter)}, in 9 days -- when it runs out, every app sits on ` +
      '"Registering\\.\\.\\."'));
    assert.ok(renewal.fix.split('\n').includes('sudo certbot renew'));
  });

  test('weeks before the window: a warning with both dates, and only the reconfigure to do', () => {
    const lineage = lineageOf(SIP, { from: daysFromNow(-20), until: daysFromNow(70) }, HOW.manual);
    const results = check({ copy: lineage.cert, lineage });
    assert.deepEqual(levels(results), ['ok TLS certificate', 'warn Certificate renewal']);
    const renewal = results[1];
    assert.match(renewal.detail, new RegExp(`It runs out on ${ymd(lineage.cert.notAfter)}, in 69 days, and from ` +
      `${ymd(renewalDue(lineage.cert))} every certbot renew will fail on it`));
    const steps = renewal.fix.split('\n');
    assert.ok(steps.includes(RECONFIGURE), renewal.fix);
    // Nothing is due, so there is nothing to renew or copy yet.
    assert.ok(!steps.includes('sudo certbot renew'), renewal.fix);
    assert.ok(!renewal.fix.includes(HOOK), renewal.fix);
  });

  test('a renew_before_expiry of its own moves the window', () => {
    // Good for 50 more days, and to be renewed 60 days ahead: due already.
    const early = lineageOf(SIP, { from: daysFromNow(-40), until: daysFromNow(50) }, HOW.manual);
    early.renewal = renewalConfig({ file: early.renewal.file,
      text: renewalConf(SIP, HOW.manual, { top: ['renew_before_expiry = 60 days'] }) });
    assert.equal(named(check({ copy: early.cert, lineage: early }), 'Certificate renewal')[0].level, 'bad');
  });

  test('renewed by a DNS plugin, or by --manual with a hook: ok, and how it is said', () => {
    for (const [how, said] of [[HOW.cloudflare, 'dns-cloudflare'], [HOW.manualWithHook, 'manual, with /usr/local/bin/dns-auth.sh']]) {
      const lineage = lineageOf(SIP, { from: daysFromNow(-80), until: daysFromNow(10) }, how);
      const results = check({ copy: lineage.cert, lineage });
      assert.deepEqual(levels(results), ['warn TLS certificate', 'ok Certificate renewal']);
      assert.equal(results[1].detail, `certbot renews /etc/letsencrypt/live/${SIP} by itself (${said}), and ${HOOK} ` +
        'copies each renewal to Asterisk');
      // Inside its window and not renewed, with nothing in its configuration
      // to say why: the old advice stands.
      assert.match(results[0].fix, /certbot renews thirty days ahead, so it is failing to/);
    }
  });

  test('issued with --no-autorenew: never renewed, never "by itself", and the line that stops it taken out', () => {
    const SED = `sudo sed -i '/^[[:space:]]*autorenew[[:space:]]*=/d' ${RENEWAL}/${SIP}.conf`;
    const off = ['authenticator = standalone', 'autorenew = False'];
    const due = lineageOf(SIP, { from: daysFromNow(-80), until: daysFromNow(10) }, off);
    const results = check({ copy: due.cert, lineage: due });
    assert.deepEqual(levels(results), ['warn TLS certificate', 'bad Certificate renewal']);
    assert.ok(!results.some((r) => /by itself \(/.test(r.detail)), results.map((r) => r.detail).join('\n'));
    // A dry run always simulates a renewal, so "certbot renew --dry-run"
    // would say nothing was wrong.
    assert.match(results[0].fix, /^certbot cannot renew it by itself: its renewal configuration says autorenew = False, so certbot renew passes it over -- see "Certificate renewal" below$/);
    const [, renewal] = results;
    assert.match(renewal.detail, new RegExp(`^certbot renew never renews /etc/letsencrypt/live/${SIP}: ${RENEWAL}/${SIP}\\.conf ` +
      'says autorenew = False \\(it was issued with --no-autorenew\\), so certbot renew passes it over as "not yet due ' +
      `for renewal"\\. It was due for renewal on ${ymd(renewalDue(due.cert))}, and runs out on`));
    const steps = renewal.fix.split('\n');
    assert.equal(steps[1], SED, renewal.fix);
    assert.equal(steps[2], 'sudo certbot renew', renewal.fix);
    assert.match(steps[3], new RegExp(`^sudo ${HOOK}; then, at a quiet moment`), renewal.fix);
    assert.equal(steps.length, 4, 'nothing about DNS plugins: it proves the names as it is');

    const early = lineageOf(SIP, { from: daysFromNow(-20), until: daysFromNow(70) }, off);
    const [warning] = named(check({ copy: early.cert, lineage: early }), 'Certificate renewal');
    assert.equal(warning.level, 'warn');
    assert.deepEqual(warning.fix.split('\n').slice(1), [SED]);

    // Issued by hand as well: certbot renew would fail on it once it tried.
    const both = lineageOf(SIP, { from: daysFromNow(-20), until: daysFromNow(70) }, [...HOW.manual, 'autorenew = False']);
    const [twice] = named(check({ copy: both.cert, lineage: both }), 'Certificate renewal');
    assert.match(twice.detail, /passes it over as "not yet due for renewal" -- and, issued with certbot --manual and no --manual-auth-hook, it could not if it tried\./);
    const order = twice.fix.split('\n');
    assert.ok(order.indexOf(SED) !== -1 && order.indexOf(SED) < order.indexOf(RECONFIGURE), twice.fix);
  });

  test('no renewal configuration, or one certbot cannot read: never renewed, and issued again under a name of its own', () => {
    const missing = lineageOf(SIP, { from: daysFromNow(-70), until: daysFromNow(20) }, null, { missing: true });
    const [renewal] = named(check({ copy: missing.cert, lineage: missing }), 'Certificate renewal');
    assert.equal(renewal.level, 'bad');
    assert.match(renewal.detail, new RegExp(`^certbot renew never renews /etc/letsencrypt/live/${SIP}: certbot has no ` +
      `renewal configuration for it \\(${RENEWAL}/${SIP}\\.conf is missing\\)\\. It was due for renewal on`));
    // certbot will not make a lineage whose live/ directory is there.
    const certonly = `sudo certbot certonly --cert-name ${SIP}-0001 -a dns-cloudflare ` +
      `--dns-cloudflare-credentials /etc/letsencrypt/cloudflare.ini --dns-cloudflare-propagation-seconds 30 -d ${SIP}`;
    assert.ok(renewal.fix.split('\n').includes(certonly), renewal.fix);
    assert.ok(renewal.fix.includes(`sudo ${HOOK}; then, at a quiet moment`), renewal.fix);
    const taken = lineageOf(`${SIP}-0001`, { until: daysFromNow(5) }, HOW.cloudflare);
    const [again] = named(check({ copy: missing.cert, lineage: missing, lineages: [missing, taken] }), 'Certificate renewal');
    assert.match(again.fix, new RegExp(`--cert-name ${SIP}-0002 `));

    const invalid = lineageOf(SIP, { from: daysFromNow(-20), until: daysFromNow(70) }, [...HOW.cloudflare, 'oops']);
    const [broken] = named(check({ copy: invalid.cert, lineage: invalid }), 'Certificate renewal');
    assert.equal(broken.level, 'warn', 'not due yet');
    assert.match(broken.detail, new RegExp(`^certbot renew skips /etc/letsencrypt/live/${SIP} every time, as a "parse ` +
      `failure": it cannot read ${RENEWAL}/${SIP}\\.conf either \\(line \\d+ is neither a setting nor a section: oops\\)`));
  });

  test('issued again under a name of its own, the old lineage is left over: taken away, not issued a third time', () => {
    // The fix above, followed: certbot certonly --cert-name <SIP>-0001. The
    // new lineage is Asterisk's now, and the old one is still in live/.
    const fresh = lineageOf(`${SIP}-0001`, { names: [SIP], from: daysFromNow(-1), until: daysFromNow(89) }, HOW.cloudflare);
    const leftOver = (how, read) => {
      const old = lineageOf(SIP, { from: daysFromNow(-70), until: daysFromNow(20) }, how, read);
      const lineages = [old, fresh];
      assert.equal(findLineage(lineages, [SIP]), fresh);
      assert.equal(supersededBy(old, lineages), fresh);
      const results = check({ copy: fresh.cert, lineage: fresh, lineages });
      assert.deepEqual(levels(results), ['ok TLS certificate', 'ok Certificate renewal', 'warn Certificate renewal']);
      return results[2];
    };
    const missing = leftOver(null, { missing: true });
    assert.match(missing.detail, new RegExp(`^certbot renew never renews /etc/letsencrypt/live/${SIP}: .*\\. ` +
      `/etc/letsencrypt/live/${SIP}-0001 has every name it has and runs out later, on ${ymd(fresh.cert.notAfter)}, so ` +
      'this one is left over: whatever still points at it runs out with it$'));
    assert.doesNotMatch(missing.detail, /portal's/);
    // certbot delete refuses a lineage with no renewal configuration.
    assert.deepEqual(missing.fix.split('\n'), [
      `point anything that still uses it at /etc/letsencrypt/live/${SIP}-0001 -- sudo grep -rl ` +
        `/etc/letsencrypt/live/${SIP}/ /etc/nginx lists nginx's files that do -- then take it away:`,
      `sudo rm -r /etc/letsencrypt/live/${SIP} /etc/letsencrypt/archive/${SIP}`,
    ]);
    // With one it cannot read, it removes that and stops, so all three go.
    assert.equal(leftOver([...HOW.cloudflare, 'oops']).fix.split('\n')[1],
      `sudo rm -r /etc/letsencrypt/live/${SIP} /etc/letsencrypt/archive/${SIP} ${RENEWAL}/${SIP}.conf`);
    // One it can read, certbot delete takes away whole.
    assert.equal(leftOver(HOW.manual).fix.split('\n')[1], `sudo certbot delete --cert-name ${SIP}`);

    // One with a name the newer one lacks is nobody's leftover -- it may be
    // the portal's -- and is mended, with the way to take it away besides.
    const wider = lineageOf('wider.test', { names: [SIP, 'portal.cloud.test'], from: daysFromNow(-70), until: daysFromNow(20) },
      null, { missing: true });
    assert.equal(supersededBy(wider, [wider, fresh]), null);
    const [, , mend] = check({ copy: fresh.cert, lineage: fresh, lineages: [wider, fresh] });
    assert.match(mend.detail, /if it is the portal's, nobody can sign in/);
    const steps = mend.fix.split('\n');
    assert.ok(steps.some((l) => l.startsWith('sudo certbot certonly --cert-name wider.test-0001 ')), mend.fix);
    assert.ok(steps.includes('Or, if nothing uses it any more: sudo rm -r /etc/letsencrypt/live/wider.test ' +
      '/etc/letsencrypt/archive/wider.test'), mend.fix);
    // Nor is one that runs out after the other, or one whose names are not known.
    const later = lineageOf(`${SIP}-0002`, { names: [SIP], until: daysFromNow(200) }, null, { missing: true });
    assert.equal(supersededBy(later, [later, fresh]), null);
    assert.equal(supersededBy({ ...later, cert: null }, [later, fresh]), null);
  });

  test('a renewal configuration that cannot be read is asked about as root, not called broken', () => {
    const hidden = lineageOf(SIP, { until: daysFromNow(5) }, null, { denied: true });
    const results = check({ copy: hidden.cert, lineage: hidden });
    const [renewal] = named(results, 'Certificate renewal');
    assert.equal(renewal.level, 'warn');
    assert.match(renewal.detail, /could not read .*\.conf \(permission denied\) -- run this as root/);
    assert.equal(renewal.fix, FIXES.doctor);
    // Nothing is known to be wrong with it, so the copy's line gives the old advice.
    assert.match(results[0].fix, /certbot renews thirty days ahead/);
  });

  test('another lineage in live/ that could not be read does not hide why the switch\'s cannot renew', () => {
    // live/ listed, the switch's lineage read, some other one's fullchain.pem
    // refused: the doctor still found the switch's, and its copy's line
    // points to "Certificate renewal" -- which has to be there.
    const lineage = lineageOf(SIP, { from: daysFromNow(-106), until: daysFromNow(-16) }, HOW.manual);
    const portal = lineageOf('cloud.test', { from: daysFromNow(-100), until: daysFromNow(-10) }, HOW.manual);
    const results = check({ copy: lineage.cert, lineage, lineages: [lineage, portal], readable: false });
    assert.match(results[0].fix, /see "Certificate renewal" below/);
    const renewal = named(results, 'Certificate renewal');
    assert.deepEqual(renewal.map((r) => r.level), ['warn', 'bad', 'warn'], renewal.map((r) => r.detail).join('\n'));
    assert.match(renewal[0].detail, /could not read \/etc\/letsencrypt\/live -- run this as root/);
    assert.match(renewal[1].detail, new RegExp(`^certbot cannot renew /etc/letsencrypt/live/${SIP} by itself`));
    assert.ok(renewal[1].fix.split('\n').includes(RECONFIGURE), renewal[1].fix);
    // And the other lineage that was read is judged as well.
    assert.match(renewal[2].detail, /^certbot cannot renew \/etc\/letsencrypt\/live\/cloud\.test by itself/);
  });

  test('every other certificate on the host: a warning at most, even run out, with the portal named', () => {
    const sip = lineageOf(SIP, { until: daysFromNow(70) }, HOW.cloudflare);
    const portal = lineageOf('cloud.test', { from: daysFromNow(-100), until: daysFromNow(-10) }, HOW.manual);
    const fine = lineageOf('other.test', { until: daysFromNow(3) }, HOW.cloudflare);
    const unreadableCert = { ...lineageOf('odd.test', null, HOW.manual), cert: null };
    const results = check({ copy: sip.cert, lineage: sip, lineages: [portal, sip, fine, unreadableCert] });
    assert.deepEqual(levels(results), [
      'ok TLS certificate', 'ok Certificate renewal', 'warn Certificate renewal', 'warn Certificate renewal',
    ]);
    const [, , other, odd] = results;
    assert.match(other.detail, /^certbot cannot renew \/etc\/letsencrypt\/live\/cloud\.test by itself/);
    assert.match(other.detail, /It ran out on .*\(10 days ago\).*It is not Asterisk's, but if it is the portal's, nobody can sign in$/);
    const steps = other.fix.split('\n');
    // Issued with certonly, it has no installer to reload nginx after a
    // renewal; the deploy hook goes into its renewal configuration with the
    // DNS plugin, and the renewal reloads nginx itself.
    const reconfigure = `${RECONFIGURE.replace(`--cert-name ${SIP}`, '--cert-name cloud.test')} ${RELOAD}`;
    assert.ok(steps.includes(reconfigure), other.fix);
    assert.match(steps[steps.indexOf(reconfigure) + 1], /^\(the deploy hook is for the portal's nginx, which serves the certificate it read until it is reloaded/);
    assert.equal(steps[steps.indexOf(reconfigure) + 2], 'sudo certbot renew', other.fix);
    assert.ok(steps.includes('Or, if nothing uses it any more: sudo certbot delete --cert-name cloud.test'), other.fix);
    // Nothing about Asterisk in a fix for somebody else's certificate.
    assert.ok(!other.fix.includes(HOOK), other.fix);
    // One whose certificate could not be read is still said, without dates.
    assert.match(odd.detail, /odd\.test by itself: .*names no --manual-auth-hook\. It is not Asterisk's/);
  });

  test('the portal\'s, mended before it is due: the fix still leaves nginx a reload for each renewal', () => {
    const sip = lineageOf(SIP, { until: daysFromNow(70) }, HOW.cloudflare);
    const mend = (how) => {
      const portal = lineageOf('cloud.test', { from: daysFromNow(-20), until: daysFromNow(70) }, how);
      const results = check({ copy: sip.cert, lineage: sip, lineages: [sip, portal] });
      assert.deepEqual(levels(results), ['ok TLS certificate', 'ok Certificate renewal', 'warn Certificate renewal']);
      return results[2].fix.split('\n');
    };
    const reconfigure = RECONFIGURE.replace(`--cert-name ${SIP}`, '--cert-name cloud.test');
    const steps = mend(HOW.manual);
    assert.ok(steps.includes(`${reconfigure} ${RELOAD}`), steps.join('\n'));
    assert.ok(!steps.includes('sudo certbot renew'), 'nothing is due');
    // One that has an installer (certbot --nginx) or a deploy hook already
    // keeps it: a --deploy-hook would put a hook of its own in its place.
    for (const extra of ['installer = nginx', 'renew_hook = /usr/local/bin/reload-portal.sh']) {
      const kept = mend([...HOW.manual, extra]);
      assert.ok(kept.includes(reconfigure), `${extra}:\n${kept.join('\n')}`);
      assert.ok(!kept.join('\n').includes('--deploy-hook'), `${extra}:\n${kept.join('\n')}`);
    }
    // Turned off with --no-autorenew, proved some other way: the hook is put
    // in with a reconfigure of its own.
    const off = mend(['authenticator = standalone', 'autorenew = False']);
    assert.ok(off.includes(`sudo certbot reconfigure --cert-name cloud.test ${RELOAD}`), off.join('\n'));
    // Issued again under a name of its own, nginx has to be pointed at it.
    const again = mend([...HOW.cloudflare, 'oops']);
    assert.ok(again.some((l) => l.startsWith('sudo certbot certonly --cert-name cloud.test-0001 ') &&
      l.includes(` ${RELOAD} -d cloud.test`)), again.join('\n'));
    assert.ok(again.includes('then point whatever serves it at /etc/letsencrypt/live/cloud.test-0001 -- for the ' +
      'portal\'s nginx, its ssl_certificate and ssl_certificate_key -- and sudo systemctl reload nginx'), again.join('\n'));
    // And taken away instead, when nothing uses it: certbot delete stops at a
    // renewal configuration it cannot read, after removing it.
    assert.ok(again.includes('Or, if nothing uses it any more: sudo rm -r /etc/letsencrypt/live/cloud.test ' +
      `/etc/letsencrypt/archive/cloud.test ${RENEWAL}/cloud.test.conf`), again.join('\n'));
  });

  test('the guide the fixes point to has the section, in 7.9, with the same commands', () => {
    const guide = fs.readFileSync(path.join(ROOT, 'docs/deploy-centos10.md'), 'utf8');
    const from = guide.indexOf('\n## 7.9 ');
    const section = guide.slice(from, guide.indexOf('\n## ', from + 1));
    const at = section.indexOf('\n#### A certificate that renews itself\n');
    assert.ok(from !== -1 && at !== -1, 'docs/deploy-centos10.md 7.9 has no "A certificate that renews itself"');
    const text = section.slice(at).replace(/\\\n\s*/g, '');
    for (const words of [
      'sudo dnf -y install python3-certbot-dns-cloudflare',
      'Edit zone DNS',
      'dns_cloudflare_api_token = <the token>',
      'sudo install -m 0600 -o root -g root /dev/null /etc/letsencrypt/cloudflare.ini',
      'sudo certbot certonly -a dns-cloudflare --dns-cloudflare-credentials /etc/letsencrypt/cloudflare.ini ' +
        '--dns-cloudflare-propagation-seconds 30 -d sip.example.com',
      RECONFIGURE.replace(SIP, 'sip.example.com'),
      `${RECONFIGURE.replace(SIP, 'example.com')} ${RELOAD}`,
      'certbot-dns-<provider>',
      '--standalone',
      'sudo certbot renew --dry-run',
    ]) {
      assert.ok(text.includes(words), words);
    }
  });

  test('the doctor reads renewal/<name>.conf for each lineage in live/, and fixes of several steps a line each', () => {
    const doctor = fs.readFileSync(path.join(ROOT, 'scripts/asterisk-doctor.mjs'), 'utf8');
    assert.match(doctor, /const RENEWAL = process\.env\.LETSENCRYPT_RENEWAL \|\| path\.join\(LE, 'renewal'\);/);
    assert.match(doctor, /const conf = path\.join\(RENEWAL, `\$\{entry\.name\}\.conf`\);/);
    assert.match(doctor, /renewal: renewalConfig\(\{ file: conf, \.\.\.readConf\(conf\) \}\)/);
    assert.match(doctor, /letsencrypt\.lineage = findLineage\(letsencrypt\.lineages, hosts\);/);
    assert.match(doctor, /fix: \$\{r\.fix\.replace\(\/\\n\/g, `\\n\$\{' '\.repeat\(16\)\}`\)\}/);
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
