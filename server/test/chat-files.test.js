import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { chatPortal, until } from './helpers/chat.js';
import { pictureIn } from '../src/lib/picture-size.js';
import { leaveFree, roomFor } from '../src/lib/disk-room.js';
import { DISK } from '../../scripts/lib/watchdog.mjs';

/**
 * Files in chat: who is given one, what one may be, how much there is room
 * for, and that one is gone from the disk when it is gone from the page.
 */

const MB = 1024 * 1024;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAYAAAC56t6BAAAAEklEQVR42mP8z8BQz0AEYBxVSF+FAP5FDvcfRYWgAAAAAElFTkSuQmCC', 'base64');
const head = (type, ...bytes) => Buffer.concat([Buffer.from(type), Buffer.from(bytes)]);

let chat;
let ids;
let room;
before(async () => {
  chat = await chatPortal({ prefix: 'chat-files-' });
  ids = chat.ids;
  room = await chat.ok('pat', 'POST', '/conversations', { kind: 'group', user_ids: [ids.dee, ids.bo] });
});
after(() => chat?.stop());

const folder = () => path.join(chat.dir, 'chat');
/** Everything on the disk for files in chat, by path. */
const onDisk = () => (fs.existsSync(folder()) ? fs.readdirSync(folder(), { recursive: true }).filter((f) => fs.statSync(path.join(folder(), f)).isFile()) : []);
const row = (id) => chat.inDb(`return db.prepare('SELECT * FROM chat_files WHERE id = ${id}').get() ?? null`);
const stored = async (who, c, name, bytes) => {
  const res = await chat.upload(who, c, name, bytes);
  assert.equal(res.status, 200, res.text);
  return res.body.data;
};
const sent = async (who, c, name, bytes, text = '') => {
  const file = await stored(who, c, name, bytes);
  return { file, message: await chat.ok(who, 'POST', `/conversations/${c}/messages`, { text, file_ids: [file.id] }) };
};

