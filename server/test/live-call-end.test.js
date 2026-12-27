import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ADMIN, SUPER, USER, demoPortal } from './helpers/demo.js';

/**
 * Which live calls may be ended from the portal: the answers the page and the
 * API give, and the judgement itself on what a switch reports. What a real
 * switch does with each call is in live-call-end-switch.test.js.
 */

describe('through the API, on a simulated switch', () => {
  let portal;
  let mine;
  let theirs;
  const tokens = {};
  const as = async (who, where, method = 'GET', body = undefined) => {
    tokens[who] ??= who === USER
      ? (await portal.call('/auth/app/login', { method: 'POST', body: { email: USER, password: 'demo1234' } })).body.token
      : await portal.login(who);
    return portal.call(where, { token: tokens[who], method, body });
  };
  const place = async (from, to) => {
    const res = await as(ADMIN, '/system/originate', 'POST', { from, to });
    assert.equal(res.status, 200, res.text);
    return res.body.data.uniqueid;
  };
  const row = async (who, id) => (await as(who, '/system/channels')).body.data.find((c) => c.uniqueid === id);
  const end = (who, id) => as(who, `/system/channels/${id}/hangup`, 'POST');

  before(async () => {
    portal = await demoPortal({ prefix: 'live-end-' });
    const lines = (await as(ADMIN, '/extensions')).body.data.filter((e) => e.status === 'active' && e.kind === 'user');
    const own = (await as(USER, '/extensions')).body.data.find((e) => e.is_mine);
    mine = own.number;
    const other = lines.find((e) => e.number !== mine);
    theirs = other.number;
    // Both with a phone that is connected, or there is nothing to place a call from.
    const on = (await as(ADMIN, '/system/registrations')).body.data.filter((r) => r.registered);
    portal.inDb(`db.prepare("UPDATE devices SET extension_id = ?, hotdesk_extension_id = NULL, kind = 'desk_phone' WHERE id = ?").run(${own.id}, ${on[0].device_id});
      db.prepare("UPDATE devices SET extension_id = ?, hotdesk_extension_id = NULL, kind = 'desk_phone' WHERE id = ?").run(${other.id}, ${on[1].device_id});`);
  });
  after(() => portal?.stop());

  test('a plain user ends their own call and nobody else’s; an administrator ends either', async () => {
    const [own, colleague] = [await place(mine, '15550001234'), await place(theirs, '15550001234')];
    const c = await row(USER, colleague);
    assert.deepEqual([c.mine, c.can_end, c.end_refused], [false, false, 'You can end only your own calls.']);
    assert.equal((await end(USER, colleague)).status, 404);
    assert.ok(await row(ADMIN, colleague));
    const o = await row(USER, own);
    assert.deepEqual([o.mine, o.can_end, o.end_refused], [true, true, null]);
    // What was there before is there still, as it was.
    for (const key of ['uniqueid', 'tenant_id', 'channel', 'caller', 'connected', 'state', 'duration', 'direction', 'recording', 'recording_paused', 'can_record', 'can_pause']) assert.ok(key in o, key);
    const done = await end(USER, own);
    assert.deepEqual([done.status, done.body], [200, { data: { success: true } }]);
    assert.equal((await end(ADMIN, colleague)).status, 200);
    assert.equal((await end('admin@sunrise.demo.com', await place(mine, '15550001234'))).status, 404, 'another account’s');
  });

  test('the page offers the button only where it would work, and says why not', () => {
    const page = fs.readFileSync(path.join(import.meta.dirname, '../../web/src/pages/LiveCalls.tsx'), 'utf8');
    assert.match(page, /c\.can_end \? \(\s*<Button[^>]*onClick=\{\(\) => hangup\.mutate\(c\)\}/);
    assert.match(page, /\{c\.end_refused\}/);
    assert.equal(page.split('hangup.mutate').length, 2, 'there is one such button');
  });
});

describe('what a switch reports', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-end-unit-'));
  let db;
  let protectedCalls;
  let withEndRefused;
  let justCalled911;
  before(async () => {
    process.env.DB_PATH = path.join(dir, 'test.db');
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    ({ protectedCalls, withEndRefused, justCalled911 } = await import('../src/services/protected-calls.js'));
    db.exec(`
      INSERT INTO resellers (id, name, slug) VALUES (1, 'R', 'r');
      INSERT INTO tenants (id, reseller_id, name, slug, sip_domain) VALUES (4, 1, 'Acme', 'acme', 'a.x'), (5, 1, 'Other', 'other', 'o.x');
      INSERT INTO extensions (id, tenant_id, number, display_name) VALUES (1, 4, '1001', 'A'), (2, 4, '1002', 'B'), (3, 5, '1001', 'C');
      INSERT INTO ring_groups (tenant_id, number, name) VALUES (4, '711', 'From before');
      INSERT INTO devices (id, tenant_id, extension_id, label, sip_username, sip_password, status) VALUES
        (1, 4, 1, 'Desk', 'acme-1', 'x', 'active'), (2, 4, 1, 'App', 'acme-2', 'x', 'active'), (3, 4, 2, 'B', 'acme-3', 'x', 'active'),
        (4, 5, 3, 'C', 'other-9', 'x', 'active');
    `);
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let n = 0;
  const leg = (channel, more = {}) => {
    n += 1;
    return { uniqueid: `u${n}`, linkedid: `u${n}`, channel: `PJSIP/${channel}-0000000${n % 10}`, context: 'tenant-4', exten: '', priority: '1', application: '', data: '', duration: 0, tenant_id: 4, ...more };
  };
  const refused = (legs, known) => legs.map((l) => (protectedCalls(legs, known).get(l.uniqueid) ?? 'may be ended'));

  test('one leg of a call decides for all of it, and for no other call', () => {
    const phone = leg('acme-1', { exten: '911', application: 'Dial', data: 'PJSIP/911@trunk-7,,b(e911-out-4^s^1)' });
    const far = leg('trunk-7', { linkedid: phone.uniqueid, application: 'AppDial' });
    const other = leg('acme-3', { exten: '+12125550100', application: 'Dial', data: 'PJSIP/+12125550100@trunk-7' });
    const answers = refused([phone, far, other]);
    assert.match(answers[0], /911/);
    assert.equal(answers[1], answers[0]);
    assert.equal(answers[2], 'may be ended');
    // The same conversation, begun as two calls.
    const joined = refused([{ ...far, bridge: 'b1' }, { ...other, bridge: 'b1' }], new Map([[far.uniqueid, { emergency: true }]]));
    assert.match(joined[1], /911/);
  });

  test('on the simulated switch too, where the portal does not place one, a call to 911, 933, 988 or 711 is not to be ended', async () => {
    const { asterisk } = await import('../src/services/asterisk.js');
    const pbx = asterisk();
    assert.equal(pbx.name, 'mock');
    for (const number of ['911', '9911', '+911', '+1911', '933', '988', '711', '15550001234']) {
      const { uniqueid } = await pbx.originate({ tenantId: 4, from: '1001', to: number });
      const { end_refused: said } = (await pbx.listChannels([4])).find((c) => c.uniqueid === uniqueid);
      if (number === '15550001234') assert.equal(said, null);
      else assert.match(said, /911, 933, 988 or 711/, number);
      assert.equal((await pbx.endRefusedOn('acme-1')) ?? null, said, number);
      await pbx.hangup(uniqueid);
    }
  });

  test('numbers that only look like one are ordinary', () => {
    for (const number of ['1911', '19115', '9119', '911911', '+12125550911', '9331', '411', '112']) {
      assert.deepEqual(refused([leg('acme-1', { exten: number, application: 'Dial', data: 'PJSIP/acme-3' })]), ['may be ended'], number);
    }
  });

  test('a number set for 988 to be sent as is the Lifeline too', () => {
    const call = () => [leg('acme-1', { exten: '+18002738255', application: 'Dial', data: 'PJSIP/+18002738255@trunk-7' })];
    assert.deepEqual(refused(call()), ['may be ended']);
    process.env.DIAL_988_AS = '+18002738255';
    try {
      assert.match(refused(call())[0], /988/);
    } finally {
      delete process.env.DIAL_988_AS;
    }
  });

  test('an account’s own group on 711 from before is a group, and 711 dialled there is 711', () => {
    const inbound = leg('trunk-7', { exten: '711', priority: '9', application: 'Dial', data: 'PJSIP/acme-1&PJSIP/acme-3' });
    assert.deepEqual(refused([inbound]), ['may be ended']);
    assert.match(refused([leg('acme-1', { exten: '711', priority: '1004', application: 'Set' })])[0], /711/);
    // Where there is no such group, any step of the entry is the call being placed.
    assert.match(refused([leg('other-1', { context: 'tenant-5', exten: '711', priority: '2', application: 'Set' })])[0], /711/);
  });

  test('the two halves of a Local channel are one call, whichever conversation each is in', () => {
    // 911, passed on after asking first to a line that forwards to a mobile.
    const legs = (half) => [
      leg('trunk-7-e911', { bridge: 'b1' }), leg('x', { channel: 'Local/+12125550100@fwdout-4-0000000a;1', bridge: 'b1' }),
      leg('x', { channel: `Local/+12125550100@fwdout-4-${half};2`, bridge: 'b2' }), leg('trunk-7', { bridge: 'b2' }),
    ];
    for (const answer of refused(legs('0000000a'))) assert.match(answer, /911/);
    // And another one to the same number is another call.
    assert.deepEqual(refused(legs('0000000b')).map((a) => a === 'may be ended'), [false, false, true, true]);
  });

  test('a leg nobody heard dialled is refused until the switch has said at what number', () => {
    const phone = leg('acme-1', { exten: '+12125550100', application: 'Dial', data: 'PJSIP/+12125550100@trunk-7' });
    const far = leg('trunk-7', { linkedid: phone.uniqueid, application: 'AppDial' });
    assert.match(refused([far])[0], /cannot tell/);
    assert.deepEqual(refused([phone, { ...far, called: '+12125550100' }]), ['may be ended', 'may be ended']);
    // A Dial() at the same carrier may be another leg's: 988 passed to a line that forwards out has one.
    assert.match(refused([phone, far])[1], /cannot tell/);
    assert.match(refused([phone, { ...far, called: '988' }])[1], /988/);
    assert.deepEqual(refused([far], new Map([[far.uniqueid, { emergency: false }]])), ['may be ended']);
    // One that came in began the call itself.
    assert.deepEqual(refused([leg('trunk-7', { exten: '1002', application: 'Queue' })]), ['may be ended']);
  });

  test('a call back is one that came in after the 911 call, to that phone or that number', () => {
    const put = (at, callback = '+12125551001') =>
      db.prepare("INSERT INTO emergency_calls (tenant_id, kind, uniqueid, endpoint, device_id, callback_number, at) VALUES (4, '911', ?, 'acme-1', 1, ?, datetime('now', ?))").run(`e${n++}`, callback, at);
    const inbound = (device, rang, more = {}) => {
      const from = leg('trunk-7', { application: 'Dial', data: `PJSIP/${device}`, ...more });
      return [[from, leg(device, { tenant_id: from.tenant_id, linkedid: from.uniqueid, application: 'AppDial' })], new Map([[from.uniqueid, { arrived: rang }]])];
    };
    assert.deepEqual(refused(...inbound('acme-3', '+12125551001')), ['may be ended', 'may be ended']);
    assert.equal(justCalled911(4), false);
    put('-5 minutes');
    assert.equal(justCalled911(4), true);
    assert.equal(justCalled911(5), false);
    // The number the carrier was given, in whichever form it is rung.
    for (const rang of ['+12125551001', '12125551001', '2125551001']) assert.match(refused(...inbound('acme-3', rang))[1], /dispatcher/, rang);
    // The phone that called, and the other one on its line.
    for (const device of ['acme-1', 'acme-2']) assert.match(refused(...inbound(device, '+12125552002'))[0], /dispatcher/, device);
    assert.deepEqual(refused(...inbound('acme-3', '+12125552002')), ['may be ended', 'may be ended']);
    // A direct number of its line, or of the line signed in on it, whatever rang; and only those.
    const number = (e164, line, type = 'extension', account = 4) => db.prepare('INSERT INTO dids (reseller_id, tenant_id, e164, destination_type, destination_id) VALUES (1, ?, ?, ?, ?)').run(account, e164, type, line);
    number('+12125552101', 1);
    number('+12125552102', 2);
    number('+12125552103', 1, 'queue');
    number('+12125552104', 1, 'extension', 5);
    const rings = (e164) => refused(...inbound('acme-3', e164))[0];
    assert.match(rings('+12125552101'), /dispatcher/);
    for (const e164 of ['+12125552102', '+12125552103', '+12125552104']) assert.equal(rings(e164), 'may be ended', e164);
    db.prepare('UPDATE devices SET hotdesk_extension_id = 2 WHERE id = 1').run();
    assert.match(rings('+12125552102'), /dispatcher/);
    db.prepare('UPDATE devices SET hotdesk_extension_id = NULL WHERE id = 1').run();
    // Which number it rang is not known.
    assert.match(refused(inbound('acme-3', '')[0])[0], /dispatcher/);
    // Another account's call.
    assert.deepEqual(refused(...inbound('other-9', '+12125551001', { context: 'tenant-5', tenant_id: 5 })), ['may be ended', 'may be ended']);
    // One that was up before 911 was dialled, and one that began in time and is still up long after.
    assert.deepEqual(refused(...inbound('acme-1', '+12125551001', { duration: 900 })), ['may be ended', 'may be ended']);
    db.prepare("UPDATE emergency_calls SET at = datetime('now', '-3 hours')").run();
    assert.deepEqual(refused(...inbound('acme-1', '+12125551001')), ['may be ended', 'may be ended']);
    assert.match(refused(...inbound('acme-1', '+12125551001', { duration: 9000 }))[0], /dispatcher/);
  });

  describe('asked of the switch', () => {
    let driver;
    let answers;
    let asked;
    before(async () => {
      const { AmiDriver } = await import('../src/services/asterisk.js');
      // Nothing listens there. What the switch would say is given below.
      driver = new AmiDriver({ host: '127.0.0.1', port: 1, username: 'x', password: 'x', reconnect: false });
      await driver.ready;
      driver.client.action = async (fields, { timeout = 10_000 } = {}) => {
        asked.push(fields.Action);
        const answer = answers[fields.Action];
        if (answer) return answer(fields);
        return new Promise((_, reject) => setTimeout(() => reject(new Error(`AMI action ${fields.Action} timed out`)), timeout));
      };
    });
    beforeEach(() => {
      db.prepare('DELETE FROM emergency_calls').run();
      driver.legs.clear();
      driver.live.clear();
      asked = [];
      answers = { PJSIPShowContacts: () => ({ rows: [] }), QueueStatus: () => ({ rows: [] }), BridgeList: () => ({ rows: [] }) };
    });
    after(() => driver?.client.close());
    /** A carrier's leg, all that is left of the call that placed it. */
    const left = (id, more = {}) => ({ Event: 'CoreShowChannel', Uniqueid: id, Linkedid: `gone-${id}`, Channel: `PJSIP/trunk-7-${id}`, Context: 'tenant-4', ChannelStateDesc: 'Up', Duration: '00:01:00', ...more });
    const count = (action) => asked.filter((a) => a === action).length;

    test('a leg nothing explains is judged by the number it was dialled at, asked for once', async () => {
      const said = { a: 'sip:+12125550100@carrier.example', b: '<sip:988@carrier.example>', c: '(null)', d: undefined, e: 'sip:carrier.example' };
      answers.CoreShowChannels = () => ({ rows: Object.keys(said).map((id) => left(id)) });
      answers.Getvar = ({ Channel, Variable }) => (Variable === 'CHANNEL(pjsip,remote_uri)' ? { Response: 'Success', Value: said[Channel.slice(-1)] } : {});
      driver.live.set('a', {}).set('b', {});
      const list = async () => Object.fromEntries((await driver.listChannels([4])).map((c) => [c.uniqueid, c.end_refused]));
      const first = await list();
      assert.equal(first.a, null);
      assert.match(first.b, /988/);
      for (const id of ['c', 'd', 'e']) assert.match(first[id], /cannot tell/, id);
      assert.equal(count('Getvar'), 5);
      assert.deepEqual(await list(), first);
      assert.equal(count('Getvar'), 8, 'only those it did not say are asked about again');
      // One that ends is forgotten.
      driver.client.emit('event', { Event: 'Hangup', Uniqueid: 'a' });
      assert.equal(driver.live.has('a'), false);
    });

    test('a switch that does not answer that costs the list two seconds, and is not asked without end', async () => {
      answers.CoreShowChannels = () => ({ rows: Array.from({ length: 300 }, (_, i) => left(`x${i}`)) });
      const began = Date.now();
      const rows = await driver.listChannels();
      assert.ok(Date.now() - began < 4_000, `${Date.now() - began} ms`);
      assert.equal(rows.length, 300);
      assert.ok(rows.every((r) => /cannot tell/.test(r.end_refused)));
      assert.equal(count('Getvar'), 100);
    });

    test('nor does one that does not say what sort of bridges there are', async () => {
      delete answers.BridgeList;
      answers.CoreShowChannels = () => ({ rows: ['p', 'q'].map((id) => left(id, { Linkedid: id, BridgeId: 'one' })) });
      const rows = await driver.listChannels();
      assert.deepEqual(rows.map((r) => r.end_refused), [null, null]);
    });

    test('a restart with more calls up than are asked about at once takes a few lists to know them all', async () => {
      const ids = Array.from({ length: 250 }, (_, i) => `y${i}`);
      answers.CoreShowChannels = () => ({ rows: ids.map((id) => left(id)) });
      answers.Getvar = () => ({ Response: 'Success', Value: 'sip:+12125550100@carrier.example' });
      for (const id of ids) driver.live.set(id, {});
      const unknown = [];
      for (let i = 0; i < 4; i++) unknown.push((await driver.listChannels()).filter((r) => r.end_refused).length);
      assert.deepEqual(unknown, [150, 50, 0, 0]);
      assert.equal(count('Getvar'), 250);
    });

    test('a call that begins while the list is being read is not forgotten, and one that ended before is', async () => {
      const heard = (id) => driver.client.emit('event', { Event: 'DialBegin', DestUniqueid: id, DestLinkedid: 'l', DestChannel: `PJSIP/trunk-7-${id}`, DialString: '988@trunk-7' });
      heard('ended');
      heard('still');
      answers.CoreShowChannels = () => {
        heard('new');
        return { rows: [left('still')] };
      };
      driver.client.emit('connect');
      const end = Date.now() + 5_000;
      while (!driver.primedAt && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual([...driver.legs.keys()].sort(), ['new', 'still']);
    });
  });

  test('when it cannot be worked out at all, nothing is ended', () => {
    const rows = [{ uniqueid: 'a', channel: 'x' }];
    assert.deepEqual(withEndRefused(rows, null).map((r) => [r.uniqueid, r.channel, /cannot tell/.test(r.end_refused)]), [['a', 'x', true]]);
  });
});
