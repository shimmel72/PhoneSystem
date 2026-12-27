#!/usr/bin/env node
/**
 * Checks that the phone service is working, and tells a person when it is not.
 *
 *   sudo systemctl start phonesystem-watchdog       # one of the timer's runs, now
 *   sudo node scripts/watchdog.mjs --once --verbose # look: print every check, tell nobody
 *   sudo node scripts/watchdog.mjs --test-alert     # send a test by every route that is set
 *
 * Until this existed nothing told anybody when Asterisk stopped, the carrier
 * trunk dropped, the disk filled, a certificate was about to run out, the
 * sync stopped or the backups did. The doctor finds all of those and is run
 * by hand, by somebody who already suspects something. This is run by a
 * timer every five minutes (phonesystem-watchdog.timer, which
 * scripts/update.sh installs), and what it finds wrong it sends to a person.
 *
 * What a run does:
 *
 *   checks      the portal, Asterisk, the carrier trunks, the registered
 *               phones, disk space, certificates, the sync, the backups,
 *               fail2ban, and the portal's link to Asterisk. The desk
 *               phones an update lost. And test calls: one to an echo on the
 *               switch every quarter of an hour, and, only when the owner
 *               has turned it on, one out by the carrier and back in. What
 *               cannot be asked on this machine is "not checked" and never
 *               alerts.
 *   alerts      only for what has been wrong on two runs in a row, once;
 *               again every six hours while it stays wrong; and once when
 *               it is right again. Each says what is wrong, since when, what
 *               customers are experiencing, and the first command to run.
 *               A check that flaps is quietened on its own, and what the
 *               owner has said to leave alone (WATCHDOG_IGNORE) is shown
 *               and never sent.
 *   delivery    by email, through the portal's own mail settings but not
 *               through the portal, which may be the thing that is down.
 *               And, each only when set: a text (ALERT_SMS), a webhook
 *               (ALERT_WEBHOOK_URL), and a visit to an outside check
 *               (WATCHDOG_PING_URL) on every run that finds nothing broken,
 *               so that something outside notices when this whole server is
 *               gone and cannot say so. What could not be sent is kept and
 *               tried again on the next run.
 *   the state   one small file (/var/lib/phonesystem/watchdog-state.json),
 *               replaced each run: what was found, what is still wrong and
 *               who has been told. The portal's Security page and the doctor
 *               read it.
 *
 * Every setting is optional; server/.env.example lists them.
 *
 * Under the timer it exits 0 whatever happens: a watchdog whose own unit
 * fails is one more thing broken and nobody the wiser. What went wrong with
 * the watchdog itself goes to the journal, and a watchdog that has stopped
 * running is something the doctor and the portal both report.
 *
 * A full disk has taken this deployment down before, and is one of the
 * things watched for, so this writes one bounded file and nothing else --
 * and when even that cannot be written, keeps its notes in memory (/run).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadEnv } from './lib/load-env.mjs';
import { readWatchdogState } from '../server/src/lib/watchdog-state.js';
import { checkPhonesBack } from './lib/phones-back.mjs';
import { checkTestCalls } from './lib/test-calls.mjs';
import {
  MAX_MESSAGES_PER_DAY, advance, askHealth, certificateEndpoints, checkAsterisk, checkBackups, checkCertificates,
  checkDisk, checkFail2ban, checkManagerLink, checkPhones, checkPortal, checkSync, checkTrunks, commandRunner,
  composeMessage, dispatch, fetchPing, loadState, maskNumber, parseContacts, postWebhook, saveState, scrub, secretsOf, sentInLastDay,
  testMessage, watchdogSettings, whenText,
} from './lib/watchdog.mjs';

const APP = path.join(import.meta.dirname, '..');
const SERVER = path.join(APP, 'server');
// Overridable so this can be run against a scratch directory, and not only
// ever for the first time on the live server: which .env is read. What
// stands in for / is PHONESYSTEM_HOST_ROOT, read with the other settings.
const ENV_FILE = process.env.PHONESYSTEM_ENV_FILE || path.join(SERVER, '.env');
const SELF = `sudo node ${path.join(APP, 'scripts', 'watchdog.mjs')}`;
const DOC = path.join(APP, 'docs', 'deploy-centos10.md');

const args = process.argv.slice(2);
const looking = args.includes('--once');
const verbose = args.includes('--verbose');
const testing = args.includes('--test-alert');
// By hand, the exit code says how it went. Under the timer it is always 0.
const byHand = looking || testing;

let secrets = [];
const say = (line = '') => console.log(scrub(line, secrets));

if (args.some((a) => !['--once', '--verbose', '--test-alert'].includes(a))) {
  say('Usage:');
  say('  sudo systemctl start phonesystem-watchdog   one of the timer\'s runs, now: checks, records, and tells whoever is to be told');
  say(`  ${SELF} --once --verbose   look: print every check and what it found. Records nothing, tells nobody`);
  say(`  ${SELF} --test-alert       send one test, marked as a test, by every route that is set, and say which worked`);
  say(`What is watched and how to set where alerts go: ${DOC} ("Being told when it breaks")`);
  process.exit(args.includes('--help') || args.includes('-h') ? 0 : 2);
}

// A run that hangs -- a mail server that takes the connection and says
// nothing -- must not hold the next one up. The timer starts the next run
// five minutes after this one ends.
setTimeout(() => {
  console.error('watchdog: this run took more than 100 seconds and was stopped. The next one starts afresh.');
  process.exit(byHand ? 1 : 0);
}, 100_000);

const host = os.hostname();
const MARK = { ok: '  ok  ', warn: ' warn ', fail: ' FAIL ', skip: '  --  ' };

/**
 * The ways an alert can leave, each { configured, label, why, send }.
 *
 * Built at run time and not from the settings alone, because whether mail
 * can be sent is the mail module's answer. That module is the portal's own
 * (server/src/services/mailer.js), read with the portal's own settings, so
 * the two cannot disagree about which transport is in use -- and it is
 * loaded into this process, so it works with the portal stopped.
 */
