import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * A 911 address belongs to a device, and to nothing else.
 *
 * A line used to have a 911 location of its own as well
 * (extensions.e911_location_id). Nothing that places a 911 call read it --
 * the dialplan looks up the calling device -- but the Profile page offered to
 * set it, and the extension route took whatever id it was handed and the
 * person route read the location back by that id, from any account. So an
 * administrator could point their own line at another company's location id
 * and read that company's address back on their own profile page. The column
 * is gone; these tests hold the door shut and check what replaced it:
 *
 *   - the old key is ignored rather than refused, so a browser tab opened
 *     before the update keeps saving;
 *   - the update writes down every pointer it removes, and changes no device's
 *     address in doing it;
 *   - every screen that shows a device sets its address with the same
 *     requests, with the permissions they always had -- except that the person
 *     holding a mobile app or softphone may register it, since it moves with
 *     them, and the holder of a desk phone still may not;
 *   - the app is told whether it has an address, in an additive block;
 *   - deleting a device removes its registration at the carrier, and a
 *     carrier that cannot be reached, or refuses, never stops the delete;
 *   - and the switch's configuration is the same before the update and after.
 */

const ROOT = path.join(import.meta.dirname, '..');
const REPO = path.join(ROOT, '..');
const PASSWORD = 'test-password-1234';

const ADDRESS = {
  street: '1400 Carnegie Ave',
  unit: 'Suite 3',
  city: 'Cleveland',
  state: 'OH',
  postal_code: '44115',
  country: 'US',
  callback_number: '+12165550123',
  callback_typed: true,
};

/** Runs a script against a database, in the server's own directory. */
const inDb = (dbPath, source, { migrate = false } = {}) => {
  const out = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const { db, migrate } = await import('./src/db/index.js');
       ${migrate ? 'migrate();' : ''}
       process.stdout.write('@@' + JSON.stringify((() => { ${source} })() ?? null));`,
    ],
    { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe', encoding: 'utf8' },
  );
  return JSON.parse(out.slice(out.lastIndexOf('@@') + 2));
};

/**
 * Two accounts. Acme: an administrator, Dana (a plain user with a desk phone,
 * a softphone and the app), and Pat (a plain user with a desk phone).
 * Beacon: an administrator, and a desk phone with an address.
 */
function buildDb(dir) {
  const dbPath = path.join(dir, 'test.db');
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const { db, migrate } = await import('./src/db/index.js');
       migrate();
       const bcrypt = (await import('bcryptjs')).default;
       const h = bcrypt.hashSync('${PASSWORD}', 4);
       db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
       for (const [id, name, slug] of [[1, 'Acme', 'acme'], [2, 'Beacon', 'beacon']]) {
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,timezone)
                     VALUES (?,1,?,?,?,'America/New_York')\`).run(id, name, slug, slug + '.example.com');
       }
       db.prepare(\`INSERT INTO plans (id,reseller_id,name,monthly_price_cents,max_extensions)
                   VALUES (1,1,'Std',2500,25)\`).run();
       const user = db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,plan_id,account_kind)
                                 VALUES (?,?,?,?,?,1,?,1,?)\`);
       user.run(10, 'dana@acme.com', 'Dana Reyes', h, 'customer_user', 1, 'portal');
       user.run(11, 'admin@acme.com', 'Ada Admin', h, 'customer_admin', 1, 'portal');
       user.run(12, 'pat@acme.com', 'Pat Lee', h, 'customer_user', 1, 'portal');
       user.run(20, 'admin@beacon.com', 'Bea Admin', h, 'customer_admin', 2, 'portal');
       for (const [t, u] of [[1, 10], [1, 12], [2, 20]]) {
         db.prepare('INSERT INTO endpoint_users (tenant_id,user_id) VALUES (?,?)').run(t, u);
       }
       const ext = db.prepare('INSERT INTO extensions (id,tenant_id,user_id,number,display_name) VALUES (?,?,?,?,?)');
       ext.run(1, 1, 10, '1001', 'Dana Reyes');
       ext.run(2, 1, 12, '1002', 'Pat Lee');
       ext.run(5, 2, 20, '2001', 'Bea Admin');
       const dev = db.prepare(\`INSERT INTO devices (id,tenant_id,user_id,extension_id,label,kind,sip_username,sip_password,transport,codecs)
                                VALUES (?,?,?,?,?,?,?,'x','transport-udp','ulaw')\`);
       dev.run(1, 1, 10, 1, 'Dana desk', 'desk_phone', 'acme-1001');
       dev.run(2, 1, 10, 1, 'Dana softphone', 'softphone', 'acme-1001-soft');
       dev.run(3, 1, 12, 2, 'Pat desk', 'desk_phone', 'acme-1002');
       dev.run(4, 1, 12, 2, 'Pat spare', 'desk_phone', 'acme-1002-b');
       dev.run(5, 2, 20, 5, 'Beacon desk', 'desk_phone', 'beacon-2001');
       db.prepare(\`INSERT INTO e911_locations (id,tenant_id,device_id,street,city,state,postal_code,country,status)
                   VALUES (50,2,5,'9 Secret Lane','Akron','OH','44308','US','verified')\`).run();`,
    ],
    { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
  );
  return dbPath;
}

