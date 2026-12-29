import crypto from 'node:crypto';
import { db } from '../../db/index.js';
import { decrypt, encrypt } from '../../lib/secrets.js';
import { Trouble } from './http.js';
import { PROVIDERS, appFor } from './index.js';

/**
 * What opens a service that gives keys for half an hour at a time.
 *
 * Three things must not lose the connection, because the only way back is a
 * person of the account going there and approving us again:
 *
 *   Two that need a new key at once. Within this process they wait for the same
 *   renewal; between two processes, whoever takes the lease on the row renews
 *   and the other reads what it wrote. Nobody renews with what they read
 *   before they had the lease: a service may give a new refresh token with
 *   each key and forget the last one.
 *
 *   The portal stopping in the middle. The lease runs out by itself, and the
 *   old refresh token is still on the row until the new one has taken its
 *   place, both in one statement.
 *
 *   An answer that does not come, or that makes no sense. That is not a
 *   refusal: the same refresh token is tried again later. And a refusal counts
 *   only when it is repeated some minutes afterwards.
 */

/** Renewed this long before it runs out, so that it does not do so on the way. */
const EARLY_MS = 60_000;
/** Longer than a renewal can take, so that nobody else starts one while it runs. */
const LEASE_MS = 30_000;
const WAIT_MS = 25_000;
const LOOK_MS = 200;
/** The least time between two refusals that are believed. */
const CERTAIN_MS = 3 * 60_000;

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

/** As it is kept: { access, refresh, until, refusedAt }. */
export const sealKeys = (keys) => encrypt(JSON.stringify(keys));

function keysOf(id) {
  const c = db.prepare('SELECT * FROM connections WHERE id = ?').get(id);
  if (!c) throw new Trouble('later', { reason: 'gone' });
  return { c, keys: JSON.parse(decrypt(c.credential)) };
}

const running = new Map(); // connection -> the renewal that is under way

/**
 * A key that is good now. `refused` is one the service has just turned down,
 * whatever our clock says about it.
 */
export async function keyFor(id, refused = '') {
  const { keys } = keysOf(id);
  if (keys.access && keys.access !== refused && keys.until - EARLY_MS > Date.now()) return keys.access;
  if (!running.has(id)) running.set(id, renew(id, keys.access).finally(() => running.delete(id)));
  return running.get(id);
}

async function renew(id, old) {
  const me = crypto.randomUUID();
  const until = Date.now() + WAIT_MS;
  const renewed = () => {
    const { keys } = keysOf(id);
    return keys.access !== old && keys.until - EARLY_MS > Date.now() ? keys.access : '';
  };
  while (!db.prepare('UPDATE connections SET lease_until = ?, lease_by = ? WHERE id = ? AND lease_until < ?').run(Date.now() + LEASE_MS, me, id, Date.now()).changes) {
    const theirs = renewed();
    if (theirs) return theirs;
    if (Date.now() > until) throw new Trouble('later');
    await pause(LOOK_MS);
  }
  try {
    // Somebody may have been before us between our reading and our lease.
    const theirs = renewed();
    if (theirs) return theirs;
    const { c, keys } = keysOf(id);
    let next;
    try {
      next = await PROVIDERS[c.provider].renew({ ...appFor(c.provider), place: c.place, refresh: keys.refresh });
    } catch (err) {
      if (err.meaning !== 'signed_out') throw err.meaning ? err : new Trouble('later', { said: err.message });
      // Connected again while we were asking: what was refused is not on the row any more.
      if (keysOf(id).keys.refresh !== keys.refresh) throw new Trouble('later');
      if (keys.refusedAt && Date.now() - keys.refusedAt >= CERTAIN_MS) throw err;
      if (!keys.refusedAt) keep(id, me, { ...keys, refusedAt: Date.now() });
      throw new Trouble('later', { reason: 'signed_out', said: err.message });
    }
    // Before it is used for anything: what came with it may be the only way to the next.
    keep(id, me, { access: next.access, refresh: next.refresh || keys.refresh, until: next.until });
    return next.access;
  } finally {
    db.prepare("UPDATE connections SET lease_until = 0, lease_by = '' WHERE id = ? AND lease_by = ?").run(id, me);
  }
}

/**
 * Fetches the next key of a connection that has not needed one for `quietMs`.
 * There are services that forget an approval nobody uses. Answers whether it
 * was time.
 */
export async function keepAlive(id, quietMs) {
  const { keys } = keysOf(id);
  if (keys.until + quietMs > Date.now()) return false;
  await keyFor(id);
  return true;
}

/** Not over what was put there meanwhile: by somebody who connected it again, or after our lease ran out. */
const keep = (id, me, keys) => db.prepare('UPDATE connections SET credential = ? WHERE id = ? AND lease_by = ?').run(sealKeys(keys), id, me);
