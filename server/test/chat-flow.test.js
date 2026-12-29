import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { chatPortal, until, wait } from './helpers/chat.js';

/** Writing, reading, being called by name, changing one's mind, and catching up. */

let chat;
let ids;
before(async () => {
  chat = await chatPortal({ prefix: 'chat-flow-' });
  ids = chat.ids;
});
after(() => chat?.stop());

const channel = (name, people, who = 'ann') => chat.ok(who, 'POST', '/conversations', { kind: 'channel', name, user_ids: people.map((p) => ids[p]) });
const listed = async (who, c) => (await chat.ok(who, 'GET', '/conversations')).find((x) => x.id === c.id);

describe('what there is to read', () => {
  test('is what others wrote since, until it is read; and reading does not go backwards', async () => {
    const c = await channel('unread', ['pat', 'dee']);
    const before = (await chat.ok('pat', 'GET', '/me')).unread_total;
    const [one, two, three] = [await chat.send('ann', c.id, 'one'), await chat.send('dee', c.id, 'two'), await chat.send('ann', c.id, 'three')];
    assert.equal((await listed('pat', c)).unread, 3);
    assert.equal((await chat.ok('pat', 'GET', '/me')).unread_total, before + 3);
    assert.equal((await listed('ann', c)).unread, 0, 'not one’s own, nor what was above it');
    await chat.ok('pat', 'POST', `/conversations/${c.id}/read`, { message_id: two.id });
    assert.equal((await listed('pat', c)).unread, 1);
    await chat.ok('pat', 'POST', `/conversations/${c.id}/read`, { message_id: one.id });
    assert.equal((await listed('pat', c)).unread, 1, 'an older tab does not undo it');
    await chat.ok('ann', 'DELETE', `/messages/${three.id}`);
    assert.equal((await listed('pat', c)).unread, 0, 'a deleted message is nothing to read');
    await chat.ok('pat', 'POST', `/conversations/${c.id}/read`, { message_id: Number.MAX_SAFE_INTEGER });
    await chat.send('ann', c.id, 'four');
    assert.equal((await listed('pat', c)).unread, 1, 'and nobody has read what is not written yet');
    await chat.ok('pat', 'PATCH', `/conversations/${c.id}/me`, { notify: 'none' });
    assert.equal((await chat.ok('pat', 'GET', '/me')).unread_total, before, 'one that was silenced is not counted');
  });

  test('stops counting at a hundred', async () => {
    const c = await channel('busy', ['pat']);
    chat.inDb(`const add = db.prepare("INSERT INTO chat_messages (tenant_id, conversation_id, user_id, author_name, body) VALUES (${ids.tenant}, ${c.id}, ${ids.ann}, 'Ann Ames', '')");
      for (let i = 0; i < 250; i++) add.run();`);
    assert.equal((await listed('pat', c)).unread, 100);
  });

  test('comes in pages, older, newer and around one', async () => {
    const c = await channel('pages', ['pat']);
    const made = [];
    chat.inDb(`const add = db.prepare("INSERT INTO chat_messages (tenant_id, conversation_id, user_id, author_name, body) VALUES (${ids.tenant}, ${c.id}, ${ids.ann}, 'Ann Ames', '')");
      for (let i = 0; i < 130; i++) add.run();`);
    const page = (q) => chat.ok('pat', 'GET', `/conversations/${c.id}/messages?${q}`);
    const last = await page('limit=50');
    made.push(...last.messages.map((m) => m.id));
    assert.deepEqual([made.length, last.more_before, last.more_after], [50, true, false]);
    const earlier = await page(`limit=50&before=${made[0]}`);
    assert.equal(earlier.messages.at(-1).id, made[0] - 1);
    assert.equal(earlier.more_after, true);
    const middle = earlier.messages[25].id;
    const around = await page(`limit=20&around=${middle}`);
    assert.ok(around.messages.some((m) => m.id === middle) && around.more_before && around.more_after);
    assert.deepEqual((await page(`limit=3&after=${middle}`)).messages.map((m) => m.id), [middle + 1, middle + 2, middle + 3]);
    assert.equal((await page('limit=5000')).messages.length, 100);
    assert.equal((await chat.as('pat', 'GET', `/conversations/${c.id}/messages?before=x`)).status, 422);
  });
});

