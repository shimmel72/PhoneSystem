import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  STALE_AFTER_MS as BACKUP_STALE_AFTER_MS, backupSettings, bytesText, plainEnv, readStatus, span,
} from './backup.mjs';
import { covers, servedCertificate } from './certificates.mjs';
import { httpSettings, isTrue, tlsEndpoint } from './asterisk-http.mjs';
import { asteriskJails } from './switch-logs.mjs';
import { parseRegistrarHost } from '../../server/src/lib/sip.js';
import { readWatchdogState, watchdogPaths } from '../../server/src/lib/watchdog-state.js';

/**
 * What scripts/watchdog.mjs checks, when it tells somebody, and how -- and
 * what the doctor says about the watchdog itself.
 *
 * Until this existed nothing told anybody when Asterisk stopped, the carrier
 * trunk dropped, the disk filled, a certificate was about to run out, the
 * sync stopped or the backups did. The doctor knows how to find every one of
 * those, and is run by hand, by somebody who already suspects something.
 *
 * Three parts, kept apart so each can be tested without the others:
 *
 *   the checks     one small function each. Whatever a check runs -- systemctl,
 *                  the Asterisk console, fail2ban-client -- it runs through the
 *                  `run` it is handed, so a test can hand it a stand-in. Each
 *                  answers ok, warn, fail, or skip: "not checked", for what
 *                  cannot be asked on this machine. A skip never alerts.
 *   the alerting   advance(): a check has to be wrong on two runs in a row
 *                  before anybody is told, they are told once, reminded every
 *                  six hours while it stays wrong, and told once when it is
 *                  right again. A check that flaps is quietened on its own,
 *                  and what WATCHDOG_IGNORE names is never told.
 *   the delivery   dispatch(): each route -- email, a text, a webhook -- is
 *                  tried on its own, and what one of them could not send is
 *                  kept and tried again on the next run.
 *
 * Nothing in this file imports the server's database module, and nothing it
 * imports does. The watchdog is what speaks when the database will not open.
 */

const APP = path.join(import.meta.dirname, '..', '..');
const DOCTOR = `sudo node ${path.join(APP, 'scripts', 'asterisk-doctor.mjs')}`;
const LOOK = `sudo node ${path.join(APP, 'scripts', 'watchdog.mjs')} --once --verbose`;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const GB = 1024 ** 3;

/** A check has to be wrong on this many runs in a row before anybody is told. */
export const ALERT_AFTER_RUNS = 2;
/** While it stays wrong, they are told again this often. */
export const REMIND_AFTER_MS = 6 * HOUR;
/**
 * The most messages in any 24 hours that carry nothing but reminders.
 *
 * Only reminders. Something newly broken, and something that has come right
 * again, are always sent: a cap that counted them was used up in three hours
 * by one check flapping, and then said nothing for the rest of the day about
 * Asterisk stopping. A check that flaps is quietened on its own instead (see
 * FLAP_RECOVERIES below), so it cannot fill a mailbox and teach somebody to
 * filter the watchdog out of it.
 */
export const MAX_MESSAGES_PER_DAY = 24;

/**
 * A check that has come right this many times in the last day is flapping:
 * wrong, right, wrong again. From then on its "working again" waits until it
 * has stayed working for FLAP_SETTLE_MS -- twice as long for each further
 * time in the day, up to REMIND_AFTER_MS -- and if it goes wrong again while
 * waiting, nothing new is sent: as far as anybody was told it never stopped
 * being wrong, and the reminders every six hours carry on. So a check that
 * flaps all day is a handful of messages, not one every quarter of an hour.
 */
export const FLAP_RECOVERIES = 2;
export const FLAP_SETTLE_MS = HOUR;

/** The checks there are, by the name WATCHDOG_IGNORE uses for each. */
export const CHECK_IDS = ['portal', 'manager-link', 'asterisk', 'trunks', 'phones', 'disk', 'certificates', 'sync', 'backups', 'fail2ban', 'update-phones', 'test-call', 'outside-call'];

/**
 * Disk: a warning below 15% free, a failure below 7% free or below 1 GB.
 *
 * And on a large disk, where a percentage alone would cry wolf: 100 GB or
 * more free is never a warning, 20 GB or more free is never a failure. A
 * full disk has taken this deployment down before, so the failure line is
 * where there is still room to act, not where it has already happened.
 */
export const DISK = { warnPercent: 15, failPercent: 7, alwaysFailBelow: GB, neverFailAbove: 20 * GB, neverWarnAbove: 100 * GB };

/**
 * Certificates: a warning with fewer than 21 days left, a failure with fewer
 * than 7. certbot renews at 30, so 21 is nine days of renewals not happening.
 */
export const CERTIFICATE = { warnDays: 21, failDays: 7 };

/** Below this many registered phones, half of them dropping off is one office going home. */
export const HANDFUL = 5;
/** A lower number of phones that has lasted this long is the number of phones. */
export const PHONES_ACCEPT_AFTER_MS = DAY;
/** The sync runs every minute. Ten without a run is not a late one. */
export const SYNC_STALE_AFTER_MS = 10 * MINUTE;

/** What one route could not send is kept this long, and this many of them. */
export const OUTBOX_MAX_AGE_MS = DAY;
export const OUTBOX_MAX_PER_ROUTE = 10;

// ---------------------------------------------------------------- settings ---

const emailsIn = (raw) => String(raw ?? '').match(/[^\s<>,;"']+@[^\s<>,;"']+\.[^\s<>,;"']+/g) ?? [];
/** The addresses server/.env.example ships with. Mail to them reaches nobody. */
const placeholder = (address) => /@(.*\.)?(example\.(com|org|net)|localhost)$/i.test(address);

/** A number the texting provider can be given, or '' for one it cannot. */
function mobileNumber(raw) {
  const set = String(raw ?? '').trim();
  if (!/^[+\d\s().-]+$/.test(set)) return '';
  const digits = set.replace(/\D/g, '');
  if (set.startsWith('+')) return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : '';
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return '';
}

/**
 * Where a webhook may go: https, and nowhere else.
 *
 * An alert says what is wrong with this server -- which service is down, how
 * full the disk is -- and plain http would carry that across the internet in
 * clear. A username or password in the address is refused as well: it would
 * be a credential kept in a setting that the doctor and the portal describe.
 */
export function validateWebhookUrl(raw, name = 'ALERT_WEBHOOK_URL') {
  const set = String(raw ?? '').trim();
  const none = (problem) => ({ url: '', host: '', problem });
  if (!set) return none('');
  let url;
  try {
    url = new URL(set);
  } catch {
    return none(`${name} is not a web address, so nothing is sent there. It has to start with https://`);
  }
  if (url.protocol !== 'https:') {
    return none(`${name} does not start with https://, so nothing is sent there: an alert describes what is wrong with this server, and anything but https would send that in clear.`);
  }
  if (url.username || url.password) {
    return none(`${name} has a username or password in it, so nothing is sent there. Use an address that needs neither.`);
  }
  return { url: url.href, host: url.host, problem: '' };
}

/** The outside check's address. http is allowed: a monitor on the same network has no certificate. */
export function validatePingUrl(raw) {
  const set = String(raw ?? '').trim();
  const none = (problem) => ({ url: '', host: '', problem });
  if (!set) return none('');
  let url;
  try {
    url = new URL(set);
  } catch {
    return none('WATCHDOG_PING_URL is not a web address, so nothing is fetched. It has to start with https://');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return none('WATCHDOG_PING_URL does not start with https:// (or http://), so nothing is fetched.');
  }
  if (url.username || url.password) {
    return none('WATCHDOG_PING_URL has a username or password in it, so nothing is fetched. Use an address that needs neither.');
  }
  return { url: url.href, host: url.host, problem: '' };
}

/**
 * WATCHDOG_IGNORE: what the owner has said to stop being told about.
 *
 * Some things stay wrong on purpose, or for somebody else to put right: a
 * customer's own carrier trunk with a password they never fixed, a check
 * that cannot be made sense of on this one server. Without a way to say so,
 * the only way to stop a reminder every six hours -- and to get the outside
 * check visited again, which stops while anything is broken -- was to
 * switch the whole watchdog off.
 *
 * A comma-separated list of check names (CHECK_IDS), and of single carrier
 * trunks by the name the switch gives them (trunk-12), so that one
 * customer's trunk can be left alone while the platform's own is still
 * watched. What is ignored is still checked and still shown on the Security
 * page and by `--once --verbose`; it is only never sent, and does not stop
 * the outside check. A name that is neither is said, not guessed at.
 */
export function ignoreSettings(raw) {
  const checks = [];
  const trunks = [];
  const unknown = [];
  for (const part of String(raw ?? '').split(/[\s,;]+/)) {
    const name = part.trim().toLowerCase();
    if (!name) continue;
    if (CHECK_IDS.includes(name)) checks.includes(name) || checks.push(name);
    else if (/^trunk-\d+$/.test(name)) trunks.includes(name) || trunks.push(name);
    else unknown.push(name.slice(0, 40));
  }
  const problems = unknown.length
    ? [`WATCHDOG_IGNORE names ${unknown.slice(0, 5).map((u) => `"${u}"`).join(', ')}, which ${unknown.length === 1 ? 'is' : 'are'} not something the watchdog checks, so ${unknown.length === 1 ? 'it changes' : 'they change'} nothing. ` +
      `It takes these names: ${CHECK_IDS.join(', ')}, or one carrier trunk as trunk-<number>.`]
    : [];
  return { checks, trunks, problems };
}

/**
 * Every setting, with a default that is safe on the server as it is.
 *
 * None of them has to be set. With nothing set the watchdog still runs every
 * check and writes down what it found; what it cannot do is tell anybody,
 * and the doctor and the portal both say so.
 *
 * Where alerts are emailed follows the rule the outbound-ceiling and 911
 * emails already use: ALERT_EMAIL, and failing that MAIL_FROM.
 */
