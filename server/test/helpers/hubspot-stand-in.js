import http from 'node:http';

/**
 * HubSpot, as far as this portal knows it, on this machine: the page where an
 * app is approved, the tokens, contacts, calls, notes, their search and the
 * owners.
 *
 * Written from HubSpot's own description, version 2026-09 (developers.hubspot.com:
 * manage OAuth tokens, calls and notes guides, search the CRM, owners, error
 * handling). Nothing in the suite is ever sent to HubSpot itself.
 *
 * It is stricter than HubSpot in one thing: with `rotate`, a refresh token
 * works once, and the next comes with the key. HubSpot says to keep the latest
 * it gave, and that is what this proves.
 */
export async function hubspotStandIn({ clientId = 'hub-client', clientSecret = 'hub-client-secret' } = {}) {
  let serial = 0;
  const codes = new Map();
  const s = {
    clientId, clientSecret,
    /** Every request: { method, path, body, auth }. */
    got: [],
    /** What to answer next: { on: regex of the path, status, body, headers, silent, lost, wait }. `lost` is done and not answered. */
    next: [],
    hub: 4401, domain: 'acme.example', rotate: false,
    refresh: new Set(), access: new Map(), renewed: 0,
    contacts: [], calls: [], notes: [],
    owners: [{ id: '901', email: 'dana@acme.example', firstName: 'Dana', lastName: 'Reeves', archived: false }],
    /** Newly made things are not found at once. */
    slowSearch: false,
  };
  const digits = (n) => String(n ?? '').replace(/\D/g, '');
  const give = () => {
    const access = `CPj-access-${(serial += 1)}`;
    const refresh = !s.rotate && s.refresh.size ? [...s.refresh][0] : `na1-refresh-${serial}`;
    if (s.rotate) s.refresh.clear();
    s.refresh.add(refresh);
    s.access.set(access, true);
    return { access_token: access, refresh_token: refresh, expires_in: 1800, token_type: 'bearer', hub_id: s.hub, scopes: ['oauth'] };
  };
  const matches = (o, f) => {
    const v = o.properties[f.propertyName];
    if (f.operator === 'EQ') return v === f.value;
    if (f.operator === 'BETWEEN') return Date.parse(v) >= Number(f.value) && Date.parse(v) <= Number(f.highValue);
    return false;
  };
  function api(req, url, body) {
    const path = url.pathname.replace('/api.hubapi.com', '');
    if (path.startsWith('/oauth/v1/refresh-tokens/')) {
      s.refresh.delete(decodeURIComponent(path.split('/').at(-1)));
      return [204, ''];
    }
    if (!s.access.has(String(req.headers.authorization).replace('Bearer ', ''))) return [401, { status: 'error', category: 'EXPIRED_AUTHENTICATION' }];
    if (path === '/crm/owners/2026-09' && req.method === 'GET') {
      const from = Number(url.searchParams.get('after') || 0);
      const to = from + Number(url.searchParams.get('limit') || 100);
      return [200, { results: s.owners.slice(from, to), ...(s.owners.length > to && { paging: { next: { after: String(to) } } }) }];
    }
    const [, kind, search] = /^\/crm\/objects\/2026-09\/(contacts|calls|notes)(\/search)?$/.exec(path) ?? [];
    if (!kind || req.method !== 'POST') return [404, { status: 'error', category: 'OBJECT_NOT_FOUND' }];
    if (search) {
      let found = s.slowSearch ? [] : s[kind];
      if (body.query) found = found.filter((o) => ['phone', 'mobilephone', 'firstname'].some((p) => digits(o.properties[p]).includes(digits(body.query)) && digits(body.query)));
      if (body.filterGroups) found = found.filter((o) => body.filterGroups.some((g) => g.filters.every((f) => matches(o, f))));
      return [200, { total: found.length, results: found.slice(0, body.limit ?? 10).map((o) => ({ id: o.id, properties: o.properties })) }];
    }
    if (kind === 'contacts' && !['email', 'firstname', 'lastname'].some((p) => body.properties[p])) return [400, { status: 'error', category: 'VALIDATION_ERROR' }];
    if (kind !== 'contacts') {
      const wrong = !body.properties.hs_timestamp || (body.properties.hubspot_owner_id && !s.owners.some((o) => o.id === body.properties.hubspot_owner_id))
        || body.associations.some((a) => a.types[0].associationTypeId !== (kind === 'calls' ? 194 : 202) || !s.contacts.some((c) => c.id === a.to.id));
      if (wrong) return [400, { status: 'error', category: 'VALIDATION_ERROR' }];
    }
    const made = { id: String(7000 + (serial += 1)), properties: body.properties, to: (body.associations ?? []).map((a) => a.to.id) };
    s[kind].push(made);
    return [201, made];
  }
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', async () => {
      const url = new URL(req.url, 'http://x');
      const answer = (status, body, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(typeof body === 'string' ? body : JSON.stringify(body));
      if (url.pathname === '/app.hubspot.com/oauth/authorize') {
        s.asked = Object.fromEntries(url.searchParams);
        const back = new URL(url.searchParams.get('redirect_uri'));
        back.searchParams.set('state', url.searchParams.get('state'));
        if (s.next[0]?.deny) {
          s.next.shift();
          back.searchParams.set('error', 'access_denied');
        } else {
          const code = `hub-code-${(serial += 1)}`;
          codes.set(code, url.searchParams.get('redirect_uri'));
          back.searchParams.set('code', code);
        }
        return res.writeHead(302, { location: back.toString() }).end();
      }
      const path = url.pathname.replace(/^\/(api\.hubapi\.com|api\.hubspot\.com)/, '');
      const form = /urlencoded/.test(req.headers['content-type']) ? Object.fromEntries(new URLSearchParams(raw)) : null;
      const body = form ?? (raw ? JSON.parse(raw) : {});
      s.got.push({ method: req.method, path, body, auth: req.headers.authorization, at: Date.now() });
      const at = s.next.findIndex((n) => !n.on || n.on.test(path));
      const said = at >= 0 ? s.next.splice(at, 1)[0] : null;
      if (said?.wait) await new Promise((r) => setTimeout(r, said.wait));
      if (said?.silent) return req.socket.destroy();
      if (said?.status) return answer(said.status, said.body ?? {}, said.headers);
      let done;
      if (path.startsWith('/oauth/2026-09/token')) {
        if (body.client_id !== clientId || body.client_secret !== clientSecret) done = [400, { error: 'invalid_client', status: 'BAD_CLIENT_SECRET' }];
        else if (path.endsWith('/introspect')) done = [200, { active: true, hub_id: s.hub, hub_domain: s.domain }];
        else if (body.grant_type === 'authorization_code') {
          done = codes.get(body.code) === body.redirect_uri ? [200, give()] : [400, { error: 'invalid_grant', status: 'BAD_AUTH_CODE' }];
          codes.delete(body.code);
        } else if (!s.refresh.has(body.refresh_token)) done = [400, { error: 'invalid_grant', status: 'BAD_REFRESH_TOKEN' }];
        else {
          s.renewed += 1;
          done = [200, give()];
        }
      } else done = api(req, url, body);
      if (said?.lost) return req.socket.destroy();
      return answer(...done);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return Object.assign(s, {
    env: { CONNECTOR_BASE_FOR_TESTS: `http://127.0.0.1:${server.address().port}`, WEBHOOK_ALLOW_PRIVATE_FOR_TESTS: '1' },
    /** Somebody took our app out there: no key and no refresh token works any more. */
    removeApp: () => { s.refresh.clear(); s.access.clear(); },
    /** The keys there are run out. */
    expire: () => s.access.clear(),
    contact: (properties) => { const c = { id: String(5000 + (serial += 1)), properties }; s.contacts.push(c); return c; },
    close: () => { server.closeAllConnections(); server.close(); },
  });
}