describe('a file', () => {
  test('arrives in parts and is given back as it was, and is on the disk only encrypted', async () => {
    const word = `zq${crypto.randomBytes(9).toString('hex')}`;
    const bytes = Buffer.concat([Buffer.from(`${word}\n`), crypto.randomBytes(2 * MB), Buffer.from(word)]);
    const { message, file } = await sent('pat', room.id, `Offer ${word}.pdf`, bytes, 'Here it is');
    assert.deepEqual(message.files.map((f) => [f.name, f.bytes, f.picture]), [[`Offer ${word}.pdf`, bytes.length, false]]);
    const got = await chat.fetchFile('dee', file.id);
    assert.equal(got.status, 200);
    assert.ok(got.bytes.equals(bytes));
    assert.equal(row(file.id).sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
    // The database, the file and what the server printed.
    for (const f of fs.readdirSync(chat.dir, { recursive: true }).map((x) => path.join(chat.dir, x)).filter((f) => fs.statSync(f).isFile())) {
      assert.ok(!fs.readFileSync(f).includes(word), `${f} has it in the clear`);
    }
    assert.ok(!chat.output.join('').includes(word));
    assert.deepEqual(onDisk().filter((f) => f.includes('.parts')), [], 'the parts are gone');
    assert.equal(fs.statSync(path.join(folder(), `${row(file.id).path}.enc`)).mode & 0o777, 0o600);
  });

  test('needs no words with it, and a list and a quotation say what it is', async () => {
    const { message, file } = await sent('pat', room.id, 'plan.txt', Buffer.from('a plan'));
    assert.equal(message.text, '');
    assert.equal((await chat.ok('dee', 'GET', '/conversations')).find((c) => c.id === room.id).last_message.text, 'A file: plan.txt');
    const reply = await chat.send('dee', room.id, 'thanks', { reply_to: message.id });
    assert.equal(reply.reply_to.text, 'A file: plan.txt');
    const picture = await sent('pat', room.id, 'x.png', PNG);
    assert.equal((await chat.ok('dee', 'GET', '/conversations')).find((c) => c.id === room.id).last_message.text, 'A picture');
    // Its words can go and the file stays; with no file there have to be some.
    await chat.ok('pat', 'PATCH', `/messages/${picture.message.id}`, { text: 'a word' });
    await chat.ok('pat', 'PATCH', `/messages/${picture.message.id}`, { text: '' });
    assert.equal((await chat.as('dee', 'PATCH', `/messages/${reply.id}`, { text: '' })).status, 422);
    const list = await chat.ok('dee', 'GET', `/conversations/${room.id}/files`);
    assert.deepEqual(list.files.slice(0, 2).map((f) => [f.name, f.author, f.message_id]), [['x.png', 'Pat Page', picture.message.id], ['plan.txt', 'Pat Page', message.id]]);
    assert.ok(list.files.some((f) => f.id === file.id));
  });

  test('goes from the disk with its message, for everybody', async () => {
    const { message, file } = await sent('pat', room.id, 'gone.txt', Buffer.from('soon gone'));
    const at = path.join(folder(), `${row(file.id).path}.enc`);
    assert.ok(fs.existsSync(at));
    assert.deepEqual((await chat.ok('pat', 'DELETE', `/messages/${message.id}`)).files, []);
    assert.ok(!fs.existsSync(at));
    for (const who of ['pat', 'dee']) assert.equal((await chat.fetchFile(who, file.id)).status, 404);
    assert.equal(row(file.id).name, '');
    assert.ok(!(await chat.ok('dee', 'GET', `/conversations/${room.id}/files`)).files.some((f) => f.id === file.id));
  });
});

describe('who is given one', () => {
  test('the people in the conversation, and nobody else by any way in', async () => {
    const { file, message } = await sent('pat', room.id, 'private.txt', Buffer.from('only for us'));
    const waiting = await stored('pat', room.id, 'waiting.txt', Buffer.from('not sent yet'));
    for (const id of [file.id, waiting.id]) {
      for (const who of ['ann', 'shop']) assert.equal((await chat.fetchFile(who, id)).status, 404, who);
      for (const who of ['staff', 'twin', 'seller', 'eli']) assert.equal((await chat.fetchFile(who, id)).status, 403, who);
      const nobody = await fetch(`${chat.base}/chat/files/${id}?token=${chat.tokens.pat}`);
      assert.equal(nobody.status, 401, 'an address on its own opens nothing');
    }
    assert.equal((await chat.fetchFile('dee', file.id)).status, 200);
    assert.equal((await chat.fetchFile('dee', waiting.id)).status, 404, 'nor is one that was not sent');
    // Nor can anybody else finish, change, take away or send it.
    for (const who of ['dee', 'ann', 'shop']) {
      assert.equal((await chat.part(who, waiting.id, 0, Buffer.from('not sent yet'))).status, 404);
      assert.equal((await chat.as(who, 'POST', `/files/${waiting.id}/done`)).status, 404);
      assert.equal((await chat.as(who, 'DELETE', `/files/${waiting.id}`)).status, 404);
    }
    assert.equal((await chat.as('dee', 'POST', `/conversations/${room.id}/messages`, { text: '', file_ids: [waiting.id] })).status, 404);
    assert.equal((await chat.as('dee', 'POST', `/conversations/${room.id}/messages`, { text: '', file_ids: [file.id] })).status, 404);
    // One that was sent is not one's own to take away on its own, nor to send twice.
    assert.equal((await chat.as('pat', 'DELETE', `/files/${file.id}`)).status, 404);
    assert.equal((await chat.as('pat', 'POST', `/conversations/${room.id}/messages`, { text: 'again', file_ids: [file.id] })).status, 404);
    const other = await chat.ok('pat', 'POST', '/conversations', { kind: 'dm', user_ids: [ids.ann] });
    assert.equal((await chat.as('pat', 'POST', `/conversations/${other.id}/messages`, { text: 'x', file_ids: [waiting.id] })).status, 422, 'nor in another conversation');
    assert.ok(message.id);
    await chat.ok('pat', 'DELETE', `/files/${waiting.id}`);
    assert.equal(row(waiting.id).path, '');
  });

  test('not somebody who came later, nor who was taken out', async () => {
    const group = await chat.ok('pat', 'POST', '/conversations', { kind: 'group', user_ids: [ids.dee, ids.bo] });
    const early = (await sent('pat', group.id, 'early.txt', Buffer.from('early'))).file;
    await chat.ok('pat', 'POST', `/conversations/${group.id}/members`, { user_ids: [ids.ann] });
    assert.equal((await chat.fetchFile('ann', early.id)).status, 404);
    assert.deepEqual((await chat.ok('ann', 'GET', `/conversations/${group.id}/files`)).files, []);
    assert.equal((await chat.ok('ann', 'POST', '/search', { q: 'early' })).results.length, 0);
    const late = (await sent('pat', group.id, 'late.txt', Buffer.from('late'))).file;
    assert.equal((await chat.fetchFile('ann', late.id)).status, 200);
    const begun = await chat.ok('ann', 'POST', `/conversations/${group.id}/files`, { name: 'mine.txt', bytes: 4 });
    await chat.ok('pat', 'DELETE', `/conversations/${group.id}/members/${ids.ann}`);
    assert.equal((await chat.fetchFile('ann', late.id)).status, 404);
    assert.equal((await chat.part('ann', begun.id, 0, Buffer.from('mine'))).status, 200, 'what is on its way may arrive');
    assert.equal((await chat.as('ann', 'POST', `/conversations/${group.id}/messages`, { file_ids: [begun.id], text: '' })).status, 404, 'and goes nowhere');
    await chat.ok('ann', 'DELETE', `/files/${begun.id}`);
  });

  test('and nobody while chat is off', async () => {
    const { file } = await sent('pat', room.id, 'off.txt', Buffer.from('off'));
    await chat.ok('ann', 'PUT', '/settings', { enabled: false });
    assert.ok((await chat.fetchFile('dee', file.id)).status >= 400);
    await chat.ok('ann', 'PUT', '/settings', { enabled: true });
    assert.equal((await chat.fetchFile('dee', file.id)).status, 200);
  });
});

describe('what one may be', () => {
  test('whatever is in it, it is handed out as something to save that may do nothing', async () => {
    const page = Buffer.from('<!doctype html><script>alert(document.domain)</script>');
    for (const [name, bytes, type] of [
      ['page.html', page, 'application/octet-stream'],
      ['drawing.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), 'application/octet-stream'],
      ['photo.png', page, 'application/octet-stream'],
      ['notes.txt', PNG, 'image/png'],
    ]) {
      const { file } = await sent('pat', room.id, name, bytes);
      assert.equal(file.picture, type.startsWith('image/'), name);
      const { headers } = await chat.fetchFile('dee', file.id);
      assert.equal(headers.get('content-type'), type, name);
      assert.match(headers.get('content-disposition'), /^attachment; /);
      assert.match(headers.get('content-security-policy'), /default-src 'none'; sandbox/);
      assert.equal(headers.get('x-content-type-options'), 'nosniff');
      assert.match(headers.get('cache-control'), /no-store/);
    }
  });

  test('not a program, by its name or by what it is', async () => {
    for (const name of ['setup.exe', 'invoice.pdf.EXE', 'run.ps1', 'x.lnk', 'photo.jpg.scr', 'a.hta. ', 'photo.\u202Egpj.exe', 'tool.py', 'a.appref-ms', 'b.library-ms', 'c.search-ms', 'd.settingcontent-ms', 'e.website', 'f.scpt', 'g.workflow', 'h.SearchConnector-ms']) {
      const res = await chat.upload('pat', room.id, name, Buffer.from('x'));
      assert.equal(res.status, 422, name);
      assert.match(res.body.error, /Programs cannot be sent/);
    }
    const before = onDisk().length;
    for (const bytes of [head('MZ', 0x90, 0), head('\x7fELF', 2)]) assert.equal((await chat.upload('pat', room.id, 'report.pdf', bytes)).status, 422);
    assert.equal(onDisk().length, before, 'and nothing of it is kept');
  });

  test('its name is one line, of no folder, that reads as it is', async () => {
    for (const [typed, kept] of [
      ['..\\..\\Windows\\evil\u202E.txt', 'evil.txt'], ['/etc/passwd', 'passwd'], ['a\nb\r\tc".txt', 'abc_.txt'], ['   ', 'file'], ['...', 'file'],
      ['Zoë 你好.pdf', 'Zoë 你好.pdf'], [`${'x'.repeat(400)}.docx`, `${'x'.repeat(195)}.docx`],
    ]) {
      const file = await stored('pat', room.id, typed, Buffer.from('x'));
      assert.equal(file.name, kept);
      const { headers } = await chat.fetchFile('pat', file.id);
      assert.ok(headers.get('content-disposition').endsWith(`filename*=UTF-8''${encodeURIComponent(kept)}`), kept);
      await chat.ok('pat', 'DELETE', `/files/${file.id}`);
    }
  });

  test('a picture is known by its first bytes, with its size, or is not one', () => {
    assert.deepEqual(pictureIn(PNG), { type: 'image/png', width: 2, height: 3 });
    assert.deepEqual(pictureIn(head('GIF89a', 5, 0, 7, 0)), { type: 'image/gif', width: 5, height: 7 });
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc4, 0, 3, 0, 0xff, 0xff, 0xc2, 0, 11, 8, 0, 9, 0, 6, 1, 1, 1]);
    assert.deepEqual(pictureIn(jpeg), { type: 'image/jpeg', width: 6, height: 9 });
    const webp = (kind, rest) => Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP'), Buffer.from(kind), Buffer.alloc(4), Buffer.from(rest)]);
    assert.deepEqual(pictureIn(webp('VP8X', [0, 0, 0, 0, 9, 0, 0, 4, 0, 0])), { type: 'image/webp', width: 10, height: 5 });
    assert.deepEqual(pictureIn(webp('VP8 ', [0, 0, 0, 0x9d, 1, 0x2a, 8, 0, 6, 0])), { type: 'image/webp', width: 8, height: 6 });
    assert.deepEqual(pictureIn(webp('VP8L', [0x2f, 3 | (4 << 6 & 0xff), 4 >> 2 | 0 | (1 << 6 & 0), 0, 0]))?.type, 'image/webp');
    for (const no of [Buffer.alloc(0), PNG.subarray(0, 18), head('GIF89a'), Buffer.from([0xff, 0xd8, 0xff]), jpeg.subarray(0, 18), Buffer.from('<svg/>'), head('GIF89a', 0, 0, 0, 0)]) assert.equal(pictureIn(no), null);
  });
});

