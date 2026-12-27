import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { demoPortal, ADMIN, SUPER, USER } from './helpers/demo.js';
import { parseXml, readPhoneFile } from '../src/lib/phone-file-readers.js';
import { lookUp, valueProblem } from '../src/data/phone-parameters.js';

/**
 * The company directory on desk phones (services/phonebook.js), and the
 * contacts an account shares.
 *
 * What has to hold: until an account turns it on, no phone's file has changed
 * by a byte and nothing new answers; turned on, a phone of each make is told
 * in names its maker knows and given a list its maker's format allows; only
 * that phone, of that account, can read it; and there is no email, no private
 * number and no 911 in it.
 */

const TLS = { 'x-forwarded-proto': 'https' };
const MAKES = [
  ['Yealink', 'T4x / T5x series', 'yealink', '{mac}.cfg'],
  ['Grandstream', 'GRP26xx / GXP21xx', 'grandstream', 'cfg{mac}.xml'],
  ['Snom', 'D7xx / D8xx series', 'snom', '{mac}.xml'],
  ['Cisco', 'IP Phone 6800 / 7800 / 8800 (multiplatform firmware)', 'cisco', '{mac}.xml'],
  ['Fanvil', 'X / XU series', 'fanvil', '{mac}.cfg'],
  ['Polycom', 'VVX series', 'polycom', '{mac}-phone.cfg'],
  ['Fanvil', 'X-S / X-G series (older firmware)', 'fanvil-legacy', '{mac}.cfg'],
];

let portal;
let account;
let other;
let token;
let otherToken;
let phones;
let before_;

const as = async (email, p, opts = {}) => portal.call(p, { ...opts, token: await portal.login(email) });
const admin = (p, method = 'GET', body = undefined) => as(ADMIN, p, { method, body });
const turn = (body) => admin('/provisioning/phonebook', 'PUT', body);
async function get(pathname, { headers = {}, method = 'GET' } = {}) {
  const res = await fetch(`${portal.origin}/prov/${pathname}`, { method, headers: { ...TLS, ...headers } });
  return { status: res.status, type: res.headers.get('content-type') ?? '', cache: res.headers.get('cache-control') ?? '', text: await res.text() };
}
const fileOf = (phone) => get(`${token}/${phone.file}`);
const settings = (phone, text) => readPhoneFile(phone.dialect, text).settings;
const setting = (phone, text, name) => settings(phone, text).find((s) => s.name === name)?.value;
/** The address in a phone's own file, as this test's server knows it. */
async function addressOf(phone) {
  const { text } = await fileOf(phone);
  const url = {
    yealink: () => setting(phone, text, 'remote_phonebook.data.5.url'),
    snom: () => setting(phone, text, 'extdir_url[3]'),
    cisco: () => setting(phone, text, 'XML_Directory_Service_URL'),
    fanvil: () => setting(phone, text, 'phone.xmlContact[5].Addr'),
    // The phone puts the scheme in front and the file's name behind.
    grandstream: () => `https://${setting(phone, text, 'P331')}/phonebook.xml`,
  }[phone.dialect]();
  return url;
}
const read = async (phone, opts) => get((await addressOf(phone)).replace('https://portal.example.test/prov/', ''), opts);
const phone = (dialect) => phones.find((p) => p.dialect === dialect);

