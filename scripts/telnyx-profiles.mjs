#!/usr/bin/env node
/**
 * Outbound voice profiles, and which connections are on one.
 *
 * An outbound voice profile is what makes an outbound call possible at all: a
 * Telnyx connection without one registers, receives calls perfectly, and
 * rejects every call the customer places. It is also where outbound spending
 * is configured, which is why the portal names an existing profile rather than
 * creating one.
 *
 *   npm run telnyx-profiles              list the profiles on the account
 *   npm run telnyx-profiles -- --check   ...and which trunks are missing one
 *   npm run telnyx-profiles -- --attach  ...and put the missing ones on it
 *
 * --attach exists because every connection made before this was configured has
 * the problem, and fixing them one at a time in the Telnyx console is the sort
 * of task somebody abandons half way through.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { requireDatabase } from './lib/require-db.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.join(here, '..', 'server');

// The same .env the server reads, so this cannot disagree with it.
const envFile = path.join(serverDir, '.env');
if (fs.existsSync(envFile)) {
  const dotenv = await import('dotenv');
  dotenv.config({ path: envFile });
}
// Before anything opens it: better-sqlite3 would create an empty database and
// this would then report no trunks at all, which is the wrong answer to the
// question somebody is here to ask.
requireDatabase({ serverDir, envFile, what: 'Checking outbound voice profiles' });

const { trunkProvider, outboundProfileId } = await import(
  path.join(serverDir, 'src', 'services', 'trunk-provider.js')
);
const { db } = await import(path.join(serverDir, 'src', 'db', 'index.js'));

const argv = new Set(process.argv.slice(2));
const attach = argv.has('--attach');
const check = attach || argv.has('--check');

const driver = trunkProvider();
if (typeof driver.listOutboundProfiles !== 'function') {
  console.error(`\nThe configured trunk provider (${driver.name}) has no outbound voice profiles.\n`);
  process.exit(1);
}

console.log(`\nOutbound voice profiles on this Telnyx account (provider: ${driver.name})\n`);

let profiles;
try {
  profiles = await driver.listOutboundProfiles();
} catch (err) {
  console.error(`  Could not list them: ${err.message}\n`);
  process.exit(1);
}

if (!profiles.length) {
  console.log('  None. Outbound calling is impossible until one exists -- create it in the Telnyx');
  console.log('  console (Voice -> Outbound Voice Profiles). It is where the spending limit and');
  console.log('  the allowed destinations are set, which is why the portal does not create one.\n');
  process.exit(0);
}

const configured = outboundProfileId();
for (const p of profiles) {
  const mark = p.id === configured ? ' <- TELNYX_OUTBOUND_VOICE_PROFILE_ID' : '';
  console.log(`  ${p.id}  ${p.name || '(unnamed)'}${p.enabled ? '' : '  [disabled]'}${mark}`);
}
console.log();

if (!configured) {
  console.log('  TELNYX_OUTBOUND_VOICE_PROFILE_ID is not set in server/.env, so new connections are');
  console.log('  created without a profile and cannot place calls. Add the id you want:\n');
  console.log(`    TELNYX_OUTBOUND_VOICE_PROFILE_ID=${profiles[0].id}\n`);
} else if (!profiles.some((p) => p.id === configured)) {
  // The failure that looks exactly like a malformed id.
  console.log(`  TELNYX_OUTBOUND_VOICE_PROFILE_ID is ${configured}, which is not on this account.`);
  console.log('  A profile id from a different Telnyx account is refused the same way a typo is.\n');
}

if (!check) {
  console.log('  Run with --check to see which trunks are missing a profile.\n');
  process.exit(0);
}

// ---- which connections are actually on one -------------------------------

const trunks = db
  .prepare(
    `SELECT t.id, t.name, t.provider_connection_id,
            CASE t.owner_type WHEN 'tenant' THEN (SELECT name FROM tenants WHERE id = t.owner_id)
                              ELSE t.owner_type END AS owner
       FROM trunks t
      WHERE t.provider_connection_id != '' AND lower(t.provider) = 'telnyx'
      ORDER BY t.id`,
  )
  .all();

if (!trunks.length) {
  console.log('  No Telnyx trunks with a connection id are recorded here.\n');
  process.exit(0);
}

console.log(`Checking ${trunks.length} connection(s):\n`);
const missing = [];
for (const t of trunks) {
  let on = null;
  try {
    const conn = await driver.findConnection?.(t.provider_connection_id);
    on = conn?.outbound_profile ?? null;
  } catch (err) {
    console.log(`  ${t.name} (${t.owner}) -- could not be read: ${err.message}`);
    continue;
  }
  if (on) {
    console.log(`  ${t.name} (${t.owner}) -- on profile ${on}`);
  } else {
    console.log(`  ${t.name} (${t.owner}) -- NO PROFILE, outbound calls are being rejected`);
    missing.push(t);
  }
}
console.log();

if (!missing.length) {
  console.log('  Every connection can place outbound calls.\n');
  process.exit(0);
}

if (!attach) {
  console.log(`  ${missing.length} connection(s) cannot call out. Re-run with --attach to fix them.\n`);
  process.exit(0);
}

if (!configured) {
  console.error('  Set TELNYX_OUTBOUND_VOICE_PROFILE_ID first -- there is nothing to attach.\n');
  process.exit(1);
}

console.log(`Attaching profile ${configured} to ${missing.length} connection(s):\n`);
let fixed = 0;
for (const t of missing) {
  try {
    await driver.attachOutboundProfile(t.provider_connection_id, configured);
    console.log(`  ${t.name} (${t.owner}) -- attached`);
    fixed++;
  } catch (err) {
    console.log(`  ${t.name} (${t.owner}) -- FAILED: ${err.message}`);
  }
}
console.log(`\n  ${fixed} of ${missing.length} fixed.\n`);
