/**
 * Reading what a staff directory sends: its search filters, and the changes
 * in a PATCH.
 *
 * Microsoft Entra ID and Okta both speak SCIM 2.0 (RFC 7643 and 7644), and
 * neither speaks all of it. Entra sends PATCH in two dialects -- an older one
 * whose `value` holds a whole object with no `path`, and a newer one with a
 * path for each change -- and Okta a third way again, with words where
 * booleans belong. Refusing any of those shapes would fail the whole change,
 * `active` included, and a leaver would go on being able to sign in. So the
 * shapes the two vendors document are all read here, into one list of plain
 * operations, and the service applies that list without caring where it came
 * from.
 *
 * A filter is read by a small parser, never a regular expression, and only
 * `eq` joined by `and` is understood: that is all either vendor sends. The
 * values come out as data. Nothing here builds SQL; the people are compared
 * in code, so a quote or a percent sign in a name is only ever a character.
 */

/** A refusal in SCIM's own form. `status` is a number here and a string on the wire. */
export class ScimError extends Error {
  constructor(status, scimType, detail) {
    super(detail);
    this.status = status;
    this.scimType = scimType;
    this.detail = detail;
  }
}

/** The body SCIM expects for an error. */
export const scimErrorBody = (status, scimType, detail) => ({
  schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
  status: String(status),
  ...(scimType ? { scimType } : {}),
  detail,
});

export const MAX_OPERATIONS = 100;

// ------------------------------------------------------------ tokenizing ---

/** The pieces of a filter or a path: words, quoted strings, brackets. */
function tokens(text) {
  const out = [];
  const s = String(text ?? '');
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) {
      i++;
    } else if (c === '[' || c === ']' || c === '(' || c === ')') {
      out.push({ kind: c });
      i++;
    } else if (c === '"') {
      // To the closing quote that is not escaped, then read as JSON so that
      // \" \\ \u0041 mean what they mean there.
      let j = i + 1;
      while (j < s.length && s[j] !== '"') j += s[j] === '\\' ? 2 : 1;
      if (j >= s.length) throw new ScimError(400, 'invalidFilter', 'A quoted value in the filter is not closed.');
      let value;
      try {
        value = JSON.parse(s.slice(i, j + 1));
      } catch {
        throw new ScimError(400, 'invalidFilter', 'A quoted value in the filter is not valid.');
      }
      out.push({ kind: 'string', value });
      i = j + 1;
    } else {
      const m = /^[A-Za-z0-9_.:$-]+/.exec(s.slice(i));
      if (!m) throw new ScimError(400, 'invalidFilter', `The filter has a character that is not understood: ${c}`);
      out.push({ kind: 'word', value: m[0] });
      i += m[0].length;
    }
  }
  return out;
}

/** An attribute name without the schema it may be prefixed with, lower case. */
const URN = /^urn:ietf:params:scim:schemas:(?:core:2\.0:(?:user|group)|extension:enterprise:2\.0:user):/i;
export function bareName(name) {
  const text = String(name ?? '');
  return (URN.test(text) ? text.replace(URN, '') : text).toLowerCase();
}

/** A value after `eq`: a quoted string, true, false, null or a number. */
function valueOf(token) {
  if (!token) throw new ScimError(400, 'invalidFilter', 'The filter ends before its value.');
  if (token.kind === 'string') return token.value;
  if (token.kind === 'word') {
    const w = token.value.toLowerCase();
    if (w === 'true') return true;
    if (w === 'false') return false;
    if (w === 'null') return null;
    if (/^-?\d+(\.\d+)?$/.test(w)) return Number(w);
  }
  throw new ScimError(400, 'invalidFilter', 'A value in the filter must be in double quotes.');
}

const isWord = (t, word) => t?.kind === 'word' && t.value.toLowerCase() === word;

/**
 * A path, from the tokens at `at`: `userName`, `name.givenName`, a full-URN
 * name, `emails[type eq "work"].value`, `members[value eq "x"]`. Answers
 * `{ path, where, next }`: the name in lower case without its schema, the one
 * condition in brackets if any (`{ attr, value }`), and the next token.
 */
function readPath(list, at) {
  const first = list[at];
  if (first?.kind !== 'word') throw new ScimError(400, 'invalidFilter', 'Expected the name of an attribute.');
  let path = bareName(first.value);
  let where = null;
  let next = at + 1;
  if (list[next]?.kind === '[') {
    const attr = list[next + 1];
    if (attr?.kind !== 'word' || !isWord(list[next + 2], 'eq') || list[next + 4]?.kind !== ']') {
      throw new ScimError(400, 'invalidFilter', 'Only one condition with eq is understood inside brackets.');
    }
    where = { attr: bareName(attr.value), value: valueOf(list[next + 3]) };
    next += 5;
    // `.value` after the bracket arrives as a word of its own.
    if (list[next]?.kind === 'word' && list[next].value.startsWith('.')) {
      path = `${path}${list[next].value.toLowerCase()}`;
      next++;
    }
  }
  return { path, where, next };
}

// --------------------------------------------------------------- filters ---

