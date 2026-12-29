import http from 'node:http';
import { createHash } from 'node:crypto';
import { once } from 'node:events';

/**
 * Stand-ins for the two makers' clouds, on this machine.
 *
 * Built from what the makers publish and nothing else, and strict about it:
 * each checks the login, the signature and the shape of every request the way
 * its own documents describe, and refuses what they say is refused. They are
 * not the real thing. What they prove is that the portal says what the
 * documents ask for; whether the documents are right takes an account.
 */

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const md5 = (text) => createHash('md5').update(text).digest('hex');
const plain = (mac) => String(mac ?? '').replace(/[^0-9a-f]/gi, '').toLowerCase();

async function serve(handler) {
  const server = http.createServer((req, res) => {
    const parts = [];
    req.on('data', (chunk) => parts.push(chunk));
    req.on('end', () => handler(req, res, Buffer.concat(parts)));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => { server.closeAllConnections?.(); return new Promise((done) => { server.close(done); }); },
  };
}

/** Poly ZTP, after its API Developer Guide. */
export async function polyCloud({ user = 'inbound-user', password = 'inb<ound&"pw\'1', company = 'OurCompany' } = {}) {
  const state = {
    user, password, company, calls: [], subscribers: new Map(), phones: new Map(), profiles: new Set(),
    /** Set to make every answer something no guide describes. `body` may be made from the request. */
    broken: null,
    /** The older spelling for the commands whose examples use it. */
    oldSpelling: false,
    /** What it says about a profile it does not have. The guide does not print it, so it may quote the name. */
    noProfile: () => 'Template criteria is not valid.',
  };
  const unescape = (v) => v.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  const { base, close } = await serve((req, res, raw) => {
    const xml = raw.toString('utf8');
    const attr = (tag, name) => {
      const m = new RegExp(`<${tag}\\b[^>]*?\\s${name}="([^"]*)"`).exec(xml);
      return m ? unescape(m[1]) : undefined;
    };
    const text = (tag) => {
      const m = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml);
      return m ? unescape(m[1]) : undefined;
    };
    const command = /<request\b[^>]*>\s*<([\w-]+)/.exec(xml)?.[1];
    state.calls.push({ command, xml, method: req.method, path: req.url, type: req.headers['content-type'] });
    if (state.broken) {
      res.writeHead(state.broken.status, { 'content-type': 'text/html' });
      return res.end(typeof state.broken.body === 'function' ? state.broken.body(xml) : state.broken.body);
    }
    const answer = (code, message, inner = '') => {
      res.writeHead(200, { 'content-type': 'text/xml' });
      res.end(`<?xml version='1.0'?>\n<response message-id='1' xmlns='http://schemas.alopa.com/Inbound'>\n`
        + `<status ErrorCode='${code}' ErrorMessage='${message}'/>\n<response-details>${inner}</response-details></response>`);
    };
    const ok = (id) => answer('0000', 'Successful.', id === undefined ? '' : `<standard-response accountid='${id}'/>`);
    if (req.url !== '/inboundservlet/GenericServlet') return answer('9999', 'wrong address');
    if (attr('request', 'userid') !== state.user || attr('request', 'password') !== state.password) {
      return answer('1001', 'Authentication failed for the user.');
    }
    const wanted = state.oldSpelling && /^(delete|modify)-/.test(command) ? 'accountid' : 'account-id';
    const id = attr(command, wanted);
    if (command !== 'query-accountid-by-mac' && !id) return answer('1002', `Attribute ${wanted} is required.`);
    const mac = text('deviceId');
    const complete = (sub) => sub?.location === 'default' && sub?.package === 'default';
    switch (command) {
      case 'query-accountid-by-mac': {
        const held = state.phones.get(attr(command, 'mac-address'));
        return held ? ok(held.id) : answer('2001', 'Device not found.');
      }
      case 'create-subscriber':
        if (attr(command, 'isp-name') !== state.company) return answer('3001', 'Invalid ISP name.');
        if (state.subscribers.has(id)) return answer('3002', 'Subscriber already exists.');
        state.subscribers.set(id, {});
        return ok(id);
      case 'set-location':
        if (!state.subscribers.has(id)) return answer('3003', 'Subscriber not found.');
        state.subscribers.get(id).location = attr('location-data', 'location-name');
        return ok(id);
      case 'add-package':
        if (!state.subscribers.has(id)) return answer('3003', 'Subscriber not found.');
        state.subscribers.get(id).package = text('base-package-name');
        return ok(id);
      case 'add-sip-device':
      case 'modify-sip-device': {
        if (!complete(state.subscribers.get(id))) return answer('3003', 'Subscriber not found.');
        if (text('vendor') !== 'Polycom' || text('vendorModel') !== 'Polycom_UCS_Device' || text('serialNo') !== mac) {
          return answer('4001', 'Bad device parameters.');
        }
        const held = state.phones.get(mac);
        if (command === 'add-sip-device' && held) return answer('4002', 'Device already exists.');
        if (command === 'modify-sip-device' && held?.id !== id) return answer('2001', 'Device not found.');
        if (!state.profiles.has(text('templateCriteria'))) return answer('4003', state.noProfile(text('templateCriteria')));
        state.phones.set(mac, { id, profile: text('templateCriteria') });
        return ok(id);
      }
      case 'delete-sip-device':
        if (state.phones.get(mac)?.id !== id) return answer('2001', 'Device not found.');
        state.phones.delete(mac);
        return ok(id);
      default:
        return answer('9998', 'Unknown command.');
    }
  });
  return Object.assign(state, { base, close });
}

