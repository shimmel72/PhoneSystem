import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sameNumbers, slugOf } from './helpers/same-numbers.js';
import { NO_SWITCH, startSwitch, until } from './helpers/real-switch.js';
import { sdp, sipHandset } from './helpers/sip-handset.js';
import { readConversions } from '../src/lib/opus.js';

/**
 * What a phone and a trunk are offered when the switch cannot convert opus.
 *
 * Asterisk offers opus happily without the add-on that converts it, so a
 * browser phone settled on opus and its calls to a desk phone, to an outside
 * number and to 911 were dropped as they were answered, with nothing on any
 * screen. Every call here goes to a pretend carrier on this machine.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switch-codecs-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.RECORDINGS_DIR = path.join(dir, 'recordings');
for (const name of ['AMI_HOST', 'OUTBOUND_DIAL_FORMAT', 'ASTERISK_ETC', 'TRUNK_CODECS', 'DEVICE_CODECS', 'MOBILE_CODECS']) delete process.env[name];

const T = 11;
const WEB = `${slugOf(T)}-web`;
let db;
let render;
let codecs;
const carrierPort = { value: 5060 };

const table = (rows) => ['Translation times between formats (in microseconds) for one second of data', '          Source Format (Rows) Destination Format (Columns)', '', ...rows].join('\n');
// From a real switch of each sort, with some of the columns left out.
const WITHOUT = table(['             ulaw   alaw  slin8 slin16   g722',
  '     ulaw      -   9150   9000  17000  17250',
  '     alaw   9150      -   9000  17000  17250',
  '    slin8   6000   6000      -   8000   8250',
  '   slin16  14500  14500   8500      -   6000',
  '     g722  15600  15600   9600   9000      -']);
const WITH = table(['             ulaw   alaw  slin8 slin16   g722   opus',
  '     ulaw      -   9150   9000  17000  17250  15000',
  '     alaw   9150      -   9000  17000  17250  15000',
  '    slin8   6000   6000      -   8000   8250   6000',
  '   slin16  14500  14500   8500      -   6000   5999',
  '     g722  15600  15600   9600   9000      -  14999',
  '     opus  15000  15000   9000   8999  14999      -']);

/** The allow= line of each endpoint in a file, by name. */
const allowed = (conf) =>
  Object.fromEntries([...conf.matchAll(/^\[([^\]]+)\]\ntype=endpoint\n[\s\S]*?^allow=(.*)$/gm)].map((m) => [m[1], m[2]]));

