import { after, afterEach, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sameNumbers, slugOf } from './helpers/same-numbers.js';
import { AMI_SECRET, NO_SWITCH, startSwitch, until } from './helpers/real-switch.js';
import { sdp, sipHandset } from './helpers/sip-handset.js';

/**
 * Who is available, with a real switch saying who is on a call; and that
 * somebody who chose do not disturb is reached by everybody who could reach
 * them before, a 911 dispatcher ringing back above all.
 *
 * Every call that leaves goes to a pretend carrier on this machine.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'presence-switch-'));
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'spool', 'voicemail'), FAX_DIR: path.join(dir, 'fax'),
  CDR_BACKFILL_FILE: 'off', MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'outbox'), AUTO_APPLY: 'off', PUSH_PROVIDER: 'simulated', SWITCH_TIMEZONE: '',
});
for (const name of ['OUTBOUND_DIAL_FORMAT', 'DIAL_988_AS', 'DIAL_711_AS']) delete process.env[name];

const { db, migrate } = await import('../src/db/index.js');
const render = await import('../src/services/asterisk.js');
const { renderQueuesConf } = await import('../src/services/queue-config.js');
const { choose, presenceFor } = await import('../src/services/presence.js');

const T = 1;
const CARRIER = '127.0.0.71';
migrate();
const made = sameNumbers(db, { accounts: [T], trunkHost: () => CARRIER })[T];
for (const table of ['business_hours', 'holidays', 'spam_settings', 'call_blocks']) db.prepare(`DELETE FROM ${table}`).run();
db.prepare("UPDATE recording_settings SET mode = 'off'").run();
db.prepare('UPDATE tenants SET presence_enabled = 1').run();
const holder = (n) => db.prepare('SELECT user_id FROM extensions WHERE number = ?').get(String(n)).user_id;
// The desk phone, which has an address of its own for 911, is Dana's.
const dana = Number(db.prepare("INSERT INTO users (email, name, password_hash, role, reseller_id, tenant_id) VALUES ('dana@same-1.example.com', 'Dana', 'x', 'customer_user', 1, ?)").run(T).lastInsertRowid);
db.prepare("UPDATE extensions SET user_id = ? WHERE number = '1004'").run(dana);
const DIRECT = '+12125552004';
db.prepare("INSERT INTO dids (reseller_id, tenant_id, e164, destination_type, destination_id) VALUES (1, ?, ?, 'extension', ?)").run(T, DIRECT, made.line[1004]);

after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('who is available, on a real switch', { skip: NO_SWITCH }, () => {
  let pbx;
  let carrier;
  const sets = {};
  const yes = (address = '127.0.0.1') => ({ status: 200, reason: 'OK', body: sdp(address) });
  const rings = { status: 180, reason: 'Ringing' };
  const phone = async (name, reply = rings) => {
    const set = (sets[name] ??= { says: reply, ready: pbx.phone({ user: `${slugOf(T)}-${name}`, password: 'scratch-Secret-1', domain: `${slugOf(T)}.example.com`, reply: () => sets[name].says }) });
    set.says = reply;
    return set.ready;
  };
  const viewer = { id: holder(1001), tenant_id: T };
  const person = (id) => ({ id, tenant_id: T });
  const shown = (id) => presenceFor(viewer).people.find((p) => p.user_id === id);
  const clear = async () => {
    if (!pbx) return;
    pbx.cli('channel request hangup all');
    await until('everything to end', () => /^0 active channels/m.test(pbx.cli('core show channels')));
  };
  const files = () => [render.renderPjsipConf(T), render.renderDialplan(T), render.renderOutbound(), render.renderFromPstn(), renderQueuesConf()].join('\n').replace(/^;.*\d{4}-\d\d-\d\dT.*$/gm, '');

  before(async () => {
    carrier = await sipHandset({ port: 0, address: CARRIER, reply: () => yes(CARRIER) });
    db.prepare('UPDATE trunks SET port = ?').run(carrier.port);
    pbx = await startSwitch({
      dir,
      write: (put, { transport }) => {
        put('pjsip.conf', [transport, render.renderPjsipConf(T), render.renderTrunks()].join('\n').replaceAll('transport-wss', 'transport-udp'));
        put('extensions.conf', [render.renderDialplan(T), render.renderOutbound(), render.renderFromPstn()].join('\n').replaceAll('TrySystem(', 'NoOp('));
        put('queues.conf', renderQueuesConf());
        put('voicemail.conf', render.renderVoicemailConf());
        put('res_parking.conf', render.renderParkingConf());
      },
    });
    Object.assign(process.env, { ASTERISK_DRIVER: 'ami', AMI_HOST: '127.0.0.1', AMI_PORT: String(pbx.amiPort), AMI_USER: 'portal', AMI_PASSWORD: AMI_SECRET });
    await render.asterisk().ready;
    await until('the switch to be heard', () => presenceFor(viewer).calls_known);
  });
  after(async () => {
    render.asterisk().client.close();
    await pbx?.stop();
    carrier?.close();
  });
  afterEach(async () => {
    await clear();
    db.prepare('DELETE FROM presence_status').run();
  });

  test('a phone that signs in is on, and a call on it is a call', async () => {
    const id = holder(1003);
    assert.equal(shown(id).says, 'Offline');
    await phone('p1003', yes());
    await until('the phone to be seen', () => shown(id).says === 'Phone on');
    const desk = await phone('desk', yes());
    const { status, call } = await desk.dial('1003');
    assert.equal(status, 200);
    await until('both to be on a call', () => [id, dana].every((who) => shown(who).says === 'On a call'));
    await call.bye();
    await until('both to be free', () => [id, dana].every((who) => shown(who).says === 'Phone on'));
  });

  test('a call to 911 looks like a call to anybody', async () => {
    const desk = await phone('desk', yes());
    const during = [];
    for (const number of ['+12165550123', '911', '988']) {
      const { status, call } = await desk.dial(number);
      assert.equal(status, 200, number);
      await until('them to be on a call', () => shown(dana).state === 'on_call');
      during.push(JSON.stringify(presenceFor(viewer)));
      await call.bye();
      await until('it to end', () => shown(dana).state === 'phone');
    }
    assert.equal(during[1], during[0]);
    assert.equal(during[2], during[0]);
  });

  test('somebody who chose do not disturb calls 911, and the dispatcher and everybody else gets through to them', async () => {
    const before = files();
    choose(person(dana), { manual: 'dnd', text: 'Do not call', until: null });
    // Not a letter of what the switch reads is another for it, so it has nothing to be told.
    assert.equal(files(), before);
    const desk = await phone('desk', yes());
    // Choosing it is not calling anybody off.
    const colleague = await (await phone('p1003', yes())).dial('1004');
    assert.equal(colleague.status, 200);
    await until('it to say so', () => shown(dana).says === 'Do not disturb, on a call');
    await colleague.call.bye();

    const { status, call } = await desk.dial('911');
    assert.equal(status, 200);
    await until('911 to be up', () => shown(dana).says === 'Do not disturb, on a call');
    await call.bye();
    await clear();
    const rung = desk.rung.length;
    const back = await (await pbx.sip({ address: CARRIER, user: '+13105550911' })).dial(DIRECT);
    assert.equal(back.status, 200);
    assert.equal(desk.rung.length, rung + 1, 'the phone rang for the dispatcher');
    await until('them to be talking', () => shown(dana).says === 'Do not disturb, on a call');
  });

  test('nobody stays on a call on the word of a switch that is not heard', async () => {
    const desk = await phone('desk', yes());
    assert.equal((await desk.dial('+12165550123')).status, 200);
    await until('them to be on a call', () => shown(dana).state === 'on_call');
    await pbx.stop();
    pbx = null;
    await until('the switch to be lost', () => !presenceFor(viewer).calls_known);
    assert.ok(presenceFor(viewer).people.every((p) => !/call/.test(p.says)));
  });
});