async function buildRoutes(settings) {
  const routes = {};

  // ---- email
  const to = settings.email.to;
  routes.email = { configured: false, label: `email to ${to.join(', ') || 'nobody'}`, to: to.join(', '), why: '' };
  if (!to.length) {
    routes.email.why = 'no address is set: put ALERT_EMAIL=you@yourdomain in server/.env';
  } else {
    try {
      const { mailer } = await import(new URL('../server/src/services/mailer.js', import.meta.url));
      const driver = mailer();
      if (!driver.configured) {
        routes.email.why = 'the portal has no mail transport set up (MAIL_DRIVER, SES or SMTP in server/.env), so nothing can be emailed';
      } else {
        routes.email.configured = true;
        routes.email.driver = driver.name;
        // Said wherever the route is named: with MAIL_DRIVER=file every
        // alert "goes" and none arrives.
        routes.email.label += driver.name === 'file'
          ? ' (written to a file on this server and NOT SENT, because MAIL_DRIVER=file)'
          : ` (through ${driver.describe})`;
        routes.email.send = async (message) => {
          const sent = await driver.send({ to, subject: message.subject, text: message.text });
          return sent?.detail ?? 'accepted';
        };
      }
    } catch (err) {
      routes.email.why = `the portal's mail module could not be loaded (${err.code || err.message}): cd ${APP} && sudo -u phonesystem npm ci`;
    }
  }

  // ---- a text
  routes.sms = { configured: false, label: `a text to ${maskNumber(settings.sms.to) || 'nobody'}`, to: maskNumber(settings.sms.to), why: '' };
  if (!settings.sms.to) {
    routes.sms.why = 'not set (ALERT_SMS in server/.env)';
  } else if (!settings.sms.live) {
    routes.sms.why = settings.sms.why;
  } else {
    routes.sms.configured = true;
    routes.sms.send = async (message) => {
      // The request the portal's texting provider makes, made with the same
      // carrier client (server/src/services/telnyx.js) -- and not through
      // the provider module itself, which opens the portal's database as it
      // loads. This runs as root, on the day something is broken: it has no
      // business opening the database, and a text has to be able to go out
      // when the database is what broke.
      const { telnyxRequest } = await import(new URL('../server/src/services/telnyx.js', import.meta.url));
      const body = { to: settings.sms.to, text: message.short };
      if (settings.smsFrom) body.from = settings.smsFrom;
      else body.messaging_profile_id = settings.smsProfile;
      const sent = await telnyxRequest({ apiKey: process.env.TELNYX_API_KEY, method: 'POST', path: '/messages', body, what: 'The alert text' });
      return `the carrier took it (${sent?.to?.[0]?.status ?? 'accepted'})`;
    };
  }

  // ---- a webhook
  routes.webhook = { configured: false, label: `a webhook at ${settings.webhook.host || 'nowhere'}`, to: settings.webhook.host, why: '' };
  if (settings.webhook.url) {
    routes.webhook.configured = true;
    routes.webhook.send = (message) => postWebhook({ url: settings.webhook.url, message });
  } else {
    routes.webhook.why = settings.webhook.problem || 'not set (ALERT_WEBHOOK_URL in server/.env)';
  }
  return routes;
}

