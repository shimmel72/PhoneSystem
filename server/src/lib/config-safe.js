/**
 * Nothing a person typed gets to be a line of the switch's configuration.
 *
 * The switch is configured from text the portal generates: a file of
 * endpoints, a file of dialplan, one of mailboxes, one of parking lots. They
 * are made by putting what is in the database into lines, and two things in
 * a value can turn it from data into configuration:
 *
 *   A line break. Asterisk's files are one instruction to a line, so a ring
 *   group called "Sales\n[somebody-elses-context]\nexten => ..." is three
 *   lines, and the second and third are whatever their author wanted them
 *   to be. The names on these rows are free text and several validators
 *   accepted a line break in them.
 *
 *   A dialplan expression. Asterisk evaluates ${FUNCTION(...)} and $[...]
 *   inside an application's arguments when the call reaches that line, and
 *   the functions include fetching a URL, reading its internal database and
 *   running a shell command. A name written into NoOp(...) with "${" in it
 *   is run on every call.
 *
 * Each place a value is written could escape it, and most did (sanitize(),
 * in services/asterisk.js). But "most" is how this was found: nineteen
 * columns reached a file with a line break intact, on paths nobody had
 * thought of as taking user input. So this is the other end of it. While a
 * configuration file is being generated, every string read from the
 * database -- by the generator or by anything it calls -- has its control
 * characters turned to spaces and its "${" and "$[" pulled apart. A value
 * can still be wrong, or ugly; it cannot be a second line, and it cannot be
 * an expression. No stored value legitimately holds either: the generator
 * writes its own expressions, and reads none from a row.
 *
 * It is a property of the read, not of each write, so the next line of
 * dialplan somebody adds is covered without their knowing this exists.
 */

import crypto from 'node:crypto';

let generating = 0;

