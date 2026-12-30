import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SUPER } from './helpers/demo.js';
import { chatPortal, wait } from './helpers/chat.js';
import { allMail } from './helpers/mail.js';

/**
 * An address that differs from another login's only in its capitals.
 *
 * Signing in compares addresses ignoring case, and so does the create, which
 * refuses one that is taken. The edit did not: the table's own uniqueness is of
 * the exact text, so a login could be moved to ADMIN@ACME.DEMO.COM beside the
 * real admin@acme.demo.com. And the notice of a new administrator left the new
 * one out by address, ignoring case, which left the real administrator out
 * with it.
 *
 * So a reseller could switch one real administrator off, make a plain login,
 * move it to the other administrator's address in capitals as an
 * administrator (that administrator not told, as "its own address"), switch
 * the real one off, move the address back and sign in as the only
 * administrator left, nobody on the account told of any of it.
 */

const outbox = fs.mkdtempSync(path.join(os.tmpdir(), 'email-case-outbox-'));
const ANN = 'admin@acme.demo.com';
const GHOST = 'ghost@elsewhere-owned.example';
const PASSWORD = `Gh0st-${crypto.randomBytes(9).toString('hex')}`;

let chat;
let ids;
before(async () => {
  chat = await chatPortal({ prefix: 'email-case-', env: { MAIL_DRIVER: 'file', MAIL_OUTBOX: outbox, PUBLIC_BASE_URL: 'http://portal.test' } });
  ids = chat.ids;
});
after(async () => {
  if (chat) {
    const gone = chat.exited();
    chat.stop();
    let timer;
    await Promise.race([gone, new Promise((r) => (timer = setTimeout(r, 10_000)))]);
    clearTimeout(timer);
  }
  fs.rmSync(outbox, { recursive: true, force: true });
});

const notices = () => allMail(outbox)
  .map((m) => ({ to: String(m.headers.to), subject: String(m.subject ?? m.headers.subject) }))
  .filter((m) => /was given administrator access/.test(m.subject));
const row = (id) => chat.inDb(`return db.prepare('SELECT email, role, status FROM users WHERE id = ?').get(${Number(id)})`);

test('a reseller cannot take an administrator’s address in other capitals to make itself the only administrator', async () => {
  const seller = chat.tokens.seller;
  assert.ok(seller, 'the demo account has a reseller');
  const edit = (id, body) => chat.call(`/users/${id}`, { method: 'PATCH', token: seller, body });

  // 1. One of the two real administrators switched off: allowed, Ann is left.
  assert.equal((await edit(ids.bo, { status: 'disabled' })).status, 200);
  // 2. A plain login, at an address of the reseller's choosing.
  const made = await chat.call('/users', {
    method: 'POST',
    token: seller,
    body: { email: GHOST, name: 'Ghost Person', password: PASSWORD, role: 'customer_user', tenant_id: ids.tenant },
  });
  assert.equal(made.status, 201, made.text);
  const ghost = made.body.data.id;

  // 3. Made an administrator at Ann's address in capitals: refused, as the create refuses it.
  const taken = await edit(ghost, { email: ANN.toUpperCase(), role: 'customer_admin' });
  assert.equal(taken.status, 409, taken.text);
  assert.match(taken.body.error, /already has an account/);
  assert.deepEqual(row(ghost), { email: GHOST, role: 'customer_user', status: 'active' }, 'and nothing of it was saved');
  // Nor in any other capitals, nor exactly, nor the address alone.
  for (const email of [ANN, 'Admin@Acme.Demo.Com']) {
    const res = await edit(ghost, { email });
    assert.equal(res.status, 409, `${email}: ${res.text}`);
  }
  // 4. Ann is then the only administrator, and cannot be switched off.
  const ann = await edit(ids.ann, { status: 'disabled' });
  assert.equal(ann.status, 409, ann.text);
  assert.equal(row(ids.ann).status, 'active');
  // 5 and 6. Nothing to move back, and the login signs in as what it is.
  assert.equal((await edit(ghost, { email: GHOST })).status, 200, 'its own address is still its own');
  const signed = await chat.call('/auth/login', { method: 'POST', body: { email: GHOST, password: PASSWORD } });
  assert.notEqual(signed.body?.user?.role, 'customer_admin', signed.text);
  assert.deepEqual(notices(), [], 'and nobody was made an administrator');

  // Its own address in other capitals is its own, and is saved.
  const own = await edit(ghost, { email: GHOST.toUpperCase() });
  assert.equal(own.status, 200, own.text);
  assert.equal(row(ghost).email, GHOST.toUpperCase());
  assert.equal((await edit(ghost, { email: GHOST })).status, 200);
});

test('a login that already shares an administrator’s address is still told of, and still editable', async () => {
  const seller = chat.tokens.seller;
  // As the edit let a login be until now: Ann's address in capitals.
  const TWIN = 'Admin@ACME.demo.com';
  const twin = chat.inDb(`
    const ann = db.prepare('SELECT * FROM users WHERE id = ?').get(${ids.ann});
    return Number(db.prepare("INSERT INTO users (email, name, password_hash, role, account_kind, tenant_id, reseller_id) VALUES (?, 'Twin Login', ?, 'customer_user', 'phone', ?, ?)")
      .run('${TWIN}', ann.password_hash, ann.tenant_id, ann.reseller_id).lastInsertRowid);`);
  // The form sends the whole record back: an unchanged address is no reason to refuse the rest.
  const renamed = await chat.call(`/users/${twin}`, { method: 'PATCH', token: seller, body: { email: TWIN, name: 'Twin Person' } });
  assert.equal(renamed.status, 200, renamed.text);

  // Made an administrator: Ann is told, though the new one's address is hers in capitals.
  const before = notices().length;
  const promoted = await chat.call(`/users/${twin}`, { method: 'PATCH', token: seller, body: { role: 'customer_admin' } });
  assert.equal(promoted.status, 200, promoted.text);
  let told = [];
  for (let i = 0; i < 50 && !told.length; i += 1) {
    await wait(100);
    told = notices().slice(before);
  }
  assert.deepEqual(told.map((m) => m.to), [ANN], 'Ann, left out by her address before, is told');
});

test('the same for staff: an address another staff login has, in other capitals, is refused on the edit', async () => {
  const staff = chat.tokens.staff;
  const other = chat.inDb(`return db.prepare("SELECT id, email FROM staff WHERE lower(email) != lower('${SUPER}') AND status = 'active' ORDER BY id LIMIT 1").get()`);
  assert.ok(other, 'the demo has a second staff login');
  const taken = await chat.call(`/staff/${other.id}`, { method: 'PATCH', token: staff, body: { email: SUPER.toUpperCase() } });
  assert.equal(taken.status, 409, taken.text);
  assert.equal(chat.inDb(`return db.prepare('SELECT email FROM staff WHERE id = ?').get(${other.id}).email`), other.email);
  // Its own, in other capitals, is its own.
  const own = await chat.call(`/staff/${other.id}`, { method: 'PATCH', token: staff, body: { email: other.email.toUpperCase() } });
  assert.equal(own.status, 200, own.text);
  assert.equal((await chat.call(`/staff/${other.id}`, { method: 'PATCH', token: staff, body: { email: other.email } })).status, 200);
});
