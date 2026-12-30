import crypto from 'node:crypto';
import http from 'node:http';

/**
 * Salesforce, as far as this portal knows it, on this machine: the page where
 * an app is approved, the tokens and their revocation, and of an organization
 * its contacts, leads, the phone search, tasks, task statuses, users and the
 * organization itself.
 *
 * Written from Salesforce's own description (REST API developer guide 68.0,
 * the object reference, and the OpenID Connect discovery documents of
 * login.salesforce.com and test.salesforce.com). Nothing in the suite is ever
 * sent to Salesforce itself.
 *
 * As there: a code is redeemed where it was given and only with the proof key
 * whose hash came with it; a key does not say how long it works; a refresh
 * gives no new refresh token unless the organization rotates them; errors are a
 * list with a code each; ids are 18 letters and digits; the search goes by the
 * digits of phone fields and finds more than the number; and what was just
 * made is not found by it for a while. What was asked of any other address is
 * in `strays`.
 */
const LOGINS = ['login.salesforce.com', 'test.salesforce.com'];
const sha = (s) => crypto.createHash('sha256').update(s).digest('base64url');

export async function salesforceStandIn({ clientId = '3MVG9PORTAL.client_id', clientSecret = 'sf-client-secret' } = {}) {
  let serial = 0;
  const id = (prefix) => `${prefix}${String((serial += 1)).padStart(12, '0')}AAA`;
  const codes = new Map(); // code -> { host, redirect, challenge }
  const s = {
    clientId, clientSecret,
    /** Every request: { method, host, path, query, body, auth }. */
    got: [], strays: [],
    /** What to answer next: { on: regex of the path, status, body, headers, lost, silent, wait, deny }. */
    next: [],
    /** Where the organization's data is, what the token answer says it is, and where its My Domain signs in. */
    instance: 'acme.my.salesforce.com', instanceUrl: null, myDomain: 'acme.my.salesforce.com',
    refresh: new Set(), access: new Map(), renewed: 0, rotate: false,
    org: { Id: '00D5e000000AbCdEAK', Name: 'Acme Manufacturing', IsSandbox: false }, idOrg: null,
    statuses: [{ ApiName: 'Not Started', IsClosed: false, SortOrder: 1 }, { ApiName: 'Completed', IsClosed: true, SortOrder: 2 }],
    users: [{ Id: '0055e000001DanaAAA', Name: 'Dana Reeves', Email: 'dana@acme.example', IsActive: true, UserType: 'Standard' }],
    Contact: [], Lead: [], Task: [],
    /** Nothing that was made is found; an organization without the fields for calls. */
    slowSearch: false, noCallFields: false,
  };
  const digits = (n) => String(n ?? '').replace(/\D/g, '');
  const give = (refresh = '') => {
    const access = `00D5e!sf-access-${(serial += 1)}`;
    const fresh = !refresh || s.rotate ? `5Aep-sf-refresh-${serial}` : refresh;
    if (refresh && s.rotate) s.refresh.delete(refresh);
    s.refresh.add(fresh);
    s.access.set(access, fresh);
    return {
      access_token: access, ...((!refresh || s.rotate) && { refresh_token: fresh }), signature: 'x', scope: 'refresh_token api',
      instance_url: s.instanceUrl ?? `https://${s.instance}`, id: `https://login.salesforce.com/id/${s.idOrg ?? s.org.Id}/${s.users[0]?.Id ?? '005'}`, token_type: 'Bearer', issued_at: String(Date.now()),
    };
  };
  const oauthError = (error, description) => [400, { error, error_description: description }];
  function token(host, form) {
    if (form.get('client_id') !== clientId || form.get('client_secret') !== clientSecret) return oauthError('invalid_client', 'invalid client credentials');
    if (form.get('grant_type') === 'authorization_code') {
      const given = codes.get(form.get('code'));
      codes.delete(form.get('code'));
      if (!given || given.host !== host || given.redirect !== form.get('redirect_uri')) return oauthError('invalid_grant', 'authentication failure');
      if (sha(form.get('code_verifier') ?? '') !== given.challenge) return oauthError('invalid_grant', 'invalid code verifier');
      return [200, give()];
    }
    if (form.get('grant_type') !== 'refresh_token') return oauthError('unsupported_grant_type', 'grant type not supported');
    if (!s.refresh.has(form.get('refresh_token'))) return oauthError('invalid_grant', 'expired access/refresh token');
    s.renewed += 1;
    return [200, give(form.get('refresh_token'))];
  }
  const error = (status, errorCode, message, fields) => [status, [{ message, errorCode, ...(fields && { fields }) }]];
  const record = (type, r, fields) => ({ attributes: { type, url: `/services/data/v68.0/sobjects/${type}/${r.Id}` }, ...Object.fromEntries(fields.map((f) => [f, f === 'Account.Name' ? undefined : r[f]])), ...(fields.includes('Account.Name') && r.Account && { Account: r.Account }) });
  const rows = (type, list, fields) => [200, { totalSize: list.length, done: true, records: list.map((r) => record(type, r, fields)) }];
  const known = (list, x) => list.some((r) => r.Id === x);

  function soql(q) {
    if (q === 'SELECT Id, Name, IsSandbox FROM Organization') return rows('Organization', [s.org], ['Id', 'Name', 'IsSandbox']);
    if (q === 'SELECT ApiName FROM TaskStatus WHERE IsClosed = true ORDER BY SortOrder LIMIT 1') {
      return rows('TaskStatus', s.statuses.filter((t) => t.IsClosed).sort((a, b) => a.SortOrder - b.SortOrder).slice(0, 1), ['ApiName']);
    }
    if (q === 'SELECT Id FROM User WHERE IsActive = true LIMIT 1') return rows('User', s.users.filter((u) => u.IsActive).slice(0, 1), ['Id']);
    let m = /^SELECT Id, Name, Email FROM User WHERE IsActive = true AND UserType = 'Standard'(?: AND Id > '(\w+)')? ORDER BY Id LIMIT (\d+)$/.exec(q);
    if (m) return rows('User', s.users.filter((u) => u.IsActive && u.UserType === 'Standard' && (!m[1] || u.Id > m[1])).sort((a, b) => (a.Id < b.Id ? -1 : 1)).slice(0, Number(m[2])), ['Id', 'Name', 'Email']);
    m = /^SELECT Id FROM Task WHERE CallObject = '((?:[^'\\]|\\.)*)' LIMIT 1$/.exec(q);
    if (m) return rows('Task', s.Task.filter((t) => t.CallObject === m[1].replace(/\\(.)/g, '$1')).slice(0, 1), ['Id']);
    m = /^SELECT Description FROM Task WHERE WhoId = '(\w+)' AND TaskSubtype = 'Task' ORDER BY CreatedDate DESC LIMIT 200$/.exec(q);
    if (m) return rows('Task', s.Task.filter((t) => t.WhoId === m[1] && t.TaskSubtype === 'Task').reverse(), ['Description']);
    return error(400, 'MALFORMED_QUERY', 'unexpected token');
  }

  function search(query) {
    const q = query.get('q');
    const objects = query.getAll('sobject');
    if (!q || q.length < 2) return error(400, 'INVALID_SEARCH', 'search term must be longer than one character');
    if (query.get('in') !== 'PHONE') return [200, { searchRecords: [] }];
    const out = [];
    for (const type of objects) {
      if (!['Contact', 'Lead'].includes(type)) return error(400, 'INVALID_TYPE', `sObject type '${type}' is not supported.`);
      const fields = (query.get(`${type}.fields`) ?? 'Id').split(',');
      const phones = type === 'Contact' ? ['Phone', 'MobilePhone', 'HomePhone', 'OtherPhone', 'AssistantPhone', 'Fax'] : ['Phone', 'MobilePhone', 'Fax'];
      let list = s.slowSearch ? [] : s[type].filter((r) => phones.some((f) => r[f] && digits(r[f]).includes(digits(q))));
      if (type === 'Lead' && query.get('Lead.where') === 'IsConverted = false') list = list.filter((r) => !r.IsConverted);
      out.push(...list.slice(0, Number(query.get(`${type}.limit`) || 2000)).map((r) => record(type, r, fields)));
    }
    return [200, { searchRecords: out }];
  }

  function made(type, r) {
    const one = { Id: id({ Contact: '003', Lead: '00Q', Task: '00T' }[type]), ...r };
    s[type].push(one);
    return [201, { id: one.Id, success: true, errors: [] }];
  }
  function task(r) {
    const calls = ['CallType', 'CallDurationInSeconds', 'CallDisposition', 'CallObject'].filter((f) => f in r);
    if (s.noCallFields && calls.length) return error(400, 'INVALID_FIELD', `No such column '${calls[0]}' on sobject of type Task`);
    if (r.Subject && r.Subject.length > 255) return error(400, 'STRING_TOO_LONG', 'Subject: data value too large', ['Subject']);
    if (!s.statuses.some((t) => t.ApiName === r.Status)) return error(400, 'INVALID_OR_NULL_FOR_RESTRICTED_PICKLIST', `Status: bad value for restricted picklist field: ${r.Status}`, ['Status']);
    if (!['Task', 'Call'].includes(r.TaskSubtype)) return error(400, 'INVALID_OR_NULL_FOR_RESTRICTED_PICKLIST', 'TaskSubtype: bad value', ['TaskSubtype']);
    if (!/^\d{4}-\d\d-\d\d$/.test(r.ActivityDate)) return error(400, 'INVALID_TYPE_ON_FIELD_IN_RECORD', 'Due Date: value not of required type', ['ActivityDate']);
    if ('CallType' in r && !['Inbound', 'Outbound', 'Internal'].includes(r.CallType)) return error(400, 'INVALID_OR_NULL_FOR_RESTRICTED_PICKLIST', 'Call Type: bad value', ['CallType']);
    if ('CallDurationInSeconds' in r && !(Number.isInteger(r.CallDurationInSeconds) && r.CallDurationInSeconds >= 0)) return error(400, 'INVALID_TYPE_ON_FIELD_IN_RECORD', 'Call Duration', ['CallDurationInSeconds']);
    if (r.WhoId && !known(s.Contact, r.WhoId) && !known(s.Lead, r.WhoId)) return error(400, 'INVALID_CROSS_REFERENCE_KEY', 'invalid cross reference id', ['WhoId']);
    if (r.OwnerId && !s.users.some((u) => u.Id === r.OwnerId && u.IsActive)) return error(400, 'INVALID_CROSS_REFERENCE_KEY', 'Assigned To ID: owner cannot be inactive', ['OwnerId']);
    return made('Task', r);
  }

  function api(req, path, query, body) {
    if (!s.access.has(String(req.headers.authorization).replace('Bearer ', ''))) return error(401, 'INVALID_SESSION_ID', 'Session expired or invalid');
    if (req.method === 'GET' && path === '/query') return soql(query.get('q') ?? '');
    if (req.method === 'GET' && path === '/parameterizedSearch/') return search(query);
    if (req.method === 'POST' && path === '/sobjects/Contact') return body.LastName ? made('Contact', body) : error(400, 'REQUIRED_FIELD_MISSING', 'Required fields are missing: [LastName]', ['LastName']);
    if (req.method === 'POST' && path === '/sobjects/Task') return task(body);
    return error(404, 'NOT_FOUND', 'The requested resource does not exist');
  }

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', async () => {
      const url = new URL(req.url, 'http://x');
      const [, host, path] = /^\/([^/]+)(\/.*)$/.exec(url.pathname) ?? [];
      const answer = (status, body, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
      const signIn = [...LOGINS, s.myDomain];
      if (signIn.includes(host) && path === '/services/oauth2/authorize') {
        s.asked = { host, ...Object.fromEntries(url.searchParams) };
        const back = new URL(url.searchParams.get('redirect_uri'));
        back.searchParams.set('state', url.searchParams.get('state'));
        if (s.next[0]?.deny || s.asked.scope !== 'api refresh_token' || s.asked.client_id !== clientId || s.asked.code_challenge_method !== 'S256' || !s.asked.code_challenge) {
          if (s.next[0]?.deny) s.next.shift();
          back.searchParams.set('error', 'access_denied');
        } else {
          const code = `aPrx-sf-code-${(serial += 1)}`;
          codes.set(code, { host, redirect: url.searchParams.get('redirect_uri'), challenge: url.searchParams.get('code_challenge') });
          back.searchParams.set('code', code);
        }
        return res.writeHead(302, { location: back.toString() }).end();
      }
      if (![...signIn, s.instance].includes(host)) {
        s.strays.push(host);
        return answer(404, {});
      }
      const form = String(req.headers['content-type']).includes('urlencoded');
      const body = form ? new URLSearchParams(raw) : raw ? JSON.parse(raw) : {};
      s.got.push({ method: req.method, host, path, query: url.searchParams.toString(), body, auth: req.headers.authorization });
      const at = s.next.findIndex((n) => !n.on || n.on.test(`${path}${url.search}`));
      const said = at >= 0 ? s.next.splice(at, 1)[0] : null;
      if (said?.wait) await new Promise((r) => setTimeout(r, said.wait));
      if (said?.silent) return req.socket.destroy();
      if (said?.status) return answer(said.status, said.body ?? {}, said.headers);
      let done = [404, [{ errorCode: 'NOT_FOUND', message: 'no' }]];
      if (signIn.includes(host) && path === '/services/oauth2/token' && req.method === 'POST') done = token(host, body);
      else if (signIn.includes(host) && path === '/services/oauth2/revoke' && req.method === 'POST') {
        const old = body.get('token');
        done = s.refresh.delete(old) ? [200, {}] : oauthError('unsupported_token_type', 'this token type is not supported');
        for (const [access, refresh] of s.access) if (refresh === old) s.access.delete(access);
      } else if (host === s.instance && path.startsWith('/services/data/v68.0/')) done = api(req, path.slice('/services/data/v68.0'.length), url.searchParams, body);
      if (said?.lost) return req.socket.destroy();
      return answer(...done);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return Object.assign(s, {
    env: { CONNECTOR_BASE_FOR_TESTS: `http://127.0.0.1:${server.address().port}`, WEBHOOK_ALLOW_PRIVATE_FOR_TESTS: '1' },
    removeApp: () => { s.refresh.clear(); s.access.clear(); },
    expire: () => s.access.clear(),
    contact: (r) => made('Contact', r) && s.Contact.at(-1),
    lead: (r) => made('Lead', r) && s.Lead.at(-1),
    close: () => { server.closeAllConnections(); server.close(); },
  });
}
