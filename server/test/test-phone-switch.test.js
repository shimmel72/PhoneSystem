import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { sipHandset } from './helpers/sip-handset.js';

/**
 * What a test phone can reach on the switch, which is where it matters.
 *
 * The portal checks a number before its own virtual phone dials it, and that
 * check cannot see two things: a colleague's desk phone with forwarding set on
 * the handset, which answers a call with "try 911 instead", and any other SIP
 * program given the test phone's password. Both placed real 911 calls, with no
 * address, until a test phone's account had a context of its own.
 *
 * The first half reads the generated files. The second half gives them to a
 * real Asterisk, where one is installed, and answers a call with a 302. Its
 * only trunk is a program on 127.0.0.1 that writes down what it is sent.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-phone-switch-'));
process.env.DB_PATH = path.join(dir, 'test.db');
for (const name of ['AMI_HOST', 'VIRTUAL_PHONE_SWITCH', 'SIP_REGISTRAR_HOST']) delete process.env[name];

const { db, migrate } = await import('../src/db/index.js');
const { renderDialplan, renderPjsipConf } = await import('../src/services/asterisk.js');
const { allowedCall, testCallable } = await import('../src/lib/test-phone-calls.js');

const T = 4;
const SECRET = 'scratch-Secret-1';
migrate();
db.exec(`
  INSERT INTO resellers (id, name, slug) VALUES (1, 'R', 'r');
  INSERT INTO tenants (id, reseller_id, name, slug, sip_domain) VALUES (${T}, 1, 'Acme', 'acme', 'acme.example.com');
  INSERT INTO extensions (id, tenant_id, number, display_name, followme_to) VALUES
    (1, ${T}, '1001', 'Dana Reyes', ''), (2, ${T}, '1002', 'Sam Oduya', ''), (3, ${T}, '1003', 'Out and about', '+12125550199'), (4, ${T}, '1004', 'Via 1003', '');
  UPDATE extensions SET forward_busy = '1003' WHERE number = '1004';
  INSERT INTO ring_groups (id, tenant_id, number, name) VALUES (1, ${T}, '600', 'Everyone');
  INSERT INTO voicemail_boxes (tenant_id, extension_id, mailbox, pin) VALUES (${T}, 1, '1001', '4821');
`);
const add = (id, extension, kind) => db.prepare(`
  INSERT INTO devices (id, tenant_id, extension_id, label, kind, sip_username, sip_password, transport, status)
  VALUES (?, ${T}, ?, ?, ?, ?, '${SECRET}', 'transport-udp', 'active')`).run(id, extension, `d${id}`, kind, `acme-d${id}`);
add(1, 1, 'desk_phone');
add(2, 2, 'desk_phone');
const files = () => ({ dialplan: renderDialplan(T), pjsip: renderPjsipConf(T) });
const timeless = (text) => text.replace(/^;.*\d{4}-\d\d-\d\dT.*$/gm, '');
const without = files();
add(9, 1, 'test_phone');
const withOne = files();

/** One [section] of a file, header and all. */
const section = (text, name) => text.split(/^(?=\[)/m).filter((s) => s.startsWith(`[${name}]`)).join('');

after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('the files the switch is given', () => {
  test('a test phone starts in a context of its own, and a real one where it always did', () => {
    const its = section(withOne.pjsip, 'acme-d9');
    assert.match(its, /^context=testphone-4$/m);
    // Its lamps are the account's, which grants no calls.
    assert.match(its, /^subscribe_context=tenant-4$/m);
    for (const name of ['FORWARD_CONTEXT', 'TRANSFER_CONTEXT']) assert.match(its, new RegExp(`^set_var=__${name}=testphone-4$`, 'm'));
    assert.doesNotMatch(its, /named_(call|pickup)_group/);
    assert.match(section(withOne.pjsip, 'acme-d1'), /^context=tenant-4$/m);
    assert.doesNotMatch(section(withOne.pjsip, 'acme-d1'), /testphone|^permit|TEST_PHONE/m);
  });

  test('that context has the extensions that stay on the account, voicemail, and nothing else', () => {
    const its = section(withOne.dialplan, 'testphone-4');
    const dialable = [...its.matchAll(/^exten => ([^,]+),1,/gm)].map((m) => m[1]);
    assert.deepEqual(dialable, ['1001', '1002', '*97', '_X!', '_*!', '_#!', '_+!', 'refused']);
    // Everything else is refused in words.
    assert.match(its, /exten => refused[\s\S]*Playback\([^)]*cannot-complete-as-dialed,noanswer\)/);
    // `i`: a phone that answers "try this number instead" has said no. Without
    // t or T nobody can send the call anywhere either.
    const dials = [...its.matchAll(/Dial\((.*)\)/g)].map((m) => m[1]);
    assert.equal(dials.length, 2);
    for (const d of dials) assert.match(d, /,30,ri$/);
    // The only ways out of it are to itself, and to the voicemail login, which
    // has none.
    const jumps = (text) => [...text.matchAll(/Goto(?:If)?\((.*)\)/g)].map((m) => m[1]);
    assert.deepEqual(jumps(its), ['$["${VMP_BOX}" = ""]?vm-login-4,ask,1:vm-login-4,pin,1', 'refused,1', 'refused,1', 'refused,1', 'refused,1']);
    const login = section(withOne.dialplan, 'vm-login-4');
    for (const jump of jumps(login)) assert.match(jump, /^(?:ask,1|.*\?(?:(?:pin|locked|ask),1|none|again|wrong))$/, jump);
    assert.doesNotMatch(login, /Dial\(|outbound|[^@]tenant-4,|Queue|MixMonitor/);
    assert.doesNotMatch(its, /outbound|tenant-4,|Gosub|Queue|MixMonitor/);
  });

  test('the page and the switch go by the same list', () => {
    const device = db.prepare('SELECT * FROM devices WHERE id = 9').get();
    assert.deepEqual([...testCallable(T)].sort(), ['1001', '1002']);
    assert.equal(allowedCall(device, '1002'), '1002');
    for (const no of ['1003', '1004', '600', '911', '12125550199']) assert.throws(() => allowedCall(device, no), { status: 422 }, no);
  });

  test('voicemail’s own ways of ringing an extension lead back to it', () => {
    const back = section(withOne.dialplan, 'vm-callback-4');
    const lines = back.match(/^exten => \d+,1.*$/gm);
    assert.ok(lines.length);
    for (const line of lines) assert.match(line, /^exten => (\d+),1,GotoIf\(\$\["\$\{TEST_PHONE\}" = "1"\]\?testphone-4,\1,1\)$/);
  });

  test('it signs in from this machine only, where that is where the switch is', () => {
    const acl = (env) => {
      Object.assign(process.env, env);
      try {
        return (section(renderPjsipConf(T), 'acme-d9').match(/^(deny|permit)=.*$/gm) ?? []);
      } finally {
        for (const name of Object.keys(env)) delete process.env[name];
      }
    };
    const here = acl({});
    assert.ok(here.includes('deny=0.0.0.0/0') && here.includes('deny=::/0') && here.includes('permit=127.0.0.1/32'), here.join(' '));
    assert.ok(here.filter((l) => l.startsWith('permit')).every((l) => /\/(32|128)$/.test(l)));
    // Which address the switch would see is not known from here, and a wrong
    // guess would turn test phones off.
    assert.deepEqual(acl({ AMI_HOST: 'asterisk' }), []);
    assert.deepEqual(acl({ VIRTUAL_PHONE_SWITCH: 'pbx.example.com' }), []);
  });

  test('an account with no test phone has files that never heard of one', () => {
    assert.doesNotMatch(without.dialplan + without.pjsip, /testphone|TEST_PHONE|FORWARD_CONTEXT|^(deny|permit)=/m);
    // And one that is removed leaves nothing behind.
    db.prepare('DELETE FROM devices WHERE id = 9').run();
    const gone = files();
    add(9, 1, 'test_phone');
    assert.equal(timeless(gone.dialplan), timeless(without.dialplan));
    assert.equal(timeless(gone.pjsip), timeless(without.pjsip));
  });
});

/* ------------------------------------------------------- a real switch -- */

const ASTERISK = [process.env.ASTERISK_BIN, '/usr/sbin/asterisk', '/usr/local/sbin/asterisk'].find((f) => f && fs.existsSync(f));
// The libraries it was built with. A machine with two versions on it can hand
// one the other's, and then it takes no calls at all.
const beside = (name) => path.join(path.dirname(ASTERISK ?? ''), '..', name);
const ENV = { ...process.env, LD_LIBRARY_PATH: ['lib/x86_64-linux-gnu', 'lib/aarch64-linux-gnu', 'lib64', 'lib'].map(beside).filter((d) => fs.existsSync(d)).join(':') };

describe('on a real switch', { skip: ASTERISK ? false : 'Asterisk is not installed here' }, () => {
  let child;
  let port;
  let carrier;
  const handsets = [];
  const phone = async (user, reply, address) => {
    const h = await sipHandset({ port, user, password: SECRET, domain: 'acme.example.com', reply, address });
    handsets.push(h);
    return h;
  };
  const cli = (command) => execFileSync(ASTERISK, ['-C', path.join(dir, 'etc', 'asterisk.conf'), '-rx', command], { env: ENV, encoding: 'utf8', stdio: 'pipe' });

  before(async () => {
    const probe = dgram.createSocket('udp4');
    port = await new Promise((resolve) => probe.bind(0, '127.0.0.1', () => resolve(probe.address().port)));
    await new Promise((resolve) => probe.close(resolve));
    carrier = await sipHandset({ port });
    handsets.push(carrier);

    const etc = path.join(dir, 'etc');
    for (const d of ['etc', 'run', 'log', 'spool', 'db']) fs.mkdirSync(path.join(dir, d));
    const write = (name, text) => fs.writeFileSync(path.join(etc, name), text);
    write('asterisk.conf', `[directories]\nastetcdir => ${etc}\nastrundir => ${dir}/run\nastlogdir => ${dir}/log\nastspooldir => ${dir}/spool\nastdbdir => ${dir}/db\nastkeydir => ${dir}/db\n`);
    write('modules.conf', `[modules]\nautoload=yes\n${['chan_iax2', 'chan_unistim', 'chan_dahdi', 'chan_sip', 'pbx_dundi', 'pbx_ael', 'res_hep', 'cdr_csv', 'res_phoneprov'].map((m) => `noload => ${m}.so\n`).join('')}`);
    write('rtp.conf', '[general]\nrtpstart=33000\nrtpend=33900\n');
    write('logger.conf', '[logfiles]\n');
    write('voicemail.conf', '[general]\nformat=wav\n[tenant-4]\n1001 => 4821,Dana Reyes\n');
    // Every trunk the dialplan names is the program above.
    const trunk = (name) => `[${name}]\ntype=aor\ncontact=sip:127.0.0.1:${carrier.port}\n[${name}]\ntype=endpoint\naors=${name}\ndisallow=all\nallow=ulaw\ncontext=nowhere\n`;
    write('pjsip.conf', `[transport-udp]\ntype=transport\nprotocol=udp\nbind=127.0.0.1:${port}\n${withOne.pjsip}\n${trunk('telnyx-emergency')}${trunk('carrier')}`);
    write('extensions.conf', `${withOne.dialplan.replaceAll('TrySystem(', 'NoOp(')}\n[outbound]\nexten => _[+0-9].,1,Dial(PJSIP/\${EXTEN}@carrier,10)\n same => n,Hangup()\n`);

    child = spawn(ASTERISK, ['-C', path.join(etc, 'asterisk.conf'), '-f', '-q'], { env: ENV, stdio: 'ignore' });
    const end = Date.now() + 40_000;
    for (;;) {
      try {
        // Its command line answers before it has loaded everything.
        cli('core waitfullybooted');
        if (/acme-d9/.test(cli('pjsip show endpoints')) && /testphone-4/.test(cli('dialplan show testphone-4'))) break;
      } catch { /* not up yet */ }
      assert.ok(child.exitCode === null && Date.now() < end, 'the scratch switch did not start');
      await new Promise((r) => setTimeout(r, 300));
    }
  });
  after(async () => {
    handsets.forEach((h) => h.close());
    if (child && child.exitCode === null) {
      const gone = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGKILL');
      await gone;
    }
  });

  test('a real phone’s 911 does reach the pretend carrier, so its silence below means something', async () => {
    const real = await phone('acme-d1');
    assert.equal(await real.register(), 200);
    await real.dial('911');
    assert.match(carrier.rung.join(' '), /sip:911@/);
  });

  test('a colleague’s phone that answers "try 911 instead" is not followed', async () => {
    let moved;
    const colleague = await phone('acme-d2', () => ({ status: 302, reason: 'Moved Temporarily', contact: `<sip:${moved}@acme.example.com>` }));
    assert.equal(await colleague.register(), 200);
    const tester = await phone('acme-d9');
    assert.equal(await tester.register(), 200);
    const before = carrier.rung.length;
    // The last is a channel to dial and not a number, which a forward context
    // alone does not stop.
    for (moved of ['911', '12125550199', 'Local/911%40tenant-4', 'Local/12125550199%40outbound']) {
      const rang = colleague.rung.length;
      const { status } = await tester.dial('1002');
      assert.ok(status >= 400, `${moved}: ${status}`);
      assert.equal(colleague.rung.length, rang + 1, 'the colleague was rung');
      assert.deepEqual(carrier.rung.slice(before), [], `a 302 to ${moved} left the building`);
    }
  });

  test('its password in any other program reaches nothing outside either', async () => {
    const program = await phone('acme-d9');
    assert.equal(await program.register(), 200);
    const before = carrier.rung.length;
    // All at once: each refusal is a recording, and is played to its end.
    await Promise.all(['911', '933', '988', '9911', '12125550199', '+12125550199', '*98', '600', '1003', '1004', '0'].map(async (number) => {
      const { status, seen } = await program.dial(number);
      assert.ok(status >= 400, `${number}: ${status}`);
      assert.ok(seen.includes(183), `${number} was refused without a word`);
    }));
    assert.deepEqual(carrier.rung.slice(before), []);
    assert.equal((await program.dial('*97')).status, 200);
  });

  test('and from another address it cannot sign in at all', { skip: process.platform === 'linux' ? false : 'only Linux answers on all of 127/8' }, async () => {
    const away = await phone('acme-d9', undefined, '127.0.0.2');
    assert.notEqual(await away.register(), 200);
    const real = await phone('acme-d1', undefined, '127.0.0.2');
    assert.equal(await real.register(), 200, 'a real phone still signs in from anywhere');
  });
});
