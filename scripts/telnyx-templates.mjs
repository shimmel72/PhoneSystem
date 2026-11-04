#!/usr/bin/env node
/**
 * Refreshes the copy of Telnyx's AI assistant templates the portal offers.
 *
 * Telnyx's "Create new assistant" dialog offers starter templates -- single
 * prompt ("Classic") and conversation workflow -- and its API has no endpoint
 * that lists them: they are data inside Mission Control's own front-end code.
 * So this reads them from there, the way a browser would download them, and
 * writes server/src/services/telnyx-library.json, which the receptionist
 * editor lists (see services/telnyx-library.js).
 *
 * It never runs Telnyx's code. The script parses it (acorn) and reads the
 * template objects out of the syntax tree -- strings, numbers, objects,
 * arrays and the constants they refer to -- so nothing downloaded is ever
 * executed on this host. A value it cannot read that way (a translated
 * string, a computed one) is left out and listed, and a template whose name
 * cannot be read is skipped.
 *
 *   npm install --no-save acorn   # once, if it is not installed
 *   node scripts/telnyx-templates.mjs            # fetch and write
 *   node scripts/telnyx-templates.mjs --dry-run  # fetch and report only
 *
 * Fragile by nature -- it follows Mission Control's build -- and loud about
 * it: if the dialog or the templates cannot be found it says so and writes
 * nothing, and the copy already in the repository keeps working.
 */
import fs from 'node:fs';
import path from 'node:path';

const PORTAL = 'https://portal.telnyx.com';
const OUT = path.join(import.meta.dirname, '..', 'server', 'src', 'services', 'telnyx-library.json');
const dryRun = process.argv.includes('--dry-run');

let acorn;
try {
  acorn = await import('acorn');
} catch {
  console.error('This needs the acorn parser: npm install --no-save acorn');
  process.exit(1);
}

const get = async (url) => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
};

// ------------------------------------------------------- find the code ---

const html = await get(`${PORTAL}/`);
const entry = /src="(\/[^"]+\/assets\/index-[^"]+\.js)"/.exec(html)?.[1];
if (!entry) fail('could not find Mission Control\'s main script on its home page');
const base = entry.replace(/\/[^/]+$/, '/');
const main = await get(PORTAL + entry);
const dialogName = /assets\/(CreateAssistantDialog-[A-Za-z0-9_-]+\.js)/.exec(main)?.[1];
if (!dialogName) fail('could not find the create-assistant dialog in Mission Control\'s code');
const dialog = await get(`${PORTAL}${base}${dialogName}`);

// The templates live in one of the chunks the dialog imports.
let source = null;
for (const chunk of [...new Set([...dialog.matchAll(/from"\.\/([A-Za-z0-9_-]+\.js)"/g)].map((m) => m[1]))]) {
  const text = await get(`${PORTAL}${base}${chunk}`);
  if (text.includes('template_type:"conversation_workflow"')) {
    source = { chunk, text };
    break;
  }
}
if (!source) fail('none of the dialog\'s modules holds the templates any more');

// ------------------------------------------------- read, never execute ---

const UNREAD = Symbol('unread');
const ast = acorn.parse(source.text, { ecmaVersion: 'latest', sourceType: 'module' });
const decls = new Map();
const functions = new Map();
for (const stmt of ast.body) {
  const d = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt;
  if (d?.type === 'VariableDeclaration') {
    for (const v of d.declarations) if (v.id.type === 'Identifier' && v.init) decls.set(v.id.name, v.init);
  } else if (d?.type === 'FunctionDeclaration' && d.id) {
    functions.set(d.id.name, source.text.slice(d.start, d.end));
  }
}

const memo = new Map();
function value(node, depth = 0) {
  if (!node || depth > 60) return UNREAD;
  switch (node.type) {
    case 'Literal':
      return node.regex ? UNREAD : node.value;
    case 'TemplateLiteral': {
      let out = '';
      for (let i = 0; i < node.quasis.length; i++) {
        out += node.quasis[i].value.cooked ?? '';
        if (i < node.expressions.length) {
          const v = value(node.expressions[i], depth + 1);
          if (typeof v !== 'string' && typeof v !== 'number') return UNREAD;
          out += v;
        }
      }
      return out;
    }
    case 'Identifier': {
      if (node.name === 'undefined') return undefined;
      if (memo.has(node.name)) return memo.get(node.name);
      const init = decls.get(node.name);
      if (!init) return UNREAD;
      memo.set(node.name, UNREAD); // a cycle reads as unread
      const v = value(init, depth + 1);
      memo.set(node.name, v);
      return v;
    }
    case 'UnaryExpression': {
      const v = value(node.argument, depth + 1);
      if (v === UNREAD) return UNREAD;
      if (node.operator === '!') return !v;
      if (node.operator === '-') return -v;
      return UNREAD;
    }
    case 'BinaryExpression': {
      if (node.operator !== '+') return UNREAD;
      const a = value(node.left, depth + 1);
      const b = value(node.right, depth + 1);
      return typeof a === 'string' || typeof b === 'string' ? (a === UNREAD || b === UNREAD ? UNREAD : `${a}${b}`) : UNREAD;
    }
    case 'ArrayExpression': {
      const out = [];
      for (const el of node.elements) {
        if (!el) continue;
        if (el.type === 'SpreadElement') {
          const v = value(el.argument, depth + 1);
          if (Array.isArray(v)) out.push(...v);
        } else {
          out.push(value(el, depth + 1));
        }
      }
      return out;
    }
    case 'ObjectExpression': {
      const out = {};
      for (const p of node.properties) {
        if (p.type === 'SpreadElement') {
          const v = value(p.argument, depth + 1);
          if (v && typeof v === 'object' && !Array.isArray(v)) Object.assign(out, v);
          continue;
        }
        if (p.computed || p.kind !== 'init') continue;
        const key = p.key.type === 'Identifier' ? p.key.name : p.key.value;
        out[key] = ['FunctionExpression', 'ArrowFunctionExpression'].includes(p.value.type) ? UNREAD : value(p.value, depth + 1);
      }
      return out;
    }
    case 'CallExpression': {
      // The one helper the templates call: the placeholder webhook address,
      // function d(e){return`https://example.com/${e.replace(/_/g,"-")}`}.
      // Recognised by what it says, not by its minified name.
      const name = node.callee.type === 'Identifier' ? node.callee.name : '';
      const body = functions.get(name) ?? '';
      const arg = node.arguments.length === 1 ? value(node.arguments[0], depth + 1) : UNREAD;
      if (/return`https:\/\/example\.com\/\$\{\w+\.replace\(\/_\/g,"-"\)\}`/.test(body) && typeof arg === 'string') {
        return `https://example.com/${arg.replace(/_/g, '-')}`;
      }
      return UNREAD;
    }
    default:
      return UNREAD;
  }
}

/** The value with every unread part removed, and the paths of what was. */
function clean(v, at = '', missing = []) {
  if (v === UNREAD) {
    missing.push(at || '(whole)');
    return undefined;
  }
  if (Array.isArray(v)) return v.map((x, i) => clean(x, `${at}[${i}]`, missing)).filter((x) => x !== undefined);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      const c = clean(x, at ? `${at}.${k}` : k, missing);
      if (c !== undefined) out[k] = c;
    }
    return out;
  }
  return v;
}

