import { after, afterEach, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sameNumbers, slugOf } from './helpers/same-numbers.js';
import { NO_SWITCH, startSwitch, until } from './helpers/real-switch.js';
import { sdp } from './helpers/sip-handset.js';

/**
 * A call declined on one phone of a line, and one answered on the desk phone
 * while the app beside it says busy, on a real switch.
 *
 * The first goes to voicemail at once. The second did as well, now and then:
 * the app is rung by a second Dial behind a leg of its own, and its busy took
 * the caller out of a call the first Dial had just seen answered.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'decline-switch-'));
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'spool', 'voicemail'), FAX_DIR: path.join(dir, 'fax'),
  CDR_BACKFILL_FILE: 'off', PUSH_PROVIDER: 'simulated', MOBILE_WAKE_SECONDS: '3',
});

const { db, migrate } = await import('../src/db/index.js');
const render = await import('../src/services/asterisk.js');
const T = 1;
migrate();
sameNumbers(db, { accounts: [T] });
db.prepare("UPDATE recording_settings SET mode = 'off'").run();

after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('on a real switch', { skip: NO_SWITCH }, () => {
  let pbx;
  const sets = {};
  const yes = () => ({ status: 200, reason: 'OK', body: sdp('127.0.0.1') });
  const ringing = () => ({ status: 180, reason: 'Ringing' });
  const busy = () => ({ status: 486, reason: 'Busy Here' });
  const phone = (name, reply = ringing) => {
    const set = (sets[name] ??= { ready: pbx.phone({ user: `${slugOf(T)}-${name}`, password: 'scratch-Secret-1', domain: `${slugOf(T)}.example.com`, reply: (m) => sets[name].says(m) }) });
    set.says = reply;
    return set.ready;
  };
  const settle = (ms) => new Promise((r) => setTimeout(r, ms));

  before(async () => {
    pbx = await startSwitch({
      dir,
      write: (put, { transport }) => {
        put('pjsip.conf', [transport, render.renderPjsipConf(T), render.renderTrunks()].join('\n').replaceAll('transport-wss', 'transport-udp'));
        put('extensions.conf', [render.renderDialplan(T), render.renderOutbound(), render.renderFromPstn()].join('\n').replaceAll('TrySystem(', 'NoOp('));
        put('voicemail.conf', render.renderVoicemailConf());
      },
    });
  });
  after(() => pbx?.stop());
  afterEach(async () => {
    if (!pbx) return;
    pbx.cli('channel request hangup all');
    await until('everything to end', () => /^0 active channels/m.test(pbx.cli('core show channels')));
  });
  /** What the switch has done since `from`, a length of its log. */
  const toVoicemail = (from) => /VoiceMail\("PJSIP\/same-1-p1003/.test(pbx.log().slice(from));

  /** Who the switch says declined a call since then, in its own words. */
  const declinedBy = (from) => pbx.log().slice(from).match(/(?<=VERBOSE.*app_verbose\.c: )\S+(?= declined the call)/g) ?? [];

  test('declined on the app, or on the desk phone: voicemail at once, and the other stops ringing', async () => {
    const caller = await phone('p1003');
    for (const reply of [busy, () => ({ status: 603, reason: 'Decline' })]) {
      for (const [who, other] of [['app', 'p1001'], ['p1001', 'app']]) {
        const still = await phone(other);
        const declined = await phone(who, reply);
        const [from, rung, stopped] = [pbx.log().length, declined.rung.length, still.cancelled.length];
        const { status, call } = await caller.dial('1001');
        assert.equal(status, 200, 'the mailbox answers');
        assert.ok(declined.rung.length > rung);
        // The mailbox answers a few milliseconds before the switch's log says so.
        await until(`voicemail, declined on ${who}`, () => toVoicemail(from));
        // By a leg of the caller's own Dial, never by the phone behind the app's
        // leg, which another thread of the switch looks after: that one can act
        // on a call the first has just seen answered.
        assert.match(declinedBy(from).join(' '), who === 'app' ? /^Local\/\d+@mobleg-1-\w+;1$/ : /^PJSIP\/same-1-p1001-\w+$/);
        // The app may not have been rung yet when the desk phone declined.
        if (other === 'p1001') await until('it to stop', () => still.cancelled.length > stopped);
        await call.bye();
        await until('it to end', () => /^0 active channels/m.test(pbx.cli('core show channels')));
      }
    }
  });

  test('answered on the desk phone as the app says busy: the call goes on, over and over', async () => {
    const caller = await phone('p1003');
    const app = await phone('app', busy);
    // Nothing is read from either socket for a moment, so that the app has been
    // rung as well: its busy then leaves right behind the desk phone's answer.
    const desk = await phone('p1001', () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60) && yes());
    const before = app.rung.length;
    let answered = 0;
    for (let i = 0; i < 40; i++) {
      const from = pbx.log().length;
      const { call } = await caller.dial('1001');
      await settle(150);
      const said = pbx.log().slice(from);
      // A busy that got there first is a decline, as it is for everybody.
      if (/p1001-\w+ answered/.test(said) && !/declined the call.*[^]*p1001-\w+ answered/.test(said)) {
        answered++;
        assert.equal(toVoicemail(from), false, `call ${i + 1} went to voicemail after it was answered`);
        assert.equal(desk.taken.at(-1).ended, false, `call ${i + 1}`);
      }
      if (!call.ended) await call.bye();
      await until('it to end', () => /^0 active channels/m.test(pbx.cli('core show channels')));
    }
    assert.ok(answered > 20 && app.rung.length - before > 20, `${answered} answered, the app rung ${app.rung.length - before} times`);
  });

  test('and with the busy arriving while its leg is being ended', async () => {
    // It then takes the place of "answered elsewhere", once in some hundred
    // calls. Here it always does.
    const plan = fs.readFileSync(path.join(dir, 'etc', 'extensions.conf'), 'utf8');
    const late = plan.replace(/^\[declined-1\][^]*?(?=^\[)/m, (h) => h.replaceAll('${HANGUPCAUSE}', '${IF($["${HANGUPCAUSE}" = "26"]?17:${HANGUPCAUSE})}'));
    assert.notEqual(late, plan);
    const load = (text) => {
      pbx.put('extensions.conf', text);
      pbx.cli('dialplan reload');
    };
    load(late);
    try {
      const desk = await phone('p1001', () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60) && yes());
      await phone('app');
      const caller = await phone('p1003');
      const from = pbx.log().length;
      const { call } = await caller.dial('1001');
      await until('the app’s leg to end', () => /mobleg-1-\w+;1 Internal Gosub\(declined-1,s,1\) complete/.test(pbx.log().slice(from)));
      await settle(300);
      assert.equal(toVoicemail(from), false);
      assert.deepEqual([desk.taken.at(-1).ended, call.ended], [false, false]);
    } finally {
      load(plan);
    }
  });

  test('the same in a ring group: one answers and the other says busy, or one declines for all', async () => {
    const caller = await phone('p1003');
    await phone('app');
    await phone('web');
    const other = await phone('p1002', busy);
    const desk = await phone('p1001', () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60) && yes());
    // The two are in one Dial, so whichever it hears first decides.
    for (let i = 0; i < 10; i++) {
      const from = pbx.log().length;
      const { call } = await caller.dial('600');
      await settle(200);
      const said = pbx.log().slice(from);
      if (/p1001-\w+ answered/.test(said) && !/declined the call.*[^]*p1001-\w+ answered/.test(said)) {
        assert.equal(declinedBy(from).length, 0, `call ${i + 1}`);
        assert.equal(desk.taken.at(-1).ended, false, `call ${i + 1}`);
      }
      if (!call.ended) await call.bye();
      await until('it to end', () => /^0 active channels/m.test(pbx.cli('core show channels')));
    }
    await phone('p1001');
    const [from, rung] = [pbx.log().length, other.rung.length];
    void caller.dial('600').catch(() => {});
    await until('the group to give up', () => declinedBy(from).length);
    assert.ok(other.rung.length > rung);
    assert.equal(declinedBy(from).length, 1);
    await until('its fallback', () => /tenant-1,600,declined[^]*\[s@fallback-/.test(pbx.log().slice(from)));
  });

  test('a call answered beside the app and passed on can still be declined where it goes', async () => {
    const desk = await phone('p1001', yes);
    await phone('app');
    await phone('p1002', busy);
    await phone('web', busy);
    const caller = await phone('p1003');
    const { status } = await caller.dial('1001');
    assert.equal(status, 200);
    await settle(300);
    const from = pbx.log().length;
    assert.equal(await desk.taken.at(-1).transfer('1002'), 202);
    await until('the next line’s voicemail', () => toVoicemail(from));
  });
});
