import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { chatPortal, until, wait } from './helpers/chat.js';

/**
 * A chat message said on the phone app (services/chat-push.js): to whom, when
 * not, and never a word of it. The pushes go to the simulated provider, which
 * writes in the log what a real one would be sent.
 */

const WORDS = 'the results came back positive';
let chat;
let ids;
let from = 0;
const pushes = () => chat.output.join('').slice(from).split('\n').flatMap((l) => {
  const [, to, json] = /\(simulated\) \w+ (\S+): (\{.*\})/.exec(l) ?? [];
  return json ? [{ to, ...JSON.parse(json) }] : [];
});
/** What came, once nothing more will. */
const settled = async () => (await wait(900), pushes().map(({ to, title, body }) => [title, body, to]));
const texts = async () => (await settled()).map(([title, body]) => [title, body]);

before(async () => {
  chat = await chatPortal({ prefix: 'chat-push-', env: { PUSH_PROVIDER: 'simulated', CHAT_PUSH_WAIT_MS: '300', AUTO_APPLY: 'off' } });
  ids = chat.ids;
  const made = chat.inDb(`
    const { encrypt } = await import('./src/lib/secrets.js');
    db.prepare('UPDATE extensions SET user_id = NULL WHERE tenant_id = ?').run(${ids.tenant});
    const line = Number(db.prepare("INSERT INTO extensions (tenant_id, number, display_name, user_id) VALUES (?, '1901', 'Pat', ?)").run(${ids.tenant}, ${ids.pat}).lastInsertRowid);
    const app = (user, name, more = {}) => {
      const id = Number(db.prepare("INSERT INTO devices (tenant_id, extension_id, user_id, label, kind, sip_username, sip_password, status, dnd) VALUES (?, ?, ?, ?, 'mobile', ?, 'x', 'active', ?)").run(${ids.tenant}, line, user, name, 'push-' + name, more.dnd ?? 0).lastInsertRowid);
      db.prepare("INSERT INTO push_tokens (tenant_id, user_id, device_id, platform, token, token_hash) VALUES (?, ?, ?, ?, ?, ?)").run(${ids.tenant}, user, id, more.platform ?? 'android', encrypt(name.padEnd(30, '-')), name);
      return id;
    };
    return { line, pat: app(${ids.pat}, 'patphone'), tablet: app(${ids.pat}, 'pattablet', { dnd: 1 }), iphone: app(${ids.pat}, 'patiphone', { platform: 'ios' }), dee: app(${ids.dee}, 'deephone'), ann: app(${ids.ann}, 'annphone'), eli: app(${ids.eli}, 'eliphone') };`);
  ids.line = made.line;
});
after(() => chat?.stop());
beforeEach(async () => {
  await settled();
  from = chat.output.join('').length;
});

