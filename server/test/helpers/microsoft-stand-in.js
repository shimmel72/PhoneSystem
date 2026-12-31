import http from 'node:http';
import crypto from 'node:crypto';

/** The ID Microsoft gives the Global Administrator role in every organization. */
export const GLOBAL_ADMINISTRATOR = '62e90394-69f5-4237-9190-012177145e10';

/**
 * Microsoft, as far as this portal knows it, on this machine: the sign-in where
 * an organization's administrator grants an app, the ID token that says who
 * they are, the key for an organization, its users, and setPresence and
 * clearPresence.
 *
 * Written from Microsoft's own pages (learn.microsoft.com: "Microsoft identity
 * platform and the OAuth 2.0 client credentials flow", "... authorization code
 * flow", "ID token claims reference", "List users",
 * "presence: setPresence", "presence: clearPresence", "Microsoft Graph
 * service-specific throttling limits"). Nothing in the suite is ever sent to
 * Microsoft itself.
 *
 * It is stricter than Microsoft where that costs nothing: a key opens only the
 * organization it was given for, and setPresence takes only what its page lists.
 */
export async function microsoftStandIn({ clientId = '6b1d4e7a-3c2f-4a51-9e0b-2f7c8d9a1b3e', clientSecret = 'stand-in-secret' } = {}) {
  const s = {
    clientId, clientSecret,
    /** The organization of whoever signs in, unless a test says otherwise. */
    tenant: 'a1b2c3d4-0000-4000-8000-00000000aaaa',
    /**
     * Who signs in on the sign-in page, and so whose organization the code is
     * for: their roles there (wids; null for an ID token that names none), and
     * whether granting it there grants it for the organization.
     */
    signIn: { tenant: 'a1b2c3d4-0000-4000-8000-00000000aaaa', upn: 'admin@contoso.onmicrosoft.com', wids: [GLOBAL_ADMINISTRATOR], grants: true },
    codes: new Map(), // code -> who signed in
    /** Organizations that have granted it. */
    granted: new Set(),
    users: new Map(), // organization -> [{ id, displayName, mail, userPrincipalName, accountEnabled }]
    /** Who is "In a call" now, as Microsoft would show it: `${organization} ${user}` -> { availability, activity, until }. */
    presence: new Map(),
    /** Every request: { method, path, body, auth }. */
    got: [],
    /** What to answer next: { on: regex of the path, status, body, headers, silent, wait, deny }. */
    next: [],
    keys: new Map(), // key -> organization
  };
  const answer = (res, status, body, headers = {}) =>
    res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(typeof body === 'string' ? body : JSON.stringify(body));
  const graphError = (code, message) => ({ error: { code, message } });

  function graph(req, path, url, body) {
    const org = s.keys.get(String(req.headers.authorization ?? '').replace(/^Bearer /, ''));
    if (!org) return [401, graphError('InvalidAuthenticationToken', 'Access token has expired or is not yet valid.')];
    if (!s.granted.has(org)) return [403, graphError('Authorization_RequestDenied', 'Insufficient privileges to complete the operation.')];
    const people = s.users.get(org) ?? [];
    if (path === '/v1.0/users' && req.method === 'GET') {
      const top = Math.min(Number(url.searchParams.get('$top') || 100), 999);
      const from = Number(url.searchParams.get('$skiptoken') || 0);
      const page = people.slice(from, from + top);
      const select = (url.searchParams.get('$select') || 'id,displayName,mail,userPrincipalName').split(',');
      const more = from + top < people.length;
      return [200, {
        '@odata.context': 'https://graph.microsoft.com/v1.0/$metadata#users',
        value: page.map((u) => Object.fromEntries(select.map((k) => [k, u[k] ?? null]))),
        ...(more && { '@odata.nextLink': `https://graph.microsoft.com/v1.0/users?$top=${top}&$select=${select.join(',')}&$skiptoken=${from + top}` }),
      }];
    }
    const [, user, what] = /^\/v1\.0\/users\/([^/]+)\/presence\/(setPresence|clearPresence)$/.exec(path) ?? [];
    if (!user || req.method !== 'POST') return [404, graphError('Request_ResourceNotFound', 'Not found')];
    if (!people.some((u) => u.id === decodeURIComponent(user))) return [404, graphError('Request_ResourceNotFound', 'User not found')];
    if (body.sessionId !== clientId) return [400, graphError('BadRequest', 'sessionId must be the application id')];
    const key = `${org} ${decodeURIComponent(user)}`;
    if (what === 'clearPresence') {
      if (!s.presence.has(key)) return [404, graphError('NotFound', 'Session not found')];
      s.presence.delete(key);
      return [200, ''];
    }
    const minutes = /^PT(\d+)M$/.exec(String(body.expirationDuration ?? 'PT5M'))?.[1];
    const pair = `${body.availability}/${body.activity}`;
    if (!minutes || Number(minutes) < 5 || Number(minutes) > 240 || !['Available/Available', 'Busy/InACall', 'Away/Away', 'DoNotDisturb/Presenting'].includes(pair)) {
      return [400, graphError('BadRequest', 'Invalid presence')];
    }
    s.presence.set(key, { availability: body.availability, activity: body.activity, until: Date.now() + Number(minutes) * 60_000 });
    return [200, ''];
  }

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', async () => {
      const url = new URL(req.url, 'http://x');
      // The sign-in an administrator is sent to: they sign in, grant it for their organization, or do not.
      if (url.pathname === '/login.microsoftonline.com/organizations/oauth2/v2.0/authorize') {
        s.asked = Object.fromEntries(url.searchParams);
        const back = new URL(url.searchParams.get('redirect_uri'));
        back.searchParams.set('state', url.searchParams.get('state'));
        if (url.searchParams.get('client_id') !== clientId) return answer(res, 400, 'AADSTS700016: Application not found');
        if (url.searchParams.get('response_type') !== 'code' || url.searchParams.get('code_challenge_method') !== 'S256' || !url.searchParams.get('code_challenge')) return answer(res, 400, 'AADSTS900144: missing parameter');
        if (s.next[0]?.deny) {
          s.next.shift();
          back.searchParams.set('error', 'access_denied');
          back.searchParams.set('error_description', 'AADSTS65004: User declined to consent to access the app.');
        } else {
          const who = { ...s.signIn };
          if (who.grants) s.granted.add(who.tenant);
          const code = `code-${crypto.randomBytes(12).toString('hex')}`;
          s.codes.set(code, { ...who, challenge: url.searchParams.get('code_challenge'), redirect: url.searchParams.get('redirect_uri') });
          back.searchParams.set('code', code);
        }
        return res.writeHead(302, { location: back.toString() }).end();
      }
      const host = url.pathname.split('/')[1];
      const path = url.pathname.slice(host.length + 1);
      const form = /urlencoded/.test(req.headers['content-type'] ?? '') ? Object.fromEntries(new URLSearchParams(raw)) : null;
      let body = {};
      try {
        body = form ?? (raw ? JSON.parse(raw) : {});
      } catch {
        return answer(res, 400, graphError('BadRequest', 'Unreadable'));
      }
      s.got.push({ method: req.method, host, path, body, auth: req.headers.authorization, at: Date.now() });
      const at = s.next.findIndex((n) => !n.deny && (!n.on || n.on.test(path)));
      const said = at >= 0 ? s.next.splice(at, 1)[0] : null;
      if (said?.wait) await new Promise((r) => { setTimeout(r, said.wait); });
      if (said?.silent) return req.socket.destroy();
      if (said?.status) return answer(res, said.status, said.body ?? {}, said.headers);
      let done;
      const token = /^\/([^/]+)\/oauth2\/v2\.0\/token$/.exec(path);
      if (host === 'login.microsoftonline.com' && token) {
        const org = token[1];
        const signedIn = s.codes.get(body.code);
        if (body.client_id !== clientId || body.client_secret !== clientSecret) {
          done = [401, { error: 'invalid_client', error_description: 'AADSTS7000215: Invalid client secret provided.', error_codes: [7000215] }];
        } else if (body.grant_type === 'authorization_code') {
          // A code is good once, at the common endpoint it was asked at, with the proof key whose hash was sent.
          s.codes.delete(body.code);
          const proved = signedIn && crypto.createHash('sha256').update(String(body.code_verifier ?? '')).digest('base64url') === signedIn.challenge;
          if (org !== 'organizations' || !proved || body.redirect_uri !== signedIn.redirect) {
            done = [400, { error: 'invalid_grant', error_description: 'AADSTS70008: The provided authorization code or refresh token has expired or is not valid.', error_codes: [70008] }];
          } else {
            const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
            const claims = { ver: '2.0', aud: clientId, iss: `https://login.microsoftonline.com/${signedIn.tenant}/v2.0`, tid: signedIn.tenant, oid: crypto.randomUUID(), preferred_username: signedIn.upn, ...(signedIn.wids && { wids: signedIn.wids }) };
            done = [200, { token_type: 'Bearer', scope: body.scope, expires_in: 3599, access_token: `eyJ0eXAi.${crypto.randomBytes(12).toString('hex')}`, id_token: `${part({ typ: 'JWT', alg: 'RS256' })}.${part(claims)}.c2lnbmVk` }];
          }
        } else if (body.grant_type !== 'client_credentials' || body.scope !== 'https://graph.microsoft.com/.default') {
          done = [400, { error: 'invalid_request', error_codes: [90014] }];
        } else if (!s.granted.has(org)) {
          done = [400, { error: 'invalid_client', error_description: 'AADSTS7000229: The client application is missing service principal in the tenant.', error_codes: [7000229] }];
        } else {
          const key = `eyJ0eXAi.${crypto.randomBytes(12).toString('hex')}`;
          s.keys.set(key, org);
          done = [200, { token_type: 'Bearer', expires_in: 3599, ext_expires_in: 3599, access_token: key }];
        }
      } else if (host === 'graph.microsoft.com') {
        done = graph(req, path, url, body);
      } else {
        done = [404, graphError('NotFound', 'Not here')];
      }
      return answer(res, ...done);
    });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  return Object.assign(s, {
    env: { CONNECTOR_BASE_FOR_TESTS: `http://127.0.0.1:${server.address().port}`, WEBHOOK_ALLOW_PRIVATE_FOR_TESTS: '1' },
    /** People of an organization there. */
    people: (org, list) => s.users.set(org, list.map((u) => ({ accountEnabled: true, ...u }))),
    /** An administrator there took the grant back. */
    revoke: (org) => { s.granted.delete(org); for (const [k, o] of s.keys) if (o === org) s.keys.delete(k); },
    shownFor: (org, user) => s.presence.get(`${org} ${user}`) ?? null,
    asks: (re) => s.got.filter((g) => re.test(g.path)),
    close: () => { server.closeAllConnections(); server.close(); },
  });
}