before(async () => {
  let migrate;
  ({ db, migrate } = await import('../src/db/index.js'));
  render = await import('../src/services/asterisk.js');
  codecs = await import('../src/lib/switch-codecs.js');
  migrate();
  sameNumbers(db, { accounts: [T], trunkHost: () => '127.0.0.41', trunkPort: () => carrierPort.value });
  db.prepare("UPDATE devices SET kind = 'webrtc' WHERE sip_username = ?").run(WEB);
  db.prepare("UPDATE devices SET codecs = 'opus,ulaw,alaw'").run();
  db.prepare("UPDATE devices SET codecs = 'opus' WHERE sip_username = ?").run(`${slugOf(T)}-alone`);
  db.prepare("UPDATE devices SET codecs = 'ulaw,alaw' WHERE sip_username = ?").run(`${slugOf(T)}-p1010`);
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const unasked = () => db.prepare("DELETE FROM platform_settings WHERE key = 'switch_codecs'").run();

describe('what the files offer', () => {
  const phones = () => allowed(render.renderPjsipConf(T));
  const trunks = () => Object.values(allowed(render.renderTrunks()));

  test('the switch’s own table is the answer, and anything else is no answer', () => {
    assert.deepEqual(readConversions(WITHOUT), { opus: false, g722: true });
    assert.deepEqual(readConversions(WITH), { opus: true, g722: true });
    for (const said of ['', null, 'Unable to connect to remote asterisk (does /var/run/asterisk/asterisk.ctl exist?)', 'No such command', table(['       ulaw  alaw', ' ulaw     -     -', ' alaw     -     -'])]) {
      assert.equal(readConversions(said), null, String(said));
    }
  });

  test('a switch that has not been asked is offered no opus, on any phone or trunk', () => {
    unasked();
    assert.equal(phones()[WEB], 'ulaw,alaw');
    assert.equal(phones()[`${slugOf(T)}-p1001`], 'ulaw,alaw');
    assert.ok(trunks().length);
    for (const list of trunks()) assert.equal(list, 'ulaw,alaw');
    assert.deepEqual(codecs.switchCodecProblems(), []);
  });

  test('one that cannot convert it: G.722 to a browser, G.711 to the rest', () => {
    assert.equal(codecs.rememberConversions(readConversions(WITHOUT)), true);
    assert.equal(codecs.rememberConversions(readConversions(WITHOUT)), false);
    assert.equal(phones()[WEB], 'g722,ulaw,alaw');
    assert.equal(phones()[`${slugOf(T)}-app`], 'ulaw,alaw');
    assert.equal(phones()[`${slugOf(T)}-p1010`], 'ulaw,alaw');
    // Asked for opus and nothing else: reachable, and still able to talk to
    // another like it.
    assert.equal(phones()[`${slugOf(T)}-alone`], 'ulaw,alaw,opus');
    for (const list of trunks()) assert.equal(list, 'ulaw,alaw');
    assert.match(codecs.switchCodecProblems().join(), /does not have the opus converter.*911 included, work/s);
    // What was chosen is as it was chosen, which is what the app is told.
    assert.equal(db.prepare('SELECT codecs FROM devices WHERE sip_username = ?').get(`${slugOf(T)}-app`).codecs, 'opus,ulaw,alaw');
  });

  test('no G.722 where the switch cannot convert that either', () => {
    codecs.rememberConversions({ opus: false, g722: false });
    assert.equal(phones()[WEB], 'ulaw,alaw');
  });

  test('one that can convert it gives every phone and trunk the list it had', () => {
    codecs.rememberConversions(readConversions(WITH));
    const now = phones();
    for (const d of db.prepare("SELECT sip_username, codecs FROM devices WHERE status = 'active'").all()) {
      if (now[d.sip_username]) assert.equal(now[d.sip_username], d.codecs);
    }
    for (const list of trunks()) assert.equal(list, 'opus,ulaw,alaw');
    assert.deepEqual(codecs.switchCodecProblems(), []);
  });
});

describe('the sync asks the switch', () => {
  /** A run of the real script, with a pretend `asterisk` that answers from these files. */
  const sync = ({ booted = 'Asterisk has fully booted.', translation }) => {
    const bin = path.join(dir, 'bin');
    const etc = path.join(dir, 'sync-etc');
    for (const d of [bin, etc]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(bin, 'booted'), booted);
    fs.writeFileSync(path.join(bin, 'translation'), translation);
    fs.writeFileSync(path.join(bin, 'asterisk'), `#!/bin/sh\ncase "$2" in\n"core waitfullybooted") cat "${bin}/booted";;\n"core show translation") cat "${bin}/translation";;\n*) echo "Module reloaded.";;\nesac\n`, { mode: 0o755 });
    const run = spawnSync(process.execPath, [path.join(import.meta.dirname, '../../scripts/sync-asterisk.mjs')], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ASTERISK_ETC: etc, APPLY_SPOOL: path.join(dir, 'spool-none') }, encoding: 'utf8',
    });
    assert.ok(run.stdout.includes('Skyway -> Asterisk'), run.stderr);
    return allowed(fs.readFileSync(path.join(etc, 'pjsip.d', `tenant-${T}.conf`), 'utf8'))[WEB];
  };

  test('before it writes the files, on every run, and keeps the last answer when there is none', () => {
    unasked();
    assert.equal(sync({ translation: WITHOUT }), 'g722,ulaw,alaw');
    // The converter was installed.
    assert.equal(sync({ translation: WITH }), 'opus,ulaw,alaw');
    // Still starting, and not running: neither says anything about opus.
    assert.equal(sync({ booted: '', translation: WITHOUT }), 'opus,ulaw,alaw');
    assert.equal(sync({ translation: 'Unable to connect to remote asterisk' }), 'opus,ulaw,alaw');
    // Lost in an upgrade.
    assert.equal(sync({ translation: WITHOUT }), 'g722,ulaw,alaw');
  });
});