describe('a message on the phone app', () => {
  let dm;
  let channel;
  before(async () => {
    dm = await chat.ok('ann', 'POST', '/conversations', { kind: 'dm', user_ids: [ids.pat] });
    channel = await chat.ok('ann', 'POST', '/conversations', { kind: 'channel', name: 'dispatch', is_private: false, user_ids: [ids.pat, ids.dee] });
  });
  /** Everything read, so that the next message is news and not the second in a minute. */
  const readAll = async (who = 'pat') => {
    for (const c of [dm, channel]) {
      const page = await chat.as(who, 'GET', `/conversations/${c.id}/messages`);
      if (page.status === 200) await chat.as(who, 'POST', `/conversations/${c.id}/read`, { message_id: page.body.data.messages.at(-1).id });
    }
  };

  test('says who wrote, and not a word of what', async () => {
    const m = await chat.send('ann', dm.id, WORDS);
    await until('the push', () => pushes().length);
    const [{ to, sent_at: at, ...push }] = pushes();
    assert.deepEqual(push, { type: 'chat_message', title: 'Ann Ames', body: 'New message', conversation_id: String(dm.id), message_id: String(m.id), account_id: String(ids.tenant) });
    assert.ok(Date.parse(at) && to);
    // Once: on the phone, not on the tablet that was put on do not disturb, nor
    // on an iPhone by the token it rings by, nor on a colleague's app on the same
    // line, nor on the writer's own.
    assert.equal((await settled()).length, 1);
    assert.ok(!chat.output.join('').includes(WORDS));
  });

  test('once in a minute for a conversation, until it was read', async () => {
    for (const text of ['a', 'b', 'c']) await chat.send('ann', dm.id, text);
    assert.deepEqual(await texts(), [], 'the first test’s has not been read');
    await readAll();
    for (const text of ['d', 'e', 'f']) await chat.send('ann', dm.id, text);
    assert.deepEqual(await texts(), [['Ann Ames', 'New message']]);
  });

  test('in a channel only of whom it calls', async () => {
    await readAll();
    await chat.send('ann', channel.id, 'nobody in particular');
    assert.deepEqual(await texts(), []);
    await chat.send('ann', channel.id, '@Pat Page can you look', { mentions: [ids.pat] });
    assert.deepEqual(await texts(), [['#dispatch', 'Ann Ames mentioned you']]);
    await readAll();
    await chat.send('ann', channel.id, '@everyone hello', { everyone: true });
    assert.deepEqual((await texts()).slice(1), [['#dispatch', 'Ann Ames mentioned everyone'], ['#dispatch', 'Ann Ames mentioned everyone']]);
  });

  test('not of one that was read, taken back or silenced meanwhile', async () => {
    await readAll();
    const read = await chat.send('ann', dm.id, 'read at once');
    await chat.ok('pat', 'POST', `/conversations/${dm.id}/read`, { message_id: read.id });
    assert.deepEqual(await texts(), []);
    const back = await chat.send('ann', dm.id, 'not that');
    await chat.ok('ann', 'DELETE', `/messages/${back.id}`);
    assert.deepEqual(await texts(), []);
    await chat.ok('pat', 'PATCH', `/conversations/${dm.id}/me`, { notify: 'none' });
    await chat.send('ann', dm.id, 'quiet');
    assert.deepEqual(await texts(), []);
    await chat.ok('pat', 'PATCH', `/conversations/${dm.id}/me`, { notify: 'all' });
  });

  test('not to somebody on do not disturb, by what they chose or on their line', async () => {
    const line = (dnd) => chat.inDb(`db.prepare('UPDATE extensions SET dnd = ? WHERE id = ?').run(${dnd}, ${ids.line});`);
    line(1);
    await readAll();
    await chat.send('ann', dm.id, 'line');
    assert.deepEqual(await texts(), []);
    line(0);
    // Straight into the table: choosing it on the page would be being at the page.
    const chosen = (until) => chat.inDb(`db.prepare("INSERT OR REPLACE INTO presence_status (user_id, tenant_id, manual, until) VALUES (?, ?, 'dnd', ?)").run(${ids.pat}, ${ids.tenant}, '${until}');`);
    chosen('2099-01-01T00:00:00.000Z');
    await chat.send('ann', dm.id, 'chosen');
    assert.deepEqual(await texts(), []);
    chosen('2020-01-01T00:00:00.000Z');
    await chat.send('ann', dm.id, 'and over');
    assert.deepEqual(await texts(), [['Ann Ames', 'New message']]);
  });

  test('and an administrator can keep it off the phones altogether', async () => {
    assert.equal((await chat.ok('ann', 'GET', '/settings')).phone_notices, true);
    await chat.ok('ann', 'PUT', '/settings', { phone_notices: false });
    await chat.send('ann', channel.id, '@Dee Dunn', { mentions: [ids.dee] });
    await readAll('dee');
    await chat.send('ann', channel.id, '@Dee Dunn', { mentions: [ids.dee] });
    assert.deepEqual(await texts(), []);
    assert.equal((await chat.ok('pat', 'GET', '/me')).phone_notices, false);
    await chat.ok('ann', 'PUT', '/settings', { phone_notices: true });
  });
  test('nor to somebody who is at the page, who sees it there', async () => {
    await readAll('dee');
    assert.equal((await chat.call('/presence/active', { method: 'POST', token: chat.tokens.dee })).status, 200);
    await chat.send('ann', channel.id, '@Dee Dunn', { mentions: [ids.dee] });
    assert.deepEqual(await texts(), []);
  });
});
