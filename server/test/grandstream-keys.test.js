import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { demoPortal, ADMIN, SUPER, USER } from './helpers/demo.js';
import { readPhoneFile } from '../src/lib/phone-file-readers.js';
import { interpret } from '../src/lib/phone-state.js';
import { keysGrandstream } from '../src/lib/phone-keys.js';
import { GRANDSTREAM_KEY_MODELS, grandstreamModel, grandstreamSlots } from '../src/data/grandstream-keys.js';
import { hasPValue } from '../src/data/grandstream-p-values.js';

/**
 * The keys chosen under Devices, on a Grandstream.
 *
 * What has to hold: a phone nobody has saved keys for since they could be sent
 * gets the file it had, byte for byte, keys chosen earlier included; a saved
 * key reaches the numbers of that exact model and no others; a phone whose
 * model is not known is sent none; and nobody of another account can reach it.
 */

const NAMED = 'Grandstream Model HW GRP2614 SW 1.0.13.127 DevId 000b82aaaaaa';
const blf = (position, watch, label = `Key ${position}`) => ({ position, kind: 'blf', watch, dial: watch, pickup: `**${watch}`, label });

describe('the table of numbers', () => {
  test('a model in whatever says it, and nothing for a guess', () => {
    assert.equal(grandstreamModel(NAMED), 'GRP2614');
    assert.equal(grandstreamModel('', 'gxp 2170'), 'GXP2170');
    assert.equal(grandstreamModel('Grandstream GRP2612W'), 'GRP2612');
    for (const said of ['GRP26xx / GXP21xx', 'GRP2601', '2614', 'Yealink T54W', '', null]) assert.equal(grandstreamModel(said), null, said);
    // The phone says what it is; what somebody recorded does not overrule it.
    assert.equal(grandstreamModel('Grandstream Model HW GRP2601P SW 1.0.5.12', 'GRP2612W'), null);
    assert.equal(grandstreamModel('Grandstream', 'GRP2612W'), 'GRP2612');
  });

  test('no two keys of a model share a number, and every number is one its template has', () => {
    for (const name of Object.keys(GRANDSTREAM_KEY_MODELS)) {
      const slots = grandstreamSlots(name);
      const numbers = slots.flatMap((s) => Object.values(s.p));
      assert.equal(new Set(numbers).size, numbers.length, name);
      assert.deepEqual(slots.map((s) => s.position), slots.map((_, i) => i + 1), name);
      const family = name.startsWith('GXP') ? 'gxp213x' : /^GRP260/.test(name) ? 'grp260x' : 'grp261x';
      assert.deepEqual(numbers.filter((n) => !hasPValue(family, n)), [], name);
    }
  });

  test('the ones the templates give for a few keys, written out', () => {
    const at = (name, key) => Object.values(grandstreamSlots(name).find((s) => s.key === key).p);
    assert.deepEqual(at('GRP2614', 'VPK 2'), [1365, 1366, 1467, 1468]);
    assert.deepEqual(at('GRP2614', 'VPK 7'), [23800, 23801, 23802, 23803]);
    assert.deepEqual(at('GRP2614', 'MPK 1'), [323, 301, 302, 303]);
    assert.deepEqual(at('GXP2160', 'MPK 8'), [353, 354, 355, 356]);
    assert.deepEqual(at('GRP2616', 'MPK 24'), [1460, 1461, 1462, 1463]);
    assert.deepEqual(at('GRP2650', 'VPK 56'), [33828, 33829, 33830, 33831]);
  });
});

