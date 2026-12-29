import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN } from './helpers/demo.js';
import { chatPortal, until, wait } from './helpers/chat.js';

/**
 * Who may read what people on an account write to each other: whoever is in the
 * conversation, and nobody else. Not an administrator of the account who is
 * not in it, not the reseller, not the platform's own staff, one of whom has
 * the same number as somebody here; and nobody from another account.
 */

let chat;
let ids;
before(async () => {
  chat = await chatPortal({ prefix: 'chat-access-' });
  ids = chat.ids;
});
after(() => chat?.stop());

/** Every address there is about one conversation and one message in it. */
const everyRoute = (c, m, person) => [
  ['GET', `/conversations/${c}`],
  ['PATCH', `/conversations/${c}`, { name: 'x' }],
  ['PATCH', `/conversations/${c}/me`, { notify: 'none' }],
  ['POST', `/conversations/${c}/join`],
  ['GET', `/conversations/${c}/members`],
  ['POST', `/conversations/${c}/members`, { user_ids: [person] }],
  ['DELETE', `/conversations/${c}/members/${person}`],
  ['GET', `/conversations/${c}/messages`],
  ['GET', `/conversations/${c}/messages?around=${m}`],
  ['POST', `/conversations/${c}/messages`, { text: 'let me in' }],
  ['POST', `/conversations/${c}/read`, { message_id: m }],
  ['POST', `/conversations/${c}/typing`],
  ['GET', `/messages/${m}`],
  ['PATCH', `/messages/${m}`, { text: 'mine now' }],
  ['DELETE', `/messages/${m}`],
  ['PUT', `/messages/${m}/reactions/heart`],
  ['DELETE', `/messages/${m}/reactions/heart`],
  ['GET', `/conversations/${c}/files`],
  ['POST', `/conversations/${c}/files`, { name: 'a.txt', bytes: 5 }],
  ['POST', '/search', { q: 'hello', conversation_id: c }],
  ['POST', `/conversations/${c}/leave`],
];
const general = [
  ['GET', '/people'], ['GET', '/sync'], ['GET', '/channels'], ['GET', '/conversations'],
  ['POST', '/conversations', { kind: 'dm', user_ids: [1] }], ['POST', '/search', { q: 'hello' }],
];

