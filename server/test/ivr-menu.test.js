import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * What an IVR menu owns beyond its keys: the mailbox numbered like it, whose
 * recordings are the greeting, and the record of everything callers did.
 *
 * The rule is the ring group's rule, applied to a menu. The greeting a caller
 * hears is a recording in the mailbox that holds the menu's number, so it can
 * be re-recorded from any handset through the ordinary voicemail menu -- and
 * the dialplan looks in that folder on every call rather than being told at
 * sync time. A temporary greeting there overrides the menu greeting until its
 * date, exactly as it would for a person. Below that: a key that replays the
 * menu without counting as a mistake, and one UserEvent per thing that
 * happens inside the menu, which is what the report is made of.
 */

let dir;
let spool;
let db;
let migrate;
let ivrs;
let vm;
let decrypt;
let render;

const ctx = (plan, name) => {
  const at = plan.indexOf(`[${name}]`);
  if (at < 0) return '';
  const end = plan.indexOf('\n[', at + 1);
  return plan.slice(at, end < 0 ? undefined : end);
};

describe('the mailbox a menu owns, and what it says', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ivrbox-'));
    spool = path.join(dir, 'spool');
    process.env.DB_PATH = path.join(dir, 'd.db');
    process.env.VOICEMAIL_DIR = spool;
    const mod = await import('../src/db/index.js');
    migrate = mod.migrate;
    migrate();
    db = mod.db;
    ivrs = await import('../src/services/ivrs.js');
    vm = await import('../src/services/voicemail.js');
    ({ decrypt } = await import('../src/lib/secrets.js'));
    ({ renderDialplan: render } = await import('../src/services/asterisk.js'));

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
    db.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')",
    ).run();
    for (const [id, n] of [[1, '1001'], [2, '3001']]) {
      db.prepare(
        'INSERT INTO extensions (id,tenant_id,number,display_name,voicemail_enabled) VALUES (?,1,?,?,1)',
      ).run(id, n, `Line ${n}`);
    }
    db.prepare(
      "INSERT INTO voicemail_boxes (tenant_id,extension_id,mailbox,name,pin) VALUES (1,1,'1001','Line 1001','x')",
    ).run();
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const menu = (id, number, extra = {}) => {
    db.prepare(
      `INSERT OR REPLACE INTO ivrs
         (id,tenant_id,name,number,greeting,timeout,invalid_retries,direct_dial,repeat_digit,options)
       VALUES (?,1,?,?,?,?,3,?,?,?)`,
    ).run(
      id, extra.name ?? `Menu ${number}`, number, extra.greeting ?? 'custom/welcome',
      extra.timeout ?? 8, extra.direct ?? 0, extra.repeat ?? '', JSON.stringify(extra.options ?? []),
    );
    return db.prepare('SELECT * FROM ivrs WHERE id = ?').get(id);
  };
  const ivrCtx = (id) => ctx(render(1), `ivr-${id}`);

  // --------------------------------------------------------- the mailbox ---

  test('a menu gets a general mailbox numbered like itself, with a real PIN', () => {
    const m = menu(1, '500', { name: 'Main menu' });
    assert.equal(ivrs.ivrMailbox(m), null, 'nothing yet: the row went in behind the API');
    const box = ivrs.ensureBoxForIvr(m);
    assert.equal(box.mailbox, '500');
    assert.equal(box.extension_id, null, 'a general box, not a line');
    assert.equal(box.name, 'Main menu');
    // Minted, never the 1234 a hand-made box starts on: a menu greeting
    // behind a default PIN is a greeting anybody can re-record.
    assert.match(decrypt(box.pin), /^\d{6}$/);
    assert.notEqual(decrypt(box.pin), '1234');
    assert.equal(ivrs.ensureBoxForIvr(m).id, box.id, 'once is enough');
    assert.equal(ivrs.ivrMailbox(m).id, box.id);
  });

  test("an extension's mailbox on that number is refused, and the refusal names the menu", () => {
    db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (7,1,'700','Line 700')").run();
    db.prepare("INSERT INTO voicemail_boxes (tenant_id,extension_id,mailbox,name,pin) VALUES (1,7,'700','Line 700','x')").run();
    const m = menu(2, '700');
    assert.equal(ivrs.ivrMailbox(m), null);
    assert.throws(
      () => ivrs.ensureBoxForIvr(m),
      (err) => err.status === 409 && /belongs to an extension/.test(err.message) && /menu/.test(err.message),
    );
  });

  test('menus that predate the rule get a mailbox at the next start, alongside the ring groups', () => {
    menu(3, '501');
    db.prepare(
      `INSERT INTO ring_groups (id,tenant_id,name,number,strategy,ring_time,members,fallback_type)
       VALUES (1,1,'Sales','600','ringall',20,'["1001"]','voicemail')`,
    ).run();
    assert.equal(ivrs.ivrMailbox(db.prepare('SELECT * FROM ivrs WHERE id = 3').get()), null);
    migrate();
    const three = ivrs.ivrMailbox(db.prepare('SELECT * FROM ivrs WHERE id = 3').get());
    assert.ok(three, 'the menu was backfilled');
    assert.match(decrypt(three.pin), /^\d{6}$/);
    assert.ok(
      db.prepare("SELECT 1 FROM voicemail_boxes WHERE mailbox = '600' AND extension_id IS NULL").get(),
      'and the ring group in the same pass',
    );
    const before = db.prepare('SELECT count(*) AS n FROM voicemail_boxes').get().n;
    migrate();
    assert.equal(db.prepare('SELECT count(*) AS n FROM voicemail_boxes').get().n, before, 'idempotent');
    // The menu on an extension's number was left alone.
    assert.equal(db.prepare("SELECT count(*) AS n FROM voicemail_boxes WHERE mailbox = '700'").get().n, 1);
  });

  test('renumbering the menu moves its mailbox, recordings and all', () => {
    const m = menu(4, '510');
    const box = ivrs.ensureBoxForIvr(m);
    const from = path.join(spool, 'tenant-1', '510');
    fs.mkdirSync(from, { recursive: true });
    fs.writeFileSync(path.join(from, 'greet.wav'), 'RIFF');
    const moved = ivrs.renumberIvrBox(m, '511');
    assert.equal(moved.id, box.id);
    assert.equal(moved.mailbox, '511');
    assert.ok(fs.existsSync(path.join(spool, 'tenant-1', '511', 'greet.wav')));
    assert.ok(!fs.existsSync(from));
    assert.throws(() => ivrs.renumberIvrBox({ ...m, number: '511' }, '1001'), (err) => err.status === 409);
  });

  test("a menu's mailbox is asked about three greetings, the menu greeting first", () => {
    const m = menu(5, '520');
    const box = ivrs.ensureBoxForIvr(m);
    // name = the menu greeting (greet.wav), temp = the override, unavail =
    // what a caller hears if a key sends them to leave a message here. No
    // busy: nothing about a menu is ever busy.
    assert.deepEqual(vm.greetingKindsFor(box), ['name', 'temp', 'unavail']);
    assert.deepEqual(vm.greetingsFor(box, vm.greetingKindsFor(box)).map((g) => g.kind), ['name', 'temp', 'unavail']);
    fs.mkdirSync(path.join(spool, 'tenant-1', '520'), { recursive: true });
    fs.writeFileSync(path.join(spool, 'tenant-1', '520', 'greet.wav'), 'RIFF');
    assert.equal(vm.greetingsFor(box, vm.greetingKindsFor(box)).find((g) => g.kind === 'name').present, true);
  });

  // ----------------------------------------------------------- dialplan ---

  test('without a mailbox the menu plays its sound file, as it always did', () => {
    const m = menu(6, '530', { greeting: 'custom/hello', timeout: 6 });
    assert.equal(ivrs.ivrMailbox(m), null);
    const c = ivrCtx(6);
    assert.match(c, /^exten => s,1,Set\(IVR_TRIES=0\)\n same => n,UserEvent\(IvrKey,ITenant: 1,IIvr: 6,IId: \$\{UNIQUEID\},IKind: enter,IKey: \)\n same => n\(menu\),Background\(custom\/hello\)\n same => n,WaitExten\(6\)$/m);
    assert.doesNotMatch(c, /IVRGREET/);
    assert.doesNotMatch(c, /STAT\(/);
  });

  test('with a mailbox the greeting is looked for at call time: temporary, then recorded, then the file', () => {
    const m = menu(7, '531', { greeting: 'custom/hello', timeout: 9 });
    ivrs.ensureBoxForIvr(m);
    const c = ivrCtx(7);
    // At the switch's own spool path, so a handset recording made this
    // afternoon plays to the next caller without a sync.
    assert.match(c, /Set\(IVRGREET_7=\$\{ASTSPOOLDIR\}\/voicemail\/tenant-1\/531\)/);
    const temp = c.indexOf('GotoIf($[${STAT(e,${IVRGREET_7}/temp.wav)}]?temp)');
    const greet = c.indexOf('GotoIf($[${STAT(e,${IVRGREET_7}/greet.wav)}]?recorded)');
    const file = c.indexOf('Background(custom/hello)');
    assert.ok(temp > 0 && greet > temp && file > greet, 'temporary is asked first, the file is the last resort');
    // `menu` is the label the retries come back to, and it is the decision,
    // not the file -- so a recording made between two tries is heard.
    assert.match(c, /n\(menu\),GotoIf\(\$\[\$\{STAT\(e,\$\{IVRGREET_7\}\/temp\.wav\)\}\]\?temp\)/);
    assert.match(c, /n\(temp\),Background\(\$\{IVRGREET_7\}\/temp\)\n same => n,Goto\(wait\)/);
    assert.match(c, /n\(recorded\),Background\(\$\{IVRGREET_7\}\/greet\)\n same => n\(wait\),WaitExten\(9\)/);
    // Every branch reaches the one WaitExten, and nothing plays twice.
    assert.equal((c.match(/WaitExten\(/g) || []).length, 1);
    assert.match(c, /Background\(custom\/hello\)\n same => n,Goto\(wait\)/);
    assert.match(c, /GotoIf\(\$\[\$\{IVR_TRIES\} < 3\]\?s,menu\)/);
  });

  test('a replay key plays the menu again without spending a try', () => {
    const m = menu(8, '540', {
      repeat: '*',
      options: [{ digit: '1', dest_type: 'extension', dest_id: 1, label: 'Sales' }],
    });
    const c = ivrCtx(8);
    assert.match(c, /^exten => \*,1,NoOp\(hear the menu again\)\n same => n,UserEvent\(IvrKey,ITenant: 1,IIvr: 8,IId: \$\{UNIQUEID\},IKind: repeat,IKey: \*\)\n same => n,Goto\(s,menu\)$/m);
    // Not through `i`: the tries are left alone.
    const star = c.slice(c.indexOf('exten => *,1'), c.indexOf('\n\n', c.indexOf('exten => *,1')));
    assert.doesNotMatch(star, /IVR_TRIES/);
    // No replay key: * goes back to being the mailbox login, and nothing
    // replays.
    menu(8, '540', { options: [{ digit: '1', dest_type: 'extension', dest_id: 1 }] });
    assert.doesNotMatch(ivrCtx(8), /hear the menu again/);
    assert.match(ivrCtx(8), /^exten => \*,1,NoOp\([^\n]*login[^\n]*\)/m);
  });

  test('* while the greeting plays is the mailbox login, unless the key is taken', () => {
    // "Mailbox?", then the PIN -- *98 from any phone. The menu's own greeting
    // is a recording in the mailbox numbered like it, so this is how it gets
    // re-recorded by ringing the menu from outside. The box is asked for, not
    // assumed: whoever rang the main number may want the sales group's box.
    // No `s`, and the report knows it was a login, not a caller.
    // Ids of its own: the menus the tests below build on 11 and 12 count on
    // their contexts being exactly what they make.
    const m = menu(31, '560', {
      repeat: '#',
      options: [{ digit: '1', dest_type: 'extension', dest_id: 1, label: 'Sales' }],
    });
    ivrs.ensureBoxForIvr(m);
    let c = ivrCtx(31);
    assert.match(
      c,
      /^exten => \*,1,NoOp\([^\n]*login[^\n]*\)\n same => n,UserEvent\(IvrKey,ITenant: 1,IIvr: 31,IId: \$\{UNIQUEID\},IKind: login,IKey: \*\)\n same => n,Playback\(please-enter-your&vm-extension&vm-then-pound\)\n same => n,VMAuthenticate\(@tenant-1,s\)\n same => n,VoiceMailMain\(\$\{AUTH_MAILBOX\}@\$\{AUTH_CONTEXT\},s\)\n same => n,Hangup\(\)$/m,
    );
    // The PIN is skipped only on the mailbox VMAuthenticate just verified,
    // never on one pre-filled by the dialplan.
    assert.doesNotMatch(c, /VoiceMailMain\(@tenant-1,s\)/);

    // An option on * was put there on purpose and wins; so does the replay key.
    menu(31, '560', { options: [{ digit: '*', dest_type: 'extension', dest_id: 1, label: 'Star' }] });
    c = ivrCtx(31);
    assert.equal((c.match(/^exten => \*,1,/gm) || []).length, 1);
    assert.doesNotMatch(c, /VoiceMailMain/);
    menu(31, '560', { repeat: '*' });
    c = ivrCtx(31);
    assert.match(c, /^exten => \*,1,NoOp\(hear the menu again\)/m);
    assert.doesNotMatch(c, /VoiceMailMain/);

    // A menu with no mailbox of its own still offers the door: the box is
    // asked for, so there is always something on the account to open.
    const bare = menu(32, '561', {});
    assert.equal(ivrs.ivrMailbox(bare), null);
    assert.match(ivrCtx(32), /^exten => \*,1,[\s\S]*VMAuthenticate\(@tenant-1,s\)/m);
  });

  test('a login is filed like any other key, and counted apart from callers', () => {
    const m = menu(33, '562', {});
    ivrs.ensureBoxForIvr(m);
    assert.ok(ivrs.recordIvrEvent({ ITenant: '1', IIvr: '33', IId: 'u1', IKind: 'enter', IKey: '' }));
    assert.ok(ivrs.recordIvrEvent({ ITenant: '1', IIvr: '33', IId: 'u1', IKind: 'login', IKey: '*' }));
    const s = ivrs.stats(33);
    assert.equal(s.entries, 1);
    assert.equal(s.logins, 1);
    assert.equal(s.chose, 0, 'somebody re-recording the menu did not choose an option');
  });

  test('the option wins when the replay key is also an option', () => {
    menu(9, '541', {
      repeat: '1',
      options: [{ digit: '1', dest_type: 'extension', dest_id: 1, label: 'Sales' }],
    });
    const c = ivrCtx(9);
    assert.equal((c.match(/^exten => 1,1,/gm) || []).length, 1, 'one extension 1, not two');
    assert.match(c, /^exten => 1,1,NoOp\(Sales\)/m);
    assert.doesNotMatch(c, /hear the menu again/);
  });

  test('the replay key is a key like any other for the digit wait', () => {
    // With * to replay, no extension starts with a menu key: nothing waits
    // and the file has nothing to note. With 1 to replay, 1001 still dials
    // -- both have to work -- and the file says 1 is the key that waits, for
    // the reason ivr-options.test.js spells out.
    menu(10, '542', { direct: 1, repeat: '*' });
    let c = ivrCtx(10);
    assert.match(c, /^exten => 1001,1,NoOp\(dialled straight through\)\n same => n,UserEvent\(IvrKey,[^\n]*IKind: direct,IKey: 1001\)\n same => n,Goto\(tenant-1,1001,1\)$/m);
    assert.match(c, /Set\(TIMEOUT\(digit\)=2\)/, 'set whenever extensions are dialable, because a caller may start one');
    assert.doesNotMatch(c, /digit timeout/);
    menu(10, '542', { direct: 1, repeat: '1' });
    c = ivrCtx(10);
    assert.match(c, /^exten => 1001,1,/m, 'still dialable');
    assert.match(c, /^exten => 1,1,NoOp\(hear the menu again\)/m);
    assert.match(c, /^; key 1 answers after the 2s digit timeout/m);
  });

  test('every way through the menu raises one event, with the key in its own field', () => {
    menu(11, '543', {
      direct: 1,
      repeat: '#',
      options: [
        { digit: '2', dest_type: 'extension', dest_id: 1, label: 'Sales' },
        { digit: '0', dest_type: 'hangup', label: 'Goodbye' },
      ],
    });
    const c = ivrCtx(11);
    const ev = (kind, key) => new RegExp(
      `UserEvent\\(IvrKey,ITenant: 1,IIvr: 11,IId: \\$\\{UNIQUEID\\},IKind: ${kind},IKey: ${key}\\)`,
    );
    assert.match(c, ev('enter', ''));
    assert.match(c, ev('option', '2'));
    assert.match(c, ev('option', '0'));
    assert.match(c, ev('repeat', '#'));
    assert.match(c, ev('direct', '1001'));
    assert.match(c, ev('direct', '3001'));
    assert.match(c, ev('invalid', ''));
    assert.match(c, ev('timeout', ''));
    assert.match(c, ev('login', '\\*'));
    // The event comes before the destination, because the destination may
    // leave the context -- and after the NoOp, which is what the log reads.
    assert.match(c, /^exten => 2,1,NoOp\(Sales\)\n same => n,UserEvent\(IvrKey,[^\n]*\n same => n,Goto\(tenant-1,1001,1\)/m);
    assert.match(c, /^exten => i,1,NoOp\(invalid\)\n same => n,UserEvent\(IvrKey,[^\n]*IKind: invalid[^\n]*\n same => n,Playback\(invalid\)/m);
    assert.match(c, /^exten => t,1,NoOp\(no entry\)\n same => n,UserEvent\(IvrKey,[^\n]*IKind: timeout[^\n]*\n same => n,Playback\(vm-goodbye\)/m);
    // enter, two options, the replay, three direct dials (1001, 3001 and
    // the 700 made above), invalid, timeout, the * login -- and nothing else.
    assert.equal((c.match(/UserEvent\(IvrKey/g) || []).length, 10);
  });

  // ------------------------------------------------------------ the report ---

  test('events are filed from the switch and add up to what callers did', () => {
    const m = menu(12, '550', {
      options: [
        { digit: '1', dest_type: 'extension', dest_id: 1, label: 'Sales' },
        { digit: '2', dest_type: 'extension', dest_id: 2, label: 'Support' },
      ],
    });
    const ev = (kind, key = '', extra = {}) => ({
      UserEvent: 'IvrKey', ITenant: '1', IIvr: String(m.id), IId: 'u1', IKind: kind, IKey: key, ...extra,
    });
    // Four callers: one presses 1, one presses 2 after a wrong key, one
    // asks to hear it again and then dials 3001, one says nothing twice and
    // is sent on.
    for (const e of [
      ev('enter'), ev('option', '1'),
      ev('enter'), ev('invalid'), ev('option', '2'),
      ev('enter'), ev('repeat', '*'), ev('direct', '3001'),
      ev('enter'), ev('timeout'), ev('timeout'),
      // A key that has since been taken off the menu.
      ev('option', '9'),
    ]) {
      assert.ok(ivrs.recordIvrEvent(e), `${e.IKind} ${e.IKey}`);
    }
    // Not filed: a menu that does not exist, one on another account, a kind
    // that is not one of the six.
    assert.equal(ivrs.recordIvrEvent(ev('enter', '', { IIvr: '999' })), null);
    assert.equal(ivrs.recordIvrEvent(ev('enter', '', { ITenant: '2' })), null);
    assert.equal(ivrs.recordIvrEvent(ev('DROP TABLE')), null);
    // A key is at most eight characters, whatever the switch sends.
    ivrs.recordIvrEvent(ev('direct', '1'.repeat(40)));
    assert.equal(db.prepare('SELECT max(length(key)) AS n FROM ivr_events').get().n, 8);

    const s = ivrs.stats(m.id, { days: 7 });
    assert.equal(s.entries, 4);
    assert.equal(s.chose, 5, 'three options, one direct dial, one key no longer on the menu, one long key');
    assert.equal(s.repeats, 1);
    assert.equal(s.invalids, 1);
    assert.equal(s.timeouts, 2);
    assert.equal(s.chose_pct, 100, 'capped: more choices than callers is still everybody');
    const one = s.keys.find((k) => k.key === '1');
    assert.equal(one.presses, 1);
    assert.equal(one.label, 'Sales', "the label is the menu's current one, not one stored with the event");
    assert.equal(one.current, true);
    const nine = s.keys.find((k) => k.key === '9');
    assert.equal(nine.current, false, 'pressed, and no longer on the menu');
    const direct = s.keys.find((k) => k.key === '3001');
    assert.equal(direct.kind, 'direct');
    assert.equal(direct.current, true);
    assert.ok(s.hourly.some((h) => h.entries === 4));
    assert.equal(ivrs.stats(999, { days: 7 }), null);
  });
});

// ------------------------------------------------------------- over the API ---

const ROOT = path.join(import.meta.dirname, '..');
let rdir;
let dbPath;
let rspool;
let proc;
let BASE;
let token;

const api = async (p, { method = 'GET', body } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

describe('a menu over the API', () => {
  before(async () => {
    rdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ivrroutes-'));
    dbPath = path.join(rdir, 'test.db');
    rspool = path.join(rdir, 'spool');
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO users (email,name,password_hash,role)
                     VALUES ('s@x.com','S',?,'super_admin')\`)
           .run(bcrypt.hashSync('test-password-1234', 4));
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain)
                     VALUES (1,1,'Acme','acme','acme.example.com')\`).run();
         db.prepare('INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (11,1,?,?)').run('1001', 'Line 1001');`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath, VOICEMAIL_DIR: rspool }, stdio: 'pipe' },
    );

    proc = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        VOICEMAIL_DIR: rspool,
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        MFA_REQUIRED: 'false',
        AUTH_RATE_LIMIT: '500',
        LOGIN_ACCOUNT_RATE_LIMIT: '500',
      },
    });
    BASE = proc.base;

    const login = await fetch(`${BASE}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 's@x.com', password: 'test-password-1234' }),
    });
    token = (await login.json()).token;
  });

  after(() => {
    proc?.stop();
    fs.rmSync(rdir, { recursive: true, force: true });
  });

  let ivrId;

  test('creating a menu creates its mailbox, numbered like it', async () => {
    const made = await api('/routing/ivrs?tenantId=1', {
      method: 'POST',
      body: { name: 'Main menu', number: '500', options: [{ digit: '1', dest_type: 'extension', dest_id: 11, label: 'Sales' }] },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    ivrId = made.body.data.id;
    // Before anything reads it through the menu, because the mailbox route
    // would make one on demand: the box exists from the save, so the list
    // and the dialplan see it without anybody opening the Greeting tab.
    assert.ok(
      (await api('/voicemail/boxes?tenantId=1')).body.data.some((b) => b.mailbox === '500' && b.extension_id === null),
      'the mailbox was made by the save itself',
    );
    const box = await api(`/routing/ivrs/${ivrId}/mailbox`);
    assert.equal(box.status, 200);
    assert.equal(box.body.data.mailbox, '500');
    assert.equal(box.body.data.general, true);
    assert.equal(box.body.data.pin, undefined, 'the PIN is never listed');
    assert.equal(box.body.data.has_pin, true);
    assert.deepEqual(box.body.data.greetings.map((g) => g.kind), ['name', 'temp', 'unavail']);
    assert.equal(box.body.data.total, 0);
    // The Voicemail page's own list agrees about what this box is asked.
    const boxes = await api('/voicemail/boxes?tenantId=1');
    const listed = boxes.body.data.find((b) => b.mailbox === '500');
    assert.ok(listed, 'on the mailbox list');
    assert.deepEqual(listed.greetings.map((g) => g.kind), ['name', 'temp', 'unavail']);
  });

  test('the list says which greeting a caller would hear right now', async () => {
    const state = async () => (await api('/routing/ivrs?tenantId=1')).body.data.find((r) => r.id === ivrId).greeting_state;
    assert.equal(await state(), 'file', 'nothing recorded: the sound file plays');
    const folder = path.join(rspool, 'tenant-1', '500');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'greet.wav'), 'RIFF');
    assert.equal(await state(), 'recorded');
    fs.writeFileSync(path.join(folder, 'temp.wav'), 'RIFF');
    assert.equal(await state(), 'temporary', 'a temporary greeting overrides the recorded one');
    fs.rmSync(path.join(folder, 'temp.wav'));
  });

  test('renumbering through the form takes the recordings along', async () => {
    const moved = await api(`/routing/ivrs/${ivrId}`, { method: 'PATCH', body: { number: '550' } });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal((await api(`/routing/ivrs/${ivrId}/mailbox`)).body.data.mailbox, '550');
    assert.ok(fs.existsSync(path.join(rspool, 'tenant-1', '550', 'greet.wav')));
    assert.ok(!fs.existsSync(path.join(rspool, 'tenant-1', '500')));
    assert.equal((await api(`/routing/ivrs/${ivrId}`, { method: 'PATCH', body: { number: '500' } })).status, 200);
  });

  test('the replay key is one key, and not one that is already an option', async () => {
    const bad = await api(`/routing/ivrs/${ivrId}`, { method: 'PATCH', body: { repeat_digit: '12' } });
    assert.equal(bad.status, 422);
    const taken = await api(`/routing/ivrs/${ivrId}`, {
      method: 'PATCH',
      body: { repeat_digit: '1', options: [{ digit: '1', dest_type: 'extension', dest_id: 11, label: 'Sales' }] },
    });
    assert.equal(taken.status, 422);
    assert.match(taken.body.error, /both the replay key and an option/);
    const good = await api(`/routing/ivrs/${ivrId}`, { method: 'PATCH', body: { repeat_digit: '*' } });
    assert.equal(good.status, 200, JSON.stringify(good.body));
    assert.equal(good.body.data.repeat_digit, '*');
    const cleared = await api(`/routing/ivrs/${ivrId}`, { method: 'PATCH', body: { repeat_digit: '' } });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.data.repeat_digit, '');
  });

  test('the report answers in the shape the tab draws, and clamps its window', async () => {
    const res = await api(`/routing/ivrs/${ivrId}/stats?days=7`);
    assert.equal(res.status, 200);
    const s = res.body.data;
    assert.equal(s.entries, 0);
    assert.equal(s.chose_pct, null, 'no callers is not zero percent');
    assert.deepEqual(s.keys, []);
    assert.deepEqual(s.hourly, []);
    assert.equal((await api(`/routing/ivrs/${ivrId}/stats?days=999`)).body.data.days, 90);
    assert.equal((await api(`/routing/ivrs/${ivrId}/stats?days=nonsense`)).body.data.days, 7);
  });

  test('deleting the menu leaves its mailbox where it is', async () => {
    const boxId = (await api(`/routing/ivrs/${ivrId}/mailbox`)).body.data.id;
    assert.equal((await api(`/routing/ivrs/${ivrId}`, { method: 'DELETE' })).status, 200);
    const boxes = await api('/voicemail/boxes?tenantId=1');
    assert.ok(boxes.body.data.some((b) => b.id === boxId), 'the mailbox survived the menu');
  });
});
