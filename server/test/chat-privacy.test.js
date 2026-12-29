import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { chatPortal, until } from './helpers/chat.js';

/**
 * No word of a message is anywhere but in the conversation: not in the
 * database as it is on disk, not in the activity log, not in what the server
 * prints, not in what an open page is told. Looked for by sending words that
 * can be nowhere by chance, in every way there is to send some.
 */

let chat;
let ids;
const SECRET = `zq${crypto.randomBytes(9).toString('hex')}`;
before(async () => {
  chat = await chatPortal({ prefix: 'chat-privacy-' });
  ids = chat.ids;
});
after(() => chat?.stop());

/** Every file the portal keeps, and whether `word` is in it. */
function filesWith(word) {
  const found = [];
  const look = (dir) => {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, f.name);
      if (f.isDirectory()) look(full);
      else if (fs.readFileSync(full).includes(word)) found.push(f.name);
    }
  };
  look(chat.dir);
  return found;
}

describe('where the words are not', () => {
  test('in the database, the activity log, what is printed, or what a page is told', async () => {
    const page = await chat.listen('dee');
    const dm = await chat.ok('pat', 'POST', '/conversations', { kind: 'dm', user_ids: [ids.dee] });
    const group = await chat.ok('pat', 'POST', '/conversations', { kind: 'group', user_ids: [ids.dee, ids.bo] });
    const channel = await chat.ok('ann', 'POST', '/conversations', { kind: 'channel', name: 'plain', user_ids: [ids.pat, ids.dee] });
    let last;
    for (const c of [dm, group, channel]) {
      const m = await chat.send('pat', c.id, `${SECRET} one @Dee Dunn`, { mentions: [ids.dee] });
      last = await chat.send('dee', c.id, `${SECRET} two`, { reply_to: m.id });
      await chat.ok('pat', 'PATCH', `/messages/${m.id}`, { text: `${SECRET} three` });
      await chat.ok('dee', 'DELETE', `/messages/${last.id}`);
      last = await chat.send('dee', c.id, `${SECRET} four`);
    }
    // The ways Express finds a route that a list of addresses may not.
    const { tokens } = chat;
    for (const url of [`/Chat/Conversations/${dm.id}/messages`, `/chat/conversations/${dm.id}/messages/`, `/chat//conversations/${dm.id}/messages`]) {
      await chat.call(url, { method: 'POST', token: tokens.pat, body: { text: `${SECRET} five` } });
    }
    // And the ways to be refused with the words still in hand.
    for (const body of [
      { text: `${SECRET} ${'x'.repeat(8001)}` }, { text: `${SECRET} ${'x'.repeat(40_000)}` }, { text: [`${SECRET}`] }, { text: SECRET, client_key: `${SECRET} !` },
      { text: SECRET, reply_to: 9_999_999 }, { text: SECRET, mentions: [SECRET] },
    ]) {
      const res = await chat.as('pat', 'POST', `/conversations/${dm.id}/messages`, body);
      assert.ok(res.status >= 400 && res.status < 500, res.text);
      assert.ok(!res.text.includes(SECRET), `a refusal says it back: ${res.text}`);
    }
    await chat.as('eli', 'POST', `/conversations/${dm.id}/messages`, { text: SECRET });
    await chat.as('twin', 'POST', `/conversations/${dm.id}/messages`, { text: SECRET });
    await until('the open page to be told of the last', () => page.chat().some((e) => e.message_id === last.id));

    assert.match((await chat.as('dee', 'GET', `/conversations/${dm.id}/messages`)).text, new RegExp(SECRET), 'it is in the conversation');
    assert.deepEqual(filesWith(SECRET), [], 'and in no file');
    assert.ok(!chat.output.join('').includes(SECRET), 'nor printed');
    assert.ok(!page.raw.includes(SECRET), 'nor told');
    const tables = chat.inDb(`const out = [];
      for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all())
        if (JSON.stringify(db.prepare('SELECT * FROM "' + name + '"').all()).includes('${SECRET}')) out.push(name);
      return out;`);
    assert.deepEqual(tables, []);
    // Something wrong with this look, and it would find nothing whatever was there.
    assert.ok(filesWith('Dee Dunn').length > 0);
  });

  test('the activity log says that a channel was made and a message deleted, and nothing of who talks to whom', async () => {
    const log = chat.inDb("return db.prepare(\"SELECT action, entity_id, detail FROM audit_log WHERE action LIKE '%chat%' OR detail LIKE '%/chat%' OR action LIKE '%conversation%'\").all()");
    assert.deepEqual([...new Set(log.map((r) => r.action))].sort(), ['chat.channel_created', 'chat.message_deleted']);
    assert.ok(!JSON.stringify(log).includes('plain'), 'not even the channel’s name');
  });

  test('a change with no words in it is still recorded by the route that makes it', async () => {
    const c = await chat.ok('ann', 'POST', '/conversations', { kind: 'channel', name: 'watched' });
    await chat.ok('ann', 'POST', `/conversations/${c.id}/members`, { user_ids: [ids.pat] });
    await chat.ok('ann', 'DELETE', `/conversations/${c.id}/members/${ids.pat}`);
    await chat.ok('ann', 'PATCH', `/conversations/${c.id}`, { archived: true });
    const log = chat.inDb(`return db.prepare("SELECT action FROM audit_log WHERE entity = 'chat_conversation' AND entity_id = '${c.id}' ORDER BY id").all().map((r) => r.action)`);
    assert.deepEqual(log, ['chat.channel_created', 'chat.people_added', 'chat.person_removed', 'chat.channel_archived']);
  });
});

