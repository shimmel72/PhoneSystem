#!/usr/bin/env node
/**
 * Writes the portal's configuration into /etc/asterisk and reloads what
 * changed.
 *
 * Without something like this the portal is a system of record that the
 * switch has never been told about. A new extension saves cleanly, the screen
 * updates, the audit log records it -- and the handset cannot register,
 * because Asterisk is still reading a file written last week. The failure
 * surfaces later and does not look like stale config; it looks like a broken
 * phone.
 *
 * It reads the database directly rather than calling the API. The portal and
 * the switch share a host, so an HTTP round trip would mean storing a
 * platform administrator's password on disk to authenticate against a server
 * on loopback -- a credential that can reach every account on the platform,
 * kept somewhere so a timer can read it. Reading the same tables the API
 * would read is both simpler and less to protect. For a split deployment,
 * fetch the same four endpoints over HTTPS instead; the file layout is
 * identical.
 *
 * What it will not do is decide that nothing changed and skip the reload
 * silently. Every run reports what it wrote and what it reloaded, because the
 * question this script exists to answer -- "is the switch running what the
 * portal says?" -- is one you should be able to answer from a log.
 *
 *   node scripts/sync-asterisk.mjs                 # write and reload
 *   node scripts/sync-asterisk.mjs --dry-run       # show what would change
 *   node scripts/sync-asterisk.mjs --no-reload     # write only
 *   node scripts/sync-asterisk.mjs --reload        # reload even if nothing changed
 *   ASTERISK_ETC=/tmp/etc node scripts/sync-asterisk.mjs --dry-run
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// Who is writing, for the one message that has to say so: a spool the systemd
// sandbox has made read-only is repaired on *this* unit, not the portal's.
process.env.PHONESYSTEM_UNIT ??= 'phonesystem-sync';
process.chdir(path.join(import.meta.dirname, '..', 'server'));
// Resolved against the server directory rather than against wherever this was
// started from. It happens to be the same thing after the chdir above, but
// depending on that is how the API ended up reading a different .env -- and a
// different database -- depending on who launched it.
await import('../server/src/lib/env.js');

const { db } = await import('../server/src/db/index.js');
const {
  renderPjsipConf, renderDialplan, renderFeatures, renderFromPstn, renderOutbound, renderTrunks,
  renderVoicemailConf,
  renderParkingConf,
  wakeableInstalls,
  emergencyRouteAccounts,
} = await import('../server/src/services/asterisk.js');
const { EMERGENCY_ENDPOINT, emergencyRouteVerdict } = await import('../server/src/lib/emergency-route.js');
const { reconcilePins } = await import('../server/src/services/voicemail.js');
const { shellEscapes, execIncludesOn } = await import('../server/src/lib/config-tripwire.js');
const { renderQueuesConf, mayReplaceQueuesConf } = await import('../server/src/services/queue-config.js');
const { renderMusicOnHold, musicOnHoldWithInclude, MOH_FILE } = await import('../server/src/services/media.js');
const { renderProbeDialplan, renderProbePjsip } = await import('../server/src/services/test-calls.js');
const { readConversions } = await import('../server/src/lib/opus.js');
const { rememberConversions } = await import('../server/src/lib/switch-codecs.js');
const { pushStatus } = await import('../server/src/services/push-provider.js');

const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const noReload = args.has('--no-reload') || dryRun;
/**
 * Reload even though nothing here changed.
 *
 * Reloading only what this script rewrote is right for the timer, which runs
 * every minute -- but it makes the sync useless for the one case where the
 * files are already correct and the switch has still not read them. Adding
 * `#include "pjsip.d/*.conf"` to pjsip.conf is exactly that: the portal's
 * files do not change, so the sync writes nothing, reloads nothing and
 * reports "no changes" -- while every endpoint remains absent from the
 * switch. Running it again cannot help, which is not what "run the sync"
 * sounds like.
 */
/**
 * Requests from the portal's Apply button.
 *
 * The portal cannot write /etc/asterisk, so it leaves a file in a spool that
 * a systemd path unit watches, and that unit starts this script. Each
 * request is answered with a result file the portal reads back -- what was
 * written, what was reloaded, and whether the switch accepted it. A request
 * forces the reloads: somebody pressed the button because they want the
 * switch to re-read now, and a reload is graceful either way.
 *
 * Taken before anything else, so the reply describes this run. Not in a dry
 * run, which must not consume a request it will not act on.
 */
const APPLY_SPOOL = process.env.APPLY_SPOOL || '/run/phonesystem/apply';
const requests = dryRun ? [] : takeApplyRequests(APPLY_SPOOL);
// Two kinds of request. The button's says `apply`: somebody pressed it to
// make the switch re-read now, so every module is reloaded whether or not
// its file changed. A save's says `sync` (services/auto-apply.js): write
// what changed and reload only that -- the run the timer would have made,
// made now. Read as "apply" if it says nothing recognisable, which is what
// a portal older than this distinction wrote.
const forceReload = args.has('--reload') || requests.some((r) => r.force);
const quiet = args.has('--quiet');