/** Every check, in the order a person would ask. None can stop the rest. */
async function gather({ settings, run, isRoot, memory, now }) {
  const results = [];
  let phones = memory.phones ?? {};
  let testCalls = memory.testCalls ?? {};
  const guard = async (id, name, check) => {
    try {
      return await check();
    } catch (err) {
      console.error(scrub(`watchdog: the check of ${name} failed by itself: ${err?.stack || err}`, secrets));
      return { id, name, level: 'skip', detail: 'not checked: the check itself went wrong (the journal has how)' };
    }
  };

  const health = await askHealth({ url: settings.healthUrl });
  results.push(await guard('portal', 'The portal', () => checkPortal({ health, url: settings.healthUrl, run })));
  results.push(await guard('manager-link', "The portal's link to Asterisk", () => checkManagerLink({ health })));

  const asterisk = await guard('asterisk', 'Asterisk', () => checkAsterisk({ run, isRoot }));
  results.push(asterisk);
  results.push(await guard('trunks', 'The carrier trunk', () => checkTrunks({ run, asterisk: asterisk.level, ignore: settings.ignore.trunks })));
  results.push(await guard('phones', 'Registered phones', () => {
    const found = checkPhones({ run, asterisk: asterisk.level, memory: phones, now });
    phones = found.memory;
    return found.result;
  }));

  results.push(await guard('disk', 'Disk space', () => checkDisk({ places: settings.places })));
  results.push(await guard('certificates', 'Certificates', () => {
    let httpConf = null;
    try {
      httpConf = fs.readFileSync(path.join(settings.asteriskEtc, 'http.conf'), 'utf8');
    } catch {
      httpConf = null;
    }
    return checkCertificates({
      endpoints: certificateEndpoints({ httpConf, registrarHost: settings.registrarHost, sipTlsPort: settings.sipTlsPort, portal: settings.portal }),
      now,
    });
  }));
  results.push(await guard('sync', 'Configuration sync', () => checkSync({ run, now })));
  results.push(await guard('backups', 'Backups', () => checkBackups({ statusFile: settings.backupStatusFile, timerFile: settings.backupTimerFile, now, run })));
  results.push(await guard('fail2ban', 'fail2ban', () => checkFail2ban({ run, isRoot, ourJail: fs.existsSync(settings.sipJailFile) })));

  const when = (time) => whenText(new Date(time), settings.timeZone);
  const back = await guard('update-phones', 'Phones after the update', () => checkPhonesBack({
    asterisk: asterisk.level, file: settings.phonesFile, run, contacts: parseContacts, now, looking, when,
  }));
  if (back) results.push(back);
  // Last, because they take longest: a run has a hundred seconds, and what it
  // found has to be sent in them.
  const took = Date.now() - now.getTime();
  const calls = took > 50_000 ? [] : await guard('test-call', 'A test call on the switch', async () => {
    const found = await checkTestCalls({
      run, asterisk: asterisk.level, etc: settings.asteriskEtc, registrar: settings.registrarHost, memory: testCalls, now, looking, when,
      busy: took > 10_000 ? 'this run is taking long as it is' : results.some((r) => r.level === 'fail' && !settings.ignore.checks.includes(r.id)) ? 'something else is broken, which is reported above' : '',
    });
    testCalls = found.memory;
    return found.results;
  });
  results.push(...[calls].flat());

  // Nothing a command printed or a server answered leaves with a credential
  // in it, whatever it was.
  const clean = (r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'string' ? scrub(v, secrets).slice(0, 600) : v]));
  // What WATCHDOG_IGNORE names keeps what was found, so the Security page
  // and a look by hand still show it; it is marked, and nothing is sent.
  const mark = (r) => (settings.ignore.checks.includes(r.id) ? { ...r, ignored: true } : r);
  return { results: results.map(clean).map(mark), memory: { ...memory, phones, testCalls } };
}

