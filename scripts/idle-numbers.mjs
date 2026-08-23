#!/usr/bin/env node
/**
 * Lists the phone numbers being paid for that carry nothing.
 *
 * Every number in inventory is rented from the carrier monthly, whether or not
 * a call has ever arrived on it. The ways one goes quiet are all silent:
 *
 *   - closing an account leaves behind whatever the carrier refused to
 *     release. The account vanishes from every screen; the number does not.
 *   - a number is bought for a customer who then does not sign.
 *   - an extension, menu or mailbox is deleted and the number pointing at it
 *     keeps pointing at an id that is no longer there.
 *   - a line's holder is switched off, so callers reach a recording.
 *   - an account is cancelled and keeps its numbers.
 *
 * None of those produce an error anywhere. Each produces an invoice.
 *
 *   sudo node scripts/idle-numbers.mjs                every idle number
 *   sudo node scripts/idle-numbers.mjs --reason stock ...one category
 *   sudo node scripts/idle-numbers.mjs --csv          ...as a spreadsheet
 *
 * `npm run idle-numbers` is the same thing on a checkout you own, and cannot
 * work on a deployment: npm runs it as you, and server/.env is not readable by
 * you because it holds credentials.
 *
 * Reads only. Nothing here releases a number or changes a route -- every one
 * of these categories has a legitimate version, stock held for next month's
 * customer or a number parked during a migration, and telling those apart is
 * not something a script can do.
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
requireDatabase({ serverDir, envFile, what: 'The idle-number report' });

const { idleNumbers } = await import(path.join(serverDir, 'src', 'services', 'idle-numbers.js'));

const argv = process.argv.slice(2);
const csv = argv.includes('--csv');
const only = argv.includes('--reason') ? String(argv[argv.indexOf('--reason') + 1] ?? '').trim() : '';

// No reseller filter: run from a shell on the server, this is the platform
// operator's view by definition, and scoping it to nobody in particular would
// hide exactly the numbers nobody is looking at.
const report = idleNumbers();

const money = (cents) => `$${(cents / 100).toFixed(2)}`;

if (csv) {
  console.log('number,reason,account,monthly,destination,detail');
  for (const n of report.numbers) {
    if (only && n.reason !== only) continue;
    const cell = (v) => `"${String(v ?? '').replaceAll('"', '""')}"`;
    console.log(
      [n.e164, n.reason, n.tenant_name ?? '', (n.monthly_price_cents / 100).toFixed(2), n.destination ?? '', n.detail]
        .map(cell)
        .join(','),
    );
  }
  process.exit(0);
}

if (!report.count) {
  console.log(
    `\n  Nothing idle. All ${report.total_numbers} number(s) are routed at something that answers.\n`,
  );
  process.exit(0);
}

console.log(
  `\n  ${report.count} of ${report.total_numbers} number(s) carry nothing, ` +
    `costing ${money(report.monthly_cents)} a month ` +
    `of ${money(report.total_monthly_cents)}.\n`,
);

for (const g of report.groups) {
  if (only && g.reason !== only) continue;
  console.log(`  ${g.label} -- ${g.count}, ${money(g.monthly_cents)}/mo  [${g.reason}]`);

  // "In stock" says the same sentence about every number in it; a dead end
  // says something different about each. So the reason goes under the heading
  // when the whole group shares one, and under the number when it does not --
  // twelve copies of one line is how a report teaches people to skim past the
  // part that matters.
  const shared = g.numbers.every((n) => n.detail === g.numbers[0].detail);
  if (shared) console.log(`    ${g.numbers[0].detail}`);

  for (const n of g.numbers) {
    const who = n.tenant_name ? `  ${n.tenant_name}` : '';
    console.log(`    ${n.e164.padEnd(16)}${money(n.monthly_price_cents).padStart(8)}${who}`);
    if (!shared) console.log(`      ${n.detail}`);
  }
  console.log();
}

if (only && !report.groups.some((g) => g.reason === only)) {
  console.log(`  Nothing in "${only}". Categories present: ${report.groups.map((g) => g.reason).join(', ')}\n`);
}

console.log('  Nothing was changed. Releasing a number is irreversible and stays a decision');
console.log('  somebody makes on the Phone numbers page, one at a time.\n');
