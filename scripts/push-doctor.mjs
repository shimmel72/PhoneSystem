#!/usr/bin/env node
/**
 * Why the app did not ring.
 *
 *   sudo node scripts/push-doctor.mjs             every line with an app on it
 *   sudo node scripts/push-doctor.mjs 1001        one line
 *   sudo node scripts/push-doctor.mjs 1001 --wake and actually send one
 *
 * ---------------------------------------------------------------------------
 * Why this exists
 *
 * Waking a suspended app is a chain of six things, and five of them fail
 * silently. The credential is unreadable in the environment the *sync* runs
 * in, so the dialplan is generated without a wake step -- while the portal's
 * own status page, running with a different working directory, reports push as
 * configured. The AMI login is not granted the `user` read class, so the
 * UserEvent the dialplan raises never arrives, and Asterisk does not refuse
 * the login or log the drop. The call reaches the line through a ring group,
 * whose Gosub was generated before the group had an app in it. The token was
 * retired by Apple or Google a week ago. Every one of those looks identical
 * from a handset: the caller hears ringing, nobody's phone lights up, and
 * there is nothing in any log that says why.
 *
 * So this walks the whole chain in order and stops being confident at the
 * first link that is broken.
 * ---------------------------------------------------------------------------
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireDatabase } from './lib/require-db.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.join(here, '..', 'server');
const envFile = path.join(serverDir, '.env');
const dotenv = await import('dotenv');
if (fs.existsSync(envFile)) dotenv.config({ path: envFile });

/**
 * What the portal *service* has in its environment, beyond server/.env.
 *
 * A deployment configured through the unit -- Environment= lines, or an
 * EnvironmentFile= somewhere under /etc -- is legitimate and common, and a
 * script that reads only server/.env then reports the portal as simulated
 * while it is taking real calls. So the unit is asked, and anything it has
 * that the file did not is taken. The file still wins where both say
 * something: it is what the code reads first too.
 */
