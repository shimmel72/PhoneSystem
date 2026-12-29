import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chatPortal, until, wait } from './helpers/chat.js';
import { allMail } from './helpers/mail.js';

/**
 * Who is told when somebody is given an administrator's login on an account,
 * and when a copy of its team chat is asked for.
 *
 * A reseller cannot open chat, but it can make a login on a customer account
 * with a password of its own choosing, and an administrator's login can ask for
 * a copy of every conversation. Neither may happen without the account's own
 * administrators hearing of it.
 */

// What the portal emails, as files: nothing leaves this machine.
const outbox = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-copy-outbox-'));
let chat;
let ids;
before(async () => {
  chat = await chatPortal({ prefix: 'chat-copy-', env: { MAIL_DRIVER: 'file', MAIL_OUTBOX: outbox, PUBLIC_BASE_URL: 'http://portal.test' } });
  ids = chat.ids;
});
after(() => {
  chat?.stop();
  fs.rmSync(outbox, { recursive: true, force: true });
});

const mail = () => allMail(outbox).map((m) => ({ to: String(m.headers.to), subject: String(m.subject ?? m.headers.subject), text: String(m.text ?? ''), html: String(m.html ?? '') }));
const about = (re) => mail().filter((m) => re.test(m.subject));
/** Waits for `n` of them, and a little longer for one that should not come. */
const settle = async (re, n) => {
  for (let i = 0; i < 50 && about(re).length < n; i += 1) await wait(100);
  await wait(300);
  return about(re);
};
const ANN = 'admin@acme.demo.com';
const BO = 'bo@acme.demo.com';
const GHOST = 'ghost@elsewhere-owned.example';
const PASSWORD = `Gh0st-${crypto.randomBytes(9).toString('hex')}`;
const ADMIN_ADDED = /was given administrator access/;
const COPY = /copy of team chat/i;

