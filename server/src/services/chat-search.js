import { db } from '../db/index.js';
import { openWords } from '../lib/chat-words.js';
import { HttpError } from '../lib/http.js';
import { conversationFor } from './chat.js';

/**
 * Looking for a word in the conversations somebody is in.
 *
 * What people wrote is encrypted where it is kept, so the database cannot look
 * for it: any list of words that it could use would be what they wrote, in the
 * clear, in another table. So the messages are opened one at a time, newest
 * first, for a second at most, and the page offers to go on from there. The
 * portal answers everybody else in between, and nothing about it is kept.
 */

/** Of the account's messages, looked at in one go before anybody else gets a turn. */
const IN_ONE_GO = 400;
const MOST = 30;
const FOR_MS = 1000;
const ROUND = 60;

/** Without case or accents, so that "nunez" finds Núñez. */
export const plain = (text) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** The words around the first that was found, as they were written: before, it, and after. */
export function around(text, word) {
  // Letter by letter, because what is taken off a letter moves every place after it.
  const letters = Array.from(text);
  const starts = [];
  let flat = '';
  letters.forEach((letter, i) => {
    const p = plain(letter);
    for (let n = 0; n < p.length; n += 1) starts.push(i);
    flat += p;
  });
  const at = flat.indexOf(word);
  if (!word || at < 0) return { before: letters.slice(0, 2 * ROUND).join(''), match: '', after: '' };
  const from = starts[at];
  const to = starts[at + word.length - 1] + 1;
  const line = (some) => some.join('').replace(/\s+/g, ' ');
  return {
    before: (from > ROUND ? '…' : '') + line(letters.slice(Math.max(0, from - ROUND), from)),
    match: line(letters.slice(from, to)),
    after: line(letters.slice(to, to + 2 * ROUND)) + (letters.length > to + 2 * ROUND ? '…' : ''),
  };
}

const looking = new Set();

/**
 * `next` is where to go on from, or null when there is nothing older.
 * `now` is there for the tests: the clock that says when a second is over.
 */
export async function searchFor(user, { q, conversation_id: only = null, before = null }, { now = Date.now, forMs = FOR_MS } = {}) {
  const words = [...new Set(plain(q).split(/\s+/).filter(Boolean))].slice(0, 10);
  if (!words.length) throw new HttpError(422, 'Type a word to look for.');
  if (only) conversationFor(user, only);
  if (looking.has(user.id)) throw new HttpError(429, 'A search of yours is still running. Try again in a moment.');
  looking.add(user.id);
  try {
    return await look(user, words, only, before, now, now() + forMs);
  } finally {
    looking.delete(user.id);
  }
}

async function look(user, words, only, before, now, until) {
  // The membership is asked with every piece: somebody may be taken out of a
  // conversation while it is being looked through. The account's messages are
  // counted off first and then sorted out, or one who is in little of a busy
  // account would have the database read all of it in one go.
  const piece = db.prepare(
    `SELECT x.id, x.conversation_id, x.body, x.author_name, x.created_at, m.id AS mine
       FROM (SELECT * FROM chat_messages WHERE ${only ? 'conversation_id = @only' : 'tenant_id = @tenant'} AND id < @before ORDER BY id DESC LIMIT ${IN_ONE_GO}) x
       LEFT JOIN chat_members m ON m.conversation_id = x.conversation_id AND m.tenant_id = @tenant AND m.user_id = @user
                               AND m.left_at IS NULL AND x.id > m.from_message_id AND x.kind = 'text' AND x.deleted_at IS NULL AND x.tenant_id = @tenant
      ORDER BY x.id DESC`,
  );
  const names = db.prepare("SELECT message_id, name FROM chat_files WHERE message_id >= ? AND message_id <= ? AND tenant_id = ? AND status = 'stored'");
  const person = db.prepare('SELECT u.name FROM chat_messages x JOIN users u ON u.id = x.user_id WHERE x.id = ?');
  const results = [];
  let at = before ?? Number.MAX_SAFE_INTEGER;
  let back = null;
  for (;;) {
    const rows = piece.all({ tenant: user.tenant_id, user: user.id, before: at, ...(only ? { only } : {}) });
    const files = new Map();
    if (rows.length) {
      for (const f of names.all(rows[rows.length - 1].id, rows[0].id, user.tenant_id)) {
        files.set(f.message_id, [...(files.get(f.message_id) ?? []), openWords(f.name, '')]);
      }
    }
    for (const m of rows) {
      at = m.id;
      back = m.created_at;
      if (!m.mine) continue;
      const text = openWords(m.body, '');
      const called = files.get(m.id) ?? [];
      const all = plain([text, ...called].join('\n'));
      if (!words.every((w) => all.includes(w))) continue;
      const first = words.find((w) => plain(text).includes(w));
      results.push({
        message_id: m.id,
        conversation_id: m.conversation_id,
        author: person.get(m.id)?.name ?? m.author_name,
        created_at: m.created_at,
        ...around(text, first),
        file: called.find((name) => words.some((w) => plain(name).includes(w))) ?? '',
      });
      if (results.length >= MOST) return { results, next: at, searched_back_to: back };
    }
    if (rows.length < IN_ONE_GO) return { results, next: null, searched_back_to: null };
    if (now() >= until) return { results, next: at, searched_back_to: back };
    await new Promise((resume) => setImmediate(resume));
  }
}
