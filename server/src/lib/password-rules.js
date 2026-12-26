import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { z } from 'zod';
import { HttpError } from './http.js';

/**
 * What a password set from now on must be.
 *
 * Twelve characters, and not one that would be guessed: a common password, a
 * common word dressed up ("Password2026!", "p4ssw0rd-1234"), a run of keys, or
 * the person's own name, address or company with a number after it. For every
 * password a person chooses or is given: creating a login, an administrator
 * setting one, changing your own, a reset or welcome link, signing up.
 *
 * Only *new* passwords are held to it. Signing in checks a password against
 * its stored hash and nothing else, so somebody whose existing password would
 * not be accepted today keeps signing in with it; they meet these rules the
 * next time they change it.
 *
 * Nothing leaves the server. The passwords people really use are in a list
 * shipped beside this (data/common-passwords.txt.gz, which says where it came
 * from; scripts/common-passwords.mjs rebuilds it).
 */
export const NEW_PASSWORD_MIN = 12;

export const NEW_PASSWORD_MESSAGE = `Use at least ${NEW_PASSWORD_MIN} characters`;

const ADVICE = 'Try three or four unrelated words, or press Generate where there is one.';
export const COMMON_MESSAGE = `That password is too easy to guess: it is a common one, or a small change to one. ${ADVICE}`;
export const PERSONAL_MESSAGE = `That password is too easy to guess: it is mostly your name, email or company. ${ADVICE}`;

/**
 * The zod rule for a new password. It knows the password and not whose it is,
 * so a route that knows calls refusePersonalPassword as well.
 */
export const newPassword = () =>
  z.string().min(NEW_PASSWORD_MIN, NEW_PASSWORD_MESSAGE).refine((p) => p.length < NEW_PASSWORD_MIN || !weakness(p), COMMON_MESSAGE);

/**
 * Refuses a password built on who the person is.
 *
 * `about` is whatever is known: their name, their address, the company they
 * are at. `field` is what the form calls the password, so the message lands
 * under the box it is about.
 */
export function refusePersonalPassword(password, about, field = 'password') {
  if (weakness(password, about)) throw new HttpError(422, 'Validation failed', { [field]: PERSONAL_MESSAGE });
}

// ---------------------------------------------------------------- the list ---

let common = null;

/** The list, read the first time a password is set and kept. */
function commonPasswords() {
  if (common) return common;
  const words = new Set();
  const long = new Set();
  try {
    const file = path.join(import.meta.dirname, '..', 'data', 'common-passwords.txt.gz');
    let into = words;
    for (const line of zlib.gunzipSync(fs.readFileSync(file)).toString('utf8').split('\n')) {
      if (line === '--') into = long;
      else if (line && !(into === words && line.startsWith('#'))) into.add(line);
    }
  } catch (err) {
    // A missing file is no reason for nobody to be able to set a password.
    // The handful everybody tries are still refused.
    console.error(`[passwords] the list of common passwords could not be read, so only the most common are refused: ${err.message}`);
    for (const w of ['password', 'welcome', 'letmein', 'changeme', 'administrator', 'iloveyou', 'football', 'baseball', 'sunshine', 'princess', 'monkey', 'dragon']) words.add(w);
  }
  common = { words, long };
  return common;
}

/** For the script that makes the list, which needs these rules before there is one. */
export function useCommonPasswords(list) {
  common = list;
}

// --------------------------------------------------------------- the rules ---

// Words that are the first guess at any login, whatever they are joined to.
const FIRST_GUESSES = new Set([
  'password', 'passw', 'pass', 'admin', 'administrator', 'welcome', 'letmein', 'qwerty', 'changeme', 'login', 'logon',
  'signin', 'secret', 'master', 'default', 'guest', 'root', 'user', 'iloveyou', 'access', 'temp', 'temporary',
]);
// Said with somebody's name as often as not, and worth no more for it.
const FILLER = new Set(['the', 'and', 'for', 'my', 'is', 'at', 'to', 'of', 'in', 'a', 'new', 'inc', 'llc', 'ltd', 'corp', 'com', 'net', 'org', 'www']);

const RUNS = [
  'abcdefghijklmnopqrstuvwxyz', '01234567890123456789', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm', 'azerty', 'qwertz',
  '!@#$%^&*()', '1qaz2wsx3edc4rfv5tgb6yhn7ujm8ik,9ol.', 'q1w2e3r4t5y6u7i8o9p0', '1q2w3e4r5t6y7u8i9o0p', 'qazwsxedcrfvtgbyhnujm',
  'qweasdzxc', '147258369', '159753', '1357924680',
].flatMap((r) => [r, [...r].reverse().join('')]);

