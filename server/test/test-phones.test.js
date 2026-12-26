import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, SUPER, USER, demoPortal } from './helpers/demo.js';
import { sipSwitch } from './helpers/sip-switch.js';

/**
 * Test phones, through the API, against a scripted switch.
 *
 * Half of this is that one works. The other half is what it must never do to
 * the account it is on: be counted, be sold, be rung as one of a group, be
 * sent to a maker's cloud, be given a 911 address, take a real phone's place,
 * or call anybody who is not on the account.
 */

const BASE = '/provisioning/test-phones';
const RESELLER = 'admin@northwind.demo.com';
const OTHER = 'admin@sunrise.demo.com';

let portal;
let sw;
const users = {};
const as = async (who, method, where, body) => portal.call(where, { token: await portal.login(who), method, body });
const admin = (method, where, body) => as(ADMIN, method, where, body);
const until = async (what, check, ms = 15_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const got = await check();
    if (got) return got;
    await new Promise((r) => setTimeout(r, 100));
  }
  return assert.fail(`never happened: ${what}`);
};
const lineOf = (number) => portal.inDb(`return db.prepare('SELECT * FROM extensions WHERE tenant_id = 1 AND number = ?').get('${number}')`);
const session = async (id) => (await admin('GET', `${BASE}/sessions/${id}`)).body.data;
const steps = (s) => s.steps.map((x) => `${x.result}: ${x.text}`).join('\n');
/** Makes the switch know a device's password, out of the file its phone is sent. */
const introduce = async (id) => {
  const { sip, password } = portal.inDb(
    `const { decrypt } = await import('./src/lib/secrets.js');
     const d = db.prepare('SELECT * FROM devices WHERE id = ?').get(${id});
     return { sip: d.sip_username, password: decrypt(d.sip_password) };`,
  );
  users[sip] = password;
  return { sip, password };
};
const make = async (extension, phone = 'yealink-t54w') => {
  const res = await admin('POST', BASE, { phone, extension_id: extension, transport: 'transport-udp' });
  assert.equal(res.status, 201, res.text);
  return { ...res.body.data, ...(await introduce(res.body.data.id)) };
};
const plug = async (id, body = {}) => {
  const res = await admin('POST', `${BASE}/sessions`, { device_id: id, ...body });
  assert.equal(res.status, 201, res.text);
  return until('it to settle', async () => {
    const s = await session(res.body.data.id);
    return ['ready', 'ended'].includes(s.status) && s;
  });
};

before(async () => {
  sw = await sipSwitch({ users });
  portal = await demoPortal({
    prefix: 'test-phones-',
    env: {
      VIRTUAL_PHONE_SWITCH: '127.0.0.1', SIP_PORT_UDP: String(sw.port), SIP_REGISTRAR_HOST: 'pbx.example.test', PUBLIC_BASE_URL: 'https://portal.example.test',
      ASTERISK_ETC: '/nonexistent/asterisk', DEVICE_CODECS: '', SRTP_REQUIRED: '',
    },
  });
  portal.inDb(`db.prepare("UPDATE users SET account_kind = 'portal' WHERE email = '${USER}'").run()`);
  // A phone asks an address for its file, so without one there is no test phone.
  const early = await admin('POST', BASE, { phone: 'yealink-t54w', extension_id: lineOf('1014').id });
  assert.equal(early.status, 422);
  assert.match(early.body.error, /provisioning address/);
  assert.equal((await admin('POST', '/provisioning/server/token', {})).status, 200);
});
after(() => {
  portal?.stop();
  sw?.close();
});

