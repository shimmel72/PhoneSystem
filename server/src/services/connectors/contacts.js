import { db } from '../../db/index.js';
import { isPublic } from '../call-watch.js';
import { PROVIDERS } from './index.js';

/**
 * Who a telephone number belongs to, in the CRM an account connected.
 *
 * Asked when it is wanted, and remembered for ten minutes in this process.
 * Nobody's address book is copied here: there is nothing to go stale, nothing
 * to erase, and nothing to lose.
 */

const KEEP_MS = 10 * 60_000;
const MOST = 2000;
const known = new Map(); // connection|number -> { at, people }

const lastTen = (number) => String(number ?? '').replace(/\D/g, '').slice(-10);

/**
 * A number as it is looked up, or '' where it is not to be: hidden, too short
 * to be somebody's, 911 and the others, or one of the account's own.
 */
export function lookable(tenantId, number) {
  if (isPublic(number)) return '';
  let d = String(number ?? '').replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('1')) d = d.slice(1);
  // Ten digits that were not written with another country's code are +1.
  if (d.length < 8 || d.length > 15 || (d.length === 10 && !/^[2-9]/.test(d))) return '';
  return db.prepare('SELECT 1 FROM dids WHERE tenant_id = ? AND substr(e164, -10) = ?').get(tenantId, lastTen(d)) ? '' : d;
}

function remember(key, people) {
  if (known.size >= MOST) known.delete(known.keys().next().value);
  known.delete(key);
  known.set(key, { at: Date.now(), people });
}

/**
 * The people with this number, five at most. "Nobody" is remembered only for
 * somebody who has seconds (`quick`): a call is put beside a contact who was
 * made a moment ago.
 */
export async function peopleWith(c, number, { quick = false, fresh = false, ...o } = {}) {
  const key = `${c.id}|${number}`;
  const had = known.get(key);
  if (had && !fresh && Date.now() - had.at < KEEP_MS && (quick || had.people.length)) return had.people;
  const people = await PROVIDERS[c.provider].find(c, number, o);
  remember(key, people);
  return people;
}

/** Makes somebody of a number nobody has, in the CRM. */
export async function addPerson(c, number, name, o) {
  const person = await PROVIDERS[c.provider].addContact(c, { name, number: number.length === 10 ? `+1${number}` : `+${number}` }, o);
  remember(`${c.id}|${number}`, [person]);
  return person;
}
