import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

/**
 * Creating a trunk in the portal creates the carrier's half of it.
 *
 * A trunk has two ends and the portal only ever built one. Somebody filled in
 * a name, a host and credentials here, then created the matching connection in
 * the carrier console by hand -- and any difference between the two, a typo in
 * a username, a password pasted with a trailing space, surfaced as a
 * registration refused with nothing to say which side was wrong.
 *
 * The carrier is stubbed. These assert what the portal does with each answer,
 * which is the part that can be got wrong; whether Telnyx accepts the payload
 * is Telnyx's to answer and is not something a test suite should be creating
 * real connections to find out.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let proc;
let BASE;
let token;
let stub;

const api = async (p, { method = 'GET', body } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

describe('provisioning a trunk at the carrier', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trunkprov-'));
    const dbPath = path.join(dir, 'test.db');
    stub = path.join(dir, 'stub.json');
    fs.writeFileSync(stub, JSON.stringify({ mode: 'create' }));

    // A stub carrier the server loads instead of Telnyx. Its behaviour is
    // read from a file per call, so one running server can be walked through
    // every answer the carrier can give.
    fs.writeFileSync(
      path.join(ROOT, 'src', 'services', 'trunk-provider-stub.mjs'),
      `import fs from 'node:fs';
       const state = () => JSON.parse(fs.readFileSync(process.env.TRUNK_STUB, 'utf8'));
       export const stubProvider = {
         async findByName(name) {
           const s = state();
           if (s.mode !== 'adopt') return null;
           return { id: 'existing-1', name, username: 'already-there', password: null, active: true };
         },
         async create({ name, username, password }) {
           const s = state();
           if (s.mode === 'fail') throw new Error('the carrier said no');
           return {
             id: 'made-1',
             name,
             username: username || 'carrier-issued',
             password: password || 'carrier-secret',
             active: true,
             outbound_profile: s.profile ? 'ovp-1' : null,
           };
         },
       };`,
    );

    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         const pw = bcrypt.hashSync('test-password-1234', 4);
         db.prepare("INSERT INTO users (email,name,password_hash,role) VALUES ('super@x.com','S',?,'super_admin')").run(pw);
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (9,'Reseller','res9')").run();`,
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
        TRUNK_STUB: stub,
        TRUNK_PROVIDER_MODULE: './trunk-provider-stub.mjs',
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
      body: JSON.stringify({ email: 'super@x.com', password: 'test-password-1234' }),
    });
    token = (await res.json()).token;
  });

  after(() => {
    proc?.kill();
    fs.rmSync(path.join(ROOT, 'src', 'services', 'trunk-provider-stub.mjs'), { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => fs.writeFileSync(stub, JSON.stringify({ mode: 'create' })));

  const make = (extra = {}) =>
    api('/platform/trunks', {
      method: 'POST',
      body: { name: `T${Math.random().toString(36).slice(2, 8)}`, provider: 'telnyx', host: 'sip.telnyx.com', ...extra },
    });

  test('a new trunk is created at the carrier, and its credentials are kept', async () => {
    const res = await make();
    assert.equal(res.status, 201);
    assert.equal(res.body.carrier.state, 'created');
    assert.equal(res.body.carrier.id, 'made-1');
    assert.equal(res.body.data.provider_connection_id, 'made-1');
    // What the carrier accepted, not what was asked for.
    assert.equal(res.body.data.username, 'carrier-issued');
    assert.equal(res.body.data.password, 'carrier-secret');
  });

  test('an existing connection with that name is adopted, never duplicated', async () => {
    // The normal case on an account that has been used before. Creating a
    // second connection leaves the numbers on one and the switch registering
    // to the other.
    fs.writeFileSync(stub, JSON.stringify({ mode: 'adopt' }));
    const res = await make();
    assert.equal(res.status, 201);
    assert.equal(res.body.carrier.state, 'adopted');
    assert.equal(res.body.data.provider_connection_id, 'existing-1');
    assert.equal(res.body.data.username, 'already-there');
    // The carrier will not return the password of a connection it already
    // has, so it must be left empty rather than guessed -- and said so.
    assert.equal(res.body.data.password, '');
    assert.match(res.body.carrier.warning, /already existed/i);
  });

  test('a carrier that refuses still saves the trunk, and says what happened', async () => {
    // Losing the whole save because an API call failed is worse than saving
    // it and reporting the carrier half as outstanding -- the row is still
    // what the switch is configured from.
    fs.writeFileSync(stub, JSON.stringify({ mode: 'fail' }));
    const res = await make();
    assert.equal(res.status, 201);
    assert.equal(res.body.carrier.state, 'failed');
    assert.equal(res.body.data.provider_connection_id, '');
    assert.match(res.body.carrier.warning, /carrier said no/);
  });

  test('a missing outbound voice profile is named, because outbound would fail', async () => {
    // The connection registers and receives calls perfectly well without one,
    // and every outbound call is rejected by the carrier.
    const res = await make();
    assert.match(res.body.carrier.warning, /outbound voice profile/i);

    fs.writeFileSync(stub, JSON.stringify({ mode: 'create', profile: true }));
    const withProfile = await make();
    assert.equal(withProfile.body.carrier.warning, null);
  });

  test('a carrier this does not know is left alone', async () => {
    // Inventing a connection at the wrong carrier is not a recoverable
    // mistake, so an unrecognised provider is recorded and nothing else.
    const res = await make({ provider: 'some-other-carrier' });
    assert.equal(res.status, 201);
    assert.equal(res.body.carrier.state, 'not_attempted');
    assert.equal(res.body.data.provider_connection_id, '');
  });

  test('the password never appears in the audit trail', async () => {
    await make();
    const log = await api('/system/audit?limit=20');
    const entry = log.body.data.find((a) => a.action === 'trunk.created');
    assert.ok(entry, 'the trunk creation was not audited');
    assert.doesNotMatch(entry.detail ?? '', /carrier-secret/);
    // The connection id is worth keeping -- it is how somebody finds the
    // thing in the carrier console.
    assert.match(entry.detail ?? '', /made-1/);
  });

  test('creating a customer creates and assigns its trunk', async () => {
    // The whole point: a reseller opens an account and it has a carrier,
    // rather than a complete-looking customer whose calls cannot leave the
    // building because the trunk lived on a screen they never visit.
    const res = await api('/tenants', {
      method: 'POST',
      body: { name: 'Northwind', reseller_id: 9, max_channels: 12 },
    });
    assert.equal(res.status, 201);
    assert.ok(res.body.trunk?.id, 'the customer was created without a trunk');

    const trunks = await api('/platform/trunks');
    const t = trunks.body.data.find((x) => x.id === res.body.trunk.id);
    assert.equal(t.owner_type, 'tenant');
    assert.equal(t.owner_id, res.body.data.id);
    // Named for the customer, so the list is readable when every account has
    // one of these.
    assert.equal(t.owner_name, 'Northwind');
    assert.equal(t.max_channels, 12);
    assert.ok(t.username, 'the trunk has nothing to register with');
  });

  test('deleting the customer takes its trunk with it', async () => {
    // trunks.owner_id is polymorphic, so no foreign key does this. Left
    // behind, the row still renders with context=tenant-<id> for a context
    // that no longer exists -- an inbound call arriving nowhere.
    const made = await api('/tenants', {
      method: 'POST',
      body: { name: 'Ephemeral Co', reseller_id: 9 },
    });
    const tenantId = made.body.data.id;
    // The name, typed. Closing an account destroys its call records and
    // invoices as well as its phone system, so the route will not act on a
    // bare DELETE.
    const gone = await api(`/tenants/${tenantId}`, {
      method: 'DELETE',
      body: { confirm: 'Ephemeral Co' },
    });
    assert.equal(gone.status, 200);

    const trunks = await api('/platform/trunks');
    assert.equal(
      trunks.body.data.filter((t) => t.owner_type === 'tenant' && t.owner_id === tenantId).length,
      0,
      'the deleted customer left its trunk behind',
    );
    // The connection at the carrier is reported, never deleted: that cannot
    // be undone and numbers may still be attached to it.
    assert.ok(Array.isArray(gone.body.carrier));
  });

  test('an account made before this can be given one, and only once', async () => {
    // Every account that predates per-customer trunks has none, and creating
    // a connection at the carrier for all of them from a database migration
    // is not something to do without somebody deciding to. So: a button.
    const made = await api('/tenants', { method: 'POST', body: { name: 'Legacy Ltd', reseller_id: 9 } });
    const id = made.body.data.id;
    // Simulate the account predating the change.
    const first = await api(`/tenants/${id}/trunk`, { method: 'POST' });
    assert.equal(first.status, 200);
    assert.equal(first.body.state, 'existing');

    const trunks = await api('/platform/trunks');
    assert.equal(trunks.body.data.filter((t) => t.owner_type === 'tenant' && t.owner_id === id).length, 1);
  });

  test('a trunk cannot be assigned to an owner that was not named', async () => {
    // It used to accept the kind and drop the id, saving a customer-owned
    // trunk owned by nobody -- which renders into the shared context and
    // carries every account's calls.
    const res = await make({ owner_type: 'tenant' });
    assert.equal(res.status, 400);
  });
});

describe('a customer account gets its own trunk', () => {
  // Before this a reseller could open an account, provision extensions,
  // assign numbers and hand it over, and the account had no carrier at all --
  // a complete-looking customer whose calls could not leave the building,
  // because the trunk lived on a separate platform-only screen that nobody
  // creating a customer had reason to visit.
  let dir2;
  let db2;

  before(async () => {
    dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'tenanttrunk-'));
    process.env.DB_PATH = path.join(dir2, 't.db');
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db2 = mod.db;
    db2.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
    db2.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,max_channels) VALUES (1,1,'Acme','acme','a.x',30)",
    ).run();
  });

  after(() => fs.rmSync(dir2, { recursive: true, force: true }));

  test('the trunk is created, named for the customer, and assigned to them', async () => {
    const { ensureTenantTrunk } = await import('../src/services/trunk-provider.js');
    const tenant = db2.prepare('SELECT * FROM tenants WHERE id=1').get();
    const res = await ensureTenantTrunk({ db: db2, tenant, provider: 'simulated' });

    assert.equal(res.trunk.owner_type, 'tenant');
    assert.equal(res.trunk.owner_id, 1);
    // Recognisable in the carrier console without opening the portal.
    assert.match(res.trunk.name, /Acme \(acme\)/);
    // The account's channel limit, not a default that ignores what was sold.
    assert.equal(res.trunk.max_channels, 30);
    assert.ok(res.trunk.username, 'no credentials were stored');
  });

  test('creating it again returns the same trunk rather than a second', async () => {
    // A customer with two connections has their numbers on one and their
    // switch registering to the other.
    const { ensureTenantTrunk } = await import('../src/services/trunk-provider.js');
    const tenant = db2.prepare('SELECT * FROM tenants WHERE id=1').get();
    const again = await ensureTenantTrunk({ db: db2, tenant, provider: 'simulated' });
    assert.equal(again.state, 'existing');
    assert.equal(db2.prepare("SELECT count(*) AS n FROM trunks WHERE owner_id=1").get().n, 1);
  });

  test('a carrier the portal cannot provision says so, loudly', async () => {
    // The trunk is still saved -- it is what the switch is configured from --
    // but a trunk with no credentials cannot register and cannot authenticate
    // an inbound call, so that has to be said rather than left to be found on
    // the first call that fails.
    const { ensureTenantTrunk } = await import('../src/services/trunk-provider.js');
    db2.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (2,1,'Byhand','byhand','b.x')",
    ).run();
    const tenant = db2.prepare('SELECT * FROM tenants WHERE id=2').get();
    const res = await ensureTenantTrunk({ db: db2, tenant, provider: 'some-other-carrier' });

    assert.equal(res.state, 'not_attempted');
    assert.match(res.warning, /by hand/i);
    assert.equal(res.trunk.username, '');
    // Nothing to register with, so it must not claim it registers.
    assert.equal(res.trunk.registration, 0);
  });

  test("its calls land in that customer's context and nobody else's", async () => {
    const { renderTrunks } = await import('../src/services/asterisk.js');
    const conf = renderTrunks();
    const trunk = db2.prepare("SELECT * FROM trunks WHERE owner_type='tenant'").get();
    const block = conf.slice(conf.indexOf(`[trunk-${trunk.id}]\ntype=endpoint`));
    assert.match(block, /^context=tenant-1$/m);
    assert.doesNotMatch(block.split('\n\n')[0], /^context=from-pstn$/m);
    // And stamps whose call it is, which everything downstream keys off.
    assert.match(block, /^accountcode=tenant-1$/m);
  });

  test('a cancelled customer\'s trunk is left out, not pointed at nothing', async () => {
    // Rendering it would point a live carrier registration at a context that
    // no longer exists, and falling back to the shared inbound context would
    // put a former customer's calls through as the platform's own.
    const { renderTrunks } = await import('../src/services/asterisk.js');
    const trunk = db2.prepare('SELECT * FROM trunks WHERE owner_id=1').get();

    db2.prepare("UPDATE tenants SET status='cancelled' WHERE id=1").run();
    const conf = renderTrunks();
    assert.doesNotMatch(conf, /^context=tenant-1$/m);
    assert.match(conf, /not configured: the account is cancelled/);
    // And no endpoint at all, so nothing registers on their behalf.
    assert.doesNotMatch(conf, new RegExp(`^\\[trunk-${trunk.id}\\]$`, 'm'));

    // Suspended is not cancelled. The deployment writes every account's
    // config but a cancelled one, so a suspended customer still has the
    // context this delivers into -- cutting their trunk here would take their
    // outside line away for a billing state, silently and nowhere on screen.
    db2.prepare("UPDATE tenants SET status='suspended' WHERE id=1").run();
    assert.match(renderTrunks(), /^context=tenant-1$/m);

    db2.prepare("UPDATE tenants SET status='active' WHERE id=1").run();
  });
});
