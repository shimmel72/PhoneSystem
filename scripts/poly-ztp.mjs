#!/usr/bin/env node
/**
 * Talks to Poly's Zero Touch Provisioning (ZTP) with the credentials this
 * portal has stored, and prints what came back.
 *
 *   sudo node scripts/poly-ztp.mjs                     is the API login accepted
 *   sudo node scripts/poly-ztp.mjs --mac 0004f2112233  does Poly hold it, and under what
 *   sudo node scripts/poly-ztp.mjs --profiles          what each customer's profile has to hold
 *   sudo node scripts/poly-ztp.mjs --profiles --tenant acme    just that customer
 *
 * `npm run poly-ztp` is the same on a checkout you own, and cannot work on a
 * deployment: npm runs it as you, and server/.env is not readable by you
 * because it holds credentials.
 *
 * Read-only. Registering a phone is a button in the portal, because that
 * writes to somebody's device and belongs in the audit trail. Two things it
 * cannot do are Poly's: its API has no list of phones, and no way to make or
 * read a profile, so neither can be checked from here.
 *
 * No password is printed. The one a profile needs is on the page, under Phone
 * provisioning, which writes down who read it.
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
requireDatabase({ serverDir, envFile, what: 'The Poly ZTP check' });

process.chdir(serverDir);
const { db } = await import(path.join(serverDir, 'src/db/index.js'));
const { driverForAccount, polyProfileReady } = await import(path.join(serverDir, 'src/services/device-redirect.js'));
const { makerReference } = await import(path.join(serverDir, 'src/services/redirect-provider.js'));

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? (args[i + 1] ?? true) : null;
};
const say = (line = '') => console.log(line ? `  ${line}` : '');

const account = db.prepare(`SELECT * FROM redirect_accounts WHERE vendor = 'polycom' AND reseller_id IS NULL`).get();
say();
if (!account?.access_key_id || !account.access_key) {
  say('No Poly account is stored in this portal. A full administrator adds it under');
  say('Phone provisioning → Poly zero-touch (ZTP). Until then no Poly phone is registered');
  say('with Poly, and the ones here go on working as they do.');
  say();
  process.exit(1);
}
const driver = driverForAccount(account);
say(`Poly ZTP, API user ${String(account.access_key_id).slice(0, 6)}…, company ID ${account.login_name || '(none)'}`);
say(`Address ${driver.baseUrl ?? account.base_url}`);
say();

const mac = flag('mac');
if (mac) {
  const bare = String(mac).replace(/[^0-9a-f]/gi, '').toLowerCase();
  if (bare.length !== 12) {
    say(`"${mac}" is not a MAC address: it has twelve digits, 0-9 and a-f.`);
    process.exit(1);
  }
  const rows = db
    .prepare(
      `SELECT d.label, d.redirect_status, d.redirect_error, d.provisioned_at, t.name, t.slug, t.provisioning_token
         FROM devices d JOIN tenants t ON t.id = d.tenant_id WHERE d.mac_address = ?`,
    )
    .all(bare);
  for (const row of rows) {
    say(`Here:     ${row.label}, ${row.name}. Zero-touch: ${row.redirect_status || 'never registered'}`);
    if (row.redirect_error) say(`          ${row.redirect_error}`);
    say(`          its reference at Poly would be ${makerReference(row) || '(none: the provisioning URL is off)'}`);
    say(`          last fetched its settings: ${row.provisioned_at ?? 'never'}`);
  }
  if (!rows.length) say('Here:     no phone has that MAC.');
  try {
    const held = await driver.checkMac(bare);
    say(`At Poly:  ${held.known ? `held, under the reference ${held.detail.groupName}` : held.absent ? 'not held' : `not clear: ${held.detail}`}`);
  } catch (err) {
    say(`At Poly:  could not be asked: ${err.message}`);
    process.exitCode = 1;
  }
  say();
} else if (flag('profiles')) {
  const wanted = flag('tenant');
  const base = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
  if (!base) say('PUBLIC_BASE_URL is not set in server/.env, so there is no address to put in a profile.');
  const tenants = db
    .prepare(`SELECT * FROM tenants WHERE status = 'active' AND provisioning_token != '' ORDER BY id`)
    .all()
    .filter((t) => !wanted || String(t.id) === String(wanted) || t.slug === wanted);
  if (!tenants.length) say(wanted ? `No active account with a provisioning URL matches "${wanted}".` : 'No account has a provisioning URL yet.');
  for (const t of tenants) {
    const at = base ? new URL(`${base}/prov/${t.provisioning_token}/`) : null;
    say(t.name);
    say(`  profile        ${t.poly_profile || '(nobody has said one is made)'}${t.poly_profile && !polyProfileReady(t) ? '  HAS THE OLD LOGIN' : ''}`);
    say(`  server         ${at ? `${at.protocol.replace(':', '').toUpperCase()}  ${at.host}${at.pathname}` : '(no address)'}`);
    say(`  user           ${t.provisioning_user || '(no login made yet)'}`);
  }
  say();
} else {
  try {
    say(`ok    ${(await driver.test()).detail}`);
  } catch (err) {
    say(`FAIL  ${err.message}`);
    process.exitCode = 1;
  }
  say();
}
db.close();
