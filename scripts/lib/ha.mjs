import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { findKey, integrity, plainEnv, proveKey, stampOf } from './backup.mjs';

/**
 * Which of two servers is the phone system.
 *
 * ---------------------------------------------------------------------------
 * The danger this exists for
 * ---------------------------------------------------------------------------
 *
 * The standby's database is a copy, restored when it takes over. If both
 * servers serve at once there are two databases, each taking changes the
 * other never sees, and no way to put them back together. That is worse than
 * the portal being down. So every rule here errs the same way: when it is
 * not certain the other server has stopped, nothing starts.
 *
 * ---------------------------------------------------------------------------
 * How it is certain
 * ---------------------------------------------------------------------------
 *
 * Both servers mount one shared directory (the recordings already have to be
 * on one). In it:
 *
 *   claim.json          who the phone system is, and the number of the claim
 *   beat-<n>.json       rewritten every few seconds by the claim's holder
 *   ready-<n>           the holder has the database and may serve
 *   released-<n>        the holder has stopped, and says so -- or a promotion
 *                       failed, which says nothing of the server before it
 *   takeover-<n>        made with "only if it does not exist", so of two
 *                       servers reaching for claim n, one gets it
 *   wanted.json         the standby is asking to take over
 *
 * The holder stops its own portal if it finds the claim is another's, or if
 * it has been unable to renew it for less time than the other side waits
 * before it calls it dead. The other side waits, then waits again after
 * taking the claim, for a holder that was only slow to see that and stop. No
 * two clocks are ever compared: each side times only what it sees change.
 *
 * A holder that is alive and has not managed to stop goes on renewing its
 * beat, whoever has the claim by then, and nobody takes over from a beat that
 * moves. Silence means only that nobody is there to ask.
 *
 * On a server with no configuration file -- every single server -- all of
 * it does nothing.
 */

export const CONFIG_FILE = process.env.PHONESYSTEM_HA_CONFIG || '/etc/phonesystem/ha.json';
const RUN_DIR = process.env.PHONESYSTEM_HA_RUN_DIR || '/run/phonesystem-ha';
export const LITESTREAM_CONFIG = process.env.LITESTREAM_CONFIG || '/etc/litestream.yml';
const OP_TIMEOUT_MS = 8_000;

/** Something to tell the operator and stop on, as opposed to a bug. */
export class Stop extends Error {}

// ------------------------------------------------------------ configuration ---

/** This server's half of a pair, or null on a single server. A file that is there and cannot be read is an error, never "single". */
export function readConfig(file = CONFIG_FILE) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Stop(`${file} is there and cannot be read (${err.code || err.message}). Run this as root.`);
  }
  let c;
  try {
    c = JSON.parse(text);
  } catch {
    throw new Stop(`${file} is damaged. This server is one of a pair, so nothing is started until it is put right.`);
  }
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(c.node ?? '') || !path.isAbsolute(String(c.shared ?? ''))) {
    throw new Stop(`${file} does not name this server and the shared directory. Nothing is started until it is put right.`);
  }
  const beatMs = Math.max(20, Number(c.beatMs) || 5_000);
  // Long enough to miss several beats; and the second wait long enough for
  // the slowest holder to notice (one beat) and stop (systemd allows the
  // portal 20 seconds, and the copier has to send its last changes).
  const staleMs = Math.max(4 * beatMs, Number(c.staleMs) || 30_000);
  const settleMs = Math.max(4 * beatMs, Number(c.settleMs) || 45_000);
  return { node: c.node, shared: c.shared, dir: path.join(c.shared, 'phonesystem-ha'), beatMs, staleMs, settleMs, fenceMs: staleMs - 2 * beatMs };
}

// ------------------------------------------------------------- shared files ---

/**
 * One file operation, or an error after a few seconds. A network mount whose
 * server has gone does not fail, it hangs -- and a holder that hangs never
 * gets to the part where it stops itself.
 */
