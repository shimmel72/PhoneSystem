import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  FANVIL_AP_PASSWORD_MAX, FanvilRedirect, fanvilGroupName, fanvilMac, fanvilServerParts, fanvilUpdateMode,
  redirectDriver,
} from '../src/services/redirect-provider.js';
import { VENDOR_PASSWORD_MAX } from '../src/services/device-redirect.js';

/**
 * Fanvil's Device Provisioning Service (FDPS).
 *
 * A third vendor cloud, and the one that is shaped least like the other two.
 * What is pinned here is everything that would otherwise fail quietly:
 *
 *   *The envelope.* Success is code 200, not 0. FDPS answers HTTP 200 carrying
 *   code 400 for a rejected field, so a driver that trusted the status would
 *   record a refusal as a phone that had been registered -- and the handset
 *   comes up blank at a customer site with every screen here saying it is
 *   fine. That is the single most expensive mistake available in this file.
 *
 *   *The URL taken apart.* Fanvil does not store a URL. A configuration group
 *   holds the protocol as a number, the address and the port in three separate
 *   fields, and the address has to keep the path -- every account here is
 *   distinguished only by the token in its path.
 *
 *   *One group per account, found by name.* Fanvil looks a group up by name,
 *   so the name is a key. Two accounts sharing one would send the second one's
 *   phones to the first one's URL.
 *
 *   *Nothing is disturbed on a refusal that is not a duplicate.* The same rule
 *   the Yealink drivers carry, for the same reason it was written down there.
 */

let server;
let base;
let seen;
let tokensIssued;

const CLIENT = 'fdps-client';
const SECRET = 'fdps-secret';
const URL_A = 'https://portal.example/prov/aaaabbbbccccddddeeeeffff00001111/';
const URL_B = 'https://portal.example/prov/1111000affffeeeeddddccccbbbbaaaa/';

const handler = (req, res) => {
  const url = new URL(req.url, 'http://x');
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    seen.push({ method: req.method, path: url.pathname, query: url.searchParams, headers: req.headers, body });
    const reply = (status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    /** FDPS's own envelope. Note that a refusal still comes back HTTP 200. */
    const ok = (data) => reply(200, { code: 200, msg: 'success', data });
    const no = (code, msg) => reply(200, { code, msg, data: null });

    if (url.pathname === '/oapi/oauth/token') {
      const sent = JSON.parse(body || '{}');
      if (seen.revoked || sent.clientId !== CLIENT || sent.clientSecret !== SECRET) {
        return no(401, 'client credentials are invalid');
      }
      tokensIssued += 1;
      seen.liveToken = `fdps-tok-${tokensIssued}`;
      return ok({ access_token: seen.liveToken, token_type: 'Bearer', expires_in: 7200 });
    }

    // Ping is documented as needing no authentication, which is exactly why
    // test() must not lean on it. Answered here without checking the bearer so
    // a driver that did would pass and be wrong.
    if (url.pathname === '/oapi/ping') return ok('pong');

    if (req.headers.authorization !== `Bearer ${seen.liveToken}`) {
      return reply(401, { code: 401, msg: 'token invalid', data: null });
    }

    if (url.pathname === '/oapi/groups/byName') {
      const name = url.searchParams.get('groupName');
      const row = seen.groups.get(name);
      return row ? ok(row) : no(400, 'group does not exist');
    }
    if (url.pathname === '/oapi/groups' && req.method === 'GET') {
      return ok([...seen.groups.values()]);
    }
    if (url.pathname === '/oapi/devices' && req.method === 'GET') {
      const page = Number(url.searchParams.get('page') || 1);
      const per = Number(url.searchParams.get('limit') || 500);
      seen.pagesAsked = (seen.pagesAsked ?? 0) + 1;
      // A cloud that does not honour `page`: every request comes back as a
      // full page of the same rows, and it claims there are far more. Nothing
      // in the answer can end the loop, so only the caller's own limit can.
      if (seen.ignoresPaging) {
        return ok({
          list: Array.from({ length: per }, (_, i) => ({ mac: `0C:38:3E:00:00:${String(i % 100).padStart(2, '0')}` })),
          total: 1e6,
          page,
          limit: per,
        });
      }
      // FDPS's paginated list, reporting a total the way the real one does.
      const all = [...seen.held.keys()].map((mac) => ({ mac, model: 'X4U', groupName: 'skyway-x' }));
      return ok({ list: all.slice((page - 1) * per, page * per), total: all.length, page, limit: per });
    }
    if (url.pathname === '/oapi/groups' && req.method === 'POST') {
      const sent = JSON.parse(body || '{}');
      if (seen.refuseGroup) return no(400, 'group quota exceeded');
      seen.groupId += 1;
      seen.groups.set(sent.groupName, {
        id: seen.groupId,
        cfgName: sent.groupName,
        // Read back the way FDPS describes a group: the values live under
        // configGroupValue, not under the key they were sent as.
        configGroupValue: { id: String(seen.groupId), ...sent.json },
      });
      // Documented as a bare result with no fields, which is why the driver
      // has to read the group back by name to learn its id.
      return ok(null);
    }

    if (url.pathname === '/oapi/devices' && req.method === 'POST') {
      const sent = JSON.parse(body || '{}');
      if (seen.refuseDeviceAlways) return no(403, 'mac_not_belong_to_you');
      if (seen.held.has(sent.mac)) return no(400, 'device already exists');
      seen.held.set(sent.mac, sent.configId);
      return ok(null);
    }

    const one = /^\/oapi\/devices\/([0-9A-F:]{17})(\/exists)?$/.exec(url.pathname);
    if (one) {
      const [, mac, exists] = one;
      // One MAC it answers about with no verdict.
      if (exists) return ok(mac === '00:00:00:00:00:FF' ? null : seen.held.has(mac));
      if (req.method === 'DELETE') {
        seen.held.delete(mac);
        return ok(null);
      }
      if (req.method === 'PUT') {
        const sent = JSON.parse(body || '{}');
        if (!seen.held.has(mac)) return no(400, 'device does not exist');
        seen.held.set(mac, sent.configId);
        return ok(null);
      }
    }

    reply(404, { code: 404, msg: 'not found', data: null });
  });
};