export function watchdogSettings({ env = process.env, serverDir }) {
  const paths = watchdogPaths(env, serverDir);
  const problems = [];
  const value = (name) => String(env[name] ?? '').trim();
  const root = value('PHONESYSTEM_HOST_ROOT') || '/';
  const backup = backupSettings({ env, serverDir });

  // ---- email
  let email = { to: [], source: null };
  const named = emailsIn(value('ALERT_EMAIL'));
  if (value('ALERT_EMAIL') && !named.length) problems.push('ALERT_EMAIL is set but there is no email address in it.');
  if (named.some(placeholder)) problems.push('ALERT_EMAIL is still the example address, which reaches nobody.');
  const real = named.filter((a) => !placeholder(a));
  if (real.length) {
    email = { to: [...new Set(real)].slice(0, 10), source: 'ALERT_EMAIL' };
  } else {
    const from = emailsIn(value('MAIL_FROM')).filter((a) => !placeholder(a));
    if (from.length) email = { to: from.slice(0, 1), source: 'MAIL_FROM' };
  }

  // ---- a text
  const sms = { to: '', live: false, why: '' };
  if (value('ALERT_SMS')) {
    sms.to = mobileNumber(value('ALERT_SMS'));
    if (!sms.to) problems.push('ALERT_SMS is not a number a text can be sent to. Write it in full, like +14155550123.');
    // The portal's own rule for which texting provider runs
    // (server/src/services/sms-provider.js): Telnyx when SMS_PROVIDER says
    // so, or says nothing and there is a Telnyx key. Anything else writes
    // texts to a log, and a log is not somebody's phone.
    const provider = value('SMS_PROVIDER').toLowerCase() || (value('TELNYX_API_KEY') ? 'telnyx' : 'simulated');
    // And a text has to leave from something: the platform's own number, or
    // a messaging profile the carrier picks one from. The portal's texts can
    // also leave from a customer's number; an alert about the platform has
    // no customer.
    const sender = Boolean(value('SMS_FROM_NUMBER') || value('TELNYX_MESSAGING_PROFILE_ID'));
    sms.live = provider === 'telnyx' && Boolean(value('TELNYX_API_KEY')) && sender;
    if (!sms.live) {
      sms.why = provider !== 'telnyx'
        ? `the portal's texting provider is "${provider}", which sends nothing, so no text is sent`
        : !value('TELNYX_API_KEY')
          ? 'SMS_PROVIDER is telnyx but TELNYX_API_KEY is not set, so no text can be sent'
          : 'there is no number to send a text from: set SMS_FROM_NUMBER (a number of yours that can send texts) or TELNYX_MESSAGING_PROFILE_ID in server/.env';
    }
  }

  // ---- a webhook, and the outside check
  const webhook = validateWebhookUrl(value('ALERT_WEBHOOK_URL'));
  if (webhook.problem) problems.push(webhook.problem);
  const ping = validatePingUrl(value('WATCHDOG_PING_URL'));
  if (ping.problem) problems.push(ping.problem);
  const ignore = ignoreSettings(value('WATCHDOG_IGNORE'));
  problems.push(...ignore.problems);

  // ---- what is watched, found the way the portal finds it
  const port = /^\d+$/.test(value('PORT')) ? Number(value('PORT')) : 4000;
  let portal = null;
  try {
    const base = value('PUBLIC_BASE_URL') ? new URL(value('PUBLIC_BASE_URL')) : null;
    if (base?.protocol === 'https:') portal = { host: base.hostname, port: base.port ? Number(base.port) : 443 };
  } catch {
    portal = null;
  }

  return {
    problems,
    paths,
    // The phones that were registered before the last update (lib/phones-back.mjs).
    phonesFile: path.join(path.dirname(paths.stateFile), 'phones-before-update.json'),
    root,
    brand: value('PLATFORM_NAME').slice(0, 60) || 'Phone system',
    timeZone: value('PLATFORM_TIMEZONE'),
    email,
    sms,
    smsFrom: value('SMS_FROM_NUMBER'),
    smsProfile: value('TELNYX_MESSAGING_PROFILE_ID'),
    webhook,
    ping,
    ignore: { checks: ignore.checks, trunks: ignore.trunks },
    healthUrl: `http://127.0.0.1:${port}/api/health`,
    dbPath: backup.dbPath,
    backupStatusFile: backup.statusFile,
    backupTimerFile: path.join(root, 'etc/systemd/system/phonesystem-backup.timer'),
    sipJailFile: path.join(root, 'etc/fail2ban/jail.d/phonesystem-asterisk.conf'),
    asteriskEtc: backup.asteriskEtc,
    registrarHost: parseRegistrarHost(value('SIP_REGISTRAR_HOST')).host,
    sipTlsPort: /^\d+$/.test(value('SIP_PORT_TLS')) ? Number(value('SIP_PORT_TLS')) : 5061,
    portal,
    // The filesystems a full one of which stops something.
    places: [
      { label: 'the database', path: path.dirname(backup.dbPath) },
      { label: 'call recordings', path: backup.media.recordings },
      { label: 'voicemail', path: backup.media.voicemail },
      { label: 'files sent in team chat', path: backup.media.chat },
      { label: 'the logs', path: path.join(root, 'var/log') },
      { label: "Asterisk's spool", path: path.join(root, 'var/spool/asterisk') },
    ],
  };
}

// ----------------------------------------------------------------- secrets ---

/**
 * Every value in the environment that is a credential, so that none can leave
 * in an alert, a log line or the state file.
 *
 * server/.env has been read into this process by the time anything is
 * composed. No check puts a setting's value in what it says -- but what a
 * check says includes what a command printed and what a mail server or a
 * webhook answered, and this is the net under all of that. The webhook and
 * outside-check addresses count: for Slack and for healthchecks.io the
 * address is the credential.
 *
 * Only values of eight characters or more. A short one (PARK_KEY_START=2
 * matches the name pattern) would have every "2" in every alert blanked out.
 */
export function secretsOf(env = process.env) {
  const out = new Set();
  for (const [name, raw] of Object.entries(env)) {
    const value = String(raw ?? '').trim();
    if (value.length < 8) continue;
    if (/PASS|SECRET|TOKEN|KEY|CREDENTIAL|SERVICE_ACCOUNT|DATABASE_URL|WEBHOOK_URL|PING_URL/i.test(name)) {
      out.add(value);
      // The part after the host as well: it is what makes the address a secret.
      if (/^https?:\/\//i.test(value)) {
        try {
          const url = new URL(value);
          if (`${url.pathname}${url.search}`.length >= 8) out.add(`${url.pathname}${url.search}`);
        } catch {
          // Not an address after all; the whole value is already in.
        }
      }
    }
  }
  // Longest first, so a secret that contains another is taken whole.
  return [...out].sort((a, b) => b.length - a.length);
}

/** `text` with every secret in it replaced. */
export function scrub(text, secrets = []) {
  let out = String(text ?? '');
  for (const secret of secrets) if (secret) out = out.split(secret).join('[hidden]');
  return out;
}

const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();

// ---------------------------------------------------------------- commands ---

/**
 * Runs a command and says what happened, without ever throwing.
 *
 * The environment handed on is PATH and nothing else of ours: server/.env
 * has been read into this process, and systemctl has no business inheriting
 * the portal's credentials.
 */
export function commandRunner({ env = plainEnv(), timeoutMs = 8000 } = {}) {
  return (command, args = [], options = {}) => {
    const r = spawnSync(command, args, {
      encoding: 'utf8',
      env,
      timeout: options.timeoutMs ?? timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 8 * 1024 * 1024,
    });
    return {
      missing: r.error?.code === 'ENOENT',
      timedOut: r.error?.code === 'ETIMEDOUT',
      status: r.status,
      stdout: r.stdout ?? '',
      stderr: r.stderr ?? '',
    };
  };
}

/**
 * Some properties of a systemd unit, as an object -- or null when systemd
 * cannot be asked here at all (no systemctl, or one that cannot reach
 * systemd, as in a container). "Could not ask" is never "it is stopped".
 *
 * With `unixTime`, timestamps come back as seconds since 1970 where this
 * systemd can do that, and `plainTime` is set where it cannot.
 */
export function unitProperties(run, unit, props, { unixTime = false } = {}) {
  const args = ['show', unit, ...props.flatMap((p) => ['-p', p])];
  const parse = (text) => {
    const found = {};
    for (const line of String(text ?? '').split('\n')) {
      const m = /^([A-Za-z]+)=(.*)$/.exec(line.trim());
      if (m && props.includes(m[1])) found[m[1]] = m[2].trim();
    }
    return found;
  };
  let r = run('systemctl', unixTime ? [...args, '--timestamp=unix'] : args);
  if (r.missing) return null;
  let found = parse(r.stdout);
  if (!Object.keys(found).length && unixTime) {
    r = run('systemctl', args);
    found = parse(r.stdout);
    if (Object.keys(found).length) found.plainTime = true;
  }
  return Object.keys(found).length ? found : null;
}

// ------------------------------------------------------------------ results ---

const ok = (id, name, detail) => ({ id, name, level: 'ok', detail });
const skip = (id, name, detail) => ({ id, name, level: 'skip', detail });
const wrong = (level, id, name, { title, detail, impact, fix }) => ({ id, name, level, title, detail, impact, fix });

// --------------------------------------------------------------- the portal ---

/**
 * Asks the portal's health check. Resolves to { ok, body } or { ok: false,
 * error }, never rejects.
 */
