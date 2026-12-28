import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * A stand-in for Telnyx that holds this product to Telnyx's own published
 * description of its API.
 *
 * A stub that accepts whatever it is sent proves only that the code runs. The
 * porting order was written against prose and sent its numbers in a shape the
 * published schema refuses, and every test passed. So this one checks each
 * request -- the path, the query, every field's name, type and allowed values
 * -- against the published document (cut down in fixtures/telnyx-openapi.json,
 * by trim-telnyx-spec.mjs) and answers 422 as Telnyx would. Its own answers
 * are checked the same way, so a test cannot invent a field the real service
 * does not return.
 */

const SPEC = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'fixtures', 'telnyx-openapi.json'), 'utf8'));

const routes = Object.entries(SPEC.operations).map(([key, op]) => {
  const [method, template] = key.split(' ');
  const pattern = new RegExp(`^${template.replace(/[.]/g, '\\.').replace(/\{[^}]+\}/g, '([^/]+)')}$`);
  return { key, method, template, pattern, op, fixed: template.split('/').filter((s) => s && !s.startsWith('{')).length };
});

/** The published operation a request is for, or null. */
export function operationFor(method, pathname) {
  return (
    routes
      .filter((r) => r.method === method && r.pattern.test(pathname))
      // /porting_orders/{id} before anything looser that also matches.
      .sort((a, b) => b.fixed - a.fixed)[0] ?? null
  );
}

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Every property a schema describes, wherever in an allOf it is written. */
function flatten(schema) {
  const props = { ...(schema.properties ?? {}) };
  const required = [...(schema.required ?? [])];
  let open = schema.additionalProperties !== undefined && schema.additionalProperties !== false;
  for (const part of schema.allOf ?? []) {
    const f = flatten(part);
    Object.assign(props, f.props);
    required.push(...f.required);
    open ||= f.open;
  }
  return { props, required, open };
}

