import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { YealinkRedirect } from '../src/services/redirect-provider.js';
import { canonicalString, sign, bodyMd5 } from '../src/lib/yealink-sig.js';

/**
 * What actually goes on the wire to Yealink.
 *
 * The signer has its own tests; this is the layer above it, and it is the one
 * that was wrong. The paths were written as `/api/open/v2/...` from inference
 * and Yealink's published API is v1 throughout, and `server/list` was asked
 * for with GET when their own Postman collection posts to it.
 *
 * Neither mistake produces anything that names itself. A v2 path answers 404,
 * which arrives here as "returned a non-JSON response"; a GET to server/list
 * returns something that is not the list, so `#ensureServer` finds no match
 * and quietly creates a *second* server entry on every registration -- an
 * account slowly filling with duplicates, each phone pointed at whichever one
 * was made that day.
 *
 * So the contract is pinned against a stub that answers only what Yealink
 * documents, and refuses anything else the way a real gateway would.
 */

let server;
let base;
let seen;

/** Stands in for Yealink: knows v1, and 404s anything else. */
const handler = (req, res) => {
  const url = new URL(req.url, 'http://x');
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    seen.push({
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
      body,
    });
    const reply = (obj) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    if (url.pathname === '/api/open/v1/server/list' && req.method === 'POST') {
      return reply({ ret: 0, data: seen.serverExists ? [{ id: 77, url: 'https://portal.example/prov/tok/' }] : [] });
    }
    if (url.pathname === '/api/open/v1/server/add' && req.method === 'POST') {
      seen.serverExists = true;
      return reply({ ret: 0, data: { id: 99 } });
    }
    if (url.pathname === '/api/open/v1/device/add' && req.method === 'POST') {
      return reply({ ret: 0, data: {} });
    }
    if (url.pathname === '/api/open/v1/device/delete' && req.method === 'POST') {
      return reply({ ret: 0, data: {} });
    }
    if (url.pathname === '/api/open/v1/device/list' && req.method === 'POST') {
      const sent = JSON.parse(body || '{}');
      const all = seen.devices ?? [];
      return reply({ ret: 0, data: all.slice(sent.skip ?? 0, (sent.skip ?? 0) + (sent.limit ?? 500)) });
    }
    if (url.pathname === '/api/open/v1/device/checkMac' && req.method === 'GET') {
      // One MAC it answers about without saying either way.
      if (url.searchParams.get('mac') === '0000000000ff') return reply({ ret: 0, data: {} });
      return reply({ ret: 0, data: { exist: url.searchParams.get('mac') === '805ec0112233' } });
    }
    if (url.pathname === '/api/open/v1/refuse') {
      // Yealink's own words on a refusal, in the envelope it actually uses.
      return reply({ ret: 3401, error: 'AccessKey is invalid' });
    }
    res.writeHead(404, { 'content-type': 'text/html' });
    res.end('<html>404</html>');
  });
};

const driver = (extra = {}) =>
  new YealinkRedirect({ keyId: 'AK-test', secret: 'sh-secret', baseUrl: base, ...extra });

