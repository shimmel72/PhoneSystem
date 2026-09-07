#!/usr/bin/env node
/**
 * What the switch actually says about a parked call.
 *
 *   sudo node scripts/parked.mjs
 *
 * Park a call first, then run this while it is still sitting there.
 *
 * ---------------------------------------------------------------------------
 * Why this exists
 *
 * A park slot showing "Unknown caller" has four possible causes and they look
 * identical from a phone: the switch reported no caller id at all; it reported
 * Asterisk's literal `<unknown>`; it reported the wrong one of the channel's
 * two identities -- an outbound leg carries our own DID as its caller id and
 * the person on hold as its connected line; or the portal failed to attribute
 * the lot to the account and dropped the row.
 *
 * Guessing between them from a screenshot has already cost one round. This
 * prints the raw AMI headers, then what the driver made of them, then what the
 * API would return, so the step where the identity is lost is visible rather
 * than inferred.
 * ---------------------------------------------------------------------------
 */
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { requireDatabase } from './lib/require-db.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.join(here, '..', 'server');

// The AMI credentials live here, and without them this connects to nothing.
const envFile = path.join(serverDir, '.env');
if (fs.existsSync(envFile)) {
  const dotenv = await import('dotenv');
  dotenv.config({ path: envFile });
}
requireDatabase({ serverDir, envFile, what: 'Reading the park orbits' });

const { asterisk, AmiDriver } = await import(
  path.join(serverDir, 'src', 'services', 'asterisk.js')
);
const { orbitView } = await import(path.join(serverDir, 'src', 'lib', 'parking.js'));

const driver = asterisk();

if (!(driver instanceof AmiDriver)) {
  console.error(
    '\nThis is the simulated driver, which never has anything parked.\n' +
      'Set ASTERISK_DRIVER=ami (and the AMI_* credentials) in server/.env, ' +
      'or run this on the switch.\n',
  );
  process.exit(1);
}

/* -------------------------------------------------------------- the raw -- */

const res = await driver.client.action({ Action: 'ParkedCalls' }).catch((err) => {
  console.error(`\nAMI refused the question: ${err?.message ?? err}\n`);
  process.exit(1);
});

const events = (res.rows || []).filter((r) => r.Event === 'ParkedCall');

console.log(`\n=== raw ParkedCall events (${events.length}) ===\n`);
if (!events.length) {
  console.log(
    'Nothing is parked, or the switch did not report it. Park a call and run this again\n' +
      'while it is still in the slot -- a parked call is on no channel, so it appears\n' +
      'nowhere else either.\n',
  );
}
for (const e of events) {
  // Every header, unedited. The point of this script is the ones nobody
  // thought to read.
  for (const [k, v] of Object.entries(e)) console.log(`  ${k}: ${v}`);
  console.log('');
}

/* ---------------------------------------------------- what the portal made -- */

const rows = await driver.listParkedCalls(null);
console.log(`=== as the driver read them (${rows.length}) ===\n`);
for (const r of rows) {
  console.log(
    `  lot=${r.lot} tenant=${r.tenant_id} slot=${r.slot}\n` +
      `    caller    = ${JSON.stringify(r.caller)}  ${JSON.stringify(r.caller_name)}\n` +
      `    connected = ${JSON.stringify(r.connected)}  ${JSON.stringify(r.connected_name)}\n` +
      `    parked_by = ${JSON.stringify(r.parked_by)}`,
  );
}
if (events.length && !rows.length) {
  console.log(
    '\n  The switch reported parked calls and the driver kept none of them.\n' +
      '  That is the lot name: it has to be t<tenant>-park-<id> for the portal to know\n' +
      '  whose call it is. Compare the Parkinglot header above with res_parking.conf.',
  );
}

/* ------------------------------------------------------ what the API says -- */

const tenants = [...new Set(rows.map((r) => r.tenant_id).filter(Boolean))];
console.log(`\n=== as /api/system/parked would answer ===\n`);
for (const lot of orbitView(tenants.length ? tenants : null, rows)) {
  for (const s of lot.slots.filter((x) => x.call)) {
    console.log(
      `  ${lot.name} slot ${s.slot}: ${JSON.stringify(s.call.caller_name)} ` +
        `<${s.call.caller}>`,
    );
  }
}
console.log('');
process.exit(0);