function serviceEnvironment(unit) {
  const found = {};
  let shown = '';
  try {
    shown = execFileSync('systemctl', ['show', unit, '-p', 'Environment', '-p', 'EnvironmentFiles'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return found;
  }
  for (const line of shown.split('\n')) {
    if (line.startsWith('EnvironmentFiles=')) {
      // "EnvironmentFiles=/etc/phonesystem/env (ignore_errors=no)"
      const file = line.slice('EnvironmentFiles='.length).split(' ')[0].replace(/^-/, '');
      try {
        Object.assign(found, dotenv.parse(fs.readFileSync(file, 'utf8')));
      } catch {
        // Unreadable from here; whatever it holds stays unknown.
      }
    } else if (line.startsWith('Environment=')) {
      for (const pair of line.slice('Environment='.length).split(' ')) {
        const at = pair.indexOf('=');
        if (at > 0) found[pair.slice(0, at)] = pair.slice(at + 1).replace(/^"|"$/g, '');
      }
    }
  }
  return found;
}
const PORTAL_UNIT = process.env.PHONESYSTEM_PORTAL_UNIT || 'phonesystem';
const fromUnit = serviceEnvironment(PORTAL_UNIT);
for (const [k, v] of Object.entries(fromUnit)) process.env[k] ??= v;
requireDatabase({ serverDir, envFile, what: 'Diagnosing app wake-ups' });

const argv = process.argv.slice(2);
// --call goes one step further than --wake: once the handset has registered,
// the switch is asked to ring it, as a real call would.
const placeCall = argv.includes('--call');
const sendWake = argv.includes('--wake') || placeCall;
const wanted = argv.filter((a) => !a.startsWith('--'))[0] ?? null;

const ETC = process.env.ASTERISK_ETC || '/etc/asterisk';

const { db, hasColumn } = await import(path.join(serverDir, 'src', 'db', 'index.js'));
const { pushStatus, wakeInstalls, explainPushError } = await import(
  path.join(serverDir, 'src', 'services', 'push-provider.js')
);
const { renderDialplan, wakeableInstalls } = await import(path.join(serverDir, 'src', 'services', 'asterisk.js'));
const { ringPlan, describeDevices } = await import(path.join(serverDir, 'src', 'lib', 'ring-set.js'));

let broken = 0;
const ok = (what, detail) => console.log(`  ok    ${what}${detail ? ` -- ${detail}` : ''}`);
const warn = (what, detail) => console.log(`  warn  ${what}${detail ? ` -- ${detail}` : ''}`);
const bad = (what, detail, fix) => {
  broken++;
  console.log(`  BAD   ${what}${detail ? ` -- ${detail}` : ''}`);
  if (fix) console.log(`        fix: ${fix}`);
};
const head = (title) => console.log(`\n${title}\n${'-'.repeat(title.length)}`);

/* ------------------------------------------------- 1. is there a provider -- */

head('1. The provider, in this process');

const status = pushStatus();
console.log(`  reading ${envFile}`);
console.log(`  working directory ${process.cwd()}`);
if (status.ios) ok('iOS', status.ios);
if (status.android) ok('Android', status.android);
for (const t of status.trouble) bad('credential', t);
if (!status.configured && !status.trouble.length) {
  bad(
    'no push provider is configured',
    'neither FCM_SERVICE_ACCOUNT nor the APNS_* set is present in this environment',
    `set them in ${envFile}. A relative path is resolved against that file's own directory.`,
  );
}

// The number that decides whether the wake is generated at all, read the same
// way the renderer reads it.
const wakeSeconds = Math.max(0, Number(process.env.MOBILE_WAKE_SECONDS ?? 8));
if (wakeSeconds <= 0) {
  bad(
    'MOBILE_WAKE_SECONDS is 0',
    'the wake is switched off, so no dialplan carries one',
    `set MOBILE_WAKE_SECONDS=8 in ${envFile}`,
  );
} else {
  ok('MOBILE_WAKE_SECONDS', `${wakeSeconds}s`);
}

// The zone the switch's clock is taken to be in. Asterisk writes a call's
// start time in its own local zone and the portal moves it to UTC from here;
// a switch in a different zone from the portal is SWITCH_TIMEZONE's to say.
{
  const { switchZone } = await import('../server/src/lib/switch-time.js');
  ok(
    'switch clock',
    `${switchZone()} -- call times are converted from it to UTC` +
      (process.env.SWITCH_TIMEZONE ? ' (SWITCH_TIMEZONE)' : `; set SWITCH_TIMEZONE in ${envFile} if the switch's clock is in another zone`),
  );
}

/* --------------------------------------------------------- 2. the installs -- */

head('2. The installs');

const lines = db
  .prepare(
    `SELECT e.id, e.number, e.display_name, e.tenant_id, t.name AS tenant
       FROM extensions e
       JOIN tenants t ON t.id = e.tenant_id
      WHERE e.status = 'active'
        AND EXISTS (SELECT 1 FROM devices d
                     WHERE d.extension_id = e.id AND d.kind = 'mobile' AND d.status = 'active')
        ${wanted ? 'AND e.number = ?' : ''}
      ORDER BY e.tenant_id, e.number`,
  )
  .all(...(wanted ? [String(wanted)] : []));

if (!lines.length) {
  bad(
    wanted ? `no line numbered ${wanted} has a mobile app on it` : 'no line on this platform has a mobile app on it',
    'nothing to wake',
    'sign in on the app; the install registers itself as a device on the line',
  );
  console.log('');
  process.exit(1);
}

const installsOf = db.prepare(
  `SELECT d.id, d.label, d.sip_username, d.install_id, d.app_seen_at, d.user_id,
          u.status AS holder_status
     FROM devices d
     LEFT JOIN users u ON u.id = d.user_id
    WHERE d.extension_id = ? AND d.kind = 'mobile' AND d.status = 'active'
    ORDER BY d.id`,
);
const lineHandling = db.prepare('SELECT dnd, call_forward FROM extensions WHERE id = ?');
/**
 * The endpoint name each woken app should come back on.
 *
 * renderPjsipConf names an endpoint and its AOR after the device's
 * sip_username, so this is what to look for in pjsip's contacts once a wake
 * has gone out -- and the thing section 5 could only ask somebody to go and
 * check by hand.
 */
const appEndpoints = new Set();
/** The token behind each of those endpoints, for the receipt it may send back. */
const appTokenIds = new Map();
/** The build each endpoint reported, to tell an old app from a silent one. */
const appBuilds = new Map();
/** When the wake went out, so a contact's arrival can be timed against it. */
let wakeSentAt = 0;

// Columns the portal adds when it starts. Run straight after a git pull and
// before the restart, the doctor met a database without them and stopped at
// "no such column" -- at exactly the moment somebody was trying to find out
// why a phone does not ring.
const col = (name) => (hasColumn('push_tokens', name) ? name : `NULL AS ${name}`);
const tokensOf = db.prepare(
  `SELECT id, platform, voip, status, last_error, last_push_at, updated_at, app_version,
          ${col('last_wake_missed_at')}, last_wake_reported_at, ${col('confirmed_at')}
     FROM push_tokens WHERE device_id = ? ORDER BY id`,
);
/** The far end's words, then what they mean, for a fix line. */
const meaning = (message) => explainPushError(message);

for (const line of lines) {
  console.log(`\n  ${line.tenant} / ${line.number} ${line.display_name || ''}`.trimEnd());
  // What the line rings, before a word about tokens. Every phone on it, but
  // an app whose own Do Not Disturb is on: the line neither dials nor wakes
  // that one. See ringable() in lib/ring-set.js. Said here because it is the
  // one answer a push doctor would otherwise never reach -- every link below
  // it can be sound.
  const plan = ringPlan(line.tenant_id, line.number);
  const ringsApp = plan.rings.some((d) => d.kind === 'mobile');
  // Ahead of the ring plan, because both send a call past it: do-not-disturb
  // goes straight to the mailbox and a forward dials out, and neither the
  // wake nor the Dial is ever reached.
  const handling = lineHandling.get(line.id);
  if (handling?.dnd) {
    bad(`${line.number} is on do not disturb`, 'every call goes straight to voicemail, so nothing on the line rings',
      "turn it off on the portal's Extensions page -- the app's own Do Not Disturb silences only that phone");
  }
  if (handling?.call_forward) {
    bad(`${line.number} forwards every call to ${handling.call_forward}`, 'nothing on the line rings',
      'clear the forward in the app (Settings > Call forwarding) or on the Extensions page');
  }
  (ringsApp ? ok : warn)(
    `${line.number} rings ${describeDevices(plan.rings)}`,
    plan.quiet.length
      ? `${describeDevices(plan.quiet)} stay${plan.quiet.length === 1 ? 's' : ''} quiet`
      : 'nothing else is on the line',
  );
  for (const install of installsOf.all(line.id)) {
    const tokens = tokensOf.all(install.id);
    const self = plan.all.find((d) => d.id === install.id);
    // Held by nobody: the login it was signed in as was deleted, or moved to
    // the staff table at an upgrade. The app's requests were refused until
    // this portal learned to bind such an install to whoever signs in on it.
    if (install.user_id == null) {
      bad(
        `${install.label || install.sip_username}: held by no login`,
        'the login it signed in as was deleted or moved to the staff table, so the app cannot hand over its push token',
        'open the app on the handset: its next request binds the install to the login it is signed in as. ' +
          'If it shows a sign-in screen, sign in with the customer account login',
      );
    } else if (!self && install.holder_status && install.holder_status !== 'active') {
      bad(
        `${install.label || install.sip_username}: held by a login that is ${install.holder_status}`,
        'a device held by a login without service never rings',
        'switch the login back on under Users, or sign the app in as the person who has the line',
      );
    }
    // Quiet on purpose, and said so: the person turned it on, and may have
    // forgotten. Not a broken link, so not BAD -- but the first thing to
    // read when this phone does not ring.
    if (self && !plan.rings.includes(self)) {
      warn(
        `${install.label || install.sip_username}: Do Not Disturb is on for this phone, so ${line.number} does not ring it`,
        plan.rings.length ? `${describeDevices(plan.rings)} still ring${plan.rings.length === 1 ? 's' : ''}` : 'nothing else on the line rings, so callers go to voicemail',
      );
      console.log('        fix: tap the moon at the top of any screen in the app to turn it off; the switch reads it within a minute');
    }
    const seen = install.app_seen_at ? `last opened ${install.app_seen_at}` : 'never opened the app';
    if (!tokens.length) {
      bad(
        `${install.label || install.sip_username}: no push token`,
        seen,
        'open the app and sign in -- it registers its token on the way. On iOS a token ' +
          'only exists at all in a build signed with the push entitlement.',
      );
      continue;
    }
    for (const t of tokens) {
      // The build as well as the platform. Two APKs a day carry the same
      // version, and which of them a handset is running is the first question
      // when a closed one does not ring -- and the one that was being answered
      // by asking. The app sends it with the token, from the commit it was
      // built at.
      const what =
        `${install.label || install.sip_username}: ${t.platform}${t.voip ? ' voip' : ''}` +
        (t.app_version ? ` (${t.app_version})` : ' (build unknown -- an older app)');
      const when = t.last_push_at ? `last used ${t.last_push_at}` : 'never used';
      // A wake the switch sent and waited out with nothing coming back, more
      // recently than the app last reported on one. The phone's own trace
      // cannot show this -- the app never ran -- so it is said here, before
      // the token is called healthy.
      if (
        t.last_wake_missed_at &&
        (!t.last_wake_reported_at || t.last_wake_missed_at > t.last_wake_reported_at)
      ) {
        warn(
          `${what}: the switch woke this phone at ${t.last_wake_missed_at} UTC and no app registered`,
          'Google took the push and the switch waited its whole window; a phone that has been idle ' +
            'for a day or two is usually one Android, or the phone maker\'s own power manager, has put to sleep',
          );
        console.log(
          '        fix: on the handset, Settings > Background calls says which switch to change; the ' +
            'app\'s own Settings screen names the maker\'s step',
        );
      }
      if (t.status !== 'active') {
        bad(`${what} was retired`, `${t.last_error || 'no reason recorded'} (${when})`,
          meaning(t.last_error) ??
            'open the app once on the handset -- it registers a fresh token on every launch, and ' +
              'again whenever the system rotates it while it is running');
      } else {
        // Still a token the switch will push to, whatever the last attempt
        // did, so it is still an endpoint worth watching for after a wake.
        // Keyed off the error and this skipped exactly the handset whose
        // previous push failed -- the one most worth watching.
        // Not an app on Do Not Disturb: the wake leaves it alone on purpose,
        // so watching for it to register would call a quiet phone a failure.
        if (!self || plan.rings.includes(self)) {
          appEndpoints.add(install.sip_username);
          appTokenIds.set(install.sip_username, t.id);
          appBuilds.set(install.sip_username, t.app_version || '');
        }
        // How long since the app itself last handed the token over. The app
        // does so at every launch, when the system rotates the token while it
        // runs, and once a day while it is used -- so days of silence mean a
        // phone that has not opened the app in days. Google retires a token
        // the app no longer holds, and the first push after that is refused.
        const confirmed = t.confirmed_at ? Date.parse(`${t.confirmed_at.replace(' ', 'T')}Z`) : NaN;
        const idleDays = Number.isFinite(confirmed) ? (Date.now() - confirmed) / 86_400_000 : null;
        if (idleDays != null && idleDays >= 3) {
          warn(
            `${what}: the app last confirmed this token ${Math.floor(idleDays)} day(s) ago`,
            'it has not been opened since; if the phone was reinstalled, restored or had its data ' +
              'cleared in between, Google has retired the token and the next push will say so here',
          );
        }
        if (t.last_error) {
          // A failing push is not a warning: every wake-up to this phone is
          // going nowhere until it is fixed.
          bad(`${what}: pushes to it are failing`, `last error: ${t.last_error} (${when})`, meaning(t.last_error) ?? undefined);
        } else ok(what, idleDays == null ? when : `${when}; confirmed by the app ${t.confirmed_at} UTC`);
      }
    }
  }
}

/*
 * What the portal itself did, from its own journal.
 *
 * The portal logs one line for every push that got through and one for
 * every push that failed. Nothing else answers the question somebody asks
 * when a phone has not been woken in weeks: did the phone system try, and
 * what did Google say? No line at all means nothing asked -- the switch
 * never raised a wake, the portal never heard it, or the line does not ring
 * the app (above) -- which is a different fix from a refusal.
 */
{
  let journal = null;
  try {
    journal = execFileSync(
      'journalctl',
      ['-u', PORTAL_UNIT, '--since', '-14d', '--no-pager', '-o', 'short-iso'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20_000, maxBuffer: 64 * 1024 * 1024 },
    );
  } catch {
    journal = null;
  }
  console.log(`\n  the portal's own record of pushes, last 14 days (journalctl -u ${PORTAL_UNIT})`);
  if (journal == null) {
    warn('the journal could not be read here', `run as root on the portal host: sudo journalctl -u ${PORTAL_UNIT} | grep '\\[push\\]'`);
  } else if (!journal.split('\n').some((l) => l.trim() && !l.startsWith('-- '))) {
    warn(
      `the ${PORTAL_UNIT} unit has nothing in its journal for 14 days`,
      'either it has not run, or the portal runs under another unit name: set PHONESYSTEM_PORTAL_UNIT',
    );
  } else {
    const pushes = journal.split('\n').filter((l) => /\[push\]/.test(l));
    const sent = pushes.filter((l) => /\[push\] (woke|notified) /.test(l));
    const failed = pushes.filter((l) => /\[push\] (token \d+ (failed|retired)|could not wake)/.test(l));
    if (!pushes.length) {
      warn(
        'no push was attempted in 14 days',
        'if the phone was called or tested in that time, the portal never tried -- so this is not Google ' +
          'or the phone: the switch did not ask, the portal did not hear it, or the line does not ring the ' +
          'app. Section 2 above has the line; sections 3 and 4 the switch and the portal',
      );
    } else {
      (failed.length && !sent.length ? bad : ok)(
        `${sent.length} push(es) got through, ${failed.length} failed`,
        sent.length ? `last success: ${sent[sent.length - 1].split(' ')[0]}` : 'none got through',
      );
      for (const l of failed.slice(-3)) console.log(`        ${l.replace(/^(\S+)\s+\S+\s+\S+:\s*/, '$1  ')}`);
      const last = failed[failed.length - 1];
      const why = last ? meaning(last.replace(/^.*\[push\][^:]*:\s*/, '')) : null;
      if (why && (!sent.length || failed.length)) console.log(`        means: ${why}`);
    }
  }
}

/* -------------------------------------------------------- 3. the dialplan -- */

head('3. The dialplan on the switch');

/** A generated file without the line that changes on every render. */
const withoutStamp = (text) => text.split('\n').filter((l) => !l.startsWith('; generated ')).join('\n');

/**
 * Everything the switch would run for one number in one context, and nothing
 * from the next one.
 *
 * Bounded deliberately. Matching "is there a Gosub after this line" against
 * the whole file finds the *next* extension's Gosub and reports a wake that
 * is not there, which is the one answer this script must never give.
 */
function entryOf(text, context, number) {
  const at = text.indexOf(`[${context}]`);
  if (at === -1) return '';
  const ctx = text.slice(at);
  const from = ctx.indexOf(`exten => ${number},1,`);
  if (from === -1) return '';
  const rest = ctx.slice(from);
  const next = rest.slice(1).search(/\nexten => |\n\[/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

// Every number that can ring this line: the line itself, and every group or
// queue it is a member of. Each one needs its own entry in the wake context,
// because a call that arrives through a group never touches the extension.
const groupsOf = db.prepare('SELECT number, name, members FROM ring_groups WHERE tenant_id = ?');
const queuesOf = db.prepare(
  `SELECT q.number, q.name FROM queues q
     JOIN queue_members m ON m.queue_id = q.id
    WHERE q.tenant_id = ? AND m.extension_id = ?`,
);

for (const tenantId of [...new Set(lines.map((l) => l.tenant_id))]) {
  const file = path.join(ETC, 'extensions.d', `tenant-${tenantId}.conf`);
  let onDisk = '';
  try {
    onDisk = fs.readFileSync(file, 'utf8');
    ok(`${file}`, `${onDisk.split('\n').length} lines`);
    // What the switch will actually wait for the app, read from the file it is
    // running rather than from this process's environment. The two drift: the
    // environment is what the next sync renders, the file is what the last one
    // did. The wait is a loop of quarter-second ticks; see wakeEntry.
    const ticks = /GotoIf\(\$\[\$\{PWTRY\} >= (\d+)\]\?(?:ready|gaveup)\)/.exec(onDisk)?.[1];
    if (ticks) {
      const waits = Number(ticks) / 4;
      const env = Number(process.env.MOBILE_WAKE_SECONDS ?? 8);
      if (Math.abs(waits - env) < 0.3) ok(`the switch waits ${waits}s for the app to register`, 'as MOBILE_WAKE_SECONDS says');
      else warn(`the switch waits ${waits}s for the app to register`, `MOBILE_WAKE_SECONDS is ${env}s here; the sync re-renders the file within a minute of that changing`);
    }
  } catch (err) {
    bad(`${file}`, `cannot be read (${err.code || err.message})`,
      'run this on the switch, as root: sudo node scripts/push-doctor.mjs');
    continue;
  }

  // What the code would write *now*, from this environment. A difference here
  // is the whole of the first failure mode: the sync ran with no credential in
  // its environment, so it wrote a file with no wake in it.
  const fresh = renderDialplan(tenantId);
  // An account where no line rings its app has no wake to generate, and the
  // file is right to carry none. It used to be reported as two broken links
  // -- "would generate no wake at all", "nothing on this account can wake an
  // app" -- with a fix that sent somebody to section 1 and the sync, when
  // the cause was the ring plan in section 2.
  if (wakeableInstalls(tenantId) === 0) {
    warn(
      'no line on this account rings an app, so there is no wake to generate',
      'not a fault in the sync or the provider -- section 2 says why each app is quiet',
    );
    if (withoutStamp(onDisk) !== withoutStamp(fresh)) {
      warn('the file on the switch is not what this code would write', 'it is from an older sync, or from a different environment');
    }
  } else if (!fresh.includes(`[mobwake-${tenantId}]`)) {
    bad(
      'this environment would generate no wake at all',
      'so would the sync, if it runs with this environment',
      'fix section 1 above, then: sudo node scripts/sync-asterisk.mjs',
    );
  }
  if (wakeableInstalls(tenantId) === 0) {
    // Said above.
  } else if (!onDisk.includes(`[mobwake-${tenantId}]`)) {
    bad(
      `the file on the switch has no [mobwake-${tenantId}] context`,
      'nothing on this account can wake an app',
      'fix section 1, then: sudo node scripts/sync-asterisk.mjs',
    );
    // Compared without the timestamp the renderer stamps on every pass, which
    // differs on every render and would make "the file is stale" always true.
  } else if (withoutStamp(onDisk) !== withoutStamp(fresh)) {
    warn(
      'the file on the switch is not what this code would write',
      'it is from an older sync, or from a different environment',
    );
  }

  for (const line of lines.filter((l) => l.tenant_id === tenantId)) {
    // A line that does not ring its app has no wake, and should not have
    // one: the switch would hold every caller for a phone that was never
    // going to ring. Said as such rather than as a sync that failed.
    if (!ringPlan(tenantId, line.number).rings.some((d) => d.kind === 'mobile')) {
      warn(`${line.number}: no wake, and none is expected`, 'the line does not ring its app -- see section 2');
      continue;
    }
    const routes = [
      { kind: 'the line itself', number: line.number },
      ...groupsOf
        .all(tenantId)
        .filter((g) => {
          try {
            return JSON.parse(g.members || '[]').map(String).includes(String(line.number));
          } catch {
            return false;
          }
        })
        .map((g) => ({ kind: `ring group ${g.name}`, number: g.number })),
      ...queuesOf.all(tenantId, line.id).map((q) => ({ kind: `queue ${q.name}`, number: q.number })),
    ];

    for (const route of routes) {
      const hasEntry = /NoOp\(waking /.test(entryOf(onDisk, `mobwake-${tenantId}`, route.number));
      const hasGosub = new RegExp(`Gosub\\(mobwake-${tenantId}`).test(
        entryOf(onDisk, `tenant-${tenantId}`, route.number),
      );
      if (hasEntry && hasGosub) ok(`${line.number} via ${route.kind}`, `dialled as ${route.number}`);
      else {
        bad(
          `${line.number} via ${route.kind} does not wake it`,
          hasGosub ? 'it asks for a wake that was never generated' : 'nothing on that path asks for a wake',
          'sudo node scripts/sync-asterisk.mjs',
        );
      }
    }
  }
}

/* ------------------------------------------------------------- 4. the AMI -- */

head('4. The event the dialplan raises, and whether anybody hears it');

const { AmiClient } = await import(path.join(serverDir, 'src', 'services', 'ami.js'));
const amiUser = process.env.AMI_USER || 'portal';

// The same reading the factory in services/asterisk.js does.
const driver = String(process.env.ASTERISK_DRIVER || 'mock').trim().toLowerCase();
if (driver !== 'ami') {
  // Not a verdict on the portal: it may have this from somewhere this script
  // did not look. It is a verdict on what could be checked from here.
  warn(
    `ASTERISK_DRIVER is "${driver}" in ${envFile}${Object.keys(fromUnit).length ? ` and in the ${PORTAL_UNIT} unit` : ''}`,
    'if the portal is on a real switch it reads that setting from somewhere else; if it is not, ' +
      'it holds no AMI connection and nothing hears the wake. Set ASTERISK_DRIVER=ami where the portal reads it.',
  );
} else {
  const client = new AmiClient({
    host: process.env.AMI_HOST || '127.0.0.1',
    port: Number(process.env.AMI_PORT || 5038),
    username: amiUser,
    password: process.env.AMI_PASSWORD || '',
  });
  try {
    await client.connect();
    ok('AMI', `connected as ${amiUser}`);

    const conf = path.join(ETC, 'manager.conf');

    /** What the file grants: the value up to any trailing `; comment`. */
    const granted = () => {
      const text = fs.readFileSync(conf, 'utf8');
      const section = new RegExp(`^\\[${amiUser}\\]\\s*$([\\s\\S]*?)(?=^\\[|(?![\\s\\S]))`, 'm').exec(text);
      const read = (section?.[1].match(/^\s*read\s*=\s*(.+)$/mi)?.[1] ?? '')
        .replace(/;.*$/, '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
      return { user: read.includes('user') || read.includes('all'), read };
    };

    /**
     * What the running switch is enforcing, which is the only fact that
     * decides anything.
     *
     * The file and the switch's memory of it are different things: manager.conf
     * is read at boot and at `manager reload` and on no other occasion. And a
     * probe cannot settle it either -- see below. So the switch is asked
     * outright, over the control socket, which needs root and needs no manager
     * class at all. Null when that cannot be done from here.
     */
    const enforced = () => {
      try {
        const shown = execFileSync('asterisk', ['-rx', `manager show user ${amiUser}`], {
          stdio: 'pipe',
          timeout: 15_000,
          encoding: 'utf8',
        });
        const perm = /^\s*read\s*perm\s*:\s*(.*)$/im.exec(shown)?.[1];
        if (perm === undefined) return null;
        const read = perm.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
        return { user: read.includes('user') || read.includes('all'), read };
      } catch {
        return null;
      }
    };

    /*
     * The probe: raise a UserEvent and see whether it comes back.
     *
     * Decisive when it can be run, and it often cannot. Raising one needs the
     * `user` *write* class, which the wake itself never needs -- the dialplan
     * raises it, not the portal -- so an account granted read=user and not
     * write=user is refused here and hears real calls perfectly. This used to
     * treat any answer as "raised", so a refusal read as an event that was
     * raised and never returned -- indistinguishable from the real fault, and
     * answered with the same advice whether or not it applied.
     */
    const nonce = `probe-${process.pid}-${Math.floor(Math.random() * 1e6)}`;
    let stopListening = () => {};
    const heard = new Promise((resolve) => {
      const onEvent = (e) => {
        if (e.UserEvent === 'PushWakeProbe' && e.PProbe === nonce) finish(true);
      };
      const timer = setTimeout(() => finish(false), 3000);
      const finish = (answer) => {
        clearTimeout(timer);
        client.off('event', onEvent);
        resolve(answer);
      };
      stopListening = () => finish(false);
      client.on('event', onEvent);
    });
    const answer = await client
      .action({ Action: 'UserEvent', UserEvent: 'PushWakeProbe', PProbe: nonce })
      .catch(() => null);
    const raised = answer !== null && /success/i.test(String(answer.Response ?? ''));
    if (!raised) stopListening();

    let onDisk = null;
    try {
      onDisk = granted();
    } catch {
      // Unreadable from here; the file cannot be ruled in or out.
    }
    let running = enforced();
    const list = (perms) => (perms ? perms.read.join(',') || '(none)' : '(unreadable)');

    if (raised && (await heard)) {
      ok(`[${amiUser}] hears UserEvents`, 'the wake reaches the portal');
    } else {
      if (!raised) {
        warn(
          `[${amiUser}] cannot raise a UserEvent from here`,
          `${answer?.Message || 'refused'} -- that needs write=user, which the wake does not: the dialplan ` +
            'raises it. So the probe proves nothing either way, and the running switch is asked instead',
        );
      }

      if (running?.user) {
        // The switch is enforcing the class, whatever the probe could or could
        // not do. This is the answer that matters for a real call.
        ok(`[${amiUser}] is granted "user" by the running switch`, `read perm = ${list(running)}; real calls are heard`);
      } else if (running && onDisk?.user) {
        /*
         * The file is right and the switch has not read it. The doctor could
         * read what the switch enforces, so it can tell the switch to re-read
         * -- and does, rather than prescribing for a fourth time a command
         * that a week of prescribing did not get run. A reload of the manager
         * accounts is graceful: the portal's session reconnects.
         */
        try {
          execFileSync('asterisk', ['-rx', 'manager reload'], { stdio: 'pipe', timeout: 15_000, encoding: 'utf8' });
          running = enforced();
          if (running?.user) {
            ok(
              `[${amiUser}] reloaded`,
              `${conf} granted "user" and the running switch had not read it; it has now (read perm = ${list(running)})`,
            );
          } else {
            bad(
              `[${amiUser}] is still not granted "user" after a manager reload`,
              `running read perm = ${list(running)} while ${conf} says ${list(onDisk)}`,
              `the switch may be reading a different manager.conf: sudo asterisk -rx "manager show settings"`,
            );
          }
        } catch (err) {
          bad(
            `[${amiUser}] does not hear UserEvents, though ${conf} grants them`,
            'the file says read=user and the running switch disagrees, so it is still on the accounts ' +
              `it loaded at boot, and the reload failed from here: ${String(err.message).split('\n')[0]}`,
            'sudo asterisk -rx "manager reload"',
          );
        }
      } else if (running) {
        bad(
          `[${amiUser}] cannot hear UserEvents`,
          `running read perm = ${list(running)}; ${conf} read = ${list(onDisk)}`,
          `add "user" to the read= line of [${amiUser}] in ${conf}, then: sudo asterisk -rx "manager reload" ` +
            '-- the sync repairs both on its next run',
        );
      } else if (raised && onDisk?.user) {
        // Raised, never came back, and what the switch enforces cannot be read
        // from here (not root, or no asterisk on PATH). The file is right, so
        // the likeliest reason is that the switch has not read it.
        bad(
          `[${amiUser}] does not hear UserEvents, though ${conf} grants them`,
          'the file says read=user and the running switch disagrees, so it is still on the accounts ' +
            'it loaded at boot; nothing re-reads manager.conf on its own',
          'sudo asterisk -rx "manager reload"  (run this doctor as root and it reloads for you)',
        );
      } else if (raised) {
        bad(
          `[${amiUser}] does not hear UserEvents`,
          `the event was raised and never came back, so the dialplan can ask all it likes; read = ${list(onDisk)}`,
          `add "user" to the read= line of [${amiUser}] in ${conf}, then: sudo asterisk -rx "manager reload"`,
        );
      } else if (onDisk?.user) {
        warn(
          `${conf} grants "user" to [${amiUser}]`,
          'whether the running switch has read it cannot be told from here: run this doctor as root, ' +
            `or: sudo asterisk -rx "manager show user ${amiUser}"`,
        );
      } else {
        bad(
          `[${amiUser}] cannot hear UserEvents`,
          `${conf} read = ${list(onDisk)}`,
          `add "user" to the read= line of [${amiUser}] in ${conf}, then: sudo asterisk -rx "manager reload"`,
        );
      }
    }
  } catch (err) {
    bad('AMI', `could not connect as ${amiUser}: ${err.message}`,
      'check AMI_USER / AMI_PASSWORD against manager.conf');
  }
  client.close?.();
}

/* -------------------------------------------------------- 5. send a real one -- */

if (sendWake) {
  head('5. Sending a wake');
  wakeSentAt = Date.now();
  for (const line of lines) {
    const res = await wakeInstalls({
      extensionId: line.id,
      tenantId: line.tenant_id,
      caller: { number: '0000', name: 'Push doctor', extension: line.number },
    }).catch((err) => ({ error: err.message }));
    if (res.error) bad(`${line.number}`, res.error);
    else if (res.woken) ok(`${line.number}`, `${res.woken} install(s) woken, ${res.failed} failed`);
    else if (!res.tokens && !ringPlan(line.tenant_id, line.number).rings.some((d) => d.kind === 'mobile')) {
      warn(`${line.number}`, 'nothing to wake: every app on this line is on Do Not Disturb (section 2)');
    } else bad(`${line.number}`, `nothing was woken (${res.failed} failed of ${res.tokens ?? 0} token(s))`);
  }
  await confirmRegistered();
  await awaitReceipts();
}

/**
 * What the handset itself says it did, which is the one account nothing on
 * this side can give.
 *
 * Every other check here watches the switch for the handset's shadow: a
 * contact appearing, or not. When it does not, the reasons range from a task
 * that never ran to a registration refused with a reason only the handset
 * saw, and from here they are all the same silence. So a build that can
 * reports back -- what it restored, whether it rebuilt the stack, what the
 * registration said and when, whether the call arrived -- against the wake's
 * own id, and it is printed here. A handset that says nothing is reported as
 * that, which is itself a finding: no task ran, or an older build.
 */
async function awaitReceipts() {
  if (!appTokenIds.size) return;
  const receipt = db.prepare(
    `SELECT last_wake_id, last_wake_at, last_wake_report, last_wake_reported_at
       FROM push_tokens WHERE id = ?`,
  );
  const until = Date.now() + (placeCall ? 14000 : 4000);
  const pending = new Map(appTokenIds);
  while (pending.size && Date.now() < until) {
    for (const [endpoint, id] of pending) {
      const row = receipt.get(id);
      if (!row?.last_wake_reported_at || !row.last_wake_report) continue;
      pending.delete(endpoint);
      let report = null;
      try {
        report = JSON.parse(row.last_wake_report);
      } catch {
        warn(`${endpoint} sent a receipt that would not parse`, row.last_wake_report.slice(0, 120));
        continue;
      }
      const steps = (report.steps ?? [])
        .map((s) => `${s.what}${s.registration ? `=${s.registration}` : ''}${s.status ? `=${s.status}` : ''} @${((s.at ?? 0) / 1000).toFixed(1)}s${s.registeredAfterMs != null ? ` (registered at ${(s.registeredAfterMs / 1000).toFixed(1)}s)` : ''}${s.error ? ` (${s.error})` : ''}`)
        .join(' -> ');
      const tel = report.telecom;
      // The channel is only in receipts from builds that report it; older
      // ones say nothing about it rather than "never created".
      const channel = tel && 'channel' in tel
        ? `, channel=${tel.channel ? `importance ${tel.channel.importance}` : 'never created'}`
        : '';
      // Telecom's own record, from builds that keep one: when it built the
      // connection and when it asked the app to show it, in milliseconds after
      // the app reported the call. Everything else on this line is inference.
      const asked = tel && 'shown' in tel
        ? `, telecom ${
          tel.failed ? `refused to build the call (${tel.failed})`
            : tel.shown != null ? `asked the app to ring at +${(tel.shown / 1000).toFixed(2)}s`
              : tel.built != null ? 'built the call and never asked the app to show it'
                : 'never built the call'}`
        : '';
      // What the ringing notification found when it was posted, from builds
      // that record it: a ring the system asked for can still make no sound.
      const ringing = tel && 'posted' in tel
        ? [
          tel.posted === false ? 'the ringing notification was refused' : '',
          tel.notifications === false ? 'notifications are off for the app' : '',
          tel.importance != null && Number(tel.importance) < 4 ? `Incoming calls channel importance ${tel.importance} (needs 4, High)` : '',
          tel.fullScreen === false ? 'full-screen notifications are off for the app' : '',
        ].filter(Boolean)
        : [];
      const telecom = tel ? ` | telecom: available=${tel.available}, account=${tel.account}, presented=${tel.presented ? `NO (${tel.presented})` : 'yes'}${channel}${asked}${ringing.length ? `; ${ringing.join('; ')}` : ''}` : '';
      // What Android was letting the app do, from builds that record it: a
      // phone in the restricted bucket or with background use restricted is
      // one whose next wake may not run at all.
      const bucketName = { 10: 'active', 20: 'working set', 30: 'frequent', 40: 'rare', 45: 'restricted', 50: 'never' };
      const power = report.power
        ? ` | power: ${report.power.restricted ? 'background RESTRICTED' : 'background allowed'}` +
          (report.power.bucket != null ? `, standby ${bucketName[report.power.bucket] ?? report.power.bucket}` : '') +
          (report.power.exempt === false ? ', NOT exempt from battery optimisation' : '')
        : '';
      const line = `build ${report.build ?? '?'}, ${((report.ms ?? 0) / 1000).toFixed(1)}s: ${steps || 'no steps'}${telecom}${power}`;
      const recorded = report.outcome === 'arrived' && tel && 'shown' in tel;
      if (report.outcome === 'arrived' && tel?.presented) {
        bad(`${endpoint} got the call and the OS would not show it`, line, `Telecom refused: ${tel.presented}`);
      } else if (report.outcome === 'arrived' && tel && tel.account === false) {
        bad(`${endpoint} got the call and has no calling account enabled`, line,
          'the app\'s Settings screen can enable it; without it Telecom shows nothing and the call rings out');
      } else if (recorded && tel.failed) {
        bad(
          `${endpoint} got the call and Telecom would not build it`,
          line,
          `onCreateIncomingConnectionFailed for the ${tel.failed} call: another call was in progress on the ` +
            'handset, or Telecom refused this account -- end the other call and run this again',
        );
      } else if (recorded && tel.shown == null) {
        bad(
          `${endpoint} got the call, Telecom ${tel.built != null ? 'built it and never asked the app to show it' : 'never built it'}`,
          line,
          tel.built != null
            ? 'the connection exists and onShowIncomingCallUi never ran. Android only makes that call for a ' +
              'connection carrying PROPERTY_SELF_MANAGED -- builds before the fix did not set it -- or Telecom ' +
              'is showing its own screen because another call is in progress'
            : 'Telecom never bound the ConnectionService: a second calling app may hold Telecom, or the service ' +
              'declaration is missing from the installed build\'s manifest',
        );
      } else if (recorded && tel.shown != null && (tel.posted === false || tel.notifications === false)) {
        bad(
          `${endpoint} got the call, Telecom asked for it to ring, and the ringing notification ${tel.posted === false ? 'was refused' : 'is not allowed'}`,
          line,
          tel.notifications === false
            ? 'on the handset: Settings > Apps > Skyway > Notifications, and allow them -- Android 13 asks once and never again'
            : 'the system refused the notification; the handset\'s Last wake-up line and logcat carry the reason',
        );
      } else if (recorded && tel.channel && Number(tel.channel.importance) === 0) {
        bad(
          `${endpoint} got the call, Telecom asked for it to ring, and the ringing notification is turned off`,
          line,
          'on the handset: Settings > Apps > Skyway > Notifications > Incoming calls, and turn it on',
        );
      } else if (recorded) {
        ok(`${endpoint} says Telecom asked it to ring at +${(tel.shown / 1000).toFixed(2)}s`, line);
      } else if (report.outcome === 'arrived' && tel && 'channel' in tel && tel.channel === null) {
        // The store handed the call to Telecom, Telecom raised no error, and the
        // notification that rings was never created -- so onShowIncomingCallUi
        // never ran. Telecom accepted the call and showed nothing for it.
        bad(
          `${endpoint} got the call, Telecom took it, and never asked the app to ring`,
          line,
          'the ringing notification\'s channel does not exist, so Telecom never called onShowIncomingCallUi: ' +
            'check the handset for another calling app holding Telecom, an ongoing call, or a Do Not Disturb ' +
            'rule that blocks calls from apps that are not the phone app',
        );
      } else if (report.outcome === 'arrived' && tel?.channel && Number(tel.channel.importance) === 0) {
        bad(
          `${endpoint} got the call and its ringing notification is turned off`,
          line,
          'on the handset: Settings > Apps > Skyway > Notifications > Incoming calls, and turn it on',
        );
      } else if (report.outcome === 'arrived') ok(`${endpoint} says the call arrived and was shown`, line);
      else bad(`${endpoint} says: ${report.outcome ?? 'unknown'}`, line, receiptAdvice(report));
    }
    if (pending.size) await new Promise((r) => setTimeout(r, 250));
  }
  const attempted = db.prepare(
    'SELECT last_receipt_attempt_at, last_receipt_attempt_error FROM push_tokens WHERE id = ?',
  );
  for (const [endpoint, id] of pending) {
    const build = appBuilds.get(endpoint) || '';
    const a = attempted.get(id);
    // A refusal recorded since the wake went out is a handset that tried: the
    // build has the code and the portal was reachable, whatever the answer.
    const tried = a?.last_receipt_attempt_at && Date.parse(`${a.last_receipt_attempt_at}Z`) >= wakeSentAt - 5000;
    if (tried) {
      warn(
        `${endpoint} tried to send a receipt and was refused`,
        `${a.last_receipt_attempt_at} UTC: ${a.last_receipt_attempt_error || 'no reason recorded'} -- so this build has the ` +
          'receipt code and can reach the portal; the refusal is on this side',
      );
    } else if (!/\+[0-9a-f]{7}/.test(build)) {
      // No stamp means one of two things, and this used to say only the first.
      warn(
        `${endpoint} sent no receipt`,
        `this build carries no commit stamp ("${build || 'unknown'}"): it predates receipts, or it was built where git ` +
          'could not be read. If it was built from current HEAD, the portal must be restarted after the pull for the ' +
          'receipt route to exist',
      );
    } else {
      warn(
        `${endpoint} sent no receipt`,
        'the wake task never ran, or it had no network to send one with, or the portal was not restarted after the pull and refused it',
      );
    }
  }
}

/**
 * Ring the handset that just registered, the way a real call would, and say
 * what became of it.
 *
 * --wake proves the switch can get the app to register; it stops there. What
 * a caller hears is decided by the next step -- the INVITE arriving, and
 * Telecom being told to ring -- and until now the only way to test it was to
 * phone the line and report back. Originate over the same AMI session dials
 * the endpoint the moment it registers.
 *
 * "Successfully queued" is all the acknowledgement says. The verdict is the
 * OriginateResponse that follows, and it splits the remaining fault in two.
 * A leg the handset answered ringing, or that the switch waited out its
 * whole timeout for, is an INVITE that arrived: the app had the call, and
 * what it did with it is Telecom's business and the receipt's. A leg that
 * failed within a couple of seconds never got there. The channel's state a
 * moment in says the same thing from the other side.
 */
async function ringIt(client, endpoint) {
  const TIMEOUT_S = 25;

  // Listening before asking: with Async the failure can come back faster than
  // the acknowledgement.
  let dismiss = () => {};
  const verdict = new Promise((resolve) => {
    const onEvent = (e) => {
      if (e.Event !== 'OriginateResponse') return;
      if (e.Channel && !String(e.Channel).includes(endpoint)) return;
      finish(e);
    };
    const timer = setTimeout(() => finish(null), (TIMEOUT_S + 8) * 1000);
    const finish = (e) => {
      clearTimeout(timer);
      client.off('event', onEvent);
      resolve(e);
    };
    dismiss = () => finish(null);
    client.on('event', onEvent);
  });

  const askedAt = Date.now();
  const res = await client
    .action({
      Action: 'Originate',
      Channel: `PJSIP/${endpoint}`,
      Application: 'Wait',
      Data: String(TIMEOUT_S),
      CallerID: '"Push doctor" <0000>',
      Timeout: String(TIMEOUT_S * 1000),
      Async: 'true',
    })
    .catch((err) => ({ Response: 'Error', Message: err.message }));
  if (!/success/i.test(String(res.Response ?? ''))) {
    dismiss();
    bad(`${endpoint} could not be called`, res.Message || 'the switch refused the Originate',
      'the AMI account needs write=originate for this; the wake itself does not');
    return;
  }
  ok(`${endpoint} is being called now`, `from the switch, as "Push doctor" -- answer it if it rings; the verdict follows in up to ${TIMEOUT_S}s`);

  // The leg to the handset, a moment in, from the switch's side.
  await new Promise((r) => setTimeout(r, 2500));
  const status = await client.action({ Action: 'Status' }).catch(() => null);
  const legs = (status?.rows ?? []).filter((r) => String(r.Channel ?? '').startsWith(`PJSIP/${endpoint}-`));
  if (legs.length) {
    ok(`the switch has a channel to ${endpoint}`,
      legs.map((r) => `${r.Channel}: ${r.ChannelStateDesc ?? r.State ?? '?'}`).join(', '));
  } else {
    warn(`the switch shows no channel to ${endpoint} two seconds in`, 'the INVITE may have failed at once; the verdict below says');
  }

  const e = await verdict;
  const took = (Date.now() - askedAt) / 1000;
  if (!e) {
    warn(`${endpoint}: no verdict from the switch within ${TIMEOUT_S + 8}s`,
      'it may still be up, or the AMI account lacks read=call for OriginateResponse');
    return;
  }
  const reason = Number(e.Reason);
  const said = { 0: 'failed', 1: 'was hung up', 3: 'rang and was not answered', 4: 'was answered', 5: 'was busy', 8: 'could not be reached' }[reason]
    ?? `ended with reason ${e.Reason}`;
  const detail = `OriginateResponse ${e.Response ?? '?'}, reason ${e.Reason ?? '?'}, after ${took.toFixed(1)}s`;
  if (reason === 4) {
    ok(`${endpoint} answered`, `${detail} -- the whole path works from this side`);
  } else if (reason === 3 || (reason === 0 && took >= TIMEOUT_S - 3)) {
    bad(
      `${endpoint} ${said}`,
      `${detail}: the INVITE reached the handset${reason === 3 ? ' and it replied ringing' : ', which never replied ringing or answered'} -- the app had the call and did not show it`,
      'that is Telecom, not registration or the wake. A build with receipts says what the OS answered: rebuild from current HEAD, reinstall, run this again',
    );
  } else {
    bad(
      `${endpoint} ${said}`,
      `${detail}: the INVITE did not reach a ringing handset`,
      `check the endpoint's transport and the switch log around the dial: sudo asterisk -rx "pjsip show endpoint ${endpoint}"`,
    );
  }
}

/** The next thing to look at, from what the handset reported. */
function receiptAdvice(report) {
  switch (report.outcome) {
    case 'no_session':
      return 'the app could not restore its sign-in headless; sign out and back in on the handset';
    case 'failed':
      return 'the registration was refused -- the error above is the switch\'s own words';
    case 'ceiling':
      return 'it registered (or tried) and no INVITE reached it inside the hold; check MOBILE_WAKE_SECONDS ' +
        'against the registration time above, and that the switch dialled the app endpoint';
    case 'threw':
      return 'the wake path threw; the error above names where';
    default:
      return 'read the steps above; the last one is where it stopped';
  }
}

/**
 * Whether the handset actually came back, which is the only link the doctor
 * used to leave to somebody else.
 *
 * It printed a command with `<the app endpoint>` in it and stopped. That is
 * the last question in the chain -- a push Google accepted and a handset that
 * did nothing with it is a completely different fault from one that never got
 * it -- and it was the one thing nobody could answer without knowing which
 * endpoint to grep for.
 *
 * Asked over AMI as an action, so it works on a switch whose portal login
 * cannot hear UserEvents: that is a read class on *events*, and a response to
 * an action is not one. A contact seen before the wake is not counted, or a
 * handset that was already registered would vouch for a wake that did
 * nothing.
 */
async function confirmRegistered() {
  if (!appEndpoints.size) return;

  const wanted = [...appEndpoints];
  if (driver !== 'ami') {
    console.log('\n  A woken app registers within a second or two. Watch it happen:');
    console.log(`    sudo asterisk -rx "pjsip show contacts" | grep -E '${wanted.join('|')}'`);
    return;
  }

  const client = new AmiClient({
    host: process.env.AMI_HOST || '127.0.0.1',
    port: Number(process.env.AMI_PORT || 5038),
    username: amiUser,
    password: process.env.AMI_PASSWORD || '',
    reconnect: false,
  });

  /** Every contact name the switch has shown, verbatim, for the report. */
  const rawSeen = new Set();

  /** The endpoints pjsip currently holds a contact for. */
  const registered = async () => {
    const res = await client.action({ Action: 'PJSIPShowContacts' });
    // A refused action resolves like any other, with no rows on it. Treated as
    // an empty contact list it would report a registered handset as absent,
    // which is the one wrong answer this check must not give.
    if (!/success/i.test(String(res.Response ?? ''))) {
      throw new Error(res.Message || `the switch refused PJSIPShowContacts to [${amiUser}]`);
    }
    const found = new Set();
    for (const row of res.rows ?? []) {
      // A registered contact is named "<aor>;@<hash>" on a modern switch and
      // "<aor>/<uri>" on an old one, and the event carries no AOR field on
      // either -- the Endpoint field is the exact name, when it is there.
      // This split only on the slash, so on a modern switch every contact
      // read as "<aor>;@<hash>", matched nothing, and a handset that had
      // registered perfectly was reported as one that never appeared.
      const name = String(row.ObjectName ?? row.Endpoint ?? '');
      if (name) rawSeen.add(name);
      const aor = row.Endpoint ?? row.AOR ?? row.Aor ?? name.split(/[;/]/)[0];
      if (aor) found.add(String(aor));
    }
    return found;
  };

  try {
    await client.connect();
    const before = await registered();

    // The switch gives a woken app MOBILE_WAKE_SECONDS to appear, so this
    // waits the same window rather than a guess of its own.
    const limitMs = Math.max(4, Number(process.env.MOBILE_WAKE_SECONDS ?? 8)) * 1000;
    const until = Date.now() + limitMs;
    let now = before;
    while (Date.now() < until && !wanted.some((e) => now.has(e) && !before.has(e))) {
      await new Promise((r) => setTimeout(r, 500));
      now = await registered();
    }

    for (const endpoint of wanted) {
      if (now.has(endpoint) && !before.has(endpoint)) {
        // The number a real call lives or dies on: the dialplan waits
        // MOBILE_WAKE_SECONDS for this contact and then dials whatever it
        // has. A handset that comes back in twelve seconds against an
        // eight-second wait registers perfectly and is never rung.
        const took = ((Date.now() - wakeSentAt) / 1000).toFixed(1);
        const window = Number(process.env.MOBILE_WAKE_SECONDS ?? 8);
        ok(
          `${endpoint} registered in ${took}s`,
          `the wake reached the app and it came back` +
            (Number(took) > window - 2 ? ` -- inside ${window}s, but with under two seconds to spare` : ` (the switch waits ${window}s)`),
        );
        if (placeCall) await ringIt(client, endpoint);
      } else if (now.has(endpoint)) {
        warn(`${endpoint} was already registered`, 'nothing to prove -- close the app fully and run this again');
      } else {
        bad(
          `${endpoint} did not register`,
          `Google accepted the push and no contact appeared within ${limitMs / 1000}s, so the wake ` +
            `reached the handset and the app did nothing with it (contacts seen: ${[...rawSeen].join(', ') || 'none'})`,
          'check the app is a build that registers from the wake, that it is signed in, and that ' +
            'the handset was closed rather than force-stopped -- a force-stopped app is sent nothing',
        );
      }
    }
  } catch (err) {
    warn('could not check whether the app came back', err.message);
  }
  client.close?.();
}

/* ------------------------------------------- 6. voicemail, as the app sees it -- */

/*
 * Not part of the ringing chain, and asked here because it fails the same
 * way: quietly, and with three different causes that all look like an empty
 * tab. The app lists whatever GET /voicemail returns, and for a phone user
 * that is every message, in every folder but Deleted, from the mailboxes of
 * lines that login holds. So an empty tab is one of: the line has no mailbox;
 * the app's login does not hold the line, so the portal shows it nothing; or
 * the portal cannot read the spool, so nothing was ever indexed. Each is
 * named, with the number of messages on disk against the number indexed.
 */
head('6. Voicemail, as the app sees it');

{
  const { storageRoot } = await import('../server/src/services/voicemail.js');
  const root = storageRoot();
  const boxesOf = db.prepare(
    'SELECT id, mailbox, name FROM voicemail_boxes WHERE extension_id = ? ORDER BY id',
  );
  const holderOf = db.prepare('SELECT user_id FROM extensions WHERE id = ?');
  const userOf = db.prepare('SELECT id, name, email, role, status FROM users WHERE id = ?');
  const appsOf = db.prepare(
    `SELECT d.label, d.sip_username, d.user_id FROM devices d
      WHERE d.extension_id = ? AND d.kind = 'mobile' AND d.status = 'active' ORDER BY d.id`,
  );
  const tally = db.prepare(
    `SELECT folder, status, count(*) AS n FROM voicemail_messages WHERE box_id = ? GROUP BY folder, status`,
  );
  const sweepSeconds = Number(process.env.VOICEMAIL_SWEEP_SECONDS || 60);
  let anyBox = false;

  for (const line of lines) {
    console.log(`\n  ${line.tenant} / ${line.number} ${line.display_name || ''}`.trimEnd());
    const boxes = boxesOf.all(line.id);
    if (!boxes.length) {
      warn(`${line.number} has no mailbox`, 'so there is nothing for the app to list -- callers who are not answered hear nothing and leave nothing');
      continue;
    }
    anyBox = true;
    const holder = holderOf.get(line.id)?.user_id ?? null;
    const holderName = holder ? userOf.get(holder)?.name ?? `user ${holder}` : 'nobody';

    for (const box of boxes) {
      // What Asterisk wrote, folder by folder, against what the portal indexed.
      let onDisk = 0;
      let unreadable = '';
      for (const folder of ['INBOX', 'Old', 'Urgent']) {
        const dir = path.join(root, `tenant-${line.tenant_id}`, box.mailbox, folder);
        try {
          onDisk += fs.readdirSync(dir).filter((f) => /^msg\d+\.wav$/i.test(f)).length;
        } catch (err) {
          if (err.code !== 'ENOENT') unreadable = `${dir}: ${err.code}`;
        }
      }
      const rows = tally.all(box.id);
      const count = (folder, status) =>
        rows.filter((r) => (!folder || r.folder === folder) && (!status || r.status === status)).reduce((n, r) => n + r.n, 0);
      const indexed = count(null, 'stored') + count(null, 'missing');
      const shape = `${count('INBOX', 'stored')} in the inbox, ${count('Old', 'stored')} saved` +
        `${count(null, 'missing') ? `, ${count(null, 'missing')} with the audio gone` : ''}` +
        `${count(null, 'deleted') ? `, ${count(null, 'deleted')} deleted` : ''}`;

      if (!fs.existsSync(root)) {
        bad(
          `mailbox ${box.mailbox}: the voicemail spool is not at ${root}`,
          `${indexed} message(s) indexed, none reachable`,
          'VOICEMAIL_DIR in server/.env must be the directory Asterisk writes voicemail into -- the one ' +
            `holding tenant-${line.tenant_id}/${box.mailbox}/INBOX -- and the portal must be able to read it`,
        );
      } else if (unreadable) {
        bad(
          `mailbox ${box.mailbox}: the portal cannot read the spool`,
          unreadable,
          'give the portal\'s service user read access to the voicemail spool (a group with read on ' +
            'the mailbox directories), or point VOICEMAIL_DIR at a copy it can read',
        );
      } else if (onDisk > indexed) {
        warn(
          `mailbox ${box.mailbox}: ${onDisk} message(s) on disk and ${indexed} indexed`,
          `the portal's sweep runs every ${sweepSeconds}s and indexes what it can read; ` +
            'journalctl -u phonesystem | grep voicemail says why the rest are not',
        );
      } else {
        ok(`mailbox ${box.mailbox}: ${indexed} message(s) indexed`, `${shape}; ${onDisk} on disk`);
      }

      // Who the portal shows them to. A phone user sees the mailboxes of the
      // lines their login holds and no others; an admin sees the account.
      for (const app of appsOf.all(line.id)) {
        const who = app.label || app.sip_username;
        const user = app.user_id ? userOf.get(app.user_id) : null;
        if (!user) {
          bad(`${who}: signed in as a login that no longer exists`, '', 'sign in again on the app');
        } else if (user.role === 'customer_user' && holder !== user.id) {
          bad(
            `${who}: signed in as ${user.name}, who does not hold line ${line.number}`,
            `the line is held by ${holderName}, and a phone user is shown only the mailboxes of lines assigned to them -- the app lists nothing`,
            `on the portal's Users page assign line ${line.number} to ${user.name}, or sign the app in as ${holderName}`,
          );
        } else {
          ok(`${who}: ${user.name} (${user.role}) is shown ${indexed} message(s)`);
        }
      }
    }
  }

  if (!anyBox) {
    warn('no line with an app on it has a mailbox', 'create one on the line, on the portal\'s Voicemail page');
  }
}

console.log(
  broken
    ? `\n${broken} link(s) in the chain are broken. Fix them top down: each one below the first is often its consequence.\n`
    : `\nEvery link checks out.${sendWake ? '' : ' Run again with --wake to send a real one.'}\n`,
);
process.exit(broken ? 1 : 0);
