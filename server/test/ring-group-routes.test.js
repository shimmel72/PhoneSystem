import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * A ring group's tabs, through the API they read.
 *
 * The service tests pin the rules; these pin that the routes apply them from
 * the form's side -- a group made through POST has its mailbox before the
 * response returns, a renumber through PATCH moves the recordings, and the
 * three reads answer in the shape the shared voicemail components expect.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let dbPath;
let spool;
let proc;
let BASE;
let token;

const api = async (p, { method = 'GET', body } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

/** Runs a snippet against the test database in its own process. */
const query = (source) =>
  JSON.parse(
    execFileSync(
      process.execPath,
      ['--input-type=module', '-e', `const { db } = await import('./src/db/index.js');\n${source}`],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath, VOICEMAIL_DIR: spool }, encoding: 'utf8' },
    ).split('@@')[1],
  );

describe('a ring group over the API', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgroutes-'));
    dbPath = path.join(dir, 'test.db');
    spool = path.join(dir, 'spool');
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO users (email,name,password_hash,role)
                     VALUES ('s@x.com','S',?,'super_admin')\`)
           .run(bcrypt.hashSync('test-password-1234', 4));
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain)
                     VALUES (1,1,'Acme','acme','acme.example.com')\`).run();
         for (const [id, n] of [[11,'1001'],[12,'1002']]) {
           db.prepare('INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (?,1,?,?)').run(id, n, 'Line ' + n);
           db.prepare("INSERT INTO devices (tenant_id,extension_id,label,sip_username,sip_password,status) VALUES (1,?,?,?,'x','active')")
             .run(id, 'Desk ' + n, 'acme-' + n);
         }`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath, VOICEMAIL_DIR: spool }, stdio: 'pipe' },
    );

    proc = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        VOICEMAIL_DIR: spool,
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        MFA_REQUIRED: 'false',
        AUTH_RATE_LIMIT: '500',
        LOGIN_ACCOUNT_RATE_LIMIT: '500',
      },
    });
    BASE = proc.base;

    const login = await fetch(`${BASE}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 's@x.com', password: 'test-password-1234' }),
    });
    token = (await login.json()).token;
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  let groupId;

  test('creating a group creates its mailbox, numbered like it', async () => {
    const made = await api('/routing/ring-groups?tenantId=1', {
      method: 'POST',
      body: { name: 'Sales', number: '600', members: ['1001', '1002'] },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    groupId = made.body.data.id;

    const box = await api(`/routing/ring-groups/${groupId}/mailbox`);
    assert.equal(box.status, 200);
    assert.equal(box.body.data.mailbox, '600');
    assert.equal(box.body.data.general, true);
    assert.equal(box.body.data.pin, undefined, 'the PIN is never listed');
    assert.equal(box.body.data.has_pin, true);
    // The four the group's dialplan plays, announcement first.
    assert.deepEqual(box.body.data.greetings.map((g) => g.kind), ['name', 'unavail', 'busy', 'temp']);
    assert.equal(box.body.data.total, 0);
    // And the Voicemail page's own list agrees about what this box is asked.
    const boxes = await api('/voicemail/boxes?tenantId=1');
    const listed = boxes.body.data.find((b) => b.mailbox === '600');
    assert.ok(listed, 'on the mailbox list');
    assert.deepEqual(listed.greetings.map((g) => g.kind), ['name', 'unavail', 'busy', 'temp']);
  });

  test('renumbering through the form takes the recordings along', async () => {
    fs.mkdirSync(path.join(spool, 'tenant-1', '600'), { recursive: true });
    fs.writeFileSync(path.join(spool, 'tenant-1', '600', 'greet.wav'), 'RIFF');
    const moved = await api(`/routing/ring-groups/${groupId}`, { method: 'PATCH', body: { number: '650' } });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal((await api(`/routing/ring-groups/${groupId}/mailbox`)).body.data.mailbox, '650');
    assert.ok(fs.existsSync(path.join(spool, 'tenant-1', '650', 'greet.wav')));
    assert.ok(!fs.existsSync(path.join(spool, 'tenant-1', '600')));
    // Back, so the rest of this file reads as written.
    assert.equal((await api(`/routing/ring-groups/${groupId}`, { method: 'PATCH', body: { number: '600' } })).status, 200);
  });

  test("saving a group on its default fallback -- its own mailbox -- is not refused", async () => {
    // The form sends the whole row back, and the row's fallback is
    // 'voicemail' with no mailbox named, which means the group's own. That
    // combination was refused as "choose which voicemail", so every save of a
    // group that had never touched the fallback failed.
    const saved = await api(`/routing/ring-groups/${groupId}`, {
      method: 'PATCH',
      body: { name: 'Sales', number: '600', members: ['1001'], fallback_type: 'voicemail', fallback_id: null },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    // While a mailbox that is named still has to exist.
    const bad = await api(`/routing/ring-groups/${groupId}`, {
      method: 'PATCH',
      body: { fallback_type: 'voicemail', fallback_id: 999999 },
    });
    assert.equal(bad.status, 422);
    // And an extension fallback still needs its extension.
    const ext = await api(`/routing/ring-groups/${groupId}`, {
      method: 'PATCH',
      body: { fallback_type: 'extension', fallback_id: null },
    });
    assert.equal(ext.status, 422);
    await api(`/routing/ring-groups/${groupId}`, { method: 'PATCH', body: { fallback_type: 'voicemail', fallback_id: null, members: ['1001', '1002'] } });
  });

  test('menu keys are checked like any other destination', async () => {
    const bad = await api(`/routing/ring-groups/${groupId}`, {
      method: 'PATCH',
      body: { options: [{ digit: '1', dest_type: 'extension', dest_id: 999999 }] },
    });
    assert.equal(bad.status, 422);
    assert.match(bad.body.error, /Option 1/);
    const twice = await api(`/routing/ring-groups/${groupId}`, {
      method: 'PATCH',
      body: { options: [
        { digit: '1', dest_type: 'extension', dest_id: 11 },
        { digit: '1', dest_type: 'extension', dest_id: 12 },
      ] },
    });
    assert.equal(twice.status, 422);
    assert.match(twice.body.error, /both use 1/);
    const good = await api(`/routing/ring-groups/${groupId}`, {
      method: 'PATCH',
      body: { options: [{ digit: '1', dest_type: 'extension', dest_id: 11, label: 'Sales' }], menu_timeout: 8 },
    });
    assert.equal(good.status, 200, JSON.stringify(good.body));
    // Read back as a list with the target described, the way the form shows it.
    assert.equal(good.body.data.options[0].dest_label !== undefined, true);
    assert.equal(good.body.data.menu_timeout, 8);
    assert.equal((await api(`/routing/ring-groups/${groupId}`, { method: 'PATCH', body: { menu_timeout: 99 } })).status, 422);
  });

  test('the agents read says what the account knows and admits what the switch was not asked', async () => {
    const res = await api(`/routing/ring-groups/${groupId}/agents`);
    assert.equal(res.status, 200);
    // The test switch is the simulator, which cannot be asked -- and the
    // answer says so instead of showing four green ticks.
    assert.equal(res.body.data.live, false);
    const [first] = res.body.data.agents;
    assert.equal(first.number, '1001');
    assert.equal(first.active, true);
    assert.equal(first.devices, 1);
    assert.equal(first.registered, null);
    assert.equal(first.signed_out, null);
  });

  test('the report is made from the calls the hangup handler reported', async () => {
    const start = Math.floor(Date.now() / 1000) - 120;
    query(`const { recordGroupCall } = await import('./src/services/ring-groups.js');
      const ev = (x) => ({ RGTenant: '1', RGGroup: '${groupId}', RGId: 'u', RGStart: '${start}', RGCaller: '1', RGCallerName: '', RGWait: '5', RGTalk: '0', RGAgent: '', ...x });
      recordGroupCall(ev({ RGOutcome: 'answered', RGAgent: 'PJSIP/acme-1002-0000000a', RGTalk: '30' }));
      recordGroupCall(ev({ RGOutcome: 'abandoned' }));
      recordGroupCall(ev({ RGOutcome: 'unanswered' }));
      process.stdout.write('@@' + JSON.stringify(db.prepare('SELECT count(*) AS n FROM ring_group_calls').get().n) + '@@');`);
    const res = await api(`/routing/ring-groups/${groupId}/stats?days=7`);
    assert.equal(res.status, 200);
    const s = res.body.data;
    assert.equal(s.offered, 3);
    assert.equal(s.answered, 1);
    assert.equal(s.abandoned, 1);
    assert.equal(s.overflowed, 1);
    assert.equal(s.answer_rate_pct, 33);
    assert.equal(s.agents.length, 1);
    assert.equal(s.agents[0].agent_number, '1002');
    assert.ok(Array.isArray(s.hourly));
  });

  test('deleting the group leaves its mailbox and messages where they are', async () => {
    const boxId = (await api(`/routing/ring-groups/${groupId}/mailbox`)).body.data.id;
    const gone = await api(`/routing/ring-groups/${groupId}`, { method: 'DELETE' });
    assert.equal(gone.status, 200);
    // A mailbox somebody may have messages in is not collateral. It is a
    // general mailbox now, removable from the Voicemail page on purpose.
    const boxes = await api('/voicemail/boxes?tenantId=1');
    assert.ok(boxes.body.data.some((b) => b.id === boxId), 'the mailbox survived the group');
  });
});
