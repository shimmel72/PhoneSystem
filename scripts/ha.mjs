#!/usr/bin/env node
/**
 * Two servers, one phone system: which of them is it, and moving it.
 *
 *   node scripts/ha.mjs status            which server is active, and what this one is
 *   node scripts/ha.mjs db-path           where the portal's database is
 *
 *   sudo node scripts/ha.mjs promote      make this server the active one
 *   sudo node scripts/ha.mjs release      stop this one, so the other can take over
 *   sudo node scripts/ha.mjs pause        about to work on the active server: no failover for an hour
 *   sudo node scripts/ha.mjs resume       finished
 *   sudo node scripts/ha.mjs leave --other-server-is-off    back to a single server
 *
 * deploy/ha/install-ha.sh runs `join`; systemd runs `guard`, `may-run` and
 * `promote`; keepalived runs `vrrp`, through deploy/ha/ha-notify.sh. On a
 * single server every one of them does nothing and says so.
 *
 * How it is certain that only one server is active is in scripts/lib/ha.mjs;
 * how to set a pair up, and what to do on the day, in docs/multi-node.md.
 */
import fs from 'node:fs';
import path from 'node:path';
import { databasePath } from '../server/src/lib/db-path.js';
import { parseEnv } from './lib/load-env.mjs';
import {
  CONFIG_FILE, Guard, Stop, isPaused, join, loadSqlite, mayServe, newestChange, pause, promote, readConfig, release, resume,
  roleOf, setVrrpState, shared, systemctl, vrrpState,
} from './lib/ha.mjs';

const serverDir = path.join(import.meta.dirname, '..', 'server');
const envFile = process.env.PHONESYSTEM_ENV_FILE || path.join(serverDir, '.env');
const [verb, ...rest] = process.argv.slice(2);
const flag = (name) => rest.includes(name);
const option = (name) => {
  const i = rest.indexOf(name);
  return i < 0 ? '' : rest[i + 1] ?? '';
};

/** What the server runs with: its .env, and over it whatever is exported and not blank. */
function settings() {
  let file = {};
  try {
    file = parseEnv(fs.readFileSync(envFile, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Stop(`${envFile} cannot be read (${err.code}). Run this as root.`);
  }
  const exported = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v));
  return { ...file, ...exported };
}

const say = (line) => console.log(line);

const verbs = {
  'db-path': () => say(databasePath(settings(), serverDir)),

  /** For the installer: litestream copies the write-ahead log, so there has to be one. */
  'journal-mode': () => {
    const Database = loadSqlite(serverDir);
    const db = new Database(databasePath(settings(), serverDir), { readonly: true, fileMustExist: true });
    say(db.pragma('journal_mode', { simple: true }));
    db.close();
  },

  async status() {
    const config = readConfig();
    if (!config) return say('This is a single server. Failover is not set up, and nothing here changes that.');
    const files = shared(config);
    say(`This server:   ${config.node}, ${roleOf().split(' ')[0] || 'not started (sudo systemctl start phonesystem-ha)'}${isPaused() ? ', failover paused' : ''}`);
    say(`Shared address: ${vrrpState() || 'keepalived has not said'}`);
    const claim = await files.claim().catch((err) => {
      throw new Stop(`the shared directory cannot be read: ${err.message}`);
    });
    const gone = claim && (await files.isReleased(claim.epoch));
    say(`Active server: ${!claim ? 'none' : gone ? `none (${claim.node} stopped)` : claim.node}${claim ? `, claim ${claim.epoch} since ${claim.at}` : ''}`);
    const beat = claim && (await files.beat(claim.epoch).catch(() => null));
    if (beat) say(`Last heard:    ${beat.at}${beat.copying === false ? ' -- and it is NOT copying its database, so a failover would lose changes' : ''}`);
    return undefined;
  },

  async join() {
    const as = flag('--active') ? 'active' : flag('--standby') ? 'standby' : '';
    if (!as) throw new Stop('say which this is: --active on the server that is serving now, --standby on the other');
    await join({
      as, sharedDir: option('--shared'), node: option('--name') || undefined, notNetwork: flag('--it-is-shared'),
      dbPath: databasePath(settings(), serverDir),
    });
  },

  async leave() {
    if (!readConfig()) return say('This is a single server already.');
    // Without the claim nothing stops the other server from serving too.
    if (!flag('--other-server-is-off')) {
      throw new Stop('this takes away what keeps two servers from serving at once. If the other server is switched off for good, add --other-server-is-off');
    }
    fs.renameSync(CONFIG_FILE, `${CONFIG_FILE}.left-${Date.now()}`);
    say('This is a single server again. Remove the drop-ins the installer added, and start the portal:');
    say('  sudo rm -f /etc/systemd/system/*.service.d/phonesystem-ha*.conf');
    return say('  sudo systemctl disable --now phonesystem-ha keepalived; sudo systemctl daemon-reload; sudo systemctl enable --now phonesystem');
  },

  async guard() {
    const config = readConfig();
    if (!config) return say('This is a single server: nothing to guard.');
    const Database = loadSqlite(serverDir);
    const dbPath = databasePath(settings(), serverDir);
    const stop = new AbortController();
    for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => stop.abort());
    const guard = new Guard(config, {
      log: (line) => say(line),
      facts: async () => ({ change: newestChange(Database, dbPath), copying: (await systemctl('is-active', 'litestream.service')).out === 'active' }),
    });
    return guard.run(stop.signal);
  },

  async 'may-run'() {
    const { ok, why } = await mayServe();
    if (!ok) say(`Not started here. ${why}`);
    process.exitCode = ok ? 0 : 1;
  },

  async promote() {
    if (!readConfig()) return say('This is a single server: there is nothing to promote, and nothing was changed.');
    const env = settings();
    const { why } = await promote({
      Database: loadSqlite(serverDir), dbPath: databasePath(env, serverDir), env,
      override: flag('--other-server-is-off'), acceptOlder: flag('--accept-older-copy'),
      log: (line) => say(`  ${line}`),
    });
    return say(why);
  },

  release: async () => say((await release()).why),

  pause() {
    if (!readConfig()) return say('This is a single server: nothing fails over from it.');
    pause();
    return say('No failover for an hour, or until:  sudo node scripts/ha.mjs resume');
  },
  resume() {
    resume();
    say('Failover is on again.');
  },

  /** What keepalived said. Acting on it is a service of its own, so that keepalived is never kept waiting. */
  async vrrp() {
    if (!readConfig()) return;
    const state = String(rest[0] ?? '').toUpperCase();
    if (!['MASTER', 'BACKUP', 'FAULT', 'STOP'].includes(state)) throw new Stop(`"${rest[0] ?? ''}" is not a state keepalived has`);
    setVrrpState(state);
    if (state === 'MASTER') {
      const did = await systemctl('start', '--no-block', 'phonesystem-ha-promote.service');
      if (!did.ok) throw new Stop(`the promotion could not be started: ${did.why}`);
    }
  },
};

if (!Object.hasOwn(verbs, verb ?? '')) {
  say(fs.readFileSync(import.meta.filename, 'utf8').match(/\/\*\*\n([\s\S]*?)\*\//)[1].replace(/^ \* ?/gm, ''));
  process.exit(verb && verb !== '--help' ? 2 : 0);
}
try {
  await verbs[verb]();
} catch (err) {
  if (!(err instanceof Stop)) throw err;
  console.error(`Nothing was started: ${err.message}.`.replace(/\.\.$/, '.'));
  process.exitCode = 1;
}
