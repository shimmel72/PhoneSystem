import { Trouble, post, reach } from './http.js';
import { keyFor } from './tokens.js';

/**
 * What every service with keys and an API has in common: how it is asked, what
 * its refusals mean for the queue, and which numbers are the same number.
 * Each provider file says only what is its own.
 */

export const READ = 1024 * 1024;
/** One request, unless whoever asks has less time. */
const WITHIN_MS = 10_000;
export const FORM = { 'content-type': 'application/x-www-form-urlencoded' };

export const json = (text) => {
  try {
    return JSON.parse(text) ?? {};
  } catch {
    return {};
  }
};
/** An empty 204, which some services give for "none". */
export const NONE = Object.freeze({});
/**
 * The list in an answer, which is `found`. Without one it is not the service
 * that answered, but a page that says it is being mended or something in
 * between, whatever number the answer has. That is not "nobody": it is asked
 * again later.
 */
export function listIn(name, found) {
  if (Array.isArray(found)) return found;
  throw new Trouble('later', { said: `${name} answered without the list that was asked for` });
}
/** What was made there, by its id. An answer without one is no word that it was. */
export function madeIn(name, id) {
  if (['string', 'number'].includes(typeof id) && /^\d+$/.test(id)) return String(id);
  throw new Trouble('later', { said: `${name} answered without saying what it made` });
}
/** Whether an answer has keys in it that can be keys. Anything else would take the place of the one that works. */
export const givesKeys = (said) =>
  [said.access_token, said.refresh_token ?? 'none'].every((key) => typeof key === 'string' && /^[\x21-\x7e]+$/.test(key));

/** Only the service's own word for what is wrong, and only if it looks like one. */
export const word = (value) => (/^[A-Za-z_]{1,40}$/.test(value) ? value : '');

export const digits = (n) => String(n ?? '').replace(/\D/g, '');
/** The same number, however it was typed there. `ours` is ten digits for +1 and otherwise all of them. */
export const same = (theirs, ours) => {
  const d = digits(theirs).replace(/^(?:00|011)(?=\d{8,})/, '');
  return ours.length === 10 ? d.length >= 10 && d.length <= 11 && d.replace(/^1(?=\d{10}$)/, '') === ours : d === ours;
};

const escaped = (words) => String(words).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
/** Lines as a service reads them that shows HTML. A caller chooses their own name. */
export const html = (lines) => lines.map((words) => `<p>${escaped(words).replaceAll('\n', '<br>')}</p>`).join('');

/** The reference `ref` in some text, and not the beginning of a longer one. */
export const holds = (text, ref) => new RegExp(`${ref.replace(/[.]/g, '\\.')}(?![\\w.-]*\\w)`).test(String(text ?? ''));

/** What a service answered to one of our requests, for the log. */
export const answered = (name, status, ...words) => `${name} answered ${status} ${words.map(word).join(' ')}`.trim();

/**
 * How one service is asked: ask(connection, method, path, body, { by }).
 * `by` is when whoever asks has to be done. Answers what came back, or throws
 * what it means for the queue; of a refusal also what came with it (`answer`),
 * which may have a customer in it and is not for the log.
 *
 *   base(c)        where its API is, for this connection
 *   signed(key)    the headers that open it
 *   said(body)     its words for what is wrong, for the log
 *   pause(...)     seconds to wait, where it says that it is too much
 *   means(...)     anything else that is not what the number of the answer says
 */
export function asker({ name, base, signed = (key) => ({ authorization: `Bearer ${key}` }), said: wordsOf, pause, means = () => null }) {
  return async function ask(c, method, path, body, { by = Date.now() + WITHIN_MS } = {}) {
    // First, so that no key is fetched for a place that is none.
    const root = base(c);
    let key = '';
    for (const again of [false, true]) {
      key = await keyFor(c.id, key);
      const within = Math.min(WITHIN_MS, by - Date.now());
      if (within <= 0) throw new Trouble('later');
      let answer;
      try {
        answer = await post(reach(`${root}${path}`), body ? JSON.stringify(body) : '', signed(key), { read: READ, method, within });
      } catch (err) {
        throw new Trouble('later', { said: err.message });
      }
      const { status, headers, text } = answer;
      if (status >= 200 && status < 300) return status === 204 ? NONE : json(text);
      const said = json(text);
      const why = answered(name, status, ...wordsOf(said));
      const own = means(status, said);
      if (own) throw Object.assign(new Trouble(own.meaning, { reason: own.reason, said: why }), { status });
      // A key can be turned down before its time. A new one shows whether it was the key.
      if (status === 401 && !again) continue;
      const seconds = pause(status, said, headers);
      if (seconds) throw new Trouble('wait', { seconds, said: why });
      if (status === 401 || status >= 500 || status === 408) throw new Trouble('later', { said: why });
      throw Object.assign(new Trouble('refused', { reason: status === 403 ? 'no_permission' : 'refused', said: why }), { status, answer: said });
    }
    throw new Trouble('later');
  };
}

const KEPT_MS = 3_600_000;

/**
 * What a promise comes to, unless `by` comes first: then a Trouble for this
 * caller alone. What it waits for goes on for whoever else waits for it.
 */
function inTime(promise, by) {
  if (!Number.isFinite(by)) return promise;
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Trouble('later', { said: 'No time left' })), Math.max(0, by - Date.now()));
    timer.unref?.();
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * The people of a service, kept for an hour: owners(c, { fresh, by }).
 * `read(c, o)` asks for all of them: [{ id, name, email }].
 *
 * Whoever asks while a read of the same connection is under way waits for
 * that one rather than starting another: at a look with nothing kept yet,
 * everybody on a call asks at once, and each would otherwise read the whole
 * list from the service.
 *
 * Each keeps their own deadline. The read itself has none in all, only each
 * request's own, because whoever joins it may need longer than whoever began
 * it: a look for "In a call" gives up within seconds, an administrator's page
 * of who is whom waits for the whole list. Whoever runs out of time is told so
 * alone, and the read goes on for the others and is kept for the next.
 */
export function peopleKept(read) {
  const kept = new Map(); // connection -> { at, list }
  const reading = new Map(); // connection -> the read under way
  return async (c, { fresh = false, by, ...o } = {}) => {
    const had = kept.get(c.id);
    if (had && !fresh && Date.now() - had.at < KEPT_MS) return had.list;
    if (!reading.has(c.id)) {
      const under = (async () => {
        const list = await read(c, o);
        if (kept.size > 500) kept.clear();
        kept.set(c.id, { at: Date.now(), list });
        return list;
      })().finally(() => reading.delete(c.id));
      reading.set(c.id, under);
    }
    return inTime(reading.get(c.id), by);
  };
}
