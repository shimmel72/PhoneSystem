import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { sdp, sipHandset } from './helpers/sip-handset.js';

/**
 * Where an account may dial, on a real switch.
 *
 * The rules were written, rendered and tested, and refused nobody. The jump
 * that ends the normalising went past them, and the two regular expressions
 * they rest on were ones Asterisk could not read: it logged a warning,
 * answered "no match", and rang Jamaica. Every test passed, because every test
 * read the file. So these ring the number and look at what a pretend carrier
 * was sent.
 *
 * Every way a call can leave is tried on two accounts at once, one that may
 * dial anywhere and one that may not. The first is what makes the second mean
 * something: a route that reaches nobody on either was never tested.
 *
 * One pretend carrier per account, each a program on its own 127.0.0.x. The
 * switch has no other way out.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dial-permissions-switch-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.RECORDINGS_DIR = path.join(dir, 'recordings');
// A folder with nothing in it: whatever is recorded on this machine is not what is being tested.
process.env.ASTERISK_SOUNDS_DIR = path.join(dir, 'no-sounds');
for (const name of ['AMI_HOST', 'OUTBOUND_DIAL_FORMAT', 'TOLL_AUTO_BLOCK']) delete process.env[name];

const { db, migrate } = await import('../src/db/index.js');
const { renderDialplan, renderOutbound, renderPjsipConf, renderTrunks } = await import('../src/services/asterisk.js');
const { NANP_ALLOWED } = await import('../src/lib/dial-permissions.js');
const { checkTollUsage } = await import('../src/services/toll-guard.js');

const SECRET = 'scratch-Secret-1';
// STOPPED may dial anywhere, and has passed its daily limit on all outside calls.
const [CLOSED, ABROAD_ONLY, OPEN, BLOCKED, RESTRICTED, STOPPED] = [1, 2, 3, 4, 5, 6];
const ACCOUNTS = [CLOSED, ABROAD_ONLY, OPEN, BLOCKED, RESTRICTED, STOPPED];

// What the auditor dialled and was put through to, and what each one is.
const ABROAD = {
  8765551212: '+18765551212', 18765551212: '+18765551212', '+18765551212': '+18765551212',
  18095551212: '+18095551212', '011442071234567': '+442071234567', '+442071234567': '+442071234567',
  '01118765551212': '+18765551212', 4165551212: '+14165551212',
};
const PREMIUM = {
  9005551212: '+19005551212', 19005551212: '+19005551212', '+19005551212': '+19005551212',
  9765551212: '+19765551212', '01119005551212': '+19005551212', '+190055512129': '+190055512129',
};
const AT_HOME = {
  2125550123: '+12125550123', 12125550123: '+12125550123', '+12125550123': '+12125550123', '01112125550123': '+12125550123',
  7715550123: '+17715550123', 8005550123: '+18005550123', 18885550123: '+18885550123',
};

/* ------------------------------------------------------------ accounts -- */