describe('calls from a phone that prefers opus, on a real switch', { skip: NO_SWITCH }, () => {
  const CONVERTERS = ['codec_opus', 'codec_opus_open_source'];
  let pbx;
  let carrier;
  let emergency;
  let desk;
  let web;
  let configure;

  before(async () => {
    // A carrier that takes opus whenever it is offered, and a 911 road that is G.711.
    carrier = await sipHandset({ port: 0, address: '127.0.0.41', reply: () => ({ status: 200, reason: 'OK', body: sdp('127.0.0.41', ['opus', 'ulaw']) }) });
    emergency = await sipHandset({ port: 0, address: '127.0.0.42', reply: () => ({ status: 200, reason: 'OK', body: sdp('127.0.0.42') }) });
    db.prepare('UPDATE trunks SET port = ?').run(carrier.port);
  });
  after(async () => {
    await pbx?.stop();
    carrier?.close();
    emergency?.close();
  });

  const start = async (name, noload) => {
    await pbx?.stop();
    pbx = null;
    pbx = await startSwitch({
      dir: path.join(dir, name),
      noload,
      write: (put, { transport }) => {
        configure = () => {
          put('pjsip.conf', [
            transport, render.renderPjsipConf(T), render.renderTrunks(),
            `[telnyx-emergency]\ntype=aor\ncontact=sip:127.0.0.42:${emergency.port}\n[telnyx-emergency]\ntype=endpoint\naors=telnyx-emergency\ndisallow=all\nallow=ulaw,alaw\ncontext=nowhere\n`,
            // The browser's encryption and its web socket are left out: what is
            // tried is which codec it settles on.
          ].join('\n').replaceAll('transport-wss', 'transport-udp').replace(/^(webrtc|dtls\w*|media_encryption\w*|use_avpf|ice_support|rtcp_mux|media_use_received_transport)=.*\n/gm, ''));
          put('extensions.conf', [render.renderDialplan(T), render.renderOutbound(), render.renderFromPstn()].join('\n'));
          put('voicemail.conf', render.renderVoicemailConf());
        };
        configure();
      },
    });
    const as = (user, speaks) => pbx.phone({
      user, speaks, password: 'scratch-Secret-1', domain: `${slugOf(T)}.example.com`,
      reply: () => ({ status: 200, reason: 'OK', body: sdp('127.0.0.1', speaks) }),
    });
    desk = await as(`${slugOf(T)}-p1003`, ['ulaw']);
    web = await as(WEB, ['opus', 'g722', 'ulaw', 'alaw']);
  };
  const sync = () => {
    configure();
    pbx.cli('module reload res_pjsip.so');
  };

  /** Calls, waits for the far end to be rung and answer, and says whether the call lasted. */
  const lasts = async (from, number, by) => {
    const had = by.invites.length;
    const { status, call } = await from.dial(number).catch((err) => ({ status: err.message }));
    if (status !== 200) return `refused (${status})`;
    await until(`${number} to be rung`, () => by.invites.length > had);
    await new Promise((r) => setTimeout(r, 800));
    if (call.ended) return 'dropped';
    await call.bye();
    return call.spoken[0];
  };

  test('without the converter, every one of them lasts', async () => {
    await start('without', CONVERTERS);
    const answer = readConversions(pbx.cli('core show translation'));
    assert.deepEqual(answer, { opus: false, g722: true }, pbx.version);

    // As it was: opus to everybody, whatever the switch could do with it.
    codecs.rememberConversions({ opus: true, g722: true });
    sync();
    assert.equal(await lasts(web, '1003', desk), 'dropped');
    assert.equal(await lasts(web, '911', emergency), 'dropped');
    // The carrier's choice of opus cost a G.711 phone its call.
    assert.notEqual(await lasts(desk, '2125550177', carrier), 'pcmu');

    codecs.rememberConversions(answer);
    sync();
    assert.equal(await lasts(web, '1003', desk), 'g722');
    assert.equal(await lasts(web, '911', emergency), 'g722');
    assert.equal(await lasts(web, '2125550177', carrier), 'g722');
    assert.equal(await lasts(desk, '2125550177', carrier), 'pcmu');
    assert.equal(await lasts(desk, '1002', web), 'pcmu');

    // Not asked yet.
    unasked();
    sync();
    assert.equal(await lasts(web, '911', emergency), 'pcmu');
    assert.equal(await lasts(web, '2125550177', carrier), 'pcmu');
  });

  test('with it, opus is offered and they last too', async (t) => {
    await start('with', []);
    const answer = readConversions(pbx.cli('core show translation'));
    if (!answer.opus) return t.skip('this Asterisk has no opus converter');
    codecs.rememberConversions(answer);
    sync();
    assert.equal(await lasts(web, '1003', desk), 'opus');
    assert.equal(await lasts(web, '911', emergency), 'opus');
    assert.equal(await lasts(desk, '2125550177', carrier), 'pcmu');
  });
});