/** What people write for a letter: p4$$w0rd. The digit 1 and ! stand for two. */
const LEET = { 0: 'o', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', 9: 'g', '@': 'a', $: 's', '+': 't' };
const plain = (s, one) => [...s].map((c) => (c === '1' || c === '!' ? one : (LEET[c] ?? c))).join('');

/** The parts of a name, address or company that would be recognised in a password. */
function personalWords(about) {
  const out = new Set();
  for (const text of about) {
    const parts = String(text ?? '')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean);
    for (const p of parts) if (p.length >= 3) out.add(p);
    // "Bright Dental" is guessed as brightdental, and "Jo Li" as joli.
    const joined = parts.join('');
    if (joined.length >= 4) out.add(joined);
  }
  return out;
}

const OWN = -1; // theirs: worth nothing, and noted
const WORD = 40; // a word anybody might pick
const ENOUGH = 75;
/**
 * What each character is worth on its own. Digits in a row are an ending, or
 * somebody's telephone number, and worth less than ones in among the letters.
 */
const costs = (text) =>
  text.replace(/\d{3,}/g, (run) => '\0'.repeat(run.length)).split('').map((c) => (c === '\0' ? 6 : /[\p{L}\d]/u.test(c) ? 10 : /[-_. ]/.test(c) ? 2 : 6));

/**
 * Whether a password would be guessed early, as true or false.
 *
 * It is read the way it was made up: the cheapest way to build it out of
 * common words, runs of keys, years, repeats and -- given `about` -- the
 * person's own details, with whatever is left over counted a character at a
 * time. A word is worth four characters, a run or a year or the person's own
 * name nothing at all, and it takes seven and a half characters' worth. So
 * "sunshine" is refused with any tidy ending, and passes with a second word.
 */
export function weakness(password, about = []) {
  // bcrypt reads 72 bytes and no more, so nor is more than that worth anything.
  const text = String(password ?? '').normalize('NFKC').toLowerCase().slice(0, 72);
  const { words, long } = commonPasswords();
  if (long.has(text) || long.has(plain(text, 'i')) || long.has(plain(text, 'l'))) return true;

  // The same thing over and over is that thing once.
  for (let n = 1; n <= text.length / 2; n++) {
    if (text === text.slice(0, n).repeat(Math.ceil(text.length / n)).slice(0, text.length)) return n < NEW_PASSWORD_MIN || weakness(text.slice(0, n), about);
  }

  const own = personalWords(about);
  /** What the piece text[i..j) is worth as one thing, or null if it is not one. */
  const worth = (piece) => {
    if (own.size && piece.length >= 3) {
      const folded = piece.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
      if (own.has(folded) || own.has(plain(folded, 'i')) || own.has(plain(folded, 'l'))) return OWN;
    }
    if (own.size && FILLER.has(piece)) return 0;
    if (piece.length >= 3 && RUNS.some((r) => r.includes(piece))) return 0;
    if (piece.length >= 3 && piece === piece[0].repeat(piece.length)) return 0;
    if (/^(19|20)\d\d$/.test(piece)) return 0;
    if (piece.length < 4 || piece.length > 13) return null;
    for (const w of [piece, plain(piece, 'i'), plain(piece, 'l')]) {
      if (FIRST_GUESSES.has(w)) return 0;
      if (words.has(w) || words.has([...w].reverse().join(''))) return WORD;
    }
    return null;
  };

  // best[j]: the least the first j characters can be worth, and the words used.
  const each = costs(text);
  const best = [{ cost: 0, used: new Set(), own: false }];
  for (let j = 1; j <= text.length; j++) {
    let least = { cost: best[j - 1].cost + each[j - 1], used: best[j - 1].used, own: best[j - 1].own };
    for (let i = 0; i <= j - 2; i++) {
      const piece = text.slice(i, j);
      const value = worth(piece);
      if (value === null) continue;
      // A word said twice is worth no more than once.
      const cost = best[i].cost + (value === OWN || best[i].used.has(piece) ? 0 : value);
      if (cost <= least.cost) least = { cost, used: value > 0 ? new Set([...best[i].used, piece]) : best[i].used, own: best[i].own || value === OWN };
    }
    best.push(least);
  }
  const all = best[text.length];
  // "The", "my" and "new" count for nothing beside somebody's name. With no
  // name in it the password is judged as anybody's would be.
  if (own.size && !all.own) return weakness(text);
  return all.cost < ENOUGH;
}