before(async () => {
  portal = await demoPortal({
    prefix: 'phonebook-',
    env: {
      SIP_REGISTRAR_HOST: 'sip.example.test', PUBLIC_BASE_URL: 'https://portal.example.test',
      PROVISIONING_RATE_LIMIT: '1000', SECRET_KEY: 'phonebook-test-key',
    },
  });
  ({ account, other, token, otherToken, phones } = JSON.parse(portal.inDb(`
    process.env.SECRET_KEY = 'phonebook-test-key'; const { encrypt } = await import('./src/lib/secrets.js');
    const account = db.prepare("SELECT tenant_id AS id FROM users WHERE email = '${ADMIN}'").get().id;
    const other = db.prepare('SELECT id FROM tenants WHERE id != ? ORDER BY id LIMIT 1').get(account).id;
    const token = 'a'.repeat(32), otherToken = 'b'.repeat(32);
    db.prepare("UPDATE tenants SET provisioning_token = ?, provisioning_always = 1 WHERE id = ?").run(token, account);
    db.prepare("UPDATE tenants SET provisioning_token = ?, provisioning_always = 1 WHERE id = ?").run(otherToken, other);
    const ext = db.prepare('SELECT id FROM extensions WHERE tenant_id = ? AND user_id IS NOT NULL ORDER BY id LIMIT 1').get(account).id;
    const makes = ${JSON.stringify(MAKES)};
    const phones = makes.map(([vendor, model, dialect, pattern], i) => {
      const m = db.prepare('SELECT id FROM phone_models WHERE vendor = ? AND model = ? AND reseller_id IS NULL').get(vendor, model);
      const mac = '00156500000' + i;
      const id = db.prepare("INSERT INTO devices (tenant_id, extension_id, label, kind, vendor, phone_model_id, mac_address, sip_username, sip_password, status) VALUES (?, ?, ?, 'desk_phone', ?, ?, ?, ?, ?, 'active')")
        .run(account, ext, vendor + ' ' + i, vendor, m.id, mac, 'pb' + i, encrypt('sip-password-' + i)).lastInsertRowid;
      return { id, mac, dialect, file: pattern.replace('{mac}', mac) };
    });
    return JSON.stringify({ account, other, token, otherToken, phones });
  `)));
  before_ = Object.fromEntries(await Promise.all(phones.map(async (p) => [p.id, (await fileOf(p)).text])));
});
after(() => portal?.stop());

describe('until somebody turns it on', () => {
  test('every phone is served, and no file says a word about it', () => {
    for (const p of phones) {
      assert.ok(readPhoneFile(p.dialect, before_[p.id]).ok, p.dialect);
      assert.ok(!/phonebook|extdir|XML_Directory|xmlContact|<P33[0-3]>/.test(before_[p.id]), p.dialect);
    }
  });

  test('an account that already existed, and one made now, both have it off', async () => {
    assert.equal(portal.inDb(`return db.prepare('SELECT SUM(phonebook) + SUM(phonebook_poly) AS n FROM tenants').get().n`), 0);
    const { on, polycom } = (await admin('/provisioning/phonebook')).body.data;
    assert.deepEqual({ on, polycom }, { on: false, polycom: false });
  });

  test('the right address answers nothing, and a Polycom is answered as it always was', async () => {
    const p = phone('yealink');
    const key = portal.inDb(`process.env.SECRET_KEY = 'phonebook-test-key'; const { phonebookKey } = await import('./src/services/phonebook.js');
      return phonebookKey(db.prepare('SELECT * FROM tenants WHERE id = ?').get(${account}), db.prepare('SELECT * FROM devices WHERE id = ?').get(${p.id}))`);
    assert.equal((await get(`${token}/${p.mac}/${key}/phonebook.xml`)).status, 404);
    const poly = phone('polycom');
    assert.equal((await get(`${token}/${poly.mac}-directory.xml`)).text, before_[poly.id]);
  });

  test('turning it off when it was never on still changes no file', async () => {
    assert.equal((await turn({ on: false })).status, 200);
    for (const p of phones) assert.equal((await fileOf(p)).text, before_[p.id], p.dialect);
  });
});

