import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

/**
 * A line that is nobody's stops wearing somebody's name.
 *
 * ---------------------------------------------------------------------------
 * The fault, three times reported
 *
 * "The app is showing users with no service." Twice fixed, twice back, and the
 * shape is always the same row: status 'active', user_id NULL, assigned_type
 * 'user', display_name still reading the departed person's name.
 *
 * That row cannot be filtered out downstream and it is worth being precise
 * about why, because the obvious fix is the dangerous one. lib/service.js
 * reports a holderless line as in service on purpose -- a lobby phone, a
 * conference room and a warehouse handset are exactly that, and they ring.
 * Nothing distinguishes them from a released person's line: `kind` is 'user'
 * for both, because a shared desk phone is not a Resource. So a rule that hid
 * the ghost would dark every conference room in the estate, which is a worse
 * bug than the one being fixed.
 *
 * The invariant has to hold where the line loses its holder instead. Three
 * paths already kept it. Two did not, and this file is both of them:
 *
 *   PATCH /extensions/:id with user_id: null -- the "Who" dropdown on the
 *   Lines screen, set back to nobody. The commonest of all of them.
 *
 *   Every row written by the release paths that existed before the rule did.
 *   No sweep had ever touched those, which is the whole of why closing the
 *   door twice did not stop it coming back.
 * ---------------------------------------------------------------------------
 */

const ROOT = path.join(import.meta.dirname, '..');
const PASSWORD = 'test-password-1234';

let dir;
let dbPath;
let proc;
let BASE;
let token;

const sql = (source) =>
  execFileSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: ROOT,
    env: { ...process.env, DB_PATH: dbPath },
    stdio: 'pipe',
    encoding: 'utf8',
  });

const query = (source) => {
  const out = sql(
    `const { db } = await import('./src/db/index.js');
     process.stdout.write('@@' + JSON.stringify((() => { ${source} })()));`,
  );
  return JSON.parse(out.slice(out.indexOf('@@') + 2));
};

const line = (number) =>
  query(
    `return db.prepare("SELECT number, user_id, display_name, email, status, assigned_type FROM extensions WHERE number = ?").get('${number}')`,
  );

const api = async (p, { method = 'GET', body } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

/** The row as the mobile app receives it, which is the whole point of this. */
const directory = async () => (await api('/extensions')).body.data ?? [];

const seed = () =>
  sql(`const { db, migrate } = await import('./src/db/index.js');
       const bcrypt = (await import('bcryptjs')).default;
       migrate();
       const h = bcrypt.hashSync('${PASSWORD}', 4);
       db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
       db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,timezone)
                   VALUES (1,1,'Acme','acme','acme.example.com','America/Chicago')\`).run();
       db.prepare(\`INSERT INTO plans (id,reseller_id,name,monthly_price_cents,max_extensions)
                   VALUES (1,1,'Std',2500,25)\`).run();
       db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,plan_id,account_kind)
                   VALUES (1,'admin@acme.com','Ada Admin',?,'customer_admin',1,1,1,'portal')\`).run(h);
       db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,plan_id,account_kind)
                   VALUES (2,'dana@acme.com','Dana Brooks',?,'customer_user',1,1,1,'phone')\`).run(h);
       db.prepare('INSERT INTO endpoint_users (tenant_id,user_id) VALUES (1,1),(1,2)').run();
       db.prepare(\`INSERT INTO extensions (id,tenant_id,user_id,number,display_name,email)
                   VALUES (1,1,1,'1000','Ada Admin','admin@acme.com')\`).run();
       db.prepare(\`INSERT INTO extensions (id,tenant_id,user_id,number,display_name,email)
                   VALUES (2,1,2,'1001','Dana Brooks','dana@acme.com')\`).run();
       // A deliberate shared line: holderless from the start, and the thing
       // every filter proposed for this bug would have broken.
       db.prepare(\`INSERT INTO extensions (id,tenant_id,user_id,number,display_name,email)
                   VALUES (3,1,NULL,'1500','Conference Room','')\`).run();
       // A shared line with a notification address, which is why carrying an
       // email cannot on its own be the test for a ghost.
       db.prepare(\`INSERT INTO extensions (id,tenant_id,user_id,number,display_name,email)
                   VALUES (4,1,NULL,'1501','Warehouse','warehouse-vm@acme.com')\`).run();`);

const start = async () => {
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
      ASTERISK_DRIVER: 'mock',
      // Not what this file is about; the second factor has its own suite.
      MFA_APP: 'off',
      MFA_REQUIRED: 'false',
      LOGIN_ACCOUNT_RATE_LIMIT: '200',
      AUTH_RATE_LIMIT: '500',
    },
    stdio: 'ignore',
  });
  for (let i = 0; i < 80; i += 1) {
    try {
      await fetch(`${BASE}/health`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  const login = await api('/auth/login', {
    method: 'POST',
    body: { email: 'admin@acme.com', password: PASSWORD },
  });
  token = login.body.token;
  assert.ok(token, `no token: ${JSON.stringify(login.body)}`);
};

const stop = () => {
  const p = proc;
  proc = null;
  if (!p || p.exitCode !== null || p.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    p.once('exit', resolve);
    p.kill();
  });
};

describe('unassigning a line on the Lines screen', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'released-'));
    dbPath = path.join(dir, 'test.db');
    seed();
    await start();
  });

  after(async () => {
    await stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('takes the person’s name off the line with them', async () => {
    // The row this test exists for. Left as it was, it is indistinguishable
    // from a conference room -- active, holderless, assigned_type 'user' -- so
    // it is reported in service and every handset shows a key called
    // "Dana Brooks" for somebody who no longer has a phone.
    const res = await api('/extensions/2', { method: 'PATCH', body: { user_id: null } });
    assert.equal(res.status, 200, JSON.stringify(res.body));

    const after = line('1001');
    assert.equal(after.user_id, null);
    assert.equal(after.display_name, 'Extension 1001');
  });

  /**
   * A disclosure rather than a stale field, and nothing on either screen would
   * have shown it. The holder was re-derived as `body.user_id ?? ext.user_id`,
   * and `??` reads an explicit null as "not mentioned" -- so unassigning a line
   * resolved the holder to the person being removed and wrote their address
   * back onto a row they no longer hold.
   */
  test('and stops sending its voicemail to them', () => {
    assert.equal(line('1001').email, '');
  });

  test('so the app is not offered a person who has no phone', async () => {
    const rows = await directory();
    const released = rows.find((r) => r.number === '1001');
    assert.ok(released, 'the line vanished entirely, which is not what was wanted');
    assert.equal(released.display_name, 'Extension 1001');
    assert.doesNotMatch(JSON.stringify(rows), /Dana Brooks/);
  });

  /**
   * Deliberately still in service. It is a line the company owns with a number
   * attached; what was wrong was that it claimed to be a person, not that it
   * exists. Whether it should exist is a decision for a screen with a
   * confirmation on it.
   */
  test('the line itself stays, as a shared line', async () => {
    const released = (await directory()).find((r) => r.number === '1001');
    assert.equal(released.in_service, true);
    assert.equal(released.status, 'active');
  });

  test('a name given in the same breath is kept', async () => {
    await api('/extensions/1', {
      method: 'PATCH',
      body: { user_id: null, display_name: 'Front Desk' },
    });
    // Somebody turning a departing person's line into the front desk has said
    // what it is. The form echoing the whole row back unchanged is not that,
    // which is why this is a comparison and not an `undefined` check.
    assert.equal(line('1000').display_name, 'Front Desk');
    assert.equal(line('1000').email, '');
  });

  test('a line that was never anybody’s is left alone', () => {
    assert.equal(line('1500').display_name, 'Conference Room');
    assert.equal(line('1501').email, 'warehouse-vm@acme.com');
  });
});

