import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { sameNumbers, slugOf } from './helpers/same-numbers.js';
import { AMI_SECRET, NO_SWITCH, startSwitch, until } from './helpers/real-switch.js';
import { sdp, sipHandset } from './helpers/sip-handset.js';
import { startServer } from './helpers/server.js';

/**
 * Which live calls the portal will end, asked of a real portal connected to a
 * real switch.
 *
 * Anybody who could sign in, a plain user's phone app included, could end any
 * call on the account through the API, a colleague's call to 911 among them.
 * Nobody may now end one to 911, 933, 988 or 711, or the dispatcher's call
 * back, from either end and whatever has been done with the call since; and
 * ordinary calls have to stay as easy to end as they were.
 *
 * Every call that leaves goes to a pretend carrier on this machine.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'end-call-'));
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'spool', 'voicemail'), FAX_DIR: path.join(dir, 'fax'),
  JWT_SECRET: 'end-call-test-secret-0123456789abcdefghijkl', CDR_BACKFILL_FILE: 'off', MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'outbox'), SWITCH_TIMEZONE: '',
});
for (const name of ['AMI_HOST', 'OUTBOUND_DIAL_FORMAT', 'DIAL_988_AS', 'DIAL_711_AS']) delete process.env[name];

const { db, migrate } = await import('../src/db/index.js');
const render = await import('../src/services/asterisk.js');
const { renderQueuesConf } = await import('../src/services/queue-config.js');

const T = 1;
const CARRIER = '127.0.0.71';
migrate();
sameNumbers(db, { accounts: [T], trunkHost: () => CARRIER });
// Open around the clock, and nothing answered by a recording notice first.
for (const table of ['business_hours', 'holidays', 'spam_settings', 'call_blocks']) db.prepare(`DELETE FROM ${table}`).run();
db.prepare("UPDATE recording_settings SET mode = 'off'").run();
const pw = bcrypt.hashSync('demo1234', 4);
db.prepare('UPDATE users SET password_hash = ?').run(pw);
db.prepare("INSERT INTO staff (email, name, password_hash, role) VALUES ('owner@example.com', 'Owner', ?, 'super_admin')").run(pw);
db.prepare("INSERT INTO staff (email, name, password_hash, role, reseller_id) VALUES ('seller@example.com', 'Seller', ?, 'reseller_admin', 1)").run(pw);
const line1003 = db.prepare("SELECT id FROM extensions WHERE number = '1003'").get().id;
db.prepare("INSERT INTO dids (reseller_id, tenant_id, e164, destination_type, destination_id) VALUES (1, ?, '+12125552003', 'extension', ?)").run(T, line1003);

const at = (name) => `${name}@${slugOf(T)}.example.com`;
const EVERYBODY = ['owner@example.com', 'seller@example.com', at('boss'), at('person1002')];
/** What an administrator, a seller and the platform see: the plain user sees no reason for a call that is not theirs. */
const STAFF = EVERYBODY.slice(0, 3);

