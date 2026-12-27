#!/usr/bin/env node
/**
 * A test call from another machine: into this phone system from outside, and
 * the sound of it back.
 *
 *   PROBE_SERVER=sip.example.com PROBE_PASSWORD=... node scripts/outside-probe.mjs
 *
 * Everything else that watches the phone system runs on it, and cannot say
 * that the way in is shut or that the machine is gone. This runs somewhere
 * else, from a timer, and calls the echo that is kept for it
 * (Security page, "Test calls", or docs/outside-probe.md, which has the whole
 * of setting it up). It can reach that echo and nothing else.
 *
 * It needs a copy of this repository and node, 20 or newer. No packages, no
 * database, no server/.env. Exit code 0 when the call worked, 1 when it did
 * not, 2 when it has not been set up.
 *
 *   PROBE_SERVER     the name or address phones are given
 *   PROBE_PASSWORD   from the Security page
 *   PROBE_TRANSPORT  tls (unless said otherwise), udp or tcp
 *   PROBE_PORT       5061 for tls, 5060 for the others
 *   PROBE_PING_URL   visited when the call worked, and only then: an outside
 *                    check that tells you when the visits stop
 */
import dns from 'node:dns/promises';
import net from 'node:net';
import { probeCall } from '../server/src/services/probe-call.js';

const { PROBE_SERVER: server = '', PROBE_PASSWORD: password = '', PROBE_TRANSPORT = 'tls', PROBE_PORT = '', PROBE_PING_URL: ping = '' } = process.env;
const transport = PROBE_TRANSPORT.toLowerCase();
const port = Number(PROBE_PORT || (transport === 'tls' ? 5061 : 5060));
const stop = (code, text) => {
  (code ? console.error : console.log)(text);
  process.exit(code);
};

if (!server || !password) stop(2, 'Set PROBE_SERVER and PROBE_PASSWORD. docs/outside-probe.md says where they come from.');
if (!['tls', 'udp', 'tcp'].includes(transport)) stop(2, 'PROBE_TRANSPORT is tls, udp or tcp.');
if (!Number.isInteger(port) || port < 1 || port > 65535) stop(2, 'PROBE_PORT is not a port.');

let host = server;
if (!net.isIP(server)) {
  try {
    host = (await dns.lookup(server)).address;
  } catch (err) {
    stop(1, `FAILED: ${server} has no address that can be found from here (${err.code})`);
  }
}
const made = await probeCall({ user: 'portal-probe-remote', password, to: { host, port, transport }, server, ringMs: 10_000, hearMs: 6000 });
if (!made.ok) stop(1, `FAILED after ${(made.tookMs / 1000).toFixed(1)} seconds: ${made.why}`);
let told = '';
if (ping) {
  try {
    const answer = await fetch(ping, { signal: AbortSignal.timeout(10_000) });
    if (!answer.ok) told = ` The outside check answered ${answer.status}.`;
  } catch {
    // Not its address: for a check like this the address is the password.
    told = ' The outside check could not be visited.';
  }
}
stop(0, `OK: the call was answered and its sound came back, in ${(made.tookMs / 1000).toFixed(1)} seconds.${told}`);
