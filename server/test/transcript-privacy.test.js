import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { demoPortal, ADMIN, USER, SUPER } from './helpers/demo.js';

/**
 * What callers said, as text: encrypted where it is kept, read by whoever may
 * hear the message and nobody else, erased with it, and never shown against
 * somebody else's message. And what a call costs the platform, which is not
 * the customer's to read.
 */

const RESELLER = 'admin@northwind.demo.com';
const OTHER = 'admin@sunrise.demo.com';

describe('the words of a message, through the portal', () => {
  let portal;
  let mine;
  let theirs;
  let deleted;
  let recording;
  let gone;
  before(async () => {
    const spool = fs.mkdtempSync(path.join(os.tmpdir(), 'words-spool-'));
    portal = await demoPortal({
      prefix: 'words-',
      env: { VOICEMAIL_DIR: spool, TRANSCRIPTION_PROVIDER: 'simulated', VOICEMAIL_NOTIFY_WITHIN_HOURS: '0' },
    });
    ({ mine, theirs, deleted, gone, recording } = portal.inDb(`
      const box = (email) => db.prepare(\`SELECT b.*, e.user_id FROM voicemail_boxes b JOIN extensions e ON e.id = b.extension_id
        JOIN users u ON u.id = e.user_id WHERE u.email = ?\`).get(email);
      const own = box('${USER}');
      const colleague = db.prepare(\`SELECT b.* FROM voicemail_boxes b JOIN extensions e ON e.id = b.extension_id
        WHERE b.tenant_id = ? AND e.user_id != ?\`).get(own.tenant_id, own.user_id);
      const fs = await import('node:fs');
      fs.mkdirSync('${spool}/tenant-1/x', { recursive: true });
      for (const n of [1, 2]) fs.writeFileSync('${spool}/tenant-1/x/words' + n + '.wav', Buffer.alloc(9000, n));
      const add = (b, n, status = 'stored') => db.prepare(\`INSERT INTO voicemail_messages (tenant_id, box_id, caller_id_num, path, status, transcript, transcript_status, received_at, delivered_to)
        VALUES (?, ?, '2165550100', ?, ?, ?, 'done', datetime('now'), 'b@example.com')\`).run(b.tenant_id, b.id, 'tenant-1/x/words' + n + '.wav', status, 'plain words ' + n).lastInsertRowid;
      const recording = db.prepare(\`INSERT INTO recordings (tenant_id, uniqueid, direction, src, dst, started_at, duration, path, format, bytes, status, transcript, transcript_status)
        VALUES (?, 'words-1', 'inbound', '+15550001234', '1001', datetime('now'), 42, 'tenant-1/words.wav', 'wav', 1, 'stored', 'recorded words', 'done')\`).run(own.tenant_id).lastInsertRowid;
      return { mine: add(own, 1), theirs: add(colleague, 2), deleted: add(own, 3, 'deleted'), gone: add(own, 4, 'missing'), recording };`));
  });
  after(() => portal?.stop());
  let app;
  const as = async (email, p, opts = {}) => {
    // A plain user signs in to the app and not to the portal.
    if (email === USER) app ??= (await portal.call('/auth/mobile/login', { method: 'POST', body: { email, password: 'demo1234', install_id: 'words-phone' } })).body.token;
    return portal.call(p, { ...opts, token: email === USER ? app : await portal.login(email) });
  };
  const inList = async (email, id, query = '') =>
    (await as(email, `/voicemail?limit=500${query}`)).body.data.find((m) => m.id === id);

  test('kept from before the update in the clear, they are read, sealed and read again', async () => {
    assert.equal((await as(ADMIN, `/voicemail/${mine}`)).body.data.transcript, 'plain words 1');
    assert.equal((await as(ADMIN, `/recordings/${recording}`)).body.data.transcript, 'recorded words');
    const out = portal.inDb(`
      const w = await import('./src/services/private-words.js');
      const first = w.tidyWords();
      return { first, again: w.tidyWords(), clear: w.wordsInTheClear(),
        rows: db.prepare("SELECT transcript FROM voicemail_messages WHERE transcript != '' UNION ALL SELECT transcript FROM recordings WHERE transcript != ''").all(),
        gone: db.prepare('SELECT transcript, transcript_status FROM voicemail_messages WHERE id = ${deleted}').get() };`);
    assert.ok(out.first.sealed >= 3 && out.first.erased === 1, JSON.stringify(out.first));
    assert.deepEqual(out.again, { sealed: 0, erased: 0 });
    assert.equal(out.clear, 0);
    assert.ok(out.rows.length >= 3 && out.rows.every((r) => r.transcript.startsWith('enc:v1:')));
    assert.deepEqual(out.gone, { transcript: '', transcript_status: '' });

    assert.equal((await as(ADMIN, `/voicemail/${mine}`)).body.data.transcript, 'plain words 1');
    assert.equal((await inList(ADMIN, theirs)).transcript, 'plain words 2');
    assert.equal((await as(ADMIN, `/recordings/${recording}`)).body.data.transcript, 'recorded words');
  });

  test('a person reads their own, not a colleague’s; another account finds nothing', async () => {
    assert.equal((await inList(USER, mine)).transcript, 'plain words 1');
    assert.equal(await inList(USER, theirs), undefined);
    assert.equal((await as(USER, `/voicemail/${theirs}`)).status, 404);
    assert.equal((await as(OTHER, `/voicemail/${mine}`)).status, 404);
    assert.equal(await inList(OTHER, mine), undefined);
  });

  test('a provider who may not play a message does not read it either', async () => {
    const asked = async () => [(await inList(RESELLER, mine, '&tenantId=1')), (await as(RESELLER, `/voicemail/${mine}`)).body.data];
    for (const m of await asked()) {
      assert.equal(m.playable, false);
      assert.equal(m.transcript, '');
      assert.equal(m.transcript_status, 'done');
    }
    assert.equal((await as(ADMIN, '/recordings/settings', { method: 'PUT', body: { allow_provider_playback: true } })).status, 200);
    for (const m of await asked()) assert.equal(m.transcript, 'plain words 1');
    assert.equal((await as(ADMIN, '/recordings/settings', { method: 'PUT', body: { allow_provider_playback: false } })).status, 200);
    // One deleted on the phone has its words a while longer, for the same people.
    assert.equal((await inList(ADMIN, gone)).transcript, 'plain words 4');
    assert.equal((await inList(RESELLER, gone, '&tenantId=1')).transcript, '');
    // The platform runs the switch, and may play it.
    assert.equal((await as(SUPER, `/voicemail/${mine}`)).body.data.transcript, 'plain words 1');
  });

  test('every other answer that carries a message carries its words, not what is stored', async () => {
    const unread = await as(USER, `/voicemail/${mine}/unread`, { method: 'POST' });
    assert.equal(unread.body.data.transcript, 'plain words 1');
    const moved = await as(ADMIN, `/voicemail/${mine}/folder/Old`, { method: 'POST' });
    assert.equal(moved.body.data.transcript, 'plain words 1');
    const sent = await as(ADMIN, `/voicemail/${mine}/redeliver`, { method: 'POST' });
    assert.equal(sent.body.data?.transcript, 'plain words 1', sent.text);
    const anew = await as(ADMIN, `/voicemail/${theirs}/transcribe`, { method: 'POST' });
    assert.equal(anew.body.data.transcript_status, 'done', anew.text);
    assert.ok(anew.body.data.transcript && !anew.body.data.transcript.startsWith('enc:'));
  });

  test('one that does not open is empty, and the rest of the inbox still answers', async () => {
    portal.inDb(`db.prepare("UPDATE voicemail_messages SET transcript = 'enc:v1:AAAA:BBBB:CCCC' WHERE id = ${theirs}").run()`);
    assert.equal((await inList(ADMIN, theirs)).transcript, '');
    assert.equal((await inList(ADMIN, mine)).transcript, 'plain words 1');
  });

  test('a customer is not given what the platform pays its carrier; whoever provides the service is', async () => {
    const CARRIER = ['carrier_cost_cents', 'carrier_tax_cents', 'carrier_total_cents'];
    const COST = ['cost_cents', 'rate_millicents', 'tax_cents', 'sent_out_cents'];
    const none = (row, fields, where) => { for (const f of fields) assert.ok(!(f in row), `${f} in ${where}`); };
    const usage = (await as(ADMIN, '/billing/usage')).body.data;
    none(usage, CARRIER, 'usage');
    assert.ok('estimated_total_cents' in usage && 'outbound_minutes' in usage);
    const dash = (await as(ADMIN, '/dashboard')).body.data;
    none(dash.usage, CARRIER, 'dashboard');
    assert.ok(dash.recent_calls.length);
    for (const c of dash.recent_calls) none(c, COST, 'dashboard calls');
    for (const who of [ADMIN, USER]) {
      assert.ok((await as(who, '/cdrs?limit=50')).body.data.length, who);
      for (const c of (await as(who, '/cdrs?limit=50')).body.data) none(c, COST, 'calls');
      none((await as(who, '/cdrs/summary')).body.data, COST, 'summary');
      for (const p of ['/cdrs/timeseries?days=365', '/cdrs/top-extensions']) for (const r of (await as(who, p)).body.data) none(r, COST, p);
    }
    const csv = (await as(ADMIN, '/cdrs/export')).text.split('\r\n');
    assert.ok(!csv[0].includes('cost') && csv[1].split(',').length === csv[0].split(',').length, csv[0]);

    const provider = (await as(RESELLER, '/billing/usage?tenantId=1')).body.data;
    for (const f of CARRIER) assert.equal(typeof provider[f], 'number');
    assert.ok('carrier_cost_cents' in (await as(SUPER, '/dashboard?tenantId=1')).body.data.usage);
    const seen = (await as(RESELLER, '/cdrs?tenantId=1&limit=5')).body.data[0];
    assert.ok('cost_cents' in seen && 'rate_millicents' in seen && !('sent_out_cents' in seen));
    assert.match((await as(RESELLER, '/cdrs/export?tenantId=1')).text.split('\r\n')[0], /cost/);
  });

  test('where the plan bills calls, the customer sees the price on the invoice', async () => {
    portal.inDb(`const plan = db.prepare('SELECT plan_id FROM tenants WHERE id = 1').get().plan_id;
      const p = db.prepare('SELECT * FROM plans WHERE id = ?').get(plan);
      db.prepare('UPDATE plans SET usage_billed = 1, call_markup_pct = 50 WHERE id = ?').run(p.reseller_id && p.source_plan_id ? p.source_plan_id : p.id);
      db.prepare("INSERT INTO cdrs (tenant_id,uniqueid,calldate,src,dst,direction,billsec,cost_cents) VALUES (1,'priced',datetime('now'),'1001','12165550100','outbound',60,2)").run()`);
    const call = (await as(ADMIN, '/cdrs?limit=1000')).body.data.find((c) => c.uniqueid === 'priced');
    assert.equal(call.cost_cents, 3);
    assert.ok(!('rate_millicents' in call));
    const raw = (await as(RESELLER, '/cdrs/summary?tenantId=1')).body.data.cost_cents;
    assert.ok(Math.abs((await as(ADMIN, '/cdrs/summary')).body.data.cost_cents - raw * 1.5) < 0.02);
    const csv = (await as(ADMIN, '/cdrs/export')).text;
    assert.match(csv.split('\r\n')[0], /cost/);
    assert.match(csv, /0\.0300,priced/);
  });
});