describe('a conversation is read by the people in it', () => {
  let dm;
  let group;
  let secret;
  before(async () => {
    dm = await chat.ok('pat', 'POST', '/conversations', { kind: 'dm', user_ids: [ids.dee] });
    await chat.send('pat', dm.id, 'between us');
    group = await chat.ok('pat', 'POST', '/conversations', { kind: 'group', user_ids: [ids.dee, ids.bo] });
    secret = await chat.ok('pat', 'POST', '/conversations', { kind: 'channel', name: 'quiet-plans', user_ids: [ids.dee] });
  });

  test('and by no administrator of the account, reseller, member of staff or other account', async () => {
    for (const c of [dm, secret]) {
      const message = await chat.send('dee', c.id, 'hello there');
      for (const who of ['ann', 'shop']) {
        for (const [method, path, body] of everyRoute(c.id, message.id, ids.ann)) {
          const res = await chat.as(who, method, path, body);
          assert.equal(res.status, 404, `${who} ${method} ${path}: ${res.text}`);
          assert.doesNotMatch(res.text, /hello there|quiet-plans/);
        }
      }
      for (const who of ['staff', 'twin', 'seller']) {
        for (const [method, path, body] of [...everyRoute(c.id, message.id, ids.ann), ...general, ['GET', '/me']]) {
          const res = await chat.as(who, method, path, body);
          assert.equal(res.status, 403, `${who} ${method} ${path}: ${res.text}`);
          assert.match(res.text, /Support cannot open it/);
        }
      }
      assert.equal((await chat.ok('dee', 'GET', `/messages/${message.id}`)).text, 'hello there', 'and none of that changed it');
      assert.equal((await chat.ok('pat', 'GET', `/conversations/${c.id}/members`)).length, 2);
    }
  });

  test('nor is one hinted at: not in a list, not among the channels, not by its name being taken', async () => {
    assert.ok(!(await chat.ok('ann', 'GET', '/conversations')).some((c) => c.id === secret.id || c.id === dm.id));
    assert.ok(!(await chat.ok('ann', 'GET', '/channels')).some((c) => c.id === secret.id));
    const same = await chat.ok('ann', 'POST', '/conversations', { kind: 'channel', name: 'Quiet-Plans', is_private: false });
    assert.equal(same.name, 'Quiet-Plans');
    assert.equal((await chat.as('pat', 'POST', '/conversations', { kind: 'channel', name: 'quiet-plans', is_private: false })).status, 409, 'an open one is');
    const sync = await chat.ok('ann', 'GET', '/sync?after=1');
    assert.ok(!sync.events.some((e) => e.conversation_id === secret.id || e.conversation_id === dm.id), 'nor by what happened in it');
  });

  test('a session of the app, an API key, and no session at all are refused', async () => {
    const key = await chat.call('/integrations/keys', { method: 'POST', token: chat.tokens.ann, body: { name: 'k', access: 'write' } });
    for (const [method, path, body] of [...general, ...everyRoute(dm.id, 1, ids.ann), ['GET', '/me']]) {
      assert.equal((await chat.as('eli', method, path, body)).status, 403, `the app: ${method} ${path}`);
      assert.equal((await chat.as(key.body.data.key, method, path, body)).status, 403, `a key: ${method} ${path}`);
      assert.equal((await chat.call(`/chat${path}`, { method, body })).status, 401, `nobody: ${method} ${path}`);
    }
    // An administrator who signed in to the desktop app is on the app too.
    const app = await chat.call('/auth/app/login', { method: 'POST', body: { email: ADMIN, password: 'demo1234' } });
    if (app.body.token) assert.equal((await chat.as(app.body.token, 'GET', '/conversations')).status, 403);
  });

  test('another account’s people cannot be written to, and answer as nobody would', async () => {
    const theirs = await chat.as('ann', 'POST', '/conversations', { kind: 'dm', user_ids: [ids.shop] });
    const nobody = await chat.as('ann', 'POST', '/conversations', { kind: 'dm', user_ids: [999_999] });
    assert.equal(theirs.status, 422);
    assert.equal(theirs.text, nobody.text);
    assert.equal((await chat.as('pat', 'POST', `/conversations/${group.id}/members`, { user_ids: [ids.shop] })).status, 422);
    assert.ok(!(await chat.ok('ann', 'GET', '/people')).some((p) => p.id === ids.shop));
  });

  test('somebody with the phone app only is listed as that, and is not written to', async () => {
    const people = await chat.ok('ann', 'GET', '/people');
    assert.deepEqual(['bo', 'pat', 'dee', 'eli'].map((k) => people.find((p) => p.id === ids[k]).can_chat), [true, true, true, false]);
    const res = await chat.as('ann', 'POST', '/conversations', { kind: 'dm', user_ids: [ids.eli] });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /uses the phone app only/);
  });
});

