import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * The Status column on the Devices page is what the switch says, live.
 *
 * It used to show the row's own active/disabled, which is a setting somebody
 * chose in the edit dialog, read on a list of phones as though it were a fact
 * about the phones. A device can be "active" and unplugged. So the column now
 * asks the switch every ten seconds, through the same endpoint the Live calls
 * page uses, and says registered / not registered / not answering / unknown to
 * the switch -- with switched off and signed out kept as the decisions they
 * are, and the switch's own silence reported rather than drawn as grey.
 *
 * Two halves: the endpoint's contract, on a real server, and the page's use
 * of it, read from the source -- there is no browser in this suite, and the
 * shape the page depends on is the thing to pin.
 */

const ROOT = path.join(import.meta.dirname, '..');
const PAGE = fs.readFileSync(path.join(ROOT, '..', 'web', 'src', 'pages', 'Devices.tsx'), 'utf8');

describe('the page', () => {
  test('polls the switch for registrations rather than showing the row’s own status', () => {
    const block = PAGE.slice(PAGE.indexOf("queryKey: ['registrations'"), PAGE.indexOf('liveByDevice = new Map'));
    assert.match(block, /\/system\/registrations\$\{qs\(params\)\}/, 'the same endpoint Live calls uses, tenant-scoped');
    assert.match(block, /refetchInterval: 10_000/, 'refreshed on its own');
    // The row's own status is no longer what the badge says.
    assert.doesNotMatch(PAGE, /\{d\.status\}/, 'the active/disabled setting is drawn as the status');
    assert.doesNotMatch(PAGE, /statusTone\(d\.status\)/);
  });

  test('says every state the switch can answer, and the two that are decisions', () => {
    for (const label of [
      "label: 'registered'",
      "label: 'not registered'",
      "label: 'registered, not answering'",
      "label: 'unknown to switch'",
      "label: 'switched off'",
      "label: 'signed out'",
      "label: 'switch not answering'",
    ]) {
      assert.ok(PAGE.includes(label), `${label} is not a state the column can show`);
    }
  });

  test('a switched-off device is reported as switched off, before the switch is consulted', () => {
    // A phone somebody disabled is not "not registered" as though something
    // were wrong with it. The decision comes first.
    const fn = PAGE.slice(PAGE.indexOf('const live = (d: Device)'), PAGE.indexOf('const remove = useAction'));
    const off = fn.indexOf("d.status === 'disabled'");
    const asked = fn.indexOf('liveByDevice.get(d.id)');
    const silent = fn.indexOf('registrations.isError');
    assert.ok(off > 0 && asked > 0 && silent > 0);
    assert.ok(off < silent && silent < asked, 'switched off, then the switch’s silence, then its answer');
  });

  test('the edit dialog keeps the enable/disable setting -- it is a decision, not a status', () => {
    assert.match(PAGE, /set\(\{ status: e\.target\.value \}\)/);
  });
});

describe('the endpoint the page relies on', () => {
  let dir;
  let proc;
  let BASE;
  let token;

  const api = async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(`${BASE}${p}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devices-status-'));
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
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (2,1,'Other','other','o.x')").run();
         db.prepare(\`INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id)
                     VALUES ('c@x.com','C',?,'customer_admin',1,1)\`).run(pw);
         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (11,1,'1001','Dana')").run();
         for (const [id, label, status] of [[1,'Desk','active'],[2,'Spare','disabled'],[3,'Softphone','active']]) {
           db.prepare(\`INSERT INTO devices (id,tenant_id,extension_id,label,sip_username,sip_password,status)
                       VALUES (?,1,11,?,?,'s',?)\`).run(id, label, 'acme-' + id, status);
         }
         db.prepare(\`INSERT INTO devices (id,tenant_id,label,sip_username,sip_password)
                     VALUES (9,2,'Theirs','other-9','s')\`).run();`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );
    proc = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        MFA_REQUIRED: 'false',
        SIP_REGISTRAR_HOST: 'sip.example.com',
      },
    });
    BASE = proc.base;
    token = (await api('/auth/login', { method: 'POST', body: { email: 'c@x.com', password: 'test-password-1234' } })).body.token;
    assert.ok(token, 'could not sign in');
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('answers one row per device on the account, with the fields the column reads', async () => {
    const res = await api('/system/registrations');
    assert.equal(res.status, 200);
    const rows = res.body.data;
    assert.deepEqual(rows.map((r) => r.device_id).sort(), [1, 2, 3], 'every device of this account, nobody else’s');
    for (const r of rows) {
      assert.equal(typeof r.state, 'string');
      assert.equal(typeof r.registered, 'boolean', 'the page reads `registered` to tell not-answering from not-registered');
      assert.equal(typeof r.on_switch, 'boolean', 'the page reads `on_switch` to say unknown to switch');
      assert.equal(typeof r.contact, 'string');
      assert.equal(typeof r.user_agent, 'string');
    }
  });

  test('a disabled device is never reported as registered', async () => {
    // The page says "switched off" before it asks; the switch must agree,
    // so the two cannot disagree on any screen that asks it directly.
    const rows = (await api('/system/registrations')).body.data;
    const spare = rows.find((r) => r.device_id === 2);
    assert.equal(spare.registered, false);
    assert.notEqual(spare.state, 'Reachable');
  });
});
