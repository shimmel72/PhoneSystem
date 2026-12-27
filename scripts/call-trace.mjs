#!/usr/bin/env node
/**
 * One test call, as the switch saw it: where a keypress stopped, and how the
 * call ended.
 *
 *   sudo node scripts/call-trace.mjs                 # up to 3 minutes; Enter stops it sooner
 *   sudo node scripts/call-trace.mjs --seconds 60
 *   sudo node scripts/call-trace.mjs --match 1001    # only calls with this in them
 *   sudo node scripts/call-trace.mjs --off           # turn off a trace that was cut short
 *
 * Two problems the portal cannot see into. A key pressed on a call that
 * "does nothing" stopped somewhere -- the phone never sent it, the switch
 * never read it, or the switch read it and never passed it on -- and each
 * has a different fix. A call that "stays connected" after it was refused is
 * a SIP exchange one side never finished. Both are plain in the switch's own
 * log, buried under a public address's worth of strangers' registrations.
 *
 * So for the length of the trace this adds a log channel of its own
 * (`logger add channel`, nothing in logger.conf changes), has the SIP logger
 * write to a file of its own, turns on RTP debugging, waits while you make the
 * call, turns all three off again -- on Ctrl-C too -- and reads the call back
 * out: the SIP dialogs of real calls with arrows, the codecs and
 * telephone-event each side offered, which keys arrived on which RTP stream
 * or SIP INFO, which keys the switch read on which channel, what the dialplan
 * did, and what is wrong with each leg.
 *
 * What it reads holds the phones' and the carrier's digest authentication. It
 * is kept in a folder only the switch and root can open, and deleted once
 * read; what is printed and saved has those headers removed.
 *
 * With --requests it does the same for the portal, which cannot reach the
 * switch's console: a super administrator asks, the portal leaves a file in
 * /run/phonesystem/trace, and deploy/systemd/phonesystem-trace.path starts
 * this. See server/src/services/call-trace.js for the other half.
 */
import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns/promises';
import readline from 'node:readline';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { analyser, report, scrub, sipMessages } from './lib/call-trace.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.join(here, '..', 'server');
const SPOOL = process.env.TRACE_SPOOL || '/run/phonesystem/trace';
/** What a trace that is on wrote down, so that --off knows what to turn off. */
const LOCK = process.env.TRACE_LOCK || '/run/phonesystem-call-trace.json';
/** The portal's limit. By hand it can be longer: somebody is sitting there. */
const PORTAL_SECONDS = 180;
/** The log stops here, whatever the time says: it is on the disk the phone system runs on. */
const MAX_BYTES = 100 * 1024 * 1024;
/** Below this much free space nothing is started. */
const MIN_FREE = 1024 * 1024 * 1024;
/** With more calls than this up, the packets are left out: a line each is thousands a second. */
const MAX_CHANNELS_FOR_PACKETS = 40;
/** What is given back to the portal, at most. */
const MAX_REPORT = 900 * 1024;

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : fallback;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const rx = (command) => {
  try {
    return execFileSync('asterisk', ['-rx', command], { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    return `!! ${String(err.stderr || err.message).trim()}`;
  }
};

const read = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};
const running = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};

/**
 * Where else a line for every packet would be written down, or '' for nowhere.
 *
 * `rtp set debug on` is for the whole switch: each packet of each call goes to
 * every log that takes verbose lines, and one key a caller presses is one of
 * them. A mailbox PIN is then in a log that is kept for weeks. So it is not
 * turned on while there is such a log. Asked before this adds its own, which
 * the switch lists with its name cut short.
 */
function otherLogOfPackets(settings) {
  const lines = rx('logger show channels').split('\n');
  const head = lines.findIndex((l) => /^Channel\s+Type\s.*Configuration/.test(l));
  if (head < 0) return 'a log this could not check';
  for (const line of lines.slice(head + 1)) {
    // The console takes verbose lines on every switch. What becomes of those is below.
    if (/\sConsole\s/.test(line) || !/\s(VERBOSE\b|\*)/.test(line)) continue;
    return line.split(/\s/)[0] || 'another log';
  }
  // What it prints: thrown away by the unit Asterisk ships with, and in the
  // journal with one that does not say so. The switch says which process it is;
  // one that cannot be looked at is not taken for one that prints to nowhere.
  try {
    const pidFile = /PID file:\s*(\S+)/.exec(settings)?.[1] || '/run/asterisk/asterisk.pid';
    const printed = fs.readlinkSync(`/proc/${Number(fs.readFileSync(pidFile, 'utf8'))}/fd/1`);
    return printed.startsWith('/dev/') ? '' : 'the system journal';
  } catch {
    return 'a place this could not check';
  }
}