describe('coming and going', () => {
  test('somebody added to a group sees nothing from before, not even in a quotation', async () => {
    const group = await chat.ok('pat', 'POST', '/conversations', { kind: 'group', user_ids: [ids.dee, ids.bo] });
    const early = await chat.send('pat', group.id, 'before you came');
    await chat.ok('pat', 'POST', `/conversations/${group.id}/members`, { user_ids: [ids.ann] });
    const reply = await chat.send('dee', group.id, 'indeed', { reply_to: early.id });
    assert.equal(reply.reply_to.text, 'before you came', 'dee was there');
    const seen = await chat.as('ann', 'GET', `/conversations/${group.id}/messages`);
    assert.doesNotMatch(seen.text, /before you came/);
    assert.deepEqual(seen.body.data.messages.filter((m) => m.kind === 'text').map((m) => m.text), ['indeed']);
    assert.deepEqual(seen.body.data.messages.at(-1).reply_to, { id: null, author: '', text: 'An earlier message' });
    for (const [method, path, body] of [
      ['GET', `/messages/${early.id}`], ['PUT', `/messages/${early.id}/reactions/heart`],
      ['POST', `/conversations/${group.id}/messages`, { text: 'x', reply_to: early.id }], ['DELETE', `/messages/${early.id}`],
    ]) assert.equal((await chat.as('ann', method, path, body)).status, 404, `${method} ${path}`);
    assert.doesNotMatch((await chat.as('ann', 'GET', `/conversations/${group.id}/messages?before=${early.id + 1}`)).text, /before you came/);
    assert.doesNotMatch((await chat.as('ann', 'GET', `/conversations/${group.id}/messages?around=${early.id}`)).text, /before you came/);
  });

  test('somebody added to a channel sees what is in it', async () => {
    const c = await chat.ok('pat', 'POST', '/conversations', { kind: 'channel', name: 'orders' });
    await chat.send('pat', c.id, 'from the start');
    await chat.ok('pat', 'POST', `/conversations/${c.id}/members`, { user_ids: [ids.dee] });
    assert.match((await chat.as('dee', 'GET', `/conversations/${c.id}/messages`)).text, /from the start/);
    assert.equal((await chat.ok('dee', 'GET', `/conversations/${c.id}`)).unread, 0, 'and it is not all unread');
  });

  test('whoever is taken out has nothing of it from then on, and their open page is told no more', async () => {
    const group = await chat.ok('pat', 'POST', '/conversations', { kind: 'group', user_ids: [ids.dee, ids.bo] });
    const page = await chat.listen('dee');
    const m = await chat.send('pat', group.id, 'while dee is here');
    await until('dee to be told', () => page.chat().some((e) => e.message_id === m.id));
    await chat.ok('pat', 'DELETE', `/conversations/${group.id}/members/${ids.dee}`);
    await until('dee to be told she is out', () => page.chat().some((e) => e.kind === 'removed' && e.conversation_id === group.id));
    const before = page.chat().length;
    const next = await chat.send('pat', group.id, 'now she is not');
    const mine = await chat.listen('bo');
    await chat.send('pat', group.id, 'and again');
    await until('somebody still in it to be told', () => mine.chat().length > 0);
    await wait(100);
    assert.equal(page.chat().length, before);
    for (const [method, path, body] of everyRoute(group.id, m.id, ids.ann)) assert.equal((await chat.as('dee', method, path, body)).status, 404, `${method} ${path}`);
    const { events } = await chat.ok('dee', 'GET', `/sync?after=${page.chat()[0].id}`);
    assert.ok(!events.some((e) => e.message_id === next.id));
    assert.ok(events.some((e) => e.kind === 'removed' && e.conversation_id === group.id), 'and a page that was away learns it is out');
    // Let back in, she has not read what was written in between.
    await chat.ok('pat', 'POST', `/conversations/${group.id}/members`, { user_ids: [ids.dee] });
    assert.doesNotMatch((await chat.as('dee', 'GET', `/conversations/${group.id}/messages`)).text, /now she is not|while dee/);
  });

  test('only whoever runs it adds, removes, renames and archives; an administrator in it may too', async () => {
    const c = await chat.ok('pat', 'POST', '/conversations', { kind: 'channel', name: 'stock', user_ids: [ids.dee, ids.bo] });
    for (const [method, path, body] of [
      ['PATCH', `/conversations/${c.id}`, { name: 'mine' }],
      ['POST', `/conversations/${c.id}/members`, { user_ids: [ids.ann] }],
      ['DELETE', `/conversations/${c.id}/members/${ids.pat}`],
    ]) {
      assert.equal((await chat.as('dee', method, path, body)).status, 403, `${method} ${path}`);
    }
    assert.equal((await chat.ok('bo', 'PATCH', `/conversations/${c.id}`, { topic: 'What is short' })).topic, 'What is short');
    // Whoever ran it goes, and it is not left without anybody.
    await chat.ok('pat', 'POST', `/conversations/${c.id}/leave`);
    await chat.ok('bo', 'POST', `/conversations/${c.id}/leave`);
    assert.equal((await chat.ok('dee', 'GET', `/conversations/${c.id}`)).runs, true);
    assert.equal((await chat.ok('dee', 'PATCH', `/conversations/${c.id}`, { name: 'stockroom' })).name, 'stockroom');
  });

  test('an open channel is joined by whoever likes, and read only once they have', async () => {
    const c = await chat.ok('ann', 'POST', '/conversations', { kind: 'channel', name: 'news', is_private: false });
    await chat.send('ann', c.id, 'open to all');
    assert.equal((await chat.ok('dee', 'GET', '/channels')).find((x) => x.id === c.id).joined, false);
    assert.equal((await chat.as('dee', 'GET', `/conversations/${c.id}/messages`)).status, 404);
    await chat.ok('dee', 'POST', `/conversations/${c.id}/join`);
    assert.match((await chat.as('dee', 'GET', `/conversations/${c.id}/messages`)).text, /open to all/);
    assert.equal((await chat.as('shop', 'POST', `/conversations/${c.id}/join`)).status, 404, 'not from another account');
  });

  test('a conversation between two stays between two, and outlives a login', async () => {
    chat.inDb(`const a = db.prepare('SELECT * FROM users WHERE id = ${ids.bo}').get();
      db.prepare("INSERT INTO users (id, email, name, password_hash, role, account_kind, tenant_id, reseller_id) VALUES (7001, 'fay@acme.demo.com', 'Fay Frost', ?, 'customer_admin', 'portal', ?, ?)").run(a.password_hash, a.tenant_id, a.reseller_id)`);
    const c = await chat.ok('ann', 'POST', '/conversations', { kind: 'dm', user_ids: [7001] });
    assert.equal((await chat.ok('ann', 'POST', '/conversations', { kind: 'dm', user_ids: [7001] })).id, c.id, 'there is one');
    const fay = await chat.login('fay@acme.demo.com');
    await chat.send(fay, c.id, 'goodbye');
    for (const [method, path, body] of [
      ['POST', `/conversations/${c.id}/members`, { user_ids: [ids.pat] }], ['POST', `/conversations/${c.id}/leave`],
      ['DELETE', `/conversations/${c.id}/members/7001`], ['PATCH', `/conversations/${c.id}`, { name: 'x' }],
    ]) assert.equal((await chat.as('ann', method, path, body)).status, 422, `${method} ${path}`);
    assert.equal((await chat.call('/users/7001', { method: 'DELETE', token: chat.tokens.ann })).status, 200);
    const left = await chat.ok('ann', 'GET', `/conversations/${c.id}`);
    assert.deepEqual([left.title, left.can_write], ['Fay Frost', false]);
    assert.equal((await chat.ok('ann', 'GET', `/conversations/${c.id}/messages`)).messages[0].author, 'Fay Frost');
    assert.equal((await chat.as('ann', 'POST', `/conversations/${c.id}/messages`, { text: 'anybody?' })).status, 409);
  });
});

