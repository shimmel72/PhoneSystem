import { after, before, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chatPortal, until, wait } from './helpers/chat.js';

/**
 * Who is available (services/presence.js).
 *
 * The first part is the rules, by the clock and by what the switch says. The
 * second is a portal of its own, for who may see it and who is told.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'presence-'));
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'voicemail'), FAX_DIR: path.join(dir, 'fax'),
  ASTERISK_DRIVER: 'mock', CDR_BACKFILL_FILE: 'off', AUTO_APPLY: 'off', PUSH_PROVIDER: 'simulated',
});
const { db, migrate } = await import('../src/db/index.js');
const { callWatch } = await import('../src/services/call-watch.js');
const { asterisk } = await import('../src/services/asterisk.js');
const { choose, isAtPage, onDnd, presenceFor, presenceOn, wasUsed } = await import('../src/services/presence.js');
migrate();
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const put = (table, row) => Number(db.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row)).lastInsertRowid);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe('what is shown', () => {
  let lee;
  let kim;
  let other;
  let registered = [];
  before(() => {
    put('resellers', { id: 1, name: 'R', slug: 'r' });
    // Not in service as far as the simulated switch goes, so that it makes no calls up for these lines.
    for (const [id, more] of [[1, { presence_enabled: 1 }], [2, { presence_enabled: 1 }], [3, {}]]) put('tenants', { id, reseller_id: 1, name: `T${id}`, slug: `t${id}`, sip_domain: `t${id}.example.com`, status: 'trial', ...more });
    const person = (name, tenant, line) => {
      const id = put('users', { email: `${name}@t${tenant}.example.com`, name, password_hash: 'x', role: 'customer_user', tenant_id: tenant, reseller_id: 1 });
      const ext = put('extensions', { tenant_id: tenant, number: line, display_name: name, user_id: id });
      put('devices', { tenant_id: tenant, extension_id: ext, label: 'desk', kind: 'desk_phone', sip_username: `t${tenant}-${name}`, sip_password: 'x', status: 'active' });
      return { id, tenant_id: tenant, role: 'customer_user', ext };
    };
    lee = person('lee', 1, '1001');
    kim = person('kim', 1, '1002');
    other = person('other', 2, '1001');
    asterisk().registeredExtensions = () => new Set(registered);
    mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-03-03T10:20:00Z') });
  });
  after(() => mock.timers.reset());
  beforeEach(() => {
    registered = [];
    callWatch.forget();
    db.prepare('DELETE FROM presence_status').run();
    db.prepare('UPDATE extensions SET dnd = 0').run();
    // Nobody has been at a page for a while.
    mock.timers.tick(8 * 24 * HOUR);
  });
  const pass = (ms) => mock.timers.tick(ms);
  const seen = (who, by = kim) => presenceFor(by).people.find((p) => p.user_id === who.id);
  const says = (who, by) => seen(who, by).says;
  let n = 0;
  /** A call on somebody's phone, dialled there; answers how to end it. */
  const onCall = (name, exten) => {
    const Uniqueid = `1.${++n}`;
    callWatch.event({ Event: 'Newchannel', Channel: `PJSIP/${name}-0000000${n}`, Uniqueid, Linkedid: Uniqueid, Exten: exten, ChannelStateDesc: 'Up' });
    return () => callWatch.event({ Event: 'Hangup', Uniqueid, Linkedid: Uniqueid, Channel: `PJSIP/${name}-0000000${n}` });
  };

  test('available while there is somebody at the page, away after ten minutes, offline when it is closed', () => {
    assert.equal(says(lee), 'Offline');
    wasUsed(lee);
    assert.equal(says(lee), 'Available');
    // The page is open and asks, and nobody touches it.
    for (let i = 0; i < 9; i += 1) (pass(MINUTE), presenceFor(lee));
    assert.equal(says(lee), 'Available');
    (pass(MINUTE), presenceFor(lee));
    assert.equal(says(lee), 'Away');
    wasUsed(lee);
    assert.equal(says(lee), 'Available');
    // Closed: it asks no more.
    pass(4 * MINUTE);
    assert.equal(says(lee), 'Offline');
  });

  test('last active is to the hour, and only of somebody who is gone', () => {
    wasUsed(lee);
    assert.equal(seen(lee).last_active, null);
    const at = new Date(Date.now());
    at.setUTCMinutes(0, 0, 0);
    pass(3 * HOUR);
    assert.equal(seen(lee).last_active, at.toISOString());
    registered = ['1001'];
    assert.deepEqual([says(lee), seen(lee).state], ['Phone on', 'phone']);
  });

  test('on a call comes before what they chose of being away, and do not disturb before both', () => {
    wasUsed(lee);
    choose(lee, { manual: 'away', text: '', until: null });
    assert.equal(says(lee), 'Away');
    const end = onCall('t1-lee', '1002');
    assert.equal(says(lee), 'On a call');
    choose(lee, { manual: 'dnd', text: '', until: null });
    assert.deepEqual([says(lee), seen(lee).state], ['Do not disturb, on a call', 'dnd']);
    end();
    assert.equal(says(lee), 'Do not disturb');
    choose(lee, { manual: '', text: '', until: null });
    assert.equal(says(lee), 'Available');
    assert.equal(db.prepare('SELECT count(*) AS n FROM presence_status').get().n, 0, 'nothing is kept of it');
  });

  test('a call to 911 is a call like any other, to the letter', () => {
    wasUsed(lee);
    const ordinary = onCall('t1-lee', '+12165550123');
    const one = JSON.stringify(presenceFor(kim));
    ordinary();
    for (const number of ['911', '933', '988', '711', '9911']) {
      const end = onCall('t1-lee', number);
      assert.equal(JSON.stringify(presenceFor(kim)), one, number);
      end();
    }
    assert.match(one, /"says":"On a call"/);
    assert.doesNotMatch(one, /2165550123/);
  });

  test('nobody is left on a call when the switch is lost', () => {
    onCall('t1-lee', '1002');
    assert.equal(says(lee), 'On a call');
    callWatch.forget();
    assert.equal(says(lee), 'Offline');
  });

  test('a line on do not disturb is one, and of several lines all have to be', () => {
    db.prepare('UPDATE extensions SET dnd = 1 WHERE id = ?').run(lee.ext);
    assert.equal(says(lee), 'Do not disturb');
    const second = put('extensions', { tenant_id: 1, number: '1009', display_name: 'lee 2', user_id: lee.id });
    assert.equal(says(lee), 'Offline');
    assert.deepEqual(presenceFor(lee).me.lines, [{ id: lee.ext, number: '1001', dnd: true }, { id: second, number: '1009', dnd: false }]);
    db.prepare('DELETE FROM extensions WHERE id = ?').run(second);
  });

  test('what they chose ends when they said it would', () => {
    choose(lee, { manual: 'dnd', text: '  At the\n dentist ', until: new Date(Date.now() + 30 * MINUTE).toISOString() });
    assert.deepEqual([says(lee), seen(lee).text], ['Do not disturb', 'At the dentist']);
    assert.ok(onDnd(1).has(lee.id));
    pass(31 * MINUTE);
    assert.deepEqual([seen(lee).state, seen(lee).text, seen(lee).until], ['offline', '', null]);
    assert.ok(!onDnd(1).has(lee.id));
    assert.deepEqual([presenceFor(lee).me.manual, presenceFor(lee).me.text], ['', '']);
    const said = (until) => assert.throws(() => choose(lee, { manual: 'away', text: '', until }), /still to come|within a year/);
    said(new Date(Date.now() - 1000).toISOString());
    said(new Date(Date.now() + 400 * 24 * HOUR).toISOString());
    assert.throws(() => choose(lee, { manual: '', text: 'x'.repeat(81), until: null }), /80 characters/);
  });

  test('nobody of another account is in it, nor counts as at a page here', () => {
    assert.deepEqual(presenceFor(kim).people.map((p) => p.user_id), [lee.id, kim.id]);
    assert.deepEqual(presenceFor(other).people.map((p) => p.user_id), [other.id]);
    wasUsed(lee);
    assert.ok(isAtPage(lee.id, 1));
    assert.ok(!isAtPage(lee.id, 2));
    pass(61_000);
    assert.ok(!isAtPage(lee.id, 1));
  });

  test('it goes with chat until an administrator has said', () => {
    assert.deepEqual(
      [[null, 0, 0], [null, 1, 0], [null, 1, 1], [0, 1, 1], [1, 0, 0]].map(([presence_enabled, chat_allowed, chat_enabled]) => presenceOn({ presence_enabled, chat_allowed, chat_enabled })),
      [false, false, true, false, true],
    );
    assert.deepEqual(presenceFor({ id: 99, tenant_id: 3 }), { enabled: false, user_id: 99, me: null, calls_known: false, people: [] });
  });
});

