#!/usr/bin/env node
/**
 * Creates an empty production database.
 *
 * `npm run seed` is the other way to get a database and it is the wrong one
 * here: it builds the demo platform, and the shortest route to a working
 * install should not be one that puts two invented resellers and eight
 * fictional customers on a switch about to carry calls.
 *
 * This runs the migrations and stops. What you get is every table, index and
 * realtime view, the seeded tax table -- fifty-one estimates nobody has
 * checked yet, which is why the summary says so out loud -- and no accounts.
 *
 *   node scripts/init-db.mjs            # create, or report on an existing one
 *   node scripts/init-db.mjs --check    # report only, create nothing
 */

import fs from 'node:fs';
import path from 'node:path';

process.chdir(path.join(import.meta.dirname, '..', 'server'));
await import('dotenv/config');

const checkOnly = process.argv.includes('--check');

// Resolved the same way the server resolves it, and reported before anything
// is written -- a database created at an unexpected path is a deployment that
// starts up empty and silently loses whatever was in the other one.
const target = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : path.join(process.cwd(), 'data', 'phonesystem.db');
const existed = fs.existsSync(target);

if (checkOnly && !existed) {
  console.error(`No database at ${target}`);
  process.exit(1);
}

const { db, migrate } = await import('../server/src/db/index.js');
if (!checkOnly) {
  migrate();
  // Fold the write-ahead log back into the database file.
  //
  // Without this the freshly created database reports about 4 KB, because
  // everything migrate() just wrote is still sitting in phonesystem.db-wal --
  // which reads as a failed run. It also matters well beyond the number: the
  // obvious way to back up or move a SQLite database is to copy the file, and
  // a copy taken before a checkpoint is missing whatever the WAL still holds.
  db.pragma('wal_checkpoint(TRUNCATE)');
}

const count = (sql) => db.prepare(sql).get().n;
const tables = count(
  "SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
);
const views = count("SELECT count(*) AS n FROM sqlite_master WHERE type='view'");
const users = count('SELECT count(*) AS n FROM users');
const tenants = count('SELECT count(*) AS n FROM tenants');
const resellers = count('SELECT count(*) AS n FROM resellers');
const rates = count('SELECT count(*) AS n FROM tax_rates');
const verified = count('SELECT count(*) AS n FROM tax_rates WHERE verified_at IS NOT NULL');

console.log('');
console.log(`  Database   ${target}`);
console.log(`             ${existed ? 'already existed' : 'created'}, ${(fs.statSync(target).size / 1024).toFixed(0)} KB`);
console.log(`  Schema     ${tables} tables, ${views} realtime views`);
console.log(`  Accounts   ${resellers} reseller(s), ${tenants} customer(s), ${users} user(s)`);
console.log(`  Tax table  ${rates} states, ${verified} verified`);
console.log('');

if (users === 0) {
  console.log('  Next: create the first platform administrator.');
  console.log('    node scripts/create-admin.mjs you@example.com "Your Name"');
} else if (verified === 0 && rates > 0) {
  // Not a warning about the database -- a warning about what is in it. These
  // rates are estimates and they end up on somebody's invoice.
  console.log('  The tax rates are unverified estimates. Review them under');
  console.log('  Settings > Tax rates before you bill anyone.');
}
console.log('');
