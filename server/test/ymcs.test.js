import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  YmcsRedirect, cloudForBaseUrl, redirectDriver, redirectServerName, sameProvisioningUrl,
} from '../src/services/redirect-provider.js';

/**
 * Yealink's *other* cloud.
 *
 * There are two, they share a vendor name and almost nothing else, and
 * confusing them cost this project two rewrites of a signer that was never the
 * problem:
 *
 *   RPS JSON API   dm.yealink.com          per-request HMAC over X-Ca-* headers
 *   YMCS           *-api.ymcs.yealink.com  OAuth2 client credentials, Bearer
 *
 * Pointing the HMAC driver at a YMCS host answers HTTP 401, code 500401,
 * "Invalid request header" -- which reads exactly like a signing bug. It is
 * not one. YMCS is looking for an Authorization header and finding
 * X-Ca-Signature, and no correction to the canonical string could ever have
 * fixed it.
 *
 * So what is pinned here is the protocol, not the plumbing: the token
 * exchange, the bearer, the per-request nonce YMCS refuses to see twice, and
 * above all that the right driver is chosen from the host.
 */

let server;
let base;
let seen;
let tokensIssued;

const handler = (req, res) => {
  const url = new URL(req.url, 'http://x');
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    seen.push({ method: req.method, path: url.pathname, headers: req.headers, body });
    const reply = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    // Every YMCS call carries these, token exchange included.
    if (!req.headers.timestamp || !req.headers.nonce) {
      return reply(400, { code: '500400', message: 'Invalid request header' });
    }

    if (url.pathname === '/v2/token') {
      if (req.headers.authorization !== `Basic ${Buffer.from('AK-test:sh-secret').toString('base64')}`) {
        return reply(401, { code: '500401', message: 'Invalid request header' });
      }
      tokensIssued += 1;
      seen.liveToken = `tok-${tokensIssued}`;
      return reply(200, { access_token: seen.liveToken, expires_in: 3600 });
    }

    // Everything else wants the bearer.
    // Only the token most recently issued. Accepting any `tok-` prefix let a
    // stale one through, so the retry-on-401 path was never exercised.
    if (req.headers.authorization !== `Bearer ${seen.liveToken}`) {
      return reply(401, { code: '500401', message: 'Invalid request header' });
    }

    if (url.pathname === '/v2/rps/listServers') {
      return reply(200, {
        total: seen.serverExists ? 1 : 0,
        data: seen.serverExists ? [{ id: 42, url: 'https://portal.example/prov/tok/' }] : [],
      });
    }
    if (url.pathname === '/v2/rps/servers') {
      // The error envelope YMCS actually sends, on demand.
      if (seen.refuse) {
        return reply(400, {
          code: '900444',
          requestId: 'req-1',
          message: 'Parameter missing',
          details: [{ field: 'serverId', message: 'must not be null' }],
        });
      }
      seen.serverExists = true;
      return reply(200, { id: 43 });
    }
    if (url.pathname === '/v2/rps/devices') {
      const sent = JSON.parse(body || '{}');
      // An account that requires the serial, checked before anything else --
      // which is the order the live service checks in, and the order that
      // matters: an add retried without the serial is refused for that
      // *before* the duplicate it was retried for is ever looked at.
      if (seen.requireSerial && !('sn' in sent)) {
        return reply(400, {
          code: '900400',
          details: [{ field: 'sn', message: 'Can not be empty' }],
          message: 'Can not be empty',
          requestId: null,
        });
      }
      // The duplicate refusal exactly as a live account sent it: the field
      // named in the details is the MAC, not the serial.
      if (seen.realDuplicate && seen.held) {
        return reply(400, {
          code: '800003',
          details: [{ field: sent.mac, message: 'Resource already exists' }],
          message: 'Resource already exists',
          requestId: null,
        });
      }
      // A YMCS that refuses the Machine ID field by name, and one that refuses
      // the device outright -- the two have to be told apart, because only the
      // first is safe to retry without the serial.
      if (seen.refuseDeviceAlways) {
        // A string stands in for the message, so a test can reproduce the
        // exact sentence a live account produced rather than a paraphrase.
        return typeof seen.refuseDeviceAlways === 'string'
          ? reply(400, { code: '900400', message: seen.refuseDeviceAlways })
          : reply(400, { code: '900404', message: 'Device not found in your account' });
      }
      // A cloud that will not accept a second add for a MAC it already holds.
      // Cleared by the delete, so the retry after one succeeds.
      if (seen.refuseDuplicate && seen.held) {
        return reply(400, { code: '900409', message: 'Device already exists' });
      }
      seen.held = true;
      if (seen.refuseDeviceWithSerial && 'sn' in sent) {
        return reply(400, {
          code: '900444',
          message: 'Parameter error',
          details: [{ field: 'sn', message: 'unknown field' }],
        });
      }
      return reply(200, { id: 7 });
    }
    if (url.pathname === '/v2/rps/deleteDevices') {
      seen.held = false;
      return reply(200, {});
    }
    if (url.pathname === '/v2/rps/listDevices') {
      const asked = JSON.parse(body || '{}').filter?.mac;
      // One MAC it answers about with no list at all.
      if (asked === '0000000000ff') return reply(200, {});
      const known = asked === '805ec0112233';
      return reply(200, { total: known ? 1 : 0, data: known ? [{ id: 9 }] : [] });
    }
    if (url.pathname === '/v2/rps/refuse') {
      return reply(400, {
        code: '900444',
        message: 'Parameter missing',
        details: [{ field: 'serverId', message: 'must not be null' }],
      });
    }
    reply(404, { code: '404', message: 'not found' });
  });
};

