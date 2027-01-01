import http from 'node:http';
import crypto from 'node:crypto';

/**
 * Google Calendar and Microsoft 365 calendars, as far as this portal asks
 * them, on this machine: each one's sign-in (with a proof key), its key
 * renewal, Google's revoke, Google's freeBusy and Microsoft's /me and
 * getSchedule.
 *
 * Written from their own pages: Google's "Using OAuth 2.0 for Web Server
 * Applications" and "Freebusy: query"; Microsoft's "OAuth 2.0 authorization
 * code flow" and "calendar: getSchedule". Nothing in the suite is sent to
 * either.
 *
 * Its answers carry what the real ones can: Microsoft's names each meeting and
 * where it is, so a test can show that none of it is kept. Google's freeBusy
 * has no such field; one is put in anyway, as a service might add one.
 */

const GOOGLE_SCOPE = 'https://www.googleapis.com/auth/calendar.freebusy';
const MS_SCOPES = ['offline_access', 'User.Read', 'Calendars.ReadBasic'];
const sha = (v) => crypto.createHash('sha256').update(v).digest('base64url');
const token = (p) => `${p}-${crypto.randomBytes(18).toString('base64url')}`;

export async function calendarStandIn() {
  const s = {
    google: { clientId: '123456789012-standin.apps.googleusercontent.com', clientSecret: 'google-stand-in-secret' },
    microsoft: { clientId: '7c2e9b41-5d3a-4f60-8a1b-9e4d2c7f0a35', clientSecret: 'microsoft-stand-in-secret' },
    /** Other apps that are good too: an account's own. client id -> secret. */
    apps: new Map(),
    /** What the person was asked, last, at each: the query of the sign-in page. */
    asked: {},
    codes: new Map(), // code -> { service, clientId, redirect, challenge }
    refresh: new Map(), // refresh token -> { service, clientId }
    access: new Map(), // access token -> { service }
    revoked: [],
    /** Keys whose revoke is never answered: the connection is cut, as a Google that is down would. */
    unrevocable: new Set(),
    /** What each calendar is busy with: [{ start, end, status, subject, location }], ms. */
    googleBusy: [],
    msItems: [],
    msAddress: 'dana@contoso.example',
    /** Every request: { host, path, body, auth }. */
    got: [],
    /** The next sign-in is refused by the person. */
    deny: false,
    /** Renewals answer this, once each, from the front: { status, body }. */
    renewals: [],
    /** Reads of a calendar (freeBusy, getSchedule) answer this, once each: { status, body, headers }. */
    reads: [],
  };
  const known = (clientId, secret) => (clientId === s.google.clientId && secret === s.google.clientSecret) || (clientId === s.microsoft.clientId && secret === s.microsoft.clientSecret) || (s.apps.has(clientId) && s.apps.get(clientId) === secret);

  const server = http.createServer((req, res) => {
    const parts = [];
    req.on('data', (p) => parts.push(p));
    req.on('end', () => {
      const raw = Buffer.concat(parts).toString('utf8');
      const url = new URL(req.url, 'http://x');
      const [, host, ...rest] = url.pathname.split('/');
      const path = `/${rest.join('/')}`;
      const auth = String(req.headers.authorization ?? '');
      s.got.push({ host, path, body: raw, auth });
      const send = (status, body, headers = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(typeof body === 'string' ? body : JSON.stringify(body));
      };
      const form = () => new URLSearchParams(raw);
      const signIn = (service, scopeOk) => {
        const q = url.searchParams;
        s.asked[service] = Object.fromEntries(q);
        if (!q.get('code_challenge') || q.get('code_challenge_method') !== 'S256' || !scopeOk(q.get('scope') ?? '')) return send(400, { error: 'invalid_request' });
        const back = new URL(q.get('redirect_uri'));
        if (s.deny) {
          s.deny = false;
          back.search = new URLSearchParams({ error: 'access_denied', state: q.get('state') }).toString();
        } else {
          const code = token('code');
          s.codes.set(code, { service, clientId: q.get('client_id'), redirect: q.get('redirect_uri'), challenge: q.get('code_challenge') });
          back.search = new URLSearchParams({ code, state: q.get('state'), ...(service === 'microsoft' && { session_state: 'x' }) }).toString();
        }
        res.writeHead(302, { location: back.toString() });
        res.end();
      };
      const tokens = (service, extra) => {
        const f = form();
        if (!known(f.get('client_id'), f.get('client_secret'))) return send(401, { error: 'invalid_client' });
        if (f.get('grant_type') === 'authorization_code') {
          const c = s.codes.get(f.get('code'));
          s.codes.delete(f.get('code'));
          if (!c || c.service !== service || c.clientId !== f.get('client_id') || c.redirect !== f.get('redirect_uri') || sha(f.get('code_verifier') ?? '') !== c.challenge) return send(400, { error: 'invalid_grant' });
          const [access, refresh] = [token(`${service}-access`), token(`${service}-refresh`)];
          s.access.set(access, { service });
          s.refresh.set(refresh, { service, clientId: c.clientId });
          return send(200, { access_token: access, refresh_token: refresh, expires_in: 3599, token_type: 'Bearer', ...extra });
        }
        if (f.get('grant_type') === 'refresh_token') {
          const next = s.renewals.shift();
          if (next) return send(next.status, next.body);
          const r = s.refresh.get(f.get('refresh_token'));
          if (!r || r.service !== service || r.clientId !== f.get('client_id')) return send(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
          const access = token(`${service}-access`);
          s.access.set(access, { service });
          // Microsoft gives a new one each time; Google keeps the one there is.
          if (service === 'microsoft') {
            s.refresh.delete(f.get('refresh_token'));
            const refresh = token('microsoft-refresh');
            s.refresh.set(refresh, r);
            return send(200, { access_token: access, refresh_token: refresh, expires_in: 3599, ...extra });
          }
          return send(200, { access_token: access, expires_in: 3599, ...extra });
        }
        return send(400, { error: 'unsupported_grant_type' });
      };
      const bearer = (service) => {
        const t = auth.replace(/^Bearer /, '');
        return s.access.get(t)?.service === service;
      };

      if (host === 'accounts.google.com' && path === '/o/oauth2/v2/auth') return signIn('google', (sc) => sc === GOOGLE_SCOPE);
      if (host === 'oauth2.googleapis.com' && path === '/token') return tokens('google', { scope: GOOGLE_SCOPE });
      if (host === 'oauth2.googleapis.com' && path === '/revoke') {
        const t = form().get('token');
        if (s.unrevocable.has(t)) return req.socket.destroy();
        s.revoked.push(t);
        s.refresh.delete(t);
        return send(200, {});
      }
      if (host === 'www.googleapis.com' && path === '/calendar/v3/freeBusy' && req.method === 'POST') {
        if (!bearer('google')) return send(401, { error: { code: 401, message: 'Invalid Credentials' } });
        const next = s.reads.shift();
        if (next) return send(next.status, next.body, next.headers);
        const q = JSON.parse(raw || '{}');
        if (JSON.stringify(q.items) !== '[{"id":"primary"}]' || !q.timeMin || !q.timeMax) return send(400, { error: { code: 400 } });
        const [from, to] = [Date.parse(q.timeMin), Date.parse(q.timeMax)];
        const busy = s.googleBusy.filter((b) => b.end > from && b.start < to).map((b) => ({ start: new Date(b.start).toISOString(), end: new Date(b.end).toISOString(), summary: b.subject }));
        return send(200, { kind: 'calendar#freeBusy', timeMin: q.timeMin, timeMax: q.timeMax, calendars: { primary: { busy } } });
      }
      if (host === 'login.microsoftonline.com' && path === '/organizations/oauth2/v2.0/authorize') {
        return signIn('microsoft', (sc) => MS_SCOPES.every((w) => sc.split(' ').includes(w)) && sc.split(' ').length === MS_SCOPES.length);
      }
      if (host === 'login.microsoftonline.com' && path === '/organizations/oauth2/v2.0/token') return tokens('microsoft', { scope: 'Calendars.ReadBasic User.Read profile openid email' });
      if (host === 'graph.microsoft.com' && path === '/v1.0/me' && req.method === 'GET') {
        if (!bearer('microsoft')) return send(401, { error: { code: 'InvalidAuthenticationToken' } });
        return send(200, { mail: s.msAddress, userPrincipalName: s.msAddress, displayName: 'Dana Reeves' });
      }
      if (host === 'graph.microsoft.com' && path === '/v1.0/me/calendar/getSchedule' && req.method === 'POST') {
        if (!bearer('microsoft')) return send(401, { error: { code: 'InvalidAuthenticationToken' } });
        const next = s.reads.shift();
        if (next) return send(next.status, next.body, next.headers);
        const q = JSON.parse(raw || '{}');
        if (!Array.isArray(q.schedules) || q.startTime?.timeZone !== 'UTC') return send(400, { error: { code: 'ErrorInvalidRequest' } });
        const [from, to] = [Date.parse(`${q.startTime.dateTime}Z`), Date.parse(`${q.endTime.dateTime}Z`)];
        const at = (ms) => ({ dateTime: new Date(ms).toISOString().replace('Z', '0000'), timeZone: 'UTC' });
        return send(200, {
          value: q.schedules.map((who) => ({
            scheduleId: who,
            availabilityView: '0220',
            scheduleItems: s.msItems.filter((i) => i.end > from && i.start < to).map((i) => ({ isPrivate: false, status: i.status, subject: i.subject, location: i.location, start: at(i.start), end: at(i.end) })),
            workingHours: { daysOfWeek: ['monday'], startTime: '08:00:00.0000000', endTime: '17:00:00.0000000', timeZone: { name: 'UTC' } },
          })),
        });
      }
      return send(404, { error: 'not here' });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  s.env = { CONNECTOR_BASE_FOR_TESTS: base, WEBHOOK_ALLOW_PRIVATE_FOR_TESTS: '1' };
  s.close = () => server.close();
  return s;
}
