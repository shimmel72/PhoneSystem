/**
 * Reading a configuration file the way the phone that fetched it would.
 *
 * Six makes, seven dialects, and no two agree on what a comment is, whether
 * case matters, or which of two settings with the same name counts. A check
 * that read them all with one forgiving parser would pass files a phone
 * throws away, so each dialect has its own reader and each is as strict as the
 * maker says its phone is.
 *
 *   readPhoneFile(dialect, text, { model })
 *     -> { dialect, ok, errors, settings, includes, declared_mac }
 *
 *   ok         false when the phone would refuse the whole document
 *   errors     [{ line, message }] in words
 *   settings   every setting in the order written:
 *              { name, value, line, index?, attributes? }
 *   includes   other files the document sends the phone to fetch
 *
 *   effective(read) -> Map(name -> setting)   after duplicates are resolved
 *   duplicates(read) -> settings written twice with different values
 *
 * Nothing here knows what a setting means; see lib/phone-state.js for that and
 * data/phone-parameters.js for which names are real.
 */

/** Which of two settings of the same name the phone keeps, and who says so. */
const DUPLICATE_RULE = {
  // Polycom's administrator guide: "If the same parameter is included in more
  // than one file or more than once in the same file, the phone uses the first
  // (left) parameter."
  polycom: { keep: 'first', documented: true },
  // Yealink documents the order between files -- a file downloaded later
  // overrides an earlier one -- and says nothing of two lines in one. The rest
  // say nothing at all. Read as the last one, and reported as not known.
  default: { keep: 'last', documented: false },
};
export const duplicateRule = (dialect) => DUPLICATE_RULE[dialect] ?? DUPLICATE_RULE.default;

/* ------------------------------------------------------------------ XML -- */

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const NAME = /^[A-Za-z_:][\w:.-]*/;

class XmlError extends Error {}

/**
 * A strict reading of an XML document, or the first thing wrong with it.
 *
 * Strict on purpose. A phone that meets one unescaped ampersand in a display
 * name drops the document and keeps its old settings, and says so nowhere.
 * Covers what a configuration file uses -- elements, attributes, comments, the
 * declaration, CDATA, the five named entities and numeric ones -- and refuses a
 * DOCTYPE, which no maker's file has and which a phone has no use for.
 *
 * @returns {{ root: object|null, error: {line: number, message: string}|null }}
 */
