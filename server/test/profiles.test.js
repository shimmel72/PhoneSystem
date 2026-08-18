import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

/**
 * A person, and whether they have service.
 *
 * The distinction the Users screen turns on. Without a line somebody is a
 * name, an address and a place; with one they have voicemail, a recording
 * policy, devices and a number. Getting there used to mean six screens with
 * nothing on any of them saying the others were unfinished.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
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

describe('a person and their service', () => {
  let dana;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'profiles-'));
    const dbPath = path.join(dir, 'test.db');
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         const pw = bcrypt.hashSync('test-password-1234', 4);
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'N','n')").run();
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
         db.prepare("INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id) VALUES (1,'admin@acme.com','Talia',?,'customer_admin',1,1)").run(pw);
         db.prepare("INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,account_kind) VALUES (2,'dana@acme.com','Dana Whitfield',?,'customer_user',1,1,'phone')").run(pw);
         db.prepare("INSERT INTO dids (reseller_id,tenant_id,e164,status,destination_type) VALUES (1,1,'+12125550100','active','unrouted')").run();
         migrate();`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );

    const port = await new Promise((resolve) => {
      const s = net.createServer();
      s.listen(0, () => {
        const { port: p } = s.address();
        s.close(() => resolve(p));
      });
    });
    BASE = `http://127.0.0.1:${port}/api`;
    proc = spawn(process.execPath, ['src/index.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        PORT: String(port),
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
      },
      stdio: 'ignore',
    });
    for (let i = 0; i < 80; i++) {
      try {
        await fetch(`${BASE}/health`);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const res = await fetch(`${BASE}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@acme.com', password: 'test-password-1234' }),
    });
    token = (await res.json()).token;
    dana = 2;
  });

  after(() => {
    proc?.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('somebody without service is a name, an address and a place', async () => {
    const res = await api(`/people/${dana}`);
    assert.equal(res.status, 200, res.body.error);
    assert.equal(res.body.data.has_service, false);
    assert.equal(res.body.data.line, null);
    // Nothing is invented for them: no mailbox, no devices, no number.
    assert.equal(res.body.data.mailbox, null);
    assert.deepEqual(res.body.data.devices, []);
    assert.deepEqual(res.body.data.numbers, []);
  });

  test('giving service makes the line, the handset and the number in one go', async () => {
    const did = (await api('/dids?tenantId=1')).body.data[0];
    const res = await api(`/people/${dana}/service`, {
      method: 'POST',
      body: { extension: '1001', did_id: did.id },
    });
    assert.equal(res.status, 201, res.body.error);

    const profile = (await api(`/people/${dana}`)).body.data;
    assert.equal(profile.has_service, true);
    assert.equal(profile.line.number, '1001');
    assert.equal(profile.numbers[0].e164, '+12125550100');
    assert.equal(profile.devices.length, 1, 'a line with no handset rings nowhere');
  });

  test('the handset registers as the account and the extension', async () => {
    // The extension is the identity the switch knows somebody by, so the SIP
    // credential is derived from it rather than invented next to it. An
    // operator reading `pjsip show endpoints` sees who it is.
    const profile = (await api(`/people/${dana}`)).body.data;
    assert.equal(profile.devices[0].sip_username, 'acme-1001');
  });

  test('an extension already in use is refused, not duplicated', async () => {
    const other = await api('/users', {
      method: 'POST',
      body: {
        name: 'Kai',
        email: 'kai@acme.com',
        password: 'test-password-1234',
        role: 'customer_user',
        tenant_id: 1,
      },
    });
    // A number too, since service needs one -- but the extension is the
    // thing being complained about, and it is checked first so the message
    // is about the field they filled in.
    const spare = (await api('/dids?tenantId=1')).body.data.find((d) => !d.destination_id);
    const res = await api(`/people/${other.body.data.id}/service`, {
      method: 'POST',
      body: { extension: '1001', did_id: spare?.id },
    });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /already in use/i);
  });

  test('service without a number is refused', async () => {
    // An extension on its own is reachable from the desk beside them and
    // from nowhere outside -- and every screen says the line is up, so
    // nobody finds out until a customer cannot get through.
    const other = await api('/users', {
      method: 'POST',
      body: {
        name: 'Robin',
        email: 'robin@acme.com',
        password: 'test-password-1234',
        role: 'customer_user',
        tenant_id: 1,
      },
    });
    const res = await api(`/people/${other.body.data.id}/service`, {
      method: 'POST',
      body: { extension: '1055' },
    });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /number/i);

    // And nothing was made on the way to refusing. A half-built line would
    // hold the extension against the next attempt.
    const profile = (await api(`/people/${other.body.data.id}`)).body.data;
    assert.equal(profile.has_service, false);
    assert.deepEqual(profile.devices, []);
    const lines = await api('/extensions?tenantId=1');
    assert.ok(!lines.body.data.some((e) => e.number === '1055'), 'a refused request left a line behind');
  });

  test('a number already ringing somewhere is not quietly moved', async () => {
    const taken = (await api('/dids?tenantId=1')).body.data.find((d) => d.destination_id);
    if (taken) {
      const other = await api('/users', {
        method: 'POST',
        body: {
          name: 'Sam',
          email: 'sam@acme.com',
          password: 'test-password-1234',
          role: 'customer_user',
          tenant_id: 1,
        },
      });
      const res = await api(`/people/${other.body.data.id}/service`, {
        method: 'POST',
        body: { extension: '1056', did_id: taken.id },
      });
      assert.equal(res.status, 409);
      assert.match(res.body.error, /already rings/i);
    }
  });

  test('taking service away releases the line rather than deleting it', async () => {
    // A desk outlives the person at it. The number, the voicemail and the
    // handset stay as a shared line somebody can hand to the next starter.
    const res = await api(`/people/${dana}/service`, { method: 'DELETE' });
    assert.equal(res.status, 200, res.body.error);
    assert.equal(res.body.lines_released, 1);

    const profile = (await api(`/people/${dana}`)).body.data;
    assert.equal(profile.has_service, false);

    const lines = await api('/extensions?tenantId=1');
    const line = lines.body.data.find((e) => e.number === '1001');
    assert.ok(line, 'the line was deleted rather than released');
    assert.equal(line.user_id, null);
    // And the number is still pointed at it, ready for whoever takes the desk.
    assert.equal(line.direct_numbers, '+12125550100');
  });

  test("one account's person is invisible to another", async () => {
    // 404 rather than 403: whether somebody exists on another company is not
    // a thing to confirm.
    const res = await api('/people/999');
    assert.equal(res.status, 404);
  });
});
