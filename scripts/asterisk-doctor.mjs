#!/usr/bin/env node
/**
 * Checks every seam between the portal and Asterisk, and says which ones work.
 *
 * The integration is not one connection, it is several independent paths that
 * each fail quietly and separately:
 *
 *   portal -> disk    the generated config, written by sync-asterisk.mjs
 *   disk   -> switch  whether Asterisk has actually loaded it
 *   switch -> portal  AMI events: live calls, registrations, and CDRs
 *
 * Any one of them can be broken while the portal looks perfectly healthy. A
 * stale dialplan on disk is a phone that cannot register. A dialplan Asterisk
 * has not reloaded is a number that rings nowhere. cdr_manager left disabled
 * is a call history that stays empty forever while every screen says the
 * switch is connected. None of those announce themselves.
 *
 * This asks the switch directly and compares its answers to the database, so
 * "is the switch running what the portal says?" has an answer you can read.
 *
 *   node scripts/asterisk-doctor.mjs
 *   node scripts/asterisk-doctor.mjs --verbose    # list every mismatch
 *
 * Exit code is 0 when everything the portal depends on is working, 1 when
 * something is broken, so it can be a monitoring check as well as a thing you
 * run by hand.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const hasSystemctl = () => {
  try {
    execFileSync('systemctl', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

process.chdir(path.join(import.meta.dirname, '..', 'server'));
await import('../server/src/lib/env.js');

const { db } = await import('../server/src/db/index.js');
const { AmiClient } = await import('../server/src/services/ami.js');
const { renderPjsipConf, renderDialplan, renderFromPstn, driverKind } = await import(
  '../server/src/services/asterisk.js'
);

const args = new Set(process.argv.slice(2));
const verbose = args.has('--verbose');
const ETC = process.env.ASTERISK_ETC || '/etc/asterisk';

const results = [];
const ok = (name, detail) => results.push({ level: 'ok', name, detail });
const warn = (name, detail, fix) => results.push({ level: 'warn', name, detail, fix });
const bad = (name, detail, fix) => results.push({ level: 'bad', name, detail, fix });

const tenants = db
  .prepare("SELECT id, name, slug FROM tenants WHERE status != 'cancelled' ORDER BY id")
  .all();

// ------------------------------------------------------- 1. portal -> disk ---
//
// Whether the files on disk are what the portal would generate right now.
// Timestamps in comments are ignored, the same way the sync script ignores
// them, or every file would look stale a second after being written.

const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;
const meaningful = (text) =>
  text
    .split('\n')
    .map((l) => (l.trimStart().startsWith(';') ? l.replace(ISO, '<generated>') : l))
    .join('\n');

/**
 * Reads a config file, or says why it could not.
 *
 * `/etc/asterisk` is normally root:asterisk and mode 640, and the portal runs
 * as `phonesystem` -- so the ordinary way to run this is as a user that
 * cannot read half of what it is checking. "I cannot see it" is a third
 * answer, distinct from missing and from stale, and reporting it as either of
 * those would be a lie. Crashing on it, which is what this did, is worse: it
 * takes the AMI half of the check down too, and that half is the one that
 * does not need the files at all.
 */
let denied = 0;
function readConf(file) {
  try {
    return { text: fs.readFileSync(file, 'utf8') };
  } catch (err) {
    if (err.code === 'ENOENT') return { missing: true };
    if (err.code === 'EACCES' || err.code === 'EPERM') {
      denied++;
      return { denied: true };
    }
    return { error: err.message };
  }
}

/**
 * Days until a certificate expires, or null if it cannot be determined.
 *
 * Shells out to openssl rather than parsing DER here: it is present wherever
 * Asterisk was built with TLS, and a wrong answer about an expiry date is
 * worse than no answer.
 */
