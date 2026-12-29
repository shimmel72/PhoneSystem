import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ADMIN, SUPER, USER, demoPortal } from './helpers/demo.js';
import { sameNumbers, slugOf } from './helpers/same-numbers.js';
import { AMI_SECRET, NO_SWITCH, startSwitch, until } from './helpers/real-switch.js';
import { sdp } from './helpers/sip-handset.js';

/**
 * Click to call.
 *
 * A plain user could make a colleague's desk phone dial 911, with the
 * colleague's name and address on the call, and "success" came back whether or
 * not any phone rang. What has to hold: a person's own phone only, never an
 * emergency number in any form for anybody, and an answer that says what
 * happened.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'click-call-'));
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'spool', 'voicemail'), FAX_DIR: path.join(dir, 'fax'),
  CDR_BACKFILL_FILE: 'off', MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'outbox'), SWITCH_TIMEZONE: '', AUDIT_LOG_FILE: path.join(dir, 'audit.log'),
});
for (const name of ['AMI_HOST', 'ASTERISK_DRIVER', 'OUTBOUND_DIAL_FORMAT', 'CLUSTER_ENABLED']) delete process.env[name];
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const { db, migrate } = await import('../src/db/index.js');
const { emergencyNumberIn } = await import('../src/lib/service-numbers.js');
const { numberToCall, placeCall, placedCall } = await import('../src/lib/click-call.js');
const { AmiClient } = await import('../src/services/ami.js');
const render = await import('../src/services/asterisk.js');

const EVERY_FORM = [
  '911', '933', '988', '711', '112', '999', '*67911', '*67 933', '*67+1911', '*679911', '9911', '1911', '+911', '+1911', '+1 911', '9-1-1', '(911)', '911#', '*911', '91911', '011911', '9011911', '00911',
  '+933', '+1933', '9933', '1988', '+988', '+1711', '9711', '+112', '+999', '1999',
];

describe('a number', () => {
  test('every way of writing an emergency number is one', () => {
    for (const n of EVERY_FORM) assert.ok(emergencyNumberIn(n), n);
    for (const n of ['1001', '19115', '2169110911', '12169110911', '+12165550911', '9110', '*98112', '411', '211', '5559911', '']) assert.equal(emergencyNumberIn(n), null, n);
  });

  test('is read as people write it, and an extension on the end is explained', () => {
    assert.equal(numberToCall(' (216) 555-0143 '), '2165550143');
    assert.equal(numberToCall('+1 216.555.0143'), '+12165550143');
    assert.equal(numberToCall('*97'), '*97');
    for (const n of ['2165550143 x123', '216-555-0143 ext. 9', '+12165550143;ext=9']) assert.throws(() => numberToCall(n), /without its extension/, n);
    for (const n of ['', '5', '100\r\nApplication: System', '100\n200', 'Dana', '1'.repeat(40)]) assert.throws(() => numberToCall(n), { status: 422 }, JSON.stringify(n));
  });
});

describe('the manager connection', () => {
  test('without a phone or a time the action sent is the one it always was', async () => {
    migrate();
    if (!db.prepare('SELECT 1 FROM tenants').get()) sameNumbers(db, { accounts: [1, 11] });
    const driver = new render.AmiDriver({ host: '127.0.0.1', port: 9, username: 'u', password: 'p', reconnect: false });
    const sent = [];
    driver.client.action = async (fields) => { sent.push(fields); return { Response: 'Success', Message: 'Originate successfully queued' }; };
    const res = await driver.originate({ tenantId: 1, from: '1002', to: '1003' });
    assert.deepEqual(res, { success: true, message: 'Originate successfully queued' });
    assert.deepEqual(Object.keys(sent[0]), ['Action', 'Channel', 'Context', 'Exten', 'Priority', 'CallerID', 'Variable', 'Async']);
    driver.client.close();
  });

  test('how a call ended reaches whoever placed it, even in the same breath as "queued"', async () => {
    let say;
    const manager = net.createServer((socket) => {
      socket.write('Asterisk Call Manager/9.0.0\r\n');
      socket.on('data', (d) => {
        const id = /ActionID: (\d+)/.exec(d)[1];
        socket.write(`Response: Success\r\nActionID: ${id}\r\n\r\n${/Action: Login/.test(d) ? '' : say(id)}`);
      });
    });
    await new Promise((r) => manager.listen(0, '127.0.0.1', r));
    const client = new AmiClient({ host: '127.0.0.1', port: manager.address().port, username: 'u', password: 'p', reconnect: false });
    try {
      await client.connect();
      const heard = [];
      client.on('event', (e) => heard.push(e.Event));
      say = (id) => `Event: OriginateResponse\r\nActionID: ${id}\r\nResponse: Failure\r\nReason: 5\r\n\r\n`;
      const told = await client.originate({ Action: 'Originate' }, { waitMs: 5000 });
      assert.equal(told.Response, 'Success');
      assert.equal((await told.outcome).Reason, '5');
      // And everything else that listens to the switch hears of it as before.
      assert.deepEqual(heard, ['OriginateResponse']);
      say = () => '';
      const silent = await client.originate({ Action: 'Originate' }, { waitMs: 40 });
      assert.equal(await silent.outcome, null);
      assert.equal(client.originates.size, 0);
    } finally {
      client.close();
      manager.close();
    }
  });
});

describe('through the portal, as each kind of person', () => {
  let portal;
  let mine;
  let theirs;
  let appToken;
  before(async () => {
    portal = await demoPortal({ prefix: 'click-api-', env: { API_RATE_LIMIT: '100000' } });
    const as = await portal.login(ADMIN);
    const on = (await portal.call('/system/registrations', { token: as })).body.data.filter((r) => r.registered && r.extension);
    // The signed-in user's line, with a phone on it the simulated switch says is on.
    mine = portal.inDb(`
      const u = db.prepare("SELECT id, tenant_id FROM users WHERE email = '${USER}'").get();
      const e = db.prepare('SELECT id, number FROM extensions WHERE user_id = ? ORDER BY id').get(u.id);
      return e.number;`);
    const own = portal.inDb(`return db.prepare("SELECT e.number FROM extensions e JOIN users u ON u.id = e.user_id WHERE u.email = '${USER}'").all().map((e) => e.number)`);
    theirs = on.find((r) => !own.includes(r.extension)).extension;
    portal.inDb(`
      const e = db.prepare("SELECT id, tenant_id FROM extensions WHERE number = '${mine}' AND tenant_id = (SELECT tenant_id FROM users WHERE email = '${USER}')").get();
      // Ids the simulated switch shows as connected, and as not.
      for (const [id, name] of [[1000, 'on'], [1001, 'off']]) db.prepare("INSERT INTO devices (id, tenant_id, extension_id, label, kind, sip_username, sip_password) VALUES (?, ?, ?, ?, 'desk_phone', ?, 'x')").run(id, e.tenant_id, e.id, name, 'click-' + name);
      return 1;`);
  });
  after(() => portal?.stop());
  // A plain user has no portal login: they come in by the app's door.
  const tokenOf = async (who) => {
    if (who !== USER) return portal.login(who);
    appToken ??= (await portal.call('/auth/app/login', { method: 'POST', body: { email: who, password: 'demo1234' } })).body.token;
    return appToken;
  };
  const ring = async (who, body, tenant) => portal.call('/system/originate', { method: 'POST', token: await tokenOf(who), body: { ...(tenant ? { tenant_id: tenant } : {}), ...body } });
  const RESELLER = 'admin@northwind.demo.com';
  const tenantOf = () => portal.inDb(`return db.prepare("SELECT tenant_id AS t FROM users WHERE email = '${USER}'").get().t`);

  test('no form of an emergency number is placed, whoever asks and whosever phone it is', async () => {
    const t = tenantOf();
    for (const who of [USER, ADMIN, RESELLER, SUPER]) {
      for (const to of EVERY_FORM) {
        const res = await ring(who, { from: who === USER ? mine : theirs, to }, t);
        assert.equal(res.status, 422, `${who} ${to}: ${res.text}`);
        assert.match(res.body.error, /phone in front of you/, `${who} ${to}`);
      }
    }
    assert.equal((await portal.call('/system/channels', { token: await portal.login(SUPER) })).body.data.filter((c) => /9\D?1\D?1|933|988|711/.test(c.connected) && c.connected.length < 8).length, 0);
  });

  test("a plain user's own phone only, and never a colleague's", async () => {
    const refused = await ring(USER, { from: theirs, to: '2165550143' });
    assert.equal(refused.status, 403, refused.text);
    const ok = await ring(USER, { from: mine, to: '(216) 555-0143' });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.body.data.success, true);
    assert.equal(ok.body.data.state, 'ringing');
    assert.ok(ok.body.data.uniqueid);
    assert.equal(ok.body.data.to, '2165550143');
    assert.equal(ok.body.data.device.label.length > 0, true);
    assert.equal('outcome' in ok.body.data, false);

    // And only they can ask how it went.
    const at = `/system/originate/${ok.body.data.call_id}`;
    assert.equal((await portal.call(at, { token: await tokenOf(USER) })).body.data.state, 'answered');
    for (const who of [ADMIN, SUPER, RESELLER]) assert.equal((await portal.call(at, { token: await portal.login(who) })).status, 404, who);
  });

  test('an administrator any line on their account, and nobody a line on another', async () => {
    assert.equal((await ring(ADMIN, { from: theirs, to: '2165550143' })).status, 200);
    const [elsewhere] = portal.inDb(`return db.prepare('SELECT e.number, e.tenant_id FROM extensions e WHERE e.tenant_id != ${tenantOf()} AND e.number NOT IN (SELECT number FROM extensions WHERE tenant_id = ${tenantOf()})').all()`);
    if (elsewhere) assert.equal((await ring(ADMIN, { from: elsewhere.number, to: '2165550143' }, elsewhere.tenant_id)).status, 404);
  });

  test('a staff login with the same number as a person is not that person', async () => {
    // Both tables count from 1, so ids meet.
    const uid = portal.inDb(`return db.prepare("SELECT id FROM users WHERE email = '${USER}'").get().id`);
    const placed = (await ring(USER, { from: mine, to: '2165550144' })).body.data.call_id;
    const twin = portal.inDb(`
      const s = db.prepare('SELECT email FROM staff WHERE id = ?').get(${uid});
      if (s) return s.email;
      const row = db.prepare("SELECT * FROM staff WHERE email = '${SUPER}'").get();
      const names = Object.keys(row);
      row.id = ${uid}; row.email = 'twin@platform.demo.com';
      db.prepare('INSERT INTO staff (' + names.join(',') + ') VALUES (' + names.map(() => '?').join(',') + ')').run(...names.map((n) => row[n]));
      return row.email;`);
    assert.equal((await portal.call(`/system/originate/${placed}`, { token: await portal.login(twin) })).status, 404);
  });

  test('the phones a person may call from by pressing a number are their own, whatever their role', async () => {
    const t = tenantOf();
    // A phone they carry on a line that is a colleague's; one of a colleague's on
    // it; a phone no call can be made from; and a phone of another account with
    // the same person number, as ids and numbers meet between accounts.
    portal.inDb(`
      const u = db.prepare("SELECT id FROM users WHERE email = '${USER}'").get().id;
      const line = db.prepare("SELECT id FROM extensions WHERE number = '${theirs}' AND tenant_id = ${t}").get().id;
      const own = db.prepare("SELECT id FROM extensions WHERE number = '${mine}' AND tenant_id = ${t}").get().id;
      const other = db.prepare('SELECT id FROM tenants WHERE id != ${t} ORDER BY id').get().id;
      const add = db.prepare("INSERT INTO devices (id, tenant_id, extension_id, user_id, label, kind, sip_username, sip_password) VALUES (?, ?, ?, ?, ?, ?, ?, 'x')");
      add.run(1100, ${t}, line, u, 'carried', 'mobile', 'own-carried');
      add.run(1101, ${t}, line, null, 'a colleague desk', 'desk_phone', 'own-colleague');
      add.run(1102, ${t}, own, null, 'fax box', 'fax_ata', 'own-fax');
      const there = db.prepare("INSERT INTO extensions (tenant_id, number, display_name) VALUES (?, '${mine}8', 'There')").run(other).lastInsertRowid;
      add.run(1103, other, there, u, 'elsewhere', 'desk_phone', 'own-elsewhere');
      return 1;`);
    const phones = async (who) => (await portal.call('/my/phones', { token: await tokenOf(who) })).body.data;
    const got = await phones(USER);
    assert.equal(got.line, mine);
    const labels = got.phones.map((p) => p.label);
    for (const l of ['on', 'off', 'carried']) assert.ok(labels.includes(l), `${l}: ${labels}`);
    for (const l of ['a colleague desk', 'fax box', 'elsewhere']) assert.ok(!labels.includes(l), l);
    assert.equal(got.phones.find((p) => p.label === 'carried').line, theirs);
    assert.deepEqual(Object.keys(got.phones[0]).sort(), ['id', 'kind', 'label', 'line']);
    // What it offers, the server takes.
    const res = await ring(USER, { from: theirs, to: '2165550143', device_id: 1100 });
    assert.ok([200, 409].includes(res.status), res.text);

    // An administrator may ring any line through the API; the button has their own.
    const admin = await phones(ADMIN);
    const adminLines = portal.inDb(`return db.prepare("SELECT e.number FROM extensions e JOIN users u ON u.id = e.user_id WHERE u.email = '${ADMIN}'").all().map((e) => e.number)`);
    assert.ok(admin.phones.every((p) => adminLines.includes(p.line)), JSON.stringify(admin));
    // Staff have no phone on an account, though a person has the same number.
    for (const who of [SUPER, RESELLER]) assert.deepEqual(await phones(who), { line: null, lines: [], phones: [] }, who);
    portal.inDb('db.prepare("DELETE FROM devices WHERE id BETWEEN 1100 AND 1103").run(); return 1');
  });

  test('a phone that is not connected is said to be, not rung', async () => {
    const off = await ring(USER, { from: mine, to: '2165550143', device_id: 1001 });
    assert.equal(off.status, 409, off.text);
    assert.match(off.body.error, /not connected/);
    const foreign = await ring(USER, { from: mine, to: '2165550143', device_id: 999999 });
    assert.equal(foreign.status, 422);
    const chosen = await ring(USER, { from: mine, to: '2165550143', device_id: 1000 });
    assert.equal(chosen.status, 200, chosen.text);
    assert.equal(chosen.body.data.device.id, 1000);
    // Tried with a line that has no phone at all.
    const bare = portal.inDb(`return db.prepare("INSERT INTO extensions (tenant_id, number, display_name) VALUES (${tenantOf()}, '7788', 'Bare')").run() && '7788'`);
    assert.match((await ring(ADMIN, { from: bare, to: '2165550143' })).body.error, /No phone is set up/);
  });

  test("the account's own 1911 or 112 may be called; the number of the same digits may not", async () => {
    portal.inDb(`for (const n of ['1911', '112']) db.prepare('INSERT INTO extensions (tenant_id, number, display_name) VALUES (${tenantOf()}, ?, ?)').run(n, n); return 1`);
    for (const to of ['1911', '112']) assert.equal((await ring(ADMIN, { from: theirs, to })).status, 200, to);
    for (const to of ['+1911', '911', '1988', '*67911']) assert.equal((await ring(ADMIN, { from: theirs, to })).status, 422, to);
  });

  test('so many a minute, and it is in the activity log', async () => {
    const seen = [];
    for (let i = 0; i < 12; i++) seen.push((await ring(USER, { from: mine, to: '2165550143' })).status);
    assert.ok(seen.includes(429), seen.join(' '));
    const logged = portal.inDb(`return db.prepare("SELECT detail FROM audit_log WHERE action = 'call.originated' ORDER BY id DESC").get().detail`);
    assert.match(logged, /"to":"2165550143"/);
  });
});

describe('on a real switch', { skip: NO_SWITCH }, () => {
  const T = 1;
  let pbx;
  let carrier;
  let desk;
  let answer;
  let left = [];
  const REQ = { user: { id: 0, role: 'customer_admin' }, headers: {}, get: () => '' };
  const busy = { status: 486, reason: 'Busy Here' };
  const pickup = { status: 200, reason: 'OK', body: sdp('127.0.0.1') };
  const tenant = () => db.prepare('SELECT * FROM tenants WHERE id = ?').get(T);
  const place = (to, more = {}) => placeCall({ req: REQ, tenant: tenant(), line: '1002', to, ...more });
  const ends = (id) => until('the call to end', () => { const c = placedCall({ req: REQ, id }); return c.state !== 'ringing' && c; }, 32_000);
  const quiet = () => until('the calls to end', () => /^0 active channels/m.test(pbx.cli('core show channels')));

  before(async () => {
    if (!db.prepare('SELECT 1 FROM tenants').get()) { migrate(); sameNumbers(db, { accounts: [1, 11] }); }
    for (const table of ['business_hours', 'holidays']) db.prepare(`DELETE FROM ${table}`).run();
    const { sipHandset } = await import('./helpers/sip-handset.js');
    carrier = await sipHandset({ port: 0, address: '127.0.0.71', reply: (m) => { left.push(m.uri); return pickup; } });
    db.prepare("UPDATE trunks SET host = '127.0.0.71', port = ? WHERE owner_id = ?").run(carrier.port, T);
    pbx = await startSwitch({
      dir,
      write: (put, { transport }) => {
        put('pjsip.conf', [transport, render.renderPjsipConf(T), render.renderTrunks()].join('\n').replaceAll('transport-wss', 'transport-udp'));
        put('extensions.conf', [render.renderDialplan(T), render.renderOutbound(), render.renderFromPstn()].join('\n').replaceAll('TrySystem(', 'NoOp('));
        for (const name of ['cdr.conf', 'cdr_manager.conf']) put(name, fs.readFileSync(path.join(import.meta.dirname, '../../deploy/asterisk', name), 'utf8'));
      },
    });
    Object.assign(process.env, { ASTERISK_DRIVER: 'ami', AMI_HOST: '127.0.0.1', AMI_PORT: String(pbx.amiPort), AMI_USER: 'portal', AMI_PASSWORD: AMI_SECRET });
    assert.equal(render.asterisk().name, 'ami');
    await render.asterisk().ready;
  });
  after(async () => {
    render.asterisk()?.client?.close();
    await pbx?.stop();
    carrier?.close();
  });
  beforeEach(() => { left = []; });

  test('nothing signed in on the line: refused before anything is sent', async () => {
    await assert.rejects(place('2125550143'), { status: 409, message: /connected right now/ });
  });

  test('picked up: the outside call goes out, and it says so', async () => {
    desk = await pbx.phone({ user: `${slugOf(T)}-p1002`, password: 'scratch-Secret-1', domain: `${slugOf(T)}.example.com`, reply: () => answer });
    answer = pickup;
    const call = await until('the portal to hear of the phone', () => place('(212) 555-0143').catch((e) => { if (e.status !== 409) throw e; }));
    assert.equal(call.state, 'ringing');
    assert.equal((await ends(call.call_id)).state, 'answered');
    await until('the call to reach the carrier', () => left.length);
    assert.match(left[0], /12125550143@/);
    pbx.cli('channel request hangup all');
    await quiet();
  });

  test('busy is busy, not a success, and the open page of whoever pressed it hears so at once', async () => {
    const { signToken } = await import('../src/middleware/auth.js');
    const { openStream, closeStreams } = await import('../src/lib/live-stream.js');
    const page = (name) => {
      const id = db.prepare("INSERT INTO users (tenant_id, email, name, role, account_kind, password_hash) VALUES (?, ?, ?, 'customer_admin', 'portal', 'x')").run(T, `${name}@example.com`, name).lastInsertRowid;
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
      const got = [];
      openStream(
        { user, tokenAudience: 'portal', headers: { authorization: `Bearer ${signToken(user, 'portal', { mfaOk: true })}` } },
        { on() {}, writeHead() {}, write: (t) => got.push(t), end() {}, destroy() {}, writableLength: 0 },
      );
      return { user, got };
    };
    const [mine, colleague] = [page('presses'), page('colleague')];
    answer = busy;
    const req = { ...REQ, user: { ...mine.user, is_staff: false } };
    const call = await placeCall({ req, tenant: tenant(), line: '1002', to: '2125550143' });
    await until('the page to hear', () => mine.got.length > 1);
    assert.deepEqual(JSON.parse(mine.got[1].split('data: ')[1]), placedCall({ req, id: call.call_id }));
    assert.equal(placedCall({ req, id: call.call_id }).state, 'busy');
    assert.equal(colleague.got.length, 1);
    assert.deepEqual(left, []);
    closeStreams();
  });

  test('rung out is not picked up; and the line is not rung twice at once', async () => {
    answer = { status: 180, reason: 'Ringing' };
    const call = await place('2125550143');
    await assert.rejects(place('2125550144'), { status: 409, message: /already being rung/ });
    assert.equal((await ends(call.call_id)).state, 'no_answer');
    assert.deepEqual(left, []);
    assert.equal(desk.cancelled.length, 1);
    await quiet();
  });

  test('911 rings nothing at all', async () => {
    const before = desk.rung.length;
    for (const n of EVERY_FORM) await assert.rejects(place(n), { status: 422 }, n);
    assert.equal(desk.rung.length, before);
    assert.deepEqual(left, []);
  });

  test('a switch that has gone away is said to have', async () => {
    render.asterisk().client.close();
    await assert.rejects(place('2125550143'), { status: 503, message: /not answering/ });
  });
});