function bounded(promise, what) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not answer`)), OP_TIMEOUT_MS);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

const missing = (err) => err.code === 'ENOENT';

export function shared(config) {
  const at = (name) => path.join(config.dir, name);
  const json = async (name) => {
    let text;
    try {
      text = await bounded(fsp.readFile(at(name), 'utf8'), at(name));
    } catch (err) {
      if (missing(err)) return null;
      throw err;
    }
    // Caught half-written: the same as not having been able to read it.
    return JSON.parse(text);
  };
  // Written in place, not renamed over: a network filesystem rechecks a file
  // when it is opened, and may go on for a minute believing an old name.
  const write = (name, value) => bounded(
    (async () => {
      const f = await fsp.open(at(name), 'w', 0o600);
      try {
        await f.writeFile(`${JSON.stringify(value)}\n`);
        await f.sync();
      } finally {
        await f.close();
      }
    })(), at(name));
  const has = async (name) => (await json(name)) !== null;
  return {
    claim: () => json('claim.json'),
    beat: (n) => json(`beat-${n}.json`),
    writeBeat: (n, value) => write(`beat-${n}.json`, value),
    isReady: (n) => has(`ready-${n}`),
    markReady: (n) => write(`ready-${n}`, { by: config.node }),
    released: (n) => json(`released-${n}`),
    isReleased: (n) => has(`released-${n}`),
    release: (n, { stopped }) => write(`released-${n}`, { by: config.node, stopped, at: new Date().toISOString() }),
    wanted: () => json('wanted.json'),
    ask: (value) => write('wanted.json', value),
    stopAsking: () => bounded(fsp.rm(at('wanted.json'), { force: true }), at('wanted.json')),
    prepare: () => bounded(fsp.mkdir(config.dir, { recursive: true, mode: 0o700 }), config.dir),
    /** Claim `n` for this server. False if the other server got there first. */
    async take(n) {
      try {
        const f = await bounded(fsp.open(at(`takeover-${n}`), 'wx', 0o600), at(`takeover-${n}`));
        await f.writeFile(`${JSON.stringify({ by: config.node })}\n`);
        await f.close();
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        // Ours, from a try that was cut short, or theirs.
        if ((await json(`takeover-${n}`).catch(() => null))?.by !== config.node) return false;
      }
      await write('claim.json', { epoch: n, node: config.node, at: new Date().toISOString() });
      return true;
    },
    /** The highest claim anybody has reached for, for an override that has to get past a try that died half-way. */
    highest: async () => Math.max(0, ...(await numbered(config.dir, 'takeover'))),
    /** Who last had the database and served it, and under which claim. Nobody has changed it since. */
    async lastServed() {
      const epoch = Math.max(0, ...(await numbered(config.dir, 'ready')));
      return epoch ? { epoch, node: (await json(`ready-${epoch}`))?.by } : null;
    },
    /** Every beat there is, to compare with the same a little later. */
    async beats() {
      const out = {};
      for (const n of await numbered(config.dir, 'beat')) out[n] = (await json(`beat-${n}.json`).catch(() => null))?.n ?? null;
      return out;
    },
  };
}

const numbered = async (dir, name) =>
  (await bounded(fsp.readdir(dir), dir)).map((n) => Number(new RegExp(`^${name}-(\\d+)(\\.json)?$`).exec(n)?.[1] ?? 0)).filter(Boolean);

// --------------------------------------------------------- this server's own ---

const run = (name) => path.join(RUN_DIR, name);
const readRun = (name) => {
  try {
    return fs.readFileSync(run(name), 'utf8').trim();
  } catch {
    return '';
  }
};
const writeRun = (name, value) => {
  fs.mkdirSync(RUN_DIR, { recursive: true, mode: 0o755 });
  fs.writeFileSync(run(name), `${value}\n`, { mode: 0o644 });
};
const clearRun = (name) => fs.rmSync(run(name), { force: true });

export const vrrpState = () => readRun('vrrp');
export const setVrrpState = (state) => writeRun('vrrp', state);
export const roleOf = () => readRun('role');

/**
 * Work on the active server that stops the portal for a while, an update
 * above all, is not a failure. Paused, the address stays put and nothing is
 * handed over; and it ends by itself, so that nobody is left without a
 * standby by having forgotten.
 */
export const PAUSE_MS = 60 * 60_000;
export const isPaused = () => Number(readRun('paused')) * 1000 > Date.now();
export const pause = () => writeRun('paused', Math.floor((Date.now() + PAUSE_MS) / 1000));
export const resume = () => clearRun('paused');
const setRole = (role) => { if (roleOf() !== role) writeRun('role', role); };

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};
const promoting = () => {
  const pid = Number(readRun('promoting'));
  return Boolean(pid) && pidAlive(pid);
};

function command(cmd, args, timeout = 60_000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'utf8', env: plainEnv(), timeout }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: String(stdout).trim(), why: err ? String(stderr).trim().split('\n').pop() || err.message : '' }));
  });
}
export const systemctl = (...args) => command('systemctl', args);

// In this order: the copier is stopped last, so that it sends what the
// portal wrote last; and started first, so that nothing is written uncopied.
const PORTAL = 'phonesystem.service';
const COPIER = 'litestream.service';

/** Stops this server serving. Says whether it really has. */
async function stopServing(log) {
  clearRun('active');
  await systemctl('stop', PORTAL);
  await systemctl('stop', COPIER);
  const still = [];
  for (const unit of [PORTAL, COPIER]) {
    const { out } = await systemctl('is-active', unit);
    if (['active', 'reloading', 'deactivating'].includes(out)) still.push(unit);
  }
  if (still.length) log(`${still.join(' and ')} did not stop. Trying again.`);
  return !still.length;
}

async function startServing(log) {
  for (const unit of [COPIER, PORTAL]) {
    const did = await systemctl('start', unit);
    if (!did.ok) log(`${unit} did not start: ${did.why}`);
  }
  // Push the restored database's configuration to this server's Asterisk.
  const sync = await systemctl('start', '--no-block', 'phonesystem-sync.service');
  if (!sync.ok) log(`phonesystem-sync did not start: ${sync.why}`);
}

/**
 * Whether the portal, the copier and the sync may run on this server.
 *
 * systemd asks before it starts any of them (ExecCondition in the drop-in
 * the installer adds), which is what keeps a repaired server that boots with
 * its old database from serving it.
 */
export async function mayServe(config = readConfig()) {
  if (!config) return { ok: true, why: 'This is a single server.' };
  const active = Number(readRun('active'));
  if (!active) return { ok: false, why: 'This server is not the active one of the pair, or has not confirmed yet that it is.' };
  const claim = await shared(config).claim();
  if (claim?.node !== config.node || claim.epoch !== active) {
    return { ok: false, why: `The active server is ${claim?.node ?? 'not known'}.` };
  }
  return { ok: true, why: `This server (${config.node}) is the active one.` };
}

// -------------------------------------------------------------------- guard ---

/**
 * Runs on both servers for as long as they are a pair. It renews the claim
 * and starts the portal on the one that holds it, and stops the portal on
 * one that has lost it.
 */
export class Guard {
  constructor(config, { log = () => {}, facts = async () => ({}), now = () => performance.now() } = {}) {
    Object.assign(this, { config, log, facts, now });
    this.files = shared(config);
    this.n = 0;
    this.epoch = 0; // the claim it is counting ticks for
    this.seen = 0;
    this.serving = false; // whether it has confirmed, and started, this claim
    this.stopped = false; // whether it has made sure nothing here serves
    // The claim the portal here was last started under. What a guard before
    // this one was serving is in /run, which a restart of the server empties.
    this.held = Number(readRun('active')) || 0;
    this.lastOk = this.now();
    this.asked = null;
    this.last = {};
  }

  /** Says that this server is there, under a claim it has or had. */
  #beat(epoch) {
    return this.files.writeBeat(epoch, { n: ++this.n, pid: process.pid, at: new Date().toISOString(), ...this.last });
  }

  /**
   * Waits for something that may take longer than the other server waits
   * before it calls this one dead -- systemd gives the portal and the copier
   * half a minute to stop -- and goes on saying that this one is there. The
   * work is never kept waiting for that: shared storage that is gone is one
   * of the reasons to stop.
   */
  async #meanwhile(epoch, work, { atOnce = false } = {}) {
    let saying = null;
    const say = () => { saying ??= this.#beat(epoch).catch(() => {}).finally(() => { saying = null; }); };
    if (atOnce) say();
    const timer = setInterval(say, this.config.beatMs);
    try {
      return await work;
    } finally {
      clearInterval(timer);
      await saying;
    }
  }

  /** Stops this server serving. Until it really has, its beat goes on, and that is what keeps the other from starting. */
  async #stop() {
    if (!this.held) {
      this.stopped = await stopServing(this.log);
      return;
    }
    this.stopped = await this.#meanwhile(this.held, stopServing(this.log), { atOnce: true });
    if (this.stopped) this.held = 0;
  }

  async tick() {
    try {
      await this.#tick();
      this.lastOk = this.now();
    } catch (err) {
      const for_ = Math.round((this.now() - this.lastOk) / 1000);
      this.log(`the shared directory cannot be used (${err.message}), for ${for_}s now`);
      if (this.now() - this.lastOk >= this.config.fenceMs && !(this.stopped && roleOf() === 'storage')) {
        // Another server may be about to decide this one is dead. It is
        // right to if it cannot be told otherwise, so be dead first.
        this.log('stopping the portal here, because the other server may take over at any moment');
        this.serving = false;
        this.seen = 0;
        await this.#stop();
        setRole('storage');
      }
    }
  }

  async #tick() {
    const { files, config } = this;
    const claim = await files.claim();
    const mine = claim?.node === config.node && !(await files.isReleased(claim.epoch));
    if (!mine) {
      this.epoch = 0;
      if (this.serving) this.log(`${claim?.node ?? 'nobody'} holds the claim now: stopping the portal here`);
      this.serving = false;
      if (!this.stopped) await this.#stop();
      if (!promoting() && !roleOf().startsWith('refused')) setRole('standby');
      return;
    }

    if (this.epoch !== claim.epoch) {
      this.epoch = claim.epoch;
      this.seen = 0;
      this.serving = false;
    }
    // What the standby compares a restored copy with. One beat old, so that
    // the copier has had time to send it.
    const facts = await this.#meanwhile(claim.epoch, this.facts());
    await this.#beat(claim.epoch);
    this.last = facts;
    this.seen += 1;

    if (!(await files.isReady(claim.epoch))) {
      if (promoting()) return setRole('promoting');
      // The promotion died part of the way. What is on disk may be this
      // server's old database, so it is not served; let the claim go.
      this.log('a promotion here was cut short: giving the claim up');
      await this.#stop();
      await files.release(claim.epoch, { stopped: false });
      return setRole(`refused ${Date.now()}`);
    }

    if (!this.serving) {
      // Three looks before starting. A server that has just booted may hold a
      // claim the other is taking at this moment.
      if (this.seen < 3) return undefined;
      writeRun('active', claim.epoch);
      this.serving = true;
      this.stopped = false;
      this.held = claim.epoch;
      setRole('active');
      this.log(`this server (${config.node}) is the active one`);
      await this.#meanwhile(claim.epoch, startServing(this.log));
      return undefined;
    }
    setRole('active');

    // The other server asks when the shared address has moved to it. That is
    // given to it only if this one has lost the address: keepalived said so,
    // and the asking is going on now, not left over from last week.
    const wanted = await files.wanted().catch(() => null);
    const live = wanted && this.asked && wanted.node !== config.node && wanted.id === this.asked.id && wanted.n !== this.asked.n;
    this.asked = wanted;
    if (live && ['BACKUP', 'FAULT', 'STOP'].includes(vrrpState()) && !isPaused()) {
      this.log(`handing over to ${wanted.node}`);
      this.serving = false;
      await this.#stop();
      // Said only once it is so. If something would not stop, the claim is
      // kept and the next tick tries again.
      if (this.stopped) await files.release(claim.epoch, { stopped: true });
      else writeRun('active', claim.epoch);
    }
    return undefined;
  }

  async run(signal) {
    while (!signal?.aborted) {
      await this.tick();
      await sleep(this.config.beatMs, undefined, { signal }).catch(() => {});
    }
  }
}

// ---------------------------------------------------------------- promotion ---

/** What of the restored copy has to match: the newest line of the activity log, which every change writes. */
export function newestChange(Database, file) {
  let db;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
    return db.prepare('SELECT max(id) AS id FROM audit_log').get().id ?? 0;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** Whether any server but the holder of claim `took` is still renewing a beat. */
async function anotherIsThere(files, took, config) {
  const then = await files.beats();
  await sleep(3 * config.beatMs);
  const now = await files.beats();
  return Object.keys(now).some((n) => Number(n) !== took && now[n] !== then[n]);
}

/** Waits until the holder has released the claim, or has not been heard from for long enough. */
async function waitForHolder({ config, files, claim, log }) {
  const id = `${config.node}-${process.pid}-${Date.now()}`;
  let last = null;
  let since = performance.now();
  const began = performance.now();
  let n = 0;
  try {
    for (;;) {
      await files.ask({ node: config.node, id, n: ++n });
      const now = await files.claim();
      if (now?.epoch !== claim.epoch) throw new Stop(`${now?.node ?? 'Another server'} has just taken over. Nothing was changed here.`);
      const letGo = await files.released(claim.epoch);
      if (letGo) {
        log(letGo.stopped ? `${claim.node} has stopped and handed over` : `the last promotion, on ${claim.node}, did not finish`);
        return { stopped: Boolean(letGo.stopped) };
      }
      // A beat caught half-written is a beat.
      const beat = await files.beat(claim.epoch).catch(() => ({ n: 'half-written' }));
      if (beat?.n !== last) {
        last = beat?.n;
        since = performance.now();
      }
      if (performance.now() - since >= config.staleMs) {
        log(`${claim.node} has not been heard from for ${Math.round(config.staleMs / 1000)}s`);
        return { stopped: false };
      }
      if (performance.now() - began > 3 * config.staleMs) {
        throw new Stop(
          `${claim.node} is running and has not handed over, so nothing was changed here. ` +
            `If this is a planned move, run on ${claim.node}:  sudo node scripts/ha.mjs release`,
        );
      }
      await sleep(Math.min(1000, config.beatMs));
    }
  } finally {
    await files.stopAsking().catch(() => {});
  }
}

/**
 * Restores the replicated database beside the one that is here, proves it,
 * and only then puts it in place. What was here is moved aside, not deleted.
 */
async function restoreDatabase({ Database, dbPath, env, expect, acceptOlder, log }) {
  const dir = path.dirname(dbPath);
  const stamp = stampOf(new Date());
  const copy = `${dbPath}.restored-${stamp}`;
  log('fetching the replicated copy of the database');
  const got = await command('litestream', ['restore', '-config', LITESTREAM_CONFIG, '-o', copy, dbPath], 30 * 60_000);
  if (!got.ok || !fs.existsSync(copy)) throw new Stop(`the replicated database could not be fetched: ${got.why || 'no copy was found'}`);

  const db = new Database(copy, { fileMustExist: true });
  try {
    const checked = integrity(db);
    if (!checked.ok) throw new Stop(`the replicated database fails SQLite's integrity check (${checked.found.join('; ')})`);
    const key = findKey({ envValues: env, keyFile: path.join(dir, 'secret.key') });
    if (proveKey(db, key.key).state === 'wrong-key') {
      throw new Stop(
        `the encryption key on this server does not open the replicated database, so no phone could be given its password. ` +
          `Copy SECRET_KEY from the other server's server/.env, or ${path.join(dir, 'secret.key')}, to this one`,
      );
    }
    const has = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'audit_log'").get() ? db.prepare('SELECT max(id) AS id FROM audit_log').get().id ?? 0 : 0;
    if (Number(expect) > has && !acceptOlder) {
      throw new Stop(
        `the replicated copy is older than the database the other server was using: at least ${Number(expect) - has} recorded change(s) are not in it. ` +
          'Replication was behind or had stopped. If the other server can still be started, use it. ' +
          'To go on without those changes, add --accept-older-copy',
      );
    }
    db.pragma('journal_mode = WAL');
  } finally {
    db.close();
    // SQLite's own, and those litestream leaves behind.
    for (const suffix of ['-wal', '-shm', '.tmp-wal', '.tmp-shm']) fs.rmSync(copy + suffix, { force: true });
  }

  const had = fs.existsSync(dbPath);
  const owner = fs.statSync(had ? dbPath : dir);
  for (const name of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, path.join(dir, `.${path.basename(dbPath)}-litestream`)]) {
    if (fs.existsSync(name)) fs.renameSync(name, `${name}.before-${stamp}`);
  }
  fs.renameSync(copy, dbPath);
  fs.chmodSync(dbPath, had ? owner.mode & 0o777 : 0o640);
  try {
    fs.chownSync(dbPath, owner.uid, owner.gid);
  } catch {
    // Not root, which only a rehearsal is.
  }
  log(`the database is in place; what was here before is beside it, named .before-${stamp}`);
}

