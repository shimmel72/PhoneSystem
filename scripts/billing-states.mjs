#!/usr/bin/env node
/**
 * Sets the billing state on every account, and resolves the tax that follows.
 *
 * New accounts get this when their trunk is created. Every account that
 * existed before that has none -- and an account with no billing state is
 * costed at bare wholesale with 0% tax on it, which is understated by whatever
 * its state charges and looks exactly like a correct number everywhere in the
 * portal. Doing it one account at a time through the UI is the sort of task
 * somebody abandons half way through, which is worse than not starting: half
 * the platform costed one way and half the other, with nothing saying which
 * accounts are which.
 *
 *   sudo node scripts/billing-states.mjs              set every account it can
 *   sudo node scripts/billing-states.mjs --dry-run    ...show what it would do
 *   sudo node scripts/billing-states.mjs --state OH   ...and put the rest in Ohio
 *   sudo node scripts/billing-states.mjs --set acme=TX --set globex=MA
 *   sudo node scripts/billing-states.mjs --rerate     ...and recost calls made
 *
 * `npm run billing-states` is the same thing on a checkout you own, and cannot
 * work on a deployment: npm runs it as you, and server/.env is not readable by
 * you because it holds credentials. sudo is not decoration here -- it is how
 * the script gets to find out where the database is. Called by path rather
 * than through npm because sudo replaces PATH, and `npm run x -- --flag` does
 * not carry the flag through it.
 *
 * The state is worked out the same way account creation works it out, so this
 * cannot disagree with what a new account gets: the billing state if one is
 * already set, else a verified E911 location, else the end of the account's
 * address when it is in the shape a US address ends in. Anything vaguer
 * resolves to nothing and is listed rather than guessed at -- guessing is how
 * an account in Ontario ends up billed Ohio's communications tax.
 *
 * --state is the answer for a platform that sells into one state: it fills in
 * everything that did not resolve on its own, and says which accounts it
 * applied to rather than doing it silently.
 *
 * Calls already costed keep the price they were costed at. --rerate is the
 * separate decision to recost them, and it is a separate flag for that reason.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { requireDatabase, requireMigrated } from './lib/require-db.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.join(here, '..', 'server');

/**
 * This script, spelled the way the reader just spelled it.
 *
 * Suggesting `npm run billing-states -- --state OH` to somebody who got here
 * as `sudo node /opt/.../billing-states.mjs` is suggesting a command that will
 * fail for them, for the permissions reason they already worked around once.
 */
const asInvoked = (...flags) =>
  [process.getuid?.() === 0 ? 'sudo node' : 'node', process.argv[1], ...flags].join(' ');

// The same .env the server reads, so this cannot point at a different database
// than the one actually serving the portal.
const envFile = path.join(serverDir, '.env');
if (fs.existsSync(envFile)) {
  const dotenv = await import('dotenv');
  dotenv.config({ path: envFile });
}
requireDatabase({ serverDir, envFile, what: 'Setting billing states' });

const { db } = await import(path.join(serverDir, 'src', 'db', 'index.js'));

// The tax columns arrive with the portal that writes them, not with this file.
requireMigrated({
  db,
  needs: [
    ['tenants', 'tax_state'],
    ['tenants', 'tax_pct'],
    ['tenants', 'tax_set_at'],
  ],
  what: 'Setting billing states',
});
const { applyTenantTax, resolveBillingState } = await import(
  path.join(serverDir, 'src', 'services', 'tenant-tax.js')
);
const { rateFor, listRates } = await import(path.join(serverDir, 'src', 'services', 'tax.js'));
const { rerateTenant } = await import(path.join(serverDir, 'src', 'services', 'rating.js'));

// ---- arguments -----------------------------------------------------------

const argv = process.argv.slice(2);
const dryRun = argv.includes('--dry-run');
const rerate = argv.includes('--rerate');

/** A two-letter code, or null. Anything else is a mistake worth stopping on. */
function asState(value, what) {
  const code = String(value ?? '').trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(code)) return code;
  console.error(`\n  ${what} must be a two-letter state code, not "${value}".\n`);
  process.exit(1);
}

