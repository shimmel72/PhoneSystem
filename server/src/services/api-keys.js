import crypto from 'node:crypto';
import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { carriesPhi } from '../lib/phi.js';

/**
 * API keys, for an account's own scripts and the systems it connects.
 *
 * A key is made by one of the account's administrators and acts as them: it
 * reaches exactly what they could, through the same checks, and stops when
 * they are disabled, removed or lose the role. Nothing is granted that the
 * portal does not already allow that person. On top of that:
 *
 *  - only the areas in AREAS can be reached with a key at all (no signing
 *    in, passwords, sessions, billing, single sign-on, or making more keys);
 *  - a read-only key can only read;
 *  - only the key's hash is kept, so a stolen database is not a stolen key.
 *
 * The key looks like psk_<8 characters>_<43 characters>. The first part is
 * shown in the portal so keys can be told apart; the rest is shown once.
 */

export const KEY_RE = /^psk_([a-z0-9]{8})_([A-Za-z0-9_-]{43})$/;
export const MAX_KEYS = 20;

/**
 * Where a key may go, and whether a write key may change anything there.
 * People are read-only even to a write key: a key that could add a portal
 * login could make itself a permanent administrator that outlives the key.
 */
export const AREAS = [
  { path: '/api/extensions', write: true },
  { path: '/api/dids', write: true },
  { path: '/api/routing', write: true },
  { path: '/api/queues', write: true },
  { path: '/api/contacts', write: true },
  { path: '/api/call-blocks', write: true },
  { path: '/api/devices', write: true },
  { path: '/api/cdrs', write: false },
  { path: '/api/users', write: false },
];

/**
 * Inside those areas, never with a key: a phone's SIP password (it would let
 * a leaked read-only key register as the phone and make calls), and buying
 * or claiming numbers (it spends the account's money).
 */
const NEVER = [
  /\/credentials(\/|$)/, /\/regenerate-secret(\/|$)/, /^\/api\/dids\/(order|carrier)(\/|$)/,
  // Outside every area above already; named so that widening an area never lets a key at somebody's calendar.
  /^\/api\/my\/calendars(\/|$)/, /^\/api\/connectors(\/|$)/,
];

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const READS = new Set(['GET', 'HEAD', 'OPTIONS']);

export const looksLikeKey = (token) => typeof token === 'string' && token.startsWith('psk_');

function areaFor(url) {
  // Lower case, as Express matches routes without regard to case.
  const path = String(url ?? '').split('?')[0].toLowerCase();
  if (NEVER.some((re) => re.test(path))) return null;
  return AREAS.find((a) => path === a.path || path.startsWith(`${a.path}/`)) ?? null;
}

/** A new key. The whole key is in the answer and nowhere else. */
export function createKey({ tenantId, user, name, access, expiresDays }) {
  const live = db
    .prepare("SELECT COUNT(*) AS n FROM api_keys WHERE tenant_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > datetime('now'))")
    .get(tenantId).n;
  if (live >= MAX_KEYS) throw new HttpError(409, `An account can have ${MAX_KEYS} keys at once. Revoke one you no longer use first.`);
  let prefix;
  do prefix = crypto.randomBytes(8).toString('hex').slice(0, 8);
  while (db.prepare('SELECT 1 FROM api_keys WHERE prefix = ?').get(prefix));
  const secret = crypto.randomBytes(32).toString('base64url');
  const key = `psk_${prefix}_${secret}`;
  const expires = expiresDays ? new Date(Date.now() + expiresDays * 86_400_000).toISOString().slice(0, 19).replace('T', ' ') : null;
  const id = db
    .prepare(
      `INSERT INTO api_keys (tenant_id, user_id, name, prefix, key_hash, access, expires_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(tenantId, user.id, name, prefix, sha(key), access, expires, user.email).lastInsertRowid;
  return { ...shownKey(db.prepare('SELECT * FROM api_keys WHERE id = ?').get(id)), key };
}

export const shownKey = (k) => ({
  id: k.id,
  name: k.name,
  prefix: `psk_${k.prefix}`,
  access: k.access,
  acts_as: db.prepare('SELECT email FROM users WHERE id = ?').get(k.user_id)?.email ?? '',
  expires_at: k.expires_at,
  expired: Boolean(k.expires_at && Date.parse(`${k.expires_at.replace(' ', 'T')}Z`) <= Date.now()),
  last_used_at: k.last_used_at,
  revoked_at: k.revoked_at,
  created_by: k.created_by,
  created_at: k.created_at,
});

export const keysFor = (tenantId) =>
  db.prepare('SELECT * FROM api_keys WHERE tenant_id = ? ORDER BY revoked_at IS NOT NULL, id DESC').all(tenantId).map(shownKey);

export function revokeKey(tenantId, id, by) {
  const k = db.prepare('SELECT * FROM api_keys WHERE id = ? AND tenant_id = ?').get(id, tenantId);
  if (!k) throw new HttpError(404, 'Key not found');
  if (!k.revoked_at) db.prepare("UPDATE api_keys SET revoked_at = datetime('now'), revoked_by = ? WHERE id = ?").run(by, id);
  return k;
}

/**
 * The person a key acts as, for this request, or an HttpError saying why
 * not. Every answer to a bad key is the same 401, so a caller learns nothing
 * about which keys exist.
 */
export function keyHolder(token, req) {
  const refused = new HttpError(401, 'That API key is not valid.');
  const m = KEY_RE.exec(token);
  if (!m) throw refused;
  const k = db.prepare('SELECT * FROM api_keys WHERE prefix = ?').get(m[1]);
  if (!k || !crypto.timingSafeEqual(Buffer.from(k.key_hash), Buffer.from(sha(token)))) throw refused;
  if (k.revoked_at) throw refused;
  if (k.expires_at && Date.parse(`${k.expires_at}Z`) <= Date.now()) throw refused;

  const area = areaFor(req.originalUrl);
  if (!area) throw new HttpError(403, 'API keys cannot be used for this. See the API guide for what they can reach.');
  if (!READS.has(req.method) && !(k.access === 'write' && area.write)) {
    throw new HttpError(403, k.access === 'write' ? 'This cannot be changed with an API key.' : 'This key is read-only.');
  }

  // An account that has since started holding health information, or a
  // sign-up not yet checked, has no keys: the same rule as making one.
  if (carriesPhi(k.tenant_id)) throw refused;
  const tenant = db.prepare('SELECT calling_restricted, restricted_by FROM tenants WHERE id = ?').get(k.tenant_id);
  if (!tenant || (tenant.calling_restricted && tenant.restricted_by === 'signup')) throw refused;

  const user = db.prepare('SELECT * FROM users WHERE id = ? AND tenant_id = ?').get(k.user_id, k.tenant_id);
  // Acting as somebody who can no longer act is no action at all.
  if (!user || user.status !== 'active' || user.role !== 'customer_admin') throw refused;

  // Once a minute at most: a busy script should not write on every call.
  if (!k.last_used_at || Date.parse(`${k.last_used_at}Z`) < Date.now() - 60_000) {
    db.prepare("UPDATE api_keys SET last_used_at = datetime('now'), last_used_ip = ? WHERE id = ?").run(String(req.ip ?? '').slice(0, 64), k.id);
  }
  return { user, key: { id: k.id, name: k.name, prefix: `psk_${k.prefix}`, access: k.access } };
}
