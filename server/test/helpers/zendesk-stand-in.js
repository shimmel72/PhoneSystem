import http from 'node:http';

/**
 * Zendesk, as far as this portal knows it, on this machine: the page where a
 * client is approved, the tokens, users, their search and tickets.
 *
 * Written from Zendesk's own description (developer.zendesk.com: OAuth tokens
 * for grant types, users, search, tickets). Nothing in the suite is ever sent
 * to Zendesk itself.
 *
 * As there, a refresh token works once, a customer can approve a client as well
 * as an agent, a second telephone number is not on the user but beside them,
 * and nothing that was just made is found by searching. What was asked of any
 * other address than theirs is in `strays`.
 */
export async function zendeskStandIn({ clientId = 'zdg-portal', clientSecret = 'zen-client-secret', place = 'acme' } = {}) {
  let serial = 0;
  const codes = new Map();
  const s = {
    clientId, clientSecret, place,
    /** Every request: { method, path, query, body, auth }. */
    got: [], strays: [],
    /** What to answer next: { on: regex of the path, status, body, headers, silent, lost, wait, deny }. */
    next: [],
    refresh: new Set(), access: new Map(), renewed: 0,
    /** Whose key it is that was approved. */
    me: { id: 900, name: 'Ada Min', email: 'admin@acme.example', role: 'admin' },
    agents: [{ id: 901, name: 'Dana Reeves', email: 'dana@acme.example', role: 'agent', role_type: 0, active: true }],
    users: [], identities: [], tickets: [],
    slowSearch: false,
  };
  const digits = (n) => String(n ?? '').replace(/\D/g, '');
  const give = () => {
    const [access, refresh] = [`zen-access-${(serial += 1)}`, `zen-refresh-${serial}`];
    s.refresh.add(refresh);
    s.access.set(access, refresh);
    return { access_token: access, refresh_token: refresh, token_type: 'bearer', scope: 'x', expires_in: 172800, refresh_token_expires_in: 7776000 };
  };
  function token(body) {
    if (body.client_id !== clientId || body.client_secret !== clientSecret) return [401, { error: 'invalid_client' }];
    if (body.scope !== 'users:read users:write tickets:read tickets:write' || body.expires_in > 172800 || body.refresh_token_expires_in > 7776000) return [400, { error: 'invalid_scope' }];
    if (body.grant_type === 'authorization_code') {
      const good = codes.get(body.code) === body.redirect_uri;
      codes.delete(body.code);
      return good ? [201, give()] : [400, { error: 'invalid_grant' }];
    }
    if (body.grant_type !== 'refresh_token' || !s.refresh.delete(body.refresh_token)) return [400, { error: 'invalid_grant' }];
    s.renewed += 1;
    return [200, give()];
  }
  const invalid = (field) => [422, { error: 'RecordInvalid', description: 'Record validation errors', details: { [field]: [{ description: 'is invalid' }] } }];
  function api(req, path, query, body) {
    const key = String(req.headers.authorization).replace('Bearer ', '');
    if (!s.access.has(key)) return [401, { error: 'invalid_token', error_description: 'The access token provided is expired, revoked, malformed or invalid.' }];
    const what = `${req.method} ${path}`;
    if (what === 'DELETE /api/v2/oauth/tokens/current') {
      s.refresh.delete(s.access.get(key));
      s.access.delete(key);
      return [204, ''];
    }
    if (what === 'GET /api/v2/users/me') return [200, { user: s.me }];
    if (what === 'GET /api/v2/users/search') {
      const [, asked] = /^role:end-user phone:\*(\d+)$/.exec(query.get('query')) ?? [];
      if (!asked) return [400, { error: 'invalid' }];
      const has = (n) => digits(n).includes(asked);
      const users = s.slowSearch ? [] : s.users.filter((u) => has(u.phone) || s.identities.some((i) => i.user_id === u.id && has(i.value)));
      return [200, { users, count: users.length, ...(query.get('include') === 'identities' && { identities: s.identities.filter((i) => users.some((u) => u.id === i.user_id)) }) }];
    }
    if (what === 'GET /api/v2/users') {
      if (query.getAll('role[]').join() !== 'agent,admin') return [400, { error: 'invalid' }];
      const from = Number(query.get('page[after]') || 0);
      const to = from + Number(query.get('page[size]') || 100);
      return [200, { users: s.agents.slice(from, to), meta: { has_more: s.agents.length > to, after_cursor: s.agents.length > to ? String(to) : null } }];
    }
    if (what === 'POST /api/v2/users') {
      if (!body.user?.name) return invalid('name');
      const made = { id: 5000 + (serial += 1), active: true, ...body.user };
      s.users.push(made);
      return [201, { user: made }];
    }
    if (what === 'GET /api/v2/tickets') return [200, { tickets: s.tickets.filter((t) => t.external_id === query.get('external_id')) }];
    if (what === 'POST /api/v2/tickets') {
      const t = body.ticket ?? {};
      if (!t.comment?.html_body) return invalid('comment');
      if (t.requester_id !== undefined && !s.users.some((u) => u.id === t.requester_id)) return invalid('requester');
      if (t.assignee_id !== undefined && !s.agents.some((a) => a.id === t.assignee_id && a.active && ![1, 3].includes(a.role_type))) return invalid('assignee');
      const made = { id: 100 + (serial += 1), ...t };
      s.tickets.push(made);
      return [201, { ticket: { id: made.id } }];
    }
    return [404, { error: 'InvalidEndpoint' }];
  }
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', async () => {
      const url = new URL(req.url, 'http://x');
      const [, host, path] = /^\/([^/]+)(\/.*)$/.exec(url.pathname) ?? [];
      const answer = (status, body, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(status === 204 ? undefined : typeof body === 'string' ? body : JSON.stringify(body));
      if (host !== `${s.place}.zendesk.com`) {
        s.strays.push(host);
        return answer(404, 'No help desk at this address');
      }
      if (path === '/oauth/authorizations/new') {
        s.asked = Object.fromEntries(url.searchParams);
        const back = new URL(url.searchParams.get('redirect_uri'));
        back.searchParams.set('state', url.searchParams.get('state'));
        if (s.next[0]?.deny) {
          s.next.shift();
          back.searchParams.set('error', 'access_denied');
        } else {
          const code = `zen-code-${(serial += 1)}`;
          codes.set(code, url.searchParams.get('redirect_uri'));
          back.searchParams.set('code', code);
        }
        return res.writeHead(302, { location: back.toString() }).end();
      }
      const body = raw ? JSON.parse(raw) : {};
      s.got.push({ method: req.method, path, query: url.searchParams.toString(), body, auth: req.headers.authorization });
      const at = s.next.findIndex((n) => !n.on || n.on.test(path));
      const said = at >= 0 ? s.next.splice(at, 1)[0] : null;
      if (said?.wait) await new Promise((r) => setTimeout(r, said.wait));
      if (said?.silent) return req.socket.destroy();
      if (said?.status) return answer(said.status, said.body ?? {}, said.headers);
      const done = path === '/oauth/tokens' && req.method === 'POST' ? token(body) : api(req, path, url.searchParams, body);
      if (said?.lost) return req.socket.destroy();
      return answer(...done);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return Object.assign(s, {
    env: { CONNECTOR_BASE_FOR_TESTS: `http://127.0.0.1:${server.address().port}`, WEBHOOK_ALLOW_PRIVATE_FOR_TESTS: '1' },
    removeApp: () => { s.refresh.clear(); s.access.clear(); },
    expire: () => s.access.clear(),
    customer: (user, ...more) => {
      const u = { id: 3000 + (serial += 1), role: 'end-user', active: true, phone: null, ...user };
      s.users.push(u);
      for (const value of more) s.identities.push({ user_id: u.id, type: 'phone_number', value });
      return u;
    },
    close: () => { server.closeAllConnections(); server.close(); },
  });
}