describe('what is typed comes back as it was typed', () => {
  test('whatever it looks like', async () => {
    const dm = await chat.ok('ann', 'POST', '/conversations', { kind: 'dm', user_ids: [ids.bo] });
    const odd = ['enc:v1:hello', 'enc:v1:YWJj:YWJj:YWJj', '{"t":"no"}', '${CHANNEL(name)}', 'two\nlines\n\tand a tab', '<b>bold</b> & \'quotes\' "too"', '  kept  ', 'Zoë 你好 👩‍🚒'];
    for (const text of odd) {
      const { id } = await chat.send('ann', dm.id, text);
      assert.equal((await chat.ok('bo', 'GET', `/messages/${id}`)).text, text);
      const { body } = chat.inDb(`return db.prepare('SELECT body FROM chat_messages WHERE id = ${id}').get()`);
      assert.match(body, /^enc:v1:/);
      assert.ok(!body.includes(text));
    }
  });

  test('and one that cannot be opened does not take the others with it', async () => {
    const dm = await chat.ok('ann', 'POST', '/conversations', { kind: 'dm', user_ids: [ids.pat] });
    const { id } = await chat.send('ann', dm.id, 'written with another key');
    await chat.send('ann', dm.id, 'and this one is fine');
    chat.inDb(`db.prepare('UPDATE chat_messages SET body = ? WHERE id = ?').run('enc:v1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA==:AAAA', ${id})`);
    const { messages } = await chat.ok('pat', 'GET', `/conversations/${dm.id}/messages`);
    assert.deepEqual(messages.map((m) => m.text), ['This message could not be opened.', 'and this one is fine']);
  });
});

describe('the telephones', () => {
  test('a message is not a change the switch has to be told of', async () => {
    const { autoApplyMiddleware } = await import('../src/services/auto-apply.js');
    const heard = [];
    const ask = (p) => autoApplyMiddleware()({ method: 'POST', path: p }, { on: (what) => heard.push([p, what]) }, () => {});
    ask('/chat/conversations/1/messages');
    ask('/chat/settings');
    assert.deepEqual(heard, []);
    ask('/extensions');
    assert.equal(heard.length, 1, 'as an extension is');
  });
});
