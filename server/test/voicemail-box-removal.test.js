import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * Deleting a mailbox from the Voicemail page.
 *
 * "Delete" is three different acts depending on whose mailbox it is, and
 * each has a way of going quietly wrong:
 *
 *   a line's mailbox comes straight back at the next start unless the line's
 *   voicemail goes with it;
 *
 *   a ring group's or a menu's holds what that group says to callers, so it
 *   is theirs for as long as they exist;
 *
 *   and any mailbox leaves a folder on the switch, keyed by number, which
 *   the next mailbox given that number inherits -- somebody else's greeting
 *   and somebody else's messages -- unless the folder goes too.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let spool;
let dbPath;
let proc;
let BASE;
const tokens = {};

const api = async (p, { method = 'GET', token, body } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

const read = async (sql, ...params) => {
  const Database = (await import('better-sqlite3')).default;
  const d = new Database(dbPath, { readonly: true });
  try {
    return d.prepare(sql).all(...params);
  } finally {
    d.close();
  }
};

/** A mailbox's folder on the switch, with something in it. */
function fill(mailbox, files) {
  const at = path.join(spool, 'tenant-1', String(mailbox));
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(at, f)), { recursive: true });
    fs.writeFileSync(path.join(at, f), 'RIFF....WAVE');
  }
  return at;
}

