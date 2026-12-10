import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * The 911 coverage answer, read by a plain user.
 *
 * GET /e911 hides where a colleague works from; the coverage answer beside it
 * carried the same addresses, caller names and callback numbers for every
 * phone on the account. A plain user now sees those only for their own
 * phones. The counts are the account's, so they stay whole; administrators
 * and staff see exactly what they did before.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let proc;
let BASE;
const tokens = {};

const COLLEAGUE_STREET = '77 Hidden Lane';
const COLLEAGUE_CALLBACK = '+12165550177';
const COLLEAGUE_GAP_STREET = '88 Unregistered Rd';
const COLLEAGUE_GAP_CALLBACK = '+12165550188';
const OWN_STREET = '1 Main St';

const get = async (p, token) => {
  const res = await fetch(`${BASE}${p}`, { headers: { authorization: `Bearer ${token}` } });
  const text = await res.text();
  return { status: res.status, body: JSON.parse(text), text };
};

describe('911 coverage, as a plain user sees it', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e911-coverage-veil-'));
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
         const mk = db.prepare('INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,account_kind) VALUES (?,?,?,?,?,?,?,?)');
         mk.run(1,'c@x.com','Admin',pw,'customer_admin',1,1,'portal');
         mk.run(2,'u@x.com','Una',pw,'customer_user',1,1,'portal');
         mk.run(3,'v@x.com','Vic',pw,'customer_user',1,1,'portal');
         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (10,1,'1001','Una')").run();
         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (11,1,'1002','Vic')").run();
         const dev = db.prepare("INSERT INTO devices (id,tenant_id,extension_id,user_id,label,kind,sip_username,sip_password,status) VALUES (?,1,?,?,?,'desk_phone',?,'pw','active')");
         dev.run(20,10,2,'Una desk','acme-1001');
         dev.run(21,11,3,'Vic desk','acme-1002');
         dev.run(22,11,3,'Vic home','acme-1002b');
         const loc = db.prepare(\`INSERT INTO e911_locations
           (tenant_id,device_id,street,city,state,postal_code,status,callback_number,provider_endpoint_id,sip_from_id)
           VALUES (1,?,?,'Columbus','OH','43215','verified',?,?,?)\`);
         // Una's own phone and Vic's desk phone are registered with the carrier.
         loc.run(20,'${OWN_STREET}','+12165550101','ep-20','from-20');
         loc.run(21,'${COLLEAGUE_STREET}','${COLLEAGUE_CALLBACK}','ep-21','from-21');
         // Vic's home phone has an address typed in that the carrier was never told:
         // a gap, still carrying its callback number.
         loc.run(22,'${COLLEAGUE_GAP_STREET}','${COLLEAGUE_GAP_CALLBACK}','','');`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );
    proc = await startServer({
      cwd: ROOT,
      env: { ...process.env, DB_PATH: dbPath, JWT_SECRET: 'a'.repeat(48), DEMO_MODE: 'false', SKIP_WEB_BUILD: '1', MFA_REQUIRED: 'false' },
    });
    BASE = proc.base;
    // A plain user is a phone account: it signs in at the app's door.
    for (const [who, email, door] of [['admin', 'c@x.com', 'login'], ['user', 'u@x.com', 'app/login']]) {
      const res = await fetch(`${BASE}/auth/${door}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password: 'test-password-1234' }),
      });
      const body = await res.json();
      assert.ok(body.token, `${who} should sign in: ${JSON.stringify(body)}`);
      tokens[who] = body.token;
    }
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a plain user does not read where a colleague works from, or their callback number', async () => {
    const cov = await get('/e911/coverage', tokens.user);
    assert.equal(cov.status, 200, cov.text);
    for (const secret of [COLLEAGUE_STREET, COLLEAGUE_CALLBACK, COLLEAGUE_GAP_CALLBACK, 'Acme - Vic']) {
      assert.ok(!cov.text.includes(secret), `the coverage answer should not carry ${secret}`);
    }
    const vic = [...cov.body.data.devices, ...cov.body.data.gaps].filter((d) => d.user_id === 3);
    assert.ok(vic.length >= 2);
    for (const d of vic) {
      assert.equal(d.address, '');
      assert.equal(d.caller_name, '');
      assert.equal(d.callback_number, '');
    }
  });

  test('but still sees their own phone in full, and the account’s counts whole', async () => {
    const { body } = await get('/e911/coverage', tokens.user);
    const cov = body.data;
    const mine = cov.devices.find((d) => d.device_id === 20);
    assert.match(mine.address, new RegExp(OWN_STREET));
    assert.equal(mine.callback_number, '+12165550101');
    assert.equal(mine.caller_name, 'Acme - Una');
    assert.equal(cov.total, 3);
    assert.equal(cov.covered, 2);
    assert.equal(cov.awaiting_carrier, 1);
    assert.equal(cov.covered + cov.gaps.length, cov.total);
    // Vic's registered desk phone still counts as covered, it is only veiled.
    assert.equal(cov.devices.find((d) => d.device_id === 21).dispatchable, true);
  });

  test('an administrator still sees every address on the account', async () => {
    const cov = await get('/e911/coverage', tokens.admin);
    assert.equal(cov.status, 200, cov.text);
    const vicDesk = cov.body.data.devices.find((d) => d.device_id === 21);
    assert.match(vicDesk.address, new RegExp(COLLEAGUE_STREET));
    assert.equal(vicDesk.callback_number, COLLEAGUE_CALLBACK);
    assert.equal(vicDesk.caller_name, 'Acme - Vic');
    const vicHome = cov.body.data.gaps.find((d) => d.device_id === 22);
    assert.equal(vicHome.callback_number, COLLEAGUE_GAP_CALLBACK);
    assert.equal(cov.body.data.covered + cov.body.data.gaps.length, cov.body.data.total);
  });
});