before(async () => {
  server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server?.close());

beforeEach(() => {
  seen = [];
  seen.groups = new Map();
  seen.held = new Map();
  seen.groupId = 0;
  tokensIssued = 0;
  // Every test starts as a deployment that has not set the update mode; the
  // ones about it set it themselves.
  delete process.env.FANVIL_PF_MODE;
});

const driver = () => new FanvilRedirect({ keyId: CLIENT, secret: SECRET, baseUrl: base });
/** The group the driver would make for this URL and download username. */
const ours = (url, user) => fanvilGroupName(url, { user, mode: '1' });
const paths = () => seen.map((r) => `${r.method} ${r.path}`);

describe('taking a provisioning URL apart the way Fanvil stores one', () => {
  test('https becomes protocol 5, and the path stays on the address', () => {
    assert.deepEqual(fanvilServerParts('https://portal.example/prov/abc123/'), {
      pfProt: '5',
      // The path is the whole point. A host on its own would send every
      // customer's handsets to one address, where each is a MAC that account
      // does not own and every fetch is a 404.
      pfIp: 'portal.example/prov/abc123',
      pfPort: '443',
    });
  });

  test('http is protocol 4', () => {
    assert.equal(fanvilServerParts('http://portal.example/prov/abc/').pfProt, '4');
    assert.equal(fanvilServerParts('http://portal.example/prov/abc/').pfPort, '80');
  });

  test('an explicit port goes in its own field and not on the address as well', () => {
    const parts = fanvilServerParts('https://portal.example:8443/prov/abc/');
    assert.equal(parts.pfIp, 'portal.example/prov/abc');
    assert.equal(parts.pfPort, '8443');
  });

  test('the scheme is never left on the front of the address', () => {
    // It is already pfProt. A phone that prefixes a scheme of its own to
    // "https://host" fetches nothing at all.
    for (const url of ['https://a.example/prov/x/', 'http://a.example:81/prov/x/']) {
      assert.doesNotMatch(fanvilServerParts(url).pfIp, /:\/\//);
    }
  });
});

describe('the name of the group that carries one account URL', () => {
  test('the same URL always names the same group', () => {
    assert.equal(fanvilGroupName(URL_A), fanvilGroupName(URL_A));
  });

  test('two accounts never share a name', () => {
    // Fanvil finds a group by name, so a shared name is a shared group -- and
    // the second account's phones would be sent to the first account's URL.
    assert.notEqual(fanvilGroupName(URL_A), fanvilGroupName(URL_B));
  });

  test('with no mode given the name is the original hash of the URL alone', () => {
    // That is what every group made before the portal wrote a mode is called,
    // and how --link finds the one an account still has.
    assert.match(fanvilGroupName(URL_A), /^skyway-[0-9a-f]{12}$/);
    assert.equal(fanvilGroupName(URL_A), fanvilGroupName(URL_A, { user: 'prov-acme', mode: '' }));
  });

  test('with a mode the name changes, and follows the username too', () => {
    // A group is never edited, only superseded, so everything the portal
    // decides about it is in the name: the URL, the credential it carries and
    // the mode. Changing any of them is a new group on the next registration.
    const plain = fanvilGroupName(URL_A);
    const moded = fanvilGroupName(URL_A, { user: 'prov-acme', mode: '1' });
    assert.notEqual(moded, plain);
    assert.match(moded, /^skyway-[0-9a-f]{12}$/);
    assert.equal(moded, fanvilGroupName(URL_A, { user: 'prov-acme', mode: '1' }));
    assert.notEqual(moded, fanvilGroupName(URL_A, { user: 'prov-acme-2', mode: '1' }));
    assert.notEqual(moded, fanvilGroupName(URL_A, { user: 'prov-acme', mode: '2' }));
    assert.notEqual(moded, fanvilGroupName(URL_B, { user: 'prov-acme', mode: '1' }));
  });
});

describe('the update mode written into a group', () => {
  test('is Update After Reboot unless overridden', () => {
    // 1 was read off a live group after it was edited to "Update After
    // Reboot" in the Fanvil console, not taken from a manual.
    assert.equal(fanvilUpdateMode(), '1');
  });

  test('is the number FANVIL_PF_MODE holds when it is set', () => {
    process.env.FANVIL_PF_MODE = ' 2 ';
    assert.equal(fanvilUpdateMode(), '2');
  });

  test('anything but a small number is refused before it reaches Fanvil', async () => {
    // A mode Fanvil does not recognise is not refused by Fanvil: the phone
    // applies it as whatever that number means on its firmware, silently.
    process.env.FANVIL_PF_MODE = 'after-reboot';
    assert.throws(() => fanvilUpdateMode(), /FANVIL_PF_MODE/);
    await assert.rejects(
      driver().register({ mac: '0c383e112233', url: URL_A, user: 'u', password: 'p' }),
      /FANVIL_PF_MODE/,
    );
    assert.equal(seen.filter((r) => r.path !== '/oapi/oauth/token').length, 0, 'nothing was sent to Fanvil');
  });

  test('an override goes into every group the driver creates, and into its name', async () => {
    process.env.FANVIL_PF_MODE = '2';
    await driver().register({ mac: '0c383e112233', url: URL_A, user: 'prov-acme', password: 'pw' });
    const made = seen.find((r) => r.method === 'POST' && r.path === '/oapi/groups');
    const body = JSON.parse(made.body);
    assert.equal(body.groupName, fanvilGroupName(URL_A, { user: 'prov-acme', mode: '2' }));
    assert.notEqual(body.groupName, ours(URL_A, 'prov-acme'));
    assert.equal(body.json.pfMode, '2');
    assert.equal(body.json.apUsername, 'prov-acme');
  });

  test('supersedes the group made before the portal wrote one, rather than editing it', async () => {
    // What a live account looks like on the day of this upgrade: one group
    // per account, made by this driver, carrying pfMode=0 and every phone that
    // was ever registered. FDPS cannot edit it. The next registration must
    // land in a new group carrying the mode, leave the old one alone, and say
    // nothing alarming -- this is the migration working, not a fault.
    seen.groups.set(fanvilGroupName(URL_A), {
      id: 7,
      cfgName: fanvilGroupName(URL_A),
      configGroupValue: { ...fanvilServerParts(URL_A), apUsername: 'prov-acme', pfMode: '0' },
    });

    const out = await driver().register({ mac: '0c383e112233', url: URL_A, user: 'prov-acme', password: 'pw' });
    assert.equal(out.ok, true);
    assert.equal(out.warning, undefined);
    assert.equal(seen.groups.size, 2, 'a new group beside the old one');
    assert.ok(seen.groups.has(fanvilGroupName(URL_A)), 'the old group is left where it was');
    const fresh = seen.groups.get(ours(URL_A, 'prov-acme'));
    assert.equal(fresh.configGroupValue.pfMode, '1');
    assert.equal(seen.held.get('0C:38:3E:11:22:33'), fresh.id, 'the phone is bound to the new group');

    // And a phone that was in the old group is moved by registering it again,
    // which is the one action the portal already has for it.
    seen.held.set('0C:38:3E:44:55:66', 7);
    const moved = await driver().register({ mac: '0c383e445566', url: URL_A, user: 'prov-acme', password: 'pw' });
    assert.equal(moved.replaced, true);
    assert.equal(seen.held.get('0C:38:3E:44:55:66'), fresh.id);
    assert.equal(seen.groups.size, 2, 'and no third group was made for it');
  });

  test('supersedes a group from the release that wrote the mode but not the switch', async () => {
    // The release before this one named a group for URL, username and mode
    // alone, and wrote no apSaveAuto. That group is pinned here as the
    // previous release spelled it, so this test says what a deployment that
    // registered a phone on that release gets: a new group, not a warning.
    const { createHash } = await import('node:crypto');
    const previous = `skyway-${createHash('sha256').update(`${URL_A}\nprov-acme\n1`).digest('hex').slice(0, 12)}`;
    assert.notEqual(previous, ours(URL_A, 'prov-acme'));
    seen.groups.set(previous, {
      id: 8,
      cfgName: previous,
      configGroupValue: { ...fanvilServerParts(URL_A), apUsername: 'prov-acme', pfMode: '1', apSaveAuto: '0' },
    });

    const out = await driver().register({ mac: '0c383e112233', url: URL_A, user: 'prov-acme', password: 'pw' });
    assert.equal(out.ok, true);
    assert.equal(out.warning, undefined);
    const fresh = seen.groups.get(ours(URL_A, 'prov-acme'));
    assert.equal(fresh.configGroupValue.apSaveAuto, '1');
    assert.equal(seen.held.get('0C:38:3E:11:22:33'), fresh.id);
  });
});

describe('the MAC as FDPS spells it', () => {
  test('colon separated and upper case, from the hex digits alone', () => {
    assert.equal(fanvilMac('0c383e112233'), '0C:38:3E:11:22:33');
    assert.equal(fanvilMac('0C:38:3E:11:22:33'), '0C:38:3E:11:22:33');
    assert.equal(fanvilMac('0c-38-3e-11-22-33'), '0C:38:3E:11:22:33');
  });

  test('nothing but hex digits survives, so it is safe in a URL path', () => {
    // The MAC is interpolated into /oapi/devices/{mac}. Built from the hex
    // rather than by inserting separators into what was passed, there is
    // nothing left that could become a path segment of its own.
    assert.equal(fanvilMac('0c383e112233/../../groups'), '0C:38:3E:11:22:33');
  });
});

describe('registering a phone with FDPS', () => {
  test('a token is fetched with the client credentials, then carried as a bearer', async () => {
    await driver().register({ mac: '0c383e112233', url: URL_A, user: 'prov-acme', password: 'pw' });

    const token = seen.find((r) => r.path === '/oapi/oauth/token');
    assert.deepEqual(JSON.parse(token.body), {
      grantType: 'client_credentials',
      clientId: CLIENT,
      clientSecret: SECRET,
    });
    // Every call after it, and nothing signed: unlike either Yealink cloud
    // there is no nonce and no per-request signature.
    for (const call of seen.filter((r) => r.path !== '/oapi/oauth/token')) {
      assert.equal(call.headers.authorization, 'Bearer fdps-tok-1');
    }
  });

  test('the group carries the URL in pieces, with the download credentials', async () => {
    await driver().register({ mac: '0c383e112233', url: URL_A, user: 'prov-acme', password: 'pw' });

    const made = seen.find((r) => r.method === 'POST' && r.path === '/oapi/groups');
    assert.deepEqual(JSON.parse(made.body), {
      groupName: ours(URL_A, 'prov-acme'),
      json: {
        pfProt: '5',
        pfIp: 'portal.example/prov/aaaabbbbccccddddeeeeffff00001111',
        pfPort: '443',
        // Update After Reboot. Without it FDPS writes 0, Disable, and every
        // phone in the group is handed the address and told never to fetch.
        pfMode: '1',
        // Save Auto Provision Information. Without it FDPS writes 0 and the
        // phone forgets the credentials below before it fetches.
        apSaveAuto: '1',
        // Without these the phone is redirected here correctly and then
        // answered 401, because the provisioning endpoint asks for Basic auth
        // from any handset whose account has a credential.
        apUsername: 'prov-acme',
        apPassword: 'pw',
      },
    });
  });

  test('the device is bound to the group id read back, not to a name', async () => {
    const out = await driver().register({ mac: '0c383e112233', url: URL_A, user: 'u', password: 'p' });
    assert.equal(out.ok, true);
    assert.equal(out.server_id, '1');
    assert.deepEqual([...seen.held.entries()], [['0C:38:3E:11:22:33', 1]]);
  });

  test('a second phone on the same account reuses the one group', async () => {
    await driver().register({ mac: '0c383e112233', url: URL_A, user: 'u', password: 'p' });
    const before = seen.filter((r) => r.method === 'POST' && r.path === '/oapi/groups').length;
    await driver().register({ mac: '0c383e445566', url: URL_A, user: 'u', password: 'p' });
    const after = seen.filter((r) => r.method === 'POST' && r.path === '/oapi/groups').length;

    // One group per URL, not one per phone: the runaway this guards against
    // fills a console with near identical groups, one made every registration.
    assert.equal(before, 1);
    assert.equal(after, 1);
    assert.equal(seen.groups.size, 1);
  });

  test('two accounts get two groups', async () => {
    await driver().register({ mac: '0c383e112233', url: URL_A, user: 'u', password: 'p' });
    await driver().register({ mac: '0c383e445566', url: URL_B, user: 'u', password: 'p' });
    assert.equal(seen.groups.size, 2);
  });

  /**
   * The field length nobody here knew about.
   *
   * FDPS caps apPassword at 22 and the portal minted 24, so every Fanvil
   * registration on every account was refused with
   *
   *     apPassword exceeds maximum limit of 22
   *
   * The stub above answers whatever it is sent, which is exactly why this went
   * unnoticed -- a fake that accepts more than the real service does turns a
   * hard limit into something only a customer can discover.
   */
  describe('the password length FDPS actually allows', () => {
    test('what the portal generates is inside what Fanvil takes', () => {
      // The two constants have to stay on the right side of each other, and
      // this is the assertion that says so rather than a comment hoping they
      // do. The end-to-end half -- that a freshly minted account credential is
      // really this long -- needs a database and lives in
      // device-redirect.test.js.
      assert.ok(
        VENDOR_PASSWORD_MAX <= FANVIL_AP_PASSWORD_MAX,
        `a generated password of ${VENDOR_PASSWORD_MAX} cannot fit Fanvil's ${FANVIL_AP_PASSWORD_MAX}`,
      );
    });

    test('a password that is already too long is refused in our own words', async () => {
      // A backstop: ensureTenantCredentials replaces an over-long credential
      // before a registration is attempted, so nothing on the ordinary path
      // reaches this. What matters is that a driver handed one from somewhere
      // that skipped the replacement says so in terms somebody here can act on
      // -- Fanvil's own wording names a field of theirs and arrives on the
      // Devices screen looking like an outage.
      const long = 'x'.repeat(FANVIL_AP_PASSWORD_MAX + 1);
      const err = await driver()
        .register({ mac: '0c383e112233', url: URL_A, user: 'prov-acme', password: long })
        .then(() => null, (e) => e);

      assert.ok(err, 'a password Fanvil cannot store was accepted');
      assert.match(err.message, /provisioning password/i);
      assert.match(err.message, new RegExp(String(FANVIL_AP_PASSWORD_MAX)));
      assert.match(err.message, /Nothing has been sent to Fanvil/i);

      // And nothing was sent: a group half-made with a password Fanvil will
      // not store is worse than no group, because the console then shows one.
      assert.equal(seen.filter((r) => r.method === 'POST' && r.path === '/oapi/groups').length, 0);
      assert.equal(seen.groups.size, 0);
    });
  });
});

describe('a refusal is a refusal even when it arrives as HTTP 200', () => {
  test('code 400 in the envelope is not a registration', async () => {
    seen.refuseGroup = true;
    // The whole reason this file exists. FDPS answers 200 and puts the verdict
    // in the body, so reading the status would record this phone as registered
    // and leave somebody at a customer site with a blank handset and a portal
    // insisting everything is fine.
    await assert.rejects(
      driver().register({ mac: '0c383e112233', url: URL_A, user: 'u', password: 'p' }),
      /group quota exceeded/,
    );
    assert.equal(seen.held.size, 0);
  });

  test("the vendor's own code and the call it refused are both kept", async () => {
    seen.refuseDeviceAlways = true;
    const err = await driver()
      .register({ mac: '0c383e112233', url: URL_A, user: 'u', password: 'p' })
      .then(() => null, (e) => e);
    assert.match(err.message, /mac_not_belong_to_you/);
    assert.equal(err.details.vendor_code, 403);
    assert.equal(err.details.path, '/oapi/devices');
  });
});

describe('a MAC Fanvil already holds', () => {
  test('is moved to the right group with an edit, never a delete and re-add', async () => {
    await driver().register({ mac: '0c383e112233', url: URL_A, user: 'u', password: 'p' });
    seen.length = 0;

    const out = await driver().register({
      mac: '0c383e112233', url: URL_B, user: 'u', password: 'p', replace: true,
    });

    assert.equal(out.replaced, true);
    // A PUT and no DELETE. Fanvil has an edit endpoint, so unlike the Yealink
    // drivers there is never a moment when the handset is registered nowhere.
    assert.ok(paths().includes('PUT /oapi/devices/0C:38:3E:11:22:33'));
    assert.ok(!paths().some((p) => p.startsWith('DELETE')));
    assert.equal(seen.held.get('0C:38:3E:11:22:33'), 2);
  });

  test('is left exactly as it was when the refusal is about something else', async () => {
    await driver().register({ mac: '0c383e112233', url: URL_A, user: 'u', password: 'p' });
    seen.refuseDeviceAlways = true;
    seen.length = 0;

    await assert.rejects(
      driver().register({ mac: '0c383e112233', url: URL_A, user: 'u', password: 'p', replace: true }),
      /mac_not_belong_to_you/,
    );
    // Not a duplicate refusal, so nothing is touched. Acting on a guess is
    // what once made editing a phone remove it from the vendor's console.
    assert.ok(!paths().some((p) => p.startsWith('DELETE') || p.startsWith('PUT')));
    assert.equal(seen.held.get('0C:38:3E:11:22:33'), 1);
  });

  test('is repointed even when this portal did not think it was registered', async () => {
    /**
     * The row's own `redirect_status` used to be what permitted this, and that
     * cost a live deployment its zero-touch. Phones bought through a vendor
     * channel often arrive already in the account, so the very first add is
     * refused as a duplicate, the row is written `failed`, and every attempt
     * after it reads that row, declines to replace, and fails identically.
     * Stuck for good, with Retry doing nothing.
     *
     * The vendor refusing the add *is* the vendor saying a record exists. That
     * is better evidence than this portal's guess, and it is what permits the
     * reconciliation now.
     */
    await driver().register({ mac: '0c383e112233', url: URL_A, user: 'u', password: 'p' });
    seen.length = 0;

    // replace is not passed at all -- the caller believes nothing is there.
    const out = await driver().register({ mac: '0c383e112233', url: URL_B, user: 'u', password: 'p' });
    assert.equal(out.ok, true);
    assert.equal(out.replaced, true);
    assert.ok(paths().includes('PUT /oapi/devices/0C:38:3E:11:22:33'));
    assert.equal(seen.held.get('0C:38:3E:11:22:33'), 2);
  });

  test('but only when Fanvil confirms it actually holds the MAC', async () => {
    // Both safety conditions survive: the refusal has to be about a duplicate,
    // and the vendor has to say it holds this one. A cloud that refuses as a
    // duplicate and then denies holding it is contradicting itself, and the
    // safe reading of a contradiction is to touch nothing.
    seen.groups.set(fanvilGroupName(URL_A), { id: 5, configGroupValue: fanvilServerParts(URL_A) });
    const d = driver();
    d.checkMac = async () => ({ known: false });
    seen.held.set('0C:38:3E:11:22:33', 5);
    seen.length = 0;

    await assert.rejects(
      d.register({ mac: '0c383e112233', url: URL_B, user: 'u', password: 'p', replace: true }),
      /already exists/,
    );
    assert.ok(!paths().some((p) => p.startsWith('PUT') || p.startsWith('DELETE')));
  });
});

describe('a group that is not the one we would have made', () => {
  test('pointing somewhere else is refused, and nothing is bound to it', async () => {
    // The name is a hash of the URL, so this cannot happen by collision -- but
    // it can by somebody renaming a group in the console, and the cost is a
    // fleet sent to another account's address.
    seen.groups.set(ours(URL_A, 'u'), {
      id: 99,
      configGroupValue: { pfIp: 'somebody-else.example/prov/other', pfProt: '5' },
    });

    await assert.rejects(
      driver().register({ mac: '0c383e112233', url: URL_A, user: 'u', password: 'p' }),
      /somebody-else\.example/,
    );
    assert.equal(seen.held.size, 0);
  });

  test('carrying a different download username still registers, and says so', async () => {
    // The name follows the username the portal would write, so this is a
    // group somebody edited in the console after it was made.
    seen.groups.set(ours(URL_A, 'prov-acme'), {
      id: 99,
      configGroupValue: {
        ...fanvilServerParts(URL_A),
        apUsername: 'prov-someone-else',
      },
    });

    const out = await driver().register({ mac: '0c383e112233', url: URL_A, user: 'prov-acme', password: 'p' });
    // The phone is still sent here, so this is not a failure -- but it will be
    // answered 401 when it asks, and this warning is the only thing that could
    // ever explain why. FDPS has no endpoint for editing a group.
    assert.equal(out.ok, true);
    assert.match(out.warning, /prov-someone-else/);
    assert.match(out.warning, /delete it in the Fanvil console/);
  });

  test('with its update mode off still registers, and says what to change where', async () => {
    // Read back from a live account: a group this driver created carried
    // pfMode=0 beside the five fields it wrote. That is the phone's Update
    // Mode under Static Provisioning Server, 0 is Disable, and the phone
    // honoured it -- redirected, bound, and never fetched. Every group is made
    // with the mode now, so this is one edited in the console since; the
    // warning is the only thing on this side that can say so.
    seen.groups.set(ours(URL_A, 'prov-acme'), {
      id: 99,
      configGroupValue: { ...fanvilServerParts(URL_A), apUsername: 'prov-acme', pfMode: '0' },
    });

    const out = await driver().register({ mac: '0c383e112233', url: URL_A, user: 'prov-acme', password: 'p' });
    assert.equal(out.ok, true);
    assert.equal(seen.held.size, 1, 'the phone is still bound: the address is right, only the mode is off');
    assert.match(out.warning, /pfMode=0/);
    assert.match(out.warning, /Update After Reboot/);
    assert.match(out.warning, /Fanvil console/);
  });

  test('with its update mode on carries no such warning', async () => {
    seen.groups.set(ours(URL_A, 'prov-acme'), {
      id: 99,
      configGroupValue: { ...fanvilServerParts(URL_A), apUsername: 'prov-acme', pfMode: '1' },
    });
    const out = await driver().register({ mac: '0c383e112233', url: URL_A, user: 'prov-acme', password: 'p' });
    assert.equal(out.ok, true);
    assert.equal(out.warning, undefined);
  });

  test('both findings on one group are both reported', async () => {
    seen.groups.set(ours(URL_A, 'prov-acme'), {
      id: 99,
      configGroupValue: { ...fanvilServerParts(URL_A), apUsername: 'prov-someone-else', pfMode: '0' },
    });
    const out = await driver().register({ mac: '0c383e112233', url: URL_A, user: 'prov-acme', password: 'p' });
    assert.equal(out.ok, true);
    assert.match(out.warning, /prov-someone-else/);
    assert.match(out.warning, /pfMode=0/);
  });

  test('not keeping the credentials still registers, and says so', async () => {
    // The second fault found the same way as the first: with the update mode
    // written the live phone reached the portal, and asked with no
    // credentials at all, because the group carried apSaveAuto=0 and the
    // phone had not kept the ones FDPS gave it.
    seen.groups.set(ours(URL_A, 'prov-acme'), {
      id: 99,
      configGroupValue: { ...fanvilServerParts(URL_A), apUsername: 'prov-acme', pfMode: '1', apSaveAuto: '0' },
    });
    const out = await driver().register({ mac: '0c383e112233', url: URL_A, user: 'prov-acme', password: 'p' });
    assert.equal(out.ok, true);
    assert.match(out.warning, /apSaveAuto=0/);
    assert.match(out.warning, /Save Auto Provision Information/);
  });

  test('a group that tells us nothing about itself is reused rather than refused', async () => {
    // Treating an absent field as a mismatch would refuse to use a group on
    // every single registration, which is worse than what it guards against.
    seen.groups.set(ours(URL_A, 'u'), { id: 99 });
    const out = await driver().register({ mac: '0c383e112233', url: URL_A, user: 'u', password: 'p' });
    assert.equal(out.ok, true);
    assert.equal(out.warning, undefined);
  });
});

describe('removing a phone', () => {
  test('deletes the MAC and nothing else', async () => {
    await driver().register({ mac: '0c383e112233', url: URL_A, user: 'u', password: 'p' });
    await driver().register({ mac: '0c383e445566', url: URL_A, user: 'u', password: 'p' });
    await driver().unregister({ mac: '0c383e112233' });
    assert.deepEqual([...seen.held.keys()], ['0C:38:3E:44:55:66']);
  });

  test('only an explicit no is the MAC being absent', async () => {
    // A removal that failed is treated as done on the strength of this, so it
    // cannot be what an answer with nothing in it comes out as.
    seen.held.set('0C:38:3E:AA:BB:CC', 3);
    assert.equal((await driver().checkMac('0c383eaabbcc')).absent, false);
    assert.equal((await driver().checkMac('0c383e000001')).absent, true);
    const blank = await driver().checkMac('0000000000ff');
    assert.equal(blank.known, false);
    assert.equal(blank.absent, false);
  });
});

describe('listing what the account holds, for the platform console', () => {
  test('every device comes back', async () => {
    const d = driver();
    for (const mac of ['0c383e112233', '0c383e445566', '0c383e778899']) {
      await d.register({ mac, url: URL_A, user: 'u', password: 'p' });
    }
    const rows = await d.listDevices();
    assert.deepEqual(
      rows.map((r) => r.mac).sort(),
      ['0C:38:3E:11:22:33', '0C:38:3E:44:55:66', '0C:38:3E:77:88:99'],
    );
  });

  test('an empty account is an empty list, not a failure', async () => {
    assert.deepEqual(await driver().listDevices(), []);
  });

  test('a cloud that ignores the page number cannot loop for ever', { timeout: 10_000 }, async () => {
    // The bound that has to hold is the caller's own limit, not a page that
    // comes back short and not the total the cloud reports -- because a cloud
    // that ignores `page` gives neither. This one answers a full page of the
    // same rows to every request and claims a million more, so a loop that
    // waited to be told it was finished never would be, on a screen somebody
    // opened to look at three phones.
    //
    // The timeout is the assertion. There is no value to compare against
    // non-termination.
    seen.ignoresPaging = true;
    const rows = await driver().listDevices({ limit: 3 });
    assert.equal(rows.length, 3);
    assert.ok(seen.pagesAsked <= 2, `asked for ${seen.pagesAsked} pages`);
  });
});

describe('asking whether these credentials work', () => {
  test('a good key reports the group count', async () => {
    seen.groups.set('someone-elses', { id: 5 });
    const out = await driver().test();
    assert.equal(out.ok, true);
    assert.match(out.detail, /1 configuration group/);
  });

  test('a wrong secret is refused, and ping cannot rescue it', async () => {
    const bad = new FanvilRedirect({ keyId: CLIENT, secret: 'wrong', baseUrl: base });
    await assert.rejects(bad.test(), /client credentials are invalid/);
    // The point: /oapi/ping needs no authentication and answers "pong" to
    // anybody, so a test built on it would call a dead key connected.
    assert.ok(!paths().includes('GET /oapi/ping'));
  });

  test('a cached token cannot make a withdrawn key look good', async () => {
    const d = driver();
    await d.test();

    // The key is revoked at Fanvil while this driver is still holding a
    // perfectly valid bearer for it. Reusing that bearer would list the groups
    // quite happily and report a dead credential as connected -- which is the
    // one answer Test connection exists to give correctly.
    seen.revoked = true;
    await assert.rejects(d.test(), /client credentials are invalid/);
  });
});

describe('the token', () => {
  test('is fetched once and reused across calls', async () => {
    const d = driver();
    await d.register({ mac: '0c383e112233', url: URL_A, user: 'u', password: 'p' });
    await d.register({ mac: '0c383e445566', url: URL_A, user: 'u', password: 'p' });
    assert.equal(seen.filter((r) => r.path === '/oapi/oauth/token').length, 1);
  });

  test('is refreshed once, silently, when the far end rejects it mid-flight', async () => {
    const d = driver();
    await d.register({ mac: '0c383e112233', url: URL_A, user: 'u', password: 'p' });
    // Invalidated at the far end, exactly as a revoked or expired token would
    // be. The next call sees a 401 and should recover rather than surface it.
    seen.liveToken = 'no-longer-valid';
    const out = await d.register({ mac: '0c383e445566', url: URL_A, user: 'u', password: 'p' });
    assert.equal(out.ok, true);
    assert.equal(seen.filter((r) => r.path === '/oapi/oauth/token').length, 2);
  });
});

describe('choosing the driver', () => {
  test('fanvil builds the FDPS driver', () => {
    const d = redirectDriver({ vendor: 'fanvil', keyId: 'a', secret: 'b' });
    assert.equal(d.vendor, 'fanvil');
    assert.ok(d instanceof FanvilRedirect);
  });

  test('and it defaults to a Fanvil host rather than a Yealink one', () => {
    // A driver pointed at the wrong vendor's cloud fails as an authentication
    // error, which reads like a bad key and is not one.
    assert.match(new FanvilRedirect({}).baseUrl, /fanvil\.com$/);
  });
});