describe('how much there is room for', () => {
  const begin = (who, bytes, name = 'big.bin') => chat.as(who, 'POST', `/conversations/${room.id}/files`, { name, bytes });
  test('25 MB in one, and what is said is what has to come', async () => {
    assert.match((await begin('pat', 25 * MB + 1)).body.error, /25 MB at most\. This one is 26 MB\./, 'and not "this one is 25 MB"');
    assert.match((await begin('pat', 0)).body.error, /empty/);
    const { body: { data } } = await begin('pat', MB);
    assert.deepEqual([data.parts, data.part_bytes], [2, 900 * 1024]);
    assert.equal((await chat.part('pat', data.id, 0, Buffer.alloc(900 * 1024 - 1))).status, 422);
    assert.equal((await chat.part('pat', data.id, 2, Buffer.alloc(1))).status, 422);
    assert.equal((await chat.part('pat', data.id, 0, Buffer.alloc(MB + 1))).status, 413);
    assert.equal((await chat.as('pat', 'PUT', `/files/${data.id}/parts/0`, { a: 1 })).status, 415);
    await chat.part('pat', data.id, 1, Buffer.alloc(MB - 900 * 1024));
    const early = await chat.as('pat', 'POST', `/files/${data.id}/done`);
    assert.equal(early.status, 409);
    assert.equal(early.body.details.missing, '0');
    assert.equal((await chat.as('pat', 'POST', `/conversations/${room.id}/messages`, { text: 'x', file_ids: [data.id] })).status, 409, 'nor is half of one sent');
    assert.equal((await chat.part('pat', data.id, 0, Buffer.alloc(900 * 1024))).status, 200);
    assert.equal((await chat.as('pat', 'POST', `/files/${data.id}/done`)).status, 200);
    assert.equal((await chat.as('pat', 'POST', `/files/${data.id}/done`)).status, 200, 'said twice, it is the same one');
    await chat.ok('pat', 'DELETE', `/files/${data.id}`);
  });

  test('ten in a message, twenty waiting, and 500 MB a person a day of what arrived, whatever became of it', async () => {
    const mine = [];
    for (let i = 0; i < 20; i += 1) mine.push((await begin('dee', 25 * MB)).body.data.id);
    assert.match((await begin('dee', 1)).body.error, /too many files waiting/);
    assert.equal((await chat.as('dee', 'POST', `/conversations/${room.id}/messages`, { text: '', file_ids: mine.slice(0, 11) })).status, 422);
    for (const id of mine) await chat.ok('dee', 'DELETE', `/files/${id}`);
    // Twenty of the largest, begun and stopped before a byte of them arrived:
    // somebody pressing Try again over a bad line. They did not use the day up.
    const again = await begin('dee', 2 * MB);
    assert.equal(again.status, 201, again.text);
    await chat.ok('dee', 'DELETE', `/files/${again.body.data.id}`);
    // One that arrived whole counts, also once it is gone.
    chat.inDb(`db.prepare("UPDATE chat_files SET bytes = ?, content_type = 'application/octet-stream' WHERE id = ?").run(${499 * MB}, ${mine[0]})`);
    assert.equal((await begin('dee', 2 * MB)).status, 409);
    assert.equal((await begin('bo', 2 * MB)).status, 201, 'which is that person’s');
    chat.inDb(`db.prepare("UPDATE chat_files SET created_at = datetime('now', '-25 hours') WHERE id = ?").run(${mine[0]})`);
    assert.equal((await begin('dee', 2 * MB)).status, 201);
  });

  test('one stopped part of the way counts for what had arrived, so stopping each one near its end does not get round the day', async () => {
    const part = 900 * 1024;
    const sumOf = () => chat.inDb(`return db.prepare("SELECT coalesce(sum(bytes), 0) AS b FROM chat_files WHERE user_id = ${ids.bo} AND created_at > datetime('now', '-1 day')").get().b`);
    const already = sumOf();
    // Stopped before a byte came: nothing.
    const none = (await begin('bo', 2 * MB)).body.data;
    await chat.ok('bo', 'DELETE', `/files/${none.id}`);
    assert.equal(row(none.id).bytes, 0);
    // Two of its three parts came, and then it was stopped.
    const most = (await begin('bo', 2 * MB)).body.data;
    assert.equal(most.parts, 3);
    for (const n of [0, 1]) assert.equal((await chat.part('bo', most.id, n, crypto.randomBytes(part))).status, 200);
    await chat.ok('bo', 'DELETE', `/files/${most.id}`);
    assert.deepEqual([row(most.id).status, row(most.id).bytes], ['removed', 2 * part]);
    // Refused once it was whole, as a program: all of it had arrived.
    const program = (await begin('bo', 10, 'notes.txt')).body.data;
    await chat.part('bo', program.id, 0, Buffer.from('MZ\x90\x00\x03\x00\x00\x00\x04\x00', 'latin1'));
    assert.equal((await chat.as('bo', 'POST', `/files/${program.id}/done`)).status, 422);
    assert.deepEqual([row(program.id).status, row(program.id).bytes], ['removed', 10]);
    // Exactly the day's most, with what came before, and 1 MB more: refused
    // only because the stopped ones are counted.
    const filler = chat.inDb(`return Number(db.prepare("INSERT INTO chat_files (tenant_id, conversation_id, user_id, bytes, path, status, content_type) VALUES (${ids.tenant}, ${room.id}, ${ids.bo}, ${500 * MB - already - MB}, '', 'removed', 'application/octet-stream')").run().lastInsertRowid)`);
    const res = await begin('bo', MB);
    assert.equal(res.status, 409, res.text);
    assert.match(res.body.error, /in a day/);
    chat.inDb(`db.prepare("UPDATE chat_files SET created_at = datetime('now', '-25 hours') WHERE id IN (${filler}, ${most.id}, ${program.id})").run()`);
    assert.equal(sumOf(), already);
  });

  test('what the platform gives the account, which only the platform says', async () => {
    const used = (await chat.ok('ann', 'GET', '/settings')).file_bytes;
    const at = `/platform?tenantId=${ids.tenant}`;
    assert.equal((await chat.as('ann', 'PUT', at, { storage_mb: 1 })).status, 403);
    assert.equal((await chat.as('seller', 'PUT', at, { storage_mb: 1 })).status, 403);
    const now = await chat.ok('staff', 'PUT', at, { storage_mb: Math.ceil(used / MB) });
    assert.equal(now.allowed, true, 'and it changes nothing else');
    const res = await begin('pat', 2 * MB);
    assert.equal(res.status, 409);
    assert.match(res.body.error, /this account has for files in chat is used up/);
    assert.equal((await chat.as('pat', 'POST', `/conversations/${room.id}/messages`, { text: 'words still go' })).status, 201);
    await chat.ok('staff', 'PUT', at, { storage_mb: 5120 });
  });

  test('none where an administrator turned files off, and those that are here stay', async () => {
    const { file } = await sent('pat', room.id, 'here.txt', Buffer.from('here'));
    const settings = { edit_minutes: 1440, user_delete: true };
    await chat.ok('ann', 'PUT', '/settings', { ...settings, files: false });
    assert.equal((await chat.ok('pat', 'GET', '/me')).can_send_files, false);
    assert.equal((await begin('pat', 5)).status, 403);
    assert.equal((await chat.fetchFile('dee', file.id)).status, 200);
    await chat.ok('ann', 'PUT', '/settings', { ...settings, files: true });
    assert.equal((await begin('pat', 5)).status, 201);
  });

  test('none once the disk is as full as the watchdog warns about', async () => {
    const GB = 1024 ** 3;
    // The two agree on where that is, on a small disk, an ordinary one and a very large one.
    for (const total of [4 * GB, 40 * GB, 250 * GB, 4000 * GB]) {
      const line = Math.max(DISK.alwaysFailBelow, Math.min(total * (DISK.warnPercent / 100), DISK.neverWarnAbove));
      assert.equal(leaveFree(total, {}), line);
      const statfs = () => ({ bsize: 4096, blocks: total / 4096, bavail: (line + 10 * MB) / 4096 });
      assert.equal(roomFor(9 * MB, '/x/y', { statfs, env: {} }), true);
      assert.equal(roomFor(11 * MB, '/x/y', { statfs, env: {} }), false);
      assert.equal(roomFor(11 * MB, '/x/y', { statfs, env: { CHAT_MIN_FREE_MB: '100' } }), true);
    }
    const full = await chatPortal({ prefix: 'chat-full-', env: { CHAT_MIN_FREE_MB: '99999999999' } });
    try {
      const dm = await full.ok('pat', 'POST', '/conversations', { kind: 'dm', user_ids: [full.ids.dee] });
      const res = await full.upload('pat', dm.id, 'a.txt', Buffer.from('x'));
      assert.equal(res.status, 409);
      assert.match(res.body.error, /no room for files at the moment/);
      await full.send('pat', dm.id, 'words still go');
      assert.ok(!fs.existsSync(path.join(full.dir, 'chat')));
    } finally {
      full.stop();
    }
  });
});

