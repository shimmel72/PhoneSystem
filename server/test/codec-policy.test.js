import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Opus from end to end, and the three places it must not go.
 *
 * The setting is the *order*, not the presence. PJSIP answers with the first
 * codec both ends have, so `ulaw,alaw,opus` means opus is offered and never
 * once chosen -- which is what this platform did for its whole life. Moving it
 * to the front of the list on the handset leg and the carrier leg is the whole
 * change, and it is one word of config with several consequences that do not
 * announce themselves:
 *
 *   fax stops working, unless it leaves the audio path. A fax is a modem
 *   signal and opus is a speech codec that resynthesises a voice; the tones
 *   arrive as something else and the machines give up. T.38 is the only way
 *   out, and Asterisk *rejects* a T.38 re-INVITE unless the endpoint says so
 *   -- which nothing here did, so the ATAs set to T.38 were quietly running
 *   G.711 passthrough instead.
 *
 *   a paging adapter drives an amplifier, so a compressing codec's artefacts
 *   come out of the ceiling at volume.
 *
 *   and the estate does not follow a changed column default. Every device
 *   already in service keeps the order it was created with, which is the
 *   order this was meant to fix.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let dbPath;

const run = (source, env = {}) =>
  execFileSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: ROOT,
    env: { ...process.env, DB_PATH: dbPath, ...env },
    stdio: 'pipe',
    encoding: 'utf8',
  });

const answer = (out) => out.slice(out.indexOf('@@') + 2);
const json = (source, env) => JSON.parse(answer(run(source, env)));

/**
 * Every device's codec list, by label -- after a start.
 *
 * migrate() is what the server runs on boot, and the reconcile lives there
 * deliberately: an estate that has to be swept by hand is one that never gets
 * swept.
 */
const codecsByLabel = (env) =>
  json(
    `const { db, migrate } = await import('./src/db/index.js');
     migrate();
     process.stdout.write('@@' + JSON.stringify(
       Object.fromEntries(db.prepare('SELECT label, codecs FROM devices ORDER BY id')
         .all().map((d) => [d.label, d.codecs]))));`,
    env,
  );

const trunkConf = (env) =>
  answer(
    run(
      `const { renderTrunks } = await import('./src/services/asterisk.js');
       process.stdout.write('@@' + renderTrunks());`,
      env,
    ),
  );