describe('shared contacts', () => {
  let id;
  test('an administrator keeps them, and a number is stored as it is dialled', async () => {
    const make = (name, number) => admin('/organisation/contacts', 'POST', { name, number });
    const first = await make('Main Street Supply', '(216) 555-0142');
    assert.equal(first.status, 201, first.text);
    assert.equal(first.body.data.number, '2165550142');
    id = first.body.data.id;
    assert.equal((await make('London office', '+44 20 7946 0958')).body.data.number, '011442079460958');
    assert.equal((await make('Head office', '+1 614-555-0100')).body.data.number, '16145550100');
    assert.equal((await make('Pickup group', '*8')).body.data.number, '*8');
    assert.equal((await make('main street supply', '216.555.0142')).status, 409);
    for (const [number, why] of [['216-CALL-NOW', /not a number/], ['1', /too short/], ['1'.repeat(30), /too long/], ['', /Validation/]]) {
      const r = await make('Somebody', number);
      assert.equal(r.status, 422, number);
      assert.match(r.body.error, why);
    }
  });

  test('911 and the others are not kept as a name to press, however they are written', async () => {
    for (const number of ['911', '9-1-1', '9911', '933', '988', '711', '+911', '*67911']) {
      const r = await admin('/organisation/contacts', 'POST', { name: 'Emergency', number });
      assert.equal(r.status, 422, number);
      assert.match(r.body.error, /dialled by hand/);
    }
  });

  test('can be changed and taken away, and each is in the activity log', async () => {
    assert.equal((await admin(`/organisation/contacts/${id}`, 'PUT', { name: 'Main St Supply & Co <parts>', number: '216 555 0143' })).body.data.number, '2165550143');
    const extra = (await admin('/organisation/contacts', 'POST', { name: 'Gone soon', number: '5551234' })).body.data;
    assert.equal((await admin(`/organisation/contacts/${extra.id}`, 'DELETE')).status, 200);
    assert.equal((await admin(`/organisation/contacts/${extra.id}`, 'DELETE')).status, 404);
    const actions = JSON.parse(portal.inDb(`return JSON.stringify(db.prepare("SELECT DISTINCT action FROM audit_log WHERE action LIKE 'shared_contact.%'").all().map((r) => r.action).sort())`));
    assert.deepEqual(actions, ['shared_contact.created', 'shared_contact.removed', 'shared_contact.updated']);
  });

  test('a pasted list goes in whole or not at all', async () => {
    const paste = (text) => admin('/organisation/contacts/import', 'POST', { text });
    const bad = await paste('Good one, 216 555 0199\nNo number here\nPolice, 911');
    assert.equal(bad.status, 422);
    assert.match(bad.body.error, /Nothing was added.*Line 2.*Line 3/);
    const count = async () => (await admin('/organisation/directory')).body.data.contacts.length;
    const n = await count();
    const good = await paste('Reyes, Dana, 216 555 0142\r\nWarehouse\t(216) 555-0177\n\n"Ohio Fire & Alarm","216-555-0188"\nHead office, 16145550100');
    assert.equal(good.status, 201, good.text);
    assert.deepEqual(good.body.data, { added: 3, already_there: 1 });
    assert.equal(await count(), n + 3);
    const names = (await admin('/organisation/directory')).body.data.contacts.map((c) => c.name);
    assert.ok(names.includes('Reyes, Dana') && names.includes('Ohio Fire & Alarm'));
    assert.equal((await paste(Array.from({ length: 600 }, (_, i) => `C${i}, 555${1000 + i}`).join('\n'))).status, 409);
    assert.equal(await count(), n + 3, 'too many adds none of them');
  });

  test('they are in the download of everything the account holds', async () => {
    const res = await fetch(`${portal.origin}/api/tenants/${account}/export.zip`, { headers: { authorization: `Bearer ${await portal.login(ADMIN)}` } });
    assert.equal(res.status, 200);
    assert.ok(Buffer.from(await res.arrayBuffer()).includes('shared-contacts.csv'));
  });

  test('everybody on the account reads them, only its administrators change them, and another account sees none', async () => {
    const asUser = await as(USER, '/organisation/directory');
    assert.equal(asUser.status, 200);
    assert.ok(asUser.body.data.contacts.length >= 4);
    for (const [p, method, body] of [
      ['/organisation/contacts', 'POST', { name: 'X', number: '5551234' }],
      ['/organisation/contacts/import', 'POST', { text: 'X, 5551234' }],
      [`/organisation/contacts/${id}`, 'PUT', { name: 'X', number: '5551234' }],
      [`/organisation/contacts/${id}`, 'DELETE', undefined],
      ['/provisioning/phonebook', 'PUT', { on: true }],
      ['/provisioning/phonebook', 'GET', undefined],
    ]) assert.equal((await as(USER, p, { method, body })).status, 403, `${method} ${p}`);
    // Staff inside the other account, using this account's id for the contact.
    const there = (p) => `${p}?tenantId=${other}`;
    assert.deepEqual((await as(SUPER, there('/organisation/directory'))).body.data.contacts, []);
    assert.equal((await as(SUPER, there(`/organisation/contacts/${id}`), { method: 'PUT', body: { name: 'X', number: '5551234' } })).status, 404);
    assert.equal((await as(SUPER, there(`/organisation/contacts/${id}`), { method: 'DELETE' })).status, 404);
    // And an administrator naming an account that is not theirs is not let in to it.
    const theirs = await admin(there('/organisation/contacts'), 'POST', { name: 'Slipped in', number: '5551234' });
    if (theirs.status === 201) assert.equal(portal.inDb(`return db.prepare("SELECT tenant_id AS t FROM shared_contacts WHERE name = 'Slipped in'").get().t`), account);
    assert.equal(portal.inDb(`return db.prepare('SELECT COUNT(*) AS n FROM shared_contacts WHERE tenant_id = ?').get(${other}).n`), 0);
  });
});

