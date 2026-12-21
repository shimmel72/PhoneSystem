import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { demoPortal, SUPER, ADMIN } from './helpers/demo.js';
import { allMail } from './helpers/mail.js';

/**
 * Support requests, help articles and the public status page.
 *
 * A customer's request reaches staff with the account and page attached; a
 * reply from staff is emailed to whoever asked; each side sees only what is
 * theirs. The status page answers 404 until the operator turns it on, then
 * shows three components and uptime and nothing about the server's insides.
 */

const OTHER_ADMIN = 'admin@sunrise.demo.com'; // tenant 2, reseller 1
const NORTHWIND = 'admin@northwind.demo.com'; // reseller 1 (tenants 1-4)
const BEACON = 'admin@beacon.demo.com'; // reseller 2

let portal;
let outbox;
let stateFile;
before(async () => {
  outbox = fs.mkdtempSync(path.join(os.tmpdir(), 'support-mail-'));
  stateFile = path.join(outbox, 'watchdog-state.json');
  portal = await demoPortal({
    prefix: 'support-',
    env: { MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(outbox, 'mail'), ALERT_EMAIL: 'ops@platform.example', WATCHDOG_STATE_FILE: stateFile },
  });
});
after(() => {
  portal?.stop();
  fs.rmSync(outbox, { recursive: true, force: true });
});
const as = async (email, p, opts = {}) => portal.call(p, { ...opts, token: await portal.login(email) });
const mail = () => allMail(path.join(outbox, 'mail'));
const settle = () => new Promise((r) => setTimeout(r, 400));

let requestId;

describe('support requests', () => {
  test('a customer opens one; staff are emailed with the account and page', async () => {
    const res = await as(ADMIN, '/support/requests', {
      method: 'POST',
      body: { subject: 'Phones not ringing', body: 'Since this morning\nthe front desk does not ring.', page: '/numbers' },
    });
    assert.equal(res.status, 201, res.text);
    requestId = res.body.data.id;
    await settle();
    const sent = mail().find((m) => /Support request #/.test(m.subject));
    assert.ok(sent, 'staff were not emailed');
    assert.match(sent.text, /Acme Manufacturing/);
    assert.match(sent.text, /\/numbers/);
  });

  test('staff cannot open one, and each side sees only its own', async () => {
    assert.equal((await as(NORTHWIND, '/support/requests', { method: 'POST', body: { subject: 'x x x', body: 'hello there' } })).status, 403);
    assert.equal((await as(OTHER_ADMIN, `/support/requests/${requestId}`)).status, 404);
    assert.equal((await as(BEACON, `/support/requests/${requestId}`)).status, 404);
    assert.ok(!(await as(BEACON, '/support/requests')).body.data.some((r) => r.id === requestId));
    assert.ok((await as(NORTHWIND, '/support/requests')).body.data.some((r) => r.id === requestId));
    assert.ok((await as(SUPER, '/support/requests')).body.data.some((r) => r.id === requestId));
  });

  test('a staff reply is emailed to whoever asked and marks it answered; only staff close it', async () => {
    const before = mail().length;
    const reply = await as(NORTHWIND, `/support/requests/${requestId}/messages`, { method: 'POST', body: { body: 'We have reset the trunk. Try now.' } });
    assert.equal(reply.status, 201, reply.text);
    assert.equal(reply.body.data.status, 'answered');
    await settle();
    const sent = mail().slice(before).find((m) => String(m.headers.to ?? '').includes('admin@acme.demo.com'));
    assert.ok(sent, 'the customer was not emailed');
    assert.match(sent.text, /reset the trunk/);

    assert.equal((await as(ADMIN, `/support/requests/${requestId}`, { method: 'PATCH', body: { status: 'closed' } })).status, 403);
    const closed = await as(NORTHWIND, `/support/requests/${requestId}`, { method: 'PATCH', body: { status: 'closed' } });
    assert.equal(closed.body.data.status, 'closed');
    const thread = await as(ADMIN, `/support/requests/${requestId}`);
    assert.equal(thread.body.data.messages.length, 2);
  });
});

describe('help articles', () => {
  test('are listed from docs/help and read by name, and nothing else is', async () => {
    const list = await as(ADMIN, '/support/articles');
    assert.ok(list.body.data.some((a) => a.slug === '911-and-your-phones'));
    const one = await as(ADMIN, '/support/articles/911-and-your-phones');
    assert.match(one.body.data.markdown, /^# 911/);
    assert.equal((await as(ADMIN, '/support/articles/..%2f..%2fREADME')).status, 404);
  });
});

describe('the public status page', () => {
  const write = (levels, ranAt = new Date().toISOString()) =>
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        ranAt,
        host: 'pbx-secret-host',
        checks: Object.entries(levels).map(([id, level]) => ({ id, name: id, level, title: `${id} is ${level}`, detail: 'disk /dev/sda1 98% full' })),
        open: {},
      }),
    );

  test('is a 404 until the operator turns it on', async () => {
    assert.equal((await portal.call('/status')).status, 404);
    assert.equal((await as(ADMIN, '/support/settings', { method: 'PUT', body: { status_page_enabled: true } })).status, 403);
    write({ portal: 'ok', asterisk: 'ok', trunks: 'ok', phones: 'ok', disk: 'fail' });
    const on = await as(SUPER, '/support/settings', { method: 'PUT', body: { status_page_enabled: true } });
    assert.equal(on.body.data.status_page_enabled, true);
  });

  test('shows three components and uptime, and none of the server detail', async () => {
    const res = await portal.call('/status');
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.overall, 'operational');
    assert.deepEqual(res.body.data.components.map((c) => c.key), ['portal', 'calling', 'phones']);
    assert.ok(!res.text.includes('pbx-secret-host'));
    assert.ok(!res.text.includes('sda1'));
    assert.equal(res.body.data.uptime.last_24h, 100);

    write({ portal: 'ok', asterisk: 'fail', trunks: 'ok', phones: 'warn' }, new Date(Date.now() + 1000).toISOString());
    const down = await portal.call('/status');
    assert.equal(down.body.data.overall, 'outage');
    assert.equal(down.body.data.components.find((c) => c.key === 'calling').status, 'outage');
    assert.equal(down.body.data.uptime.last_24h, 50);
  });

  test('an old or missing result reads as unknown, not as fine', async () => {
    write({ portal: 'ok', asterisk: 'ok', trunks: 'ok', phones: 'ok' }, new Date(Date.now() - 3 * 3600_000).toISOString());
    const res = await portal.call('/status');
    assert.equal(res.body.data.overall, 'unknown');
  });
});

