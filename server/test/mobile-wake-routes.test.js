import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.join(import.meta.dirname, '..');

/**
 * The ways a call reaches a handset without going through its own extension.
 *
 * The wake lives on the extension: dial 1001 and its dialplan wakes the app
 * on 1001 before it dials it. Nothing else that rings that handset goes
 * through there. A ring group dials its members' *devices* -- the group is a
 * list of endpoints, not a number the switch dials on its way past -- and a
 * queue's members are devices in app_queue's own table. So an app on a line
 * in a group or a queue was dialled while it was still suspended, which is an
 * endpoint with no contact, which fails in milliseconds: the caller hears the
 * phones ring out and the handset in somebody's pocket never lights up.
 *
 * That is not an edge: a company's main number lands on a group or a queue,
 * and the people it rings are exactly the people who carry the app.
 */
describe('waking an app reached through a group or a queue', () => {
  let dir;
  let dbPath;

  /** Renders the dialplan for the seeded account, under a given environment. */
  const dialplan = (env = {}) => {
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { renderDialplan } = await import('./src/services/asterisk.js');
         process.stdout.write('@@' + JSON.stringify(renderDialplan(1)));`,
      ],
      {
        cwd: ROOT,
        env: { ...process.env, DB_PATH: dbPath, SIP_REGISTRAR_HOST: 'pbx.example.com', ...env },
        stdio: 'pipe',
        encoding: 'utf8',
      },
    );
    return JSON.parse(out.slice(out.indexOf('@@') + 2));
  };

  /** Everything the switch would run for one number, up to the next one. */
  const entry = (dp, context, number) => {
    const ctx = dp.slice(dp.indexOf(`[${context}]`));
    const from = ctx.indexOf(`exten => ${number},1,`);
    if (from === -1) return '';
    const rest = ctx.slice(from);
    const next = rest.slice(1).search(/\nexten => /);
    return next === -1 ? rest : rest.slice(0, next + 1);
  };

  /** Runs one statement against the seeded database. */
  const sql = (statement, ...params) =>
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db } = await import('./src/db/index.js');
         db.prepare(${JSON.stringify(statement)}).run(...${JSON.stringify(params)});`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-routes-'));
    dbPath = path.join(dir, 'test.db');
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain)
                     VALUES (1,1,'Acme','acme','acme.example.com')\`).run();
         // Two people with the app, one without -- so "waits for the ones with
         // an app" can be told apart from "waits for everybody".
         for (const [id, num, name] of [[1,'1001','Dana'],[2,'1002','Sam'],[3,'1003','Lobby']]) {
           db.prepare(\`INSERT INTO extensions (id,tenant_id,number,display_name)
                       VALUES (?,1,?,?)\`).run(id, num, name);
           // Desk phones that have registered, so they are ones a line rings.
           db.prepare(\`INSERT INTO devices (tenant_id,extension_id,label,kind,
                                            sip_username,sip_password,transport,codecs,last_seen_at)
                       VALUES (1,?,'desk','desk_phone',?,'x','transport-udp','ulaw',datetime('now'))\`)
             .run(id, 'acme-' + num);
         }
         db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id)
                     VALUES (50,'apps@acme.com','Apps',' ','customer_user',1,1)\`).run();
         // Both apps are their lines' call controllers: beside a desk phone
         // an app that is not one is left to the desk phone, and an app
         // that does not ring is not woken. The last test flips one back.
         // Each with the push token a controller needs to hold its line.
         for (const [ext, user] of [[1,'acme-app-dana'],[2,'acme-app-sam']]) {
           const { lastInsertRowid } = db.prepare(\`INSERT INTO devices (tenant_id,user_id,extension_id,label,kind,
                                            sip_username,sip_password,transport,codecs,install_id,
                                            call_controller)
                       VALUES (1,50,?,'app','mobile',?,'x','transport-udp','opus',?,1)\`)
             .run(ext, user, 'i-' + ext);
           db.prepare(\`INSERT INTO push_tokens (tenant_id,user_id,device_id,platform,token,token_hash,status)
                       VALUES (1,50,?,'android',?,?,'active')\`)
             .run(lastInsertRowid, 'tok-' + user, 'hash-' + user);
         }
         db.prepare(\`INSERT INTO ring_groups (id,tenant_id,name,number,members)
                     VALUES (1,1,'Sales','2000','["1001","1002","1003"]')\`).run();
         db.prepare(\`INSERT INTO ring_groups (id,tenant_id,name,number,members)
                     VALUES (2,1,'Warehouse','2001','["1003"]')\`).run();
         db.prepare(\`INSERT INTO queues (id,tenant_id,name,number)
                     VALUES (1,1,'Support','3000')\`).run();
         db.prepare('INSERT INTO queue_members (queue_id,extension_id,position) VALUES (1,1,0)').run();
         db.prepare('INSERT INTO queue_members (queue_id,extension_id,position) VALUES (1,3,1)').run();`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('a ring group wakes the apps on it before it dials the phones', () => {
    const dp = dialplan({ PUSH_PROVIDER: 'simulated' });
    const group = entry(dp, 'tenant-1', '2000');
    const wake = group.indexOf('Gosub(mobwake-1,${EXTEN},1)');
    const dial = group.indexOf('Dial(');
    assert.ok(wake > -1, 'a group with two apps in it wakes neither');
    // Order is the whole of it. Dialling an endpoint with no contact fails at
    // once, so waking after the Dial would achieve nothing at all.
    assert.ok(dial > -1 && wake < dial, 'the group dials its phones before it wakes them');
  });

  test('the group has an entry of its own in the wake context', () => {
    // Keyed by the group's number, because that is what EXTEN is when the
    // Gosub runs. Without it the call lands on the catch-all, which returns
    // without waking anybody -- the Gosub would be there and do nothing.
    const wake = entry(dialplan({ PUSH_PROVIDER: 'simulated' }), 'mobwake-1', '2000');
    assert.ok(wake, 'the group jumps into an entry nothing generated');
    assert.match(wake, /PExten: 1001/);
    assert.match(wake, /PExten: 1002/);
  });

  test('every member with an app is waited for, not just the quickest', () => {
    // The handsets on one line are one person, so the first one back is that
    // person answered for. The lines in a group are different people, and
    // dialling the moment the quickest phone registers drops the rest from a
    // call that was addressed to all of them.
    const wake = entry(dialplan({ PUSH_PROVIDER: 'simulated' }), 'mobwake-1', '2000');
    for (const ep of ['acme-app-dana', 'acme-app-sam']) {
      assert.match(wake, new RegExp(`DEVICE_STATE\\(PJSIP/${ep}\\)`));
    }
    // And the wait is bounded: a phone that is switched off must not hold the
    // caller past the window.
    assert.match(wake, /PWTRY} >= \d+\]\?gaveup/);
    const ready = wake.slice(wake.indexOf('(ready),'));
    assert.match(ready.slice(0, ready.indexOf('\n', ready.indexOf('Return()'))), /Return\(\)/);
  });

  test('a member with no app is not waited for', () => {
    const wake = entry(dialplan({ PUSH_PROVIDER: 'simulated' }), 'mobwake-1', '2000');
    // 1003 is in the group and has only a desk phone. Waiting on a desk
    // phone's endpoint would hold every caller for the full window: it is
    // never UNAVAILABLE for a reason a push could fix.
    assert.doesNotMatch(wake, /acme-1003/);
    assert.doesNotMatch(wake, /PExten: 1003/);
  });

  test('a group with no apps in it is left alone', () => {
    const dp = dialplan({ PUSH_PROVIDER: 'simulated' });
    assert.doesNotMatch(entry(dp, 'tenant-1', '2001'), /mobwake/);
    assert.equal(entry(dp, 'mobwake-1', '2001'), '');
  });

  test('a queue wakes its agents on the way in', () => {
    const dp = dialplan({ PUSH_PROVIDER: 'simulated' });
    const queue = entry(dp, 'tenant-1', '3000');
    const wake = queue.indexOf('Gosub(mobwake-1,${EXTEN},1)');
    const enter = queue.indexOf('Queue(');
    assert.ok(wake > -1, "the queue's agents are never woken");
    assert.ok(wake < enter, 'the caller enters the queue before its agents are woken');
    assert.match(entry(dp, 'mobwake-1', '3000'), /PExten: 1001/);
  });

  test('a queue does not hold the caller outside it', () => {
    // app_queue keeps looking at its members for as long as somebody is
    // waiting, so an app that registers two seconds from now is rung two
    // seconds from now. Holding the caller before they enter would only
    // delay the place in line they are waiting for.
    const wake = entry(dialplan({ PUSH_PROVIDER: 'simulated' }), 'mobwake-1', '3000');
    assert.match(wake, /UserEvent\(PushWake/);
    assert.doesNotMatch(wake, /Wait\(/);
    assert.doesNotMatch(wake, /Ringing\(\)/);
  });

  test('with push off, nothing jumps into a context that was never written', () => {
    // A Gosub to a context that does not exist fails the call, so turning
    // push off would otherwise make the main number uncallable.
    const dp = dialplan({ PUSH_PROVIDER: '', FCM_SERVICE_ACCOUNT: '', APNS_KEY: '' });
    assert.doesNotMatch(dp, /\[mobwake-1\]/);
    assert.doesNotMatch(dp, /Gosub\(mobwake-1/);
  });

  test('a member whose app leaves calls to the desk phone is not waited for', () => {
    // Sam switches "Call controller" off: the desk phone on 1002 takes the
    // calls and the app is not dialled, so a group that waited for it would
    // hold every caller for the full window on a handset nothing rings.
    sql('UPDATE devices SET call_controller = 0 WHERE sip_username = ?', 'acme-app-sam');
    try {
      const dp = dialplan({ PUSH_PROVIDER: 'simulated' });
      const wake = entry(dp, 'mobwake-1', '2000');
      assert.match(wake, /acme-app-dana/, 'Dana still carries the calls on 1001');
      assert.doesNotMatch(wake, /acme-app-sam/);
      assert.doesNotMatch(wake, /PExten: 1002/);
      // And the group dials what rings: the desk phone on 1002, the app on 1001.
      const group = entry(dp, 'tenant-1', '2000');
      assert.match(group, /PJSIP\/acme-1002/);
      assert.doesNotMatch(group, /acme-app-sam/);
      assert.match(group, /PJSIP\/acme-app-dana/);
      assert.doesNotMatch(group, /PJSIP\/acme-1001(?!\d)/, "Dana's desk phone rings beside her app");
    } finally {
      sql('UPDATE devices SET call_controller = 1 WHERE sip_username = ?', 'acme-app-sam');
    }
  });
});
