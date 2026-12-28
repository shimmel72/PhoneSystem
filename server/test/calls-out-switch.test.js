import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sameNumbers, slugOf } from './helpers/same-numbers.js';
import { AMI_SECRET, NO_SWITCH, startSwitch, until } from './helpers/real-switch.js';
import { sdp, sipHandset } from './helpers/sip-handset.js';

/**
 * What an outside review of the calling rules found by ringing a real switch,
 * with the portal connected to it: 911 with a plus in front, a phone that
 * answers a ring nobody else placed by sending it to a trunk, what is written
 * down about a refused call, a number with something after it, and the
 * carrier's own word on who is calling.
 *
 * Everything that leaves goes to a pretend carrier on this machine, one for
 * each account and one for 911.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calls-out-'));
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'spool', 'voicemail'),
  CDR_BACKFILL_FILE: 'off', MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'outbox'), SWITCH_TIMEZONE: '',
});
for (const name of ['AMI_HOST', 'OUTBOUND_DIAL_FORMAT', 'SPAM_VERSTAT_HEADERS', 'SPAM_CARRIER_HEADERS', 'DIAL_988_AS', 'DIAL_711_AS']) delete process.env[name];

const { db, migrate } = await import('../src/db/index.js');
const render = await import('../src/services/asterisk.js');
const { renderQueuesConf } = await import('../src/services/queue-config.js');

// May not ring abroad or premium; may ring anywhere; on hold for an unpaid bill.
const [CLOSED, OPEN, HELD] = [1, 11, 13];
const ACCOUNTS = [CLOSED, OPEN, HELD];
migrate();
sameNumbers(db, { accounts: ACCOUNTS, trunkHost: (t) => `127.0.0.${70 + t}` });
db.prepare('UPDATE tenants SET international_enabled = 0, premium_enabled = 0 WHERE id = ?').run(CLOSED);
db.prepare('UPDATE tenants SET calling_restricted = 1 WHERE id = ?').run(HELD);
db.prepare("INSERT INTO extensions (tenant_id, number, display_name) VALUES (?, '1911', 'Nineteen eleven')").run(OPEN);
// Numbers that 1911 is the start of, or one key more than.
const longLine = db.prepare("INSERT INTO extensions (tenant_id, number, display_name) VALUES (?, '19115', 'Longer')").run(CLOSED).lastInsertRowid;
db.prepare("INSERT INTO devices (tenant_id, extension_id, label, kind, sip_username, sip_password, transport, status) VALUES (?, ?, 'long', 'desk_phone', ?, 'scratch-Secret-1', 'transport-udp', 'active')").run(CLOSED, longLine, `${slugOf(CLOSED)}-long`);
db.prepare("INSERT INTO ring_groups (tenant_id, name, number, members) VALUES (?, 'Longer', '19881', '[\"1002\"]')").run(CLOSED);
db.prepare("INSERT INTO extensions (tenant_id, number, display_name) VALUES (?, '191', 'Shorter')").run(HELD);
// Open around the clock, or who a call from outside rings depends on the day this is run.
for (const table of ['business_hours', 'holidays']) db.prepare(`DELETE FROM ${table} WHERE tenant_id = ?`).run(CLOSED);
const phoneOf = (t, name) => `${slugOf(t)}-${name}`;

after(() => fs.rmSync(dir, { recursive: true, force: true }));

const section = (text, name) => text.split(/^(?=\[)/m).find((s) => s.startsWith(`[${name}]`)) ?? '';

describe('the files the switch is given', () => {
  test('911, 933, 988 and 711 are the same number with a + or a +1 in front, on every account', () => {
    for (const t of ACCOUNTS) {
      const own = section(render.renderDialplan(t), `tenant-${t}`);
      for (const n of ['911', '933', '988', '711']) {
        for (const prefix of ['+', '+1']) assert.ok(own.includes(`\nexten => ${prefix}${n},1,Goto(${n},1)\n`), `account ${t} has no ${prefix}${n}`);
      }
      // 1911 is how an extension begins, or is one, or was one until yesterday.
      assert.doesNotMatch(own, /^exten => 1(911|933|988|711),1,(?!NoOp\(Nineteen)/m, `account ${t}`);
    }
  });

  test('no line is cut short by a semicolon nobody escaped', () => {
    // It starts a comment, wherever it is, and the switch runs what is left.
    for (const t of ACCOUNTS) {
      for (const line of `${render.renderDialplan(t)}\n${render.renderOutbound()}\n${render.renderFromPstn()}`.split('\n')) {
        const said = /^( same|exten) *=>/.test(line) ? line.split(/(?<!\\);/)[0] : '';
        const count = (c) => said.split(c).length;
        assert.equal(count('('), count(')'), line);
      }
    }
  });

  test('every ring the switch places for itself is watched for a redirect', () => {
    const plan = render.renderDialplan(CLOSED);
    assert.match(section(plan, 'redirected-1'), /IMPORT\(\$\{NEWLEG\},FORWARDERNAME\)\}" = "\$\{CHANNEL\}"\]\?SoftHangup\(\$\{NEWLEG\}\)/);
    for (const [, options] of section(plan, 'e911-alert-1').matchAll(/Dial\([^,]+,\d+(.*)\)$/gm)) assert.equal(options, ',b(redirpre-1^s^1)');
    assert.match(section(plan, 'page-headers-1'), /Gosub\(redirpre-1,s,1\)/);
  });

  test('a call a carrier has just brought in is looked for on the way out, and never on the way to 911', () => {
    let looked = 0;
    for (const t of ACCOUNTS) {
      const own = section(render.renderDialplan(t), `tenant-${t}`);
      for (const entry of own.split(/^(?=exten => )/m)) {
        const [, number] = /^exten => ([^,]+),1,/.exec(entry) ?? [];
        if (!number) continue;
        const checks = entry.includes(`?stray-${t},`);
        if (/(?:911|933|988|711)$/.test(number)) assert.equal(checks, false, `${number} on account ${t}`);
        if (/Goto\(outbound,/.test(entry) && !/(?:911|933|988|711)$/.test(number)) {
          assert.ok(checks && entry.indexOf('?stray-') < entry.indexOf('CALL_DIRECTION=outbound'), `${number} on account ${t}`);
          looked++;
        }
      }
    }
    assert.ok(looked > 8, String(looked));
  });

  test('only what is before a semicolon is dialled', () => {
    assert.match(section(render.renderOutbound(), 'outbound-tenant-11'), /^exten => _\+X\.,1,Set\(DIALNUM=\$\{FILTER\(0-9\+\*#,\$\{CUT\(EXTEN,\\;,1\)\}\)\}\)$/m);
  });
});

describe('the record of a refused call', () => {
  const driver = new render.AmiDriver({ host: '127.0.0.1', port: 9, username: 'u', password: 'p', reconnect: false });
  let n = 0;
  const file = (more) => {
    const id = `made-up-${n++}`;
    driver.client.emit('event', {
      Event: 'Cdr', AccountCode: `tenant-${CLOSED}`, UniqueID: id, StartTime: '2026-12-26 10:00:00', EndTime: '2026-12-26 10:00:05', Source: '+12125551001',
      Channel: 'PJSIP/same-1-p1002-00000001', DestinationChannel: '', Disposition: 'ANSWERED', Duration: '5', BillableSeconds: '5', CallDirection: 'outbound', ...more,
    });
    return db.prepare('SELECT dst, disposition, billsec FROM cdrs WHERE uniqueid = ?').get(id);
  };

  test('has the number that was dialled, and is not an answered call', () => {
    for (const reason of ['intl', 'premium', 'malformed', 'ceiling', 'dno']) {
      assert.deepEqual({ ...file({ Destination: reason, DialedNumber: '+18765551212' }) }, { dst: '+18765551212', disposition: 'FAILED', billsec: 0 }, reason);
    }
    // A switch still on its old files sends no number: as it was.
    assert.equal(file({ Destination: 'intl' }).dst, 'intl');
    // An outside caller sent on to a number the account may not ring did reach the account.
    assert.deepEqual({ ...file({ Destination: 'intl', DialedNumber: '+12125551001', CallDirection: 'inbound' }) }, { dst: '+12125551001', disposition: 'ANSWERED', billsec: 5 });
    // And nothing else takes the field for a number dialled.
    assert.equal(file({ Destination: '+12125550123', DialedNumber: '+12125551001' }).dst, '+12125550123');
  });
});

describe('on a real switch', { skip: NO_SWITCH }, () => {
  let pbx;
  let portal;
  const carriers = {};
  let got = [];
  let answers;
  let writePlan;
  const yes = (address) => ({ status: 200, reason: 'OK', body: sdp(address) });
  const busy = { status: 486, reason: 'Busy Here' };
  const uri = (m) => decodeURIComponent(m.uri.replace(/^sip:/, '').replace(/@.*/, ''));
  const sent = () => got.map(([by, m]) => `${by} ${uri(m)}`);
  const channels = () => pbx.cli('core show channels concise').split('\n').map((l) => l.split('!')[0]);
  const phone = (t, name, more = {}) => pbx.phone({ user: phoneOf(t, name), password: 'scratch-Secret-1', domain: `${slugOf(t)}.example.com`, ...more });
  // An account that records has its calls answered by the notice, and what a
  // call then does comes a moment after the phone hears "answered".
  const leaves = (what, name) => until(`${what} to reach carrier ${name}`, () => got.some(([by]) => by === name), 5_000);
  const quiet = () => until('the calls to end', () => channels().filter(Boolean).length === 0);

  before(async () => {
    const carrier = async (name, address) => {
      carriers[name] = await sipHandset({ port: 0, address, reply: (m) => { got.push([name, m]); return answers(name, address); } });
    };
    for (const t of ACCOUNTS) {
      await carrier(t, `127.0.0.${70 + t}`);
      db.prepare("UPDATE trunks SET port = ? WHERE owner_type = 'tenant' AND owner_id = ?").run(carriers[t].port, t);
    }
    await carrier('emergency', '127.0.0.70');
    writePlan = (put) => put('extensions.conf', [...ACCOUNTS.map((t) => render.renderDialplan(t)), render.renderOutbound(), render.renderFromPstn()].join('\n').replaceAll('TrySystem(', 'NoOp('));
    pbx = await startSwitch({
      dir,
      write: (put, { transport }) => {
        put('pjsip.conf', [
          transport, ...ACCOUNTS.map((t) => render.renderPjsipConf(t)), render.renderTrunks(),
          `[telnyx-emergency]\ntype=aor\ncontact=sip:127.0.0.70:${carriers.emergency.port}\n[telnyx-emergency]\ntype=endpoint\naors=telnyx-emergency\ndisallow=all\nallow=ulaw\nsend_pai=yes\ncontext=nowhere\n`,
        ].join('\n').replaceAll('transport-wss', 'transport-udp'));
        writePlan(put);
        put('queues.conf', renderQueuesConf());
        put('voicemail.conf', render.renderVoicemailConf());
        for (const name of ['cdr.conf', 'cdr_manager.conf']) put(name, fs.readFileSync(path.join(import.meta.dirname, '../../deploy/asterisk', name), 'utf8'));
      },
    });
    portal = new render.AmiDriver({ host: '127.0.0.1', port: pbx.amiPort, username: 'portal', password: AMI_SECRET });
    await portal.ready;
  });
  after(async () => {
    portal?.client.close();
    await pbx?.stop();
    Object.values(carriers).forEach((c) => c.close());
  });
  beforeEach(() => {
    got = [];
    answers = () => busy;
  });

  test('+911 is 911: the emergency route, the registered address, and the Emergency page', async () => {
    for (const t of ACCOUNTS) {
      const desk = await phone(t, 'desk');
      for (const [dialled, number] of [['911', '911'], ['+911', '911'], ['+1911', '911'], ['+933', '933'], ['+1933', '933']]) {
        await quiet();
        got = [];
        const seen = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM emergency_calls').get().id;
        await desk.dial(dialled);
        await leaves(dialled, 'emergency');
        assert.equal(sent()[0], `emergency ${number}`, `${dialled} on account ${t} went to ${sent()}`);
        assert.ok(!sent().some((s) => s.includes('+')), `${dialled} on account ${t} was also sent as ${sent()}`);
        const from = got[0][1].headers.find(([name]) => name.toLowerCase() === 'from')[1];
        assert.match(from, new RegExp(`sip:from-${t}@`), `${dialled} did not say which address it is from`);
        const row = await until(`${dialled} to be listed`, () => db.prepare('SELECT * FROM emergency_calls WHERE tenant_id = ? AND id > ?').get(t, seen));
        assert.equal(row.kind, number);
      }
      for (const [dialled, number] of [['+988', '988'], ['+1988', '988'], ['+711', '711'], ['+1711', '711']]) {
        await quiet();
        got = [];
        await desk.dial(dialled);
        await leaves(dialled, t);
        assert.equal(sent()[0], `${t} ${number}`, `${dialled} on account ${t}`);
      }
    }
  });

  test('1911 and the like, without the plus, call nobody who was not meant', async () => {
    const seen = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM emergency_calls').get().id;
    for (const t of ACCOUNTS) {
      const desk = await phone(t, 'desk');
      for (const dialled of ['1911', '1933', '1988', '1711']) {
        await quiet();
        got = [];
        const { status, call } = await desk.dial(dialled);
        // On one of these accounts 1911 is somebody, and answers.
        if (t !== OPEN || dialled !== '1911') assert.ok(status >= 400, `${dialled} on account ${t}: ${status}`);
        if (call && !call.ended) await call.bye();
        await quiet();
        assert.deepEqual(sent(), [], `${dialled} on account ${t}`);
        // A phone sending one digit at a time is told to go on.
        if (t === CLOSED && ['1911', '1988'].includes(dialled)) assert.equal(status, 484, dialled);
      }
    }
    // And when it has, the extension rings.
    const long = await phone(CLOSED, 'long');
    const { call } = await (await phone(CLOSED, 'desk')).dial('19115');
    await until('19115 to ring', () => long.rung.length);
    if (call && !call.ended) await call.bye();
    await quiet();
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM emergency_calls WHERE id > ?').get(seen).n, 0);
  });

  test('a call to +911 while the portal was away is still known for one in the switch’s record', async () => {
    db.prepare('DELETE FROM cdrs').run();
    await (await phone(CLOSED, 'desk')).dial('+911');
    await until('the record', () => db.prepare("SELECT 1 FROM cdrs WHERE dst = '911'").get());
  });

  test('a phone the switch rings for itself cannot send the call to a trunk', async () => {
    answers = (name, address) => yes(address);
    // A call that has nothing to do with it, by the same trunk, to be left alone.
    const other = await (await phone(OPEN, 'p1003')).dial('2125550100');
    assert.equal(other.status, 200);
    await leaves('the other call', OPEN);
    const [trunk] = channels().filter((c) => c.startsWith('PJSIP/trunk-'));
    const mine = () => channels().filter((c) => /^(PJSIP\/trunk-|Local\/19)/.test(c) && c !== trunk);

    const pager = await phone(CLOSED, 'p1003');
    const ring = {
      'click-to-call': ['p1002', () => portal.originate({ tenantId: CLOSED, from: '1002', to: '1003' })],
      'click-to-call on an account on hold': ['p1002', () => portal.originate({ tenantId: HELD, from: '1002', to: '1003' }), HELD],
      'a supervisor listening in': ['p1001', () => portal.monitorCall({ tenantId: CLOSED, supervisorNumber: '1001', targetNumber: '1003', mode: 'listen', letter: 'l' })],
      'a page': ['p1002', () => void pager.dial('730').catch(() => {})],
      'the 911 alert': ['p1002', () => portal.ringEmergencyAlert({ tenantId: CLOSED, kind: '933', from: '1003', uniqueid: `x-${got.length}-${Date.now()}` })],
    };
    const by = trunk.replace(/^PJSIP\/|-[0-9a-f]+$/g, '');
    for (const to of [`PJSIP/19005550123%40${by}`, `Local/19005550123%40outbound-tenant-${OPEN}`]) {
      for (const [what, [name, go, t = CLOSED]] of Object.entries(ring)) {
        got = [];
        const moved = () => ({ status: 302, reason: 'Moved Temporarily', contact: `<sip:${to}@x.example.com>` });
        const bad = await phone(t, name, { reply: moved });
        const refusals = () => pbx.log().split(`tried ${decodeURIComponent(to)} - refused:`).length;
        const before = refusals();
        await go();
        await until(`${what} to be redirected`, () => bad.rung.length && refusals() > before);
        assert.equal(bad.rung.length, 1);
        await until(`${what}, sent to ${to}, to be cut off`, () => mine().length === 0, 3_000);
        await new Promise((r) => setTimeout(r, 300));
        assert.deepEqual(mine(), [], `${what} is still up`);
        assert.ok(channels().includes(trunk), `${what} took somebody else's call with it`);
        for (const c of channels().filter((x) => x.startsWith(`PJSIP/${phoneOf(CLOSED, 'p1003')}`))) pbx.cli(`channel request hangup ${c}`);
      }
    }
    await other.call.bye();
    await quiet();
    const logged = db.prepare("SELECT detail FROM audit_log WHERE action = 'call.refused' AND tenant_id = ?").all(CLOSED).map((r) => JSON.parse(r.detail));
    assert.ok(logged.some((d) => d.phone === phoneOf(CLOSED, 'p1002') && /password/.test(d.why)));
  });

  test('one phone doing that does not stop the 911 alert ringing the others', async () => {
    const line = db.prepare("SELECT id FROM extensions WHERE tenant_id = ? AND number = '1002'").get(CLOSED).id;
    const web = db.prepare('SELECT id FROM devices WHERE sip_username = ?').get(phoneOf(CLOSED, 'web'));
    assert.ok(web && line, 'the alert line has a second phone');
    answers = () => ({ status: 180, reason: 'Ringing' });
    const good = await phone(CLOSED, 'web', { reply: () => ({ status: 180, reason: 'Ringing' }) });
    await phone(CLOSED, 'p1002', { reply: () => ({ status: 302, reason: 'Moved Temporarily', contact: `<sip:PJSIP/19005550123%40${render.trunkId(render.outboundTrunkFor(OPEN))}@x.example.com>` }) });
    await portal.ringEmergencyAlert({ tenantId: CLOSED, kind: '933', from: '1003', uniqueid: `y-${Date.now()}` });
    await until('the redirect to reach the carrier', () => sent().length);
    await new Promise((r) => setTimeout(r, 1_000));
    assert.equal(good.rung.length, 1);
    assert.equal(good.cancelled.length, 0, 'the other phone stopped ringing');
    assert.deepEqual(channels().filter((c) => c.startsWith('PJSIP/trunk-')), []);
    pbx.cli('channel request hangup all');
    await quiet();
  });

  test('the call history has the number of a call that was refused', async () => {
    db.prepare('DELETE FROM cdrs').run();
    const p = await phone(CLOSED, 'p1002');
    const last = (dst) => until(`the record of ${dst}`, () => db.prepare('SELECT * FROM cdrs WHERE dst = ? ORDER BY id DESC').get(dst), 6_000);
    // This account records its calls, and its notice answers before the check.
    for (const [dialled, dst] of [['8765551212', '+18765551212'], ['19005551212', '+19005551212'], ['011442071234567', '+442071234567']]) {
      const { call } = await p.dial(dialled);
      const row = await last(dst);
      assert.deepEqual([row.direction, row.disposition, row.billsec, row.line_extension], ['outbound', 'FAILED', 0, '1002'], dialled);
      if (call && !call.ended) await call.bye();
    }
    const held = await phone(HELD, 'p1002');
    await held.dial('8765551212');
    await last('8765551212');
    // Taken back because the phone it rang sent it to a trunk: the record is of ringing that phone.
    answers = (name, address) => yes(address);
    await phone(CLOSED, 'p1003', { reply: () => ({ status: 302, reason: 'Moved Temporarily', contact: '<sip:PJSIP/19005550123%40trunk-2@x.example.com>' }) });
    await p.dial('1003');
    await last('1003');
    assert.deepEqual(db.prepare("SELECT dst FROM cdrs WHERE dst GLOB '[a-z]*'").all(), []);
  });

  test('what comes after a number is not more of the number', async () => {
    for (const [dialled, number] of [['+12125550123;ext=123', '+12125550123'], ['+12125550123;npdi', '+12125550123'], ['+12125550123;phone-context=+44', '+12125550123'], ['+1-212-555-0123', '+12125550123']]) {
      for (const t of [CLOSED, OPEN]) {
        got = [];
        const { call } = await (await phone(t, 'p1002')).dial(dialled);
        await leaves(dialled, t);
        if (call && !call.ended) await call.bye();
        await quiet();
        assert.deepEqual(sent(), [`${t} ${number}`], dialled);
      }
    }
    got = [];
    const { call } = await (await phone(CLOSED, 'p1002')).dial('+18765551212;ext=1');
    await until('the refusal', () => /Executing \[intl@outbound-tenant-1:1\]/.test(pbx.log().split('+18765551212;ext=1').at(-1)));
    if (call && !call.ended) await call.bye();
    await quiet();
    assert.deepEqual(sent(), []);
  });

  test('an outside caller passed on to an outside number gets there, and shows the account’s number', async () => {
    db.prepare("DELETE FROM call_blocks WHERE tenant_id = ? AND kind = 'anonymous'").run(CLOSED);
    writePlan(pbx.put);
    pbx.cli('dialplan reload');
    const desk = await phone(CLOSED, 'p1001', { reply: () => yes('127.0.0.1') });
    const passOn = async (user, to) => {
      answers = (name, address) => yes(address);
      got = [];
      db.prepare('DELETE FROM cdrs').run();
      const { status, call } = await (await pbx.sip({ address: `127.0.0.${70 + CLOSED}`, user })).dial(`+1212555${1000 + CLOSED}`);
      assert.equal(status, 200, user);
      await until('the desk to have it', () => desk.taken.length);
      // It hears a beep before it is joined to the caller.
      await until('the two to be joined', () => /2\s+(basic|simple_bridge)/.test(pbx.cli('bridge show all')));
      assert.equal(await desk.taken.pop().transfer(to), 202);
      return call;
    };
    // With its plus, without, and what is sent for somebody who hides theirs.
    for (const user of ['+13105550100', '3105550101', 'Anonymous', 'anonymous']) {
      const call = await passOn(user, '3105550199');
      await leaves(`the call of ${user}`, CLOSED);
      await new Promise((r) => setTimeout(r, 500));
      assert.deepEqual(sent(), [`${CLOSED} +13105550199`], user);
      assert.match(got[0][1].headers.find(([n]) => n.toLowerCase() === 'from')[1], new RegExp(`<sip:\\+1212555${1000 + CLOSED}@`), user);
      assert.equal(call.ended, false, `${user} was hung up on`);
      await call.bye();
      await quiet();
      const rows = await until('the record of it', () => { const r = db.prepare('SELECT * FROM cdrs').all(); return r.some((x) => x.dst === '+13105550199' || x.dst === '3105550199') && r; });
      for (const r of rows.filter((x) => /3105550199$/.test(x.dst))) assert.deepEqual([r.tenant_id, r.direction, r.disposition], [CLOSED, 'outbound', 'ANSWERED'], user);
    }
    // And no further than somebody here could ring.
    const from = pbx.log().length;
    const abroad = await passOn('+13105550100', '8765551212');
    await until('the refusal', () => /Executing \[intl@outbound-tenant-1:1\]/.test(pbx.log().slice(from)));
    assert.deepEqual(sent(), []);
    if (!abroad.ended) await abroad.bye();
    await quiet();
  });

  test('a call in on an account’s own trunk for a number that is not in the portal does not go back out', async () => {
    answers = (name, address) => yes(address);
    db.prepare('DELETE FROM cdrs').run();
    got = [];
    const rung = [];
    for (const t of [CLOSED, OPEN]) {
      for (const user of ['+13105550177', '3105550177']) {
        const caller = await pbx.sip({ address: `127.0.0.${70 + t}`, user });
        for (const to of ['+12165559999', '12165559999', '2165559999', '01144201234567', '+44201234567', '311', '*6712165559999', '*67+12165559999']) {
          rung.push(caller.dial(to).then(({ status }) => [status, `${user} to ${to} on account ${t}`]));
        }
      }
    }
    // All at once: each is told in words that the number is not in service.
    for (const [status, which] of await Promise.all(rung)) assert.equal(status, 404, which);
    await quiet();
    assert.deepEqual(sent(), []);
    // On the page as a call that came in and was not answered.
    // Theirs only: the last of the test before this one can still be being written.
    const rows = await until('the records', () => { const r = db.prepare("SELECT * FROM cdrs WHERE src LIKE '%3105550177'").all(); return r.length >= rung.length && r; });
    for (const r of rows) assert.deepEqual([r.direction, r.disposition === 'ANSWERED', r.billsec], ['inbound', false, 0], r.dst);
    assert.ok(rows.some((r) => r.tenant_id === OPEN && r.dst === '+12165559999' && r.src === '+13105550177'));

    // Somebody a phone here is talking to, on a leg that never had a direction
    // (an outside number behind a key of the menu), and is passed on: that is a call out.
    const desk = await phone(CLOSED, 'p1002');
    const placed = await desk.dial('700');
    await until('the menu', () => /WaitExten|Background/.test(pbx.log().split('Executing [700@').at(-1)));
    await new Promise((r) => setTimeout(r, 500));
    await placed.call.press('8');
    await leaves('the first call', CLOSED);
    await until('the two to be joined', () => /2\s+(basic|simple_bridge)/.test(pbx.cli('bridge show all')));
    got = [];
    assert.equal(await placed.call.transfer('3105550188'), 202);
    await until('the second', () => sent().includes(`${CLOSED} +13105550188`));
    pbx.cli('channel request hangup all');
    await quiet();
  });

  /** Rings the account from outside with these headers, as Bob or as `user`: what became of it. */
  const ringIn = async (h, headers, user = '+13105550100') => {
    const caller = await pbx.sip({ address: `127.0.0.${70 + CLOSED}`, user, shows: 'Bob' });
    const before = h.invites.length;
    const { status, call } = await caller.dial(`+1212555${1000 + CLOSED}`, headers);
    if (status !== 200) return { status, rang: h.invites.length > before };
    await until('the phone to ring', () => h.invites.length > before);
    const label = h.invites.at(-1).headers.find(([n]) => n.toLowerCase() === 'from')[1];
    await call.bye();
    return { status, rang: true, label };
  };

  test('a filter from before the update refuses nobody for what the carrier says of them', async () => {
    // Set to refuse everything, by somebody who never saw it refuse anything.
    db.prepare("UPDATE spam_settings SET fraud_action = 'reject', spam_action = 'reject', possible_action = 'reject' WHERE tenant_id = ?").run(CLOSED);
    writePlan(pbx.put);
    pbx.cli('dialplan reload');
    const h = await phone(CLOSED, 'p1001', { reply: () => yes('127.0.0.1') });
    const telnyx = (verdict, from = '+13105550100') => [['P-Asserted-Identity', `"John Doe" <sip:${from}@sip.telnyx.com;verstat=${verdict}>`]];
    for (const [verdict, shown] of [['TN-Validation-Failed', 'FRAUD Bob'], ['No-TN-Validation', 'Bob'], ['TN-Validation-Passed', 'Bob'], ['TN-Validation-Passed-C', 'Bob']]) {
      const { status, label } = await ringIn(h, telnyx(verdict));
      assert.equal(status, 200, verdict);
      assert.match(label, new RegExp(`^"?${shown}"? <`), verdict);
    }
    // The account's own list acts as it always did, whatever the carrier adds.
    for (const headers of [[], telnyx('TN-Validation-Failed', '+12125558888'), telnyx('No-TN-Validation', '+12125558888')]) {
      const { status, rang } = await ringIn(h, headers, '+12125558888');
      assert.ok(status >= 400 && !rang, `a listed number rang: ${status}`);
    }
  });

  test('the carrier’s word that a number is false is heard, once the filter has been saved', async () => {
    db.prepare("UPDATE spam_settings SET fraud_action = 'reject', possible_action = 'ring', verification_acts = 1 WHERE tenant_id = ?").run(CLOSED);
    writePlan(pbx.put);
    pbx.cli('dialplan reload');
    // Attached to the address where the standard puts it, among other things there, or in a header of its own.
    const pai = (more, name = '') => [['P-Asserted-Identity', `${name}<sip:+13105550100@carrier.example.com${more}>`]];
    const h = await phone(CLOSED, 'p1001', { reply: () => yes('127.0.0.1') });
    const calls = [
      [pai(';verstat=TN-Validation-Failed'), 'fraud'],
      [pai(';user=phone;verstat=TN-Validation-Failed-C'), 'fraud'],
      [pai(';verstat=TN-Validation-Failed', '"Smith, Bob (HQ) "'), 'fraud'],
      [[['X-Verstat', 'TN-Validation-Failed']], 'fraud'],
      [pai(';verstat=No-TN-Validation'), 'possible'],
      [pai(';verstat=TN-Validation-Passed-A'), 'clean'],
      [pai(';user=phone'), 'clean'],
      [pai(''), 'clean'],
      [[], 'clean'],
      [pai(';verstat=")?spam,1:fraud,1)'), 'clean'],
    ];
    for (const [headers, verdict] of calls) {
      const { status, rang, label } = await ringIn(h, headers);
      const what = headers.map((x) => x.join(': ')).join() || 'nothing said';
      if (verdict === 'fraud') {
        assert.ok(status >= 400, `${what}: ${status}`);
        assert.equal(rang, false, `${what}: rang`);
      } else {
        assert.equal(status, 200, what);
        assert.equal(/MAYBE SPAM/.test(label), verdict === 'possible', `${what}: shown as ${label}`);
      }
    }
  });

  test('and the switch could read every line it was given', () => {
    const wrong = /Malformed input|regular expression|No such label|No closing parenthesis|Error in extension logic|trailing parenthesis|Function .* not registered/;
    assert.deepEqual(pbx.log().split('\n').filter((l) => wrong.test(l)), []);
  });
});
