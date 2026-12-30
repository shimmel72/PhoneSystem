import express, { Router } from 'express';
import { HttpError } from '../lib/http.js';
import { countHit, usedUp } from '../middleware/throttle.js';
import { MAX_OPERATIONS, ScimError, bareName, parseFilter, readOperations, scimErrorBody } from '../lib/scim-filter.js';
import {
  contextFor, createGroup, createPerson, groupById, groupMatches, groupResource, groupsOf, note, patchPerson, peopleOf,
  personById, personMatches, personResource, prefixOf, removeGroup, removePerson, replacePerson, tokenHolder, writeGroup,
} from '../services/directory.js';
import { directoryOpenFor } from '../lib/platform-settings.js';

/**
 * Where an account's staff directory talks to us: SCIM 2.0 at
 * PUBLIC_BASE_URL/scim/v2, for Microsoft Entra ID and Okta. What it may do,
 * and what it may not, is in services/directory.js.
 *
 * Outside /api, so the portal's sessions, its activity-log catch-all and its
 * gate do not apply: the only thing that opens these routes is a directory
 * token, and the token alone says which account. Every change is written to
 * the activity log explicitly, as the directory.
 *
 * Answers are SCIM's own shapes and media type, errors included, because
 * that is what the directories read: Entra puts a directory that answers
 * otherwise into quarantine and stops sending leavers at all.
 */
export const router = Router();

const SCHEMA = {
  user: 'urn:ietf:params:scim:schemas:core:2.0:User',
  group: 'urn:ietf:params:scim:schemas:core:2.0:Group',
  enterprise: 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User',
  list: 'urn:ietf:params:scim:api:messages:2.0:ListResponse',
};

const base = (req) => {
  const set = String(process.env.PUBLIC_BASE_URL ?? '').replace(/\/$/, '');
  return `${set || `${req.protocol}://${req.get('host')}`}/scim/v2`;
};

const send = (res, status, body) => {
  res.status(status).type('application/scim+json; charset=utf-8');
  return body === undefined ? res.end() : res.send(JSON.stringify(body));
};

// Its own parser: the directories send application/scim+json, which the
// portal's parser leaves alone. The same 1 MB the rest of the server takes.
router.use(express.json({ type: ['application/json', 'application/scim+json'], limit: '1mb' }));

// --------------------------------------------------------------- the token ---

/** Wrong tokens, counted by address and the visible part of the token: Entra's customers share Microsoft's addresses. */
const FAILED = { name: 'scim-failed', limit: 30, windowMs: 60_000 };
const perToken = () => ({ name: 'scim', limit: Math.max(1, Number(process.env.SCIM_RATE_LIMIT) || 1200), windowMs: 60_000 });

router.use((req, res, next) => {
  const header = String(req.headers.authorization ?? '');
  const token = /^Bearer\s+/i.test(header) ? header.replace(/^Bearer\s+/i, '').trim() : '';
  const who = `${req.ip}|${prefixOf(token)}`;
  if (usedUp(FAILED, who)) {
    res.setHeader('Retry-After', '60');
    return next(new ScimError(429, '', 'Too many requests with a token that is not valid. Try again in a minute.'));
  }
  let holder;
  try {
    holder = tokenHolder(token, { ip: req.ip, open: directoryOpenFor });
  } catch (err) {
    countHit(FAILED, who);
    return next(err);
  }
  const { allowed, retryAfter } = countHit(perToken(), `${holder.token.prefix}`);
  if (!allowed) {
    res.setHeader('Retry-After', String(retryAfter));
    return next(new ScimError(429, '', `Too many requests. Try again in ${retryAfter} seconds.`));
  }
  req.scim = contextFor({ ...holder, ip: req.ip });
  // Every answer is noted as a sentence of ours: what was asked, the status,
  // and what was left out. Never the body.
  res.on('finish', () => {
    const target = req.path.replace(/\/[0-9a-f-]{36}$/i, '/:id');
    const ignored = [...req.scim.ignored];
    note(holder.tenant.id, req.method, target, res.statusCode, [req.scimNote, ignored.length ? `Not kept: ${ignored.join(', ')}.` : ''].filter(Boolean).join(' '));
  });
  next();
});

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// --------------------------------------------------------- what we offer ---

