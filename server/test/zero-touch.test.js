import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  GrandstreamGdms, PolyZtp, gdmsPasswordDigest, gdmsSignature, grandstreamPointer, makerReference,
  redactForTrace, redirectDriver, sameMakerReference, vendorUrlProblem,
} from '../src/services/redirect-provider.js';
import { gdmsCloud, polyCloud } from './helpers/maker-clouds.js';
import { ADMIN, SUPER, USER, demoPortal } from './helpers/demo.js';

/**
 * Setting up Poly and Grandstream phones out of the box: Poly's ZTP and
 * Grandstream's GDMS.
 *
 * Both are tried against stand-ins built from the makers' own documents (see
 * helpers/maker-clouds.js), which check every login, signature and field and
 * refuse what the documents say is refused.
 *
 * Half of this is about what must not happen. Both makes were in use here long
 * before this existed, so an update, and even a saved API key, must leave a
 * working phone exactly as it was.
 */

const URL_A = 'https://portal.example/prov/aaaabbbbccccddddeeeeffff00001111/';
const OURS = makerReference({ slug: 'acme', provisioning_token: 'a'.repeat(32) });
const THEIRS = makerReference({ slug: 'acme', provisioning_token: 'b'.repeat(32) });

describe('Poly ZTP', () => {
  let cloud;
  let poly;
  const phone = { mac: '0004f2aabbcc', reference: OURS, profile: 'prov-acme-1' };

  before(async () => { cloud = await polyCloud(); });
  after(() => cloud.close());
  beforeEach(() => {
    cloud.calls.length = 0;
    cloud.phones.clear();
    cloud.subscribers.clear();
    cloud.profiles.clear();
    cloud.profiles.add('prov-acme-1').add('prov-acme-2');
    cloud.broken = null;
    cloud.oldSpelling = false;
    poly = new PolyZtp({ keyId: cloud.user, secret: cloud.password, companyId: cloud.company, baseUrl: cloud.base });
  });
  const commands = () => cloud.calls.map((c) => c.command);

  test('a customer\'s first phone makes the customer there, in the order the guide gives', async () => {
    await poly.register(phone);
    assert.deepEqual(cloud.phones.get('0004f2aabbcc'), { id: OURS, profile: 'prov-acme-1' });
    assert.deepEqual(commands(), [
      'query-accountid-by-mac', 'add-sip-device', 'create-subscriber', 'set-location', 'add-package', 'add-sip-device',
    ]);
  });

  test('the next one is two calls', async () => {
    await poly.register(phone);
    cloud.calls.length = 0;
    await poly.register({ ...phone, mac: '00:04:F2:AA:BB:CD' });
    assert.deepEqual(commands(), ['query-accountid-by-mac', 'add-sip-device']);
    assert.ok(cloud.phones.has('0004f2aabbcd'), 'the MAC is written the way Poly writes it');
  });

  test('a phone already there is moved to the new profile, never deleted on the way', async () => {
    await poly.register(phone);
    cloud.calls.length = 0;
    await poly.register({ ...phone, profile: 'prov-acme-2' });
    assert.equal(cloud.phones.get('0004f2aabbcc').profile, 'prov-acme-2');
    assert.deepEqual(commands(), ['query-accountid-by-mac', 'modify-sip-device']);
  });

  test('one that is somebody else\'s is neither moved nor deleted', async () => {
    for (const id of ['order-1207', THEIRS]) {
      cloud.phones.set('0004f2aabbcc', { id, profile: 'x' });
      // And is not named: the one is another customer, the other may be one too.
      const said = (err) => err.details.not_ours === true && !JSON.stringify([err.message, err.details]).includes(id.slice(0, 10))
        && (id === THEIRS ? /registered from another account on this portal/ : /this portal did not put it there/).test(err.message);
      await assert.rejects(poly.register(phone), said);
      await assert.rejects(poly.unregister(phone), said);
      assert.deepEqual(cloud.phones.get('0004f2aabbcc'), { id, profile: 'x' });
    }
  });

  test('a customer who was renamed is still the same customer', async () => {
    const renamed = makerReference({ slug: 'acme-two', provisioning_token: 'a'.repeat(32) });
    assert.notEqual(renamed, OURS);
    assert.ok(sameMakerReference(renamed, OURS));
    await poly.register(phone);
    await poly.unregister({ mac: phone.mac, reference: renamed });
    assert.equal(cloud.phones.size, 0);
  });

  test('a removal works in either spelling of the reference, and twice', async () => {
    for (const old of [false, true]) {
      cloud.oldSpelling = old;
      await poly.register(phone);
      await poly.unregister(phone);
      assert.equal(cloud.phones.size, 0);
      assert.deepEqual(await poly.unregister(phone), { ok: true, mac: phone.mac }, 'already gone is done');
    }
  });

  test('a wrong login is said as itself, and nothing is made with it', async () => {
    const bad = new PolyZtp({ keyId: cloud.user, secret: 'wrong', companyId: cloud.company, baseUrl: cloud.base });
    await assert.rejects(bad.test(), /Authentication failed/);
    await assert.rejects(bad.register(phone), /Authentication failed/);
    assert.ok(!commands().includes('create-subscriber'));
    assert.match((await poly.test()).detail, /accepted/);
  });

  test('a wrong company ID and a wrong profile name each say which', async () => {
    const bad = new PolyZtp({ keyId: cloud.user, secret: cloud.password, companyId: 'ourcompany', baseUrl: cloud.base });
    await assert.rejects(bad.register(phone), /create-subscriber: Invalid ISP name/);
    await assert.rejects(poly.register({ ...phone, profile: 'nope' }), (err) => {
      assert.match(err.message, /called in Poly's console exactly what Phone provisioning says/);
      // It is kept on the phone and shown to whoever may see that one, and the name is the operator's own.
      assert.doesNotMatch(err.message, /nope/);
      return true;
    });
    assert.equal(cloud.phones.size, 0);
  });

  test('nor when Poly itself quotes the name back, on a first phone or one already there', async (t) => {
    const asked = cloud.noProfile;
    t.after(() => { cloud.noProfile = asked; });
    await poly.register(phone);
    const escaped = (name) => name.replaceAll('&', '&amp;').replaceAll("'", '&#39;');
    for (const [profile, telling] of [['ZQ Acme & "Sons\'" phones', /ZQ|Acme|Sons/], ['ZQ9', /ZQ9/], ['Q', /\bQ\b/]]) {
      for (const says of [
        (name) => `Template ${escaped(name)} does not exist`,
        (name) => `Template "${escaped(name.toUpperCase())}" does not exist`,
        (name) => `Template ${encodeURIComponent(name).replaceAll("'", '%27')} does not exist`,
      ]) {
        cloud.noProfile = says;
        for (const mac of [phone.mac, '0004f2aabbce']) {
          await assert.rejects(poly.register({ ...phone, mac, profile }), (err) => {
            const text = JSON.stringify([err.message, err.details]);
            assert.doesNotMatch(text, telling);
            // The rest of what it said is still there to quote to Poly.
            assert.match(err.message, /-sip-device: Template .*<redacted>.* does not exist/);
            return true;
          });
        }
      }
    }
  });

  test('an answer that is not one of its own is never "registered" and never "gone"', async () => {
    cloud.broken = { status: 200, body: '<html>We are down for maintenance</html>' };
    await assert.rejects(poly.register(phone), /not one its guide describes/);
    await assert.rejects(poly.unregister(phone), /not one its guide describes/);
    await assert.rejects(poly.test(), /not one its guide describes/);
    cloud.broken = { status: 503, body: 'busy' };
    await assert.rejects(poly.checkMac(phone.mac), (err) => err.details.retry === true);
  });

  test('an answer that quotes the request back does not carry the password to whoever reads it', async () => {
    const quotes = [
      (xml) => xml,
      (xml) => `<html>cannot parse ${xml.replace(/["']/g, '')}</html>`,
      () => `Error for user ${cloud.user} / ${cloud.password}`,
      (xml) => `<response><status ErrorCode='9' ErrorMessage="${xml.replaceAll('"', '&quot;').replaceAll('<', '&lt;')}"/></response>`,
      () => `<response><status ErrorCode='9' ErrorMessage='bad: ${encodeURIComponent(cloud.password)}'/></response>`,
    ];
    for (const body of quotes) {
      cloud.broken = { status: 200, body };
      for (const ask of [() => poly.register(phone), () => poly.unregister(phone), () => poly.test(), () => poly.checkMac(phone.mac).then((r) => { throw new Error(JSON.stringify(r)); })]) {
        await assert.rejects(ask(), (err) => {
          const text = JSON.stringify([err.message, err.details ?? null]);
          return !/pw(?:'|&|%27)/.test(text) || assert.fail(text);
        }, String(body));
      }
    }
  });

  test('nor whose account it is: the user name and the company ID are left out', async () => {
    cloud.broken = { status: 200, body: `<response><status ErrorCode="9" ErrorMessage="user ${cloud.user} of ${cloud.company} may not do this"/></response>` };
    for (const ask of [() => poly.register(phone), () => poly.test()]) {
      await assert.rejects(ask(), (err) => {
        assert.match(err.message, /user <redacted> of <redacted> may not do this/);
        return ![cloud.user, cloud.company].some((w) => JSON.stringify([err.message, err.details]).includes(w));
      });
    }
  });

  test('nor in a spelling of its own: entities by number, base64, a sentence the password itself ends', async () => {
    const p = cloud.password;
    const by = (fn) => [...p].map((c) => (/[a-z0-9]/i.test(c) ? c : fn(c.charCodeAt(0)))).join('');
    const spelled = [
      p.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;'),
      by((n) => `&#${n};`), by((n) => `&#0${n};`), by((n) => `&#x${n.toString(16)};`), by((n) => `&amp;#${n};`),
      by((n) => `\\u00${n.toString(16).toUpperCase()}`), by((n) => `\\x${n.toString(16)}`), by((n) => `%${n.toString(16)}`),
      ...['', 'u', 'us'].map((before) => Buffer.from(`${before}${p}`).toString('base64')),
    ];
    // Of base64, what does not change with what stands beside it.
    const telling = /pw|cHc|B3J|wdy|inb.{0,12}ound/;
    for (const word of [...spelled, p]) {
      for (const body of [
        `<html>bad value ${word} here</html>`,
        `<response><status ErrorCode='9' ErrorMessage="bad value ${word} here"/></response>`,
        `<response><status ErrorCode='9' ErrorMessage='bad value ${word} here'/></response>`,
      ]) {
        cloud.broken = { status: 200, body };
        await assert.rejects(poly.test(), (err) => !telling.test(JSON.stringify([err.message, err.details])) || assert.fail(`${body}: ${err.message}`));
      }
    }
    // One as long as a maker's token can be.
    const long = `${'pw+/'.repeat(1000)}=`;
    cloud.broken = { status: 200, body: `<response><status ErrorCode="9" ErrorMessage="bad value ${long}, ${encodeURIComponent(long)}."/></response>` };
    await assert.rejects(new PolyZtp({ keyId: cloud.user, secret: long, companyId: cloud.company, baseUrl: cloud.base }).test(), /: bad value <redacted>, <redacted>\.$/);
    // What is not the password is still said.
    cloud.broken = { status: 200, body: '<response><status ErrorCode="9" ErrorMessage="Company is suspended"/></response>' };
    await assert.rejects(poly.test(), /Company is suspended/);
  });

  test('nothing in what is kept for diagnosis is the password', async () => {
    await poly.register(phone);
    assert.match(poly.lastRequest.body, /password="<redacted>"/);
    assert.ok(!JSON.stringify(poly.lastRequest).includes('ound&amp;'));
  });
});

describe('Grandstream GDMS', () => {
  let cloud;
  let gdms;
  const phone = {
    mac: '000b82aabbcc', serial: '20EZ123456', reference: OURS, url: URL_A, user: 'prov-acme-1', password: 'p<w&"1',
  };
  const driver = (over = {}) => new GrandstreamGdms({
    keyId: cloud.clientId, secret: cloud.clientSecret, userName: cloud.user,
    passwordDigest: gdmsPasswordDigest(cloud.password), baseUrl: cloud.base, ...over,
  });

  before(async () => { cloud = await gdmsCloud(); });
  after(() => cloud.close());
  beforeEach(() => {
    cloud.calls.length = 0;
    cloud.phones.clear();
    cloud.elsewhere.clear();
    cloud.stickers.set('000b82aabbcc', '20EZ123456');
    cloud.clock = 0;
    cloud.pageSize = 100;
    cloud.instead = null;
    gdms = driver();
  });
  const held = () => cloud.phones.get('000b82aabbcc');

  test('the signature is the one the reference describes, character for character', () => {
    const params = { access_token: '3062ed5f-a029-42fb-b555-ae07deb24853', timestamp: '1570615320000', search: 'my' };
    const sha = (t) => createHash('sha256').update(t).digest('hex');
    const line = 'access_token=3062ed5f-a029-42fb-b555-ae07deb24853&client_id=100000'
      + '&client_secret=bmHRcQsWjs47SRd7zKxggy392KfSz28e&search=my&timestamp=1570615320000';
    const args = { params, clientId: '100000', clientSecret: 'bmHRcQsWjs47SRd7zKxggy392KfSz28e' };
    assert.equal(gdmsSignature(args), sha(`&${line}&`));
    assert.equal(gdmsSignature({ ...args, body: '{"a":1}' }), sha(`&${line}&${sha('{"a":1}')}&`));
  });

  test('a phone is added with its serial and told where to come', async () => {
    await gdms.register(phone);
    assert.equal(held().deviceName, OURS);
    assert.equal(held().sn, '20EZ123456');
    assert.deepEqual(held().settings, {
      P212: '2', P237: 'portal.example/prov/aaaabbbbccccddddeeeeffff00001111',
      P1360: 'prov-acme-1', P1361: 'p&lt;w&amp;&quot;1',
    });
    assert.match(grandstreamPointer({ ...phone, url: 'http://lab.example/prov/x/' }), /<P212>1<\/P212>/);
  });

  test('GDMS says "fine" about a list whose phone it refused, and that is a refusal', async () => {
    await assert.rejects(gdms.register({ ...phone, serial: 'WRONG' }), /serial number does not belong to this MAC/);
    await assert.rejects(gdms.register({ ...phone, serial: '' }), /asks for the serial number/);
    cloud.elsewhere.add('000b82aabbcc');
    await assert.rejects(gdms.register(phone), /another company/);
    assert.equal(cloud.phones.size, 0);
  });

  test('a phone the owner added by hand is never taken over nor deleted, right serial or not', async () => {
    cloud.phones.set('000b82aabbcc', { mac: '00:0B:82:AA:BB:CC', sn: '20EZ123456', deviceName: 'Lobby', siteId: 77, orgId: 48 });
    const left = (err) => err.details.not_ours === true && !err.message.includes('Lobby') && /did not put it there/.test(err.message);
    for (const serial of ['GUESS', phone.serial]) await assert.rejects(gdms.register({ ...phone, serial }), left);
    await assert.rejects(gdms.unregister(phone), left);
    assert.equal(held().deviceName, 'Lobby');
    assert.equal(held().settings, undefined);
    // Deleted there by whoever runs that account, it may come.
    cloud.phones.delete('000b82aabbcc');
    await gdms.register(phone);
    assert.equal(held().deviceName, OURS);
  });

  test('a list of phones nobody can read is not a list without this phone on it', async () => {
    await gdms.register(phone);
    const list = (data) => ({ path: at }) => (at === '/oapi/v1.0.0/device/list' ? JSON.stringify({ retCode: 0, msg: '', data }) : null);
    for (const data of [null, {}, [], { result: null }, { result: null, total: 1 }, { result: 'none', total: 1 }, { result: [], total: 1 }]) {
      cloud.instead = list(data);
      await assert.rejects(gdms.unregister(phone), /list of phones could not be read/, JSON.stringify(data));
      await assert.rejects(gdms.checkMac(phone.mac), /list of phones could not be read/);
    }
    for (const data of [{ result: [], total: 0 }, { result: null, total: 0 }, { result: [] }]) {
      cloud.instead = list(data);
      assert.equal((await gdms.checkMac(phone.mac)).absent, true, JSON.stringify(data));
    }
    // The second page of two.
    const two = [{ mac: '000B82000001' }];
    cloud.instead = (call) => (/list$/.test(call.path) && /device/.test(call.path) ? JSON.stringify({ retCode: 0, data: { total: 2, result: JSON.parse(call.raw).pageNum === 1 ? two : [] } }) : null);
    await assert.rejects(gdms.unregister(phone), /list of phones could not be read/);
    cloud.instead = null;
    assert.ok(held());
    // Nor is an answer that is nothing at all explained in a program's words.
    cloud.instead = () => 'null';
    await assert.rejects(gdms.unregister(phone), /answer could not be read \(HTTP 200\)/);
    await assert.rejects(driver().test(), /answer could not be read/);
  });

  test('an answer that quotes the request back carries no secret to whoever reads it', async () => {
    const digest = gdmsPasswordDigest(cloud.password);
    const quotes = [
      (c) => `<html>${c.url} ${c.raw}</html>`,
      (c) => JSON.stringify({ retCode: 5, msg: `cannot read ${c.url} ${c.raw}` }),
      (c) => JSON.stringify({ retCode: 5, msg: `values: ${[...Object.values(c.query), ...new URLSearchParams(c.raw).values()].join(' ')}` }),
      (c) => JSON.stringify({ error: `${c.url} ${c.raw}`, error_description: Object.values(c.query).join(' ') }),
    ];
    for (const quote of quotes) {
      for (const all of [true, false]) {
        const d = driver();
        let sent = [];
        cloud.instead = (c) => {
          if (!all && c.path === '/oapi/oauth/token') return null;
          sent = [cloud.clientSecret, digest, c.query.access_token, c.query.signature, 'p<w&', 'p&lt;w'].filter(Boolean);
          return quote(c);
        };
        for (const ask of [() => d.register(phone), () => d.unregister(phone), () => d.test()]) {
          await assert.rejects(ask(), (err) => {
            const text = JSON.stringify([err.message, err.details ?? null]);
            for (const secret of sent) assert.ok(!text.includes(secret), `${secret} in ${text}`);
            return true;
          });
        }
      }
    }
  });

  test('nor who the account belongs to, when a refused sign-in names them', async () => {
    for (const answer of [
      { error: 'invalid_client', error_description: `No client with requested id: ${cloud.clientId}` },
      { retCode: 5, msg: `${cloud.user} is locked` },
      { error: `unknown user ${encodeURIComponent(cloud.user)}` },
    ]) {
      cloud.instead = () => JSON.stringify(answer);
      for (const ask of [() => driver().register(phone), () => driver().unregister(phone), () => driver().test()]) {
        await assert.rejects(ask(), (err) => {
          const text = JSON.stringify([err.message, err.details ?? null]);
          for (const w of [cloud.clientId, cloud.user, encodeURIComponent(cloud.user)]) assert.ok(!text.includes(w), `${w} in ${text}`);
          assert.match(err.message, /refused the sign-in: .*<redacted>/);
          return true;
        });
      }
    }
  });

  test('another customer\'s phone is not taken, even with the right serial, nor deleted', async () => {
    await gdms.register({ ...phone, reference: THEIRS });
    await assert.rejects(gdms.register(phone), /another account on this portal/);
    await assert.rejects(gdms.unregister(phone), (err) => err.details.not_ours === true);
    assert.equal(held().deviceName, THEIRS);
  });

  test('a working phone that is saved again is not sent its settings again', async () => {
    await gdms.register(phone);
    await gdms.register({ ...phone, replace: true, inService: true });
    assert.equal(held().pushes, 1);
    // One that never fetched may not have had them.
    await gdms.register({ ...phone, replace: true, inService: false });
    assert.equal(held().pushes, 2);
  });

  test('removing is deleting ours, and already gone is done', async () => {
    await gdms.register(phone);
    await gdms.unregister(phone);
    assert.equal(cloud.phones.size, 0);
    assert.equal((await gdms.unregister(phone)).ok, true);
  });

  test('the list is every page, and only the phones put there from here', async () => {
    cloud.pageSize = 3;
    for (let i = 0; i < 8; i += 1) {
      const mac = `000b8200000${i}`;
      cloud.phones.set(mac, { mac, sn: `S${i}`, deviceName: i % 2 ? 'Somebody\'s desk' : OURS, deviceType: 'GRP2614' });
    }
    const rows = await gdms.listDevices();
    assert.equal(rows.length, 4);
    assert.ok(rows.every((row) => row.groupName === OURS));
  });

  test('a lapsed sign-in is renewed once; a bad one is said', async () => {
    await gdms.test();
    cloud.tokens.clear();
    await gdms.register(phone);
    assert.equal(cloud.phones.size, 1);
    await assert.rejects(driver({ secret: 'no' }).test(), /Bad client credentials/);
    await assert.rejects(driver({ passwordDigest: gdmsPasswordDigest('no') }).test(), /Bad credentials/);
    cloud.clock = 3_600_000;
    await assert.rejects(driver().test(), /this server's clock/);
  });

  test('neither a password nor a token is in an address, or in what is logged', async () => {
    const lines = [];
    const log = console.log;
    process.env.REDIRECT_TRACE = 'true';
    console.log = (line) => lines.push(String(line));
    try {
      await gdms.register(phone);
    } finally {
      console.log = log;
      delete process.env.REDIRECT_TRACE;
    }
    assert.ok(lines.length > 6);
    const text = lines.join('\n') + JSON.stringify(gdms.lastRequest);
    for (const secret of [cloud.clientSecret, gdmsPasswordDigest(cloud.password), 'tok-', cloud.password, 'p<w']) {
      assert.ok(!text.includes(secret), secret);
    }
    const token = cloud.calls.find((c) => c.path === '/oapi/oauth/token');
    assert.deepEqual(token.query, {});
  });
});

test('neither maker\'s address can be anything but the maker\'s', () => {
  assert.equal(vendorUrlProblem('polycom', 'https://ztpconsole.polycom.com'), '');
  assert.equal(vendorUrlProblem('grandstream', 'https://eu.gdms.cloud'), '');
  assert.match(vendorUrlProblem('polycom', 'https://ztp.example.com'), /one of Poly's addresses/);
  assert.match(vendorUrlProblem('grandstream', 'https://gdms.cloud.example.com'), /one of Grandstream's addresses/);
  assert.match(vendorUrlProblem('grandstream', 'http://127.0.0.1:5038'), /https/);
  assert.equal(redirectDriver({ vendor: 'polycom' }).vendor, 'polycom');
  assert.equal(redactForTrace('https://x/y?access_token=abc&timestamp=1&signature=def'), 'https://x/y?access_token=<redacted>&timestamp=1&signature=<redacted>');
});

describe('in the portal', () => {
  let poly;
  let gdms;
  let portal;
  let superToken;
  let adminToken;
  let acme;
  let models;
  let holder;

  const get = (path, token = superToken) => portal.call(path, { token });
  const send = (method, path, body, token = superToken) => portal.call(path, { method, body, token });
  // Not portal.inDb, which stops this process while it runs: the makers'
  // stand-ins are in this process, and have to answer meanwhile.
  const inDb = async (source) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--input-type=module', '-e', `const { db } = await import('./src/db/index.js');
        const result = await (async () => { ${source} })();
        process.stdout.write('@@' + JSON.stringify(result ?? null));`],
      { cwd: path.join(import.meta.dirname, '..'), env: { ...process.env, DB_PATH: portal.dbPath }, encoding: 'utf8' },
    );
    return JSON.parse(stdout.slice(stdout.lastIndexOf('@@') + 2));
  };
  const row = (id) => inDb(`return db.prepare('SELECT * FROM devices WHERE id = ?').get(${id});`);
  const addPhone = async (over, token = adminToken) => {
    const res = await send('POST', '/devices', { label: 'New phone', kind: 'desk_phone', user_id: holder, ...over }, token);
    assert.equal(res.status, 201, res.text);
    return res.body.data?.id ?? res.body.data?.device?.id;
  };
  const sweep = () => inDb(`const { sweepDeviceRedirects } = await import('./src/services/device-redirect.js');
    return sweepDeviceRedirects();`);
  const drain = () => inDb(`const { drainForgotten } = await import('./src/services/device-redirect.js');
    return drainForgotten();`);

  before(async () => {
    poly = await polyCloud();
    gdms = await gdmsCloud();
    // For the server, and for the snippets that act as its quarter-hourly work.
    process.env.POLY_ZTP_BASE_URL = poly.base;
    process.env.GRANDSTREAM_GDMS_BASE_URL = gdms.base;
    process.env.PUBLIC_BASE_URL = 'https://portal.example.com';
    portal = await demoPortal({ env: { REDIRECT_SWEEP_MINUTES: '1000' }, prefix: 'zero-touch-' });
    superToken = await portal.login(SUPER);
    adminToken = await portal.login(ADMIN);
    acme = (await get('/auth/me', adminToken)).body.data?.user?.tenant_id
      ?? await inDb(`return db.prepare("SELECT tenant_id FROM users WHERE email = 'admin@acme.demo.com'").get().tenant_id;`);
    await send('POST', '/provisioning/server/token', {}, adminToken);
    holder = await inDb(`return db.prepare(\`SELECT user_id FROM devices WHERE tenant_id = ${acme} AND user_id IN
      (SELECT id FROM users WHERE email = 'user@acme.demo.com')\`).get()?.user_id;`);
    const all = (await get('/provisioning/models')).body.data;
    models = {
      poly: all.find((m) => m.vendor === 'Polycom'),
      edge: all.find((m) => m.vendor === 'Poly'),
      grandstream: all.find((m) => m.vendor === 'Grandstream'),
    };
    assert.ok(models.poly && models.edge && models.grandstream);
  });
  after(async () => {
    portal.stop();
    await Promise.all([poly.close(), gdms.close()]);
  });

  let oldPoly;
  let oldGrandstream;

  test('with no account saved, nothing is different for either make', async () => {
    oldPoly = await addPhone({ label: 'Old VVX', phone_model_id: models.poly.id, mac_address: '0004f2000001' });
    // No serial asked for, as before.
    oldGrandstream = await addPhone({ label: 'Old GXP', phone_model_id: models.grandstream.id, mac_address: '000b82000001' });
    await sweep();
    for (const id of [oldPoly, oldGrandstream]) {
      const d = await row(id);
      assert.deepEqual([d.redirect_status, d.redirect_error, d.redirect_at, d.provisioning_user], ['', '', null, '']);
    }
    const status = (await get('/provisioning/status', adminToken)).body.data;
    assert.equal(status.redirect.polycom, false);
    assert.equal(status.redirect.grandstream, false);
    assert.equal(status.ready.find((p) => p.device_id === oldPoly).redirect_waits, '');
    // Its removal leaves nothing queued for a maker nobody signed in to.
    const gone = await addPhone({ label: 'Gone', phone_model_id: models.edge.id, mac_address: '0004f2000002' });
    assert.equal((await send('DELETE', `/devices/${gone}`, undefined, adminToken)).status, 200);
    assert.equal(await inDb('return db.prepare("SELECT count(*) AS n FROM redirect_orphans").get().n;'), 0);
    const pressed = await send('POST', `/provisioning/devices/${oldPoly}/redirect`, {}, adminToken);
    assert.equal(pressed.status, 422);
    assert.match(pressed.body.error, /not available for Poly/);
    assert.equal(poly.calls.length + gdms.calls.length, 0, 'and neither maker heard a word');
  });

  test('only a full administrator is asked for the keys, or shown anything about them', async () => {
    const reseller = await inDb(`return db.prepare("SELECT email FROM staff WHERE role = 'reseller_admin' LIMIT 1").get()?.email;`);
    const user = await portal.login(USER);
    for (const token of [await portal.login(reseller), adminToken, user]) {
      for (const vendor of ['polycom', 'poly', 'grandstream']) {
        assert.equal((await get(`/provisioning/redirect-account?vendor=${vendor}`, token)).status, 403);
        assert.equal((await send('PUT', '/provisioning/redirect-account', { vendor, access_key_id: 'x' }, token)).status, 403);
        assert.equal((await send('POST', '/provisioning/redirect-account/test', { vendor }, token)).status, 403);
      }
      assert.equal((await get('/provisioning/poly-profile', token)).status, 403);
      assert.equal((await send('PUT', '/provisioning/poly-profile', { name: 'x' }, token)).status, 403);
    }
    // A reseller's own makes are still the reseller's.
    assert.equal((await get('/provisioning/redirect-account?vendor=yealink', await portal.login(reseller))).status, 200);
  });

  test('half an account is refused, naming what is missing; the secrets never come back', async () => {
    const half = await send('PUT', '/provisioning/redirect-account', { vendor: 'grandstream', access_key_id: gdms.clientId });
    assert.equal(half.status, 422);
    assert.match(half.body.error, /all 4/);
    assert.equal((await send('PUT', '/provisioning/redirect-account', { vendor: 'grandstream', base_url: 'https://evil.example.com' })).status, 422);

    // Kept from being newer than the phones above by the same second.
    await new Promise((done) => { setTimeout(done, 1100); });
    const one = await send('PUT', '/provisioning/redirect-account', {
      vendor: 'grandstream', access_key_id: gdms.clientId, access_key: gdms.clientSecret,
      login_name: ` ${gdms.user} `, login_password: gdms.password,
    });
    assert.equal(one.status, 200, one.text);
    const two = await send('PUT', '/provisioning/redirect-account', {
      vendor: 'poly', access_key_id: poly.user, access_key: poly.password, login_name: poly.company,
    });
    assert.equal(two.status, 200, two.text);

    for (const vendor of ['polycom', 'grandstream']) {
      const seen = await get(`/provisioning/redirect-account?vendor=${vendor}`);
      assert.equal(seen.body.data.configured, true);
      for (const secret of [poly.password, gdms.clientSecret, gdms.password, gdmsPasswordDigest(gdms.password)]) {
        assert.ok(!seen.text.includes(secret));
      }
      const tested = await send('POST', '/provisioning/redirect-account/test', { vendor });
      assert.equal(tested.body.data.ok, true, tested.text);
    }
    const rows = await inDb('return db.prepare("SELECT * FROM redirect_accounts").all();');
    for (const r of rows) {
      assert.match(r.access_key, /^enc:v1:/);
      if (r.vendor === 'grandstream') assert.match(r.login_secret, /^enc:v1:/);
      assert.equal(r.reseller_id, null);
    }
    const audited = await inDb(`return db.prepare("SELECT detail FROM audit_log WHERE action = 'redirect_account.saved'").all();`);
    assert.ok(!JSON.stringify(audited).includes(gdms.password));
    // A blank secret keeps the one there is.
    await send('PUT', '/provisioning/redirect-account', { vendor: 'grandstream', access_key_id: gdms.clientId, access_key: '', login_name: gdms.user, login_password: '' });
    assert.equal((await send('POST', '/provisioning/redirect-account/test', { vendor: 'grandstream' })).body.data.ok, true);
  });

  test('saving the keys sends neither maker the phones that were already here', async () => {
    poly.calls.length = 0;
    gdms.calls.length = 0;
    await sweep();
    // Nor does saving one of their forms.
    await send('PATCH', `/devices/${oldGrandstream}`, { label: 'Old GXP', phone_model_id: models.grandstream.id, serial_number: 'SN-OLD' }, adminToken);
    assert.equal(poly.calls.length + gdms.calls.length, 0);
    assert.equal((await row(oldGrandstream)).redirect_status, '');
    assert.equal((await row(oldPoly)).redirect_status, '');
    const ready = (await get('/provisioning/status', adminToken)).body.data.ready;
    assert.match(ready.find((p) => p.device_id === oldPoly).redirect_waits, /was here before the Poly account/);
  });

  test('a new Grandstream with its serial is registered as it is added', async () => {
    gdms.stickers.set('000b82000010', 'SN-10');
    const id = await addPhone({ label: 'New GRP', phone_model_id: models.grandstream.id, mac_address: '000b82000010', serial_number: 'SN-10' });
    const d = await row(id);
    assert.equal(d.redirect_status, 'registered', d.redirect_error);
    assert.equal(d.provisioning_user, '', 'and may still be set up by hand, with no password');
    const { settings, deviceName } = gdms.phones.get('000b82000010');
    assert.match(deviceName, /^skyway-.*-[0-9a-f]{10}$/);

    // The whole of it: what GDMS hands the phone opens this portal's door.
    const [host, ...path] = settings.P237.split('/');
    assert.equal(host, 'portal.example.com');
    const auth = `Basic ${Buffer.from(`${settings.P1360}:${settings.P1361}`).toString('base64')}`;
    const origin = portal.origin ?? portal.base.replace(/\/api$/, '');
    for (const headers of [{ authorization: auth }, {}]) {
      const file = await fetch(`${origin}/${path.join('/')}/cfg000b82000010.xml`, { headers: { ...headers, 'x-forwarded-proto': 'https' } });
      assert.equal(file.status, 200);
      assert.match(await file.text(), /<gs_provision/);
    }
    // Working now, so saving its form again tells GDMS nothing new.
    await send('PATCH', `/devices/${id}`, { label: 'New GRP', phone_model_id: models.grandstream.id }, adminToken);
    assert.equal(gdms.phones.get('000b82000010').pushes, 1);

    assert.equal((await send('DELETE', `/provisioning/devices/${id}/redirect`, undefined, adminToken)).status, 200);
    assert.equal(gdms.phones.has('000b82000010'), false);
    await sweep();
    assert.equal((await row(id)).redirect_status, 'removed', 'and stays removed');
  });

  test('one with no serial says so, and follows by itself once it is typed in', async () => {
    gdms.stickers.set('000b82000011', 'SN-11');
    const id = await addPhone({ label: 'No serial', phone_model_id: models.grandstream.id, mac_address: '000b82000011' });
    assert.equal((await row(id)).redirect_status, 'blocked');
    assert.match((await row(id)).redirect_error, /no serial number is recorded/);
    const pressed = await send('POST', `/provisioning/devices/${id}/redirect`, {}, adminToken);
    assert.equal(pressed.status, 422);
    const saved = await send('PATCH', `/devices/${id}`, { serial_number: 'SN-11' }, adminToken);
    assert.equal(saved.body.redirect.ok, true, saved.text);
    assert.equal((await row(id)).redirect_status, 'registered');
    // The wrong MAC was typed: the old one goes, the right one is registered.
    gdms.stickers.set('000b82000012', 'SN-11');
    await send('PATCH', `/devices/${id}`, { mac_address: '000b82000012' }, adminToken);
    assert.equal(gdms.phones.has('000b82000011'), false);
    assert.equal(gdms.phones.has('000b82000012'), true);
    await send('DELETE', `/devices/${id}`, undefined, adminToken);
    assert.equal(gdms.phones.has('000b82000012'), false);
  });

  test('no Poly phone is registered until somebody has made the profile', async () => {
    const id = await addPhone({ label: 'New Edge', phone_model_id: models.edge.id, mac_address: '0004f2000020' });
    assert.equal((await row(id)).redirect_status, 'blocked');
    assert.match((await row(id)).redirect_error, /only a person can make one/);
    assert.equal(poly.phones.size, 0);

    const asked = `/provisioning/poly-profile?tenantId=${acme}`;
    await send('POST', `/provisioning/account-credentials?tenantId=${acme}`, {});
    const facts = (await get(asked)).body.data;
    assert.equal(facts.server_type, 'HTTPS');
    assert.match(facts.server_address, /^portal\.example\.com\/prov\/[0-9a-f]{32}\/$/);
    assert.equal(facts.suggested_name, facts.login);
    assert.equal(facts.ready, false);
    assert.equal((await send('PUT', asked, { name: 'Acme phones', login: 'an-old-login' })).status, 409);
    const said = await send('PUT', asked, { name: 'Acme phones', login: facts.login });
    assert.equal(said.body.data.ready, true, said.text);
    poly.profiles.add('Acme phones');

    await sweep();
    assert.equal((await row(id)).redirect_error, '');
    assert.equal((await row(id)).redirect_status, 'registered');
    assert.equal(poly.phones.get('0004f2000020').profile, 'Acme phones');
    assert.equal(poly.phones.size, 1, 'the phone that was here before is still not among them');

    // What the profile is called in the platform's own console is not the
    // customer's to read, nor to find by searching for it.
    const log = async (token, q = '') => (await get(`/system/audit?limit=500&action=provisioning.poly_profile${q}`, token)).body.data;
    assert.match((await log(superToken))[0].detail, /Acme phones/);
    assert.equal((await log(superToken, '&q=Acme%20phones')).length, 1);
    assert.equal((await log(adminToken)).length, 1);
    assert.doesNotMatch(JSON.stringify(await log(adminToken)), /Acme phones/);
    assert.equal((await log(adminToken, '&q=Acme%20phones')).length, 0);
    // Nor on the account's own record, wherever that is read or answered with.
    const of = await inDb(`db.prepare("INSERT INTO staff (email, name, password_hash, role, reseller_id, can_price) SELECT 'tech@northwind.demo.com', 'T', password_hash, 'reseller_tech', reseller_id, 1 FROM staff WHERE email = 'admin@northwind.demo.com'").run();
      return { reseller: db.prepare('SELECT reseller_id AS id FROM tenants WHERE id = ${acme}').get().id,
        invoice: db.prepare('SELECT id FROM invoices WHERE tenant_id = ${acme} LIMIT 1').get().id };`);
    const resellerToken = await portal.login('admin@northwind.demo.com');
    const techToken = await portal.login('tech@northwind.demo.com');
    // A reseller neither, whose log has the entry without it.
    for (const token of [resellerToken, techToken]) {
      assert.equal((await log(token)).length, 1);
      assert.doesNotMatch(JSON.stringify(await log(token)), /Acme phones/);
      assert.equal((await log(token, '&q=Acme%20phones')).length, 0);
    }
    const account = ['/tenants', `/tenants/${acme}`, `/dashboard?tenantId=${acme}`, `/billing/invoices/${of.invoice}`];
    const read = [
      [adminToken, account], [await portal.login(USER), account.slice(0, 3)],
      [techToken, account], [resellerToken, [...account, `/resellers/${of.reseller}`]],
    ];
    for (const [token, paths] of read) {
      for (const p of paths) {
        const res = await get(p, token);
        assert.equal(res.status, 200, `${p}: ${res.text}`);
        assert.doesNotMatch(res.text, /poly_profile|Acme phones/, p);
      }
    }
    const saved = await send('PATCH', `/tenants/${acme}`, { phone: '+12165550100' }, resellerToken);
    assert.equal(saved.status, 200, saved.text);
    assert.doesNotMatch(saved.text, /poly_profile/);
    for (const step of ['cancel', 'reactivate']) {
      const id = await inDb(`return db.prepare("SELECT id FROM tenants WHERE reseller_id = ${of.reseller} AND id != ${acme} ORDER BY id LIMIT 1").get().id;`);
      const res = await send('POST', `/tenants/${id}/${step}`, step === 'cancel' ? { reason: 'Test' } : {}, resellerToken);
      assert.equal(res.status, 200, res.text);
      assert.doesNotMatch(res.text, /poly_profile/, step);
    }
    assert.equal((await get(`/tenants/${acme}`)).body.data.poly_profile, 'Acme phones', 'the operator still reads it');

    // A new login makes the profile an old one, and that is noticed.
    await send('DELETE', `/provisioning/account-credentials?tenantId=${acme}`);
    await send('POST', `/provisioning/account-credentials?tenantId=${acme}`, {});
    const after = (await get(asked)).body.data;
    assert.equal(after.out_of_date, true);
    const pressed = await send('POST', `/provisioning/devices/${id}/redirect`, {}, adminToken);
    assert.match(pressed.body.error, /new provisioning login/);
    await send('PUT', asked, { name: 'Acme phones', login: after.login });
  });

  test('a person can register one that was here before, and "Register all" leaves a working one alone', async () => {
    await inDb(`db.prepare("UPDATE devices SET provisioned_at = datetime('now') WHERE id = ?").run(${oldPoly});`);
    const all = await send('POST', '/provisioning/redirect/bulk', {}, adminToken);
    assert.equal(all.status, 200, all.text);
    assert.ok(all.body.data.left_alone.some((p) => p.device_id === oldPoly));
    assert.ok(!all.body.data.failed.some((p) => p.device_id === oldPoly));
    assert.equal(poly.phones.has('0004f2000001'), false);
    const one = await send('POST', `/provisioning/devices/${oldPoly}/redirect`, {}, adminToken);
    assert.equal(one.status, 200, one.text);
    assert.equal(poly.phones.has('0004f2000001'), true);
    assert.equal((await row(oldPoly)).provisioning_user, '', 'and it can still fetch as it always did');
  });

  test('a refusal in which Poly quotes the profile tells nobody but the operator what it is called', async () => {
    const people = [adminToken, await portal.login('admin@northwind.demo.com')];
    for (const role of ['platform_support', 'platform_readonly']) {
      const login = { email: `${role}@platform.demo.com`, password: 'violet harbour kettle 9' };
      assert.equal((await send('POST', '/staff', { ...login, name: role, role })).status, 201);
      people.push((await portal.call('/auth/login', { method: 'POST', body: login })).body.token);
    }
    const [, , support, readOnly] = people;
    const at = (p) => `${p}?tenantId=${acme}`;
    const asked = poly.noProfile;
    poly.profiles.delete('Acme phones');
    poly.noProfile = (name) => `Template ${name} does not exist`;
    const seen = [];
    try {
      const pressed = await send('POST', at(`/provisioning/devices/${oldPoly}/redirect`), {}, support);
      assert.equal(pressed.status, 502, pressed.text);
      assert.match(pressed.body.error, /Template <redacted> does not exist/);
      seen.push(pressed.text, (await row(oldPoly)).redirect_error);
      const all = await send('POST', at('/provisioning/redirect/bulk'), {}, support);
      const inBulk = all.body.data.failed.find((p) => /Template <redacted> does not exist/.test(p.error));
      assert.ok(inBulk, all.text);
      seen.push(all.text, (await row(inBulk.device_id)).redirect_error);
      await sweep();
      seen.push((await row(oldPoly)).redirect_error, (await row(inBulk.device_id)).redirect_error);
      for (const token of people) {
        const status = await get(at('/provisioning/status'), token);
        assert.match(status.text, /Template <redacted> does not exist/);
        seen.push(status.text);
        // The log is not a page of Read-only's.
        if (token === readOnly) continue;
        const log = await get('/system/audit?limit=500&action=provisioning.redirect_failed', token);
        assert.match(log.text, /Template <redacted> does not exist/);
        seen.push(log.text);
        assert.equal((await get('/system/audit?limit=500&action=provisioning.redirect_failed&q=Acme%20phones', token)).body.data.length, 0);
      }
      for (const text of seen) assert.doesNotMatch(text, /Acme phones/);
    } finally {
      poly.noProfile = asked;
      poly.profiles.add('Acme phones');
    }
    // And with the profile there again the same phone is registered.
    const again = await send('POST', at(`/provisioning/devices/${oldPoly}/redirect`), {}, support);
    assert.equal(again.status, 200, again.text);
    await sweep();
  });

  test('a Yealink set up by hand is not called "queued" when nothing will register it', async () => {
    // The account is there only while this looks: no address of theirs is asked.
    const waits = await inDb(`const reseller = db.prepare('SELECT reseller_id AS id FROM tenants WHERE id = ${acme}').get().id;
      db.prepare("INSERT INTO redirect_accounts (reseller_id, vendor, access_key_id, access_key) VALUES (?, 'yealink', 'K', '')").run(reseller);
      const model = db.prepare("SELECT id FROM phone_models WHERE vendor = 'Yealink' AND template != '' LIMIT 1").get().id;
      const add = db.prepare("INSERT INTO devices (tenant_id,extension_id,label,kind,mac_address,phone_model_id,sip_username,sip_password,provisioned_at) SELECT tenant_id, id, 'Desk', 'desk_phone', ?, ?, ?, 'x', ? FROM extensions WHERE tenant_id = ${acme} ORDER BY id LIMIT 1");
      return [add.run('001565cc9901', model, 'zt-y1', '2026-01-01 00:00:00'), add.run('001565cc9902', model, 'zt-y2', null)].map((r) => Number(r.lastInsertRowid));`);
    const { ready } = (await get('/provisioning/status', adminToken)).body.data;
    const [used, fresh] = waits.map((id) => ready.find((p) => p.device_id === id));
    await inDb(`db.prepare("DELETE FROM devices WHERE mac_address LIKE '001565cc99%'").run(); db.prepare("DELETE FROM redirect_accounts WHERE vendor = 'yealink'").run();`);
    assert.match(used.redirect_waits, /only done if somebody presses Register/);
    assert.equal(fresh.redirect_waits, '');
  });

  test('a replacement put on the row of a Yealink set up by hand is still registered by itself', async () => {
    // What the row knows of settings fetched here is about the phone that was
    // taken away. The new one is blank until its maker is told, and cannot
    // call anybody until then.
    const { token, was, models: [yealink] } = await inDb(`const t = db.prepare('SELECT * FROM tenants WHERE id = ${acme}').get();
      db.prepare('UPDATE tenants SET provisioning_always = 1 WHERE id = ${acme}').run();
      return { token: t.provisioning_token, was: t.provisioning_always,
        models: db.prepare("SELECT id FROM phone_models WHERE vendor = 'Yealink' AND template != '' LIMIT 1").all() };`);
    // An address the portal will not ask: the maker, out of reach. None of
    // theirs is ever asked here; the sweep gets a stand-in.
    const account = () => inDb(`db.prepare("INSERT INTO redirect_accounts (reseller_id, vendor, access_key_id, access_key, base_url) SELECT reseller_id, 'yealink', 'K', '', 'https://169.254.169.254/x' FROM tenants WHERE id = ${acme}").run();`);
    const noAccount = () => inDb(`db.prepare("DELETE FROM redirect_accounts WHERE vendor = 'yealink'").run();`);
    const sweepReached = () => inDb(`const { __setRedirectDriver } = await import('./src/services/redirect-provider.js');
      const asked = [];
      __setRedirectDriver({ vendor: 'yealink', register: async (a) => { asked.push(a.mac); return { ok: true }; }, unregister: async () => ({ ok: true }) });
      const { sweepDeviceRedirects } = await import('./src/services/device-redirect.js');
      for (let i = 0; i < 4; i += 1) await sweepDeviceRedirects();
      return asked;`);
    const fetchFile = (mac) => fetch(`${portal.origin}/prov/${token}/${mac}.cfg`, { headers: { 'x-forwarded-proto': 'https' } });
    const change = async (id, mac) => {
      const res = await send('PATCH', `/devices/${id}`, { mac_address: mac, serial_number: `SN${mac}` }, adminToken);
      assert.equal(res.status, 200, res.text);
    };
    const waits = async (id) => (await get('/provisioning/status', adminToken)).body.data.ready.find((p) => p.device_id === id).redirect_waits;
    // Set up by hand before there was an account, and in use since before the
    // row kept which phone it was that fetched.
    const inUse = async (mac) => {
      await noAccount();
      const id = await addPhone({ phone_model_id: yealink.id, mac_address: mac, serial_number: `SN${mac}` });
      const got = await fetchFile(mac);
      assert.equal(got.status, 200);
      await inDb(`db.prepare("UPDATE devices SET provisioned_mac = '' WHERE id = ${id}").run();`);
      return id;
    };

    try {
      const refused = await inUse('001565cc9910');
      await account();
      assert.match(await waits(refused), /presses Register/);
      await change(refused, '001565cc9911');
      assert.equal((await row(refused)).redirect_status, 'failed');
      assert.equal(await waits(refused), '', 'and its row does not say that it already works');
      assert.ok((await row(refused)).provisioned_ip, 'the office it is in is still a known address');
      assert.ok((await sweepReached()).includes('001565cc9911'));
      assert.equal((await row(refused)).redirect_status, 'registered');
      assert.ok((await row(refused)).provisioning_user);

      const blocked = await inUse('001565cc9920');
      await change(blocked, '001565cc9921');
      assert.equal((await row(blocked)).redirect_status, 'blocked');
      await account();
      assert.ok((await sweepReached()).includes('001565cc9921'));

      // The replacement was set up by hand as well, before the maker was back.
      const byHand = await inUse('001565cc9930');
      await account();
      await change(byHand, '001565cc9931');
      assert.equal((await fetchFile('001565cc9931')).status, 200);
      // And a MAC mistyped and put right again is the phone that was there.
      const sameOne = await inUse('001565cc9940');
      await account();
      await change(sameOne, '001565cc9941');
      await change(sameOne, '001565cc9940');
      assert.deepEqual(await sweepReached(), []);
      for (const id of [byHand, sameOne]) {
        const d = await row(id);
        assert.equal(d.provisioning_user, '');
        assert.equal((await fetchFile(d.mac_address)).status, 200, 'and it still gets its settings');
      }
    } finally {
      await noAccount();
      await inDb(`db.prepare("DELETE FROM devices WHERE mac_address LIKE '001565cc99%'").run();
        db.prepare("DELETE FROM redirect_orphans WHERE vendor = 'yealink'").run();
        db.prepare('UPDATE tenants SET provisioning_always = ? WHERE id = ${acme}').run(${was});`);
    }
  });

  test('what is told about a phone somebody else has names nobody, and the wrong answer is nowhere', async () => {
    const theirs = await inDb(`return db.prepare("SELECT u.email, t.slug, t.id, (SELECT user_id FROM extensions WHERE tenant_id = t.id AND user_id IS NOT NULL ORDER BY id LIMIT 1) AS holder FROM users u JOIN tenants t ON t.id = u.tenant_id WHERE u.email = 'admin@sunrise.demo.com'").get();`);
    const theirToken = await portal.login(theirs.email);
    await inDb(`db.prepare("UPDATE tenants SET provisioning_token = CASE provisioning_token WHEN '' THEN '${'d'.repeat(32)}' ELSE provisioning_token END, provisioning_user = 'prov-s', provisioning_password = '', poly_profile = 'S', poly_profile_login = 'prov-s' WHERE id = ${theirs.id}").run();`);
    poly.profiles.add('S');
    gdms.stickers.set('000b82000040', 'SN-40');
    const ours = await addPhone({ label: 'Ours', phone_model_id: models.grandstream.id, mac_address: '000b82000040', serial_number: 'SN-40' });
    assert.equal((await row(ours)).redirect_status, 'registered');
    const slug = await inDb(`return db.prepare('SELECT slug FROM tenants WHERE id = ${acme}').get().slug;`);
    const add = async (over) => {
      const res = await send('POST', '/devices', { label: 'Copy', kind: 'desk_phone', user_id: theirs.holder, ...over }, theirToken);
      assert.equal(res.status, 201, res.text);
      return [res.body.data?.id ?? res.body.data?.device?.id, res.text];
    };
    for (const over of [
      { phone_model_id: models.edge.id, mac_address: '0004f2000020' },
      { phone_model_id: models.grandstream.id, mac_address: '000b82000040', serial_number: 'SN-40' },
    ]) {
      const [id, added] = await add(over);
      const seen = [added];
      for (const method of ['POST', 'DELETE']) {
        const res = await send(method, `/provisioning/devices/${id}/redirect`, method === 'POST' ? {} : undefined, theirToken);
        assert.equal(res.status, 502, res.text);
        assert.match(res.body.error, /registered from another account on this portal/);
        seen.push(res.text, (await get('/provisioning/status', theirToken)).text, JSON.stringify(await row(id)));
      }
      // And if the maker quotes what it was sent, that is not passed on either.
      poly.broken = { status: 200, body: (xml) => xml };
      gdms.instead = (c) => (c.path === '/oapi/oauth/token' ? null : `<p>${c.url}</p>`);
      seen.push((await send('POST', `/provisioning/devices/${id}/redirect`, {}, theirToken)).text, JSON.stringify(await row(id)));
      poly.broken = null;
      gdms.instead = null;
      seen.push(JSON.stringify(await inDb(`return db.prepare("SELECT detail FROM audit_log WHERE entity_id = '${id}'").all();`)));
      for (const text of seen) {
        assert.ok(!text.includes(`skyway-${slug}`), text);
        assert.ok(!/access_token=tok|inb&lt;ound|inb<ound/.test(text), text);
      }
      assert.equal((await send('DELETE', `/devices/${id}`, undefined, theirToken)).status, 200);
    }
    assert.ok(poly.phones.has('0004f2000020') && gdms.phones.has('000b82000040'));
    await inDb(`db.prepare('DELETE FROM redirect_orphans').run();`);
  });

  test('"Register all" leaves its reason on the row it tells people to look at', async () => {
    await inDb(`db.prepare("UPDATE devices SET serial_number = '' WHERE id = ?").run(${oldGrandstream});`);
    const all = await send('POST', '/provisioning/redirect/bulk', {}, adminToken);
    assert.ok(all.body.data.failed.some((p) => p.device_id === oldGrandstream));
    assert.match((await row(oldGrandstream)).redirect_error, /no serial number is recorded/);
  });

  test('typing in another customer\'s MAC takes nothing from them', async () => {
    const other = await inDb(`const t = db.prepare("SELECT * FROM tenants WHERE id != ? AND status = 'active' ORDER BY id LIMIT 1").get(${acme});
      const token = t.provisioning_token || 'c'.repeat(32);
      db.prepare('UPDATE tenants SET provisioning_token = ? WHERE id = ?').run(token, t.id);
      const id = db.prepare("INSERT INTO devices (tenant_id,label,kind,mac_address,phone_model_id,sip_username,sip_password) VALUES (?, 'Copy', 'desk_phone', '0004f2000020', ?, 'zt-copy', 'x')").run(t.id, ${models.edge.id}).lastInsertRowid;
      db.prepare("UPDATE tenants SET provisioning_user = 'prov-x', provisioning_password = '', poly_profile = 'X', poly_profile_login = 'prov-x' WHERE id = ?").run(t.id);
      return { tenant: t.id, id: Number(id) };`);
    poly.profiles.add('X');
    const held = { ...poly.phones.get('0004f2000020') };
    // Not visible to Acme at all, and refused by the maker's own record for the other.
    assert.equal((await send('POST', `/provisioning/devices/${other.id}/redirect`, {}, adminToken)).status, 404);
    await sweep();
    assert.equal((await row(other.id)).redirect_status, 'failed');
    assert.match((await row(other.id)).redirect_error, /registered from another account/);
    assert.equal((await send('DELETE', `/devices/${other.id}?tenantId=${other.tenant}`)).status, 200);
    await drain();
    assert.deepEqual(poly.phones.get('0004f2000020'), held);
    assert.equal(await inDb('return db.prepare("SELECT count(*) AS n FROM redirect_orphans").get().n;'), 0, 'and it is not asked for ever');
  });

  test('a new phone is reached behind sixty that are left alone', async () => {
    await inDb(`const add = db.prepare("INSERT INTO devices (tenant_id,label,kind,mac_address,phone_model_id,sip_username,sip_password,created_at) VALUES (?, 'Old', 'desk_phone', ?, ?, ?, 'x', '2020-01-01 00:00:00')");
      for (let i = 0; i < 60; i += 1) add.run(${acme}, '0004f21000' + String(i).padStart(2, '0'), ${models.poly.id}, 'zt-old-' + i);
      db.prepare("INSERT INTO devices (tenant_id,label,kind,mac_address,phone_model_id,sip_username,sip_password) VALUES (?, 'Last', 'desk_phone', '0004f2000099', ?, 'zt-last', 'x')").run(${acme}, ${models.poly.id});`);
    await sweep();
    assert.equal(poly.phones.has('0004f2000099'), true);
    assert.equal([...poly.phones.keys()].filter((mac) => mac.startsWith('0004f21000')).length, 0);
  });

  test('the console says what each holds, and what Poly cannot be asked', async () => {
    gdms.phones.set('000b82eeeeee', { mac: '00:0B:82:EE:EE:EE', sn: 'S', deviceName: 'The owner\'s own', deviceType: 'GXP2170' });
    const known = await inDb(`const { makerReference } = await import('./src/services/redirect-provider.js');
      return makerReference(db.prepare('SELECT * FROM tenants WHERE id = ?').get(${acme}));`);
    gdms.phones.set('000b82ffffff', { mac: '00:0B:82:FF:FF:FF', sn: 'S', deviceName: known, deviceType: 'GXP2170' });
    const g = (await get('/provisioning/vendor-console?vendor=grandstream')).body;
    assert.equal(g.enumerated, true);
    assert.deepEqual(g.data.filter((r) => r.state === 'vendor_only').map((r) => r.mac), ['000b82ffffff']);

    poly.phones.delete('0004f2000099');
    const p = (await get('/provisioning/vendor-console?vendor=polycom')).body;
    assert.equal(p.enumerated, false);
    assert.equal(p.complete, true);
    assert.equal(p.counts.vendor_only, null);
    assert.deepEqual(p.data.filter((r) => r.state === 'portal_only').map((r) => r.mac), ['0004f2000099']);
    assert.ok(p.data.some((r) => r.mac === '0004f2000020' && r.state === 'linked'));
    assert.match(p.problems[0], /Poly has no list/);

    // Not answering is not "it does not have it".
    poly.broken = { status: 200, body: 'hello' };
    const down = (await get('/provisioning/vendor-console?vendor=polycom')).body;
    poly.broken = null;
    assert.equal(down.complete, false);
    assert.equal(down.counts.portal_only, 0);
  });

  test('the two commands say the same from the server, and print no password', async () => {
    const run = async (...args) => (await promisify(execFile)(process.execPath, args, {
      cwd: path.join(import.meta.dirname, '..', '..'), env: { ...process.env, DB_PATH: portal.dbPath }, encoding: 'utf8',
    })).stdout;
    assert.match(await run('scripts/poly-ztp.mjs'), /ok +Poly accepted/);
    assert.match(await run('scripts/poly-ztp.mjs', '--mac', '00:04:f2:00:00:20'), /held, under the reference skyway-/);
    assert.match(await run('scripts/poly-ztp.mjs', '--mac', '0004f2000099'), /At Poly: +not held/);
    const profiles = await run('scripts/poly-ztp.mjs', '--profiles');
    assert.match(profiles, /profile +Acme phones\n/);
    assert.match(await run('scripts/grandstream-gdms.mjs'), /ok +Grandstream accepted/);
    assert.match(await run('scripts/grandstream-gdms.mjs', '--mac', '000b82eeeeee'), /did not write/);
    const list = await run('scripts/grandstream-gdms.mjs', '--list');
    assert.match(list, /00:0B:82:FF:FF:FF .*NO PHONE HERE HAS IT/);
    assert.ok(!list.includes('EE:EE'));
    const secret = await inDb(`const { decrypt } = await import('./src/lib/secrets.js');
      return decrypt(db.prepare('SELECT provisioning_password AS p FROM tenants WHERE id = ?').get(${acme}).p);`);
    for (const text of [profiles, list]) {
      for (const value of [secret, gdms.clientSecret, poly.password]) assert.ok(!text.includes(value));
    }
  });

  test('a maker that is down costs nothing but a retry', async () => {
    poly.broken = { status: 503, body: 'busy' };
    const id = await addPhone({ label: 'Unlucky', phone_model_id: models.edge.id, mac_address: '0004f2000030' });
    assert.equal((await row(id)).redirect_status, 'failed');
    assert.equal((await send('DELETE', `/devices/${id}`, undefined, adminToken)).status, 200);
    assert.equal(await inDb('return db.prepare("SELECT count(*) AS n FROM redirect_orphans").get().n;'), 1);
    poly.broken = null;
    await drain();
    assert.equal(await inDb('return db.prepare("SELECT count(*) AS n FROM redirect_orphans").get().n;'), 0);
  });
});
