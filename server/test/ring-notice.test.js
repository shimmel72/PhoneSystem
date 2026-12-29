import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hubspotStandIn } from './helpers/hubspot-stand-in.js';
import { sameNumbers } from './helpers/same-numbers.js';

/**
 * Who is calling, on the open page of whoever is being rung.
 *
 * What has to hold. It is for the person whose own line rings, who switched it
 * on, and for nobody else, on whichever account and with whichever number. It
 * says at once that nothing rings any more. 911, 933, 988, 711 and a dispatcher
 * ringing back are not in it and are looked up nowhere. The switch's event is
 * over before it does anything, and whatever goes wrong with it goes wrong
 * alone: a CRM that hangs costs a name, and no time.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ring-notice-'));
const hub = await hubspotStandIn();
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'voicemail'), FAX_DIR: path.join(dir, 'fax'),
  JWT_SECRET: 'a-secret-for-this-test-only-0123456789', CDR_BACKFILL_FILE: 'off', ASTERISK_DRIVER: 'mock', PUBLIC_BASE_URL: 'https://portal.example.com', ...hub.env,
});
const { db, migrate } = await import('../src/db/index.js');
const { CallWatch } = await import('../src/services/call-watch.js');
const { RingNotices } = await import('../src/services/ring-notice.js');
const { CrmLookup } = await import('../src/services/connectors/contacts.js');
const { sealKeys } = await import('../src/services/connectors/tokens.js');
const { saveApp } = await import('../src/services/connectors/index.js');
const live = await import('../src/lib/live-stream.js');
const { signToken } = await import('../src/middleware/auth.js');

const [OURS, NEXT] = [1, 11];
migrate();
const made = sameNumbers(db, { accounts: [OURS, NEXT] });
const run = (sql, ...a) => db.prepare(sql).run(...a);
const person = (n, t = OURS) => db.prepare('SELECT user_id FROM extensions WHERE id = ?').get(made[t].line[n]).user_id;
const MAIN = '+12165550100';
const CALLER = '+13105550100';
const breath = (ms = 0) => new Promise((r) => (ms ? setTimeout(r, ms) : setImmediate(() => setImmediate(r))));

let told;
let watch;
let notices;
let serial = 0;

/** A page that is open: what the live connection writes to it. */
function openPage(userId, tenantId) {
  const user = { ...db.prepare('SELECT * FROM users WHERE id = ?').get(userId), is_staff: false };
  const res = { destroyed: false, writableLength: 0, on() {}, writeHead() {}, end() { res.destroyed = true; }, destroy() { res.destroyed = true; }, write(text) {
    const [, event, data] = /^event: (.*)\ndata: (.*)\n\n$/s.exec(text) ?? [];
    if (event && event !== 'hello') told.push({ to: `${tenantId}/${userId}`, event, data: JSON.parse(data) });
    return true;
  } };
  live.openStream({ user, tokenAudience: 'portal', headers: { authorization: `Bearer ${signToken(user, 'portal', { mfaOk: true })}` } }, res);
  return res;
}
const pages = [];

/** A call as the switch tells of it. */
function call({ from = CALLER, name = '', to = MAIN, trunk = 'PJSIP/trunk-1', tenant = OURS, on = watch } = {}) {
  const id = `17982.${(serial += 100)}`;
  const root = { Channel: `${trunk}-0000000a`, Uniqueid: id, Linkedid: id, CallerIDNum: from, CallerIDName: name, Context: `tenant-${tenant}`, Exten: to };
  const legs = {};
  const it = {
    id,
    begin: () => (on.event({ Event: 'Newchannel', ...root, ChannelStateDesc: 'Ring' }), it),
    ring: (...phones) => {
      for (const p of phones) {
        legs[p] = { Channel: `PJSIP/${p}-${(serial += 1).toString(16).padStart(8, '0')}`, Uniqueid: `17982.${serial}`, Linkedid: id };
        on.event({ Event: 'Newchannel', ...legs[p], ChannelStateDesc: 'Down', Exten: 's' });
        on.event({ Event: 'DialBegin', ...root, DestChannel: legs[p].Channel, DestUniqueid: legs[p].Uniqueid, DestLinkedid: id });
      }
      return it;
    },
    answer: (p) => on.event({ Event: 'Newstate', ...legs[p], ChannelStateDesc: 'Up' }),
    stop: (p) => on.event({ Event: 'Hangup', ...legs[p] }),
    over: () => on.event({ Event: 'Hangup', ...root }),
  };
  return it.begin();
}
const rings = (n, t = OURS) => told.filter((x) => x.event === 'ring' && x.to === `${t}/${person(n, t)}`).map((x) => x.data.ringing);
const names = () => told.filter((x) => x.event === 'ring.contact').map((x) => [x.to, x.data.contacts.map((c) => c.name)]);