/**
 * Makes this server the active one.
 *
 * In order: be sure the other has stopped, take the claim, wait out a holder
 * that was only slow, restore, prove, and leave the starting to the guard. A
 * failure anywhere gives the claim back and starts nothing.
 */
export async function promote({ Database, dbPath, env = {}, override = false, acceptOlder = false, log = console.log } = {}) {
  const config = readConfig();
  if (!config) return { did: false, why: 'This is a single server: there is nothing to promote, and nothing was changed.' };
  const files = shared(config);
  if (promoting()) return { did: false, why: 'A promotion is already going on here.' };
  // The guard renews the claim while this works, and starts the portal after.
  if ((await systemctl('is-active', 'phonesystem-ha.service')).out !== 'active') {
    throw new Stop('phonesystem-ha.service is not running here, so nothing would keep the claim. Start it:  sudo systemctl start phonesystem-ha');
  }
  writeRun('promoting', process.pid);
  let took = 0;
  try {
    let claim;
    try {
      claim = await files.claim();
    } catch (err) {
      throw new Stop(`the shared directory ${config.shared} cannot be read (${err.message}), so it cannot be known whether the other server has stopped`);
    }
    if (!claim) {
      throw new Stop(`${config.dir} holds no claim. Is ${config.shared} mounted? Without it, it cannot be known whether the other server has stopped`);
    }
    if (claim.node === config.node && !(await files.isReleased(claim.epoch))) {
      return { did: false, why: 'This server already is the active one.' };
    }

    setRole('promoting');
    let next = claim.epoch + 1;
    let certain = true; // that the other has stopped, or on the operator's word
    if (override) {
      log(`OVERRIDE: taking over without waiting, on your word that ${claim.node} is switched off`);
      next = Math.max(next, (await files.highest()) + 1);
      if (!(await files.take(next))) throw new Stop('another server is taking over at this moment');
      took = next;
    } else {
      const { stopped } = await waitForHolder({ config, files, claim, log });
      if (!(await files.take(next))) {
        throw new Stop('another server is taking over at this moment. If it did not finish, and you are certain it is switched off, add --other-server-is-off');
      }
      took = next;
      if (!stopped) {
        log(`waiting ${Math.round(config.settleMs / 1000)}s more, for a server that was only slow to notice and stop`);
        await sleep(config.settleMs);
        // A holder that came back stops itself when it sees the claim has
        // moved, and its beats stop with it. One still beating has not.
        certain = false;
        if (await anotherIsThere(files, took, config)) throw new Stop('the other server is still running and has not stopped');
      }
    }

    // Given back to the server that served last -- a handover nobody could
    // take, or the whole pair switched off and on -- its own database is the
    // newest there is.
    const served = await files.lastServed();
    if (served?.node === config.node && fs.existsSync(dbPath)) {
      log('nobody has served since this server did, so its own database is the newest: using it');
    } else {
      const expect = served ? (await files.beat(served.epoch).catch(() => null))?.change ?? 0 : 0;
      await restoreDatabase({ Database, dbPath, env, expect, acceptOlder, log });
      // Fetching a large database takes minutes, in which a server that was
      // silent can have come back.
      if (!certain && (await anotherIsThere(files, took, config))) throw new Stop('the other server has come back and has not stopped');
    }
    const holds = await files.claim();
    if (holds?.epoch !== took || holds.node !== config.node) throw new Stop(`${holds?.node ?? 'Another server'} took over while the database was being restored`);
    await files.markReady(took);
    log('restored. The portal is started within a few seconds, by phonesystem-ha.');
    return { did: true, epoch: took, why: `${config.node} is the active server` };
  } catch (err) {
    if (took) await files.release(took, { stopped: false }).catch(() => {});
    writeRun('role', `refused ${Date.now()}`);
    throw err;
  } finally {
    clearRun('promoting');
  }
}