// ---------------------------------------------------------------- turning off ---

let current = null;

function turnOff(trace) {
  rx('pjsip set logger off');
  if (trace.packets) rx('rtp set debug off');
  rx(`logger remove channel ${trace.log}`);
}

/** Off, and everything it had written gone. Safe to call twice. */
function stop() {
  if (!current) return;
  const trace = current;
  current = null;
  turnOff(trace);
  fs.rmSync(trace.dir, { recursive: true, force: true });
  fs.rmSync(LOCK, { force: true });
}

/**
 * A trace whose program was killed before it could turn anything off. The
 * unit runs this after every run (ExecStopPost), and so does the next trace.
 */
function turnOffLeftovers() {
  const left = read(LOCK);
  if (!left || left.pid === process.pid || running(left.pid)) return left ? 'busy' : null;
  turnOff(left);
  // Only a folder of ours, whatever the file says.
  if (/\/portal-call-trace-[\w-]+$/.test(String(left.dir))) fs.rmSync(left.dir, { recursive: true, force: true });
  fs.rmSync(LOCK, { force: true });
  return 'off';
}

process.on('exit', stop);
// Every way this can be ended early, not only Ctrl-C. What is turned on
// here writes a line for every SIP message and every packet of audio, and
// left on it is gigabytes of log a day until the disk is full. A dropped
// SSH session is a hangup and a `kill` is a terminate; both used to leave
// it running with nobody there to notice.
for (const [signal, code] of [['SIGINT', 130], ['SIGHUP', 129], ['SIGTERM', 143], ['SIGQUIT', 131]]) {
  process.on(signal, () => {
    stop();
    // A hangup has no terminal left to write to.
    if (signal !== 'SIGHUP') console.log('\n  Trace turned off.\n');
    process.exit(code);
  });
}
for (const event of ['uncaughtException', 'unhandledRejection']) {
  process.on(event, (err) => {
    stop();
    console.error(`\n  The trace stopped on an error, and was turned off: ${err?.message ?? err}\n`);
    process.exit(1);
  });
}

// ----------------------------------------------------------------- one trace ---

// The carrier's addresses, so its legs are labelled as the carrier's. Best
// effort: without the portal's database the report says "phone or device".
async function carrierAddresses() {
  try {
    const { loadEnv } = await import('./lib/load-env.mjs');
    const env = loadEnv(path.join(serverDir, '.env'));
    if (!process.env.DB_PATH && env.DB_PATH) process.env.DB_PATH = env.DB_PATH;
    if (!process.env.DB_PATH || !fs.existsSync(path.resolve(serverDir, process.env.DB_PATH))) return [];
    const { db } = await import(path.join(serverDir, 'src', 'db', 'index.js'));
    const hosts = db.prepare(`SELECT DISTINCT host FROM trunks WHERE host != '' AND status != 'disabled'`).all().map((t) => t.host);
    const out = [];
    for (const host of hosts) {
      if (/^[\d.]+$/.test(host)) out.push(host);
      else out.push(...(await dns.lookup(host, { all: true }).catch(() => [])).map((a) => a.address));
    }
    return out;
  } catch {
    return [];
  }
}

class CannotTrace extends Error {}

/**
 * Turns the logging on, waits until `finished` says so or the time or the
 * size is up, turns it off and answers the report.
 */