describe('deleting a mailbox', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-removal-'));
    spool = path.join(dir, 'spool');
    dbPath = path.join(dir, 'test.db');
    fs.mkdirSync(spool, { recursive: true });

    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         const pw = bcrypt.hashSync('test-password-1234', 4);
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (2,1,'Other','other','o.x')").run();
         const mk = db.prepare('INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id) VALUES (?,?,?,?,?,?,?)');
         mk.run(1,'s@x.com','S',pw,'super_admin',null,null);
         mk.run(2,'r@x.com','R',pw,'reseller_admin',1,null);
         mk.run(3,'c@x.com','C',pw,'customer_admin',1,1);
         mk.run(99,'u@x.com','Dana',pw,'customer_user',1,1);
         mk.run(4,'o@x.com','O',pw,'customer_admin',1,2);
         db.prepare("INSERT INTO extensions (id,tenant_id,user_id,number,display_name,voicemail_enabled) VALUES (11,1,99,'1001','Dana',1)").run();
         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name,voicemail_enabled) VALUES (12,1,'1002','Lobby',1)").run();
         db.prepare("INSERT INTO ring_groups (id,tenant_id,name,number) VALUES (5,1,'Sales','600')").run();
         db.prepare("INSERT INTO ivrs (id,tenant_id,name,number,options) VALUES (6,1,'Main menu','800',?)")
           .run(JSON.stringify([{ digit: '3', dest_type: 'voicemail', dest_id: 20 }, { digit: '4', dest_type: 'extension', dest_id: 11 }]));
         const box = db.prepare('INSERT INTO voicemail_boxes (id,tenant_id,extension_id,mailbox,name,pin) VALUES (?,?,?,?,?,?)');
         box.run(10,1,11,'1001','Dana','4821');       // a person's
         box.run(11,1,12,'1002','Lobby','4822');      // a line nobody holds
         box.run(20,1,null,'700','Front desk','4823'); // a department's, in use
         box.run(21,1,null,'701','Old sales','4824');  // left behind, empty
         box.run(22,1,null,'600','Sales','4825');      // the ring group's
         box.run(23,1,null,'800','Main menu','4826');  // the menu's
         box.run(30,2,null,'700','Theirs','4827');     // another account's
         // Parked calls nobody collects end up at the lobby's mailbox.
         db.prepare(\`INSERT INTO park_groups (tenant_id,name,park_ext,start_slot,slots,return_type,return_id,no_answer_type,no_answer_id)
                     VALUES (1,'Dock',     '45',4501,2,'voicemail',11,'operator',NULL),
                            (1,'Warehouse','46',4601,2,'origin',  NULL,'voicemail',11)\`).run();
         db.prepare("INSERT INTO dids (id,reseller_id,tenant_id,e164,destination_type,destination_id) VALUES (1,1,1,'+12165550100','voicemail',20)").run();
         db.prepare("INSERT INTO dids (id,reseller_id,tenant_id,e164,destination_type,destination_id) VALUES (2,1,1,'+12165550101','extension',11)").run();
         db.prepare("UPDATE tenants SET after_hours_type='voicemail', after_hours_id=20 WHERE id=1").run();
         db.prepare("UPDATE ring_groups SET fallback_type='voicemail', fallback_id=20 WHERE id=5").run();
         const msg = db.prepare("INSERT INTO voicemail_messages (tenant_id,box_id,path,status,listened_at) VALUES (1,?,?,'stored',?)");
         msg.run(20,'tenant-1/700/INBOX/msg0000.wav',null);
         msg.run(20,'tenant-1/700/Old/msg0000.wav','2026-11-01 10:00:00');
         msg.run(10,'tenant-1/1001/INBOX/msg0000.wav',null);`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath, VOICEMAIL_DIR: spool }, stdio: 'pipe' },
    );

    // On the disk before the portal starts, as they would be: it checks each
    // message it knows of against the spool, and one with no file is marked
    // missing rather than counted.
    fill(700, ['INBOX/msg0000.wav', 'INBOX/msg0000.txt', 'Old/msg0000.wav', 'unavail.wav', 'secret.conf']);
    fill(1001, ['INBOX/msg0000.wav', 'unavail.wav', 'greet.wav']);

    proc = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        VOICEMAIL_DIR: spool,
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        MFA_REQUIRED: 'false',
        LOGIN_ACCOUNT_RATE_LIMIT: '200',
        AUTH_RATE_LIMIT: '200',
      },
    });
    BASE = proc.base;
    for (const [who, email, door] of [['super', 's@x.com', 'login'], ['reseller', 'r@x.com', 'login'], ['admin', 'c@x.com', 'login'], ['user', 'u@x.com', 'app/login'], ['other', 'o@x.com', 'login']]) {
      const res = await api(`/auth/${door}`, { method: 'POST', body: { email, password: 'test-password-1234' } });
      assert.ok(res.body.token, `${who} could not sign in: ${JSON.stringify(res.body)}`);
      tokens[who] = res.body.token;
    }
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the confirmation is told what the mailbox is and what goes with it', async () => {
    const res = await api('/voicemail/boxes/20/removal', { token: tokens.admin });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const d = res.body.data;
    assert.equal(d.kind, 'general');
    assert.equal(d.removable, true);
    assert.equal(d.refusal, null);
    assert.equal(d.messages.total, 2);
    assert.equal(d.messages.unheard, 1);
    assert.equal(d.greetings, 1);
    assert.deepEqual(d.numbers, ['+12165550100']);
    // Everything else that sends a caller there, each named so it can be found.
    assert.equal(d.used_by.length, 3, JSON.stringify(d.used_by));
    assert.ok(d.used_by.some((u) => /after-hours/.test(u)));
    assert.ok(d.used_by.some((u) => /ring group Sales/.test(u)));
    assert.ok(d.used_by.some((u) => /key 3 of the menu Main menu/.test(u)));
    // Never the PIN.
    assert.doesNotMatch(JSON.stringify(res.body), /4823/);
  });

  test('a parking lot sending calls to it is named, whichever way it does', async () => {
    // Where a call left too long goes, and where one sent back to whoever
    // parked it goes when they do not answer. Without the mailbox, either
    // is a caller held for the whole parking time and then told nothing.
    const d = (await api('/voicemail/boxes/11/removal', { token: tokens.admin })).body.data;
    assert.ok(d.used_by.some((u) => /parking lot Dock when nobody collects a call/.test(u)), JSON.stringify(d.used_by));
    assert.ok(d.used_by.some((u) => /parking lot Warehouse when a call sent back/.test(u)), JSON.stringify(d.used_by));
    assert.equal(d.used_by.length, 2, JSON.stringify(d.used_by));
  });

  test('a line\'s mailbox is that line\'s voicemail', async () => {
    const d = (await api('/voicemail/boxes/10/removal', { token: tokens.admin })).body.data;
    assert.equal(d.kind, 'line');
    assert.equal(d.owner.number, '1001');
    assert.equal(d.owner.name, 'Dana');
    assert.equal(d.removable, true);
    assert.equal(d.messages.unheard, 1);
  });

  test('a ring group\'s or a menu\'s mailbox stays while they do', async () => {
    for (const [id, word, name] of [[22, 'ring group', 'Sales'], [23, 'menu', 'Main menu']]) {
      const seen = (await api(`/voicemail/boxes/${id}/removal`, { token: tokens.super })).body.data;
      assert.equal(seen.removable, false);
      assert.match(seen.refusal.message, new RegExp(`belongs to the ${word} ${name}`));
      const res = await api(`/voicemail/boxes/${id}`, { method: 'DELETE', token: tokens.super });
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.match(res.body.error, new RegExp(`Delete the ${word}`));
    }
    assert.equal((await read('SELECT count(*) AS n FROM voicemail_boxes WHERE id IN (22,23)'))[0].n, 2);
  });

  test('only an administrator of that account, and never somebody else\'s', async () => {
    // A person with a phone cannot delete even their own: it is the line's.
    assert.equal((await api('/voicemail/boxes/10', { method: 'DELETE', token: tokens.user })).status, 403);
    assert.equal((await api('/voicemail/boxes/10/removal', { token: tokens.user })).status, 403);
    assert.equal((await api('/voicemail/boxes/20', { method: 'DELETE', token: tokens.user })).status, 404);
    // Another account's administrator is told it does not exist.
    assert.equal((await api('/voicemail/boxes/20', { method: 'DELETE', token: tokens.other })).status, 404);
    assert.equal((await api('/voicemail/boxes/20/removal', { token: tokens.other })).status, 404);
    assert.equal((await api('/voicemail/boxes/20', { method: 'DELETE' })).status, 401);
    assert.equal((await read('SELECT count(*) AS n FROM voicemail_boxes'))[0].n, 7);
  });

  test('a provider takes down an empty mailbox, and does not destroy a customer\'s messages', async () => {
    // Messages in it: the account's to delete, as a single message is.
    const seen = (await api('/voicemail/boxes/20/removal', { token: tokens.reseller })).body.data;
    assert.match(seen.refusal.message, /holds 2 messages/);
    const refused = await api('/voicemail/boxes/20', { method: 'DELETE', token: tokens.reseller });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.match(refused.body.error, /Only the account can delete its own voicemail/);
    assert.equal((await read('SELECT count(*) AS n FROM voicemail_messages WHERE box_id = 20'))[0].n, 2);

    // Empty: ordinary tidying, and theirs to do.
    const at = fill(701, ['greet.wav', 'secret.conf']);
    const res = await api('/voicemail/boxes/21', { method: 'DELETE', token: tokens.reseller });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.kind, 'general');
    assert.equal((await read('SELECT count(*) AS n FROM voicemail_boxes WHERE id = 21'))[0].n, 0);
    assert.equal(fs.existsSync(at), false, 'the folder was left for the next mailbox numbered 701 to inherit');
  });

  test('a shared mailbox goes with its messages, its files and the numbers that rang it', async () => {
    const at = path.join(spool, 'tenant-1', '700');
    const theirs = path.join(spool, 'tenant-2', '700');
    fs.mkdirSync(theirs, { recursive: true });
    fs.writeFileSync(path.join(theirs, 'unavail.wav'), 'x');
    assert.equal(fs.existsSync(path.join(at, 'INBOX', 'msg0000.wav')), true);

    const res = await api('/voicemail/boxes/20', { method: 'DELETE', token: tokens.admin });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.messages, 2);
    assert.deepEqual(res.body.data.numbers_released, ['+12165550100']);
    assert.equal(res.body.data.still_pointing.length, 3);
    assert.equal(res.body.data.voicemail_turned_off, null);

    assert.equal((await read('SELECT count(*) AS n FROM voicemail_boxes WHERE id = 20'))[0].n, 0);
    assert.equal((await read('SELECT count(*) AS n FROM voicemail_messages WHERE box_id = 20'))[0].n, 0);
    assert.equal(fs.existsSync(at), false);
    // The number is the account's still, and says it rings nothing.
    assert.deepEqual(await read('SELECT tenant_id, destination_type, destination_id FROM dids WHERE id = 1'),
      [{ tenant_id: 1, destination_type: 'unrouted', destination_id: null }]);
    // Nothing else was touched: the other number, the other account's
    // mailbox of the same number, and its folder.
    assert.equal((await read('SELECT destination_type FROM dids WHERE id = 2'))[0].destination_type, 'extension');
    assert.equal((await read('SELECT count(*) AS n FROM voicemail_boxes WHERE id = 30'))[0].n, 1);
    assert.equal(fs.existsSync(path.join(theirs, 'unavail.wav')), true);

    // And it is on the record, without the PIN.
    const [entry] = await read("SELECT detail FROM audit_log WHERE action = 'voicemail.box_deleted' AND entity_id = 20");
    assert.ok(entry, 'nothing was written to the activity log');
    assert.match(entry.detail, /"mailbox":"700"/);
    assert.match(entry.detail, /"messages":2/);
    assert.doesNotMatch(entry.detail, /4823/);

    // Gone from the list the page shows.
    const list = (await api('/voicemail/boxes', { token: tokens.admin })).body.data;
    assert.equal(list.some((b) => b.id === 20), false);
    assert.equal((await api('/voicemail/boxes/20', { method: 'DELETE', token: tokens.admin })).status, 404);
  });

  test('a line\'s mailbox takes the line\'s voicemail with it, so it does not come straight back', async () => {
    const at = path.join(spool, 'tenant-1', '1001');
    assert.equal(fs.existsSync(path.join(at, 'greet.wav')), true);
    const res = await api('/voicemail/boxes/10', { method: 'DELETE', token: tokens.admin });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.kind, 'line');
    assert.equal(res.body.data.voicemail_turned_off, '1001');
    assert.equal(fs.existsSync(at), false);

    // The line is still there, and so is the number that rings it.
    const [line] = await read('SELECT number, voicemail_enabled, user_id FROM extensions WHERE id = 11');
    assert.deepEqual(line, { number: '1001', voicemail_enabled: 0, user_id: 99 });
    assert.equal((await read('SELECT destination_type FROM dids WHERE id = 2'))[0].destination_type, 'extension');
    assert.equal((await read('SELECT count(*) AS n FROM voicemail_boxes WHERE extension_id = 11'))[0].n, 0);

    // Whatever makes mailboxes for lines that should have one leaves it alone.
    const synced = await api('/voicemail/sync', { method: 'POST', token: tokens.admin });
    assert.ok(synced.status < 500, JSON.stringify(synced.body));
    assert.equal((await read('SELECT count(*) AS n FROM voicemail_boxes WHERE extension_id = 11'))[0].n, 0);

    // Switched back on, the line gets a new one -- empty, with a PIN of its
    // own, and nothing of the old mailbox in it.
    const on = await api('/extensions/11', { method: 'PATCH', token: tokens.admin, body: { voicemail_enabled: true } });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    const [fresh] = await read('SELECT id, mailbox FROM voicemail_boxes WHERE extension_id = 11');
    assert.ok(fresh && fresh.id !== 10);
    assert.equal(fresh.mailbox, '1001');
    assert.equal((await read('SELECT count(*) AS n FROM voicemail_messages WHERE box_id = ?', fresh.id))[0].n, 0);
  });

  test('any mailbox\'s settings are changed from the same place, a person\'s included', async () => {
    // The page used to send a person's mailbox to Users for its settings.
    const mine = await api('/voicemail/boxes/11', { method: 'PUT', token: tokens.admin, body: { max_seconds: 120, say_caller_id: false, email: 'lobby@acme.example' } });
    assert.equal(mine.status, 200, JSON.stringify(mine.body));
    const [row] = await read('SELECT max_seconds, say_caller_id, email FROM voicemail_boxes WHERE id = 11');
    assert.deepEqual(row, { max_seconds: 120, say_caller_id: 0, email: 'lobby@acme.example' });
    // And the platform can do the same for any account.
    const theirs = await api('/voicemail/boxes/30', { method: 'PUT', token: tokens.super, body: { name: 'Reception' } });
    assert.equal(theirs.status, 200, JSON.stringify(theirs.body));
    assert.equal((await read('SELECT name FROM voicemail_boxes WHERE id = 30'))[0].name, 'Reception');
  });
});