export async function askHealth({ url, fetch: fetcher = globalThis.fetch, timeoutMs = 5000 }) {
  try {
    const res = await fetcher(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
    if (!res.ok) return { ok: false, error: `it answered ${res.status}` };
    const body = await res.json().catch(() => null);
    if (!body || body.ok !== true) return { ok: false, error: 'it answered, but not with the health check\'s answer' };
    return { ok: true, body };
  } catch (err) {
    const cause = err?.cause?.code || err?.code || '';
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return { ok: false, error: `no answer in ${timeoutMs / 1000} seconds` };
    return { ok: false, error: cause === 'ECONNREFUSED' ? 'nothing is listening there' : oneLine(cause || err?.message || 'the request failed') };
  }
}

/**
 * The portal: /api/health answers on this machine, and the service is one
 * systemd is running.
 *
 * Both, because they fail apart. A portal that answers but was started by
 * hand is one restart of the server away from not being there.
 */
export function checkPortal({ health, url, run }) {
  const NAME = 'The portal';
  const unit = unitProperties(run, 'phonesystem.service', ['LoadState', 'ActiveState', 'Result']);
  const known = unit && unit.LoadState && unit.LoadState !== 'not-found';
  const says = known ? `systemd says the phonesystem service is ${unit.ActiveState}${unit.Result && unit.Result !== 'success' ? ` (${unit.Result})` : ''}` : '';
  if (!health.ok) {
    return wrong('fail', 'portal', NAME, {
      title: 'The portal is not answering',
      detail: `the portal did not answer its health check at ${url}: ${health.error}${says ? ` -- ${says}` : ''}`,
      impact: 'Nobody can sign in to the portal or change anything, the mobile app cannot sign in or be woken for a call, ' +
        'and call history is not being recorded. Calls between phones that are already registered still connect.',
      fix: 'sudo systemctl status phonesystem --no-pager   (what it last said: sudo journalctl -u phonesystem -n 40 --no-pager)',
    });
  }
  if (known && !['active', 'activating', 'reloading'].includes(unit.ActiveState)) {
    return wrong('warn', 'portal', NAME, {
      title: 'The portal is running outside its service',
      detail: `the portal answers its health check, but ${says} -- so what is answering was started by hand`,
      impact: 'Nothing for customers now. But it will not come back by itself after the server restarts, or if it stops.',
      fix: 'sudo systemctl status phonesystem --no-pager',
    });
  }
  return ok('portal', NAME, `answering its health check${known ? ', and its service is active' : ''}`);
}

/**
 * The portal's own link to the switch: the manager interface (AMI) it hears
 * every call and registration over.
 *
 * It breaks on its own -- Asterisk restarted and the portal has not got back
 * in, manager.conf changed -- and nothing looks wrong from a phone. What
 * stops is everything the portal knows about calls, which includes the
 * record each one is billed from.
 */
export function checkManagerLink({ health }) {
  const NAME = "The portal's link to Asterisk";
  if (!health.ok) return skip('manager-link', NAME, 'not checked: the portal is not answering, which is reported above');
  const driver = String(health.body.asterisk_driver ?? '');
  if (driver !== 'ami') return skip('manager-link', NAME, `not checked: this portal is not connected to a real switch (ASTERISK_DRIVER is ${driver || 'not set'})`);
  if (typeof health.body.asterisk_connected !== 'boolean') {
    return skip('manager-link', NAME, 'not checked: this portal does not say whether it is connected (it will once it has been restarted on this version)');
  }
  if (health.body.asterisk_connected) return ok('manager-link', NAME, 'the portal is connected to Asterisk\'s manager interface');
  return wrong('fail', 'manager-link', NAME, {
    title: 'The portal has lost its link to Asterisk',
    detail: "the portal is running but is not connected to Asterisk's manager interface (AMI)",
    impact: 'Calls still connect. But the portal shows no live calls, does not see phones come and go, and records no call history -- so calls made now are missing from history and from billing.',
    fix: `${DOCTOR}   (it says which half of the link is broken)`,
  });
}

// ----------------------------------------------------------------- Asterisk ---

/**
 * Asterisk is running and answering its console.
 *
 * Asked the way the doctor asks -- `asterisk -rx` -- because a process that
 * exists and a switch that answers are different things, and only the second
 * one carries calls. A console that cannot be reached by somebody who is not
 * root is "not checked", not "stopped": the socket is root's.
 */
export function checkAsterisk({ run, isRoot = true }) {
  const NAME = 'Asterisk';
  const r = run('asterisk', ['-rx', 'core show uptime seconds']);
  if (r.missing) return skip('asterisk', NAME, 'not checked: there is no asterisk command on this machine');
  const up = /System uptime:\s*(\d+)/i.exec(r.stdout);
  if (up) return ok('asterisk', NAME, `running and answering (up ${span(Number(up[1]) * 1000)})`);

  const unit = unitProperties(run, 'asterisk.service', ['LoadState', 'ActiveState', 'Result']);
  const known = unit && unit.LoadState && unit.LoadState !== 'not-found';
  const stopped = known && ['inactive', 'failed', 'deactivating'].includes(unit.ActiveState);
  const impact = 'No phone can make or receive a call, and no app can connect.';
  const fix = 'sudo systemctl status asterisk --no-pager   (what it last said: sudo journalctl -u asterisk -n 40 --no-pager; to start it: sudo systemctl start asterisk)';
  if (stopped) {
    return wrong('fail', 'asterisk', NAME, {
      title: 'Asterisk is not running',
      detail: `systemd says the asterisk service is ${unit.ActiveState}${unit.Result && unit.Result !== 'success' ? ` (${unit.Result})` : ''}, and it does not answer its console`,
      impact,
      fix,
    });
  }
  if (!isRoot) return skip('asterisk', NAME, 'not checked: only root can ask Asterisk whether it is answering -- run this with sudo');
  if (r.status === 0 && oneLine(r.stdout)) {
    return skip('asterisk', NAME, 'not checked: Asterisk answered its console with something this does not understand');
  }
  if (r.timedOut) {
    return wrong('fail', 'asterisk', NAME, {
      title: 'Asterisk is not answering',
      detail: 'Asterisk did not answer its console within 8 seconds: the process is there and it is stuck',
      impact: 'Calls are probably failing: a switch that cannot answer its own console is usually not answering phones either.',
      fix: 'sudo journalctl -u asterisk -n 40 --no-pager   (restarting it drops the calls in progress: sudo systemctl restart asterisk)',
    });
  }
  return wrong('fail', 'asterisk', NAME, {
    title: 'Asterisk is not running',
    detail: `Asterisk does not answer its console${known ? ` (systemd says the service is ${unit.ActiveState})` : ''}`,
    impact,
    fix,
  });
}

/** `pjsip show registrations`, as [{ name, uri, status }]. */
export function parseRegistrations(text) {
  const out = [];
  for (const line of String(text ?? '').split('\n')) {
    const m = /^\s*([^\s/<]+)\/(sips?:\S+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const status = /\b(Unregistered|Registered|Rejected|Stopped|Stopping)\b/.exec(m[3]);
    out.push({ name: m[1], uri: m[2], status: status ? status[1] : 'in a state this does not know' });
  }
  return out;
}

/** `pjsip show contacts`, as [{ aor, uri, status }]. */
export function parseContacts(text) {
  const out = [];
  for (const line of String(text ?? '').split('\n')) {
    const m = /^\s*Contact:\s+(\S+)\s+(\S+)\s+(\S+)/.exec(line);
    if (!m || m[1].startsWith('<')) continue;
    const slash = m[1].indexOf('/');
    if (slash < 1) continue;
    out.push({ aor: m[1].slice(0, slash), uri: m[1].slice(slash + 1), status: m[3] });
  }
  return out;
}

/**
 * Why the switch was not asked about its trunks or its phones: `asterisk` is
 * how the check of Asterisk itself came out. One alert for a stopped switch,
 * not three.
 */
const notAsked = (asterisk) => (asterisk === 'fail'
  ? 'not checked: Asterisk is not answering, which is reported above'
  : 'not checked: Asterisk could not be asked on this machine');

/** Whether either command's answer is one Asterisk gives when it understood the question. */
const answered = (text) => /Objects found|No objects found/i.test(String(text ?? ''));
const unreachable = (status) => /^(Unavail|Unreachable)/i.test(status);
/**
 * Which contacts are the carrier's and not a phone's. The generated trunks
 * are trunk-<id>; the hand-installed emergency route is telnyx-emergency-aor
 * (deploy/asterisk/pjsip-emergency.conf). The AI receptionist's provider is
 * neither a phone nor the carrier.
 *
 * Those names and no others: a phone's begins with its account's, and there are
 * accounts called "Emergency Vet Clinic".
 */
const emergencyAor = (aor) => /^telnyx-emergency(?:-aor)?$/i.test(aor);
export const carrierAor = (aor) => /^trunk-\d+$/.test(aor) || emergencyAor(aor);
const providerAor = (aor) => aor === 'ai-agent';

/**
 * The carrier trunks: each registration the switch holds with the carrier is
 * Registered, and each carrier address it checks is answering.
 *
 * The same two things the doctor reads, asked of the switch and not of the
 * database: the portal's own column for a trunk's state says "registered"
 * whatever is true.
 */
export function checkTrunks({ run, asterisk = 'ok', ignore = [] }) {
  const NAME = 'The carrier trunk';
  if (asterisk !== 'ok') return skip('trunks', NAME, notAsked(asterisk));
  const regs = run('asterisk', ['-rx', 'pjsip show registrations']);
  const contacts = run('asterisk', ['-rx', 'pjsip show contacts']);
  if (regs.missing || contacts.missing) return skip('trunks', NAME, 'not checked: there is no asterisk command on this machine');
  const look = 'sudo asterisk -rx "pjsip show registrations"';

  if (/No such command/i.test(contacts.stdout)) {
    return wrong('fail', 'trunks', NAME, {
      title: 'Asterisk is running with no SIP loaded',
      detail: 'Asterisk answers "No such command" to pjsip show contacts: its SIP module (res_pjsip) did not load',
      impact: 'Nothing can register and no call can be made or received: no phone, no app, no carrier trunk.',
      fix: `sudo asterisk -rx "module load res_pjsip.so"   (why it did not load: sudo journalctl -u asterisk -n 40 --no-pager; the whole picture: ${DOCTOR})`,
    });
  }
  if (!answered(contacts.stdout) && !answered(regs.stdout)) {
    return skip('trunks', NAME, 'not checked: Asterisk\'s answer about its trunks could not be understood');
  }

  const registrations = parseRegistrations(regs.stdout);
  const carrier = parseContacts(contacts.stdout).filter((c) => carrierAor(c.aor));
  // A trunk WATCHDOG_IGNORE names is still looked at, and said, but is not
  // what makes this a failure: its registration is <trunk>-reg and its
  // carrier address is <trunk>.
  const ignored = (name) => ignore.some((t) => name === t || name === `${t}-reg`);
  const allDown = registrations.filter((r) => r.status !== 'Registered');
  const allSilent = carrier.filter((c) => unreachable(c.status));
  const down = allDown.filter((r) => !ignored(r.name));
  const silent = allSilent.filter((c) => !ignored(c.aor));
  const leftAlone = [
    ...allDown.filter((r) => ignored(r.name)).map((r) => `${r.name} is ${r.status}`),
    ...allSilent.filter((c) => ignored(c.aor)).map((c) => `${c.aor} is not answering`),
  ];
  const aside = leftAlone.length ? ` (${leftAlone.join('; ')}, which WATCHDOG_IGNORE says to leave alone)` : '';
  if (!registrations.length && !carrier.length) {
    return skip('trunks', NAME, `not checked: the switch has no carrier trunk loaded to check (${DOCTOR} says whether it should have)`);
  }
  if (!down.length && !silent.length) {
    const parts = [];
    const fine = registrations.length - allDown.length;
    const answering = carrier.length - allSilent.length;
    if (registrations.length) parts.push(`${fine} registration${fine === 1 ? '' : 's'} with the carrier in place`);
    if (carrier.length) parts.push(`${answering} carrier address${answering === 1 ? '' : 'es'} answering`);
    return ok('trunks', NAME, `${parts.join(', ')}${aside}`);
  }

  const lines = [
    ...down.map((r) => `${r.name} (${r.uri}) is ${r.status}${r.status === 'Rejected' ? ': the carrier refused the username and password' : ''}`),
    ...silent.map((c) => `${c.aor} (${c.uri}) is not answering`),
  ];
  const ordinary = down.length > 0 || silent.some((c) => !emergencyAor(c.aor));
  const emergency = silent.some((c) => emergencyAor(c.aor));
  const impact = [];
  if (ordinary) impact.push('Calls from outside numbers may not arrive, and calls to outside numbers may fail. Calls between your own extensions still connect.');
  if (emergency) impact.push('The route kept for 911 and 933 is not reaching the carrier, so an emergency call may not connect by that road.');
  return wrong('fail', 'trunks', NAME, {
    title: ordinary ? 'The carrier trunk is down' : 'The emergency route to the carrier is not answering',
    detail: `${lines.join('; ')}${aside}`,
    impact: impact.join(' '),
    fix: `${look}   (then the whole picture: ${DOCTOR})`,
  });
}

/** How many phones and apps are registered: every contact that is not the carrier's and is not known to be unreachable. */
export function countPhones(contactsText) {
  return parseContacts(contactsText).filter((c) => !carrierAor(c.aor) && !providerAor(c.aor) && !unreachable(c.status)).length;
}

/**
 * Whether the number of registered phones has fallen off a cliff.
 *
 * `memory` is what the last run left: the number there was (`baseline`) and,
 * while a fall is being reported, when it began (`droppedAt`). The baseline
 * follows the count from run to run, so an evening of apps going home one by
 * one is nothing; it stops following the moment the count is under half of
 * it, so the second run in a row compares against the same number the first
 * did, and so does every reminder.
 *
 * A lower number that has lasted a day is the number of phones -- a customer
 * left -- and is taken as normal from then on. None at all never is.
 */
export function phonesVerdict({ count, memory = {}, now = new Date() }) {
  const NAME = 'Registered phones';
  const baseline = Number.isInteger(memory.baseline) && memory.baseline >= 0 ? memory.baseline : null;
  const follow = { baseline: count, droppedAt: null };
  const plain = `${count} phone${count === 1 ? '' : 's'} and apps registered`;
  if (baseline === null || baseline < HANDFUL || count * 2 >= baseline) {
    return { result: ok('phones', NAME, plain), memory: follow };
  }
  const droppedAt = Number.isNaN(Date.parse(memory.droppedAt ?? '')) ? now.toISOString() : memory.droppedAt;
  if (count > 0 && now.getTime() - Date.parse(droppedAt) >= PHONES_ACCEPT_AFTER_MS) {
    return {
      result: ok('phones', NAME, `${plain} -- down from ${baseline} a day ago, which has lasted, so this is taken as the normal number from now on`),
      memory: follow,
    };
  }
  return {
    result: wrong('fail', 'phones', NAME, {
      title: count === 0 ? 'No phone is registered' : 'More than half the phones have dropped off',
      detail: `${count === 0 ? 'no phone or app is' : `only ${count} phone${count === 1 ? ' or app is' : 's and apps are'}`} registered with the switch, and there were ${baseline} a few minutes before`,
      impact: count === 0
        ? 'No phone or app can receive a call, and most cannot make one.'
        : 'The phones that dropped off cannot receive calls. An office or a network losing its connection looks like this, and so does a certificate that has run out.',
      fix: `sudo asterisk -rx "pjsip show contacts"   (then the whole picture: ${DOCTOR})`,
    }),
    memory: { baseline, droppedAt },
  };
}

/** Registered phones, asked of the switch. Returns { result, memory }: the memory is kept for the next run. */
export function checkPhones({ run, asterisk = 'ok', memory = {}, now = new Date() }) {
  const NAME = 'Registered phones';
  const keep = (detail) => ({ result: skip('phones', NAME, detail), memory });
  if (asterisk !== 'ok') return keep(notAsked(asterisk));
  const r = run('asterisk', ['-rx', 'pjsip show contacts']);
  if (r.missing) return keep('not checked: there is no asterisk command on this machine');
  if (!answered(r.stdout)) return keep('not checked: Asterisk\'s answer about its phones could not be understood');
  return phonesVerdict({ count: countPhones(r.stdout), memory, now });
}

// --------------------------------------------------------------------- disk ---

/**
 * The filesystem a path is on -- or will be on, once it is made -- as
 * { id, free, total }, or null when nothing would say.
 */
export function filesystemOf(target) {
  let at = path.resolve(target);
  for (;;) {
    try {
      const st = fs.statfsSync(at);
      return { id: String(fs.statSync(at).dev), free: Number(st.bavail) * Number(st.bsize), total: Number(st.blocks) * Number(st.bsize) };
    } catch {
      const up = path.dirname(at);
      if (up === at) return null;
      at = up;
    }
  }
}

/**
 * Free space where a full disk stops something: the database, the
 * recordings and voicemail, the logs, Asterisk's spool. Each filesystem is
 * judged once, whatever of those is on it. The thresholds are DISK's.
 */
export function checkDisk({ places, statfs = filesystemOf }) {
  const NAME = 'Disk space';
  const by = new Map();
  for (const place of places) {
    let fsys = null;
    try {
      fsys = statfs(place.path);
    } catch {
      fsys = null;
    }
    if (!fsys || !(fsys.total > 0)) continue;
    const seen = by.get(fsys.id) ?? { ...fsys, labels: [], path: place.path };
    seen.labels.push(place.label);
    by.set(fsys.id, seen);
  }
  if (!by.size) return skip('disk', NAME, 'not checked: this machine would not say how full its disks are');

  const judged = [...by.values()].map((f) => {
    const percent = (f.free / f.total) * 100;
    let level = 'ok';
    if (percent < DISK.warnPercent && f.free < DISK.neverWarnAbove) level = 'warn';
    if ((percent < DISK.failPercent && f.free < DISK.neverFailAbove) || f.free < DISK.alwaysFailBelow) level = 'fail';
    return { ...f, percent, level, says: `${bytesText(f.free)} free of ${bytesText(f.total)} (${percent < 10 ? percent.toFixed(1) : Math.round(percent)}%) where ${f.labels.join(', ')} ${f.labels.length === 1 ? 'is' : 'are'} kept` };
  });
  const bad = judged.filter((f) => f.level !== 'ok').sort((a, b) => a.percent - b.percent);
  if (!bad.length) return ok('disk', NAME, judged.map((f) => f.says).join('; '));
  const level = bad.some((f) => f.level === 'fail') ? 'fail' : 'warn';
  return wrong(level, 'disk', NAME, {
    title: level === 'fail' ? 'The disk is almost full' : 'The disk is filling up',
    detail: bad.map((f) => f.says).join('; '),
    impact: level === 'fail'
      ? 'When it is full the portal cannot save a sign-in or a change, voicemail and recordings stop being kept, and Asterisk stops taking registrations. It has taken this service down before.'
      : 'Nothing yet. When it is full the portal cannot save a sign-in, voicemail and recordings stop being kept, and phones stop registering.',
    fix: `df -h ${bad[0].path}   (what is using it: sudo du -xh --max-depth=2 ${bad[0].path} 2>/dev/null | sort -h | tail -15; the logs in particular: ${DOCTOR})`,
  });
}

// ------------------------------------------------------------- certificates ---

/**
 * Where a certificate is handed out on this machine: the switch's, to apps
 * (http.conf's TLS port, 8089) and to desk phones on TLS (5061), and the
 * portal's, by whatever answers https here.
 *
 * All asked on this machine, by the name each is for. What the outside
 * world is handed by a proxy in front (Cloudflare) is that proxy's to keep
 * in date; what is here is what certbot on this server has to.
 */
export function certificateEndpoints({ httpConf, registrarHost = '', sipTlsPort = 5061, portal = null }) {
  const out = [];
  const http = httpSettings(httpConf ?? '');
  if (httpConf && isTrue(http.tlsenable)) {
    const at = tlsEndpoint(http);
    out.push({ what: "the switch's certificate, as apps are given it", host: at.host, port: at.port, servername: registrarHost, who: 'switch' });
  }
  if (httpConf !== null && httpConf !== undefined) {
    out.push({ what: "the switch's certificate, as desk phones on TLS are given it", host: '127.0.0.1', port: sipTlsPort, servername: registrarHost, who: 'switch' });
  }
  if (portal?.host) {
    out.push({ what: `the portal's certificate (${portal.host})`, host: '127.0.0.1', port: portal.port || 443, servername: portal.host, who: 'portal' });
  }
  return out;
}

/**
 * The certificates this server hands out, by how long each has left.
 *
 * Read off the wire with the helper the doctor uses, because the file on
 * disk is not what a phone gets: Asterisk goes on serving the old one until
 * it re-reads the file, which is how a renewed certificate still ran out.
 * Nothing listening at an address is "not checked" -- a server with no TLS
 * transport, or with its https elsewhere, has nothing there to expire.
 */
export async function checkCertificates({ endpoints, served = servedCertificate, now = new Date() }) {
  const NAME = 'Certificates';
  const read = [];
  const unread = [];
  for (const e of endpoints) {
    let r;
    try {
      r = await served({ host: e.host, port: e.port, servername: e.servername, timeoutMs: 4000 });
    } catch (err) {
      r = { error: err?.message || 'could not be read' };
    }
    if (!r?.cert) {
      unread.push(`${e.what}: ${r?.error || 'nothing answered'}`);
      continue;
    }
    // What answers https here is the portal's certificate only if it is for
    // the portal's name. Another site's certificate on the same server is
    // that site's to watch.
    if (e.who === 'portal' && e.servername && !covers(r.cert, e.servername)) {
      unread.push(`${e.what}: what answers there is a certificate for another name`);
      continue;
    }
    const days = Math.floor((r.cert.notAfter.getTime() - now.getTime()) / DAY);
    const until = r.cert.notAfter.toISOString().slice(0, 10);
    let level = 'ok';
    if (days < CERTIFICATE.warnDays) level = 'warn';
    if (days < CERTIFICATE.failDays) level = 'fail';
    read.push({
      ...e,
      days,
      level,
      says: r.cert.notAfter <= now
        ? `${e.what} RAN OUT on ${until}`
        : `${e.what} ${level === 'ok' ? 'is good until' : 'runs out on'} ${until} (${days} day${days === 1 ? '' : 's'})`,
    });
  }
  if (!read.length) {
    return skip('certificates', NAME, endpoints.length
      ? `not checked: no certificate is handed out on this machine (${unread.join('; ')})`
      : 'not checked: this server has no TLS set up to check');
  }
  const bad = read.filter((c) => c.level !== 'ok').sort((a, b) => a.days - b.days);
  if (!bad.length) return ok('certificates', NAME, read.map((c) => c.says).join('; '));
  const level = bad.some((c) => c.level === 'fail') ? 'fail' : 'warn';
  const expired = bad[0].days < 0;
  const hits = (who) => bad.some((c) => c.who === who);
  const impact = [];
  if (hits('switch')) {
    impact.push(expired
      ? 'Every app sits on "Registering..." and desk phones on TLS cannot connect.'
      : 'Nothing yet. On the day it runs out, every app sits on "Registering..." and desk phones on TLS cannot connect.');
  }
  if (hits('portal')) {
    impact.push(expired
      ? 'Browsers refuse to open the portal, and phones that fetch their settings over https stop getting them.'
      : 'Nothing yet. On the day it runs out, browsers refuse to open the portal and phones stop fetching their settings.');
  }
  return wrong(level, 'certificates', NAME, {
    title: expired ? 'A certificate has run out' : `A certificate runs out in ${bad[0].days} day${bad[0].days === 1 ? '' : 's'}`,
    detail: bad.map((c) => c.says).join('; '),
    impact: impact.join(' '),
    fix: `${DOCTOR}   (it says why certbot has not renewed it, and what to type)`,
  });
}

// ---------------------------------------------------------------- the sync ---

/**
 * The timer that pushes the portal's configuration into Asterisk: running,
 * its last run a success, and that run recent.
 *
 * A server with no such timer is the doctor's to report -- it is a step of
 * the installation -- and is "not checked" here. This is for the timer that
 * was working and stopped.
 */
export function checkSync({ run, now = new Date() }) {
  const NAME = 'Configuration sync';
  const timer = unitProperties(run, 'phonesystem-sync.timer', ['LoadState', 'ActiveState', 'UnitFileState', 'LastTriggerUSec'], { unixTime: true });
  if (!timer) return skip('sync', NAME, 'not checked: systemd cannot be asked on this machine');
  if (timer.LoadState === 'not-found') return skip('sync', NAME, `not checked: no sync timer is installed on this machine (${DOCTOR} says how to install it)`);
  const impact = 'Changes saved in the portal are not reaching the phones: a new extension, number or password does nothing until this runs again. Calls already set up are not affected.';
  if (timer.ActiveState !== 'active') {
    return wrong('fail', 'sync', NAME, {
      title: 'The configuration sync is switched off',
      detail: `the timer phonesystem-sync.timer is ${timer.ActiveState || 'not running'}${timer.UnitFileState ? ` (${timer.UnitFileState})` : ''}`,
      impact,
      fix: 'sudo systemctl enable --now phonesystem-sync.timer',
    });
  }
  const service = unitProperties(run, 'phonesystem-sync.service', ['Result', 'ActiveState']) ?? {};
  if (service.Result && service.Result !== 'success') {
    return wrong('fail', 'sync', NAME, {
      title: 'The configuration sync is failing',
      detail: `the last run of phonesystem-sync failed (${service.Result})`,
      impact,
      fix: 'sudo journalctl -u phonesystem-sync -n 40 --no-pager',
    });
  }
  const at = /^@(\d+)/.exec(timer.LastTriggerUSec ?? '');
  if (at) {
    const age = now.getTime() - Number(at[1]) * 1000;
    if (age > SYNC_STALE_AFTER_MS) {
      return wrong('fail', 'sync', NAME, {
        title: 'The configuration sync has stopped running',
        detail: `phonesystem-sync last ran ${span(age)} ago, and it should run every minute`,
        impact,
        fix: 'sudo systemctl status phonesystem-sync.timer phonesystem-sync --no-pager   (to run it now: sudo systemctl start phonesystem-sync)',
      });
    }
    return ok('sync', NAME, `running, and its last run (${span(age)} ago) succeeded`);
  }
  return ok('sync', NAME, 'running, and its last run succeeded');
}

// ------------------------------------------------------------------ backups ---

/**
 * The nightly backup, from the status file it writes: a good one in the last
 * two days, and a last run that was neither refused nor failed.
 *
 * Only that. The rest of what the doctor says about backups -- nowhere
 * offsite, the key on the same disk -- is how the server was set up and
 * stays true until somebody changes it; an alert about it every six hours
 * would teach the owner to ignore the one that says the backups stopped.
 *
 * And only while the nightly timer is switched on. scripts/update.sh leaves a
 * timer somebody switched off alone, as their decision, and the doctor says
 * it is off every time it runs. Here it would become "the backups have
 * stopped" two days later and stay that way for good: a reminder every six
 * hours, and the outside check never visited again, over something the owner
 * chose. When systemd cannot be asked, this goes by the status file alone.
 */
export function checkBackups({ statusFile, timerFile, now = new Date(), read = readStatus, run = null }) {
  const NAME = 'Backups';
  const timer = run ? unitProperties(run, 'phonesystem-backup.timer', ['LoadState', 'ActiveState', 'UnitFileState']) : null;
  const off = timer && timer.LoadState && timer.LoadState !== 'not-found'
    && (['disabled', 'masked'].includes(timer.UnitFileState) || timer.ActiveState === 'inactive');
  if (off) {
    return skip('backups', NAME,
      `not checked: the nightly backup timer is switched off (systemd says it is ${[timer.UnitFileState, timer.ActiveState].filter(Boolean).join(' and ')}), ` +
      `so no backup is expected. The doctor says so too (${DOCTOR}); to switch it back on: sudo systemctl enable --now phonesystem-backup.timer`);
  }
  const got = read(statusFile);
  const runNow = 'sudo systemctl start phonesystem-backup   (then: sudo journalctl -u phonesystem-backup -n 40 --no-pager)';
  const lose = "Nothing for customers today. But if this server is lost now, so is everything since the last good backup -- or all of it, if there is none: every customer's configuration, voicemail and billing history.";
  if (got.state === 'unreadable' || got.state === 'invalid') {
    return skip('backups', NAME, `not checked: ${statusFile} could not be read`);
  }
  if (got.state === 'missing') {
    // No backup yet is a fault two days after the timer was installed, and
    // only something to know on the day of the update that brought it.
    let since = null;
    try {
      since = fs.statSync(timerFile).mtime;
    } catch {
      since = null;
    }
    if (since && now.getTime() - since.getTime() > BACKUP_STALE_AFTER_MS) {
      return wrong('fail', 'backups', NAME, {
        title: 'No backup has ever been taken',
        detail: `the nightly backup timer was installed ${span(now.getTime() - since.getTime())} ago and has not written down a single run`,
        impact: lose,
        fix: runNow,
      });
    }
    return skip('backups', NAME, since ? 'not checked yet: the nightly backup is installed and its first run has not happened' : 'not checked: no nightly backup is installed on this machine');
  }

  const status = got.status;
  const goodAt = Date.parse(status.lastGood?.at ?? '');
  const age = Number.isNaN(goodAt) ? null : now.getTime() - goodAt;
  const failed = status.ok === false
    ? `the last run ${status.refused ? 'was refused' : 'failed'}: ${oneLine(status.error) || 'no reason was written down'}`
    : '';
  if (age === null) {
    return wrong('fail', 'backups', NAME, {
      title: 'No backup has ever succeeded',
      detail: failed || 'the backup has run and has never produced a good copy',
      impact: lose,
      fix: runNow,
    });
  }
  if (age > BACKUP_STALE_AFTER_MS) {
    return wrong('fail', 'backups', NAME, {
      title: 'The backups have stopped',
      detail: `the last good backup is ${span(age)} old${failed ? ` -- ${failed}` : ''}`,
      impact: lose,
      fix: runNow,
    });
  }
  if (failed) {
    return wrong('warn', 'backups', NAME, {
      title: "Last night's backup did not work",
      detail: `${failed} -- the newest good one is ${span(age)} old`,
      impact: lose,
      fix: runNow,
    });
  }
  return ok('backups', NAME, `the last good backup was ${span(age)} ago`);
}

// ----------------------------------------------------------------- fail2ban ---

/**
 * fail2ban is running, and the jail that watches the switch is in it.
 *
 * The SIP port is guessed at all day by strangers. With fail2ban stopped
 * nothing is in their way, and nothing else looks different.
 */
export function checkFail2ban({ run, isRoot = true, ourJail = false }) {
  const NAME = 'fail2ban';
  const unit = unitProperties(run, 'fail2ban.service', ['LoadState', 'ActiveState', 'Result']);
  const client = run('fail2ban-client', ['status']);
  const known = unit && unit.LoadState && unit.LoadState !== 'not-found';
  const listed = /Jail list:/.test(client.stdout);
  if (!known && client.missing) {
    return skip('fail2ban', NAME, unit
      ? 'not checked: fail2ban is not installed on this machine (docs/deploy-centos10.md, 7.9, says why it should be)'
      : 'not checked: neither systemd nor fail2ban-client can be asked on this machine');
  }
  const impact = 'Nothing is in the way of the addresses that guess SIP passwords all day. A password guessed is calls made on your bill.';
  const start = 'sudo systemctl status fail2ban --no-pager   (to start it: sudo systemctl enable --now fail2ban)';
  if (known && !['active', 'activating', 'reloading'].includes(unit.ActiveState)) {
    return wrong('fail', 'fail2ban', NAME, {
      title: 'fail2ban is not running',
      detail: `systemd says the fail2ban service is ${unit.ActiveState}${unit.Result && unit.Result !== 'success' ? ` (${unit.Result})` : ''}`,
      impact,
      fix: start,
    });
  }
  if (!listed) {
    if (known) return ok('fail2ban', NAME, 'running (its jails could not be listed from here)');
    if (!isRoot || client.missing) return skip('fail2ban', NAME, 'not checked: only root can ask fail2ban, and systemd cannot be asked here');
    return wrong('fail', 'fail2ban', NAME, {
      title: 'fail2ban is not running',
      detail: `fail2ban-client could not reach it${oneLine(client.stderr) ? ` (${oneLine(client.stderr).slice(0, 160)})` : ''}`,
      impact,
      fix: start,
    });
  }
  const jails = asteriskJails(client.stdout);
  if (ourJail && !jails.includes('phonesystem-asterisk')) {
    return wrong('fail', 'fail2ban', NAME, {
      title: 'The SIP jail is not running',
      detail: 'fail2ban is running, but the jail that watches the switch (phonesystem-asterisk) is not among its jails',
      impact,
      fix: `sudo fail2ban-client -t   (it says what is wrong with the configuration; then: sudo systemctl restart fail2ban -- and the whole picture: ${DOCTOR})`,
    });
  }
  return ok('fail2ban', NAME, jails.length ? `running, with ${jails.join(' and ')} watching the switch` : 'running');
}

// ----------------------------------------------------------------- alerting ---

const rank = (level) => (level === 'fail' ? 2 : level === 'warn' ? 1 : 0);

/**
 * What changed since the last run, and who needs telling.
 *
 * `open` is what the last run left: every check that was wrong then, with
 * when it was first seen wrong, how many runs in a row it has been, and when
 * somebody was last told. Returns the same for this run and three lists:
 *
 *   fresh      wrong for the second run in a row and nobody has been told --
 *              or told when it was a warning, and it is a failure now
 *   reminders  already told, still wrong, and six hours have gone by. When
 *              any one is due they are all sent together and all start their
 *              six hours again: one message, not one each an hour apart
 *   recovered  somebody was told it was wrong, and it is right again
 *
 * A single bad run tells nobody: a restart during an update, a carrier
 * re-registering. A check that could not be made this time ("skip") changes
 * nothing -- it is not wrong, and it has not recovered.
 *
 * With `deliverable` false -- no route to send anything by -- nothing is
 * marked as told, so the day a route is set the first run says it all.
 *
 * A check that flaps is held back (FLAP_RECOVERIES): `flaps` is when each
 * check last came right, by check, as the last run returned it, and the new
 * one is returned with the rest. While its "working again" waits, the entry
 * stays in `open` with `okSince`, and `held` lists it.
 *
 * What `ignore` names (WATCHDOG_IGNORE) is never told about, and anything
 * already open for it is let go without a "working again".
 */
// A time as this file writes one, or null: what an earlier run left is read
// back from a file, and a file can hold anything.
const stamp = (value) => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null);

/** When a check came right in the last day, oldest first, from what a file held. */
const lastDay = (list, now) => (Array.isArray(list) ? list : [])
  .map(stamp)
  .filter((s) => s && now.getTime() - Date.parse(s) < DAY && Date.parse(s) <= now.getTime())
  .sort()
  .slice(-20);

/** How long a flapping check's "working again" waits, given how often it has come right today; 0 for one that is not flapping. */
export function settleFor(recoveries) {
  if (recoveries < FLAP_RECOVERIES) return 0;
  return Math.min(REMIND_AFTER_MS, FLAP_SETTLE_MS * 2 ** (recoveries - FLAP_RECOVERIES));
}

export function advance({ open = {}, results, now = new Date(), deliverable = true, flaps = {}, ignore = [] }) {
  const next = {};
  const fresh = [];
  const reminders = [];
  const recovered = [];
  const held = [];
  const at = now.toISOString();
  const told = [];
  const nextFlaps = {};
  for (const [id, list] of Object.entries(flaps && typeof flaps === 'object' && !Array.isArray(flaps) ? flaps : {})) {
    const kept = lastDay(list, now);
    if (kept.length) nextFlaps[id] = kept;
  }

  for (const r of results) {
    const was = open[r.id];
    if (ignore.includes(r.id)) continue;
    if (r.level === 'skip') {
      if (was && typeof was === 'object') next[r.id] = was;
      continue;
    }
    if (r.level === 'ok') {
      if (stamp(was?.alertedAt)) {
        const okSince = stamp(was.okSince) ?? at;
        const times = nextFlaps[r.id] ?? [];
        const settle = settleFor(times.length);
        if (settle && now.getTime() - Date.parse(okSince) < settle) {
          // Told it was wrong, and it has come and gone too often today to
          // be told it is right on the strength of a few minutes.
          next[r.id] = { ...was, okSince };
          held.push({ id: r.id, name: r.name, title: String(was.title || r.name), detail: r.detail, okSince, settle });
          continue;
        }
        recovered.push({
          id: r.id, name: r.name, title: String(was.title || r.name), detail: r.detail, since: stamp(was.since) ?? at, level: was.level,
          until: okSince === at ? null : okSince, flapped: times.length,
        });
        if (deliverable) nextFlaps[r.id] = [...times, at].slice(-20);
      }
      continue;
    }
    const entry = {
      since: stamp(was?.since) ?? at,
      runs: (Number.isInteger(was?.runs) && was.runs > 0 ? was.runs : 0) + 1,
      alertedAt: stamp(was?.alertedAt),
      alertedLevel: was?.alertedLevel === 'warn' || was?.alertedLevel === 'fail' ? was.alertedLevel : null,
      remindedAt: stamp(was?.remindedAt),
      // How many times it came right and went wrong again while its
      // "working again" was waiting: said in the reminders, which would
      // otherwise read as though it had never stopped being wrong.
      bounces: (Number.isInteger(was?.bounces) && was.bounces > 0 ? was.bounces : 0) + (stamp(was?.okSince) && stamp(was?.alertedAt) ? 1 : 0),
      name: r.name,
      level: r.level,
      title: r.title || r.name,
      detail: r.detail,
      impact: r.impact ?? '',
      fix: r.fix ?? '',
    };
    next[r.id] = entry;
    const item = { id: r.id, ...entry };
    if (!entry.alertedAt) {
      if (entry.runs >= ALERT_AFTER_RUNS) fresh.push(item);
    } else if (rank(entry.level) > rank(entry.alertedLevel)) {
      fresh.push({ ...item, worse: true });
    } else {
      told.push(item);
    }
  }

  const due = told.some((t) => now.getTime() - Date.parse(t.remindedAt ?? t.alertedAt) >= REMIND_AFTER_MS);
  if (due) reminders.push(...told);

  if (deliverable) {
    for (const item of fresh) Object.assign(next[item.id], { alertedAt: at, alertedLevel: item.level, remindedAt: at });
    for (const item of reminders) next[item.id].remindedAt = at;
  }
  // What was already reported and is not due a reminder: said under any
  // message that does go out, so one message is the whole picture.
  const still = due ? [] : told;
  return { open: next, notify: { fresh, reminders, recovered, still, held }, flaps: nextFlaps };
}

/** A date as the owner would say it, in the platform's time zone when it names one. */
export function whenText(date, timeZone) {
  const d = new Date(date);
  const format = (zone) => new Intl.DateTimeFormat('en-US', {
    timeZone: zone, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  }).format(d);
  try {
    return format(timeZone || undefined);
  } catch {
    try {
      return format(undefined);
    } catch {
      return d.toISOString();
    }
  }
}

/**
 * One message for everything a run has to say, or null when it has nothing.
 *
 * For each thing that is wrong: what it is, since when, what customers are
 * experiencing, and the first command to run -- in words for somebody who
 * is not a systems engineer and may be reading it on a phone at night.
 *
 * `subject` and `text` are the email; `short` is the text message; and the
 * lists are what a webhook is given.
 */
export function composeMessage({ notify, host = os.hostname(), brand = 'Phone system', now = new Date(), timeZone = '', note = '' }) {
  const { fresh = [], reminders = [], recovered = [], still = [], held = [] } = notify;
  if (!fresh.length && !reminders.length && !recovered.length) return null;
  const kind = fresh.length ? 'problem' : reminders.length ? 'reminder' : 'recovered';
  const lead = fresh[0] ?? reminders[0] ?? recovered[0];
  const others = (kind === 'problem' ? fresh : kind === 'reminder' ? reminders : recovered).length - 1;
  const word = { problem: 'PROBLEM', reminder: 'STILL WRONG', recovered: 'RECOVERED' }[kind];
  // What recovered is named by what it is ("The carrier trunk"), not by what
  // was wrong with it: "RECOVERED: The carrier trunk is down" reads as both.
  const called = (item) => (kind === 'recovered' ? item.name || item.title : item.title);
  const subject = `[${brand}] ${word}: ${called(lead)}${others > 0 ? `, and ${others} more` : ''} (${host})`;

  const block = (item, n) => [
    `${n}. ${item.title}${item.level === 'warn' ? '  (a warning: not broken yet)' : ''}`,
    `   What is wrong:  ${item.detail}`,
    `   Since:          ${whenText(item.since, timeZone)} (${span(now.getTime() - Date.parse(item.since))} ago)`,
    `   For customers:  ${item.impact || 'Not known.'}`,
    `   Run first:      ${item.fix || LOOK}`,
    ...(item.bounces > 0
      ? [`   On and off:     it has come right and gone wrong again ${item.bounces === 1 ? 'once' : `${item.bounces} times`} since then. "Working again" is sent once it stays working.`]
      : []),
    '',
  ];
  const L = [`This is the watchdog on ${host}. It checks the phone service every five minutes.`, ''];
  let n = 0;
  if (fresh.length) {
    L.push(fresh.length === 1 ? 'SOMETHING IS WRONG' : `${fresh.length} THINGS ARE WRONG`, '');
    for (const item of fresh) {
      L.push(...block(item, ++n));
      if (item.worse) L.push('   (This was reported earlier as a warning. It is now a failure.)', '');
    }
  }
  if (reminders.length) {
    L.push(`STILL WRONG (a reminder: you are told again every ${REMIND_AFTER_MS / HOUR} hours until it is put right)`, '');
    for (const item of reminders) L.push(...block(item, ++n));
  }
  if (recovered.length) {
    L.push('WORKING AGAIN', '');
    for (const item of recovered) {
      const end = item.until ? Date.parse(item.until) : now.getTime();
      L.push(`${++n}. ${item.name || item.title} -- working again${item.name ? ` (it was: ${item.title})` : ''}.`,
        `   Now:            ${item.detail}`,
        `   It lasted:      ${span(end - Date.parse(item.since))}, from ${whenText(item.since, timeZone)}`);
      if (item.until) {
        L.push(`   Working since:  ${whenText(item.until, timeZone)}. It had come and gone ${item.flapped === 1 ? 'once' : `${item.flapped} times`} in the day before, so this waited until it had stayed working.`);
      }
      L.push('');
    }
  }
  if (still.length) {
    L.push('ALSO STILL WRONG (reported earlier)', '');
    for (const item of still) L.push(`-  ${item.title}: ${item.detail}`, `   Run first: ${item.fix || LOOK}`, '');
  } else if (kind === 'recovered' && !held.length) {
    L.push('Nothing else that was checked is wrong.', '');
  }
  if (held.length) {
    L.push('WORKING FOR NOW (reported earlier as wrong)', '');
    for (const item of held) {
      L.push(`-  ${item.name || item.title}: working since ${whenText(item.okSince, timeZone)}. It has come and gone more than once today, ` +
        `so "working again" is sent once it has stayed working for ${span(item.settle)}.`, '');
    }
  }
  L.push(`Every check and what it found:  ${LOOK}`);
  if (note) L.push('', note);
  L.push('', 'You are sent this because ALERT_EMAIL (or MAIL_FROM) in server/.env on that server is this address.');

  const titles = (kind === 'recovered' ? recovered : [...fresh, ...reminders]).map(called);
  let short = `${brand} watchdog, ${host}: ${word} - ${titles.join('; ')}.`;
  const first = kind === 'recovered' ? '' : ` Run first: ${(lead.fix || LOOK).split('   ')[0]}`;
  if ((short + first).length <= 300) short += first;
  if (short.length > 300) short = `${short.slice(0, 297)}...`;

  const pick = (item, state) => ({
    id: item.id, state, level: item.level, title: item.title, detail: item.detail, since: item.since,
    impact: item.impact ?? '', run_first: item.fix ?? '',
  });
  return {
    kind,
    subject,
    text: L.join('\n').slice(0, 12_000),
    short,
    host,
    at: now.toISOString(),
    problems: [...fresh.map((i) => pick(i, 'new')), ...reminders.map((i) => pick(i, 'still wrong')), ...still.map((i) => pick(i, 'still wrong'))],
    recovered: recovered.map((i) => ({ id: i.id, name: i.name ?? '', title: i.title, detail: i.detail, since: i.since })),
  };
}

/** The message `--test-alert` sends: plainly a test, by every route. */
export function testMessage({ host = os.hostname(), brand = 'Phone system', now = new Date(), timeZone = '', routes = [] }) {
  return {
    kind: 'test',
    subject: `[${brand}] TEST from the watchdog -- nothing is wrong (${host})`,
    text: [
      `THIS IS A TEST. Nothing is wrong with ${host}.`,
      '',
      `Somebody ran the watchdog's test on that server at ${whenText(now, timeZone)}, to see that an alert`,
      'can reach you. It can: this is where a real one would arrive, and it would say what is wrong,',
      'since when, what customers are experiencing, and the first command to run.',
      '',
      routes.length ? `Alerts from this server go by: ${routes.join('; ')}.` : '',
      '',
      'One thing this cannot do is tell you when the whole server is gone -- no power, no network.',
      'An outside check does that: see WATCHDOG_PING_URL in server/.env.example.',
    ].join('\n'),
    short: `${brand} watchdog, ${host}: THIS IS A TEST. Nothing is wrong. A real alert would arrive here.`,
    host,
    at: now.toISOString(),
    problems: [],
    recovered: [],
  };
}

/**
 * What a webhook is posted. `text` first, because it is the one field Slack
 * and its relatives need and everything else ignores; the rest is for
 * whatever wants to sort by it. No setting of this server is in it, and no
 * address but the server's own name.
 */
export function webhookPayload(message) {
  const lines = [message.subject];
  for (const p of message.problems) lines.push(`• ${p.title} -- ${p.detail}${p.run_first ? `\n   Run first: ${p.run_first}` : ''}`);
  for (const r of message.recovered) lines.push(`• Working again: ${r.title} -- ${r.detail}`);
  if (message.kind === 'test') lines.push('This is a test. Nothing is wrong.');
  return {
    text: lines.join('\n').slice(0, 3000),
    source: 'phonesystem-watchdog',
    kind: message.kind,
    host: message.host,
    subject: message.subject,
    sent_at: message.at,
    problems: message.problems,
    recovered: message.recovered,
  };
}

/** Posts a message to a webhook. Throws, in words, when it was not taken. */
export async function postWebhook({ url, message, fetch: fetcher = globalThis.fetch, timeoutMs = 10_000 }) {
  const checked = validateWebhookUrl(url);
  if (!checked.url) throw new Error(checked.problem || 'no webhook address is set');
  let res;
  try {
    res = await fetcher(checked.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'phonesystem-watchdog' },
      body: JSON.stringify(webhookPayload(message)),
      // Not followed: a redirect could lead anywhere, plain http included.
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error(`${checked.host} could not be reached (${failure(err, timeoutMs)})`);
  }
  if (res.status < 200 || res.status >= 300) throw new Error(`${checked.host} answered ${res.status}`);
  return `${checked.host} answered ${res.status}`;
}

/** Fetches the outside check's address. Throws, in words, when it could not. */
export async function fetchPing({ url, fetch: fetcher = globalThis.fetch, timeoutMs = 10_000 }) {
  const checked = validatePingUrl(url);
  if (!checked.url) throw new Error(checked.problem || 'no address is set');
  let res;
  try {
    res = await fetcher(checked.url, { headers: { 'user-agent': 'phonesystem-watchdog' }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new Error(`${checked.host} could not be reached (${failure(err, timeoutMs)})`);
  }
  if (res.status < 200 || res.status >= 300) throw new Error(`${checked.host} answered ${res.status}`);
  return `${checked.host} answered ${res.status}`;
}

function failure(err, timeoutMs) {
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return `no answer in ${timeoutMs / 1000} seconds`;
  return oneLine(err?.cause?.code || err?.code || err?.cause?.message || err?.message || 'the request failed');
}

const withTimeout = (promise, ms, what) => {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not finish in ${Math.round(ms / 1000)} seconds`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

/**
 * Sends what there is to send, route by route, and keeps what would not go.
 *
 * `routes` is { email, sms, webhook }, each { configured, send(message) }.
 * `outbox` is what earlier runs could not send, each entry one message for
 * one route. A new message joins it for every route that is set, and then
 * each entry is tried, oldest first. What is sent leaves; what is not stays,
 * with why, for the next run -- so a mail server that is down for an hour
 * delays the email and does not lose it, and the webhook that did work is
 * not sent the same thing twice.
 *
 * Bounded every way: after a route's first failure in a run its other
 * entries wait (a dead mail server is not asked ten times, a timeout each);
 * an entry older than a day is dropped; and a route keeps its ten newest.
 * Never throws.
 */
export async function dispatch({ outbox = [], message = null, routes = {}, now = new Date(), secrets = [], timeoutMs = 45_000 }) {
  const report = { outbox: [], sent: [], failed: [], dropped: [] };
  const queue = [];
  for (const item of Array.isArray(outbox) ? outbox : []) {
    if (item && typeof item === 'object' && typeof item.route === 'string' && item.message && typeof item.message === 'object') {
      queue.push({ route: item.route, message: item.message, createdAt: item.createdAt, attempts: Number(item.attempts) || 0, lastError: String(item.lastError ?? '') });
    }
  }
  if (message) {
    for (const [name, route] of Object.entries(routes)) {
      if (route?.configured) queue.push({ route: name, message, createdAt: now.toISOString(), attempts: 0, lastError: '' });
    }
  }

  const blocked = new Set();
  for (const item of queue) {
    const route = routes[item.route];
    const label = { route: item.route, kind: item.message.kind, subject: String(item.message.subject ?? '') };
    if (!route?.configured) {
      report.dropped.push({ ...label, why: 'that route is no longer set' });
      continue;
    }
    const age = now.getTime() - Date.parse(item.createdAt ?? '');
    if (Number.isNaN(age) || age > OUTBOX_MAX_AGE_MS) {
      report.dropped.push({ ...label, why: 'it could not be sent for a day' });
      continue;
    }
    if (blocked.has(item.route)) {
      report.outbox.push(item);
      continue;
    }
    try {
      const detail = await withTimeout(Promise.resolve().then(() => route.send(item.message)), timeoutMs, `the ${item.route}`);
      report.sent.push({ ...label, detail: scrub(oneLine(detail), secrets).slice(0, 300), late: item.attempts > 0 });
    } catch (err) {
      const error = scrub(oneLine(err?.message ?? err), secrets).slice(0, 300) || 'it failed without saying why';
      blocked.add(item.route);
      report.outbox.push({ ...item, attempts: item.attempts + 1, lastError: error });
      report.failed.push({ ...label, error, attempts: item.attempts + 1 });
    }
  }

  // The newest few for each route. What is dropped here is the oldest news.
  const kept = [];
  const per = new Map();
  for (const item of [...report.outbox].reverse()) {
    const n = per.get(item.route) ?? 0;
    if (n >= OUTBOX_MAX_PER_ROUTE) {
      report.dropped.push({ route: item.route, kind: item.message.kind, subject: String(item.message.subject ?? ''), why: 'too many were waiting' });
      continue;
    }
    per.set(item.route, n + 1);
    kept.unshift(item);
  }
  report.outbox = kept;
  return report;
}

/** How many messages have gone in the 24 hours before `now`. */
export const sentInLastDay = (sent = [], now = new Date()) =>
  (Array.isArray(sent) ? sent : []).filter((s) => now.getTime() - Date.parse(s?.at ?? '') < DAY).length;

// -------------------------------------------------------------------- state ---

export const emptyState = () => ({ version: 1, open: {}, memory: {}, routes: {}, outbox: [], sent: [] });

/**
 * What the last run left, or a fresh start.
 *
 * A state file that is missing is a first run. One that cannot be read or
 * understood is replaced, and `note` says so: the cost is that what was
 * already reported is forgotten and, if still wrong, reported once more --
 * against a watchdog that stops for good on a damaged file.
 */
export function loadState(paths) {
  let read;
  try {
    read = readWatchdogState(paths);
  } catch {
    read = { state: 'unreadable' };
  }
  if (read.state === 'missing') return { state: emptyState(), note: '' };
  if (read.state !== 'ok' || read.data.version !== 1) {
    return { state: emptyState(), note: `${paths.stateFile} could not be read as the watchdog's own notes, so they are started again` };
  }
  const object = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const d = read.data;
  return {
    state: {
      version: 1,
      open: object(d.open),
      memory: object(d.memory),
      routes: object(d.routes),
      outbox: Array.isArray(d.outbox) ? d.outbox : [],
      sent: Array.isArray(d.sent) ? d.sent : [],
    },
    note: '',
  };
}

/**
 * Writes the state, whole or not at all, and says where it went.
 *
 * To the state file; and when that cannot be written -- the disk is full,
 * which is one of the things being watched for -- to the second place, in
 * memory under /run, so the watchdog still knows next time that it has
 * already told somebody. One file, replaced each run: nothing here grows.
 * Readable by anybody, because the portal reads it as the service account
 * and there is nothing in it but what was found and when.
 */
export function saveState(paths, state) {
  const body = `${JSON.stringify(state, null, 1)}\n`;
  const write = (file) => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
    // One fixed name beside it, so a run that died leaves at most one behind.
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, body, { mode: 0o644 });
    fs.chmodSync(temp, 0o644);
    fs.renameSync(temp, file);
  };
  try {
    write(paths.stateFile);
    try {
      if (paths.fallbackFile) fs.rmSync(paths.fallbackFile, { force: true });
    } catch {
      // Left there; the newer of the two is the one that is read.
    }
    return { file: paths.stateFile, error: '' };
  } catch (err) {
    const error = `${paths.stateFile}: ${err.code || err.message}`;
    try {
      write(paths.fallbackFile);
      return { file: paths.fallbackFile, error };
    } catch (again) {
      return { file: null, error: `${error}; ${paths.fallbackFile}: ${again.code || again.message}` };
    }
  }
}

