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

let generating = 0;

// C0 controls, DEL, and the three other characters something downstream may
// treat as the end of a line: NEL, LINE SEPARATOR, PARAGRAPH SEPARATOR.
const BREAKS = /[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g;
const EXPRESSION = /\$(?=[{[])/g;

/** A string that is one line and no expression. */
export function inert(value) {
  return value.replace(BREAKS, ' ').replace(EXPRESSION, '$ ');
}

function settle(value) {
  if (typeof value === 'string') return inert(value);
  if (Array.isArray(value)) return value.map(settle);
  // Rows are plain objects. A Buffer (a blob column) is left as it is.
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    for (const key of Object.keys(value)) value[key] = settle(value[key]);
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
 */
const PROSE = new Set([
  'address', 'body', 'certificate', 'comments', 'content', 'csv', 'data', 'description', 'detail', 'document',
  'audio', 'file', 'greeting', 'html', 'instructions', 'key', 'message', 'note', 'notes', 'numbers', 'pem',
  'prompt', 'reason', 'report', 'schema', 'sdp', 'signature', 'template', 'terms', 'text',
]);
const NEVER = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const LINE_BREAK = /[\r\n\u0085\u2028\u2029]/;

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
    for (const [k, v] of Object.entries(value)) textProblems(v, [...path, k], found);
  }
  return found;
}