describe('who may', () => {
  test('a plain user never, and an administrator only on their own account', async () => {
    const mine = await make(lineOf('1014').id);
    const s = await plug(mine.id);
    const every = [
      ['GET', `${BASE}/catalogue`], ['GET', BASE], ['POST', BASE, { phone: 'yealink-t54w', extension_id: 1 }], ['DELETE', `${BASE}/${mine.id}`],
      ['POST', `${BASE}/rehearse/device/${mine.id}`, {}], ['POST', `${BASE}/rehearse/template`, { template: 'x' }], ['POST', `${BASE}/matrix`, {}],
      ['POST', `${BASE}/sessions`, { device_id: mine.id }], ['GET', `${BASE}/sessions/${s.id}`], ['POST', `${BASE}/sessions/${s.id}/unplug`, {}],
      ['POST', `${BASE}/sessions/${s.id}/dial`, { number: '1002' }], ['POST', `${BASE}/sessions/${s.id}/answer`, { call: 'x' }], ['POST', `${BASE}/sessions/${s.id}/hangup`, { call: 'x' }],
    ];
    for (const [method, where, body] of every) assert.equal((await as(USER, method, where, body)).status, 403, `${method} ${where}`);

    const theirs = every.filter(([, where]) => where.includes(String(mine.id)) || where.includes('/sessions'));
    for (const [method, where, body] of theirs) {
      const { status } = await as(OTHER, method, where, body);
      assert.ok([403, 404].includes(status), `${method} ${where} answered ${status} to another account`);
    }
    // A line on somebody else's account, whoever's token it is.
    assert.equal((await as(OTHER, 'POST', BASE, { phone: 'yealink-t54w', extension_id: mine.extension_id })).status, 422);
    assert.equal((await session(s.id)).status, 'ready');

    // Templates are the reseller's, so a customer tests phones and not those.
    assert.equal((await admin('POST', `${BASE}/rehearse/template`, { template: 'x' })).status, 403);
    assert.equal((await admin('POST', `${BASE}/matrix`, {})).status, 403);
    await admin('DELETE', `${BASE}/${mine.id}`);
  });

  test('no answer has a password in it', async () => {
    const mine = await make(lineOf('1014').id);
    const res = await admin('POST', `${BASE}/sessions`, { device_id: mine.id });
    const held = [res, await admin('GET', BASE), await admin('POST', `${BASE}/rehearse/device/${mine.id}`, {}), await admin('GET', `${BASE}/sessions/${res.body.data.id}`)];
    for (const { text } of held) assert.ok(!text.includes(mine.password));
    await admin('DELETE', `${BASE}/${mine.id}`);
  });

  test('a template is tested as it is typed, saved or not', async () => {
    const res = await as(RESELLER, 'POST', `${BASE}/rehearse/template`, {
      template: '#!version:1.0.0.1\naccount.1.enable = 0\n', format: 'text', file_pattern: '{mac}.cfg', vendor: 'Yealink', model: 'T4x / T5x series', phone: 'yealink-t54w',
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.verdict, 'problem');
    assert.ok(res.body.data.checks.some((c) => c.id === 'enabled' && c.result === 'problem'));
    assert.match(res.body.data.limits, /simulation/);
  });
});

describe('a test phone on an account', () => {
  let phone;
  before(async () => { phone = await make(lineOf('1014').id); });
  after(() => admin('DELETE', `${BASE}/${phone.id}`));

  test('is listed, and says what it is', async () => {
    const { body } = await admin('GET', '/devices');
    const row = body.data.find((d) => d.id === phone.id);
    assert.equal(row.kind, 'test_phone');
    assert.ok(Date.parse(row.virtual_until) - Date.now() <= 4 * 3_600_000 + 1000);
  });

  test('is counted, sold, exported and rung in a group nowhere', async () => {
    const outcome = portal.inDb(`
      const { lineDevices, ringingDevices, emergencyRouteAccounts } = await import('./src/services/asterisk.js');
      const { redirectEligibility } = await import('./src/services/device-redirect.js');
      const d = db.prepare('SELECT * FROM devices WHERE id = ?').get(${phone.id});
      return {
        eligible: redirectEligibility(d.id),
        rung: [...lineDevices(1, '1014'), ...ringingDevices(1, '1014')].includes(d.sip_username),
        others: lineDevices(1, '1014').length,
        queued: db.prepare('SELECT count(*) AS n FROM ast_queue_members WHERE interface LIKE ?').get('%' + d.sip_username + '%').n,
        phones: emergencyRouteAccounts().find((t) => t.id === 1)?.phones ?? null,
        real: db.prepare("SELECT count(*) AS n FROM devices WHERE tenant_id = 1 AND status = 'active' AND kind != 'test_phone'").get().n,
      };
    `);
    assert.equal(outcome.eligible.ok, false);
    assert.equal(outcome.rung, false);
    assert.ok(outcome.others > 0, 'the line has a real phone, which still rings');
    assert.equal(outcome.queued, 0);
    if (outcome.phones !== null) assert.equal(outcome.phones, outcome.real);
    const list = await admin('GET', '/e911');
    assert.ok(!list.text.includes('Test phone: '), 'offered for 911');
    const status = await admin('GET', '/provisioning/status');
    assert.ok(!(status.body?.data?.ready ?? status.body?.ready ?? []).some((p) => p.device_id === phone.id));
  });

  test('changes no count on the customer’s own pages, registered or not', async () => {
    const counts = async () => {
      const { counts: c } = (await admin('GET', '/dashboard')).body.data;
      const line = (await admin('GET', '/extensions')).body.data.find((e) => e.number === '1014');
      return { registered: c.registered, total: c.total_endpoints, line: Boolean(line.registered), handsets: portal.inDb(`
        const { targetsFor } = await import('./src/lib/key-kinds.js');
        return targetsFor(1, 'user').find((e) => e.number === '1014').handsets;`) };
    };
    // The line's real phones are off, so only the test phone could say
    // otherwise. The simulated switch goes by the id, and counts this one in.
    const real = portal.inDb(`
      const rows = db.prepare("SELECT id, status FROM devices WHERE extension_id = ${phone.extension_id} AND kind != 'test_phone'").all();
      db.prepare("UPDATE devices SET status = 'disabled' WHERE extension_id = ${phone.extension_id} AND kind != 'test_phone'").run();
      db.prepare('UPDATE devices SET id = 90000 WHERE id = ?').run(${phone.id});
      return rows;`);
    try {
      const listed = portal.inDb(`
        const { asterisk } = await import('./src/services/asterisk.js');
        return (await asterisk().listRegistrations([1])).filter((r) => r.kind === 'test_phone');`);
      const withOne = await counts();
      assert.equal((await admin('DELETE', `${BASE}/90000`)).status, 200);
      assert.deepEqual(withOne, await counts());
      assert.equal(withOne.line, false);
      assert.equal(withOne.handsets, 0);
      assert.deepEqual(listed.map((r) => r.registered), [true], 'the live list does say that it is there, and what it is');
    } finally {
      portal.inDb(`for (const r of ${JSON.stringify(real)}) db.prepare('UPDATE devices SET status = ? WHERE id = ?').run(r.status, r.id);`);
      phone = await make(phone.extension_id);
    }
  });

  test('its password is shown nowhere, and its file is not served over the network', async () => {
    const at = `/provisioning/devices/${phone.id}`;
    const preview = await admin('GET', at);
    assert.equal(preview.status, 200, preview.text);
    assert.match(preview.body.data.body, /account\.1\.password = \*{8}/);
    const { mac, token, real } = portal.inDb(`return {
      mac: db.prepare('SELECT mac_address AS m FROM devices WHERE id = ${phone.id}').get().m,
      token: db.prepare('SELECT provisioning_token AS t FROM tenants WHERE id = 1').get().t,
      real: db.prepare("SELECT id FROM devices WHERE tenant_id = 1 AND kind = 'desk_phone' AND phone_model_id IS NOT NULL AND mac_address != '' LIMIT 1").get()?.id }`);
    for (const where of [at, `${at}/file`, `/devices/${phone.id}/credentials`]) {
      const res = await admin('GET', where);
      assert.equal(res.status, 200, where);
      assert.ok(!res.text.includes(phone.password), where);
    }
    // With the credential its file is fetched with, as well as without.
    const basic = portal.inDb(`
      const { deviceAuthorization } = await import('./src/services/virtual-phone.js');
      return deviceAuthorization(${phone.id});`);
    for (const headers of [{}, { authorization: basic }]) {
      const res = await fetch(`${portal.origin}/prov/${token}/${mac}.cfg`, { headers: { ...headers, 'x-forwarded-proto': 'https' } });
      assert.equal(res.status, 404);
      assert.ok(!(await res.text()).includes(phone.password));
    }
    // A real phone's is what somebody sets one up by hand from.
    if (real) assert.doesNotMatch((await admin('GET', `/provisioning/devices/${real}`)).body.data.body ?? '', /password = \*{8}/);
  });

  test('cannot be edited into a real one, or given a 911 address, or sent to its maker', async () => {
    assert.equal((await admin('PATCH', `/devices/${phone.id}`, { kind: 'desk_phone', label: 'x' })).status, 422);
    assert.equal((await as(SUPER, 'POST', `/provisioning/devices/${phone.id}/redirect`, {})).status, 422);
    const e911 = await admin('PUT', `/e911/${phone.id}`, { label: 'x', street: '1 Main St', city: 'Austin', state: 'TX', zip: '78701' });
    assert.equal(e911.status, 422);
    assert.match(e911.body.error, /test phone/);
    const row = portal.inDb(`return db.prepare('SELECT * FROM devices WHERE id = ${phone.id}').get()`);
    assert.equal(row.kind, 'test_phone');
    assert.ok(!row.redirect_status);
  });

  test('only so many at once', async () => {
    const more = [];
    for (let i = 0; i < 4; i++) more.push(await make(lineOf('1015').id));
    assert.equal((await admin('POST', BASE, { phone: 'yealink-t54w', extension_id: lineOf('1015').id, transport: 'transport-udp' })).status, 409);
    const running = [];
    for (const p of more.slice(0, 3)) running.push(await plug(p.id));
    const refused = await admin('POST', `${BASE}/sessions`, { device_id: phone.id });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /as many as it can have/);
    for (const p of more) await admin('DELETE', `${BASE}/${p.id}`);
    // Removing one that is plugged in takes it off the switch.
    for (const p of more) assert.equal(sw.contacts.get(p.sip)?.size ?? 0, 0);
  });

  test('goes by itself when its time is up, and no real phone does', async () => {
    const old = await make(lineOf('1015').id);
    const before = portal.inDb("return db.prepare(\"SELECT count(*) AS n FROM devices WHERE kind != 'test_phone'\").get().n");
    const after = portal.inDb(`
      db.prepare("UPDATE devices SET virtual_until = '2020-01-01T00:00:00.000Z' WHERE id = ${old.id}").run();
      const { sweepTestPhones } = await import('./src/services/test-phones.js');
      const gone = await sweepTestPhones();
      return { gone, real: db.prepare("SELECT count(*) AS n FROM devices WHERE kind != 'test_phone'").get().n,
        here: db.prepare('SELECT count(*) AS n FROM devices WHERE id = ${phone.id}').get().n, old: db.prepare('SELECT count(*) AS n FROM devices WHERE id = ${old.id}').get().n };
    `);
    assert.deepEqual(after, { gone: 1, real: before, here: 1, old: 0 });
  });
});