describe('turned on', () => {
  before(async () => {
    const r = await turn({ on: true });
    assert.equal(r.status, 200, r.text);
  });

  test('each make is told where the list is, in names and values its maker knows', async () => {
    for (const dialect of ['yealink', 'grandstream', 'snom', 'cisco', 'fanvil']) {
      const p = phone(dialect);
      const { text } = await fileOf(p);
      const now = readPhoneFile(dialect, text);
      assert.ok(now.ok && !now.errors.length, `${dialect}: ${JSON.stringify(now.errors)}`);
      const was = settings(p, before_[p.id]).map((s) => `${s.name}=${s.value}`);
      const fresh = now.settings.filter((s) => !was.includes(`${s.name}=${s.value}`));
      assert.equal(now.settings.length, was.length + fresh.length, `${dialect}: nothing that was there has gone or changed`);
      assert.ok(fresh.length >= 2 && fresh.length <= 6, `${dialect}: ${fresh.length}`);
      for (const s of fresh) {
        const { entry } = lookUp(dialect, s.name, { model: { name: 'any', p_values: 'grp260x' } });
        assert.ok(entry, `${dialect} ${s.name} is a name on the maker's list`);
        assert.equal(valueProblem(entry, s.value), null, `${dialect} ${s.name}`);
      }
      assert.match(await addressOf(p), new RegExp(`^https://portal\\.example\\.test/prov/${token}/${p.mac}/[0-9a-f]{32}/phonebook\\.xml$`), dialect);
    }
  });

  test('the older Fanvil dialect and Polycom have nothing written in their files', async () => {
    for (const d of ['fanvil-legacy', 'polycom']) assert.equal((await fileOf(phone(d))).text, before_[phone(d).id], d);
  });

  test('a phone told the list by its own template keeps it', () => {
    const out = JSON.parse(portal.inDb(`
      const { withPhonebook } = await import('./src/services/phonebook.js');
      const tenant = { id: ${account}, phonebook: 1, provisioning_token: '${token}' }, device = { id: 1, mac_address: '001565000009' };
      const own = {
        yealink: '#!version:1.0.0.1\\nremote_phonebook.data.5.url = http://mine/\\n',
        grandstream: '<gs_provision><config><P331>mine</P331></config></gs_provision>',
        cisco: '<flat-profile><XML_Directory_Service_URL>http://mine/</XML_Directory_Service_URL></flat-profile>',
      };
      const flat = '<gs_provision version="1"><config version="1"><P47>x</P47></config></gs_provision>';
      process.env.PUBLIC_BASE_URL = 'https://portal.example.test';
      return JSON.stringify({ kept: Object.values(own).every((b) => withPhonebook(b, { tenant, device }) === b), flat: withPhonebook(flat, { tenant, device }),
        commented: withPhonebook('<flat-profile>\\n<!-- <XML_Directory_Service_URL>x</XML_Directory_Service_URL> -->\\n</flat-profile>', { tenant, device }),
        unknown: withPhonebook('hello', { tenant, device }) });`));
    assert.ok(out.kept);
    assert.equal(readPhoneFile('grandstream', out.flat).settings.length, 5);
    assert.ok(readPhoneFile('cisco', out.commented).settings.length === 2, 'a setting in a comment is not a setting');
    assert.equal(out.unknown, 'hello');
  });

  test('the list is people with a line and shared contacts, a name and a number each', async () => {
    const people = (await admin('/organisation/directory')).body.data.people;
    for (const dialect of ['yealink', 'grandstream', 'snom', 'cisco', 'fanvil']) {
      const r = await read(phone(dialect));
      assert.equal(r.status, 200, dialect);
      assert.match(r.type, /application\/xml/);
      assert.match(r.cache, /no-store/);
      const { root, error } = parseXml(r.text);
      assert.equal(error, null, `${dialect}: ${JSON.stringify(error)}`);
      assert.equal(root.name, { yealink: 'YealinkIPPhoneDirectory', grandstream: 'AddressBook', snom: 'tbook', cisco: 'CiscoIPPhoneDirectory', fanvil: 'FanvilIPPhoneDirectory' }[dialect]);
      assert.ok(r.text.includes('Main St Supply &amp; Co &lt;parts&gt;') && r.text.includes('2165550143'), dialect);
      assert.ok(!r.text.includes('@'), `${dialect}: no email`);
      for (const p of people) {
        for (const e of p.extensions) assert.ok(r.text.includes(`>${e}<`) || r.text.includes(`"${e}"`), `${dialect}: ${p.name} ${e}`);
        for (const n of p.direct_numbers) assert.ok(!r.text.includes(n.replace(/\D/g, '')), 'the extension, not the direct number');
      }
    }
  });

  test('a person\'s mobile, a line with nobody\'s service and 911 are never in it', async () => {
    portal.inDb(`
      const u = db.prepare('SELECT id FROM users WHERE tenant_id = ? AND status = ? ORDER BY id LIMIT 1').get(${account}, 'active');
      const cols = db.prepare("SELECT name FROM pragma_table_info('users')").all().map((c) => c.name).filter((n) => /phone|mobile/.test(n) && !/hash|verified|at$/.test(n));
      for (const c of cols) { try { db.prepare('UPDATE users SET ' + c + ' = ? WHERE id = ?').run('+12165559999', u.id); } catch {} }
      db.prepare("INSERT INTO shared_contacts (tenant_id, name, number) VALUES (?, 'Written in by hand', '911')").run(${account});
      db.prepare("INSERT INTO shared_contacts (tenant_id, name, number) VALUES (?, 'Other account', '5550000')").run(${other});
      return 1`);
    const { text } = await read(phone('yealink'));
    assert.ok(!text.includes('2165559999') && !text.includes('Written in by hand') && !text.includes('>911<') && !text.includes('Other account'));
    portal.inDb(`db.prepare("DELETE FROM shared_contacts WHERE number IN ('911', '5550000')").run(); return 1`);
  });

  test('only that phone, of that account, with its own key', async () => {
    const p = phone('yealink');
    const path = (await addressOf(p)).replace('https://portal.example.test/prov/', '');
    const [, mac, key] = path.split('/');
    const q = phone('snom');
    const turned = async () => {
      // The other account has it on too, so what refuses is not that it is off.
      portal.inDb(`db.prepare('UPDATE tenants SET phonebook = 1 WHERE id = ?').run(${other}); return 1`);
    };
    await turned();
    for (const [what, url] of [
      ['another account', `${otherToken}/${mac}/${key}/phonebook.xml`],
      ['another phone here', `${token}/${q.mac}/${key}/phonebook.xml`],
      ['a guess', `${token}/${mac}/${'0'.repeat(32)}/phonebook.xml`],
      ['a phone nobody has', `${token}/ffffffffffff/${key}/phonebook.xml`],
      ['an account nobody has', `${'c'.repeat(32)}/${mac}/${key}/phonebook.xml`],
    ]) {
      const r = await get(url);
      assert.equal(r.status, 404, what);
      assert.equal(r.text, 'Not found\n', what);
    }
    assert.equal((await get(path)).status, 200);
    // Unencrypted, it is refused before anything is looked up.
    const plain = await fetch(`${portal.origin}/prov/${path}`);
    assert.equal(plain.status, 403);
    // A phone put away, or an account that has left.
    portal.inDb(`db.prepare("UPDATE devices SET status = 'disabled' WHERE id = ?").run(${p.id}); return 1`);
    assert.equal((await get(path)).status, 404);
    portal.inDb(`db.prepare("UPDATE devices SET status = 'active' WHERE id = ?").run(${p.id}); db.prepare("UPDATE tenants SET status = 'cancelled' WHERE id = ?").run(${account}); return 1`);
    assert.equal((await get(path)).status, 404);
    portal.inDb(`db.prepare("UPDATE tenants SET status = 'active' WHERE id = ?").run(${account}); db.prepare('UPDATE tenants SET phonebook = 0 WHERE id = ?').run(${other}); return 1`);
    assert.equal((await get(path)).status, 200);
  });

  test('a phone with a password of its own has a key that goes with it, and needs the password for its file only', async () => {
    const p = phone('grandstream');
    const old = (await addressOf(p)).replace('https://portal.example.test/prov/', '');
    portal.inDb(`process.env.SECRET_KEY = 'phonebook-test-key'; const { encrypt } = await import('./src/lib/secrets.js');
      db.prepare('UPDATE devices SET provisioning_user = ?, provisioning_password = ? WHERE id = ?').run('gs', encrypt('gs-password'), ${p.id}); return 1`);
    assert.equal((await get(old)).status, 404, 'the old address died with the change');
    assert.equal((await fileOf(p)).status, 401);
    const auth = { authorization: `Basic ${Buffer.from('gs:gs-password').toString('base64')}` };
    const { text } = await get(`${token}/${p.file}`, { headers: auth });
    const path = setting(p, text, 'P331').replace('portal.example.test/prov/', '');
    assert.notEqual(`${path}/phonebook.xml`, old);
    assert.equal((await get(`${path}/phonebook.xml`)).status, 200);
    portal.inDb(`db.prepare("UPDATE devices SET provisioning_user = '', provisioning_password = '' WHERE id = ?").run(${p.id}); return 1`);
  });

  test('a Snom may ask with a POST', async () => {
    const r = await read(phone('snom'), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(r.status, 200);
    assert.match(r.text, /<number no="\d+" type="extension" outgoing_id="0"\/>/);
  });

  test('a read is counted for the screen, and is not taken for a settings fetch or logged', async () => {
    const p = phone('fanvil');
    portal.inDb(`db.prepare('UPDATE devices SET phonebook_at = NULL, provisioned_at = NULL WHERE id = ?').run(${p.id}); return 1`);
    const path = portal.inDb(`process.env.PUBLIC_BASE_URL = 'https://portal.example.test'; process.env.SECRET_KEY = 'phonebook-test-key';
      const { phonebookUrl } = await import('./src/services/phonebook.js');
      return phonebookUrl(db.prepare('SELECT * FROM tenants WHERE id = ?').get(${account}), db.prepare('SELECT * FROM devices WHERE id = ?').get(${p.id})).split('/prov/')[1]`);
    const logged = () => portal.inDb(`return db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE actor_email = 'phone'").get().n`);
    const n = logged();
    assert.equal((await get(path)).status, 200);
    assert.equal(logged(), n);
    const row = JSON.parse(portal.inDb(`return JSON.stringify(db.prepare('SELECT phonebook_at, provisioned_at FROM devices WHERE id = ?').get(${p.id}))`));
    assert.ok(row.phonebook_at);
    assert.equal(row.provisioned_at, null);
    const status = (await admin('/provisioning/phonebook')).body.data;
    const seen = Object.fromEntries(status.phones.map((d) => [d.id, d]));
    assert.ok(seen[p.id].read_at);
    assert.equal(seen[p.id].how, 'yes');
    assert.equal(seen[phone('polycom').id].how, 'polycom');
    assert.equal(seen[phone('fanvil-legacy').id].how, 'not_supported');
    assert.ok(status.entries > 0);
  });
});

describe('Cisco, with more names than one answer holds', () => {
  before(() => {
    portal.inDb(`const put = db.prepare('INSERT INTO shared_contacts (tenant_id, name, number) VALUES (?, ?, ?)');
      for (let i = 0; i < 70; i += 1) put.run(${account}, 'Zed ' + String(i).padStart(3, '0'), '21655' + String(51000 + i)); return 1`);
  });
  after(() => { portal.inDb(`db.prepare("DELETE FROM shared_contacts WHERE name LIKE 'Zed %'").run(); return 1`); });

  test('gets a menu of ranges, and every name once behind it', async () => {
    const p = phone('cisco');
    const { root } = parseXml((await read(p)).text);
    assert.equal(root.name, 'CiscoIPPhoneMenu');
    const items = root.children.filter((c) => c.name === 'MenuItem');
    const total = (await admin('/provisioning/phonebook')).body.data.entries;
    assert.equal(items.length, Math.ceil(total / 32));
    const names = [];
    for (const item of items) {
      const url = item.children.find((c) => c.name === 'URL').text;
      assert.match(url, /phonebook\.xml\?page=\d+$/);
      const page = parseXml((await get(url.split('/prov/')[1])).text).root;
      assert.equal(page.name, 'CiscoIPPhoneDirectory');
      const some = page.children.filter((c) => c.name === 'DirectoryEntry').map((e) => e.children[0].text);
      assert.ok(some.length >= 1 && some.length <= 32);
      names.push(...some);
    }
    assert.equal(names.length, total);
  });

  test('gets one name when it asks whose number it is, however the question is put', async () => {
    const path = (await addressOf(phone('cisco'))).split('/prov/')[1];
    for (const q of ['?n=2165551007', '?n=12165551007', '?page=1&n=2165551007']) {
      const { root } = parseXml((await get(path + q)).text);
      const entries = root.children.filter((c) => c.name === 'DirectoryEntry');
      assert.deepEqual(entries.map((e) => e.children[0].text), ['Zed 007'], q);
    }
    assert.ok(!(await get(`${path}?n=2169999999`)).text.includes('DirectoryEntry'));
    // The address with a "?" already in it, and another put on the end.
    assert.match((await get(`${path}?page=2?n=5`)).text, /<CiscoIPPhoneDirectory>/);
  });
});

describe('Polycom', () => {
  test('is asked about by itself, because the list replaces what is on the phone', async () => {
    const p = phone('polycom');
    const ask = () => get(`${token}/${p.mac}-directory.xml`);
    assert.equal((await ask()).text, before_[p.id], 'on for the account is not on for a Polycom');
    assert.equal((await turn({ polycom: true })).body.data.polycom, true);
    const r = await ask();
    const { root, error } = parseXml(r.text);
    assert.equal(error, null);
    assert.equal(root.name, 'directory');
    assert.match(r.text, /<ln>Main St Supply &amp; Co &lt;parts&gt;<\/ln>\s*<fn><\/fn>\s*<ct>2165550143<\/ct>/);
    assert.ok(!/<sd>|@/.test(r.text), 'no speed-dial positions and no email');
    assert.equal((await fileOf(p)).text, before_[p.id], 'its settings are as they were');
    assert.equal((await get(`${token}/${phone('yealink').mac}-directory.xml`)).text.startsWith('#!version'), true, 'another make is answered as before');
    await turn({ polycom: false });
    assert.equal((await ask()).text, before_[p.id]);
  });
});

describe('somebody who has left', () => {
  test('their phone is kept for 911, and is not told who works here any more', async () => {
    await turn({ polycom: true });
    // On an ordinary person's line: the last administrator cannot be switched off.
    const ids = phones.map((p) => p.id).join(',');
    const { holder, line, was } = portal.inDb(`const l = db.prepare("SELECT e.id, e.user_id FROM extensions e JOIN users u ON u.id = e.user_id WHERE u.email = '${USER}' ORDER BY e.id").get();
      return { holder: l.user_id, line: l.id, was: db.prepare('SELECT extension_id FROM devices WHERE id = ${phone('yealink').id}').get().extension_id }`);
    const move = (to) => portal.inDb(`db.prepare('UPDATE devices SET extension_id = ? WHERE id IN (${ids})').run(${to})`);
    move(line);
    const login = async (status) => assert.equal((await as(SUPER, `/users/${holder}?tenantId=${account}`, { method: 'PATCH', body: { status } })).status, 200);
    const makes = ['yealink', 'grandstream', 'snom', 'cisco', 'fanvil'];
    const paths = {};
    const were = {};
    for (const d of makes) {
      paths[d] = (await addressOf(phone(d))).split('/prov/')[1];
      were[d] = (await fileOf(phone(d))).text;
    }
    paths.polycom = `${token}/${phone('polycom').mac}-directory.xml`;
    const NOBODY = /<Name>|LastName|last_name|<ln>/;
    await login('disabled');
    try {
      assert.equal(portal.inDb(`return db.prepare('SELECT status FROM devices WHERE id = ?').get(${phone('yealink').id}).status`), 'emergency_only');
      for (const [d, path] of Object.entries(paths)) {
        const r = await get(path);
        assert.equal(r.status, 200, `${d}: refused, it would keep the list it has`);
        assert.equal(parseXml(r.text).error, null, d);
        assert.ok(!NOBODY.test(r.text), `${d}: ${r.text}`);
        if (were[d]) assert.equal((await fileOf(phone(d))).text, were[d], `${d}: its settings are as they were`);
      }
    } finally {
      await login('active');
    }
    for (const [d, path] of Object.entries(paths)) assert.match((await get(path)).text, NOBODY, `${d}: back with the login`);
    move(was);
    await turn({ polycom: false });
  });
});

describe('turned off again', () => {
  test('the settings are taken back out, and a phone still asking is given an empty list', async () => {
    const paths = {};
    for (const d of ['yealink', 'grandstream', 'snom', 'cisco', 'fanvil']) paths[d] = (await addressOf(phone(d))).split('/prov/')[1];
    assert.equal((await turn({ on: false })).body.data.on, false);
    for (const [d, path] of Object.entries(paths)) {
      const p = phone(d);
      const { text } = await fileOf(p);
      const now = readPhoneFile(d, text);
      assert.ok(now.ok && !now.errors.length, d);
      assert.ok(!text.includes('phonebook.xml') && !text.includes(`/${p.mac}/`), `${d}: no address left in it`);
      const r = await get(path);
      assert.equal(r.status, 200, d);
      assert.equal(parseXml(r.text).error, null, d);
      assert.ok(!/<Name>|LastName|last_name/.test(r.text), `${d}: nobody in it`);
    }
    const g = (await fileOf(phone('grandstream'))).text;
    assert.equal(setting(phone('grandstream'), g, 'P330'), '0');
  });

  test('it cannot be turned on for an account with no address for phones', async () => {
    portal.inDb(`db.prepare("UPDATE tenants SET provisioning_token = '' WHERE id = ?").run(${account}); return 1`);
    const r = await turn({ on: true });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /provisioning URL/);
  });
});

describe('counted apart from settings', () => {
  test('people looking up numbers cannot use up what a phone needs to fetch its settings', async () => {
    const small = await demoPortal({ prefix: 'phonebook-limit-', env: { PROVISIONING_RATE_LIMIT: '3' } });
    try {
      const ask = (p) => fetch(`${small.origin}/prov/${p}`, { headers: TLS }).then((r) => r.status);
      const book = `${'d'.repeat(32)}/001565000000/${'0'.repeat(32)}/phonebook.xml`;
      const file = `${'d'.repeat(32)}/001565000000.cfg`;
      for (let i = 0; i < 30; i += 1) assert.equal(await ask(book), 404, `read ${i + 1}`);
      assert.equal(await ask(book), 429, 'and guessing at keys still comes to an end');
      for (let i = 0; i < 3; i += 1) assert.equal(await ask(file), 404);
      assert.equal(await ask(file), 429);
    } finally {
      small.stop();
    }
  });
});
