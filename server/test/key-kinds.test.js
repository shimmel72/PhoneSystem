import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Everything a programmable key can be.
 *
 * Twenty buttons beside the screen, and on every phone system anybody has used
 * they are where the work happens: the receptionist's wall of lamps, the
 * warehouse page button, the key somebody presses to put a call in a slot and
 * shout down the corridor.
 *
 * The failure this file exists to prevent is the quiet one. A key is three
 * separate things that have to agree -- what the phone dials, what the
 * dialplan answers on, and what the switch publishes a lamp for -- and they
 * are written in three different files, hundreds of lines apart. Get one wrong
 * and the key does not error: it sits on somebody's desk doing nothing, which
 * reads as a broken phone and sends whoever investigates to the wrong place
 * entirely.
 *
 * So the test that matters most is the boring one at the bottom: for every
 * kind of key, the digits it sends are an extension the generated dialplan
 * actually answers on.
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

/** One key, resolved as the renderer would resolve it on device 1. */
const resolve = (key) =>
  json(
    `const { resolveKey } = await import('./src/lib/key-kinds.js');
     process.stdout.write('@@' + JSON.stringify(
       resolveKey(${JSON.stringify(key)}, { tenantId: 1, ownExtension: '1001' })));`,
  );

describe('what a key can be', () => {
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keykinds-'));
    dbPath = path.join(dir, 'test.db');
    run(`const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const { encrypt } = await import('./src/lib/secrets.js');
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain)
                     VALUES (1,1,'Acme','acme','acme.example.com'),
                            (2,1,'Other','other','other.example.com')\`).run();

         for (const [id, tenant, num, name] of [[11,1,'1001','Dana'],[12,1,'1002','Sam'],
                                                [13,1,'1003','No handset'],[21,2,'2001','Elsewhere']]) {
           db.prepare('INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (?,?,?,?)')
             .run(id, tenant, num, name);
         }
         // 1003 deliberately has no handset: a line nothing registers on
         // publishes no state, so a lamp watching it would report that person
         // idle for ever.
         for (const [id, ext] of [[1, 11], [2, 12]]) {
           db.prepare(\`INSERT INTO devices (id,tenant_id,extension_id,sip_username,sip_password,label,
                                            kind,codecs,transport,max_contacts,status)
                       VALUES (?,1,?,?,?,'Desk','desk_phone','ulaw','transport-udp',1,'active')\`)
             .run(id, ext, 'acme-100' + id, encrypt('p'));
         }

         db.prepare(\`INSERT INTO ring_groups (id,tenant_id,name,number,members)
                     VALUES (1,1,'Sales','600','["1001","1002"]')\`).run();
         db.prepare(\`INSERT INTO queues (id,tenant_id,name,number,status)
                     VALUES (1,1,'Support','700','active')\`).run();
         db.prepare('INSERT INTO queue_members (queue_id,extension_id,position) VALUES (1,11,1)').run();
         db.prepare(\`INSERT INTO ivrs (id,tenant_id,name,number) VALUES (1,1,'Main menu','800')\`).run();
         db.prepare(\`INSERT INTO paging_groups (id,tenant_id,name,number,members)
                     VALUES (1,1,'Warehouse','900','["1001"]')\`).run();
         db.prepare(\`INSERT INTO pickup_groups (id,tenant_id,name,number,members)
                     VALUES (1,1,'Front desk','1','["1001","1002"]')\`).run();
         const { createDefaultOrbit } = await import('./src/lib/parking.js');
         createDefaultOrbit(1);`);
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // ------------------------------------------------------------- pointing ---

  test('a key points at a thing, so a renumber follows it', () => {
    // The number is derived at render time rather than stored. A key that had
    // saved "600" would go on dialling 600 after somebody renumbered the
    // group, which is a button that reaches whatever took that number next.
    const before = resolve({ kind: 'speed_dial', target_type: 'ring_group', target_id: 1 });
    assert.equal(before.dial, '600');

    const after = json(
      `const { db } = await import('./src/db/index.js');
       db.prepare("UPDATE ring_groups SET number='601' WHERE id=1").run();
       const { resolveKey } = await import('./src/lib/key-kinds.js');
       const out = resolveKey({ kind: 'speed_dial', target_type: 'ring_group', target_id: 1 },
                              { tenantId: 1 });
       db.prepare("UPDATE ring_groups SET number='600' WHERE id=1").run();
       process.stdout.write('@@' + JSON.stringify(out));`,
    );
    assert.equal(after.dial, '601');
  });

  test('a key pointing at something deleted says so rather than going dark', () => {
    const gone = resolve({ kind: 'blf', target_type: 'user', target_id: 999 });
    assert.ok(gone.missing, 'a key on a deleted line was reported as fine');
    assert.match(gone.missing, /gone/);
  });

  test('a lamp on a line with no handset is refused', () => {
    // The switch deliberately publishes no hint for a line nothing registers
    // on, because a hint naming nothing reports that person idle for ever --
    // worse than a key that is obviously dead.
    const dark = resolve({ kind: 'blf', target_type: 'user', target_id: 13 });
    assert.match(dark.missing, /no handset/);
  });

  test('a speed dial to something off the account is still allowed', () => {
    // The head office, a mobile, a supplier. Typed digits, no pointer.
    const typed = resolve({ kind: 'speed_dial', value: '+12125550100' });
    assert.equal(typed.missing, null);
    assert.equal(typed.dial, '+12125550100');
  });

  // ------------------------------------------------------ what each one does ---

  test('watching and calling are different keys, and differ by one field', () => {
    // A busy key answers a flashing colleague's call; a remote line always
    // calls them. Both light. The difference is the pickup code, which is the
    // whole behaviour on the desk.
    const blf = resolve({ kind: 'blf', target_type: 'user', target_id: 12 });
    const line = resolve({ kind: 'remote_line', target_type: 'user', target_id: 12 });

    assert.equal(blf.watch, '1002');
    assert.equal(blf.pickup, '**1002');
    assert.equal(line.watch, '1002');
    assert.equal(line.pickup, null);
  });

  test("a mailbox watch is a mailbox, not the desk", () => {
    // Dialling the extension rings their phone, which is the opposite of what
    // somebody watching a mailbox wants.
    const box = resolve({ kind: 'voicemail_watch', target_type: 'user', target_id: 12 });
    assert.equal(box.mailbox, '1002');
    assert.equal(box.dial, '*981002');
    assert.equal(box.yealink_only, true);
  });

  test('a sign-in key is per person, because a lamp cannot be anonymous', () => {
    // `*47600` typed on a keypad toggles whoever dialled it. A hint is a
    // static line in the dialplan and cannot say "the caller", so the key
    // dials and watches the per-person form.
    const mine = resolve({ kind: 'hunt_toggle', target_type: 'ring_group', target_id: 1 });
    assert.equal(mine.dial, '*47600*1001');
    assert.equal(mine.device, 'Custom:hunt-1-600-1001');

    const shared = json(
      `const { resolveKey } = await import('./src/lib/key-kinds.js');
       process.stdout.write('@@' + JSON.stringify(resolveKey(
         { kind: 'hunt_toggle', target_type: 'ring_group', target_id: 1 }, { tenantId: 1 })));`,
    );
    assert.match(shared.missing, /no line/);
  });

  test('the park orbit is what a park key can point at', () => {
    const slot = resolve({ kind: 'park_slot', target_type: 'park_slot', target_id: 71 });
    assert.equal(slot.dial, '71');
    assert.equal(slot.device, 'park:71@Parking');
    assert.equal(slot.park, true);
  });

  test('a night key that would change nothing says so, and is still written', () => {
    // The one kind that can be perfectly wired and do nothing. With no
    // after-hours destination the key toggles the account closed, the lamp
    // lights, and every call carries on to wherever it normally goes --
    // somebody locks up, presses it, sees the light, and leaves.
    //
    // So it is a note and not a `missing`: reporting it broken would drop a
    // working lamp from the phone, and reporting nothing is the silent
    // failure this file exists for.
    const unset = resolve({ kind: 'night_mode' });
    assert.equal(unset.missing, null);
    assert.equal(unset.dial, '*28');
    assert.equal(unset.profile, null);
    assert.match(unset.note, /no after-hours destination/);

    const set = json(
      `const { db } = await import('./src/db/index.js');
       db.prepare("UPDATE tenants SET after_hours_type='ring_group', after_hours_id=1 WHERE id=1").run();
       const { resolveKey } = await import('./src/lib/key-kinds.js');
       const out = resolveKey({ kind: 'night_mode' }, { tenantId: 1, ownExtension: '1001' });
       db.prepare("UPDATE tenants SET after_hours_type='', after_hours_id=NULL WHERE id=1").run();
       process.stdout.write('@@' + JSON.stringify(out));`,
    );
    assert.equal(set.note, null);
    assert.match(set.profile, /Sales/);
  });

  // ------------------------------------------------- the codes actually exist ---

  test('every code a key dials is answered by the generated dialplan', () => {
    // The test this file is for. What the phone sends, what the dialplan
    // answers on, and what the switch publishes a lamp for are written in
    // three files hundreds of lines apart, and a mismatch is not an error --
    // it is a button that does nothing.
    const out = json(
      `const { resolveKey } = await import('./src/lib/key-kinds.js');
       const { renderDialplan, renderParkingConf } = await import('./src/services/asterisk.js');
       const keys = [
         { kind: 'pickup_user', target_type: 'user', target_id: 12 },
         { kind: 'pickup_group', target_type: 'pickup_group', target_id: 1 },
         { kind: 'pickup_any_group' },
         { kind: 'pickup_company' },
         { kind: 'hunt_toggle', target_type: 'ring_group', target_id: 1 },
         { kind: 'queue_toggle', target_type: 'queue', target_id: 1 },
         { kind: 'night_mode' },
         { kind: 'park' },
         { kind: 'park_slot', target_type: 'park_slot', target_id: 71 },
         { kind: 'page_answer', target_type: 'page_group', target_id: 1 },
         { kind: 'voicemail_watch', target_type: 'user', target_id: 12 },
       ];
       const plan = renderDialplan(1);
       const answers = new Set(
         plan.split('\\n')
           .map((l) => /^exten => ([^,]+),/.exec(l)?.[1])
           .filter(Boolean),
       );
       // Half the dialplan answers on patterns rather than literal numbers,
       // so a check that only compared strings would call a working key
       // broken -- and the next person would 'fix' it by making the key dial
       // something the switch does not answer. Asterisk's pattern language,
       // as much of it as this dialplan uses.
       const asRegex = (pattern) =>
         new RegExp(
           '^' +
             pattern.slice(1).replace(/\\[[^\\]]*\\]|./g, (c) => {
               if (c[0] === '[') return c.replace(/[a-z]/g, '');
               if (c === 'X') return '[0-9]';
               if (c === 'Z') return '[1-9]';
               if (c === 'N') return '[2-9]';
               if (c === '.') return '.+';
               if (c === '!') return '.*';
               if (c === '-') return '';
               return c.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&');
             }) +
             '$',
         );
       const patterns = [...answers].filter((e) => e.startsWith('_')).map(asRegex);
       const answered = (dial) =>
         answers.has(dial) || patterns.some((re) => re.test(dial));
       // Parking is the exception, and deliberately so: res_parking registers
       // the park extension and every slot itself, and a dialplan line for
       // them would be a duplicate that makes res_parking refuse the whole
       // lot. So the park keys are checked against res_parking.conf, which is
       // where those numbers really live.
       const parking = renderParkingConf();
       for (const m of parking.matchAll(/^parkext=(\\S+)/gm)) answers.add(m[1]);
       for (const m of parking.matchAll(/^parkpos=(\\d+)-(\\d+)/gm)) {
         for (let n = Number(m[1]); n <= Number(m[2]); n++) answers.add(String(n));
       }
       const out = keys.map((k) => {
         const r = resolveKey(k, { tenantId: 1, ownExtension: '1001' });
         return { kind: k.kind, dial: r.dial, answered: answered(r.dial), missing: r.missing };
       });
       // A check that says yes to everything says nothing. These are codes
       // this system does not implement, and if the matcher ever calls one of
       // them answered then the assertions above have stopped testing
       // anything and the next broken key sails through.
       out.push({ kind: 'a code nothing implements', dial: '*29', answered: !answered('*29'), missing: null });
       out.push({ kind: 'a mistyped feature code', dial: '*4', answered: !answered('*4'), missing: null });
       process.stdout.write('@@' + JSON.stringify(out));`,
    );

    for (const key of out) {
      assert.equal(key.missing, null, `${key.kind}: ${key.missing}`);
      assert.ok(key.dial, `${key.kind} dials nothing`);
      assert.ok(
        key.answered,
        `a "${key.kind}" key sends ${key.dial} and the dialplan has no extension for it`,
      );
    }
  });

  test('and every lamp has a hint to subscribe to', () => {
    // The other half. A key that watches something the switch publishes no
    // hint for subscribes, is refused, and sits dark for ever -- and nothing
    // anywhere logs the refusal.
    const out = json(
      `const { resolveKey } = await import('./src/lib/key-kinds.js');
       const { renderDialplan } = await import('./src/services/asterisk.js');
       const keys = [
         { kind: 'blf', target_type: 'user', target_id: 12 },
         { kind: 'remote_line', target_type: 'user', target_id: 12 },
         { kind: 'hunt_toggle', target_type: 'ring_group', target_id: 1 },
         { kind: 'queue_toggle', target_type: 'queue', target_id: 1 },
         { kind: 'night_mode' },
       ];
       const hints = new Set(
         renderDialplan(1).split('\\n')
           .map((l) => /^exten => ([^,]+),hint,/.exec(l)?.[1])
           .filter(Boolean),
       );
       process.stdout.write('@@' + JSON.stringify(keys.map((k) => {
         const r = resolveKey(k, { tenantId: 1, ownExtension: '1001' });
         return { kind: k.kind, watch: r.watch, hinted: hints.has(r.watch) };
       })));`,
    );
    for (const key of out) {
      assert.ok(key.watch, `${key.kind} claims a lamp and watches nothing`);
      assert.ok(key.hinted, `a "${key.kind}" key watches ${key.watch} and nothing publishes it`);
    }
  });

  // --------------------------------------------------------------- vendors ---

  test('Yealink: a lamp is type 16, a dial is 13, a mailbox is 12', () => {
    // The three type numbers this project has verified against real handsets.
    // The rest of Yealink's table differs between the T4 and T5 families, and
    // a key written with the wrong number does not fail -- it quietly does
    // something else on somebody's desk.
    const cfg = answer(
      run(`const { keysYealink } = await import('./src/lib/phone-keys.js');
           const { resolveKey } = await import('./src/lib/key-kinds.js');
           const plan = [
             { position: 2, ...resolveKey({ kind: 'blf', target_type: 'user', target_id: 12 }, { tenantId: 1, ownExtension: '1001' }) },
             { position: 3, ...resolveKey({ kind: 'speed_dial', value: '+12125550100' }, { tenantId: 1 }) },
             { position: 4, ...resolveKey({ kind: 'voicemail_watch', target_type: 'user', target_id: 12 }, { tenantId: 1 }) },
           ];
           process.stdout.write('@@' + keysYealink(plan));`),
    );
    assert.match(cfg, /^linekey\.2\.type = 16$/m);
    assert.match(cfg, /^linekey\.2\.extension = \*\*1002$/m);
    assert.match(cfg, /^linekey\.3\.type = 13$/m);
    assert.match(cfg, /^linekey\.4\.type = 12$/m);
    assert.match(cfg, /^linekey\.4\.value = 1002$/m);
  });

  test('Polycom is given only what it can light', () => {
    // A VVX watches everything in its attendant list. A resource that
    // publishes no state sits dark and reads as broken -- and it does not
    // subscribe to somebody else's mailbox at all, so that key is left out
    // rather than approximated into watching the wrong thing.
    const cfg = answer(
      run(`const { keysPolycom } = await import('./src/lib/phone-keys.js');
           const { resolveKey } = await import('./src/lib/key-kinds.js');
           const plan = [
             { position: 2, ...resolveKey({ kind: 'blf', target_type: 'user', target_id: 12 }, { tenantId: 1 }) },
             { position: 3, ...resolveKey({ kind: 'speed_dial', value: '+12125550100' }, { tenantId: 1 }) },
             { position: 4, ...resolveKey({ kind: 'voicemail_watch', target_type: 'user', target_id: 12 }, { tenantId: 1 }) },
             { position: 5, ...resolveKey({ kind: 'park_slot', target_type: 'park_slot', target_id: 71 }, { tenantId: 1 }) },
           ];
           process.stdout.write('@@' + keysPolycom(plan, { server: 'sip.example.com' }));`),
    );
    assert.match(cfg, /resourceList\.1\.address="sip:1002@sip\.example\.com"/);
    assert.match(cfg, /resourceList\.2\.type="automata"/, 'the park slot should be an orbit');
    assert.doesNotMatch(cfg, /2125550100/, 'a speed dial has no lamp and does not belong here');
    assert.equal((cfg.match(/resourceList\.\d+\.address/g) ?? []).length, 2);
  });

  test('Fanvil: key 1 is the line, a lamp is a BLF that transfers, a dial is a speed dial, three spellings', () => {
    // Fanvil's memory-key subtypes as the maintained open-source template
    // sets carry them: `f` speed dial with no lamp, `bb` BLF that dials when
    // idle and blind-transfers mid-call -- which is also how a park key and a
    // park slot behave on the desk. A mailbox watch is a speed dial into the
    // mailbox: the phone's message key watches only its own.
    const cfg = answer(
      run(`const { keysFanvil } = await import('./src/lib/phone-keys.js');
           const { resolveKey } = await import('./src/lib/key-kinds.js');
           const plan = [
             { position: 2, ...resolveKey({ kind: 'blf', target_type: 'user', target_id: 12 }, { tenantId: 1, ownExtension: '1001' }) },
             { position: 3, ...resolveKey({ kind: 'speed_dial', value: '+12125550100' }, { tenantId: 1 }) },
             { position: 4, ...resolveKey({ kind: 'voicemail_watch', target_type: 'user', target_id: 12 }, { tenantId: 1 }) },
             { position: 5, ...resolveKey({ kind: 'park_slot', target_type: 'park_slot', target_id: 71 }, { tenantId: 1 }) },
             { position: 6, ...resolveKey({ kind: 'speed_dial', value: '600' }, { tenantId: 1 }), label: 'Sales & <Co>' },
           ];
           process.stdout.write('@@' + keysFanvil(plan));`),
    );
    // The line, first, on every spelling.
    assert.match(cfg, /<dssSide index="1">\s*<Fkey index="1">\s*<Type>2<\/Type>\s*<Value>SIP1<\/Value>/);
    assert.match(cfg, /<internal index="1">\s*<Fkey index="1">\s*<Type>2<\/Type>/);
    assert.match(cfg, /<SidekeyConfig1 index="1">\s*<Type>2<\/Type>\s*<Value>SIP1<\/Value>/);
    // A colleague: BLF, transfers mid-call.
    assert.match(cfg, /<Fkey index="2">\s*<Type>1<\/Type>\s*<Value>1002@1\/bb<\/Value>/);
    // A number: speed dial, digits only.
    assert.match(cfg, /<Fkey index="3">\s*<Type>1<\/Type>\s*<Value>\+12125550100@1\/f<\/Value>/);
    // Their mailbox: a speed dial into it, no lamp.
    assert.match(cfg, /<Fkey index="4">\s*<Type>1<\/Type>\s*<Value>\*981002@1\/f<\/Value>/);
    // A park slot: BLF on the slot, so pressing mid-call parks there.
    assert.match(cfg, /<Fkey index="5">\s*<Type>1<\/Type>\s*<Value>71@1\/bb<\/Value>/);
    // Labels are escaped for XML.
    assert.match(cfg, /<Title>Sales &amp; &lt;Co&gt;<\/Title>/);
    // Each spelling carries every key.
    assert.equal((cfg.match(/<Fkey index="/g) ?? []).length, 12);
    assert.equal((cfg.match(/<SidekeyConfig1 index="/g) ?? []).length, 6);
    // Nothing at all for nothing: the phone's keys are left as they are.
    assert.equal(answer(run(`const { keysFanvil } = await import('./src/lib/phone-keys.js'); process.stdout.write('@@' + keysFanvil([]));`)), '');
  });

  // ------------------------------------------------------------ the buttons ---

  test('all twenty are listed, and the first one is spoken for', () => {
    const buttons = json(
      `const { buttonsFor } = await import('./src/lib/phone-keys.js');
       process.stdout.write('@@' + JSON.stringify(buttonsFor(1)));`,
    );
    assert.equal(buttons.length, 20);
    assert.equal(buttons[0].source, 'line');
    // Every one of the rest is either something somebody set or empty. The
    // account's park orbit used to be handed back for the positions nobody
    // had chosen, which put a name on a button nobody had touched.
    for (const b of buttons.slice(1)) {
      assert.ok(['set', 'free'].includes(b.source), `button ${b.position} is a ${b.source}`);
      if (b.source === 'free') assert.equal(b.label, '', `button ${b.position} is named`);
    }
  });
});
