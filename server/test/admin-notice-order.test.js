import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chatPortal, wait } from './helpers/chat.js';
import { allMail } from './helpers/mail.js';

/**
 * The account's administrators are told of a new administrator before its
 * welcome email is waited for.
 *
 * From the moment the login is inserted it counts as one of the account's
 * active administrators, so the last-administrator check lets the real ones be
 * switched off while the welcome email is on its way. A notice that read the
 * list of administrators only after that found nobody left to tell, and the
 * new login could then sign in and ask for a copy of all of the account's chat
 * with nobody on the account hearing of either.
 *
 * The mail server here is a stand-in on this machine that keeps the welcome
 * email waiting until the test lets it go, so the gap is there every time
 * rather than by luck. Nothing leaves this machine.
 */

const outbox = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-order-outbox-'));
const GHOST = 'ghost@elsewhere-owned.example';
const PASSWORD = `Gh0st-${crypto.randomBytes(9).toString('hex')}`;
const ANN = 'admin@acme.demo.com';

// The welcome email to GHOST is held until release() is called; `holding`
// resolves when it arrives. Only the welcome: anything else the portal sends
// GHOST goes through, so the hold is always the one the test is about.
let release;
const released = new Promise((r) => (release = r));
let held;
const holding = new Promise((r) => (held = r));
let saved = 0;
// Once the tests are done nothing more is kept. The portal goes on sending
// what it sends on its own (the demo's voicemail and fax notices) until it has
// stopped, and the folder those would be written to is about to be removed.
let over = false;
const sockets = new Set();

/** Just enough SMTP for nodemailer: no TLS, no sign-in, every message kept as a file. */
const smtp = net.createServer((socket) => {
  sockets.add(socket);
  socket.on('close', () => sockets.delete(socket));
  let rcpt = [];
  let data = null;
  let buffer = '';
  socket.write('220 stand-in\r\n');
  socket.on('data', async (chunk) => {
    buffer += chunk.toString('utf8');
    for (;;) {
      if (data !== null) {
        const end = buffer.indexOf('\r\n.\r\n');
        if (end === -1) return;
        data += buffer.slice(0, end);
        buffer = buffer.slice(end + 5);
        const body = data.replace(/\r\n\.\./g, '\r\n.');
        const to = rcpt;
        data = null;
        rcpt = [];
        if (to.some((a) => a.toLowerCase() === GHOST) && /^Subject: Your account on /m.test(body)) {
          held();
          await released;
        }
        if (over) return;
        saved += 1;
        fs.writeFileSync(path.join(outbox, `${String(saved).padStart(4, '0')}.eml`), body);
        socket.write('250 kept\r\n');
        continue;
      }
      const nl = buffer.indexOf('\r\n');
      if (nl === -1) return;
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 2);
      const verb = line.slice(0, 4).toUpperCase();
      if (verb === 'EHLO' || verb === 'HELO') socket.write('250 stand-in\r\n');
      else if (verb === 'MAIL') socket.write('250 ok\r\n');
      else if (verb === 'RCPT') {
        rcpt.push(line.replace(/^[^<]*<([^>]*)>.*$/, '$1'));
        socket.write('250 ok\r\n');
      } else if (verb === 'DATA') {
        data = '';
        socket.write('354 go on\r\n');
      } else if (verb === 'QUIT') socket.end('221 bye\r\n');
      else socket.write('250 ok\r\n');
    }
  });
  socket.on('error', () => {});
});

