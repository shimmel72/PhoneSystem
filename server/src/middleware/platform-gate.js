import { HttpError } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { decisionFor, fieldRefused, isLimitedRole, routeName, withoutSecrets } from '../lib/platform-policy.js';

/**
 * Holds Support, Billing and Read-only staff to lib/platform-policy.js.
 *
 * Mounted once, in front of every signed-in route and before the tenancy
 * scope. A limited role means nothing to the rest of the server: RANK,
 * CAPABILITIES and the scope do not know the names, so a request that got
 * past here some other way would be refused everything. Only a request the
 * table allows is given the platform's own standing, for that one request, so
 * that the checks inside each route need no knowledge of these roles.
 *
 * Everybody else walks straight through and nothing about their request is
 * touched.
 */
export const REFUSED = 'Your role cannot do this. Ask a full administrator.';

export function platformGate(router) {
  return (req, res, next) => {
    if (!isLimitedRole(req.user?.role)) return next();
    // Staff of the platform and of nobody else. The three are never given to
    // a customer's login or a reseller's, and a row that says otherwise is
    // not one to trust.
    if (!req.user.is_staff || req.user.reseller_id != null) return next(new HttpError(403, REFUSED));

    const name = routeFor(router, req.method, req.path);
    // No such page: the same 404 as anybody gets, still with no standing.
    if (name === null) return next();
    const decision = decisionFor(name, req.user.role);
    if (!decision) return next(new HttpError(403, REFUSED));
    const field = fieldRefused(decision, req.body);
    if (field) {
      return next(new HttpError(403, `Your role cannot set "${field}" here. Ask a full administrator.`, { [field]: 'Not for your role' }));
    }

    req.user = { ...req.user, role: 'super_admin', platform_role: req.user.role };
    holdAnswer(res, decision);
    if (decision.logged) logRead(req, res, decision);
    next();
  };
}

/**
 * The name of the route a request will reach, or null where there is none.
 *
 * Asked of the running router with the patterns Express itself compiled, in
 * the order Express would try them, so the two cannot come to different
 * answers about an odd address: a capital letter, a trailing slash, `/export`
 * under `/:id`. A path somebody spelled out a second time here would drift.
 */
export function routeFor(router, method, path) {
  const wanted = method === 'HEAD' ? 'GET' : method;
  const found = search(router.stack, wanted, path || '/', '/api');
  if (found) return found.name;
  // There is an address but not that method on it: nothing answers it, and
  // nothing here needs to say so differently from any other unknown page.
  return null;
}

function search(stack, method, path, base) {
  for (const layer of stack) {
    if (layer.route) {
      if (!matches(layer, path)) continue;
      const { methods } = layer.route;
      if (!methods[method.toLowerCase()] && !methods._all) continue;
      return { name: routeName(methods._all ? 'ALL' : method, base + layer.route.path) };
    }
    if (!layer.handle?.stack) continue;
    const hit = layer.regexp.fast_slash ? '' : layer.regexp.exec(path)?.[0];
    if (hit === undefined) continue;
    const rest = path.slice(hit.length);
    // Express will not mount /user on /users either.
    if (rest && !/^[/.]/.test(rest)) continue;
    const found = search(layer.handle.stack, method, rest.startsWith('/') ? rest : `/${rest}`, base + mountPath(layer));
    if (found) return found;
  }
  return null;
}

const matches = (layer, path) => layer.regexp.fast_star || layer.regexp.fast_slash || layer.regexp.exec(path) !== null;

/** `/tenants`, back out of the pattern Express made of it. */
export const mountPath = (layer) =>
  layer.regexp.fast_slash
    ? ''
    : layer.regexp.source.replace(/^\^/, '').replace('\\/?(?=\\/|$)', '').replace(/\\(.)/g, '$1');

/**
 * Nothing leaves but JSON with its secrets taken out, or a file from a route
 * that is listed for files. Written around the answer rather than in each
 * route, so a column added to a table next year is held back by its name
 * without anybody remembering these roles.
 */
function holdAnswer(res, decision) {
  const json = res.json.bind(res);
  let cleaned = false;
  res.json = (body) => {
    cleaned = true;
    const { value, removed } = withoutSecrets(body, decision.hidden);
    const marked = removed && value && typeof value === 'object' && !Array.isArray(value) ? { ...value, redacted: true } : value;
    return json(marked);
  };
  if (decision.file) return;

  const { write, end, writeHead } = res;
  let refused = null;
  const looked = (status = res.statusCode) => {
    if (refused !== null || res.headersSent) return;
    refused = !cleaned && status >= 200 && status < 300 && status !== 204;
  };
  const say = () => {
    for (const header of res.getHeaderNames()) {
      if (/^(content-|etag$|last-modified$|accept-ranges$)/i.test(header)) res.removeHeader(header);
    }
    const text = JSON.stringify({ error: REFUSED });
    res.statusCode = 403;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('content-length', Buffer.byteLength(text));
    writeHead.call(res, 403);
    return end.call(res, text);
  };
  res.writeHead = (status, ...rest) => {
    looked(status);
    return refused ? res : writeHead.call(res, status, ...rest);
  };
  res.write = (...args) => {
    looked();
    return refused ? true : write.apply(res, args);
  };
  res.end = (...args) => {
    looked();
    if (!refused) return end.apply(res, args);
    return res.headersSent ? res : say();
  };
}

/**
 * One line in the activity log for a page that was opened, once it has been
 * answered. Filed with the platform and not under the account: its own
 * administrators read what is, and are not asked to follow our support work.
 */
function logRead(req, res, decision) {
  // Before the route runs, because routers change req.url as they go.
  const path = req.originalUrl.split('?')[0];
  const asked = Object.fromEntries(
    Object.entries(req.query ?? {}).filter(([, v]) => typeof v === 'string' && v !== '').map(([k, v]) => [k, v.slice(0, 80)]),
  );
  res.on('finish', () => {
    if (res.statusCode >= 400) return;
    audit(req, { action: 'private.viewed', entity: 'page', detail: { page: path, ...asked } });
  });
}
