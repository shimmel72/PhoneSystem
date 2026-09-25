import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * Putting a phone on the alternate UDP port.
 *
 * An endpoint that names a transport the switch does not have fails to load,
 * and its phone cannot register -- with nothing on the handset to say why. The
 * alternate port is the one transport a working install may not have added
 * yet, so the portal refuses to assign it while the switch's configuration is
 * readable and has no such section, and says what to add.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let etc;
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

describe('the alternate UDP port on a device', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alt-udp-'));
    etc = path.join(dir, 'asterisk');
    fs.mkdirSync(path.join(etc, 'pjsip.d'), { recursive: true });
    fs.writeFileSync(
      path.join(etc, 'pjsip.d', '00-transports.conf'),
      '[transport-udp]\ntype=transport\nprotocol=udp\nbind=0.0.0.0:5060\n',
    );
    const dbPath = path.join(dir, 'test.db');
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
         db.prepare(\`INSERT INTO users (email,name,password_hash,role) VALUES ('s@x.com','S',?,'super_admin')\`)
           .run(bcrypt.hashSync('test-password-1234', 4));
         db.prepare(\`INSERT INTO devices (id,tenant_id,label,kind,sip_username,sip_password,transport,codecs,max_contacts,status)
                     VALUES (1,1,'Desk','desk_phone','acme-d1','x','transport-udp','ulaw',1,'active')\`).run();`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );
    proc = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        ASTERISK_ETC: etc,
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        MFA_REQUIRED: 'false',
      },
    });
    BASE = proc.base;
    token = (await api('/auth/login', { method: 'POST', body: { email: 's@x.com', password: 'test-password-1234' } })).body.token;
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('is refused while the switch has no such transport, and says what to add', async () => {
    const r = await api('/devices/1?tenantId=1', { method: 'PATCH', body: { transport: 'transport-udp-alt' } });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.match(r.body.error, /\[transport-udp-alt\]/);
    assert.match(r.body.error, /5080/);
    // And nothing was written: the phone is still told the ordinary port.
    const creds = await api('/devices/1/credentials?tenantId=1');
    assert.equal(creds.status, 200, JSON.stringify(creds.body));
    assert.equal(creds.body.data.port, 5060);
  });

  test('is accepted once the switch has it, and the phone is told port 5080 over UDP', async () => {
    fs.appendFileSync(
      path.join(etc, 'pjsip.d', '00-transports.conf'),
      '\n[transport-udp-alt]\ntype=transport\nprotocol=udp\nbind=0.0.0.0:5080\n',
    );
    const r = await api('/devices/1?tenantId=1', { method: 'PATCH', body: { transport: 'transport-udp-alt' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const creds = await api('/devices/1/credentials?tenantId=1');
    assert.equal(creds.status, 200, JSON.stringify(creds.body));
    assert.equal(creds.body.data.transport, 'udp');
    assert.equal(creds.body.data.port, 5080);
  });

  test('a provisioned phone moved to another transport is told to restart, over the one it is on', async () => {
    // Re-read addresses the endpoint, and the switch sends it over the
    // endpoint's transport -- which the save changes about two seconds later.
    // After that, a check-sync to a phone still on UDP goes out over TLS and
    // never arrives, so the phone never fetches the file that would move it.
    // Found when no phone, of either make, ever tried TLS. So the save sends
    // the restart itself, before it answers and so before the switch changes.
    const models = await api('/provisioning/models?tenantId=1');
    const fanvil = (models.body.data ?? []).find((m) => m.vendor === 'Fanvil' && m.model === 'X / XU series');
    assert.ok(fanvil, JSON.stringify(models.body).slice(0, 300));
    const onModel = await api('/devices/1?tenantId=1', { method: 'PATCH', body: { phone_model_id: fanvil.id } });
    assert.equal(onModel.status, 200, JSON.stringify(onModel.body));
    assert.equal(onModel.body.transport_notice, undefined, 'no transport change, no restart');

    const r = await api('/devices/1?tenantId=1', { method: 'PATCH', body: { transport: 'transport-tls' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.transport_notice?.sent, true, JSON.stringify(r.body));
    assert.equal(r.body.transport_notice.event, 'check-sync;reboot=true');
    assert.match(r.body.transport_notice.message, /TLS on port 5061/);

    // Saving the same transport again is not a change, and restarts nothing.
    const again = await api('/devices/1?tenantId=1', { method: 'PATCH', body: { transport: 'transport-tls', label: 'Desk' } });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.transport_notice, undefined);
  });
});
