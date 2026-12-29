import crypto from 'node:crypto';
import { db } from '../db/index.js';
import { HttpError, unauthorised } from './http.js';
import { unchecked } from './integration-access.js';
import { carriesPhi } from './phi.js';

/**
 * Browsers that may place calls for somebody, with the extension in
 * `extension/` and without anybody being signed in to the portal.
 *
 * What such a browser holds is a key that opens routes/click.js and nothing
 * else: call a number from a phone of its person's own, and hear who is
 * ringing that person. It is not a session and not an API key. Every other
 * route refuses it as it would any word it does not know, because no other
 * route looks here.
 *
 * It lies in a browser for months, so it is worth as little as possible and
 * ends easily:
 *
 *   Off for every account until one of its administrators switches it on, and
 *   switching it off again ends every one of them.
 *
 *   Only its fingerprint is kept. It is in one answer, once.
 *
 *   It belongs to the password its person had when it was made. Whoever
 *   changes that password, and however, ends it, without having to know that
 *   there was one. A login that is switched off, deleted or signed out
 *   everywhere takes it along (lib/leaver.js, lib/sessions.js).
 *
 *   Everything is asked again each time it is used, and of an open ring notice
 *   every few seconds.
 *
 * An ended one is deleted, not marked: who had one, and who ended it, is in the
 * activity log.
 */

export const CODE_MINUTES = 10;
/** As many as can have the ring notice open at once (lib/live-stream.js), or they would push each other out for ever. */
export const MOST_BROWSERS = 8;
export const UNUSED_DAYS = 90;
export const WHAT = 'Calling from web pages';

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const TOKEN = /^pdk_[A-Za-z0-9_-]{43}$/;
/** No two of them look alike, on a screen or in handwriting. */
const LETTERS = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 8;

/** The password somebody has, as something to compare and nothing to learn it from. */
const passwordMark = (user) => sha(`calling-browser ${user.password_hash}`);

const personOf = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(Number(id)) ?? null;
const tenantOf = (id) => db.prepare('SELECT * FROM tenants WHERE id = ?').get(Number(id)) ?? null;

/** Why this account has none of it, as a sentence, or ''. Whether it is switched on is another question. */
export function whyNotHere(tenant) {
  if (!tenant || !['active', 'trial'].includes(tenant.status)) return 'The account is not in service.';
  // Who rings a clinic is part of a patient's record, and this shows it on
  // whatever screen the browser is on, without anybody having signed in.
  if (carriesPhi(tenant.id)) return `${WHAT} is not available on an account that holds health information.`;
  if (unchecked(tenant)) return `${WHAT} can be used once your account has been checked.`;
  return '';
}

/** Why this person cannot have a browser connected, or ''. */
export function whyNotThem(user) {
  if (!user || user.is_staff || !user.tenant_id) return 'Only for somebody on an account with a phone of their own.';
  const tenant = tenantOf(user.tenant_id);
  const why = whyNotHere(tenant);
  if (why) return why;
  if (!tenant.browser_calling) return 'An administrator of your account has not switched this on.';
  return user.status === 'active' ? '' : 'This login is switched off.';
}

/**
 * A code to connect one browser with, typed into the extension. It works once,
 * for ten minutes, and the one before it stops working.
 */
export function makeCode(person, madeBy) {
  const user = personOf(person.id);
  const why = whyNotThem(user);
  if (why) throw new HttpError(409, why);
  const code = Array.from({ length: CODE_LENGTH }, () => LETTERS[crypto.randomInt(LETTERS.length)]).join('');
  db.transaction(() => {
    db.prepare("DELETE FROM calling_browser_codes WHERE user_id = ? OR expires_at <= datetime('now')").run(user.id);
    db.prepare(
      `INSERT INTO calling_browser_codes (tenant_id, user_id, code_hash, password_mark, made_by, expires_at)
       VALUES (?, ?, ?, ?, ?, datetime('now', '+${CODE_MINUTES} minutes'))`,
    ).run(user.tenant_id, user.id, sha(code), passwordMark(user), String(madeBy ?? '').slice(0, 200));
  })();
  return { code: `${code.slice(0, 4)}-${code.slice(4)}`, minutes: CODE_MINUTES };
}

const WRONG_CODE = 'That code is not right, or it has run out. A code works once and for ten minutes. Ask for a new one.';

/** What a browser calls itself, as one short line. */
const asName = (name) => String(name ?? '').replace(/[\p{C}\p{Z}]+/gu, ' ').trim().slice(0, 60) || 'A browser';

/**
 * Uses a code up and answers with the key. `null` where the code is not one, so
 * that whoever is guessing can be counted (routes/click.js).
 */