router.get('/ServiceProviderConfig', (req, res) =>
  send(res, 200, {
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
    documentationUri: `${base(req).replace(/\/scim\/v2$/, '')}/help/staff-directory`,
    patch: { supported: true },
    bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: 200 },
    changePassword: { supported: false },
    sort: { supported: false },
    etag: { supported: true },
    authenticationSchemes: [
      { type: 'oauthbearertoken', name: 'Bearer token', description: 'The token made on the Staff directory page of the portal.', primary: true },
    ],
    meta: { resourceType: 'ServiceProviderConfig', location: `${base(req)}/ServiceProviderConfig` },
  }));

const resourceTypes = (req) => [
  {
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'],
    id: 'User', name: 'User', endpoint: '/Users', schema: SCHEMA.user,
    schemaExtensions: [{ schema: SCHEMA.enterprise, required: false }],
    meta: { resourceType: 'ResourceType', location: `${base(req)}/ResourceTypes/User` },
  },
  {
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'],
    id: 'Group', name: 'Group', endpoint: '/Groups', schema: SCHEMA.group,
    meta: { resourceType: 'ResourceType', location: `${base(req)}/ResourceTypes/Group` },
  },
];

const listOf = (items) => ({ schemas: [SCHEMA.list], totalResults: items.length, startIndex: 1, itemsPerPage: items.length, Resources: items });

router.get('/ResourceTypes', (req, res) => send(res, 200, listOf(resourceTypes(req))));
router.get('/ResourceTypes/:id', (req, res, next) => {
  const t = resourceTypes(req).find((r) => r.id.toLowerCase() === String(req.params.id).toLowerCase());
  return t ? send(res, 200, t) : next(new ScimError(404, '', 'No such resource type.'));
});

/** Only what is kept: passwords, addresses, phone numbers, photos, managers, roles and entitlements are not. */
const attr = (name, type = 'string', more = {}) => ({
  name, type, multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default', uniqueness: 'none', ...more,
});
const schemas = (req) => [
  {
    id: SCHEMA.user, name: 'User', description: 'A login on the account.',
    attributes: [
      attr('userName', 'string', { required: true, uniqueness: 'server' }),
      attr('name', 'complex', { subAttributes: [attr('formatted'), attr('givenName'), attr('familyName')] }),
      attr('displayName'),
      attr('title'),
      attr('preferredLanguage'),
      attr('locale'),
      attr('timezone'),
      attr('active', 'boolean'),
      attr('emails', 'complex', { multiValued: true, subAttributes: [attr('value'), attr('type'), attr('primary', 'boolean')] }),
      attr('externalId', 'string', { caseExact: true }),
    ],
  },
  { id: SCHEMA.enterprise, name: 'EnterpriseUser', description: 'Work details.', attributes: [attr('department'), attr('employeeNumber')] },
  {
    id: SCHEMA.group, name: 'Group', description: 'A group of people on the account.',
    attributes: [
      attr('displayName', 'string', { required: true }),
      attr('members', 'complex', { multiValued: true, subAttributes: [attr('value', 'string', { mutability: 'immutable' }), attr('display', 'string', { mutability: 'readOnly' })] }),
      attr('externalId', 'string', { caseExact: true }),
    ],
  },
].map((s) => ({ schemas: ['urn:ietf:params:scim:schemas:core:2.0:Schema'], ...s, meta: { resourceType: 'Schema', location: `${base(req)}/Schemas/${s.id}` } }));

router.get('/Schemas', (req, res) => send(res, 200, listOf(schemas(req))));
router.get('/Schemas/:id', (req, res, next) => {
  const s = schemas(req).find((x) => x.id.toLowerCase() === String(req.params.id).toLowerCase());
  return s ? send(res, 200, s) : next(new ScimError(404, '', 'No such schema.'));
});