function takeApplyRequests(spool) {
  let names;
  try {
    names = fs.readdirSync(spool);
  } catch {
    return [];
  }
  const taken = [];
  for (const name of names) {
    const file = path.join(spool, name);
    // A result nobody collected: the portal deletes its own the moment it
    // reads it, so anything older is from a request that timed out.
    if (name.endsWith('.res')) {
      try {
        if (Date.now() - fs.statSync(file).mtimeMs > 5 * 60_000) fs.unlinkSync(file);
      } catch {
        // Gone already.
      }
      continue;
    }
    if (!/^[0-9a-f]{18}\.req$/.test(name)) continue;
    let body = '';
    try {
      body = fs.readFileSync(file, 'utf8');
    } catch {
      // Consumed by a run that overlapped this one; the unlink below says so.
    }
    try {
      fs.unlinkSync(file);
      taken.push({ token: name.slice(0, -4), force: !/^\s*sync\b/i.test(body) });
    } catch {
      // Consumed by a run that overlapped this one.
    }
  }
  return taken;
}

/** One result per request, renamed into place so the portal never reads half of it. */
function answerApplyRequests(result) {
  for (const { token } of requests) {
    const file = path.join(APPLY_SPOOL, `${token}.res`);
    try {
      fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(result)}\n`, { mode: 0o644 });
      fs.renameSync(`${file}.tmp`, file);
    } catch (err) {
      console.error(`  could not answer the portal's apply request: ${err.message}`);
    }
  }
}

const ETC = process.env.ASTERISK_ETC || '/etc/asterisk';
const PJSIP_D = path.join(ETC, 'pjsip.d');
const EXTEN_D = path.join(ETC, 'extensions.d');

const log = (...a) => { if (!quiet) console.log(...a); };

/**
 * Absolute, because this script chdirs into server/ before it gets here -- a
 * relative path would be relative to that rather than to wherever somebody
 * typed the command, and would read as `../scripts/...` from a shell sitting
 * in the repository root. asterisk-doctor.mjs names its own fixes the same way.
 */
const doctorPath = () => `node ${path.join(import.meta.dirname, 'asterisk-doctor.mjs')}`;
const changed = { pjsip: false, dialplan: false, features: false, voicemail: false, parking: false };
let wrote = 0;
let removed = 0;

/**
 * The generated files carry a `; <ISO timestamp>` header, so a byte
 * comparison would call every file changed on every run -- and a reload every
 * minute for no reason is both noise in the log and, for pjsip, a needless
 * churn of the endpoint table. Comparison ignores those lines; the file still
 * gets one, because knowing when a config was generated matters when you are
 * looking at a switch that is behaving oddly.
 */
const meaningful = (text) =>
  text
    .split('\n')
    // Blanked rather than matched against a fixed header, because the
    // renderers do not agree on one -- `; <iso>` in the pjsip and from-pstn
    // files, `; generated <iso>` in the dialplan. Keying on a shape that
    // covers both means a new renderer with a third phrasing does not
    // silently reintroduce a rewrite-and-reload every single run.
    .map((l) => (l.trimStart().startsWith(';') ? l.replace(ISO, '<generated>') : l))
    .join('\n');

const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;

/** Writes only if the content differs. Returns true when it wrote. */
/**
 * Gives a newly written file the ownership of the directory it lives in.
 *
 * This runs as root and writes mode 0640, so without it every generated file
 * lands `root:root` and **Asterisk cannot read any of it**. Asterisk runs as
 * `asterisk`, and 0640 root:root grants that user nothing.
 *
 * The symptom is the worst kind: the files are present, current and correctly
 * included, `#include` matches them, and the switch has no contexts at all --
 * because it opened each one and was refused. Nothing in the portal, the sync
 * output or the file listing suggests a permission problem, and a reload
 * reports success because Asterisk treats an unreadable include as an empty
 * one.
 *
 * The directory is the right thing to copy from rather than a hardcoded
 * `asterisk:asterisk`: distributions disagree (root:asterisk on some, asterisk
 * on others), and matching /etc/asterisk is correct on all of them.
 *
 * Best effort. Not being root is not a reason to fail -- a dry run or a
 * developer pointing ASTERISK_ETC at a scratch directory neither needs nor can
 * do this.
 */
function adoptOwnership(file, dir) {
  try {
    const { uid, gid } = fs.statSync(dir);
    const self = fs.statSync(file);
    if (self.uid === uid && self.gid === gid) return;
    fs.chownSync(file, uid, gid);
  } catch {
    // EPERM when not root, which is the only case that reaches here.
  }
}

/**
 * Files the tripwire refused to write. See lib/config-tripwire.js: anything
 * in a generated file that can run a program, other than the two shapes the
 * generator writes itself, means a value got past a sanitizer -- and the
 * switch keeps the copy it already has rather than load it.
 */
const refusedFiles = [];

function writeIfChanged(file, content, kind) {
  const problems = shellEscapes(content);
  if (problems.length) {
    // Loud, never silenced by --quiet, and non-zero: this is the one failure
    // that must reach somebody, because the cause is a value in the portal
    // that will keep producing it on every run until it is changed.
    console.error(`\n  REFUSED      ${file} -- it would run a program on the switch:`);
    for (const p of problems.slice(0, 10)) console.error(`               ${p}`);
    console.error('               The switch keeps its current copy. Find the value in the portal that put this');
    console.error('               there (the line names it) and change it; the next run writes the file.\n');
    refusedFiles.push(file);
    process.exitCode = 1;
    return false;
  }

  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  if (existing !== null && meaningful(existing) === meaningful(content)) return false;

  if (dryRun) {
    log(`  would write  ${file}${existing === null ? '  (new)' : ''}`);
  } else {
    // Written beside the target and renamed into place. Asterisk may read
    // this directory at any moment, and a rename is atomic where a partial
    // write is a config file that ends halfway through an endpoint.
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, content, { mode: 0o640 });
    adoptOwnership(tmp, path.dirname(file));
    fs.renameSync(tmp, file);
    log(`  wrote        ${file}`);
  }
  changed[kind] = true;
  wrote++;
  return true;
}