// What is wrong and ignored (WATCHDOG_IGNORE) is counted apart: it is not
// what stops the outside check being visited, or what the exit code says.
const counts = (results) => {
  const n = { ok: 0, warn: 0, fail: 0, skip: 0, ignored: 0 };
  for (const r of results) {
    if (r.ignored && (r.level === 'warn' || r.level === 'fail')) n.ignored += 1;
    else n[r.level] += 1;
  }
  return n;
};
const tally = (n) => `${n.ok} working, ${n.warn} warning${n.warn === 1 ? '' : 's'}, ${n.fail} broken, ${n.skip} not checked` +
  (n.ignored ? `, ${n.ignored} wrong and left alone (WATCHDOG_IGNORE)` : '');

function print(results, { all }) {
  for (const r of results) {
    const wrong = r.level === 'warn' || r.level === 'fail';
    if (!all && !wrong) continue;
    say(`[${MARK[r.level]}] ${r.name} -- ${wrong && r.title ? `${r.title}: ` : ''}${r.detail}${r.ignored && wrong ? '   (WATCHDOG_IGNORE: nobody is told about this)' : ''}`);
    if (wrong) {
      if (r.impact) say(`           for customers: ${r.impact}`);
      if (r.fix) say(`           run first: ${r.fix}`);
    }
  }
}

/** Where alerts go, as lines for a person. */
function printRoutes(routes, settings) {
  const on = Object.values(routes).filter((r) => r.configured).map((r) => r.label);
  say(on.length ? `Alerts go by: ${on.join('; ')}.` : 'ALERTS GO NOWHERE: no route is set, so nobody is told when something breaks.');
  for (const [name, r] of Object.entries(routes)) if (!r.configured && (name === 'email' || r.why.indexOf('not set') !== 0)) say(`  Not by ${r.label.split(' to ')[0].split(' at ')[0]}: ${r.why}`);
  if (settings.email.source === 'MAIL_FROM' && routes.email.configured) {
    say(`  ${settings.email.to[0]} is MAIL_FROM, the address the portal sends from, used because ALERT_EMAIL is not set. If nobody reads it, nobody is told.`);
  }
  say(settings.ping.url
    ? `An outside check at ${settings.ping.host} is visited after every run that finds nothing broken.`
    : 'No outside check is set (WATCHDOG_PING_URL): if this whole server dies, nothing will tell you.');
  const ignoring = [...settings.ignore.checks, ...settings.ignore.trunks];
  if (ignoring.length) say(`Never sent, because WATCHDOG_IGNORE says to leave it alone: ${ignoring.join(', ')}.`);
  for (const p of settings.problems) say(`  ! ${p}`);
}

/** `--test-alert`: one message, marked as a test, by every route; and a visit to the outside check. */
async function testAlert({ settings, routes, now }) {
  say(`A test from the watchdog on ${host}, by every route that is set.`);
  say('');
  const message = testMessage({
    host, brand: settings.brand, now, timeZone: settings.timeZone,
    routes: Object.values(routes).filter((r) => r.configured).map((r) => r.label),
  });
  const report = await dispatch({ message, routes, now, secrets, timeoutMs: 20_000 });
  let worked = 0;
  const { state } = loadState(settings.paths);
  const stamp = now.toISOString();
  for (const [name, r] of Object.entries(routes)) {
    const sent = report.sent.find((s) => s.route === name);
    const failed = report.failed.find((f) => f.route === name);
    const label = r.label[0].toUpperCase() + r.label.slice(1);
    const before = state.routes[name] ?? {};
    state.routes[name] = { ...before, configured: r.configured, to: r.to ?? '', why: r.why ?? '' };
    if (sent) {
      worked += 1;
      say(`  SENT      ${label}: ${sent.detail}`);
      Object.assign(state.routes[name], { lastOkAt: stamp });
    } else if (failed) {
      say(`  NOT SENT  ${label}: ${failed.error}`);
      Object.assign(state.routes[name], { lastError: failed.error, lastErrorAt: stamp });
    } else {
      say(`  not set   ${label}: ${r.why}`);
    }
  }
  if (settings.ping.url) {
    const before = state.routes.ping ?? {};
    try {
      say(`  VISITED   The outside check: ${scrub(await fetchPing({ url: settings.ping.url }), secrets)}`);
      state.routes.ping = { ...before, configured: true, to: settings.ping.host, lastOkAt: stamp };
    } catch (err) {
      const error = scrub(err.message, secrets).slice(0, 300);
      say(`  NOT VISITED  The outside check: ${error}`);
      state.routes.ping = { ...before, configured: true, to: settings.ping.host, lastError: error, lastErrorAt: stamp };
    }
  } else {
    say(`  not set   The outside check: ${settings.ping.problem || 'WATCHDOG_PING_URL in server/.env -- without it, nothing tells you when this whole server is gone'}`);
  }
  for (const p of settings.problems) say(`  ! ${p}`);
  say('');
  if (worked) {
    say(`${worked} route${worked === 1 ? '' : 's'} took the test. That a server took it is not the same as it arriving: look for it now,`);
    say('in the spam folder too, before you rely on it.');
  } else {
    say('NOTHING WAS SENT. Until one route works, nobody is told when the service breaks.');
    say(`Set ALERT_EMAIL=you@yourdomain in ${ENV_FILE}, check that the portal can send mail (Settings -> Email delivery`);
    say(`sends you a test), and run this again. ${DOC} has the rest.`);
  }
  // Which routes worked is worth keeping, for the portal and the doctor to
  // show -- but only added to notes a timer's run has already made: a test
  // by hand must not be what makes either think the timer has run.
  try {
    const kept = readWatchdogState(settings.paths);
    if (kept.state === 'ok' && kept.data.version === 1) saveState(settings.paths, { ...kept.data, routes: state.routes });
  } catch {
    // Said above, on the screen, which is where a test is read.
  }
  return worked ? 0 : 1;
}