function certDaysLeft(file) {
  try {
    const out = execFileSync('openssl', ['x509', '-enddate', '-noout', '-in', file], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const m = /notAfter=(.+)/.exec(out);
    if (!m) return null;
    const at = Date.parse(m[1].trim());
    if (Number.isNaN(at)) return null;
    return Math.floor((at - Date.now()) / 86_400_000);
  } catch {
    return null;
  }
}

function checkFile(file, expected, label) {
  const read = readConf(file);
  if (read.missing) return { state: 'missing', label, file };
  if (read.denied) return { state: 'unreadable', label, file };
  if (read.error) return { state: 'unreadable', label, file };
  return {
    state: meaningful(read.text) === meaningful(expected) ? 'current' : 'stale',
    label,
    file,
  };
}

const files = [];
for (const t of tenants) {
  files.push(
    checkFile(path.join(ETC, 'pjsip.d', `tenant-${t.id}.conf`), renderPjsipConf(t.id), `${t.name} endpoints`),
    checkFile(path.join(ETC, 'extensions.d', `tenant-${t.id}.conf`), renderDialplan(t.id), `${t.name} dialplan`),
  );
}
files.push(checkFile(path.join(ETC, 'extensions.d', 'from-pstn.conf'), renderFromPstn(), 'inbound routing'));

const stale = files.filter((f) => f.state === 'stale');
const missing = files.filter((f) => f.state === 'missing');
const unreadable = files.filter((f) => f.state === 'unreadable');

// Said once, at the top, rather than repeated against every file it applies
// to. It is one fact about how the command was run, not a fault in the
// deployment.
const READ_FIX =
  'Run it as root -- sudo node scripts/asterisk-doctor.mjs -- or give the portal ' +
  'user read access: sudo usermod -aG asterisk phonesystem (then re-login the service).';

// existsSync answers false for a directory you cannot traverse as well as for
// one that is not there, and those need different advice. Asked properly so
// "no permission" is never reported as "no Asterisk".
const etcState = (() => {
  try {
    return fs.statSync(ETC).isDirectory() ? 'present' : 'not-a-directory';
  } catch (err) {
    return err.code === 'ENOENT' ? 'missing' : 'unreadable';
  }
})();

/**
 * Whether anything is pushing the portal's configuration into Asterisk.
 *
 * Checked first, because it is the answer to "my change is not on the
 * switch". Nothing in the portal writes /etc/asterisk by itself: a timer runs
 * scripts/sync-asterisk.mjs as root and that is the entire delivery
 * mechanism. Every other check here was reporting stale files and telling
 * people to run a unit nobody had verified was installed -- and if it is not,
 * that advice fails with "Unit phonesystem-sync.service not found", which
 * reads as a broken instruction rather than a missing step.
 */
function systemctl(...args) {
  try {
    return execFileSync('systemctl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch (err) {
    return (err.stdout || '').trim();
  }
}

const INSTALL_SYNC = `sudo ${path.join(import.meta.dirname, 'install-sync.sh')}`;
if (!hasSystemctl()) {
  warn('Config delivery', 'no systemd here, so nothing is checked about how config reaches the switch',
    `Run the sync from cron: * * * * * root ${path.join(import.meta.dirname, 'sync-asterisk.mjs')} --quiet`);
} else {
  const timer = systemctl('is-enabled', 'phonesystem-sync.timer');
  const active = systemctl('is-active', 'phonesystem-sync.timer');
  if (!timer || /not-found|No such file/i.test(timer)) {
    // The single most likely reason a change made in the portal is not on the
    // switch, and it is not visible from any screen.
    bad('Config delivery', 'no sync timer is installed, so nothing ever pushes portal changes to Asterisk',
      INSTALL_SYNC);
  } else if (timer === 'disabled' || active !== 'active') {
    bad('Config delivery', `the sync timer is installed but ${active || timer} -- changes are not reaching the switch`,
      'sudo systemctl enable --now phonesystem-sync.timer');
  } else {
    // Installed and running is not the same as working: a unit whose
    // ExecStart names an interpreter that is not there fails 203/EXEC every
    // minute, into a journal nobody is reading.
    const result = systemctl('show', 'phonesystem-sync.service', '-p', 'Result', '--value');
    const last = systemctl('show', 'phonesystem-sync.timer', '-p', 'LastTriggerUSec', '--value');
    if (result && result !== 'success') {
      bad('Config delivery', `the sync timer is running but its last run failed (${result})`,
        'journalctl -u phonesystem-sync -n 40   -- and if it cannot find node, re-run: ' + INSTALL_SYNC);
    } else {
      ok('Config delivery', `sync timer active${last && last !== 'n/a' ? `, last run ${last}` : ''}`);
    }
  }
}

if (etcState === 'missing') {
  warn('Generated config', `${ETC} does not exist -- is Asterisk on this host?`,
    `Set ASTERISK_ETC if it lives elsewhere.`);
} else if (etcState === 'unreadable' || unreadable.length === files.length) {
  warn('Generated config', `cannot read ${ETC} as ${process.env.USER || 'this user'}, so nothing on disk was checked`, READ_FIX);
} else if (unreadable.length) {
  warn('Generated config', `${unreadable.length} of ${files.length} file(s) could not be read`, READ_FIX);
  if (verbose) for (const f of unreadable) console.log(`      unreadable: ${f.file}`);
} else if (missing.length) {
  bad('Generated config', `${missing.length} file(s) have never been written`,
    'sudo systemctl start phonesystem-sync   (if that unit does not exist, see "Config delivery" above)');
  if (verbose) for (const f of missing) console.log(`      missing: ${f.file}`);
} else if (stale.length) {
  bad('Generated config', `${stale.length} file(s) on disk differ from what the portal would write`,
    'sudo systemctl start phonesystem-sync   (if that unit does not exist, see "Config delivery" above)');
  if (verbose) for (const f of stale) console.log(`      stale: ${f.file}  (${f.label})`);
} else {
  ok('Generated config', `${files.length} file(s) match the database`);
}

/**
 * Whether Asterisk can actually open the generated files.
 *
 * The sync runs as root and writes mode 0640. If the files end up owned by
 * root:root while Asterisk runs as `asterisk`, the switch opens each one, is
 * refused, and loads nothing -- and reports no error anyone will see, because
 * an unreadable include is treated as an empty one.
 *
 * It is the nastiest failure on this path: files present, current, correctly
 * included, and a switch with no contexts. The owner of /etc/asterisk is the
 * reference, since distributions disagree about whether that is `asterisk` or
 * `root:asterisk`.
 */
if (etcState === 'present') {
  try {
    const etcStat = fs.statSync(ETC);
    const wrong = [];
    for (const dir of ['extensions.d', 'pjsip.d']) {
      const full = path.join(ETC, dir);
      if (!fs.existsSync(full)) continue;
      for (const name of [dir, ...fs.readdirSync(full).map((n) => path.join(dir, n))]) {
        const s = fs.statSync(path.join(ETC, name));
        if (s.uid !== etcStat.uid || s.gid !== etcStat.gid) wrong.push(name);
      }
    }
    if (wrong.length) {
      bad('Generated files readable',
        `${wrong.length} generated file(s) are not owned like ${ETC}, so Asterisk cannot read them ` +
          'and loads nothing from them',
        `sudo chown -R --reference=${ETC} ${ETC}/extensions.d ${ETC}/pjsip.d   ` +
          '(a current sync does this itself)');
      if (verbose) for (const w of wrong) console.log(`      wrong owner: ${w}`);
    } else {
      ok('Generated files readable', 'owned like the rest of the configuration');
    }
  } catch {
    // Unreadable as this user, which is already reported above.
  }
}

// Whether Asterisk is even told to read them. A perfectly generated
// pjsip.d/tenant-1.conf that nothing includes is a file, not a config.
for (const [main, dir] of [['pjsip.conf', 'pjsip.d'], ['extensions.conf', 'extensions.d']]) {
  const file = path.join(ETC, main);
  const { text, missing: gone, denied: noRead } = readConf(file);
  if (gone) continue;
  if (noRead) {
    warn(`${main} includes ${dir}/`, 'could not be read', READ_FIX);
    continue;
  }
  if (new RegExp(`^\\s*#include\\s+["']?${dir}/`, 'm').test(text)) {
    ok(`${main} includes ${dir}/`, 'generated files are read');
  } else {
    bad(`${main} includes ${dir}/`, `${dir}/*.conf is generated but never included, so none of it is loaded`,
      `Add:  #include "${dir}/*.conf"   to ${file}`);
  }

  // The opposite mistake, and it is easy to make: each file must include its
  // own directory and *only* its own. Add both include lines to both files --
  // which reads as the obvious thing to do if the instruction says "add these
  // two lines to these two files" -- and the dialplan module parses the SIP
  // endpoints while the SIP stack parses the dialplan.
  //
  // The tell is a run of "Unknown directive: type ... -- IGNORING!!!" from
  // pbx_config naming a file under pjsip.d. Nothing breaks loudly: each module
  // ignores what it does not understand, so the log fills up, the SIP
  // usernames become empty dialplan contexts, and the switch behaves as though
  // the configuration is simply not there.
  const foreign = dir === 'extensions.d' ? 'pjsip.d' : 'extensions.d';
  if (new RegExp(`^\\s*#include\\s+["']?${foreign}/`, 'm').test(text)) {
    bad(`${main} includes only its own files`,
      `it also includes ${foreign}/*.conf, so ${main === 'extensions.conf' ? 'the dialplan module parses SIP endpoints' : 'the SIP stack parses the dialplan'}`,
      `Remove the '#include "${foreign}/*.conf"' line from ${file}, then restart Asterisk`);
  }
}

/**
 * Whether PJSIP is being told to read its endpoints from somewhere else.
 *
 * sorcery.conf decides where res_pjsip looks. Pointed at `realtime`, it reads
 * a database over ODBC and **ignores pjsip.conf and everything it includes**
 * -- so the generated files are perfect, current, readable and included, and
 * the switch has no endpoints, because it never looked at them.
 *
 * Easy to arrive at by accident: deploy/asterisk/ ships sorcery.conf,
 * extconfig.conf and res_odbc.conf for the realtime option, and copying the
 * directory wholesale while running on generated files gets you exactly this.
 */
const sorcery = readConf(path.join(ETC, 'sorcery.conf'));
if (sorcery.text) {
  const realtime = ['endpoint', 'auth', 'aor']
    .filter((o) => new RegExp(`^\\s*${o}\\s*=\\s*realtime`, 'im').test(sorcery.text));
  if (realtime.length) {
    bad('PJSIP reads generated files',
      `sorcery.conf sends ${realtime.join(', ')} to realtime, so pjsip.d/*.conf is never read ` +
        'and no generated endpoint exists on the switch',
      `Comment out the ${realtime.join('/')} lines in ${path.join(ETC, 'sorcery.conf')} ` +
        '(this deployment is on generated files, not realtime), then: ' +
        'sudo asterisk -rx "module reload res_pjsip.so"');
  } else {
    ok('PJSIP reads generated files', 'sorcery is not diverting endpoints to realtime');
  }
}

// ------------------------------------------------------------- 1b. exposure ---
//
// A switch on a public address is scanned continuously. None of these are
// exotic; they are the difference between a switch that is merely noisy and
// one that somebody eventually gets into and bills calls through.

{
  // fail2ban, which is the only one of these that acts on traffic already
  // arriving. Checked by asking the service, because a jail file present and
  // a jail running are different things -- a filter that matches nothing
  // looks identical to one that is working.
  let jails = '';
  try {
    jails = execFileSync('fail2ban-client', ['status'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    jails = '';
  }
  const jailFile = path.join(import.meta.dirname, '..', 'deploy', 'fail2ban');
  if (!jails) {
    warn('fail2ban', 'not running, so registration guessing continues unanswered',
      `sudo dnf -y install fail2ban && sudo cp -r ${jailFile}/filter.d/* /etc/fail2ban/filter.d/ && ` +
        `sudo cp -r ${jailFile}/jail.d/* /etc/fail2ban/jail.d/ && sudo systemctl enable --now fail2ban`);
  } else if (!/asterisk/i.test(jails)) {
    warn('fail2ban', 'running, but no Asterisk jail is active',
      `sudo cp -r ${jailFile}/jail.d/* /etc/fail2ban/jail.d/ && sudo systemctl restart fail2ban`);
  } else {
    ok('fail2ban', 'an Asterisk jail is active');
  }
}

{
  // Handsets on an unencrypted transport. Not a fault in itself -- plenty of
  // deployments run UDP -- but it is what keeps 5060 open to the world, and
  // on UDP the digest exchange, the numbers dialled and the caller id all
  // travel in clear.
  const byTransport = db
    .prepare("SELECT transport, count(*) AS n FROM devices WHERE status = 'active' GROUP BY transport")
    .all();
  const plain = byTransport.filter((r) => !/tls|wss/.test(r.transport || ''));
  const total = byTransport.reduce((sum, r) => sum + r.n, 0);
  const plainCount = plain.reduce((sum, r) => sum + r.n, 0);
  if (!total) {
    // The best possible moment to choose: moving handsets later means
    // reprovisioning every one of them.
    warn('Handset transport', 'no devices issued yet -- set SIP_DEFAULT_TRANSPORT=transport-tls now and ' +
      'the move costs nothing',
      'See §9 of docs/deploy-centos10.md');
  } else if (plainCount) {
    warn('Handset transport', `${plainCount} of ${total} device(s) are on an unencrypted transport, ` +
      'so 5060 has to stay open to the internet',
      'Move handsets to transport-tls, then firewall 5060 to the carrier only.');
  } else {
    ok('Handset transport', `all ${total} device(s) on TLS`);
  }
}

/**
 * The transports themselves: defined once, and defined at all.
 *
 * Two ways this goes wrong, and both are silent.
 *
 * A duplicate. Sorcery does not take the last definition or ignore the
 * second -- it rejects the *entire* pjsip.conf and the switch comes up with
 * no transports whatsoever. Copying the shipped transports file onto a host
 * whose pjsip.conf still has the stock [transport-udp] does exactly that, and
 * it is a plausible Tuesday. What makes it worth checking rather than
 * documenting is how it looks: `pjsip show endpoints` lists every endpoint,
 * correctly configured, because those load from pjsip.d. Only
 * `pjsip show transports` says anything is wrong.
 *
 * A missing one. An endpoint naming a transport that was never defined does
 * not fail loudly either; the handset simply cannot register, and the log
 * says nothing useful because the packets arrive on a port nobody is bound
 * to.
 */
{
  const files = [path.join(ETC, 'pjsip.conf')];
  const pjsipD = path.join(ETC, 'pjsip.d');
  try {
    for (const f of fs.readdirSync(pjsipD)) {
      if (f.endsWith('.conf')) files.push(path.join(pjsipD, f));
    }
  } catch {
    // No pjsip.d is its own problem and is reported elsewhere.
  }

  const seen = new Map(); // transport name -> files defining it
  let unreadable = 0;
  for (const f of files) {
    const read = readConf(f);
    if (!read.text) {
      if (read.denied || read.error) unreadable++;
      continue;
    }
    let section = null;
    for (const line of read.text.split('\n')) {
      const head = /^\s*\[([^\]]+)\]/.exec(line);
      if (head) {
        section = head[1];
        continue;
      }
      if (section && /^\s*type\s*=\s*transport\s*$/i.test(line)) {
        if (!seen.has(section)) seen.set(section, []);
        seen.get(section).push(path.basename(f));
      }
    }
  }

  const duplicated = [...seen.entries()].filter(([, where]) => where.length > 1);
  if (unreadable) {
    warn('SIP transports', `${unreadable} PJSIP config file(s) could not be read`,
      'Run the doctor as root, or as the asterisk user.');
  } else if (duplicated.length) {
    bad('SIP transports',
      duplicated
        .map(([name, where]) => `"${name}" is defined in ${where.join(' and ')}`)
        .join('; ') +
        ' -- sorcery rejects the whole of pjsip.conf on a duplicate, so the switch has NO ' +
        'transports and nothing can register',
      'Delete the duplicate [transport-*] section from pjsip.conf, keep its #include, then: ' +
        'sudo asterisk -rx "module reload res_pjsip.so" and check "pjsip show transports".');
  } else if (seen.size) {
    // Every transport a device or trunk names must be one of these.
    const named = new Set(
      [
        ...db.prepare("SELECT DISTINCT transport FROM devices WHERE status='active'").all(),
        ...db.prepare("SELECT DISTINCT transport FROM trunks WHERE status!='disabled'").all(),
      ]
        .map((r) => r.transport)
        .filter(Boolean),
    );
    const undefined_ = [...named].filter((t) => !seen.has(t));
    if (undefined_.length) {
      bad('SIP transports',
        `${undefined_.join(', ')} named by a device or trunk but defined nowhere -- those ` +
          'endpoints cannot be reached',
        `Copy deploy/asterisk/pjsip-transports.conf to ${pjsipD}/00-transports.conf ` +
          '(and remove any transport left in pjsip.conf).');
    } else {
      ok('SIP transports', `${[...seen.keys()].join(', ')} -- each defined once`);
    }
  } else {
    bad('SIP transports', 'none are defined, so nothing can register or place a call',
      `Copy deploy/asterisk/pjsip-transports.conf to ${pjsipD}/00-transports.conf`);
  }

  /**
   * The certificate behind the TLS transport.
   *
   * Two failures with the same appearance -- every handset offline at once,
   * nothing in the portal to say why:
   *
   *   unreadable  Let's Encrypt writes to /etc/letsencrypt, which the
   *               asterisk user cannot read. The usual fix is a copy, and a
   *               copy is a thing that has to be refreshed on renewal.
   *   expired     which is the same fix not having happened. 90-day certs
   *               mean this is a recurring event, not a one-off.
   */
  if (seen.has('transport-tls')) {
    let certPath = null;
    for (const f of files) {
      const read = readConf(f);
      const m = read.text && /^\s*cert_file\s*=\s*(.+)$/m.exec(read.text);
      if (m) certPath = m[1].trim();
    }
    if (!certPath) {
      bad('TLS certificate', 'the TLS transport names no cert_file, so it cannot serve a handset',
        'Set cert_file and priv_key_file in 00-transports.conf.');
    } else {
      const read = readConf(certPath);
      if (read.missing) {
        bad('TLS certificate', `${certPath} does not exist`, 'Install the certificate, or correct the path.');
      } else if (read.denied) {
        bad('TLS certificate', `${certPath} cannot be read`,
          'Asterisk runs as the asterisk user and cannot read /etc/letsencrypt. Copy the ' +
            'certificate to /etc/asterisk/keys, chown it asterisk:asterisk, and refresh the ' +
            'copy from a renewal deploy hook.');
      } else {
        const days = certDaysLeft(certPath);
        if (days === null) {
          warn('TLS certificate', `present at ${certPath}, but its expiry could not be read`);
        } else if (days < 0) {
          bad('TLS certificate', `expired ${Math.abs(days)} day(s) ago -- no handset can register`,
            'Renew it and copy it to where Asterisk reads it, then: sudo asterisk -rx "module reload res_pjsip.so"');
        } else if (days < 14) {
          warn('TLS certificate', `expires in ${days} day(s)`,
            'If renewal is automatic, check the deploy hook copies it to where Asterisk reads it.');
        } else {
          ok('TLS certificate', `valid for another ${days} day(s)`);
        }
      }
    }
  }
}

// An empty inbound file is not a fault when the account has no numbers -- but
// it is worth saying, because "no calls arrive" and "from-pstn has nothing in
// it" have the same appearance and only one of them needs fixing.
{
  const dids = db
    .prepare("SELECT count(*) AS n FROM dids WHERE status = 'active' AND tenant_id IS NOT NULL")
    .get().n;
  if (!dids) {
    warn('Inbound numbers',
      'no active numbers are assigned to an account, so from-pstn routes nothing and no ' +
        'inbound call can land',
      'Add a number to an account under Phone numbers in the portal.');
  } else {
    ok('Inbound numbers', `${dids} number(s) routed`);
  }
}

// cdr_manager: the file that decides whether call history exists.
const cdrConf = path.join(ETC, 'cdr_manager.conf');
const cdrRead = readConf(cdrConf);
if (cdrRead.missing) {
  bad('cdr_manager.conf', 'missing -- no call will ever reach call history, billing or the recordings index',
    `sudo cp ${path.join(import.meta.dirname, '..', 'deploy', 'asterisk', 'cdr_manager.conf')} ${cdrConf} && ` +
      'sudo asterisk -rx "module reload cdr_manager"');
} else if (cdrRead.denied) {
  // The module check over AMI further down answers the same question without
  // needing to read the file, so this is a warning rather than a failure.
  warn('cdr_manager.conf', 'could not be read -- see "cdr_manager loaded" below for the answer that matters', READ_FIX);
} else if (!/^\s*enabled\s*=\s*yes/im.test(cdrRead.text)) {
  bad('cdr_manager.conf', 'present but not enabled = yes, so the Cdr event is never sent',
    `sudo vi ${cdrConf} && sudo asterisk -rx "module reload cdr_manager"`);
} else {
  const text = cdrRead.text;
  ok('cdr_manager.conf', 'enabled');
  // Without these two the fields arrive but the portal cannot tell an
  // inbound call from an internal one, and files every inbound call to a
  // menu as a call to "s".
  for (const [line, why] of [
    ['direction => CallDirection', 'call direction falls back to a guess from the digits dialled'],
    ['did => DialedNumber', 'inbound calls show the last extension reached instead of the number dialled'],
  ]) {
    if (text.includes(line.split(' =>')[0] + ' =>')) ok(`cdr_manager mapping: ${line}`, 'present');
    else warn(`cdr_manager mapping: ${line}`, why, `Add "${line}" under [mappings] in ${cdrConf}`);
  }
}

// cdr.conf: whether unanswered calls are recorded at all.
const cdrGeneral = path.join(ETC, 'cdr.conf');
const cdrGeneralRead = readConf(cdrGeneral);
if (cdrGeneralRead.missing) {
  warn('cdr.conf', 'missing -- Asterisk defaults unanswered=no, so missed calls never reach call history',
    `sudo cp ${path.join(import.meta.dirname, '..', 'deploy', 'asterisk', 'cdr.conf')} ${cdrGeneral} && ` +
      'sudo asterisk -rx "module reload cdr"');
} else if (cdrGeneralRead.denied) {
  // Answered over AMI further down instead, by asking the switch what it is
  // actually doing -- which is the better answer anyway.
  warn('cdr.conf', 'could not be read -- checked over AMI instead', READ_FIX);
} else if (!/^\s*unanswered\s*=\s*yes/im.test(cdrGeneralRead.text)) {
  warn('cdr.conf', 'unanswered is not yes, so a call nobody picked up leaves no record at all',
    `Set "unanswered = yes" in ${cdrGeneral}, then: sudo asterisk -rx "module reload cdr"`);
} else {
  ok('cdr.conf', 'missed calls are recorded');
}

// ----------------------------------------------------- 2. switch -> portal ---

if (driverKind() !== 'ami') {
  warn('AMI', `ASTERISK_DRIVER is "${driverKind()}", so the portal is not talking to a real switch`,
    'Set ASTERISK_DRIVER=ami in server/.env and restart the portal.');
  report();
} else {
  const client = new AmiClient({
    host: process.env.AMI_HOST || '127.0.0.1',
    port: Number(process.env.AMI_PORT || 5038),
    username: process.env.AMI_USER || 'portal',
    password: process.env.AMI_PASSWORD || '',
    reconnect: false,
  });

  try {
    await client.connect();
    ok('AMI', `connected as ${process.env.AMI_USER || 'portal'}`);
  } catch (err) {
    bad('AMI', err.message,
      err.code === 'ECONNREFUSED'
        ? 'Check manager.conf has "enabled = yes" in [general], then: sudo asterisk -rx "manager reload"'
        : 'Check the [portal] user and secret in manager.conf match AMI_USER / AMI_PASSWORD.');
    report();
    process.exit(1);
  }

  // Every permission the portal actually uses, tried rather than assumed.
  // A read-only login connects perfectly well and then cannot place a call.
  const perms = [
    ['CoreStatus', { Action: 'CoreStatus' }, 'system', 'live call counts and the PBX status tile'],
    // Where the Asterisk version comes from. CoreStatus does not carry one --
    // it returns startup and reload times and a call count -- so asking it
    // for a version is how the portal came to report "unknown" against a
    // switch that was answering perfectly.
    ['CoreSettings', { Action: 'CoreSettings' }, 'system or reporting', 'the Asterisk version on Settings'],
    ['CoreShowChannels', { Action: 'CoreShowChannels' }, 'system or reporting', 'the live calls screen'],
    ['PJSIPShowEndpoints', { Action: 'PJSIPShowEndpoints' }, 'system', 'registration status'],
    ['Command', { Action: 'Command', Command: 'core show version' }, 'command', "the portal's Reload button"],
  ];
  let canCommand = true;
  for (const [name, action, needs, why] of perms) {
    const res = await client.action(action).catch((err) => ({ Response: 'Error', Message: err.message }));
    const denied = /error/i.test(res.Response || '') && /permission|denied/i.test(res.Message || '');
    if (name === 'Command' && (denied || /error/i.test(res.Response || ''))) canCommand = false;
    if (denied) {
      warn(`AMI: ${name}`, `permission denied -- ${why} will not work`,
        `Add "${needs}" to the write= line of the [portal] user in manager.conf.`);
    } else if (/error/i.test(res.Response || '')) {
      warn(`AMI: ${name}`, res.Message || 'failed');
    } else if (name === 'CoreSettings') {
      // The answer, not just the permission -- this is the check somebody
      // runs when the portal will not tell them what it is talking to.
      ok('AMI: CoreSettings', `permitted -- Asterisk ${res.AsteriskVersion || 'version not reported'}`);
      if (/^no$/i.test(res.CoreCDRenabled || '')) {
        warn('CDR engine', 'call detail records are disabled on the switch',
          'No call is written to history or to an invoice, however healthy every screen looks. ' +
            'Set "enable = yes" in cdr.conf, then: sudo asterisk -rx "module reload cdr"');
      }
    } else {
      ok(`AMI: ${name}`, 'permitted');
    }
  }

  // Everything below asks the switch through the CLI, so without the
  // `command` permission none of it can run. Said once and out loud rather
  // than letting six checks quietly not appear: a report that is missing
  // half its lines still reads like a clean report, and the count at the
  // bottom looks healthy because the checks that would have failed were
  // never attempted.
  if (!canCommand) {
    warn('Switch inspection',
      'skipped -- whether the dialplan is loaded, whether pbx_config is running, and whether ' +
        'call records are enabled all need the AMI "command" permission',
      'Add "command" to the write= line of the [portal] user in manager.conf, then: ' +
        'sudo asterisk -rx "manager reload"');
  }

  // ------------------------------------------------ 3. does the switch have it ---

  /**
   * The module that reads extensions.conf.
   *
   * Checked before anything about the dialplan, because without it none of
   * that half exists: the generated files are correct, the #include is
   * correct, the ownership is correct, and Asterisk is not reading
   * extensions.conf at all. Every other check downstream then reports a
   * symptom -- "no tenant contexts" -- and sends somebody to inspect files
   * that are fine.
   *
   * The tell is that `dialplan reload` comes back "No such command": the CLI
   * verb belongs to the module, so its absence and the empty dialplan are the
   * same fact.
   */
  const pbx = await client.action({ Action: 'Command', Command: 'module show like pbx_config' });
  const pbxOut = String(pbx.Output || '');
  // The name being present is not the answer -- `module show` lists a module
  // it knows about whether or not it is running, and the interesting state is
  // exactly the one where the line is there and says "Not Running". Testing
  // for the name alone reported a healthy module on a switch with no dialplan.
  const pbxLine = pbxOut.split('\n').find((l) => /^pbx_config\.so/.test(l.trim()));
  const pbxRunning = pbxLine ? /\bRunning\b/.test(pbxLine) && !/Not Running/.test(pbxLine) : false;
  if (!pbxOut) {
    // Command not permitted; nothing to say.
  } else if (!pbxLine) {
    bad('pbx_config loaded',
      'the module that reads extensions.conf is not loaded, so no generated dialplan is read at all',
      'sudo asterisk -rx "module load pbx_config.so"   -- and check modules.conf for ' +
        'a "noload => pbx_config.so"');
  } else if (!pbxRunning) {
    // Declined at startup rather than absent. With autoload = yes that means
    // it tried and gave up, and the usual reason is that extensions.conf --
    // or something it includes -- failed to parse. It is all or nothing: one
    // bad file and the switch has no dialplan at all.
    bad('pbx_config loaded',
      'the module that reads extensions.conf is present but Not Running -- it declined at startup, ' +
        'so the switch has no dialplan at all',
      'sudo asterisk -rx "module load pbx_config.so" for now, then find why it declined: ' +
        'sudo grep -iE "pbx_config|extensions.conf" /var/log/asterisk/full | tail -30');
  } else {
    ok('pbx_config loaded', 'extensions.conf is being read');
  }

  const dialplan = await client.action({ Action: 'Command', Command: 'dialplan show' });
  const loaded = String(dialplan.Output || dialplan.rows?.map((r) => r.Output).join('\n') || '');
  if (loaded) {
    const absent = tenants.filter((t) => !loaded.includes(`[ Context 'tenant-${t.id}'`));
    if (absent.length) {
      bad('Dialplan loaded', `${absent.length} account(s) have no context on the switch: ` +
        absent.map((t) => `tenant-${t.id}`).join(', '),
        'The file exists but Asterisk has not read it: sudo asterisk -rx "dialplan reload"');
    } else {
      ok('Dialplan loaded', `${tenants.length} tenant context(s) present`);
    }
    if (!loaded.includes(`[ Context 'from-pstn'`)) {
      bad('from-pstn loaded', 'the inbound entry context is not on the switch, so no incoming call can land',
        'sudo asterisk -rx "dialplan reload"');
    } else {
      ok('from-pstn loaded', 'inbound entry context present');
    }
    // The one context the portal never generates, and every outbound call
    // ends at it.
    if (!loaded.includes(`[ Context 'outbound'`)) {
      bad('outbound context', 'every tenant dialplan ends at Goto(outbound,...) and there is no such context, ' +
        'so no outbound call can complete',
        'See §8 of docs/deploy-centos10.md -- it is hand-written, pointing at your trunk.');
    } else {
      ok('outbound context', 'present');
    }
  }

  const endpoints = await client.action({ Action: 'PJSIPShowEndpoints' });
  const onSwitch = new Set(
    (endpoints.rows || []).filter((r) => r.Event === 'EndpointList').map((r) => String(r.ObjectName)),
  );
  const devices = db.prepare('SELECT sip_username, tenant_id FROM devices').all();
  const unknown = devices.filter((d) => !onSwitch.has(d.sip_username));
  if (unknown.length) {
    bad('Endpoints loaded', `${unknown.length} of ${devices.length} provisioned device(s) are unknown to the switch, ` +
      'so those phones cannot register',
      'sudo systemctl start phonesystem-sync   (then: sudo asterisk -rx "module reload res_pjsip.so")');
    if (verbose) for (const d of unknown.slice(0, 20)) console.log(`      unknown: ${d.sip_username}`);
  } else if (devices.length) {
    ok('Endpoints loaded', `all ${devices.length} device(s) known to the switch`);
  }

  // Are call records actually flowing? The module being loaded is the
  // question; whether a call has happened yet is not something to fail on.
  const modules = await client.action({ Action: 'Command', Command: 'module show like cdr_manager' });
  const modText = String(modules.Output || modules.rows?.map((r) => r.Output).join('\n') || '');
  if (/cdr_manager\.so/.test(modText)) {
    ok('cdr_manager loaded', 'the switch will send Cdr events');
  } else if (modText) {
    bad('cdr_manager loaded', 'the module is not running, so no finished call reaches the portal',
      'sudo asterisk -rx "module load cdr_manager"');
  }

  // What the switch is actually doing, rather than what the file says. Better
  // than reading cdr.conf even when that is readable: a file edited without a
  // reload says one thing and the running switch does another.
  const cdrStatus = await client.action({ Action: 'Command', Command: 'cdr show status' });
  const statusText = String(cdrStatus.Output || '');
  if (/Logging:\s*Disabled/i.test(statusText)) {
    bad('CDR engine', 'call detail recording is disabled on the switch, so no call is recorded at all',
      `Set "enable = yes" in ${cdrGeneral}, then: sudo asterisk -rx "module reload cdr"`);
  } else if (/Log unanswered calls:\s*No/i.test(statusText)) {
    bad('Missed calls', 'the switch is not recording unanswered calls, so no missed call reaches call history',
      `Set "unanswered = yes" in ${cdrGeneral}, then: sudo asterisk -rx "module reload cdr"`);
  } else if (statusText) {
    ok('CDR engine', 'recording every call, answered or not');
  }

  /**
   * The carrier trunks, which is where calls actually leave and arrive.
   *
   * trunks.status is a stored column defaulting to 'registered', so it says
   * nothing. The switch is the only thing that knows whether the carrier has
   * accepted the registration -- and "Rejected" there while the portal shows
   * green is the exact shape of the failure this is here to catch.
   */
  const trunks = db.prepare(`SELECT * FROM trunks WHERE status != 'disabled'`).all();
  if (trunks.length) {
    const regs = await client
      .action({ Action: 'PJSIPShowRegistrationsOutbound' })
      .catch(() => ({ rows: [] }));
    const byName = new Map(
      (regs.rows || [])
        .filter((r) => r.Event === 'OutboundRegistrationDetail')
        .map((r) => [String(r.ObjectName), r.Status]),
    );
    for (const t of trunks) {
      const wants = Boolean(t.registration && t.username);
      const state = byName.get(`trunk-${t.id}-reg`);
      if (!wants) {
        ok(`Trunk: ${t.name}`, 'IP-authenticated, no registration expected');
      } else if (!state) {
        bad(`Trunk: ${t.name}`,
          'the switch has no registration for it, so the generated trunk config has not reached it',
          'sudo systemctl start phonesystem-sync   (then: sudo asterisk -rx "module reload res_pjsip.so")');
      } else if (/^Registered$/i.test(state)) {
        ok(`Trunk: ${t.name}`, `registered with ${t.host}`);
      } else {
        bad(`Trunk: ${t.name}`,
          `the carrier reports ${state} -- no call can arrive on this trunk`,
          state === 'Rejected'
            ? `${t.host} refused the credentials. Check the username and password against the carrier portal.`
            : `sudo asterisk -rx "pjsip show registration trunk-${t.id}-reg"`);
      }
    }
  } else {
    warn('Trunks', 'none configured, so no call can leave or arrive',
      'Add one under SIP trunks in the portal.');
  }

  const cdrCount = db.prepare('SELECT count(*) AS n FROM cdrs').get().n;
  const lastCdr = db.prepare('SELECT max(calldate) AS at FROM cdrs').get().at;
  if (cdrCount) ok('Call history', `${cdrCount} call(s) recorded, most recent ${lastCdr}`);
  else warn('Call history', 'no calls recorded yet -- expected on a new install, wrong on a busy one');

  client.close();
  report();
}

function report() {
  const mark = { ok: '  ok  ', warn: ' warn ', bad: ' FAIL ' };
  console.log('\nPhoneSystem <-> Asterisk\n');
  for (const r of results) {
    console.log(`[${mark[r.level]}] ${r.name}${r.detail ? ` -- ${r.detail}` : ''}`);
    if (r.fix && r.level !== 'ok') console.log(`           fix: ${r.fix}`);
  }
  const bads = results.filter((r) => r.level === 'bad').length;
  const warns = results.filter((r) => r.level === 'warn').length;
  console.log(
    `\n${results.length - bads - warns} working, ${warns} warning(s), ${bads} broken\n`,
  );
  process.exitCode = bads ? 1 : 0;
}