describe('what the first review found', () => {
  test('a customer sees replies signed by the provider, not by a member of staff', async () => {
    const made = await as('admin@copper.demo.com', '/support/requests', { method: 'POST', body: { subject: 'Hello there', body: 'A question' } });
    await as(SUPER, `/support/requests/${made.body.data.id}/messages`, { method: 'POST', body: { body: 'An answer' } });
    const seen = await as('admin@copper.demo.com', `/support/requests/${made.body.data.id}`);
    const reply = seen.body.data.messages.find((m) => m.author === 'staff');
    assert.equal(reply.author_email, '');
    assert.ok(!JSON.stringify(seen.body).includes(SUPER));
  });

  test('silence, a skipped check and a clock in the future are not counted as up', async () => {
    const file = stateFile;
    const ahead = new Date(Date.now() + 30 * 86_400_000).toISOString();
    fs.writeFileSync(file, JSON.stringify({ ranAt: ahead, checks: [{ id: 'portal', level: 'ok' }, { id: 'asterisk', level: 'ok' }, { id: 'trunks', level: 'ok' }, { id: 'phones', level: 'ok' }], open: {} }));
    assert.equal((await portal.call('/status')).body.data.overall, 'unknown');
    fs.writeFileSync(file, JSON.stringify({ ranAt: new Date().toISOString(), checks: [{ id: 'portal', level: 'skip' }, { id: 'asterisk', level: 'ok' }, { id: 'trunks', level: 'ok' }, { id: 'phones', level: 'ok' }], open: {} }));
    const skipped = await portal.call('/status');
    assert.equal(skipped.body.data.components.find((c) => c.key === 'portal').status, 'unknown');
    const future = portal.inDb(`return db.prepare('SELECT count(*) n FROM status_samples WHERE ran_at > ?').get(new Date(Date.now() + 3600000).toISOString()).n`);
    assert.equal(future, 0);
    assert.equal(skipped.body.data.uptime.days.length, 90);
    assert.ok(skipped.body.data.uptime.last_24h < 100);
  });
});