// Every top-level object that is a template, and the defaults every template
// is spread over ({__voice__, transcription, interruption_settings}).
const all = new Map();
let defaults = {};
for (const [name, init] of decls) {
  if (init.type !== 'ObjectExpression') continue;
  const keys = init.properties.filter((p) => p.type === 'Property' && !p.computed).map((p) => p.key.name ?? p.key.value);
  if (keys.includes('template') && keys.includes('name')) all.set(name, init);
  else if (keys.length === 3 && ['__voice__', 'transcription', 'interruption_settings'].every((k) => keys.includes(k))) {
    defaults = value(init);
  }
}
if (!all.size) fail('found the module, but no templates in it');

// The order the dialog shows them in: the arrays that list templates.
const order = [];
for (const [, init] of decls) {
  if (init.type !== 'ArrayExpression') continue;
  const names = init.elements.filter((e) => e?.type === 'Identifier').map((e) => e.name);
  if (names.length && names.every((n) => all.has(n))) order.push(...names);
}
const names = [...new Set([...order, ...all.keys()])];

const templates = [];
const report = [];
for (const name of names) {
  const raw = value(all.get(name));
  const missing = [];
  const t = clean({ ...defaults, ...raw }, '', missing);
  const title = t.template?.name ?? t.name;
  if (typeof title !== 'string' || !title.trim()) {
    report.push(`skipped one whose name is not plain text (${name})`);
    continue;
  }
  if (!t.instructions && !t.conversation_flow) {
    report.push(`skipped "${title}": no instructions or workflow could be read`);
    continue;
  }
  templates.push({ ...t, __unread: missing });
  if (missing.length) report.push(`"${title}": left out ${missing.join(', ')}`);
}

const out = {
  source: `${PORTAL}${base}${source.chunk}`,
  fetched_at: new Date().toISOString(),
  templates,
};

console.log(`Telnyx templates: ${templates.length} read from ${out.source}`);
console.log(`  single prompt: ${templates.filter((t) => t.template_type !== 'conversation_workflow').length}`);
console.log(`  workflow:      ${templates.filter((t) => t.template_type === 'conversation_workflow').length}`);
for (const line of report) console.log(`  note: ${line}`);
if (dryRun) process.exit(0);
fs.writeFileSync(OUT, `${JSON.stringify(out, null, 2)}\n`);
console.log(`  wrote ${OUT}`);

function fail(why) {
  console.error(`Telnyx templates: ${why}. Nothing was written; the copy in the repository is unchanged.`);
  process.exit(1);
}