describe('somebody else made an administrator of the account', () => {
  let ghost;

  test('its reseller makes one with a password of its own: the administrators are told who, and the new login is not', async () => {
    assert.ok(ids.seller, 'the demo account has a reseller');
    const res = await chat.call('/users', {
      method: 'POST',
      token: chat.tokens.seller,
      body: { email: GHOST, name: 'Ghost Admin', password: PASSWORD, role: 'customer_admin', tenant_id: ids.tenant },
    });
    assert.equal(res.status, 201, res.text);
    ghost = res.body.data.id;
    const sent = await settle(ADMIN_ADDED, 2);
    assert.deepEqual(sent.map((m) => m.to).sort(), [ANN, BO].sort());
    for (const m of sent) {
      assert.ok(m.text.includes(ids.seller), 'who did it');
      assert.match(m.text, /an administrator at your provider/);
      assert.ok(m.text.includes(GHOST) && m.text.includes('Ghost Admin'), 'who it is');
      assert.match(m.text, /A new login/);
      assert.match(m.text, /http:\/\/portal\.test\/users/);
      assert.ok(!m.text.includes(PASSWORD), 'never the password');
    }
    const log = chat.inDb(`return db.prepare("SELECT detail FROM audit_log WHERE action = 'user.created' ORDER BY id DESC LIMIT 1").get().detail`);
    assert.equal(JSON.parse(log).administrators_emailed, 2);
  });

  test('a copy that login asks for is told to every other administrator, without a word of chat', async () => {
    const dm = await chat.ok('ann', 'POST', '/conversations', { kind: 'dm', user_ids: [ids.pat] });
    const word = `zq${crypto.randomBytes(8).toString('hex')}`;
    await chat.send('pat', dm.id, `between us ${word}`);

    const signed = await chat.call('/auth/login', { method: 'POST', body: { email: GHOST, password: PASSWORD } });
    assert.equal(signed.status, 200, signed.text);
    const res = await chat.as(signed.body.token, 'POST', '/exports', { password: PASSWORD, reason: 'Looking around', scope: 'account' });
    assert.equal(res.status, 202, res.text);
    const sent = await settle(COPY, 2);
    assert.deepEqual(sent.map((m) => m.to).sort(), [ANN, BO].sort(), 'everybody but whoever asked');
    for (const m of sent) {
      assert.ok(m.text.includes(GHOST), 'who asked');
      assert.match(m.text, /an administrator of this account/);
      assert.match(m.text, /Every conversation on the account/);
      assert.match(m.text, /Settings, then Calls, then Team chat, then Copies/);
      assert.ok(!m.text.includes(word) && !m.html.includes(word), 'no word of what was written');
      assert.ok(!m.text.includes('Looking around'), 'the reason is on the page, not in a mailbox');
    }
    const log = chat.inDb(`return db.prepare("SELECT detail FROM audit_log WHERE action = 'chat.exported' ORDER BY id DESC LIMIT 1").get().detail`);
    assert.equal(JSON.parse(log).administrators_emailed, 2);
    // Done with, so the next one may begin.
    await until('the copy', async () => (await chat.ok('ann', 'GET', '/records')).exports.every((x) => x.status !== 'building'), 20_000);
  });

  test('one of the account’s own administrators asks for a copy: the others are told too', async () => {
    const before = about(COPY).length;
    const res = await chat.as('bo', 'POST', '/exports', { password: 'demo1234', reason: 'Audit', scope: 'people', ref_ids: [ids.pat] });
    assert.equal(res.status, 202, res.text);
    const sent = (await settle(COPY, before + 2)).slice(before);
    assert.deepEqual(sent.map((m) => m.to).sort(), [ANN, GHOST].sort());
    assert.match(sent[0].text, /What some people wrote or could read/);
    assert.ok(sent[0].text.includes(BO));
    await until('the copy', async () => (await chat.ok('ann', 'GET', '/records')).exports.every((x) => x.status !== 'building'), 20_000);
  });

  test('switched off and on again, or made an administrator from a plain login: told again', async () => {
    let before = about(ADMIN_ADDED).length;
    assert.equal((await chat.call(`/users/${ghost}`, { method: 'PATCH', token: chat.tokens.seller, body: { status: 'disabled' } })).status, 200);
    assert.equal((await settle(ADMIN_ADDED, before + 1)).length, before, 'switching one off is not a way in');
    assert.equal((await chat.call(`/users/${ghost}`, { method: 'PATCH', token: chat.tokens.seller, body: { status: 'active' } })).status, 200);
    let sent = (await settle(ADMIN_ADDED, before + 2)).slice(before);
    assert.deepEqual(sent.map((m) => m.to).sort(), [ANN, BO].sort());
    assert.match(sent[0].text, /A login switched back on/);

    before = about(ADMIN_ADDED).length;
    const res = await chat.call(`/users/${ids.dee}`, { method: 'PATCH', token: chat.tokens.staff, body: { role: 'customer_admin' } });
    assert.equal(res.status, 200, res.text);
    sent = (await settle(ADMIN_ADDED, before + 3)).slice(before);
    assert.deepEqual(sent.map((m) => m.to).sort(), [ANN, BO, GHOST].sort(), 'not the person made one');
    assert.match(sent[0].text, /An existing login made an administrator/);
    assert.match(sent[0].text, /a full administrator of the platform/);

    // Saved again as it is: nothing new.
    before = about(ADMIN_ADDED).length;
    assert.equal((await chat.call(`/users/${ids.dee}`, { method: 'PATCH', token: chat.tokens.staff, body: { role: 'customer_admin', name: 'Dee Dunn' } })).status, 200);
    assert.equal((await settle(ADMIN_ADDED, before + 1)).length, before);
  });

  test('a plain login made by the reseller tells nobody', async () => {
    const before = about(ADMIN_ADDED).length;
    const res = await chat.call('/users', {
      method: 'POST',
      token: chat.tokens.seller,
      body: { email: 'plain@acme.demo.com', name: 'Plain Person', password: PASSWORD, role: 'customer_user', tenant_id: ids.tenant },
    });
    assert.equal(res.status, 201, res.text);
    assert.equal((await settle(ADMIN_ADDED, before + 1)).length, before);
  });
});
