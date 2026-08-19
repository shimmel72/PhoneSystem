#!/usr/bin/env node
/**
 * The SIP conversation with the carrier for one outbound call, and nothing
 * else.
 *
 *   sudo node scripts/trace-outbound.mjs
 *   sudo node scripts/trace-outbound.mjs --seconds 60
 *   sudo node scripts/trace-outbound.mjs --host 192.76.120.10
 *
 * A switch on a public address is scanned continuously, so `asterisk -rvvv`
 * during an outbound problem shows a wall of registration attempts from
 * strangers with the one exchange you care about somewhere inside it. That is
 * not a reason to debug blind: pjsip's logger takes a host, and the carrier is
 * a host nobody is attacking from.
 *
 * So this works out which addresses the carrier signals from -- by reading the
 * trunks the portal already holds and resolving them -- turns the SIP trace on
 * for those and only those, waits while a call is placed, then turns it off
 * and prints the exchange with the failure reason pulled out.
 *
 * The trace is always turned off again, including on Ctrl-C. Leaving a full
 * SIP logger running on a switch under attack is its own outage.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import dns from 'node:dns/promises';
import { execFileSync } from 'node:child_process';
import { requireDatabase } from './lib/require-db.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.join(here, '..', 'server');

const envFile = path.join(serverDir, '.env');
if (fs.existsSync(envFile)) {
  const dotenv = await import('dotenv');
  dotenv.config({ path: envFile });
}
requireDatabase({ serverDir, envFile, what: 'Tracing an outbound call' });

const { db } = await import(path.join(serverDir, 'src', 'db', 'index.js'));

// ---- arguments -----------------------------------------------------------

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : fallback;
};
const seconds = Math.min(300, Math.max(5, Number(arg('--seconds', 45))));
const logFile = arg('--log', '/var/log/asterisk/messages');
const forcedHost = arg('--host', '');

const rx = (command) => {
  try {
    return execFileSync('asterisk', ['-rx', command], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    return `!! ${err.message}`;
  }
};

// ---- which addresses is the carrier ---------------------------------------

async function carrierAddresses() {
  if (forcedHost) return [{ ip: forcedHost, host: '(given on the command line)' }];

  const hosts = db
    .prepare(
      `SELECT DISTINCT host FROM trunks
        WHERE host != '' AND status != 'disabled'`,
    )
    .all()
    .map((t) => t.host);

  const found = [];
  for (const host of hosts) {
    // Already an address on plenty of deployments.
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
      found.push({ ip: host, host });
      continue;
    }
    try {
      for (const a of await dns.lookup(host, { all: true })) found.push({ ip: a.address, host });
    } catch {
      console.error(`  (could not resolve ${host}; skipping)`);
    }
  }
  return found;
}

const addresses = await carrierAddresses();
if (!addresses.length) {
  console.error(`
  No carrier address to trace. The trunks in the portal name no host that
  resolves, so there is nothing to point the SIP logger at.

  Name one directly if you know it:

    sudo node scripts/trace-outbound.mjs --host 192.76.120.10
`);
  process.exit(1);
}

if (!fs.existsSync(logFile)) {
  console.error(`
  No log at ${logFile}.

  The SIP trace is written at verbose level, so logger.conf has to route
  verbose somewhere and this has to read that file:

    sudo node scripts/trace-outbound.mjs --log /var/log/asterisk/full
`);
  process.exit(1);
}

// ---- trace ----------------------------------------------------------------

// One host at a time is all pjsip's logger takes, so the rest are named for
// whoever is reading rather than silently dropped.
const target = addresses[0];
const others = addresses.slice(1);

let restored = false;
const restore = () => {
  if (restored) return;
  restored = true;
  rx('pjsip set logger off');
};
process.on('SIGINT', () => {
  restore();
  console.log('\n  Trace turned off.\n');
  process.exit(130);
});
process.on('exit', restore);

const startedAt = fs.statSync(logFile).size;

console.log(`
Tracing SIP to and from ${target.ip} (${target.host}) for ${seconds}s.${
  others.length ? `\n  Other carrier addresses not traced: ${others.map((o) => o.ip).join(', ')}` : ''
}

  >>> Place the outbound call now. <<<
`);

const set = rx(`pjsip set logger host ${target.ip}`);
if (set.startsWith('!!')) {
  console.error(`  Could not turn the SIP logger on: ${set.slice(3)}`);
  console.error('  This needs to run as root, or as a user in the asterisk group.\n');
  process.exit(1);
}

await new Promise((r) => setTimeout(r, seconds * 1000));
restore();

// ---- what happened --------------------------------------------------------

const captured = (() => {
  const fd = fs.openSync(logFile, 'r');
  try {
    const size = fs.statSync(logFile).size;
    if (size <= startedAt) return '';
    const buf = Buffer.alloc(size - startedAt);
    fs.readSync(fd, buf, 0, buf.length, startedAt);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
})();

const lines = captured.split('\n');
// The trace is already scoped to the carrier, so everything here is relevant --
// except the ordinary verbose chatter the switch emits alongside it.
const sip = lines.filter((l) => !/SecurityEvent=|No matching endpoint found/.test(l));

if (!sip.some((l) => /(INVITE|SIP\/2\.0)/.test(l))) {
  console.log(`
  Nothing was traced to ${target.ip}.

  Either no call was placed in the window, or the call never reached the
  carrier -- which would mean Asterisk refused it before anything left the
  box, and the fault is in the dialplan or the endpoint rather than at the
  carrier. Check the account has a trunk and that its dialplan reaches it:

    sudo node scripts/asterisk-doctor.mjs 2>&1 | grep -A2 -e "Outbound trunks" -e "Trunk credentials"
`);
  process.exit(0);
}

console.log('---- the exchange ----------------------------------------------\n');
console.log(sip.join('\n').trim());

// The answer, pulled out of the wall of text.
const failure = sip.find((l) => /SIP\/2\.0 [4-6]\d\d/.test(l));
if (failure) {
  const code = (failure.match(/SIP\/2\.0 ([4-6]\d\d[^\r\n]*)/) || [])[1] ?? '';
  const reason = sip.find((l) => /^\s*Reason:/i.test(l)) ?? '';
  const warning = sip.find((l) => /^\s*Warning:/i.test(l)) ?? '';

  console.log(`
---- what the carrier said -------------------------------------------

  ${code.trim()}${reason ? `\n  ${reason.trim()}` : ''}${warning ? `\n  ${warning.trim()}` : ''}

  403 with no reason given is usually one of three things, in order:

    - the INVITE was not authenticated. A connection the portal adopted
      rather than created has no password on the trunk, because a carrier
      will not return one for a connection that already exists. Check:
        sudo node scripts/asterisk-doctor.mjs 2>&1 | grep -A2 "Trunk credentials"

    - the outbound voice profile allows no destinations, or its spend limit
      is zero. Both live on the profile in the carrier console, not on the
      connection.

    - the number being presented as caller ID is not one of yours.
`);
} else {
  console.log('\n  No 4xx/5xx in the window -- the call was not refused by the carrier.\n');
}