async function portal(dir, env = {}) {
  const dbPath = buildDb(dir);
  const proc = await startServer({
    cwd: ROOT,
    env: {
      ...process.env,
      DB_PATH: dbPath,
      JWT_SECRET: 'b'.repeat(48),
      DEMO_MODE: 'false',
      SKIP_WEB_BUILD: '1',
      MFA_REQUIRED: 'false',
      SIP_REGISTRAR_HOST: 'pbx.example.com',
      PUSH_PROVIDER: 'simulated',
      LOGIN_ACCOUNT_RATE_LIMIT: '500',
      AUTH_RATE_LIMIT: '500',
      APPLY_SPOOL: path.join(dir, 'spool'),
      ASTERISK_DRIVER: 'mock',
      E911_PROVIDER: '',
      ...env,
    },
  });
  const api = async (p, { method = 'GET', body, token } = {}) => {
    const res = await fetch(`${proc.base}${p}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  // A plain user holding a line signs in through the desktop app's door
  // (/auth/app/login), which is a session like any other; an administrator
  // through the portal's.
  const login = async (email, door = '/auth/login') => {
    const res = await api(door, { method: 'POST', body: { email, password: PASSWORD } });
    assert.equal(res.status, 200, `login failed for ${email}: ${JSON.stringify(res.body)}`);
    return res.body.token;
  };
  const tokens = {
    acme: await login('admin@acme.com'),
    dana: await login('dana@acme.com', '/auth/app/login'),
    pat: await login('pat@acme.com', '/auth/app/login'),
    beacon: await login('admin@beacon.com'),
  };
  return { proc, api, tokens, dbPath, query: (source) => inDb(dbPath, source) };
}

// ============================================================ the leak ==

describe('a line has no 911 location', () => {
  let dir;
  let p;
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e911-device-'));
    p = await portal(dir);
  });
  after(() => {
    p?.proc.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("another account's location cannot be read through a line", async () => {
    // The attack: point my own line at Beacon's location id, then read my
    // profile page. It used to answer with 9 Secret Lane.
    const patch = await p.api('/extensions/1', {
      token: p.tokens.acme,
      method: 'PATCH',
      body: { e911_location_id: 50 },
    });
    assert.equal(patch.status, 200, JSON.stringify(patch.body));
    const person = await p.api('/people/10', { token: p.tokens.acme });
    assert.equal(person.status, 200, JSON.stringify(person.body));
    assert.equal('location' in person.body.data, false, 'a person has no location of their own');
    assert.equal(person.body.data.line?.e911_location_id, undefined);
    assert.doesNotMatch(JSON.stringify(person.body), /Secret Lane|Akron|44308/);
    // And the column it was kept in no longer exists to be written.
    const cols = p.query("return db.prepare('PRAGMA table_info(extensions)').all().map((c) => c.name);");
    assert.equal(cols.includes('e911_location_id'), false);
  });

  test('an old browser tab that sends the key with the rest of the form still saves the form', async () => {
    const res = await p.api('/extensions/1', {
      token: p.tokens.acme,
      method: 'PATCH',
      body: { display_name: 'Dana R.', ring_timeout: 25, e911_location_id: 50 },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const line = p.query("return db.prepare('SELECT display_name, ring_timeout FROM extensions WHERE id = 1').get();");
    assert.deepEqual(line, { display_name: 'Dana R.', ring_timeout: 25 });
    // A null, as the old page sent for "Not set", is ignored the same way.
    const cleared = await p.api('/extensions/1', { token: p.tokens.acme, method: 'PATCH', body: { e911_location_id: null } });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  });

  test('a request with nothing else in it is still refused as nothing to change', async () => {
    const res = await p.api('/extensions/1', { token: p.tokens.acme, method: 'PATCH', body: {} });
    assert.equal(res.status, 400);
  });
});

// ======================================================= the migration ==

describe('the update that removes it', () => {
  let dir;
  let dbPath;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e911-migrate-'));
    dbPath = buildDb(dir);
    // A database from before: the column back, with a line pointing at its
    // own account's location, one pointing at another account's, and one
    // pointing at nothing that exists any more.
    inDb(
      dbPath,
      `db.exec('ALTER TABLE extensions ADD COLUMN e911_location_id INTEGER REFERENCES e911_locations(id)');
       db.prepare(\`INSERT INTO e911_locations (id,tenant_id,device_id,street,city,state,postal_code,country,status)
                   VALUES (60,1,1,'1 Acme Way','Cleveland','OH','44115','US','unverified')\`).run();
       db.prepare('UPDATE extensions SET e911_location_id = 60 WHERE id = 1').run();
       db.prepare('UPDATE extensions SET e911_location_id = 50 WHERE id = 2').run();
       db.pragma('foreign_keys = OFF');
       db.prepare('UPDATE extensions SET e911_location_id = 999 WHERE id = 5').run();`,
    );
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('writes down each pointer, drops the column, and leaves every device address as it was', () => {
    const locations = "return db.prepare('SELECT * FROM e911_locations ORDER BY id').all();";
    const before = inDb(dbPath, locations);
    inDb(dbPath, 'return null;', { migrate: true });
    assert.deepEqual(inDb(dbPath, locations), before, 'e911_locations changed');

    const cols = inDb(dbPath, "return db.prepare('PRAGMA table_info(extensions)').all().map((c) => c.name);");
    assert.equal(cols.includes('e911_location_id'), false);

    const rows = inDb(
      dbPath,
      `return db.prepare("SELECT tenant_id, entity, entity_id, actor_email, detail FROM audit_log WHERE action = 'e911.line_location_removed' ORDER BY entity_id").all();`,
    );
    assert.equal(rows.length, 3, JSON.stringify(rows));
    const [own, other, gone] = rows;
    // Its own account's: filed under the account, with what it pointed at.
    assert.equal(own.tenant_id, 1);
    assert.equal(own.entity, 'extension');
    assert.equal(String(own.entity_id), '1');
    assert.equal(own.actor_email, 'system');
    assert.match(own.detail, /1 Acme Way/);
    assert.match(own.detail, /Dana desk/);
    // Another account's: the platform's to see, and without the address, so
    // the activity log does not become the leak it records.
    assert.equal(other.tenant_id, null);
    assert.doesNotMatch(other.detail, /Secret Lane|Akron/);
    assert.match(other.detail, /another account/);
    // One that no longer existed: recorded as that.
    assert.equal(gone.tenant_id, null);
    assert.match(gone.detail, /no longer exists/);

    // Nothing was copied onto a device: Dana's desk phone has the address it had.
    assert.equal(inDb(dbPath, "return db.prepare('SELECT street FROM e911_locations WHERE device_id = 1').get().street;"), '1 Acme Way');
  });

  test('runs once: starting again writes nothing more', () => {
    inDb(dbPath, 'return null;', { migrate: true });
    const n = inDb(dbPath, "return db.prepare(\"SELECT count(*) AS n FROM audit_log WHERE action = 'e911.line_location_removed'\").get().n;");
    assert.equal(n, 3);
  });

  test('a column that cannot be dropped is left in place, and the portal still starts', () => {
    // An index on the column is one thing SQLite will not drop a column under.
    // The portal must start all the same, record nothing it then failed to
    // remove, and finish the job once whatever was in the way has gone.
    const stuck = path.join(dir, 'stuck.db');
    fs.copyFileSync(buildDb(fs.mkdtempSync(path.join(dir, 'stuck-'))), stuck);
    inDb(
      stuck,
      `db.exec('ALTER TABLE extensions ADD COLUMN e911_location_id INTEGER REFERENCES e911_locations(id)');
       db.exec('CREATE INDEX odd_index ON extensions(e911_location_id)');
       db.prepare('UPDATE extensions SET e911_location_id = 50 WHERE id = 1').run();`,
    );
    const state = `return {
      column: db.prepare("SELECT count(*) AS n FROM pragma_table_info('extensions') WHERE name = 'e911_location_id'").get().n,
      audited: db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'e911.line_location_removed'").get().n,
    };`;
    inDb(stuck, 'return null;', { migrate: true });
    assert.deepEqual(inDb(stuck, state), { column: 1, audited: 0 });
    inDb(stuck, "db.exec('DROP INDEX odd_index');");
    inDb(stuck, 'return null;', { migrate: true });
    assert.deepEqual(inDb(stuck, state), { column: 0, audited: 1 });
  });
});

// =================================================== who may do what ==

describe('setting a device address from every tab', () => {
  let dir;
  let p;
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e911-tabs-'));
    p = await portal(dir);
  });
  after(() => {
    p?.proc.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the list every tab reads says, per device, whether the viewer may register it', async () => {
    const admin = (await p.api('/e911', { token: p.tokens.acme })).body.data;
    assert.ok(admin.length >= 4);
    assert.ok(admin.every((r) => r.may_register === true), 'an administrator may register any device');

    const dana = (await p.api('/e911', { token: p.tokens.dana })).body.data;
    const by = Object.fromEntries(dana.map((r) => [r.device_id, r]));
    assert.equal(by[1].may_register, false, 'her desk phone stays where it is installed');
    assert.equal(by[2].may_register, true, 'her softphone moves with her');
    assert.equal(by[3].may_register, false, "Pat's phone is not hers");
    // And Pat's address is not shown to her.
    assert.equal(by[3].street ?? null, null);
  });

  test('the holder saves and registers their own softphone, and the audit says it was them', async () => {
    const saved = await p.api('/e911/2', { token: p.tokens.dana, method: 'PUT', body: ADDRESS });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const reg = await p.api('/e911/2/register', { token: p.tokens.dana, method: 'POST' });
    assert.equal(reg.status, 200, JSON.stringify(reg.body));
    assert.equal(reg.body.data.dispatchable, true);
    const audit = p.query(
      `return db.prepare("SELECT actor_email, detail FROM audit_log WHERE action = 'e911.registered_with_carrier' AND detail LIKE '%Dana softphone%'").get();`,
    );
    assert.equal(audit.actor_email, 'dana@acme.com');
    assert.match(audit.detail, /the person this device is assigned to/);
  });

  test('the holder may save their desk phone address but not register it', async () => {
    const saved = await p.api('/e911/1', { token: p.tokens.dana, method: 'PUT', body: { ...ADDRESS, unit: 'Desk 4' } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const reg = await p.api('/e911/1/register', { token: p.tokens.dana, method: 'POST' });
    assert.equal(reg.status, 403);
    assert.match(reg.body.error, /administrator/);
  });

  test("nobody but an administrator touches another person's device", async () => {
    // Pat's desk phone: neither saved nor registered by Dana.
    const put = await p.api('/e911/3', { token: p.tokens.dana, method: 'PUT', body: ADDRESS });
    assert.equal(put.status, 403);
    const reg = await p.api('/e911/3/register', { token: p.tokens.dana, method: 'POST' });
    assert.equal(reg.status, 403);
    // Pat's mobile-kind device would not be hers either.
    p.query("db.prepare(\"UPDATE devices SET kind = 'softphone' WHERE id = 4\").run();");
    const softReg = await p.api('/e911/4/register', { token: p.tokens.dana, method: 'POST' });
    assert.equal(softReg.status, 403);
    // And another account's device does not exist, as far as anybody here knows.
    const across = await p.api('/e911/5', { token: p.tokens.acme, method: 'PUT', body: ADDRESS });
    assert.equal(across.status, 404);
  });

  test("the administrator registers a desk phone from the Devices or Profile tab, with the Emergency page's requests", async () => {
    const saved = await p.api('/e911/3', { token: p.tokens.acme, method: 'PUT', body: { ...ADDRESS, unit: 'Desk 9' } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const reg = await p.api('/e911/3/register', { token: p.tokens.acme, method: 'POST' });
    assert.equal(reg.status, 200, JSON.stringify(reg.body));
    const row = (await p.api('/e911', { token: p.tokens.acme })).body.data.find((r) => r.device_id === 3);
    assert.equal(row.dispatchable, true);
  });

  test('the person page carries no location of its own', async () => {
    const person = (await p.api('/people/12', { token: p.tokens.acme })).body.data;
    assert.equal('location' in person, false);
  });

  test('each tab uses the same requests, and no screen sets an address on a person or a line', () => {
    const read = (...parts) => fs.readFileSync(path.join(REPO, 'web', 'src', ...parts), 'utf8');
    const shared = read('components', 'e911.tsx');
    assert.match(shared, /put\(`\/e911\/\$\{target\.device_id\}`/);
    assert.match(shared, /\/e911\/\$\{target\.device_id\}\/register/);
    const devices = read('pages', 'Devices.tsx');
    assert.match(devices, /LocationModal/);
    assert.match(devices, /api<E911Row\[\]>\(`\/e911\$\{qs\(params\)\}`\)/);
    assert.match(devices, /has no 911 address yet/);
    const profile = read('pages', 'Profile.tsx');
    assert.match(profile, /LocationModal/);
    assert.match(profile, /post\(`\/e911\/\$\{deviceId\}\/register`\)/);
    assert.doesNotMatch(profile, /e911_location_id/);
    assert.doesNotMatch(profile, /person\.location/);
    const users = read('pages', 'Users.tsx');
    assert.match(users, /devices located/);
    assert.match(users, /\/devices\?user=\$\{u\.id\}/);
    assert.match(read('pages', 'Emergency.tsx'), /from '\.\.\/components\/e911'/);
  });
});

// ============================================================ the app ==

describe('the mobile app is told where it stands', () => {
  let dir;
  let p;
  let token;
  let deviceId;
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e911-app-'));
    p = await portal(dir);
    const res = await p.api('/auth/mobile/login', {
      method: 'POST',
      body: { email: 'dana@acme.com', password: PASSWORD, install_id: 'iphone-1', label: "Dana's iPhone", platform: 'ios' },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    token = res.body.token;
    deviceId = res.body.config.install.device_id;
  });
  after(() => {
    p?.proc.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the config carries an emergency block, and every key it had before', async () => {
    const res = await p.api('/mobile/config?install_id=iphone-1', { token });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const config = res.body.data;
    for (const key of ['user', 'account', 'install', 'sip']) assert.ok(key in config, key);
    assert.deepEqual(config.emergency, {
      device_id: deviceId,
      address: '',
      dispatchable: false,
      status: null,
      needs: 'address',
    });
  });

  test('the app saves its own address, then its holder registers it', async () => {
    const saved = await p.api('/mobile/location', {
      token,
      method: 'PUT',
      body: { ...ADDRESS, install_id: 'iphone-1' },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.data.needs, 'registration');
    assert.equal(saved.body.data.location.street, ADDRESS.street);
    const reg = await p.api(`/e911/${deviceId}/register`, { token, method: 'POST' });
    assert.equal(reg.status, 200, JSON.stringify(reg.body));
    const after = (await p.api('/mobile/config?install_id=iphone-1', { token })).body.data.emergency;
    assert.equal(after.dispatchable, true);
    assert.equal(after.needs, null);
    assert.match(after.address, /1400 Carnegie Ave/);
    const read = await p.api('/mobile/location?install_id=iphone-1', { token });
    assert.equal(read.body.data.dispatchable, true);
  });

  test('an address the carrier refused is one to correct, not to send again', async () => {
    // Registered by the test above; now as a carrier refusal leaves it.
    p.query(`db.prepare("UPDATE e911_locations SET status = 'rejected' WHERE device_id = ${deviceId}").run();`);
    const config = (await p.api('/mobile/config?install_id=iphone-1', { token })).body.data.emergency;
    assert.equal(config.status, 'rejected');
    assert.equal(config.dispatchable, false);
    assert.equal(config.needs, 'address', 'the app would offer to register the refused address again');
    const read = (await p.api('/mobile/location?install_id=iphone-1', { token })).body.data;
    assert.equal(read.needs, 'address');
    // Correcting it makes it one to register again.
    const saved = await p.api('/mobile/location', {
      token,
      method: 'PUT',
      body: { ...ADDRESS, unit: 'Suite 4', install_id: 'iphone-1' },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.data.needs, 'registration');
  });

  test('the app cannot name a device that is not its own', async () => {
    const res = await p.api('/mobile/location', {
      token,
      method: 'PUT',
      body: { ...ADDRESS, install_id: 'someone-elses' },
    });
    assert.equal(res.status, 410);
  });
});

// ================================================ deleting a device ==

describe('deleting a device removes its registration at the carrier', () => {
  const runs = [];
  after(() => {
    for (const r of runs) {
      r.p?.proc.stop();
      fs.rmSync(r.dir, { recursive: true, force: true });
    }
  });
  async function start(env = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e911-delete-'));
    const run = { dir, p: await portal(dir, env) };
    runs.push(run);
    return run.p;
  }
  async function registered(p, deviceId, unit) {
    const saved = await p.api(`/e911/${deviceId}`, { token: p.tokens.acme, method: 'PUT', body: { ...ADDRESS, unit } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const reg = await p.api(`/e911/${deviceId}/register`, { token: p.tokens.acme, method: 'POST' });
    assert.equal(reg.status, 200, JSON.stringify(reg.body));
    return p.query(`return db.prepare('SELECT provider_endpoint_id, provider_address_id FROM e911_locations WHERE device_id = ${deviceId}').get();`);
  }

  test('carrier reachable: removed there, nothing left over, and audited', async () => {
    const p = await start();
    const ids = await registered(p, 3, 'Desk 9');
    assert.ok(ids.provider_endpoint_id);
    const res = await p.api('/devices/3', { token: p.tokens.acme, method: 'DELETE' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.ok, true);
    assert.equal(res.body.e911_carrier.state, 'removed');
    assert.equal((await p.api('/e911/leftovers', { token: p.tokens.acme })).body.data.length, 0);
    const audit = p.query("return db.prepare(\"SELECT detail FROM audit_log WHERE action = 'e911.removed_at_carrier'\").get();");
    assert.match(audit.detail, new RegExp(ids.provider_endpoint_id));
    // A device with no registration is deleted as it always was, with nothing to say about the carrier.
    const plain = await p.api('/devices/4', { token: p.tokens.acme, method: 'DELETE' });
    assert.deepEqual(plain.body, { ok: true });
  });

  test('an address another device still uses is not removed', async () => {
    const p = await start();
    // The simulated carrier hands two phones at one address and callback the same ids.
    const a = await registered(p, 3, 'Same desk');
    const b = await registered(p, 4, 'Same desk');
    assert.equal(a.provider_endpoint_id, b.provider_endpoint_id);
    const res = await p.api('/devices/3', { token: p.tokens.acme, method: 'DELETE' });
    assert.equal(res.status, 200);
    const left = p.query('return db.prepare(\'SELECT provider_endpoint_id FROM e911_locations WHERE device_id = 4\').get();');
    assert.equal(left.provider_endpoint_id, b.provider_endpoint_id);
    const audit = p.query("return db.prepare(\"SELECT detail FROM audit_log WHERE action = 'e911.removed_at_carrier'\").get();");
    assert.match(audit.detail, /kept_at_carrier/);
  });

  for (const [mode, words] of [
    ['unreachable', /Could not reach Telnyx to remove/],
    ['refused', /could not be deleted/],
  ]) {
    test(`carrier ${mode}: the device is deleted all the same, and what is left is listed to remove`, async () => {
      const p = await start({ E911_SIMULATED_REMOVAL: mode });
      const ids = await registered(p, 3, 'Desk 9');
      const res = await p.api('/devices/3', { token: p.tokens.acme, method: 'DELETE' });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.ok, true);
      assert.equal(res.body.e911_carrier.state, 'left');
      assert.match(res.body.e911_carrier.message, /Emergency/);
      assert.equal(p.query("return db.prepare('SELECT count(*) AS n FROM devices WHERE id = 3').get().n;"), 0);

      const listed = (await p.api('/e911/leftovers', { token: p.tokens.acme })).body.data;
      assert.equal(listed.length, 1);
      assert.equal(listed[0].provider_endpoint_id, ids.provider_endpoint_id);
      assert.equal(listed[0].device_label, 'Pat desk');
      assert.match(listed[0].error, words);
      assert.equal(listed[0].attempts, 1);

      // Another account cannot see it or press its button; a plain user cannot either.
      assert.equal((await p.api('/e911/leftovers', { token: p.tokens.beacon })).body.data.length, 0);
      const across = await p.api(`/e911/leftovers/${listed[0].id}/remove`, { token: p.tokens.beacon, method: 'POST' });
      assert.equal(across.status, 404);
      const plain = await p.api(`/e911/leftovers/${listed[0].id}/remove`, { token: p.tokens.dana, method: 'POST' });
      assert.equal(plain.status, 403);

      // Pressing it while the carrier still says no keeps it listed, and says why.
      const again = await p.api(`/e911/leftovers/${listed[0].id}/remove`, { token: p.tokens.acme, method: 'POST' });
      assert.equal(again.status, 424);
      assert.match(again.body.error, /still holds it/);
      assert.equal((await p.api('/e911/leftovers', { token: p.tokens.acme })).body.data[0].attempts, 2);
    });
  }

  test('"Remove at carrier" clears it once the carrier answers', async () => {
    const p = await start();
    p.query(`db.prepare(\`INSERT INTO e911_carrier_leftovers
               (tenant_id, device_id, device_label, address, provider, provider_endpoint_id, provider_address_id, reason, status, error, attempts)
             VALUES (1, 77, 'Old phone', '1 Gone St', 'simulated', 'ep-gone', 'addr-gone', 'deleted on the Devices page', 'failed', 'ECONNREFUSED', 1)\`).run();`);
    const listed = (await p.api('/e911/leftovers', { token: p.tokens.acme })).body.data;
    assert.equal(listed.length, 1);
    const res = await p.api(`/e911/leftovers/${listed[0].id}/remove`, { token: p.tokens.acme, method: 'POST' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.removed, true);
    assert.equal(res.body.data.remaining, 0);
    assert.equal((await p.api('/e911/leftovers', { token: p.tokens.acme })).body.data.length, 0);
    const audit = p.query("return db.prepare(\"SELECT actor_email FROM audit_log WHERE action = 'e911.removed_at_carrier'\").get();");
    assert.equal(audit.actor_email, 'admin@acme.com');
  });

  test("removing a phone's address on the Emergency page asks the carrier too", async () => {
    const p = await start({ E911_SIMULATED_REMOVAL: 'refused' });
    await registered(p, 3, 'Desk 9');
    const res = await p.api('/e911/3', { token: p.tokens.acme, method: 'DELETE' });
    assert.deepEqual([res.status, res.body], [200, { ok: true }]);
    let listed = [];
    for (let i = 0; i < 50 && !listed.some((r) => r.attempts > 0); i++) {
      await new Promise((r) => setTimeout(r, 50));
      listed = (await p.api('/e911/leftovers', { token: p.tokens.acme })).body.data;
    }
    assert.equal(listed.length, 1, JSON.stringify(listed));
    assert.match(listed[0].reason, /Emergency page/);
    // The phone itself is still there: only its address went.
    assert.equal(p.query("return db.prepare('SELECT count(*) AS n FROM devices WHERE id = 3').get().n;"), 1);
  });

  test('an app install retired over the limit queues its registration too', async () => {
    // One install per person: signing in on a second phone retires the first,
    // and the first had registered its own address.
    const p = await start({ E911_SIMULATED_REMOVAL: 'refused', MOBILE_MAX_INSTALLS: '1' });
    const signIn = async (installId) => {
      const res = await p.api('/auth/mobile/login', {
        method: 'POST',
        body: { email: 'dana@acme.com', password: PASSWORD, install_id: installId, label: installId, platform: 'ios' },
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body;
    };
    const first = await signIn('old-phone');
    const saved = await p.api('/mobile/location', {
      token: first.token,
      method: 'PUT',
      body: { ...ADDRESS, install_id: 'old-phone' },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const reg = await p.api(`/e911/${first.config.install.device_id}/register`, { token: first.token, method: 'POST' });
    assert.equal(reg.status, 200, JSON.stringify(reg.body));

    const second = await signIn('new-phone');
    assert.notEqual(second.config.install.device_id, first.config.install.device_id);
    assert.equal(
      p.query(`return db.prepare('SELECT count(*) AS n FROM devices WHERE id = ${first.config.install.device_id}').get().n;`),
      0,
      'the old install was retired',
    );
    let listed = [];
    for (let i = 0; i < 50 && !listed.some((r) => r.attempts > 0); i++) {
      await new Promise((r) => setTimeout(r, 50));
      listed = (await p.api('/e911/leftovers', { token: p.tokens.acme })).body.data;
    }
    assert.equal(listed.length, 1, JSON.stringify(listed));
    assert.match(listed[0].reason, /app install retired/);
    assert.equal(listed[0].device_id, first.config.install.device_id);
  });

  test('a line deleted with its phones queues their registrations too', async () => {
    const p = await start({ E911_SIMULATED_REMOVAL: 'unreachable' });
    await registered(p, 3, 'Desk 9');
    // Pat's line goes, and with it the phones that rang only it.
    p.query("db.prepare('UPDATE devices SET user_id = NULL WHERE id IN (3, 4)').run();");
    const res = await p.api('/extensions/2', { token: p.tokens.acme, method: 'DELETE' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    // Asked after the delete finished, so give it a moment.
    let listed = [];
    for (let i = 0; i < 50 && !listed.some((r) => r.attempts > 0); i++) {
      await new Promise((r) => setTimeout(r, 50));
      listed = (await p.api('/e911/leftovers', { token: p.tokens.acme })).body.data;
    }
    assert.equal(p.query("return db.prepare('SELECT count(*) AS n FROM devices WHERE id = 3').get().n;"), 0, 'the phone went with its line');
    assert.equal(listed.length, 1, JSON.stringify(listed));
    assert.match(listed[0].reason, /extension 1002/);
    assert.match(listed[0].error, /Could not reach Telnyx/);
  });
});

// ====================================== changing a registered address ==

describe("changing a registered device's address lists the old registration to remove", () => {
  const runs = [];
  after(() => {
    for (const r of runs) {
      r.p?.proc.stop();
      fs.rmSync(r.dir, { recursive: true, force: true });
    }
  });
  async function start(env = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e911-moved-'));
    const run = { dir, p: await portal(dir, env) };
    runs.push(run);
    return run.p;
  }
  const save = (p, deviceId, unit, extra = {}) =>
    p.api(`/e911/${deviceId}`, { token: p.tokens.acme, method: 'PUT', body: { ...ADDRESS, unit, ...extra } });
  async function registered(p, deviceId, unit) {
    const saved = await save(p, deviceId, unit);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const reg = await p.api(`/e911/${deviceId}/register`, { token: p.tokens.acme, method: 'POST' });
    assert.equal(reg.status, 200, JSON.stringify(reg.body));
    return ids(p, deviceId);
  }
  const ids = (p, deviceId) =>
    p.query(`return db.prepare('SELECT provider_endpoint_id, provider_address_id FROM e911_locations WHERE device_id = ${deviceId}').get();`);
  const leftovers = async (p) => (await p.api('/e911/leftovers', { token: p.tokens.acme })).body.data;
  /** The server's background sweep, run once, for rows it would consider old enough. */
  const sweep = (p, env = {}) => {
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db } = await import('./src/db/index.js');
         db.prepare("UPDATE e911_carrier_leftovers SET created_at = datetime('now', '-5 minutes')").run();
         const { sweepLeftovers } = await import('./src/services/e911-leftovers.js');
         process.stdout.write('@@' + JSON.stringify(await sweepLeftovers()));`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: p.dbPath, E911_PROVIDER: '', ...env }, stdio: 'pipe', encoding: 'utf8' },
    );
    return JSON.parse(out.slice(out.lastIndexOf('@@') + 2));
  };

  test('the old endpoint and address are written down, cleared from the phone, and removed by the sweep', async () => {
    const p = await start();
    const old = await registered(p, 3, 'Desk 9');
    assert.ok(old.provider_endpoint_id && old.provider_address_id);

    const moved = await save(p, 3, 'Desk 10');
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal(moved.body.data.location.provider_endpoint_id, '');
    assert.equal(moved.body.data.location.provider_address_id, '', "the old address's id stayed on the phone");
    assert.equal(moved.body.data.dispatchable, false);

    const listed = await leftovers(p);
    assert.equal(listed.length, 1, 'the old registration was dropped without a trace');
    assert.equal(listed[0].device_id, 3);
    assert.equal(listed[0].provider_endpoint_id, old.provider_endpoint_id);
    assert.equal(listed[0].provider_address_id, old.provider_address_id);
    assert.match(listed[0].reason, /address was changed/);
    // The address the carrier was given, not the one just typed.
    assert.match(listed[0].address, /Desk 9/);
    // Not asked at once: the switch may still be naming it for a minute.
    assert.equal(listed[0].status, 'pending');
    assert.equal(listed[0].attempts, 0);
    const saveAudit = p.query(
      "return db.prepare(\"SELECT detail FROM audit_log WHERE action = 'e911.registered' ORDER BY id DESC\").get();",
    );
    assert.match(saveAudit.detail, new RegExp(`previous_registration_to_remove.*${old.provider_endpoint_id}`));

    // Registered again at the new address: new ids, and nothing on the row
    // says the old endpoint was ever replaced, which is why it had to be
    // written down at the save.
    const now = await p.api('/e911/3/register', { token: p.tokens.acme, method: 'POST' });
    assert.equal(now.status, 200, JSON.stringify(now.body));
    const fresh = ids(p, 3);
    assert.notEqual(fresh.provider_endpoint_id, old.provider_endpoint_id);

    assert.deepEqual(sweep(p), { removed: 1, left: 0 });
    assert.equal((await leftovers(p)).length, 0);
    const removed = p.query(
      "return db.prepare(\"SELECT detail FROM audit_log WHERE action = 'e911.removed_at_carrier'\").get();",
    );
    assert.match(removed.detail, new RegExp(old.provider_endpoint_id));
    assert.doesNotMatch(removed.detail, /kept_at_carrier/);
    assert.deepEqual(ids(p, 3), fresh, 'the sweep touched the registration the phone uses now');

    // A save that does not change the address leaves the registration alone.
    const same = await save(p, 3, 'Desk 10', { notes: 'by the window' });
    assert.equal(same.status, 200, JSON.stringify(same.body));
    assert.equal(same.body.data.location.provider_endpoint_id, fresh.provider_endpoint_id);
    assert.equal((await leftovers(p)).length, 0);
  });

  test('a save that does not mention the notes keeps them; an empty one clears them', async () => {
    const p = await start();
    const notes = () => p.query('return db.prepare("SELECT notes FROM e911_locations WHERE device_id = 3").get().notes;');
    assert.equal((await save(p, 3, 'Desk 9', { notes: 'by the window' })).status, 200);
    assert.equal(notes(), 'by the window');
    // The Emergency page and the app send no notes at all.
    assert.equal((await save(p, 3, 'Desk 10')).status, 200);
    assert.equal(notes(), 'by the window', 'a save without notes wiped them');
    assert.equal((await save(p, 3, 'Desk 10', { notes: '' })).status, 200);
    assert.equal(notes(), '');
  });

  test('changed and changed back: the registration the phone uses again is kept at the carrier', async () => {
    const p = await start();
    const first = await registered(p, 3, 'Desk 9');
    assert.equal((await save(p, 3, 'Desk 10')).status, 200);
    // The simulated carrier hands the same address and number the same ids.
    const again = await registered(p, 3, 'Desk 9');
    assert.deepEqual(again, first);
    assert.equal((await leftovers(p)).length, 1);

    assert.deepEqual(sweep(p), { removed: 1, left: 0 });
    assert.deepEqual(ids(p, 3), first, "the phone's own registration was removed at the carrier");
    const audit = p.query(
      "return db.prepare(\"SELECT detail FROM audit_log WHERE action = 'e911.removed_at_carrier'\").get();",
    );
    assert.match(audit.detail, /kept_at_carrier/);
  });

  test('a carrier that will not remove it leaves it listed, with its words', async () => {
    const p = await start();
    const old = await registered(p, 3, 'Desk 9');
    assert.equal((await save(p, 3, 'Desk 10')).status, 200);
    assert.deepEqual(sweep(p, { E911_SIMULATED_REMOVAL: 'refused' }), { removed: 0, left: 1 });
    const listed = await leftovers(p);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].provider_endpoint_id, old.provider_endpoint_id);
    assert.equal(listed[0].status, 'failed');
    assert.match(listed[0].error, /could not be deleted/);
  });

  test('an address the carrier was still validating is written down too', async () => {
    const p = await start();
    assert.equal((await save(p, 4, 'Back room')).status, 200);
    p.query(
      "db.prepare(\"UPDATE e911_locations SET status = 'pending', provider = 'simulated', provider_address_id = 'sim-addr-waiting' WHERE device_id = 4\").run();",
    );
    assert.equal((await save(p, 4, 'Front room')).status, 200);
    assert.equal(ids(p, 4).provider_address_id, '');
    const listed = await leftovers(p);
    assert.equal(listed.length, 1);
    assert.deepEqual(
      [listed[0].provider_endpoint_id, listed[0].provider_address_id],
      ['', 'sim-addr-waiting'],
    );
  });

  test('a phone with an address and no registration leaves nothing to remove', async () => {
    const p = await start();
    assert.equal((await save(p, 4, 'Back room')).status, 200);
    assert.equal((await save(p, 4, 'Front room')).status, 200);
    assert.equal((await leftovers(p)).length, 0);
  });
});

// ======================================================= the switch ==

describe("the switch's configuration", () => {
  let dir;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e911-render-'));
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  /** Every file under a directory, minus the generated-at lines, by relative path. */
  const snapshot = (root) => {
    const out = {};
    const walk = (folder) => {
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        const full = path.join(folder, entry.name);
        if (entry.isDirectory()) walk(full);
        else {
          out[path.relative(root, full)] = fs
            .readFileSync(full, 'utf8')
            .split('\n')
            .filter((line) => !/^;.*\d{4}-\d{2}-\d{2}/.test(line))
            .join('\n');
        }
      }
    };
    walk(root);
    return out;
  };

  test('is the same with the old column on the database and after the update removes it', () => {
    const dbPath = path.join(dir, 'seed.db');
    // Mailboxes, recordings and faxes kept in the scratch folder too: the
    // render writes voicemail PINs into the spool, and one shared with other
    // runs would make the two renders read different PINs.
    const env = {
      ...process.env,
      DB_PATH: dbPath,
      DEMO_MODE: 'true',
      VOICEMAIL_DIR: path.join(dir, 'voicemail'),
      RECORDINGS_DIR: path.join(dir, 'recordings'),
      FAX_DIR: path.join(dir, 'fax'),
    };
    execFileSync(process.execPath, ['src/db/seed.js', '--force'], { cwd: ROOT, env, stdio: 'pipe' });
    // Started once, as a live database has been: the seed writes its rows
    // after migrating, and a first start settles some of them (mailboxes,
    // greetings) in ways that change the dialplan and have nothing to do
    // with 911. Compared from there, the only change is this update's.
    inDb(dbPath, 'return null;', { migrate: true });
    // As the live database is before the update: the column, with each line
    // pointing at a location on one of its own devices. The sync runs every
    // minute, so it also renders this database before the portal restarts.
    inDb(
      dbPath,
      `db.exec('ALTER TABLE extensions ADD COLUMN e911_location_id INTEGER REFERENCES e911_locations(id)');
       db.prepare(\`UPDATE extensions SET e911_location_id =
                     (SELECT l.id FROM e911_locations l JOIN devices d ON d.id = l.device_id
                       WHERE d.extension_id = extensions.id LIMIT 1)\`).run();`,
    );
    const render = (etc) => {
      fs.mkdirSync(etc, { recursive: true });
      execFileSync(process.execPath, [path.join(REPO, 'scripts', 'sync-asterisk.mjs'), '--no-reload'], {
        cwd: REPO,
        env: { ...env, ASTERISK_ETC: etc },
        stdio: 'pipe',
      });
      return snapshot(etc);
    };
    const pointers = "return db.prepare(\"SELECT count(*) AS n FROM pragma_table_info('extensions') WHERE name = 'e911_location_id'\").get().n;";
    assert.equal(inDb(dbPath, pointers), 1, 'the database rendered first still has the column');
    const before = render(path.join(dir, 'before'));
    assert.equal(inDb(dbPath, pointers), 1, 'rendering does not migrate');
    inDb(dbPath, 'return null;', { migrate: true });
    assert.equal(inDb(dbPath, pointers), 0);
    const after = render(path.join(dir, 'after'));
    assert.ok(Object.keys(before).length > 3, 'nothing was rendered');
    // The emergency table is in what was compared, and carries real registrations.
    assert.ok(Object.values(before).some((text) => /E911_GEO_ID=sim-geo-/.test(text)), 'no registered phone was rendered');
    assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort());
    for (const file of Object.keys(before)) assert.equal(after[file], before[file], file);
  });
});