before(() => {
  run("INSERT INTO dids (reseller_id, tenant_id, e164, status) VALUES (1, 1, ?, 'active')", MAIN);
  saveApp('hubspot', { enabled: true, client_id: hub.clientId, client_secret: hub.clientSecret }, 'owner');
});
after(() => {
  live.closeStreams();
  hub.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  await breath();
  for (const p of pages.splice(0)) p.destroy();
  told = [];
  watch = new CallWatch();
  notices = new RingNotices({ watch, crm: new CrmLookup() });
  notices.start();
  for (const t of ['connections', 'shared_contacts', 'emergency_calls']) run(`DELETE FROM ${t}`);
  run("UPDATE users SET ring_notice = 1, status = 'active'");
  // An ordinary person has the page where the account's administrator opened it to them.
  run("UPDATE tenants SET phi_mode = 0, status = 'active', personal_portal = 1");
  for (const k of ['got', 'next', 'contacts']) hub[k].length = 0;
  hub.access.set('good', true);
  for (const t of [OURS, NEXT]) for (const n of [1001, 1002, 1003]) pages.push(openPage(person(n, t), t));
});
const connectCrm = (tenant = OURS) =>
  run("INSERT INTO connections (tenant_id, provider, external_id, name, credential) VALUES (?, 'hubspot', '4401', 'acme', ?)", tenant, sealKeys({ access: 'good', refresh: 'r', until: Date.now() + 3_600_000 }));

describe('who is told', () => {
  test('whoever is being rung, at once, and that it is over when it is', async () => {
    const c = call({ name: 'DANA REEVES' }).ring('same-1-p1002');
    assert.deepEqual(told, [], 'not before the switch’s event is dealt with');
    await breath();
    const [[ring]] = rings(1002);
    assert.deepEqual({ ...ring, at: '' }, { call: c.id, line: '1002', number: CALLER, name: 'DANA REEVES', direction: 'inbound', via: null, at: '', contacts: [] });
    c.over();
    c.stop('same-1-p1002');
    await breath();
    assert.deepEqual(rings(1002).map((r) => r.length), [1, 0]);
    assert.ok(told.every((x) => x.to === `1/${person(1002)}`), 'and nobody else');
  });

  test('a second phone of the line, and a colleague’s, change nothing; answered, it is gone for everybody', async () => {
    const c = call().ring('same-1-p1002', 'same-1-web', 'same-1-p1001');
    await breath();
    assert.deepEqual([rings(1002).length, rings(1001).length], [1, 1]);
    c.answer('same-1-p1002');
    c.stop('same-1-web');
    c.stop('same-1-p1001');
    await breath();
    assert.deepEqual([rings(1002).at(-1), rings(1001).at(-1), rings(1003)], [[], [], []]);
  });

  test('a browser that places calls hears the same of its own person, whether or not their page does, and nothing else', async () => {
    const heard = [];
    const user = { ...db.prepare('SELECT * FROM users WHERE id = ?').get(person(1002)), is_staff: false };
    let good = true;
    const res = { destroyed: false, writableLength: 0, on() {}, writeHead() {}, end(text = '') { heard.push(text); res.destroyed = true; }, destroy() { res.destroyed = true; }, write(text) { heard.push(text); return true; } };
    live.openBrowserStream(res, { user, check: () => { if (!good) throw new Error('ended'); }, first: [{ event: 'ring', data: { ringing: [] } }] });
    pages.push(res);
    heard.length = 0;
    const said = () => heard.map((t) => [/^event: (.*)$/m.exec(t)[1], JSON.parse(/^data: (.*)$/m.exec(t)[1]).ringing?.length]);
    run('UPDATE users SET ring_notice = 0 WHERE id = ?', person(1002));
    const c = call().ring('same-1-p1002');
    await breath();
    assert.deepEqual(rings(1002), [], 'their page is told nothing');
    assert.deepEqual(said(), [['ring', 1]]);
    // Another line's calls, and whatever else is told to their pages.
    call().ring('same-1-p1001');
    assert.equal(live.publish({ tenantId: OURS, userIds: [person(1002)], event: 'click.result', data: {} }), 1);
    await breath();
    assert.deepEqual(said(), [['ring', 1]]);
    c.over();
    c.stop('same-1-p1002');
    await breath();
    assert.deepEqual(said(), [['ring', 1], ['ring', 0]]);
    // One that opens while it rings is told so, and then that it stopped.
    const d = call().ring('same-1-p1002');
    assert.equal(notices.onOpening(person(1002), OURS).length, 1);
    assert.deepEqual(notices.onOpening(person(1002), NEXT), []);
    await breath();
    d.over();
    d.stop('same-1-p1002');
    await breath();
    assert.deepEqual(said().at(-1), ['ring', 0]);
    // Its key ended: not one word more.
    good = false;
    heard.length = 0;
    call().ring('same-1-p1002');
    await breath();
    assert.ok(res.destroyed);
    assert.ok(!heard.join('').includes('event: ring'), heard.join(''));
  });

  test('a call with 911 is not told to a browser either', async () => {
    run('UPDATE users SET ring_notice = 0');
    for (const from of ['911', '+1911', '933', '988']) call({ from }).ring('same-1-p1002');
    await breath();
    assert.deepEqual(notices.now(person(1002), OURS, 'browsers'), []);
  });

  test('two callers at once, and one gives up', async () => {
    const [a, b] = [call().ring('same-1-p1002'), call({ from: '+13105550122' }).ring('same-1-p1002')];
    await breath();
    assert.equal(rings(1002).at(-1).length, 2);
    a.stop('same-1-p1002');
    await breath();
    assert.deepEqual(rings(1002).at(-1).map((r) => r.call), [b.id]);
  });

  test('the same extension on another account is somebody else', async () => {
    call({ tenant: NEXT }).ring('same-11-p1002');
    await breath();
    assert.deepEqual([rings(1002).length, rings(1002, NEXT).length], [0, 1]);
    assert.deepEqual(notices.now(person(1002, NEXT), OURS), [], 'nor by asking with another account');
  });

  test('nobody who did not switch it on, nor a login that is switched off', async () => {
    run('UPDATE users SET ring_notice = 0 WHERE id = ?', person(1002));
    run("UPDATE users SET status = 'disabled' WHERE id = ?", person(1001));
    const c = call().ring('same-1-p1002', 'same-1-p1001');
    await breath();
    c.over();
    await breath();
    assert.deepEqual(told, []);
  });

  test('a page that is opened while it rings is told by asking; the switch lost, nothing rings', async () => {
    call().ring('same-1-p1002');
    assert.equal(notices.now(person(1002), OURS).length, 1);
    await breath();
    watch.forget();
    await breath();
    assert.deepEqual([rings(1002).at(-1), notices.now(person(1002), OURS)], [[], []]);
  });

  test('switched off while it rings: the page hears that nothing rings', async () => {
    const c = call().ring('same-1-p1002');
    await breath();
    run('UPDATE users SET ring_notice = 0');
    c.over();
    c.stop('same-1-p1002');
    await breath();
    assert.deepEqual(rings(1002).at(-1), []);
  });
});

