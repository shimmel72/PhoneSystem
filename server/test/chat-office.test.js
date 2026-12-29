import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chatPortal } from './helpers/chat.js';

/**
 * An office behind one address, as the portal sees one from the internet:
 * everybody's pages ask about chat after every message. That is counted per
 * person, so a busy channel cannot use up what the same address needs to sign
 * in, to connect the browser phone and to reach the phone app. A token the
 * server did not sign is counted by its address, as before.
 *
 * The test suite comes from 127.0.0.1, which no limit applies to; these
 * requests say, through the proxy the portal believes, that they come from
 * outside.
 */

let chat;
let ids;
before(async () => {
  chat = await chatPortal({ prefix: 'chat-office-', env: { API_RATE_LIMIT: '60' } });
  ids = chat.ids;
});
after(() => chat?.stop());

const from = (address) => ({ headers: { 'x-forwarded-for': address } });

test('a busy office uses up nothing that signing in and the browser phone need', async () => {
  const office = from('203.0.113.7');
  const room = await chat.ok('ann', 'POST', '/conversations', { kind: 'group', user_ids: [ids.pat, ids.dee, ids.bo] });
  // Four people, thirty requests each: twice what the address may ask in a minute.
  const asked = [];
  for (let i = 0; i < 30; i += 1) {
    for (const who of ['ann', 'pat', 'dee', 'bo']) {
      asked.push(chat.as(who, 'GET', i % 3 ? `/conversations/${room.id}/messages?limit=5` : '/me', undefined, office));
    }
    if (i % 10 === 0) asked.push(chat.call('/presence', { token: chat.tokens.pat, ...office }));
  }
  const statuses = (await Promise.all(asked)).map((r) => r.status);
  assert.deepEqual([...new Set(statuses)], [200]);

  assert.equal((await chat.call('/softphone', { token: chat.tokens.ann, ...office })).status, 200, 'the browser phone');
  assert.equal((await chat.call('/auth/me', { token: chat.tokens.pat, ...office })).status, 200, 'a page that is opened');
  const signIn = await chat.call('/auth/login', { method: 'POST', body: { email: 'bo@acme.demo.com', password: 'demo1234' }, ...office });
  assert.notEqual(signIn.status, 429, signIn.text);
});

test('one person is still held to the limit, without the others at the same address', async () => {
  const office = from('203.0.113.8');
  let last;
  for (let i = 0; i < 61; i += 1) last = await chat.as('pat', 'GET', '/me', undefined, office);
  assert.equal(last.status, 429);
  assert.equal((await chat.as('dee', 'GET', '/me', undefined, office)).status, 200);
  assert.equal((await chat.call('/softphone', { token: chat.tokens.dee, ...office })).status, 200);
});

test('a token the server did not sign is counted by its address', async () => {
  const stranger = from('203.0.113.9');
  const made = `${chat.tokens.pat.split('.').slice(0, 2).join('.')}.bm90IG91ciBzaWduYXR1cmU`;
  const answers = [];
  for (let i = 0; i < 61; i += 1) answers.push((await chat.as(made, 'GET', '/me', undefined, stranger)).status);
  assert.equal(answers.at(-1), 429);
  assert.equal(answers.filter((s) => s === 401).length, 60);
  assert.equal((await chat.call('/softphone', { token: chat.tokens.ann, ...stranger })).status, 429, 'the address has used its minute');
});