/** What each kind of resource may be searched by. */
export const FILTERABLE = {
  user: ['username', 'externalid', 'id', 'active', 'displayname', 'emails', 'emails.value'],
  group: ['displayname', 'externalid', 'id', 'members', 'members.value'],
};

/**
 * A filter, as a list of conditions that must all hold: `[{ path, where,
 * value }]`. Empty for no filter. Anything else is a 400 the directory can
 * read.
 */
export function parseFilter(text, kind) {
  if (text === undefined || text === null || String(text).trim() === '') return [];
  if (String(text).length > 1000) throw new ScimError(400, 'invalidFilter', 'The filter is too long.');
  const list = tokens(text);
  const out = [];
  let i = 0;
  for (;;) {
    const { path, where, next } = readPath(list, i);
    const canonical = path === 'emails' ? 'emails.value' : path === 'members' ? 'members.value' : path;
    if (!FILTERABLE[kind].includes(path) || (where && !['emails.value', 'members.value'].includes(canonical))) {
      throw new ScimError(400, 'invalidFilter', `Searching by ${path} is not supported.`);
    }
    if (!isWord(list[next], 'eq')) throw new ScimError(400, 'invalidFilter', 'Only the eq operator is supported, joined by and.');
    out.push({ path: canonical, where, value: valueOf(list[next + 1]) });
    i = next + 2;
    if (i >= list.length) break;
    if (!isWord(list[i], 'and')) throw new ScimError(400, 'invalidFilter', 'Only the eq operator is supported, joined by and.');
    i++;
  }
  return out;
}

// ----------------------------------------------------------------- PATCH ---

/** A path given in a PATCH, read the same way as one in a filter. */
export function parsePath(text) {
  const list = tokens(text);
  const { path, where, next } = readPath(list, 0);
  if (next !== list.length) throw new ScimError(400, 'invalidPath', `The path ${String(text).slice(0, 80)} is not understood.`);
  return { path, where };
}

const OPS = new Set(['add', 'replace', 'remove']);
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The schemas whose attributes may arrive nested under the schema's own name. */
const EXTENSION = /^urn:ietf:params:scim:schemas:extension:enterprise:2\.0:user$/i;

/**
 * A PATCH body, as plain operations: `[{ op, path, where, value }]`, with
 * `op` in lower case and `path` without its schema. An operation without a
 * path becomes one per key of its value, so that both of Entra's dialects
 * and Okta's come out the same.
 */
export function readOperations(body) {
  const ops = body?.Operations ?? body?.operations;
  if (!Array.isArray(ops) || !ops.length) {
    throw new ScimError(400, 'invalidSyntax', 'A PATCH needs a list of Operations.');
  }
  if (ops.length > MAX_OPERATIONS) {
    throw new ScimError(400, 'tooMany', `At most ${MAX_OPERATIONS} operations can be sent at once.`);
  }
  const out = [];
  for (const raw of ops) {
    if (!isPlainObject(raw)) throw new ScimError(400, 'invalidSyntax', 'Each operation must be an object.');
    const op = String(raw.op ?? '').toLowerCase();
    if (!OPS.has(op)) throw new ScimError(400, 'invalidSyntax', `The operation ${String(raw.op ?? '').slice(0, 20)} is not add, replace or remove.`);
    if (raw.path !== undefined && raw.path !== null && String(raw.path).trim() !== '') {
      out.push({ op, ...parsePath(raw.path), value: raw.value });
      continue;
    }
    if (op === 'remove') throw new ScimError(400, 'noTarget', 'A remove needs a path.');
    if (!isPlainObject(raw.value)) throw new ScimError(400, 'invalidValue', 'An operation without a path needs an object as its value.');
    for (const [key, value] of Object.entries(raw.value)) {
      if (EXTENSION.test(key) && isPlainObject(value)) {
        for (const [inner, v] of Object.entries(value)) out.push({ op, ...parsePath(inner), value: v });
      } else {
        out.push({ op, ...parsePath(key), value });
      }
    }
    if (out.length > MAX_OPERATIONS * 4) throw new ScimError(400, 'tooMany', 'That PATCH holds too many changes at once.');
  }
  return out;
}

/** A single value that arrived as `[{ "value": x }]`, as some directories send it. */
export function single(value) {
  if (Array.isArray(value) && value.length === 1 && isPlainObject(value[0]) && 'value' in value[0]) return value[0].value;
  return value;
}

/** `active` as the vendors send it: a boolean, or the words true and false in any case. */
export function readActive(value) {
  const v = single(value);
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string' && /^(true|false)$/i.test(v.trim())) return v.trim().toLowerCase() === 'true';
  throw new ScimError(400, 'invalidValue', 'active must be true or false.');
}

/** A text attribute: a string, or a number written as one. Anything else is refused. */
export function readText(value, name, max = 256) {
  const v = single(value);
  if (v === null || v === undefined) return '';
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v !== 'string') throw new ScimError(400, 'invalidValue', `${name} must be text.`);
  // Control characters have no place in a name, and some reach a phone's screen.
  return v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}
