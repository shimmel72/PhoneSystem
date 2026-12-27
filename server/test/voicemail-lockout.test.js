import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { demoPortal, SUPER, ADMIN } from './helpers/demo.js';
import { sameNumbers, slugOf } from './helpers/same-numbers.js';
import { AMI_SECRET, NO_SWITCH, startSwitch, until } from './helpers/real-switch.js';
import { sdp, sipHandset } from './helpers/sip-handset.js';

/**
 * Wrong voicemail PINs, counted across calls (services/mailbox-lock.js).
 *
 * Three accounts that hold the same mailboxes, so that a lock on one 1002 is
 * looked for on the others. The half that rings a real switch uses every way
 * into a mailbox by telephone, because a way in that does not count is the one
 * a guesser would use.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-lock-'));
const outbox = path.join(dir, 'outbox');
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'rec'), VOICEMAIL_DIR: path.join(dir, 'spool', 'voicemail'), FAX_DIR: path.join(dir, 'fax'),
  CDR_BACKFILL_FILE: 'off', MAIL_DRIVER: 'file', MAIL_OUTBOX: outbox,
});
for (const name of ['AMI_HOST', 'OUTBOUND_DIAL_FORMAT', 'ASTERISK_ETC']) delete process.env[name];

const { db, migrate } = await import('../src/db/index.js');
const render = await import('../src/services/asterisk.js');
const lock = await import('../src/services/mailbox-lock.js');
const { noticesSettled } = await import('../src/services/account-notices.js');
const { applyMailboxPin } = await import('../src/services/voicemail.js');
const { renderQueuesConf } = await import('../src/services/queue-config.js');

const [A, B] = [1, 11];
migrate();
sameNumbers(db, { accounts: [A, B], trunkHost: () => '127.0.0.61' });
for (const table of ['business_hours', 'holidays']) db.prepare(`DELETE FROM ${table}`).run();
// Straight to voicemail, for a caller from outside.
db.prepare("UPDATE dids SET destination_type = 'voicemail', destination_id = (SELECT id FROM voicemail_boxes b WHERE b.tenant_id = dids.tenant_id AND b.mailbox = '600')").run();
db.prepare("INSERT INTO voicemail_boxes (tenant_id, mailbox, name, pin, status) VALUES (?, '650', 'No PIN', '', 'active')").run(A);

after(() => fs.rmSync(dir, { recursive: true, force: true }));

const letters = async () => {
  await noticesSettled();
  return (fs.existsSync(outbox) ? fs.readdirSync(outbox) : []).sort().map((f) => fs.readFileSync(path.join(outbox, f), 'utf8'));
};
const forget = () => {
  db.prepare('DELETE FROM voicemail_pin_tries').run();
  db.prepare('DELETE FROM voicemail_pin_locks').run();
  db.prepare("DELETE FROM audit_log WHERE action LIKE 'voicemail.%'").run();
  fs.rmSync(outbox, { recursive: true, force: true });
};
const boxId = (t, mailbox) => db.prepare('SELECT id FROM voicemail_boxes WHERE tenant_id = ? AND mailbox = ?').get(t, mailbox).id;

describe('the count', () => {
  const told = [];
  const driver = { setMailboxLock: async (...a) => { told.push(a); } };
  let call = 0;
  const event = (step, more = {}) => lock.mailboxPinEvent({ VTenant: String(A), VBox: '1002', VDoor: 'phone', VCall: `call-${call}`, VStep: step, ...more }, driver);
  const wrongCall = async (more = {}) => {
    call++;
    await event('try', more);
    return event('wrong', more);
  };
  const later = (minutes) => {
    db.prepare("UPDATE voicemail_pin_locks SET locked_until = datetime(locked_until, ?), told_at = datetime(told_at, ?)").run(`-${minutes} minutes`, `-${minutes} minutes`);
    db.prepare('UPDATE voicemail_pin_tries SET at = datetime(at, ?)').run(`-${minutes} minutes`);
  };
  beforeEach(async () => {
    await noticesSettled();
    forget();
    told.length = 0;
  });

  test('the fourth call with three wrong PINs locks it, and nothing else', async () => {
    for (let i = 0; i < 3; i++) assert.ok(!(await wrongCall()).locked, `call ${i + 1}`);
    const r = await wrongCall();
    assert.equal(r.minutes, 15);
    assert.equal(told.length, 1);
    const [t, mailbox, door, until] = told[0];
    assert.deepEqual([t, mailbox, door], [A, '1002', 'phone']);
    assert.ok(Math.abs(until - Date.now() / 1000 - 900) < 5, 'fifteen minutes from now');
    assert.deepEqual(lock.locksOn(A, '1002').map((l) => l.door), ['phone']);
    assert.deepEqual(lock.locksOn(A, '1001'), []);
    assert.deepEqual(lock.locksOn(B, '1002'), [], 'the same number on another account');
    const row = db.prepare("SELECT * FROM audit_log WHERE action = 'voicemail.locked'").get();
    assert.equal(row.tenant_id, A);
    assert.equal(row.entity_id, String(boxId(A, '1002')));
    assert.deepEqual(JSON.parse(row.detail), { mailbox: '1002', way_in: 'every other telephone', wrong_pins: 12, minutes: 15 });
  });

  test('each lock is twice the last, to four hours, and a quiet day starts again', async () => {
    const lockOnce = async () => { let r; do r = await wrongCall(); while (!r.locked); return r.minutes; };
    const lengths = [];
    for (let i = 0; i < 7; i++) {
      lengths.push(await lockOnce());
      later(lengths.at(-1) + 61);
    }
    assert.deepEqual(lengths, [15, 30, 60, 120, 240, 240, 240]);
    later(24 * 60);
    assert.equal(await lockOnce(), 15);
  });

  test('wrong PINs more than an hour old are forgotten', async () => {
    for (let i = 0; i < 3; i++) await wrongCall();
    later(61);
    for (let i = 0; i < 3; i++) assert.ok(!(await wrongCall()).locked);
    assert.ok((await wrongCall()).locked);
  });

  test('a caller who hangs up counts for as many as there was time for', async () => {
    const left = async (door, seconds) => {
      db.prepare('DELETE FROM voicemail_pin_tries').run();
      call++;
      await event('try', { VDoor: door });
      return (await event('left', { VDoor: door, VSecs: String(seconds) })).tries;
    };
    // Measured: a program has its second answer after 1.8 seconds, its third after 3.3.
    assert.deepEqual([await left('phone', 0), await left('phone', 1), await left('phone', 3), await left('phone', 40)], [1, 2, 3, 3]);
    assert.deepEqual([await left('own', 0), await left('own', 2), await left('own', 3), await left('own', 40)], [1, 1, 2, 2]);
    assert.equal(await left('phone', 'x'), 1);
    db.prepare('DELETE FROM voicemail_pin_tries').run();
    for (let i = 0; i < 3; i++) {
      call++;
      await event('try');
      assert.ok(!(await event('left', { VSecs: '9' })).locked);
    }
    call++;
    await event('try');
    assert.ok((await event('left', { VSecs: '9' })).locked);
    forget();
    // A call whose ending was never heard of.
    call++;
    assert.equal((await event('try')).tries, 1);
  });

  test('a right PIN counts for nothing, and on the own phone it clears what was there', async () => {
    await wrongCall();
    call++;
    await event('try');
    await event('ok');
    const n = (door) => db.prepare('SELECT coalesce(sum(tries), 0) AS n FROM voicemail_pin_tries WHERE door = ?').get(door).n;
    assert.equal(n('phone'), 3, 'the stranger before it is still counted');
    await wrongCall({ VDoor: 'own' });
    call++;
    await event('try', { VDoor: 'own' });
    await event('ok', { VDoor: 'own' });
    assert.equal(n('own'), 0);
    assert.equal(n('phone'), 3);
  });

  test('a try while locked puts the lock back on a switch that lost it, and is not counted', async () => {
    for (let i = 0; i < 4; i++) await wrongCall();
    call++;
    assert.ok((await event('try')).locked);
    assert.deepEqual(told[1], told[0]);
    assert.equal(db.prepare('SELECT count(*) AS n FROM voicemail_pin_tries').get().n, 0);
  });

  test('a number nobody has, a way in there is not, and rubbish do nothing', async () => {
    for (const more of [{ VBox: '9999' }, { VDoor: 'window' }, { VTenant: '999' }, { VBox: '' }, { VCall: '' }]) assert.equal((await wrongCall(more)).ok, false);
    assert.equal((await lock.mailboxPinEvent({})).ok, false);
    assert.equal(db.prepare('SELECT count(*) AS n FROM voicemail_pin_tries').get().n, 0);
  });

  test('a switch that cannot be told does not stop the lock being written down', async () => {
    const deaf = { setMailboxLock: async () => { throw new Error('no link'); } };
    for (let i = 0; i < 4; i++) {
      call++;
      await lock.mailboxPinEvent({ VTenant: A, VBox: '1002', VDoor: 'phone', VCall: `c${call}`, VStep: 'try' }, deaf);
      await lock.mailboxPinEvent({ VTenant: A, VBox: '1002', VDoor: 'phone', VCall: `c${call}`, VStep: 'wrong' }, deaf);
    }
    assert.equal(lock.locksOn(A, '1002').length, 1);
  });

  test('the person is written to once for a run of locks', async () => {
    const lockOnce = async (more) => { let r; do r = await wrongCall(more); while (!r.locked); };
    await lockOnce();
    later(80);
    await lockOnce();
    let post = await letters();
    assert.equal(post.length, 1);
    assert.match(post[0], /^To: person1002@same-1\.example\.com$/m);
    assert.match(post[0], /^Subject: Wrong PINs: your voicemail is locked for 15 minutes$/m);
    assert.match(post[0], /\*97 on your own phone still works/);
    assert.ok(!post[0].includes('4827'), 'the PIN is not in it');
    // Still going on a week later: once more.
    later(7 * 24 * 60);
    db.prepare("UPDATE voicemail_pin_locks SET locked_until = datetime('now', '-1 hours')").run();
    await lockOnce();
    assert.equal((await letters()).length, 2);
    // A mailbox that is nobody's: whoever runs the account.
    forget();
    await lockOnce({ VBox: '600' });
    post = await letters();
    assert.equal(post.length, 1);
    assert.match(post[0], /^To: boss@same-1\.example\.com$/m);
    assert.match(post[0], /Let in again/);
  });

  test('a new PIN lifts it', async () => {
    for (let i = 0; i < 4; i++) await wrongCall();
    await applyMailboxPin(db.prepare('SELECT * FROM voicemail_boxes WHERE id = ?').get(boxId(A, '1002')), '4827');
    assert.deepEqual(lock.locksOn(A, '1002'), []);
  });
});

describe('the files the switch is given', () => {
  test('there is one place a mailbox is opened, and every way in goes to it', () => {
    for (const t of [A, B]) {
      const plan = render.renderDialplan(t);
      const sections = plan.split(/^(?=\[)/m);
      const login = sections.find((s) => s.startsWith(`[vm-login-${t}]`));
      for (const s of sections) if (s !== login) assert.doesNotMatch(s, /VoiceMailMain\(/, s.split('\n')[0]);
      assert.equal(login.match(/VoiceMailMain\(/g).length, 1);
      // Never opened without the PIN of the same mailbox having been asked for.
      assert.ok(login.indexOf(`VMAuthenticate(\${VMP_BOX}@tenant-${t},s)`) > 0);
      assert.ok(login.indexOf('VMAuthenticate(') < login.indexOf(`VoiceMailMain(\${VMP_BOX}@tenant-${t},s)`));
      assert.doesNotMatch(login, new RegExp(`tenant-(?!${t}\\b)`), 'another account');
      for (const from of [/^exten => \*98,1,.*\n.*\n/m, /^exten => a,1,NoOp\(caller pressed \*.*\n/m, /^exten => \*,1,NoOp\(caller pressed \* -- mailbox login\)\n(?: same => n,(?:UserEvent|Set)\(.*\n)?/m]) {
        const at = from.exec(plan);
        assert.ok(at, String(from));
        assert.ok(plan.slice(at.index + at[0].length).startsWith(` same => n,Goto(vm-login-${t},ask,1)`), String(from));
      }
      assert.match(plan, new RegExp(`^exten => \\*97,1,.*\\n same => n,Answer\\(\\)\\n same => n,Set\\(VMP_BOX=\\$\\{FILTER\\(0-9,\\$\\{CALLERID\\(num\\)\\}\\)\\}\\)\\n same => n,Set\\(VMP_DOOR=own\\)`, 'm'));
      assert.match(plan, /^exten => _\*98X\.,1,.*\n same => n,Answer\(\)\n same => n,Set\(VMP_BOX=\$\{FILTER\(0-9,\$\{EXTEN:3\}\)\}\)\n same => n,Set\(VMP_DOOR=phone\)/m);
    }
  });
});

describe('on a real switch', { skip: NO_SWITCH }, () => {
  let pbx;
  let portal;
  let carrier;
  const RIGHT = '4827#';
  const WRONG = '1111#';
  const user = (t, name) => ({ user: `${slugOf(t)}-${name}`, password: 'scratch-Secret-1', domain: `${slugOf(t)}.example.com` });
  const connect = async () => {
    portal = new render.AmiDriver({ host: '127.0.0.1', port: pbx.amiPort, username: 'portal', password: AMI_SECRET });
    await portal.ready;
  };

  before(async () => {
    carrier = await sipHandset({ port: 0, address: '127.0.0.61' });
    db.prepare('UPDATE trunks SET port = ?').run(carrier.port);
    db.prepare("DELETE FROM spam_settings").run();
    pbx = await startSwitch({
      dir,
      write: (put, { transport }) => {
        put('pjsip.conf', [transport, render.renderPjsipConf(A), render.renderPjsipConf(B), render.renderTrunks()].join('\n').replaceAll('transport-wss', 'transport-udp'));
        put('extensions.conf', [render.renderDialplan(A), render.renderDialplan(B), render.renderOutbound(), render.renderFromPstn()].join('\n').replaceAll('TrySystem(', 'NoOp('));
        put('queues.conf', renderQueuesConf());
        put('voicemail.conf', render.renderVoicemailConf());
      },
    });
    await connect();
  });
  after(async () => {
    portal?.client.close();
    await pbx?.stop();
    carrier?.close();
  });

  let mark = 0;
  const said = () => [...pbx.log().slice(mark).matchAll(/Playing '([^'.]+)/g)].map((m) => m[1].replace(/^.*\/(?=vm-|auth)/, ''));
  const hears = (what, ms = 12_000) => until(`the caller to hear ${what}; heard ${said().join(' ')}`, () => said().includes(what), ms);
  const fresh = () => { mark = pbx.log().length; };
  const quiet = () => until('the calls to end', () => pbx.cli('core show channels concise').trim() === '', 15_000);
  const clean = async () => {
    await quiet();
    for (const t of [A, B]) for (const m of ['1001', '1002', '1003', '600', '650']) {
      for (const door of ['own', 'phone']) await portal.setMailboxLock(t, m, door, 0);
    }
    forget();
    fresh();
  };
  beforeEach(clean);

  /** One call that keys a mailbox where asked, and these PINs. Answers what it was told. */
  async function login(phone, dialled, { box = null, pins = [], stay = false } = {}) {
    fresh();
    const { status, call } = await phone.dial(dialled);
    assert.equal(status, 200, `${dialled} was not answered`);
    if (box !== null) {
      await hears('vm-extension');
      await call.press(box);
    }
    for (let i = 0; i < pins.length; i++) {
      await until(`PIN prompt ${i + 1}; heard ${said().join(' ')}`, () => said().filter((s) => s === 'vm-password').length > i || said().includes('sorry'), 12_000);
      if (said().includes('sorry')) break;
      await call.press(pins[i]);
    }
    if (stay) return call;
    await until(`an answer; heard ${said().join(' ')}`, () => ['auth-thankyou', 'vm-goodbye', 'sorry'].some((s) => said().includes(s)), 12_000);
    if (said().includes('auth-thankyou')) await hears('vm-youhave');
    else await until('the switch to hang up', () => call.ended);
    if (!call.ended) await call.bye();
    await quiet();
    return said().includes('auth-thankyou') ? 'in' : said().includes('sorry') ? 'locked' : 'refused';
  }
  const counted = (door, mailbox = '1002', t = A) =>
    db.prepare('SELECT coalesce(sum(tries), 0) AS n FROM voicemail_pin_tries WHERE tenant_id = ? AND mailbox = ? AND door = ?').get(t, mailbox, door).n;
  const settles = (what, n, ...of) => until(`${what} to count ${n}`, () => counted(...of) === n, 5000);

  test('every way in opens the mailbox on the right PIN, and counts the wrong ones', async () => {
    const mine = await pbx.phone(user(A, 'p1002'));
    const other = await pbx.phone(user(A, 'p1001'));
    const outside = await sipHandset({ port: pbx.port, address: '127.0.0.61', user: '+13035550100' });
    // What it is dialled from, what is dialled, and the mailbox keyed.
    const ways = [
      ['*97', mine, '*97', null, 'own', '1002'],
      ['*98', other, '*98', '1002#', 'phone', '1002'],
      ['*98 without pound', other, '*98', '1002', 'phone', '1002'],
      ['*98 and only pound', mine, '*98', '#', 'phone', '1002'],
      ['*98 with the number on it', other, '*981002', null, 'phone', '1002'],
      ['* at a greeting, from outside', outside, `+1212555${1000 + A}`, 'greeting', 'phone', '1002'],
      ['* at a menu', other, '700', 'menu', 'phone', '1002'],
    ];
    for (const [name, phone, dialled, keyed, door, mailbox] of ways) {
      const go = async (pins) => {
        if (keyed !== 'greeting' && keyed !== 'menu') return login(phone, dialled, { box: keyed, pins });
        fresh();
        const { status, call } = await phone.dial(dialled);
        assert.equal(status, 200, name);
        await until(`something to press * at; heard ${said()}`, () => said().length > 0);
        await until(`the login; heard ${said()}`, async () => {
          if (said().includes('vm-extension')) return true;
          await call.press('*');
          await new Promise((r) => setTimeout(r, 400));
          return false;
        });
        await call.press('1002#');
        for (let i = 0; i < pins.length; i++) {
          await until('a PIN prompt', () => said().filter((s) => s === 'vm-password').length > i);
          await call.press(pins[i]);
        }
        await until(`an answer; heard ${said()}`, () => ['auth-thankyou', 'vm-goodbye'].some((s) => said().includes(s)));
        if (said().includes('auth-thankyou')) await hears('vm-youhave');
        else await until('the switch to hang up', () => call.ended);
        if (!call.ended) await call.bye();
        await quiet();
        return said().includes('auth-thankyou') ? 'in' : 'refused';
      };
      assert.equal(await go([WRONG, RIGHT]), 'in', name);
      // Counted as it was asked for, and taken off again when it was right.
      const steps = [...pbx.log().slice(mark).matchAll(/MailboxPin,VTenant: (\d+),VStep: (\w+),VBox: (\d+),VDoor: (\w+)/g)].map((m) => m.slice(1).join(' '));
      assert.deepEqual(steps, [`${A} try ${mailbox} ${door}`, `${A} ok ${mailbox} ${door}`], name);
      await settles(`${name}: a right PIN`, 0, door, mailbox);
      assert.match(pbx.log().slice(mark), new RegExp(`VoiceMailMain\\([^)]*"1002@tenant-${A},s"`), name);
      forget();
    }
    outside.close();
  });

  test('ten wrong from outside lock every other telephone, and not the person’s own', async () => {
    const mine = await pbx.phone(user(A, 'p1002'));
    const other = await pbx.phone(user(A, 'p1001'));
    const theirs = await pbx.phone(user(B, 'p1001'));
    for (let i = 0; i < 4; i++) assert.equal(await login(other, '*981002', { pins: [WRONG, WRONG, WRONG] }), 'refused', `call ${i + 1}`);
    await until('the lock', () => lock.locksOn(A, '1002').length);
    await until('the switch to have it', () => /1002-phone/.test(pbx.cli(`database show vmlock/${A}`)));
    // The right PIN is no use, by any of the ways that count together.
    assert.equal(await login(other, '*981002'), 'locked');
    assert.ok(!said().includes('vm-password'), 'no PIN is asked for');
    assert.equal(await login(other, '*98', { box: '1002#', pins: [RIGHT] }), 'locked');
    assert.equal(await login(mine, '*98', { box: '1002#', pins: [RIGHT] }), 'locked');
    // Their own phone, the other mailboxes and the other account's 1002 are as they were.
    assert.equal(await login(mine, '*97', { pins: [RIGHT] }), 'in');
    assert.equal(await login(mine, '*981001', { pins: [RIGHT] }), 'in');
    assert.equal(await login(theirs, '*981002', { pins: [RIGHT] }), 'in');
    // The portal restarted: the switch still knows.
    portal.client.close();
    assert.equal(await login(other, '*981002'), 'locked');
    await connect();
    // An administrator lets it in again.
    assert.equal(await lock.clearLocks({ tenantId: A, mailbox: '1002', driver: portal }), 1);
    assert.equal(await login(other, '*981002', { pins: [RIGHT] }), 'in');
  });

  test('ten wrong on the person’s own phone lock that, and calling in still works', async () => {
    const mine = await pbx.phone(user(A, 'p1002'));
    const other = await pbx.phone(user(A, 'p1001'));
    db.prepare("INSERT INTO voicemail_pin_tries (tenant_id, mailbox, door, call_id, tries) VALUES (?, '1002', 'own', 'earlier', 7)").run(A);
    assert.equal(await login(mine, '*97', { pins: [WRONG, WRONG, WRONG] }), 'refused');
    await until('the switch to have it', () => /1002-own/.test(pbx.cli(`database show vmlock/${A}`)));
    assert.equal(await login(mine, '*97'), 'locked');
    assert.equal(await login(other, '*981002', { pins: [RIGHT] }), 'in');
  });

  test('* at the PIN goes back to which mailbox, and cannot move the guessing elsewhere', async () => {
    const other = await pbx.phone(user(A, 'p1001'));
    const call = await login(other, '*981002', { pins: [WRONG], stay: true });
    await until('the second prompt', () => said().filter((s) => s === 'vm-password').length === 2);
    await call.press('*#');
    await hears('vm-extension');
    await until('the guess before the *', () => counted('phone') > 1);
    await call.press('1003#');
    await until('the third prompt', () => said().filter((s) => s === 'vm-password').length === 3);
    await until('1003 to be counted', () => counted('phone', '1003') === 1);
    assert.equal(counted('phone', '1001'), 0, 'the caller’s own mailbox was not put in its place');
    await call.press(RIGHT);
    await hears('auth-thankyou');
    await settles('1003 opened', 0, 'phone', '1003');
    await call.bye();
  });

  test('hanging up at the PIN is told from being hung up on', async () => {
    const other = await pbx.phone(user(A, 'p1001'));
    const call = await login(other, '*981002', { stay: true });
    await hears('vm-password');
    await call.bye();
    await quiet();
    await new Promise((r) => setTimeout(r, 300));
    assert.ok([1, 2].includes(counted('phone')), 'not three');
  });

  test('no more than three calls are asked for the same PIN at once', async () => {
    const calls = [];
    for (let i = 0; i < 3; i++) calls.push(await login(await pbx.phone(user(A, i % 2 ? 'p1001' : 'p1003')), '*981002', { stay: true }));
    await until('three at the prompt', () => counted('phone') === 3);
    const fourth = await pbx.phone(user(A, 'p1006'));
    assert.equal(await (async () => { fresh(); const { call } = await fourth.dial('*981002'); await hears('sorry'); if (!call.ended) await call.bye(); return counted('phone'); })(), 3);
    // Another mailbox, and the owner's own phone, are not in the way of that.
    fresh();
    const { call: own } = await (await pbx.phone(user(A, 'p1002'))).dial('*97');
    await hears('vm-password');
    await own.bye();
    for (const c of calls) await c.bye();
  });

  test('a mailbox with no PIN lets nobody in', async () => {
    const other = await pbx.phone(user(A, 'p1001'));
    assert.equal(await login(other, '*98650', { pins: ['#', '0000#', '#'] }), 'refused');
  });

  test('with the portal away a caller has three tries, and is let in on the right one', async () => {
    portal.client.close();
    const other = await pbx.phone(user(A, 'p1001'));
    assert.equal(await login(other, '*981002', { pins: [WRONG, RIGHT] }), 'in');
    assert.equal(await login(other, '*981002', { pins: [WRONG, WRONG, WRONG] }), 'refused');
    await connect();
  });
});