describe('opus from end to end', () => {
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codecs-'));
    dbPath = path.join(dir, 'test.db');
    run(`const { db, migrate } = await import('./src/db/index.js');
         migrate();
         // A switch that has said it converts opus. What is offered when it
         // has not is test/switch-codecs.test.js.
         (await import('./src/lib/switch-codecs.js')).rememberConversions({ opus: true, g722: true });
         const { encrypt } = await import('./src/lib/secrets.js');
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain)
                     VALUES (1,1,'Acme','acme','acme.example.com')\`).run();
         db.prepare(\`INSERT INTO trunks (id,owner_type,name,provider,host,port,username,password,
                                          transport,max_channels,registration,status)
                     VALUES (1,'platform','Carrier','telnyx','sip.example.net',5060,'u',?,
                             'transport-udp',100,1,'registered')\`).run(encrypt('p'));
         for (const [id, num] of [[11,'1001'],[12,'1002'],[13,'1003'],[14,'1004']]) {
           db.prepare('INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (?,1,?,?)')
             .run(id, num, 'Line ' + num);
         }
         // One of each thing whose codecs mean something different.
         const rows = [
           // The old shipped default: opus offered, and last, so never used.
           [1, 11, 'Desk phone', 'desk_phone', 'ulaw,alaw,opus', ''],
           // A fax adapter. Must never be given opus, whatever the default is.
           [2, 12, 'Fax adapter', 'fax_ata', 'ulaw,alaw', 't38'],
           // A paging amplifier. Same, for a different reason.
           [3, 13, 'Ceiling speakers', 'paging_adapter', 'ulaw,alaw', ''],
           // Somebody's deliberate choice, which nothing may overwrite.
           [4, 14, 'G.722 handset', 'desk_phone', 'g722,ulaw', ''],
         ];
         for (const [id, ext, label, kind, codecs, fax] of rows) {
           db.prepare(\`INSERT INTO devices (id,tenant_id,extension_id,sip_username,sip_password,label,
                                            kind,codecs,fax_mode,transport,max_contacts,status)
                       VALUES (?,1,?,?,?,?,?,?,?,'transport-udp',1,'active')\`)
             .run(id, ext, 'acme-100' + id, encrypt('p'), label, kind, codecs, fax);
         }`);
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // ------------------------------------------------------------ the trunk ---

  test('the carrier leg offers opus first, and G.711 is still there', () => {
    const conf = trunkConf();
    assert.match(conf, /^allow=opus,ulaw,alaw$/m);
    // The fallback is the point: a list with one codec in it can fail to
    // negotiate, a list ending in ulaw cannot.
    assert.match(conf, /^disallow=all$/m);
  });

  test('a carrier that does not take opus is one setting away', () => {
    const conf = trunkConf({ TRUNK_CODECS: 'ulaw,alaw' });
    assert.match(conf, /^allow=ulaw,alaw$/m);
    assert.doesNotMatch(conf, /opus/);
  });

  test('a codec Asterisk has no name for is refused rather than written', () => {
    // Asterisk drops an unknown codec and carries on, so a typo does not
    // announce itself -- it shortens the list, and a list that ends up empty
    // is an endpoint that negotiates no media and fails every call after the
    // ringing stops.
    const conf = trunkConf({ TRUNK_CODECS: 'ulaw,opuss' });
    assert.match(conf, /^allow=opus,ulaw,alaw$/m);
  });

  // -------------------------------------------------------------- the fax ---

  test('the trunk accepts T.38, because a fax cannot ride opus', () => {
    const conf = trunkConf();
    assert.match(conf, /^t38_udptl=yes$/m);
    assert.match(conf, /^t38_udptl_maxdatagram=1440$/m);
  });

  test('a G.711 trunk does not turn T.38 on by itself', () => {
    // It needs the UDPTL range open on the firewall, so it is not something to
    // switch on for a deployment that did not need it.
    const conf = trunkConf({ TRUNK_CODECS: 'ulaw,alaw' });
    assert.doesNotMatch(conf, /t38_udptl/);
    // And it is still available to ask for.
    assert.match(trunkConf({ TRUNK_CODECS: 'ulaw,alaw', TRUNK_T38: 'yes' }), /^t38_udptl=yes$/m);
  });

  test('a fax adapter set to T.38 is finally allowed to negotiate it', () => {
    // Asterisk rejects the re-INVITE without this, so the setting on the ATA
    // did nothing: the fax went as G.711 audio and worked only because the
    // trunk was G.711 too.
    const conf = answer(
      run(`const { renderPjsipConf } = await import('./src/services/asterisk.js');
           process.stdout.write('@@' + renderPjsipConf(1));`),
    );
    const block = (label) => conf.split('; ').find((b) => b.startsWith(label));
    assert.match(block('Fax adapter'), /^t38_udptl=yes$/m);
    // Not on an ordinary handset, which has no use for it.
    assert.doesNotMatch(block('Desk phone'), /t38_udptl/);
  });

  // ------------------------------------------------------------ the estate ---

  test('handsets still on an old default are moved to the new one', () => {
    // The column default only reaches devices created after it changed, which
    // is none of them.
    assert.equal(codecsByLabel()['Desk phone'], 'opus,ulaw,alaw');
  });

  test('a fax adapter and a paging amplifier are never touched', () => {
    // The two that must not be given opus for reasons that have nothing to do
    // with quality: a fax is a modem signal, and a paging adapter drives an
    // amplifier, so the artefacts arrive at volume out of the ceiling.
    const codecs = codecsByLabel();
    assert.equal(codecs['Fax adapter'], 'ulaw,alaw');
    assert.equal(codecs['Ceiling speakers'], 'ulaw,alaw');
  });

  test("a list somebody chose is left as they chose it", () => {
    assert.equal(codecsByLabel()['G.722 handset'], 'g722,ulaw');
  });

  test('and asking for the old order back stops the move', () => {
    // DEVICE_CODECS is the escape hatch: set it to the old value and the
    // reconcile has nothing to do, because the target is the thing it would
    // have moved away from.
    const codecs = codecsByLabel({ DEVICE_CODECS: 'ulaw,alaw,opus' });
    assert.equal(codecs['Desk phone'], 'ulaw,alaw,opus');
    assert.equal(codecs['Fax adapter'], 'ulaw,alaw');
    // And back again on the next start -- it is a reconcile, not a one-way door.
    assert.equal(codecsByLabel()['Desk phone'], 'opus,ulaw,alaw');
  });
});
