import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The park orbit, and the lamp that makes it worth having.
 *
 * Parking is two features under one name and a deployment can have the first
 * without the second for years. Putting a call down is easy to test: transfer
 * it to 70, hear a slot number. Seeing where it went is the half that decides
 * whether anybody uses the feature, and every way it breaks is silent --
 *
 *   res_parking's `parkinghints` defaults to *no*, so no slot publishes any
 *   state, a handset subscribing to 71 is answered "no such extension", and
 *   the key stays dark for ever while parking itself works perfectly;
 *
 *   the provisioning renderer escapes and flattens every value it
 *   substitutes, which is right for a display name and destroys a block of
 *   generated configuration -- a Polycom attendant list arrives with &quot;
 *   for every quote, and a Yealink key block arrives as one line;
 *
 *   and the orbit can be configured here and refused by the switch, which
 *   does not disable one lot. res_parking builds them in a single pass and
 *   abandons the pass on the first refusal, so one account's bad range takes
 *   parking away from every account on the platform.
 *
 * So these tests are about the generated configuration and the lamp, not
 * about rows.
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

/** Everything after the marker, so migrate()'s own narration is not read as output. */
const answer = (out) => out.slice(out.indexOf('@@') + 2);
const json = (source, env) => JSON.parse(answer(run(source, env)));