describe('the Voicemail page manages every mailbox', async () => {
  const page = fs.readFileSync(path.join(ROOT, '..', 'web', 'src', 'pages', 'Voicemail.tsx'), 'utf8');

  test('Settings and Delete are on every mailbox, not only the shared ones', () => {
    assert.doesNotMatch(page, /Settings on Users/);
    assert.doesNotMatch(page, /b\.shared\s*\?\s*canEdit/);
    assert.match(page, /\{canEdit && \(\s*<Button size="sm" onClick=\{\(\) => setEditing\(b\)\}>/);
    assert.match(page, /\{canEdit && \(\s*<Button needs="DELETE \/api\/voicemail\/boxes\/:id" size="sm" variant="ghost" onClick=\{\(\) => setRemoving\(b\)\}>/);
  });

  test('every mailbox is listed without having to ask', () => {
    // A mailbox with no messages is exactly the one somebody comes to set up
    // or take away.
    assert.match(page, /useState\(true\);\s*\n[\s\S]{0,200}?const isPlainUser|const \[showAllBoxes, setShowAllBoxes\] = useState\(true\)/);
  });

  test('the confirmation asks the server what the mailbox is, and deletes through the same route', () => {
    assert.match(page, /\/voicemail\/boxes\/\$\{box\.id\}\/removal/);
    assert.match(page, /del\(`\/voicemail\/boxes\/\$\{box\.id\}`\)/);
    // What is refused is said before the button, which is then not offered.
    assert.match(page, /const blocked = Boolean\(data\?\.refusal\)/);
    assert.match(page, /\{!blocked && \(\s*<Button variant="danger"/);
  });
});
