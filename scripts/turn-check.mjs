/**
 * Asks each media relay in server/.env whether it works, and what it refuses.
 *
 *   npm run turn-check
 *   npm run turn-check -- --media 203.0.113.10
 *
 * It asks as a phone does: an address on the relay, then permission to send to
 * this phone system, to private networks and to the relay itself. Only the
 * first of those should be given. It sends no sound and changes nothing.
 *
 * Run it on the phone server. It says nothing about whether a phone on some
 * other network can reach the relay: for that, make a call from one.
 */
import '../server/src/lib/env.js';
import { iceServers, turnUrls } from '../server/src/lib/sip.js';
import { checkRelays, turnSettingProblems } from '../server/src/lib/turn-check.js';
import { mediaAddresses } from './lib/media-addresses.mjs';

const args = process.argv.slice(2);
const at = args.indexOf('--media');
const media = at >= 0 && args[at + 1] ? [args[at + 1]] : mediaAddresses();

const relays = turnUrls();
if (!relays.length) {
  console.log('\n  No media relay is set (TURN_URL in server/.env).');
  console.log('  docs/browser-phone.md, "A media relay", says when you need one and how to set one up.\n');
  process.exit(1);
}
for (const line of turnSettingProblems()) console.log(`  [ warn ] ${line}`);
const { username, credential } = iceServers({ who: 'check' }).find((s) => relays.includes(s.urls));

console.log(`\n  This phone system's address: ${media.join(', ') || 'not known. Say it with --media'}\n`);
let bad = 0;
for (const r of await checkRelays({ relays, username, credential, media })) {
  console.log(`  [${r.level === 'ok' ? '  ok  ' : ' FAIL '}] ${r.detail}`);
  if (r.fix) console.log(`           ${r.fix}`);
  if (r.level !== 'ok') bad += 1;
}
console.log('');
process.exit(bad ? 1 : 0);
