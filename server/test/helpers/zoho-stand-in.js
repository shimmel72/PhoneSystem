import http from 'node:http';

/**
 * Zoho, as far as this portal knows it, on this machine: the page where a
 * client is approved, the tokens, and of Zoho CRM contacts, leads, their
 * search, calls, notes, COQL, users and the organization.
 *
 * Written from Zoho's own description (zoho.com/crm/developer, version 8; and
 * its guide to OAuth across data centres). Nothing in the suite is ever sent
 * to Zoho itself.
 *
 * As there: every customer lives in one data centre and is known in no other;
 * a refusal can come with a 200; one of a record is a step further in; a
 * search that finds nobody answers 204; and what was just made is not found
 * for a while. What was asked of any other address is in `strays`.
 */
const SCOPES = 'ZohoCRM.modules.contacts.READ,ZohoCRM.modules.contacts.CREATE,ZohoCRM.modules.leads.READ,ZohoCRM.modules.calls.READ,ZohoCRM.modules.calls.CREATE,ZohoCRM.modules.notes.READ,ZohoCRM.modules.notes.CREATE,ZohoCRM.users.READ,ZohoCRM.org.READ,ZohoCRM.coql.READ,ZohoSearch.securesearch.READ';
export const CENTRES = {
  us: ['accounts.zoho.com', 'www.zohoapis.com'], eu: ['accounts.zoho.eu', 'www.zohoapis.eu'], ca: ['accounts.zohocloud.ca', 'www.zohoapis.ca'], au: ['accounts.zoho.com.au', 'www.zohoapis.com.au'],
};