// ===========================================================================
// The half that closing the door does not fix
// ===========================================================================

describe('lines orphaned before the rule existed', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'released-old-'));
    dbPath = path.join(dir, 'test.db');
    seed();

    // What the pre-2026-08-29 release path left behind: the holder taken off,
    // and nothing else touched. Written straight to the table because the code
    // that used to do it is gone -- which is exactly the problem, since the
    // rows it wrote are not.
    sql(`const { db } = await import('./src/db/index.js');
         db.prepare("UPDATE extensions SET user_id = NULL WHERE number = '1001'").run();`);

    // A second one whose person has since been deleted outright, so nothing in
    // the row can be matched against an account. Asserted below as a known gap
    // rather than left to be discovered.
    sql(`const { db } = await import('./src/db/index.js');
         db.prepare(\`INSERT INTO extensions (id,tenant_id,user_id,number,display_name,email)
                     VALUES (9,1,NULL,'1099','Gone Forever','gone@acme.com')\`).run();`);

    await start();
  });

  after(async () => {
    await stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('are retired on start-up, not left for the next report', () => {
    // migrate() runs on boot, and start() above has already booted the server.
    assert.equal(line('1001').display_name, 'Extension 1001');
    assert.equal(line('1001').email, '');
  });

  test('and the shared lines beside them are untouched', () => {
    assert.equal(line('1500').display_name, 'Conference Room');
    // The one that makes the predicate narrow rather than convenient: carrying
    // an address is not evidence of a ghost, because a shared mailbox has one.
    assert.equal(line('1501').display_name, 'Warehouse');
    assert.equal(line('1501').email, 'warehouse-vm@acme.com');
  });

  /**
   * The known gap, asserted so it is a decision rather than a surprise. A line
   * whose holder was deleted outright matches no account, and nothing in the
   * row records that it ever had one -- so it keeps its name until somebody
   * clears it on the Lines screen. Failing this way round is the safe one: the
   * alternative predicate that would catch it also catches every conference
   * room.
   */
  test('except one whose person was deleted, which nothing can identify', () => {
    assert.equal(line('1099').display_name, 'Gone Forever');
  });

  test('runs again without doing anything the second time', async () => {
    await stop();
    await start();
    assert.equal(line('1001').display_name, 'Extension 1001');
    assert.equal(line('1500').display_name, 'Conference Room');
  });
});