describe('writing', () => {
  test('one message sent twice is one message', async () => {
    const c = await channel('twice', ['pat']);
    const [a, b] = await Promise.all([1, 2].map(() => chat.as('pat', 'POST', `/conversations/${c.id}/messages`, { text: 'once', client_key: 'abc-1' })));
    assert.deepEqual([a.status, b.status].sort(), [200, 201]);
    assert.equal(a.body.data.id, b.body.data.id);
    assert.equal((await chat.ok('ann', 'GET', `/conversations/${c.id}/messages`)).messages.filter((m) => m.text === 'once').length, 1);
    assert.notEqual((await chat.send('ann', c.id, 'once', { client_key: 'abc-1' })).id, a.body.data.id, 'the same word from somebody else is theirs');
  });

  test('nothing, and too much, are refused in words', async () => {
    const c = await channel('limits', ['pat']);
    for (const text of ['', '   \n ']) assert.match((await chat.as('pat', 'POST', `/conversations/${c.id}/messages`, { text })).body.error, /Write something/);
    assert.match((await chat.as('pat', 'POST', `/conversations/${c.id}/messages`, { text: 'x'.repeat(8001) })).body.error, /8,000/);
    assert.equal((await chat.as('pat', 'POST', `/conversations/${c.id}/messages`, { text: 'x'.repeat(8000) })).status, 201);
  });

  test('a flood is stopped, for whoever makes it and nobody else', async () => {
    const c = await channel('flood', ['dee']);
    const sent = await Promise.all(Array.from({ length: 40 }, (_, i) => chat.as('dee', 'POST', `/conversations/${c.id}/messages`, { text: `m${i}` })));
    assert.equal(sent.filter((r) => r.status === 201).length <= 30, true);
    assert.ok(sent.some((r) => r.status === 429));
    assert.equal((await chat.as('ann', 'POST', `/conversations/${c.id}/messages`, { text: 'fine' })).status, 201);
  });

  test('is changed by whoever wrote it, for as long as the account lets it be', async () => {
    const c = await channel('changes', ['pat', 'bo']);
    const m = await chat.send('pat', c.id, 'teh');
    const fixed = await chat.ok('pat', 'PATCH', `/messages/${m.id}`, { text: 'the' });
    assert.deepEqual([fixed.text, fixed.edited], ['the', true]);
    for (const who of ['ann', 'bo']) assert.equal((await chat.as(who, 'PATCH', `/messages/${m.id}`, { text: 'not yours' })).status, 403, who);
    chat.inDb(`db.prepare("UPDATE chat_messages SET created_at = datetime('now', '-25 hours') WHERE id = ${m.id}").run()`);
    assert.match((await chat.as('pat', 'PATCH', `/messages/${m.id}`, { text: 'late' })).body.error, /too late/);
    assert.equal((await chat.ok('pat', 'GET', `/messages/${m.id}`)).can_edit, false);
    await chat.ok('ann', 'PUT', '/settings', { edit_minutes: 0 });
    const n = await chat.send('pat', c.id, 'as it is');
    assert.equal((await chat.as('pat', 'PATCH', `/messages/${n.id}`, { text: 'no' })).status, 409);
    await chat.ok('ann', 'PUT', '/settings', { edit_minutes: 1440 });
  });

  test('is taken back by whoever wrote it, and by whoever runs the channel', async () => {
    const c = await channel('taken-back', ['pat', 'dee']);
    const m = await chat.send('pat', c.id, 'oops @Dee Dunn', { mentions: [ids.dee] });
    await chat.ok('ann', 'PUT', `/messages/${m.id}/reactions/heart`);
    assert.equal((await chat.as('dee', 'DELETE', `/messages/${m.id}`)).status, 403);
    const gone = await chat.ok('pat', 'DELETE', `/messages/${m.id}`);
    assert.deepEqual([gone.deleted, gone.text, gone.reactions, gone.mentions], [true, '', [], []]);
    assert.equal((await listed('dee', c)).mentioned, false);
    assert.equal(chat.inDb(`return db.prepare('SELECT body FROM chat_messages WHERE id = ${m.id}').get().body`), '', 'and it is gone from where it was kept');
    for (const [method, path, body] of [['PATCH', `/messages/${m.id}`, { text: 'back' }], ['PUT', `/messages/${m.id}/reactions/heart`]]) {
      assert.equal((await chat.as('pat', method, path, body)).status, 409, `${method} ${path}`);
    }
    await chat.ok('ann', 'PUT', '/settings', { user_delete: false });
    const kept = await chat.send('pat', c.id, 'stays');
    assert.equal(kept.can_delete, false);
    assert.equal((await chat.as('pat', 'DELETE', `/messages/${kept.id}`)).status, 403);
    assert.equal((await chat.as('ann', 'DELETE', `/messages/${kept.id}`)).status, 200, 'whoever runs it still can');
    // In a conversation between two there is nobody who runs it.
    const dm = await chat.ok('ann', 'POST', '/conversations', { kind: 'dm', user_ids: [ids.pat] });
    const his = await chat.send('pat', dm.id, 'mine');
    assert.equal((await chat.as('ann', 'DELETE', `/messages/${his.id}`)).status, 403);
    await chat.ok('ann', 'PUT', '/settings', { user_delete: true });
  });

  test('an archived channel is read and not written to', async () => {
    const c = await channel('finished', ['pat']);
    const m = await chat.send('pat', c.id, 'the last word');
    assert.equal((await chat.as('pat', 'PATCH', `/conversations/${c.id}`, { archived: true })).status, 403);
    await chat.ok('ann', 'PATCH', `/conversations/${c.id}`, { archived: true });
    assert.match((await chat.as('pat', 'GET', `/conversations/${c.id}/messages`)).text, /the last word/);
    assert.equal((await listed('pat', c)).can_write, false);
    for (const [method, path, body] of [
      ['POST', `/conversations/${c.id}/messages`, { text: 'more' }], ['PATCH', `/messages/${m.id}`, { text: 'more' }], ['PUT', `/messages/${m.id}/reactions/eyes`],
    ]) assert.equal((await chat.as('pat', method, path, body)).status, 409, `${method} ${path}`);
    await chat.ok('ann', 'PATCH', `/conversations/${c.id}`, { archived: false });
    await chat.send('pat', c.id, 'more');
  });

  test('a reaction is one of a few, once from each person', async () => {
    const c = await channel('reactions', ['pat']);
    const m = await chat.send('pat', c.id, 'lunch?');
    await chat.ok('ann', 'PUT', `/messages/${m.id}/reactions/thumbs_up`);
    await chat.ok('ann', 'PUT', `/messages/${m.id}/reactions/thumbs_up`);
    const { reactions } = await chat.ok('pat', 'PUT', `/messages/${m.id}/reactions/thumbs_up`);
    assert.deepEqual(reactions, [{ reaction: 'thumbs_up', count: 2, mine: true, names: ['Ann Ames', 'Pat Page'] }]);
    assert.equal((await chat.ok('pat', 'DELETE', `/messages/${m.id}/reactions/thumbs_up`)).reactions[0].count, 1);
    assert.equal((await chat.as('pat', 'PUT', `/messages/${m.id}/reactions/rude_word`)).status, 422);
  });
});