export async function zohoStandIn({ clientId = '1000.PORTAL', clientSecret = 'zoho-client-secret', place = 'us' } = {}) {
  let serial = 0;
  const id = () => `55402300000${1000000 + (serial += 1)}`;
  const codes = new Map();
  const s = {
    clientId, clientSecret, place,
    /** Every request: { method, host, path, query, body, auth }. */
    got: [], strays: [],
    /** What to answer next: { on: regex of the path, status, body, headers, lost, silent, wait, deny }. */
    next: [],
    refresh: new Set(), access: new Map(), renewed: 0,
    org: { zgid: '808232144', company_name: 'Acme Manufacturing' },
    users: [{ id: '554023000000235011', full_name: 'Dana Reeves', email: 'dana@acme.example' }],
    Contacts: [], Leads: [], Calls: [], Notes: [],
    /** Nothing that was made is found; no lead module; how Zoho takes the length of a call. */
    slowSearch: false, noLeads: false, minutes: /^\d{2,}:[0-5]\d$/,
  };
  const digits = (n) => String(n ?? '').replace(/\D/g, '');
  const numbers = (r) => Object.entries(r).filter(([k, v]) => /Phone|Mobile|Fax/.test(k) && v).map(([, v]) => v);
  const give = (refresh = '') => {
    const access = `zoho-access-${(serial += 1)}`;
    const more = refresh ? {} : { refresh_token: `zoho-refresh-${serial}` };
    if (!refresh) s.refresh.add(more.refresh_token);
    s.access.set(access, refresh || more.refresh_token);
    // An address of theirs is in the answer, and is not to be believed.
    return { access_token: access, ...more, api_domain: 'https://evil.example.com', token_type: 'Bearer', expires_in: 3600 };
  };
  function token(form) {
    if (form.get('client_id') !== clientId || form.get('client_secret') !== clientSecret) return [200, { error: 'invalid_client' }];
    if (form.get('grant_type') === 'authorization_code') {
      const good = codes.get(form.get('code')) === form.get('redirect_uri');
      codes.delete(form.get('code'));
      return good ? [200, give()] : [200, { error: 'invalid_code' }];
    }
    if (!s.refresh.has(form.get('refresh_token'))) return [200, { error: 'invalid_code' }];
    s.renewed += 1;
    return [200, give(form.get('refresh_token'))];
  }
  const wrong = (api_name, code = 'INVALID_DATA') => [400, { data: [{ code, details: { api_name, json_path: `$.data[0].${api_name}` }, message: 'invalid data', status: 'error' }] }];
  const made = (list, r) => {
    const one = { id: id(), ...r };
    list.push(one);
    return [201, { data: [{ code: 'SUCCESS', details: { id: one.id }, message: 'record added', status: 'success' }] }];
  };
  const some = (data, info = {}) => (data.length ? [200, { data, info: { count: data.length, more_records: false, ...info } }] : [204, '']);
  function api(req, path, query, body) {
    if (!s.access.has(String(req.headers.authorization).replace('Zoho-oauthtoken ', ''))) return [401, { code: 'INVALID_TOKEN', details: {}, message: 'invalid oauth token', status: 'error' }];
    const what = `${req.method} ${path}`;
    if (what === 'GET /org') return [200, { org: [s.org] }];
    if (what === 'GET /users') {
      const [page, per] = [Number(query.get('page') || 1), Number(query.get('per_page') || 200)];
      const users = s.users.slice((page - 1) * per, page * per);
      return users.length ? [200, { users, info: { more_records: s.users.length > page * per } }] : [204, ''];
    }
    const [, module, search] = /^\/(Contacts|Leads)(\/search)?$/.exec(path) ?? [];
    if (search && module === 'Leads' && s.noLeads) return [400, { code: 'INVALID_MODULE', details: {}, message: 'the module name given seems to be invalid', status: 'error' }];
    if (search && req.method === 'GET') {
      const all = s.slowSearch ? [] : s[module];
      if (query.has('phone')) return some(all.filter((r) => numbers(r).some((n) => digits(n).includes(digits(query.get('phone'))) && !s.asWritten)));
      const parts = query.get('criteria').split('or').map((p) => /^\((Phone|Mobile):equals:(.*)\)$/.exec(p));
      // A bracket or a comma that nothing stands before ends the condition.
      if (parts.length > 10 || parts.some((p) => !p || /(^|[^\\])[(),]/.test(p[2]))) return [400, { code: 'INVALID_QUERY', details: {}, message: 'invalid query formed', status: 'error' }];
      return some(all.filter((r) => parts.some(([, field, value]) => String(r[field] ?? '').includes(value.replaceAll('\\', '')))));
    }
    const r = body.data?.[0] ?? {};
    const known = (list, x) => list.some((p) => p.id === x);
    if (req.method === 'POST' && ['/Contacts', '/Calls', '/Notes'].includes(path) && r.Owner && !known(s.users, r.Owner.id)) return wrong('Owner');
    if (what === 'POST /Contacts') return r.Last_Name ? made(s.Contacts, r) : wrong('Last_Name', 'MANDATORY_NOT_FOUND');
    if (what === 'POST /Calls') {
      if (!r.Subject || r.Subject.length > 255) return wrong('Subject');
      if (!['Inbound', 'Outbound', 'Missed'].includes(r.Call_Type)) return wrong('Call_Type');
      if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/.test(r.Call_Start_Time)) return wrong('Call_Start_Time');
      if (r.Call_Type !== 'Missed' && (!s.minutes.test(r.Call_Duration) || r.Call_Duration === '00:00')) return wrong('Call_Duration');
      if (r.Who_Id && !known(s.Contacts, r.Who_Id.id)) return wrong('Who_Id');
      if (r.What_Id && (r.$se_module !== 'Leads' || !known(s.Leads, r.What_Id.id))) return wrong('What_Id');
      return made(s.Calls, r);
    }
    if (what === 'POST /Notes') {
      const { module: of, id: whom } = r.Parent_Id ?? {};
      return r.Note_Content && ['Contacts', 'Leads'].includes(of?.api_name) && known(s[of.api_name], whom) ? made(s.Notes, r) : wrong('Parent_Id');
    }
    if (what === 'POST /coql') {
      const [, from, to] = /^select id from Calls where Call_Start_Time between '([^']+)' and '([^']+)' limit \d+$/.exec(body.select_query) ?? [];
      if (!from) return [400, { code: 'SYNTAX_ERROR', details: {}, status: 'error' }];
      return some(s.Calls.filter((c) => Date.parse(c.Call_Start_Time) >= Date.parse(from) && Date.parse(c.Call_Start_Time) <= Date.parse(to)).map((c) => ({ id: c.id })));
    }
    if (what === 'GET /Calls') return query.get('fields') ? some(s.Calls.filter((c) => query.get('ids').split(',').includes(c.id)).map((c) => ({ id: c.id, Description: c.Description }))) : [400, { code: 'REQUIRED_PARAM_MISSING' }];
    const [, whose] = /^\/(?:Contacts|Leads)\/(\d+)\/Notes$/.exec(path) ?? [];
    if (whose && req.method === 'GET') return query.get('fields') ? some(s.Notes.filter((n) => n.Parent_Id.id === whose).reverse()) : [400, { code: 'REQUIRED_PARAM_MISSING' }];
    return [404, { code: 'INVALID_URL_PATTERN', details: {}, status: 'error' }];
  }
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', async () => {
      const url = new URL(req.url, 'http://x');
      const [, host, path] = /^\/([^/]+)(\/.*)$/.exec(url.pathname) ?? [];
      const [accounts, apis] = CENTRES[s.place];
      const answer = (status, body, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(status === 204 ? undefined : JSON.stringify(body));
      // Everybody begins at the first one, whichever is theirs.
      if (host === 'accounts.zoho.com' && path === '/oauth/v2/auth') {
        s.asked = Object.fromEntries(url.searchParams);
        const back = new URL(url.searchParams.get('redirect_uri'));
        back.searchParams.set('state', url.searchParams.get('state'));
        if (s.next[0]?.deny || s.asked.scope !== SCOPES || s.asked.access_type !== 'offline' || s.asked.client_id !== clientId) {
          s.next.shift();
          back.searchParams.set('error', 'access_denied');
        } else {
          const code = `zoho-code-${(serial += 1)}`;
          codes.set(code, url.searchParams.get('redirect_uri'));
          back.searchParams.set('code', code);
          back.searchParams.set('location', s.place);
          back.searchParams.set('accounts-server', `https://${accounts}`);
        }
        return res.writeHead(302, { location: back.toString() }).end();
      }
      if (![accounts, apis].includes(host)) {
        s.strays.push(host);
        return answer(404, {});
      }
      const form = String(req.headers['content-type']).includes('urlencoded');
      const body = form ? new URLSearchParams(raw) : raw ? JSON.parse(raw) : {};
      s.got.push({ method: req.method, host, path, query: url.searchParams.toString(), body, auth: req.headers.authorization });
      const at = s.next.findIndex((n) => !n.on || n.on.test(path));
      const said = at >= 0 ? s.next.splice(at, 1)[0] : null;
      if (said?.wait) await new Promise((r) => setTimeout(r, said.wait));
      if (said?.silent) return req.socket.destroy();
      if (said?.status) return answer(said.status, said.body ?? {}, said.headers);
      let done = [404, {}];
      if (host === accounts && path === '/oauth/v2/token') done = token(body);
      else if (host === accounts && path === '/oauth/v2/token/revoke') {
        const old = url.searchParams.get('token');
        done = s.refresh.delete(old) ? [200, { status: 'success' }] : [400, { error: 'invalid_token' }];
        for (const [access, refresh] of s.access) if (refresh === old) s.access.delete(access);
      } else if (host === apis && path.startsWith('/crm/v8/')) done = api(req, path.slice(7), url.searchParams, body);
      if (said?.lost) return req.socket.destroy();
      return answer(...done);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return Object.assign(s, {
    env: { CONNECTOR_BASE_FOR_TESTS: `http://127.0.0.1:${server.address().port}`, WEBHOOK_ALLOW_PRIVATE_FOR_TESTS: '1' },
    removeApp: () => { s.refresh.clear(); s.access.clear(); },
    expire: () => s.access.clear(),
    contact: (r) => made(s.Contacts, r) && s.Contacts.at(-1),
    lead: (r) => made(s.Leads, r) && s.Leads.at(-1),
    close: () => { server.closeAllConnections(); server.close(); },
  });
}
