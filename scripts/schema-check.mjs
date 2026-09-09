#!/usr/bin/env node
/**
 * Whether this database has everything the code it is running expects.
 *
 *   node scripts/schema-check.mjs
 *
 * A column the code selects and the database does not have is a 500 from
 * whichever screens touch that table, and nothing else. Every other page keeps
 * working, so it reads as "some tiles are broken" rather than as "this database
 * is behind the code" -- which is the actual fault and has one fix.
 *
 * The columns are not listed here. They are read from db/index.js's own
 * ADDED_COLUMNS, so this cannot fall behind the thing it is checking: a column
 * added to the schema is a column this asks about from the same commit.
 *
 * It reads; it changes nothing, and deliberately so. `migrate()` would add what
 * is missing, and running that from a diagnostic is how somebody finds out
 * their database was altered by a tool they ran to look at it.
 */

import path from 'node:path';
import process from 'node:process';

process.chdir(path.join(import.meta.dirname, '..', 'server'));
const { ENV_FILE } = await import('../server/src/lib/env.js');
const { requireDatabase } = await import('./lib/require-db.mjs');
requireDatabase({
  serverDir: path.join(import.meta.dirname, '..', 'server'),
  envFile: ENV_FILE,
  what: 'schema-check',
});

const { db, ADDED_COLUMNS } = await import('../server/src/db/index.js');

const tableExists = (t) =>
  db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name=?`).get(t).n > 0;
const columnExists = (t, c) =>
  db.prepare('SELECT count(*) AS n FROM pragma_table_info(?) WHERE name = ?').get(t, c).n > 0;

const missingTables = new Set();
const missingColumns = [];

for (const [table, column] of ADDED_COLUMNS) {
  if (!tableExists(table)) {
    missingTables.add(table);
    continue;
  }
  if (!columnExists(table, column)) missingColumns.push(`${table}.${column}`);
}

// The tables the schema itself creates, which ADDED_COLUMNS may never mention.
// A database missing one of these is not "behind" -- it never had the schema
// applied, and that is a different sentence.
for (const table of ['tenants', 'resellers', 'plans', 'reseller_plans', 'rate_decks', 'rates',
  'devices', 'extensions', 'dids', 'phone_models', 'trunks', 'invoices', 'users']) {
  if (!tableExists(table)) missingTables.add(table);
}

if (!missingTables.size && !missingColumns.length) {
  console.log('Every table and column this code expects is present.');
  console.log('A 500 from a screen is therefore not the schema -- get the message itself:');
  console.log('  journalctl -u <your unit> -n 200 --no-pager | grep -A 20 "\\[error\\]"');
  process.exit(0);
}

console.log('\nThis database is behind the code running against it.\n');
if (missingTables.size) {
  console.log('  Tables that do not exist:');
  for (const t of missingTables) console.log(`    ${t}`);
  console.log('');
}
if (missingColumns.length) {
  console.log('  Columns that do not exist:');
  for (const c of missingColumns) console.log(`    ${c}`);
  console.log('');
}
console.log('  These are added when the portal boots, so this is a database that has not been');
console.log('  through a restart on this version -- or one where the boot could not write.');
console.log('');
console.log('    sudo systemctl restart phonesystem');
console.log('    journalctl -u phonesystem -n 50 --no-pager | grep "\\[db\\]"');
console.log('');
console.log('  If the columns are still missing afterwards, the boot could not alter the file:');
console.log('  check the database is writable by the account the service runs as.');
console.log('');
process.exit(1);