after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('ending a live call, on a real switch', { skip: NO_SWITCH }, () => {
  let pbx;
  let carrier;
  let portal;
  let ami;
  let carrierSays;
  let writeFiles;
  /** What a save on the portal comes to. */
  const sync = () => {
    writeFiles();
    pbx.cli('module reload res_pjsip.so');
    pbx.cli('dialplan reload');
  };
  const tokens = {};
  const yes = (address = '127.0.0.1') => () => ({ status: 200, reason: 'OK', body: sdp(address) });
  const rings = () => ({ status: 180, reason: 'Ringing' });
  const sets = {};
  /** One of the account's phones, signed in once, and what it says to a call from now on. */
  const phone = async (name, reply = () => ({ status: 486, reason: 'Busy Here' })) => {
    const set = (sets[name] ??= { says: reply, ready: pbx.phone({ user: `${slugOf(T)}-${name}`, password: 'scratch-Secret-1', domain: `${slugOf(T)}.example.com`, reply: (m) => sets[name].says(m) }) });
    set.says = reply;
    return set.ready;
  };
  const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms));

  const startPortal = async () => {
    portal = await startServer({
      cwd: path.join(import.meta.dirname, '..'),
      env: {
        ...process.env, MFA_REQUIRED: 'false', AUTH_RATE_LIMIT: '1000', API_RATE_LIMIT: '100000',
        ASTERISK_DRIVER: 'ami', AMI_HOST: '127.0.0.1', AMI_PORT: String(pbx.amiPort), AMI_USER: 'portal', AMI_PASSWORD: AMI_SECRET,
        SIP_PORT_UDP: String(pbx.port), ASTERISK_ETC: '/nonexistent/asterisk', APPLY_SPOOL: '/dev/null/apply', NUMBER_SWEEP_MINUTES: '0', PUBLIC_BASE_URL: 'https://portal.example.test',
      },
    });
    await until('the portal to reach the switch', async () => (await api('owner@example.com', '/system/status')).body.data.connected);
    await until('it to have read what is up', () => /switch state read/.test(portal.output.join('')));
  };
  const api = async (who, where, method = 'GET', body = undefined) => {
    const ask = async (p, m, b, token) => {
      const r = await fetch(portal.base + p, { method: m, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: b && JSON.stringify(b) });
      return { status: r.status, body: await r.json() };
    };
    // A plain user has no way in to the portal itself, only the phone app's.
    tokens[who] ??= (await ask(who.startsWith('person') ? '/auth/app/login' : '/auth/login', 'POST', { email: who, password: 'demo1234' })).body.token;
    assert.ok(tokens[who], `${who} could not sign in`);
    return ask(where, method, body, tokens[who]);
  };
  const listed = async (who = 'owner@example.com') => (await api(who, '/system/channels')).body.data;
  const end = (who, c) => api(who, `/system/channels/${c.uniqueid}/hangup`, 'POST');
  const names = (rows) => rows.map((c) => c.channel).join(' ');
  /** The channels of the call itself: not the alert to somebody on site, which is a call of its own. */
  const legs = async () => (await listed()).filter((c) => !c.channel.startsWith('Local/911') && !c.channel.startsWith('Local/933'));

  /** Nobody can end any part of what is up, by any way in, and it is all still there afterwards. */
  const nobodyCanEnd = async (what, why = /911, 933, 988 or 711/, some = null) => {
    const up = some ?? (await legs());
    assert.ok(up.length >= 1, `${what}: nothing is up`);
    for (const c of up) {
      assert.equal(c.can_end, false, `${what}: ${c.channel} is offered an End button`);
      assert.match(c.end_refused, why, what);
      for (const who of EVERYBODY) {
        const res = await end(who, c);
        // One the person may not see at all does not exist, as ever.
        assert.ok([404, 409].includes(res.status), `${what}: ${who} ended ${c.channel}: ${res.status}`);
        if (res.status === 409) assert.match(res.body.error, why);
      }
    }
    await settle(150);
    const left = await listed();
    for (const c of up) assert.ok(left.some((l) => l.uniqueid === c.uniqueid), `${what}: ${c.channel} is gone from ${names(left)}`);
    return up;
  };
  /** Ends each of these in turn, as somebody who may. */
  const canEnd = async (what, who = at('boss')) => {
    const mine = (await listed(who)).filter((c) => c.tenant_id === T);
    assert.ok(mine.length, `${what}: nothing is up`);
    for (const c of mine) assert.deepEqual([c.can_end, c.end_refused], [true, null], `${what}: ${c.channel}`);
    const res = await end(who, mine[0]);
    assert.deepEqual([res.status, res.body], [200, { data: { success: true } }], what);
    await until(`${what} to end`, async () => !(await listed()).some((c) => c.uniqueid === mine[0].uniqueid));
  };
  const clear = async () => {
    pbx.cli('channel request hangup all');
    await until('everything to end', () => /^0 active channels/m.test(pbx.cli('core show channels')));
  };
  // Not deleted: a call the switch has a record of and the portal has not is listed again, as one found late.
  const forget911 = () => db.prepare("UPDATE emergency_calls SET at = datetime('now', '-3 days')").run();

  before(async () => {
    carrier = await sipHandset({ port: 0, address: CARRIER, reply: (m) => carrierSays(m) });
    db.prepare('UPDATE trunks SET port = ?').run(carrier.port);
    pbx = await startSwitch({
      dir,
      write: (put, { transport }) => {
        writeFiles = () => {
          put('pjsip.conf', [transport, render.renderPjsipConf(T), render.renderTrunks()].join('\n').replaceAll('transport-wss', 'transport-udp'));
          put('extensions.conf', [render.renderDialplan(T), render.renderOutbound(), render.renderFromPstn()].join('\n').replaceAll('TrySystem(', 'NoOp('));
        };
        writeFiles();
        put('queues.conf', renderQueuesConf());
        put('voicemail.conf', render.renderVoicemailConf());
        put('res_parking.conf', render.renderParkingConf());
        for (const name of ['cdr.conf', 'cdr_manager.conf', 'confbridge.conf', 'pjsip_notify.conf']) put(name, fs.readFileSync(path.join(import.meta.dirname, '../../deploy/asterisk', name), 'utf8'));
      },
    });
    await startPortal();
    ami = new render.AmiDriver({ host: '127.0.0.1', port: pbx.amiPort, username: 'portal', password: AMI_SECRET, reconnect: false });
    await ami.ready;
  });
  after(async () => {
    ami?.client.close();
    portal?.stop();
    await pbx?.stop();
    carrier?.close();
  });
  beforeEach(() => {
    forget911();
    carrierSays = yes(CARRIER);
  });
  afterEach(clear);

  test('911, 933, 988 and 711, however they are dialled, by nobody and from neither end', async () => {
    const desk = await phone('desk');
    for (const dialled of ['911', '9911', '+911', '+1911', '933', '+1933', '988', '+988', '711', '+1711']) {
      const { status, call } = await desk.dial(dialled);
      assert.equal(status, 200, dialled);
      await settle(150);
      const up = await nobodyCanEnd(dialled);
      assert.equal(up.length, 2, `${dialled}: ${names(up)}`);
      assert.ok(!call.ended, dialled);
      // The people on it still can.
      await call.bye();
      await until(`${dialled} to end`, async () => (await legs()).length === 0);
    }
  });

  test('while it is still ringing, and on hold', async () => {
    const desk = await phone('desk');
    const { call } = await desk.dial('911');
    await settle();
    assert.equal(await call.hold(), 200);
    await nobodyCanEnd('911 on hold');
    await clear();
    // Dialled and nobody has picked up yet.
    carrierSays = rings;
    const dialling = desk.dial('988').catch(() => null);
    const rung = carrier.rung.length;
    await until('the carrier to be rung', () => carrier.rung.length > rung);
    await nobodyCanEnd('988 ringing');
    await clear();
    await dialling;
  });

  test('after a transfer, while the next phone rings and once it answers', async () => {
    const desk = await phone('desk');
    for (const dialled of ['911', '988']) {
      let answer = false;
      const next = await phone('p1003', () => (answer ? yes()() : rings()));
      const rung = next.rung.length;
      const { call } = await desk.dial(dialled);
      await settle();
      assert.equal(await call.transfer('1003'), 202);
      await until('the next phone to ring', () => next.rung.length > rung);
      await until('the first to be gone', async () => !names(await legs()).includes('desk'));
      const up = await nobodyCanEnd(`${dialled} ringing 1003`);
      assert.match(names(up), /p1003/);
      await clear();

      answer = true;
      const again = await desk.dial(dialled);
      await settle();
      await again.call.transfer('1003');
      await until('it to be answered', async () => (await legs()).filter((c) => c.state === 'Up').length === 2 && !names(await legs()).includes('desk'));
      await nobodyCanEnd(`${dialled} transferred`);
      await clear();
    }
  });

  test('parked, and then nobody collects it by click-to-call either', async () => {
    const desk = await phone('desk');
    const { call } = await desk.dial('911');
    await settle();
    await call.transfer('70');
    const slot = await until('it to be parked', async () => (await ami.listParkedCalls([T]))[0]?.slot);
    await nobodyCanEnd('911 parked');
    await phone('p1003', yes());
    const res = await api(at('boss'), '/system/originate', 'POST', { from: '1003', to: slot });
    assert.equal(res.status, 409, JSON.stringify(res.body));
    // Any other number, and any other slot, as before.
    assert.equal((await api(at('boss'), '/system/originate', 'POST', { from: '1003', to: '72' })).status, 200);
  });

  test('joined to a call that was already up, both go together; and the other call alone is an ordinary one', async () => {
    const [desk, other] = [await phone('desk'), await phone('p1003')];
    await other.dial('2125550100');
    await settle();
    const before = (await legs()).find((c) => c.channel.includes('trunk'));
    await desk.dial('911');
    await settle();
    const all = await legs();
    const emergency = all.filter((c) => !c.can_end);
    assert.equal(emergency.length, 2, names(emergency));
    assert.equal(all.find((c) => c.uniqueid === before.uniqueid).can_end, true, 'somebody else’s call is not a 911 call');
    // What an attended transfer does: the two far ends put together.
    const far = emergency.find((c) => /trunk/.test(c.channel));
    const joined = await ami.client.action({ Action: 'Bridge', Channel1: far.channel, Channel2: before.channel });
    assert.match(joined.Response, /success/i, joined.Message);
    await settle();
    const up = await legs();
    await nobodyCanEnd('911 joined to an older call', undefined, up.filter((c) => [far.uniqueid, before.uniqueid].includes(c.uniqueid)));
  });

  test('an ordinary call ends as it always did, transferred or not', async () => {
    const desk = await phone('desk');
    await phone('p1003', yes());
    for (const dialled of ['1003', '2125550100']) {
      const { call } = await desk.dial(dialled);
      await settle();
      for (const who of STAFF) assert.ok((await listed(who)).filter((c) => c.tenant_id === T).every((c) => c.can_end && c.end_refused === null), `${who}, ${dialled}`);
      if (dialled !== '1003') {
        await call.transfer('1003');
        await until('it to move', async () => !names(await legs()).includes('desk'));
      }
      await canEnd(dialled);
      await clear();
    }
  });

  test('a plain user ends their own call and nobody else’s', async () => {
    const [mine, desk] = [await phone('p1002'), await phone('desk')];
    await phone('p1003', yes());
    await phone('p1001', yes());
    await mine.dial('1003');
    await desk.dial('1001');
    await settle();
    const me = at('person1002');
    const rows = await listed(me);
    const own = rows.find((c) => c.channel.includes('p1002'));
    const theirs = rows.find((c) => c.channel.includes('desk'));
    assert.deepEqual([own.mine, own.can_end, own.end_refused], [true, true, null]);
    assert.deepEqual([theirs.mine, theirs.can_end], [false, false]);
    assert.match(theirs.end_refused, /only your own/);
    const no = await end(me, theirs);
    assert.deepEqual([no.status, no.body.error], [404, 'That call is not up, or is not on this account']);
    assert.ok((await listed()).some((c) => c.uniqueid === theirs.uniqueid));
    assert.equal((await end(me, own)).status, 200);
    await until('it to end', async () => !(await listed()).some((c) => c.uniqueid === own.uniqueid));
    // Their own call to 911 is a call to 911.
    await clear();
    await mine.dial('911');
    await settle();
    const urgent = (await listed(me)).find((c) => c.channel.includes('p1002'));
    assert.equal((await end(me, urgent)).status, 409);
  });

  test('a plain user ends the call they placed to an outside number, and not one a colleague is on', async () => {
    const me = at('person1002');
    const carriers = async (who = me) => (await listed(who)).find((c) => /trunk/.test(c.channel));
    const mine = await phone('p1002');
    const { call } = await mine.dial('2125550100');
    await settle();
    const own = await carriers();
    assert.deepEqual([own.mine, own.can_end, own.end_refused, 'phones' in own], [false, true, null, false]);
    assert.deepEqual([(await end(me, own)).status, (await end(me, own)).status], [200, 404]);
    await until('it to end', async () => (await legs()).length === 0);
    assert.ok(call.ended);
    // While the far end is still ringing.
    carrierSays = rings;
    const dialling = mine.dial('2125550100').catch(() => null);
    await until('the carrier to be rung', carriers);
    assert.equal((await end(me, await carriers())).status, 200);
    await clear();
    await dialling;
    carrierSays = yes(CARRIER);

    // A colleague's, and one the person has given to a colleague.
    const notTheirs = async (what) => {
      const c = await carriers();
      assert.deepEqual([c.can_end, c.end_refused], [false, 'You can end only your own calls.'], what);
      assert.equal((await end(me, c)).status, 404, what);
      assert.ok(await carriers('owner@example.com'), what);
    };
    await (await phone('desk')).dial('2125550100');
    await settle();
    await notTheirs('a colleague’s');
    await clear();
    await phone('p1003', yes());
    const given = await mine.dial('2125550100');
    await settle();
    await given.call.transfer('1003');
    await until('it to move', async () => !names(await legs()).includes('p1002') && names(await legs()).includes('p1003'));
    await settle();
    await notTheirs('one given away');
    await clear();
    // One that is ringing their phone is not theirs to cut off for everybody.
    await phone('p1002', rings);
    const caller = await pbx.sip({ address: CARRIER, user: '+13105550100' });
    db.prepare("UPDATE dids SET destination_id = (SELECT id FROM extensions WHERE number = '1002') WHERE e164 = '+12125552003'").run();
    sync();
    try {
      const ringing = caller.dial('+12125552003').catch(() => null);
      await until('it to ring', async () => names(await legs()).includes('p1002'));
      await notTheirs('ringing');
      await clear();
      await ringing;
      await phone('p1002', yes());
      assert.equal((await caller.dial('+12125552003')).status, 200);
      await settle();
      assert.equal((await end(me, await carriers())).status, 200, 'answered');
    } finally {
      db.prepare("UPDATE dids SET destination_id = ? WHERE e164 = '+12125552003'").run(line1003);
      sync();
    }
    // And their own call to 911 is a call to 911 from the carrier's end as well.
    await clear();
    await mine.dial('911');
    await settle();
    assert.equal((await end(me, await carriers())).status, 409);
  });

  describe('the dispatcher calling back', () => {
    /** Rings the account from outside, answered or not. */
    const ringIn = async (number, user = '+13105550911') => {
      const caller = await pbx.sip({ address: CARRIER, user });
      return caller.dial(number);
    };
    const call911 = async () => {
      const { call } = await (await phone('desk')).dial('911');
      await until('it to be listed', () => db.prepare("SELECT 1 FROM emergency_calls WHERE kind = '911' AND at > datetime('now', '-1 hour')").get());
      await call.bye();
      await clear();
    };

    test('is ended by nobody, ringing or answered, transferred or not', async () => {
      await call911();
      await phone('p1001', yes());
      assert.equal((await ringIn('+12125551001')).status, 200);
      await settle();
      const up = await nobodyCanEnd('the call back', /dispatcher calling back/);
      assert.equal(up.length, 2, names(up));
      await clear();

      // Rings, and is not taken from under the person it is ringing.
      await phone('p1001', rings);
      await phone('p1002', yes());
      const ringing = ringIn('+12125551001').catch(() => null);
      await until('it to ring', async () => names(await legs()).includes('p1001'));
      await nobodyCanEnd('the call back, ringing', /dispatcher calling back/);
      for (const code of ['**1001', '*8', '*88']) {
        const res = await api(at('person1002'), '/system/originate', 'POST', { from: '1002', to: code });
        assert.equal(res.status, 409, `${code}: ${JSON.stringify(res.body)}`);
      }
      await clear();
      await ringing;

      // To another phone of the same person's, by a number nobody was given.
      await phone('desk', yes());
      db.prepare("UPDATE dids SET destination_id = (SELECT id FROM extensions WHERE number = '1004') WHERE e164 = '+12125552003'").run();
      try {
        sync();
        assert.equal((await ringIn('+12125552003')).status, 200);
        await settle();
        await nobodyCanEnd('a call back to the phone itself', /dispatcher calling back/);
      } finally {
        db.prepare("UPDATE dids SET destination_id = ? WHERE e164 = '+12125552003'").run(line1003);
        sync();
      }
    });

    describe('on the direct number of the phone that called 911', () => {
      const direct = '+12125552003';
      const forDesk = (number) => db.prepare('UPDATE dids SET destination_id = (SELECT id FROM extensions WHERE number = ?) WHERE e164 = ?').run(number, direct);
      const why = /dispatcher calling back/;
      before(() => {
        forDesk('1004');
        sync();
      });
      after(() => {
        forDesk('1003');
        sync();
      });
      /** 911 from the desk phone, and then a call from outside that it answers. */
      const calledBack = async () => {
        await call911();
        const desk = await phone('desk', yes());
        const taken = desk.taken.length;
        assert.equal((await ringIn(direct)).status, 200);
        await settle();
        await nobodyCanEnd('on the phone itself', why);
        return desk.taken[taken];
      };
      const deskGone = async () => !names(await legs()).includes('desk');

      test('is still one after that phone transfers it', async () => {
        const call = await calledBack();
        await phone('p1003', yes());
        assert.equal(await call.transfer('1003'), 202);
        await until('it to move', async () => (await deskGone()) && names(await legs()).includes('p1003'));
        await settle();
        const up = await nobodyCanEnd('transferred', why);
        assert.equal(up.length, 2, names(up));
      });

      test('and after a colleague picks it up from their own', async () => {
        await call911();
        await phone('desk', rings);
        const ringing = ringIn(direct).catch(() => null);
        await until('it to ring', async () => names(await legs()).includes('desk'));
        assert.equal((await (await phone('p1003')).dial('**1004')).status, 200);
        await until('it to move', async () => (await deskGone()) && names(await legs()).includes('p1003'));
        await settle();
        const up = await nobodyCanEnd('picked up', why);
        assert.equal(up.length, 2, names(up));
        await clear();
        await ringing;
      });

      test('and parked, when it is not taken by click-to-call either', async () => {
        const call = await calledBack();
        await phone('p1003', yes());
        await call.transfer('70');
        const slot = await until('it to be parked', async () => (await ami.listParkedCalls([T]))[0]?.slot);
        await until('the phone to be gone', deskGone);
        await nobodyCanEnd('parked', why);
        const res = await api(at('person1003'), '/system/originate', 'POST', { from: '1003', to: slot });
        assert.equal(res.status, 409, JSON.stringify(res.body));
        // Collected on a phone, as a person there may.
        // The switch plays them a tone before it joins the two.
        assert.equal((await (await phone('p1003')).dial(slot)).status, 200);
        await until('them to be joined', async () => {
          const [one, two] = (await ami.client.action({ Action: 'CoreShowChannels' })).rows.map((r) => r.BridgeId);
          return one && one === two;
        });
        await nobodyCanEnd('collected', why);
      });

      test('and when that phone only joined it later, and has left again', async () => {
        await call911();
        forDesk('1003');
        sync();
        try {
          const [desk, other] = [await phone('desk', yes()), await phone('p1003', yes())];
          assert.equal((await ringIn(direct)).status, 200);
          await settle();
          const inbound = (await legs()).find((c) => c.channel.includes('trunk'));
          assert.equal(inbound.can_end, true, 'it is on another phone');
          // 1003 asks the desk phone first and then puts the two together.
          await other.dial('1004');
          await settle();
          const asked = (await legs()).find((c) => c.channel.includes('desk'));
          const joined = await ami.client.action({ Action: 'Bridge', Channel1: inbound.channel, Channel2: asked.channel });
          assert.match(joined.Response, /success/i, joined.Message);
          await settle();
          await desk.taken.at(-1).transfer('1002');
          await phone('p1002', yes());
          await until('it to move', deskGone);
          await settle();
          const up = await nobodyCanEnd('joined and left', why, (await legs()).filter((c) => c.uniqueid === inbound.uniqueid));
          assert.equal(up.length, 1);
        } finally {
          forDesk('1004');
          sync();
        }
      });

      test('and where the portal lost the switch for a moment, and cannot say which phones it rang', async (t) => {
        // How the connection is cut. Asterisk 20 has no such command.
        if (/No such command/.test(pbx.cli('core show help manager kick session'))) return t.skip('this Asterisk cannot drop a manager connection');
        await call911();
        forDesk('1003');
        sync();
        try {
          await phone('p1003', yes());
          assert.equal((await ringIn(direct)).status, 200);
          await settle();
          assert.ok((await legs()).every((c) => c.can_end));
          const reads = () => portal.output.join('').split('switch state read').length;
          const before = reads();
          for (const [, fd] of pbx.cli('manager show connected').matchAll(/^\s*portal\s+\S+\s+\d+\s+\d+\s+(\d+)/gm)) pbx.cli(`manager kick session ${fd}`);
          await until('it to have read what is up again', () => reads() > before);
          await nobodyCanEnd('after a break', why);
          await clear();
          assert.equal((await ringIn(direct)).status, 200);
          await settle();
          await canEnd('one that came in since');
        } finally {
          forDesk('1004');
          sync();
        }
      });
    });

    test('is not every call that comes in', async () => {
      await phone('p1001', yes());
      await phone('p1003', yes());
      // Nobody has called 911.
      assert.equal((await ringIn('+12125551001')).status, 200);
      await settle();
      await canEnd('a call with no 911 call before it');
      await clear();
      // Somebody has, and this is for another number and another phone.
      await call911();
      assert.equal((await ringIn('+12125552003')).status, 200);
      await settle();
      await canEnd('a call to another number');
      await clear();
      // A colleague ringing that phone is not the dispatcher.
      await phone('desk', yes());
      await (await phone('p1003')).dial('1004');
      await settle();
      await canEnd('a call from a colleague');
      await clear();
      // And two hours later it is an ordinary number again.
      db.prepare("UPDATE emergency_calls SET at = datetime(at, '-2 hours')").run();
      db.prepare("UPDATE cdrs SET calldate = datetime(calldate, '-2 hours')").run();
      assert.equal((await ringIn('+12125551001')).status, 200);
      await settle();
      await canEnd('a call two hours later');
      await clear();
      // Counted from the end of the 911 call, where that is known.
      const row = db.prepare('SELECT * FROM emergency_calls ORDER BY id DESC').get();
      db.prepare('UPDATE cdrs SET duration = 5400 WHERE uniqueid = ?').run(row.uniqueid);
      assert.equal((await ringIn('+12125551001')).status, 200);
      await settle();
      await nobodyCanEnd('after a 911 call of an hour and a half', /dispatcher calling back/);
    });

    test('is neither answered nor ended by a virtual phone on the same line', async () => {
      const boss = at('boss');
      assert.equal((await api(boss, '/provisioning/server/token', 'POST', {})).status, 200);
      const line = db.prepare("SELECT id FROM extensions WHERE number = '1001'").get().id;
      const made = await api(boss, '/provisioning/test-phones', 'POST', { phone: 'yealink-t54w', extension_id: line, transport: 'transport-udp' });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      sync();
      const plugged = await api(boss, '/provisioning/test-phones/sessions', 'POST', { device_id: made.body.data.id });
      assert.equal(plugged.status, 201, JSON.stringify(plugged.body));
      const where = `/provisioning/test-phones/sessions/${plugged.body.data.id}`;
      const session = async () => (await api(boss, where)).body.data;
      await until('it to register', async () => (await session()).status === 'ready');
      await call911();
      await phone('p1001', rings);
      const ringing = ringIn('+12125551001').catch(() => null);
      const call = await until('it to ring', async () => (await session()).live?.calls.find((c) => c.state === 'ringing')?.id);
      for (const [act, body] of [['answer', { call }], ['hangup', { call }], ['unplug', {}]]) {
        const res = await api(boss, `${where}/${act}`, 'POST', body);
        assert.equal(res.status, 409, `${act}: ${JSON.stringify(res.body)}`);
        assert.match(res.body.error, /dispatcher calling back/);
      }
      for (const gone of [`/provisioning/test-phones/${made.body.data.id}`, `/devices/${made.body.data.id}`]) assert.equal((await api(boss, gone, 'DELETE')).status, 409, gone);
      await clear();
      await ringing;
      // An ordinary caller, as before.
      forget911();
      const usual = ringIn('+12125551001').catch(() => null);
      const next = await until('it to ring', async () => (await session()).live?.calls.find((c) => c.state === 'ringing')?.id);
      assert.equal((await api(boss, `${where}/hangup`, 'POST', { call: next })).status, 200);
      assert.equal((await api(boss, `${where}/unplug`, 'POST', {})).status, 200);
      await clear();
      await usual;
    });
  });

  test('a phone on such a call is not told to restart, which would drop it', async () => {
    const desk = await phone('desk');
    const device = (name) => db.prepare('SELECT id FROM devices WHERE sip_username = ?').get(`${slugOf(T)}-${name}`).id;
    await phone('p1003');
    await desk.dial('911');
    await settle();
    for (const act of ['reboot', 'push']) {
      const res = await api(at('boss'), `/provisioning/devices/${device('desk')}/${act}`, 'POST', {});
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.data.sent, false, act);
      assert.match(res.body.data.message, /emergency/);
    }
    assert.equal((await legs()).filter((c) => /desk|trunk/.test(c.channel)).length, 2);
    const other = await api(at('boss'), `/provisioning/devices/${device('p1003')}/reboot`, 'POST', {});
    assert.equal(other.body.data.sent, true, JSON.stringify(other.body));
  });

  test('and saving it off the account does not end the call it is on', async () => {
    const desk = await phone('desk');
    await desk.dial('911');
    await settle();
    db.prepare("UPDATE devices SET status = 'disabled' WHERE sip_username = ?").run(`${slugOf(T)}-desk`);
    try {
      sync();
      await settle(1_000);
      assert.doesNotMatch(pbx.cli('pjsip show endpoints'), /same-1-desk\s/);
      assert.equal((await legs()).filter((c) => /desk|trunk/.test(c.channel) && !c.can_end).length, 2);
    } finally {
      db.prepare("UPDATE devices SET status = 'active' WHERE sip_username = ?").run(`${slugOf(T)}-desk`);
      sync();
    }
  });

  // Last: the portal it leaves is another one.
  test('across a restart of the portal, which heard none of it begin', async () => {
    delete sets.desk; // Its registration went with the test before.
    const [desk, third] = [await phone('desk'), await phone('p1002')];
    await phone('p1003', yes());
    await desk.dial('988');
    await third.dial('2125550100');
    await settle();
    portal.stop();
    await startPortal();
    const up = await legs();
    await nobodyCanEnd('988 across a restart', undefined, up.filter((c) => !c.can_end));
    assert.equal(up.filter((c) => !c.can_end).length, 2, names(up));
    await canEnd1002(up);
    await clear();
    // And transferred, when nothing on the switch says where it went.
    const { call } = await desk.dial('988');
    await settle();
    await call.transfer('1003');
    await until('it to move', async () => !names(await legs()).includes('desk'));
    portal.stop();
    await startPortal();
    await nobodyCanEnd('988 transferred, then a restart', /cannot tell whether/);
    await clear();
    // An ordinary call from outside begins with the carrier's own leg, which says enough.
    const caller = await pbx.sip({ address: CARRIER, user: '+13105550100' });
    assert.equal((await caller.dial('+12125552003')).status, 200);
    await settle();
    portal.stop();
    await startPortal();
    await canEnd('an ordinary call from before the restart');
  });
  const canEnd1002 = async (up) => {
    const own = up.find((c) => c.channel.includes('p1002'));
    assert.equal(own.can_end, true, own.end_refused);
    assert.equal((await end('owner@example.com', own)).status, 200);
  };
});