async function trace({ seconds, packets = true, match = '', started = () => {}, finished }) {
  const version = rx('core show version');
  if (version.startsWith('!!') || /Unable to connect/i.test(version)) {
    throw new CannotTrace(`Could not talk to Asterisk: ${version.replace(/^!! /, '').trim()}`);
  }
  if (turnOffLeftovers() === 'busy') throw new CannotTrace('Another call trace is running on this switch. Wait for it to finish.');

  // Where Asterisk writes logs. A folder there, because Asterisk may write to
  // it whatever account it runs as, and SELinux agrees.
  const settings = rx('core show settings');
  const logDir = /Log directory:\s*(\S+)/.exec(settings)?.[1] || '/var/log/asterisk';
  try {
    const { bavail, bsize } = fs.statfsSync(logDir);
    if (bavail * bsize < MIN_FREE) throw new CannotTrace(`There is under 1 GB free where Asterisk keeps its logs (${logDir}), so nothing was turned on.`);
  } catch (err) {
    if (err instanceof CannotTrace) throw err;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dir = path.join(logDir, `portal-call-trace-${stamp}`);
  fs.mkdirSync(dir, { mode: 0o700 });
  try {
    const owner = fs.statSync(logDir);
    fs.chownSync(dir, owner.uid, owner.gid);
  } catch {
    // Not root: then this is the account the switch runs as.
  }
  const log = path.join(dir, 'log');
  const sip = path.join(dir, 'sip');

  const busy = Number(/(\d+) active channel/.exec(rx('core show channels count'))?.[1] ?? 0);
  const alsoIn = packets ? otherLogOfPackets(settings) : '';
  const withPackets = packets && busy <= MAX_CHANNELS_FOR_PACKETS && !alsoIn;
  current = { pid: process.pid, dir, log, packets: withPackets };
  fs.writeFileSync(LOCK, JSON.stringify(current), { mode: 0o600 });

  const added = rx(`logger add channel ${log} notice,warning,error,verbose(3),dtmf`);
  if (added.startsWith('!!') || /fail|unable|invalid|no such command/i.test(added)) {
    stop();
    throw new CannotTrace(`Could not add a log channel: ${added.replace(/^!! /, '').trim()}. This Asterisk may be older than 16, which has no "logger add channel".`);
  }
  // To a file of its own and nowhere else: what goes to the log also goes to
  // every other log that takes verbose lines, and those are kept for weeks
  // with the phones' authentication in them. An Asterisk without this
  // command writes to the log, as this always did.
  const own = rx(`pjsip set logger pcap ${sip}`);
  if (/pcap file/i.test(own)) rx('pjsip set logger verbose off');
  rx('pjsip set logger on');
  if (withPackets) rx('rtp set debug on');

  const until = Date.now() + seconds * 1000;
  started({ until });
  let tooBig = false;
  while (Date.now() < until && !(await finished())) {
    await sleep(Math.min(500, Math.max(1, until - Date.now())));
    tooBig = [log, sip].some((f) => (fs.statSync(f, { throwIfNoEntry: false })?.size ?? 0) > MAX_BYTES);
    if (tooBig) break;
  }
  // A second for the last BYE and its 200 to reach the log.
  if (!tooBig) await sleep(1500);
  turnOff(current);

  // Read a piece at a time. This runs beside the calls, and hundreds of
  // megabytes held in memory at once is what makes a small server stop one.
  const calls = analyser({ match });
  try {
    if (fs.existsSync(sip)) for (const m of sipMessages(fs.readFileSync(sip))) calls.sip(m);
    const lines = readline.createInterface({ input: fs.createReadStream(log), crlfDelay: Infinity });
    for await (const line of lines) calls.line(line);
  } catch (err) {
    throw new CannotTrace(`Could not read the trace: ${err.message}`);
  } finally {
    // Digest authentication is in there; it does not outlive this run.
    stop();
  }

  const result = calls.end();
  const summary = scrub(report(result, {
    carrierAddresses: await carrierAddresses(),
    packets: withPackets,
    stoppedEarly: tooBig
      ? 'The trace stopped early: the switch was writing more than is safe to keep.'
      : alsoIn ? `Sound and key packets were left out: this switch also writes them to ${alsoIn}, and the keys callers press, PINs among them, would stay there. Take "verbose" out of that log (logger.conf, or StandardOutput=null for the journal) to have them in a trace.`
      : packets && !withPackets ? `Sound and key packets were left out: ${busy} channels were up, and logging every packet would slow their calls.` : '',
  }));
  const detail = scrub([
    `Call trace ${stamp} -- ${version.trim()}`,
    '',
    summary,
    '',
    '==== SIP messages of the calls above (credentials removed) ====',
    '',
    ...result.dialogs.flatMap((d) => [`---- ${d.callId} ----`, ...d.raw]),
  ].join('\n'));
  return { summary, detail, calls: result.dialogs.filter((d) => d.method === 'INVITE').length, logDir, stamp };
}

// ---------------------------------------------------------------- the portal ---

/** The requests waiting, oldest first; and results nobody collected, removed. */
function takeRequest() {
  let names;
  try {
    names = fs.readdirSync(SPOOL);
  } catch {
    return null;
  }
  const waiting = [];
  for (const name of names) {
    const file = path.join(SPOOL, name);
    try {
      const { mtimeMs } = fs.statSync(file);
      if (!name.endsWith('.req')) {
        if (Date.now() - mtimeMs > 15 * 60_000) fs.unlinkSync(file);
      } else if (/^[0-9a-f]{18}\.req$/.test(name)) waiting.push({ token: name.slice(0, -4), file, mtimeMs });
      // Anything else ending .req would start this again as soon as it ended.
      else fs.unlinkSync(file);
    } catch {
      // Gone already.
    }
  }
  const next = waiting.sort((a, b) => a.mtimeMs - b.mtimeMs)[0];
  if (!next) return null;
  const asked = read(next.file);
  fs.unlinkSync(next.file);
  // This is root, and does not assume the portal is the only thing that can
  // write there: every value is put within its limits again.
  return {
    token: next.token,
    seconds: Math.min(PORTAL_SECONDS, Math.max(10, Number(asked?.seconds) || 60)),
    packets: asked?.packets === true,
    match: /^[\w.@+*#-]{1,40}$/.test(String(asked?.match ?? '')) ? asked.match : '',
  };
}

function answer(token, kind, body) {
  const file = path.join(SPOOL, `${token}.${kind}`);
  // Readable by the portal, which is not root. The folder is the portal's
  // alone, and is in memory: nothing here reaches the disk.
  // A new file, never one that is there: root does not write through a link
  // that the portal's account could have left in its own folder.
  fs.rmSync(`${file}.tmp`, { force: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(body), { mode: 0o644, flag: 'wx' });
  fs.renameSync(`${file}.tmp`, file);
}

async function serveRequests() {
  for (let r = takeRequest(); r; r = takeRequest()) {
    const { token } = r;
    let body;
    try {
      const done = await trace({
        seconds: r.seconds,
        packets: r.packets,
        match: r.match,
        started: ({ until }) => answer(token, 'run', { started_at: new Date().toISOString(), until: new Date(until).toISOString() }),
        // Stopped by the person who asked, or the portal went away and took
        // its folder with it: then nobody is left to tell.
        finished: () => !fs.existsSync(SPOOL) || fs.existsSync(path.join(SPOOL, `${token}.stop`)),
      });
      const cut = done.detail.length > MAX_REPORT;
      body = {
        ok: true,
        calls: done.calls,
        report: cut ? `${done.detail.slice(0, MAX_REPORT)}\n\n[The rest was left out: it is too long.]` : done.detail,
      };
    } catch (err) {
      if (!(err instanceof CannotTrace)) console.error(err);
      stop();
      body = { ok: false, error: err instanceof CannotTrace ? err.message : 'The trace failed. The reason is in: journalctl -u phonesystem-trace' };
    }
    if (!fs.existsSync(SPOOL)) return;
    answer(token, 'res', body);
    for (const kind of ['run', 'stop']) fs.rmSync(path.join(SPOOL, `${token}.${kind}`), { force: true });
  }
}

// ------------------------------------------------------------------- by hand ---

async function byHand() {
  const seconds = Math.min(600, Math.max(10, Number(arg('--seconds', 180)) || 180));
  let enter = false;
  const done = await trace({
    seconds,
    match: String(arg('--match', '') ?? ''),
    started: () => {
      console.log(`
Recording what the switch does for up to ${seconds}s.

  Now make the call that goes wrong. For example:
    - ring the AI receptionist (or a menu), and press a key or two while it talks
    - call a number that will refuse you, and watch whether your phone hangs up

  Then hang up and press Enter here${process.stdin.isTTY ? '' : ' (or wait for the time limit)'}.
`);
      if (!process.stdin.isTTY) return;
      const rl = readline.createInterface({ input: process.stdin });
      rl.once('line', () => {
        enter = true;
        rl.close();
      });
    },
    finished: () => enter,
  });
  console.log(`\n${done.summary}\n`);
  const saved = path.join(done.logDir, `call-trace-${done.stamp}.txt`);
  fs.writeFileSync(saved, `${done.detail}\n`, { mode: 0o600 });
  console.log(`The full exchange is saved in ${saved} (readable by root only).`);
  console.log('The report has no passwords, authentication or PINs in it. It does have the numbers people called:');
  console.log('send it only to somebody who may see them.\n');
}

if (argv.includes('--off')) {
  if (turnOffLeftovers() === 'off') console.log('A call trace that was cut short has been turned off.');
} else if (argv.includes('--requests')) {
  await serveRequests();
  process.exit(0);
} else {
  try {
    await byHand();
  } catch (err) {
    if (!(err instanceof CannotTrace)) throw err;
    console.error(`
  ${err.message}

  This needs the switch's control socket, so run it as root on the switch:
    sudo node scripts/call-trace.mjs
`);
    process.exit(1);
  }
  process.exit(0);
}
