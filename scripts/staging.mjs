#!/usr/bin/env node
/**
 * Makes a restored backup into a copy for testing that cannot reach anybody,
 * and checks that it still is one.
 *
 *   sudo node scripts/staging.mjs prepare --url https://staging.example.com --this-is-a-copy
 *   sudo node scripts/staging.mjs check
 *
 * `prepare` is run after scripts/restore.mjs and BEFORE the portal is started
 * for the first time: a restored copy has the live carrier, mail and payment
 * credentials in it. It rewrites server/.env with only the settings known to
 * be harmless, takes every outside login out of the database, and has systemd
 * refuse the services any address but this machine's. It refuses to run where
 * the portal is running, or on the live server.
 *
 * `check` changes nothing, and says "safe" or what is wrong. Its exit status
 * is 1 when something is. The whole order of steps is in docs/staging.md.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { parseEnv } from './lib/load-env.mjs';
import { plainEnv, writeFileAtomic } from './lib/backup.mjs';
import { cleanDatabase, databaseProblems, envProblems, looksLive, stagingEnv } from './lib/staging.mjs';

const APP = process.env.STAGING_APP || path.join(import.meta.dirname, '..');
const UNITS = process.env.STAGING_UNITS || '/etc/systemd/system';
const ENV_FILE = path.join(APP, 'server', '.env');
const DROP_IN = path.join(import.meta.dirname, '..', 'deploy', 'systemd', 'phonesystem-staging.conf');
const SERVICES = ['phonesystem.service', 'phonesystem-sync.service', 'phonesystem-sync.timer', 'phonesystem-ha.service', 'litestream.service', 'keepalived.service', 'asterisk.service'];

const [command, ...argv] = process.argv.slice(2);
const say = (line = '') => console.log(line);
const stop = (line) => {
  console.error(`\n  ${line}\n  Nothing was changed.\n`);
  process.exit(1);
};
const systemctl = (...args) => {
  try {
    return execFileSync('systemctl', args, { encoding: 'utf8', env: plainEnv(), stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch (err) {
    return String(err.stdout ?? '').trim();
  }
};
const active = () => SERVICES.filter((u) => /^(active|activating|reloading|deactivating)$/.test(systemctl('is-active', u)));

const Database = createRequire(path.join(import.meta.dirname, '..', 'server', 'package.json'))('better-sqlite3');
const dbFile = (env) => path.resolve(APP, 'server', env.DB_PATH || './data/phonesystem.db');
const readEnv = () => {
  if (!fs.existsSync(ENV_FILE)) stop(`There is no ${ENV_FILE}. Restore the backup first, with its key bundle.`);
  return parseEnv(fs.readFileSync(ENV_FILE, 'utf8'));
};

function check() {
  const env = readEnv();
  const wrong = envProblems(env).map((p) => `server/.env: ${p}`);
  const file = dbFile(env);
  if (!fs.existsSync(file)) wrong.push(`there is no database at ${file}`);
  else {
    const db = new Database(file, { readonly: true });
    wrong.push(...databaseProblems(db).map((p) => `the database: ${p}`));
    db.close();
  }
  for (const dir of ['phonesystem.service.d', 'phonesystem-.service.d']) {
    const text = fs.existsSync(path.join(UNITS, dir, 'staging.conf')) ? fs.readFileSync(path.join(UNITS, dir, 'staging.conf'), 'utf8') : '';
    if (!/^IPAddressDeny=any$/m.test(text)) wrong.push(`${dir}/staging.conf is not in ${UNITS}, so the services can reach the internet`);
  }
  // What systemd has loaded, where it knows the unit: a file it has not read
  // yet limits nothing, and a setting on the unit wins over server/.env.
  if (/^loaded$/.test(systemctl('show', 'phonesystem.service', '-p', 'LoadState', '--value'))) {
    if (!systemctl('show', 'phonesystem.service', '-p', 'IPAddressDeny', '--value')) wrong.push('systemd has not read staging.conf yet: sudo systemctl daemon-reload');
    const set = parseEnv(systemctl('show', 'phonesystem.service', '-p', 'Environment', '--value').split(/\s+/).join('\n'));
    for (const harmless of ['NODE_ENV', 'SKIP_WEB_BUILD']) delete set[harmless];
    if (Object.keys(set).length) wrong.push(`the systemd unit sets ${Object.keys(set).join(', ')}, which wins over server/.env. Take it out of the unit`);
  }
  for (const u of ['asterisk.service', 'phonesystem-ha.service', 'litestream.service', 'keepalived.service']) {
    if (active().includes(u)) wrong.push(`${u} is running, and a copy does without it: sudo systemctl disable --now ${u}`);
  }
  return wrong;
}

function report() {
  const wrong = check();
  if (!wrong.length) {
    say('\n  Safe. Nothing on this copy can call, text, email, bill or connect to anything outside it.\n');
    return 0;
  }
  say('\n  NOT SAFE. Do not start it, or stop it now (sudo systemctl stop phonesystem):\n');
  for (const line of wrong) say(`  - ${line}`);
  say();
  return 1;
}

if (command === 'check') process.exit(report());
if (command !== 'prepare') {
  say('\n  sudo node scripts/staging.mjs prepare --url https://staging.example.com --this-is-a-copy\n  sudo node scripts/staging.mjs check\n\n  docs/staging.md has the steps before and after.\n');
  process.exit(command ? 2 : 0);
}

const url = argv[argv.indexOf('--url') + 1];
if (!argv.includes('--url') || !/^https:\/\/[^/\s]+\/?$/.test(url ?? '')) stop('Give the address the copy will have: --url https://staging.example.com');
if (!argv.includes('--this-is-a-copy')) stop('This takes every carrier, mail and payment login off this server. If this is the copy and not the live server, add --this-is-a-copy');
const env = readEnv();
const live = looksLive({ env, url, active: active() });
if (live) stop(`Not here: ${live}`);
const file = dbFile(env);
if (!fs.existsSync(file)) stop(`There is no database at ${file}. Restore the backup first.`);

// The settings first: with them alone the copy is already harmless, should
// anything after this fail.
const owner = fs.statSync(ENV_FILE);
const { text, left } = env.STAGING === 'true' && !envProblems(env).length ? { text: null, left: [] } : stagingEnv(env, url);
if (text) {
  writeFileAtomic(ENV_FILE, text, 0o600);
  fs.chownSync(ENV_FILE, owner.uid, owner.gid);
  say(`\n  server/.env: rewritten.${left.length ? ` Left out: ${left.join(', ')}` : ''}`);
}
// The restore leaves the live file beside it when it did not use it.
for (const name of fs.readdirSync(path.dirname(ENV_FILE))) {
  if (/^\.env\.(from-backup|before-restore)-/.test(name)) {
    fs.rmSync(path.join(path.dirname(ENV_FILE), name));
    say(`  server/${name}: deleted, it had live credentials in it`);
  }
}
const db = new Database(file);
const found = databaseProblems(db);
cleanDatabase(db);
db.close();
say(`  The database: ${found.length ? `taken out ${found.join('; ')}` : 'nothing to take out'}`);
for (const dir of ['phonesystem.service.d', 'phonesystem-.service.d']) {
  fs.mkdirSync(path.join(UNITS, dir), { recursive: true });
  fs.copyFileSync(DROP_IN, path.join(UNITS, dir, 'staging.conf'));
}
systemctl('daemon-reload');
say('  systemd: the services can reach this machine and nothing else');
process.exit(report());