async function main() {
  let fileEnv = null;
  try {
    fileEnv = loadEnv(ENV_FILE);
  } catch (err) {
    say(`Cannot read ${ENV_FILE} (${err.code || err.message}), which says what to check and where alerts go.`);
    say('It holds credentials and only the service account and root may read it. Run this as root:');
    say(`  ${SELF}${args.length ? ` ${args.join(' ')}` : ''}`);
    return byHand ? 1 : 0;
  }
  secrets = secretsOf({ ...fileEnv, ...process.env });
  const settings = watchdogSettings({ env: process.env, serverDir: SERVER });
  const now = new Date();
  const routes = await buildRoutes(settings);

  if (testing) return testAlert({ settings, routes, now });

  const run = commandRunner();
  const isRoot = process.getuid?.() === 0;
  const started = Date.now();
  const loaded = loadState(settings.paths);
  const state = loaded.state;
  const { results, memory } = await gather({ settings, run, isRoot, memory: state.memory, now });
  const n = counts(results);

  if (looking) {
    say(`The watchdog's checks on ${host}, ${whenText(now, settings.timeZone)}`);
    say('');
    print(results, { all: verbose });
    if (!verbose && !n.warn && !n.fail) say('Nothing that was checked is wrong.');
    say('');
    say(tally(n));
    printRoutes(routes, settings);
    say('');
    say('This was a look by hand: nothing was recorded and nobody was told. The timer\'s runs do both;');
    say('to have one now: sudo systemctl start phonesystem-watchdog');
    return n.fail ? 1 : 0;
  }

  // ---- who needs telling
  const deliverable = Object.values(routes).some((r) => r.configured);
  const already = sentInLastDay(state.sent, now);
  const quiet = already >= MAX_MESSAGES_PER_DAY;
  const step = (canSend) => advance({
    open: state.open, results, now, deliverable: canSend, flaps: memory.flaps, ignore: settings.ignore.checks,
  });
  let { open, notify, flaps } = step(deliverable);
  let message = composeMessage({
    notify, host, brand: settings.brand, now, timeZone: settings.timeZone,
    note: already === MAX_MESSAGES_PER_DAY - 1
      ? `This is message ${MAX_MESSAGES_PER_DAY} from this watchdog in a day. Until the day is up it sends no more reminders; ` +
        'anything newly broken, and anything that comes right, is still sent. What is wrong meanwhile is on the Security page of the portal and in the command above.'
      : '',
  });
  // Only a message of nothing but reminders is held back by the day's
  // count: one that says something is newly broken, or working again, goes
  // whatever came before it. The reminders are not marked as sent, so they
  // go once the day is up.
  if (message && quiet && message.kind === 'reminder') {
    say(`watchdog: ${MAX_MESSAGES_PER_DAY} messages have gone in the last day, and after that many only what is newly broken or working again is sent, so this reminder was NOT sent (it goes once the day is up): ${message.subject}`);
    ({ open, flaps } = step(false));
    message = null;
  } else if (message && !deliverable) {
    say(`watchdog: NOBODY WAS TOLD, because no route for alerts is set: ${message.subject}`);
    say(`watchdog:   put ALERT_EMAIL=you@yourdomain in ${ENV_FILE}, then: ${SELF} --test-alert`);
    message = null;
  }

  // ---- telling them, and what would not go last time
  // Twenty seconds a send: three routes that all hang still finish inside this run.
  const report = await dispatch({ outbox: state.outbox, message, routes, now, secrets, timeoutMs: 20_000 });
  const stamp = now.toISOString();
  const nextRoutes = {};
  for (const [name, r] of Object.entries(routes)) {
    const before = state.routes[name] ?? {};
    nextRoutes[name] = {
      configured: r.configured, to: r.to ?? '', why: r.why ?? '',
      lastOkAt: before.lastOkAt ?? null, lastError: before.lastError ?? '', lastErrorAt: before.lastErrorAt ?? null,
    };
  }
  for (const s of report.sent) {
    nextRoutes[s.route].lastOkAt = stamp;
    say(`watchdog: told by ${routes[s.route]?.label ?? s.route}${s.late ? ' (kept from an earlier run)' : ''}: ${s.subject} -- ${s.detail}`);
  }
  for (const f of report.failed) {
    Object.assign(nextRoutes[f.route], { lastError: f.error, lastErrorAt: stamp });
    say(`watchdog: COULD NOT TELL by ${routes[f.route]?.label ?? f.route} (attempt ${f.attempts}): ${f.error}. It is kept and tried again on the next run: ${f.subject}`);
  }
  for (const d of report.dropped) say(`watchdog: gave up sending by ${d.route}, because ${d.why}: ${d.subject}`);

  // ---- the outside check: only when nothing is broken, so that it raises
  // the alarm by itself when this server cannot. A warning is not broken,
  // and neither is what WATCHDOG_IGNORE names: the owner has said they know,
  // and an outside alarm that rings for good over it would be ignored on the
  // day the whole server is gone.
  const beforePing = state.routes.ping ?? {};
  nextRoutes.ping = {
    configured: Boolean(settings.ping.url), to: settings.ping.host, why: settings.ping.problem,
    lastOkAt: beforePing.lastOkAt ?? null, lastError: beforePing.lastError ?? '', lastErrorAt: beforePing.lastErrorAt ?? null,
  };
  if (settings.ping.url && !n.fail) {
    try {
      await fetchPing({ url: settings.ping.url });
      nextRoutes.ping.lastOkAt = stamp;
    } catch (err) {
      const error = scrub(err.message, secrets).slice(0, 300);
      Object.assign(nextRoutes.ping, { lastError: error, lastErrorAt: stamp });
      say(`watchdog: the outside check could not be visited: ${error}`);
    }
  }

  // ---- what the next run, the portal and the doctor read
  const sent = [...state.sent, ...(message ? [{ at: stamp, kind: message.kind, subject: message.subject }] : [])].slice(-60);
  const saved = saveState(settings.paths, {
    version: 1,
    host,
    ranAt: stamp,
    tookMs: Date.now() - started,
    checks: results,
    open,
    memory: { ...memory, flaps },
    routes: nextRoutes,
    outbox: report.outbox,
    sent,
  });
  if (loaded.note) say(`watchdog: ${loaded.note}.`);
  if (saved.error) {
    say(saved.file
      ? `watchdog: its notes could not be written (${saved.error}) and are kept in ${saved.file} until they can be.`
      : `watchdog: its notes could not be written anywhere (${saved.error}), so the next run may say again what this one said.`);
  }

  if (verbose) print(results, { all: true });
  else print(results, { all: false });
  say(`watchdog: ${tally(n)}`);
  return 0;
}

let code;
try {
  code = await main();
} catch (err) {
  // Whatever it was, it is the watchdog's own fault and not a reason for its
  // unit to fail: said here, in the journal, and the next run starts afresh.
  console.error(scrub(`watchdog: stopped by an error of its own: ${err?.stack || err}`, secrets));
  code = byHand ? 1 : 0;
}
// Said, not left to happen: a mail transport can leave a connection open
// that would otherwise keep this process alive until the deadline.
process.exit(code);