/** Grandstream's GDMS, after its API reference and guide. */
export async function gdmsCloud({
  clientId = '100000', clientSecret = 'bmHRcQsWjs47SRd7zKxggy392KfSz28e', user = 'owner@example.com', password = 'gdms-Pass-1',
} = {}) {
  const state = {
    clientId, clientSecret, user, password, calls: [], phones: new Map(), stickers: new Map(), elsewhere: new Set(),
    tokens: new Set(), issued: 0, clock: 0, pageSize: 100,
    /** Set to answer in the reference's place: given the call, the text to send, or nothing to leave it be. */
    instead: null,
  };
  const { base, close } = await serve((req, res, raw) => {
    const url = new URL(req.url, 'http://x');
    const type = String(req.headers['content-type'] ?? '');
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const ok = (data) => send(200, { data, msg: '', retCode: 0 });
    const no = (retCode, msg = '') => send(200, { data: null, msg, retCode });
    const call = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), type, raw: raw.toString('utf8') };
    state.calls.push(call);
    const instead = state.instead?.({ ...call, url: req.url });
    if (instead !== undefined && instead !== null) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(instead);
    }

    if (url.pathname === '/oapi/oauth/token') {
      const f = new URLSearchParams(raw.toString('utf8'));
      if (f.get('client_id') !== state.clientId || f.get('client_secret') !== state.clientSecret) {
        return send(401, { error: 'invalid_client', error_description: 'Bad client credentials' });
      }
      if (f.get('grant_type') !== 'password' || f.get('username') !== state.user
        || f.get('password') !== sha256(md5(state.password))) {
        return send(400, { error: 'invalid_grant', error_description: 'Bad credentials' });
      }
      const token = `tok-${state.issued += 1}`;
      state.tokens.add(token);
      return send(200, { access_token: token, token_type: 'bearer', refresh_token: 'r', expires_in: 10716, scope: 'write read' });
    }

    if (!state.tokens.has(call.query.access_token)) return send(401, { error: 'invalid_token', error_description: 'Invalid access token' });
    if (Math.abs(Number(call.query.timestamp) - (Date.now() + state.clock)) > 300_000) return no(40002, 'timestamp');

    // The signature, worked out again from the reference's own steps.
    const { signature, ...signed } = call.query;
    let bodyHash = '';
    const form = {};
    if (/^multipart\/form-data/.test(type)) {
      const boundary = /boundary=(.+)$/.exec(type)[1];
      for (const part of raw.toString('utf8').split(`--${boundary}`).slice(1, -1)) {
        const cut = part.indexOf('\r\n\r\n');
        const name = /name="([^"]+)"/.exec(part.slice(0, cut))[1];
        const value = part.slice(cut + 4, -2);
        form[name] = value;
        signed[name] = /filename="/.test(part.slice(0, cut)) ? md5(value) : value;
      }
    } else if (raw.length) bodyHash = `${sha256(raw)}&`;
    const all = { ...signed, client_id: state.clientId, client_secret: state.clientSecret };
    const expected = sha256(`&${Object.keys(all).sort().map((k) => `${k}=${all[k]}`).join('&')}&${bodyHash}`);
    if (signature !== expected) return no(40003, 'signature');

    const body = /json/.test(type) ? JSON.parse(raw.toString('utf8')) : {};
    switch (`${req.method} ${url.pathname}`) {
      case 'GET /oapi/v1.0.0/org/list':
        return ok({ result: [{ id: 9, organization: 'Other', isDefault: 0 }, { id: 48, organization: 'Default', isDefault: 1 }], total: 2 });
      case 'GET /oapi/v1.0.0/site/list':
        if (call.query.orgId !== '48') return no(14009, 'organization');
        return ok({ result: [{ id: 2234, siteName: 'Default', isDefault: 1, children: [] }] });
      case 'POST /oapi/v1.0.0/device/add': {
        const failed = [];
        for (const row of body) {
          const mac = plain(row.mac);
          const why = !/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(row.mac) ? '50007'
            : !row.sn ? '30003'
              : state.elsewhere.has(mac) ? '30011'
                : state.phones.has(mac) ? '30007'
                  : state.stickers.get(mac) !== row.sn ? '30010'
                    : row.siteId !== 2234 || row.orgId !== 48 ? '20002' : '';
          if (why) failed.push({ ...row, errorMsg: why });
          else state.phones.set(mac, { ...row, deviceType: 'GRP2614', publicIp: '203.0.113.9', status: 0 });
        }
        return ok({ total: body.length, success: body.length - failed.length, failure: failed.length, errorDeviceList: failed });
      }
      case 'POST /oapi/v1.0.0/device/edit': {
        const held = state.phones.get(plain(body.mac));
        if (!held) return no(30014);
        if (held.sn !== body.sn) return no(30010);
        Object.assign(held, body);
        return ok(held);
      }
      case 'POST /oapi/v1.0.0/device/list': {
        const rows = [...state.phones.values()];
        const per = Math.min(body.pageSize, state.pageSize);
        return ok({ result: rows.slice((body.pageNum - 1) * per, body.pageNum * per), total: rows.length, pageNum: body.pageNum, pageSize: per });
      }
      case 'POST /oapi/v1.0.0/device/delete': {
        const failed = body.macList.filter((mac) => !state.phones.delete(plain(mac)));
        return ok({ total: body.macList.length, errorMacList: failed.map((mac) => ({ mac, errorMsg: '30014' })) });
      }
      case 'POST /oapi/v1.0.0/device/config/xml': {
        const held = state.phones.get(plain(form.mac));
        if (!held) return no(30014);
        if (!/<gs_provision\b/.test(form.xml ?? '')) return no(80002);
        held.settings = Object.fromEntries([...form.xml.matchAll(/<(P\d+)>([^<]*)<\/\1>/g)].map((m) => [m[1], m[2]]));
        held.pushes = (held.pushes ?? 0) + 1;
        return ok('');
      }
      default:
        return send(404, { error: 'not_found' });
    }
  });
  return Object.assign(state, { base, close });
}