describe('being called by name', () => {
  test('calls whoever is named and is there', async () => {
    const c = await channel('calling', ['pat', 'dee']);
    const m = await chat.send('ann', c.id, 'can you look @Pat Page?', { mentions: [ids.pat, ids.dee, ids.bo, ids.shop] });
    assert.deepEqual(m.mentions, [ids.pat], 'not somebody whose name is not in it, nor somebody not in the channel');
    assert.equal((await listed('pat', c)).mentioned, true);
    assert.equal((await listed('dee', c)).mentioned, false);
    assert.equal((await chat.ok('pat', 'GET', `/messages/${m.id}`)).mentions_me, true);
    await chat.send('ann', c.id, 'and @everyone', { everyone: true });
    assert.equal((await listed('dee', c)).mentioned, true);
    assert.equal((await listed('ann', c)).mentioned, false, 'nobody calls themselves');
  });

  test('a big channel is called all at once only by whoever runs it', async () => {
    const c = await channel('big', ['pat']);
    chat.inDb(`const h = db.prepare('SELECT * FROM users WHERE id = ${ids.bo}').get();
      for (let i = 0; i < 55; i++) {
        const id = db.prepare("INSERT INTO users (email, name, password_hash, role, account_kind, tenant_id, reseller_id) VALUES (?, ?, 'x', 'customer_admin', 'portal', ?, ?)").run('big' + i + '@acme.demo.com', 'Big ' + i, h.tenant_id, h.reseller_id).lastInsertRowid;
        db.prepare('INSERT INTO chat_members (tenant_id, conversation_id, user_id) VALUES (?, ?, ?)').run(h.tenant_id, ${c.id}, id);
      }`);
    const say = (who) => chat.as(who, 'POST', `/conversations/${c.id}/messages`, { text: '@everyone up', everyone: true });
    assert.equal((await say('pat')).status, 403);
    assert.equal((await say('ann')).status, 201);
  });
});