export function connectBrowser(code, { name = '', ip = '' } = {}) {
  const typed = String(code ?? '').toUpperCase().replace(/[^0-9A-Z]/g, '');
  if (typed.length !== CODE_LENGTH) return null;
  return db.transaction(() => {
    const row = db.prepare("SELECT * FROM calling_browser_codes WHERE code_hash = ? AND expires_at > datetime('now')").get(sha(typed));
    const user = row && personOf(row.user_id);
    if (!user || user.tenant_id !== row.tenant_id || passwordMark(user) !== row.password_mark) return null;
    const why = whyNotThem(user);
    if (why) throw new HttpError(409, why);
    if (browsersOf(user).length >= MOST_BROWSERS) {
      throw new HttpError(409, `${MOST_BROWSERS} browsers are connected for this person, which is as many as there can be. Disconnect one first.`);
    }
    db.prepare('DELETE FROM calling_browser_codes WHERE id = ?').run(row.id);
    const token = `pdk_${crypto.randomBytes(32).toString('base64url')}`;
    const id = db
      .prepare(
        `INSERT INTO calling_browsers (tenant_id, user_id, name, token_hash, password_mark, made_by, last_seen_ip)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(user.tenant_id, user.id, asName(name), sha(token), row.password_mark, row.made_by, String(ip ?? '').slice(0, 64)).lastInsertRowid;
    return { token, user, browser: shown(db.prepare('SELECT * FROM calling_browsers WHERE id = ?').get(id)) };
  })();
}
export const wrongCode = () => new HttpError(422, WRONG_CODE);

const ENDED = 'This browser is not connected any more. Connect it again with a new code.';
const ended = () => unauthorised('ended', ENDED);
const seenAt = (row) => Date.parse(`${row.last_seen_at}Z`);

/**
 * The person whose browser this is, for this request. Throws a 401 where the
 * key opens nothing any more and never will, which is when the extension
 * throws it away, and a 403 where it opens nothing now, as on an account that
 * is suspended for the moment.
 */
export function browserHolder(authorization, { ip = '' } = {}) {
  const token = /^Bearer (.+)$/.exec(String(authorization ?? ''))?.[1] ?? '';
  if (!TOKEN.test(token)) throw ended();
  const row = db.prepare('SELECT * FROM calling_browsers WHERE token_hash = ?').get(sha(token));
  const user = row && personOf(row.user_id);
  if (
    !user || user.status !== 'active' || user.tenant_id !== row.tenant_id || passwordMark(user) !== row.password_mark ||
    seenAt(row) < Date.now() - UNUSED_DAYS * 86_400_000
  ) {
    if (row) db.prepare('DELETE FROM calling_browsers WHERE id = ?').run(row.id);
    throw ended();
  }
  const why = whyNotThem(user);
  if (why) throw new HttpError(403, why);
  // Every ten minutes at most: a browser with the ring notice on is asked about all day.
  if (seenAt(row) < Date.now() - 600_000) {
    db.prepare("UPDATE calling_browsers SET last_seen_at = datetime('now'), last_seen_ip = CASE WHEN ? = '' THEN last_seen_ip ELSE ? END WHERE id = ?")
      .run(String(ip).slice(0, 64), String(ip).slice(0, 64), row.id);
  }
  return { user, browser: { id: row.id, name: row.name } };
}

const shown = (b) => ({ id: b.id, name: b.name, made_by: b.made_by, last_seen_at: b.last_seen_at, last_seen_ip: b.last_seen_ip, created_at: b.created_at });

/** Whether a row still opens anything, without waiting for somebody to try it. */
const alive = (row, user) =>
  user?.status === 'active' && user.tenant_id === row.tenant_id && passwordMark(user) === row.password_mark && seenAt(row) >= Date.now() - UNUSED_DAYS * 86_400_000;

/** One person's connected browsers. */
export function browsersOf(person) {
  const user = personOf(person.id);
  return db.prepare('SELECT * FROM calling_browsers WHERE user_id = ? AND tenant_id = ? ORDER BY id DESC').all(user.id, user.tenant_id).filter((b) => alive(b, user)).map(shown);
}

/** Every connected browser on an account, with whose it is, for its administrators. */
export const browsersOn = (tenantId) =>
  db
    .prepare(`SELECT b.* FROM calling_browsers b JOIN users u ON u.id = b.user_id WHERE b.tenant_id = ? ORDER BY u.name COLLATE NOCASE, b.id DESC`)
    .all(tenantId)
    .flatMap((b) => {
      const user = personOf(b.user_id);
      return alive(b, user) ? [{ ...shown(b), person_id: user.id, person: user.name }] : [];
    });

/** Ends one. `userId` where only that person may. Answers what it was. */
export function disconnectBrowser(tenantId, id, userId = null) {
  const row = db.prepare('SELECT * FROM calling_browsers WHERE id = ? AND tenant_id = ?').get(Number(id), Number(tenantId));
  if (!row || (userId !== null && row.user_id !== userId)) throw new HttpError(404, 'That browser is not connected any more');
  db.prepare('DELETE FROM calling_browsers WHERE id = ?').run(row.id);
  return row;
}

/** The account's switch. Off ends every browser on it, and every code. */
export function switchForAccount(tenantId, on) {
  return db.transaction(() => {
    db.prepare('UPDATE tenants SET browser_calling = ? WHERE id = ?').run(on ? 1 : 0, tenantId);
    if (on) return 0;
    db.prepare('DELETE FROM calling_browser_codes WHERE tenant_id = ?').run(tenantId);
    return db.prepare('DELETE FROM calling_browsers WHERE tenant_id = ?').run(tenantId).changes;
  })();
}

/** What nobody will use again. */
export function pruneBrowsers() {
  db.prepare("DELETE FROM calling_browser_codes WHERE expires_at <= datetime('now')").run();
  return db.prepare('DELETE FROM calling_browsers WHERE last_seen_at < datetime(\'now\', ?)').run(`-${UNUSED_DAYS} days`).changes;
}