describe('what is left behind', () => {
  test('an upload that was never sent goes after a day, and nothing else does', async () => {
    const half = (await chat.ok('pat', 'POST', `/conversations/${room.id}/files`, { name: 'half.bin', bytes: MB })).id;
    await chat.part('pat', half, 1, Buffer.alloc(MB - 900 * 1024));
    const whole = (await stored('pat', room.id, 'whole.txt', Buffer.from('whole'))).id;
    const young = (await stored('pat', room.id, 'young.txt', Buffer.from('young'))).id;
    const old = (await sent('pat', room.id, 'old.txt', Buffer.from('old'))).file.id;
    // Something in the folder that is none of ours.
    fs.writeFileSync(path.join(folder(), 'README'), 'left by somebody');
    const swept = chat.inDb(`db.prepare("UPDATE chat_files SET created_at = datetime('now', '-25 hours') WHERE id IN (${half}, ${whole}, ${old})").run();
      const { sweepChatFiles } = await import('./src/services/chat-files.js'); return sweepChatFiles();`);
    assert.ok(swept.unsent >= 2 && !swept.stuck, JSON.stringify(swept));
    assert.equal(row(half), null);
    assert.equal(row(whole), null);
    for (const id of [young, old]) assert.equal((await chat.fetchFile('pat', id)).status, 200);
    assert.equal(fs.readFileSync(path.join(folder(), 'README'), 'utf8'), 'left by somebody');
    assert.deepEqual(onDisk().filter((f) => f.includes('.parts')), []);
    // Every file there has a row, and every row a file.
    const paths = chat.inDb("return db.prepare(\"SELECT path FROM chat_files WHERE status = 'stored'\").all().map((f) => f.path + '.enc')");
    assert.deepEqual(onDisk().filter((f) => f !== 'README').sort(), paths.sort());
  });

  test('one that could not be deleted is not handed out, and is tried again', async () => {
    const { file, message } = await sent('pat', room.id, 'stuck.txt', Buffer.from('stuck'));
    const at = path.join(folder(), `${row(file.id).path}.enc`);
    fs.renameSync(at, `${at}.aside`);
    fs.mkdirSync(at);
    await chat.ok('pat', 'DELETE', `/messages/${message.id}`);
    assert.equal((await chat.fetchFile('pat', file.id)).status, 404);
    assert.notEqual(row(file.id).path, '', 'it is remembered that it is still there');
    fs.rmdirSync(at);
    fs.renameSync(`${at}.aside`, at);
    chat.inDb("const { sweepChatFiles } = await import('./src/services/chat-files.js'); return sweepChatFiles();");
    assert.ok(!fs.existsSync(at));
  });

  test('an account that is deleted takes its folder with it, and no other', async () => {
    const dir = (id) => path.join(folder(), String(id));
    await sent('pat', room.id, 'ours.txt', Buffer.from('ours'));
    const made = chat.inDb(`return Number(db.prepare("INSERT INTO tenants (name, slug, reseller_id) SELECT 'Short Lived', 'short-lived', reseller_id FROM tenants WHERE id = ${ids.tenant}").run().lastInsertRowid)`);
    for (const id of [made, `${made}0`]) {
      fs.mkdirSync(dir(id), { recursive: true });
      fs.writeFileSync(path.join(dir(id), 'f.enc'), 'x');
    }
    const refused = chat.inDb(`const f = await import('./src/services/chat-files.js'); return ['${ids.tenant}', ${made}, 0, -1, '../', '', null, 1.5].map((id) => f.removeAccountFiles(id))`);
    assert.ok(refused.every((r) => r === false), 'not while it is there, and nothing that is not an account');
    const res = await chat.call(`/tenants/${made}`, { method: 'DELETE', token: chat.tokens.staff, body: { confirm: 'Short Lived' } });
    assert.equal(res.status, 200, res.text);
    assert.ok(!fs.existsSync(dir(made)));
    assert.ok(fs.existsSync(dir(`${made}0`)) && fs.readdirSync(dir(ids.tenant)).length > 0);
    fs.rmSync(dir(`${made}0`), { recursive: true });
  });

  test('a row cannot name a file outside the folder', async () => {
    const outside = path.join(chat.dir, 'outside.txt');
    fs.writeFileSync(outside, 'not chat');
    const { file, message } = await sent('pat', room.id, 'a.txt', Buffer.from('a'));
    chat.inDb(`db.prepare("UPDATE chat_files SET path = '../outside.txt' WHERE id = ${file.id}").run()`);
    assert.equal((await chat.fetchFile('pat', file.id)).status, 410);
    await chat.ok('pat', 'DELETE', `/messages/${message.id}`);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'not chat');
  });
});