describe('an open page', () => {
  test('is told who is to be told aloud, and by number only', async () => {
    const c = await channel('aloud', ['pat', 'dee']);
    const dm = await chat.ok('ann', 'POST', '/conversations', { kind: 'dm', user_ids: [ids.pat] });
    const [ann, pat, dee, bo] = await Promise.all(['ann', 'pat', 'dee', 'bo'].map((w) => chat.listen(w)));
    const quiet = await chat.send('ann', c.id, 'hello all');
    const loud = await chat.send('ann', c.id, 'hello @Pat Page', { mentions: [ids.pat] });
    const direct = await chat.send('ann', dm.id, 'hello you');
    const about = (page, m) => page.chat().find((e) => e.kind === 'message' && e.message_id === m.id);
    await until('all three', () => about(pat, direct) && about(dee, loud));
    assert.deepEqual([quiet, loud, direct].map((m) => about(pat, m).alert), [false, true, true]);
    assert.deepEqual([quiet, loud, direct].map((m) => about(dee, m)?.alert), [false, false, undefined]);
    assert.equal(about(ann, loud).alert, false, 'one’s own other tab is told, quietly');
    assert.deepEqual(Object.keys(about(pat, loud)).sort(), ['alert', 'conversation_id', 'id', 'kind', 'message_id']);
    assert.equal(bo.chat().length, 0);
    await chat.ok('pat', 'PATCH', `/conversations/${dm.id}/me`, { notify: 'none' });
    const silenced = await chat.send('ann', dm.id, 'shh');
    await until('it', () => about(pat, silenced));
    assert.equal(about(pat, silenced).alert, false);
    // Where one has read to is told to one's own tabs, and is nobody else's business.
    await chat.ok('pat', 'POST', `/conversations/${c.id}/read`, { message_id: loud.id });
    await until('pat’s other tab', () => pat.chat().some((e) => e.kind === 'read' && e.conversation_id === c.id));
    await wait(50);
    assert.ok(!ann.chat().some((e) => e.kind === 'read' && e.message_id === loud.id && e.conversation_id === c.id && e.id === pat.chat().find((x) => x.kind === 'read' && x.conversation_id === c.id).id));
  });

  test('is told that somebody is writing, not oftener than every three seconds', async () => {
    const c = await channel('typing', ['pat', 'dee']);
    const [ann, pat] = [await chat.listen('ann'), await chat.listen('pat')];
    for (let i = 0; i < 5; i++) await chat.ok('pat', 'POST', `/conversations/${c.id}/typing`);
    const told = (s) => s.said.filter((x) => x.event === 'chat.typing' && x.data.conversation_id === c.id);
    await until('it', () => told(ann).length);
    await wait(50);
    assert.deepEqual(told(ann).map((x) => x.data), [{ conversation_id: c.id, user_id: ids.pat }]);
    assert.equal(told(pat).length, 0);
  });

  test('that was away asks what it missed, and gets exactly that', async () => {
    const c = await channel('away', ['pat']);
    const { last } = await chat.ok('pat', 'GET', '/sync');
    const missed = [await chat.send('ann', c.id, 'one'), await chat.send('ann', c.id, 'two')];
    await chat.ok('ann', 'PATCH', `/messages/${missed[0].id}`, { text: 'won' });
    const got = await chat.ok('pat', 'GET', `/sync?after=${last}`);
    assert.deepEqual(got.events.map((e) => [e.kind, e.message_id]), [['message', missed[0].id], ['message', missed[1].id], ['edited', missed[0].id]]);
    assert.equal(got.reset, false);
    assert.ok(got.unread_total >= 2);
    // And which of it would have been said aloud, had the page been there.
    const dm = await chat.ok('ann', 'POST', '/conversations', { kind: 'dm', user_ids: [ids.pat] });
    await chat.ok('pat', 'PATCH', `/conversations/${dm.id}/me`, { notify: 'all' });
    const now = (await chat.ok('pat', 'GET', '/sync')).last;
    const said = [await chat.send('ann', c.id, 'quiet'), await chat.send('ann', c.id, '@Pat Page', { mentions: [ids.pat] }), await chat.send('ann', dm.id, 'you'), await chat.send('pat', dm.id, 'me')];
    const { events } = await chat.ok('pat', 'GET', `/sync?after=${now}`);
    assert.deepEqual(said.map((m) => events.find((e) => e.kind === 'message' && e.message_id === m.id).alert), [false, true, true, false]);
    const { last: end } = await chat.ok('pat', 'GET', '/sync');
    assert.deepEqual((await chat.ok('pat', 'GET', `/sync?after=${end}`)).events, []);
  });

  test('that was away too long is told to begin again', async () => {
    const { last } = await chat.ok('pat', 'GET', '/sync');
    const c = await channel('later', ['pat']);
    const removed = chat.inDb(`
      db.prepare("UPDATE chat_events SET created_at = datetime('now', '-8 days') WHERE id <= ${last}").run();
      const { pruneChatEvents } = await import('./src/services/chat.js');
      return pruneChatEvents();`);
    assert.ok(removed > 0);
    assert.equal((await chat.ok('pat', 'GET', `/sync?after=${last}`)).reset, true);
    assert.equal((await chat.as('pat', 'GET', '/sync?after=x')).status, 422);
    // Far more than a page would take one at a time.
    const now = (await chat.ok('pat', 'GET', '/sync')).last;
    chat.inDb(`const add = db.prepare("INSERT INTO chat_events (tenant_id, conversation_id, kind, ref_id) VALUES (${ids.tenant}, ${c.id}, 'message', 1)"); for (let i = 0; i < 201; i++) add.run()`);
    assert.equal((await chat.ok('pat', 'GET', `/sync?after=${now}`)).reset, true);
  });
});