let fallback = null;
const overrides = new Map();
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--state') fallback = asState(argv[++i], '--state');
  else if (argv[i] === '--set') {
    const [who, state] = String(argv[++i] ?? '').split('=');
    if (!who || !state) {
      console.error('\n  --set takes account=STATE, e.g. --set acme=TX\n');
      process.exit(1);
    }
    overrides.set(who.trim().toLowerCase(), asState(state, `--set ${who}`));
  }
}

// ---- the accounts --------------------------------------------------------

const tenants = db
  .prepare(
    `SELECT id, name, slug, address, billing_state, tax_state, tax_pct, tax_set_at
       FROM tenants WHERE status != 'cancelled' ORDER BY name`,
  )
  .all();

if (!tenants.length) {
  console.log('\n  There are no accounts on this platform yet.\n');
  process.exit(0);
}

if (!listRates().length) {
  // Without the table every state resolves to 0%, which is the outcome this
  // script exists to prevent -- and it would look like it had worked.
  console.error('\n  The tax table is empty, so every account would resolve to 0%. Start the');
  console.error('  server once to seed it, then re-run this.\n');
  process.exit(1);
}

console.log(`\n${dryRun ? 'Would set' : 'Setting'} the billing state on ${tenants.length} account(s)\n`);

/** An override for this account, by slug or by name. */
const overrideFor = (t) =>
  overrides.get(t.slug.toLowerCase()) ?? overrides.get(t.name.toLowerCase()) ?? null;

const done = [];
const unresolved = [];

for (const t of tenants) {
  const forced = overrideFor(t);
  const found = forced ? { state: forced, source: '--set' } : resolveBillingState(db, t);
  const state = found.state || fallback || '';
  const source = found.state ? found.source : fallback ? '--state' : 'none';

  if (!state) {
    unresolved.push(t);
    console.log(`  ${t.name.padEnd(28)} --   no state could be worked out`);
    continue;
  }

  const rate = rateFor(state);
  const pct = rate ? Number(rate.tax_pct || 0) : 0;
  const note = rate ? `${pct}%` : `${state} is not in the tax table, so 0%`;
  console.log(`  ${t.name.padEnd(28)} ${state}   ${note.padEnd(34)} (${source})`);

  if (dryRun) continue;

  // Written through applyTenantTax rather than by hand, so a backfill and a
  // freshly provisioned account cannot end up costed differently. `force`
  // because these accounts already carry a snapshot -- an empty one -- and
  // re-resolving them is the whole point of running this.
  db.prepare('UPDATE tenants SET billing_state = ? WHERE id = ?').run(state, t.id);
  const applied = applyTenantTax({
    db,
    tenant: db.prepare('SELECT * FROM tenants WHERE id = ?').get(t.id),
    force: true,
  });
  done.push({ ...t, state, tax_pct: applied.tax_pct });
}

console.log();

if (dryRun) {
  console.log('  Nothing was changed. Re-run without --dry-run to apply.\n');
  process.exit(0);
}

console.log(`  ${done.length} account(s) set.`);

if (unresolved.length) {
  console.log(`\n  ${unresolved.length} could not be resolved and are still costed at bare wholesale`);
  console.log('  with no state tax on them:\n');
  for (const t of unresolved) {
    console.log(`    ${t.slug.padEnd(20)} ${t.name}${t.address ? `  --  ${t.address}` : '  --  no address on file'}`);
  }
  console.log('\n  Name them, or put them all in one state:\n');
  console.log(`    ${asInvoked(`--set ${unresolved[0].slug}=OH`)}`);
  console.log(`    ${asInvoked('--state OH')}\n`);
}

if (rerate) {
  // Recosting history is a separate decision from deciding what tomorrow
  // costs, which is why it is a flag and not the default.
  let calls = 0;
  for (const t of done) calls += rerateTenant(t.id);
  console.log(`\n  Recosted ${calls} call(s) at the rates now on the accounts.\n`);
} else if (done.length) {
  console.log('\n  Calls already costed keep the price they were costed at. To recost them:\n');
  console.log(`    ${asInvoked('--rerate')}\n`);
}