describe('what is written', () => {
  const render = (plan, options) => keysGrandstream(plan, { pickup: '**', positions: plan.map((k) => k.position), ...options });
  const has = (text, ...pairs) => pairs.forEach(([p, v]) => assert.match(text, new RegExp(`<P${p}>${String(v).replace(/[*+.]/g, '\\$&')}</P${p}>`)));

  test('nothing for a model that is not known, or a phone nobody has saved keys for', () => {
    assert.equal(render([blf(2, '1002')], { model: null }), '');
    assert.equal(render([blf(2, '1002')], { model: 'GRP2614', positions: [] }), '');
  });

  test('the fixed keys of a GXP count differently from every other key', () => {
    // 1 is a lamp everywhere but there, where it is a shared line.
    has(render([blf(2, '1002')], { model: 'GXP2170' }), [1365, 11], [1366, 0], [1467, 'Key 2'], [1468, '1002'], [1347, '**']);
    has(render([blf(2, '1002')], { model: 'GRP2670' }), [1365, 1]);
    // Key 5 of a GXP2140 is an added one, so it counts the usual way.
    has(render([blf(5, '1002')], { model: 'GXP2140' }), [1371, 1]);
    const park = { position: 3, watch: '71', dial: '71', park: true, label: 'Park 71' };
    // A slot is a lamp that collects. Monitored Call Park (16, or 26) would
    // transfer a live call to a number that only collects, and lose it.
    has(render([park], { model: 'GXP2170' }), [1367, 11], [1470, '71']);
    has(render([park], { model: 'GRP2614' }), [1367, 1]);
  });

  test('each kind of key', () => {
    const text = render([
      { position: 2, dial: '5551230000', label: 'Head office' },
      { position: 3, dial: '70', park: true, label: 'Park' },
      { position: 4, dial: '*1', dtmf: true, label: 'Record' },
    ], { model: 'GRP2613' });
    has(text, [1365, 0], [1468, '5551230000'], [1367, 9], [1470, '70'], [1369, 5], [1472, '*1']);
    // The prefix is for answering a lamp, and there is none.
    assert.doesNotMatch(text, /<P1347>/);
  });

  test('the separate keys come after the ones beside the screen', () => {
    has(render([blf(5, '1002')], { model: 'GRP2614' }), [323, 1], [303, '1002']);
    has(render([blf(5, '1002')], { model: 'GRP2612' }), [1371, 1], [1474, '1002']);
  });

  test('a gap among the added keys is written, because the phone drops what follows one', () => {
    const text = render([blf(8, '1002')], { model: 'GRP2612' });
    has(text, [1371, -1], [1373, -1], [23800, -1], [23804, 1], [23807, '1002']);
    assert.doesNotMatch(text, /<P1365>|<P23808>/);
  });

  test('a key saved and then taken off is written as none', () => {
    has(render([blf(3, '1003')], { model: 'GRP2614', positions: [2, 3] }), [1365, -1], [1467, ''], [1468, ''], [1367, 1]);
  });

  test('a key past the last is not written anywhere', () => {
    const text = render([blf(9, '1002')], { model: 'GRP2602' });
    assert.equal(text, '');
  });

  test('a label cannot break the file or add to it', () => {
    const text = render([blf(2, '1002', 'Dana </P1467><P2>owned</P2> & "Co" and a great deal more besides')], { model: 'GRP2614' });
    const read = readPhoneFile('grandstream', `<?xml version="1.0"?>\n<gs_provision version="1"><config version="1">${text}\n</config></gs_provision>`);
    assert.deepEqual(read.errors, []);
    assert.equal(read.settings.filter((s) => s.name === 'P2').length, 0);
    assert.equal(read.settings.find((s) => s.name === 'P1467').value.length, 32);
  });
});