// ------------------------------------------------------------------- doctor ---

/** A number a text goes to, with all but its last four digits left out. */
export const maskNumber = (number) => (number ? `a number ending ${String(number).slice(-4)}` : '');

/**
 * The doctor's Watchdog section: what to say, given what was found.
 *
 *   systemd   whether systemd answers here at all
 *   timer     { installed, active, state, since }
 *   view      watchdogView()'s answer: the last run, read from the state file
 *   settings  watchdogSettings()'s answer
 *   mail      { configured, name, describe } of the portal's mail transport
 *   cmd       the commands to print: { update, watchdog, doc }
 */
export function watchdogChecks({ now = new Date(), systemd = true, timer = {}, view, settings, mail = {}, cmd }) {
  const out = [];
  const say = (level, name, detail, fix) => out.push({ level, name, detail, fix });
  const test = `sudo node ${cmd.watchdog} --test-alert`;

  // ---- the timer
  if (!systemd) {
    say('warn', 'Watchdog timer', 'no systemd here, so nothing is checked about when the watchdog runs',
      `Run it from cron: */5 * * * * root node ${cmd.watchdog}`);
  } else if (!timer.installed) {
    say('warn', 'Watchdog timer', 'no watchdog timer is installed, so nothing tells anybody when the service breaks',
      `${cmd.update} installs it -- ${cmd.doc} has the rest`);
  } else if (!timer.active) {
    say('bad', 'Watchdog timer', `the watchdog timer is installed but ${timer.state || 'not running'} -- nothing is being checked, and nobody will be told when the service breaks`,
      'sudo systemctl enable --now phonesystem-watchdog.timer');
  } else {
    say('ok', 'Watchdog timer', 'installed and running: the service is checked every five minutes');
  }

  // ---- the last run
  const runNow = 'sudo systemctl start phonesystem-watchdog   (then: sudo journalctl -u phonesystem-watchdog -n 40 --no-pager)';
  const ago = view.age_seconds === null ? '' : span(view.age_seconds * 1000);
  if (view.status === 'never' || view.status === 'not_installed') {
    const young = timer.since && now.getTime() - new Date(timer.since).getTime() < 15 * MINUTE;
    if (timer.installed && timer.active && young) say('warn', 'Watchdog last run', 'it has not run yet: its first run is within five minutes of being installed', `To run it now: ${runNow}`);
    else if (timer.installed) say('bad', 'Watchdog last run', 'the watchdog has never run, so nothing has been checked and nobody would be told', runNow);
  } else if (view.status === 'unreadable') {
    say('warn', 'Watchdog last run', `its results could not be read, so what it last found is not known: ${view.headline}`, view.fix || runNow);
  } else if (view.status === 'stale') {
    say(timer.installed === false ? 'warn' : 'bad', 'Watchdog last run',
      `its last run was ${ago || 'at a time that could not be read'} ago, and it should run every five minutes -- nobody is being told about anything since`,
      runNow);
  } else {
    const s = view.summary;
    const wrongNow = view.checks.filter((c) => c.level === 'fail' || c.level === 'warn')
      .map((c) => `${c.title || c.name}${c.ignored ? ' (left alone: WATCHDOG_IGNORE)' : ''}`);
    say('ok', 'Watchdog last run',
      `${ago} ago: ${s.ok} working, ${s.warn} warning(s), ${s.fail} broken, ${s.skip} not checked` +
        (wrongNow.length ? ` -- it is reporting: ${wrongNow.join('; ')}` : ''));
  }

  // ---- where alerts go
  const routes = [];
  const wrongs = [];
  const state = (name) => view.routes.find((r) => r.route === name) ?? {};
  const mailWorks = Boolean(mail.configured) && mail.name !== 'file';
  if (settings.email.to.length && mailWorks) {
    routes.push(`email to ${settings.email.to.join(', ')}${mail.describe ? ` (through ${mail.describe})` : ''}`);
    if (settings.email.source === 'MAIL_FROM') {
      wrongs.push(`alerts are emailed to ${settings.email.to[0]} only because that is MAIL_FROM, the address the portal sends from, and ALERT_EMAIL is not set. If nobody reads that mailbox, nobody is told`);
    }
  } else if (settings.email.to.length && mail.name === 'file') {
    wrongs.push(`alerts for ${settings.email.to.join(', ')} are written to a file on this server and not sent (MAIL_DRIVER=file)`);
  }
  if (settings.sms.to && settings.sms.live) routes.push(`a text to ${maskNumber(settings.sms.to)}`);
  else if (settings.sms.to) wrongs.push(`ALERT_SMS is set, but ${settings.sms.why}`);
  if (settings.webhook.url) routes.push(`a webhook at ${settings.webhook.host}`);
  for (const p of settings.problems) if (!/^WATCHDOG_(PING_URL|IGNORE)/.test(p)) wrongs.push(p);
  for (const name of ['email', 'sms', 'webhook']) {
    if (state(name).last_error) wrongs.push(`the last ${name === 'sms' ? 'text' : name} could not be sent: ${state(name).last_error}`);
  }
  const setIt = `Set ALERT_EMAIL=you@yourdomain in server/.env (the watchdog reads it on its next run; no restart), then send yourself a test: ${test}`;
  if (!routes.length) {
    if (!settings.email.to.length) {
      say('bad', 'Watchdog alerts',
        'NO ADDRESS IS SET FOR ALERTS: when Asterisk stops, the carrier drops or the disk fills, the watchdog will see it and nobody will be told' +
          (wrongs.length ? ` (${wrongs.join('; ')})` : ''),
        setIt);
    } else {
      say('bad', 'Watchdog alerts',
        `alerts are addressed to ${settings.email.to.join(', ')}, but ${mail.name === 'file' ? 'mail is only written to a file on this server (MAIL_DRIVER=file)' : 'the portal has no mail transport set up'}, so nobody will be told when the service breaks` +
          (wrongs.length ? ` (${wrongs.join('; ')})` : ''),
        `Set up mail in server/.env (docs/deploy-centos10.md, 3), then send yourself a test: ${test}`);
    }
  } else if (wrongs.length) {
    say('warn', 'Watchdog alerts', `alerts go by ${routes.join('; ')} -- but ${wrongs.join('; ')}`,
      settings.email.source === 'MAIL_FROM' ? setIt : `Put it right in server/.env, then send yourself a test: ${test}`);
  } else {
    say('ok', 'Watchdog alerts', `alerts go by ${routes.join('; ')}`);
  }

  // ---- the day the whole server is gone
  const ping = state('ping');
  if (settings.ping.problem) {
    say('bad', 'Watchdog outside check', settings.ping.problem, `Correct WATCHDOG_PING_URL in server/.env -- ${cmd.doc} says where the address comes from`);
  } else if (!settings.ping.url) {
    say('warn', 'Watchdog outside check',
      'no outside check is set (WATCHDOG_PING_URL): if this server dies -- no power, no network -- nothing will tell you, because the watchdog dies with it',
      `Make a check at healthchecks.io or any service like it, expecting a visit every 5 minutes, and put the address it gives you in WATCHDOG_PING_URL in server/.env -- ${cmd.doc}`);
  } else if (ping.last_error) {
    say('warn', 'Watchdog outside check', `${settings.ping.host} could not be reached on the last healthy run: ${ping.last_error}`, test);
  } else {
    say('ok', 'Watchdog outside check',
      `${settings.ping.host} is visited after every run that finds nothing broken` +
        (ping.last_ok_at ? `, last ${span(now.getTime() - Date.parse(ping.last_ok_at))} ago` : '') +
        ', and raises the alarm itself when the visits stop');
  }

  // ---- what the owner said to stop being told about. Only said when set:
  // a server that ignores nothing has nothing to hear about it.
  const ignoring = [...(settings.ignore?.checks ?? []), ...(settings.ignore?.trunks ?? [])];
  const badNames = settings.problems.filter((p) => /^WATCHDOG_IGNORE/.test(p));
  if (ignoring.length || badNames.length) {
    const undo = 'Take it out of WATCHDOG_IGNORE in server/.env when it is put right (the next run reads it; no restart)';
    say('warn', 'Watchdog ignored checks',
      [
        ignoring.length
          ? `WATCHDOG_IGNORE says never to send anything about ${ignoring.join(', ')}: when ${ignoring.length === 1 ? 'that breaks' : 'one of those breaks'}, it is shown on the Security page and nobody is told`
          : '',
        ...badNames,
      ].filter(Boolean).join(' -- '),
      badNames.length ? `Correct WATCHDOG_IGNORE in server/.env -- ${cmd.doc} lists the names` : undo);
  }
  return out;
}