describe('the portal', () => {
  let portal;
  let box;
  before(async () => {
    portal = await demoPortal({ prefix: 'vm-lock-portal-' });
    box = portal.inDb(`
      const b = db.prepare("SELECT b.*, e.user_id FROM voicemail_boxes b JOIN extensions e ON e.id = b.extension_id JOIN users u ON u.id = e.user_id AND u.email = 'user@acme.demo.com'").get();
      db.prepare("INSERT INTO voicemail_pin_locks (tenant_id, mailbox, door, locked_until) VALUES (?, ?, 'phone', datetime('now', '+15 minutes'))").run(b.tenant_id, b.mailbox);
      return b;`);
  });
  after(() => portal.stop());

  test('the page is told, the person cannot lift it, another account cannot see it, an administrator can lift it', async () => {
    const list = async (email, q = '') => (await portal.call(`/voicemail/boxes${q}`, { token: await portal.login(email) })).body.data.find((b) => b.id === box.id);
    assert.deepEqual((await list(ADMIN)).locks.map((l) => l.door), ['phone']);
    const unlock = async (email) => portal.call(`/voicemail/boxes/${box.id}/unlock`, { method: 'POST', token: await portal.login(email) });
    assert.equal((await unlock('admin@beacon.demo.com')).status, 404);
    assert.equal((await portal.call(`/voicemail/boxes/${box.id}/unlock`, { method: 'POST' })).status, 401);
    const r = await unlock(ADMIN);
    assert.equal(r.status, 200);
    assert.equal(r.body.data.lifted, 1);
    assert.deepEqual((await list(ADMIN)).locks, []);
    assert.equal((await unlock(ADMIN)).body.data.lifted, 0, 'nothing to lift is not an error');
    const log = portal.inDb(`return db.prepare("SELECT actor_email, tenant_id FROM audit_log WHERE action = 'voicemail.unlocked'").all()`);
    assert.deepEqual(log, [{ actor_email: ADMIN, tenant_id: box.tenant_id }]);
    assert.equal((await unlock(SUPER)).status, 200);
  });
});