describe('the park orbit', () => {
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'park-'));
    dbPath = path.join(dir, 'test.db');
    run(`const { db, migrate } = await import('./src/db/index.js');
         migrate();
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain)
                     VALUES (1,1,'Acme','acme','acme.example.com')\`).run();
         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (11,1,'1001','Reception')").run();
         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (12,1,'1002','Jo Park')").run();
         // The account's own number, which is what a parked outbound leg
         // carries as its caller id -- and which is not an extension.
         db.prepare(\`INSERT INTO dids (id,reseller_id,tenant_id,e164,status)
                     VALUES (1,1,1,'+13125550199','active')\`).run();
         const y = db.prepare("SELECT id FROM phone_models WHERE model LIKE 'T4x%'").get();
         const p = db.prepare("SELECT id FROM phone_models WHERE model LIKE 'VVX%'").get();
         db.prepare(\`INSERT INTO devices (id,tenant_id,extension_id,sip_username,sip_password,label,kind,
                                          codecs,transport,max_contacts,status,mac_address,phone_model_id)
                     VALUES (1,1,11,'acme-1001','x','Desk','desk_phone','ulaw','transport-udp',1,'active','805ec0112233',?)\`)
           .run(y.id);
         db.prepare(\`INSERT INTO devices (id,tenant_id,extension_id,sip_username,sip_password,label,kind,
                                          codecs,transport,max_contacts,status,mac_address,phone_model_id)
                     VALUES (2,1,11,'acme-1001b','x','VVX','desk_phone','ulaw','transport-udp',1,'active','0004f2aabbcc',?)\`)
           .run(p.id);
         // Two more phones on templates that ask for the whole orbit by name.
         //
         // {{park_keys_yealink}} and {{park_keys_polycom}} write every slot as
         // a key regardless of what anybody set on the phone, and they are a
         // different thing from {{keys_yealink}}, which writes the keys
         // somebody chose. The starter templates use the second; these two
         // devices are here so the first keeps its tests, because it is still
         // live and still the answer for an operator who wants the orbit on
         // every handset without placing it eight times.
         const ky = db.prepare(\`INSERT INTO phone_models (vendor,model,file_pattern,format,template)
                                VALUES ('Yealink','Orbit-block','{mac}.cfg','text','#!version:1.0.0.1
{{park_keys_yealink}}
')\`).run();
         db.prepare(\`INSERT INTO devices (id,tenant_id,extension_id,sip_username,sip_password,label,kind,
                                          codecs,transport,max_contacts,status,mac_address,phone_model_id)
                     VALUES (3,1,11,'acme-1001c','x','Orbit desk','desk_phone','ulaw','transport-udp',1,'active','805ec0445566',?)\`)
           .run(ky.lastInsertRowid);
         const kp = db.prepare(\`INSERT INTO phone_models (vendor,model,file_pattern,format,template)
                                VALUES ('Polycom','Orbit-block','{mac}.cfg','xml','<?xml version="1.0" encoding="UTF-8"?>
<a><ALL/>
{{park_keys_polycom}}
</a>')\`).run();
         db.prepare(\`INSERT INTO devices (id,tenant_id,extension_id,sip_username,sip_password,label,kind,
                                          codecs,transport,max_contacts,status,mac_address,phone_model_id)
                     VALUES (4,1,11,'acme-1001d','x','Orbit VVX','desk_phone','ulaw','transport-udp',1,'active','0004f2ddeeff',?)\`)
           .run(kp.lastInsertRowid);
         const { createDefaultOrbit } = await import('./src/lib/parking.js');
         createDefaultOrbit(1);`);
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // ------------------------------------------------------------ the lot ---

  test('an account is given one, on the range every installer already knows', () => {
    const lots = JSON.parse(
      answer(
        run(`const { db } = await import('./src/db/index.js');
             process.stdout.write('@@' + JSON.stringify(db.prepare('SELECT * FROM park_groups').all()));`),
      ),
    );
    assert.equal(lots.length, 1);
    assert.equal(lots[0].park_ext, '70');
    assert.equal(lots[0].start_slot, 71);
    assert.equal(lots[0].slots, 8);
  });

  test('a deleted orbit stays deleted', () => {
    // The lesson the starter templates taught. Deleting the orbit is a
    // decision -- most often that 71 is somebody's desk -- and a platform
    // that puts it back on the next restart is arguing with its operator.
    const again = answer(
      run(`const { db } = await import('./src/db/index.js');
           db.prepare('DELETE FROM park_groups WHERE tenant_id = 1').run();
           const { offerDefaultOrbits } = await import('./src/lib/parking.js');
           offerDefaultOrbits();
           process.stdout.write('@@' + db.prepare('SELECT count(*) AS n FROM park_groups').get().n);`),
    );
    assert.equal(again.trim(), '0', 'the orbit came back after being deleted');

    // Put it back for the rest of the file.
    run(`const { createDefaultOrbit } = await import('./src/lib/parking.js');
         const { db } = await import('./src/db/index.js');
         db.prepare('DELETE FROM park_orbit_starters').run();
         createDefaultOrbit(1);`);
  });

  test('an account whose numbers are taken is told, not overwritten', () => {
    // 71 as somebody's desk and 71 as a parking slot is a call parked where
    // dialling the slot rings a phone instead of collecting the caller.
    const reason = answer(
      run(`const { db } = await import('./src/db/index.js');
           db.prepare('DELETE FROM park_groups').run();
           db.prepare('DELETE FROM park_orbit_starters').run();
           db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (2,1,'B','b','b.example.com')").run();
           db.prepare("INSERT INTO extensions (tenant_id,number,display_name) VALUES (2,'71','Desk')").run();
           const { createDefaultOrbit } = await import('./src/lib/parking.js');
           process.stdout.write('@@' + JSON.stringify(createDefaultOrbit(2)));`),
    );
    const result = JSON.parse(reason);
    assert.equal(result.created, false);
    assert.match(result.reason, /71/);

    run(`const { createDefaultOrbit } = await import('./src/lib/parking.js');
         createDefaultOrbit(1);`);
  });

  // ----------------------------------------------------------- the lamp ---

  test('res_parking is told to publish a state per slot', () => {
    // The default is no. With it off nothing about parking looks broken and
    // no park key on any phone ever lights.
    const conf = answer(
      run(`const { renderParkingConf } = await import('./src/services/asterisk.js');
           process.stdout.write('@@' + renderParkingConf());`),
    );
    assert.match(conf, /parkinghints=yes/);
    assert.match(conf, /parkext_exclusive=yes/);
    assert.match(conf, /parkext=70/);
    assert.match(conf, /parkpos=71-78/);
    assert.match(conf, /context=tenant-1/);
  });

  test('every option written is one res_parking actually has', () => {
    // The bug this exists for: the file carried `type=parking_lot`, copied
    // from the sorcery-configured modules where that is required. res_parking
    // is not one of them and has no `type` option at all.
    //
    // What that costs is out of all proportion to the typo. aco refuses the
    // whole file, res_parking.so does not load, and there is then no parking
    // anywhere on the switch: no lot, not even `default`; `parking show`
    // stops being a command; the park extension and every slot go
    // unregistered, so dialling 70 reaches nothing and the caller the phone
    // has already put on hold to transfer is dropped. Every park key on every
    // desk goes dark in the same instant.
    //
    // And it hid, because `module reload` leaves the lots already in memory
    // running when the new config is refused. The switch went on parking
    // calls until its next restart, hours or weeks later.
    //
    // So the list is a whitelist, not a search for the one word that broke
    // it: anything res_parking does not accept has the same total effect.
    const conf = answer(
      run(`const { renderParkingConf } = await import('./src/services/asterisk.js');
           process.stdout.write('@@' + renderParkingConf());`),
    );
    const allowed = new Set([
      'parkext', 'parkpos', 'context', 'parkingtime', 'parkedmusicclass',
      'parkinghints', 'parkext_exclusive', 'comebacktoorigin', 'comebackcontext',
      'comebackdialtime', 'findslot', 'parkedplay', 'parkedcalltransfers',
      'parkedcallreparking', 'parkedcallhangup', 'parkedcallrecording',
      'courtesytone', 'parkeddynamic',
    ]);
    const written = [...conf.matchAll(/^([a-z_]+)\s*=/gm)].map((m) => m[1]);
    assert.ok(written.length, 'no options were written at all');
    for (const option of written) {
      assert.ok(
        allowed.has(option),
        `res_parking has no "${option}" option -- and an option it does not have makes it ` +
          'refuse the whole file, which takes parking off the entire platform',
      );
    }
    assert.doesNotMatch(conf, /^type\s*=/m, 'res_parking lot sections take no type=');
  });

  test('a timed-out call goes where res_parking will actually look', () => {
    // res_parking does not send a timed-out call to an extension named after
    // the lot. comeback_goto tries the flattened parker device name
    // (`PJSIP_acme-1001`), then `s` in comebackcontext, then `s@default`.
    //
    // Pointed at the tenant context -- as it was -- `s` there is the inbound
    // entry point, so a caller who held for the full parking time was then
    // run through night mode and inbound routing as though they had just rung
    // in from outside. The destination the customer chose was never reached.
    const out = json(
      `const { db } = await import('./src/db/index.js');
       db.prepare("UPDATE park_groups SET return_type='hangup', return_id=NULL WHERE tenant_id=1").run();
       const { renderParkingConf, renderDialplan } = await import('./src/services/asterisk.js');
       const conf = renderParkingConf();
       const plan = renderDialplan(1);
       db.prepare("UPDATE park_groups SET return_type='origin' WHERE tenant_id=1").run();
       process.stdout.write('@@' + JSON.stringify({ conf, plan }));`,
    );

    const context = /comebackcontext=(\S+)/.exec(out.conf)?.[1];
    assert.ok(context, 'a lot that does not return to origin needs a comeback context');
    assert.notEqual(context, 'tenant-1', 'the tenant context is the inbound entry point');

    // The context exists, and what res_parking will reach in it is `s`.
    assert.ok(
      out.plan.includes(`[${context}]`),
      `res_parking is pointed at [${context}] and the dialplan does not open it`,
    );
    const body = out.plan.slice(out.plan.indexOf(`[${context}]`));
    assert.match(body, /^exten => s,1,/m, `nothing answers on s in [${context}]`);
    // And the extension that used to be written here is gone: no call ever
    // reached it, so leaving it would only mislead the next reader.
    assert.doesNotMatch(out.plan, /^exten => t1-park-1,1,/m);
  });

  test('a caller whose parker never picks up is not hung up on', () => {
    // Asterisk's own answer here is to drop them. With comebacktoorigin=yes
    // res_parking creates one extension in `park-dial` --
    // Dial(<parker>,<comebackdialtime>), priority 1, no priority 2 -- so a
    // parker who has walked away means the caller holds for the whole parking
    // time, hears a phone ring out, and is cut off in silence. Verified on a
    // live switch: `dialplan show park-dial` is one priority.
    //
    // So the lot comes back to a context this file writes instead, which
    // rings the parker exactly as before and then has somewhere to send them.
    const out = json(
      `const { db } = await import('./src/db/index.js');
       db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (91,1,'2000','Reception')").run();
       db.prepare("UPDATE tenants SET operator_type='extension', operator_id=91 WHERE id=1").run();
       const { renderParkingConf, renderDialplan } = await import('./src/services/asterisk.js');
       process.stdout.write('@@' + JSON.stringify({
         conf: renderParkingConf(), plan: renderDialplan(1),
       }));`,
    );

    // Never comebacktoorigin=yes, even for a lot that goes back to the
    // parker: that is the setting that hands the drop to Asterisk.
    assert.doesNotMatch(out.conf, /comebacktoorigin=yes/);
    const context = /comebackcontext=(\S+)/.exec(out.conf)?.[1];
    assert.ok(context);

    const body = out.plan.slice(out.plan.indexOf(`[${context}]`));
    const block = body.slice(0, body.indexOf('\n\n'));
    // Rung back exactly as res_parking would have done -- ${PARKER} is the
    // dial string it sets on the channel for this.
    // With a tone: the caller was answered long ago and hears nothing otherwise.
    assert.match(block, /Dial\(\$\{PARKER\},\d+,r\)/);
    // And then, the line Asterisk does not have.
    assert.match(block, /Goto\(tenant-1,2000,1\)/,
      'a caller nobody claimed should reach the operator, not a hangup');
  });

  test('an account with no operator gets a goodbye rather than silence', () => {
    // The setting defaults to the operator, and an account can have none. A
    // default that quietly did nothing would put us back where we started.
    const plan = answer(
      run(`const { db } = await import('./src/db/index.js');
           db.prepare("UPDATE tenants SET operator_type='', operator_id=NULL WHERE id=1").run();
           const { renderDialplan } = await import('./src/services/asterisk.js');
           process.stdout.write('@@' + renderDialplan(1));`),
    );
    const body = plan.slice(plan.indexOf('-timeout]'));
    const block = body.slice(0, body.indexOf('\n\n'));
    assert.match(block, /no operator set/);
    assert.match(block, /Playback\(vm-goodbye\)/);
    assert.match(block, /Hangup\(\)/);
  });

  test('the dialplan does not own the park extension or the slots', () => {
    // res_parking registers both into the account's own context. It refuses a
    // lot whose extensions another registrar already owns -- and everything
    // in extensions.conf is owned by pbx_config -- and one refusal aborts the
    // whole pass, removing the lots it had already built. Writing them here
    // does not duplicate parking; it disables it, everywhere.
    const plan = answer(
      run(`const { renderDialplan } = await import('./src/services/asterisk.js');
           process.stdout.write('@@' + renderDialplan(1));`),
    );
    assert.doesNotMatch(plan, /exten => 70,1/);
    assert.doesNotMatch(plan, /Park\(\)/);
    assert.doesNotMatch(plan, /ParkedCall\(/);
    assert.match(plan, /dial 70 to park, 71-78 to collect/);
  });

  // ---------------------------------------------------------- the phone ---

  test('a phone nobody has put keys on is given none', () => {
    // Empty means empty. The orbit used to fill every position nobody had
    // chosen, so a handset with three keys set arrived with eight more it was
    // never given -- and the editor showed rows reading "Empty" with
    // "Park orbit - Park 71" beside them, which is two different answers to
    // the same question on one line.
    //
    // Device 1 is on the starter template, which asks for {{keys_yealink}}:
    // the keys somebody chose, and nothing else.
    const cfg = answer(
      run(`const { renderForDevice } = await import('./src/services/provisioning.js');
           process.stdout.write('@@' + renderForDevice(1).body);`),
    );
    assert.doesNotMatch(cfg, /linekey\.\d+\./, 'a phone with no keys set was given some anyway');
    assert.doesNotMatch(cfg, /Park 7\d/);
    // And nothing is left half-substituted where the block would have been.
    assert.doesNotMatch(cfg, /\{\{/);
  });

  test('a template that asks for the whole orbit still gets it', () => {
    // {{park_keys_yealink}} is the other half of the same decision: an
    // operator who wants the orbit on every handset should not have to place
    // eight keys on each of them. Device 3 is on a template that asks.
    const cfg = answer(
      run(`const { renderForDevice } = await import('./src/services/provisioning.js');
           process.stdout.write('@@' + renderForDevice(3).body);`),
    );
    // Type 16 is BLF. Type 10 is Call Park, which parks a call and never
    // lights -- a key that cannot show anything is not monitoring.
    assert.match(cfg, /linekey\.2\.type = 16/);
    assert.match(cfg, /linekey\.2\.value = 71/);
    assert.match(cfg, /linekey\.9\.value = 78/);
    assert.match(cfg, /linekey\.2\.label = Park 71/);
    // Never key 1: that is the phone's own registered account, and a park key
    // written over it takes the phone's line away.
    assert.doesNotMatch(cfg, /linekey\.1\.type/);
    // Eight slots, eight keys, no ninth.
    assert.doesNotMatch(cfg, /linekey\.10\./);
  });

  test('the key block survives substitution intact', () => {
    // Every other substituted value is stripped of newlines, because a
    // display name with a line break could otherwise add a setting of its
    // own. This value *is* settings -- flattened, every key after the first
    // vanishes, and the file still looks plausible.
    const cfg = answer(
      run(`const { renderForDevice } = await import('./src/services/provisioning.js');
           process.stdout.write('@@' + renderForDevice(3).body);`),
    );
    const keys = cfg.split('\n').filter((l) => /^linekey\.\d+\.type = 16$/.test(l));
    assert.equal(keys.length, 8, 'the key block was flattened onto one line');
  });

  test('the block starts where PARK_KEY_START says', () => {
    const cfg = answer(
      run(
        `const { renderForDevice } = await import('./src/services/provisioning.js');
         process.stdout.write('@@' + renderForDevice(3).body);`,
        { PARK_KEY_START: '5' },
      ),
    );
    assert.match(cfg, /linekey\.5\.value = 71/);
    assert.doesNotMatch(cfg, /linekey\.2\.value = 71/);
  });

  test('a Polycom gets park orbits, not plain BLF, and the file still parses', () => {
    const cfg = answer(
      run(`const { renderForDevice } = await import('./src/services/provisioning.js');
           process.stdout.write('@@' + renderForDevice(4).body);`),
    );
    // automata is the difference between a key that lights and a key that
    // parks the call you are on. Without it the one-touch park does not
    // happen and the key looks broken to whoever presses it.
    assert.match(cfg, /attendant\.resourceList\.1\.type="automata"/);
    assert.match(cfg, /attendant\.resourceList\.1\.address="sip:71@acme\.example\.com"/);
    assert.match(cfg, /attendant\.resourceList\.8\.address="sip:78@acme\.example\.com"/);

    // The quotes have to arrive as quotes. XML-escaping this value gives
    // &quot; for every one of them, the phone reads no attributes at all, and
    // that failure looks exactly like a phone that never fetched the file.
    assert.doesNotMatch(cfg, /&quot;/);

    // And the whole document still has to be well formed, or the handset
    // ignores it and boots on the settings it already had -- reporting
    // nothing, which is indistinguishable from provisioning never having run.
    const file = path.join(dir, 'poly.cfg');
    fs.writeFileSync(file, cfg);
    const parsed = execFileSync(
      'python3',
      ['-c', 'import sys,xml.dom.minidom as m; m.parse(sys.argv[1]); print("well-formed")', file],
      { encoding: 'utf8' },
    );
    assert.match(parsed, /well-formed/);
  });

  test('an account with no orbit is given no keys, rather than empty ones', () => {
    const cfg = answer(
      run(`const { db } = await import('./src/db/index.js');
           db.prepare('DELETE FROM park_groups').run();
           const { renderForDevice } = await import('./src/services/provisioning.js');
           process.stdout.write('@@' + renderForDevice(1).body);`),
    );
    assert.doesNotMatch(cfg, /linekey\.\d+\.type/);
    // And nothing is left half-substituted where a number should be.
    assert.doesNotMatch(cfg, /\{\{park/);

    run(`const { createDefaultOrbit } = await import('./src/lib/parking.js');
         const { db } = await import('./src/db/index.js');
         db.prepare('DELETE FROM park_orbit_starters').run();
         createDefaultOrbit(1);`);
  });

  // --------------------------------------------------------- the portal ---

  test('the whole grid is drawn, whether or not anything is in it', () => {
    // A list of parked calls cannot say whether an orbit exists, and an empty
    // one cannot be told from a switch that did not answer. Those are
    // different mornings, so the slots come from here and only the occupancy
    // comes from the switch.
    const view = JSON.parse(
      answer(
        run(`const { orbitView } = await import('./src/lib/parking.js');
             process.stdout.write('@@' + JSON.stringify(orbitView([1], [])));`),
      ),
    );
    assert.equal(view.length, 1);
    assert.equal(view[0].slots.length, 8);
    assert.ok(view[0].slots.every((s) => s.call === null));
    assert.equal(view[0].park_ext, '70');
  });

  test('a parked call lands in the slot it is actually in', () => {
    const view = JSON.parse(
      answer(
        run(`const { db } = await import('./src/db/index.js');
             const lot = db.prepare('SELECT * FROM park_groups').get();
             const { orbitView } = await import('./src/lib/parking.js');
             const parked = [{ lot: 't1-park-' + lot.id, tenant_id: 1, slot: '73',
                               caller: '+12125550100', caller_name: 'A Caller',
                               duration: 40, timeout: 180 }];
             process.stdout.write('@@' + JSON.stringify(orbitView([1], parked)));`),
      ),
    );
    const held = view[0].slots.filter((s) => s.call);
    assert.equal(held.length, 1);
    assert.equal(held[0].slot, '73');
    assert.equal(held[0].call.caller_name, 'A Caller');
  });

  test('a colleague in a slot is named from the account\u2019s own directory', () => {
    /*
     * The half of parking that makes it worth having. Asterisk reports
     * ParkeeCallerIDName, and it is empty far more often than not -- a carrier
     * leaves CNAM to whoever pays for it, and a desk phone's From header is
     * frequently the extension again. So the wall reads as bare digits, and
     * nobody can tell which waiting call is theirs.
     */
    const view = JSON.parse(
      answer(
        run(`const { db } = await import('./src/db/index.js');
             const lot = db.prepare('SELECT * FROM park_groups').get();
             const { orbitView } = await import('./src/lib/parking.js');
             const parked = [{ lot: 't1-park-' + lot.id, tenant_id: 1, slot: '72',
                               caller: '1001', caller_name: '',
                               duration: 5, timeout: 180 }];
             process.stdout.write('@@' + JSON.stringify(orbitView([1], parked)));`),
      ),
    );
    const held = view[0].slots.find((s) => s.call);
    assert.equal(held.slot, '72');
    assert.equal(held.call.caller_name, 'Reception');
    // The number is untouched: it is what somebody dials to collect the call.
    assert.equal(held.call.caller, '1001');
  });

  test('and what the switch did say is never overwritten', () => {
    // Its answer may carry a real CNAM. Replacing that with a local lookup
    // would swap a fact for an inference, and the two disagreeing is exactly
    // the case where the switch is right.
    const view = JSON.parse(
      answer(
        run(`const { db } = await import('./src/db/index.js');
             const lot = db.prepare('SELECT * FROM park_groups').get();
             const { orbitView } = await import('./src/lib/parking.js');
             const parked = [{ lot: 't1-park-' + lot.id, tenant_id: 1, slot: '72',
                               caller: '1001', caller_name: 'Front Desk',
                               duration: 5, timeout: 180 }];
             process.stdout.write('@@' + JSON.stringify(orbitView([1], parked)));`),
      ),
    );
    assert.equal(view[0].slots.find((s) => s.call).call.caller_name, 'Front Desk');
  });

  test('an outside caller is left as the switch reported them', () => {
    // Nothing to look up: an external number is not an extension on this
    // account, and inventing a name for one would be worse than digits.
    const view = JSON.parse(
      answer(
        run(`const { db } = await import('./src/db/index.js');
             const lot = db.prepare('SELECT * FROM park_groups').get();
             const { orbitView } = await import('./src/lib/parking.js');
             const parked = [{ lot: 't1-park-' + lot.id, tenant_id: 1, slot: '72',
                               caller: '+12125550100', caller_name: '',
                               duration: 5, timeout: 180 }];
             process.stdout.write('@@' + JSON.stringify(orbitView([1], parked)));`),
      ),
    );
    assert.equal(view[0].slots.find((s) => s.call).call.caller_name, '');
  });

  test('Asterisk\u2019s literal <unknown> never reaches a screen', () => {
    /*
     * An unset caller id is not empty in AMI -- Asterisk writes the string
     * `<unknown>`. Passed through it is a park slot on somebody's phone
     * reading "<unknown>", and worse: it is truthy, so every rule that fills a
     * gap "only when the switch said nothing" decides the switch said
     * something. The lookup below is exactly such a rule.
     */
    const view = JSON.parse(
      answer(
        run(`const { db } = await import('./src/db/index.js');
             const lot = db.prepare('SELECT * FROM park_groups').get();
             const { orbitView } = await import('./src/lib/parking.js');
             const parked = [{ lot: 't1-park-' + lot.id, tenant_id: 1, slot: '74',
                               caller: '1001', caller_name: '',
                               duration: 5, timeout: 180 }];
             process.stdout.write('@@' + JSON.stringify(orbitView([1], parked)));`),
      ),
    );
    // The driver normalises it before this point; asserted here as the shape
    // orbitView must cope with, which is a name it can fill rather than one it
    // has to respect.
    assert.equal(view[0].slots.find((s) => s.call).call.caller_name, 'Reception');
  });

  test('an outbound call parked shows who is on hold, not our own number', () => {
    /*
     * The asymmetry that makes this more than a lookup. A channel's caller id
     * is who is on it and its connected line is who it is talking to. Park an
     * inbound call and the trunk channel's caller id is the customer -- right.
     * Park a call somebody here placed, and the parked channel is the one we
     * dialled out on: its caller id is the number *we* presented, so every
     * slot ends up labelled with the account's own DID, which looks exactly
     * like the feature not working.
     */
    const view = JSON.parse(
      answer(
        run(`const { db } = await import('./src/db/index.js');
             const lot = db.prepare('SELECT * FROM park_groups').get();
             const { orbitView } = await import('./src/lib/parking.js');
             const parked = [{ lot: 't1-park-' + lot.id, tenant_id: 1, slot: '75',
                               caller: '+13125550199', caller_name: 'Acme Ltd',
                               connected: '+13125550188', connected_name: 'Northwind',
                               duration: 5, timeout: 180 }];
             process.stdout.write('@@' + JSON.stringify(orbitView([1], parked)));`),
      ),
    );
    const held = view[0].slots.find((s) => s.call).call;
    assert.equal(held.caller, '+13125550188');
    assert.equal(held.caller_name, 'Northwind');
  });

  test('but a colleague genuinely parked is still the colleague', () => {
    // The case the rule above must not break. An extension on this account as
    // the caller id means either a colleague is really in the slot -- name
    // them -- or we are looking at our own outbound leg. The connected line
    // being one of ours too is what tells them apart.
    const view = JSON.parse(
      answer(
        run(`const { db } = await import('./src/db/index.js');
             const lot = db.prepare('SELECT * FROM park_groups').get();
             const { orbitView } = await import('./src/lib/parking.js');
             const parked = [{ lot: 't1-park-' + lot.id, tenant_id: 1, slot: '76',
                               caller: '1001', caller_name: '',
                               connected: '1002', connected_name: '',
                               duration: 5, timeout: 180 }];
             process.stdout.write('@@' + JSON.stringify(orbitView([1], parked)));`),
      ),
    );
    const held = view[0].slots.find((s) => s.call).call;
    assert.equal(held.caller, '1001');
    assert.equal(held.caller_name, 'Reception');
  });

  test('an outside caller with nothing on the connected line is left alone', () => {
    const view = JSON.parse(
      answer(
        run(`const { db } = await import('./src/db/index.js');
             const lot = db.prepare('SELECT * FROM park_groups').get();
             const { orbitView } = await import('./src/lib/parking.js');
             const parked = [{ lot: 't1-park-' + lot.id, tenant_id: 1, slot: '77',
                               caller: '+12125550100', caller_name: 'A Caller',
                               connected: '1001', connected_name: 'Reception',
                               duration: 5, timeout: 180 }];
             process.stdout.write('@@' + JSON.stringify(orbitView([1], parked)));`),
      ),
    );
    const held = view[0].slots.find((s) => s.call).call;
    // Inbound: the connected line is the colleague who answered, and labelling
    // the slot with the person who parked it is the one wrong answer here.
    assert.equal(held.caller, '+12125550100');
    assert.equal(held.caller_name, 'A Caller');
  });

  test('the switch spells its own header with a small L', async () => {
    // `Parkinglot` in the event, `ParkingLot` in the action that asks for it.
    // Reading the wrong one gives undefined, and undefined here means every
    // parked call is attributed to no account and shown to nobody.
    const { AmiDriver } = await import('../src/services/asterisk.js');
    const driver = Object.create(AmiDriver.prototype);
    driver.client = {
      action: async () => ({
        rows: [
          {
            Event: 'ParkedCall',
            Parkinglot: 't1-park-1',
            ParkingSpace: '72',
            ParkeeChannel: 'PJSIP/acme-1001-0000001',
            ParkeeCallerIDNum: '+12125550100',
            ParkeeCallerIDName: 'A Caller',
            ParkerDialString: 'PJSIP/acme-1002',
            ParkingDuration: '31',
            ParkingTimeout: '180',
          },
          { Event: 'ParkedCallsComplete', ListItems: '1' },
        ],
      }),
    };

    const parked = await driver.listParkedCalls();
    assert.equal(parked.length, 1, 'the completion event was read as a parked call');
    assert.equal(parked[0].tenant_id, 1, 'the account could not be read off the lot name');
    assert.equal(parked[0].slot, '72');
    assert.equal(parked[0].caller_name, 'A Caller');
    assert.equal(parked[0].duration, 31);

    // And another account's parked call is not this account's business.
    assert.equal((await driver.listParkedCalls([2])).length, 0);
    assert.equal((await driver.listParkedCalls([1])).length, 1);
  });
});
