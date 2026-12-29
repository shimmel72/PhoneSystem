import { after, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sameNumbers } from './helpers/same-numbers.js';

/**
 * Who is ringing and who is on a call, told from the switch's events in the
 * order a real one sent them (call-watch-switch.test.js has the switch itself),
 * and what is hard to bring about on one: events that never come, a database
 * that is busy, a connection lost at the wrong moment.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'call-watch-unit-'));
Object.assign(process.env, { DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'voicemail'), FAX_DIR: path.join(dir, 'fax'), CDR_BACKFILL_FILE: 'off', PUSH_PROVIDER: 'simulated', ASTERISK_DRIVER: 'mock' });
const { db, migrate } = await import('../src/db/index.js');
const { CallWatch, callWatch } = await import('../src/services/call-watch.js');
const { AmiDriver, asterisk } = await import('../src/services/asterisk.js');

const [OURS, NEXT] = [1, 11];
migrate();
const made = sameNumbers(db, { accounts: [OURS, NEXT] });
const person = (n, t = OURS) => db.prepare('SELECT user_id FROM extensions WHERE id = ?').get(made[t].line[n]).user_id;
after(() => fs.rmSync(dir, { recursive: true, force: true }));

let clock;
let watch;
let seen;
let serial = 0;
beforeEach(() => {
  clock = Date.parse('2026-12-27T10:00:00Z');
  watch = new CallWatch({ now: () => clock });
  seen = [];
  watch.onChange((id, s) => seen.push([id, (s.ringing.length ? 'R' : '') + (s.onCall ? 'C' : '') || '-']));
});
const story = (id) => seen.filter(([who]) => who === id).map(([, s]) => s).join(' ');

/** A call in the words of the switch. Everything answers the lines that missed it. */
const call = (from = 'PJSIP/trunk-1', { on = watch, id = `17982.${(serial += 100)}`, number = '+13305550199', name = 'Pat', exten = '600' } = {}) => {
  const channels = {};
  const root = { Channel: `${from}-0000000a`, Uniqueid: id, Linkedid: id, CallerIDNum: number, CallerIDName: name, Context: 'tenant-1', Exten: exten };
  const it = {
    id,
    said: [],
    say: (Event, more) => it.said.push(...on.event({ Event, ...more })),
    begin: () => it.say('Newchannel', { ...root, ChannelStateDesc: 'Ring' }),
    make: (phone, tech = 'PJSIP/') => {
      channels[phone] = { Channel: `${tech}${phone}-${(serial += 1).toString(16).padStart(8, '0')}`, Uniqueid: `17982.${serial}`, Linkedid: id };
      it.say('Newchannel', { ...channels[phone], ChannelStateDesc: 'Down', Exten: 's' });
    },
    dial: (phone, by = root) => it.say('DialBegin', { ...root, ...by, DestChannel: channels[phone].Channel, DestUniqueid: channels[phone].Uniqueid, DestLinkedid: channels[phone].Linkedid }),
    ring: (...phones) => { phones.forEach((p) => it.make(p)); phones.forEach((p) => it.dial(p)); },
    up: (phone) => it.say('Newstate', { ...channels[phone], ChannelStateDesc: 'Up' }),
    end: (phone, DialStatus = 'CANCEL', by = root) => it.say('DialEnd', { ...root, ...by, DestChannel: channels[phone].Channel, DestUniqueid: channels[phone].Uniqueid, DestLinkedid: channels[phone].Linkedid, DialStatus }),
    gone: (phone) => it.say('Hangup', channels[phone]),
    over: () => it.say('Hangup', root),
    channels,
    root,
  };
  it.begin();
  return it;
};
const missedBy = (c) => c.said.map((m) => m.line).sort();
const nothing = () => assert.deepEqual(watch.peopleBusy(), []);