export function parseXml(source) {
  const text = String(source ?? '').replace(/^\uFEFF/, '');
  let at = 0;
  const lineAt = (i) => text.slice(0, i).split('\n').length;
  const fail = (message, where = at) => {
    const err = new XmlError(message);
    err.line = lineAt(where);
    throw err;
  };
  const decode = (raw, where) =>
    raw.replace(/&([^;\s<&]*)(;?)/g, (whole, name, end) => {
      if (!end) fail('An "&" that is not written as "&amp;"', where);
      const number = /^#(?:x([0-9a-f]+)|(\d+))$/i.exec(name);
      if (number) {
        const code = number[1] ? parseInt(number[1], 16) : Number(number[2]);
        if (!code || code > 0x10ffff) fail(`"${whole}" is not a character`, where);
        return String.fromCodePoint(code);
      }
      if (!(name in ENTITIES)) fail(`"${whole}" is not an entity XML knows`, where);
      return ENTITIES[name];
    });
  const spaces = () => {
    const m = /^\s+/.exec(text.slice(at, at + 4096));
    if (m) at += m[0].length;
    return Boolean(m);
  };

  let root = null;
  const stack = [];
  try {
    // eslint-disable-next-line no-control-regex
    const control = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.exec(text);
    if (control) fail('A control character, which XML does not allow', control.index);
    if (/^\s+<\?xml/.test(text)) fail('The <?xml …?> line has to be the very first thing in the file', 0);

    while (at < text.length) {
      const here = at;
      if (text[at] !== '<') {
        const next = text.indexOf('<', at);
        const run = text.slice(at, next === -1 ? text.length : next);
        const top = stack.at(-1);
        if (!top && run.trim()) fail(`Text outside the ${root ? 'last' : 'first'} element`);
        if (run.includes(']]>')) fail('"]]>" in the middle of text');
        if (top) top.text += decode(run, here);
        at += run.length;
        continue;
      }
      if (text.startsWith('<!--', at)) {
        const end = text.indexOf('--', at + 4);
        if (end === -1) fail('A comment that is never closed');
        // The rule nobody remembers: two hyphens end a comment, wherever they are.
        if (text[end + 2] !== '>') fail('Two hyphens together inside a comment, which XML does not allow', end);
        at = end + 3;
      } else if (text.startsWith('<![CDATA[', at)) {
        const end = text.indexOf(']]>', at);
        if (end === -1 || !stack.length) fail('A CDATA section out of place');
        stack.at(-1).text += text.slice(at + 9, end);
        at = end + 3;
      } else if (text.startsWith('<?', at)) {
        const end = text.indexOf('?>', at);
        if (end === -1) fail('A "<?" that is never closed');
        if (/^<\?xml\s/i.test(text.slice(at, at + 6)) && at !== 0) fail('A second <?xml …?> line');
        at = end + 2;
      } else if (text.startsWith('<!', at)) {
        fail('A DOCTYPE, which has no place in a configuration file');
      } else if (text.startsWith('</', at)) {
        at += 2;
        const name = NAME.exec(text.slice(at, at + 200))?.[0] ?? '';
        at += name.length;
        spaces();
        if (text[at] !== '>') fail(`The closing tag </${name}> is not finished`, here);
        at += 1;
        const open = stack.pop();
        if (!open) fail(`</${name}> closes nothing`, here);
        if (open.name !== name) fail(`</${name}> where </${open.name}> was expected (opened on line ${open.line})`, here);
      } else {
        at += 1;
        const name = NAME.exec(text.slice(at, at + 200))?.[0];
        if (!name) fail('A "<" that is not written as "&lt;"', here);
        at += name.length;
        const node = { name, attributes: [], children: [], text: '', line: lineAt(here) };
        for (;;) {
          const gap = spaces();
          if (at >= text.length) fail(`<${name}> is never finished`, here);
          if (text[at] === '>') { at += 1; break; }
          if (text.startsWith('/>', at)) { at += 2; node.closed = true; break; }
          // Digits are allowed after the first letter, which Polycom relies on
          // (lcl.datetime.time.24HourClock).
          const attr = NAME.exec(text.slice(at, at + 400))?.[0];
          if (!attr || !gap) fail(`Something in <${name}> that is not an attribute`);
          const where = at;
          at += attr.length;
          spaces();
          if (text[at] !== '=') fail(`${attr} has no value`, where);
          at += 1;
          spaces();
          const quote = text[at];
          if (quote !== '"' && quote !== "'") fail(`The value of ${attr} is not in quotes`, where);
          const end = text.indexOf(quote, at + 1);
          if (end === -1) fail(`The value of ${attr} is never closed`, where);
          const raw = text.slice(at + 1, end);
          if (raw.includes('<')) fail(`The value of ${attr} has a "<" in it, or is missing its closing quote`, where);
          at = end + 1;
          if (node.attributes.some((a) => a.name === attr)) {
            // Not well formed, so the parser stops here whatever the maker's
            // own rule about repeated settings is.
            fail(`${attr} is written twice in <${name}>, which XML does not allow`, where);
          }
          node.attributes.push({ name: attr, value: decode(raw, where), line: lineAt(where) });
        }
        const parent = stack.at(-1);
        if (parent) parent.children.push(node);
        else if (root) fail(`A second top-level element, <${name}>`, here);
        else root = node;
        if (!node.closed) stack.push(node);
      }
    }
    if (stack.length) fail(`<${stack.at(-1).name}>, opened on line ${stack.at(-1).line}, is never closed`, text.length);
    if (!root) fail('There is no element in it at all', 0);
  } catch (err) {
    if (!(err instanceof XmlError)) throw err;
    return { root: null, error: { line: err.line, message: err.message } };
  }
  return { root, error: null };
}