describe('the portal', () => {
  let chat;
  let ids;
  const ask = (who, method, at, body) => chat.call(`/presence${at}`, { method, token: chat.tokens[who] ?? who, body });
  const ok = async (...args) => {
    const res = await ask(...args);
    assert.equal(res.status, 200, `${args.slice(0, 3).join(' ')}: ${res.text}`);
    return res.body.data;
  };
  const of = (data, who) => data.people.find((p) => p.user_id === ids[who]);
  const told = (s, who) => s.said.filter((x) => x.event === 'presence' && x.data.people).flatMap((x) => x.data.people).filter((p) => p.user_id === ids[who]);
  before(async () => {
    chat = await chatPortal({ prefix: 'presence-', env: { AUTO_APPLY: 'off' } });
    ids = chat.ids;
    // The simulated switch makes calls up for whoever has a line.
    chat.inDb(`db.prepare('UPDATE extensions SET user_id = NULL WHERE tenant_id IN (?, ?)').run(${ids.tenant}, ${ids.elsewhere});`);
  });
  after(() => chat?.stop());

  test('is for the people on the account, on the web page', async () => {
    const routes = [['GET', ''], ['PUT', '/me', { manual: 'away' }], ['POST', '/active']];
    for (const [method, at, body] of routes) {
      for (const who of ['ann', 'pat', 'dee', 'shop']) assert.equal((await ask(who, method, at, body)).status, 200, `${who} ${method} ${at}`);
      for (const who of ['staff', 'twin', 'seller', 'eli']) assert.equal((await ask(who, method, at, body)).status, 403, `${who} ${method} ${at}`);
      assert.equal((await chat.call(`/presence${at}`, { method, body })).status, 401);
    }
    // Asking for another account by name answers one's own.
    const seen = await ok('shop', 'GET', `?tenantId=${ids.tenant}`);
    assert.ok(seen.people.some((p) => p.user_id === ids.shop) && !seen.people.some((p) => p.user_id === ids.ann));
    // `twin` has ann's number. It did not become ann.
    assert.equal(of(await ok('pat', 'GET', ''), 'ann').state, 'away');
    for (const who of ['ann', 'pat', 'dee', 'shop']) await ok(who, 'PUT', '/me', { manual: '' });
  });

  test('tells open pages of the account, and nobody else’s', async () => {
    const [pat, shop] = [await chat.listen('pat'), await chat.listen('shop')];
    await ok('dee', 'PUT', '/me', { manual: 'dnd', text: 'Writing the report', until: null });
    await until('pat to be told', () => told(pat, 'dee').some((p) => p.state === 'dnd'));
    assert.equal(told(pat, 'dee').at(-1).text, 'Writing the report');
    // A page opens, and closes again: gone only once it had time to come back.
    const bo = await chat.listen('bo');
    await until('bo to be there', () => told(pat, 'bo').at(-1)?.state === 'available');
    bo.close();
    await wait(2500);
    assert.equal(told(pat, 'bo').at(-1).state, 'available');
    await until('bo to be gone', () => told(pat, 'bo').at(-1).state === 'offline', 45_000);
    assert.ok(told(pat, 'bo').at(-1).last_active);
    assert.ok(!shop.said.some((x) => x.event === 'presence' && x.data.people?.some((p) => p.user_id !== ids.shop && [ids.ann, ids.bo, ids.pat, ids.dee, ids.eli].includes(p.user_id))));
    assert.ok(!shop.raw.includes('Writing the report'));
    await ok('dee', 'PUT', '/me', {});
    pat.close();
    shop.close();
  });

  test('says what is wrong with what somebody chose', async () => {
    for (const body of [{ manual: 'busy' }, { manual: 'away', until: 'tomorrow' }, { text: 'x'.repeat(81) }, { manual: 'dnd', until: '2020-01-01T00:00:00Z' }]) {
      const res = await ask('pat', 'PUT', '/me', body);
      assert.equal(res.status, 422, JSON.stringify(body) + res.text);
    }
  });

  test('do not disturb takes the noise out of chat, and not the message', async () => {
    const dm = await chat.ok('ann', 'POST', '/conversations', { kind: 'dm', user_ids: [ids.pat] });
    const pat = await chat.listen('pat');
    const heard = async (m) => {
      await until('the message', () => pat.chat().some((e) => e.kind === 'message' && e.message_id === m.id));
      return pat.chat().find((e) => e.kind === 'message' && e.message_id === m.id).alert;
    };
    const { last_event: from } = await chat.ok('pat', 'GET', '/me');
    assert.equal(await heard(await chat.send('ann', dm.id, 'one')), true);
    await ok('pat', 'PUT', '/me', { manual: 'dnd' });
    const quiet = await chat.send('ann', dm.id, 'two');
    assert.equal(await heard(quiet), false);
    // And for a page that asks what it missed.
    const { events, unread_total: unread } = await chat.ok('pat', 'GET', `/sync?after=${from}`);
    assert.equal(events.find((e) => e.kind === 'message' && e.message_id === quiet.id).alert, false);
    assert.equal(unread, 2);
    await ok('pat', 'PUT', '/me', { manual: '' });
    assert.equal(await heard(await chat.send('ann', dm.id, 'three')), true);
    pat.close();
  });

  test('the switch is the administrator’s, and is the one thing written down', async () => {
    const pat = await chat.listen('pat');
    assert.deepEqual(await ok('ann', 'GET', '/settings'), { enabled: true, chosen: false });
    for (const who of ['pat', 'staff', 'seller', 'twin', 'eli']) assert.equal((await ask(who, 'PUT', `/settings?tenantId=${ids.tenant}`, { enabled: false })).status, 403, who);
    assert.equal((await ask('pat', 'GET', '/settings')).status, 403);
    assert.deepEqual(await ok('staff', 'GET', `/settings?tenantId=${ids.tenant}`), { enabled: true, chosen: false });
    await ok('pat', 'PUT', '/me', { manual: 'dnd', text: 'Not in the log' });

    assert.deepEqual(await ok('ann', 'PUT', '/settings', { enabled: false }), { enabled: false, chosen: true });
    await until('pages to be told', () => pat.said.some((x) => x.event === 'presence' && x.data.again));
    assert.equal((await ok('pat', 'GET', '')).enabled, false);
    assert.equal((await ask('pat', 'PUT', '/me', { manual: 'away' })).status, 403);
    // Chat goes on, and has to know who is at the page.
    assert.equal((await ask('pat', 'POST', '/active')).status, 200);
    // Turning chat off and on does not overrule what the administrator said.
    for (const enabled of [false, true]) await chat.ok('ann', 'PUT', '/settings', { enabled });
    assert.equal((await ok('pat', 'GET', '')).enabled, false);
    await ok('ann', 'PUT', '/settings', { enabled: true });
    // On without chat.
    await chat.ok('ann', 'PUT', '/settings', { enabled: false });
    assert.equal((await ok('pat', 'GET', '')).enabled, true);

    const log = chat.inDb(`return db.prepare("SELECT action, coalesce(detail, '') AS detail FROM audit_log WHERE action LIKE 'presence%'").all();`);
    assert.deepEqual(log.map((l) => l.action), ['presence.disabled', 'presence.enabled']);
    assert.ok(!JSON.stringify(chat.inDb('return db.prepare("SELECT * FROM audit_log").all();')).includes('Not in the log'));
    pat.close();
  });

  test('nothing is written that the switch reads', () => {
    const render = `const a = await import('./src/services/asterisk.js'); const { renderQueuesConf } = await import('./src/services/queue-config.js');
      const all = () => [a.renderPjsipConf(${ids.tenant}), a.renderDialplan(${ids.tenant}), a.renderOutbound(), a.renderFromPstn(), a.renderFeatures(), a.renderVoicemailConf(), renderQueuesConf()].join('').replace(/^;.*\\d{4}-\\d\\d-\\d\\dT.*$/gm, '');
      const set = (on, manual) => { db.prepare('UPDATE tenants SET presence_enabled = ?, chat_phone_notices = ?').run(on, on); db.prepare('DELETE FROM presence_status').run();
        if (manual) for (const u of db.prepare('SELECT id, tenant_id FROM users WHERE tenant_id IS NOT NULL').all()) db.prepare("INSERT INTO presence_status (user_id, tenant_id, manual, text) VALUES (?, ?, ?, 'words')").run(u.id, u.tenant_id, manual); return all(); };
      const [off, on, away, dnd] = [set(0, ''), set(1, ''), set(1, 'away'), set(1, 'dnd')];
      return { long: off.length, same: [on, away, dnd].map((x) => x === off) };`;
    const { long, same } = chat.inDb(render);
    assert.ok(long > 5000);
    assert.deepEqual(same, [true, true, true]);
  });
});