describe('one call, however many phones and events', () => {
  test('a second phone of a line, and a second word that it stopped, change nothing', () => {
    const c = call();
    c.ring('same-1-p1002', 'same-1-web', 'same-1-p1001');
    assert.equal(watch.stateOf(person(1002)).ringing.length, 1);
    assert.deepEqual(watch.stateOf(person(1002)).ringing[0], {
      call: c.id, lineId: made[OURS].line[1002], line: '1002', fromNumber: '+13305550199', fromName: 'Pat', to: '600', direction: 'inbound', via: { kind: 'ring_group', name: 'Sales' }, at: '2026-12-27T10:00:00.000Z',
    });
    c.end('same-1-web');
    assert.equal(watch.stateOf(person(1002)).ringing.length, 1, 'the other one still rings');
    c.end('same-1-p1002');
    c.end('same-1-p1002'); // a queue says so twice
    c.gone('same-1-p1002');
    c.gone('same-1-web');
    assert.equal(story(person(1002)), 'R -');
    c.end('same-1-p1001', 'BUSY');
    c.gone('same-1-p1001');
    c.over();
    assert.deepEqual(missedBy(c), ['1001', '1002']);
    assert.equal(c.said[0].tenantId, OURS);
    nothing();
  });

  test('an app whose leg starts to ring as the desk phone is answered', () => {
    // The order a real switch sent it in: the leg was on its way before the answer.
    const c = call();
    c.make('same-1-p1001');
    c.make('10@mobleg-1', 'Local/');
    c.dial('same-1-p1001');
    c.up('same-1-p1001');
    c.end('same-1-p1001', 'ANSWER');
    c.make('same-1-app');
    c.dial('same-1-app', c.channels['10@mobleg-1']);
    c.end('same-1-app', 'CANCEL', c.channels['10@mobleg-1']);
    c.gone('10@mobleg-1');
    c.gone('same-1-app');
    c.gone('same-1-p1001');
    c.over();
    assert.equal(story(person(1001)), 'R C -');
    assert.deepEqual(missedBy(c), []);
    nothing();
  });

  test('declined on the app, answered at the desk a moment later', () => {
    const c = call();
    c.make('same-1-p1001');
    c.make('10@mobleg-1', 'Local/');
    c.make('same-1-app');
    c.dial('same-1-p1001');
    c.dial('same-1-app', c.channels['10@mobleg-1']);
    c.end('same-1-app', 'BUSY', c.channels['10@mobleg-1']);
    c.gone('same-1-app');
    c.gone('10@mobleg-1');
    assert.deepEqual(c.said, [], 'the caller is still there');
    c.up('same-1-p1001');
    c.end('same-1-p1001', 'ANSWER');
    c.gone('same-1-p1001');
    c.over();
    assert.deepEqual(missedBy(c), []);
  });

  test('picked up in the instant the caller gave up is not missed by the others', () => {
    const c = call();
    c.ring('same-1-p1002', 'same-1-p1001');
    c.up('same-1-p1002');
    c.end('same-1-p1002', 'CANCEL');
    c.end('same-1-p1001');
    c.over();
    assert.deepEqual(missedBy(c), []);
  });

  test('answered by a robot is not answered by anybody; by their mobile it is', () => {
    for (const [by, missed] of [['ai-agent', ['1002']], ['trunk-1', []]]) {
      const c = call();
      c.ring('same-1-p1002');
      c.end('same-1-p1002', 'NOANSWER');
      c.gone('same-1-p1002');
      c.ring(by);
      c.up(by);
      c.end(by, 'ANSWER');
      c.gone(by);
      c.over();
      assert.deepEqual(missedBy(c), missed, by);
    }
  });

  test('rung over and over by a queue, they are told once', () => {
    const c = call('PJSIP/trunk-1', { exten: '710' });
    for (let i = 0; i < 3; i++) {
      c.ring('same-1-p1002');
      c.end('same-1-p1002', 'NOANSWER');
      c.gone('same-1-p1002');
      clock += 10_000;
    }
    c.over();
    assert.equal(story(person(1002)), 'R - R - R -');
    assert.deepEqual(missedBy(c), ['1002']);
    assert.equal(c.said[0].at, '2026-12-27T10:00:20.000Z');
  });

  test('two calls that become one keep one number and lose nobody', () => {
    const c = call();
    c.ring('same-1-p1002');
    c.up('same-1-p1002');
    c.end('same-1-p1002', 'ANSWER');
    // 1001 rings 1003 on a call of their own and is then joined to the first.
    const d = call('PJSIP/same-1-p1001', { number: '1001', exten: '1003' });
    d.ring('same-1-p1003');
    d.say('Newstate', { ...d.root, Linkedid: c.id, ChannelStateDesc: 'Up' });
    assert.equal(watch.linkedidOf(d.id), c.id);
    assert.equal(watch.stateOf(person(1003)).ringing.length, 1);
    d.end('same-1-p1003');
    c.gone('same-1-p1002');
    c.over();
    assert.equal(watch.stateOf(person(1001)).onCall, true);
    d.over();
    d.gone('same-1-p1003');
    assert.deepEqual([missedBy(c), missedBy(d)], [[], []]);
    nothing();
  });
});

