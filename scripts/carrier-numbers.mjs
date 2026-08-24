#!/usr/bin/env node
/**
 * What the carrier holds, what the portal holds, and why they differ.
 *
 * Written because "a number is on a trunk in Telnyx and it is not on the Phone
 * numbers page" was answered three times from the outside, by reading code and
 * guessing which of several silent paths a particular deployment was on. This
 * asks the deployment instead.
 *
 *   sudo node scripts/carrier-numbers.mjs           the whole picture
 *   sudo node scripts/carrier-numbers.mjs --csv     as a spreadsheet
 *
 * `npm run carrier-numbers` is the same thing on a checkout you own, and cannot
 * work on a deployment: npm runs it as you, and server/.env is not readable by
 * you because it holds credentials.
 *
 * Reads only. It imports nothing and files nothing under anybody -- deciding
 * whose a number is stays a person's job, and the portal's "At the carrier"
 * panel is where they say so.
 *
 * The first thing it prints is which carrier actually answered, because that
 * is the question whose wrong answer explains everything else. NUMBER_PROVIDER
 * defaults to `simulated`, so a deployment with a TELNYX_API_KEY set and that
 * variable missing talks to a stub that owns one invented number -- and the
 * five-minute reconcile has been returning "no carrier configured" and logging
 * nothing at all.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { requireDatabase } from './lib/require-db.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.join(here, '..', 'server');

const envFile = path.join(serverDir, '.env');
if (fs.existsSync(envFile)) {
  const dotenv = await import('dotenv');
  dotenv.config({ path: envFile });
}
requireDatabase({ serverDir, envFile, what: 'The carrier number report' });

process.chdir(serverDir);
const { db } = await import(path.join(serverDir, 'src/db/index.js'));
const { carrierInventory } = await import(path.join(serverDir, 'src/services/number-sync.js'));
const { numberProvider } = await import(path.join(serverDir, 'src/services/number-provider.js'));

const csv = process.argv.includes('--csv');

/** What each state means, in one line, for somebody reading a terminal. */
const MEANING = {
  matched: 'in the portal, on the right account',
  stock: 'in the portal as spare stock -- invisible while the page is scoped to a customer',
  mismatched: 'the portal and the carrier disagree about whose it is',
  adoptable: 'unassigned here, and its trunk names an account -- across resellers, so it needs a person',
  importable: 'not here yet; the reconcile will file it within a few minutes',
  unassignable: 'on a trunk that names no account, so nothing can decide whose it is',
  unknown_connection: 'on a trunk this portal did not create',
  unattached: 'on no trunk at all -- rented, and no call on it can reach this switch',
};

const provider = numberProvider();
const configured = (process.env.NUMBER_PROVIDER || 'simulated').toLowerCase();
const real = provider.name === 'telnyx';

if (!csv) {
  console.log('');
  console.log('  Carrier');
  console.log(`    NUMBER_PROVIDER   ${process.env.NUMBER_PROVIDER || '(unset, so "simulated")'}`);
  console.log(`    answering         ${provider.name}`);
  console.log(`    TELNYX_API_KEY    ${process.env.TELNYX_API_KEY ? 'set' : 'not set'}`);
  if (!real) {
    // The single most likely reason a real deployment sees nothing, and it is
    // invisible from every screen: the reconcile returns "no carrier
    // configured" and does not log it.
    console.log('');
    console.log('    ⚠  This portal is NOT talking to Telnyx.');
    if (process.env.TELNYX_API_KEY) {
      console.log('       A key is set and NUMBER_PROVIDER is not "telnyx", so every number below');
      console.log('       comes from a stub. The five-minute reconcile has been doing nothing at');
      console.log('       all, silently. Set NUMBER_PROVIDER=telnyx in server/.env and restart.');
    } else {
      console.log('       Set NUMBER_PROVIDER=telnyx and TELNYX_API_KEY in server/.env, then restart.');
    }
  }
}

let report;
try {
  report = await carrierInventory();
} catch (err) {
  console.error('');
  console.error(`  The carrier could not be asked: ${err.message}`);
  console.error('');
  process.exit(1);
}

const inPortal = db.prepare('SELECT count(*) AS n FROM dids').get().n;

if (csv) {
  console.log('number,state,meaning,trunk,trunk_owner,known_to_portal,in_portal,account,reseller');
  for (const n of report.numbers) {
    console.log(
      [
        n.e164,
        n.state,
        MEANING[n.state] ?? '',
        n.connection?.name ?? '',
        n.connection?.owner_kind ?? '',
        n.connection ? n.connection.known_to_portal : '',
        n.in_portal,
        n.tenant_name ?? '',
        n.reseller_name ?? '',
      ]
        .map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`)
        .join(','),
    );
  }
  process.exit(0);
}

console.log('');
console.log('  Counts');
console.log(`    at the carrier    ${report.carrier}`);
console.log(`    in the portal     ${inPortal}`);
for (const [state, n] of Object.entries(report.counts)) {
  console.log(`      ${String(n).padStart(4)}  ${state.padEnd(20)} ${MEANING[state] ?? ''}`);
}

console.log('');
console.log('  Numbers');
if (!report.numbers.length) {
  console.log('    The carrier reports owning nothing at all.');
}
for (const n of report.numbers) {
  const trunk = n.connection
    ? n.connection.name
      ? `${n.connection.name}${n.connection.owner_kind ? ` (${n.connection.owner_kind})` : ' (not this portal’s)'}`
      : `id ${n.connection.id} -- the carrier has no record of it`
    : 'no trunk';
  const held = n.in_portal ? ` -- here under ${n.tenant_name ?? n.reseller_name ?? 'nobody'}` : '';
  console.log(`    ${n.e164.padEnd(14)} ${n.state.padEnd(20)} on ${trunk}${held}`);
}

// The connections the portal knows, so a mismatch between "the trunk I made"
// and "the trunk the number is on" can be read off rather than inferred.
const known = db
  .prepare(
    `SELECT 'trunk' AS kind, owner_type, name, provider_connection_id AS cid FROM trunks
      WHERE provider_connection_id != ''
     UNION ALL
     SELECT 'account', 'tenant', name, telnyx_connection_id FROM tenants
      WHERE telnyx_connection_id != ''`,
  )
  .all();

console.log('');
console.log('  Connections this portal knows');
if (!known.length) {
  console.log('    None. Nothing here has a carrier connection id recorded, so no number can be');
  console.log('    attributed automatically. A trunk created in the portal records one only when');
  console.log('    its Provider is "Telnyx" and the carrier call succeeded -- check the At carrier');
  console.log('    column on the Trunks page.');
}
for (const k of known) {
  console.log(`    ${String(k.cid).padEnd(40)} ${k.kind} ${k.owner_type} -- ${k.name}`);
}

console.log('');
