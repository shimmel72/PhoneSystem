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
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import dns from 'node:dns/promises';
// First, and before anything that reaches the database module. ESM evaluates
// imports before statements, in order: call-quality.js below imports
// db/index.js, which reads DB_PATH the moment it loads -- so without this
// line ahead of it, the doctor opened server/data/phonesystem.db (creating
// an empty one) whenever it was started without DB_PATH in the environment,
// which under sudo is always. The later `await import` of env.js then read
// the real path, requireDatabase found the real file, and every answer came
// from the empty one: "needs schema this database does not have yet", on a
// deployment whose database had it all along.
import '../server/src/lib/env.js';
import { iceServers, switchHasTls, turnUrls } from '../server/src/lib/sip.js';
import { checkRelays } from '../server/src/lib/turn-check.js';
import { mediaAddresses } from './lib/media-addresses.mjs';
import { weakenedSettings } from '../server/src/lib/weakened-settings.js';
import { repeatMinutes } from '../server/src/lib/auto-provision.js';
import { pageVerdict } from '../server/src/services/call-quality.js';
import {
  REPEAT_JAIL, asteriskJails, classifyRefusals, currentlyBanned, exemptionPrerequisites, exemptionProblems,
  failedBansSinceStart, ourBannedAddresses, repeatJail, rotationCovers, size as sizeOf, unbanCommands, unbannableSettings,
} from './lib/switch-logs.mjs';
import {
  certificateChecks, certificateHosts, copyNowCommand, findLineage, parseCertificate, renewalConfig, servedCertificate,
} from './lib/certificates.mjs';
import {
  establishedOn, httpSettings, isTrue, openFileLimit, plainPort, sessionChecks, sessionLimit, sessionsTurnedAway,
  tlsEndpoint, websocketContacts,
} from './lib/asterisk-http.mjs';
import { backupChecks, backupSettings, readStatus } from './lib/backup.mjs';
import { watchdogChecks, watchdogSettings } from './lib/watchdog.mjs';
import { watchdogView } from '../server/src/lib/watchdog-state.js';

/**
 * Whether systemd is here *and answering*.
 *
 * The binary is present in plenty of containers where systemd is not PID 1,
 * and every query there fails with "Failed to connect to bus: Host is down".
 * Checking only for the binary made each caller read that empty answer as a
 * fact about the deployment -- "no sync timer is installed", "Asterisk is not
 * running" -- when the truth was that nothing had been asked. Being unable to
 * ask is a third answer, and reporting it as a fault is how a diagnostic tool
 * sends somebody to fix a machine that is fine.
 */
let systemdAnswers = null;
const hasSystemctl = () => (systemdAnswers ??= probeSystemd());

function probeSystemd() {
  const RUNNING = /running|degraded|maintenance|starting|stopping|initializing/i;
  try {
    execFileSync('systemctl', ['--version'], { stdio: 'ignore' });
  } catch {
    return false;
  }
  try {
    // Exits non-zero when degraded, which is still a systemd that answers --
    // so the output decides, not the status.
    return RUNNING.test(
      execFileSync('systemctl', ['is-system-running'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }),
    );
  } catch (err) {
    return RUNNING.test(err.stdout || '');
  }
}

process.chdir(path.join(import.meta.dirname, '..', 'server'));
const { ENV_FILE, envFileProblems } = await import('../server/src/lib/env.js');
const { requireDatabase, requireMigrated } = await import('./lib/require-db.mjs');

/**
 * Before the database module, because that module creates what it cannot find.
 *
 * server/.env holds credentials and is not world-readable, so running this as
 * yourself rather than as the service account skips it silently: DB_PATH is
 * never set, the fallback under the checkout is used, and one of two things
 * happens. On a writable checkout an empty database is created and every
 * answer below is confident and about nothing -- no tenants, so no endpoints
 * to compare and no dialplan to check, from a tool whose whole job is to
 * notice that. On a deployment where the checkout is not writable it is worse
 * only in appearance: an EACCES from fs.mkdirSync with a stack trace naming
 * node internals, which reads as a broken install rather than as "use sudo".
 *
 * That crash is the one this tool must not have -- see the note on
 * requireMigrated below, which is the same argument one line later. It was
 * guarded there and not here, so the doctor died before reaching its own
 * guard.
 */
const DB_FILE = requireDatabase({
  serverDir: path.join(import.meta.dirname, '..', 'server'),
  envFile: ENV_FILE,
  what: 'The doctor',
});

const { db } = await import('../server/src/db/index.js');

// A doctor that dies in better-sqlite3 is the one tool that must not: it is
// what somebody runs *because* something is wrong, and "no such column" with a
// stack trace reads like a broken install rather than a pending restart.
//
// `expected` is the file the configuration names; the guard refuses if the
// module opened another, which is what an import ahead of env.js does (see
// the note on the imports above) -- and which otherwise reads as the
// restart-me message, about a database the portal never opens.
requireMigrated({
  db,
  expected: DB_FILE,
  needs: [
    ['tenants', 'tax_state'],
    ['ivrs', 'timeout_dest'],
    ['users', 'welcome_status'],
  ],
  what: 'The doctor',
});

const { AmiClient } = await import('../server/src/services/ami.js');
const { addressLiteral, devicesByAddress, knownAddresses } = await import('../server/src/lib/known-addresses.js');
const { KNOWN_ADDRESSES_FILE } = await import('../server/src/lib/known-addresses-file.js');
const { parseRegistrarHost, dtmfMode, trunkCodecs, trunkT38, mobileCodecs } = await import(
  '../server/src/lib/sip.js'
);
const { opusSupport, offersOpus, codecList, ATTRIBUTE_MODULE } = await import(
  '../server/src/lib/opus.js'
);
const { switchConverts } = await import('../server/src/lib/switch-codecs.js');
const {
  missingAskSounds,
  missingPauseSounds,
  renderPjsipConf, renderDialplan, renderFromPstn, renderOutbound, renderVoicemailConf,
  renderParkingConf, outboundTrunkFor, driverKind, emergencyRouteAccounts,
} = await import('../server/src/services/asterisk.js');
const { AI_ENDPOINT } = await import('../server/src/services/ai-receptionist.js');
const { PROBE, REMOTE } = await import('../server/src/services/test-calls.js');
const { serviceNumberHolders } = await import('../server/src/lib/numbering.js');
const { accountsWithoutNotice, ALERT_FUNCTIONS, alertFunctionsMissing } = await import(
  '../server/src/lib/emergency-notify.js'
);
const { EMERGENCY_ENDPOINT, companionOf, emergencyRouteVerdict } = await import('../server/src/lib/emergency-route.js');
const { callbackReport } = await import('../server/src/services/e911.js');
const { providerReport, doctorFindings, e911Unsent } = await import('../server/src/lib/provider-report.js');
const { storageRoot: voicemailRoot } = await import('../server/src/services/voicemail.js');
const { misfiledVoicemail } = await import('../server/src/services/misfiled-voicemail.js');
const { newlyRefused, sayRefused, REFUSED_ADVICE } = await import('../server/src/services/newly-refused.js');
const { speechLanguageNote, transcriptionAvailable, transcriptionProvider } = await import(
  '../server/src/services/transcription.js'
);
const { wordsInTheClear } = await import('../server/src/services/private-words.js');

const args = new Set(process.argv.slice(2));
const verbose = args.has('--verbose');
const ETC = process.env.ASTERISK_ETC || '/etc/asterisk';
// Where logger.conf's bare filenames land. Overridable for the same reason
// ASTERISK_ETC is: a switch built from source does not use the packaged paths.
const LOG_DIR = process.env.ASTERISK_LOG_DIR || '/var/log/asterisk';

const results = [];
const ok = (name, detail) => results.push({ level: 'ok', name, detail });
const warn = (name, detail, fix) => results.push({ level: 'warn', name, detail, fix });
const bad = (name, detail, fix) => results.push({ level: 'bad', name, detail, fix });

const tenants = db
  .prepare(
    `SELECT id, name, slug, sip_domain, billing_state, tax_state, tax_pct, tax_set_at
       FROM tenants WHERE status != 'cancelled' ORDER BY id`,
  )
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
files.push(checkFile(path.join(ETC, 'extensions.d', 'outbound.conf'), renderOutbound(), 'outbound routing'));
files.push(checkFile(path.join(ETC, 'voicemail.conf'), renderVoicemailConf(), 'mailboxes'));
// The parking lots. Everything about parking lives in this one file -- the
// park extension, the slots and the hints a desk phone watches are all
// registered from it -- so a stale copy is an orbit that answers with the
// slot range it had last week.
files.push(checkFile(path.join(ETC, 'res_parking.conf'), renderParkingConf(), 'park orbits'));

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

function fail2banStatus(jail) {
  try {
    return execFileSync('fail2ban-client', ['status', jail], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    // Not root, or no such jail. Either way there is nothing to report from
    // here, and the checks above already cover "cannot see it".
    return '';
  }
}

/**
 * A config file Asterisk refused outright.
 *
 * res_sorcery_config rejects the *whole file* over one duplicate object, and
 * says so once, in the log, as a single ERROR line:
 *
 *   Config file 'pjsip.conf' could not be loaded; configuration contains a
 *   duplicate object: 'trunk-3-reg' of type 'registration'
 *
 * After that the switch runs with no endpoints, challenges every REGISTER and
 * accepts none -- which looks like a credentials problem from every direction
 * anybody would come at it from. The line explaining it is minutes old by the
 * time somebody thinks to read the log, and is not in the log they read.
 *
 * Gathered here and *judged later*, against what the switch actually has.
 *
 * A log line is history, not state. It stays in the file after the fault is
 * fixed and the config reloaded, and reporting it on its own would turn a
 * solved problem into a fresh hunt every time somebody runs this -- which is
 * the same mistake as the checks that read the database and called it the
 * switch. So the verdict waits until the endpoints can be counted; see
 * "Config refused" further down.
 */
const configRefused = (() => {
  const REFUSED = /Config file '([^']+)' could not be loaded[^\n]*/g;
  const seen = new Map();
  for (const file of ['/var/log/asterisk/messages', '/var/log/asterisk/full']) {
    const read = readConf(file);
    if (!read.text) continue;
    for (const line of read.text.split('\n').slice(-4000)) {
      for (const m of line.matchAll(REFUSED)) {
        // Last occurrence wins: the newest is the one that describes the
        // most recent attempt to load it.
        seen.set(m[1], { when: /^\[([^\]]+)\]/.exec(line)?.[1] ?? null, what: m[0] });
      }
    }
  }
  return seen;
})();

/** The refusal, phrased for a reader. */
function refusalDetail(name, info) {
  return (
    `Asterisk refused ${name}${info.when ? ` at ${info.when}` : ''} -- ` +
    `${info.what.replace(/^Config file '[^']+' could not be loaded[;,]?\s*/, '')}`
  );
}

/**
 * Settings that are in server/.env and did not reach the process.
 *
 * Before anything else, because every check below reads a value that came
 * from there, and a setting silently absent produces a fault somewhere else
 * entirely -- a registrar host that looks unset, a SECRET_KEY that generates
 * itself beside the database, a carrier that reads as simulated. Each of
 * those is a confident wrong answer, and the file says the opposite every
 * time somebody goes and looks.
 */
{
  const file = envFileProblems();
  if (!file.readable) {
    bad('Portal configuration', `${ENV_FILE} exists but could not be read, so none of it is in effect`,
      `sudo ls -l ${ENV_FILE}   # it should be readable by the account the portal runs as`);
  } else if (file.lost.length) {
    bad('Portal configuration',
      `${file.lost.length} setting(s) in ${ENV_FILE} are in the file and were not loaded: ${file.lost.join(', ')}`,
      file.culprit
        ? `${file.culprit} has an unterminated quote, so every line after it became part of its value. ` +
          `Close it: sudo -u <owner> grep -n '${file.culprit}' ${ENV_FILE}`
        : `Look for an unterminated quote: sudo -u <owner> vi ${ENV_FILE}`);
  } else if (file.odd?.length) {
    // A line that never became a setting is not "lost" -- it was never seen.
    // The cause is invisible by definition, so the codepoint is the message.
    bad('Portal configuration',
      `${file.odd.length} line(s) in ${ENV_FILE} look like a setting and are not one: ` +
        file.odd.map((o) => `line ${o.line} (${o.characters})`).join(', '),
      'That is usually a non-breaking space picked up pasting from a browser. Retype the line, ' +
        `then check with: sudo sed -n '${file.odd[0].line}p' ${ENV_FILE} | cat -A`);
  } else {
    ok('Portal configuration', 'every setting in server/.env was loaded');
  }
}

/**
 * Is the switch running at all, and is it listening for SIP?
 *
 * First, because it is the fact every other check is downstream of. When
 * Asterisk is stopped this report reads as a catalogue of unrelated
 * disasters -- AMI unreachable, the config stale, no registrations, the trunk
 * down, nothing in the security log -- and not one of those lines says the
 * one thing that explains all of them.
 *
 * Nothing registering, *both* handsets and trunks, points here rather than at
 * the portal: a trunk is hand-managed in pjsip.conf and the portal never
 * touches it, so a fault that takes out phones and trunks together is not a
 * fault in anything the portal generates.
 *
 * Three separate questions, because a switch can fail each one on its own:
 * the process can be stopped; it can be running with res_pjsip failed to
 * load, which is what a bad transport or a broken generated file does; and it
 * can have loaded transports that are bound to an address nothing arrives on.
 */