describe('the switches', () => {
  test('off until the platform allows it and the account’s administrator turns it on', async () => {
    const off = await chatPortal({ prefix: 'chat-off-', on: false });
    try {
      const me = await off.ok('ann', 'GET', '/me');
      assert.deepEqual([me.allowed, me.enabled, me.unread_total, me.last_event], [false, false, 0, 0]);
      for (const [method, path, body] of [...general, ...everyRoute(1, 1, 1)]) {
        const res = await off.as('ann', method, path, body);
        assert.equal(res.status, 403, `${method} ${path}`);
        assert.match(res.text, /not turned on/);
      }
      assert.equal((await off.as('ann', 'PUT', '/settings', { enabled: true })).status, 409, 'not before it is allowed');
      for (const who of ['ann', 'pat', 'shop', 'seller']) assert.equal((await off.as(who, 'PUT', `/platform?tenantId=${off.ids.tenant}`, { allowed: true })).status, 403, who);
      assert.equal((await off.ok('staff', 'PUT', `/platform?tenantId=${off.ids.tenant}`, { allowed: true })).allowed, true);
      assert.deepEqual([(await off.ok('ann', 'GET', '/me')).allowed, (await off.ok('ann', 'GET', '/me')).enabled], [true, false], 'allowed is not on');
      for (const who of ['pat', 'dee', 'staff', 'twin', 'seller']) assert.equal((await off.as(who, 'PUT', `/settings?tenantId=${off.ids.tenant}`, { enabled: true })).status, 403, who);
      assert.equal((await off.ok('ann', 'PUT', '/settings', { enabled: true })).on, true);
      const dm = await off.ok('ann', 'POST', '/conversations', { kind: 'dm', user_ids: [off.ids.pat] });
      await off.send('ann', dm.id, 'still here');
      assert.equal((await off.ok('shop', 'GET', '/me')).allowed, false, 'the other account is as it was');
      // Off and on again: nothing was lost, and nothing could be read meanwhile.
      await off.ok('staff', 'PUT', `/platform?tenantId=${off.ids.tenant}`, { allowed: false });
      assert.equal((await off.as('pat', 'GET', `/conversations/${dm.id}/messages`)).status, 403);
      await off.ok('staff', 'PUT', `/platform?tenantId=${off.ids.tenant}`, { allowed: true });
      assert.match((await off.as('pat', 'GET', `/conversations/${dm.id}/messages`)).text, /still here/);
      const log = off.inDb("return db.prepare(\"SELECT action FROM audit_log WHERE action LIKE 'chat.%' ORDER BY id\").all().map((r) => r.action)");
      assert.deepEqual(log, ['chat.allowed', 'chat.enabled', 'chat.not_allowed', 'chat.allowed']);
    } finally {
      await off.stop();
    }
  });

  test('whoever looks after the account sees the switches and how much is kept, and no more', async () => {
    const seen = await chat.ok('staff', 'GET', `/settings?tenantId=${ids.tenant}`);
    assert.deepEqual(Object.keys(seen).sort(), ['allowed', 'bytes', 'edit_minutes', 'enabled', 'file_bytes', 'files', 'on', 'phone_notices', 'retention_days', 'retention_set_at', 'storage_mb', 'user_delete', 'who_creates']);
    assert.ok(seen.bytes > 0);
    assert.equal((await chat.as('pat', 'GET', '/settings')).status, 403);
  });

  test('holds, copies and erasing are the administrator’s, and some of it the platform’s', async () => {
    const forAdministrators = [
      ['GET', '/records'], ['GET', `/records/people/${ids.dee}`], ['POST', `/records/people/${ids.dee}/erase`, { password: 'demo1234', confirm: 'Dee Dunn' }],
      ['POST', '/holds', { scope: 'account', reason: 'x' }], ['POST', '/holds/1/release'],
    ];
    const forTheirOwn = [
      ['POST', '/exports', { password: 'demo1234', reason: 'x', scope: 'account' }], ['GET', '/exports/1/parts/1'], ['DELETE', '/exports/1'],
    ];
    const key = await chat.call('/integrations/keys', { method: 'POST', token: chat.tokens.ann, body: { name: 'k2', access: 'write' } });
    for (const [method, path, body] of [...forAdministrators, ...forTheirOwn]) {
      for (const who of ['pat', 'dee', 'eli', 'seller', key.body.data.key]) assert.equal((await chat.as(who, method, path, body)).status, 403, `${who} ${method} ${path}`);
      assert.equal((await chat.call(`/chat${path}`, { method, body })).status, 401, `nobody: ${method} ${path}`);
    }
    for (const [method, path, body] of forTheirOwn) {
      for (const who of ['staff', 'twin']) assert.equal((await chat.as(who, method, `${path}?tenantId=${ids.tenant}`, body)).status, 403, `${who} ${method} ${path}`);
    }
    // Another account's administrator, by number and by saying which account.
    for (const q of ['', `?tenantId=${ids.tenant}`]) {
      assert.ok(!(await chat.as('shop', 'GET', `/records/people/${ids.dee}${q}`)).text.includes('Dee Dunn'));
      assert.doesNotMatch((await chat.as('shop', 'GET', `/records${q}`)).text, /Dee Dunn|Pat Page/);
    }
  });

  test('who may start a channel is the administrator’s to say', async () => {
    await chat.ok('ann', 'PUT', '/settings', { who_creates: 'admins' });
    assert.equal((await chat.as('pat', 'POST', '/conversations', { kind: 'channel', name: 'mine' })).status, 403);
    assert.equal((await chat.ok('pat', 'GET', '/me')).can_create_channels, false);
    assert.equal((await chat.as('pat', 'POST', '/conversations', { kind: 'dm', user_ids: [ids.dee] })).status, 201, 'people still write to each other');
    await chat.ok('ann', 'PUT', '/settings', { who_creates: 'everyone' });
    assert.equal((await chat.as('pat', 'POST', '/conversations', { kind: 'channel', name: 'mine' })).status, 201);
  });
});