describe('plugged in', () => {
  let phone;
  let s;
  before(async () => {
    phone = await make(lineOf('1014').id);
    s = await plug(phone.id);
  });
  after(() => admin('DELETE', `${BASE}/${phone.id}`));

  test('registers, rings, is answered from the page and hears the caller', async () => {
    assert.equal(s.status, 'ready', steps(s));
    assert.equal(s.live.registered, true);
    const call = await sw.ring(phone.sip);
    const ringing = await until('it to ring', async () => (await session(s.id)).live.calls.find((c) => c.state === 'ringing'));
    assert.equal(ringing.name, 'Ada');
    assert.equal((await admin('POST', `${BASE}/sessions/${s.id}/answer`, { call: ringing.id })).status, 200);
    assert.equal((await call.answer).status, 200);
    await until('sound both ways', async () => call.packets > 5 && (await session(s.id)).live.calls.at(-1).heard === 'sound');
    assert.equal((await admin('POST', `${BASE}/sessions/${s.id}/hangup`, { call: ringing.id })).status, 200);
    await until('the end', async () => (await session(s.id)).live.calls.at(-1).state === 'ended');
  });

  test('refuses 911 and every number off the account before a packet is sent', async () => {
    portal.inDb(`
      db.prepare("UPDATE extensions SET followme_to = '+12125550199' WHERE tenant_id = 1 AND number = '1002'").run();
      db.prepare("UPDATE extensions SET forward_busy = '1002' WHERE tenant_id = 1 AND number = '1003'").run();
    `);
    const refused = [
      '911', '933', '988', '711', '411', '9911', '1911', '112', '+911', '9-1-1', '2125550100', '+12125550100', '12125550100', '011442071234567', '0', '9', '*98', '*67911',
      '1014', // its own line
      '1002', // forwards outside
      '1003', // forwards to one that does
      '9999', '1004@evil.example', 'sip:911@x', '1004,911', '1004;x', ' 911 ',
    ];
    for (const number of refused) {
      const res = await admin('POST', `${BASE}/sessions/${s.id}/dial`, { number });
      assert.equal(res.status, 422, `${number} answered ${res.status}`);
    }
    assert.ok(!sw.methods().includes('INVITE'), 'something was dialled');
  });

  test('calls an extension on its own account', async () => {
    assert.equal((await admin('POST', `${BASE}/sessions/${s.id}/dial`, { number: '1004' })).status, 200);
    const invite = await until('the call', () => sw.seen.find((m) => m.method === 'INVITE'));
    assert.match(invite.uri, /^sip:1004@/);
    const call = await until('an answer', async () => (await session(s.id)).live.calls.find((c) => c.direction === 'out' && c.state === 'answered'));
    await admin('POST', `${BASE}/sessions/${s.id}/hangup`, { call: call.id });
  });

  test('every change is in the activity log', () => {
    const actions = portal.inDb("return db.prepare(\"SELECT DISTINCT action FROM audit_log WHERE action LIKE 'test_phone.%'\").all().map((r) => r.action)");
    for (const a of ['created', 'plugged_in', 'answered', 'hung_up', 'called', 'unplugged', 'removed']) assert.ok(actions.includes(`test_phone.${a}`), a);
  });

  test('a wrong password is explained', async () => {
    const other = await make(lineOf('1015').id);
    users[other.sip] = 'something else';
    portal.inDb(`db.prepare("UPDATE devices SET created_at = datetime('now', '-1 hour') WHERE id = ${other.id}").run()`);
    const ended = await plug(other.id);
    assert.equal(ended.status, 'ended');
    assert.ok(ended.steps.some((x) => x.result === 'problem' && /401/.test(x.sip) && x.advice), steps(ended));
    await admin('DELETE', `${BASE}/${other.id}`);
  });
});

