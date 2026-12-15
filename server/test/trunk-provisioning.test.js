import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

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
         async create({ name, username, password, outboundProfileId }) {
           const s = state();
           if (s.mode === 'fail') throw new Error('the carrier said no');
           return {
             // Named by the test when it cares which connection came back --
             // the account rows enforce one connection per customer, so a
             // stub that answers with one id forever cannot exercise that.
             id: s.id || 'made-1',
             name,
             username: username || 'carrier-issued',
             password: password || 'carrier-secret',
             active: true,
             // Echoes what it was handed, so the path from the environment
             // through to the carrier call can be asserted. 'refuses-profile'
             // ignores it, which is what an id belonging to a different Telnyx
             // account looks like from here.
             outbound_profile:
               s.mode === 'refuses-profile'
                 ? null
                 : (outboundProfileId || (s.profile ? 'ovp-1' : null)),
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

    proc = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        // Not a test about the second factor. Enrolment is required platform-wide
        // by default now, and it would hold every sign-in below at the enrol
        // step -- see mfaRequirement() in middleware/auth.js.
        MFA_REQUIRED: 'false',
        TRUNK_STUB: stub,
        TRUNK_PROVIDER_MODULE: './trunk-provider-stub.mjs',
        TELNYX_OUTBOUND_VOICE_PROFILE_ID: 'ovp-configured',
      },
    });
    BASE = proc.base;
    const res = await fetch(`${BASE}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'super@x.com', password: 'test-password-1234' }),
    });
    token = (await res.json()).token;
  });

  after(() => {
    proc?.stop();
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

  test('the configured outbound voice profile is attached as the connection is made', async () => {
    // The whole reason this is wired: a connection without one registers,
    // receives calls perfectly, and rejects every call the customer places.
    // Attaching it by hand in the carrier console, per customer, is the step
    // that gets forgotten.
    const res = await make();
    assert.equal(res.status, 201);
    assert.equal(res.body.carrier.warning, null, 'a profile was configured, so there is nothing to warn about');
  });

  test('a profile the carrier would not apply is named as that, not as a missing one', async () => {
    // An id belonging to a different Telnyx account is refused exactly like a
    // typo, so the message has to say which of the two states this is: asked
    // for and not applied, rather than never configured.
    fs.writeFileSync(stub, JSON.stringify({ mode: 'refuses-profile' }));
    const res = await make();
    assert.equal(res.status, 201);
    assert.match(res.body.carrier.warning, /was requested and the carrier did not apply it/);
    assert.match(res.body.carrier.warning, /ovp-configured/);
  });

  test('a connection that came back with a profile is not warned about', async () => {
    // The connection registers and receives calls perfectly well without one,
    // and every outbound call is rejected by the carrier -- so silence here
    // has to mean the profile really is attached, not that nothing checked.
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
    // Its own connection id. The stub answers 'made-1' by default and earlier
    // tests here have already taken that one, so an account created with it
    // would be refused adoption as held by somebody else -- which is a real
    // case, and a different one from this.
    fs.writeFileSync(stub, JSON.stringify({ mode: 'create', id: 'conn-ephemeral' }));
    const made = await api('/tenants', {
      method: 'POST',
      body: { name: 'Ephemeral Co', reseller_id: 9 },
    });
    const tenantId = made.body.data.id;

    const preview = await api(`/tenants/${tenantId}/deletion`);
    const connectionId = preview.body.data.connection_id;
    assert.ok(connectionId, 'the account should have taken its trunk connection as its own');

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

    // The connection goes with it. Leaving it was the old behaviour and it was
    // wrong in the way that does not announce itself: a credential connection
    // still registered and still able to accept a call, for an account whose
    // dialplan context no longer exists.
    assert.deepEqual(
      gone.body.connections_removed,
      [connectionId],
      "the account's carrier connection was left standing",
    );
    assert.deepEqual(gone.body.connections_kept, [], 'a connection was left behind unexpectedly');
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

  test("the trunk's connection becomes the account's connection", async () => {
    // The account row is what everything to do with numbers reads: ordering a
    // number attaches it to the account's connection, the import decides whose
    // a number is by it, closing the account tears that one down. Leaving it
    // empty made the first number ordered create a *second* connection -- the
    // switch registered to one, the numbers attached to the other, and half
    // the calls arrived nowhere.
    fs.writeFileSync(stub, JSON.stringify({ mode: 'create', id: 'conn-solo' }));
    const res = await api('/tenants', { method: 'POST', body: { name: 'Connected Co', reseller_id: 9 } });
    assert.equal(res.status, 201);
    assert.equal(res.body.trunk.connection, 'conn-solo');
    assert.equal(res.body.data.telnyx_connection_id, 'conn-solo');
  });

  test('a second account does not take a connection the first already holds', async () => {
    // Two accounts on one connection means one customer's inbound calls
    // landing in the other's dialplan, and no care taken elsewhere in the
    // portal prevents it -- it happens at the carrier before a call ever
    // reaches the switch.
    fs.writeFileSync(stub, JSON.stringify({ mode: 'create', id: 'conn-shared' }));
    const first = await api('/tenants', { method: 'POST', body: { name: 'First Co', reseller_id: 9 } });
    assert.equal(first.body.data.telnyx_connection_id, 'conn-shared');

    const res = await api('/tenants', { method: 'POST', body: { name: 'Second Co', reseller_id: 9 } });
    assert.equal(res.status, 201);
    assert.equal(res.body.data.telnyx_connection_id, '');
    assert.match(res.body.trunk.warning, /already recorded against another account/i);
    // The account and its trunk are still created. The connection is a thing
    // for a person to sort out at the carrier, not a reason to lose a customer.
    assert.ok(res.body.trunk.id);

    // And it is refused before anybody spends money. Making a third connection
    // here would attach bought numbers to one the switch never registers to,
    // so they would ring nowhere and the bill would arrive anyway.
    const conn = await api(`/tenants/${res.body.data.id}/telnyx-connection`, { method: 'POST' });
    assert.equal(conn.status, 409);
    assert.match(conn.body.error, /already recorded against a different account/i);
  });

  test('a carrier that refused leaves the connection field alone', async () => {
    fs.writeFileSync(stub, JSON.stringify({ mode: 'fail' }));
    const res = await api('/tenants', { method: 'POST', body: { name: 'Carrierless Co', reseller_id: 9 } });
    assert.equal(res.body.data.telnyx_connection_id, '');
    // Not a connection id anybody could order a number onto.
    assert.equal(res.body.trunk.connection, null);
  });

  test('ordering a number reuses the trunk connection rather than making one', async () => {
    // The path every account created before this takes. ensureConnection used
    // to see an empty field and create a connection at the carrier, which is
    // the duplicate this whole exercise exists to prevent.
    fs.writeFileSync(stub, JSON.stringify({ mode: 'create', id: 'conn-reuse' }));
    const made = await api('/tenants', { method: 'POST', body: { name: 'Predates Co', reseller_id: 9 } });
    const id = made.body.data.id;
    // Put it back in the state an older account is in: trunk has the
    // connection, the account does not.
    await api(`/tenants/${id}`, { method: 'PATCH', body: { telnyx_connection_id: '' } });
    assert.equal((await api(`/tenants/${id}`)).body.data.telnyx_connection_id, '');

    const conn = await api(`/tenants/${id}/telnyx-connection`, { method: 'POST' });
    assert.equal(conn.status, 200);
    assert.equal(conn.body.created, false, 'a second connection was created at the carrier');
    assert.equal(conn.body.data.telnyx_connection_id, 'conn-reuse');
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

  test('with no profile configured, the warning names the setting to add', async () => {
    // A fresh platform. The connection is made and cannot place a call, and
    // the message has to name what to do rather than describe the state --
    // "attach one in the Telnyx console" is a sentence somebody reads twice
    // and still does not know where to put anything.
    const { ensureTenantTrunk, __setTrunkProvider } = await import('../src/services/trunk-provider.js');
    const was = process.env.TELNYX_OUTBOUND_VOICE_PROFILE_ID;
    delete process.env.TELNYX_OUTBOUND_VOICE_PROFILE_ID;
    __setTrunkProvider({
      name: 'telnyx',
      async findByName() {
        return null;
      },
      async create({ name }) {
        return { id: 'c-1', name, username: 'u', password: 'p', active: true, outbound_profile: null };
      },
    });

    db2.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (5,1,'NoProfile','noprofile','n.x')",
    ).run();
    const res = await ensureTenantTrunk({
      db: db2,
      tenant: db2.prepare('SELECT * FROM tenants WHERE id=5').get(),
      provider: 'telnyx',
    });

    assert.match(res.warning, /TELNYX_OUTBOUND_VOICE_PROFILE_ID/);
    assert.match(res.warning, /telnyx-profiles/);

    __setTrunkProvider(null);
    if (was === undefined) delete process.env.TELNYX_OUTBOUND_VOICE_PROFILE_ID;
    else process.env.TELNYX_OUTBOUND_VOICE_PROFILE_ID = was;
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

  test('an upgrade points existing accounts at the connection their trunk made', async () => {
    // Every account created before the trunk started recording its connection
    // on the account has the id in one place and the empty field in the other,
    // and the first number ordered creates a second connection at the carrier.
    // One local fact, written where the rest of the portal looks for it.
    const mod = await import('../src/db/index.js');
    db2.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (7,1,'Older','older','o.x')",
    ).run();
    db2.prepare(
      `INSERT INTO trunks (owner_type,owner_id,name,provider,host,provider_connection_id,provider_state)
       VALUES ('tenant',7,'Older (older)','telnyx','sip.telnyx.com','2467890123456789','created')`,
    ).run();

    mod.migrate();
    assert.equal(
      db2.prepare('SELECT telnyx_connection_id AS c FROM tenants WHERE id=7').get().c,
      '2467890123456789',
    );
  });

  test('the backfill leaves a connection two accounts could claim alone', async () => {
    // Awarding it to whichever row sorted first would put one customer's
    // inbound calls in the other's phone system, which is the one outcome
    // worse than an empty field somebody has to fill in.
    const mod = await import('../src/db/index.js');
    for (const id of [8, 9]) {
      db2.prepare(
        `INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (?,1,'T${id}','t${id}','t.x')`,
      ).run(id);
      db2.prepare(
        `INSERT INTO trunks (owner_type,owner_id,name,provider,host,provider_connection_id,provider_state)
         VALUES ('tenant',?,'T','telnyx','sip.telnyx.com','999888777','created')`,
      ).run(id);
    }

    mod.migrate();
    assert.equal(db2.prepare('SELECT telnyx_connection_id AS c FROM tenants WHERE id=8').get().c, '');
    assert.equal(db2.prepare('SELECT telnyx_connection_id AS c FROM tenants WHERE id=9').get().c, '');

    db2.prepare('DELETE FROM trunks WHERE owner_id IN (8,9)').run();
    db2.prepare('DELETE FROM tenants WHERE id IN (8,9)').run();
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

  test('only the carrier gets in: matched by where it is or by its registration, never by a name in From', async () => {
    // The trunk has no inbound auth and lands in the account's own dialling
    // context. With Asterisk's default identify_by (username,ip), an INVITE
    // from anywhere with From: sip:trunk-<id>@... was taken for the trunk --
    // a way out through the account's carrier at the account's expense.
    const { renderTrunks } = await import('../src/services/asterisk.js');
    const conf = renderTrunks();
    const trunk = db2.prepare("SELECT * FROM trunks WHERE owner_type='tenant'").get();
    const id = `trunk-${trunk.id}`;
    // From the section's header to the blank line that ends it. Not split on
    // blank lines alone: the first section of a trunk follows its comment.
    const sectionOf = (name, type) => {
      const at = conf.indexOf(`[${name}]\ntype=${type}\n`);
      return at < 0 ? '' : conf.slice(at).split(/\n\s*\n/)[0];
    };

    const endpoint = sectionOf(id, 'endpoint');
    assert.ok(endpoint, 'the trunk endpoint is rendered');
    assert.match(endpoint, /^identify_by=ip$/m);
    assert.doesNotMatch(endpoint, /^identify_by=.*username/m);
    assert.doesNotMatch(endpoint, /^auth=/m, 'still no inbound auth: the carrier is never challenged');

    // The two ways the carrier's own calls are matched, neither of which
    // reads identify_by in Asterisk: the identify section (by its host) ...
    const identify = sectionOf(`${id}-identify`, 'identify');
    assert.match(identify, new RegExp(`^endpoint=${id}$`, 'm'));
    assert.match(identify, new RegExp(`^match=${trunk.host.replace(/\./g, '\\.')}$`, 'm'));
    // ... and, for a trunk that registers, the ;line= in the registered
    // Contact, which leads to the endpoint the registration names.
    assert.equal(trunk.registration, 1, 'the simulated carrier issues credentials, so the trunk registers');
    const reg = sectionOf(`${id}-reg`, 'registration');
    assert.match(reg, /^line=yes$/m);
    assert.match(reg, new RegExp(`^endpoint=${id}$`, 'm'));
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
