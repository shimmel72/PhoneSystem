#!/usr/bin/env node
/**
 * Which desk phones have not come back since the last update.
 *
 *   sudo node scripts/phones-back.mjs             # who was there before and is not now
 *   sudo node scripts/phones-back.mjs --before    # write down who is there (update.sh does this)
 *   sudo node scripts/phones-back.mjs --finished  # the update is done (update.sh does this)
 *
 * The watchdog looks by itself ten minutes after an update and tells whoever
 * it tells everything else: lib/phones-back.mjs. It changes nothing on the
 * switch, on any phone, or in the database.
 */
import path from 'node:path';
import { databasePath } from '../server/src/lib/db-path.js';
import { loadEnv } from './lib/load-env.mjs';
import { loadSqlite } from './lib/ha.mjs';
import { called, phonesMissing, rememberPhones, updateFinished } from './lib/phones-back.mjs';
import { commandRunner, parseContacts, watchdogSettings } from './lib/watchdog.mjs';

const serverDir = path.join(import.meta.dirname, '..', 'server');
const args = process.argv.slice(2);
if (args.length > 1 || args.some((a) => !['--before', '--finished'].includes(a))) {
  console.log('Usage: sudo node scripts/phones-back.mjs [--before | --finished]');
  process.exit(2);
}
try {
  loadEnv(process.env.PHONESYSTEM_ENV_FILE || path.join(serverDir, '.env'));
} catch (err) {
  console.log(`server/.env cannot be read (${err.code || err.message}). Run this as root: sudo node scripts/phones-back.mjs`);
  process.exit(1);
}
const { phonesFile: file } = watchdogSettings({ env: process.env, serverDir });
const run = commandRunner();
const contacts = parseContacts;
const desk = (n) => `${n} desk phone${n === 1 ? '' : 's'}`;

if (args[0] === '--before') {
  const n = rememberPhones({ Database: loadSqlite(serverDir), dbPath: databasePath(process.env, serverDir), file, run, contacts });
  console.log(n === null ? 'Which phones are registered could not be asked, so nothing can say afterwards whether one was lost.' : `${desk(n)} registered now. The list is kept, to see that each one is there afterwards.`);
} else if (args[0] === '--finished') {
  const n = updateFinished({ file });
  if (n) console.log(`In ten minutes the watchdog looks for the ${desk(n)} that ${n === 1 ? 'was' : 'were'} registered before, and names any that did not return.\nTo look yourself: sudo node ${path.join(import.meta.dirname, 'phones-back.mjs')}`);
} else {
  const found = phonesMissing({ file, run, contacts, keep: false });
  if (!found) console.log('There has been no update in the last day, or the phones could not be listed before it.');
  else if (!found.missing) console.log('The switch did not say which phones are registered. Run this as root, with Asterisk running.');
  else if (!found.missing.length) console.log(`${desk(found.before)} registered before the update, and all of them are now.${found.waiting ? ' It is less than ten minutes since: the switch may not have noticed yet that one is gone.' : ''}`);
  else console.log(`${desk(found.before)} registered before the update. Not registered now:\n${found.missing.map((p) => `  ${called(p)}`).join('\n')}`);
}