describe('911', () => {
  const just911 = (line, minutes = 10) =>
    run("INSERT INTO emergency_calls (tenant_id, uniqueid, extension, device_id, callback_number, at) VALUES (1, 'e1', ?, ?, ?, datetime('now', ?))", String(line), made[OURS].phone[line], MAIN, `-${minutes} minutes`);

  test('a call from 911, 933, 988 or 711, and the call that tells the front desk: nothing', async () => {
    connectCrm();
    for (const from of ['911', '933', '988', '711', '+1911']) call({ from }).ring('same-1-p1002');
    await breath(50);
    assert.deepEqual([told, hub.got], [[], []]);
  });

  test('a call that may be the dispatcher: nothing, and the number is asked of nobody', async () => {
    connectCrm();
    just911(1001);
    call({ to: MAIN }).ring('same-1-p1002');
    call({ to: '+12165550199' }).ring('same-1-p1001');
    await breath(50);
    assert.deepEqual([told, hub.got], [[], []]);
    // Another number, another line: that is not them.
    call({ to: '+12165550199' }).ring('same-1-p1003');
    await breath(50);
    assert.equal(rings(1003).length, 1);
  });

  test('whoever is on the phone when somebody has just called 911 is left alone, by colleagues too', async () => {
    just911(1002, 0);
    const own = call({ trunk: 'PJSIP/same-1-p1002', from: '1002', to: '911' });
    watch.event({ Event: 'Newstate', Channel: 'PJSIP/same-1-p1002-0000000a', Uniqueid: own.id, Linkedid: own.id, ChannelStateDesc: 'Up' });
    assert.equal(watch.stateOf(person(1002)).onCall, true);
    call({ trunk: 'PJSIP/same-1-p1003', from: '1003', to: '1002' }).ring('same-1-web');
    call({ to: '+12165550199' }).ring('same-1-web');
    await breath();
    assert.deepEqual(told, []);
  });
});