const driver = () => new YmcsRedirect({ keyId: 'AK-test', secret: 'sh-secret', baseUrl: base });

describe('which Yealink cloud a base URL belongs to', () => {
  test('a ymcs host is YMCS and everything else is the RPS JSON API', () => {
    for (const host of [
      'https://us-api.ymcs.yealink.com',
      'https://eu-api.ymcs.yealink.com',
      'https://au-api.ymcs.yealink.com',
      'https://ymcs.yealink.com',
    ]) {
      assert.equal(cloudForBaseUrl(host), 'ymcs', host);
    }
    for (const host of ['https://dm.yealink.com', 'https://api-dm.yealink.com:8443', '', undefined]) {
      assert.equal(cloudForBaseUrl(host), 'yealink', String(host));
    }
  });

  test('a yealink account on a ymcs host gets the YMCS driver', () => {
    // The whole bug, in one assertion. The vendor stored against the account is
    // "yealink" -- it was set up before there were two clouds -- and the host
    // is what says which one it actually is.
    const d = redirectDriver({
      vendor: 'yealink',
      keyId: 'k',
      secret: 's',
      baseUrl: 'https://us-api.ymcs.yealink.com',
    });
    assert.equal(d.vendor, 'ymcs');
  });

  test('and stays on the HMAC driver everywhere else', () => {
    const d = redirectDriver({ vendor: 'yealink', keyId: 'k', secret: 's', baseUrl: 'https://dm.yealink.com' });
    assert.equal(d.vendor, 'yealink');
  });
});