// ---------------------------------------------------------------- reading ---

/** startIndex from 1, below 1 meaning 1; count 100 by default, 200 at most, 0 for the total alone. Integers, as Okta needs. */
function paging(q) {
  const start = Math.max(1, Math.floor(Number(q.startIndex)) || 1);
  const raw = q.count === undefined ? 100 : Math.floor(Number(q.count));
  const count = Number.isFinite(raw) ? Math.min(200, Math.max(0, raw)) : 100;
  return { start, count };
}

const ALWAYS = new Set(['id', 'schemas', 'meta']);
const ENTERPRISE_ATTRS = new Set(['department', 'employeenumber']);

/** `attributes` and `excludedAttributes`, by their first part and without schema prefixes. */
function project(resource, q) {
  const names = (v) => String(v ?? '').split(',').map((n) => bareName(n.trim()).split('.')[0].split('[')[0]).filter(Boolean);
  const only = names(q.attributes);
  const without = names(q.excludedAttributes);
  if (!only.length && !without.length) return resource;
  const out = {};
  for (const [key, value] of Object.entries(resource)) {
    const k = key === SCHEMA.enterprise ? 'urn:enterprise' : key.toLowerCase();
    if (ALWAYS.has(k)) {
      out[key] = value;
    } else if (k === 'urn:enterprise') {
      const inner = Object.fromEntries(Object.entries(value).filter(([n]) => {
        const name = n.toLowerCase();
        return only.length ? only.includes(name) : !without.includes(name);
      }));
      if (Object.keys(inner).length) out[key] = inner;
    } else if (only.length ? only.includes(k) : !without.includes(k)) {
      out[key] = value;
    }
  }
  if (only.length && only.some((n) => ENTERPRISE_ATTRS.has(n)) && !out[SCHEMA.enterprise]) delete out[SCHEMA.enterprise];
  return out;
}

/** If-Match against the version we hold: 412 when the directory changed something it had not seen. */
function checkVersion(req, version) {
  const want = req.headers['if-match'];
  if (!want || want === '*') return;
  if (!String(want).split(',').map((v) => v.trim()).includes(`W/"${version}"`)) {
    throw new ScimError(412, '', 'The resource has changed since it was read. Read it again.');
  }
}

const withTag = (res, resource) => {
  res.setHeader('ETag', resource.meta.version);
  return resource;
};

// ----------------------------------------------------------------- people ---

router.get('/Users', wrap(async (req, res) => {
  const conditions = parseFilter(req.query.filter, 'user');
  const b = base(req);
  const rows = peopleOf(req.scim.tenant.id).filter((r) => personMatches(r, conditions));
  const { start, count } = paging(req.query);
  // Built only for the page that is sent.
  const shown = count ? rows.slice(start - 1, start - 1 + count).map((r) => project(personResource(r, b), req.query)) : [];
  send(res, 200, { schemas: [SCHEMA.list], totalResults: rows.length, startIndex: start, itemsPerPage: shown.length, Resources: shown });
}));

router.get('/Users/:id', wrap(async (req, res) => {
  const row = personById(req.scim.tenant.id, req.params.id);
  send(res, 200, project(withTag(res, personResource(row, base(req))), req.query));
}));

router.post('/Users', wrap(async (req, res) => {
  const row = await createPerson(req.scim, req.body);
  const resource = withTag(res, personResource(row, base(req)));
  res.setHeader('Location', resource.meta.location);
  req.scimNote = 'Person added.';
  send(res, 201, resource);
}));

router.put('/Users/:id', wrap(async (req, res) => {
  const row = personById(req.scim.tenant.id, req.params.id);
  checkVersion(req, row.version);
  const after = await replacePerson(req.scim, row, req.body);
  send(res, 200, withTag(res, personResource(after, base(req))));
}));

router.patch('/Users/:id', wrap(async (req, res) => {
  const row = personById(req.scim.tenant.id, req.params.id);
  checkVersion(req, row.version);
  const after = await patchPerson(req.scim, row, readOperations(req.body));
  send(res, 200, withTag(res, personResource(after, base(req))));
}));