describe('the name', () => {
  test('from the account’s own Directory, before what the network sent; a colleague by their line', async () => {
    run("INSERT INTO shared_contacts (tenant_id, name, number) VALUES (1, 'Dana at Acme', '3105550100'), (11, 'Not ours', '13105550122')");
    call({ name: 'D REEVES' }).ring('same-1-p1002');
    call({ from: '+13105550122' }).ring('same-1-p1002');
    call({ trunk: 'PJSIP/same-1-p1003', from: '1003', to: '1002' }).ring('same-1-p1002');
    await breath();
    assert.deepEqual(rings(1002).at(-1).map((r) => [r.name, r.direction]), [['Dana at Acme', 'inbound'], ['', 'inbound'], ['Line 1003', 'internal']]);
  });

  test('from HubSpot, after the number and once for a whole group, and only for the account that connected it', async () => {
    connectCrm();
    hub.contact({ firstname: 'Dana', lastname: 'Reeves', company: 'Acme', phone: '(310) 555-0100' });
    call().ring('same-1-p1001', 'same-1-p1002', 'same-1-p1003');
    call({ tenant: NEXT }).ring('same-11-p1002');
    await breath();
    assert.equal(told.filter((x) => x.event === 'ring').length, 4, 'the number is there before the name');
    assert.deepEqual(names(), []);
    await breath(150);
    assert.deepEqual(names().map(([to]) => to).sort(), [1001, 1002, 1003].map((n) => `1/${person(n)}`).sort());
    const { contacts: [dana] } = told.find((x) => x.event === 'ring.contact').data;
    assert.deepEqual({ ...dana, link: '' }, { name: 'Dana Reeves', company: 'Acme', link: '', service: 'HubSpot' });
    assert.match(dana.link, /^https:\/\/app\.hubspot\.com\/contacts\/4401\/record\/0-1\/\d+$/);
    assert.equal(hub.got.length, 1);
    // The next time it is known at once, for ten minutes.
    call().ring('same-1-p1002');
    await breath();
    assert.equal(rings(1002).at(-1).at(-1).contacts[0].name, 'Dana Reeves');
    assert.equal(hub.got.length, 1);
  });

  test('nothing is asked where nobody has a page open, where the number is hidden, or for a colleague', async () => {
    connectCrm();
    for (const p of pages.splice(0)) p.destroy();
    live.publish({ tenantId: OURS, userIds: [1001, 1002, 1003].map((n) => person(n)), event: 'nothing' });
    call({ from: '+13105550144' }).ring('same-1-p1002');
    pages.push(openPage(person(1001), OURS));
    call({ from: 'anonymous' }).ring('same-1-p1001');
    call({ from: MAIN }).ring('same-1-p1001');
    call({ trunk: 'PJSIP/same-1-p1003', from: '1003', to: '1001' }).ring('same-1-p1001');
    await breath(50);
    assert.equal(rings(1001).at(-1).length, 3);
    assert.deepEqual(hub.got, []);
  });

  test('an account that holds health information asks nobody, and is told the number', async () => {
    connectCrm();
    run('UPDATE tenants SET phi_mode = 1 WHERE id = 1');
    call({ from: '+13105550155' }).ring('same-1-p1002');
    await breath(50);
    assert.deepEqual([rings(1002).length, hub.got], [1, []]);
  });

  test('HubSpot that hangs, refuses or is slow: the number stays, no name, and a call answered meanwhile gets none late', async () => {
    connectCrm();
    hub.contact({ firstname: 'Late', phone: '+13105550166' });
    hub.next.push({ on: /search/, wait: 300 });
    const c = call({ from: '+13105550166' }).ring('same-1-p1002');
    await breath(50);
    c.answer('same-1-p1002');
    hub.next.push({ on: /search/, status: 429 });
    call({ from: '+13105550167' }).ring('same-1-p1003');
    await breath(500);
    assert.deepEqual(names(), []);
    assert.equal(rings(1003).at(-1).length, 1);
    hub.next.push({ on: /search/, wait: 4000 });
    const began = Date.now();
    assert.deepEqual(await new CrmLookup().find(OURS, '+13105550168'), []);
    assert.ok(Date.now() - began < 3000);
  });
});

test('whatever goes wrong with it goes wrong alone', async () => {
  const own = new CallWatch();
  const broken = new RingNotices({ watch: own, tell: () => { throw new Error('no'); } });
  broken.start();
  const other = [];
  own.onChange((id, s) => other.push(s.ringing.length));
  const c = call({ on: own }).ring('same-1-p1002');
  await breath();
  c.over();
  c.stop('same-1-p1002');
  await breath();
  assert.deepEqual(other, [1, 0]);
});