migrate();
db.prepare("INSERT INTO resellers (id, name, slug) VALUES (1, 'R', 'r')").run();
const STORED = { 1: '+18765551212', 2: '+19005551212' };
for (const t of ACCOUNTS) {
  const slug = `a${t}`;
  db.prepare(`INSERT INTO tenants (id, reseller_id, name, slug, sip_domain, max_channels, international_enabled, premium_enabled, calling_restricted)
              VALUES (?, 1, ?, ?, ?, 500, ?, ?, ?)`)
    .run(t, `Account ${t}`, slug, `${slug}.example.com`, t === CLOSED ? 0 : 1, [CLOSED, ABROAD_ONLY].includes(t) ? 0 : 1, t === RESTRICTED ? 1 : 0);
  const line = (n, more = {}) => {
    const row = { id: t * 10000 + n, tenant_id: t, number: String(n), display_name: `Line ${n}`, ...more };
    db.prepare(`INSERT INTO extensions (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
  };
  const device = (n, ext, kind, more = {}) => {
    const row = { id: t * 100 + n, tenant_id: t, extension_id: t * 10000 + ext, label: `d${n}`, kind, sip_username: `${slug}-d${n}`, sip_password: SECRET, transport: 'transport-udp', status: 'active', ...more };
    db.prepare(`INSERT INTO devices (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
  };
  for (const n of [1001, 1002, 1003, 1004, 1005]) line(n);
  device(1, 1001, 'desk_phone');
  device(2, 1002, 'desk_phone');
  device(3, 1003, 'mobile');
  // A shared desk somebody has signed in to.
  device(4, 1004, 'desk_phone', { hotdesk: 1, hotdesk_extension_id: t * 10000 + 1005 });
  // Written straight into the table: a destination saved while it was allowed.
  for (const [k, to] of Object.entries(STORED)) {
    const n = 1100 + Number(k) * 10;
    line(n, { assigned_type: 'external', assigned_value: to });
    line(n + 1, { call_forward: to });
    line(n + 2, { forward_unavailable: to });
    line(n + 3, { followme_to: to });
    line(n + 4, { simring_to: to });
    line(n + 5, { forward_busy: to });
    line(n + 6, { forward_noanswer: to });
    device(10 * Number(k) + 5, n + 5, 'desk_phone');
    device(10 * Number(k) + 6, n + 6, 'desk_phone');
  }
  db.prepare("INSERT INTO queues (id, tenant_id, number, name) VALUES (?, ?, '710', 'Queue')").run(t, t);
  db.prepare("INSERT INTO queue_members (queue_id, extension_id) VALUES (?, ?)").run(t, t * 10000 + 1002);
  // One forward that every account may follow, so the forwarding path exists.
  line(1100, { call_forward: '+12125550100' });
  db.prepare("INSERT INTO ivrs (id, tenant_id, number, name, options) VALUES (?, ?, '700', 'Menu', ?)").run(t, t, JSON.stringify(
    [...Object.entries(STORED), ['9', '911']].map(([digit, dest_value]) => ({ digit, label: 'Out', dest_type: 'external', dest_value }))));
}

db.prepare("UPDATE tenants SET spend_blocked_at = datetime('now') WHERE id = ?").run(STOPPED);

/* ----------------------------------------------------------- the files -- */

const section = (text, name) => text.split(/^(?=\[)/m).filter((s) => s.startsWith(`[${name}]`)).join('');

describe('the files the switch is given', () => {
  test('every phone, app and browser phone starts in the account’s own context, which has one way out', () => {
    db.prepare("INSERT INTO devices (id, tenant_id, extension_id, label, kind, sip_username, sip_password, transport, status) VALUES (999, 1, 11001, 'web', 'softphone', 'a1-web', ?, 'transport-wss', 'active')").run(SECRET);
    const endpoints = renderPjsipConf(CLOSED).split(/^(?=\[)/m).filter((s) => /^type=endpoint$/m.test(s));
    db.prepare('DELETE FROM devices WHERE id = 999').run();
    assert.ok(endpoints.some((s) => s.startsWith('[a1-web]')));
    for (const s of endpoints) assert.match(s, /^context=tenant-1$/m);
  });

  test('nothing dials a carrier but the account’s outbound context, and the emergency and relay numbers', () => {
    const emergency = /^(911|933|988|711)$/;
    for (const t of ACCOUNTS) {
      db.prepare("INSERT INTO trunks (id, owner_type, owner_id, name, provider, host, port, transport, registration, status) VALUES (?, 'tenant', ?, 'T', 'custom', 'carrier.invalid', 5060, 'transport-udp', 0, 'registered')").run(t, t);
      for (const s of renderDialplan(t).split(/^(?=\[)/m)) {
        for (const [, to] of s.matchAll(/PJSIP\/([^\s,)&]+)@(?:trunk-|telnyx-emergency)/g)) {
          assert.match(to, emergency, `${/^\[[^\]]+/.exec(s)} dials ${to} at a trunk`);
        }
      }
    }
    db.prepare('DELETE FROM trunks').run();
  });
});

/* ------------------------------------------------------- a real switch -- */

const ASTERISK = [process.env.ASTERISK_BIN, '/usr/sbin/asterisk', '/usr/local/sbin/asterisk'].find((f) => f && fs.existsSync(f));
// The libraries it was built with. A machine with two versions on it can hand
// one the other's, and then it takes no calls at all.
const beside = (name) => path.join(path.dirname(ASTERISK ?? ''), '..', name);
const ENV = { ...process.env, LD_LIBRARY_PATH: ['lib/x86_64-linux-gnu', 'lib/aarch64-linux-gnu', 'lib64', 'lib'].map(beside).filter((d) => fs.existsSync(d)).join(':') };
const why = !ASTERISK ? 'Asterisk is not installed here' : process.platform !== 'linux' ? 'only Linux answers on all of 127/8' : false;

describe('on a real switch', { skip: why }, () => {
  let child;
  let port;
  let answering = false;
  let ringing = false;
  const etc = path.join(dir, 'etc');
  const carriers = {};
  let emergencyCarrier;
  const phones = {};
  const handsets = [];
  const cli = (command) => execFileSync(ASTERISK, ['-C', path.join(etc, 'asterisk.conf'), '-rx', command], { env: ENV, encoding: 'utf8', stdio: 'pipe' });
  const log = () => fs.readFileSync(path.join(dir, 'log', 'full'), 'utf8');
  const add = async (options) => {
    const h = await sipHandset({ port, ...options });
    handsets.push(h);
    return h;
  };
  const until = async (what, done, ms = 12_000) => {
    const end = Date.now() + ms;
    while (!done()) {
      assert.ok(Date.now() < end, `gave up waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const user = (uri) => decodeURIComponent(/^sips?:([^@;]*)/.exec(uri)?.[1] ?? '');
  const sent = (t) => carriers[t].rung.map(user);

  /** What the account's carrier was sent while something was done. */
  const carried = async (t, fn) => {
    const from = carriers[t].rung.length;
    const result = await fn();
    return { result, out: sent(t).slice(from) };
  };
  const phone = async (t, n, reply) => {
    const h = await add({ user: `a${t}-d${n}`, password: SECRET, domain: `a${t}.example.com`, reply });
    assert.equal(await h.register(), 200, `a${t}-d${n} could not sign in`);
    return h;
  };
  const writeDialplan = () => fs.writeFileSync(path.join(etc, 'extensions.conf'),
    `${ACCOUNTS.map((t) => renderDialplan(t)).join('\n').replaceAll('TrySystem(', 'NoOp(')}\n${renderOutbound()}`);

  before(async () => {
    const probe = dgram.createSocket('udp4');
    port = await new Promise((resolve) => probe.bind(0, '127.0.0.1', () => resolve(probe.address().port)));
    await new Promise((resolve) => probe.close(resolve));

    for (const t of ACCOUNTS) {
      const address = `127.0.0.${10 + t}`;
      carriers[t] = await add({ address, reply: () => (ringing ? { status: 180, reason: 'Ringing' } : answering ? { status: 200, reason: 'OK', body: sdp(address) } : { status: 486, reason: 'Busy Here' }) });
      db.prepare(`INSERT INTO trunks (id, owner_type, owner_id, name, provider, host, port, transport, registration, status)
                  VALUES (?, 'tenant', ?, 'T', 'custom', ?, ?, 'transport-udp', 0, 'registered')`).run(t, t, address, carriers[t].port);
    }
    emergencyCarrier = await add({ address: '127.0.0.20' });

    for (const d of ['etc', 'run', 'log', 'spool', 'db']) fs.mkdirSync(path.join(dir, d));
    const write = (name, text) => fs.writeFileSync(path.join(etc, name), text);
    write('asterisk.conf', `[directories]\nastetcdir => ${etc}\nastrundir => ${dir}/run\nastlogdir => ${dir}/log\nastspooldir => ${dir}/spool\nastdbdir => ${dir}/db\nastkeydir => ${dir}/db\n[options]\nverbose = 3\n`);
    write('modules.conf', `[modules]\nautoload=yes\n${['chan_iax2', 'chan_unistim', 'chan_dahdi', 'chan_sip', 'pbx_dundi', 'pbx_ael', 'res_hep', 'cdr_csv', 'res_phoneprov'].map((m) => `noload => ${m}.so\n`).join('')}`);
    write('rtp.conf', '[general]\nrtpstart=34000\nrtpend=36900\n');
    write('logger.conf', '[logfiles]\nfull => notice,warning,error,verbose(3)\n');
    write('voicemail.conf', '[general]\nformat=wav\n');
    write('queues.conf', `[general]\n${ACCOUNTS.map((t) => `[a${t}-710]\nstrategy=ringall\ntimeout=5\nmember => PJSIP/a${t}-d2\n`).join('')}`);
    write('pjsip.conf', [
      `[transport-udp]\ntype=transport\nprotocol=udp\nbind=127.0.0.1:${port}\n`,
      ...ACCOUNTS.map((t) => renderPjsipConf(t)),
      renderTrunks(),
      `[telnyx-emergency]\ntype=aor\ncontact=sip:127.0.0.20:${emergencyCarrier.port}\n[telnyx-emergency]\ntype=endpoint\naors=telnyx-emergency\ndisallow=all\nallow=ulaw\ncontext=nowhere\n`,
    ].join('\n'));
    writeDialplan();

    child = spawn(ASTERISK, ['-C', path.join(etc, 'asterisk.conf'), '-f', '-q'], { env: ENV, stdio: 'ignore' });
    const end = Date.now() + 40_000;
    for (;;) {
      try {
        // Its command line answers before it has loaded everything.
        cli('core waitfullybooted');
        if (/a6-d1/.test(cli('pjsip show endpoints')) && /intl/.test(cli('dialplan show outbound-tenant-1'))) break;
      } catch { /* not up yet */ }
      assert.ok(child.exitCode === null && Date.now() < end, 'the scratch switch did not start');
      await new Promise((r) => setTimeout(r, 300));
    }
    for (const t of ACCOUNTS) phones[t] = await phone(t, 1);
  });
  after(async () => {
    handsets.forEach((h) => h.close());
    if (child && child.exitCode === null) {
      const gone = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGKILL');
      await gone;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Dials each from one phone, together, and says what came of each. */
  const dialAll = async (h, t, numbers) => {
    const { result, out } = await carried(t, () => Promise.all(numbers.map(async (n) => [n, await h.dial(n)])));
    return { out, each: Object.fromEntries(result) };
  };
  const refusedAloud = (each) => {
    for (const [n, { status, seen }] of Object.entries(each)) {
      assert.ok(status >= 400, `${n} was answered: ${status}`);
      assert.ok(seen.includes(183), `${n} was refused without a word: ${seen.join(' ')}`);
    }
  };

  test('an account with both off reaches no country and no premium number, however it is dialled', async () => {
    const { out, each } = await dialAll(phones[CLOSED], CLOSED, [...Object.keys(ABROAD), ...Object.keys(PREMIUM)]);
    assert.deepEqual(out, []);
    refusedAloud(each);
    // Said, and it is a recording the switch has.
    assert.match(log(), /Playing 'cannot-complete-as-dialed/);
    // Written down: in the switch's log here, and in the event the portal records.
    for (const n of [...Object.values(ABROAD), ...Object.values(PREMIUM)]) assert.ok(log().includes(`(Account 1) tried ${n} - refused:`), `${n} left no trace`);
  });

  test('with both on, every one of them goes through', async () => {
    const { out } = await dialAll(phones[OPEN], OPEN, [...Object.keys(ABROAD), ...Object.keys(PREMIUM)]);
    assert.deepEqual(out.sort(), [...Object.values(ABROAD), ...Object.values(PREMIUM)].sort());
  });

  test('international on does not bring premium with it', async () => {
    const { out } = await dialAll(phones[ABROAD_ONLY], ABROAD_ONLY, [...Object.keys(ABROAD), ...Object.keys(PREMIUM)]);
    assert.deepEqual(out.sort(), Object.values(ABROAD).sort());
  });

  test('the ordinary calls it may make are all still made', async () => {
    for (const t of [CLOSED, ABROAD_ONLY, OPEN]) {
      const { out } = await dialAll(phones[t], t, Object.keys(AT_HOME));
      assert.deepEqual(out.sort(), Object.values(AT_HOME).sort(), `account ${t}`);
    }
  });

  test('every area code on the list can be rung from an account with both off', async () => {
    const numbers = [...new Set(NANP_ALLOWED)].map((npa) => `${npa}5550123`);
    for (let i = 0; i < numbers.length; i += 40) {
      const some = numbers.slice(i, i + 40);
      const { out } = await dialAll(phones[CLOSED], CLOSED, some);
      assert.deepEqual(out.sort(), some.map((n) => `+1${n}`).sort());
    }
  });

  test('the public service numbers, short numbers and extensions do what they did', async () => {
    const to = (t, numbers) => dialAll(phones[t], t, numbers);
    for (const t of ACCOUNTS) {
      const from = emergencyCarrier.rung.length;
      const { out, each } = await to(t, ['911', '933', '988', '711', '211', '311', '511', '811']);
      const everywhere = [...out, ...emergencyCarrier.rung.slice(from).map(user)];
      for (const n of Object.keys(each)) assert.ok(everywhere.includes(n), `account ${t} could not ring ${n}: ${everywhere}`);
      const nine = await carried(t, () => phones[t].dial('9911'));
      assert.ok([...nine.out, ...emergencyCarrier.rung.map(user)].includes('911'));
      const none = await to(t, ['411', '611', '5551234']);
      assert.deepEqual(none.out, []);
      assert.equal(none.each[5551234].status, 404);
    }
    // With the + a phone set to E.164 puts in front of everything: the same
    // numbers, by the same entries. calls-out-switch.test.js has the rest.
    const from = emergencyCarrier.rung.length;
    const plus = await to(CLOSED, ['+911', '+1911', '+988']);
    const reached = [...plus.out, ...emergencyCarrier.rung.slice(from).map(user)];
    assert.ok(reached.includes('911') && reached.includes('988'), String(reached));
    assert.ok(!reached.some((n) => n.startsWith('+')), String(reached));
  });

  test('911 brought to the outbound context by a menu passes no check, on any account', async () => {
    for (const t of ACCOUNTS) {
      const from = sent(t).length;
      cli(`channel originate Local/9@ivr-${t} application Wait 1`);
      await until(`911 from account ${t}`, () => sent(t).slice(from).includes('911'));
    }
  });

  /**
   * Each way out, as something to do on an account and the number it ends at.
   * `stored` routes hold the number in the portal, so there is one of each for
   * a country and a premium number.
   */
  const stored = (offset) => (t, k) => phones[t].dial(String(1100 + k * 10 + offset));
  const ROUTES = {
    'an extension pointed at an outside number': stored(0),
    'forward every call': stored(1),
    'forward when unregistered': stored(2),
    'find-me': stored(3),
    'simultaneous ring': stored(4),
    'forward when busy': async (t, k) => { await phone(t, 10 * k + 5); return stored(5)(t, k); },
    'forward when not answered': async (t, k) => { await phone(t, 10 * k + 6); return stored(6)(t, k); },
    'a menu option': async (t, k) => cli(`channel originate Local/${k}@ivr-${t} application Wait 1`),
    'a forwarded leg, if one were ever written for it': async (t, k) => cli(`channel originate Local/${STORED[k]}@fwdout-${t} application Wait 1`),
    'the mobile app': async (t, k) => (await phone(t, 3)).dial(STORED[k]),
    'a hot desk somebody is signed in to': async (t, k) => (await phone(t, 4)).dial(STORED[k]),
    'click-to-call': async (t, k) => {
      const h = await phone(t, 2, () => ({ status: 200, reason: 'OK', body: sdp('127.0.0.1') }));
      cli(`channel originate PJSIP/a${t}-d2 extension ${STORED[k]}@tenant-${t}`);
      return h;
    },
    'a forward set on the handset': async (t, k) => {
      await phone(t, 2, () => ({ status: 302, reason: 'Moved Temporarily', contact: `<sip:${STORED[k]}@a${t}.example.com>` }));
      return phones[t].dial('1002');
    },
    'a transfer': async (t, k) => {
      answering = true;
      const { status, call } = await phones[t].dial('2125550100');
      answering = false;
      assert.equal(status, 200);
      // Answered is not yet joined, and only a joined call can be transferred.
      const joined = () => cli('core show channels concise').split('\n').some((l) => l.startsWith(`PJSIP/a${t}-d1-`) && l.split('!').at(-2));
      await until('the call to be joined', joined);
      assert.ok([200, 202].includes(await call.transfer(STORED[k])));
    },
  };
  // Not followed at all when the account may not dial it, rather than refused.
  const LEFT_OUT = new Set(['forward every call', 'forward when unregistered', 'find-me', 'simultaneous ring', 'forward when busy', 'forward when not answered']);

  for (const [route, go] of Object.entries(ROUTES)) {
    test(`${route} obeys the same rules`, async () => {
      for (const k of [1, 2]) {
        const open = sent(OPEN).length;
        await go(OPEN, k);
        await until(`${route} to reach the carrier where it is allowed`, () => sent(OPEN).slice(open).includes(STORED[k]));

        const refusals = () => log().split(`(Account ${CLOSED}) tried ${STORED[k]} - refused:`).length;
        const [shut, before] = [sent(CLOSED).length, refusals()];
        const [restricted, stopped] = [sent(RESTRICTED).length, sent(STOPPED).length];
        // On hold for an unpaid bill, or stopped for the day's total: nothing
        // leaves, whatever the other settings say.
        const held = route === 'a transfer' ? null : Promise.all([go(RESTRICTED, k), go(STOPPED, k)]);
        await go(CLOSED, k);
        if (!LEFT_OUT.has(route)) await until(`${route} to be refused`, () => refusals() > before);
        await held;
        assert.ok(!sent(CLOSED).slice(shut).includes(STORED[k]), `${route} rang ${STORED[k]}`);
        assert.deepEqual(sent(RESTRICTED).slice(restricted), [], `${route} dialled out of a restricted account`);
        assert.deepEqual(sent(STOPPED).slice(stopped), [], `${route} dialled out of a stopped account`);
      }
    });
  }

  test('nothing after a number is dialled as well', async () => {
    // What follows the first digit after a + is anything a SIP program cares
    // to put there, and Dial() takes & as "and ring this too".
    for (const t of [CLOSED, ABROAD_ONLY, OPEN]) {
      const before = Object.fromEntries(ACCOUNTS.map((a) => [a, sent(a).length]));
      await phones[t].dial(`+12125550123%26PJSIP%2F19005551212%40trunk-${BLOCKED}%26PJSIP%2F1`);
      await phones[t].dial(`+442071234567%26PJSIP%2F19005551212%40trunk-${t}%26PJSIP%2F1`);
      assert.deepEqual(sent(BLOCKED).slice(before[BLOCKED]), [], 'it left by another account’s trunk');
      assert.ok(!sent(t).slice(before[t]).includes('19005551212'), 'it rang the second number');
    }
  });

  test('a phone may send its calls to a number and to nothing else', async () => {
    // Rung as it stands: straight at a trunk, or out through another account.
    // The switch places it before the dialplan hears, so what is checked is
    // that the caller is taken back at once and the call never lasts.
    for (const [to, by] of [[`PJSIP/18765551212%40trunk-${CLOSED}`, CLOSED], [`Local/18765551212%40outbound-tenant-${OPEN}`, OPEN]]) {
      await phone(CLOSED, 2, () => ({ status: 302, reason: 'Moved Temporarily', contact: `<sip:${to}@a1.example.com>` }));
      ringing = true; // so a call left standing would be seen standing
      // The line itself, and a queue the line answers for.
      for (const number of ['1002', '710']) {
        const [rung, stopped] = [carriers[by].rung.length, carriers[by].cancelled.length];
        const began = Date.now();
        // A queue has answered its caller already; the line has not.
        const { status } = await phones[CLOSED].dial(number);
        if (number === '1002') assert.ok(status >= 400, `${number} was put through to ${to}`);
        await until('the carrier to be told to stop', () => carriers[by].cancelled.length - stopped === carriers[by].rung.length - rung);
        assert.ok(Date.now() - began < 8_000);
      }
      ringing = false;
      assert.ok(log().includes(`tried ${decodeURIComponent(to)} - refused:`), `${to} left no trace`);
    }
    // Sending them to a number, or a colleague, is an ordinary thing to do.
    for (const [to, reached] of [['2125550144', '+12125550144'], ['1003', null]]) {
      await phone(CLOSED, 2, () => ({ status: 302, reason: 'Moved Temporarily', contact: `<sip:${to}@a1.example.com>` }));
      const { out } = await carried(CLOSED, () => phones[CLOSED].dial('1002'));
      assert.deepEqual(out, reached ? [reached] : []);
    }
    assert.ok(log().includes("Now forwarding") && /to 'Local\/1003@tenant-1'/.test(log()));
  });

  test('an account blocked for its daily limit stops, and starts again when it is unblocked', async () => {
    const all = [...Object.keys(ABROAD), ...Object.keys(PREMIUM)];
    const before = await dialAll(phones[BLOCKED], BLOCKED, all);
    assert.equal(before.out.length, all.length, 'it could not dial before it was blocked');

    db.prepare('UPDATE tenants SET toll_auto_block = 1, toll_limit_minutes = 1 WHERE id = ?').run(BLOCKED);
    db.prepare(`INSERT INTO cdrs (tenant_id, uniqueid, calldate, src, dst, direction, duration, billsec, disposition)
                VALUES (?, 'u1', datetime('now'), '1001', '+18765551212', 'outbound', 600, 600, 'ANSWERED')`).run(BLOCKED);
    assert.equal((await checkTollUsage(BLOCKED)).blocked, true);
    writeDialplan();
    cli('dialplan reload');
    const during = await dialAll(phones[BLOCKED], BLOCKED, all);
    assert.deepEqual(during.out, []);
    refusedAloud(during.each);
    const home = await dialAll(phones[BLOCKED], BLOCKED, Object.keys(AT_HOME));
    assert.deepEqual(home.out.sort(), Object.values(AT_HOME).sort(), 'the block reached ordinary calls');

    db.prepare('UPDATE tenants SET toll_blocked_at = NULL WHERE id = ?').run(BLOCKED);
    writeDialplan();
    cli('dialplan reload');
    assert.equal((await dialAll(phones[BLOCKED], BLOCKED, all)).out.length, all.length);
  });

  test('an account stopped for its day’s total rings toll-free numbers and extensions, and nothing else outside', async () => {
    const free = Object.entries(AT_HOME).filter(([, to]) => /^\+18[0-9][0-9]/.test(to));
    assert.equal(free.length, 2);
    const paid = [...Object.keys(ABROAD), ...Object.keys(PREMIUM), ...Object.keys(AT_HOME).filter((n) => !free.some(([f]) => f === n))];
    const { out, each } = await dialAll(phones[STOPPED], STOPPED, [...paid, ...free.map(([n]) => n)]);
    assert.deepEqual(out.sort(), free.map(([, to]) => to).sort());
    refusedAloud(Object.fromEntries(paid.map((n) => [n, each[n]])));
    for (const n of paid) assert.ok(log().includes(`(Account ${STOPPED}) tried ${{ ...ABROAD, ...PREMIUM, ...AT_HOME }[n]} - refused: calls to outside numbers are stopped`), `${n} left no trace`);
    const h = await phone(STOPPED, 2, () => ({ status: 200, reason: 'OK', body: sdp('127.0.0.1') }));
    const { status, call } = await phones[STOPPED].dial('1002');
    assert.equal(status, 200);
    assert.equal(h.rung.length, 1);
    await call.bye();
  });

  test('a carrier that is sent numbers as dialled gets them as dialled, and the rules still hold', async () => {
    process.env.OUTBOUND_DIAL_FORMAT = 'raw';
    try {
      writeDialplan();
      cli('dialplan reload');
      const bad = [...Object.keys(ABROAD), ...Object.keys(PREMIUM)];
      const shut = await dialAll(phones[CLOSED], CLOSED, bad);
      assert.deepEqual(shut.out, []);
      refusedAloud(shut.each);
      for (const t of [CLOSED, OPEN]) {
        const { out } = await dialAll(phones[t], t, Object.keys(AT_HOME));
        assert.deepEqual(out.sort(), Object.keys(AT_HOME).sort(), 'something was changed on the way');
      }
      const open = await dialAll(phones[OPEN], OPEN, bad);
      assert.deepEqual(open.out.sort(), bad.sort());
      // Stopped for the day's total: the free ones, and not the seven digits either.
      const stopped = await dialAll(phones[STOPPED], STOPPED, [...bad, ...Object.keys(AT_HOME), '+5551234']);
      assert.deepEqual(stopped.out.sort(), ['18885550123', '8005550123']);
      const relay = await dialAll(phones[STOPPED], STOPPED, ['988', '711', '211']);
      assert.deepEqual(relay.out.sort(), ['211', '711', '988']);
      const from = sent(OPEN).length;
      await phones[OPEN].dial(`+442071234567%26PJSIP%2F19005551212%40trunk-${OPEN}%26PJSIP%2F1`);
      assert.deepEqual(sent(OPEN).slice(from), []);
      const nine = sent(CLOSED).length;
      cli(`channel originate Local/9@ivr-${CLOSED} application Wait 1`);
      await until('911 in raw mode', () => sent(CLOSED).slice(nine).includes('911'));
    } finally {
      delete process.env.OUTBOUND_DIAL_FORMAT;
      writeDialplan();
      cli('dialplan reload');
    }
  });

  test('and the switch could read every expression it was given', () => {
    // How this went unnoticed: a warning, and "no match".
    assert.deepEqual(log().split('\n').filter((l) => /Malformed input|regular expression|No such label|Function .* not registered/.test(l)), []);
  });
});