// C0 controls, DEL, and the three other characters something downstream may
// treat as the end of a line: NEL, LINE SEPARATOR, PARAGRAPH SEPARATOR.
const BREAKS = /[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g;
const EXPRESSION = /\$(?=[{[])/g;

/** A string that is one line and no expression. */
export function inert(value) {
  return value.replace(BREAKS, ' ').replace(EXPRESSION, '$ ');
}

/**
 * Columns that are something to dial, and are written as the *name* of a
 * line of dialplan: `exten => 1001,1,...`.
 *
 * That position is the one place where being a single line is not enough.
 * Everything up to the first comma is the extension and what follows it is
 * the priority and the application, so a number stored as
 * "1001,1,System(...)" is a line that runs a command -- with no line break
 * and no "${" in it -- and one stored as "_X." is a pattern that answers
 * for every number on the account. The portal has never let either be
 * saved (they are validated as digits, or made by the portal itself); this
 * is for a row that arrived some other way -- an import, a restored backup.
 *
 * A value that is what its column holds is passed exactly as it is. One
 * that is not is not repaired: taking the space out of "10 01" would make
 * it 1001, which is somebody else's extension. It becomes a name nothing
 * dials and nothing else has (see undialable), so the row it is on
 * generates as a dead entry instead of as a neighbour's.
 */
const DIALABLE = {
  number: /^[0-9*#]+$/,
  digit: /^[0-9*#]+$/,
  mailbox: /^[0-9*#]+$/,
  e164: /^\+?[0-9]+$/,
  // What the portal mints, and never a leading underscore: that is how the
  // switch spells "this is a pattern".
  sip_username: /^[A-Za-z0-9][A-Za-z0-9_.-]*$/,
};

/**
 * A stand-in for a value that cannot be dialled: letters and digits only,
 * the same for the same value, different for different ones.
 */
function undialable(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
  return `invalid${crypto.createHash('sha256').update(text).digest('hex').slice(0, 10)}`;
}

/** Whether `value` is what the column called `key` holds. Empty is "not set", and is left. */
function dials(value, key) {
  return value === '' || DIALABLE[key].test(value);
}

function settle(value, key) {
  const dialable = Object.hasOwn(DIALABLE, key ?? '');
  if (typeof value === 'string') {
    const text = inert(value);
    return dialable && !dials(text, key) ? undialable(value) : text;
  }
  // A number is one thing. A list or an object where one belongs would be
  // written with String(), and String() of a list puts commas in it.
  if (dialable && value !== null && typeof value === 'object') return undialable(value);
  if (Array.isArray(value)) return value.map((v) => settle(v));
  // Rows are plain objects. A Buffer (a blob column) is left as it is.
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    for (const k of Object.keys(value)) value[k] = settle(value[k], k);
  }
  return value;
}

/**
 * Makes every row read through this database inert while a configuration
 * file is being generated. Installed once, on the statement prototype, so
 * it holds for statements prepared before it and in any module.
 */
export function guardConfigReads(db) {
  const proto = Object.getPrototypeOf(db.prepare('SELECT 1'));
  if (proto.__configGuarded) return;
  for (const method of ['get', 'all']) {
    const read = proto[method];
    proto[method] = function guarded(...args) {
      const rows = read.apply(this, args);
      return generating ? settle(rows) : rows;
    };
  }
  const iterate = proto.iterate;
  proto.iterate = function guarded(...args) {
    const rows = iterate.apply(this, args);
    if (!generating) return rows;
    return (function* inertRows() {
      for (const row of rows) yield settle(row);
    })();
  };
  Object.defineProperty(proto, '__configGuarded', { value: true });
}

/**
 * A value that was decoded from what a row held, rather than read from it.
 *
 * The guard above works on what comes out of the database, and two kinds of
 * column are not yet what they will be when they come out. A list kept as
 * JSON holds a line break as the two characters backslash and n, which is no
 * line break until JSON.parse makes it one -- after the guard has looked.
 * A stored credential is ciphertext until it is decrypted. Both are written
 * into the files: a ring group's members are extensions in the dialplan, a
 * trunk's password is a line of pjsip.conf. So the decoding goes through
 * here, and while a file is being generated what comes back is as inert as
 * a row is.
 */
export function decodedJson(value) {
  return generating ? settle(value) : value;
}

/**
 * A decrypted credential, on one line. Only the line breaks: a password is
 * never written where the switch evaluates anything, and pulling "${" apart
 * in one would make it a different password from the one the phone holds.
 *
 * Only the line breaks means exactly the characters a password is refused
 * for when it is saved (LINE_BREAK, below) and no others. A tab is allowed
 * in a trunk's password, so a tab is written: what was saved and what the
 * switch is given have to be the same password.
 */
export function decodedSecret(value) {
  return generating && typeof value === 'string' ? value.replace(LINE_BREAKS, ' ') : value;
}

/** JSON.parse for a column, for anything a generator might call. */
export function storedJson(text) {
  return decodedJson(JSON.parse(text));
}

/**
 * A stored list of extension numbers -- a group's members -- as the numbers
 * in it, and nothing else.
 *
 * That it parsed says nothing about what it is. A list of numbers can come
 * back as an object, as a list with a list inside it (which String() writes
 * with a comma), or with a member that is a sentence. So: a list, or
 * nothing; of strings and whole numbers that are numbers to dial, as they
 * were stored -- 0101 keeps its zero -- and every other entry left out,
 * which is what an entry that names no extension amounted to anyway.
 */
export function storedNumbers(text) {
  let list;
  try {
    list = JSON.parse(text || '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  return list
    .filter((m) => typeof m === 'string' || Number.isSafeInteger(m))
    .map(String)
    .filter((m) => m !== '' && DIALABLE.number.test(m));
}

/**
 * Marks a function as one that generates configuration. The generators are
 * synchronous, which is what makes a counter enough: nothing else runs
 * between the first read and the last.
 */
export function whileGenerating(fn) {
  return function generator(...args) {
    generating += 1;
    try {
      return fn.apply(this, args);
    } finally {
      generating -= 1;
    }
  };
}

/**
 * Line breaks and control characters in a request, for lib/http.js.
 *
 * The guard above is what makes the configuration safe. This is the half a
 * person sees: a name with a line break in it is refused where it is typed,
 * with the field named, rather than stored and quietly flattened later.
 *
 * A control character other than a tab or a line break is never text. A
 * line break is, in the few fields that are prose -- a note, a prompt, a
 * template, an address -- and those are named here. Everything else is one
 * line.
 *
 * Two things are outside it altogether. An opaque payload (OPAQUE, below) is
 * not looked into. And a sign-in password is whatever its owner typed: it is
 * hashed, never written anywhere, and one that was valid yesterday has to
 * sign in today -- see `signInPassword` in lib/http.js, which is asked for by
 * name where a password is taken, because "password" is also what a trunk
 * calls the line it writes into pjsip.conf.
 */
const PROSE = new Set([
  'address', 'body', 'certificate', 'comments', 'content', 'csv', 'data', 'description', 'detail', 'document',
  'audio', 'file', 'greeting', 'html', 'instructions', 'key', 'message', 'note', 'notes', 'numbers', 'pem',
  'prompt', 'reason', 'remittance', 'schema', 'sdp', 'signature', 'template', 'terms', 'text',
]);
// A payload nobody here reads the inside of: kept whole, as a string, for a
// person to look at later. A handset's account of a failed wake is a stack
// trace, and a stack trace is lines.
const OPAQUE = new Set(['report']);
const NEVER = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const LINE_BREAK = /[\r\n\u0085\u2028\u2029]/;
const LINE_BREAKS = new RegExp(`${LINE_BREAK.source}+`, 'g');

/** { path: message } for every string in `value` that is not what its field allows. */
export function textProblems(value, path = [], found = {}) {
  if (typeof value === 'string') {
    // The nearest name, past any array index: tags[2] is judged as "tags".
    const field = [...path].reverse().find((p) => typeof p === 'string') ?? '';
    const where = path.join('.') || 'value';
    if (NEVER.test(value)) found[where] = 'Contains a character that cannot be used here';
    else if (LINE_BREAK.test(value) && !PROSE.has(field)) found[where] = 'Cannot contain a line break';
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => textProblems(v, [...path, i], found));
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (!OPAQUE.has(k)) textProblems(v, [...path, k], found);
    }
  }
  return found;
}