describe('what goes on the wire to YMCS', () => {
  // Reset before each rather than after. Clearing these at the end of a test
  // body does not happen when an assertion fails, so one broken test silently
  // reconfigured the stub for every test after it -- and three failures were
  // reported for one bug.
  beforeEach(() => {
    seen.length = 0;
    seen.refuse = false;
    seen.refuseDeviceAlways = false;
    seen.refuseDeviceWithSerial = false;
    seen.refuseDuplicate = false;
    seen.realDuplicate = false;
    seen.requireSerial = false;
    seen.held = false;
  });

  before(async () => {
    seen = [];
    tokensIssued = 0;
    server = http.createServer(handler);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(() => server.close());

  test('the key is exchanged for a token, then carried as a bearer', async () => {
    seen.length = 0;
    const res = await driver().test();
    assert.ok(res.ok);
    assert.equal(seen[0].path, '/v2/token');
    assert.equal(JSON.parse(seen[0].body).grant_type, 'client_credentials');
    assert.equal(seen[1].path, '/v2/rps/listServers');
    assert.match(seen[1].headers.authorization, /^Bearer tok-/);
  });

  test('no X-Ca header goes out at all', async () => {
    // The RPS scheme has no place here, and sending it is what YMCS answers
    // 500401 "Invalid request header" to.
    seen.length = 0;
    await driver().test();
    for (const req of seen) {
      const ca = Object.keys(req.headers).filter((k) => k.startsWith('x-ca-'));
      assert.deepEqual(ca, [], `${req.path} carried ${ca.join(',')}`);
    }
  });

  test('every request carries its own timestamp and nonce', async () => {
    // YMCS refuses a repeated nonce as a replay (500403), so they cannot be
    // fetched once with the token and reused.
    seen.length = 0;
    const d = driver();
    await d.test();
    await d.test();
    const nonces = seen.map((r) => r.headers.nonce);
    assert.equal(new Set(nonces).size, nonces.length, 'a nonce was reused');
    for (const n of nonces) assert.match(n, /^[0-9a-f]{32}$/);
  });

  test('the token is reused rather than fetched per call', async () => {
    seen.length = 0;
    tokensIssued = 0;
    const d = driver();
    await d.test();
    await d.test();
    await d.test();
    assert.equal(tokensIssued, 1, 'a token was fetched for every call');
  });

  test('a rejected token is retried once with a fresh one', async () => {
    const d = driver();
    await d.test();
    // Whatever it holds is now wrong -- the far end restarted, the token was
    // revoked. Without the retry this surfaces as a bare 401, which reads as a
    // bad key.
    d.token = 'tok-stale';
    seen.length = 0;
    const res = await d.test();
    assert.ok(res.ok);
    assert.ok(seen.some((r) => r.path === '/v2/token'), 'it did not re-authenticate');
  });

  test('an existing server is matched however the cloud spelled the URL back', async () => {
    // Yealink echoes back what it stored, not what was sent. An exact string
    // compare misses a dropped trailing slash or a lower-cased host, and the
    // miss is silent and cumulative: a second server entry is created, and
    // again on the next registration, until the account is full of near
    // identical entries and each phone points at whichever was made that day.
    const url = 'https://Portal.Example/prov/tok/';
    for (const asStored of [
      'https://Portal.Example/prov/tok/',
      'https://Portal.Example/prov/tok',      // trailing slash dropped
      'https://portal.example/prov/tok/',     // host lower-cased
      'https://portal.example:443/prov/tok',  // default port spelled out
    ]) {
      assert.ok(sameProvisioningUrl(asStored, url), `${asStored} did not match`);
    }
  });

  test('but a different account is never matched', async () => {
    // The provisioning token lives in the path and is the only thing that
    // distinguishes two accounts, so the path is compared exactly apart from
    // its trailing slash. Matching loosely here would point one company's
    // phones at another company's configuration.
    for (const other of [
      'https://portal.example/prov/DIFFERENT/',
      'https://portal.example/prov/tok/extra',
      'https://elsewhere.example/prov/tok/',
      'http://portal.example/prov/tok/',      // a different scheme is a different address
      '',
    ]) {
      assert.ok(!sameProvisioningUrl(other, 'https://portal.example/prov/tok/'), `${other} matched`);
    }
  });

  test('registering finds the existing server rather than making another', async () => {
    seen.length = 0;
    seen.serverExists = true;
    const res = await driver().register({
      mac: '805ec0112233',
      url: 'https://portal.example/prov/tok/',
      user: 'u',
      password: 'p',
    });
    assert.equal(res.server_id, '42');
    assert.ok(!seen.some((r) => r.path === '/v2/rps/servers'), 'it created a second server');
    assert.ok(seen.some((r) => r.path === '/v2/rps/devices'));
  });

  test('the serial goes on the device record under the name YMCS reads', async () => {
    // YMCS identifies a handset by MAC and Machine ID -- their label for the
    // serial on the sticker underneath -- and a phone built before 2018 will
    // not accept a redirection with only the first. Pinned on the wire rather
    // than at the driver's edge, because the failure this guards is a field
    // sent under a name YMCS does not read: the device is created without it,
    // the call returns success, and nothing is wrong until a phone refuses.
    seen.length = 0;
    seen.serverExists = true;
    await driver().register({
      mac: '805ec0112233',
      url: 'https://portal.example/prov/tok/',
      user: 'u',
      password: 'p',
      serial: 'SN-12345',
    });
    const add = seen.find((r) => r.path === '/v2/rps/devices');
    assert.equal(JSON.parse(add.body).sn, 'SN-12345');
  });

  test('and is left out entirely when there is none', async () => {
    // Not sent as an empty string. A blank Machine ID is a value YMCS may
    // reject or store, and either is worse than the field being absent -- this
    // is every handset recorded before the portal collected serials.
    seen.length = 0;
    seen.serverExists = true;
    await driver().register({
      mac: '805ec0112233',
      url: 'https://portal.example/prov/tok/',
      user: 'u',
      password: 'p',
      serial: '',
    });
    const add = seen.find((r) => r.path === '/v2/rps/devices');
    assert.ok(!('sn' in JSON.parse(add.body)));
  });

  test('a serial field YMCS does not recognise costs the serial, not the registration', async () => {
    // The field name could not be verified against a live account, and a
    // wrong one must not be able to stop an estate registering. If YMCS
    // answers and refuses the request carrying it, the device is registered
    // without it and the caller is told why.
    seen.length = 0;
    seen.serverExists = true;
    seen.refuseDeviceWithSerial = true;

    const res = await driver().register({
      mac: '805ec0112233',
      url: 'https://portal.example/prov/tok/',
      user: 'u',
      password: 'p',
      serial: 'SN-12345',
    });

    assert.equal(res.ok, true, 'the phone was left unregistered over a field name');
    assert.match(res.warning, /\bsn\b/);
    // Two attempts: the second carries no serial at all.
    const adds = seen.filter((r) => r.path === '/v2/rps/devices').map((r) => JSON.parse(r.body));
    assert.equal(adds.length, 2);
    assert.equal(adds[0].sn, 'SN-12345');
    assert.ok(!('sn' in adds[1]));
  });

  test('an update the cloud will not take as an add replaces the record', async () => {
    // The question behind this: does a changed serial go to YMCS as an update,
    // or does the record have to be replaced? Their API does not say, and
    // guessing either way is wrong half the time -- so it does not guess. The
    // add is tried, and only when YMCS refuses it is the old record removed
    // and a new one put in its place.
    seen.serverExists = true;
    seen.refuseDuplicate = true;
    // The vendor already holds this MAC -- which is the only situation in
    // which anything may be deleted.
    seen.held = true;

    const res = await driver().register({
      mac: '805ec0112233',
      url: 'https://portal.example/prov/tok/',
      user: 'u',
      password: 'p',
      serial: 'SN-NEW',
      replace: true,
    });

    assert.equal(res.replaced, true);
    // Delete, then add -- and in that order, not before it. Removing first
    // would leave a phone unregistered whenever the add then failed.
    // Ask first, then delete, then add. The listDevices in the middle is the
    // whole point: nothing is removed until YMCS confirms it holds this MAC.
    const order = seen.filter((r) => r.path.startsWith('/v2/rps/')).map((r) => r.path);
    assert.deepEqual(order.slice(-4), [
      '/v2/rps/devices',
      '/v2/rps/listDevices',
      '/v2/rps/deleteDevices',
      '/v2/rps/devices',
    ]);
    const last = JSON.parse(seen.at(-1).body);
    assert.equal(last.sn, 'SN-NEW');
  });

  test('each account gets its own server entry, named for the account', async () => {
    /**
     * Every account used to get the same name: `Skyway <hostname>`, where the
     * hostname is the deployment's and only the token in the path differs. A
     * reseller with thirty customers had thirty entries with one name between
     * them.
     *
     * Two costs. The console cannot answer "which of these is this customer's,
     * and is the phone pointed at it" -- which is exactly the question asked
     * when a registered phone is not fetching. And a cloud that treats the
     * name as a key at all would have the accounts colliding.
     */
    await driver().register({
      mac: '805ec0110001',
      url: 'https://portal.example/prov/tok-acme/',
      user: 'prov-acme',
      password: 'p',
    });
    const made = seen.filter((r) => r.path === '/v2/rps/servers').map((r) => JSON.parse(r.body));
    assert.equal(made.at(-1).serverName, 'Skyway prov-acme');
    assert.equal(made.at(-1).url, 'https://portal.example/prov/tok-acme/');
  });

  test('two accounts on one deployment never share a server name', () => {
    const a = redirectServerName({ url: 'https://portal.example/prov/aaa/', user: 'prov-acme' });
    const b = redirectServerName({ url: 'https://portal.example/prov/bbb/', user: 'prov-initech' });
    assert.notEqual(a, b);
    // And still not when there is no credential to name them by -- the URL is
    // what actually distinguishes two accounts, so it is what the fallback
    // hashes.
    const x = redirectServerName({ url: 'https://portal.example/prov/aaa/' });
    const y = redirectServerName({ url: 'https://portal.example/prov/bbb/' });
    assert.notEqual(x, y);
  });

  test('YMCS refusing because the serial is required is not retried without it', async () => {
    /**
     * The wording a live account actually produced:
     *
     *   Can not be empty -- sn: Can not be empty
     *
     * which is YMCS's envelope carrying details:[{field:'sn'}]. It settled the
     * field name -- it had been guessed as `machineId` from their console
     * label, and a serial recorded in the portal was going out under a name
     * YMCS does not read.
     *
     * It also has to be told apart from the refusal the fallback is for. That
     * fallback drops the serial and adds the device without it, which is right
     * when YMCS did not *recognise* the field and exactly wrong when YMCS is
     * demanding it: the second call is refused identically, and a success
     * would register the handset without the number the account requires.
     */
    seen.refuseDeviceAlways = 'Can not be empty -- sn: Can not be empty';

    await assert.rejects(
      driver().register({
        mac: '805ec0112233',
        url: 'https://portal.example/prov/tok/',
        user: 'u',
        password: 'p',
        serial: 'SN-12345',
      }),
      /sn: Can not be empty/,
    );

    // One add, not two. The fallback must not have fired.
    const adds = seen.filter((r) => r.path === '/v2/rps/devices');
    assert.equal(adds.length, 1);
    assert.equal(JSON.parse(adds[0].body).sn, 'SN-12345');
  });

  test('a duplicate on an account that requires the serial is replaced, not retried without it', async () => {
    /**
     * The exchange a live account produced, line for line, with the serial
     * on the row and on the screen:
     *
     *   -> devices {mac, serverId, sn: "801111H010003136"}
     *   <- 400 800003 "Resource already exists"  details: [{field: <mac>}]
     *   -> devices {mac, serverId}                       (the fallback, no sn)
     *   <- 400 900400 "Can not be empty"          details: [{field: "sn"}]
     *
     * The second answer was recorded, the portal said the serial was missing,
     * and the operator typed it in twice more. The fallback fired on a refusal
     * that had nothing to do with the serial, and its own answer hid the
     * duplicate that the replace path exists for.
     */
    seen.serverExists = true;
    seen.held = true;
    seen.realDuplicate = true;
    seen.requireSerial = true;

    const res = await driver().register({
      mac: '805ec0112233',
      url: 'https://portal.example/prov/tok/',
      user: 'u',
      password: 'p',
      serial: '801111H010003136',
    });
    assert.equal(res.ok, true);
    assert.equal(res.replaced, true);
    assert.equal(res.warning, undefined, 'registered with its serial, not without');

    // Every add carried the serial. Not one went out without it.
    const adds = seen.filter((r) => r.path === '/v2/rps/devices').map((r) => JSON.parse(r.body));
    assert.equal(adds.length, 2, 'refused once as a duplicate, then accepted after the replace');
    for (const a of adds) assert.equal(a.sn, '801111H010003136');
    const order = seen.filter((r) => r.path.startsWith('/v2/rps/')).map((r) => r.path);
    assert.deepEqual(order.slice(-4), [
      '/v2/rps/devices',
      '/v2/rps/listDevices',
      '/v2/rps/deleteDevices',
      '/v2/rps/devices',
    ]);
  });

  test('and a refusal about something other than the serial is reported as itself', async () => {
    // When YMCS then denies holding the MAC, "already exists" cannot be
    // reconciled -- and what the row must say is "already exists", not the
    // answer to a retry this driver invented. The operator acts on the
    // sentence recorded. The stub confirms only 805ec0112233; any other MAC
    // is one it denies.
    seen.serverExists = true;
    seen.held = true;
    seen.realDuplicate = true;
    seen.requireSerial = true;

    await assert.rejects(
      driver().register({
        mac: '805ec0999999',
        url: 'https://portal.example/prov/tok/',
        user: 'u',
        password: 'p',
        serial: '801111H010003136',
      }),
      (err) => /Resource already exists/.test(err.message) && !/Can not be empty/.test(err.message),
    );
    const adds = seen.filter((r) => r.path === '/v2/rps/devices').map((r) => JSON.parse(r.body));
    assert.equal(adds.length, 1);
    assert.equal(adds[0].sn, '801111H010003136');
  });

  test('when the retry without the serial is refused too, the first answer is the one reported', async () => {
    // An account that rejects the serial field by name and then rejects the
    // add without it. The first refusal is about the request this portal
    // meant to send; the second is about one the driver invented. The row
    // has to carry the first, or the operator is sent chasing the wrong one.
    seen.serverExists = true;
    seen.refuseDeviceWithSerial = true;
    seen.requireSerial = true;

    await assert.rejects(
      driver().register({
        mac: '805ec0112233',
        url: 'https://portal.example/prov/tok/',
        user: 'u',
        password: 'p',
        serial: 'SN-12345',
      }),
      (err) => /unknown field/.test(err.message) && !/Can not be empty/.test(err.message),
    );
    const adds = seen.filter((r) => r.path === '/v2/rps/devices');
    assert.equal(adds.length, 2, 'the fallback was tried, once');
  });

  test('a MAC YMCS already holds is reconciled whatever this portal believed', async () => {
    /**
     * Reported from a live deployment: zero-touch stuck on "resource already
     * exists", and Retry doing nothing at all.
     *
     * `replace` is set from this portal's own `redirect_status`, and it used
     * to be what permitted the replacement. Phones bought through a vendor
     * channel frequently arrive already in the account, so the very first add
     * is refused as a duplicate, the row is written `failed`, and every
     * attempt after it reads that row, declines to replace, and fails
     * identically. There is no way out: the sweep, the Retry button and the
     * bulk register all read the same field.
     *
     * YMCS refusing the add *is* YMCS saying a record exists, which is better
     * evidence than a guess made here.
     */
    seen.refuseDuplicate = true;
    seen.held = true;

    const res = await driver().register({
      mac: '805ec0112233',
      url: 'https://portal.example/prov/tok/',
      user: 'u',
      password: 'p',
      // Not passed: the caller believes this MAC is not registered, which is
      // exactly the state a first failure leaves behind.
    });
    assert.equal(res.replaced, true);
  });

  test('and still not when YMCS denies holding it', async () => {
    // Both conditions that made this safe survive. A cloud refusing as a
    // duplicate and then denying it holds the MAC is contradicting itself,
    // and the safe reading of a contradiction is to touch nothing -- which is
    // what stops an unrelated refusal deleting somebody's device.
    seen.refuseDuplicate = true;
    seen.held = true;
    const d = driver();
    d.checkMac = async () => ({ known: false });

    await assert.rejects(
      d.register({
        mac: '805ec0112233',
        url: 'https://portal.example/prov/tok/',
        user: 'u',
        password: 'p',
        replace: true,
      }),
      /already exists/,
    );
    assert.ok(!seen.some((r) => r.path === '/v2/rps/deleteDevices'));
  });

  test('an add that keeps failing never deletes the record it could not replace', async () => {
    // The regression this exists for. Any refusal used to mean "it must
    // already be there", so a MAC the add was failing on for an unrelated
    // reason was deleted and then not re-added -- the second add failed
    // exactly like the first. Editing a phone made it vanish from the vendor's
    // console entirely, which is strictly worse than the stale record the
    // replacement was for.
    seen.serverExists = true;
    seen.refuseDeviceAlways = true;

    await assert.rejects(() =>
      driver().register({
        mac: '805ec0112233',
        url: 'https://portal.example/prov/tok/',
        user: 'u',
        password: 'p',
        replace: true,
      }));

    assert.ok(
      !seen.some((r) => r.path === '/v2/rps/deleteDevices'),
      'it deleted a device record it was never going to put back',
    );
  });

  test('and does not delete one the vendor does not hold', async () => {
    // The other half of the same rule. A MAC YMCS has never heard of cannot be
    // the reason an add was refused, so there is nothing to replace -- and the
    // real refusal has to reach the operator instead of being buried under a
    // delete-and-retry.
    seen.serverExists = true;
    seen.refuseDeviceAlways = true;

    await assert.rejects(() =>
      driver().register({
        mac: 'aabbccddeeff', // not the MAC the stub admits to holding
        url: 'https://portal.example/prov/tok/',
        user: 'u',
        password: 'p',
        replace: true,
      }));
    assert.ok(!seen.some((r) => r.path === '/v2/rps/deleteDevices'));
  });

  test('nothing is deleted when the add is simply accepted', async () => {
    // The happy path must not churn the vendor. An edit that YMCS takes as an
    // update should never briefly leave a handset with no record at all.
    seen.length = 0;
    seen.serverExists = true;
    await driver().register({
      mac: '805ec0112233',
      url: 'https://portal.example/prov/tok/',
      user: 'u',
      password: 'p',
      serial: 'SN-NEW',
      replace: true,
    });
    assert.ok(!seen.some((r) => r.path === '/v2/rps/deleteDevices'), 'it deleted a record it did not need to');
  });

  test('but a refusal that has nothing to do with the serial still stands', async () => {
    // The fallback is for one specific doubt. A MAC YMCS does not recognise
    // must still fail loudly -- retrying it without the serial would turn a
    // real, actionable refusal into a success and a phone that never provisions.
    seen.length = 0;
    seen.serverExists = true;
    seen.refuseDeviceAlways = true;
    await assert.rejects(
      () =>
        driver().register({
          mac: '805ec0112233',
          url: 'https://portal.example/prov/tok/',
          user: 'u',
          password: 'p',
          serial: 'SN-12345',
        }),
      /not found/i,
    );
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
    assert.equal(res.server_id, '43');
    const add = seen.find((r) => r.path === '/v2/rps/servers');
    assert.ok(add);
    assert.equal(JSON.parse(add.body).url, 'https://portal.example/prov/tok/');
    assert.equal(JSON.parse(add.body).authName, 'u');
  });

  test('unregistering deletes by MAC', async () => {
    seen.length = 0;
    await driver().unregister({ mac: '805ec0112233' });
    const del = seen.find((r) => r.path === '/v2/rps/deleteDevices');
    assert.deepEqual(JSON.parse(del.body), { ids: ['805ec0112233'], idType: 'mac' });
  });

  test('the MAC check tells a known handset from an unknown one', async () => {
    assert.equal((await driver().checkMac('805ec0112233')).known, true);
    assert.equal((await driver().checkMac('001122334455')).known, false);
  });

  test('only a list that came back empty is the MAC being absent', async () => {
    // A removal that failed is treated as done on the strength of this.
    assert.equal((await driver().checkMac('001122334455')).absent, true);
    assert.equal((await driver().checkMac('805ec0112233')).absent, false);
    const blank = await driver().checkMac('0000000000ff');
    assert.equal(blank.known, false);
    assert.equal(blank.absent, false);
  });

  test('a refusal carries YMCS’s own words and the field it names', async () => {
    // "Parameter missing" on its own does not say which parameter, and the
    // envelope's `details` array is where YMCS puts that. Dropping it turns a
    // one-line fix into a support ticket, so it is folded into the message.
    seen.refuse = true;
    seen.serverExists = false;
    const err = await driver()
      .register({ mac: '805ec0112233', url: 'https://portal.example/prov/tok/' })
      .then(() => null, (e) => e);
    seen.refuse = false;

    assert.ok(err, 'the refusal was swallowed');
    assert.match(err.message, /Parameter missing/);
    assert.match(err.message, /serverId: must not be null/);
    assert.equal(err.details?.vendor_code, '900444');
    assert.equal(err.details?.http_status, 400);
    assert.equal(err.details?.path, '/v2/rps/servers');
  });

  test('a MAC is still required before anything is sent', async () => {
    seen.length = 0;
    await assert.rejects(
      () => driver().register({ mac: '', url: 'https://portal.example/prov/tok/' }),
      (err) => err.status === 422,
    );
    assert.equal(seen.length, 0, 'it called YMCS before checking its own arguments');
  });

  test('a bad access key is refused at the token exchange, not later', async () => {
    const bad = new YmcsRedirect({ keyId: 'AK-test', secret: 'wrong', baseUrl: base });
    await assert.rejects(
      () => bad.test(),
      (err) => {
        assert.match(err.message, /Invalid request header/);
        assert.equal(err.details?.path, '/v2/token');
        assert.equal(err.details?.http_status, 401);
        return true;
      },
    );
  });

  test('an unreachable host is told apart from a refused one', async () => {
    const gone = new YmcsRedirect({ keyId: 'k', secret: 's', baseUrl: 'http://127.0.0.1:1' });
    await assert.rejects(
      () => gone.test(),
      (err) => /Could not reach YMCS/.test(err.message) && err.details?.retry === true,
    );
  });

  test('the secret never appears on a request', async () => {
    seen.length = 0;
    await driver().test();
    for (const req of seen) {
      assert.ok(!JSON.stringify(req.body).includes('sh-secret'), `${req.path} body carried the secret`);
    }
    // It does go out base64'd in the Basic header on the token call, which is
    // what Basic auth is -- over TLS, and only to the token endpoint.
    assert.ok(seen[0].headers.authorization.startsWith('Basic '));
    assert.ok(!seen[1].headers.authorization.startsWith('Basic '));
  });
});