describe('looking for a word', () => {
  const found = async (who, q, more = {}) => (await chat.ok(who, 'POST', '/search', { q, ...more })).results;
  test('finds what was written and what files are called, newest first, in any case and without accents', async () => {
    const dm = await chat.ok('pat', 'POST', '/conversations', { kind: 'dm', user_ids: [ids.dee] });
    const one = await chat.send('pat', dm.id, 'The Núñez invoice is late');
    const two = await chat.send('dee', dm.id, `${'long '.repeat(40)}INVOICE for nunez ${'more '.repeat(60)}`);
    const three = (await sent('pat', dm.id, 'Nunez invoice March.pdf', Buffer.from('x'))).message;
    const all = await found('dee', 'invoice NUNEZ');
    assert.deepEqual(all.map((r) => r.message_id), [three.id, two.id, one.id]);
    assert.deepEqual([all[2].before, all[2].match, all[2].after], ['The Núñez ', 'invoice', ' is late']);
    assert.deepEqual([all[0].file, all[0].match, all[0].author], ['Nunez invoice March.pdf', '', 'Pat Page']);
    assert.ok(all[1].before.startsWith('…') && all[1].after.endsWith('…') && all[1].match === 'INVOICE');
    assert.deepEqual((await found('dee', 'nunez', { conversation_id: room.id })).length, 0, 'or in one conversation');
    assert.equal((await found('dee', 'nunez elephant')).length, 0, 'every word of it');
    await chat.ok('dee', 'DELETE', `/messages/${two.id}`);
    await chat.ok('pat', 'PATCH', `/messages/${one.id}`, { text: 'nothing to see' });
    assert.deepEqual((await found('dee', 'nunez')).map((r) => r.message_id), [three.id], 'as it is now');
  });

  test('only in conversations somebody is in, and the words go nowhere', async () => {
    const word = `zq${crypto.randomBytes(9).toString('hex')}`;
    await chat.send('pat', room.id, `${word} here`);
    for (const who of ['pat', 'dee', 'bo']) assert.equal((await found(who, word)).length, 1, who);
    for (const who of ['ann', 'shop']) assert.equal((await found(who, word)).length, 0, who);
    const asked = `zq${crypto.randomBytes(9).toString('hex')}`;
    await found('pat', asked);
    await chat.as('pat', 'POST', '/Search/', { q: asked });
    await chat.as('pat', 'POST', '/search', { q: asked.repeat(20) });
    const { audit, changes } = chat.inDb("return { audit: JSON.stringify(db.prepare('SELECT * FROM audit_log').all()), changes: JSON.stringify(db.prepare('SELECT * FROM chat_events').all()) }");
    for (const where of [audit, changes, chat.output.join('')]) assert.ok(!where.includes(asked) && !where.includes(word));
    for (const q of ['', '   ']) assert.equal((await chat.as('pat', 'POST', '/search', { q })).status, 422);
  });

  test('goes back piece by piece, one search of a person’s at a time', async () => {
    const c = await chat.ok('ann', 'POST', '/conversations', { kind: 'channel', name: 'long', user_ids: [ids.dee] });
    chat.inDb(`const { sealWords } = await import('./src/lib/chat-words.js');
      const add = db.prepare("INSERT INTO chat_messages (tenant_id, conversation_id, user_id, author_name, body) VALUES (${ids.tenant}, ${c.id}, ${ids.ann}, 'Ann Ames', ?)");
      db.transaction(() => { for (let i = 0; i < 3000; i++) add.run(sealWords(i % 50 ? 'filler ' + i : 'needle ' + i)); })();`);
    const pages = [];
    let before;
    for (let i = 0; i < 20; i += 1) {
      const page = await chat.ok('dee', 'POST', '/search', { q: 'needle', ...(before ? { before } : {}) });
      pages.push(...page.results);
      before = page.next;
      if (!before) break;
      assert.ok(page.searched_back_to);
    }
    assert.equal(before, null);
    assert.equal(new Set(pages.map((r) => r.message_id)).size, 60);
    assert.equal(pages.length, 60);
    const both = await Promise.all([1, 2].map(() => chat.as('dee', 'POST', '/search', { q: 'no such thing' })));
    assert.ok(both.every((r) => [200, 429].includes(r.status)) && both.some((r) => r.status === 200));
    await until('the search to be over', async () => (await chat.as('dee', 'POST', '/search', { q: 'needle' })).status === 200);
  });

  test('stops after its time and says where to go on from', async () => {
    const out = chat.inDb(`const { searchFor } = await import('./src/services/chat-search.js');
      const user = db.prepare('SELECT * FROM users WHERE id = ${ids.dee}').get();
      let clock = 0; const now = () => (clock += 600);
      const a = await searchFor(user, { q: 'no such thing' }, { now });
      const b = await searchFor(user, { q: 'needle', before: a.next }, { now });
      return { a, b: b.results.length };`);
    assert.equal(out.a.results.length, 0);
    assert.ok(out.a.next > 0 && out.a.searched_back_to);
    assert.ok(out.b > 0);
  });
});
