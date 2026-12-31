import { after, afterEach, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { sameNumbers, slugOf } from './helpers/same-numbers.js';
import { AMI_SECRET, NO_SWITCH, startSwitch, until } from './helpers/real-switch.js';
import { sdp, sipHandset } from './helpers/sip-handset.js';
import { microsoftStandIn } from './helpers/microsoft-stand-in.js';
import { challengeFor } from '../src/lib/oidc.js';

/**
 * Microsoft Teams with a real switch (docs/teams.md): the tab's key places a
 * call through the click to call every browser uses, and nothing else; and
 * "In a call" is shown in Teams for an ordinary call and never for one with
 * 911, 988 or 711, or a dispatcher calling back. What the switch reads is the
 * same letter for letter with Teams set up as without.
 *
 * Every call that leaves goes to a pretend carrier on this machine, and every
 * request for Microsoft to a stand-in for it on this machine.
 */

const ms = await microsoftStandIn();

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teams-switch-'));
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'spool', 'voicemail'), FAX_DIR: path.join(dir, 'fax'),
  CDR_BACKFILL_FILE: 'off', MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'outbox'), AUTO_APPLY: 'off', PUSH_PROVIDER: 'simulated', SWITCH_TIMEZONE: '',
  PUBLIC_BASE_URL: 'https://portal.example.com', ...ms.env,
});
for (const name of ['OUTBOUND_DIAL_FORMAT', 'DIAL_988_AS', 'DIAL_711_AS']) delete process.env[name];

const { db, migrate } = await import('../src/db/index.js');
const render = await import('../src/services/asterisk.js');
const { renderQueuesConf } = await import('../src/services/queue-config.js');
const { clickRouter } = await import('../src/routes/click.js');
const { errorHandler } = await import('../src/lib/http.js');
const { makeCode } = await import('../src/lib/calling-browsers.js');
const services = await import('../src/services/connectors/index.js');
const { saveApp } = services;
const { startTeamsPresence } = await import('../src/services/connectors/microsoft.js');

const T = 1;
const CARRIER = '127.0.0.71';
migrate();
const made = sameNumbers(db, { accounts: [T], trunkHost: () => CARRIER })[T];
for (const table of ['business_hours', 'holidays', 'spam_settings', 'call_blocks']) db.prepare(`DELETE FROM ${table}`).run();
db.prepare("UPDATE recording_settings SET mode = 'off'").run();
const holder = (n) => db.prepare('SELECT user_id FROM extensions WHERE number = ?').get(String(n)).user_id;
const files = () => [render.renderPjsipConf(T), render.renderDialplan(T), render.renderOutbound(), render.renderFromPstn(), render.renderTrunks(), renderQueuesConf()].join('\n').replace(/^;.*\d{4}-\d\d-\d\dT.*$/gm, '');

// The desk phone, which has an address of its own for 911, is Dana's.
const dana = Number(db.prepare("INSERT INTO users (email, name, password_hash, role, reseller_id, tenant_id) VALUES ('dana@same-1.example.com', 'Dana', 'x', 'customer_user', 1, ?)").run(T).lastInsertRowid);
db.prepare("UPDATE extensions SET user_id = ? WHERE number = '1004'").run(dana);
const DIRECT = '+12125552004';
db.prepare("INSERT INTO dids (reseller_id, tenant_id, e164, destination_type, destination_id) VALUES (1, ?, ?, 'extension', ?)").run(T, DIRECT, made.line[1004]);
const DANA_THERE = '77777777-7777-4777-8777-777777777777';
ms.people(ms.tenant, [{ id: DANA_THERE, displayName: 'Dana', mail: 'dana@same-1.example.com' }]);