// -------------------------------------------------------------- generate ---

if (!dryRun) {
  for (const dir of [PJSIP_D, EXTEN_D]) {
    fs.mkdirSync(dir, { recursive: true });
    // Same reason as the files: a root:root directory Asterisk cannot enter
    // hides every correct file inside it.
    adoptOwnership(dir, ETC);
    // And repair anything an earlier run wrote before this existed. A file
    // that is already correct is left alone; one that is root:root while
    // /etc/asterisk is not is a file the switch has never been able to read,
    // and it would otherwise stay that way until its contents happened to
    // change.
    for (const name of fs.readdirSync(dir)) adoptOwnership(path.join(dir, name), ETC);
  }
  adoptOwnership(path.join(ETC, 'features.conf'), ETC);
  adoptOwnership(path.join(ETC, 'voicemail.conf'), ETC);
  adoptOwnership(path.join(ETC, 'res_parking.conf'), ETC);
}

/**
 * Which codecs the running switch can convert, asked before anything is
 * written because it decides what every phone and trunk is offered
 * (lib/switch-codecs.js). Asked on every run: the answer changes when an
 * add-on is installed, or lost in an upgrade, and nothing else would notice.
 *
 * Only of a switch that says it has finished starting. Half way through, its
 * converters are not all loaded, and opus would be taken off every phone for
 * a minute at each restart. A switch that cannot be asked, or that this run
 * was told to leave alone (--no-reload), leaves the last answer standing.
 */
if (!noReload) {
  try {
    const ask = (cmd) => execFileSync('asterisk', ['-rx', cmd], {
      stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000, encoding: 'utf8',
    });
    const answer = /fully booted/i.test(ask('core waitfullybooted')) ? readConversions(ask('core show translation')) : null;
    if (answer && rememberConversions(answer)) {
      log(`  codecs       the switch ${answer.opus ? 'converts opus, so phones and trunks are offered it' : 'cannot convert opus, so no phone or trunk is offered it'}`);
    }
  } catch {
    // No switch on this host, not running, or too busy to answer.
  }
}

// Cancelled accounts are deliberately included in neither: their endpoints
// should stop registering and their numbers should stop routing. That is the
// point of cancelling, and a stale file on disk would quietly keep the
// service running for an account that is no longer paying for it.
const tenants = db
  .prepare("SELECT id, name, slug FROM tenants WHERE status != 'cancelled' ORDER BY id")
  .all();

log(`\nSkyway -> Asterisk${dryRun ? '  (dry run)' : ''}`);
log(`  ${ETC}, ${tenants.length} account(s)\n`);

/**
 * Accounts whose apps this dialplan will not wake, said out loud.
 *
 * renderMobileWake() writes the wake step only when a push provider is
 * configured in *this process's* environment, and says nothing when it is
 * not -- which is right for a switch with no apps on it and disastrous for
 * one with apps: every call to a mobile line rings out, the portal's own
 * status page reports push as configured (it is, in the portal's process),
 * the settings screen's wake-up test passes (it sends directly), and the one
 * thing that would explain it is the absence of a context in a generated
 * file nobody reads.
 *
 * So the absence is reported here, where it is decided, in the timer's
 * journal. Not silenced by --quiet: a warning that only appears when nobody
 * asked for quiet is a warning that never appears in production.
 */
//
// Counted the way the dialplan counts them -- the apps their lines ring, see
// wakeableInstalls -- rather than every app row on the account. An app on
// Do Not Disturb is not dialled and so not woken, and that is the setting
// working, not a wake step missing.
let unwoken = 0;

for (const t of tenants) {
  writeIfChanged(path.join(PJSIP_D, `tenant-${t.id}.conf`), renderPjsipConf(t.id), 'pjsip');
  const dialplan = renderDialplan(t.id);
  writeIfChanged(path.join(EXTEN_D, `tenant-${t.id}.conf`), dialplan, 'dialplan');

  const installs = wakeableInstalls(t.id);
  if (installs && !dialplan.includes(`[mobwake-${t.id}]`)) {
    unwoken++;
    const status = pushStatus();
    const why = status.trouble.length
      ? status.trouble.join(' ')
      : status.configured
        ? 'MOBILE_WAKE_SECONDS is 0, so the wake is switched off'
        : 'no push provider is configured in this environment (FCM_SERVICE_ACCOUNT / APNS_*), ' +
          `so there is nothing to wake them with -- check server/.env as seen from ${process.cwd()}`;
    console.error(
      `\n  WARNING  ${t.name}: ${installs} mobile app install(s) and no wake step in the dialplan.` +
        `\n           Calls to those lines will ring out while the app is closed.` +
        `\n           ${why}\n`,
    );
  }
}