const attribute = (node, name) => node.attributes.find((a) => a.name === name)?.value;

/* ------------------------------------------------------------- dialects -- */

const result = (dialect, over = {}) => ({
  dialect, ok: true, errors: [], settings: [], includes: [], declared_mac: null, ...over,
});

/**
 * Yealink: one "name = value" a line.
 *
 * The first line has to be `#!version:1.0.0.1`, verbatim, or the phone does not
 * take the document for a configuration file. A line starting with # is a
 * comment; there is no such thing as a comment after a value, so one written
 * there becomes part of it. `[T46S,T48S]name = value` is for those models only.
 */
function readYealink(text, { model } = {}) {
  const out = result('yealink');
  const lines = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines[0].trim() !== '#!version:1.0.0.1') {
    out.ok = false;
    out.errors.push({ line: 1, message: 'The first line has to be "#!version:1.0.0.1", exactly. Without it the phone does not read the file.' });
  }
  const mine = String(model?.name ?? '').toUpperCase().replace(/^SIP-/, '');
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const include = /^include:config\s*<\s*"?([^">]+)"?\s*>/.exec(line);
    if (include) {
      out.includes.push(include[1].trim());
      return;
    }
    const setting = /^(?:\[([^\]]*)\])?\s*([^\s=]+)\s*=(.*)$/.exec(line);
    if (!setting) {
      out.errors.push({ line: i + 1, message: 'This is neither a comment nor "name = value", so the phone skips it.' });
      return;
    }
    const [, only, name, value] = setting;
    if (only && mine && !only.toUpperCase().split(',').map((m) => m.trim()).includes(mine)) return;
    out.settings.push({ name, value: value.trim(), line: i + 1 });
  });
  return out;
}

const badXml = (dialect, error) => result(dialect, { ok: false, errors: [error] });
const wrongRoot = (dialect, root, wanted) =>
  badXml(dialect, { line: root.line, message: `The file opens with <${root.name}>, and this phone reads <${wanted}>.` });

/**
 * Polycom: every setting is an attribute, on whatever element it likes.
 *
 * `<ALL a="1" b="2"/>` and the same attributes spread over nested elements are
 * the same file. A master file is a different document with the same extension
 * and is read here as what it is: a list of names to fetch.
 */
function readPolycom(text) {
  const { root, error } = parseXml(text);
  if (error) return badXml('polycom', error);
  const out = result('polycom');
  if (root.name === 'APPLICATION') {
    out.master = true;
    out.includes = String(attribute(root, 'CONFIG_FILES') ?? '').split(',').map((f) => f.trim()).filter(Boolean);
    return out;
  }
  const walk = (node) => {
    for (const a of node.attributes) out.settings.push({ name: a.name, value: a.value, line: a.line });
    node.children.forEach(walk);
  };
  walk(root);
  if (!out.settings.length) {
    out.errors.push({ line: root.line, message: 'There is no setting in it: a Polycom reads attributes, and nothing here has one.' });
  }
  return out;
}

/** Grandstream: <gs_provision><config><P47>…</P47></config></gs_provision>. */
function readGrandstream(text) {
  const { root, error } = parseXml(text);
  if (error) return badXml('grandstream', error);
  if (root.name !== 'gs_provision') return wrongRoot('grandstream', root, 'gs_provision');
  const out = result('grandstream');
  const mac = root.children.find((c) => c.name === 'mac');
  if (mac) out.declared_mac = mac.text.trim().toLowerCase();
  const configs = root.children.filter((c) => c.name === 'config');
  if (!configs.length) {
    out.ok = false;
    out.errors.push({ line: root.line, message: 'There is no <config> inside <gs_provision>, so there are no settings to read.' });
  }
  for (const node of configs.flatMap((c) => c.children)) {
    out.settings.push({ name: node.name, value: node.text.trim(), line: node.line });
  }
  return out;
}

