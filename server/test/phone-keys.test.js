import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The programmable keys beside a handset's screen.
 *
 * Three things have to line up or a key is decoration, and every one of them
 * fails without a word from either side:
 *
 *   the switch has to publish the state. Nothing generated here was a hint,
 *   so a phone subscribing to 1001 was answered "no such extension" and the
 *   key stayed dark for ever -- exactly the way a park slot did before
 *   parkinghints was turned on. Every BLF key on the platform was decoration.
 *
 *   the phone has to be told to watch it, in that vendor's syntax, with the
 *   right type: BLF and not speed dial, or the key dials and never lights.
 *
 *   and the number has to still belong to somebody. A key pointing at a
 *   deleted extension subscribes to nothing and sits dark, which from the
 *   desk is indistinguishable from the first case.
 *
 * The fourth thing is not about lamps at all. A key label is text somebody
 * types, and it is substituted into the config file raw -- the block is
 * several lines of settings, so it cannot be escaped as a value. The escaping
 * moved into the renderers, and these tests hold it there: a name with a
 * quote and an ampersand in it must not be able to break the file.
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

describe('the keys on a phone', () => {
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keys-'));
    dbPath = path.join(dir, 'test.db');
    run(`const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const { encrypt } = await import('./src/lib/secrets.js');
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain)
                     VALUES (1,1,'Acme','acme','acme.example.com')\`).run();
         // A name with the two characters that break an XML attribute.
         for (const [id, num, name] of [[11,'1001','Reception'],
                                        [12,'1002','Dana "D" Whitfield & Co'],
                                        [13,'1003','No handset']]) {
           db.prepare('INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (?,1,?,?)')
             .run(id, num, name);
         }
         // 1003 deliberately has no device: a line with no handset publishes
         // no state, so it must not be given a hint and must not be watchable.
         for (const [id, ext] of [[1, 11], [2, 12]]) {
           db.prepare(\`INSERT INTO devices (id,tenant_id,extension_id,sip_username,sip_password,label,
                                            kind,codecs,transport,max_contacts,status,mac_address)
                       VALUES (?,1,?,?,?,'Desk','desk_phone','ulaw','transport-udp',1,'active','805ec011223' || ?)\`)
             .run(id, ext, 'acme-100' + id, encrypt('p'), id);
         }
         const { createDefaultOrbit } = await import('./src/lib/parking.js');
         createDefaultOrbit(1);
         // A key now points at a *thing* rather than a number, so a rename or
         // a renumber follows through to the handset instead of leaving the
         // key dialling a number nobody answers. The dead one still carries a
         // number, which is what a key saved before targets existed looks
         // like -- and it has to stay catchable.
         db.prepare(\`INSERT INTO phone_keys (tenant_id,device_id,position,kind,value,label,
                                              target_type,target_id)
                     VALUES (1,1,2,'blf','','', 'user',12),
                            (1,1,3,'speed_dial','+12125550100','Head office','',NULL),
                            (1,1,4,'park_slot','71','','park_slot',NULL),
                            (1,1,9,'blf','1099','Long gone','',NULL)\`).run();`);
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // ------------------------------------------------------- the switch half ---

  test('a line with a handset publishes state a key can watch', () => {
    // Without a hint the subscription is refused and nothing says so.
    const plan = answer(
      run(`const { renderDialplan } = await import('./src/services/asterisk.js');
           process.stdout.write('@@' + renderDialplan(1));`),
    );
    assert.match(plan, /^exten => 1001,hint,PJSIP\/acme-1001/m);
    assert.match(plan, /^exten => 1002,hint,PJSIP\/acme-1002/m);
  });

  test('a line with no handset is given no hint at all', () => {
    // A hint naming nothing resolves, and reports the line permanently idle.
    // Every phone watching it would show that person free for ever, which is
    // worse than a key that is obviously dark.
    const plan = answer(
      run(`const { renderDialplan } = await import('./src/services/asterisk.js');
           process.stdout.write('@@' + renderDialplan(1));`),
    );
    assert.doesNotMatch(plan, /^exten => 1003,hint/m);
  });

  test('the hint names every handset on the line, not the first', () => {
    // A person with a desk phone and a softphone is one line ringing in two
    // places. Watching one of them shows them free while they are talking on
    // the other.
    const plan = answer(
      run(`const { db } = await import('./src/db/index.js');
           const { encrypt } = await import('./src/lib/secrets.js');
           db.prepare(\`INSERT INTO devices (tenant_id,extension_id,sip_username,sip_password,label,kind,
                                            codecs,transport,max_contacts,status)
                       VALUES (1,11,'acme-1001-soft',?,'Soft','softphone','ulaw','transport-udp',1,'active')\`)
             .run(encrypt('p'));
           const { renderDialplan } = await import('./src/services/asterisk.js');
           process.stdout.write('@@' + renderDialplan(1));`),
    );
    assert.match(plan, /^exten => 1001,hint,PJSIP\/acme-1001&PJSIP\/acme-1001-soft/m);
  });

  // -------------------------------------------------------- what is planned ---

  test('a key pointing at nothing is named rather than written', () => {
    const keys = json(
      `const { keysFor } = await import('./src/lib/phone-keys.js');
       process.stdout.write('@@' + JSON.stringify(keysFor(1)));`,
    );
    const dead = keys.find((k) => k.value === '1099');
    assert.ok(dead.missing, 'a key on a deleted extension was reported as fine');
    assert.match(dead.missing, /not on this account/);

    // And it does not reach the phone, because a key that subscribes to
    // nothing sits dark and looks like a switch that publishes nothing.
    const plan = json(
      `const { fullKeyPlan } = await import('./src/lib/phone-keys.js');
       process.stdout.write('@@' + JSON.stringify(fullKeyPlan(1)));`,
    );
    assert.ok(!plan.some((k) => k.value === '1099'));
  });

  test('a button nobody has set carries nothing', () => {
    // The orbit used to fill every position nobody had chosen, so a phone
    // with three keys set arrived with eight more it was never given --
    // labelled Park 71 to Park 78 -- and the editor showed rows reading
    // "Empty" with "Park orbit - Park 71" beside them, which is two different
    // answers to the same question on one line.
    //
    // Park keys still work; they are placed rather than assumed, which is
    // what position 4 in this fixture is.
    const plan = json(
      `const { fullKeyPlan } = await import('./src/lib/phone-keys.js');
       process.stdout.write('@@' + JSON.stringify(fullKeyPlan(1)));`,
    );
    const at = (n) => plan.find((k) => k.position === n);
    assert.equal(at(2).kind, 'blf');
    assert.equal(at(3).kind, 'speed_dial');
    assert.equal(at(4).kind, 'park_slot', 'a park key somebody placed should still be written');
    // Every position anybody chose, and not one more. 9 is the dead key,
    // dropped because it points at nothing.
    assert.deepEqual(plan.map((k) => k.position), [2, 3, 4]);
    // Nothing lands on key 1: that is the phone's own line.
    assert.ok(!plan.some((k) => k.position < 2));
    // And nothing is placed twice.
    assert.equal(new Set(plan.map((k) => k.position)).size, plan.length);
  });

  test('a blank label follows the person, and the editor can tell it is blank', () => {
    /**
     * The default name on a button is resolved when the file is built --
     * `key.label || row?.name || spec.label` -- so a key with no label of its
     * own follows a rename. That only holds while the row stays blank.
     *
     * The editor binds its label box to a label, and bound to the *resolved*
     * one it showed "Dana ..." in a field that was empty on the row. Pressing
     * Save then wrote that name down, and a later rename changed every screen
     * except the button on the desk -- the key had opted out of following her
     * without anybody choosing that. So the raw one is sent separately.
     */
    const key = json(
      `const { buttonsFor } = await import('./src/lib/phone-keys.js');
       process.stdout.write('@@' + JSON.stringify(buttonsFor(1).find((b) => b.position === 2)));`,
    );
    // What the phone will show...
    assert.equal(key.label, 'Dana "D" Whitfield & Co');
    // ...and what somebody typed, which is nothing.
    assert.equal(key.label_set, '', 'the editor cannot tell a resolved name from a typed one');

    // A label somebody did type comes back as itself, or the box would empty
    // itself every time the dialog is opened.
    const typed = json(
      `const { buttonsFor } = await import('./src/lib/phone-keys.js');
       process.stdout.write('@@' + JSON.stringify(buttonsFor(1).find((b) => b.position === 3)));`,
    );
    assert.equal(typed.label, 'Head office');
    assert.equal(typed.label_set, 'Head office');
  });

  test('and the editor shows it as empty, with nothing beside it', () => {
    // The row the report was about: "Empty" in the dropdown and "Park orbit -
    // Park 71" in the column next to it.
    const buttons = json(
      `const { buttonsFor } = await import('./src/lib/phone-keys.js');
       process.stdout.write('@@' + JSON.stringify(buttonsFor(1)));`,
    );
    const free = buttons.filter((b) => b.source === 'free');
    assert.ok(free.length, 'no free buttons at all');
    for (const b of free) {
      assert.equal(b.kind, '', `button ${b.position} is not empty`);
      assert.equal(b.label, '', `button ${b.position} carries a label nobody set`);
    }
    assert.equal(buttons.some((b) => b.source === 'orbit'), false);
  });

  // --------------------------------------------------------- what is written ---

  test('Yealink gets BLF for a colleague and speed dial for a number', () => {
    // Type 16 subscribes and lights; 13 dials and never does. A wall of the
    // wrong one is a wall that cannot tell you anything.
    const cfg = answer(
      run(`const { db } = await import('./src/db/index.js');
           const m = db.prepare("SELECT id FROM phone_models WHERE model LIKE 'T4x%'").get();
           db.prepare('UPDATE devices SET phone_model_id=? WHERE id=1').run(m.id);
           const { renderForDevice } = await import('./src/services/provisioning.js');
           process.stdout.write('@@' + renderForDevice(1).body);`),
    );
    assert.match(cfg, /^linekey\.2\.type = 16$/m);
    assert.match(cfg, /^linekey\.2\.value = 1002$/m);
    assert.match(cfg, /^linekey\.3\.type = 13$/m);
    assert.match(cfg, /^linekey\.4\.type = 16$/m, 'the park slot should be a BLF key too');
  });

  test('a colleague key carries the pickup code, so a flashing key answers', () => {
    // Without it, pressing a ringing key dials them back and the caller hears
    // two phones ring. `**` is what the dialplan renders directed pickup on.
    const cfg = answer(
      run(`const { renderForDevice } = await import('./src/services/provisioning.js');
           process.stdout.write('@@' + renderForDevice(1).body);`),
    );
    assert.match(cfg, /^linekey\.2\.extension = \*\*1002$/m);
    // Not on a parking slot: that is collected by dialling the slot, which is
    // what the key already does.
    assert.doesNotMatch(cfg, /^linekey\.4\.extension/m);
  });

  test('a label somebody typed cannot break the file it lands in', () => {
    // The key block is substituted raw -- it is several lines of settings, so
    // it cannot be escaped as a value -- and the label is the one part of it
    // a person writes. An unescaped quote in a Polycom attribute makes the
    // document unparseable, and a phone that cannot parse its config file
    // does not report an error: it ignores the file and boots on what it had,
    // which looks exactly like provisioning that never ran.
    const cfg = answer(
      run(`const { db } = await import('./src/db/index.js');
           const m = db.prepare("SELECT id FROM phone_models WHERE model LIKE 'VVX%'").get();
           db.prepare('UPDATE devices SET phone_model_id=? WHERE id=1').run(m.id);
           const { renderForDevice } = await import('./src/services/provisioning.js');
           process.stdout.write('@@' + renderForDevice(1).body);`),
    );
    assert.match(cfg, /attendant\.resourceList\.1\.label="Dana &quot;D&quot; Whitfield &amp; Co"/);

    const file = path.join(dir, 'poly.cfg');
    fs.writeFileSync(file, cfg);
    const parsed = execFileSync(
      'python3',
      ['-c', 'import sys,xml.dom.minidom as m; m.parse(sys.argv[1]); print("well-formed")', file],
      { encoding: 'utf8' },
    );
    assert.match(parsed, /well-formed/);
  });

  test('a park key is an orbit to Polycom, and a colleague is not', () => {
    // type="automata" is what makes pressing the key during a call park that
    // call. On a colleague's key it would park the call at them instead of
    // ringing them, which is not what the button says.
    const cfg = answer(
      run(`const { renderForDevice } = await import('./src/services/provisioning.js');
           process.stdout.write('@@' + renderForDevice(1).body);`),
    );
    assert.match(cfg, /attendant\.resourceList\.1\.type="normal"/);
    assert.match(cfg, /attendant\.resourceList\.2\.type="automata"/);
  });

  test('a speed dial is left out of a Polycom buddy list', () => {
    // A VVX watches everything in that list. A resource that publishes no
    // state sits dark, and a dark key reads as broken rather than as one that
    // was never going to light.
    const cfg = answer(
      run(`const { renderForDevice } = await import('./src/services/provisioning.js');
           process.stdout.write('@@' + renderForDevice(1).body);`),
    );
    assert.doesNotMatch(cfg, /attendant\.resourceList\.\d+\.address="sip:\+12125550100/);
  });
});