describe('put out of sight', () => {
  test('and back when there is something in it', async () => {
    const dm = await chat.ok('ann', 'POST', '/conversations', { kind: 'dm', user_ids: [ids.dee] });
    assert.equal((await listed('dee', dm)).hidden, true, 'an empty one is not in the other’s list');
    await wait(1); // dee's flood above has a ten-second memory, so ann writes
    await chat.send('ann', dm.id, 'hello');
    assert.equal((await listed('dee', dm)).hidden, false);
    await chat.ok('dee', 'PATCH', `/conversations/${dm.id}/me`, { hidden: true });
    assert.equal((await listed('dee', dm)).hidden, true);
    await chat.send('ann', dm.id, 'hello?');
    assert.equal((await listed('dee', dm)).hidden, false);
    assert.equal((await chat.as('dee', 'PATCH', `/conversations/${(await channel('nope', ['dee'])).id}/me`, { hidden: true })).status, 422);
  });
});

describe('two servers', () => {
  test('a message that arrives at one is told by the other to its own pages', async () => {
    const second = await chatPortal({ prefix: 'chat-two-', env: { CLUSTER_ENABLED: 'true', CLUSTER_NODE_ID: 'one' } });
    try {
      const c = await second.ok('ann', 'POST', '/conversations', { kind: 'dm', user_ids: [second.ids.pat] });
      const page = await second.listen('pat');
      await wait(1100);
      // Written by another process: only the table can have told this one.
      const id = second.inDb(`process.env.CLUSTER_ENABLED = 'true';
        const { send } = await import('./src/services/chat.js');
        return send(db.prepare('SELECT * FROM users WHERE id = ${second.ids.ann}').get(), ${c.id}, { text: 'from the other one' }).message.id;`);
      await until('the page on this one', () => page.chat().some((e) => e.message_id === id), 5000);
      const here = await second.send('ann', c.id, 'from this one');
      await until('it', () => page.chat().some((e) => e.message_id === here.id));
      await wait(1100);
      assert.equal(page.chat().filter((e) => e.message_id === here.id && e.kind === 'message').length, 1, 'once');
    } finally {
      await second.stop();
    }
  });
});