/** What is wrong with a value, as a list of sentences. Empty means nothing. */
export function problems(schema, value, at = '', { answer = false, loose = false } = {}) {
  if (!schema || !Object.keys(schema).length) return [];
  const out = [];
  const here = at || 'body';
  for (const [word, branches] of [['anyOf', schema.anyOf], ['oneOf', schema.oneOf]]) {
    if (!branches?.length) continue;
    // A branch beside a list of properties only narrows that list ("and for a
    // sole proprietor, a first name"), so a field it does not mention is not
    // unknown -- the full list is checked below.
    const tried = branches.map((b) => problems(b, value, at, { answer, loose: Boolean(schema.properties) }));
    if (!tried.some((t) => !t.length)) out.push(`${here} matches none of the allowed forms (${word}): ${tried.map((t) => t[0]).join(' / ')}`);
  }
  const types = [schema.type].flat().filter(Boolean);
  if (value === null) {
    if (types.length && !types.includes('null') && !schema.nullable && !(schema.enum ?? []).includes(null)) out.push(`${here} may not be null`);
    return out;
  }
  const actual = typeOf(value);
  if (types.length && !types.some((t) => t === actual || (t === 'integer' && Number.isInteger(value)) || (t === 'number' && actual === 'number'))) {
    out.push(`${here} must be ${types.join(' or ')}, not ${actual}`);
    return out;
  }
  if (schema.enum && !schema.enum.includes(value)) out.push(`${here} must be one of ${schema.enum.join(', ')}, not ${JSON.stringify(value)}`);
  if (actual === 'string') {
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) out.push(`${here} does not match ${schema.pattern}`);
    if (schema.format === 'uuid' && !UUID.test(value)) out.push(`${here} must be a uuid, not ${JSON.stringify(value)}`);
    if (schema.format === 'date-time' && !answer && Number.isNaN(Date.parse(value))) out.push(`${here} must be a date and time`);
    if (['uri', 'url'].includes(schema.format) && !URL.canParse(value)) out.push(`${here} must be a web address`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) out.push(`${here} is longer than ${schema.maxLength}`);
    if (schema.minLength !== undefined && value.length < schema.minLength) out.push(`${here} is shorter than ${schema.minLength}`);
  }
  if (actual === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) out.push(`${here} is below ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) out.push(`${here} is above ${schema.maximum}`);
  }
  if (actual === 'array' && schema.minItems !== undefined && value.length < schema.minItems) out.push(`${here} needs at least ${schema.minItems}`);
  if (actual === 'array' && schema.items) value.forEach((v, i) => out.push(...problems(schema.items, v, `${here}/${i}`, { answer })));
  if (actual === 'object') {
    const { props, required, open } = flatten(schema);
    // What an answer leaves out is this stub being brief, not a fault.
    if (!answer) for (const k of required) if (value[k] === undefined) out.push(`${here}/${k} is required`);
    for (const [k, v] of Object.entries(value)) {
      if (!props[k]) {
        if (Object.keys(props).length && !open && !loose) out.push(`${here}/${k} is not a field Telnyx publishes`);
        continue;
      }
      if (!answer && props[k].readOnly) out.push(`${here}/${k} is read only`);
      out.push(...problems(props[k], v, `${here}/${k}`, { answer }));
    }
  }
  return out;
}

/** The query string, against the published parameters. */
function queryProblems(op, search) {
  const out = [];
  const known = op.parameters.filter((p) => p.in === 'query');
  for (const [name, value] of search) {
    const exact = known.find((p) => p.name === name || p.name === name.replace(/\[\]$/, ''));
    let schema = exact?.schema;
    if (!exact) {
      const [base, ...rest] = name.split(/\[|\]/).filter(Boolean);
      schema = known.find((p) => p.name === base)?.schema;
      for (const key of rest) {
        schema = schema && (flatten(schema).props[key] ?? (schema.oneOf ?? schema.anyOf ?? []).map((s) => flatten(s).props[key]).find(Boolean));
      }
    }
    if (!schema) {
      out.push(`query ${name} is not a parameter Telnyx publishes`);
      continue;
    }
    const s = schema.type === 'array' ? (schema.items ?? {}) : schema;
    const typed =
      ['integer', 'number'].includes(s.type) && value !== '' && !Number.isNaN(Number(value)) ? Number(value)
      : s.type === 'boolean' && /^(true|false)$/.test(value) ? value === 'true'
      : value;
    out.push(...problems(s, typed, `query ${name}`));
  }
  for (const p of known) if (p.required && ![...search.keys()].some((k) => k.split('[')[0] === p.name)) out.push(`query ${p.name} is required`);
  return out;
}

/** Everything wrong with one request, against the published document. */
export function requestProblems({ method, pathname, search = new URLSearchParams(), contentType = '', body, params }) {
  const found = operationFor(method, pathname);
  if (!found) return [`${method} ${pathname} is not an operation Telnyx publishes`];
  const { op, template, pattern } = found;
  const out = queryProblems(op, search);
  const names = [...template.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
  const values = params ?? pathname.match(pattern).slice(1).map(decodeURIComponent);
  names.forEach((n, i) => {
    const p = op.parameters.find((x) => x.in === 'path' && x.name === n);
    if (p?.schema) out.push(...problems(p.schema.type === 'integer' ? {} : p.schema, values[i], `path ${n}`));
  });
  if (op.body) {
    const type = contentType.split(';')[0].trim() || Object.keys(op.body)[0];
    const schema = op.body[type];
    if (!schema) out.push(`${type} is not a content type Telnyx publishes for ${found.key}`);
    else if (body === undefined) {
      if (op.bodyRequired) out.push('a body is required');
    } else out.push(...problems(schema, body));
  } else if (body !== undefined && Object.keys(body ?? {}).length) {
    out.push(`${found.key} takes no body`);
  }
  return out;
}

function multipart(raw, contentType) {
  const boundary = /boundary=(.+)$/.exec(contentType)?.[1];
  const out = {};
  for (const part of raw.toString('latin1').split(`--${boundary}`).slice(1, -1)) {
    const [head, ...rest] = part.split('\r\n\r\n');
    const name = /name="([^"]+)"/.exec(head)?.[1];
    if (name) out[name] = rest.join('\r\n\r\n').replace(/\r\n$/, '');
  }
  return out;
}

/**
 * Starts the stand-in. `handlers` maps an operation, as published ("GET
 * /porting_orders/{id}"), to a function of the request that returns the
 * answer: an object for the published success code, or { status, body }.
 * An operation with no handler answers 404.
 */
export async function startTelnyx(handlers = {}) {
  const requests = [];
  const refused = [];
  const invented = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://telnyx');
    const pathname = url.pathname.replace(/^\/v2(?=\/)/, '');
    const contentType = req.headers['content-type'] ?? '';
    const send = (status, body) => {
      if (Buffer.isBuffer(body)) {
        res.writeHead(status, { 'content-type': 'application/pdf' });
        return res.end(body);
      }
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(body === undefined ? '' : JSON.stringify(body));
    };
    if (!/^Bearer .+/.test(req.headers.authorization ?? '')) return send(401, { errors: [{ code: '10009', title: 'Authentication failed' }] });

    let body;
    if (raw.length) {
      body = contentType.startsWith('multipart/') ? multipart(raw, contentType) : JSON.parse(raw.toString('utf8'));
    }
    const found = operationFor(req.method, pathname);
    const params = found ? pathname.match(found.pattern).slice(1).map(decodeURIComponent) : [];
    const record = { method: req.method, path: pathname, key: found?.key, search: url.searchParams, body, params, contentType };
    requests.push(record);

    const wrong = requestProblems({ method: req.method, pathname, search: url.searchParams, contentType, body, params });
    if (wrong.length) {
      refused.push({ request: `${req.method} ${pathname}`, wrong });
      return send(found ? 422 : 404, { errors: wrong.map((detail) => ({ code: '10015', title: 'Bad Request', detail })) });
    }
    const handler = handlers[found.key];
    if (!handler) return send(404, { errors: [{ code: '10005', title: 'Resource not found' }] });
    const answer = await handler(record);
    if (answer === undefined || answer === null) return send(found.op.success);
    const status = typeof answer.status === 'number' && 'body' in answer ? answer.status : found.op.success;
    const payload = status === answer.status && 'body' in answer ? answer.body : answer;
    if (status < 300 && found.op.response && !Buffer.isBuffer(payload)) {
      const made = problems(found.op.response, payload, 'answer', { answer: true });
      if (made.length) invented.push({ operation: found.key, made });
    }
    send(status, payload);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    base: `http://127.0.0.1:${server.address().port}/v2`,
    requests,
    /** Requests the published document would refuse. */
    refused,
    /** Fields a handler answered with that Telnyx does not publish. */
    invented,
    handlers,
    of: (key) => requests.filter((r) => r.key === key),
    stop: () => new Promise((r) => server.close(r)),
  };
}

export const telnyxError = (status, ...errors) => ({ status, body: { errors } });
export { randomUUID as telnyxId };
