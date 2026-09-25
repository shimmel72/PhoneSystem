#!/usr/bin/env node
/**
 * Every time a phone has knocked on the provisioning door, and what happened.
 *
 * "Is the phone even reaching us?" is the question this whole endpoint raises
 * when a handset comes up unconfigured, and until now it was answerable only
 * by reading audit_log by hand -- past every other action on the platform,
 * against timestamps stored in UTC.
 *
 * So: one command, newest first, times in whatever zone this machine is set
 * to. A phone that is being refused shows here; a phone that has never
 * arrived shows nothing at all, and that difference is the whole diagnosis.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const here = path.dirname(fileURLToPath(import.meta.url));
// The portal's own settings first. Without them this read DB_PATH from the
// shell only, fell back to the default path on a server that keeps its
// database elsewhere, and opened an empty file there: "no such table:
// audit_log", from a log that was full of requests.
const { loadEnv } = await import('./lib/load-env.mjs');
loadEnv(path.join(here, '..', 'server', '.env'));
const dbPath = process.env.DB_PATH
  ? path.resolve(path.join(here, '..', 'server'), process.env.DB_PATH)
  : path.join(here, '..', 'server', 'data', 'phonesystem.db');

let db;
try {
  db = new Database(dbPath, { readonly: true, fileMustExist: true });
  db.prepare('SELECT 1 FROM audit_log LIMIT 1').get();
} catch (err) {
  console.error(
    `\nThe portal's database is not at ${dbPath} (${err.message}).\n` +
      'Set DB_PATH in server/.env to where it is, or pass it: DB_PATH=/path/to/phonesystem.db\n',
  );
  process.exit(1);
}
const hours = Number(process.argv[2] || 24);

const rows = db
  .prepare(
    `SELECT created_at, action, entity_id, ip, detail
       FROM audit_log
      WHERE action LIKE 'provisioning.%'
        AND created_at >= datetime('now', ?)
      ORDER BY created_at DESC
      LIMIT 200`,
  )
  .all(`-${hours} hours`);

// SQLite stores UTC without saying so; read it as UTC and print it local.
const local = (s) => new Date(`${String(s).replace(' ', 'T')}Z`).toLocaleString();

console.log(`\nProvisioning requests in the last ${hours}h  --  ${dbPath}\n`);
if (!rows.length) {
  console.log('  Nothing. No phone has asked this portal for a config file in that window.');
  console.log('  If a handset should have, it is not reaching the server at all -- check the');
  console.log('  provisioning URL on the phone, and that it resolves from the phone\'s network.\n');
} else {
  const label = {
    'provisioning.served': 'SERVED    ',
    'provisioning.window_closed': 'refused   ',
    'provisioning.refused_credentials': 'refused   ',
    'provisioning.unknown_device': 'refused   ',
    'provisioning.unknown_token': 'refused   ',
    'provisioning.no_mac': 'refused   ',
    'provisioning.not_ready': 'refused   ',
  };
  for (const r of rows) {
    let detail = {};
    try {
      detail = JSON.parse(r.detail || '{}');
    } catch {}
    const why = r.action.replace('provisioning.', '');
    console.log(
      `  ${local(r.created_at).padEnd(22)} ${label[r.action] ?? '          '} ${why.padEnd(20)} ` +
        `${(detail.file ?? '').padEnd(24)} from ${r.ip}`,
    );
    if (detail.agent) console.log(`  ${' '.repeat(22)}   ${detail.agent}`);
  }
  console.log();
}

// A database that predates these columns is a portal that has not been
// restarted since the upgrade -- which is worth saying plainly, because it is
// also the reason the screen would not be showing refusals.
const columns = new Set(db.prepare('PRAGMA table_info(devices)').all().map((c) => c.name));
if (!columns.has('refused_at')) {
  console.log('This database has not been migrated yet: the columns that record a refused');
  console.log('fetch do not exist. Restart the portal (systemctl restart phonesystem) and');
  console.log('run this again.\n');
  db.close();
  process.exit(0);
}

const devices = db
  .prepare(
    `SELECT label, mac_address, provisioned_at, provisioned_agent, refused_at, refused_reason
       FROM devices WHERE provisioned_at IS NOT NULL OR refused_at IS NOT NULL
      ORDER BY coalesce(refused_at, provisioned_at) DESC LIMIT 20`,
  )
  .all();
if (devices.length) {
  console.log('Per phone:\n');
  for (const d of devices) {
    console.log(`  ${d.label} (${d.mac_address || 'no MAC'})`);
    if (d.provisioned_at) console.log(`      last served : ${local(d.provisioned_at)}  ${d.provisioned_agent || ''}`);
    if (d.refused_at) console.log(`      last refused: ${local(d.refused_at)}  -- ${d.refused_reason}`);
  }
  console.log();
}
db.close();