let chat;
let ids;
before(async () => {
  await new Promise((r) => smtp.listen(0, '127.0.0.1', r));
  chat = await chatPortal({
    prefix: 'admin-order-',
    env: {
      MAIL_DRIVER: 'smtp',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(smtp.address().port),
      SMTP_SECURE: 'false',
      PUBLIC_BASE_URL: 'http://portal.test',
    },
  });
  ids = chat.ids;
});
after(async () => {
  release?.();
  // The portal first, and gone before the folder is: whatever it still sends
  // on the way out is answered and not kept.
  if (chat) {
    const gone = chat.exited();
    chat.stop();
    let timer;
    await Promise.race([gone, new Promise((r) => (timer = setTimeout(r, 10_000)))]);
    clearTimeout(timer);
  }
  over = true;
  for (const socket of sockets) socket.destroy();
  await new Promise((r) => smtp.close(r));
  fs.rmSync(outbox, { recursive: true, force: true });
});

const subjects = () => allMail(outbox).map((m) => ({ to: String(m.headers.to), subject: String(m.subject ?? m.headers.subject) }));

test('the real administrators switched off while the welcome email is on its way: they were already told', async () => {
  const seller = chat.tokens.seller;
  assert.ok(seller, 'the demo account has a reseller');
  // Bo first: allowed, Ann is still an administrator.
  const bo = await chat.call(`/users/${ids.bo}`, { method: 'PATCH', token: seller, body: { status: 'disabled' } });
  assert.equal(bo.status, 200, bo.text);

  const create = chat.call('/users', {
    method: 'POST',
    token: seller,
    body: { email: GHOST, name: 'Ghost Admin', password: PASSWORD, role: 'customer_admin', tenant_id: ids.tenant },
  });
  // The welcome email is with the mail server: the login is made and counts
  // as an administrator, so Ann can now be switched off. Waited for with a
  // limit: a welcome that never reaches the mail server is a failure to say
  // so, not a wait for whatever the portal happens to send next.
  let timer;
  const limit = new Promise((r) => (timer = setTimeout(r, 20_000, 'no')));
  const first = await Promise.race([holding.then(() => 'held'), create.then(() => 'answered'), limit]);
  clearTimeout(timer);
  if (first !== 'held') {
    const answer = first === 'answered' ? (await create).text : 'no answer in 20 seconds';
    assert.fail(`the welcome email did not reach the mail server while the login was being made (${answer})\n${chat.output.join('').slice(-2000)}`);
  }
  const ann = await chat.call(`/users/${ids.ann}`, { method: 'PATCH', token: seller, body: { status: 'disabled' } });
  assert.equal(ann.status, 200, ann.text);
  release();
  const made = await create;
  assert.equal(made.status, 201, made.text);
  assert.equal(made.body.data.welcome.status, 'sent', 'and the welcome email the gap was held open by went');

  let told = [];
  for (let i = 0; i < 50 && !told.length; i += 1) {
    await wait(100);
    told = subjects().filter((m) => /was given administrator access/.test(m.subject));
  }
  assert.deepEqual(told.map((m) => m.to), [ANN], 'Ann, who was an administrator when the login was made, is told of it');
  const log = chat.inDb(`return db.prepare("SELECT detail FROM audit_log WHERE action = 'user.created' ORDER BY id DESC LIMIT 1").get().detail`);
  assert.equal(JSON.parse(log).administrators_emailed, 1);
});

test('the edit that makes or restores an administrator tells the others before it waits on anything', () => {
  // The same gap on the edit: switching somebody back on awaits their phones
  // and voicemail. Pinned in the source, since the wait there is too short to
  // hold open from outside.
  const source = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'routes', 'users.js'), 'utf8');
  const edit = source.slice(source.indexOf("router.patch(\n  '/:id',"));
  const notice = edit.indexOf('noticeOfNewAdministrator(');
  const waits = edit.indexOf('await (nowOn ? restorePerson : suspendPerson)');
  assert.ok(notice > 0 && waits > 0, 'both are in the edit');
  assert.ok(notice < waits, 'the notice comes first');
  const create = source.slice(source.indexOf("router.post(\n  '/',"), source.indexOf("router.post(\n  '/:id/welcome'"));
  assert.ok(create.indexOf('noticeOfNewAdministrator(') < create.indexOf('await sendWelcome('), 'and on the create');
});
