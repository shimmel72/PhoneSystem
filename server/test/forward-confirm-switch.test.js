import { after, afterEach, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sameNumbers, slugOf } from './helpers/same-numbers.js';
import { AMI_SECRET, NO_SWITCH, startSwitch, until } from './helpers/real-switch.js';
import { sdp, sipHandset } from './helpers/sip-handset.js';
import { startServer } from './helpers/server.js';

/**
 * "Press 1 to accept this call", asked of an outside phone that find-me or
 * ring-together rang, on a real switch with a real portal behind it.
 *
 * The voicemail of a mobile that is off must not be the one that answers a
 * customer, so: nobody is connected and nothing counts as answered until the
 * key is pressed. And nobody ringing back about a 911 call waits for one.
 *
 * Every call that leaves goes to a pretend carrier on this machine.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forward-confirm-'));
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'spool', 'voicemail'), FAX_DIR: path.join(dir, 'fax'),
  JWT_SECRET: 'forward-confirm-secret-0123456789abcdefghijkl', CDR_BACKFILL_FILE: 'off', MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'outbox'), SWITCH_TIMEZONE: '',
  PUSH_PROVIDER: 'simulated', MOBILE_WAKE_SECONDS: '3',
});
for (const name of ['AMI_HOST', 'OUTBOUND_DIAL_FORMAT']) delete process.env[name];

const { db, migrate } = await import('../src/db/index.js');
const render = await import('../src/services/asterisk.js');
const { renderQueuesConf } = await import('../src/services/queue-config.js');
const { CallWatch } = await import('../src/services/call-watch.js');
const { shellEscapes } = await import('../src/lib/config-tripwire.js');

const T = 1;
const OTHER = 11;
const CARRIER = '127.0.0.74';
const MOBILE = '+13105550177';
migrate();
sameNumbers(db, { accounts: [T, OTHER], trunkHost: (t) => (t === T ? CARRIER : '127.0.0.75') });
for (const table of ['business_hours', 'holidays', 'spam_settings', 'call_blocks']) db.prepare(`DELETE FROM ${table}`).run();
db.prepare("UPDATE recording_settings SET mode = 'off', announcement = 0").run();

const line = (row, number = '1001', t = T) => {
  const all = { simring_to: '', followme_to: '', followme_seconds: 20, forward_busy: '', forward_noanswer: '', forward_unavailable: '', call_forward: '', forward_confirm: 0, ring_timeout: 20, ...row };
  db.prepare(`UPDATE extensions SET ${Object.keys(all).map((k) => `${k} = ?`).join(', ')} WHERE tenant_id = ? AND number = ?`).run(...Object.values(all), t, number);
};
const plan = (t = T) => render.renderDialplan(t).replace(/^; generated .*$/m, '');
const section = (text, name) => text.split(/^(?=\[)/m).find((s) => s.startsWith(`[${name}]`)) ?? '';

after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('the files the switch is given', () => {
  test('a line that already rang a mobile is written as it was, and nothing is about asking', () => {
    line({ simring_to: MOBILE, followme_to: MOBILE, forward_noanswer: MOBILE });
    assert.match(plan(), /Dial\(PJSIP\/[^,\n]*&Local\/\+13105550177@fwdout-1\/n,20,/);
    assert.match(plan(), /n,Dial\(Local\/\+13105550177@fwdout-1\/n,20,r\)/);
    assert.doesNotMatch(plan(), /fwdask|fwdkey/);
  });

  test('asked only of find-me and ring-together, and only of outside numbers', () => {
    const outside = render.renderOutbound().replace(/^; \d{4}-.*$/m, '');
    const elsewhere = plan(OTHER);
    line({ simring_to: MOBILE, followme_to: MOBILE, forward_noanswer: MOBILE, forward_busy: MOBILE, forward_unavailable: MOBILE, call_forward: MOBILE, forward_confirm: 1 });
    const own = section(plan(), 'tenant-1');
    assert.equal(own.match(/Local\/\+13105550177@fwdask-1\/n/g).length, 2);
    // Every call, busy, no answer, not connected: that number's own voicemail is where they are meant to go.
    assert.equal(own.match(/Dial\(Local\/\+13105550177@fwdout-1\/n/g).length, 4);
    // Ten more seconds, so that somebody who picks up on the last ring can still press it.
    assert.match(own, /n,Dial\(Local\/\+13105550177@fwdask-1\/n,30,r\)/);
    assert.deepEqual(shellEscapes(plan()), []);
    // The paths every call out takes, 911 among them, know nothing about it.
    assert.equal(render.renderOutbound().replace(/^; \d{4}-.*$/m, ''), outside);
    assert.equal(plan(OTHER), elsewhere);
    // A colleague is a phone here, with a mailbox here.
    line({ simring_to: '1002', followme_to: '1002', forward_confirm: 1 });
    assert.doesNotMatch(plan(), /fwdask|fwdkey/);
    assert.match(plan(), /find-me: ringing 1002\)\n same => n,Dial\([^\n]*,20,r\)/);
  });

  test('nothing about it reaches a line that takes 911, 933, 988 or 711, or the phones told of a 911 call', () => {
    const emergency = () => plan().split(/\n(?=exten => |\[)/).filter((b) => /^exten => (\+1?)?(911|9911|933|988|711),|^\[(emergency|e911)/.test(b)).join('\n');
    line({});
    const without = emergency();
    line({ simring_to: MOBILE, followme_to: MOBILE, forward_confirm: 1 });
    assert.equal(emergency(), without);
    assert.match(without, /e911-alert/);
    assert.doesNotMatch(without, /fwd(ask|key|out)/);
  });

  test('the doctor says so when the switch has no recording of the question', () => {
    process.env.ASTERISK_SOUNDS_DIR = path.join(dir, 'no-sounds');
    line({ simring_to: MOBILE });
    assert.deepEqual(render.missingAskSounds(), [], 'nobody is asked');
    line({ simring_to: MOBILE, forward_confirm: 1 });
    assert.deepEqual(render.missingAskSounds(), ['followme/no-recording', 'followme/options']);
    delete process.env.ASTERISK_SOUNDS_DIR;
  });

  test('an account that may not ring outside now is asked nothing, because nothing is rung', () => {
    line({ simring_to: MOBILE, forward_confirm: 1 });
    db.prepare('UPDATE tenants SET calling_restricted = 1 WHERE id = ?').run(T);
    assert.doesNotMatch(plan(), /fwdask|fwdkey|3105550177@/);
    db.prepare('UPDATE tenants SET calling_restricted = 0 WHERE id = ?').run(T);
  });
});

describe('on a real switch', { skip: NO_SWITCH }, () => {
  let pbx;
  let carrier;
  let portal;
  let writePlan;
  let mobile;
  let ami;
  // What the portal makes of the switch's events, kept here to look at.
  const watch = new CallWatch();
  const missed = [];
  const sets = {};
  const ringing = () => ({ status: 180, reason: 'Ringing' });
  const yes = (address = '127.0.0.1') => () => ({ status: 200, reason: 'OK', body: sdp(address) });
  const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms));
  const phone = async (name, reply = ringing) => {
    const id = `${slugOf(T)}-${name}`;
    const set = (sets[id] ??= { says: reply, ready: pbx.phone({ user: id, password: 'scratch-Secret-1', domain: `${slugOf(T)}.example.com`, reply: (m) => sets[id].says(m) }) });
    set.says = reply;
    return set.ready;
  };
  const startPortal = async () => {
    portal = await startServer({
      cwd: path.join(import.meta.dirname, '..'),
      env: {
        ...process.env, MFA_REQUIRED: 'false', ASTERISK_DRIVER: 'ami', AMI_HOST: '127.0.0.1', AMI_PORT: String(pbx.amiPort), AMI_USER: 'portal', AMI_PASSWORD: AMI_SECRET,
        SIP_PORT_UDP: String(pbx.port), ASTERISK_ETC: '/nonexistent/asterisk', APPLY_SPOOL: '/dev/null/apply', NUMBER_SWEEP_MINUTES: '0', PUBLIC_BASE_URL: 'https://portal.example.test',
      },
    });
    await until('it to have read what is up', () => /switch state read/.test(portal.output.join('')));
  };
  /** The line set up like this, and the switch told. */
  const set = async (row) => {
    line(row);
    writePlan();
    pbx.cli('dialplan reload');
    await settle(200);
  };
  const channels = () => pbx.cli('core show channels concise').split('\n').filter((l) => l.includes('!'));
  const asked = () => pbx.log().split('followme/options').length - 1;
  /** Rung from outside, on the line's own number. */
  const ring = async (from = '+13105550100') => {
    const caller = await pbx.sip({ address: CARRIER, user: from });
    const call = { caller, answer: null };
    call.done = caller.dial('+12125551001').then((a) => (call.answer = a), (err) => (call.answer = { error: err.message }));
    return call;
  };
  const records = () => db.prepare('SELECT direction, dst, disposition, billsec FROM cdrs WHERE tenant_id = ? ORDER BY id').all(T).map((r) => ({ ...r }));
  const picked = async () => until('the mobile to pick up', () => carrier.taken.at(-1));

  before(async () => {
    carrier = await sipHandset({ port: 0, address: CARRIER, reply: (m) => mobile(m) });
    db.prepare('UPDATE trunks SET port = ?').run(carrier.port);
    db.prepare("DELETE FROM devices WHERE tenant_id = ? AND sip_username LIKE '%-app'").run(T);
    pbx = await startSwitch({
      dir,
      write: (put, { transport }) => {
        writePlan = (other = (text) => text) => put('extensions.conf', other([plan(), plan(OTHER), render.renderOutbound(), render.renderFromPstn()].join('\n').replaceAll('TrySystem(', 'NoOp(')));
        line({});
        writePlan();
        put('pjsip.conf', [transport, render.renderPjsipConf(T), render.renderPjsipConf(OTHER), render.renderTrunks()].join('\n').replaceAll('transport-wss', 'transport-udp'));
        put('features.conf', render.renderFeatures());
        put('queues.conf', renderQueuesConf());
        put('voicemail.conf', render.renderVoicemailConf());
        put('res_parking.conf', render.renderParkingConf());
        for (const name of ['cdr.conf', 'cdr_manager.conf', 'confbridge.conf', 'pjsip_notify.conf']) put(name, fs.readFileSync(path.join(import.meta.dirname, '../../deploy/asterisk', name), 'utf8'));
      },
    });
    carrier.serve(pbx.port);
    await startPortal();
    ami = new render.AmiDriver({ host: '127.0.0.1', port: pbx.amiPort, username: 'portal', password: AMI_SECRET, reconnect: false }, {});
    ami.client.removeAllListeners('event');
    ami.client.on('event', (e) => missed.push(...watch.event(e)));
    await ami.ready;
  });
  after(async () => {
    ami?.client.close();
    portal?.stop();
    await pbx?.stop();
    carrier?.close();
  });
  afterEach(async () => {
    if (!pbx) return;
    pbx.cli('channel request hangup all');
    await until('everything to end', () => /^0 active channels/m.test(pbx.cli('core show channels')));
    await settle(300);
    carrier.taken.length = 0;
    missed.length = 0;
    db.prepare('DELETE FROM cdrs').run();
    db.prepare('DELETE FROM emergency_calls').run();
  });

  test('the caller hears ringing until 1 is pressed, and is then put through', async () => {
    await set({ simring_to: MOBILE, forward_confirm: 1 });
    const desk = await phone('p1001');
    desk.cancelled.length = 0;
    mobile = yes(CARRIER);
    const call = await ring();
    const theirs = await picked();
    await until('the question', () => asked() > 0);
    await settle(1500);
    assert.equal(call.answer, null, 'not answered');
    assert.equal(desk.cancelled.length, 0, 'the desk phone is still ringing');
    await theirs.press('1');
    await call.done;
    assert.equal(call.answer.status, 200);
    assert.ok(call.answer.seen.includes(180) || call.answer.seen.includes(183));
    await until('the desk phone to stop', () => desk.cancelled.length);
    // Two ends of one conversation: what one says, the other's leg is sent.
    await until('the two to be joined', () => channels().filter((l) => l.startsWith('PJSIP') && l.includes('!Up!')).length === 2);
    assert.equal(theirs.ended, false);
    await settle(1200);
    await call.answer.call.bye();
    await until('the records', () => records().length >= 2);
    const answered = (direction) => records().some((r) => r.direction === direction && r.disposition === 'ANSWERED' && r.billsec > 0);
    assert.ok(answered('inbound'));
    assert.ok(answered('outbound'));
    assert.equal(missed.length, 0);
  });

  test('a mobile whose voicemail answers does not take the call, and the desk phone goes on ringing', async () => {
    await set({ simring_to: MOBILE, forward_confirm: 1, ring_timeout: 40 });
    await phone('p1001');
    mobile = yes(CARRIER);
    const call = await ring();
    const theirs = await picked();
    // Never presses anything, and is let go.
    await until('the mobile to be let go', () => theirs.ended, 20_000);
    assert.equal(call.answer?.status, undefined, 'the caller is still waiting');
    assert.ok(channels().some((l) => l.includes('p1001') && l.includes('!Ringing!')), 'and the desk phone still ringing');
  });

  test('nobody presses it: the caller reaches the voicemail here, and the call was missed', async () => {
    const was = pbx.log().length;
    await set({ followme_to: MOBILE, followme_seconds: 5, forward_confirm: 1, ring_timeout: 5 });
    await phone('p1001');
    mobile = yes(CARRIER);
    const call = await ring();
    const theirs = await until('find-me to be answered', () => carrier.taken.at(-1));
    await until('the question', () => asked() > 0);
    await theirs.press('2');
    await until('it to be let go', () => theirs.ended, 5_000);
    await call.done;
    assert.equal(call.answer.status, 200, 'the mailbox answered');
    assert.match(pbx.log().slice(was), /VoiceMail\(.*1001@tenant-1,u/);
    await call.answer.call.bye();
    const rows = await until('the records', () => records().length >= 2 && records());
    assert.notEqual(rows.find((r) => r.direction === 'outbound').disposition, 'ANSWERED');
    assert.equal(rows.find((r) => r.direction === 'outbound').billsec, 0);
    await until('one missed call on the line', () => missed.length === 1 && missed[0].line === '1001');
  });

  test('hung up in the middle of the question is not a yes', async () => {
    await set({ followme_to: MOBILE, followme_seconds: 5, forward_confirm: 1, ring_timeout: 5 });
    await phone('p1001');
    mobile = yes(CARRIER);
    const was = asked();
    const call = await ring();
    const theirs = await picked();
    await until('the question', () => asked() > was);
    const from = pbx.log().length;
    await theirs.bye();
    await call.done;
    assert.equal(call.answer.status, 200);
    assert.match(pbx.log().slice(from), /VoiceMail\(/, 'the mailbox answered, not a phone that had gone');
  });

  test('the caller gives up while it is being asked: the mobile is let go within a moment', async () => {
    await set({ simring_to: MOBILE, forward_confirm: 1 });
    await phone('p1001');
    mobile = yes(CARRIER);
    const was = asked();
    await ring();
    const theirs = await picked();
    await until('the question', () => asked() > was);
    // As the carrier's leg does when the caller puts the phone down.
    pbx.cli(`channel request hangup ${channels().find((l) => l.startsWith('PJSIP/trunk-1') && l.includes('!Dial!')).split('!')[0]}`);
    await until('the mobile to be let go', () => theirs.ended, 8_000);
  });

  test('a mobile that says it is busy, or is never picked up, is as it was', async () => {
    await set({ followme_to: MOBILE, followme_seconds: 5, forward_confirm: 1, ring_timeout: 5 });
    await phone('p1001');
    mobile = () => ({ status: 486, reason: 'Busy Here' });
    const was = asked();
    const call = await ring();
    await call.done;
    assert.equal(call.answer.status, 200, 'the mailbox');
    assert.equal(asked(), was);
  });

  test('somebody on the account has just called 911: put straight through, with no key', async () => {
    await set({ simring_to: MOBILE, forward_confirm: 1 });
    await phone('p1001');
    mobile = yes(CARRIER);
    const note = db.prepare("INSERT INTO emergency_calls (tenant_id, kind, endpoint, uniqueid, at) VALUES (?, '911', ?, 'scratch-1', datetime('now', '-50 minutes'))");
    note.run(T, `${slugOf(T)}-p1002`);
    const was = asked();
    const call = await ring();
    await call.done;
    assert.equal(call.answer.status, 200);
    assert.equal(asked(), was);
    assert.equal(carrier.taken.at(-1).ended, false);
  });

  test('another account’s 911 call is not this one’s', async () => {
    db.prepare("INSERT INTO emergency_calls (tenant_id, kind, endpoint, uniqueid, at) VALUES (?, '911', 'x', 'scratch-2', datetime('now'))").run(OTHER);
    await set({ simring_to: MOBILE, forward_confirm: 1 });
    await phone('p1001');
    mobile = yes(CARRIER);
    const was = asked();
    await ring();
    await until('the question', () => asked() > was);
  });

  test('with nobody to say whether it might be the dispatcher, the call is put through', async () => {
    await set({ simring_to: MOBILE, forward_confirm: 1 });
    await phone('p1001');
    mobile = yes(CARRIER);
    portal.stop();
    const was = asked();
    const call = await ring();
    await call.done;
    assert.equal(call.answer.status, 200);
    assert.equal(asked(), was);
    await startPortal();
  });

  test('a switch with no recording of the question puts the call through', async () => {
    line({ simring_to: MOBILE, forward_confirm: 1 });
    writePlan((text) => text.replaceAll('sounds/en/followme/options', 'sounds/en/followme/gone'));
    pbx.cli('dialplan reload');
    await settle(200);
    await phone('p1001');
    mobile = yes(CARRIER);
    const was = asked();
    const call = await ring();
    await call.done;
    assert.equal(call.answer.status, 200);
    assert.equal(asked(), was);
  });

  test('forward every call, and forward on no answer, never ask', async () => {
    mobile = yes(CARRIER);
    const was = asked();
    for (const row of [{ call_forward: MOBILE }, { forward_noanswer: MOBILE, ring_timeout: 5 }]) {
      await set({ ...row, followme_to: '1002', forward_confirm: 1 });
      await phone('p1001');
      const call = await ring();
      await call.done;
      assert.equal(call.answer.status, 200);
      assert.ok(carrier.taken.length, JSON.stringify(row));
      await call.answer.call.bye();
      await settle(300);
      carrier.taken.length = 0;
    }
    assert.equal(asked(), was);
  });
});