function asteriskCli(command) {
  try {
    return execFileSync('asterisk', ['-rx', command], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
  } catch (err) {
    return (err.stdout || '').trim();
  }
}

if (hasSystemctl()) {
  const state = systemctl('is-active', 'asterisk');
  const enabled = systemctl('is-enabled', 'asterisk');
  // Every word is-active can print. Anything else is systemd not answering,
  // and "I could not ask" must not be reported as "it is stopped".
  const ANSWERED = ['active', 'inactive', 'failed', 'activating', 'deactivating', 'reloading', 'unknown'];

  if (!ANSWERED.includes(state)) {
    warn('Switch running', 'could not ask systemd whether Asterisk is running',
      'systemctl is-active asterisk');
  } else if (/no such file|not-found/i.test(enabled) && state === 'inactive') {
    warn('Switch running', 'there is no asterisk service on this host', 'Nothing else here can be checked.');
  } else if (state !== 'active') {
    // The last thing it said before it stopped is the whole diagnosis, and it
    // is usually a config file it could not parse -- which the sync may have
    // written a minute earlier.
    const why = systemctl('show', 'asterisk', '-p', 'Result', '--value');
    bad('Switch running', `Asterisk is ${state || 'not running'}${why && why !== 'success' ? ` (${why})` : ''} ` +
      '-- nothing can register, no trunk can come up, and every other line in this report follows from it',
      'sudo journalctl -u asterisk -n 40 --no-pager   # then: sudo systemctl start asterisk');
  } else {
    ok('Switch running', 'Asterisk is active');

    // Running is not the same as loaded. res_pjsip declining to load leaves a
    // perfectly healthy-looking process with no SIP stack in it, and the CLI
    // answers "No such command" rather than saying so.
    const transports = asteriskCli('pjsip show transports');
    if (!transports) {
      warn('SIP transports', 'could not ask Asterisk -- run this as root to use its CLI',
        `sudo node ${path.join(import.meta.dirname, 'asterisk-doctor.mjs')}`);
    } else if (/No such command|Unable to connect/i.test(transports)) {
      bad('SIP transports', 'res_pjsip is not loaded, so the switch is running with no SIP stack and ' +
        'nothing -- handset or trunk -- can register',
        'sudo asterisk -rx "module load res_pjsip.so" and read the error: ' +
          'sudo journalctl -u asterisk -n 40 --no-pager');
    } else {
      const lines = transports.split('\n').filter((l) => /^\s*Transport:/.test(l));
      if (!lines.length) {
        bad('SIP transports', 'Asterisk has no SIP transport configured, so it is not listening on any ' +
          'port and no registration can reach it',
          'sudo cp deploy/asterisk/pjsip-transports.conf /etc/asterisk/pjsip.d/00-transports.conf && ' +
            'sudo asterisk -rx "module reload res_pjsip.so"');
      } else {
        ok('SIP transports', `${lines.length} transport(s) loaded`);
        // Devices put on the alternate UDP port (for a router's SIP ALG) need
        // the transport to exist on the running switch, or their endpoints do
        // not load and the phones cannot register.
        const onAlt = db.prepare("SELECT count(*) AS n FROM devices WHERE transport = 'transport-udp-alt'").get().n;
        if (onAlt && !lines.some((l) => /\btransport-udp-alt\b/.test(l))) {
          bad('SIP transports',
            `${onAlt} device(s) are set to UDP on the alternate port, and the switch has no transport-udp-alt ` +
              'loaded -- their endpoints fail to load and those phones cannot register',
            'add the [transport-udp-alt] block from deploy/asterisk/pjsip-transports.conf to ' +
              '/etc/asterisk/pjsip.d/00-transports.conf, open the port in the firewall, then ' +
              'sudo systemctl restart asterisk');
        } else if (onAlt) {
          ok('SIP transports', `${onAlt} device(s) on the alternate UDP port, and the switch is listening on it`);
        }
      }
    }
  }
}

/**
 * What to tell somebody whose config is on disk and not in the switch.
 *
 * "Run the sync" is the right answer only when the files are stale. When the
 * include line is missing they are already correct, the sync has already
 * succeeded, and running it again does nothing -- so that advice sends
 * somebody to debug a unit that is working. The include is the fix, and until
 * it is in place none of these can pass however many times the sync runs.
 */
function deliveryFix(dir, reload) {
  if (missingInclude.has(dir)) {
    return (
      `${dir}/*.conf is on disk and correct -- ${dir === 'pjsip.d' ? 'pjsip.conf' : 'extensions.conf'} does not ` +
      `include it, so the sync cannot help. See "includes ${dir}/" above, then: ${reload}`
    );
  }
  // Files current, include present, and the switch still does not have it:
  // the only thing left is that Asterisk has not re-read them. The sync will
  // not do it -- it reloads what *it* rewrote, so with nothing to write it
  // reports "no changes" and reloads nothing, which is precisely the state
  // somebody is in the moment after adding the include line by hand.
  if (!stale.length && !missing.length) {
    return (
      `${dir}/*.conf is current and included -- Asterisk has not re-read it. The sync reloads only ` +
      `what it rewrote, so it will report "no changes" here: ${reload}   ` +
      `(or: sudo node ${path.join(import.meta.dirname, 'sync-asterisk.mjs')} --reload)`
    );
  }
  return `sudo systemctl start phonesystem-sync   (then: ${reload})`;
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
//
// Remembered, because the checks much further down -- endpoints, dialplan
// contexts, trunk registration -- all fail when this does, and their advice is
// "run the sync". That advice is not merely useless here, it is misleading:
// the sync has already run and succeeded, the files on disk are correct, and
// running it again changes nothing. Somebody following it concludes the sync
// is broken and goes to debug a unit that is working perfectly.
const missingInclude = new Set();

for (const [main, dir] of [['pjsip.conf', 'pjsip.d'], ['extensions.conf', 'extensions.d']]) {
  const file = path.join(ETC, main);
  const { text, missing: gone, denied: noRead } = readConf(file);
  if (gone) continue;
  if (noRead) {
    warn(`${main} includes ${dir}/`, 'could not be read', READ_FIX);
    continue;
  }
  const includes = (text.match(new RegExp(`^\\s*#include\\s+["']?${dir}/`, 'gm')) || []).length;
  if (includes > 1) {
    // Worse than missing, and it does not look worse. Every object in the
    // directory is then defined twice, and res_sorcery_config refuses the
    // *whole file* over the first duplicate:
    //
    //   Config file 'pjsip.conf' could not be loaded; configuration contains
    //   a duplicate object: 'trunk-3-reg' of type 'registration'
    //
    // So the switch runs with no endpoints at all, challenges every REGISTER
    // and accepts none -- which reads as a credentials problem from every
    // direction. Asterisk does warn ("Same File included more than once!")
    // but it is a WARNING several lines above the ERROR that matters.
    //
    // Easy to arrive at: appending the line with `tee -a` when it is already
    // there, or two people fixing the same thing.
    bad(`${main} includes ${dir}/`,
      `${dir}/*.conf is included ${includes} times, so every object in it is defined twice and ` +
        `Asterisk refuses the whole of ${main} -- nothing in it is loaded`,
      `Leave exactly one: sudo grep -n '#include' ${file}   then delete the duplicate line, and: ` +
        (dir === 'pjsip.d'
          ? 'sudo asterisk -rx "module reload res_pjsip.so"'
          : 'sudo asterisk -rx "dialplan reload"'));
  } else if (includes === 1) {
    ok(`${main} includes ${dir}/`, 'generated files are read');
  } else {
    missingInclude.add(dir);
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
  // jail.d holds phonesystem-exemptions.local beside the jails, and copying
  // it is only half of installing it: the helper it names and the date it
  // reads go in first, or every question it asks is an error in fail2ban's
  // log and the repeat jail counts the bans from before it existed.
  const copyJails = `${exemptionPrerequisites(path.join(import.meta.dirname, '..'))} && ` +
    `sudo cp -r ${jailFile}/jail.d/* /etc/fail2ban/jail.d/`;
  if (!jails) {
    warn('fail2ban', 'not running, so registration guessing continues unanswered',
      `sudo dnf -y install fail2ban && sudo cp -r ${jailFile}/filter.d/* /etc/fail2ban/filter.d/ && ` +
        `${copyJails} && sudo systemctl enable --now fail2ban`);
  } else if (!/asterisk/i.test(jails)) {
    warn('fail2ban', 'running, but no Asterisk jail is active',
      `${copyJails} && sudo systemctl restart fail2ban`);
  } else {
    // Active is not the same as working. A jail that inherited
    // `backend = systemd` from jail.conf -- the default on RHEL-family --
    // ignores logpath and watches journald, where Asterisk's security events
    // never go. It reports itself active and healthy while matching nothing,
    // forever. So ask what it has actually matched, and compare that to
    // whether there is anything in the log to match.
    // The jail to ask is this repository's, when it is there: a server often
    // has fail2ban's own `asterisk` jail switched on beside it, and that one
    // answering for both is how "nobody is banned" gets said about a server
    // with a hundred bans in the jail next to it.
    const all = asteriskJails(jails);
    const name = all[0];
    const detail = name ? fail2banStatus(name) : '';
    const failed = Number((detail.match(/Total failed:\s*(\d+)/) || [])[1] ?? -1);
    const usesJournal = /Journal matches:/i.test(detail);
    // Another Asterisk jail that reads the journal does nothing at all. Not
    // a fault while the first one works -- but it is a jail somebody believes
    // in, and it counts for nothing.
    const idle = all.slice(1).filter((j) => /Journal matches:/i.test(fail2banStatus(j)));
    if (idle.length && !usesJournal) {
      warn('fail2ban', `the ${idle.join(', ')} jail is also on, and reads the systemd journal, where Asterisk writes nothing -- ` +
        `it matches nothing and bans nobody. ${name} is the one doing the work`,
        `Turn it off so it is not mistaken for protection: printf '[${idle[0]}]\\nenabled = false\\n' | ` +
          `sudo tee /etc/fail2ban/jail.d/zz-${idle[0]}-off.conf && sudo systemctl restart fail2ban`);
    }
    const logHasEvents = (() => {
      for (const f of ['/var/log/asterisk/security', '/var/log/asterisk/messages']) {
        const read = readConf(f);
        if (read.text && /SecurityEvent="/.test(read.text)) return true;
      }
      return false;
    })();

    if (usesJournal && logHasEvents) {
      bad('fail2ban', `the ${name} jail is reading the systemd journal, not the log files -- ` +
        'Asterisk writes security events to a file, so the jail matches nothing and bans nobody',
        'Add "backend = auto" under [' + name + '] in /etc/fail2ban/jail.d/, then: ' +
          'sudo systemctl restart fail2ban');
    } else if (failed === 0 && logHasEvents) {
      bad('fail2ban', `the ${name} jail has matched nothing, but the log has security events`,
        `Test the filter against the real log: sudo fail2ban-regex /var/log/asterisk/security ` +
          `/etc/fail2ban/filter.d/${name}.conf`);
    } else if (failed > 0) {
      ok('fail2ban', `${name} has matched ${failed} attempt(s)`);
    } else {
      ok('fail2ban', 'an Asterisk jail is active');
    }
  }
}

// The file that has fail2ban's jails leave our own phones out (below).
const F2B_EXEMPTIONS = path.join(process.env.FAIL2BAN_ETC || '/etc/fail2ban', 'jail.d', 'phonesystem-exemptions.local');

/**
 * Where our own phones have been seen.
 *
 * `known` is the list the SIP jail is told to leave alone (knownAddresses(),
 * lib/known-addresses.js): addresses a phone registered from or the app used
 * in the last day, or a handset was provisioned from in the last week, each
 * with why. `devices(ip)` is every switched-on device seen at an address, in
 * any of those ways and however long ago (devicesByAddress()), so an office
 * can still be named after its phones have gone quiet -- which is what a ban
 * does to them. Switched-on only: an address where nothing but a switched-off
 * device was seen is one whose ban is the jail doing what it should, and
 * calling it ours had the doctor print the command that lifts it.
 *
 * Empty on a database from before those columns rather than a crash: the
 * schema check says what is missing.
 */
const ourAddresses = (() => {
  const known = new Map();
  let byIp = new Map();
  try {
    for (const { ip, reasons } of knownAddresses()) known.set(ip, reasons);
    byIp = devicesByAddress();
  } catch {
    // See above.
  }
  const name = (d) => `${d.sip_username} (${d.label ? `${d.label}, ` : ''}${d.tenant})`;
  return {
    known,
    devices: (ip) => (byIp.get(ip) ?? []).map((d) => ({ sip_username: d.sip_username, name: name(d) })),
  };
})();

// Whether our own phones are left out of the SIP jail's count.
//
// deploy/fail2ban/jail.d/phonesystem-exemptions.local has both jails ask a
// root helper before they count anything: the SIP jail whether the address is
// in the list the portal writes every minute, the repeat jail whether a ban
// was logged before the date it was installed. Each piece missing undoes it
// quietly -- no list, and nobody is exempt; no date, and the repeat jail counts
// four weeks of bans from before it existed -- and the helper missing behind
// the .local is worse than none, an error in fail2ban's log for every
// failure, each counted anyway. update.sh puts every piece in place; this says
// which one a server is missing, on one where this repository's SIP jail is.
{
  const F2B_ETC = process.env.FAIL2BAN_ETC || '/etc/fail2ban';
  if (fs.existsSync(path.join(F2B_ETC, 'jail.d', 'phonesystem-asterisk.conf'))) {
    const stat = (file) => {
      try {
        return fs.statSync(file);
      } catch {
        return null;
      }
    };
    const helperPath = '/usr/local/sbin/phonesystem-f2b-ignore';
    const helper = stat(helperPath);
    const list = stat(KNOWN_ADDRESSES_FILE());
    const sincePath = '/var/lib/phonesystem/repeat-jail-since';
    const repeatConfigured = fs.existsSync(path.join(F2B_ETC, 'jail.d', 'phonesystem-repeat.conf'));
    const problems = exemptionProblems({
      helper: { path: helperPath, exists: !!helper, executable: !!helper && (helper.mode & 0o111) !== 0 },
      local: { path: F2B_EXEMPTIONS, exists: fs.existsSync(F2B_EXEMPTIONS) },
      list: { path: KNOWN_ADDRESSES_FILE(), exists: !!list, ageMs: list ? Date.now() - list.mtimeMs : 0 },
      since: { path: sincePath, exists: fs.existsSync(sincePath) },
      repeatConfigured,
      repo: path.join(import.meta.dirname, '..'),
    });
    for (const p of problems) (p.level === 'bad' ? bad : warn)('Our phones exempt', p.what, p.fix);
    if (!problems.length) {
      ok('Our phones exempt', `the SIP jail leaves out the ${ourAddresses.known.size} address(es) the portal ` +
        `lists${repeatConfigured ? ', and the repeat jail does not count bans from before it was installed' : ''}`);
    }
  }
}

// Who is currently banned, and whether any of them should not be.
//
// "Is it catching attackers" and "is it catching anybody else" are separate
// questions, and the second one is the expensive one. A banned carrier address
// stops every inbound call to the platform; a banned office address locks a
// customer out of their own handsets. Both look like an outage with no cause,
// because nothing in Asterisk logs a packet that a firewall dropped before it
// arrived -- the switch simply goes quiet.
//
// Checked against what the portal already knows: the hosts its trunks point
// at, and every address its phones have been seen on (above) -- registered
// from, used by the app, or provisioned from. It used to be the last of those
// only, which a desk phone does once at boot and an app never does, so an
// office banned for an app it had never provisioned a handset from was
// reported as ordinary bans.
{
  const jailList = (() => {
    try {
      return execFileSync('fail2ban-client', ['status'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return '';
    }
  })();
  // The SIP jails, and the one that makes a third ban permanent: an address
  // that should not be banned matters most in the jail that never lets go.
  const repeat = repeatJail(jailList);
  const banJails = [...asteriskJails(jailList), ...(repeat ? [repeat] : [])];
  const jailName = asteriskJails(jailList)[0] ?? '';

  // Whether a third ban is permanent. Without it the SIP jail's bans top out
  // at a week, and a scanner that waits each one out is answered again
  // every eighth day for as long as it likes.
  if (jailName && repeat) {
    const held = currentlyBanned(fail2banStatus(repeat));
    ok('Repeat offenders', held === null
      ? `${repeat} is running: a third ban in four weeks is permanent`
      : `${repeat} is running: a third ban in four weeks is permanent, and ${held} address(es) are banned for good`);
  } else if (jailName) {
    warn('Repeat offenders', 'nothing makes a repeat offender\'s ban permanent: the longest ban is a week, and a scanner that waits it out starts again',
      `sudo ${path.join(import.meta.dirname, 'update.sh')} installs the phonesystem-repeat jail (three bans in four weeks is for good)`);
  }

  // Everybody any of them has banned: a carrier's address is as banned in
  // one jail as in another. Kept per jail as well, because lifting a ban is
  // per jail, and one left in the repeat jail is for good.
  const bannedByJail = new Map(banJails.map((jail) => {
    const line = (fail2banStatus(jail).match(/Banned IP list:\s*(.*)/) || [])[1] ?? '';
    return [jail, line.trim().split(/\s+/).filter(Boolean)];
  }));
  const banned = [...new Set([...bannedByJail.values()].flat())];

  if (!jailName) {
    // The check above already said the jail is missing.
  } else if (!banned.length) {
    ok('fail2ban bans', 'nobody is banned right now');
  } else {
    // What the carrier's signalling arrives from. Resolved rather than
    // assumed: the trunk row holds a hostname, and the ban list holds
    // addresses.
    const hosts = db
      .prepare("SELECT DISTINCT host FROM trunks WHERE host != '' AND status != 'disabled'")
      .all()
      .map((t) => t.host);

    const carrierIps = new Map();
    for (const host of hosts) {
      try {
        const addrs = await dns.lookup(host, { all: true });
        for (const a of addrs) carrierIps.set(a.address, host);
      } catch {
        // Unresolvable now says nothing about whether it is banned, and a
        // doctor that fails on a DNS hiccup is worse than one that reports
        // what it could see.
      }
    }

    // Ours: listed for the SIP jail now, or seen with a switched-on phone on
    // it before.
    const ours = new Map();
    for (const ip of banned) {
      const reasons = ourAddresses.known.get(ip) ?? [];
      const devices = ourAddresses.devices(ip);
      if (!reasons.length && !devices.length) continue;
      ours.set(ip, { reasons: reasons.length ? reasons : ['seen before'], devices: devices.map((d) => d.name) });
    }

    const carrierBanned = banned.filter((ip) => carrierIps.has(ip));
    const officeBanned = ourBannedAddresses(bannedByJail, ours);

    if (carrierBanned.length) {
      bad('fail2ban bans',
        `the carrier is banned: ${carrierBanned.map((ip) => `${ip} (${carrierIps.get(ip)})`).join(', ')} -- ` +
          'every inbound call is being dropped before it reaches the switch',
        `sudo fail2ban-client unban ${carrierBanned.join(' ')} && ` +
          `add them to ignoreip in /etc/fail2ban/jail.d/${jailName}.conf` +
          `${repeat ? ` and ${repeat}.conf` : ''} so it cannot happen again`);
    }
    if (officeBanned.length) {
      const exempt = fs.existsSync(F2B_EXEMPTIONS);
      bad('fail2ban bans',
        `${officeBanned.length} address(es) our own phones are on are banned: ` +
          officeBanned.slice(0, 5).map((e) =>
            `${e.ip} (${e.reasons.join(', ')}` +
              `${e.devices.length ? `: ${e.devices.slice(0, 3).join(', ')}${e.devices.length > 3 ? ', …' : ''}` : ''}` +
              `) in ${e.jails.join(' and ')}`).join('; ') +
          `${officeBanned.length > 5 ? `; and ${officeBanned.length - 5} more` : ''} -- every phone there is cut off from the switch`,
        `${unbanCommands(officeBanned)}. ` +
          (exempt
            ? 'The SIP jail leaves an address alone while the portal lists it, so this is a ban from before that, ' +
              'or one where no phone has been seen for a day; "Our own phones refused", when it is there, says which.'
            : `Then stop it happening again: sudo ${path.join(import.meta.dirname, 'update.sh')} has the SIP jail ` +
              'leave out every address the portal has seen its phones on.') +
          (officeBanned.some((e) => e.jails.includes(REPEAT_JAIL)) ? ` A ban in ${REPEAT_JAIL} lasts until it is lifted.` : ''));
    }
    if (!carrierBanned.length && !officeBanned.length) {
      ok('fail2ban bans',
        `${banned.length} banned, none of them a carrier address or an address our phones are on`);
    }
  }
}

// Whether a ban reaches the firewall, which nothing above can tell.
//
// fail2ban counts a ban when it decides on one. Carrying it out is a command
// to the firewall, and when the firewall refuses that command the count goes
// up all the same: the jail reports thousands of bans, the list is full of
// addresses, and every one of them is still being answered. The jail this
// repo shipped did exactly that -- it asked for two protocols in one rule --
// and the only place it showed was fail2ban's own log.
//
// So: read that log for refusals since fail2ban last started, read the
// jail's settings for the combination that is always refused, and where
// there is a ban list and an nftables ruleset, look for a banned address in
// it.
{
  const F2B_LOG = process.env.FAIL2BAN_LOG || '/var/log/fail2ban.log';
  const F2B_ETC = process.env.FAIL2BAN_ETC || '/etc/fail2ban';
  const tail = (file, bytes) => {
    try {
      const { size } = fs.statSync(file);
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(Math.min(size, bytes));
      fs.readSync(fd, buf, 0, buf.length, size - buf.length);
      fs.closeSync(fd);
      return buf.toString('utf8');
    } catch {
      return '';
    }
  };
  const jails = (() => {
    try {
      const out = execFileSync('fail2ban-client', ['status'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      return asteriskJails(out);
    } catch {
      return [];
    }
  })();

  if (jails.length) {
    const fixIt =
      `printf '[%s]\\nbanaction = nftables-allports\\n' ${jails[0]} | sudo tee ${F2B_ETC}/jail.d/zz-${jails[0]}-banaction.conf ` +
      '&& sudo systemctl restart fail2ban';
    const refused = failedBansSinceStart(tail(F2B_LOG, 4 * 1024 * 1024)).filter((f) => /asterisk/i.test(f.jail));

    // The settings, for a server where nobody has been banned since the
    // restart and the log is therefore silent. Every file that can set them,
    // in the order fail2ban reads them.
    const settings = (jail) => {
      const files = ['jail.conf', 'jail.local'].map((f) => path.join(F2B_ETC, f));
      try {
        files.splice(1, 0, ...fs.readdirSync(path.join(F2B_ETC, 'jail.d')).sort().map((f) => path.join(F2B_ETC, 'jail.d', f)));
      } catch {}
      let found = '';
      for (const file of files) {
        let text = '';
        try {
          text = fs.readFileSync(file, 'utf8');
        } catch {
          continue;
        }
        for (const section of ['DEFAULT', jail]) {
          const at = text.search(new RegExp(`^\\[${section.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]\\s*$`, 'm'));
          if (at === -1) continue;
          const body = text.slice(at).split('\n').slice(1);
          const end = body.findIndex((l) => /^\[/.test(l));
          found += `${(end === -1 ? body : body.slice(0, end)).join('\n')}\n`;
        }
      }
      return found;
    };
    const unbannable = jails.map((jail) => ({ jail, ...unbannableSettings(settings(jail)) })).filter((j) => j.protocol);

    // And the thing itself: is somebody fail2ban says is banned in the
    // firewall's rules? Only answerable where the rules can be listed.
    const absent = (() => {
      const detail = fail2banStatus(jails[0]);
      const banned = ((detail.match(/Banned IP list:\s*(.*)/) || [])[1] ?? '').trim().split(/\s+/).filter(Boolean);
      if (!banned.length) return null;
      let rules = '';
      try {
        rules = execFileSync('nft', ['list', 'ruleset'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
      } catch {
        return null;
      }
      if (!rules.trim()) return null;
      const sample = banned.slice(0, 5);
      const missing = sample.filter((ip) => !rules.includes(ip));
      return { banned: banned.length, sample: sample.length, missing };
    })();

    if (refused.length) {
      const worst = refused.sort((a, b) => b.count - a.count)[0];
      bad('fail2ban enforcement',
        `the firewall has refused ${worst.count} ban(s) from the ${worst.jail} jail since fail2ban started` +
          `${worst.reason ? ` ("${worst.reason}")` : ''} -- the jail counts them as banned and every one is still being answered`,
        /INVALID_PROTOCOL|multiport|protocol/i.test(worst.reason) || unbannable.length
          ? fixIt
          : `sudo grep " ERROR " ${F2B_LOG} | tail -5 -- the line above each failure is the firewall's reason`);
    } else if (absent && absent.missing.length === absent.sample) {
      bad('fail2ban enforcement',
        `${absent.banned} address(es) are listed as banned and none of the ${absent.sample} looked for is in the firewall's rules ` +
          `(${absent.missing.slice(0, 3).join(', ')}) -- they are still being answered`,
        unbannable.length ? fixIt : `sudo grep " ERROR " ${F2B_LOG} | tail -5 -- then: sudo systemctl restart fail2ban`);
    } else if (unbannable.length) {
      bad('fail2ban enforcement',
        `the ${unbannable[0].jail} jail asks for protocol "${unbannable[0].protocol}" in one rule` +
          `${unbannable[0].banaction ? ` with ${unbannable[0].banaction}` : ''}, which the firewall refuses -- ` +
          'its next ban will be counted and not made',
        fixIt);
    } else if (absent) {
      ok('fail2ban enforcement', `${absent.banned} banned, and the firewall's rules hold the ones looked for`);
    } else {
      ok('fail2ban enforcement', 'no ban has been refused by the firewall since fail2ban started');
    }
  }
}

// Whether the switch's logs can fill the disk.
//
// They did: 48 GB, on a server whose only symptoms were that nobody could
// sign in and no phone was registered. The security log was already checked
// for what its size does to fail2ban; this is every file in the directory,
// for what their size does to everything, and whether anything is trimming
// them.
{
  const files = (() => {
    try {
      return fs
        .readdirSync(LOG_DIR)
        .map((name) => {
          try {
            const st = fs.statSync(path.join(LOG_DIR, name));
            return st.isFile() ? { name, size: st.size } : null;
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  })();
  if (files.length) {
    const total = files.reduce((n, f) => n + f.size, 0);
    const rotate = (() => {
      try {
        return fs.readdirSync('/etc/logrotate.d').map((f) => {
          try {
            return fs.readFileSync(path.join('/etc/logrotate.d', f), 'utf8');
          } catch {
            return '';
          }
        });
      } catch {
        return null;
      }
    })();
    // The ones Asterisk is writing to now: not what a rotation left behind.
    const live = files.filter((f) => !/\.(\d+|gz|bz2|xz|zst)$/.test(f.name) && !/-\d{8}$/.test(f.name) && f.size > 0);
    const untrimmed = rotate ? live.filter((f) => !rotationCovers(rotate, LOG_DIR, f.name)).sort((a, b) => b.size - a.size) : [];
    const install =
      `sudo cp ${path.join(import.meta.dirname, '..', 'deploy', 'logrotate.d', 'phonesystem-asterisk')} /etc/logrotate.d/ ` +
      `-- see the note about "su" at the top of that file (scripts/update.sh does both)`;
    const free = (() => {
      try {
        const st = fs.statfsSync(LOG_DIR);
        return { free: st.bavail * st.bsize, total: st.blocks * st.bsize };
      } catch {
        return null;
      }
    })();
    const GB = 1024 ** 3;

    if (free && free.free < Math.max(GB, free.total * 0.05)) {
      bad('Disk space',
        `${sizeOf(free.free)} is left on the disk ${LOG_DIR} is on (${sizeOf(total)} of it is Asterisk's logs) -- ` +
          'when it is full the portal cannot write a sign-in and Asterisk cannot save a registration',
        `sudo ls -lhS ${LOG_DIR} | head -5 -- and empty the largest with truncate, not rm: ` +
          `sudo truncate -s 0 ${path.join(LOG_DIR, (files.sort((a, b) => b.size - a.size)[0]).name)}`);
    }
    if (untrimmed.length && total > 2 * GB) {
      bad('Log rotation',
        `${LOG_DIR} holds ${sizeOf(total)} and nothing rotates ${untrimmed.slice(0, 3).map((f) => `${f.name} (${sizeOf(f.size)})`).join(', ')} ` +
          '-- they grow until the disk is full',
        install);
    } else if (untrimmed.length) {
      warn('Log rotation',
        `nothing rotates ${untrimmed.slice(0, 4).map((f) => f.name).join(', ')} in ${LOG_DIR} (${sizeOf(total)} so far) -- ` +
          'on a public address they grow without limit',
        install);
    } else if (rotate) {
      ok('Log rotation', `${LOG_DIR} holds ${sizeOf(total)} and every log in it is rotated`);
    }
  }
}

{
  // Whether the portal can lift a ban, which is a different question from
  // whether fail2ban is banning.
  //
  // It has three ways to reach fail2ban-client and needs exactly one of them.
  // The trap is the middle one: the shipped sudoers grant is correct and
  // installs cleanly, and then does nothing at all, because the portal's unit
  // sets NoNewPrivileges=true and sudo is setuid. That failure is invisible
  // from both ends -- visudo is happy, the grant is right, and the button
  // returns an error about a flag nobody set deliberately.
  const helper = '/usr/local/sbin/phonesystem-unban';
  const deployDir = path.join(import.meta.dirname, '..', 'deploy');
  const pathUnit = hasSystemctl() ? systemctl('is-active', 'phonesystem-unban.path') : '';
  const nnp = hasSystemctl() ? systemctl('show', 'phonesystem', '-p', 'NoNewPrivileges') : '';
  const blocked = /=yes/i.test(nnp);
  const runtimeDir = hasSystemctl() ? systemctl('show', 'phonesystem', '-p', 'RuntimeDirectory') : '';

  const INSTALL_HELPER =
    `sudo install -m 0755 -o root -g root ${path.join(deployDir, 'bin', 'phonesystem-unban')} ${helper} && ` +
    `sudo cp ${path.join(deployDir, 'systemd')}/phonesystem-unban.{path,service} /etc/systemd/system/ && ` +
    'sudo systemctl daemon-reload && sudo systemctl enable --now phonesystem-unban.path';

  if (pathUnit === 'active') {
    if (!fs.existsSync(helper)) {
      bad('Unbanning', `phonesystem-unban.path is running but ${helper} is not installed, so every ` +
        'unban will time out',
        `sudo install -m 0755 -o root -g root ${path.join(deployDir, 'bin', 'phonesystem-unban')} ${helper}`);
    } else if (runtimeDir && !/=.*phonesystem/.test(runtimeDir)) {
      // ProtectSystem=strict makes /run read-only along with everything else,
      // so without RuntimeDirectory the portal cannot write the request and
      // the helper never hears about it.
      bad('Unbanning', 'the helper is installed, but the portal has no writable spool directory ' +
        '(ProtectSystem=strict leaves /run read-only)',
        'Add RuntimeDirectory=phonesystem to /etc/systemd/system/phonesystem.service, then: ' +
          'sudo systemctl daemon-reload && sudo systemctl restart phonesystem');
    } else {
      ok('Unbanning', 'the root helper is installed and watching for requests');
    }
  } else if (blocked) {
    bad('Unbanning', 'the portal cannot lift a ban: its unit sets NoNewPrivileges=true, which makes ' +
      'sudo impossible regardless of the sudoers grant, and the unban helper is not installed',
      INSTALL_HELPER);
  } else {
    // No helper, but sudo is at least possible here. Whether the grant is
    // present is not something this can see without being the portal user,
    // so this says what to install rather than claiming it is broken.
    warn('Unbanning', 'no unban helper installed -- the Security page can only lift a ban if the ' +
      'sudoers grant is in place',
      `${INSTALL_HELPER}   # or: sudo install -m 0440 -o root -g root ` +
        `${path.join(deployDir, 'sudoers.d', 'phonesystem-fail2ban')} /etc/sudoers.d/phonesystem-fail2ban`);
  }
}

{
  // Security events are their own log level and Asterisk routes none of
  // them anywhere unless logger.conf says to. A stock logger.conf does not,
  // and the effect is quiet in both directions: nothing explains a refused
  // handset, and the fail2ban jail this repo ships reads the same lines --
  // so it runs, reports zero bans, and looks exactly like a quiet night on
  // a switch that is being hammered.
  const logger = readConf(path.join(ETC, 'logger.conf'));
  if (logger.text && !/^\s*[\w/.]+\s*=>[^\n]*\bsecurity\b/m.test(logger.text)) {
    bad('Security logging', 'logger.conf routes no security events, so refused registrations are ' +
      'recorded nowhere and the fail2ban jail has nothing to match',
      'Add "security => security" under [logfiles] in logger.conf, then: ' +
        'sudo asterisk -rx "logger reload"');
  } else if (logger.text) {
    // Where they land, and whether the jail is reading that. A jail pointed at
    // a file Asterisk never creates logs "Have not found any log file" and,
    // depending on the version, does not start at all -- which shows up as no
    // jail rather than as a jail with a bad path, and sends somebody
    // reinstalling fail2ban.
    const routed = [...logger.text.matchAll(/^\s*([\w./-]+)\s*=>[^\n]*\bsecurity\b/gm)].map((m) => m[1]);
    const files = routed.map((name) =>
      name.startsWith('/') ? name : path.join(LOG_DIR, name),
    );
    const present = files.filter((f) => fs.existsSync(f));

    if (!present.length) {
      bad('Security logging',
        `logger.conf routes security events to ${files.join(', ')} and none of those files exist yet`,
        'sudo asterisk -rx "logger reload" -- and if it stays missing, check the [logfiles] name is ' +
          'a filename rather than a level.');
    } else if (routed.length > 1) {
      // Harmless on its own, and a trap the moment the jail lists both: every
      // attempt is then read once per file, so maxretry is silently halved.
      warn('Security logging',
        `security events go to ${routed.length} files (${routed.join(', ')}) -- make sure the ` +
          'fail2ban jail lists only one of them',
        `grep logpath /etc/fail2ban/jail.d/*asterisk*.conf -- listing both counts every attempt twice`);
    } else {
      ok('Security logging', `security events are being written to ${present[0]}`);
    }

    // How big those files have got.
    //
    // fail2ban reads a log from a stored position, and from the beginning when
    // it has no position for it -- a fresh install, a lost database, a jail
    // renamed. "From the beginning" of a file measured in gigabytes means
    // running the failregex over every line of months of history before it
    // reaches anything happening now. It is not hung, and it is also not
    // banning anybody, and there is nothing in `fail2ban-client status` that
    // distinguishes the two.
    //
    // The underlying fault is that nothing is rotating the file. Asterisk
    // holds the descriptor, so this is `logger rotate` rather than anything
    // logrotate does on its own.
    const MB = 1024 * 1024;
    const huge = present
      .map((f) => ({ file: f, size: (() => { try { return fs.statSync(f).size; } catch { return 0; } })() }))
      .filter((f) => f.size > 100 * MB)
      .sort((a, b) => b.size - a.size);

    if (huge.length) {
      const say = (n) => `${(n / 1024 / MB).toFixed(2)} GB`;
      const worst = huge[0];
      const rotate = 'sudo asterisk -rx "logger rotate" && sudo systemctl restart fail2ban';
      if (worst.size > 500 * MB) {
        bad('Security log size',
          `${worst.file} is ${say(worst.size)} and nothing is rotating it -- fail2ban re-reads from ` +
            'the start whenever it has no stored position, so it spends its time on months of ' +
            'history instead of the attack happening now',
          `${rotate} -- then add a rotatestrategy to logger.conf so it does not come back.`);
      } else {
        warn('Security log size',
          `${worst.file} is ${say(worst.size)} -- large enough that fail2ban is slow to start and ` +
            'fail2ban-regex looks like it has hung',
          rotate);
      }
    }

    /*
     * Who is being asked for, and whether they exist here.
     *
     * The checks above establish that failures are being recorded and that
     * something is banning them. They never say *which account* was asked
     * for, and that single field separates three situations with nothing else
     * in common:
     *
     *   a name that is not ours          ordinary scanning. Someone is walking
     *                                    100, 331, 1001, 5677 hoping one
     *                                    exists. fail2ban's job, nothing else
     *                                    to do.
     *
     *   ours, refused as unknown         the portal has this device and the
     *                                    switch does not. That is not an
     *                                    attack at all -- it is our own
     *                                    handset being turned away because
     *                                    pjsip.conf is behind the database,
     *                                    and it looks identical to scanning in
     *                                    every log line and every ban count.
     *
     *   ours, wrong password             either a real password attempt
     *                                    against a name they have learned, or
     *                                    a handset left on a stale credential
     *                                    after a provisioning change. Both
     *                                    need somebody to look.
     *
     * And the name is not always there to go by. With identify_by=username,
     * auth_username a phone whose endpoint is missing is refused as
     * ChallengeResponseFailed with AccountID="<unknown>" -- InvalidAccountID
     * only after five unidentified requests in five seconds -- which is
     * exactly what a scanner's guess looks like. So where it came from
     * decides first: a refusal from an address the portal has seen one of
     * its phones on (lib/known-addresses.js, the list the SIP jail leaves
     * alone) is our own phone being turned away, whatever it asked for.
     *
     * Only the tail is read. These files reach gigabytes -- the check above
     * exists because of it -- and the answer from the last few megabytes is
     * the same answer.
     */
    const SAMPLE = 2 * MB;
    let sample = '';
    try {
      const fd = fs.openSync(present[0], 'r');
      const { size } = fs.fstatSync(fd);
      const take = Math.min(size, SAMPLE);
      const buf = Buffer.alloc(take);
      fs.readSync(fd, buf, 0, take, size - take);
      fs.closeSync(fd);
      // The first line is half a line whenever the file was longer than the
      // sample; a partial event parses into a wrong account name, not a
      // missing one, so it is dropped rather than trusted.
      sample = buf.toString('utf8');
      if (size > take) sample = sample.slice(sample.indexOf('\n') + 1);
    } catch (err) {
      sample = '';
      // Almost always the service account not being able to read a root-owned
      // log rather than anything wrong with the log. Said, because a silent
      // empty sample would report "nothing failed" on a switch being hammered.
      warn('SIP attempts', `could not read ${present[0]}: ${err.message}`,
        'Run this as root, or give the portal read access to the security log.');
    }

    const attempts = [
      ...sample.matchAll(
        /SecurityEvent="([^"]+)"[^\n]*?AccountID="([^"]*)"[^\n]*?RemoteAddress="[^"\/]*\/[^"\/]*\/([^"\/]+)\//g,
      ),
    ]
      // Spelled as the portal's list spells addresses, so the two compare.
      .map((m) => ({ event: m[1], account: m[2], ip: addressLiteral(m[3]) || m[3] }));

    const FAILURES = new Set([
      'InvalidAccountID', 'ChallengeResponseFailed', 'InvalidPassword',
      'FailedACL', 'UnexpectedAddress', 'AuthMethodNotAllowed', 'RequestBadFormat',
    ]);
    const failed = attempts.filter((a) => FAILURES.has(a.event));

    if (!failed.length) {
      ok('SIP attempts', `nothing failed in the last ${(Math.min(SAMPLE, 1e12) / MB).toFixed(0)}MB of ${present[0]}`);
    } else {
      const addresses = new Set(failed.map((a) => a.ip));

      // Ours, by the name the switch was asked for. Devices are endpoints
      // named by sip_username; a trunk is trunk-<id>.
      const ours = new Set(
        db.prepare("SELECT sip_username AS n FROM devices WHERE sip_username != ''").all().map((r) => r.n),
      );
      const { fromOurAddresses, unknownMine, badPwMine, names, scanning } =
        classifyRefusals(failed, { ourAccounts: ours, known: ourAddresses.known });

      // Who, so a ban has an address and a persistent offender is visible.
      const per = new Map();
      for (const a of failed) per.set(a.ip, (per.get(a.ip) ?? 0) + 1);
      const worst = [...per.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([ip, n]) => `${ip} (${n})`);

      ok('SIP attempts',
        `${failed.length} refused from ${addresses.size} address(es) against ${names.length} name(s); `
          + `busiest: ${worst.join(', ')}`);

      // The ones that are not scanning. First by where they came from.
      if (fromOurAddresses.length) {
        const said = fromOurAddresses.slice(0, 3).map((e) => {
          const devices = ourAddresses.devices(e.ip).map((d) => d.name);
          // What Asterisk logs for an endpoint it does not have.
          const asked = e.accounts.map((a) => (a === '<unknown>' ? '"<unknown>", an endpoint the switch does not have' : a));
          return `${e.count} from ${e.ip} (${e.reasons.join(', ')}` +
            `${devices.length ? `: ${devices.slice(0, 3).join(', ')}${devices.length > 3 ? ', …' : ''}` : ''}), ` +
            `asking for ${asked.slice(0, 3).join(', ')}${asked.length > 3 ? ', …' : ''}`;
        });
        const named = [...new Set(fromOurAddresses.flatMap((e) => ourAddresses.devices(e.ip).map((d) => d.sip_username)))];
        bad('Our own phones refused',
          `${said.join('; ')}${fromOurAddresses.length > 3 ? `; and ${fromOurAddresses.length - 3} more address(es)` : ''} -- `
            + 'addresses our own phones are on, so this is one of them being turned away, not scanning',
          `Check the phones there: one whose endpoint is missing from the switch (sudo asterisk -rx "pjsip show endpoint `
            + `${named[0] ?? '<name>'}" says Unable to find; then sudo systemctl start phonesystem-sync), one whose `
            + 'secret was rotated under it (re-provision the handset, or sign the app out and in again), or an old '
            + 'app build still trying stale credentials (update it). '
            + (fs.existsSync(F2B_EXEMPTIONS)
              ? 'The SIP jail leaves these addresses alone while the portal lists them.'
              : 'Until the SIP jail is told to leave our addresses alone (see "Our phones exempt"), eight of these '
                + 'in an hour ban the address, and every phone on it, for a day.'));
      }
      if (unknownMine.length) {
        const who = [...new Set(unknownMine.map((a) => a.account))];
        bad('Our own phones refused',
          `${who.join(', ')} ${who.length === 1 ? 'is a device on this platform' : 'are devices on this platform'} `
            + `and the switch answered "no matching endpoint" ${unknownMine.length} time(s) -- so pjsip.conf `
            + 'is behind the database and these handsets cannot register at all',
          'sudo systemctl start phonesystem-sync, then: sudo asterisk -rx "module reload res_pjsip.so"');
      }
      if (badPwMine.length) {
        const who = [...new Set(badPwMine.map((a) => a.account))];
        warn('Password refused for a real account',
          `${who.join(', ')} exists here and the password was wrong ${badPwMine.length} time(s) -- either a `
            + 'handset left on a credential from before a provisioning change, or somebody who has '
            + 'learned a valid username and is working on the password',
          'Check whether that phone is registered. If it is, this is somebody else and the address '
            + 'below belongs in a ban; if it is not, re-provision it.');
      }
      if (scanning) {
        // Worth stating rather than leaving as the absence of a warning: it is
        // the difference between "you are being scanned, which every public
        // switch is" and "something of yours is failing".
        ok('SIP attempts',
          `none of the names asked for exist here (${names.slice(0, 6).join(', ')}`
            + `${names.length > 6 ? ', …' : ''}) and none came from an address our phones are on -- `
            + 'ordinary scanning, and the jail above is the answer');
      }
    }
  }

}

/**
 * Whether the address the portal tells phones to register at exists.
 *
 * Each account gets `<slug>.<SIP_ROOT_DOMAIN>` and the portal prints it on the
 * device credentials as the server to type into the handset. Nothing creates
 * DNS for it. Unless the operator has a wildcard record, that name resolves
 * nowhere and every phone provisioned from those instructions fails to
 * register -- with the credentials perfectly correct, which is what makes it
 * so hard to see from either end. The switch never hears the attempt, so
 * there is nothing in its log to find, and the portal is confident because it
 * generated the name itself.
 *
 * A name that resolves is not proof it reaches this switch, but a name that
 * does not resolve is proof it reaches nothing.
 */
/**
 * Every address this switch is known to answer on.
 *
 * Two sources, because neither is enough alone. The interfaces are what the
 * machine has, which misses the public address when it is behind NAT -- and
 * a switch behind NAT is the ordinary case. Asterisk's own security log fills
 * that in: every event carries the address the packet arrived on, as
 * LocalAddress="IPV4/UDP/203.0.113.10/5060", so a switch that has been
 * reachable for five minutes has told us its public address itself.
 */
const switchAddresses = (() => {
  const found = new Set();
  for (const list of Object.values(os.networkInterfaces())) {
    for (const nic of list ?? []) if (!nic.internal) found.add(nic.address);
  }
  for (const file of ['/var/log/asterisk/security', '/var/log/asterisk/messages']) {
    const read = readConf(file);
    if (!read.text) continue;
    for (const m of read.text.matchAll(/LocalAddress="IPV[46]\/\w+\/([^/"]+)\//g)) found.add(m[1]);
  }
  return found;
})();

/**
 * Whether an address belongs to a web CDN, which is the specific trap here.
 *
 * A hostname pointed at Cloudflare with the proxy on resolves perfectly and
 * carries HTTP only -- SIP on 5060 goes into a hole with no error anywhere.
 * The check above does not depend on this list; it only turns "not this
 * switch" into an answer somebody can act on without a packet capture.
 * Cloudflare's main proxy ranges, which is what people actually hit.
 */
function isKnownWebProxy(address) {
  const RANGES = [
    /^104\.(1[6-9]|2[0-9]|3[01])\./,  // 104.16.0.0/12
    /^172\.6[4-9]\./, /^172\.7[01]\./, // 172.64.0.0/13
    /^162\.15[89]\./,                  // 162.158.0.0/15
    /^173\.245\.4[89]\./, /^173\.245\.5[0-9]\./,
    /^198\.41\.(1[2-9][0-9]|2[0-5][0-9])\./,
    /^103\.2[12]\.24[4-7]\./,
  ];
  return RANGES.some((r) => r.test(address));
}

{
  const hosts = [...new Set(tenants.map((t) => t.sip_domain).filter(Boolean))];
  const broken = [];
  for (const host of hosts) {
    try {
      await dns.lookup(host);
    } catch {
      broken.push(host);
    }
  }
  if (!hosts.length) {
    // Nothing to check.
  } else if (broken.length === hosts.length) {
    // Only fatal when there is no registrar host to fall back on. With
    // SIP_REGISTRAR_HOST set and resolving, the portal prints that as the
    // server and the per-account name is just the SIP domain -- worth
    // tidying, not worth a red line beside the one that actually matters.
    // Two failures for one problem makes the real one harder to find.
    const haveRegistrar = !!process.env.SIP_REGISTRAR_HOST;
    (haveRegistrar ? warn : bad)('SIP domain resolves',
      haveRegistrar
        ? `no account SIP domain resolves -- harmless while SIP_REGISTRAR_HOST is what phones are told to use`
        : `none of the ${hosts.length} account SIP domain(s) resolve, so any handset given ` +
      'these instructions cannot reach the switch whatever its credentials',
      'Either add DNS for them (a wildcard *.' + (process.env.SIP_ROOT_DOMAIN || 'sip.example.com') +
        ' A record pointing here), or set SIP_REGISTRAR_HOST in server/.env to a hostname that ' +
        'does resolve -- the portal will then print that as the server for phones.');
    for (const h of broken.slice(0, 10)) console.log(`           does not resolve: ${h}`);
  } else if (broken.length) {
    bad('SIP domain resolves', `${broken.length} of ${hosts.length} account SIP domain(s) do not resolve`,
      'Add DNS for them, or set SIP_REGISTRAR_HOST in server/.env.');
    for (const h of broken.slice(0, 10)) console.log(`           does not resolve: ${h}`);
  } else {
    ok('SIP domain resolves', `all ${hosts.length} account SIP domain(s) resolve`);
  }

  if (process.env.SIP_REGISTRAR_HOST) {
    // Shape before DNS. A value like "sip:pbx.example.com:5060" does not
    // resolve either, and reporting that as a DNS problem sends somebody to
    // edit a zone file over a string a handset was never going to parse --
    // it fails with "Unable to create proxy address", which names neither.
    const { host, problem } = parseRegistrarHost(process.env.SIP_REGISTRAR_HOST);
    if (!host) {
      bad('Registrar host', `SIP_REGISTRAR_HOST is "${process.env.SIP_REGISTRAR_HOST}", which is not a ` +
        'hostname or IP address, so no handset can build a SIP URI from it',
        'Set it to a bare hostname -- no scheme, no port, no path.');
    } else {
      if (problem) {
        warn('Registrar host', problem,
          'Set SIP_REGISTRAR_HOST to a bare hostname so the portal and the phone agree on it.');
      }
      let addresses = [];
      try {
        addresses = (await dns.lookup(host, { all: true })).map((a) => a.address);
      } catch {
        addresses = [];
      }

      if (!addresses.length) {
        bad('Registrar host', `SIP_REGISTRAR_HOST resolves to nothing ("${host}"), ` +
          'so it is worse than leaving it unset',
          'Set it to a hostname that resolves to this machine, or remove it.');
      } else if (addresses.some((a) => switchAddresses.has(a))) {
        ok('Registrar host', `phones are told to use ${host} (${addresses[0]})`);
      } else {
        // Resolving is not the same as resolving *here*, and the difference
        // is invisible from both ends: DNS answers, the phone sends its
        // REGISTER somewhere else entirely, and the switch's log stays empty
        // because nothing ever arrived. It looks exactly like a name that
        // does not resolve, which is why the old check -- "does dns.lookup
        // succeed" -- passed on a host no handset could ever reach.
        const proxied = addresses.find(isKnownWebProxy);
        bad('Registrar host',
          `${host} resolves to ${addresses.join(', ')}, which is not an address this switch answers on` +
            (proxied
              ? ` -- ${proxied} is a web CDN/proxy, which carries HTTP and does not pass SIP on 5060 or 5061`
              : ''),
          proxied
            ? `Make the DNS record for ${host} DNS-only rather than proxied (in Cloudflare, the grey ` +
              `cloud), pointing at ${[...switchAddresses][0] ?? 'this machine'} -- or set ` +
              'SIP_REGISTRAR_HOST to a name that is not behind the proxy.'
            : `Point ${host} at ${[...switchAddresses][0] ?? 'this machine'}, or set ` +
              'SIP_REGISTRAR_HOST to a name that already does.');
      }
    }
  }
}

// Whether Asterisk's HTTP server has room for every app.
//
// Each connected app's WebSocket is one HTTP session for as long as it is
// connected, and Asterisk holds sessionlimit of them in all -- not per
// address, which is what the shipped http.conf said of its 100. The app that
// finds the server full is closed straight after the TLS handshake and cannot
// register, with nothing in the pjsip log. So the limit against what is in use
// now (connections on the HTTP ports, from /proc/net/tcp, and WebSocket
// contacts), against the apps switched on, and against what Asterisk's log
// says it already turned away; and Asterisk's open-files limit against it,
// since each session is a descriptor and a thread. Before the certificate
// check below, whose own connection to 8089 would otherwise be counted.
{
  const file = path.join(ETC, 'http.conf');
  const read = readConf(file);
  if (read.text) {
    const http = httpSettings(read.text);
    const limit = sessionLimit(http);
    const procTcp = ['/proc/net/tcp', '/proc/net/tcp6'].map((f) => readConf(f).text).filter((t) => t !== undefined);
    const connections = procTcp.length ? establishedOn(procTcp, [tlsEndpoint(http).port, plainPort(http)]) : null;
    // The app endpoints by name, because the CLI cuts a long contact URI
    // short and its transport parameter goes with it.
    const wsAors = new Set(
      db.prepare("SELECT sip_username AS n FROM devices WHERE transport = 'transport-wss' AND sip_username != ''")
        .all().map((r) => r.n),
    );
    const listed = asteriskCli('pjsip show contacts');
    const contacts = listed && !/No such command|Unable to connect/i.test(listed) ? websocketContacts(listed, wsAors) : null;
    const apps = db.prepare("SELECT count(*) AS n FROM devices WHERE status = 'active' AND transport = 'transport-wss'").get().n;
    // The running process's limit is the one that applies, whatever a unit
    // file now says.
    const pid = (() => {
      for (const f of ['/run/asterisk/asterisk.pid', '/var/run/asterisk/asterisk.pid']) {
        const n = (readConf(f).text ?? '').trim();
        if (/^[1-9]\d*$/.test(n)) return n;
      }
      const n = hasSystemctl() ? systemctl('show', 'asterisk', '-p', 'MainPID', '--value') : '';
      return /^[1-9]\d*$/.test(n) ? n : null;
    })();
    const nofile = pid ? openFileLimit(readConf(`/proc/${pid}/limits`).text) : null;
    const logTail = (() => {
      try {
        const name = path.join(LOG_DIR, 'messages');
        const { size } = fs.statSync(name);
        const fd = fs.openSync(name, 'r');
        const buf = Buffer.alloc(Math.min(size, 4 * 1024 * 1024));
        fs.readSync(fd, buf, 0, buf.length, size - buf.length);
        fs.closeSync(fd);
        return buf.toString('utf8');
      } catch {
        return '';
      }
    })();
    const say = { ok, warn, bad };
    for (const r of sessionChecks({
      limit, configured: 'sessionlimit' in http, file, connections, contacts, apps, nofile,
      turnedAway: sessionsTurnedAway(logTail),
    })) {
      say[r.level](r.name, r.detail, r.fix);
    }
  }
}

// Whether the certificate Asterisk hands out is one a phone will accept.
//
// The app's WebSocket on 8089 and desk phones on TLS (5061) are served from a
// copy of the Let's Encrypt certificate that a certbot deploy hook refreshes.
// On the live switch the hook copied nothing, ever: the copy ran out with its
// renewal sitting in /etc/letsencrypt, the socket went on answering, and every
// app sat on "Registering..." with nothing in Asterisk's log to say why. So
// the copy's dates, certbot's own newer certificate, the hook that should
// have copied it, and the certificate Asterisk actually hands out, which stays
// the old one until it re-reads the file. And whether certbot can renew each
// certificate on the host at all, from its renewal configuration: the switch's
// had been issued by hand with --manual, and every renewal failed on it until
// it ran out. See scripts/lib/certificates.mjs.
{
  const http = httpSettings(readConf(path.join(ETC, 'http.conf')).text);
  const file = http.tlscertfile || path.join(ETC, 'keys', 'fullchain.pem');
  const copyRead = readConf(file);
  // Nothing to say on a switch with no TLS at all.
  if (isTrue(http.tlsenable) || !copyRead.missing) {
    const copy = copyRead.text ? parseCertificate(copyRead.text) : null;
    const copyState = copyRead.missing ? 'missing' : copyRead.denied ? 'denied' : copy ? 'ok' : 'invalid';
    const registrar = parseRegistrarHost(process.env.SIP_REGISTRAR_HOST || '').host;
    const hosts = certificateHosts({ registrarHost: registrar, copy });

    const LE = process.env.LETSENCRYPT_DIR || '/etc/letsencrypt';
    // Where certbot keeps how it renews each lineage: renewal/<name>.conf for
    // live/<name>. Overridable on its own, like the hook's LETSENCRYPT_LIVE.
    const RENEWAL = process.env.LETSENCRYPT_RENEWAL || path.join(LE, 'renewal');
    const letsencrypt = {
      present: fs.existsSync(LE), readable: true, live: path.join(LE, 'live'), lineage: null, lineages: [],
    };
    if (letsencrypt.present) {
      try {
        for (const entry of fs.readdirSync(letsencrypt.live, { withFileTypes: true })) {
          if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
          const dir = path.join(letsencrypt.live, entry.name);
          const read = readConf(path.join(dir, 'fullchain.pem'));
          if (read.denied) letsencrypt.readable = false;
          if (!read.text) continue;
          const conf = path.join(RENEWAL, `${entry.name}.conf`);
          letsencrypt.lineages.push({
            dir,
            cert: parseCertificate(read.text),
            renewal: renewalConfig({ file: conf, ...readConf(conf) }),
          });
        }
      } catch (err) {
        // No live/ at all is nothing renewed yet, not something hidden.
        if (err.code !== 'ENOENT') letsencrypt.readable = false;
      }
      letsencrypt.lineage = findLineage(letsencrypt.lineages, hosts);
    }

    // The name the doctor's fixes and update.sh install it under.
    const hookPath = path.join(LE, 'renewal-hooks', 'deploy', 'asterisk-keys.sh');
    const hook = letsencrypt.present
      ? (() => {
          let st = null;
          try {
            st = fs.statSync(hookPath);
          } catch {}
          return {
            path: hookPath,
            present: !!st,
            executable: !!st && (st.mode & 0o111) !== 0,
            // The one that looked for sip.example.com and so never copied.
            old: !!st && /SIP_HOST:-sip\.example\.com/.test(readConf(hookPath).text ?? ''),
          };
        })()
      : null;

    // What Asterisk hands out, asked only while it is running: a stopped
    // switch has been reported already, and every check after it follows.
    const running = !hasSystemctl() || systemctl('is-active', 'asterisk') === 'active';
    const at = tlsEndpoint(http);
    const servername = hosts.find((h) => !h.startsWith('*.')) ?? '';
    const served = isTrue(http.tlsenable) && running
      ? {
          endpoint: `${at.host.includes(':') ? `[${at.host}]` : at.host}:${at.port}`,
          servername,
          ...(await servedCertificate({ host: at.host, port: at.port, servername })),
        }
      : null;

    const repoHook = path.join(import.meta.dirname, '..', 'deploy', 'asterisk', 'certbot-deploy-hook.sh');
    const fixes = {
      copyNow: copyNowCommand(hook, { envFile: ENV_FILE, repoHook }),
      update: `sudo ${path.join(import.meta.dirname, 'update.sh')} installs the hook, with this checkout's ` +
        'server/.env written in, and copies the certificate now if Asterisk\'s is behind',
      doctor: `sudo node ${path.join(import.meta.dirname, 'asterisk-doctor.mjs')}`,
    };
    const say = { ok, warn, bad };
    for (const r of certificateChecks({ now: new Date(), file, copy, copyState, hosts, letsencrypt, hook, served, fixes })) {
      say[r.level](r.name, r.detail, r.fix);
    }
  }
}

{
  // Whether this database has had this version's migrations run, and where
  // the encryption key is. Neither is answerable from the portal, and both
  // have bitten this deployment: a pull that never landed, and a key
  // generated somewhere other than where somebody looked.
  const hasCol = (t, c) => {
    try {
      db.prepare(`SELECT ${c} FROM ${t} LIMIT 1`).get();
      return true;
    } catch {
      return false;
    }
  };
  const table = (t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
  const view = (v) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='view' AND name=?").get(v);

  // One marker per recent migration, so a stale database says which change it
  // is missing rather than just "old".
  const marks = [
    ['staff table', table('staff')],
    ['extensions.ring_timeout', hasCol('extensions', 'ring_timeout')],
    ['voicemail_boxes.retention_days', hasCol('voicemail_boxes', 'retention_days')],
    ['tenants.voicemail_retention_days', hasCol('tenants', 'voicemail_retention_days')],
    ['realtime credential views removed', !view('ps_auths') && !view('voicemail')],
  ];
  const missing = marks.filter(([, good]) => !good);
  if (missing.length) {
    bad('Database schema', `${missing.length} migration(s) have not run on this database`,
      'Migrations run at start: sudo systemctl restart phonesystem');
    for (const [name] of missing) console.log(`           missing: ${name}`);
  } else {
    ok('Database schema', 'every migration through this version has run');
  }

  const encrypted = table('devices')
    ? db.prepare("SELECT count(*) AS n FROM devices WHERE sip_password LIKE 'enc:v1:%'").get().n
    : 0;
  const plain = table('devices')
    ? db.prepare("SELECT count(*) AS n FROM devices WHERE sip_password != '' AND sip_password NOT LIKE 'enc:v1:%'").get().n
    : 0;
  const dbFile = process.env.DB_PATH
    ? path.resolve(path.join(import.meta.dirname, '..', 'server'), process.env.DB_PATH)
    : path.join(import.meta.dirname, '..', 'server', 'data', 'phonesystem.db');
  const keyFile = path.join(path.dirname(dbFile), 'secret.key');
  const haveFile = fs.existsSync(keyFile);

  if (process.env.SECRET_KEY) {
    ok('Encryption key', 'SECRET_KEY is set' + (haveFile ? ` (${keyFile} exists and is ignored)` : ''));
  } else if (haveFile) {
    warn('Encryption key',
      `generated at ${keyFile}, beside the database -- every stored SIP password and voicemail PIN ` +
        'is encrypted with it, so a backup of the .db file alone restores to credentials nobody can ' +
        'read back',
      'Back it up, then put its contents in SECRET_KEY in server/.env so it is not in the same place as your backups.');
  } else if (encrypted) {
    bad('Encryption key', 'credentials are encrypted but no key was found -- they cannot be read back',
      'Restore secret.key beside the database, or set SECRET_KEY to the value that encrypted them.');
  } else {
    warn('Encryption key', 'none yet -- nothing has been encrypted',
      `It is written the first time a credential is stored. Expected at ${keyFile}.`);
  }
  if (plain) {
    warn('Credentials at rest', `${plain} SIP password(s) still in clear`,
      'Restart the portal -- the migration encrypts them at start.');
  } else if (encrypted) {
    ok('Credentials at rest', `${encrypted} credential(s) encrypted`);
  }
}

// Backups: whether there is a copy of any of this anywhere, and whether it
// could be restored.
//
// There was none. Nothing took a copy of the database, so losing this one
// server lost every customer's configuration, voicemail and billing history,
// and nothing said so. scripts/backup.mjs takes one each night and writes
// down what it did; this reads that, because the bundles themselves are
// root's and the doctor is often run as the service account. What is said
// for each state is decided in scripts/lib/backup.mjs, where it is tested.
{
  const settings = backupSettings({ env: process.env, serverDir: path.join(import.meta.dirname, '..', 'server') });
  const read = readStatus(settings.statusFile);
  const timer = {};
  if (hasSystemctl()) {
    const enabled = systemctl('is-enabled', 'phonesystem-backup.timer');
    const active = systemctl('is-active', 'phonesystem-backup.timer');
    timer.installed = !!enabled && !/not-found|No such file/i.test(enabled);
    timer.active = active === 'active';
    timer.state = enabled === 'disabled' ? 'switched off' : active;
    // When it was installed: no backup yet is a fault two days after that,
    // and only something to know the afternoon of the update that brought it.
    try {
      timer.since = fs.statSync('/etc/systemd/system/phonesystem-backup.timer').mtime;
    } catch {}
  }
  // Whether the file the status names is still there. A directory this user
  // may not look in is "cannot tell", not "gone".
  let present = null;
  if (read.status?.lastGood?.file) {
    try {
      fs.statSync(read.status.lastGood.file);
      present = true;
    } catch (err) {
      present = err.code === 'ENOENT' ? false : null;
    }
  }
  const say = { ok, warn, bad };
  for (const r of backupChecks({
    now: new Date(),
    systemd: hasSystemctl(),
    timer,
    read,
    present,
    settings,
    say: {
      backup: path.join(import.meta.dirname, 'backup.mjs'),
      update: `sudo ${path.join(import.meta.dirname, 'update.sh')}`,
      doc: path.join(import.meta.dirname, '..', 'docs', 'backup-restore.md'),
      doctor: `sudo node ${path.join(import.meta.dirname, 'asterisk-doctor.mjs')}`,
    },
  })) {
    say[r.level](r.name, r.detail, r.fix);
  }
}

// The watchdog: whether anything is watching, and whether anybody would be
// told.
//
// Everything above is found by running this, and this is run by somebody who
// already suspects something. scripts/watchdog.mjs is what runs every five
// minutes and emails a person, so the questions here are about it: is its
// timer running, did it run lately, and is there anywhere for an alert to
// go. The last matters most. A watchdog with no address set sees the outage
// and tells nobody, and nothing about that looks wrong until the day it
// matters. What is said for each state is decided in scripts/lib/watchdog.mjs,
// where it is tested.
{
  const serverDir = path.join(import.meta.dirname, '..', 'server');
  const settings = watchdogSettings({ env: process.env, serverDir });
  const timer = {};
  if (hasSystemctl()) {
    const enabled = systemctl('is-enabled', 'phonesystem-watchdog.timer');
    const active = systemctl('is-active', 'phonesystem-watchdog.timer');
    timer.installed = !!enabled && !/not-found|No such file/i.test(enabled);
    timer.active = active === 'active';
    timer.state = enabled === 'disabled' ? 'switched off' : active;
    // When it was installed: no run yet is a fault a quarter of an hour
    // after that, and only something to know in the minutes before.
    try {
      timer.since = fs.statSync(settings.paths.timerFile).mtime;
    } catch {}
  }
  // The portal's own answer to "can mail be sent", from the portal's own
  // module, so this and the watchdog cannot disagree about it.
  let mail = {};
  try {
    const { mailer } = await import('../server/src/services/mailer.js');
    const driver = mailer();
    mail = { configured: driver.configured, name: driver.name, describe: driver.describe };
  } catch {}
  const say = { ok, warn, bad };
  for (const r of watchdogChecks({
    now: new Date(),
    systemd: hasSystemctl(),
    timer,
    view: watchdogView({ env: process.env, serverDir }),
    settings,
    mail,
    cmd: {
      watchdog: path.join(import.meta.dirname, 'watchdog.mjs'),
      update: `sudo ${path.join(import.meta.dirname, 'update.sh')}`,
      doc: `${path.join(import.meta.dirname, '..', 'docs', 'deploy-centos10.md')} ("Being told when it breaks")`,
    },
  })) {
    say[r.level](r.name, r.detail, r.fix);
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
    if (switchHasTls() === true) ok('Handset transport', 'no devices issued yet, and the switch has an encrypted line to give them');
    else {
      warn('Handset transport', 'no devices issued yet, and the switch has no encrypted (TLS) transport -- set one up ' +
        'before the first phone and every phone is issued on it by itself',
        'See §7.9 of docs/deploy-centos10.md');
    }
  } else if (plainCount) {
    warn('Handset transport', `${plainCount} of ${total} device(s) are on an unencrypted transport, ` +
      'so 5060 has to stay open to the internet',
      'Move handsets to transport-tls, then firewall 5060 to the carrier only.');
  } else {
    // Named rather than summarised as "TLS". The breakdown is already in
    // hand, and a softphone estate is entirely transport-wss -- reporting that
    // as TLS invites somebody to go looking for a misconfigured
    // MOBILE_TRANSPORT that is doing exactly what it should.
    const named = byTransport
      .map((r) => `${r.n} on ${(r.transport || '').replace('transport-', '') || 'unset'}`)
      .join(', ');
    ok('Handset transport', `all ${total} device(s) encrypted (${named})`);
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

// Customers whose everyday calls the international and premium switches stop,
// now that those switches do something: see services/newly-refused.js.
{
  const refused = sayRefused(newlyRefused());
  if (refused.length) {
    warn('Calls now refused',
      `these accounts have been ringing places their settings do not allow, or send callers there, and those calls no longer go through: ${refused.slice(0, 10).join('; ')}` +
        (refused.length > 10 ? `; and ${refused.length - 10} more (scripts/newly-refused.mjs lists them all)` : ''),
      REFUSED_ADVICE);
  }
}

// Bills that charged receptionist minutes from the record of the whole call,
// before December 2026. They were too high and are left as they were sent, so
// somebody has to decide about them. Said for a year, and then it is history.
{
  const { billedFromRecords } = await import('../server/src/services/ai-usage.js');
  const aYearAgo = new Date(Date.now() - 365 * 86_400_000).toISOString().slice(0, 10);
  const billed = db.prepare("SELECT count(*) AS n FROM pragma_table_info('usage_events') WHERE name = 'call_id'").get().n
    ? billedFromRecords().filter((b) => b.last >= aYearAgo)
    : [];
  if (billed.length) {
    const usd = (cents) => `$${(cents / 100).toFixed(2)}`;
    warn('Receptionist minutes',
      `these accounts were billed for AI receptionist minutes that counted the menu or queue before the conversation as well: ${billed.slice(0, 10)
        .map((b) => `${b.name} (account ${b.id}): ${usd(b.cents)} on ${b.invoices} invoice(s)${b.never_answered > 0 ? `, ${usd(b.never_answered)} of it for calls the receptionist never answered` : ''}`).join('; ')}` +
        (billed.length > 10 ? `; and ${billed.length - 10} more` : ''),
      'Only the conversation is charged now. The bills already sent were not changed; give an account credit (Invoices, under Charges, credit and calling) if you want to put one right.');
  }
}

// Accounts whose spam filter was on before the switch could read the carrier's
// caller verification. Nobody of theirs is refused by it; their phones do now
// show a label on some calls that had none, which is what they will ask about.
{
  const labelling = db.prepare('SELECT s.*, t.name FROM spam_settings s JOIN tenants t ON t.id = s.tenant_id WHERE s.enabled = 1 ORDER BY t.id').all()
    .filter((s) => !s.verification_acts);
  if (labelling.length) {
    ok('Spam filter', `caller verification only labels calls, and refuses none, until these accounts save their spam settings again (Call blocking): ${labelling.slice(0, 10).map((s) => s.name).join(', ')}` +
      (labelling.length > 10 ? ` and ${labelling.length - 10} more` : ''));
  }
}

// The other direction, and the one that fails per account rather than
// platform-wide: outbound leaves by the account's own trunk, so an account
// without one has working phones, working internal calls, working inbound --
// and every outside call refused. Nothing else on this report would say so.
{
  const withoutTrunk = tenants.filter((t) => !outboundTrunkFor(t.id));
  if (!tenants.length) {
    // Nothing to say; the account checks above have covered it.
  } else if (withoutTrunk.length === tenants.length) {
    bad('Outbound trunks', `none of the ${tenants.length} account(s) has a carrier trunk, so no outbound ` +
      'call can be placed by anybody',
      'Create the customer\'s trunk from Customers -> the account -> Provision, or add one under SIP trunks.');
  } else if (withoutTrunk.length) {
    warn('Outbound trunks', `${withoutTrunk.length} of ${tenants.length} account(s) have no carrier trunk ` +
      `and cannot call out: ${withoutTrunk.map((t) => t.name).join(', ')}`,
      'Customers -> the account -> Provision creates one.');
  } else {
    ok('Outbound trunks', `all ${tenants.length} account(s) have a trunk to call out on`);
  }

  // A trunk that exists is not a trunk that can authenticate.
  //
  // When the portal finds a connection at the carrier already named after the
  // account it adopts it rather than making a second one -- and a carrier
  // never returns the password of an existing connection, so the trunk row
  // gets the username and an empty password. The account is created, the
  // screens look complete, and every outbound INVITE is answered 403 because
  // it was never authenticated. Inbound is unaffected, which is what makes
  // this so confusing to look at: calls arrive perfectly and none leave.
  const unusable = db
    .prepare(
      `SELECT t.id, t.name, t.provider_state, t.username, t.password,
              CASE t.owner_type WHEN 'tenant'
                   THEN (SELECT name FROM tenants WHERE id = t.owner_id) ELSE t.owner_type END AS owner
         FROM trunks t
        WHERE t.status != 'disabled' AND t.registration = 1
          AND (t.password = '' OR t.username = '')`,
    )
    .all();

  if (unusable.length) {
    const adopted = unusable.filter((t) => t.provider_state === 'adopted');
    bad('Trunk credentials',
      `${unusable.length} trunk(s) register but have no ${unusable[0].password === '' ? 'password' : 'username'}: ` +
        unusable.slice(0, 5).map((t) => `${t.name} (${t.owner})`).join(', ') +
        (unusable.length > 5 ? `, and ${unusable.length - 5} more` : '') +
        ' -- outbound calls cannot be authenticated and the carrier answers 403',
      adopted.length
        ? 'These connections already existed at the carrier and were adopted, so the password could ' +
          'not be read back. Copy it from the carrier console onto the trunk under SIP trunks, then: ' +
          'sudo systemctl start phonesystem-sync'
        : 'Set the credential on the trunk under SIP trunks, then: sudo systemctl start phonesystem-sync');
  }

  // Whether the audio is encrypted, or only the signalling.
  //
  // TLS on 5061 protects the credential and the call metadata and leaves the
  // conversation itself as plain RTP beside it. That is the half people assume
  // is covered when they are told the phones use TLS, and nothing configured it
  // at all until recently -- so an estate provisioned before that is on TLS
  // with its audio in the clear until the config is regenerated.
  //
  // Three buckets, not two, and the third is the reason this was rewritten. A
  // WebSocket device is a WebRTC client: its endpoint is generated with
  // `webrtc=yes`, which means DTLS-SRTP and means it *compulsorily* -- a
  // browser or React Native stack will not place a call without it, so there
  // is no optimistic case to warn about. It is the strongest of the three.
  //
  // Bucketing on `transport LIKE '%tls%'` put it in the weakest. `transport-wss`
  // does not contain "tls", so every softphone on the platform was reported as
  // running with "both the signalling and the audio readable by anything on the
  // path" -- of a transport that encrypts both, and encrypts the media harder
  // than the TLS handsets the same line recommends moving to.
  {
    const count = (where) =>
      db.prepare(`SELECT count(*) AS n FROM devices WHERE status='active' AND ${where}`).get().n;

    const wss = count(`transport = 'transport-wss'`);
    const tls = count(`transport LIKE '%tls%'`);
    const plain = count(`transport NOT LIKE '%tls%' AND transport != 'transport-wss'`);

    // Settings in server/.env that make this worse than it would be by itself.
    for (const { detail, fix } of weakenedSettings({ hasTls: switchHasTls(), tlsPhones: tls })) {
      warn('Less private than the default', detail, fix);
    }

    // Say how many are covered rather than by which mechanism: the distinction
    // between DTLS-SRTP and SDES matters to this file and not to the reader.
    const encrypted = wss + tls;
    const how = [
      wss ? `${wss} on WebRTC (DTLS-SRTP, not optional)` : null,
      tls ? `${tls} on TLS` : null,
    ].filter(Boolean).join(', ');

    if (plain && encrypted) {
      warn('Media encryption',
        `${encrypted} device(s) carry encrypted audio (${how}); ${plain} on UDP do not`,
        'Move the rest to TLS -- see docs/deploy-centos10.md 7.9 -- or accept that their audio is ' +
          'readable by anything on the path.');
    } else if (plain) {
      warn('Media encryption',
        `all ${plain} device(s) are on an unencrypted transport, so both the signalling and the ` +
          'audio are readable by anything on the path',
        'docs/deploy-centos10.md 7.9 covers moving handsets to TLS on 5061.');
    } else if (encrypted) {
      ok('Media encryption', `all ${encrypted} device(s) on an encrypted line (${how})`);
    }
  }

  // The relay, asked the way a phone asks it. One that refuses the portal's
  // passwords is calls with no sound on some networks only; one that sends
  // anywhere is a way into the network it stands in, and looks healthy.
  const relays = turnUrls();
  if (relays.length) {
    const { username, credential } = iceServers({ who: 'check' }).find((s) => relays.includes(s.urls));
    for (const r of await checkRelays({ relays, username, credential, media: mediaAddresses() })) {
      if (r.level === 'ok') ok('Media relay', r.detail);
      else bad('Media relay', r.detail, r.fix);
    }
  }

  // The other half of every outside call, which the line above says nothing
  // about.
  //
  // "The phones are on TLS" covers the few metres between a desk and this
  // switch. The carrier leg is the rest of the distance and it is the public
  // internet, so a platform with every handset encrypted and a UDP trunk has
  // every PSTN conversation readable in transit -- while the check above
  // reports it as fully encrypted, because it only ever counted devices.
  {
    const trunks = db
      .prepare(`SELECT id, name, transport FROM trunks WHERE status != 'disabled'`)
      .all();
    const clear = trunks.filter((t) => !String(t.transport || '').includes('tls'));

    if (!trunks.length) {
      // Nothing to say. The inbound checks already cover having no trunk.
    } else if (clear.length) {
      warn('Carrier media',
        `${clear.length} of ${trunks.length} trunk(s) reach the carrier over ` +
          `${[...new Set(clear.map((t) => t.transport.replace('transport-', '')))].join(', ')}, so every call to ` +
          'and from the PSTN crosses the public internet as plain RTP -- the audio, not just the ' +
          'signalling' + (clear.length < trunks.length ? '' : '; the handset half being on TLS does not change that'),
        'Set the trunk to TLS + SRTP under Trunks, uncomment [transport-tls-carrier] in ' +
          'deploy/asterisk/pjsip-transports.conf, and enable TLS and SRTP on the carrier side ' +
          '(on Telnyx: the connection\'s Encrypted Media setting, port 5061).');
    } else {
      ok('Carrier media', `all ${trunks.length} trunk(s) on TLS with SRTP required`);
    }

    // And whether the switch is running that, rather than having it on disk.
    // The generated file is only a claim until it has been reloaded, and the
    // gap between the two is exactly where somebody reads a green line and is
    // wrong about their platform.
    const sample = trunks[0];
    const detail = sample ? asteriskCli(`pjsip show endpoint trunk-${sample.id}`) : '';
    if (detail && !/No such command|Unable to connect|Unable to find/i.test(detail)) {
      const running = /^\s*media_encryption\s*:\s*(\S+)/m.exec(detail)?.[1] ?? null;
      const wanted = String(sample.transport || '').includes('tls') ? 'sdes' : 'no';
      if (running && running !== wanted) {
        warn('Carrier media',
          `the generated configuration says media_encryption=${wanted} for ${sample.name} and the ` +
            `switch is running ${running}`,
          'sudo systemctl start phonesystem-sync, then: sudo asterisk -rx "module reload res_pjsip.so"');
      }
    }
  }

  // Whether the audio goes through the switch at all.
  //
  // PJSIP's default for direct_media is *yes*, and nothing here set it until
  // recently -- so two handsets on an account were re-INVITEd to send their
  // audio straight to each other. It was mostly invisible because
  // chan_pjsip_get_rtp_peer() returns FORBID as soon as an endpoint has
  // media_encryption set: an encrypted phone never went direct and an
  // unencrypted one always did. A switch still running config from before this
  // has the audio of its plain-UDP phones leaving the path entirely.
  {
    const sample = db
      .prepare("SELECT sip_username FROM devices WHERE status = 'active' LIMIT 1")
      .get();
    const detail = sample ? asteriskCli(`pjsip show endpoint ${sample.sip_username}`) : '';
    if (detail && !/No such command|Unable to connect|Unable to find/i.test(detail)) {
      const running = /^\s*direct_media\s*:\s*(\S+)/m.exec(detail)?.[1] ?? null;
      if (running && running !== 'false') {
        warn('Media path',
          'the switch is running direct_media=true on the handset endpoints, so the audio of an ' +
            'unencrypted internal call goes phone to phone and never reaches this switch',
          'sudo systemctl start phonesystem-sync, then: sudo asterisk -rx "module reload res_pjsip.so"');
      } else if (running) {
        ok('Media path', 'audio stays on the switch (direct_media off), whatever the transport');
      }
    }
  }

  // Accounts with no number to present.
  //
  // Not a cosmetic gap. With nothing set Asterisk sends the channel's caller
  // id -- the extension number -- as the origination number, and a carrier
  // asked to originate a call from "100" refuses it outright: Telnyx answers
  // `403 Caller Origination Number is Invalid`. The account's phones
  // register, internal calls work, inbound works, and every outside call is
  // refused with a code that names nothing anybody would search for.
  //
  // presentedBy() now falls back to a number the account holds, so this is
  // only the accounts holding none at all.
  const { presentedBy } = await import('../server/src/services/caller-id.js');
  const mute = tenants.filter((t) => {
    const row = db.prepare('SELECT * FROM tenants WHERE id = ?').get(t.id);
    return !presentedBy(null, row).e164;
  });
  if (mute.length) {
    bad('Outbound caller ID',
      `${mute.length} account(s) hold no number they can present, so the carrier refuses every ` +
        `outbound call they place: ${mute.slice(0, 5).map((t) => t.name).join(', ')}` +
        (mute.length > 5 ? `, and ${mute.length - 5} more` : ''),
      'Assign each one a number under Phone numbers, then set it as their outbound caller ID.');
  }

  // The carrier half that never got made at all.
  const failed = db
    .prepare(
      `SELECT t.name, t.provider_state,
              CASE t.owner_type WHEN 'tenant'
                   THEN (SELECT name FROM tenants WHERE id = t.owner_id) ELSE t.owner_type END AS owner
         FROM trunks t
        WHERE t.status != 'disabled' AND t.provider_state IN ('failed', 'not_attempted')`,
    )
    .all();
  if (failed.length) {
    warn('Trunk provisioning',
      `${failed.length} trunk(s) whose carrier connection was never created: ` +
        failed.slice(0, 5).map((t) => `${t.name} (${t.owner}, ${t.provider_state})`).join(', '),
      'The portal has a trunk row the carrier knows nothing about. Re-run provisioning from ' +
        'Customers -> the account -> Provision, or create the connection by hand and put its ' +
        'credentials on the trunk.');
  }
}

/**
 * Whether the portal can write into the voicemail spool, and if not, why.
 *
 * The systemd sandbox is checked first because it wins over everything else:
 * `ProtectSystem=strict` with `ReadOnlyPaths=/var/spool/asterisk` makes the
 * tree read-only for that process however the files are owned, and every
 * chmod in the world will not move it. The shipped unit had exactly that,
 * from when the portal only read this tree.
 */
function spoolWritable(root) {
  const unit = systemctl('show', 'phonesystem', '-p', 'ReadOnlyPaths', '-p', 'ReadWritePaths',
    '-p', 'ProtectSystem', '-p', 'User', '--no-pager');
  const setting = (name) => new RegExp(`${name}=(.*)`).exec(unit || '')?.[1]?.trim() ?? '';
  const readOnly = setting('ReadOnlyPaths');
  const readWrite = setting('ReadWritePaths');
  const covers = (list, dir) =>
    list.split(/\s+/).filter(Boolean).some((p) => dir === p || dir.startsWith(p.replace(/\/$/, '') + '/'));

  if (unit && covers(readOnly, root) && !covers(readWrite, root)) {
    bad('Voicemail spool writes',
      `the phonesystem unit mounts ${root} read-only, so a PIN or a greeting saved in the portal ` +
        'is saved in the database and never reaches the switch',
      'Replace ReadOnlyPaths=/var/spool/asterisk with ' +
        `ReadWritePaths=${root} in /etc/systemd/system/phonesystem.service, then ` +
        'sudo systemctl daemon-reload && sudo systemctl restart phonesystem');
    return;
  }

  // The other writer. The sync runs as root every minute and pushes every
  // PIN set in the portal into the spool, under a sandbox of its own --
  // ProtectSystem=strict, which makes everything it does not name read-only
  // for root too. A unit installed before the sync pushed PINs names
  // /etc/asterisk and the database and nothing else, so the sync completes,
  // writes the dialplan, and says every minute that the PINs are not landing.
  // The portal's unit being right does not help: the file the sync writes is
  // refused in the sync's own mount namespace.
  const sync = systemctl('show', 'phonesystem-sync', '-p', 'LoadState', '-p', 'ProtectSystem',
    '-p', 'ReadOnlyPaths', '-p', 'ReadWritePaths', '--no-pager');
  const syncSetting = (name) => new RegExp(`${name}=(.*)`).exec(sync || '')?.[1]?.trim() ?? '';
  if (syncSetting('LoadState') === 'loaded') {
    // ReadWritePaths comes back the way it was written, dash included.
    const syncWrite = syncSetting('ReadWritePaths').replace(/(^|\s)-/g, '$1');
    const strict = /^(strict|full)$/.test(syncSetting('ProtectSystem'));
    if ((strict && !covers(syncWrite, root)) || (covers(syncSetting('ReadOnlyPaths'), root) && !covers(syncWrite, root))) {
      bad('Voicemail spool writes',
        `the phonesystem-sync unit mounts ${root} read-only, so a PIN set in the portal is pushed ` +
          'nowhere: the sync reports "voicemail PINs are not reaching the switch" every minute and the ' +
          'mailbox keeps wanting the old one',
        'sudo scripts/install-sync.sh rewrites the unit with ' +
          `ReadWritePaths=-${root}; or add that line to /etc/systemd/system/phonesystem-sync.service ` +
          'and sudo systemctl daemon-reload');
      return;
    }
  }

  // Unix permissions, worked out for the portal user rather than for root.
  const who = (setting('User') || 'phonesystem').trim();
  const account = (() => {
    try {
      const line = fs.readFileSync('/etc/passwd', 'utf8').split('\n').find((l) => l.startsWith(`${who}:`));
      const [, , uid, gid] = line?.split(':') ?? [];
      return uid ? { uid: Number(uid), gid: Number(gid) } : null;
    } catch {
      return null;
    }
  })();
  if (!account) {
    warn('Voicemail spool writes', `there is no ${who} account on this host, so this cannot be checked`);
    return;
  }
  const groups = (() => {
    try {
      return execFileSync('id', ['-G', who], { encoding: 'utf8' }).trim().split(/\s+/).map(Number);
    } catch {
      return [account.gid];
    }
  })();

  let st;
  try {
    st = fs.statSync(root);
  } catch {
    warn('Voicemail spool writes', `${root} could not be inspected`);
    return;
  }
  const mode = st.mode & 0o777;
  const writable =
    st.uid === account.uid ? Boolean(mode & 0o200)
      : groups.includes(st.gid) ? Boolean(mode & 0o020)
        : Boolean(mode & 0o002);

  if (writable) {
    ok('Voicemail spool writes', `${who} can write ${root}`);
  } else {
    bad('Voicemail spool writes',
      `${who} cannot write ${root}, so a PIN or greeting saved in the portal never reaches the switch`,
      `sudo usermod -aG asterisk ${who} && sudo chmod -R g+rwX ${root} ` +
        `&& sudo chmod g+s ${root} (then restart the portal)`);
  }
}

// Ringback. Every handset dial carries Dial's `r`, so a caller whose channel
// is already answered -- by a menu, an announcement -- hears ringing while
// the phones ring. On an answered channel that ringing is a tone the switch
// generates itself, from the tone zone in indications.conf; with no zone
// loaded the core has nothing to play, plays nothing, and logs nothing about
// it, because it is deliberately quiet about a channel driver declining to
// ring an answered call. The symptom is a caller who presses 1 and hears
// silence until somebody picks up, on a dialplan that is entirely correct.
{
  const zones = asteriskCli('indication show');
  if (!zones) {
    warn('Ringback tones', 'could not ask the switch for its tone zones');
  } else if (/no such command|no indication zones/i.test(zones) || !/^\s*\w+\s+\S/m.test(zones.replace(/^.*\n=+\n/, ''))) {
    const file = fs.existsSync('/etc/asterisk/indications.conf');
    // Asterisk 21 and later read the file in the core `indications` module,
    // reloaded by name. Before that it was res_indications.so, which declined
    // to load without the file -- so on an old build the file is copied and
    // the module *loaded*; on a current one the module is there already and
    // is told to re-read. `module show like indications` names whichever
    // this switch has.
    const modern = /^indications\s/m.test(asteriskCli('module show like indications'));
    const reread = modern
      ? 'sudo asterisk -rx "module reload indications"'
      : 'sudo asterisk -rx "module load res_indications.so"';
    bad('Ringback tones',
      'the switch has no tone zones loaded, so a caller already answered by a menu hears silence ' +
        'instead of ringing while a line or ring group rings -- Dial(r) has nothing to play' +
        (!file
          ? '. /etc/asterisk/indications.conf does not exist, so the switch started with none and ' +
            'said so once, in the boot log'
          : '. The file exists but the switch has not read it, or it defines no zones'),
      !file
        ? 'the sync installs the stock file when it is missing and has the switch read it: ' +
          'sudo node scripts/sync-asterisk.mjs (it runs every minute on its own), then check ' +
          '"indication show" lists us -- or by hand: sudo cp deploy/asterisk/indications.conf ' +
          `/etc/asterisk/ && ${reread}`
        : `${reread}; if it still lists nothing, compare /etc/asterisk/indications.conf with ` +
          'deploy/asterisk/indications.conf and read /var/log/asterisk/messages (grep -i indication)');
  } else {
    const country = /^country\s*=\s*(\w+)/im.exec(fs.existsSync('/etc/asterisk/indications.conf')
      ? fs.readFileSync('/etc/asterisk/indications.conf', 'utf8') : '')?.[1];
    if (country && !new RegExp(`^${country}\\s`, 'm').test(zones)) {
      bad('Ringback tones',
        `indications.conf names country=${country} but the switch has no zone by that name, so the ` +
          'default zone is undefined and an answered caller hears silence while a line rings',
        'set [general] country= in /etc/asterisk/indications.conf to a zone listed by ' +
          '"indication show" (us on a North American switch), then sudo asterisk -rx "indication reload"');
    } else {
      ok('Ringback tones', `tone zones loaded${country ? `, default ${country}` : ''}`);
    }
  }
}

// How often a Yealink re-fetches its configuration. The template tells it to
// re-read on a timer (static.auto_provision.repeat.minutes) so a change lands
// without anybody rebooting a desk phone; a day by default. Yealink's floor
// for that timer is five minutes, and at five a fleet is fetching all day --
// and each fetch that lands a changed file is re-applied, which re-registers
// the account, which is an MWI notify from the switch, which is the "new
// voicemail" pop-up every five minutes that somebody reports as the phone
// "constantly pulling a provisioning file". PROVISIONING_REPEAT_MINUTES is
// the number, and this is the one place it is read back with its cost.
{
  const minutes = repeatMinutes();
  const set = process.env.PROVISIONING_REPEAT_MINUTES;
  if (minutes < 60) {
    warn('Provisioning repeat',
      `Yealink handsets are told to re-fetch their configuration every ${minutes} minute(s) ` +
        `(PROVISIONING_REPEAT_MINUTES=${set}). Every fetch that lands a change is re-applied and the ` +
        'account re-registers, and each re-registration is an MWI notify -- the "new voicemail" pop-up ' +
        'on a phone with a message waiting. Five is the phone\'s own floor.',
      'unset PROVISIONING_REPEAT_MINUTES in server/.env for the daily default, or set it to 60 or more; ' +
        'a change that cannot wait is sent with Re-read on the Devices page. Handsets pick the new interval ' +
        'up at their next fetch.');
  } else {
    ok('Provisioning repeat', `Yealink handsets re-fetch every ${minutes} minute(s)${set ? '' : ' (default)'}`);
  }
}

// Paging, which fails in three ways that all look like "the page group does
// not work" and are told apart only from the switch.
//
//   The number is not in the loaded dialplan. Asterisk answers the INVITE with
//   484 Address Incomplete rather than 404, because a short number is also the
//   start of a ten-digit one and the outbound pattern can still match it -- so
//   the handset says "Address Incomplete" and nobody reads that as "this
//   account's dialplan on the switch is older than the portal".
//
//   The auto-answer headers are written with SIPAddHeader, which went with
//   chan_sip in Asterisk 21. The page answers the caller and dies on the next
//   line. Only an old generated file still on the switch has this.
//
//   The pre-dial context the current file Gosubs into is missing, which fails
//   at the moment somebody presses the page key.
{
  const groups = db
    .prepare(
      `SELECT p.number, p.name, p.tenant_id, t.name AS tenant
         FROM paging_groups p JOIN tenants t ON t.id = p.tenant_id
        WHERE t.status != 'cancelled' ORDER BY p.tenant_id, p.number`,
    )
    .all();
  const horns = db
    .prepare(
      `SELECT e.number, e.tenant_id, t.name AS tenant
         FROM extensions e JOIN tenants t ON t.id = e.tenant_id
        WHERE e.kind = 'paging' AND e.status = 'active' AND t.status != 'cancelled'`,
    )
    .all();

  // Only worth asking if the switch is answering. A stopped Asterisk makes
  // every CLI call empty, and reporting that as "none of your paging numbers
  // exist" would send somebody after the wrong fault entirely.
  const answering = /^Asterisk\s/i.test(asteriskCli('core show version').trim());

  if (answering && (groups.length || horns.length)) {
    const missing = [];
    for (const g of [...groups, ...horns]) {
      const shown = asteriskCli(`dialplan show ${g.number}@tenant-${g.tenant_id}`);
      // "There is no existence of 'tenant-N' context", or the context is there
      // and the number is not. Either way nothing answers that number. Quoted
      // and literal: a pattern that happens to cover the number is not the
      // paging entry, and a call reaching it is not a page.
      const literal = String(g.number).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (!shown || !new RegExp(`'${literal}'\\s*=>`).test(shown)) {
        missing.push(`${g.tenant} ${g.number}${g.name ? ` (${g.name})` : ''}`);
      }
    }
    if (missing.length) {
      bad('Paging',
        `${missing.length} paging number(s) are not in the dialplan the switch has loaded, so dialling one ` +
          'is refused -- as 484 Address Incomplete, which a handset shows as "Address Incomplete" rather ' +
          `than "no such number": ${missing.slice(0, 5).join(', ')}`,
        'sudo node scripts/sync-asterisk.mjs --reload writes the current dialplan and reloads it; ' +
          'sudo asterisk -rx "dialplan reload" alone is enough if the file is already current');
    } else {
      ok('Paging', `${groups.length + horns.length} paging number(s), each answering on the switch`);
    }

    // The two applications a page is made of. Page() is a conference: app_page
    // looks ConfBridge up before dialling anything and returns at once without
    // it, so the page answers and hangs up in the same second -- and ConfBridge
    // is missing whenever confbridge.conf is, because app_confbridge declines
    // to load without the file. A source build without `make samples` has
    // neither the file nor, therefore, the application.
    //
    // app_page *requires* app_confbridge, so at that boot the loader refused
    // both, and what the log says on a page is "No application 'Page'" --
    // nothing about ConfBridge or the file. Both are named here, and the
    // file, because loading app_page by hand on such a switch fails on the
    // dependency and sends somebody looking for a build problem.
    // A page is now one call per phone: the pager's leg starts each phone's
    // call with Originate, and each phone listens to the pager with ChanSpy.
    // Page() and ConfBridge are no longer used for paging groups. Both apps
    // are in every standard build (app_originate, app_chanspy); a switch
    // without one answers the pager and pages nobody, and the log says
    // "No application" for the one that is missing.
    const registered = (app) => !/not registered/i.test(asteriskCli(`core show application ${app}`));
    const needed = ['Originate', 'ChanSpy'].filter((app) => !registered(app));
    if (needed.length) {
      bad('Paging',
        `the ${needed.join(' and ')} application${needed.length > 1 ? 's are' : ' is'} not on the switch, so a page ` +
          'answers the pager and reaches no phone. Each paged phone is its own call (Originate), listening to the ' +
          'pager (ChanSpy)',
        needed.map((app) => `sudo asterisk -rx "module load app_${app.toLowerCase()}.so"`).join(' and ') +
          '; if that fails the module was not built -- enable it in menuselect');
    } else {
      ok('Paging', 'Originate and ChanSpy are both on the switch: each paged phone gets its own call');
    }

    // The handsets. A page reaches a phone as an INVITE carrying two headers
    // -- "Alert-Info: Ring Answer" and "Call-Info: ...;answer-after=0" -- and
    // a phone that has not been told to obey them treats it as a call and
    // rings. That is the other usual reason paging "does not work": the
    // switch is right and the handset was never configured. The platform's
    // Yealink, Polycom and Fanvil templates carry the accept switch (the
    // Fanvil's also leaves intercom unmuted and sends keep-alives, without
    // which a Fanvil behind NAT answers a page in silence and never sees the
    // hang-up); a Grandstream has to be told on the phone; the mobile app rings, because an
    // app is not a speaker. Said per handset, with when each last fetched its
    // config, because a phone provisioned before the template gained the line
    // is a phone that has not been told either.
    const paged = new Map();
    for (const g of groups) {
      let members = [];
      try { members = JSON.parse(db.prepare('SELECT members FROM paging_groups WHERE tenant_id = ? AND number = ?').get(g.tenant_id, g.number)?.members || '[]'); } catch { members = []; }
      for (const m of members) {
        const rows = db
          .prepare(
            `SELECT d.id, d.label, d.kind, d.vendor, d.model, d.provisioned_at, d.sip_username, e.number,
                    pm.vendor AS pm_vendor, pm.model AS pm_model, pm.template
               FROM devices d
               JOIN extensions e ON e.id = d.extension_id
               LEFT JOIN phone_models pm ON pm.id = d.phone_model_id
              WHERE e.tenant_id = ? AND e.number = ? AND d.status = 'active'`,
          )
          .all(g.tenant_id, String(m));
        for (const d of rows) paged.set(d.id, { ...d, tenant: g.tenant });
      }
    }
    if (paged.size) {
      const told = [];
      const untold = [];
      for (const d of paged.values()) {
        const who = `${d.tenant} ${d.number} ${d.label || d.pm_model || d.model || d.kind}`;
        if (d.kind === 'mobile') {
          untold.push(`${who}: the mobile app -- it rings; an app does not answer a page on its own`);
        } else if (d.template && /features\.intercom\.allow\s*=\s*1|alertInfo\.\d+\.class="autoAnswer"|<Enable_?Intercom>1<\/Enable_?Intercom>/.test(d.template)) {
          told.push(`${who}: told by its ${d.pm_vendor} template, ${d.provisioned_at ? `config fetched ${d.provisioned_at}` : 'but it has NEVER fetched its config -- reboot it'}`);
        } else if (d.template) {
          const v = String(d.pm_vendor || '').toLowerCase();
          const where = v.includes('grandstream')
            ? 'Account > Call Settings > "Allow Auto Answer by Call-Info/Alert-Info"'
            : v.includes('fanvil')
              ? 'Phone Settings > Features > Intercom Settings: Enable Intercom on, Intercom Mute off -- or fetch the current template, which sets both'
              : 'its auto-answer-by-header (intercom) setting';
          untold.push(`${who}: its ${d.pm_vendor} template does not carry the accept switch -- set it on the phone: ${where}`);
        } else {
          untold.push(`${who}: not provisioned by the portal -- set auto-answer by Call-Info/Alert-Info on the phone itself`);
        }
      }
      if (untold.length) {
        warn('Paging',
          `${untold.length} of ${paged.size} paged handset(s) will ring instead of answering: ${untold.slice(0, 4).join('; ')}`,
          'the switch sends Alert-Info: Ring Answer and Call-Info: answer-after=0 on every page; each handset has to be set to obey them');
      } else {
        ok('Paging', `${paged.size} paged handset(s), each told to answer a page on its own`);
      }
      for (const t of told) if (/NEVER fetched/.test(t)) warn('Paging', t, 'reboot the phone, or Re-read it from the Devices page, so it fetches the template that tells it');

      // What the last page actually did on each handset. "Told" above is the
      // template's claim; this is what the switch measured when the paged
      // leg ended -- packets each way, and where the audio was being sent.
      // The verdict is the same one the paging group's dialog shows, so the
      // console and the portal never disagree about a phone.
      for (const d of paged.values()) {
        if (!d.sip_username) continue;
        const leg = db
          .prepare("SELECT * FROM call_quality WHERE direction = 'page' AND endpoint = ? ORDER BY id DESC LIMIT 1")
          .get(d.sip_username);
        if (!leg) continue;
        const who = `${d.tenant} ${d.number} ${d.label || d.pm_model || d.model || d.kind}`;
        const v = pageVerdict(leg);
        const when = `last page ${leg.created_at}`;
        if (v.state === 'good') {
          ok('Paging', `${who}: ${when}, ${v.summary.toLowerCase()} (${leg.tx_count} packets to the phone, ${leg.rx_count} back)`);
        } else {
          (v.state === 'critical' ? bad : warn)('Paging', `${who}: ${when}, ${v.summary.toLowerCase()}. ${v.detail}`,
            /LAN address/.test(v.summary)
              ? 'on the phone: intercom mute off and VAD off (the current Fanvil template sets both; Re-read the file from the Devices page or reboot the phone). A phone that still sends nothing needs STUN on, so its SDP carries its public address'
              : /sent no audio back/.test(v.summary)
                ? 'if the page was silent at the phone, check its speaker volume and intercom settings; a firewall between the phone and the switch dropping RTP is the other possibility'
                : 'page again with `pjsip set logger on` at the console and read the paged leg');
        }
      }
    }

    // The two faults inside the page itself, read from the switch rather than
    // from the file on disk -- what is loaded is what runs.
    const tenantIds = [...new Set([...groups, ...horns].map((g) => g.tenant_id))];
    const stale = tenantIds.filter((id) => /SIPAddHeader/.test(asteriskCli(`dialplan show tenant-${id}`)));
    if (stale.length) {
      bad('Paging',
        `${stale.length} account(s) still page with SIPAddHeader, which belongs to chan_sip and was removed ` +
          'in Asterisk 21 -- the page answers the caller and then stops on "No application \'SIPAddHeader\'", ' +
          'so no handset is ever rung',
        'sudo node scripts/sync-asterisk.mjs --reload regenerates the dialplan with PJSIP_HEADER on a ' +
          'pre-dial handler, which is what a PJSIP switch reads');
    }
    const noContext = tenantIds.filter((id) => {
      const shown = asteriskCli(`dialplan show page-headers-${id}`);
      return !shown || /no existence/i.test(shown);
    });
    if (noContext.length && !stale.length) {
      bad('Paging',
        `${noContext.length} account(s) page into a page-headers context the switch does not have, so the ` +
          'handsets ring instead of answering -- or the page fails outright',
        'sudo node scripts/sync-asterisk.mjs --reload');
    }
  }
}

// Ring group rests that outlast the call. A member is left out of a group
// while `wrapup/<t>/<num>/<member>` is in the future -- the seconds after
// their last call. Written as EPOCH + wrap-up seconds, so it is never more
// than a couple of minutes ahead. A switch that came up before NTP set the
// clock stamps one a year out, it never arrives, the member is skipped on
// every call, and the group rings nobody with nothing to say why. The
// dialplan now ignores an implausibly far rest, but a switch running an
// older file still has the entry -- so this finds it and gives the one-line
// clear. `hunt/...=out` is the deliberate sign-out, not a fault, and is left
// to the person who set it.
{
  const now = Math.floor(Date.now() / 1000);
  const dump = asteriskCli('database show wrapup');
  // Lines look like: /wrapup/4/501/1002    : 1789358626
  const stuck = [];
  for (const line of dump.split('\n')) {
    const m = /^\s*(\/wrapup\/\S+)\s*:\s*(\d{6,})\s*$/.exec(line);
    if (!m) continue;
    const at = Number(m[2]);
    // More than an hour ahead is not a wrap-up; the longest the portal allows
    // is minutes, and this only has to tell a real rest from a clock glitch.
    if (at - now > 3600) stuck.push({ key: m[1], at });
  }
  if (stuck.length) {
    bad('Ring group wrap-up',
      `${stuck.length} agent(s) are held out of their ring group by a wrap-up timestamp far in the ` +
        'future -- set while the clock was wrong, it never expires, so the group rings nobody and ' +
        `goes to its fallback: ${stuck.slice(0, 5).map((s) => s.key).join(', ')}`,
      'sudo asterisk -rx "database deltree wrapup" clears them now; a switch on the current generated ' +
        'dialplan ignores such an entry on its own. Check the clock too: timedatectl, and enable NTP.');
  } else if (dump && !/database entries|results? found|^\s*$/.test(dump)) {
    ok('Ring group wrap-up', 'no agent is stuck in wrap-up');
  }
}

// The AI receptionist on Telnyx: every receptionist has to have an address the
// switch can dial, and the endpoint it is dialled through has to exist.
if ((process.env.AI_PROVIDER || '').toLowerCase() === 'telnyx') {
  const bots = db
    .prepare(
      `SELECT r.name, r.number, r.agent_sip_uri, r.agent_sync, r.agent_sync_error, t.name AS tenant
         FROM ai_receptionists r JOIN tenants t ON t.id = r.tenant_id
        WHERE r.status = 'active' AND t.status != 'cancelled'`,
    )
    .all();
  if (bots.length) {
    const unreachable = bots.filter((b) => !b.agent_sip_uri);
    if (unreachable.length) {
      bad('AI receptionists',
        `${unreachable.length} of ${bots.length} receptionist(s) have no SIP address at Telnyx, so ` +
          'callers reach their fallback: ' +
          unreachable.slice(0, 5).map((b) => `${b.tenant} ${b.number} (${b.agent_sync || 'not pushed'}${b.agent_sync_error ? `: ${b.agent_sync_error.slice(0, 80)}` : ''})`).join('; '),
        'open each one in Call routing and press Push agent; the message on the row says what Telnyx refused');
    } else {
      ok('AI receptionists', `${bots.length} receptionist(s), each with an address at Telnyx`);
    }
    const ep = asteriskCli('pjsip show endpoint ai-agent');
    if (ep && /Unable to find|not found/i.test(ep)) {
      bad('AI receptionists', 'the ai-agent endpoint is not on the switch, so no receptionist can be dialled',
        'sudo node scripts/sync-asterisk.mjs --reload, then look for [ai-agent] in pjsip.d/trunks.conf');
    } else if (ep && /transport\s*:\s*\S*tls/i.test(ep)) {
      bad('AI receptionists', 'the ai-agent endpoint is on a TLS transport, and Telnyx does not take subdomain calls over TLS',
        'the sync picks a UDP or TCP transport for it; regenerate with sudo node scripts/sync-asterisk.mjs --reload');
    }
  }
}

// Voicemail, which fails in three separate places and looks the same from a
// handset in all of them: the mailbox does not exist on the switch, the switch
// writes messages somewhere the portal does not read, or the line has
// voicemail switched on and no mailbox row at all.
{
  const enabled = db
    .prepare(
      `SELECT count(*) AS n FROM extensions e
        JOIN tenants t ON t.id = e.tenant_id
       WHERE e.voicemail_enabled = 1 AND t.status != 'cancelled'`,
    )
    .get().n;
  const boxes = db
    .prepare(
      `SELECT count(*) AS n FROM voicemail_boxes b
        JOIN tenants t ON t.id = b.tenant_id
       WHERE b.status = 'active' AND t.status != 'cancelled'`,
    )
    .get().n;

  // A line with voicemail on and no mailbox is the failure the dialplan
  // cannot see: VoiceMail() is generated for it and there is nowhere to put
  // the message.
  const orphaned = db
    .prepare(
      `SELECT e.number, t.name FROM extensions e
         JOIN tenants t ON t.id = e.tenant_id
        WHERE e.voicemail_enabled = 1 AND t.status != 'cancelled'
          AND NOT EXISTS (SELECT 1 FROM voicemail_boxes b
                           WHERE b.extension_id = e.id AND b.status = 'active')
        ORDER BY t.name, e.number`,
    )
    .all();

  if (!enabled && !boxes) {
    ok('Voicemail', 'no line has voicemail switched on');
  } else if (orphaned.length) {
    bad('Voicemail',
      `${orphaned.length} line(s) have voicemail switched on with no mailbox, so a caller is invited to ` +
        `leave a message and the call is dropped: ${orphaned.slice(0, 5).map((o) => `${o.number} (${o.name})`).join(', ')}` +
        (orphaned.length > 5 ? `, and ${orphaned.length - 5} more` : ''),
      `node ${path.join(import.meta.dirname, '..', 'server', 'src', 'services', 'voicemail.js')} is where they ` +
        'are made -- restarting the portal runs syncBoxes() and creates them.');
  } else {
    ok('Voicemail', `${boxes} mailbox(es) across ${tenants.length} account(s)`);
  }

  // Messages left in another account's mailbox, by a fault since put right:
  // see services/misfiled-voicemail.js. Nothing is moved or deleted here.
  {
    const { wrong, unsure } = misfiledVoicemail();
    const said = (m) => `${m.file.replace(/\.txt$/, '')} (${m.account}, mailbox ${m.mailbox}, ${m.left_at || 'no date'}` +
      `${m.from_account ? `; meant for ${m.from_account}` : ''})`;
    const some = (list) => list.slice(0, 10).map(said).join('; ') + (list.length > 10 ? `; and ${list.length - 10} more` : '');
    if (wrong.length) {
      warn('Voicemail in the wrong account',
        `${wrong.length} message(s) were left in another account's mailbox, by a fault in do-not-disturb that is now fixed: ${some(wrong)}`,
        'Each is a .wav and a .txt of that name. They may have been heard, or emailed on, by the account that holds ' +
          'them. Tell the account they were meant for, give it the recording, then delete it from the mailbox it is in.');
    }
    if (unsure.length) {
      warn('Voicemail in the wrong account',
        `${unsure.length} message(s) may have come through the same fault, and whose they are cannot be told from the file: ${some(unsure)}`,
        'Compare the time of each with the call history of the accounts that have that extension number.');
    }
  }

  // The one that is invisible from every screen: Asterisk writes into
  // <astspooldir>/voicemail and the portal reads VOICEMAIL_DIR. If those are
  // not the same directory, voicemail works perfectly on the handset and the
  // portal's inbox is empty forever -- with nothing anywhere saying why.
  const portalRoot = voicemailRoot();
  const astConf = readConf(path.join(ETC, 'asterisk.conf'));
  const spool = astConf.text ? /^\s*astspooldir\s*=>?\s*(.+?)\s*$/m.exec(astConf.text)?.[1] : null;
  const astRoot = path.join(spool || '/var/spool/asterisk', 'voicemail');

  if (!boxes) {
    // Nothing to compare; the check above has already said so.
  } else if (astConf.denied) {
    warn('Voicemail spool',
      `could not read ${path.join(ETC, 'asterisk.conf')} to find the spool, so it cannot be compared with ` +
        `the portal's VOICEMAIL_DIR (${portalRoot})`,
      READ_FIX);
  } else if (path.resolve(astRoot) !== path.resolve(portalRoot)) {
    bad('Voicemail spool',
      `Asterisk writes messages to ${astRoot} and the portal reads ${portalRoot}. Voicemail will work on ` +
        'the handset and the portal inbox will stay empty forever',
      `Set VOICEMAIL_DIR=${astRoot} in ${ENV_FILE} and restart the portal.`);
  } else if (!fs.existsSync(portalRoot)) {
    // Not yet a fault: app_voicemail creates it with the first message.
    warn('Voicemail spool',
      `${portalRoot} does not exist yet -- Asterisk creates it when the first message is left`);
  } else {
    try {
      fs.readdirSync(portalRoot);
      ok('Voicemail spool', `${portalRoot}, readable by the portal`);
    } catch {
      bad('Voicemail spool',
        `${portalRoot} exists and the portal cannot read it, so no message will ever appear in the portal`,
        'sudo usermod -aG asterisk phonesystem (then restart the portal).');
    }

    // Reading is no longer enough.
    //
    // The portal writes into this tree: greetings recorded or uploaded from
    // the browser, and secret.conf, which is the file app_voicemail reads a
    // mailbox PIN from in preference to voicemail.conf. Both fail in the same
    // silent way -- the portal saves, the screen agrees, and the switch is
    // still on the old greeting or the old PIN.
    //
    // Two separate things can stop it and they are fixed in different places,
    // so they are reported apart. This check runs as root, so unix permissions
    // are worked out against the *portal's* identity rather than tested
    // directly -- root can write to anything, and a check that passes because
    // of that is worse than none.
    spoolWritable(portalRoot);
  }

  // Whether the PIN the portal shows is the PIN the phone wants.
  //
  // voicemail.conf sets passwordlocation=spooldir, so app_voicemail reads
  // secret.conf beside the mailbox and only falls back to voicemail.conf when
  // that file is absent. A mailbox where the two disagree is one where
  // somebody reads the PIN out of the portal and the phone refuses it -- which
  // looks exactly like mistyping it, and no log line anywhere says otherwise.
  {
    const { spoolPin } = await import('../server/src/services/voicemail.js');
    const { decrypt } = await import('../server/src/lib/secrets.js');
    const boxes = db.prepare("SELECT * FROM voicemail_boxes WHERE status = 'active'").all();
    const disagree = [];
    let unwritten = 0;

    for (const b of boxes) {
      const ours = String(decrypt(b.pin) ?? '').replace(/\D/g, '');
      const theirs = spoolPin(b);
      if (!theirs) {
        // Still on the voicemail.conf fallback. It works, until the first time
        // anybody changes their PIN from a handset.
        unwritten++;
        continue;
      }
      if (theirs.pin !== ours) disagree.push(`${b.mailbox} (${b.name || 'unnamed'})`);
    }

    // PINs anybody would try first.
    //
    // A mailbox answers from any phone in the world and app_voicemail has no
    // lockout -- a caller can keep trying for as long as the switch answers,
    // and nothing logs that they are. So a mailbox on 1234 is not weakly
    // protected, it is open to whoever gets round to it.
    const { weakPin } = await import('../server/src/lib/pins.js');
    const guessable = boxes.filter((b) => weakPin(decrypt(b.pin), { mailbox: b.mailbox }));
    if (guessable.length) {
      bad('Voicemail PINs',
        `${guessable.length} mailbox(es) use a PIN from the short list anybody tries first: ` +
          guessable.slice(0, 6).map((b) => b.mailbox).join(', ') +
          (guessable.length > 6 ? `, and ${guessable.length - 6} more` : ''),
        'Change them under Voicemail. New mailboxes get a six-digit PIN; these predate that or were ' +
          'set by hand.');
    }

    // The other place a PIN was kept.
    //
    // `extensions.voicemail_pin` seeds a mailbox when one is made and is read
    // by nothing afterwards -- but the profile page used to write it and read
    // the mailbox back, so a PIN set there was stored, shown as a different
    // number, and never reached the phone. Both are written together now;
    // a disagreement means something is still writing the column directly.
    const drifted = db
      .prepare(
        `SELECT e.number, t.name AS tenant FROM extensions e
           JOIN voicemail_boxes b ON b.extension_id = e.id
           JOIN tenants t ON t.id = e.tenant_id
          WHERE t.status != 'cancelled' AND e.voicemail_pin IS NOT b.pin`,
      )
      .all();
    if (drifted.length) {
      warn('Voicemail PINs',
        `${drifted.length} line(s) hold a PIN that differs from their mailbox's: ` +
          drifted.slice(0, 6).map((d) => `${d.number} (${d.tenant})`).join(', '),
        'The mailbox is the one the phone uses. Restart the portal -- migrate() copies the ' +
          'mailbox PIN onto the line so both say the same thing.');
    }

    if (!boxes.length) {
      // Covered by the mailbox check above.
    } else if (disagree.length) {
      bad('Voicemail PINs',
        `${disagree.length} mailbox(es) want a different PIN than the portal shows: ` +
          disagree.slice(0, 6).join(', ') + (disagree.length > 6 ? `, and ${disagree.length - 6} more` : ''),
        'sudo systemctl start phonesystem-sync -- it reconciles them, newest change winning.');
    } else if (unwritten) {
      ok('Voicemail PINs',
        `${boxes.length - unwritten} on the switch, ${unwritten} still on the voicemail.conf fallback`);
    } else {
      ok('Voicemail PINs', `all ${boxes.length} agree with the switch`);
    }
  }

  // A mailbox set to transcribe on a platform with no provider: the switch is
  // on, the screen says it is on, and every message comes back skipped.
  const wanting = db
    .prepare(
      `SELECT count(*) AS n FROM voicemail_boxes b
        JOIN tenants t ON t.id = b.tenant_id
       WHERE b.transcribe = 1 AND b.status = 'active' AND t.status != 'cancelled'`,
    )
    .get().n;
  if (wanting && !transcriptionAvailable()) {
    warn('Voicemail transcription',
      `${wanting} mailbox(es) are set to transcribe and no provider is configured, so every message ` +
        'comes back "not transcribed"',
      `Set TRANSCRIPTION_PROVIDER in ${ENV_FILE} (telnyx, openai, groq, or custom with ` +
        'TRANSCRIPTION_URL for something on this host), or turn the setting off.');
  } else if (wanting) {
    ok('Voicemail transcription', `${wanting} mailbox(es), via ${transcriptionProvider().name}`);
  }
  // Without its tone, somebody who pressed the pause key hears nothing at all,
  // and cannot tell a recording that is paused from one that is not.
  const silent = missingPauseSounds();
  if (silent.length) {
    warn('Recording pause key', `the switch has no recording of ${silent.join(', ')}, so a phone that presses the key hears nothing`,
      "Install Asterisk's core sounds (in the menu of make menuselect, or the asterisk-core-sounds-en package). The pausing itself works.");
  }
  const unasked = missingAskSounds();
  if (unasked.length) {
    warn('Press 1 to accept a forwarded call', `the switch has no recording of ${unasked.join(', ')}, so whoever answers is put straight through without being asked`,
      "Install Asterisk's core sounds (in the menu of make menuselect, or the asterisk-core-sounds-en package).");
  }
  // Recordings are transcribed by the same service, whether or not a mailbox is.
  const speaksOnlyEnglish = speechLanguageNote();
  const asked = db
    .prepare(
      `SELECT count(*) AS n FROM recording_settings r JOIN tenants t ON t.id = r.tenant_id
        WHERE r.transcription_allowed = 1 AND t.status != 'cancelled'`,
    )
    .get().n;
  if (speaksOnlyEnglish && (wanting || asked)) {
    warn('Transcription language', `${speaksOnlyEnglish} In use: ${transcriptionProvider().model}`,
      `If callers speak other languages, set TRANSCRIPTION_MODEL in ${ENV_FILE} to a model that understands them ` +
        '(with telnyx, openai/whisper-large-v3-turbo) and restart the portal. Otherwise there is nothing to do.');
  }
  const clear = wordsInTheClear();
  if (clear) {
    warn('Transcripts at rest', `${clear} transcript(s) from before the portal encrypted them are not encrypted yet`,
      'The portal encrypts them itself, 200 a minute, while it is running. Run this again in a few minutes.');
  } else {
    ok('Transcripts at rest', 'every stored transcript is encrypted');
  }
}

// How a keypress reaches the switch.
//
// Invisible until somebody dials a menu, and then indistinguishable from a
// broken menu: the caller presses 1, nothing happens, the IVR times out. The
// voicemail version is worse, because it has a sentence attached -- "your
// password is incorrect" for a PIN that is right.
{
  const mode = dtmfMode();

  // What the switch is actually running, when it can be asked. The generated
  // value is knowable either way, so it is reported either way -- a check that
  // says nothing at all on a host where the CLI is out of reach is a check
  // somebody assumes passed.
  const sample = db.prepare("SELECT sip_username FROM devices WHERE status = 'active' LIMIT 1").get();
  const detail = sample ? asteriskCli(`pjsip show endpoint ${sample.sip_username}`) : '';
  const running = /dtmf_mode\s*:\s*(\S+)/i.exec(detail)?.[1] ?? null;

  if (!running) {
    ok('DTMF', `${mode} in the generated configuration`);
  } else if (running === mode) {
    ok('DTMF', `${mode}, and the switch agrees`);
  } else {
    warn('DTMF',
      `the generated configuration says ${mode} and the switch is running ${running} -- a keypress ` +
        'from a handset may reach nothing, which reads as an IVR that ignores you and a voicemail ' +
        'PIN that is refused',
      'sudo systemctl start phonesystem-sync, then: sudo asterisk -rx "module reload res_pjsip.so"');
  }

  if (mode === 'inband') {
    warn('DTMF',
      'inband carries the tone in the audio itself, which any transcoding damages -- a digit is ' +
        'then heard as a different one, or not at all',
      'Leave DTMF_MODE unset unless a middlebox has forced your hand.');
  }

  /*
   * And the endpoint an *inbound* call actually arrives on, which is not one
   * of ours.
   *
   * The check above samples a handset, and a handset is the leg this platform
   * writes. A call from the PSTN into a menu never touches it: it arrives on
   * the carrier's trunk endpoint, which is hand-managed in pjsip.conf and
   * carries whatever somebody put there -- or nothing, in which case PJSIP
   * defaults to rfc4733 and a carrier sending SIP INFO is silently dropped.
   *
   * That is "the IVR does not accept DTMF" exactly: the greeting plays, the
   * caller presses 1, no digit reaches the dialplan, WaitExten times out and
   * the menu behaves as though nobody pressed anything. Nothing in the portal
   * can see it, because the portal did not write that endpoint.
   *
   * So: ask the switch about every endpoint it has, subtract the ones this
   * platform generated, and name what is left that can only take a digit one
   * way. Only the hand-managed ones, because the generated ones are covered by
   * the check above and by the test suite -- and because the remedy differs:
   * for those the answer is a sync and a reload, never an edit to a file the
   * next sync overwrites.
   */
  const listed = asteriskCli('pjsip show endpoints');
  if (listed && !/No such command|Unable to connect/i.test(listed)) {
    const ours = new Set(
      db.prepare("SELECT sip_username AS id FROM devices WHERE sip_username != ''").all()
        .map((r) => r.id)
        .concat(db.prepare('SELECT id FROM trunks').all().map((r) => `trunk-${r.id}`))
        // A trunk's 911 companion (renderTrunks) is generated from the trunk
        // and carries its DTMF mode, so it is the portal's too.
        .concat(db.prepare('SELECT id FROM trunks').all().map((r) => companionOf(`trunk-${r.id}`)))
        // Generated as well, and easy to miss because it is not in any table:
        // one endpoint for the whole platform, named in the source.
        // And the accounts of the platform's own test calls.
        .concat([AI_ENDPOINT, PROBE, REMOTE]),
    );
    // `pjsip show endpoints` prints a legend before the rule, and its first
    // line is "Endpoint:  <Endpoint/CID....>" -- which matches the same shape
    // as a row and would otherwise be counted as a hand-managed endpoint
    // called "<Endpoint". Harmless in the warning, because asking the switch
    // about it returns nothing to read a mode from, but it would turn "every
    // endpoint here is ours" into "1 hand-managed endpoint" on a switch that
    // has none, which is a check quietly answering the wrong question.
    const names = [...listed.matchAll(/^\s*Endpoint:\s+(\S+)/gm)]
      .map((m) => m[1].split('/')[0])
      .filter((n) => !n.startsWith('<'));
    const foreign = names.filter((n) => !ours.has(n));

    /*
     * Only auto and auto_info take a digit both ways.
     *
     * rfc4733 is not a passing answer here, and saying so is the whole point
     * of this check. It is what PJSIP falls back to when nobody set anything,
     * so it is the mode a hand-written trunk is overwhelmingly likely to be
     * on -- and it accepts a telephone-event and nothing else. A carrier that
     * sends SIP INFO, or one that stops negotiating telephone-event on a call
     * where the codec was renegotiated, has its digits dropped on the floor.
     *
     * info has the mirror-image fault and inband needs the tone to survive
     * transcoding, which on a G.729 leg it does not.
     */
    const ACCEPTS_BOTH = ['auto', 'auto_info'];
    const partial = [];
    for (const name of foreign.slice(0, 20)) {
      const d = asteriskCli(`pjsip show endpoint ${name}`);
      // Absent from the output means an Asterisk too old to print it; there is
      // no default to assume on that host, so it is left out rather than
      // guessed at.
      const m = /dtmf_mode\s*:\s*(\S+)/i.exec(d)?.[1];
      if (m && !ACCEPTS_BOTH.includes(m)) partial.push(`${name} (${m})`);
    }

    if (!foreign.length) {
      ok('DTMF inbound', 'every endpoint on the switch is one this platform generated');
    } else if (partial.length) {
      warn('DTMF inbound',
        `${partial.join(', ')} accepts a keypress carried one way only -- an inbound caller who `
          + 'presses 1 at a menu gets nothing through if the carrier sends it the other way, '
          + 'WaitExten times out, and the menu reads as an IVR that ignores the caller',
        'Set dtmf_mode=auto_info on that endpoint in pjsip.conf and reload res_pjsip.so. It '
          + 'takes RFC 4733 from anything that negotiated telephone-event and SIP INFO from '
          + 'anything that did not, so it accepts strictly more than any of the others and '
          + 'there is no carrier it makes worse.');
    } else {
      ok('DTMF inbound',
        `${foreign.length} hand-managed endpoint(s), all accepting a keypress carried either way`);
    }
  }
}

// Opus, which is first on the handset leg and on the carrier leg wherever the
// switch can convert it, and which a stock switch cannot.
//
// Order is the setting: PJSIP answers with the first codec both ends have. So
// with opus first on the trunk and first on the app, a call between them is
// opus from end to end -- which is the point, and which also means the switch
// is holding opus whenever it has to do anything with the audio itself: play a
// prompt, record, take a voicemail, mix a conference.
//
// The converter for that is not in the Asterisk tarball. It is an external
// module in every release to date, and nothing says so: opus is a built-in
// codec entry, so `allow=opus` is accepted without a murmur, `core show
// codecs` lists it, and the SDP offers it. Offered without the converter, a
// call to a G.711 phone or to the carrier drops as it is answered, so the sync
// asks the switch first and leaves opus out when it cannot
// (server/src/lib/switch-codecs.js). This says which of those is the case.
{
  const rows = db
    .prepare(
      `SELECT d.codecs, count(*) AS n FROM devices d
         JOIN tenants t ON t.id = d.tenant_id
        WHERE d.status = 'active' AND t.status != 'cancelled'
        GROUP BY d.codecs`,
    )
    .all();

  const wanting = rows.filter((r) => offersOpus(r.codecs));
  const endpoints = wanting.reduce((n, r) => n + r.n, 0);
  // What the next app install will be given, which is not in the table yet.
  const mobileWantsOpus = offersOpus(mobileCodecs());

  const first = (list) => codecList(list)[0];
  const trunkPrefers = first(trunkCodecs()) === 'opus';
  // What the sync was told, which is what the switch's files were written by.
  const converts = switchConverts();

  if (!endpoints && !mobileWantsOpus && !trunkPrefers) {
    // Nothing offers it. Nothing to check, and saying "opus is missing" about
    // a platform that does not use it is noise.
  } else {
    const state = opusSupport({
      modules: asteriskCli('module show like opus'),
      translation: asteriskCli('core show translation'),
    });
    const scope = [
      trunkPrefers ? 'the carrier trunk' : null,
      endpoints ? `${endpoints} endpoint(s)` : null,
      mobileWantsOpus ? 'every new app install' : null,
    ].filter(Boolean).join(', ');
    const INSTALL = `See docs/asterisk-integration.md section 4d, or: sudo node ${
      path.join(import.meta.dirname, 'opus-check.mjs')}`;

    if (!state.asked || state.transcodes === null) {
      warn('Opus', `${scope} would have opus and the switch could not be asked whether it can convert it`,
        `sudo node ${path.join(import.meta.dirname, 'asterisk-doctor.mjs')}   (the CLI needs root)`);
    } else if (state.transcodes && converts.opus === true) {
      ok('Opus', `${state.transcoder ?? 'the converter'} is loaded and the switch converts opus ` +
        `both ways, for ${scope}`);
    } else if (state.transcodes) {
      warn('Opus', `the switch converts opus, and the sync has not noticed yet, so phones and trunks are still ` +
        'given G.711 -- calls work, and opus is offered from the sync\'s next run',
        `sudo node ${path.join(import.meta.dirname, 'sync-asterisk.mjs')}`);
    } else if (converts.opus !== false) {
      // The files on disk may still offer it, from before the sync asked.
      // That is the state in which calls are lost: a phone settles on opus,
      // the far end is G.711, and the call drops as it is answered.
      bad('Opus', `the switch cannot convert opus, and ${scope} may still be offered it -- a call from one of ` +
        'them to a G.711 phone or to the carrier, 911 included, drops the moment it is answered',
        `sudo node ${path.join(import.meta.dirname, 'sync-asterisk.mjs')} takes opus off every phone and trunk. ` +
          `To have opus: ${INSTALL}`);
    } else {
      // Not offered to anybody, so nothing fails; what is lost is the sound.
      warn('Opus', (state.transcoder && !state.transcoderLoaded
        ? `${state.transcoder} is installed and is not running`
        : 'the switch has no opus converter') +
        `, so opus is offered to nobody and calls use G.722 or G.711 instead (${scope} would have it) -- calls ` +
        'work, 911 included, without the codec that copes best with a poor connection',
        state.transcoder && !state.transcoderLoaded
          ? `sudo asterisk -rx "module load ${state.transcoder}" and read the reason: ` +
            'sudo journalctl -u asterisk -n 40 --no-pager'
          : INSTALL);
    }

    // Fax, which cannot ride opus under any circumstances.
    //
    // A fax is a modem signal and opus is a speech codec: it does to fax tones
    // what it is built to do to anything that is not a voice. The way out is
    // T.38, which takes the fax out of the audio path entirely -- and Asterisk
    // rejects a T.38 re-INVITE unless the trunk endpoint says t38_udptl=yes.
    const faxLines = db
      .prepare(
        `SELECT count(*) AS n FROM fax_lines f
           JOIN tenants t ON t.id = f.tenant_id
          WHERE f.status = 'active' AND t.status != 'cancelled'`,
      )
      .get().n;
    if (faxLines && trunkPrefers && !trunkT38()) {
      bad('Fax on an opus trunk',
        `${faxLines} fax line(s), a trunk that prefers opus, and T.38 turned off -- a fax carried ` +
          'as opus audio does not arrive, and there is no setting that makes it survive',
        `Set TRUNK_T38=yes in ${ENV_FILE} and open the UDPTL range (4000-4999/udp by default), ` +
          'or set TRUNK_CODECS=ulaw,alaw to keep the trunk on G.711.');
    } else if (faxLines && trunkT38()) {
      ok('Fax on an opus trunk', `${faxLines} fax line(s); the trunk accepts T.38, so a fax leaves ` +
        'the audio path rather than riding the codec');
    }

    // Loaded almost always, since it ships in the tarball -- and it is the
    // module people find when they go looking, which is how "opus is
    // installed" gets said about a switch that cannot convert a frame of it.
    if (state.asked && state.attribute === false) {
      warn('Opus attributes', `${ATTRIBUTE_MODULE} is not loaded, so the sample rate, FEC and ` +
        'bitrate ceiling in an opus offer are neither read nor sent',
        `sudo asterisk -rx "module load ${ATTRIBUTE_MODULE}"`);
    }

    if (verbose && state.asked) {
      for (const r of rows) console.log(`       codecs: ${r.codecs} on ${r.n} endpoint(s)`);
    }
  }
}

// The keys beside a handset's screen, and whether they can show anything.
//
// A BLF key is decoration unless the switch publishes state for what it
// watches. Nothing generated here was a hint until recently, so every key on
// every phone was dark -- and a dark key looks like a phone fault, which is
// where people go looking.
{
  const keys = db
    .prepare(
      `SELECT count(*) AS n FROM phone_keys k
         JOIN devices d ON d.id = k.device_id
         JOIN tenants t ON t.id = d.tenant_id
        WHERE t.status != 'cancelled'`,
    )
    .get().n;

  // Keys pointing at a line that is gone, or one with no handset. Both
  // subscribe to nothing and sit dark, and from the desk that is
  // indistinguishable from a switch publishing nothing at all.
  const dark = db
    .prepare(
      `SELECT k.value, d.label AS device, t.name AS tenant FROM phone_keys k
         JOIN devices d ON d.id = k.device_id
         JOIN tenants t ON t.id = d.tenant_id
        WHERE k.kind = 'blf' AND t.status != 'cancelled'
          AND NOT EXISTS (
            SELECT 1 FROM extensions e
              JOIN devices h ON h.extension_id = e.id AND h.status = 'active'
             WHERE e.tenant_id = d.tenant_id AND e.number = k.value AND e.status = 'active')`,
    )
    .all();

  if (!keys) {
    // Not a fault: an account may simply not use them.
  } else if (dark.length) {
    warn('Phone keys',
      `${dark.length} of ${keys} key(s) watch a line that is gone or has no handset: ` +
        dark.slice(0, 5).map((k) => `${k.value} on ${k.device} (${k.tenant})`).join(', '),
      'Point them somewhere else under Devices > Keys. They sit dark, which reads as a broken ' +
        'phone rather than as a key pointing at nobody.');
  } else {
    ok('Phone keys', `${keys} key(s), all watching a line with a handset`);
  }

  // And whether the switch is publishing what they watch. The hints are in
  // the generated dialplan; whether the switch has loaded it is the question.
  const hints = asteriskCli('core show hints');
  if (hints && !/No such command|Unable to connect/i.test(hints)) {
    const watched = db
      .prepare(
        `SELECT count(*) AS n FROM extensions e
           JOIN tenants t ON t.id = e.tenant_id
          WHERE e.status = 'active' AND t.status != 'cancelled'
            AND EXISTS (SELECT 1 FROM devices d WHERE d.extension_id = e.id AND d.status = 'active')`,
      )
      .get().n;
    const live = (hints.match(/PJSIP\//g) || []).length;
    if (watched && !live) {
      bad('Phone key hints',
        `${watched} line(s) should be watchable and the switch publishes state for none of them, ` +
          'so every BLF key on every phone stays dark whatever the phones are provisioned with',
        'sudo systemctl start phonesystem-sync, then: sudo asterisk -rx "dialplan reload"');
    } else if (live < watched) {
      warn('Phone key hints', `${live} of ${watched} line(s) publish state`,
        'sudo systemctl start phonesystem-sync, then: sudo asterisk -rx "dialplan reload"');
    } else if (watched) {
      ok('Phone key hints', `${watched} line(s) publish state a key can watch`);
    }
  }
}

// Parking, which is two features and fails as one.
//
// Putting a call down is the half everybody tests. Seeing where it went is
// the half that makes it usable, and it is invisible when it is broken: the
// key on the desk phone stays dark, the phone reports nothing, and the switch
// logs nothing either.
{
  const lots = db
    .prepare(
      `SELECT p.*, t.name AS tenant_name FROM park_groups p
         JOIN tenants t ON t.id = p.tenant_id
        WHERE t.status != 'cancelled' ORDER BY p.tenant_id, p.id`,
    )
    .all();
  const without = db
    .prepare(
      `SELECT count(*) AS n FROM tenants t
        WHERE t.status != 'cancelled'
          AND NOT EXISTS (SELECT 1 FROM park_groups p WHERE p.tenant_id = t.id)`,
    )
    .get().n;

  if (!lots.length) {
    warn('Park orbits', 'no account on this platform has one, so there is nowhere to put a call down',
      'One is created with each account. An account that has none had its numbering range taken -- ' +
        'add one on a free range under Routing > Park groups.');
  } else {
    const slots = lots.reduce((t, l) => t + l.slots, 0);
    if (without) {
      warn('Park orbits', `${lots.length} orbit(s), ${slots} slots -- and ${without} account(s) with none`,
        'Add one under Routing > Park groups for each. They were skipped because something already ' +
          'used the numbers.');
    } else {
      ok('Park orbits', `${lots.length} orbit(s), ${slots} slots, every account covered`);
    }

    // Whether the switch is running the lots this portal knows about. A lot
    // that failed to build is not a lot that is missing one feature: res_parking
    // builds them in one pass and abandons the whole pass on the first
    // refusal, so one bad lot leaves every account on the switch unable to
    // park -- and the only trace is a line in the log at load time.
    const onSwitch = asteriskCli('parking show');
    if (!onSwitch) {
      warn('Park orbits on the switch', 'could not ask Asterisk -- run this as root to use its CLI',
        `sudo node ${path.join(import.meta.dirname, 'asterisk-doctor.mjs')}`);
    } else if (/No such command|Unable to connect/i.test(onSwitch)) {
      // `module load` answers "Unable to load module res_parking.so" and
      // nothing else -- no reason on the CLI, and nothing in journalctl
      // either, because Asterisk writes it to its own log. So name the file
      // and the line to look for, rather than a command that comes back
      // empty and leaves somebody thinking the log is broken too.
      bad('Park orbits on the switch',
        'res_parking is not loaded, so no call can be parked anywhere on this platform -- and ' +
          'a phone that transfers to the park extension drops the caller it is holding',
        'The reason is in Asterisk\'s own log, not journalctl: ' +
          'sudo grep -iE "res_parking|Could not find option" /var/log/asterisk/messages.log | tail. ' +
          'An option res_parking does not have makes it refuse the whole file: check ' +
          '/etc/asterisk/res_parking.conf against what this portal generates, then ' +
          'sudo asterisk -rx "module load res_parking.so" -- which recovers it in place, ' +
          'without restarting Asterisk');
    } else {
      const missingLots = lots.filter((l) => !onSwitch.includes(`t${l.tenant_id}-park-${l.id}`));
      if (missingLots.length === lots.length) {
        bad('Park orbits on the switch',
          'the switch has none of the orbits this portal has configured, which is what one refused ' +
            'lot does to all of them -- res_parking abandons the whole pass and removes the ones it ' +
            'had already built',
          'sudo asterisk -rx "module reload res_parking.so" then read the reason: ' +
            'sudo journalctl -u asterisk -n 40 --no-pager | grep -i park');
      } else if (missingLots.length) {
        bad('Park orbits on the switch',
          `${missingLots.length} orbit(s) are configured here and not running on the switch: ` +
            missingLots.map((l) => `${l.tenant_name} (${l.name})`).slice(0, 4).join(', '),
          'sudo systemctl start phonesystem-sync, then: ' +
            'sudo journalctl -u asterisk -n 40 --no-pager | grep -i park');
      } else {
        ok('Park orbits on the switch', `all ${lots.length} loaded`);
      }
    }

    // And whether a phone can watch a slot at all. res_parking defaults
    // parkinghints to no; with it off every one of these is absent, a handset
    // subscribing to 71 is told there is no such extension, and parking works
    // perfectly while no key anywhere ever lights.
    const hints = asteriskCli('core show hints');
    if (hints && !/No such command|Unable to connect/i.test(hints)) {
      const watched = (hints.match(/park:/g) || []).length;
      if (!watched) {
        bad('Park slot lamps',
          'not one parking slot is watchable, so every park key on every desk phone stays dark ' +
            'whatever is parked in it',
          'The generated res_parking.conf sets parkinghints=yes. Run the sync, then ' +
            'sudo asterisk -rx "module reload res_parking.so"');
      } else if (watched < slots) {
        warn('Park slot lamps', `${watched} of ${slots} slots are watchable`,
          'sudo systemctl start phonesystem-sync, then reload res_parking.so.');
      } else {
        ok('Park slot lamps', `all ${slots} slots publish state a phone can subscribe to`);
      }
    }
  }
}

// The numbers that belong to the public -- 911, 988, 711 and the rest of
// server/src/lib/service-numbers.js -- and anything an account numbered over
// one before that was refused.
//
// Nothing new can take one, but nothing old is touched either: renumbering a
// desk at start-up is not something an update gets to do. So what is already
// there is said here, with what it costs, because every one of these is
// silent on the switch. A desk numbered 711 simply stops ringing when a
// colleague dials 711; a parking lot across 988 means the Lifeline does not
// connect on that account, and the only sign is a comment in a generated file.
{
  const holders = serviceNumberHolders();
  const on = (h) => `${h.tenant_name}: ${h.what} is on ${h.number}`;
  const unreachable = holders.filter((h) => h.cost === 'unreachable');
  const shadowed = holders.filter((h) => h.cost === 'shadowed');
  const displaced = holders.filter((h) => h.cost === 'displaced');

  if (unreachable.length) {
    // The one that is a fault rather than an inconvenience. res_parking
    // registers a lot's numbers itself and refuses the lot if the dialplan
    // already answers one -- so for 988 and 711 the generator leaves its own
    // entry out and the service does not connect there; for 911 and 933,
    // which are always written, it is the lot that the switch refuses, and
    // that refusal takes every other account's parking with it.
    bad('Service numbers',
      `${unreachable.length} parking lot(s) hold a number every phone must be able to dial -- ` +
        unreachable.map((h) => `${on(h)} (${h.service.name})`).join('; ') +
        '. 988 and 711 do not connect on an account whose parking holds them, and a lot across ' +
        '911 or 933 is refused by the switch along with every other account\'s',
      'Move each lot to a range clear of 711, 911, 933 and 988 under Routing > Park groups, then: ' +
        'sudo systemctl start phonesystem-sync');
  }
  if (shadowed.length) {
    warn('Service numbers',
      `${shadowed.length} thing(s) are numbered over a service the switch answers first, so a ` +
        `phone that dials the number reaches the service and not them: ${shadowed.map(on).join('; ')}. ` +
        'A call routed to something on 711 or 988 from an outside number or a queue still arrives, ' +
        'and so does an outside caller transferred to it -- which also means a call with somebody ' +
        'outside on it cannot be transferred to the service itself on that account until the number is freed. ' +
        'An internal call sent on to the number is different: one of the account\'s own phones that ' +
        'reaches it through a menu key, an extension pointed at it, a group\'s fallback, 0 at a ' +
        'voicemail greeting or the directory gets the service, not the desk or group, so renumber soon',
      'Give each another number under Routing. A line cannot be renumbered: add a line on a free ' +
        'number, move its person and phones across, then remove the old one.');
  }
  if (displaced.length) {
    warn('Service numbers',
      `${displaced.length} thing(s) are numbered over a public service number and keep it, so ` +
        `that service cannot be dialled from the account: ${displaced.map(on).join('; ')}`,
      'Nothing is broken, and nothing has to change. Renumber one under Routing only if the ' +
        'account should be able to dial the service behind its number.');
  }
  if (!holders.length) {
    ok('Service numbers',
      '911, 988 and 711 are answered first on every account, and nothing is numbered over a public service number');
  }
}

// Whether a 911 call has anywhere to go.
//
// First of the emergency checks, because it is the one the others take for
// granted. The 911 entry of every account dials endpoints by name, and
// nothing ever asked the switch whether it had them: on the first production
// server it did not, every 911 and 933 call ended at once with "Not Found",
// and every check here passed. Ordinary calls worked, so nothing looked
// wrong, and the on-site notice went out as though the call had been placed.
//
// So the switch is asked which endpoints it has, and each account's 911 entry
// is read against the answer (lib/emergency-route.js; the sync asks the same
// question after it reloads). A FAIL here means an emergency call from the
// accounts named reaches nobody. What it cannot say is that the carrier
// accepts the call -- only a 933 test does -- and every wording says so.
//
// A registered phone's call is placed through its trunk's 911 companion
// (trunk-<id>-e911, the endpoint that sends the form the carrier documents).
// One that is not on the switch -- not written, or refused by Asterisk when
// it loaded -- is a warning naming it: those calls still go, by the trunk
// itself in the form the carrier refused before.
//
// A switch that does not answer is a warning and not a failure: that it is
// stopped is reported above, in its own words, and "911 will not connect"
// printed for every restart would be read once and never again.
{
  const listing = asteriskCli('pjsip list endpoints');
  const verdict = emergencyRouteVerdict(emergencyRouteAccounts(), {
    listing,
    detail: /Endpoint:\s+<Endpoint/.test(listing) ? asteriskCli(`pjsip show endpoint ${EMERGENCY_ENDPOINT}`) : '',
  });
  const said = [verdict.headline, verdict.detail].filter(Boolean).join('. ');
  if (verdict.level === 'bad') bad('Emergency calling', said, verdict.fix);
  else if (verdict.level === 'ok') ok('Emergency calling', said);
  else warn('Emergency calling', said, verdict.fix);
}

// And who a dispatcher reaches by ringing back.
//
// A 911 call that connects carries a callback number, and for a registered
// phone it is the one the carrier was given when the phone was registered --
// which the carrier keeps until the phone is registered again. On the first
// account to test it, 933 read back a number that was the account's and was
// routed nowhere, and every check here had passed: the road existed, the
// address was registered. So each phone in service is asked the question the
// account's own Emergency page asks (callbackReport reads that page's
// coverage report, so the two cannot disagree): does somebody answer the
// number this phone's 911 call would be rung back on, and is what the carrier
// holds what would be sent today.
//
// A warning and never a failure: the call itself connects either way, and
// putting it right is a change at the carrier under the account's name, which
// is a person's to make from the page -- nothing here or anywhere registers a
// phone again by itself. A database that cannot answer says so and no more --
// and so does one that answers for some accounts and not others: the report
// counts the accounts it could not read and comes back as a warning naming
// them, because an all-clear printed over accounts nobody looked at is the
// one thing this line must never say. (It did, on a database the portal had
// not yet brought up to date: the doctor reads the database and does not
// add the columns the portal adds when it starts.)
{
  try {
    const report = callbackReport();
    if (report.level === 'warn') warn('Emergency callback numbers', report.headline, report.fix);
    else ok('Emergency callback numbers', report.headline);
  } catch (err) {
    warn('Emergency callback numbers',
      `could not be checked (${String(err?.message ?? err).slice(0, 160)}), so this did not look at which number each phone's 911 call would be rung back on`,
      'Restart the portal so the database is updated, then run this again. If it says the same, open Emergency (E911) for an account: "Gaps to close" lists the same phones.');
  }
}

// Kari's Law: somebody on site is told when 911 is dialled.
//
// An account with phones and nowhere for that alert to go still places its
// 911 calls -- nothing here blocks a phone or a call over it -- and the first
// anybody hears of the gap is the portal's email to the operator after an
// emergency. This finds it on a quiet afternoon instead. "Nowhere to go"
// includes a target that is set and cannot work: an extension the account
// does not have, or one with no phone on it.
{
  const untold = accountsWithoutNotice();
  if (untold.length) {
    warn('On-site 911 alert',
      `${untold.length} account(s) with phones in service would tell nobody on site if 911 were dialled: ` +
        untold.map((t) => `${t.name} (${t.phones} phone${t.phones === 1 ? '' : 's'}) -- ${t.problem}`).join('; ') +
        '. The 911 call itself is not held up by this -- whether it has a road to the carrier is the ' +
        '"Emergency calling" line above',
      'For each: open Emergency (E911) for the account and fill in "Send the alert to" with an email ' +
        'address somebody on site reads, or an extension with a desk phone on it. Then dial 933 from one ' +
        'of its phones -- the alert goes out marked as a test and is listed on that page with its result.');
  } else {
    ok('On-site 911 alert', 'every account with a phone in service has somewhere for its 911 alert to go');
  }

  // The switch's own copy of the alert: the way out that does not need the
  // portal to be up. Nothing installs it, so on most hosts it is missing or
  // is the copy somebody installed by hand long ago -- and either way the
  // portal's notice still goes, which is why this is a warning and no more.
  // Only asked where there is a switch on this host to have it.
  if (fs.existsSync(ETC)) {
    const installed = path.join(process.env.ASTERISK_DATA_DIR || '/var/lib/asterisk', 'scripts', 'notify-911.sh');
    const shipped = path.join(import.meta.dirname, '..', 'deploy', 'asterisk', 'scripts', 'notify-911.sh');
    const install = `sudo install -D -m 0755 ${shipped} ${installed}`;
    let text = null;
    try {
      text = fs.readFileSync(installed, 'utf8');
    } catch {
      text = null;
    }
    if (text === null) {
      warn('911 alert fallback',
        `${installed} is not installed (or cannot be read), so the portal's notice is the only one a ` +
          '911 call sends -- if the portal is down at that moment, nobody on site is told',
        install);
    } else if (!text.includes('e911-say-')) {
      warn('911 alert fallback',
        `${installed} is an older copy: it still emails through this host's sendmail, but it cannot ` +
          'ring an alert extension and sends nothing on a 933 test',
        install);
    } else {
      ok('911 alert fallback', `${installed} is current -- the switch can send the alert without the portal`);
    }
  }

  // The alert that rings an extension is the first thing the generated
  // dialplan has used CUT() and TRYLOCK() for. Both are in every standard
  // build, and a switch built from a trimmed module list can lack either --
  // which nothing reports: a function the switch does not have reads as
  // empty, the alert rings all the same, and what goes missing is the
  // extension it should announce (CUT) or the guard against ringing twice
  // (TRYLOCK). A warning and no more, then, and only on what the switch
  // itself said: one that is stopped, or a host with no switch, answers
  // nothing, and nothing is reported about it here.
  const functions = alertFunctionsMissing(
    Object.fromEntries(ALERT_FUNCTIONS.map((f) => [f.name, asteriskCli(`core show function ${f.name}`)])),
  );
  if (functions.missing.length) {
    warn('911 alert functions',
      `the switch does not have ${functions.missing.map((f) => `${f.name}()`).join(' or ')}, which the 911 alert ` +
        'that rings an extension uses. The alert still rings, and the 911 call is not affected. Without ' +
        functions.missing.map((f) => `${f.name}(), ${f.without}`).join('. Without '),
      functions.missing.map((f) => `sudo asterisk -rx "module load ${f.module}.so"`).join(' and ') +
        '; if that fails the module was not built -- enable it in menuselect (Dialplan Functions) and ' +
        'check it is not turned off with noload in modules.conf');
  } else if (functions.asked === ALERT_FUNCTIONS.length) {
    ok('911 alert functions',
      `${ALERT_FUNCTIONS.map((f) => `${f.name}()`).join(' and ')} are both on the switch: an alert that rings an ` +
        'extension says who dialled, and rings once');
  }
}

// Carrier features this server is only simulating.
//
// Every carrier integration starts on a stand-in driver, and a stand-in looks
// finished from every screen: the 911 address shows as registered, the number
// as ordered, the port as complete. On a production server that is the
// feature silently not happening, and E911 is the one where it matters most
// -- a phone in service whose 911 call reaches the dispatcher with no
// address. So that one FAILS once there is an account on the server, and the
// rest warn: wrong, and not dangerous.
//
// The same report the portal prints at start-up and shows platform staff in
// the banner, so all three name the same providers. The switch connection is
// left to the AMI check at the end, which says more about it.
//
// And what is left once E911 has been set right: the addresses registered
// while it was simulated. Going live does not send them, the portal goes on
// showing each as registered, and "none simulated" on its own would be an
// all-clear given at the moment nothing had changed for those phones. That
// FAILS too, naming the accounts, until each address is registered again.
{
  const report = providerReport();
  const findings = doctorFindings(report, {
    accounts: tenants.length,
    skip: ['switch'],
    e911Unsent: e911Unsent(report, db),
  });
  for (const found of findings) {
    if (found.level === 'bad') bad(found.name, found.detail, found.fix);
    else if (found.level === 'warn') warn(found.name, found.detail, found.fix);
    else ok(found.name, found.detail);
  }
}

// Whether anything prices a call, and whether the tax on it was ever worked
// out.
//
// One wholesale deck prices every account. With no rates in it, findRate()
// matches nothing, rateCall() returns zero, and every CDR is written at a cost
// of $0.00 -- not an error, not a warning in a log. Call history fills up
// normally and every line reads as free. The first time anybody notices is an
// invoice, or a quarter of invoices.
//
// The tax is the same failure one level down: an account whose billing state
// was never resolved is costed at bare wholesale, which is understated by
// whatever that state charges and looks exactly like a correct number.
{
  const deck = db.prepare(`SELECT * FROM rate_decks WHERE owner_type='platform' AND active=1 ORDER BY id LIMIT 1`).get();
  const rates = deck ? db.prepare('SELECT count(*) AS n FROM rates WHERE deck_id=?').get(deck.id).n : 0;
  const retired = db.prepare('SELECT count(*) AS n FROM rate_decks WHERE active = 0').get().n;

  if (!tenants.length) {
    // Nothing to say; the account checks above have covered it.
  } else if (!deck) {
    bad('Call rating',
      'there is no wholesale deck, so every call on the platform is being recorded at $0.00 ' +
        `-- ${tenants.length} account(s) are costing nothing for their calls`,
      'Open Rate decks in the portal once: the wholesale deck is created on first view, then add the prefixes.');
  } else if (!rates) {
    bad('Call rating',
      `the wholesale deck "${deck.name}" has no rates in it, so every call is recorded at $0.00 ` +
        `-- ${tenants.length} account(s) are costing nothing for their calls`,
      'Rate decks -> add the prefixes and rates. A deck with no prefixes matches nothing and prices every call at zero.');
  } else {
    ok('Call rating', `all ${tenants.length} account(s) priced from "${deck.name}" (${rates} rate(s))`);
  }

  if (retired) {
    ok('Retired rate decks',
      `${retired} deck(s) from before one wholesale deck priced everything -- kept, priced against nobody`);
  }

  // The state tax on top of wholesale, resolved when the trunk was created.
  if (tenants.length) {
    const unset = tenants.filter((t) => !t.tax_set_at);
    const unknown = tenants.filter((t) => t.tax_set_at && !t.tax_state);
    if (unset.length) {
      warn('Call tax',
        `${unset.length} of ${tenants.length} account(s) predate per-state call tax and are costed at bare ` +
          `wholesale: ${unset.slice(0, 5).map((t) => t.name).join(', ')}` +
          (unset.length > 5 ? `, and ${unset.length - 5} more` : ''),
        'Set the billing state on each account -- saving it resolves the rate. New accounts get it when their trunk is created.');
    }
    if (unknown.length) {
      warn('Call tax',
        `${unknown.length} account(s) have no usable billing state, so their calls carry no state tax: ` +
          unknown.slice(0, 5).map((t) => `${t.name}${t.billing_state ? ` (${t.billing_state} is not in the tax table)` : ''}`).join(', ') +
          (unknown.length > 5 ? `, and ${unknown.length - 5} more` : ''),
        'Set the billing state on the account, and add the state under Tax rates if it is missing.');
    }
    if (!unset.length && !unknown.length) {
      ok('Call tax', `every account carries the tax rate for the state it is billed in`);
    }
  }
}

// Handsets that register and ring nothing.
//
// A device's line is derived from whoever holds it, so this cannot disagree
// the way it used to -- what it can still be is empty, and the cause is
// always the same: the phone was assigned to somebody who has no extension.
// It registers, it appears assigned on every screen, and it never rings.
// Nothing in Asterisk complains, because an endpoint with no extension in
// any context is a perfectly valid endpoint.
{
  const stranded = db
    .prepare(
      `SELECT d.label, d.sip_username, t.name AS tenant, u.name AS holder
         FROM devices d
         JOIN tenants t ON t.id = d.tenant_id
         JOIN users u   ON u.id = d.user_id
        WHERE d.extension_id IS NULL AND d.user_id IS NOT NULL AND d.status = 'active'
        ORDER BY t.name, u.name`,
    )
    .all();

  if (stranded.length) {
    warn('Device lines',
      `${stranded.length} handset(s) are assigned to somebody with no extension, so they register and ` +
        `never ring: ${stranded.slice(0, 5).map((d) => `${d.holder} (${d.tenant})`).join(', ')}` +
        (stranded.length > 5 ? `, and ${stranded.length - 5} more` : ''),
      'Give the person a line under Users. The handsets they hold pick it up on the next save -- there is no separate field to set.');
  } else {
    ok('Device lines', 'every assigned handset rings the line of the person holding it');
  }
}

// Lines dark because their holder's login is disabled.
//
// Deliberate state, said out loud. The line looks active on every screen that
// shows lines -- the darkness is derived from a toggle on a *different*
// screen -- so when the phone on that desk goes quiet, this line is what
// tells whoever is holding the ticket that nothing is broken.
{
  const dark = db
    .prepare(
      `SELECT e.number, u.name AS holder, t.name AS tenant
         FROM extensions e
         JOIN users u ON u.id = e.user_id
         JOIN tenants t ON t.id = e.tenant_id
        WHERE e.status = 'active' AND u.status != 'active'
        ORDER BY t.name, e.number`,
    )
    .all();
  if (dark.length) {
    ok('Out of service by login',
      `${dark.length} line(s) answer not-in-service because their holder's login is disabled: ` +
        dark.slice(0, 6).map((d) => `${d.holder} (${d.tenant} ${d.number})`).join(', ') +
        (dark.length > 6 ? `, and ${dark.length - 6} more` : '') +
        ' -- deliberate if you disabled those logins; re-enable a login to restore its service');
  }
}

// Paging adapters that nothing can page.
{
  const pagers = db
    .prepare(
      `SELECT e.number, e.display_name, t.name AS tenant,
              (SELECT count(*) FROM devices d WHERE d.extension_id = e.id AND d.kind = 'paging') AS adapters
         FROM extensions e
         JOIN tenants t ON t.id = e.tenant_id
        WHERE e.kind = 'paging'
        ORDER BY t.name, e.number`,
    )
    .all();

  if (pagers.length) {
    const silent = pagers.filter((p) => !p.adapters);
    if (silent.length) {
      warn('Paging',
        `${silent.length} paging line(s) have no adapter registered: ` +
          silent.map((p) => `${p.tenant} ${p.number}`).join(', '),
        'Register the adapter with the credentials on the Resources screen, or the line answers and plays to nobody.');
    } else {
      ok('Paging', `${pagers.length} paging line(s), each with an adapter`);
    }
  }
}

// Whether the people with logins were ever told they have one.
{
  // Both tables. A reseller admin who was never told their account exists is
  // the person on the platform most likely to have nobody else to ask.
  const never = db
    .prepare(
      `SELECT welcome_status, sum(n) AS n FROM (
         SELECT welcome_status, count(*) AS n FROM users
          WHERE last_login_at IS NULL AND welcome_status IN ('skipped', 'failed')
          GROUP BY welcome_status
         UNION ALL
         SELECT welcome_status, count(*) AS n FROM staff
          WHERE last_login_at IS NULL AND welcome_status IN ('skipped', 'failed')
          GROUP BY welcome_status
       ) GROUP BY welcome_status`,
    )
    .all();
  const count = (status) => never.find((r) => r.welcome_status === status)?.n ?? 0;
  const skipped = count('skipped');
  const failed = count('failed');

  // A platform that does not know its own address still sends the email --
  // it just cannot put a link in it, so every new person is told to go and ask
  // somebody for a password. Nothing anywhere says so, and the email looks
  // complete to whoever sent it.
  if (!process.env.PUBLIC_BASE_URL) {
    warn('Welcome link',
      'PUBLIC_BASE_URL is not set, so welcome emails carry no "set your password" link -- ' +
        'every new login has to be given a password by hand',
      'Set PUBLIC_BASE_URL in server/.env to the address people reach the portal on.');
  } else {
    ok('Welcome link', `new logins can set their own password at ${process.env.PUBLIC_BASE_URL.replace(/\/$/, '')}/set-password`);
  }

  if (skipped || failed) {
    // Two different problems. One is the platform having no mail at all; the
    // other is mail that is configured and refusing, which is worth knowing
    // about well before somebody notices their staff never signed in.
    warn('Welcome email',
      [
        skipped && `${skipped} login(s) were never emailed because no mail transport is configured`,
        failed && `${failed} welcome email(s) were refused by the mail server`,
      ].filter(Boolean).join('; ') + ', and none of those people have ever signed in',
      skipped
        ? 'Set SMTP_HOST or the SES variables in server/.env, then use "Send welcome" on the Users screen.'
        : 'Fix the mail server, then use "Send welcome" on the Users screen to try those accounts again.');
  } else {
    ok('Welcome email', 'nobody is sitting on a login they were never told about');
  }
}

// AI receptionists: whether the thing that answers can actually answer.
//
// Three different ways one is broken, and only the first is obvious from the
// portal. All three produce the same symptom on the phone -- a caller who
// reaches nothing -- which is why they are told apart here.
{
  const { aiProvider, intentSlug } = await import('../server/src/services/ai-receptionist.js');
  const { checkDestination } = await import('../server/src/lib/destinations.js');
  const bots = db
    .prepare("SELECT * FROM ai_receptionists WHERE status = 'active' ORDER BY tenant_id, number")
    .all();
  const named = new Map(tenants.map((t) => [t.id, t.name]));

  if (bots.length) {
    const ai = aiProvider();
    if (!ai.configured) {
      // The row is fine and the platform is not. Every call to one of these
      // goes straight to its fallback, and on a receptionist with no fallback
      // that means the caller is hung up on.
      const exposed = bots.filter((b) => !b.fallback_dest).length;
      bad('AI receptionist',
        `${bots.length} receptionist(s) are configured and no speech agent is: ${ai.problem}` +
          (exposed ? ` ${exposed} of them hang up on the caller rather than falling back to a person.` : ''),
        'Set AI_PROVIDER in server/.env (for telnyx, TELNYX_API_KEY is the only other thing needed; AI_SIP_HOST only for an agent of your own), then re-sync. Until then, give each receptionist a fallback so callers reach somebody.');
    } else {
      ok('AI receptionist', `${bots.length} receptionist(s), agent at ${ai.host} (${ai.label})`);
    }

    // Options that lead nowhere. The same check the portal makes on save,
    // applied to what is in the database now -- a destination can be deleted
    // long after the option pointing at it was written.
    const broken = [];
    const silent = [];
    for (const bot of bots) {
      const who = `${named.get(bot.tenant_id) ?? bot.tenant_id} ${bot.number}`;
      let options = [];
      try {
        options = JSON.parse(bot.options || '[]');
      } catch {
        broken.push(`${who}: its options are not readable`);
        continue;
      }
      if (!Array.isArray(options) || !options.length) {
        // It can hold a conversation and has nowhere to put anybody through
        // to, which is a receptionist that can only ever say goodbye.
        silent.push(`${who} has no options at all`);
        continue;
      }
      for (const opt of options) {
        const slug = intentSlug(opt.intent);
        if (!slug) {
          broken.push(`${who}: "${opt.intent}" is not a usable option name, so it is not in the dialplan`);
          continue;
        }
        const why = checkDestination(bot.tenant_id, {
          type: opt.dest_type,
          id: opt.dest_id,
          value: opt.dest_value,
        });
        if (why) broken.push(`${who} "${slug}": ${why}`);
      }
    }

    if (broken.length) {
      bad('AI receptionist options',
        `${broken.length} option(s) reach nothing: ${broken.slice(0, 5).join('; ')}` +
          (broken.length > 5 ? `, and ${broken.length - 5} more` : ''),
        'Open the receptionist under Call routing and re-point them. The agent offers these to callers whether or not they work.');
    } else {
      ok('AI receptionist options', 'every option reaches something that exists');
    }

    if (silent.length) {
      warn('AI receptionist options', silent.join('; '),
        'Add what a caller can ask for -- without options the agent can talk and has nowhere to transfer anybody.');
    }

    // Whether the agent at Telnyx matches the rows. The routing half of a
    // receptionist works from the database alone; the *speech* half is an
    // object at the provider, and one that failed to push or was never pushed
    // answers with yesterday's options -- which sounds fine on the call right
    // up until a caller asks for the option that is missing.
    if (ai.configured && ai.provider === 'telnyx' && process.env.TELNYX_API_KEY) {
      const managed = bots.filter((b) => !b.assistant_id);
      const failed = managed.filter((b) => b.agent_sync === 'failed');
      const unpushed = managed.filter((b) => b.agent_sync !== 'failed' && b.agent_sync !== 'synced');
      if (failed.length) {
        bad('AI receptionist agents',
          `${failed.length} agent(s) could not be pushed to Telnyx: ` +
            failed.map((b) => `${named.get(b.tenant_id) ?? b.tenant_id} ${b.number} (${b.agent_sync_error})`).join('; '),
          'Fix what Telnyx is refusing, then save the receptionist again or POST /routing/ai-receptionists/:id/sync.');
      }
      if (unpushed.length) {
        warn('AI receptionist agents',
          `${unpushed.length} receptionist(s) were saved before the Telnyx key was set, so no agent exists for them yet: ` +
            unpushed.map((b) => `${named.get(b.tenant_id) ?? b.tenant_id} ${b.number}`).join(', '),
          'Save each one again (or POST /routing/ai-receptionists/:id/sync) to create its agent.');
      }
      if (!failed.length && !unpushed.length && managed.length) {
        ok('AI receptionist agents', `all ${managed.length} portal-managed agent(s) match their rows`);
      }
    }

    // No way out. Worth its own line because it is invisible until the day it
    // matters: the provider has an outage and every caller to the business
    // hears the agent fail to answer and then nothing.
    const noWayOut = bots.filter((b) => !b.fallback_dest && !b.unresolved_dest);
    if (noWayOut.length) {
      warn('AI receptionist fallback',
        `${noWayOut.length} receptionist(s) hang up when the agent cannot help or cannot be reached: ` +
          noWayOut.map((b) => `${named.get(b.tenant_id) ?? b.tenant_id} ${b.number}`).join(', '),
        'Point them at a person, a queue or a mailbox. A provider outage otherwise means every caller gets silence.');
    }
  }
}

// Menu options that lead nowhere.
//
// Every option in the dialplan is generated from a row, and a row can outlive
// what it points at: delete a ring group and the menu option that reached it
// still renders -- as a warning and the not-in-service prompt, which is the
// best the switch can do but is not something anybody sees. The caller finds
// it. This is the same check the portal makes when somebody saves, applied to
// what is actually in the database now.
{
  const { checkDestination } = await import('../server/src/lib/destinations.js');
  const menus = db.prepare('SELECT * FROM ivrs ORDER BY tenant_id, number').all();
  const named = new Map(tenants.map((t) => [t.id, t.name]));
  const broken = [];
  let empty = 0;

  for (const menu of menus) {
    let options = [];
    try {
      options = JSON.parse(menu.options || '[]');
    } catch {
      broken.push(`${named.get(menu.tenant_id) ?? menu.tenant_id} ${menu.number}: its options are not readable`);
      continue;
    }
    // A menu with nothing on it plays the greeting and hangs up on whoever is
    // listening. Not an error anywhere -- it just does nothing.
    if (!Array.isArray(options) || !options.length) {
      empty++;
      broken.push(`${named.get(menu.tenant_id) ?? menu.tenant_id} ${menu.number} (${menu.name}): no options at all`);
      continue;
    }
    for (const opt of options) {
      const why = checkDestination(menu.tenant_id, {
        type: opt.dest_type,
        id: opt.dest_id,
        value: opt.dest_value,
      });
      if (why) {
        broken.push(
          `${named.get(menu.tenant_id) ?? menu.tenant_id} ${menu.number} option ${opt.digit ?? '?'}: ${why}`,
        );
      }
    }
  }

  if (!menus.length) {
    // Nothing to say. An account with no menu is a normal account.
  } else if (broken.length) {
    warn('IVR menu options',
      `${broken.length} option(s) lead nowhere -- a caller pressing them hears the not-in-service prompt:\n` +
        broken.slice(0, 8).map((b) => `           ${b}`).join('\n') +
        (broken.length > 8 ? `\n           ...and ${broken.length - 8} more` : ''),
      empty
        ? 'Open the menu under Routing -> IVR menus and give it options, or point the dead ones somewhere that exists.'
        : 'Open the menu under Routing -> IVR menus and re-point them. The destination was probably deleted.');
  } else {
    const count = menus.reduce((n, m) => {
      try { return n + JSON.parse(m.options || '[]').length; } catch { return n; }
    }, 0);
    ok('IVR menu options', `${count} option(s) across ${menus.length} menu(s), all reaching something`);
  }
}

// manager.conf: what the portal's own AMI login is allowed to *hear*.
//
// The permissions below are checked by trying them, but that covers write=
// only -- an action either runs or is refused. read= decides which events
// Asterisk sends this session, and there is no way to ask for an event and be
// told no: it simply never arrives. The one that matters is `user`, which is
// the class of every UserEvent the generated dialplan raises -- PushWake
// (waking mobile apps before a call), CallQuality (per-leg audio statistics)
// and OutboundCeiling. Without it all three stop, silently, and the first
// anybody hears of it is a handset that no longer rings when it is closed.
//
// The file this platform shipped for years did not grant it. A switch set up
// from that file has push that never worked; a switch that had `user` added
// by hand and then had the file re-copied has push that stopped.
const managerConf = path.join(ETC, 'manager.conf');
const amiUser = process.env.AMI_USER || 'portal';
const managerRead = readConf(managerConf);
if (managerRead.missing) {
  bad('manager.conf', 'missing -- the portal has no AMI account to log in with',
    `sudo cp ${path.join(import.meta.dirname, '..', 'deploy', 'asterisk', 'manager.conf')} ${managerConf}, ` +
      'set the secret, then: sudo asterisk -rx "manager reload"');
} else if (managerRead.denied || managerRead.error) {
  warn('manager.conf', `could not be read -- cannot confirm [${amiUser}] hears UserEvents (read=user)`, READ_FIX);
} else {
  const section = new RegExp(`^\\[${amiUser.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]\\s*$([\\s\\S]*?)(?=^\\[|(?![\\s\\S]))`, 'm')
    .exec(managerRead.text);
  if (!section) {
    bad('manager.conf', `no [${amiUser}] section, so the portal's AMI login does not exist on this switch`,
      `Add the [${amiUser}] block from deploy/asterisk/manager.conf and: sudo asterisk -rx "manager reload"`);
  } else {
    // The value up to any trailing `; comment`, which manager.conf allows.
    const grants = (key) =>
      (section[1].match(new RegExp(`^\\s*${key}\\s*=\\s*(.+)$`, 'mi'))?.[1] ?? '')
        .replace(/;.*$/, '')
        .split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
    const read = grants('read');
    const write = grants('write');
    if (!read.includes('user') && !read.includes('all')) {
      bad('manager.conf: read=user', `[${amiUser}] cannot receive UserEvents -- mobile apps are never woken ` +
        'for a call, and call-quality and outbound-ceiling events are dropped',
        `Add "user" to the read= line of [${amiUser}] in ${managerConf}, then: sudo asterisk -rx "manager reload"`);
    } else {
      ok('manager.conf: read=user', `[${amiUser}] receives UserEvents (PushWake, CallQuality, OutboundCeiling)`);
    }
    const missingWrite = ['system', 'call', 'originate'].filter((p) => !write.includes(p) && !write.includes('all'));
    if (missingWrite.length) {
      warn('manager.conf: write=', `[${amiUser}] lacks ${missingWrite.join(', ')} -- see the AMI permission checks below`,
        `Add "${missingWrite.join(',')}" to the write= line of [${amiUser}] in ${managerConf}, then: sudo asterisk -rx "manager reload"`);
    }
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
    // Said here too, because this path exits: without the switch there is no
    // way to tell a refusal that still stands from one already fixed, and
    // staying silent about it would lose the one line that explains an empty
    // switch. Hedged rather than asserted -- the log says it happened, not
    // that it is still true.
    for (const [name, info] of configRefused) {
      warn('Config refused', `${refusalDetail(name, info)} -- whether it still stands cannot be ` +
        'checked from here, because the switch is not answering',
        `A whole file is refused over one duplicate. Usually the same #include twice: ` +
          `sudo grep -n '#include' ${path.join(ETC, name)}`);
    }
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

  /**
   * The module behind Re-read and Save & restart phone.
   *
   * A warning rather than a failure, and the only check here that is: a switch
   * without it registers phones, carries calls and answers every other AMI
   * action the portal makes. Nothing is broken. One button does not work.
   *
   * Which is exactly why it is worth reporting from here. The fault is
   * invisible until somebody presses that button, and what they get back then
   * is Asterisk's own sentence -- "Invalid/unknown command: PJSIPNotify" --
   * which reads like a typo in a portal rather than a module that was never
   * loaded. The portal now loads it on demand, so this is a warning about the
   * *permanence*: a live load is gone at the next Asterisk restart unless
   * modules.conf says otherwise.
   */
  // ModuleCheck, not `Command: module show like`. ModuleCheck needs the AMI
  // `system` privilege, which the manager.conf this platform ships grants;
  // Command needs `command`, which it does not -- so a check written the
  // obvious way is skipped on every standard install, which is exactly the set
  // of deployments it exists to warn.
  const notifyMod = await client
    .action({ Action: 'ModuleCheck', Module: 'res_pjsip_notify.so' })
    .catch((err) => ({ Response: 'Error', Message: err.message }));
  const notifyLoaded = !/error/i.test(notifyMod.Response || '');
  if (/not permitted|permission/i.test(String(notifyMod.Message || ''))) {
    warn('res_pjsip_notify loaded',
      'could not be checked -- ModuleCheck needs the AMI "system" privilege',
      'Add "system" to the write= line of the [portal] user in manager.conf, then: '
        + 'sudo asterisk -rx "manager reload"');
  } else if (!notifyLoaded) {
    // Which of the two, because they are answered completely differently and
    // the wrong guess costs an Asterisk rebuild that changes nothing.
    //
    // res_pjsip_notify.so reads pjsip_notify.conf when it loads and declines
    // to load at all if the file is absent -- see res/res_pjsip_notify.c,
    // where a failed aco_process_config returns AST_MODULE_LOAD_DECLINE, and
    // main/config_options.c, where a missing file is that failure. The portal
    // does not use anything in the file; it only has to exist and parse.
    //
    // Reported from a live deployment: the module rebuilt and switched on, the
    // switch restarted, and the same "action is not available" coming back,
    // because the module was never the thing that was missing.
    const notifyConf = path.join(ETC, 'pjsip_notify.conf');
    if (!fs.existsSync(notifyConf)) {
      // A warning, like the branch below it and for the same reason: a switch
      // in this state registers phones, carries calls and answers every other
      // AMI action. Two buttons do not work. `bad` on this report means a call
      // does not happen.
      warn('res_pjsip_notify loaded',
        `the module behind Re-read and Save & restart phone is not running, and ${notifyConf} does `
          + 'not exist -- it reads that file at load and declines to load at all without it, so the '
          + 'module being built and switched on changes nothing until the file is there',
        `sudo cp ${path.join(import.meta.dirname, '..', 'deploy', 'asterisk', 'pjsip_notify.conf')} `
          + `${notifyConf} && sudo asterisk -rx "module load res_pjsip_notify.so"`);
    } else {
      warn('res_pjsip_notify loaded',
        'the module behind Re-read and Save & restart phone is not running, so a phone cannot be told '
          + 'to go and fetch its configuration -- everything else, including phones fetching normally, '
          + 'is unaffected. Its config file is present, so this is the module itself',
        'Check it is built: ls /usr/lib*/asterisk/modules/ | grep notify. Then '
          + 'sudo asterisk -rx "module load res_pjsip_notify.so", and add "load => res_pjsip_notify.so" '
          + 'to modules.conf so it survives a restart. If nothing loads, look at why: '
          + 'sudo grep -i res_pjsip_notify /var/log/asterisk/full | tail -20');
    }
  } else {
    ok('res_pjsip_notify loaded', 'phones can be told to re-read and to restart');
  }

  const dialplan = await client.action({ Action: 'Command', Command: 'dialplan show' });
  const loaded = String(dialplan.Output || dialplan.rows?.map((r) => r.Output).join('\n') || '');
  if (loaded) {
    const absent = tenants.filter((t) => !loaded.includes(`[ Context 'tenant-${t.id}'`));
    if (absent.length) {
      bad('Dialplan loaded', `${absent.length} account(s) have no context on the switch: ` +
        absent.map((t) => `tenant-${t.id}`).join(', '),
        deliveryFix('extensions.d', 'sudo asterisk -rx "dialplan reload"'));
    } else {
      ok('Dialplan loaded', `${tenants.length} tenant context(s) present`);
    }
    if (!loaded.includes(`[ Context 'from-pstn'`)) {
      bad('from-pstn loaded', 'the inbound entry context is not on the switch, so no incoming call can land',
        deliveryFix('extensions.d', 'sudo asterisk -rx "dialplan reload"'));
    } else {
      ok('from-pstn loaded', 'inbound entry context present');
    }
    // Every outbound call ends at this context. It is generated now -- it
    // used to be hand-written naming one endpoint for the whole platform,
    // which stopped being right when each customer got their own trunk.
    if (!loaded.includes(`[ Context 'outbound'`)) {
      bad('outbound context', 'every tenant dialplan ends at Goto(outbound,...) and there is no such context, ' +
        'so no outbound call can complete',
        deliveryFix('extensions.d', 'sudo asterisk -rx "dialplan reload"'));
    } else {
      // The dispatcher being present is not the same as an account having
      // somewhere to go: it hands over to outbound-tenant-<id>, and an
      // account whose context is missing gets a Goto into nothing.
      const noContext = tenants.filter((t) => !loaded.includes(`[ Context 'outbound-tenant-${t.id}'`));
      if (noContext.length) {
        bad('outbound context', `the dispatcher is loaded but ${noContext.length} account(s) have no outbound ` +
          `context: ${noContext.map((t) => `tenant-${t.id}`).join(', ')}`,
          deliveryFix('extensions.d', 'sudo asterisk -rx "dialplan reload"'));
      } else {
        ok('outbound context', `present, with ${tenants.length} account context(s)`);
      }
    }
  }

  const endpoints = await client.action({ Action: 'PJSIPShowEndpoints' });
  const onSwitch = new Set(
    (endpoints.rows || []).filter((r) => r.Event === 'EndpointList').map((r) => String(r.ObjectName)),
  );
  const devices = db
    .prepare(
      `SELECT d.sip_username, d.tenant_id, e.number AS extension
         FROM devices d LEFT JOIN extensions e ON e.id = d.extension_id`,
    )
    .all();
  const unknown = devices.filter((d) => !onSwitch.has(d.sip_username));
  if (unknown.length) {
    bad('Endpoints loaded', `${unknown.length} of ${devices.length} provisioned device(s) are unknown to the switch, ` +
      'so those phones cannot register',
      deliveryFix('pjsip.d', 'sudo asterisk -rx "module reload res_pjsip.so"'));
    // The names, always -- not only under --verbose. This is the check people
    // are staring at when a phone will not register, and "1 of 1 unknown" on
    // its own does not tell them what to type into the handset.
    for (const d of unknown.slice(0, 20)) console.log(`           missing endpoint: ${d.sip_username}`);
  } else if (devices.length) {
    ok('Endpoints loaded', `all ${devices.length} device(s) known to the switch`);
  }

  /**
   * The refusal from the log, judged against what the switch has.
   *
   * The line stays in the log after the fault is fixed, so on its own it
   * would send somebody hunting a solved problem every time this runs. What
   * settles it is whether the objects that file defines are actually loaded:
   * endpoints present means the file was read since, whatever the log
   * remembers.
   */
  for (const [name, info] of configRefused) {
    const isPjsip = /pjsip/.test(name);
    const loaded = isPjsip ? onSwitch.size > 0 : null;
    if (loaded) {
      ok('Config refused', `${name} was refused at ${info.when ?? 'some point'} and has been loaded since`);
    } else {
      bad('Config refused', `${refusalDetail(name, info)} -- and nothing it defines is loaded now, ` +
        'so that is still the state',
        'A whole file is refused over one duplicate, so the symptom is everything in it missing ' +
          'rather than the one object. The usual cause is the same #include line twice: ' +
          `sudo grep -n '#include' ${path.join(ETC, name)}`);
    }
  }

  /**
   * Why a handset is being refused, from what the switch actually saw.
   *
   * "It will not register" has a small number of causes and they are
   * indistinguishable from the portal, because the portal never sees the
   * attempt. Asterisk does, and says so in its security log -- including the
   * account name that was tried. Comparing that to the endpoints that exist
   * separates the three cases that look identical from the handset:
   *
   *   - the name does not exist here at all: usually a phone configured with
   *     the extension (1001) when the endpoint is <account>-<extension>
   *     (acme-1001). The commonest of the three by a distance.
   *   - the name exists and the password is wrong.
   *   - nothing arrived, which is a network or firewall question, not a
   *     credential one.
   */
  {
    const logPath = [
      process.env.ASTERISK_LOG,
      '/var/log/asterisk/messages',
      '/var/log/asterisk/full',
      '/var/log/asterisk/security',
    ]
      .filter(Boolean)
      .map((f) => ({ f, read: readConf(f) }))
      .find((x) => x.read.text);

    if (!logPath) {
      warn('Registration attempts', 'no Asterisk log could be read, so refused handsets cannot be explained',
        'Run as root, or check logger.conf writes to /var/log/asterisk/messages.');
    } else {
      const lines = logPath.read.text.split('\n').slice(-4000);
      const tried = new Map(); // account name -> {count, reasons}
      for (const l of lines) {
        if (!/SecurityEvent="(InvalidAccountID|ChallengeResponseFailed|InvalidPassword|FailedACL)"/.test(l)) continue;
        const who = /AccountID="([^"]*)"/.exec(l)?.[1] || '(none given)';
        const why = /SecurityEvent="([^"]+)"/.exec(l)?.[1] ?? '';
        const seen = tried.get(who) ?? { count: 0, reasons: new Set() };
        seen.count++;
        seen.reasons.add(why);
        tried.set(who, seen);
      }

      // Scanners hammer this log with invented extensions; those are not the
      // operator's phone and saying so would bury the one that is. Only names
      // the portal actually provisioned, plus near-misses of them.
      const ours = new Set(devices.map((d) => d.sip_username));
      const exts = new Set(
        db.prepare('SELECT number FROM extensions').all().map((e) => String(e.number)),
      );
      const relevant = [...tried.entries()].filter(([who]) => ours.has(who) || exts.has(who));

      if (!relevant.length) {
        ok('Registration attempts', 'no refused attempt from a provisioned handset in the recent log');
      } else {
        for (const [who, info] of relevant.slice(0, 10)) {
          if (!ours.has(who) && exts.has(who)) {
            // By extension, not by name shape. Looking for a username
            // *ending* in the extension only ever matched devices named
            // <slug>-<extension>; a device named <slug>-<random> -- which is
            // what the Devices page creates -- fell through to advice that
            // does not say what to type. The extension is the link between
            // the two, and it is right here in the row.
            const match =
              devices.find((d) => String(d.extension) === who) ??
              devices.find((d) => d.sip_username.endsWith(`-${who}`));
            bad('Registration refused', `a handset tried to register as "${who}" ${info.count} time(s), and no ` +
              'endpoint has that name -- that is an extension number, and the handset is sending it ' +
              'as its username',
              match
                ? `This phone's SIP username is "${match.sip_username}". Put it in BOTH username fields ` +
                  '-- most handsets have two (SIP User ID and Authenticate ID), and the extension ' +
                  'usually ends up in the first one.'
                : 'Use the SIP username shown under SIP setup in the portal, in both username fields.');
          } else {
            // "The endpoint exists" was asserted from the *database*, and the
            // database is not the switch. With the generated config unread --
            // no include, or no reload -- Asterisk has no endpoints at all
            // and challenges every REGISTER forever, which looks identical
            // from the log and is not a password problem. Sending somebody to
            // re-copy a password that is already right is a long way to go
            // for nothing.
            bad('Registration refused', `"${who}" was refused ${info.count} time(s): ` +
              `${[...info.reasons].join(', ')}`,
              onSwitch.has(who)
                ? 'The endpoint is loaded on the switch, so this is the password. Copy it again from the ' +
                  'device in the portal -- it is generated and never the same as the extension or the ' +
                  'account name.'
                : 'The switch has no endpoint by that name loaded, so it challenges and can never accept ' +
                  'the answer. See "Endpoints loaded" above -- the password is not the problem yet.');
          }
        }
      }
    }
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
          deliveryFix('pjsip.d', 'sudo asterisk -rx "module reload res_pjsip.so"'));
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
  console.log('\nSkyway <-> Asterisk\n');
  for (const r of results) {
    console.log(`[${mark[r.level]}] ${r.name}${r.detail ? ` -- ${r.detail}` : ''}`);
    // A fix of several steps is given a line each, under the first.
    if (r.fix && r.level !== 'ok') console.log(`           fix: ${r.fix.replace(/\n/g, `\n${' '.repeat(16)}`)}`);
  }
  const bads = results.filter((r) => r.level === 'bad').length;
  const warns = results.filter((r) => r.level === 'warn').length;
  console.log(
    `\n${results.length - bads - warns} working, ${warns} warning(s), ${bads} broken\n`,
  );
  process.exitCode = bads ? 1 : 0;
}