after(() => {
  ms.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the Teams tab, on a real switch', { skip: NO_SWITCH }, () => {
  let pbx;
  let carrier;
  let site;
  let server;
  let key;
  let left = [];
  let without;
  const yes = (address = '127.0.0.1') => ({ status: 200, reason: 'OK', body: sdp(address) });
  const ask = async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(`${site}/api/click${p}`, { method, headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const quiet = async () => {
    pbx.cli('channel request hangup all');
    await until('everything to end', () => /^0 active channels/m.test(pbx.cli('core show channels')));
  };

  before(async () => {
    db.prepare('UPDATE tenants SET browser_calling = 1 WHERE id = ?').run(T);
    carrier = await sipHandset({ port: 0, address: CARRIER, reply: (m) => { left.push(m.uri); return yes(CARRIER); } });
    db.prepare('UPDATE trunks SET port = ?').run(carrier.port);
    without = files();
    // The owner registers the portal at Microsoft.
    const owner = db.prepare("INSERT INTO users (email, name, password_hash, role) VALUES ('owner@platform.example.com', 'Owner', 'x', 'super_admin')").run().lastInsertRowid;
    saveApp('microsoft', { enabled: true, client_id: ms.clientId, client_secret: ms.clientSecret }, owner);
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

    // The portal's own route for browsers, which is all the tab talks to.
    const app = express();
    app.use(express.json());
    app.use('/api/click', clickRouter);
    app.use(errorHandler);
    server = app.listen(0, '127.0.0.1');
    await new Promise((done) => server.once('listening', done));
    site = `http://127.0.0.1:${server.address().port}`;

    const { code } = makeCode({ id: holder(1002) }, 'test');
    const res = await fetch(`${site}/api/click/connect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: 'Microsoft Teams' }) });
    assert.equal(res.status, 201);
    key = (await res.json()).data.token;
  });
  after(async () => {
    server?.close();
    render.asterisk()?.client?.close();
    await pbx?.stop();
    carrier?.close();
  });
  afterEach(() => { left = []; });

  test('what the switch reads is the same with Teams set up, and a tab connected, as without', () => {
    assert.ok(key);
    assert.equal(files(), without);
  });

  test('a number typed in the tab rings the person’s own phone, and is called when they pick it up', async () => {
    const desk = await pbx.phone({ user: `${slugOf(T)}-p1002`, password: 'scratch-Secret-1', domain: `${slugOf(T)}.example.com`, reply: () => yes() });
    const placed = await until('the portal to hear of the phone', async () => {
      const r = await ask('/call', { method: 'POST', body: { to: '(212) 555-0143' } });
      return r.status === 409 ? false : r;
    });
    assert.equal(placed.status, 200, JSON.stringify(placed.body));
    assert.equal(placed.body.data.state, 'ringing');
    await until('the call to be answered', async () => (await ask(`/call/${placed.body.data.call_id}`)).body.data.state === 'answered');
    await until('the call to reach the carrier', () => left.length);
    assert.match(left[0], /12125550143@/);
    assert.equal(desk.rung.length, 1);
    await quiet();
  });

  describe('"In a call" in Teams', () => {
    let stop;
    let desk;
    const shown = () => ms.shownFor(ms.tenant, DANA_THERE);
    const sets = () => ms.asks(/setPresence$/).length;
    const onCall = () => until('the switch to say Dana is on a call', () => callWatch.stateOf(dana).onCall);
    const settle = () => new Promise((done) => { setTimeout(done, 2500); });
    let callWatch;
    before(async () => {
      ({ callWatch } = await import('../src/services/call-watch.js'));
      const p = services.PROVIDERS.microsoft;
      // As the way back does it since the sign-in proves the organization: with the code and its proof key.
      const verifier = 'v'.repeat(48);
      const redirectUri = 'https://portal.example.com/api/connectors/callback';
      const url = new URL(p.authorizeUrl({ clientId: ms.clientId, redirectUri, state: 's', challenge: challengeFor(verifier) }));
      const query = Object.fromEntries(new URL((await fetch(url, { redirect: 'manual' })).headers.get('location')).searchParams);
      const place = await p.redeem({ ...services.appFor('microsoft'), redirectUri, query, code: query.code, verifier });
      const { connection } = services.connect({ tenantId: T, provider: 'microsoft', ...place, by: 'boss' });
      db.prepare('UPDATE connections SET settings = ? WHERE id = ?').run(JSON.stringify({ events: [], lines: null, presence: true }), connection.id);
      stop = startTeamsPresence({ every: 1000 });
      desk = await pbx.phone({ user: `${slugOf(T)}-desk`, password: 'scratch-Secret-1', domain: `${slugOf(T)}.example.com`, reply: () => yes() });
    });
    after(() => stop?.());
    afterEach(async () => {
      await quiet();
      await until('it to be cleared', () => !shown());
      db.prepare('DELETE FROM emergency_calls').run();
      ms.got.length = 0;
    });

    test('what the switch reads is still the same, with it connected and on', () => {
      assert.equal(files(), without);
    });

    test('an ordinary call is shown, and hanging up clears it', async () => {
      const { status, call } = await desk.dial('+12165550123');
      assert.equal(status, 200);
      await until('Teams to be told', () => shown());
      assert.deepEqual([shown().availability, shown().activity], ['Busy', 'InACall']);
      await call.bye();
      await until('it to be cleared', () => !shown());
      assert.equal(ms.asks(/clearPresence$/).length, 1);
    });

    for (const number of ['911', '988', '711']) {
      test(`a call to ${number} is never shown`, async () => {
        const { status, call } = await desk.dial(number);
        assert.equal(status, 200, number);
        await onCall();
        await settle();
        assert.equal(sets(), 0, number);
        assert.equal(shown(), null);
        await call.bye();
      });
    }

    test('a call from 711 relay is never shown', async () => {
      const relay = await pbx.sip({ address: CARRIER, user: '711' });
      const { status, call } = await relay.dial(DIRECT);
      assert.equal(status, 200);
      await onCall();
      await settle();
      assert.equal(sets(), 0);
      await call.bye();
    });

    test('the dispatcher calling back after a 911 call, from any number, is never shown', async () => {
      db.prepare("INSERT INTO emergency_calls (tenant_id, kind, endpoint, device_id, caller_id, at) VALUES (?, '911', ?, (SELECT id FROM devices WHERE sip_username = ?), ?, datetime('now', '-3 minutes'))")
        .run(T, `${slugOf(T)}-desk`, `${slugOf(T)}-desk`, DIRECT);
      const back = await pbx.sip({ address: CARRIER, user: '+13105550911' });
      const { status, call } = await back.dial(DIRECT);
      assert.equal(status, 200);
      await onCall();
      await settle();
      assert.equal(sets(), 0);
      await call.bye();
    });
  });

  test('911, 933, 988 and 711 ring nothing, however they are written', async () => {
    const desk = await pbx.phone({ user: `${slugOf(T)}-p1002`, password: 'scratch-Secret-1', domain: `${slugOf(T)}.example.com`, reply: () => yes() });
    const rung = desk.rung.length;
    for (const to of ['911', '+1 911', '1-911', '9911', '933', '988', '+1 (988)', '711', '112', '*67 911']) {
      const r = await ask('/call', { method: 'POST', body: { to } });
      assert.equal(r.status, 422, to);
    }
    await new Promise((done) => { setTimeout(done, 500); });
    assert.equal(desk.rung.length, rung);
    assert.deepEqual(left, []);
    assert.match(pbx.cli('core show channels'), /^0 active channels/m);
  });
});
