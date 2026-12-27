#!/usr/bin/env node
/**
 * Which customers will have calls refused that used to go through.
 *
 *   sudo node scripts/newly-refused.mjs [--days 60] [--if-any]
 *
 * An account's international and premium switches stopped nothing until
 * December 2026. This lists the accounts that have been ringing places their
 * switches say they may not, from their own call records, so they can be put
 * right before a customer finds out by a call that fails. Menus and the like
 * that send callers to such places are listed too. It changes nothing.
 * update.sh runs it with --if-any, which says nothing when there is nothing.
 *
 * It can be run before updating, from a copy of the new code beside the old:
 * docs/outbound-ceiling.md, "Before the update that makes these work".
 */
import path from 'node:path';

const serverDir = path.join(import.meta.dirname, '..', 'server');
process.chdir(serverDir);
const { ENV_FILE } = await import('../server/src/lib/env.js');
const { requireDatabase } = await import('./lib/require-db.mjs');
requireDatabase({ serverDir, envFile: ENV_FILE, what: 'This list' });
const { newlyRefused, sayRefused, REFUSED_ADVICE } = await import('../server/src/services/newly-refused.js');

const args = process.argv.slice(2);
const at = args.indexOf('--days');
const accounts = newlyRefused(at >= 0 ? { days: args[at + 1] } : {});
if (accounts.length) {
  console.log(`${accounts.length} account(s) have been ringing places their settings do not allow, or send callers there. Those calls are now refused:`);
  for (const line of sayRefused(accounts)) console.log(`  ${line}`);
  console.log(REFUSED_ADVICE);
} else if (!args.includes('--if-any')) {
  console.log('No account has lately rung a place its settings do not allow, or sends callers to one.');
}
