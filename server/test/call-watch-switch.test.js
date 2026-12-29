import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sameNumbers } from './helpers/same-numbers.js';
import { AMI_SECRET, NO_SWITCH, startSwitch, until } from './helpers/real-switch.js';
import { sdp, sipHandset } from './helpers/sip-handset.js';

/**
 * Who is ringing, who is on a call and who is told they missed one, with a
 * real switch saying what it says and in the order it says it.
 *
 * The missed-call notice went by one record at a time, and one record is one
 * phone that was rung: somebody who picked up at their desk had a missed call
 * on their mobile, and a whole ring group was told of every call a colleague
 * answered.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'call-watch-'));
const records = path.join(dir, 'log', 'cdr-custom', 'phonesystem.csv');
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'spool', 'voicemail'), FAX_DIR: path.join(dir, 'fax'),
  CDR_BACKFILL_FILE: records, MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'outbox'), AUTO_APPLY: 'off', PUSH_PROVIDER: 'simulated', MOBILE_WAKE_SECONDS: '3',
});
for (const name of ['AMI_HOST', 'SWITCH_TIMEZONE', 'OUTBOUND_DIAL_FORMAT']) delete process.env[name];

const { db, migrate } = await import('../src/db/index.js');
const render = await import('../src/services/asterisk.js');
const { renderQueuesConf } = await import('../src/services/queue-config.js');
const { callWatch } = await import('../src/services/call-watch.js');
const { endedCalls } = await import('../src/services/connectors/calls.js');
const { pushDrivers } = await import('../src/services/push-provider.js');
const { RingNotices } = await import('../src/services/ring-notice.js');
const { CRM_FOUND } = await import('../src/services/connectors/crm.js');

const [OURS, NEXT] = [1, 11];
const SECRET = 'scratch-Secret-1';
migrate();
fs.mkdirSync(path.dirname(records), { recursive: true });
const put = (table, row) => Number(db.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row)).lastInsertRowid);
const made = sameNumbers(db, { accounts: [OURS, NEXT], trunkHost: (t) => `127.0.0.${70 + t}` });
for (const table of ['business_hours', 'holidays', 'schedule_hours', 'schedule_holidays', 'recording_settings', 'call_blocks', 'spam_settings']) db.prepare(`DELETE FROM ${table}`).run();
db.prepare("UPDATE ring_groups SET members = '[\"1001\",\"1002\",\"1003\"]', max_waiting = 0, wrap_up_seconds = 0, fallback_type = 'hangup', options = '[]'").run();
db.prepare("UPDATE queues SET strategy = 'ringall'").run();
const ids = made[OURS];
const NUMBERS = { line: '+12125551001', group: '+12125552001', queue: '+12125552002', third: '+12125552003', away: '+12125552004' };
for (const [e164, destination_type, destination_id] of [[NUMBERS.group, 'ring_group', ids.group], [NUMBERS.queue, 'queue', ids.queue], [NUMBERS.third, 'extension', ids.line[1003]], [NUMBERS.away, 'extension', ids.line[1002]]]) {
  put('dids', { reseller_id: 1, tenant_id: OURS, e164, destination_type, destination_id });
}
// Everybody on the group has the app, so that everybody can be told.
for (const [n, id] of [[1002, 0], [1003, 0], [1001, ids.phone.app]]) {
  const device = id || put('devices', { tenant_id: OURS, extension_id: ids.line[n], label: `mob${n}`, kind: 'mobile', install_id: `install-${n}`, sip_username: `same-1-mob${n}`, sip_password: SECRET, transport: 'transport-udp', status: 'active' });
  put('push_tokens', { tenant_id: OURS, user_id: db.prepare('SELECT user_id FROM extensions WHERE id = ?').get(ids.line[n]).user_id, device_id: device, platform: 'android', token: `token-${n}`, token_hash: `hash-${n}` });
}
const person = (n) => db.prepare('SELECT user_id FROM extensions WHERE id = ?').get(ids.line[n]).user_id;

let told = [];
const driver = new Set(Object.values(pushDrivers())).values().next().value;
driver.send = async ({ token, payload }) => {
  if (payload.type === 'missed_call') told.push({ who: token.replace('token-', ''), from: payload.from_number, name: payload.from_name, at: payload.at });
  return { id: 'x', detail: 'test' };
};
const toldWho = () => told.map((n) => n.who).sort();

after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('following calls, on a real switch', { skip: NO_SWITCH }, () => {
  let pbx;
  let portal;
  let carrier;
  const phones = {};
  let does = {};
  let carrierDoes;
  let seen = [];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const yes = (address = '127.0.0.1') => ({ status: 200, reason: 'OK', body: sdp(address) });
  const ring = { status: 180, reason: 'Ringing' };
  const busy = { status: 486, reason: 'Busy Here' };
  const channels = () => pbx.cli('core show channels concise').trim();
  const quiet = () => until('the calls to end', () => !channels());
  const connect = async () => {
    portal = new render.AmiDriver({ host: '127.0.0.1', port: pbx.amiPort, username: 'portal', password: AMI_SECRET });
    await portal.ready;
    await until('the switch to be read', () => portal.primedAt, 5_000);
  };
  const ringing = (n) => until(`${n} to ring`, () => callWatch.stateOf(person(n)).ringing.length && callWatch.stateOf(person(n)), 8_000);
  const free = (n) => ({ ...callWatch.stateOf(person(n)), tenantId: null });
  const FREE = { tenantId: null, onCall: false, ringing: [] };
  /** What somebody was shown in turn, as R for ringing, C for on a call, - for neither. */
  const over = async (n) => until(`${n} to be free`, () => !callWatch.stateOf(person(n)).onCall, 3_000);
  const story = (n) => seen.filter(([id]) => id === person(n)).map(([, s]) => (s.ringing.length ? 'R' : '') + (s.onCall ? 'C' : '') || '-').join(' ');
  const settled = () => wait(6_000); // the records of a call are given five seconds to arrive

  before(async () => {
    carrier = await sipHandset({ port: 0, address: '127.0.0.71', shows: 'Pat Caller', user: '+13305550199', reply: () => carrierDoes });
    db.prepare("UPDATE trunks SET port = ? WHERE owner_id = ?").run(carrier.port, OURS);
    pbx = await startSwitch({
      dir,
      write: (file, { transport }) => {
        file('pjsip.conf', [transport, ...[OURS, NEXT].map((t) => render.renderPjsipConf(t)), render.renderTrunks()].join('\n').replaceAll('transport-wss', 'transport-udp'));
        file('extensions.conf', [...[OURS, NEXT].map((t) => render.renderDialplan(t)), render.renderOutbound(), render.renderFromPstn()].join('\n').replaceAll('TrySystem(', 'NoOp('));
        file('features.conf', render.renderFeatures());
        file('res_parking.conf', render.renderParkingConf());
        file('queues.conf', renderQueuesConf());
        file('voicemail.conf', render.renderVoicemailConf());
        for (const name of ['cdr.conf', 'cdr_manager.conf', 'cdr_custom.conf']) file(name, fs.readFileSync(path.join(import.meta.dirname, '../../deploy/asterisk', name), 'utf8'));
      },
    });
    carrier.serve(pbx.port);
    for (const name of ['p1001', 'app', 'p1002', 'mob1002', 'p1003', 'mob1003', 'test']) {
      phones[name] = await pbx.phone({ user: `same-1-${name}`, password: SECRET, domain: 'same-1.example.com', reply: () => does[name] ?? ring });
    }
    await connect();
    callWatch.onChange((id, state) => seen.push([id, state]));
  });
  beforeEach(() => {
    does = {};
    carrierDoes = ring;
    told = [];
    seen = [];
  });
  afterEach(async () => {
    pbx.cli('channel request hangup all');
    await quiet();
    await wait(300);
    // Whatever happened, nobody is left ringing or talking.
    for (const n of [1001, 1002, 1003]) assert.deepEqual(free(n), FREE, `${n} is left with something`);
    assert.deepEqual(callWatch.peopleBusy(), []);
  });
  after(async () => {
    portal?.client.close();
    carrier?.close();
    await pbx?.stop();
  });

  test('a line with a desk phone and the app, answered at the desk: no missed call on the app', async () => {
    const dialled = carrier.dial(NUMBERS.line);
    const { ringing: [call, ...more], onCall } = await ringing(1001);
    assert.deepEqual([more, onCall], [[], false], 'one call, though two phones ring');
    assert.deepEqual({ line: call.line, from: call.fromNumber, name: call.fromName, direction: call.direction, via: call.via }, { line: '1001', from: '+13305550199', name: 'Pat Caller', direction: 'inbound', via: null });
    // The app joins by a leg of its own, a moment later.
    await until('the app to ring', () => phones.app.rung.length, 5_000);
    assert.equal(callWatch.stateOf(person(1001)).ringing.length, 1);
    does.p1001 = yes();
    // It was rung already: hang up, and have it answered from the first ring.
    pbx.cli('channel request hangup all');
    await dialled.catch(() => {});
    await quiet();
    await until('the first call to be told as missed', () => told.length, 3_000);
    assert.deepEqual(toldWho(), ['1001']);
    told = [];
    seen = [];

    const { call: one, status } = await carrier.dial(NUMBERS.line);
    assert.equal(status, 200);
    await until('1001 to be on a call', () => callWatch.stateOf(person(1001)).onCall, 3_000);
    assert.deepEqual(callWatch.stateOf(person(1001)).ringing, []);
    await wait(500);
    await one.bye();
    await quiet();
    await wait(500);
    assert.deepEqual(told, []);
    assert.equal(story(1001), 'R C -');
  });

  test('the notice on an open page: there while it rings, gone when it is answered, and the switch is told nothing', async () => {
    const pages = [];
    const browsers = [];
    const notices = new RingNotices({ open: () => 1, tell: ({ userIds: [id], event, data, to }) => ((to === 'browsers' ? browsers : pages).push([id, event, data.ringing?.map((r) => [r.line, r.number, r.name, r.via?.name ?? ''])]), 1) });
    const open = notices.start();
    const sent = [];
    const send = portal.client.action;
    portal.client.action = function (...a) { sent.push(a); return send.apply(this, a); };
    try {
      // Nobody has it on: a call to the group, and not a word.
      const first = carrier.dial(NUMBERS.group);
      await ringing(1002);
      pbx.cli('channel request hangup all');
      await first.catch(() => {});
      await quiet();
      await wait(300);
      assert.deepEqual(pages, []);
      sent.length = 0;

      db.prepare('UPDATE users SET ring_notice = 1 WHERE id IN (?, ?)').run(person(1001), person(1002));
      const dialled = carrier.dial(NUMBERS.group);
      await ringing(1002);
      await wait(300);
      const shown = (n) => pages.filter(([id]) => id === person(n)).map(([, , rings]) => rings);
      const RINGS = (n) => [[String(n), '+13305550199', 'Pat Caller', 'Sales']];
      for (const n of [1001, 1002]) assert.deepEqual(shown(n), [RINGS(n)]);
      assert.deepEqual(shown(1003), [], '1003 rings too and did not ask for it');
      assert.deepEqual(browsers.filter(([id]) => id === person(1003)).at(-1)?.[2], [[...RINGS(1003)[0]]], 'a browser with the extension asked by being connected');
      pbx.cli('channel request hangup all');
      await dialled.catch(() => {});
      await quiet();
      await wait(300);
      assert.deepEqual(shown(1002), [RINGS(1002), []]);

      does.p1002 = yes();
      const { call } = await carrier.dial(NUMBERS.group);
      await until('1002 to be on a call', () => callWatch.stateOf(person(1002)).onCall, 3_000);
      await wait(300);
      for (const n of [1001, 1002]) assert.deepEqual(shown(n), [RINGS(n), [], RINGS(n), []]);

      // Somebody on the account has just called 911, and it is their number that rings back.
      db.prepare("INSERT INTO emergency_calls (tenant_id, uniqueid, extension, device_id, callback_number) VALUES (?, 'e-ring', '1003', NULL, ?)").run(OURS, NUMBERS.third);
      db.prepare('UPDATE users SET ring_notice = 1 WHERE id = ?').run(person(1003));
      const back = carrier.dial(NUMBERS.third);
      await ringing(1003);
      await wait(300);
      assert.deepEqual([shown(1003), notices.now(person(1003), OURS)], [[], []]);
      await call.bye();
      pbx.cli('channel request hangup all');
      await back.catch(() => {});
      await quiet();
      assert.deepEqual(sent, [], 'nothing was asked of the switch');
    } finally {
      portal.client.action = send;
      open();
      db.prepare('UPDATE users SET ring_notice = 0').run();
      db.prepare("DELETE FROM emergency_calls WHERE uniqueid = 'e-ring'").run();
    }
  });

  test('answered on the app: no missed call, though the desk phone never was', async () => {
    does.app = yes();
    const { call, status } = await carrier.dial(NUMBERS.line);
    assert.equal(status, 200);
    await until('1001 to be on a call', () => callWatch.stateOf(person(1001)).onCall, 3_000);
    await call.bye();
    await quiet();
    await wait(500);
    assert.deepEqual(told, []);
    assert.equal(story(1001), 'R C -');
  });

  test('nobody answers: one notice for the line, once the caller has gone, with who it was', async () => {
    does = { p1003: busy, mob1003: busy, test: busy };
    const { call, status } = await carrier.dial(NUMBERS.third);
    assert.equal(status, 200, 'the voicemail answers');
    await wait(500);
    assert.deepEqual(told, [], 'still in the voicemail');
    await call.bye();
    await quiet();
    await until('the notice', () => told.length, 3_000);
    await wait(500);
    assert.equal(told.length, 1);
    assert.deepEqual([told[0].who, told[0].from, told[0].name], ['1003', '+13305550199', 'Pat Caller']);
    assert.match(told[0].at, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    assert.ok(Math.abs(Date.parse(`${told[0].at.replace(' ', 'T')}Z`) - Date.now()) < 30_000, told[0].at);
  });

  test('a ring group answered by one: the others missed nothing', async () => {
    const dialled = carrier.dial(NUMBERS.group);
    const { ringing: [call] } = await ringing(1003);
    assert.deepEqual(call.via, { kind: 'ring_group', name: 'Sales' });
    for (const n of [1001, 1002]) assert.equal((await ringing(n)).ringing[0].call, call.call);
    pbx.cli('channel request hangup all');
    await dialled.catch(() => {});
    await quiet();
    await until('everybody to be told', () => told.length >= 3, 3_000);
    await wait(300);
    assert.deepEqual(toldWho(), ['1001', '1002', '1003'], 'nobody took it, and each is told once');
    told = [];
    seen = [];

    does.p1002 = yes();
    const { call: one } = await carrier.dial(NUMBERS.group);
    await until('1002 to be on a call', () => callWatch.stateOf(person(1002)).onCall, 3_000);
    await wait(300);
    await one.bye();
    await quiet();
    await wait(500);
    assert.deepEqual(told, []);
    assert.equal(story(1002), 'R C -');
    assert.equal(story(1001), 'R -');
    assert.equal(story(1003), 'R -');
  });

  test('a queue, answered by one agent, and every record of it is one call', async () => {
    does.p1002 = yes();
    const from = db.prepare('SELECT max(id) AS id FROM cdrs').get().id ?? 0;
    const { call } = await carrier.dial(NUMBERS.queue);
    await until('1002 to be on a call', () => callWatch.stateOf(person(1002)).onCall, 10_000);
    const [, first] = seen.find(([id, s]) => id === person(1001) && s.ringing.length) ?? [];
    if (first) assert.deepEqual(first.ringing[0].via, { kind: 'queue', name: 'Support' });
    await call.bye();
    await quiet();
    const rows = await until('the records', () => {
      const r = db.prepare('SELECT uniqueid, linkedid FROM cdrs WHERE id > ? AND direction = ?').all(from, 'inbound');
      return r.length >= 2 && r;
    }, 5_000);
    await wait(500);
    assert.deepEqual(told, []);
    assert.ok(rows[0].linkedid);
    assert.deepEqual([...new Set(rows.map((r) => r.linkedid))], [rows[0].uniqueid]);
  });

  test('a colleague picks it up with *8: not missed, and it is the colleague who is on a call', async () => {
    const dialled = carrier.dial(NUMBERS.line);
    await until('the desk phone to ring', () => /Ringing/.test(pbx.cli('core show channels')), 5_000);
    await ringing(1001);
    await wait(300);
    const { status } = await phones.p1002.dial('*8');
    assert.equal(status, 200);
    const { call } = await dialled;
    await wait(500);
    assert.equal(callWatch.stateOf(person(1002)).onCall, true);
    assert.deepEqual({ ...callWatch.stateOf(person(1001)), tenantId: null }, FREE);
    await call.bye();
    await quiet();
    await wait(500);
    assert.deepEqual(told, []);
  });

  test('a caller passed on to somebody who does not answer: that one missed it, the one who passed it on did not', async () => {
    does = { p1003: yes(), p1001: busy, app: busy };
    const n = phones.p1003.invites.length;
    const { call } = await carrier.dial(NUMBERS.third);
    await until('1003 to be on a call', () => callWatch.stateOf(person(1003)).onCall, 3_000);
    await wait(400); // connected, and not only picked up
    const rang = phones.app.rung.length;
    assert.equal(await phones.p1003.on(phones.p1003.invites[n]).transfer('1001'), 202);
    await wait(2_500);
    assert.deepEqual({ ...callWatch.stateOf(person(1003)), tenantId: null }, FREE);
    assert.ok(phones.app.rung.length >= rang);
    if (!call.ended) await call.bye();
    await quiet();
    await until('the notice', () => told.length, 3_000);
    await wait(300);
    assert.deepEqual(toldWho(), ['1001']);
  });

  test('a mobile that is rung after the desk takes the call', async () => {
    db.prepare("UPDATE extensions SET followme_to = '+12125550102', followme_seconds = 15, ring_timeout = 5 WHERE id = ?").run(ids.line[1002]);
    try {
      pbx.put('extensions.conf', [...[OURS, NEXT].map((t) => render.renderDialplan(t)), render.renderOutbound(), render.renderFromPstn()].join('\n').replaceAll('TrySystem(', 'NoOp('));
      pbx.cli('dialplan reload');
      does = { p1002: busy, mob1002: busy };
      carrierDoes = yes('127.0.0.71');
      const { call, status } = await carrier.dial(NUMBERS.away);
      assert.equal(status, 200);
      await wait(500);
      assert.ok(carrier.rung.some((u) => /2125550102/.test(u)), 'their mobile was rung');
      await call.bye();
      await quiet();
      await wait(500);
      assert.deepEqual(told, []);
    } finally {
      db.prepare("UPDATE extensions SET followme_to = '' WHERE id = ?").run(ids.line[1002]);
    }
  });

  test('calls people place themselves: on a call, and never ringing', async () => {
    carrierDoes = yes('127.0.0.71');
    const { call } = await phones.p1002.dial('+12125550177');
    await until('1002 to be on a call', () => callWatch.stateOf(person(1002)).onCall, 3_000);
    await call.bye();
    await over(1002);
    assert.equal(story(1002), 'C -');
    seen = [];

    // A colleague: they see it ring, and it is not a call from outside to have missed.
    const dialled = phones.p1002.dial('1003');
    const { ringing: [r] } = await ringing(1003);
    assert.deepEqual([r.direction, r.fromNumber], ['internal', '1002']);
    pbx.cli('channel request hangup all');
    await dialled.catch(() => {});
    await quiet();
    await wait(500);
    assert.deepEqual(told, []);
  });

  test('the ring somebody asked for with a click is not a call for them', async () => {
    does.p1002 = yes();
    carrierDoes = yes('127.0.0.71');
    await portal.originate({ tenantId: OURS, from: '1002', to: '+12125550177', device: 'same-1-p1002' });
    await until('1002 to be on a call', () => callWatch.stateOf(person(1002)).onCall, 5_000);
    await wait(300);
    assert.equal(story(1002), 'C');
    pbx.cli('channel request hangup all');
    await over(1002);
    assert.equal(story(1002), 'C -');
  });

  test('a call out from a site is told with the number the site shows, and of 911 from there nothing is', async () => {
    const plan = () => {
      pbx.put('extensions.conf', [...[OURS, NEXT].map((t) => render.renderDialplan(t)), render.renderOutbound(), render.renderFromPstn()].join('\n').replaceAll('TrySystem(', 'NoOp('));
      pbx.cli('dialplan reload');
    };
    const site = put('sites', { tenant_id: OURS, name: 'Akron', caller_id: NUMBERS.group });
    db.prepare('UPDATE users SET site_id = ? WHERE id = ?').run(site, person(1002));
    plan();
    try {
      endedCalls([OURS], () => {}, { now: Date.now() + 3 * 24 * 3_600_000 }); // the ones before this are not asked about
      const from = db.prepare('SELECT max(id) AS id FROM cdrs').get().id ?? 0;
      const filed = (dst) => until(`the record of ${dst}`, () => db.prepare('SELECT 1 FROM cdrs WHERE id > ? AND dst LIKE ?').get(from, `%${dst}`), 5_000);
      carrierDoes = yes('127.0.0.71');
      does.p1002 = yes();
      const { call } = await phones.p1002.dial('+12125550177');
      await wait(1_200);
      await call.bye();
      await quiet();
      await filed('2125550177');
      // The same line, by pressing a number in the portal.
      await portal.originate({ tenantId: OURS, from: '1002', to: '+12125550178', device: 'same-1-p1002' });
      await until('1002 to be on a call', () => callWatch.stateOf(person(1002)).onCall, 5_000);
      await wait(1_200);
      pbx.cli('channel request hangup all');
      await quiet();
      await filed('2125550178');
      const { call: help } = await phones.p1002.dial('911');
      await wait(300);
      await help.bye();
      pbx.cli('channel request hangup all');
      await quiet();
      await filed('911');
      await wait(500);

      const heard = [];
      const crm = [];
      endedCalls([OURS], () => {});
      endedCalls([OURS], (_tenant, c) => {
        heard.push([c.direction, c.from, c.to.slice(-10), c.line, c.result, c.answered_by]);
        // What a CRM writes: from the number the site shows, made by the line.
        const { kind, ours, line, to } = CRM_FOUND['call.ended'](c, OURS);
        crm.push([kind, ours, line, to.slice(-10)]);
      }, { now: Date.now() + 100_000 });
      assert.deepEqual(heard, [
        ['outbound', NUMBERS.group, '2125550177', '1002', 'answered', ''],
        ['outbound', NUMBERS.group, '2125550178', '1002', 'answered', ''],
      ]);
      assert.deepEqual(crm, [['outbound', NUMBERS.group, '1002', '2125550177'], ['outbound', NUMBERS.group, '1002', '2125550178']]);
    } finally {
      db.prepare('UPDATE users SET site_id = NULL WHERE id = ?').run(person(1002));
      db.prepare('DELETE FROM sites WHERE id = ?').run(site);
      plan();
    }
  });

  test('who is calling, from a colleague at a site: their line and their name, and not the number the site shows outside', async () => {
    const plan = () => {
      pbx.put('extensions.conf', [...[OURS, NEXT].map((t) => render.renderDialplan(t)), render.renderOutbound(), render.renderFromPstn()].join('\n').replaceAll('TrySystem(', 'NoOp('));
      pbx.cli('dialplan reload');
    };
    const pages = [];
    const notices = new RingNotices({ open: () => 1, tell: ({ userIds: [id], event, data, to }) => (to === 'pages' && event === 'ring' && pages.push([id, data.ringing.map((r) => [r.line, r.number, r.name, r.direction])]), 1) });
    const open = notices.start();
    const site = put('sites', { tenant_id: OURS, name: 'Akron', caller_id: NUMBERS.group });
    db.prepare('UPDATE users SET site_id = ? WHERE id = ?').run(site, person(1002));
    db.prepare('UPDATE users SET ring_notice = 1 WHERE id = ?').run(person(1001));
    plan();
    try {
      const dialled = phones.p1002.dial('1001');
      await ringing(1001);
      await wait(300);
      const name = db.prepare('SELECT display_name FROM extensions WHERE id = ?').get(ids.line[1002]).display_name;
      assert.ok(name);
      assert.deepEqual(pages.filter(([id]) => id === person(1001)).at(-1)?.[1], [['1001', '1002', name, 'internal']]);
      pbx.cli('channel request hangup all');
      await dialled.catch(() => {});
      await quiet();
    } finally {
      open();
      db.prepare('UPDATE users SET ring_notice = 0').run();
      db.prepare('UPDATE users SET site_id = NULL WHERE id = ?').run(person(1002));
      db.prepare('DELETE FROM sites WHERE id = ?').run(site);
      plan();
    }
  });

  test('911: the caller is on a call, and the front desk being told of it is not a call for anybody', async () => {
    carrierDoes = yes('127.0.0.71');
    const rung = phones.p1002.rung.length;
    const { call, status } = await phones.p1001.dial('911');
    assert.equal(status, 200, 'and it is connected');
    await until('1001 to be on a call', () => callWatch.stateOf(person(1001)).onCall, 3_000);
    await until('the front desk to be rung', () => phones.p1002.rung.length > rung, 10_000);
    await wait(500);
    assert.deepEqual({ ...callWatch.stateOf(person(1002)), tenantId: null }, FREE);
    await call.bye();
    pbx.cli('channel request hangup all');
    await over(1001);
    assert.equal(story(1002), '');
    assert.equal(story(1001), 'C -');
    assert.deepEqual(told, []);
  });

  test('the portal comes back in the middle of a call: who is on it is known, and nobody is told they missed it', async () => {
    does.p1002 = yes();
    const { call } = await carrier.dial(NUMBERS.group);
    await until('1002 to be on a call', () => callWatch.stateOf(person(1002)).onCall, 3_000);
    // As when the switch drops the line: the portal finds its own way back.
    portal.client.socket.destroy();
    await until('it to be forgotten', () => !callWatch.stateOf(person(1002)).onCall, 3_000);
    await until('it to be known again', () => callWatch.stateOf(person(1002)).onCall, 8_000);
    await call.bye();
    await quiet();
    await settled();
    assert.deepEqual(told, [], 'the records say 1002 took it');
  });

  test('and a call nobody took while the portal was away is told of from the records, once a line', async () => {
    portal.client.close();
    does = { p1001: busy, app: busy, p1002: busy, mob1002: busy, p1003: busy, mob1003: busy };
    const { status } = await carrier.dial(NUMBERS.group);
    assert.notEqual(status, 200);
    await quiet();
    await wait(300);
    await connect();
    await settled();
    assert.deepEqual(toldWho(), ['1001', '1002', '1003']);
    assert.deepEqual([told[0].from, told[0].name], ['+13305550199', 'Pat Caller']);
    assert.equal(db.prepare('SELECT linkedid FROM cdrs ORDER BY id DESC').get().linkedid, '', 'not made up');
  });

  test('the other account, with the same numbers, saw none of it', () => {
    const theirs = db.prepare('SELECT id FROM users WHERE tenant_id = ?').all(NEXT).map((u) => u.id);
    assert.ok(theirs.length);
    for (const id of theirs) assert.deepEqual(callWatch.stateOf(id), { tenantId: null, onCall: false, ringing: [] });
  });
});