describe('who it is about', () => {
  test('the same extension of another account is somebody else', () => {
    const c = call();
    c.ring('same-1-p1002');
    assert.equal(watch.stateOf(person(1002, NEXT)).ringing.length, 0);
    assert.deepEqual(watch.peopleBusy(), [person(1002)]);
    c.over();
  });

  test('a shared phone is whoever is signed in to it, and the portal test phone is nobody', () => {
    const desk = made[OURS].phone.desk;
    db.prepare('UPDATE devices SET hotdesk_extension_id = ? WHERE id = ?').run(made[OURS].line[1002], desk);
    const c = call();
    c.ring('same-1-desk', 'same-1-test');
    assert.deepEqual(watch.peopleBusy(), [person(1002)]);
    c.up('same-1-test');
    assert.equal(watch.stateOf(person(1003)).onCall, false);
    c.gone('same-1-desk');
    c.gone('same-1-test');
    c.over();
    db.prepare('UPDATE devices SET hotdesk_extension_id = NULL WHERE id = ?').run(desk);
    nothing();
  });

  test('a line held by nobody can still miss a call', () => {
    const c = call();
    c.ring('same-1-desk');
    nothing();
    c.over();
    assert.deepEqual(missedBy(c), ['1004']);
  });

  test('a call to or from 911, 988 or 711 shows nobody ringing; one from extension 1911 does', () => {
    for (const number of ['911', '+1911', '9911', '933', '988', '+988', '711']) {
      const c = call('PJSIP/trunk-1', { number, name: '' });
      c.ring('same-1-p1002');
      nothing();
      c.over();
      // But a dispatcher ringing back is a call they need to know they missed.
      assert.deepEqual(missedBy(c), ['1002'], number);
      const d = call('PJSIP/same-1-p1001', { number: '1001', exten: number });
      d.say('Newstate', { ...d.root, ChannelStateDesc: 'Up' });
      assert.equal(watch.stateOf(person(1001)).onCall, true, number);
      d.over();
    }
    const c = call('PJSIP/same-11-p1001', { number: '1911' });
    c.ring('same-1-p1002');
    assert.equal(watch.stateOf(person(1002)).ringing.length, 1);
    c.over();
  });

  test('nobody is calling a phone the portal rings by itself', () => {
    const c = call('PJSIP/same-1-p1002');
    c.say('DialBegin', { DestChannel: c.root.Channel, DestUniqueid: c.id, DestLinkedid: c.id });
    c.say('DialEnd', { DestChannel: c.root.Channel, DestUniqueid: c.id, DestLinkedid: c.id, DialStatus: 'ANSWER' });
    nothing();
    c.over();
  });
});

describe('when the switch is not all there', () => {
  test('taken up in the middle: who is on a call and who rings is right, and what came before is not claimed', () => {
    const row = (Channel, Uniqueid, ChannelStateDesc, more) => ({ Event: 'CoreShowChannel', Channel, Uniqueid, Linkedid: '5.1', ChannelStateDesc, ...more });
    watch.event({ Event: 'Newchannel', Channel: 'PJSIP/same-1-p1001-0000000f', Uniqueid: '5.9', Linkedid: '5.9' });
    watch.event({ Event: 'Hangup', Channel: 'PJSIP/same-1-p1001-0000000f', Uniqueid: '5.9', Linkedid: '5.9' });
    watch.prime([
      row('PJSIP/same-1-p1002-00000002', '5.2', 'Ringing', { ConnectedLineNum: '+13305550199', ConnectedLineName: 'Pat' }),
      row('PJSIP/same-1-p1003-00000003', '5.3', 'Up'),
      row('PJSIP/trunk-1-00000001', '5.1', 'Up'),
      // Hung up while the list was on its way.
      row('PJSIP/same-1-p1001-0000000f', '5.9', 'Up'),
    ]);
    assert.deepEqual(watch.stateOf(person(1002)).ringing.map((r) => [r.fromNumber, r.direction]), [['+13305550199', 'inbound']]);
    assert.equal(watch.stateOf(person(1003)).onCall, true);
    assert.equal(watch.stateOf(person(1001)).onCall, false);
    assert.equal(watch.heard('5.1'), false);
    assert.equal(watch.linkedidOf('5.3'), '5.1');
    // It ends unanswered as far as is known here: that is for the records to say.
    assert.deepEqual(watch.event({ Event: 'Hangup', Channel: 'PJSIP/trunk-1-00000001', Uniqueid: '5.1', Linkedid: '5.1' }), []);
    watch.forget();
    nothing();
    assert.equal(story(person(1003)), 'C -', 'whoever listens is told, once');
    assert.equal(story(person(1002)), 'R -');
  });

  test('a hangup that never came is forgotten after four hours, and a call record finds its call for two minutes', () => {
    const c = call('PJSIP/same-1-p1002');
    c.say('Newstate', { ...c.root, ChannelStateDesc: 'Up' });
    const d = call();
    d.over();
    clock += 110_000;
    assert.equal(watch.linkedidOf(d.id), d.id);
    assert.equal(watch.heard(d.id), true);
    clock += 80_000;
    watch.event({ Event: 'Newchannel', Channel: 'PJSIP/trunk-1-000000ff', Uniqueid: '6.1', Linkedid: '6.1' });
    assert.equal(watch.linkedidOf(d.id), '');
    clock += 4 * 3_600_000;
    watch.event({ Event: 'RTCPSent' });
    nothing();
    assert.equal(story(person(1002)), 'C -');
    c.over();
    assert.deepEqual(c.said, []);
  });

  test('events with nothing in them, a busy database and a listener that fails are nobody else\'s trouble', () => {
    for (const Event of ['Newchannel', 'Newstate', 'DialBegin', 'DialEnd', 'Hangup', 'Cdr', undefined]) assert.deepEqual(watch.event({ Event }), []);
    assert.deepEqual(watch.event({ Event: 'DialBegin', Channel: 'x', DestChannel: 'PJSIP/same-1-p1002-0000000a' }), []);
    watch.prime(undefined);
    let fail = true;
    const busy = new CallWatch({ findPhone: () => { if (fail) throw new Error('database is locked'); return { device_id: 1, tenant_id: 1, kind: 'desk_phone', line_id: 1, line: '1', person_id: 7 }; }, findShared: () => { throw new Error('database is locked'); } });
    const heard = [];
    busy.onChange(() => { throw new Error('mine'); });
    const stop = busy.onChange((id) => heard.push(id));
    call('PJSIP/one', { on: busy }).over();
    fail = false;
    const c = call('PJSIP/one', { on: busy });
    c.say('Newstate', { ...c.root, ChannelStateDesc: 'Up' });
    assert.deepEqual(heard, [7]);
    stop();
    c.over();
    assert.deepEqual(heard, [7]);
    nothing();
  });
});