describe('a real phone', () => {
  let id;
  let sip;
  before(async () => {
    id = portal.inDb(`
      const model = db.prepare("SELECT id FROM phone_models WHERE vendor = 'Yealink' AND model LIKE 'T4x%'").get().id;
      const d = db.prepare("SELECT id FROM devices WHERE tenant_id = 1 AND kind = 'desk_phone' ORDER BY id").get();
      db.prepare("UPDATE devices SET vendor = 'Yealink', model = 'T54W', phone_model_id = ?, mac_address = '001565aabbcc', transport = 'transport-udp' WHERE id = ?").run(model, d.id);
      return d.id;
    `);
    ({ sip } = await introduce(id));
  });

  test('takes calls and never makes one: its account can reach 911', async () => {
    const s = await plug(id);
    assert.equal(s.status, 'ready', steps(s));
    const before = sw.methods().filter((m) => m === 'INVITE').length;
    for (const number of ['1004', '*97', '911']) {
      const res = await admin('POST', `${BASE}/sessions/${s.id}/dial`, { number });
      assert.equal(res.status, 422, number);
      assert.match(res.body.error, /make a test phone/);
    }
    assert.equal(sw.methods().filter((m) => m === 'INVITE').length, before, 'something was dialled');
    const call = await sw.ring(sip);
    const ringing = await until('it to ring', async () => (await session(s.id)).live.calls.find((c) => c.state === 'ringing'));
    await admin('POST', `${BASE}/sessions/${s.id}/answer`, { call: ringing.id });
    assert.equal((await call.answer).status, 200);
    await admin('POST', `${BASE}/sessions/${s.id}/unplug`, {});
  });

  test('is never displaced: while it is registered, the virtual one stays off', async () => {
    sw.contacts.set(sip, new Map([[`sip:${sip}@10.0.0.9:5060`, {}]]));
    const ended = await plug(id);
    assert.equal(ended.status, 'ended');
    assert.match(steps(ended), /real phone/);
    assert.deepEqual([...sw.contacts.get(sip).keys()], [`sip:${sip}@10.0.0.9:5060`]);
    sw.contacts.set(sip, new Map());
  });

  test('cannot be removed as if it were a test phone', async () => {
    assert.equal((await admin('DELETE', `${BASE}/${id}`)).status, 422);
  });

  test('whose template was pointed at another switch goes nowhere', async () => {
    portal.inDb(`
      const m = db.prepare('SELECT m.* FROM phone_models m JOIN devices d ON d.phone_model_id = m.id WHERE d.id = ${id}').get();
      db.prepare('UPDATE phone_models SET template = ? WHERE id = ?').run(m.template.replaceAll('{{server}}', 'elsewhere.example.com'), m.id);
    `);
    const registers = sw.methods().length;
    const ended = await plug(id);
    assert.equal(ended.status, 'ended');
    assert.match(steps(ended), /elsewhere\.example\.com/);
    assert.equal(sw.methods().length, registers, 'it still talked to a switch');
  });
});

test('a portal that stops takes its virtual phones off the switch', async () => {
  // After the template above was altered, so on another make.
  const phone = await make(lineOf('1014').id, 'snom-d785');
  const s = await plug(phone.id);
  assert.equal(s.status, 'ready', steps(s));
  assert.equal(sw.contacts.get(phone.sip).size, 1);
  portal.stop();
  await until('it to unregister', () => sw.contacts.get(phone.sip).size === 0, 8000);
  portal = null;
});