describe('the words of a message, as the switch reuses its number', () => {
  let db;
  let store;
  let words;
  let dir;
  let at;
  const now = Math.floor(Date.now() / 1000);
  const rows = () => db.prepare('SELECT * FROM voicemail_messages ORDER BY id').all();
  const by = (who) => rows().find((r) => r.caller_id_name === who);
  const leave = (n, who, x) => {
    fs.writeFileSync(`${at}/INBOX/msg000${n}.wav`, Buffer.alloc(5000, x));
    fs.writeFileSync(`${at}/INBOX/msg000${n}.txt`, `[message]\ncallerid="${who}" <1555000${x}>\norigtime=${now - x}\nduration=9\n`);
  };
  const move = (from, to) => { for (const e of ['.wav', '.txt']) fs.renameSync(`${at}/${from}${e}`, `${at}/${to}${e}`); };

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'words-shift-'));
    process.env.DB_PATH = path.join(dir, 'w.db');
    process.env.VOICEMAIL_DIR = path.join(dir, 'spool');
    process.env.FAX_DIR = path.join(dir, 'fax');
    process.env.RECORDINGS_DIR = path.join(dir, 'rec');
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    store = await import('../src/services/voicemail-store.js');
    words = await import('../src/services/private-words.js');
    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
    for (const id of [1, 2]) db.prepare('INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (?,1,?,?,?)').run(id, `T${id}`, `t${id}`, `t${id}.example`);
    for (const id of [1, 2]) db.prepare("INSERT INTO voicemail_boxes (id,tenant_id,mailbox,name,email,status) VALUES (?,?,'100','B','b@example.com','active')").run(id, id);
    at = path.join(dir, 'spool/tenant-1/100');
    for (const f of ['INBOX', 'Old']) fs.mkdirSync(`${at}/${f}`, { recursive: true });
    leave(0, 'Ann', 1);
    leave(1, 'Bob', 2);
    leave(2, 'Cat', 3);
    store.scanSpool();
    for (const r of rows()) {
      db.prepare("UPDATE voicemail_messages SET transcript = ?, transcript_status = 'done', delivery_status = 'sent' WHERE id = ?").run(words.sealWords(`${r.caller_id_name} says`), r.id);
    }
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const says = (who) => words.openWords(by(who)?.transcript);

  test('one deleted on the phone: the others close up and keep their own words', () => {
    move('INBOX/msg0001', 'INBOX/msg0000');
    move('INBOX/msg0002', 'INBOX/msg0001');
    store.scanSpool();
    assert.equal(rows().length, 3);
    assert.equal(by('Ann').status, 'deleted');
    assert.equal(by('Ann').deleted_by, 'phone');
    for (const who of ['Bob', 'Cat']) {
      assert.equal(says(who), `${who} says`);
      assert.equal(by(who).status, 'stored');
      assert.equal(by(who).delivery_status, 'sent', 'emailed a second time');
    }
    assert.equal(by('Bob').path, 'tenant-1/100/INBOX/msg0000.wav');
  });

  test('one saved on the phone keeps its words in the other folder', () => {
    move('INBOX/msg0000', 'Old/msg0000');
    move('INBOX/msg0001', 'INBOX/msg0000');
    store.scanSpool();
    assert.equal(rows().length, 3);
    assert.equal(by('Bob').folder, 'Old');
    assert.equal(says('Bob'), 'Bob says');
    assert.equal(says('Cat'), 'Cat says');
  });

  test('the next caller’s message is a message of its own, and somebody is told', () => {
    fs.rmSync(`${at}/INBOX/msg0000.wav`);
    fs.rmSync(`${at}/INBOX/msg0000.txt`);
    store.scanSpool();
    assert.equal(by('Cat').status, 'missing');
    leave(0, 'Dan', 4);
    store.scanSpool();
    store.scanSpool();
    assert.equal(by('Dan').transcript, '');
    assert.equal(by('Dan').delivery_status, 'pending');
    assert.equal(by('Cat').status, 'deleted');
    assert.equal(rows().length, 4);
  });

  test('a message whose file comes back is the same message', () => {
    db.prepare("UPDATE voicemail_messages SET transcript = ? WHERE caller_id_name = 'Dan'").run(words.sealWords('Dan says'));
    move('INBOX/msg0000', 'INBOX/kept');
    store.scanSpool();
    assert.ok(by('Dan').missing_at);
    words.tidyWords();
    assert.equal(says('Dan'), 'Dan says', 'a disk that was not mounted lost the words');
    move('INBOX/kept', 'INBOX/msg0000');
    store.scanSpool();
    assert.equal(by('Dan').status, 'stored');
    assert.equal(by('Dan').missing_at, null);
    assert.equal(says('Dan'), 'Dan says');
  });

  test('gone from the switch for a week, the words go; deleted, they go at the next pass', () => {
    assert.equal(says('Cat'), '', 'a deleted message kept its words');
    db.prepare("UPDATE voicemail_messages SET status = 'missing', missing_at = datetime('now', '-8 days') WHERE caller_id_name = 'Dan'").run();
    assert.equal(words.tidyWords().erased, 1);
    assert.equal(by('Dan').transcript, '');
  });

  test('a transcription that ends after the message was deleted leaves no words', async () => {
    const { settleTranscript } = await import('../src/services/voicemail-transcribe.js');
    settleTranscript(by('Ann').id, { status: 'done', text: 'too late' });
    assert.equal(by('Ann').transcript, '');
  });

  test('saving into a number a deleted message still holds', () => {
    const bob = by('Bob');
    // Bob's is Old/msg0000. Deleted in the portal, its row keeps the path.
    for (const e of ['.wav', '.txt']) fs.rmSync(`${at}/Old/msg0000${e}`);
    db.prepare("UPDATE voicemail_messages SET status = 'deleted' WHERE id = ?").run(bob.id);
    leave(1, 'Eve', 5);
    store.scanSpool();
    const eve = store.moveToFolder(by('Eve'), 'Old');
    assert.equal(eve.path, 'tenant-1/100/Old/msg0000.wav');
  });

  test('no more than 200 of each kind a pass, and every one in the end', () => {
    const add = db.prepare("INSERT INTO voicemail_messages (tenant_id, box_id, path, transcript) VALUES (2, 2, ?, 'in the clear')");
    for (let i = 0; i < 450; i++) add.run(`tenant-2/100/INBOX/x${i}.wav`);
    words.lookAgain();
    assert.deepEqual([1, 2, 3, 4].map(() => words.tidyWords().sealed), [200, 200, 50, 0]);
    assert.equal(words.wordsInTheClear(), 0);
  });

  test('the text message carries the words, and the outbox does not keep them', async () => {
    process.env.SMS_PROVIDER = 'simulated';
    const { notifyBySms } = await import('../src/services/voicemail-sms.js');
    db.prepare("UPDATE voicemail_boxes SET sms_notify = '+12165550123' WHERE id = 1").run();
    db.prepare("UPDATE voicemail_messages SET transcript = ?, received_at = datetime('now') WHERE caller_id_name = 'Eve'").run(words.sealWords('meet me at noon'));
    const after = await notifyBySms(by('Eve').id);
    assert.equal(after.sms_status, 'sent', after.sms_error);
    const kept = db.prepare("SELECT body, redacted FROM sms_messages WHERE purpose = 'voicemail'").get();
    assert.match(kept.body, /Voicemail from/);
    assert.ok(!kept.body.includes('noon'));
    assert.equal(kept.redacted, 1);
  });

  test('a service that writes only English says so', async () => {
    const t = await import('../src/services/transcription.js');
    const note = (env) => {
      Object.assign(process.env, env);
      t.resetTranscriptionProvider();
      return t.speechLanguageNote();
    };
    assert.match(note({ TRANSCRIPTION_PROVIDER: 'telnyx', TRANSCRIPTION_MODEL: '' }), /English only/);
    assert.equal(note({ TRANSCRIPTION_MODEL: 'openai/whisper-large-v3-turbo' }), '');
    assert.match(note({ TRANSCRIPTION_MODEL: 'whisper-small.en' }), /English only/);
    assert.equal(note({ TRANSCRIPTION_PROVIDER: 'openai', TRANSCRIPTION_MODEL: '' }), '');
    assert.equal(note({ TRANSCRIPTION_PROVIDER: 'simulated' }), '');
    assert.equal(note({ TRANSCRIPTION_PROVIDER: 'off' }), '');
  });
});