describe('from the Keys screen to the phone', () => {
  let portal;
  let ids;
  let original;
  const TLS = { 'x-forwarded-proto': 'https' };
  const as = async (email, p, opts = {}) => portal.call(p, { ...opts, token: await portal.login(email) });
  const file = async (agent = '') => {
    const res = await fetch(`${portal.origin}/prov/${ids.token}/cfg${ids.mac}.xml`, { headers: { ...TLS, 'user-agent': agent } });
    assert.equal(res.status, 200);
    return res.text();
  };
  const save = (keys, email = ADMIN, id = ids.phone) => as(email, `/devices/${id}/keys`, { method: 'PUT', body: { keys } });
  const dials = (position, value) => ({ position, kind: 'speed_dial', value, label: `Dial ${value}` });

  before(async () => {
    portal = await demoPortal({ prefix: 'gs-keys-', env: { SIP_REGISTRAR_HOST: 'sip.example.test', PUBLIC_BASE_URL: 'https://portal.example.test', SECRET_KEY: 'gs-keys-test' } });
    ids = portal.inDb(`
      process.env.SECRET_KEY = 'gs-keys-test'; const { encrypt } = await import('./src/lib/secrets.js');
      const account = db.prepare("SELECT tenant_id AS id FROM users WHERE email = '${ADMIN}'").get().id;
      const other = db.prepare('SELECT id FROM tenants WHERE id != ? ORDER BY id DESC LIMIT 1').get(account).id;
      const token = 'c'.repeat(32), mac = '000b82aaaaaa';
      db.prepare('UPDATE tenants SET provisioning_token = ?, provisioning_always = 1 WHERE id = ?').run(token, account);
      const m = db.prepare("SELECT id FROM phone_models WHERE vendor = 'Grandstream' AND reseller_id IS NULL").get().id;
      const put = db.prepare("INSERT INTO devices (tenant_id, extension_id, label, kind, vendor, model, phone_model_id, mac_address, sip_username, sip_password, status) VALUES (?, (SELECT id FROM extensions WHERE tenant_id = ? ORDER BY id LIMIT 1), 'GS', 'desk_phone', 'Grandstream', '', ?, ?, ?, ?, 'active')");
      const phone = put.run(account, account, m, mac, 'gs1', encrypt('p1')).lastInsertRowid;
      const theirs = put.run(other, other, m, '000b82bbbbbb', 'gs2', encrypt('p2')).lastInsertRowid;
      // Chosen when nothing sent them: the row is there and the phone never heard.
      db.prepare("INSERT INTO phone_keys (tenant_id, device_id, position, kind, value, label) VALUES (?, ?, 2, 'speed_dial', '5551230000', 'From before')").run(account, phone);
      return { account, token, mac, phone, theirs };`);
    original = await file();
  });
  after(() => portal?.stop());

  test('keys chosen before are not sent, whoever asks, and the screen says so', async () => {
    assert.doesNotMatch(original, /5551230000|<P1365>/);
    assert.equal(await file(NAMED), original);
    const { grandstream } = (await as(ADMIN, `/devices/${ids.phone}/keys`)).body;
    assert.equal(grandstream.model, 'GRP2614');
    assert.equal(grandstream.count, 40);
    assert.deepEqual(grandstream.waiting, [2]);
    assert.equal(grandstream.places[5], 'MPK 1');
  });

  test('saved, they are in the file, for the model that asked', async () => {
    const r = await save([dials(2, '5551230000'), dials(5, '5551230001')]);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.body.grandstream.waiting, []);
    const text = await file(NAMED);
    const { state } = interpret(readPhoneFile('grandstream', text), { model: { name: 'GRP2614' } });
    assert.deepEqual(state.keys.map((k) => [k.position, k.code, k.target, k.label]), [
      [2, 'VPK 2 0', '5551230000', 'Dial 5551230000'], [5, 'MPK 1 0', '5551230001', 'Dial 5551230001'],
    ]);
    // Everything else is as it was.
    assert.equal(text.replace(/\n {4}<!-- The keys set[\s\S]*?(?=\n {2}<\/config>)/, ''), original);
    // And a handset swapped for another model gets that one's numbers from its first fetch.
    const swapped = await file('Grandstream Model HW GXP2170 SW 1.0.11.106 DevId 000b82aaaaaa');
    assert.match(swapped, /<P1365>10<\/P1365>/);
    assert.match(swapped, /<P1371>10<\/P1371>/);
  });

  test('the company directory and the keys are both sent, and neither changes the other', async () => {
    const keysOnly = await file(NAMED);
    const directory = (on) => portal.inDb(`db.prepare('UPDATE tenants SET phonebook = ? WHERE id = ?').run(${on}, ${ids.account})`);
    directory(1);
    const both = await file(NAMED);
    directory(0);
    const names = (text) => readPhoneFile('grandstream', text).settings.map((s) => s.name);
    assert.deepEqual(readPhoneFile('grandstream', both).errors, []);
    const added = names(both).filter((n) => !names(keysOnly).includes(n));
    assert.deepEqual(added.sort(), ['P330', 'P331', 'P332', 'P333']);
    assert.equal(names(both).filter((n) => ['P1365', 'P1467'].includes(n)).length, 2);
    // A key's number is never one of the directory's, on any model.
    const used = Object.keys(GRANDSTREAM_KEY_MODELS).flatMap((m) => grandstreamSlots(m).flatMap((s) => Object.values(s.p)));
    assert.deepEqual(used.filter((p) => added.includes(`P${p}`)), []);
    assert.equal(await file(NAMED), keysOnly);
  });

  test('taking one off empties it on the phone', async () => {
    assert.equal((await save([dials(5, '5551230001')])).status, 200);
    assert.match(await file(NAMED), /<P1365>-1<\/P1365><P1366>0<\/P1366><P1467><\/P1467><P1468><\/P1468>/);
  });

  test('a phone that does not say which it is gets none', async () => {
    portal.inDb(`db.prepare("UPDATE devices SET provisioned_agent = '', model = '' WHERE id = ?").run(${ids.phone})`);
    assert.equal(await file('something else'), original);
    assert.equal((await as(ADMIN, `/devices/${ids.phone}/keys`)).body.grandstream.model, null);
    // Until somebody says which on the device form, from the list it is given.
    const { data } = (await as(ADMIN, '/provisioning/models')).body;
    const offered = Object.fromEntries(data.map((m) => [`${m.vendor} ${m.model}`, m.exact_models.length]));
    assert.equal(offered['Grandstream GRP26xx / GXP21xx'], Object.keys(GRANDSTREAM_KEY_MODELS).length);
    assert.equal(offered['Yealink T4x / T5x series'], 0);
    const chosen = await as(ADMIN, `/devices/${ids.phone}`, { method: 'PATCH', body: { model: 'GRP2612' } });
    assert.equal(chosen.status, 200, chosen.text);
    assert.equal((await as(ADMIN, `/devices/${ids.phone}/keys`)).body.grandstream.model, 'GRP2612');
    assert.match(await file('something else'), /5551230001/);
  });

  test('nobody else can read or change them', async () => {
    assert.equal((await save([dials(3, '5551230002')], USER)).status, 403);
    assert.ok([403, 404].includes((await save([dials(3, '5551230002')], ADMIN, ids.theirs)).status));
    assert.ok([403, 404].includes((await as(ADMIN, `/devices/${ids.theirs}/keys`)).status));
    assert.equal(portal.inDb(`return db.prepare('SELECT keys_saved FROM devices WHERE id = ?').get(${ids.theirs}).keys_saved`), '');
    assert.equal((await save([dials(3, '5551230002')], SUPER, ids.theirs)).status, 200);
  });

  test('a phone of another make is told nothing about it', async () => {
    const id = portal.inDb(`return db.prepare("SELECT d.id FROM devices d WHERE d.tenant_id = ? AND d.vendor = 'Yealink' LIMIT 1").get(${ids.account}).id`);
    assert.equal((await as(ADMIN, `/devices/${id}/keys`)).body.grandstream, null);
  });
});