describe('the drivers', () => {
  test('a fault in following calls costs no call its record, and the records take over', (t) => {
    const broken = { event: () => { throw new Error('a mistake'); }, forget: () => { broken.forgot = true; }, heard: () => false, linkedidOf: () => '', prime: () => {} };
    const driver = new AmiDriver({ host: '127.0.0.1', port: 9, username: 'u', password: 'p', reconnect: false }, { watch: broken });
    t.mock.method(console, 'error', () => {});
    driver.client.emit('event', { Event: 'Newchannel', Channel: 'PJSIP/trunk-1-0000000a', Uniqueid: '7.1', Linkedid: '7.1', Context: 'from-pstn' });
    assert.equal(driver.live.size, 1);
    driver.client.emit('event', { Event: 'Cdr', AccountCode: 'tenant-1', UniqueID: '7.1', StartTime: '2026-12-26 10:00:00', EndTime: '2026-12-26 10:00:05', Source: '1', Destination: '1001', Channel: 'PJSIP/trunk-1-0000000a', DestinationChannel: '', Disposition: 'ANSWERED', CallDirection: 'inbound' });
    assert.equal(db.prepare("SELECT linkedid FROM cdrs WHERE uniqueid = '7.1'").get().linkedid, '');
    assert.equal(broken.forgot, true);
  });

  test('a record that comes after the hangup still has its call', () => {
    const driver = new AmiDriver({ host: '127.0.0.1', port: 9, username: 'u', password: 'p', reconnect: false }, { watch: new CallWatch() });
    const say = (Event, more) => driver.client.emit('event', { Event, ...more });
    say('Newchannel', { Channel: 'PJSIP/trunk-1-0000000a', Uniqueid: '8.1', Linkedid: '8.1' });
    say('Newchannel', { Channel: 'PJSIP/same-1-p1002-0000000b', Uniqueid: '8.2', Linkedid: '8.1' });
    say('Hangup', { Channel: 'PJSIP/same-1-p1002-0000000b', Uniqueid: '8.2', Linkedid: '8.1' });
    say('Cdr', { AccountCode: 'tenant-1', UniqueID: '8.2', StartTime: '2026-12-26 10:00:00', EndTime: '2026-12-26 10:00:05', Source: '1', Destination: '1001', Channel: 'PJSIP/same-1-p1002-0000000b', DestinationChannel: '', Disposition: 'ANSWERED', CallDirection: 'inbound' });
    assert.equal(db.prepare("SELECT linkedid FROM cdrs WHERE uniqueid = '8.2'").get().linkedid, '8.1');
  });

  test('the simulated switch says who is on the phone as well', async () => {
    const heard = [];
    const stop = callWatch.onChange((id, s) => heard.push([id, s.onCall]));
    const driver = asterisk();
    const { uniqueid } = await driver.originate({ tenantId: OURS, from: '1002', to: '+12125550177', device: 'same-1-p1002' });
    assert.equal(callWatch.linkedidOf(uniqueid), uniqueid);
    // It picks up on its own few seconds.
    for (let i = 0; i < 100 && !callWatch.stateOf(person(1002)).onCall; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(callWatch.stateOf(person(1002)).onCall, true);
    assert.equal((await driver.hangup(uniqueid)).success, true);
    assert.equal((await driver.hangup(uniqueid)).success, false);
    assert.ok(heard.some(([id, on]) => id === person(1002) && on));
    stop();
  });
});