/** Hands over on purpose: stops this server and says so. */
export async function release({ log = console.log } = {}) {
  const config = readConfig();
  if (!config) return { did: false, why: 'This is a single server: there is nobody to hand over to, and nothing was changed.' };
  const files = shared(config);
  const claim = await files.claim();
  if (claim?.node !== config.node || (await files.isReleased(claim.epoch))) return { did: false, why: 'This server is not the active one.' };
  if (!(await stopServing(log))) throw new Stop('the portal or the copier did not stop, so the claim was kept');
  await files.release(claim.epoch, { stopped: true });
  return { did: true, why: 'This server has stopped. Run on the other one:  sudo node scripts/ha.mjs promote' };
}

// ------------------------------------------------------------------ joining ---

const NETWORK_FS = /^(nfs4?|cifs|smb3|ceph|glusterfs|gfs2|ocfs2|lustre|9p|fuse\.(glusterfs|ceph|ceph-fuse|sshfs|s3fs|juicefs|moosefs|mfs))$/;

/** What kind of filesystem a directory is on, from the kernel's own list. */
export function filesystemOf(dir, mounts = fs.readFileSync('/proc/self/mounts', 'utf8')) {
  const real = fs.realpathSync(dir);
  let best = { at: '', type: '' };
  for (const line of mounts.split('\n')) {
    const [, at, type] = line.split(' ');
    if (!at) continue;
    const point = at.replace(/\\040/g, ' ');
    if ((real === point || real.startsWith(point === '/' ? '/' : `${point}/`)) && point.length >= best.at.length) best = { at: point, type };
  }
  return { ...best, network: NETWORK_FS.test(best.type) };
}

