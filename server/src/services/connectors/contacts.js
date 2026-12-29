import { db } from '../../db/index.js';
import { isPublic } from '../call-watch.js';
import { PROVIDERS, offered, whyNothingLeaves } from './index.js';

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

/** Longer than this and the name is of no use: the phone has been answered. */
const RINGING_MS = 2500;
const MOST_SHOWN = 5;

/**
 * Who is calling, for a page that is open while the phone rings. Never waits
 * long, never says why it knows nothing, and asks once for a whole group.
 */
export class CrmLookup {
  #asking = new Map(); // connection|number -> the question that is under way

  /** Where to ask, and for what: a helpdesk beside a CRM is asked as well. */
  #places(tenantId, number) {
    const all = db
      .prepare("SELECT * FROM connections WHERE tenant_id = ? AND status = 'ok' ORDER BY id")
      .all(tenantId)
      .filter((c) => PROVIDERS[c.provider]?.crm && offered(c.provider));
    const n = all.length && !whyNothingLeaves(tenantId) ? lookable(tenantId, number) : '';
    return n ? all.map((c) => ({ c, n, key: `${c.id}|${n}` })) : [];
  }

  #shown = (c, people) => people.map((p) => ({ name: p.name, company: p.company, link: /^https:\/\//.test(p.link) ? p.link : '', service: PROVIDERS[c.provider].name }));

  #kept = ({ key }) => ((had) => (had && Date.now() - had.at < KEEP_MS ? had.people : null))(known.get(key));

  /** What is remembered, without asking anybody. */
  known(tenantId, number) {
    return this.#places(tenantId, number).flatMap((p) => this.#shown(p.c, this.#kept(p) ?? [])).slice(0, MOST_SHOWN);
  }

  /** Whether that is all there is to know at the moment. */
  settled(tenantId, number) {
    return this.#places(tenantId, number).every((p) => this.#kept(p));
  }

  async find(tenantId, number) {
    const found = await Promise.all(this.#places(tenantId, number).map(async (p) => this.#shown(p.c, await this.#ask(p))));
    return found.flat().slice(0, MOST_SHOWN);
  }

  async #ask({ c, n, key }) {
    if (!this.#asking.has(key)) {
      // A limit, a fault or an approval that is over: no name, and the queue finds out by itself.
      const question = peopleWith(c, n, { quick: true, by: Date.now() + RINGING_MS }).catch(() => []).finally(() => this.#asking.delete(key));
      this.#asking.set(key, question);
    }
    let timer;
    const late = new Promise((done) => { timer = setTimeout(done, RINGING_MS, []); });
    const people = await Promise.race([this.#asking.get(key), late]);
    clearTimeout(timer);
    return people;
  }
}