router.delete('/Users/:id', wrap(async (req, res) => {
  const row = personById(req.scim.tenant.id, req.params.id);
  checkVersion(req, row.version);
  await removePerson(req.scim, row);
  req.scimNote = 'Person switched off and no longer managed by the directory.';
  send(res, 204);
}));

// ----------------------------------------------------------------- groups ---

const withoutMembers = (q) => /(^|,)\s*members\b/i.test(String(q.excludedAttributes ?? '')) ||
  (q.attributes && !/(^|,)\s*members\b/i.test(String(q.attributes)));

router.get('/Groups', wrap(async (req, res) => {
  const conditions = parseFilter(req.query.filter, 'group');
  const b = base(req);
  const all = groupsOf(req.scim.tenant.id).filter((g) => groupMatches(g, conditions));
  const { start, count } = paging(req.query);
  const shown = count ? all.slice(start - 1, start - 1 + count).map((g) => project(groupResource(g, b, { members: !withoutMembers(req.query) }), req.query)) : [];
  send(res, 200, { schemas: [SCHEMA.list], totalResults: all.length, startIndex: start, itemsPerPage: shown.length, Resources: shown });
}));

router.get('/Groups/:id', wrap(async (req, res) => {
  const g = groupById(req.scim.tenant.id, req.params.id);
  send(res, 200, project(withTag(res, groupResource(g, base(req), { members: !withoutMembers(req.query) })), req.query));
}));

router.post('/Groups', wrap(async (req, res) => {
  const g = await createGroup(req.scim, req.body);
  const resource = withTag(res, groupResource(g, base(req)));
  res.setHeader('Location', resource.meta.location);
  send(res, 201, resource);
}));

router.put('/Groups/:id', wrap(async (req, res) => {
  const g = groupById(req.scim.tenant.id, req.params.id);
  checkVersion(req, g.version);
  const after = await writeGroup(req.scim, g, { body: req.body });
  send(res, 200, withTag(res, groupResource(after, base(req))));
}));

// 204, as Entra's documentation shows; the group itself when it was asked for.
router.patch('/Groups/:id', wrap(async (req, res) => {
  const g = groupById(req.scim.tenant.id, req.params.id);
  checkVersion(req, g.version);
  const after = await writeGroup(req.scim, g, { ops: readOperations(req.body) });
  if (req.query.attributes || req.query.excludedAttributes) return send(res, 200, project(withTag(res, groupResource(after, base(req))), req.query));
  res.setHeader('ETag', `W/"${after.version}"`);
  return send(res, 204);
}));

router.delete('/Groups/:id', wrap(async (req, res) => {
  const g = groupById(req.scim.tenant.id, req.params.id);
  checkVersion(req, g.version);
  await removeGroup(req.scim, g);
  send(res, 204);
}));

// Bulk, /Me, /.search and anything else SCIM has that we do not.
router.use((req, res, next) => next(new ScimError(501, '', 'Not supported here.')));

/**
 * Errors, in SCIM's form. Mounted beside the router as well as in it
 * (index.js), so that one raised before it -- the portal's own body parser
 * finding a body too large or not JSON -- is answered the same way.
 */
export function scimErrors(err, req, res, _next) {
  if (err instanceof ScimError) return send(res, err.status, scimErrorBody(err.status, err.scimType, err.detail));
  if (err?.type === 'entity.too.large') return send(res, 413, scimErrorBody(413, 'tooMany', 'The request is larger than 1 MB.'));
  if (err?.type === 'entity.parse.failed') return send(res, 400, scimErrorBody(400, 'invalidSyntax', 'The body is not valid JSON.'));
  if (err instanceof HttpError) return send(res, err.status, scimErrorBody(err.status, '', err.message));
  console.error(`[directory] ${req.method} ${req.path}: ${err?.stack ?? err}`);
  return send(res, 500, scimErrorBody(500, '', 'Something went wrong here. The directory will try again.'));
}
router.use(scimErrors);

export { MAX_OPERATIONS };
