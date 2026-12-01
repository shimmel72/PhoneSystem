#!/usr/bin/env node
/**
 * One test call, as the switch saw it: where a keypress stopped, and how the
 * call ended.
 *
 *   sudo node scripts/call-trace.mjs                 # up to 3 minutes; Enter stops it sooner
 *   sudo node scripts/call-trace.mjs --seconds 60
 *
 * Two problems the portal cannot see into. A key pressed on a call that
 * "does nothing" stopped somewhere -- the phone never sent it, the switch
 * never read it, or the switch read it and never passed it on -- and each
 * has a different fix. A call that "stays connected" after it was refused is
 * a SIP exchange one side never finished. Both are plain in the switch's own
 * log, buried under a public address's worth of strangers' registrations.
 *
 * So for the length of the trace this adds a log channel of its own
 * (`logger add channel`, nothing in logger.conf changes), turns on the SIP
 * logger and RTP debugging, waits while you make the call, turns all three
 * off again -- on Ctrl-C too -- and reads the call back out: the SIP dialogs
 * of real calls with arrows, the codecs and telephone-event each side
 * offered, which keys arrived on which RTP stream or SIP INFO, which keys
 * the switch read on which channel, what the dialplan did, and what is
 * wrong with each leg.
 *
 * The raw log holds the phones' and the carrier's digest authentication. It
 * is deleted once read; what is printed and saved has those headers removed,
 * so the report can be pasted.
 */
import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns/promises';
import readline from 'node:readline';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { analyse, report } from './lib/call-trace.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.join(here, '..', 'server');

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : fallback;
};
const seconds = Math.min(600, Math.max(10, Number(arg('--seconds', 180)) || 180));

const rx = (command) => {
  try {
    return execFileSync('asterisk', ['-rx', command], { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    return `!! ${String(err.stderr || err.message).trim()}`;
  }
};

const version = rx('core show version');
if (version.startsWith('!!') || /Unable to connect/i.test(version)) {
  console.error(`
  Could not talk to Asterisk: ${version.replace(/^!! /, '')}

  This needs the switch's control socket, so run it as root on the switch:
    sudo node scripts/call-trace.mjs
`);
  process.exit(1);
}

// Where Asterisk writes logs -- the channel's file lands there.
const logDir = /Log directory:\s*(\S+)/.exec(rx('core show settings'))?.[1] || '/var/log/asterisk';
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const channel = `portal-call-trace-${stamp}`;
const rawFile = path.join(logDir, channel);
const saved = path.join(logDir, `call-trace-${stamp}.txt`);

// The carrier's addresses, so its legs are labelled as the carrier's. Best
// effort: without the portal's database the report says "phone or device".
async function carrierAddresses() {
  try {
    const { loadEnv } = await import('./lib/load-env.mjs');
    const env = loadEnv(path.join(serverDir, '.env'));
    if (!process.env.DB_PATH && env.DB_PATH) process.env.DB_PATH = env.DB_PATH;
    if (!process.env.DB_PATH || !fs.existsSync(process.env.DB_PATH)) return [];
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

let stopped = false;
const stop = () => {
  if (stopped) return;
  stopped = true;
  rx('pjsip set logger off');
  rx('rtp set debug off');
  rx(`logger remove channel ${channel}`);
};
process.on('exit', stop);
// Every way this can be ended early, not only Ctrl-C. What is turned on
// here writes a line for every SIP message and every packet of audio, and
// left on it is gigabytes of log a day until the disk is full. A dropped
// SSH session is a hangup and a `kill` is a terminate; both used to leave
// it running with nobody there to notice.
for (const [signal, code] of [['SIGINT', 130], ['SIGHUP', 129], ['SIGTERM', 143], ['SIGQUIT', 131]]) {
  process.on(signal, () => {
    stop();
    try {
      fs.rmSync(rawFile, { force: true });
    } catch {}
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

const added = rx(`logger add channel ${channel} notice,warning,error,verbose(3),dtmf`);
if (added.startsWith('!!') || /fail|unable|invalid/i.test(added)) {
  console.error(`  Could not add a log channel: ${added.replace(/^!! /, '')}`);
  console.error('  This Asterisk may be older than 16, which has no "logger add channel".\n');
  process.exit(1);
}
rx('pjsip set logger on');
rx('rtp set debug on');

console.log(`
Recording what the switch does for up to ${seconds}s.

  Now make the call that goes wrong. For example:
    - ring the AI receptionist (or a menu), and press a key or two while it talks
    - call a number that will refuse you, and watch whether your phone hangs up

  Then hang up and press Enter here${process.stdin.isTTY ? '' : ' (or wait for the time limit)'}.
`);

await new Promise((resolve) => {
  const timer = setTimeout(resolve, seconds * 1000);
  if (process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin });
    rl.once('line', () => {
      clearTimeout(timer);
      rl.close();
      resolve();
    });
  }
});
// A second for the last BYE and its 200 to reach the log.
await new Promise((r) => setTimeout(r, 1500));
stop();

let text = '';
try {
  text = fs.readFileSync(rawFile, 'utf8');
} catch (err) {
  console.error(`  Could not read the trace (${rawFile}): ${err.message}`);
  process.exit(1);
} finally {
  // Digest authentication is in there; it does not outlive this run.
  fs.rmSync(rawFile, { force: true });
}

const result = analyse(text);
const summary = report(result, { carrierAddresses: await carrierAddresses() });
console.log(`\n${summary}\n`);

const detail = [
  `Call trace ${stamp} -- ${version.trim()}`,
  '',
  summary,
  '',
  '==== SIP messages of the calls above (credentials removed) ====',
  '',
  ...result.dialogs.flatMap((d) => [`---- ${d.callId} ----`, ...d.raw]),
].join('\n');
fs.writeFileSync(saved, `${detail}\n`, { mode: 0o600 });
console.log(`The full exchange is saved in ${saved} (readable by root only).`);
console.log('The report above has no passwords or authentication in it, so it is safe to paste.\n');