/** Makes this server one of a pair: `active` on the one serving now, and then `standby` on the other. */
export async function join({ as, sharedDir, node = os.hostname().split('.')[0], dbPath, notNetwork = false, timing = {}, log = console.log }) {
  if (readConfig()) throw new Stop(`${CONFIG_FILE} is already there: this server is one of a pair. To start again, remove it with:  sudo node scripts/ha.mjs leave`);
  if (!sharedDir || !path.isAbsolute(sharedDir) || !fs.existsSync(sharedDir)) throw new Stop('--shared must be a directory both servers have mounted, by its full path');
  const on = filesystemOf(sharedDir);
  if (!on.network && !notNetwork) {
    throw new Stop(
      `${sharedDir} is on a ${on.type || 'local'} filesystem of this server's own. The other server would not see it, and each would believe it is alone. ` +
        'Mount the shared storage there first (docs/multi-node.md). If it really is shared, by a means this cannot tell, add --it-is-shared',
    );
  }
  if (path.resolve(dbPath).startsWith(`${path.resolve(sharedDir)}/`)) {
    throw new Stop(`the database (${dbPath}) is on the shared directory. SQLite is damaged by network filesystems: keep it on this server's own disk, and let litestream copy it`);
  }
  const config = { version: 1, node, shared: path.resolve(sharedDir), ...timing };
  const files = shared({ ...config, dir: path.join(config.shared, 'phonesystem-ha') });
  const claim = await files.claim();

  if (as === 'active') {
    if (claim && claim.node !== node) throw new Stop(`${claim.node} already holds the claim in ${sharedDir}. Join this server with --standby, or use another directory`);
    if (!fs.existsSync(dbPath)) throw new Stop(`there is no database at ${dbPath}, so this is not the server that is serving now`);
  } else {
    // Proof that the directory is shared, and that the other server is there:
    // its beat has to be seen to move, from here.
    if (!claim) throw new Stop(`${sharedDir} holds no claim. Join the active server first, and check that both have the same storage mounted there`);
    if (claim.node === node) throw new Stop(`the active server is also called "${node}". Give this one another name with --name`);
    if ((await systemctl('is-active', PORTAL)).out === 'active') {
      throw new Stop('the portal is running here. A standby has none until it takes over. Stop it first:  sudo systemctl stop phonesystem');
    }
    const before = await files.beat(claim.epoch);
    await sleep(Math.max(100, (Number(timing.beatMs) || 5_000) * 2.5));
    const after = await files.beat(claim.epoch).catch(() => null);
    if (!after || after.n === before?.n) {
      throw new Stop(`${claim.node}'s claim is in ${sharedDir} and is not being renewed. Check that phonesystem-ha is running on ${claim.node}`);
    }
  }

  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true, mode: 0o755 });
  await files.prepare();
  fs.writeFileSync(CONFIG_FILE, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  if (as === 'active') {
    // A new claim each time, even over one of its own from before: that one
    // may have been given up.
    const n = (await files.highest()) + 1;
    if (!(await files.take(n))) throw new Stop('another server is joining at this moment');
    await files.markReady(n);
  }
  log(`${node} is the ${as} server of a pair (${CONFIG_FILE})`);
}

export function loadSqlite(serverDir) {
  try {
    return createRequire(path.join(serverDir, 'package.json'))('better-sqlite3');
  } catch {
    throw new Stop(`the app's dependencies are not installed under ${path.dirname(serverDir)}. Install them first:  npm ci`);
  }
}