/**
 * Fanvil, both dialects: settings by where they sit.
 *
 * Named by path, with a list's index in brackets -- `sip.line[1].PhoneNumber` --
 * because the same element name means a different setting in a different place.
 * The older dialect numbers its lines with a child <ID>SIP1</ID> instead.
 */
function readFanvil(dialect, rootName) {
  return (text) => {
    const { root, error } = parseXml(text);
    if (error) return badXml(dialect, error);
    if (root.name !== rootName) return wrongRoot(dialect, root, rootName);
    const out = result(dialect);
    const walk = (node, path) => {
      const id = node.children.find((c) => c.name === 'ID')?.text.trim().replace(/^SIP/i, '');
      const index = attribute(node, 'index') ?? (id || undefined);
      const here = [...path, index === undefined ? node.name : `${node.name}[${index}]`];
      if (node.children.length) {
        for (const child of node.children) if (child.name !== 'ID') walk(child, here);
      } else {
        out.settings.push({ name: here.join('.'), value: node.text.trim(), line: node.line });
      }
    };
    for (const child of root.children) walk(child, []);
    return out;
  };
}

/**
 * Snom: <settings><phone-settings>, each setting an element with idx and perm.
 *
 * Function keys may sit in <functionKeys> (or <function-keys>) beside it, and
 * carry their label and context as attributes.
 */
function readSnom(text) {
  const { root, error } = parseXml(text);
  if (error) return badXml('snom', error);
  if (!['settings', 'phone-settings'].includes(root.name)) return wrongRoot('snom', root, 'settings');
  const out = result('snom');
  const groups = root.name === 'phone-settings'
    ? [root]
    : root.children.filter((c) => ['phone-settings', 'functionKeys', 'function-keys'].includes(c.name));
  for (const node of groups.flatMap((g) => g.children)) {
    const idx = attribute(node, 'idx');
    out.settings.push({
      name: idx === undefined ? node.name : `${node.name}[${idx}]`,
      value: node.text.trim(),
      line: node.line,
      attributes: Object.fromEntries(node.attributes.map((a) => [a.name, a.value])),
    });
  }
  return out;
}

/** Cisco multiplatform: <flat-profile>, one element a setting, case and all. */
function readCisco(text) {
  const { root, error } = parseXml(text);
  if (error) return badXml('cisco', error);
  // The provisioning guide shows both: a profile on its own, and one inside
  // the <device> a phone exports.
  const profile = root.name === 'device' ? root.children.find((c) => c.name === 'flat-profile') : root;
  if (profile?.name !== 'flat-profile') return wrongRoot('cisco', root, 'flat-profile');
  const out = result('cisco');
  for (const node of profile.children) {
    out.settings.push({
      name: node.name,
      value: node.text.trim(),
      line: node.line,
      attributes: Object.fromEntries(node.attributes.map((a) => [a.name, a.value])),
    });
  }
  return out;
}

const READERS = {
  yealink: readYealink,
  polycom: readPolycom,
  grandstream: readGrandstream,
  fanvil: readFanvil('fanvil', 'sysConf'),
  'fanvil-legacy': readFanvil('fanvil-legacy', 'VOIP_CONFIG_FILE'),
  snom: readSnom,
  cisco: readCisco,
};

export const DIALECTS = Object.keys(READERS);

export function readPhoneFile(dialect, text, options = {}) {
  const reader = READERS[dialect];
  if (!reader) throw new Error(`No reader for the "${dialect}" dialect. There is one for ${DIALECTS.join(', ')}.`);
  return reader(text, options);
}

/** The settings as the phone keeps them, one per name. */
export function effective(read) {
  const { keep } = duplicateRule(read.dialect);
  const out = new Map();
  for (const s of read.settings) if (keep === 'last' || !out.has(s.name)) out.set(s.name, s);
  return out;
}

/** Settings written more than once with different values. The same value twice harms nothing. */
export function duplicates(read) {
  const seen = new Map();
  for (const s of read.settings) seen.set(s.name, [...(seen.get(s.name) ?? []), s]);
  return [...seen.values()].filter((list) => new Set(list.map((s) => s.value)).size > 1);
}