describe('what goes on the wire to Yealink', () => {
  before(async () => {
    seen = [];
    server = http.createServer(handler);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(() => server.close());

  test('the key is used on v1 paths, not v2', async () => {
    seen.length = 0;
    seen.serverExists = false;
    const res = await driver().test();
    assert.ok(res.ok);
    assert.equal(seen[0].path, '/api/open/v1/server/list');
  });

  test('server/list is asked for with POST', async () => {
    // Their Postman collection posts to it. Asking with GET returns something
    // that is not the list, and the "no server matched" path then creates a
    // duplicate entry on every single registration.
    seen.length = 0;
    await driver().test();
    assert.equal(seen[0].method, 'POST');
  });

  test('every request is signed, and the secret is never on the wire', async () => {
    seen.length = 0;
    await driver().test();
    const h = seen[0].headers;
    assert.ok(h['x-ca-key']);
    assert.ok(h['x-ca-signature']);
    assert.ok(h['x-ca-nonce']);
    assert.ok(h['x-ca-timestamp']);
    // The whole point of a signature: the thing that proves the request is
    // ours does not travel on it.
    assert.ok(!JSON.stringify(seen[0]).includes('sh-secret'));
  });

  test('the only X-Ca headers are the four Yealink defines', async () => {
    // X-Ca-Signature-Headers is what Yealink answered "invalid request header"
    // to. It belongs to the Alibaba API Gateway scheme this driver was first
    // written against; their API has no such header and refuses the request
    // carrying it.
    //
    // Written as "these and no others" rather than as a list of forbidden
    // names, so a future header from that scheme -- x-ca-stage, x-ca-version --
    // fails here too instead of needing to be predicted.
    //
    // Only the x-ca surface is policed. `accept: */*` also goes out and is
    // Node's own fetch default rather than anything this code added; Yealink
    // neither signs nor reads Accept, so it is harmless and not worth fighting
    // the HTTP client over.
    seen.length = 0;
    await driver().test();
    const caHeaders = Object.keys(seen[0].headers).filter((k) => k.startsWith('x-ca-')).sort();
    assert.deepEqual(caHeaders, ['x-ca-key', 'x-ca-nonce', 'x-ca-signature', 'x-ca-timestamp']);
  });

  test('the signature is over the string Yealink rebuilds from the request', async () => {
    // The end-to-end check the unit tests cannot make: take what actually
    // arrived, rebuild the canonical string from it the way the far end would,
    // sign that, and compare. Anything the driver does between signing and
    // sending -- re-serialising the body, appending a header, changing the
    // path -- breaks this and nothing else catches it.
    seen.length = 0;
    await driver().test();
    const req = seen[0];
    const rebuilt = canonicalString({
      method: req.method,
      path: req.path,
      keyId: req.headers['x-ca-key'],
      nonce: req.headers['x-ca-nonce'],
      timestamp: req.headers['x-ca-timestamp'],
      contentMd5: req.headers['content-md5'] || '',
      query: req.body ? null : req.query,
    });
    assert.equal(req.headers['x-ca-signature'], sign('sh-secret', rebuilt));
  });

  test('the MD5 is over the body bytes that were actually sent', async () => {
    seen.length = 0;
    await driver().test();
    const req = seen[0];
    assert.equal(req.headers['content-md5'], bodyMd5(req.body));
  });

  test('a body is carried by Content-MD5', async () => {
    seen.length = 0;
    await driver().test();
    assert.ok(seen[0].headers['content-md5'], 'a POST body was sent unsigned');
  });

  test('registering reuses a server entry rather than making a second', async () => {
    // The duplicate-server failure, pinned. An account that accumulates one
    // server per registration points each phone at whichever entry was
    // current that day, and they drift apart silently.
    seen.length = 0;
    seen.serverExists = true;
    const res = await driver().register({
      mac: '805ec0112233',
      url: 'https://portal.example/prov/tok/',
      user: 'u',
      password: 'p',
      model: 'T58W',
    });
    assert.equal(res.server_id, '77');
    assert.ok(!seen.some((r) => r.path.endsWith('/server/add')), 'it created a second server entry');
    assert.ok(seen.some((r) => r.path.endsWith('/device/add')));
  });

  test('and creates one when the account has none', async () => {
    seen.length = 0;
    seen.serverExists = false;
    const res = await driver().register({
      mac: '805ec0112233',
      url: 'https://portal.example/prov/tok/',
      user: 'u',
      password: 'p',
    });
    assert.equal(res.server_id, '99');
    assert.ok(seen.some((r) => r.path.endsWith('/server/add')));
  });

  test('the MAC check is a GET carrying the MAC in the query', async () => {
    seen.length = 0;
    const known = await driver().checkMac('805ec0112233');
    assert.equal(seen[0].method, 'GET');
    assert.equal(seen[0].path, '/api/open/v1/device/checkMac');
    assert.equal(seen[0].query.mac, '805ec0112233');
    assert.equal(known.known, true);

    const stranger = await driver().checkMac('aabbccddeeff');
    assert.equal(stranger.known, false);
  });

  test('only an explicit no is the MAC being absent', async () => {
    // A removal that failed is treated as done on the strength of this, so it
    // cannot be what an answer with nothing in it comes out as.
    assert.equal((await driver().checkMac('aabbccddeeff')).absent, true);
    assert.equal((await driver().checkMac('805ec0112233')).absent, false);
    const blank = await driver().checkMac('0000000000ff');
    assert.equal(blank.known, false);
    assert.equal(blank.absent, false);
  });

  test('a refusal carries Yealink’s own words, not ours', async () => {
    // "Yealink refused the request" sends somebody to the wrong place.
    // "AccessKey is invalid" is the sentence that gets the key re-issued.
    const refusing = driver();
    refusing.paths.deviceCheck = '/api/open/v1/refuse';
    await assert.rejects(() => refusing.checkMac('805ec0112233'), /AccessKey is invalid/);
  });

  test('a path the gateway does not know is reported with its status', async () => {
    // What a v2 path produces. The old default answered 404 with HTML, and
    // "non-JSON response (404)" is at least a thread to pull -- an empty
    // success would not have been.
    const wrong = driver();
    wrong.paths.serverList = '/api/open/v2/server/list';
    await assert.rejects(() => wrong.test(), /non-JSON response \(404\)/);
  });

  test('the serial from the device record goes on the wire with the MAC', async () => {
    /**
     * Yealink's RPS record is two identifiers, not one: the MAC and the
     * Machine ID from the label underneath the phone. An account configured to
     * require it refuses the add outright -- "the serial number is empty" --
     * so a serial recorded in the portal and then dropped on the way out would
     * look, from every screen here, like a phone Yealink simply would not take.
     *
     * Both spellings, because their documents use each in different places and
     * an unrecognised field is ignored rather than refused.
     */
    await driver().register({
      mac: '805ec0112233',
      url: 'https://portal.example/prov/tok/',
      user: 'u',
      password: 'p',
      serial: 'SN-FROM-THE-STICKER',
    });
    const add = seen.find((r) => r.path === '/api/open/v1/device/add');
    const sent = JSON.parse(add.body);
    assert.equal(sent.mac, '805ec0112233');
    assert.equal(sent.sn, 'SN-FROM-THE-STICKER');
    assert.equal(sent.device_sn, 'SN-FROM-THE-STICKER');
  });

  test('and no serial field at all when the device has none', async () => {
    // Not an empty string. A device that predates the field still registers on
    // the many accounts that do not require one, and sending sn="" invites a
    // refusal from an account that would otherwise have accepted it.
    await driver().register({
      mac: '805ec0112244',
      url: 'https://portal.example/prov/tok/',
      user: 'u',
      password: 'p',
      serial: '',
    });
    const add = seen.filter((r) => r.path === '/api/open/v1/device/add').pop();
    const sent = JSON.parse(add.body);
    assert.ok(!('sn' in sent), 'an empty serial was sent as a field');
    assert.ok(!('device_sn' in sent));
  });

  /**
   * The device list, for the platform console.
   *
   * The body shape is not a guess: Yealink's own RPS demo posts
   * `ServerProtocol.GetPagedList.Input` -- `{key, status, limit, skip,
   * autoCount}` -- to server/list, so that is what this API takes for a list.
   *
   * The path is a guess. Their demo ships only server/list and
   * device/checkMac, and the JSON API document could not be reached, so
   * device/list is inferred from server/list. That is exactly why it is
   * overridable and why the console has a second way to ask -- see
   * vendorDevicesFor in services/device-redirect.js.
   */
  test('the device list is asked for the way this API asks for a list', async () => {
    seen.devices = [{ mac: '805ec0112233' }];
    await driver().listDevices();
    const asked = seen.find((r) => r.path === '/api/open/v1/device/list');
    assert.equal(asked.method, 'POST');
    assert.deepEqual(JSON.parse(asked.body), { key: '', skip: 0, limit: 500, autoCount: true });
  });

  test('a wrong list path fails loudly rather than reporting an empty account', async () => {
    // An empty success here would read as "the vendor holds nothing", which on
    // the console means every registered phone is missing. The 404 is what
    // lets the console fall back to asking about MACs one at a time instead.
    const wrong = driver();
    wrong.paths.deviceList = '/api/open/v1/device/nope';
    await assert.rejects(() => wrong.listDevices(), /non-JSON response \(404\)/);
  });

  test('an unreachable host is told apart from a refused one', async () => {
    // Different remedies: one is the base URL, the other is the key. The
    // portal records a refusal against the account and leaves a network blip
    // alone, so they must not arrive as the same error.
    const nowhere = new YealinkRedirect({
      keyId: 'AK-test',
      secret: 'sh-secret',
      baseUrl: 'http://127.0.0.1:1',
    });
    await assert.rejects(() => nowhere.test(), /Could not reach Yealink/);
  });
});