writeIfChanged(path.join(EXTEN_D, 'from-pstn.conf'), renderFromPstn(), 'dialplan');
// Where every account's outbound calls leave by. Generated for the same
// reason from-pstn is: it names each account's own trunk, so a platform whose
// customers each have one cannot be served by a hand-written file naming one
// endpoint for everybody.
writeIfChanged(path.join(EXTEN_D, 'outbound.conf'), renderOutbound(), 'dialplan');
// The carrier trunks. Written into pjsip.d like any other endpoint, because
// that is what they are -- and because until this existed a trunk was a row in
// the portal that Asterisk had never been told about.
writeIfChanged(path.join(PJSIP_D, 'trunks.conf'), renderTrunks(), 'pjsip');
// The platform's own test calls (services/test-calls.js). Nothing is written
// while every kind is off, unless there is a file to empty.
for (const [dir, kind, render] of [[EXTEN_D, 'dialplan', renderProbeDialplan], [PJSIP_D, 'pjsip', renderProbePjsip]]) {
  const file = path.join(dir, 'portal-probe.conf');
  const text = render();
  if (text || fs.existsSync(file)) writeIfChanged(file, text || '; no test calls are switched on\n', kind);
}
writeIfChanged(path.join(ETC, 'features.conf'), renderFeatures(), 'features');
// The mailboxes. One file for the whole switch rather than one per account,
// because voicemail.conf has no #include of its own -- the account separation
// is the [tenant-<id>] context inside it, which is what VoiceMail() names.
//
// PINs are read back from the spool first. Somebody who changed theirs from a
// handset has it stored beside their mailbox, and rendering without looking
// would write the portal's older PIN back out -- reverting a change that had
// been working since the last time this ran.
let pinsPushed = 0;
{
  const pins = dryRun ? { adopted: 0, pushed: 0 } : reconcilePins();
  pinsPushed = pins.pushed;
  if (pins.adopted) log(`  read back    ${pins.adopted} voicemail PIN(s) changed from a handset`);
  if (pins.pushed) log(`  wrote        ${pins.pushed} voicemail PIN(s) set in the portal`);
  // This sync runs as root, so a spool it cannot write is a real problem and
  // not a permissions gap the next run will make up for. Said once with the
  // reason, rather than once per mailbox -- a hundred identical lines is a
  // wall somebody scrolls past.
  if (pins.failure) {
    log(`  PROBLEM      voicemail PINs are not reaching the switch: ${pins.failure}`);
  }
}
writeIfChanged(path.join(ETC, 'voicemail.conf'), renderVoicemailConf(), 'voicemail');
// The parking lots. Switch-wide for the same reason as voicemail.conf:
// res_parking has no #include, so one file carries every account's lots and
// the separation is the tenant-scoped lot name inside it.
writeIfChanged(path.join(ETC, 'res_parking.conf'), renderParkingConf(), 'parking');
// The accounts' own hold music (services/media.js). Nothing at all is written
// until some account has uploaded one: then the classes go in a file of their
// own, and musiconhold.conf gets one line including it -- the rest of that
// file, the switch's own default class among it, is left exactly as it is.
{
  const generated = renderMusicOnHold();
  const target = path.join(ETC, MOH_FILE);
  if (generated || fs.existsSync(target)) {
    writeIfChanged(target, generated || '; no account has uploaded hold music\n', 'moh');
    const main = path.join(ETC, 'musiconhold.conf');
    let existing = null;
    try {
      existing = fs.readFileSync(main, 'utf8');
    } catch {
      // Absent: written with the stock default class and the include.
    }
    const withInclude = musicOnHoldWithInclude(existing);
    if (withInclude && existing === null) {
      writeIfChanged(main, withInclude, 'moh');
    } else if (withInclude) {
      // The operator's own file, with one fixed line added at the end. Not
      // put through the generated-file check: the lines it would judge are
      // theirs -- a streaming class that runs a player is an ordinary thing
      // to have -- and refusing them would stop the sync on every run.
      if (dryRun) {
        log(`  would add    the include for ${MOH_FILE} to ${main}`);
      } else {
        const tmp = `${main}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, withInclude, { mode: fs.statSync(main).mode & 0o777 });
        adoptOwnership(tmp, ETC);
        fs.renameSync(tmp, main);
        log(`  wrote        ${main}  (added the include for the accounts' own hold music)`);
        wrote++;
      }
      changed.moh = true;
    }
  }
}

// The call queues. Without this file a queue saved in the portal does not
// exist on the switch -- see services/queue-config.js -- so every caller went
// straight to the overflow and no agent's phone ever rang. A queues.conf
// somebody wrote by hand is left exactly as it is and named here, because
// replacing it would delete their queues.
{
  const target = path.join(ETC, 'queues.conf');
  let existing = null;
  try {
    existing = fs.readFileSync(target, 'utf8');
  } catch {
    // Absent: written fresh.
  }
  if (mayReplaceQueuesConf(existing)) {
    writeIfChanged(target, renderQueuesConf(), 'queues');
  } else {
    console.error(
      `\n  WARNING  ${target} has queues in it that were not written by the portal, so it was left alone.` +
        '\n           The portal\'s queues will not exist on the switch until that file is moved aside:' +
        `\n           sudo mv ${target} ${target}.by-hand   and the next sync writes it.\n`,
    );
  }
}

// ------------------------------------------------------------ tone zones ---
//
// Not generated, and not ours: indications.conf is the switch's own, and a
// deployment that has one keeps it, whatever is in it. But a switch without
// one has no tone zones at all, and every handset dial carries Dial's r,
// which generates ringing inband from the default zone once the caller has
// been answered -- by a menu, an announcement. With no zone the core plays
// nothing and logs nothing, so a caller who presses 1 on the IVR hears
// silence until somebody picks up, on a dialplan that is entirely correct.
// The switch starts anyway -- "Can't find indications config file" is one
// warning in a boot log nobody reads -- with zero zones, until told to
// re-read.
//
// So the stock file ships with the deployment and is written only when
// absent. The doctor reports the state; this is what repairs it.
let indicationsInstalled = false;
{
  const target = path.join(ETC, 'indications.conf');
  const shipped = path.join(import.meta.dirname, '..', 'deploy', 'asterisk', 'indications.conf');
  if (!fs.existsSync(target) && fs.existsSync(shipped)) {
    if (dryRun) {
      log(`  would write  ${target}  (missing: no tone zones, so no ringback once a caller is answered)`);
    } else {
      writeIfChanged(target, fs.readFileSync(shipped, 'utf8'), 'indications');
      log('               the switch had no tone zones; installed the stock file (country=us)');
      indicationsInstalled = true;
    }
  }
}

// --------------------------------------------------------- paging bridge ---
//
// The same shape as the tone zones, for the same reason. Page() is a
// conference: app_page looks the ConfBridge application up before it dials
// anything and gives up on the spot if it is not registered -- so a page
// answers the caller and hangs up in the same second, with one warning in
// the log ("There is no ConfBridge application available!") and nothing on
// any handset. And ConfBridge is not registered whenever confbridge.conf is
// not there: app_confbridge reads it at load and declines without it. A
// switch built from source without `make samples` has no such file.
//
// Installed only when absent -- a switch that has one keeps it -- and then
// the module is loaded, because it declined at boot and a reload of a module
// that is not running does nothing.
let confbridgeInstalled = false;
{
  const target = path.join(ETC, 'confbridge.conf');
  const shipped = path.join(import.meta.dirname, '..', 'deploy', 'asterisk', 'confbridge.conf');
  if (!fs.existsSync(target) && fs.existsSync(shipped)) {
    if (dryRun) {
      log(`  would write  ${target}  (missing: app_confbridge cannot load, so a page hangs up at once)`);
    } else {
      writeIfChanged(target, fs.readFileSync(shipped, 'utf8'), 'confbridge');
      log('               the switch had no confbridge.conf; installed the profiles Page() needs');
      confbridgeInstalled = true;
    }
  }
}

// -------------------------------------------------------- the read class ---
//
// `user` in the portal account's read= line is what decides whether the
// portal is sent a UserEvent, and the manager.conf this platform shipped for
// years did not grant it. Asterisk does not refuse a login that lacks a
// class, and there is no way to ask for an event and be told no: they simply
// never arrive. So every PushWake the dialplan raises -- the whole of how a
// closed app is told about a call -- went into the switch and came out
// nowhere, while the provider, the token, the dialplan and the portal all
// checked out one by one. CallQuality and OutboundCeiling go the same way.
//
// Not generated, because the file holds the AMI secret and that is the
// operator's: copying the shipped one over it would replace a working
// credential with CHANGE-ME. So the one line that must change is rewritten in
// place and the rest of the file is left byte for byte.
let managerRepaired = false;
let managerStale = false;
{
  const target = path.join(ETC, 'manager.conf');
  const amiUser = process.env.AMI_USER || 'portal';
  let text = null;
  try {
    text = fs.readFileSync(target, 'utf8');
  } catch {
    // Missing or unreadable. A switch with no manager.conf has no AMI account
    // at all -- a bigger fault than this one, and not one to be repaired by
    // inventing a secret. The doctor reports it and names the file to copy.
  }

  const quoted = amiUser.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // The account's own block: its header through to the next one, or the end.
  const block = text && new RegExp(`^\\[${quoted}\\][^\\S\\n]*$[\\s\\S]*?(?=^\\[|(?![\\s\\S]))`, 'm').exec(text);
  // read=, split from any trailing `; comment`, which manager.conf allows.
  const READ = /^([^\S\n]*read[^\S\n]*=[^\S\n]*)([^;\n]*?)([^\S\n]*;[^\n]*)?$/im;
  const line = block && READ.exec(block[0]);
  const classes = line ? line[2].split(',').map((c) => c.trim().toLowerCase()).filter(Boolean) : [];

  // `agent` as well, for the same reason: it is the class app_queue's events
  // are sent under -- a caller joining a queue, an agent answering, a pause --
  // and without it the queue reports and the wallboard hear nothing.
  const missing = classes.includes('all') ? [] : ['user', 'agent'].filter((c) => !classes.includes(c));
  if (line && missing.length) {
    const repaired =
      text.slice(0, block.index) +
      block[0].replace(READ, (_m, lead, value, comment) => `${lead}${value.trimEnd()},${missing.join(',')}${comment ?? ''}`) +
      text.slice(block.index + block[0].length);

    if (dryRun) {
      log(`  would write  ${target}  ([${amiUser}] read= lacks "${missing.join('", "')}": mobile apps are not woken and queue reports stay empty)`);
    } else {
      // Atomic, like every other file here, and keeping the mode it already
      // had: this one holds a password and is not ours to widen.
      const tmp = `${target}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, repaired, { mode: fs.statSync(target).mode & 0o777 });
      adoptOwnership(tmp, ETC);
      fs.renameSync(tmp, target);
      log(`  wrote        ${target}  (added "${missing.join('", "')}" to [${amiUser}] read=; mobile app wake-ups and queue reports need them)`);
      managerRepaired = true;
      wrote++;
    }
  } else if (line) {
    /*
     * The file grants it. Whether the switch has read the file is a separate
     * fact, and the one this kept coming back to: manager.conf is read at
     * boot and at `manager reload` and on no other occasion, so a line
     * corrected by hand sits right on disk while every session Asterisk
     * accepts is granted what it loaded last time. The doctor names the
     * reload. Nobody ran it. A root oneshot with the control socket, once a
     * minute, is the one thing on the box that can -- and the file is the
     * only thing an operator should ever have had to get right.
     */
    try {
      const shown = execFileSync('asterisk', ['-rx', `manager show user ${amiUser}`], {
        stdio: 'pipe',
        timeout: 15_000,
        encoding: 'utf8',
      });
      const loaded = /^\s*read\s*perm\s*:\s*(.*)$/im.exec(shown)?.[1];
      if (loaded !== undefined) {
        const have = loaded.split(',').map((c) => c.trim().toLowerCase()).filter(Boolean);
        if (!have.includes('all') && (!have.includes('user') || !have.includes('agent'))) {
          managerStale = true;
          log(`  stale        ${target}  (grants "user" and "agent" to [${amiUser}]; the running switch has not read it)`);
        }
      }
    } catch {
      // No switch to ask from here. The doctor reports it.
    }
  }
}

// ----------------------------------------------------------------- prune ---

/**
 * Files for accounts that no longer exist, or are cancelled.
 *
 * Leaving them is not untidy, it is a live service: the endpoints in a
 * deleted account's pjsip file keep registering and its dialplan keeps
 * answering, on a switch whose owner believes the account is gone.
 */
const keep = new Set(tenants.map((t) => `tenant-${t.id}.conf`));
for (const dir of [PJSIP_D, EXTEN_D]) {
  if (!fs.existsSync(dir)) continue;
  for (const name of fs.readdirSync(dir)) {
    if (!/^tenant-\d+\.conf$/.test(name) || keep.has(name)) continue;
    const file = path.join(dir, name);
    if (dryRun) {
      log(`  would remove ${file}  (account gone or cancelled)`);
    } else {
      fs.unlinkSync(file);
      log(`  removed      ${file}  (account gone or cancelled)`);
    }
    changed[dir === PJSIP_D ? 'pjsip' : 'dialplan'] = true;
    removed++;
  }
}

// ---------------------------------------------------------------- reload ---

/**
 * Reload only what changed.
 *
 * `core reload` would be one line and is the wrong instruction: it reloads
 * every module including the SIP stack, which on a busy switch is disruptive
 * for a change that touched one account's dialplan.
 */
const reloads = [];
if (changed.pjsip || forceReload) reloads.push('module reload res_pjsip.so');
if (changed.dialplan || forceReload) reloads.push('dialplan reload');
if (changed.features || forceReload) reloads.push('module reload features');
// `voicemail reload` is not a command; the module is app_voicemail.so and
// reloading it is what re-reads the mailboxes. Getting this wrong is quiet:
// the file is written, the sync reports success, and the switch keeps the
// mailbox list it loaded at boot -- so a new extension's voicemail does not
// exist until somebody restarts Asterisk.
// Also when a PIN was pushed into the spool with the file otherwise unchanged.
// app_voicemail reads secret.conf once, while it loads voicemail.conf, and
// keeps the PIN in memory from then on -- so a file written and not re-read is
// a PIN that exists on disk and is refused on the phone.
if (changed.voicemail || pinsPushed || forceReload) reloads.push('module reload app_voicemail.so');
// Same trap as voicemail: there is no `parking reload`. The module is
// res_parking.so, and reloading anything else leaves the switch running the
// lots it loaded at boot -- so a newly created parking lot does not exist
// until somebody restarts Asterisk.
if (changed.parking || forceReload) reloads.push('module reload res_parking.so');
// app_queue re-reads queues.conf on its own reload, and keeps each agent's
// pause through it.
if (changed.queues || forceReload) reloads.push('module reload app_queue.so');
// Hold music re-reads its classes on its own reload. Not forced by the Apply
// button when nothing was ever written, so a switch with no uploads is left
// exactly as it was.
if (changed.moh) reloads.push('module reload res_musiconhold.so');
// Asterisk 21 and later read the file in the core `indications` module, which
// is reloaded by name; before that it was res_indications.so, which declined
// to load without the file and so has to be loaded rather than reloaded. The
// loop below tries the modern spelling and falls back to the old ones.
if (indicationsInstalled) reloads.push('module reload indications');
// Loaded, not reloaded: it declined at boot without the file. And app_page
// after it, because app_page *requires* app_confbridge -- the loader refused
// it at the same boot for want of its dependency, so the customer's log
// says "No application 'Page'" rather than anything about ConfBridge, and
// loading app_confbridge alone leaves that exactly as it was. On a switch
// where either is running after all, the loop below turns the load into a
// reload so the file just written is the one in force.
if (confbridgeInstalled) reloads.push('module load app_confbridge.so', 'module load app_page.so');
// Re-reads the manager accounts and the classes each is granted. Without it a
// repaired read= line sits on disk being correct while the portal keeps the
// session it logged in on, with the permissions it held then -- so the fix
// lands at the next Asterisk restart, which on a switch nobody restarts is
// never. The portal's own session is dropped by the reload and reconnects.
if (managerRepaired || managerStale) reloads.push('manager reload');

// SELinux, on the hosts that have it. A file created fresh in /etc/asterisk
// normally inherits the directory's label, so this is belt and braces -- but
// the failure it covers is the same silent one as the ownership above: the
// switch opens the file, is refused, and loads nothing.
//
// Only when something was actually written, because this otherwise runs every
// minute forever for no reason.
if (unwoken) {
  console.error(
    `  ${unwoken} account(s) have mobile apps this dialplan cannot wake -- see the WARNING lines above.`,
  );
}

if (wrote && !dryRun) {
  try {
    execFileSync('restorecon', ['-RF', PJSIP_D, EXTEN_D], { stdio: 'ignore', timeout: 15_000 });
  } catch {
    // No SELinux, or no restorecon. Neither is a problem.
  }
}

/** What each reload answered, for the log and for the portal's request. */
const reloadResults = [];

if (!wrote && !removed && !forceReload) {
  log('  no changes');
  // "No changes" answers a question nobody asked.
  //
  // Somebody runs this because the switch is behaving wrongly, and the reply
  // they get is that the files are fine -- which is true, and is not what they
  // wanted to know. The files being correct and the switch having read them
  // are different facts, and this script only ever knew the first: a missing
  // `#include` leaves every generated file on disk, byte-perfect, and loaded
  // by nothing. See the note on --reload above.
  //
  // So the one case where this output is misleading gets a sentence, rather
  // than leaving somebody to conclude the sync is broken and go and debug a
  // unit that is working perfectly.
  log('  If the switch is still wrong, the files are not the problem -- it may not have read');
  log(`  them at all. ${doctorPath()} checks that, and`);
  log('  --reload makes the switch re-read them whether or not anything changed.\n');
  // Nothing was written, and whether 911 has a road is still asked: it is a
  // fact about the switch, not about this run. See reportEmergencyRoute.
  if (!noReload) reportEmergencyRoute({ standing: true });
} else if (noReload) {
  log(`\n  ${wrote} written, ${removed} removed`);
  if (reloads.length) log(`  not reloading: ${reloads.join(', ')}\n`);
} else {
  log('');
  for (const cmd of reloads) {
    try {
      let out = execFileSync('asterisk', ['-rx', cmd], {
        stdio: 'pipe',
        timeout: 15_000,
        encoding: 'utf8',
      });
      // The tone zones, on a switch older than 21: no core module by that
      // name, but a res_indications.so that declined to load without the
      // file and now can -- and if it is loaded after all, a reload.
      if (cmd === 'module reload indications' && /no such module|not found|unable/i.test(out)) {
        for (const older of ['module load res_indications.so', 'module reload res_indications.so']) {
          out = execFileSync('asterisk', ['-rx', older], { stdio: 'pipe', timeout: 15_000, encoding: 'utf8' });
          if (!/no such module|not found|unable to load/i.test(out)) break;
        }
      }
      // The paging bridge: loaded because it declined at boot without its
      // file. A switch on which it is running after all answers "already
      // loaded and running" -- and "Unable to load module", on stdout, exit
      // 0 -- which is not a failure but a module that has not read the file
      // just written; a reload makes it. Anything else that could not load
      // is a module that was not built, and that is a failure to report.
      const paging = /^module load (app_confbridge|app_page)\.so$/.exec(cmd);
      if (paging && /already loaded/i.test(out)) {
        out = execFileSync('asterisk', ['-rx', `module reload ${paging[1]}.so`], { stdio: 'pipe', timeout: 15_000, encoding: 'utf8' });
      } else if (paging && /unable to load/i.test(out)) {
        throw new Error(`${paging[1]}.so could not be loaded -- was it built? (enable ${paging[1]} in menuselect)`);
      }
      // `asterisk -rx` exits 0 whatever it thinks of the command, including
      // for one that does not exist -- so the exit status is not the answer
      // and the output has to be read. This was hiding a real failure: the
      // SIP reload was spelled `pjsip reload`, which is not an Asterisk
      // command, so every device change wrote a correct file and left the
      // switch running the old endpoints until somebody restarted it.
      // And a module that refused what it was given. Asterisk answers
      //
      //   The module 'res_parking.so' reported a reload failure
      //
      // on stdout, with exit status 0, and carries on running whatever it
      // loaded last. So the sync wrote a new file, printed "reloaded", exited
      // 0 -- and the switch kept the old configuration. That is how an invalid
      // res_parking.conf went unnoticed until the next Asterisk restart, when
      // the module stopped loading at all and parking died across the
      // platform with nothing anywhere reporting a change.
      if (/No such command|Command .* not found|reported a reload failure/i.test(out)) {
        throw new Error(out.trim().split('\n')[0]);
      }
      log(`  reloaded     ${cmd}`);
      reloadResults.push({ command: cmd, ok: true, detail: out.trim().split('\n')[0].slice(0, 200) });
    } catch (err) {
      // Loud and non-zero. A sync that wrote new configuration and failed to
      // reload has left the switch running the old one, and reporting success
      // there is how a change is believed live for a week.
      const detail = (err.stderr?.toString().trim() || err.message).slice(0, 200);
      console.error(`  FAILED       ${cmd}: ${detail}`);
      reloadResults.push({ command: cmd, ok: false, detail });
      process.exitCode = 1;
    }
  }
  log(`\n  ${wrote} written, ${removed} removed, ${reloads.length} reload(s)\n`);
  reportEmergencyRoute({ settling: reloads.includes('module reload res_pjsip.so') });
}

/**
 * Whether 911 has a road off the switch, asked of the switch as it is
 * running now.
 *
 * The files this script writes name the endpoints a 911 call is offered to,
 * and writing them says nothing about whether the switch has those endpoints.
 * On the first production server it had neither the one the entry named nor
 * anything saying so: the sync reported every file written and every reload
 * done, and every 911 call failed. This is the place update.sh prints, so it
 * is said here -- loudly, and not silenced by --quiet, for the reason the
 * push warning above is not.
 *
 * Asked on every run, changed or not, and the doctor asks the same question
 * whenever it is run (lib/emergency-route.js decides both). It was first
 * asked only on a run that reloaded something, which is the one run nobody
 * is certain to read: the timer fires every minute, so after an update the
 * run that wrote the new dialplan is as likely to be the timer's as
 * update.sh's own -- and update.sh then printed "no changes" and not a word
 * about 911, and no later run said it again. An account whose 911 calls
 * cannot leave the switch is a standing fault, not news about one run, so it
 * is said for as long as it is true, as the push warning above is.
 *
 * The same question covers the 911 companion each account's trunk is given
 * (trunk-<id>-e911, the endpoint a registered phone's call is placed
 * through): one that is not on the switch after a reload is a warning,
 * because those calls then go by the trunk itself in the form the carrier
 * refused before.
 *
 * On an unchanged run (`standing`) only that fault is printed. A switch on
 * which every account has a road says so once, when it is reloaded, and is
 * not repeated into the journal every minute.
 *
 * A carrier that is merely not answering yet is not reported straight after
 * the SIP stack was reloaded (`settling`) -- its first qualify may not have
 * come back.
 *
 * It changes nothing and fails nothing: two questions the switch answers by
 * reading, like the `manager show user` every run already asks. A switch
 * that does not answer is passed over in silence, and so is any fault in
 * asking it: the configuration has been written and reloaded either way, and
 * that result must not be turned into a failure by a check.
 */
function reportEmergencyRoute({ settling = false, standing = false } = {}) {
  try {
    const ask = (cmd) => execFileSync('asterisk', ['-rx', cmd], {
      stdio: ['ignore', 'pipe', 'ignore'],
      // A switch too busy to answer a question in a few seconds is not kept
      // waiting on, every minute, by a run that has nothing else to do.
      timeout: standing ? 5_000 : 15_000,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
    const listing = ask('pjsip list endpoints');
    const verdict = emergencyRouteVerdict(emergencyRouteAccounts(), {
      listing,
      detail: /Endpoint:\s+<Endpoint/.test(listing) ? ask(`pjsip show endpoint ${EMERGENCY_ENDPOINT}`) : '',
      settling,
    });
    if (verdict.level === 'bad' || (verdict.level === 'warn' && !standing)) {
      console.error(
        `\n  WARNING  ${verdict.headline}` +
          (verdict.detail ? `\n           ${verdict.detail}.` : '') +
          `\n           ${verdict.fix}` +
          `\n           ${doctorPath()} says the same in full.\n`,
      );
    } else if (verdict.level === 'ok' && !standing) {
      log(`  911          ${verdict.headline}.`);
      if (verdict.detail) log(`               ${verdict.detail}.\n`);
    }
  } catch {
    // No switch on this host, or it would not answer. Nothing to say here.
  }
}

// `#exec` in any file Asterisk reads runs a program at load, and it only
// works when asterisk.conf turns it on. Nothing this platform generates needs
// it, and with it on, the tripwire above is the only thing between a stray
// line and a program run as the switch -- so it is said every run until it is
// off. Not silenced by --quiet, for the reason the push warning is not.
try {
  if (execIncludesOn(fs.readFileSync(path.join(ETC, 'asterisk.conf'), 'utf8'))) {
    console.error(
      `\n  WARNING  execincludes is on in ${path.join(ETC, 'asterisk.conf')}: any #exec line in any file the` +
        '\n           switch reads runs a program when it is loaded. Nothing here needs it -- set it to no.\n',
    );
  }
} catch {
  // No asterisk.conf here (a scratch ASTERISK_ETC), or not readable: nothing to say.
}

answerApplyRequests({
  ok: process.exitCode !== 1,
  wrote,
  removed,
  refused: refusedFiles,
  reloads: reloadResults,
  // Written but not reloaded is a state the portal has to be able to say.
  skipped_reloads: noReload ? reloads : [],
  at: new Date().toISOString(),
});
