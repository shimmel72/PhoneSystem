#!/usr/bin/env node
/**
 * Talks to Grandstream's Device Management System (GDMS) with the credentials
 * this portal has stored, and prints what came back.
 *
 *   sudo node scripts/grandstream-gdms.mjs                     is the sign-in accepted
 *   sudo node scripts/grandstream-gdms.mjs --probe             which cloud the account is on
 *   sudo node scripts/grandstream-gdms.mjs --mac 000b82112233  does GDMS hold it
 *   sudo node scripts/grandstream-gdms.mjs --list              the phones this portal put there
 *
 * `npm run grandstream-gdms` is the same on a checkout you own, and cannot work
 * on a deployment: npm runs it as you, and server/.env is not readable by you
 * because it holds credentials.
 *
 * Read-only. Registering a phone is a button in the portal, because that writes
 * to somebody's device and belongs in the audit trail.
 *
 * --probe exists because GDMS runs a cloud in the US and one in Europe and an
 * account lives on one of them. The other refuses it exactly as though the
 * password were wrong, so both are asked.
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
requireDatabase({ serverDir, envFile, what: 'The Grandstream GDMS check' });

process.chdir(serverDir);
const { db } = await import(path.join(serverDir, 'src/db/index.js'));
const { driverForAccount } = await import(path.join(serverDir, 'src/services/device-redirect.js'));

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? (args[i + 1] ?? true) : null;
};
const say = (line = '') => console.log(line ? `  ${line}` : '');

/** The two Grandstream documents. An account is on one of them. */
const CLOUDS = ['https://www.gdms.cloud', 'https://eu.gdms.cloud'];

const account = db.prepare(`SELECT * FROM redirect_accounts WHERE vendor = 'grandstream' AND reseller_id IS NULL`).get();
say();
if (!account?.access_key_id || !account.access_key || !account.login_secret) {
  say('No GDMS account is stored in this portal. A full administrator adds it under');
  say('Phone provisioning → Grandstream zero-touch (GDMS). Until then no Grandstream phone');
  say('is registered with Grandstream, and the ones here go on working as they do.');
  say();
  process.exit(1);
}

const driver = driverForAccount(account);
say(`Grandstream GDMS, client ID ${String(account.access_key_id).slice(0, 6)}…, user ${account.login_name}`);
say(`Address ${driver.baseUrl ?? account.base_url}`);
say();

const mac = flag('mac');
try {
  if (flag('probe')) {
    for (const base_url of CLOUDS) {
      const asked = driverForAccount({ ...account, base_url });
      const answer = await asked.test().then((r) => `ok    ${r.detail}`, (err) => `FAIL  ${err.message}`);
      say(`${base_url.padEnd(24)} ${answer}`);
    }
    say();
    say('Put whichever answered into the API base URL field under Phone provisioning.');
  } else if (mac) {
    const bare = String(mac).replace(/[^0-9a-f]/gi, '').toLowerCase();
    const rows = db
      .prepare(
        `SELECT d.label, d.serial_number, d.redirect_status, d.redirect_error, d.provisioned_at, t.name
           FROM devices d JOIN tenants t ON t.id = d.tenant_id WHERE d.mac_address = ?`,
      )
      .all(bare);
    for (const row of rows) {
      say(`Here:     ${row.label}, ${row.name}. Zero-touch: ${row.redirect_status || 'never registered'}`);
      if (row.redirect_error) say(`          ${row.redirect_error}`);
      say(`          serial ${row.serial_number || '(none recorded, and GDMS will not take a phone without it)'}`);
      say(`          last fetched its settings: ${row.provisioned_at ?? 'never'}`);
    }
    if (!rows.length) say('Here:     no phone has that MAC.');
    const held = await driver.checkMac(bare);
    say(
      held.known
        ? `At GDMS:  held as "${held.detail.groupName ?? ''}"${held.detail.ours ? '' : ', which this portal did not write'}, `
          + `model ${held.detail.model ?? '?'}, serial ${held.detail.sn ?? '?'}`
        : 'At GDMS:  not held in this account',
    );
  } else if (flag('list')) {
    const rows = await driver.listDevices();
    for (const row of rows) {
      const here = db
        .prepare('SELECT d.label, t.name FROM devices d JOIN tenants t ON t.id = d.tenant_id WHERE d.mac_address = ?')
        .get(String(row.mac).replace(/[^0-9a-f]/gi, '').toLowerCase());
      say(`${String(row.mac).padEnd(19)} ${String(row.model ?? '').padEnd(12)} ${here ? `${here.label}, ${here.name}` : 'NO PHONE HERE HAS IT'}`);
    }
    say();
    say(`${rows.length} phone(s) put there by this portal. Others in the account are not listed.`);
  } else {
    say(`ok    ${(await driver.test()).detail}`);
  }
} catch (err) {
  say(`FAIL  ${err.message}`);
  process.exitCode = 1;
}
say();
db.close();
