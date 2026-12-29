import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { SUPER } from './helpers/demo.js';
import { chatPortal, until } from './helpers/chat.js';

/**
 * How long chat is kept, what a legal hold keeps, copies of it, and taking
 * one person's words away. Most of this deletes, so most of it is about what
 * is still there afterwards.
 */

const DAY = 86_400_000;
const PASSWORD = 'demo1234';
let chat;
let ids;
before(async () => {
  chat = await chatPortal({ prefix: 'chat-kept-' });
  ids = chat.ids;
});
after(() => chat?.stop());

const sql = (text) => chat.inDb(text);
const all = (query) => sql(`return db.prepare(${JSON.stringify(query)}).all()`);
const run = (query) => sql(`return db.prepare(${JSON.stringify(query)}).run().changes`);
/** What the server says when it is asked to do its rounds, by a clock of our choosing. */
const sweep = (now = Date.now(), { steady = true } = {}) =>
  sql(`
    const { pruneChat } = await import('./src/services/chat-retention.js');
    ${steady ? `db.prepare("INSERT INTO platform_settings (key, value) VALUES ('chat_sweep_clock', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify({ at: ${now} - 3600000, since: ${now} - 2 * 86400000 }));` : ''}
    return pruneChat({ now: ${now} });`);
/** One that was written so long ago, and with it what was written before it. */
const older = (id, days) =>
  run(`UPDATE chat_messages SET created_at = datetime('now', '-${days} days') WHERE id <= ${id} AND created_at > datetime('now', '-${days} days')
         AND tenant_id = (SELECT tenant_id FROM chat_messages WHERE id = ${id})`);
const there = (id) => all(`SELECT id FROM chat_messages WHERE id = ${id}`).length === 1;
const folder = () => path.join(chat.dir, 'chat');
const onDisk = () => (fs.existsSync(folder()) ? fs.readdirSync(folder(), { recursive: true }).filter((f) => fs.statSync(path.join(folder(), f)).isFile()) : []);
const withFile = async (who, c, name, bytes, text) => {
  const file = (await chat.upload(who, c, name, bytes)).body.data;
  return { file, ...(await chat.ok(who, 'POST', `/conversations/${c}/messages`, { text, file_ids: [file.id] })) };
};
const keepFor = (days, more = {}) => chat.as('ann', 'PUT', '/settings', { retention_days: days, ...more });
/** As if it had been chosen long ago. */
const settled = (tenant = ids.tenant) => run(`UPDATE tenants SET chat_retention_set_at = datetime('now', '-30 days') WHERE id = ${tenant}`);
const release = async (id, who = 'ann') => {
  await chat.ok(who, 'POST', `/holds/${id}/release`);
  run(`UPDATE chat_holds SET released_at = datetime('now', '-2 days') WHERE id = ${id}`);
};
const group = (...names) => chat.ok('pat', 'POST', '/conversations', { kind: 'group', user_ids: names.map((n) => ids[n]) });

describe('how long messages are kept', () => {
  test('for ever, until an administrator says otherwise', async () => {
    const c = await group('dee', 'bo');
    const m = await chat.send('pat', c.id, 'years old');
    older(m.id, 4000);
    assert.equal((await chat.ok('ann', 'GET', '/settings')).retention_days, 0);
    const before = all('SELECT count(*) AS n FROM chat_messages')[0].n;
    assert.deepEqual(await sweep(), { messages: 0, files: 0, waiting: false });
    assert.equal(all('SELECT count(*) AS n FROM chat_messages')[0].n, before);
  });

  test('fewer days say what would go, and are not taken without a yes', async () => {
    const c = await group('dee', 'bo');
    const m = await withFile('pat', c.id, 'old.txt', Buffer.from('old'), 'old one');
    older(m.id, 50);
    const asked = await keepFor(30);
    assert.equal(asked.status, 409);
    assert.match(asked.body.error, /older than 30 days and would be deleted for good, with 1 file\./);
    assert.ok(Number(asked.body.details.messages) >= 1);
    assert.equal((await chat.ok('ann', 'GET', '/settings')).retention_days, 0, 'and nothing was changed');
    assert.equal((await keepFor(3)).status, 422, 'a week is the least');
    assert.equal((await chat.as('pat', 'PUT', '/settings', { retention_days: 30, delete_older: true })).status, 403);
    assert.equal((await chat.as('staff', 'PUT', `/settings?tenantId=${ids.tenant}`, { retention_days: 30, delete_older: true })).status, 403);
    const yes = await keepFor(30, { delete_older: true });
    assert.equal(yes.status, 200, yes.text);
    assert.equal(yes.body.data.retention_days, 30);
    assert.equal((await chat.ok('dee', 'GET', '/me')).retention_days, 30, 'everybody it is about is told');
    // A day to change one's mind in.
    await sweep();
    assert.ok(there(m.id));
    settled();
    const done = await sweep();
    assert.ok(done.messages >= 1);
    assert.ok(!there(m.id));
    assert.equal(all("SELECT detail FROM audit_log WHERE action = 'chat.expired'").length, 1);
  });

  test('then what is older goes with its files, and nothing else does', async () => {
    const c = await group('dee', 'bo');
    const old = await withFile('pat', c.id, 'gone.txt', Buffer.from('gone'), 'to go');
    await chat.ok('dee', 'PUT', `/messages/${old.id}/reactions/heart`);
    const answer = await chat.send('dee', c.id, 'an answer', { reply_to: old.id });
    const young = await withFile('pat', c.id, 'stays.txt', Buffer.from('stays'), 'to stay');
    const theirs = await chat.ok('shop', 'POST', '/conversations', { kind: 'channel', name: 'theirs' });
    const other = await chat.send('shop', theirs.id, 'another account');
    run(`UPDATE chat_messages SET created_at = datetime('now', '-31 days') WHERE id <= ${old.id} AND tenant_id = ${ids.tenant}`);
    older(young.id, 29);
    older(answer.id, 29);
    older(other.id, 900);
    // Everything that is not chat, before and after.
    const rest = () => sql(`
      const { createHash } = await import('node:crypto');
      const out = {};
      for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite%'").all())
        if (!/^chat_(messages|files|reactions|mentions|versions)$|^audit_log$|^platform_settings$|sessions$|leader|lease|heartbeat|request/.test(name)) out[name] = createHash('sha256').update(JSON.stringify(db.prepare('SELECT * FROM "' + name + '"').all())).digest('hex');
      return out;`);
    const before = rest();
    const files = onDisk().length;
    await sweep();
    assert.ok(!there(old.id));
    assert.ok(there(young.id) && there(answer.id) && there(other.id));
    const after = rest();
    for (const name of Object.keys(before)) assert.equal(after[name], before[name], `${name} was changed`);
    assert.equal(onDisk().length, files - 1);
    assert.equal(all(`SELECT * FROM chat_reactions WHERE message_id = ${old.id}`).length, 0);
    // And the page goes on as if it had never been.
    const seen = await chat.ok('dee', 'GET', `/conversations/${c.id}/messages`);
    assert.deepEqual(seen.messages.map((m) => m.text), ['an answer', 'to stay']);
    assert.deepEqual(seen.messages[0].reply_to, { id: null, author: '', text: 'An earlier message' });
    assert.equal((await chat.fetchFile('dee', young.file.id)).status, 200);
    assert.equal((await chat.fetchFile('dee', old.file.id)).status, 404);
    // A conversation with nothing left in it is still one.
    older(answer.id, 60);
    older(young.id, 60);
    await sweep();
    assert.deepEqual((await chat.ok('dee', 'GET', `/conversations/${c.id}/messages`)).messages, []);
    assert.equal((await chat.ok('dee', 'GET', '/conversations')).find((x) => x.id === c.id).last_message, null);
    assert.equal((await chat.send('pat', c.id, 'again')).text, 'again');
  });

  test('a clock that jumped deletes nothing', async () => {
    const c = await group('dee', 'bo');
    const m = await chat.send('pat', c.id, 'from today');
    // The server came up ten years on: it waits, and by then somebody has seen it.
    assert.equal((await sweep(Date.now() + 3650 * DAY, { steady: false })).waiting, true);
    assert.equal((await sweep(Date.now(), { steady: false })).waiting, true, 'and again when it is put right');
    assert.ok(there(m.id));
    // It came up in 1980, and somebody wrote before that was put right: as old as those beside it.
    const wrong = await chat.send('pat', c.id, 'dated 1980');
    run(`UPDATE chat_messages SET created_at = '1980-01-01 00:00:00' WHERE id = ${wrong.id}`);
    await sweep();
    assert.ok(there(wrong.id));
    // Off for a week.
    sql(`db.prepare("UPDATE platform_settings SET value = ? WHERE key = 'chat_sweep_clock'").run(JSON.stringify({ at: Date.now() - 7 * 86400000, since: 0 }))`);
    assert.equal((await sweep(Date.now(), { steady: false })).waiting, true);
    run(`UPDATE chat_messages SET created_at = datetime('now') WHERE id = ${wrong.id}`);
  });

  test('more than one piece of it goes', async () => {
    const c = await group('dee', 'bo');
    sql(`const add = db.prepare("INSERT INTO chat_messages (tenant_id, conversation_id, user_id, author_id, author_name, kind, body, client_key, created_at) VALUES (${ids.tenant}, ${c.id}, ${ids.pat}, ${ids.pat}, 'Pat Page', 'text', '', '', datetime('now', '-90 days'))");
         db.transaction(() => { for (let i = 0; i < 1234; i += 1) add.run(); })();`);
    // They have numbers above those of today, which is why the date of what is below counts.
    run(`UPDATE chat_messages SET created_at = datetime('now', '-91 days') WHERE tenant_id = ${ids.tenant}`);
    assert.ok((await sweep()).messages >= 1234);
    assert.equal(all(`SELECT count(*) AS n FROM chat_messages WHERE tenant_id = ${ids.tenant}`)[0].n, 0);
  });
});

describe('a legal hold', () => {
  const place = (who, body) => chat.ok(who, 'POST', '/holds', { reason: 'Smith v. Acme', ...body });

  test('is an administrator’s to place, with a reason, on what they may know of', async () => {
    const secret = await chat.ok('pat', 'POST', '/conversations', { kind: 'group', user_ids: [ids.dee, ids.bo] });
    for (const who of ['pat', 'dee', 'seller', 'eli']) assert.equal((await chat.as(who, 'POST', '/holds', { scope: 'account', reason: 'x' })).status, 403, who);
    assert.equal((await chat.as('ann', 'POST', '/holds', { scope: 'account', reason: '  ' })).status, 422);
    for (const [scope, ref_id] of [['conversation', secret.id], ['conversation', 999_999], ['person', ids.shop], ['person', undefined], ['conversation', undefined]]) {
      assert.equal((await chat.as('ann', 'POST', '/holds', { scope, ref_id, reason: 'x' })).status, 422, `${scope} ${ref_id}`);
    }
    const records = await chat.ok('ann', 'GET', '/records');
    assert.ok(!records.conversations.some((c) => c.id === secret.id), 'nor is a private one listed');
    const hold = await place('ann', { scope: 'account' });
    assert.equal((await chat.as('ann', 'POST', '/holds', { scope: 'account', reason: 'again' })).status, 409);
    assert.equal((await chat.as('shop', 'POST', `/holds/${hold.id}/release`)).status, 404);
    assert.equal((await chat.as('staff', 'POST', `/holds/${hold.id}/release?tenantId=${ids.tenant}`)).status, 403, 'the account’s own');
    assert.equal((await chat.ok('bo', 'GET', '/records')).holds.find((h) => h.id === hold.id).reason, 'Smith v. Acme');
    await release(hold.id, 'bo');
  });

  test('of the platform is seen by the account, without its reason, and not lifted by it', async () => {
    const hold = await chat.ok('staff', 'POST', `/holds?tenantId=${ids.tenant}`, { scope: 'account', reason: 'Order 12-345, sealed' });
    const text = (await chat.as('ann', 'GET', '/records')).text;
    assert.match(text, /your phone company/);
    assert.doesNotMatch(text, /12-345/);
    assert.equal(all("SELECT detail FROM audit_log WHERE detail LIKE '%12-345%'").length, 0);
    assert.equal((await chat.as('ann', 'POST', `/holds/${hold.id}/release`)).status, 403);
    assert.deepEqual((await chat.ok('staff', 'GET', `/records?tenantId=${ids.tenant}`)).conversations, [], 'and no conversation is named to the platform');
    await chat.ok('staff', 'POST', `/holds/${hold.id}/release?tenantId=${ids.tenant}`);
    run(`UPDATE chat_holds SET released_at = datetime('now', '-2 days') WHERE id = ${hold.id}`);
  });

  test('keeps what was written before it was changed or deleted, and shows it to nobody in the conversation', async () => {
    const c = await group('dee', 'bo');
    const free = await chat.send('pat', c.id, 'nobody minds');
    await chat.ok('pat', 'DELETE', `/messages/${free.id}`);
    assert.equal(all('SELECT * FROM chat_versions').length, 0, 'without a hold nothing is kept');
    const hold = await place('bo', { scope: 'conversation', ref_id: c.id });
    const word = `zq${crypto.randomBytes(8).toString('hex')}`;
    const m = await withFile('pat', c.id, 'deal.txt', Buffer.from('the deal'), `we knew ${word}`);
    await chat.ok('pat', 'PATCH', `/messages/${m.id}`, { text: 'we did not know' });
    await chat.ok('pat', 'DELETE', `/messages/${m.id}`);
    const kept = all(`SELECT what, body, done_by FROM chat_versions WHERE message_id = ${m.id} ORDER BY id`);
    assert.deepEqual(kept.map((v) => [v.what, v.done_by]), [['edited', ids.pat], ['deleted', ids.pat]]);
    assert.ok(!kept[0].body.includes(word), 'encrypted like the message');
    assert.equal((await chat.fetchFile('dee', m.file.id)).status, 404);
    assert.equal(all(`SELECT status FROM chat_files WHERE id = ${m.file.id}`)[0].status, 'held');
    assert.ok(!(await chat.as('dee', 'GET', `/conversations/${c.id}/messages`)).text.includes(word));
    assert.ok(!(await chat.ok('dee', 'GET', `/conversations/${c.id}/files`)).files.length);
    const files = onDisk().length;
    await sweep();
    assert.equal(onDisk().length, files);
    // Released, it stays a day, and then is as gone as it would have been.
    await chat.ok('bo', 'POST', `/holds/${hold.id}/release`);
    await sweep();
    assert.equal(all(`SELECT * FROM chat_versions WHERE message_id = ${m.id}`).length, 2);
    run(`UPDATE chat_holds SET released_at = datetime('now', '-2 days') WHERE id = ${hold.id}`);
    await sweep();
    assert.equal(all('SELECT * FROM chat_versions').length, 0);
    assert.equal(onDisk().length, files - 1);
  });

  test('stops the days, on the account, a conversation, or a person', async () => {
    await keepFor(30, { delete_older: true });
    settled();
    const [a, b] = [await group('dee', 'bo'), await chat.ok('pat', 'POST', '/conversations', { kind: 'group', user_ids: [ids.bo, ids.ann] })];
    const one = async (c, who, text) => {
      const m = await chat.send(who, c.id, text);
      return m.id;
    };
    const inA = await one(a, 'pat', 'in a, dee can read it');
    const byDee = await one(a, 'dee', 'by dee');
    const inB = await one(b, 'pat', 'in b, dee is not');
    // Dee came late to b, and saw this and no more.
    await chat.ok('pat', 'POST', `/conversations/${b.id}/members`, { user_ids: [ids.dee] });
    const seen = await one(b, 'bo', 'dee was here');
    await chat.ok('pat', 'DELETE', `/conversations/${b.id}/members/${ids.dee}`);
    const unseen = await one(b, 'bo', 'dee was gone');
    const age = () => run(`UPDATE chat_messages SET created_at = datetime('now', '-60 days') WHERE tenant_id = ${ids.tenant}`);
    age();
    const account = await place('ann', { scope: 'account' });
    assert.equal((await sweep()).messages, 0);
    const person = await place('ann', { scope: 'person', ref_id: ids.dee });
    await release(account.id);
    await sweep();
    assert.deepEqual([inA, byDee, inB, seen, unseen].map(there), [true, true, false, true, false]);
    const conversation = await place('bo', { scope: 'conversation', ref_id: a.id });
    await release(person.id);
    await sweep();
    assert.deepEqual([inA, byDee, seen].map(there), [true, true, false]);
    await release(conversation.id, 'bo');
    await sweep();
    assert.deepEqual([inA, byDee].map(there), [false, false]);
    await keepFor(0);
  });

  test('on a person goes on when their login is deleted', async () => {
    const made = await chat.call('/users', { method: 'POST', token: chat.tokens.ann, body: { email: 'gus@acme.demo.com', name: 'Gus Gone', role: 'customer_admin', password: 'Long enough 1 pass' } });
    assert.equal(made.status, 201, made.text);
    const gus = made.body.data?.id ?? made.body.id;
    const c = await chat.ok('pat', 'POST', '/conversations', { kind: 'group', user_ids: [ids.bo, gus] });
    const could = await chat.send('pat', c.id, 'gus could read this');
    const hold = await place('ann', { scope: 'person', ref_id: gus });
    const res = await chat.call(`/users/${gus}`, { method: 'DELETE', token: chat.tokens.ann, body: {} });
    assert.ok(res.status < 300, res.text);
    assert.equal(all(`SELECT * FROM users WHERE id = ${gus}`).length, 0);
    const later = await chat.send('pat', c.id, 'gus could not');
    await chat.ok('pat', 'DELETE', `/messages/${could.id}`);
    await chat.ok('pat', 'DELETE', `/messages/${later.id}`);
    assert.deepEqual(all('SELECT message_id FROM chat_versions').map((v) => v.message_id), [could.id]);
    const { people, holds } = await chat.ok('ann', 'GET', '/records');
    assert.deepEqual(people.find((p) => p.id === gus), { id: gus, name: 'Gus Gone', email: '', gone: true });
    assert.match(holds.find((h) => h.id === hold.id).what, /Gus Gone/);
    await release(hold.id);
    await sweep();
  });

  test('keeps the account from being deleted', async () => {
    const made = await chat.call('/tenants', { method: 'POST', token: chat.tokens.staff, body: { name: 'Held Ltd', admin_email: 'x@held.demo.com', admin_name: 'X', admin_password: 'Long enough 1 pass', reseller_id: all(`SELECT reseller_id FROM tenants WHERE id = ${ids.tenant}`)[0].reseller_id } });
    const tenant = made.body.data?.id ?? made.body.tenant?.id ?? made.body.id;
    assert.ok(tenant, made.text);
    fs.mkdirSync(path.join(folder(), String(tenant)), { recursive: true });
    fs.writeFileSync(path.join(folder(), String(tenant), 'x.enc'), 'x');
    const hold = await chat.ok('staff', 'POST', `/holds?tenantId=${tenant}`, { scope: 'account', reason: 'an order' });
    const remove = () => chat.call(`/tenants/${tenant}`, { method: 'DELETE', token: chat.tokens.staff, body: { confirm: 'Held Ltd' } });
    const refused = await remove();
    assert.equal(refused.status, 409, refused.text);
    assert.match(refused.body.error, /team chat under legal hold/);
    assert.equal(all(`SELECT id FROM tenants WHERE id = ${tenant}`).length, 1);
    await chat.ok('staff', 'POST', `/holds/${hold.id}/release?tenantId=${tenant}`);
    // A recording on hold is no different.
    run(`INSERT INTO recordings (tenant_id, started_at, path, legal_hold) VALUES (${tenant}, datetime('now'), 'x.wav', 1)`);
    assert.match((await remove()).body.error, /1 call recording under legal hold/);
    run(`DELETE FROM recordings WHERE tenant_id = ${tenant}`);
    const done = await remove();
    assert.ok(done.status < 300, done.text);
    for (const t of ['chat_holds', 'chat_versions', 'chat_exports', 'chat_periods', 'chat_messages', 'chat_files']) assert.equal(all(`SELECT 1 FROM ${t} WHERE tenant_id = ${tenant}`).length, 0, t);
    assert.ok(!fs.existsSync(path.join(folder(), String(tenant))));
  });
});

/** The files in a zip, by name. */
function unzip(zip) {
  const out = {};
  let at = zip.readUInt32LE(zip.length - 22 + 16);
  while (zip.readUInt32LE(at) === 0x02014b50) {
    const [packed, name, extra, note, local] = [zip.readUInt32LE(at + 20), zip.readUInt16LE(at + 28), zip.readUInt16LE(at + 30), zip.readUInt16LE(at + 32), zip.readUInt32LE(at + 42)];
    const from = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    out[zip.toString('utf8', at + 46, at + 46 + name)] = zlib.inflateRawSync(zip.subarray(from, from + packed));
    at += 46 + name + extra + note;
  }
  return out;
}

describe('a copy', () => {
  const ask = (who, body) => chat.as(who, 'POST', '/exports', { password: PASSWORD, reason: 'Subject access request', scope: 'account', ...body });
  const ready = async (who, id) => {
    let e;
    await until('the copy', async () => (e = (await chat.ok(who, 'GET', '/records')).exports.find((x) => x.id === id)).status !== 'building', 20_000);
    assert.equal(e.status, 'ready', e.why);
    return e;
  };
  const fetchPart = async (who, id, n = 1) => {
    const res = await fetch(`${chat.base}/chat/exports/${id}/parts/${n}`, { headers: { authorization: `Bearer ${chat.tokens[who]}` } });
    return { status: res.status, headers: res.headers, bytes: Buffer.from(await res.arrayBuffer()) };
  };

  test('is an administrator’s, with their password and a reason, and nobody else’s', async () => {
    for (const who of ['pat', 'eli', 'seller', 'staff', 'twin']) assert.equal((await ask(who, {})).status, 403, who);
    assert.equal((await ask('ann', { password: 'not it' })).status, 422);
    assert.equal((await ask('ann', { password: undefined })).status, 422);
    assert.equal((await ask('ann', { reason: '' })).status, 422);
    assert.equal((await ask('ann', { scope: 'people', ref_ids: [ids.shop] })).status, 422);
    assert.equal((await ask('ann', { from: '2026-02-31x' })).status, 422);
    assert.equal(all('SELECT * FROM chat_exports').length, 0);
    assert.equal(all("SELECT * FROM audit_log WHERE action = 'chat.exported' AND detail LIKE '%wrong password%'").length, 1);
  });

  test('has what was asked for and no more, with a checksum that is right', async () => {
    const dm = await chat.ok('pat', 'POST', '/conversations', { kind: 'dm', user_ids: [ids.dee] });
    const c = await chat.ok('pat', 'POST', '/conversations', { kind: 'group', user_ids: [ids.bo, ids.ann] });
    const word = `zq${crypto.randomBytes(8).toString('hex')}`;
    const file = crypto.randomBytes(300_000);
    const m = await withFile('pat', dm.id, 'Plan “B”/../x.bin', file, `=SUM(1) ${word}, "quoted"\nsecond line`);
    await chat.ok('dee', 'PUT', `/messages/${m.id}/reactions/heart`);
    await chat.send('bo', c.id, 'not for dee');
    const theirs = await chat.ok('shop', 'POST', '/conversations', { kind: 'channel', name: 'elsewhere' });
    await chat.send('shop', theirs.id, 'another account altogether');

    const res = await ask('ann', { scope: 'people', ref_ids: [ids.dee] });
    assert.equal(res.status, 202, res.text);
    const e = await ready('ann', res.body.data.id);
    const got = await fetchPart('ann', e.id);
    assert.equal(got.status, 200);
    assert.equal(got.headers.get('cache-control'), 'private, no-store');
    assert.equal(crypto.createHash('sha256').update(got.bytes).digest('hex'), e.parts[0].sha256);
    const files = unzip(got.bytes);
    const text = Object.entries(files).filter(([n]) => n.endsWith('.csv')).map(([, d]) => d.toString()).join('\n');
    assert.ok(text.includes(word));
    assert.match(text, /\t'=SUM/, 'not run by a spreadsheet');
    assert.doesNotMatch(text, /not for dee|another account/);
    const [name] = Object.keys(files).filter((n) => n.includes('/files/') && n.endsWith('x.bin'));
    assert.ok(name && !name.includes('..'), name);
    assert.ok(files[name].equals(file));
    assert.match(files['README.txt'].toString(), /Subject access request/);
    const sums = files['SHA256SUMS.txt'].toString().trim().split('\n').map((l) => l.split('  '));
    assert.deepEqual(sums.map(([, n]) => n).sort(), Object.keys(files).filter((n) => n !== 'SHA256SUMS.txt').sort());
    for (const [sum, n] of sums) assert.equal(crypto.createHash('sha256').update(files[n]).digest('hex'), sum, n);

    // On the disk it is encrypted, and the word is in nothing the server keeps or prints.
    for (const f of onDisk()) assert.ok(!fs.readFileSync(path.join(folder(), f)).includes(word) && f.endsWith('.enc'), f);
    assert.ok(!chat.output.join('').includes(word));
    // Another administrator sees that it was made, and is not given it.
    const seen = (await chat.ok('bo', 'GET', '/records')).exports.find((x) => x.id === e.id);
    assert.deepEqual([seen.mine, seen.reason], [false, 'Subject access request']);
    for (const who of ['bo', 'shop']) assert.equal((await fetchPart(who, e.id)).status, 404, who);
    for (const who of ['pat', 'staff', 'twin']) assert.equal((await fetchPart(who, e.id)).status, 403, who);
    for (const n of [0, 2, 'x']) assert.equal((await fetchPart('ann', e.id, n)).status, 404);
    const log = all("SELECT action, detail FROM audit_log WHERE action LIKE 'chat.export%' ORDER BY id").map((a) => a.action);
    assert.ok(log.includes('chat.exported') && log.includes('chat.export_downloaded'));
    assert.equal(all(`SELECT * FROM audit_log WHERE detail LIKE '%${PASSWORD}%' OR detail LIKE '%${word}%'`).length, 0);

    // A week, and it is gone; the note that it was made is not.
    run(`UPDATE chat_exports SET ready_at = datetime('now', '-8 days') WHERE id = ${e.id}`);
    sql("(await import('./src/services/chat-export.js')).sweepExports()");
    assert.equal((await fetchPart('ann', e.id)).status, 404);
    assert.ok(!onDisk().some((f) => f.includes(`export-${e.id}`)));
    assert.equal((await chat.ok('bo', 'GET', '/records')).exports.find((x) => x.id === e.id).status, 'gone');
  });

  test('has the days asked for, and earlier versions under a hold', async () => {
    const c = await group('dee', 'bo');
    const early = await chat.send('pat', c.id, 'early bird');
    const late = await chat.send('pat', c.id, 'first wording');
    older(early.id, 40);
    const hold = await chat.ok('bo', 'POST', '/holds', { scope: 'conversation', ref_id: c.id, reason: 'x' });
    await chat.ok('pat', 'PATCH', `/messages/${late.id}`, { text: 'second wording' });
    const from = new Date(Date.now() - 2 * DAY).toISOString().slice(0, 10);
    const to = new Date().toISOString().slice(0, 10);
    const e = await ready('bo', (await ask('bo', { scope: 'conversation', ref_ids: [c.id], from, to })).body.data.id);
    const files = unzip((await fetchPart('bo', e.id)).bytes);
    const text = Object.values(files).map(String).join('\n');
    assert.match(text, /second wording/);
    assert.match(files['earlier-versions.csv'].toString(), /first wording/);
    assert.doesNotMatch(text, /early bird/);
    assert.equal((await ask('bo', { scope: 'conversation', ref_ids: [c.id], from: to, to: from })).status, 422);
    assert.equal((await ask('bo', { scope: 'conversation', ref_ids: [c.id], to: '2020-01-01' })).status, 422, 'nothing in it');
    await chat.ok('ann', 'DELETE', `/exports/${e.id}`);
    assert.equal((await fetchPart('bo', e.id)).status, 404);
    await release(hold.id, 'bo');
  });

  test('comes in parts when there is a lot, and one that was cut off is not left hanging', async () => {
    const c = await group('dee', 'bo');
    for (const n of [1, 2, 3]) await withFile('pat', c.id, `big${n}.bin`, crypto.randomBytes(14 * 1024 * 1024), `big ${n}`);
    const e = await ready('bo', (await ask('bo', { scope: 'conversation', ref_ids: [c.id] })).body.data.id);
    assert.ok(e.parts.length >= 3, String(e.parts.length));
    const names = [];
    for (let n = 1; n <= e.parts.length; n += 1) names.push(...Object.keys(unzip((await fetchPart('bo', e.id, n)).bytes)));
    assert.equal(names.filter((n) => /big\d\.bin/.test(n)).length, 3);
    assert.equal(new Set(names).size, names.length);
    run(`INSERT INTO chat_exports (tenant_id, user_id, reason, scope, beat_at) VALUES (${ids.tenant}, ${ids.ann}, 'x', 'account', datetime('now'))`);
    assert.equal((await ask('ann', {})).status, 409, 'one at a time');
    run("UPDATE chat_exports SET beat_at = datetime('now', '-1 hour') WHERE status = 'building'");
    sql("(await import('./src/services/chat-export.js')).sweepExports()");
    assert.match((await chat.ok('ann', 'GET', '/records')).exports[0].why, /restarted/);
  });

  test('is not in the account’s own download, which says how much there is', async () => {
    const res = await fetch(`${chat.base}/tenants/${ids.tenant}/export.zip`, { headers: { authorization: `Bearer ${chat.tokens.ann}` } });
    assert.equal(res.status, 200);
    const files = unzip(Buffer.from(await res.arrayBuffer()));
    const counts = JSON.parse(files['account.json']).team_chat;
    assert.ok(counts.messages > 0 && counts.files > 0);
    assert.doesNotMatch(Object.values(files).map(String).join('\n'), /second wording|not for dee/);
  });
});

describe('erasing what one person wrote', () => {
  const erase = (who, id, body = {}, q = '') => chat.as(who, 'POST', `/records/people/${id}/erase${q}`, { password: PASSWORD, confirm: 'Dee Dunn', ...body });

  test('takes the words, the files and the name, and leaves what others wrote and what is held', async () => {
    const c = await group('dee', 'bo');
    const mine = await withFile('dee', c.id, 'dee.txt', Buffer.from('dee'), 'by dee');
    const others = await withFile('pat', c.id, 'pat.txt', Buffer.from('pat'), 'thank you Dee Dunn');
    await chat.ok('dee', 'PUT', `/messages/${others.id}/reactions/heart`);
    await chat.ok('pat', 'PUT', `/messages/${mine.id}/reactions/heart`);
    const kept = await chat.ok('dee', 'POST', '/conversations', { kind: 'group', user_ids: [ids.bo, ids.pat] });
    const held = await chat.send('dee', kept.id, 'held words');
    const hold = await chat.ok('bo', 'POST', '/holds', { scope: 'conversation', ref_id: kept.id, reason: 'x' });

    for (const who of ['pat', 'dee', 'seller']) assert.equal((await erase(who, ids.dee)).status, 403, who);
    assert.equal((await erase('shop', ids.dee)).status, 404);
    assert.equal((await erase('ann', ids.dee, { password: 'no' })).status, 422);
    assert.equal((await erase('ann', ids.dee, { confirm: 'Dee' })).status, 422);
    assert.ok(there(mine.id));
    const asked = await chat.ok('ann', 'GET', `/records/people/${ids.dee}`);
    assert.equal(asked.held, 1);

    const page = await chat.listen('pat');
    const before = onDisk().length;
    const done = await erase('ann', ids.dee);
    assert.equal(done.status, 200, done.text);
    assert.equal(done.body.data.held, 1);
    assert.equal(done.body.data.messages, asked.messages - 1);
    await until('the page to be told', () => page.chat().some((x) => x.kind === 'reset'));
    assert.equal(onDisk().length, before - done.body.data.files);
    const now = (await chat.ok('pat', 'GET', `/conversations/${c.id}/messages`)).messages;
    assert.deepEqual([now.find((m) => m.id === mine.id).deleted, now.find((m) => m.id === mine.id).author], [true, 'Somebody who has left']);
    assert.deepEqual(now.find((m) => m.id === others.id).reactions, []);
    assert.equal(now.find((m) => m.id === others.id).text, 'thank you Dee Dunn');
    assert.equal((await chat.fetchFile('pat', others.file.id)).status, 200);
    assert.equal((await chat.ok('pat', 'GET', `/messages/${held.id}`)).text, 'held words');
    assert.equal(all(`SELECT * FROM chat_messages WHERE id = ${mine.id}`)[0].body, '');
    // Dee goes on writing.
    assert.equal((await chat.send('dee', c.id, 'still here')).author, 'Dee Dunn');
    await release(hold.id, 'bo');
  });

  test('also when their login is gone, and then nothing says they were ever here', async () => {
    const made = await chat.call('/users', { method: 'POST', token: chat.tokens.ann, body: { email: 'hal@acme.demo.com', name: 'Hal Hart', role: 'customer_admin', password: 'Long enough 1 pass' } });
    const hal = made.body.data?.id ?? made.body.id;
    const c = await chat.ok('pat', 'POST', '/conversations', { kind: 'group', user_ids: [ids.bo, ids.dee] });
    await chat.ok('pat', 'POST', `/conversations/${c.id}/members`, { user_ids: [hal] });
    run(`UPDATE users SET password_hash = (SELECT password_hash FROM users WHERE id = ${ids.ann}) WHERE id = ${hal}`);
    chat.tokens.hal = await chat.login('hal@acme.demo.com');
    const m = await chat.send('hal', c.id, 'hal was here');
    await chat.call(`/users/${hal}`, { method: 'DELETE', token: chat.tokens.ann, body: {} });
    assert.match((await chat.as('pat', 'GET', `/conversations/${c.id}/messages`)).text, /Hal Hart/);
    assert.equal((await chat.as('staff', 'POST', `/records/people/${hal}/erase?tenantId=${ids.tenant}`, { password: PASSWORD, confirm: 'Hal Hart' })).status, 200);
    const text = (await chat.as('pat', 'GET', `/conversations/${c.id}/messages`)).text;
    assert.doesNotMatch(text, /Hal Hart|hal was here/);
    assert.ok(there(m.id), 'its place is kept');
    assert.ok(!(await chat.ok('ann', 'GET', '/records')).people.some((p) => p.id === hal));
  });
});

describe('erasing somebody who was called something else before', () => {
  const PERSON = (email, name) => sql(`
    const ann = db.prepare('SELECT * FROM users WHERE id = ${ids.ann}').get();
    return Number(db.prepare("INSERT INTO users (email, name, password_hash, role, account_kind, tenant_id, reseller_id, portal_password_at, personal_portal) VALUES (?, ?, ?, 'customer_user', 'phone', ?, ?, datetime('now'), 1)")
      .run('${email}', '${name}', ann.password_hash, ann.tenant_id, ann.reseller_id).lastInsertRowid);`);
  const lines = (c) => all(`SELECT body FROM chat_messages WHERE conversation_id = ${c}`).length;
  const said = async (c) => (await chat.ok('bo', 'GET', `/conversations/${c}/messages`)).messages.map((m) => m.text).join('\n');

  test('every name they had goes, and their name does not come back when the login is deleted', async () => {
    const ivy = PERSON('ivy@acme.demo.com', 'Ivy Ink');
    chat.tokens.ivy = await chat.login('ivy@acme.demo.com');
    const first = await group('dee', 'bo');
    await chat.ok('pat', 'POST', `/conversations/${first.id}/members`, { user_ids: [ivy] });
    await chat.send('ivy', first.id, 'ivy wrote this');
    run(`UPDATE users SET name = 'Ivy Newname' WHERE id = ${ivy}`);
    const second = await group('dee', 'bo');
    await chat.ok('pat', 'POST', `/conversations/${second.id}/members`, { user_ids: [ivy] });
    assert.match(await said(first.id), /added Ivy Ink/);
    assert.match(await said(second.id), /added Ivy Newname/);
    const before = lines(first.id) + lines(second.id);

    const done = await chat.as('ann', 'POST', `/records/people/${ivy}/erase`, { password: PASSWORD, confirm: 'Ivy Newname' });
    assert.equal(done.status, 200, done.text);
    for (const c of [first.id, second.id]) assert.doesNotMatch(await said(c), /Ivy/);
    assert.equal(lines(first.id) + lines(second.id), before - 2, 'the two lines about them, and nothing else');
    assert.deepEqual(all(`SELECT DISTINCT name FROM chat_periods WHERE person_id = ${ivy}`), [{ name: '' }]);

    await chat.call(`/users/${ivy}`, { method: 'DELETE', token: chat.tokens.ann, body: {} });
    const people = (await chat.ok('ann', 'GET', '/records')).people;
    assert.ok(!JSON.stringify(people).includes('Ivy'), JSON.stringify(people));
  });

  test('also when the login is gone and the list knows them by one of their names', async () => {
    const jo = PERSON('jo@acme.demo.com', 'Jo One');
    const first = await group('dee', 'bo');
    await chat.ok('pat', 'POST', `/conversations/${first.id}/members`, { user_ids: [jo] });
    run(`UPDATE users SET name = 'Jo Two' WHERE id = ${jo}`);
    const second = await group('dee', 'bo');
    await chat.ok('pat', 'POST', `/conversations/${second.id}/members`, { user_ids: [jo] });
    await chat.call(`/users/${jo}`, { method: 'DELETE', token: chat.tokens.ann, body: {} });
    const { name } = (await chat.ok('ann', 'GET', '/records')).people.find((p) => p.id === jo);
    assert.ok(['Jo One', 'Jo Two'].includes(name), name);

    assert.equal((await chat.as('ann', 'POST', `/records/people/${jo}/erase`, { password: PASSWORD, confirm: name })).status, 200);
    for (const c of [first.id, second.id]) assert.doesNotMatch(await said(c), /Jo One|Jo Two/);
    assert.ok(!(await chat.ok('ann', 'GET', '/records')).people.some((p) => p.id === jo));
  });
});

test('a database from before this keeps everything, and knows who was in what', async () => {
  const before = all('SELECT id, conversation_id, user_id, body FROM chat_messages');
  const members = all('SELECT count(*) AS n FROM chat_members')[0].n;
  sql(`
    for (const t of ['chat_period_on_insert', 'chat_period_on_return', 'chat_period_on_leave', 'chat_period_on_delete']) db.exec('DROP TRIGGER ' + t);
    for (const t of ['chat_periods', 'chat_holds', 'chat_versions', 'chat_exports']) db.exec('DROP TABLE ' + t);
    db.exec('DROP INDEX idx_chat_messages_author; ALTER TABLE chat_messages DROP COLUMN author_id; ALTER TABLE tenants DROP COLUMN chat_retention_days; ALTER TABLE tenants DROP COLUMN chat_retention_set_at');
    return 0;`);
  for (let i = 0; i < 2; i += 1) sql("(await import('./src/db/index.js')).migrate()");
  assert.deepEqual(all('SELECT id, conversation_id, user_id, body FROM chat_messages'), before);
  assert.equal(all('SELECT count(*) AS n FROM chat_periods')[0].n, members);
  assert.equal(all('SELECT count(*) AS n FROM chat_messages WHERE author_id IS NOT user_id')[0].n, 0);
  assert.equal(all('SELECT count(*) AS n FROM tenants WHERE chat_retention_days <> 0')[0].n, 0);
  assert.equal((await sweep()).messages, 0);
});

test('the data protection page says how it is kept', async () => {
  const res = await chat.call('/compliance', { token: chat.tokens.ann });
  assert.equal(res.status, 200, res.text);
  const { chat: kept } = (res.body.data ?? res.body).retention;
  assert.deepEqual([kept.on, kept.days, kept.overdue], [true, 0, 0]);
  assert.ok(kept.messages > 0);
  assert.ok(SUPER);
});
