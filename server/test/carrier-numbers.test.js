import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

/**
 * A number on a trunk at the carrier that is not on the Phone numbers page.
 *
 * The question this answers is one that had no answer anywhere: *why not?*
 * There are four ways it happens and every one of them is silent.
 *
 *   The trunk was made by hand in the carrier's console. An imported number is
 *   attributed by the connection it is attached to, and the portal only knows
 *   the connections it created itself -- so on an install with more than one
 *   reseller the timed sweep counts it and moves on, forever.
 *
 *   It was imported as stock. Not attributable to an account, so it lands in a
 *   reseller's unassigned inventory -- which this page does not show while it
 *   is scoped to a customer. Somebody looking inside the account they added it
 *   for sees nothing, correctly, and cannot tell that from the number being
 *   absent altogether.
 *
 *   It is attached to nothing at all. Rented, and no call on it can reach the
 *   switch.
 *
 *   The connection belongs to a different account than the portal has it filed
 *   under. An inbound call lands in one account's context on the switch while
 *   every screen here says another. Both look healthy.
 *
 * In all four the number is being rented monthly and nothing accounts for it.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let proc;
let BASE;
let dbPath;
let superToken;
let resellerToken;

// One number per state the reconciliation can report.
const OWNED = [
  '+15125550001@conn-acme', //  on an account's own trunk, not yet imported
  '+15125550002@conn-by-hand', // a trunk made in the carrier's console
  '+15125550003', //             attached to nothing
  '+15125550004@conn-acme', //   already here, unassigned, on Acme's own trunk
  '+15125550005@conn-acme', //   already here, filed against another account
  '+15125550006@conn-acme', //   already here and correct
  '+15125550007@conn-platform', // on a trunk made on the Trunks page
  '+15125550008@conn-nw', //     on a reseller's own trunk
].join(',');

const CONNECTIONS =
  'conn-acme=Acme trunk,conn-by-hand=David test trunk,conn-platform=Platform main,conn-nw=Northwind direct';

const api = async (p, { method = 'GET', body, token } = {}) => {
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

const stateOf = (report, e164) => report.numbers.find((n) => n.e164 === e164)?.state;
const rowFor = (report, e164) => report.numbers.find((n) => n.e164 === e164);

describe('reconciling against the carrier', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carrier-'));
    dbPath = path.join(dir, 'test.db');

    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         const h = bcrypt.hashSync('test-password-1234', 4);
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'Northwind','nw')").run();
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (2,'Beacon','bc')").run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,telnyx_connection_id)
                     VALUES (1,1,'Acme','acme','a.x','conn-acme')\`).run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,telnyx_connection_id)
                     VALUES (2,1,'Beta','beta','b.x','conn-beta')\`).run();
         db.prepare("INSERT INTO staff (email,name,password_hash,role) VALUES ('super@x.com','Alex',?,'super_admin')")
           .run(h);
         db.prepare(\`INSERT INTO staff (email,name,password_hash,role,reseller_id)
                     VALUES ('rs@x.com','Robin',?,'reseller_admin',1)\`).run(h);

         // A trunk created on the Trunks page. Platform-owned, which is the
         // default there -- and the case that used to be indistinguishable
         // from a stranger's trunk.
         const trunk = db.prepare(\`INSERT INTO trunks (owner_type,owner_id,name,provider,host,port,
                                     username,password,provider_connection_id,provider_state)
                                   VALUES (?,?,?,'Telnyx','sip.telnyx.example',5060,'u','p',?,'created')\`);
         trunk.run('platform', null, 'Platform main', 'conn-platform');
         trunk.run('reseller', 1, 'Northwind direct', 'conn-nw');

         db.prepare("INSERT INTO dids (reseller_id,tenant_id,e164) VALUES (1,NULL,'+15125550004')").run();
         db.prepare("INSERT INTO dids (reseller_id,tenant_id,e164) VALUES (1,2,'+15125550005')").run();
         db.prepare("INSERT INTO dids (reseller_id,tenant_id,e164) VALUES (1,1,'+15125550006')").run();`,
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
        // Not a test about the second factor. Enrolment is required platform-wide
        // by default now, and it would hold every sign-in below at the enrol
        // step -- see mfaRequirement() in middleware/auth.js.
        MFA_REQUIRED: 'false',
        NUMBER_PROVIDER: 'simulated',
        NUMBER_SIMULATED_OWNED: OWNED,
        NUMBER_SIMULATED_CONNECTIONS: CONNECTIONS,
      },
      stdio: 'ignore',
    });

    for (let i = 0; i < 60; i++) {
      try {
        await fetch(`${BASE}/health`);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    const signIn = async (email) =>
      (await api('/auth/login', { method: 'POST', body: { email, password: 'test-password-1234' } }))
        .body.token;
    superToken = await signIn('super@x.com');
    resellerToken = await signIn('rs@x.com');
  });

  after(() => {
    proc?.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the trunk somebody made by hand is named, not shown as an id', async () => {
    // The whole point. A bare connection id is not something anybody can act
    // on; "David test trunk" is what they called it in the console ten
    // minutes ago, and it is how they recognise which number this is about.
    const r = await api('/dids/carrier', { token: superToken });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const row = rowFor(r.body.data, '+15125550002');
    assert.equal(row.state, 'unknown_connection');
    assert.equal(row.connection.name, 'David test trunk');
    assert.equal(row.connection.known_to_portal, false);
  });

  test('every way a number goes missing has its own name', async () => {
    const report = (await api('/dids/carrier', { token: superToken })).body.data;
    assert.equal(stateOf(report, '+15125550001'), 'importable');
    assert.equal(stateOf(report, '+15125550002'), 'unknown_connection');
    assert.equal(stateOf(report, '+15125550003'), 'unattached');
    // On Acme's own connection and unassigned here, which is `adoptable`
    // rather than plain stock: the portal has every fact it needs. A reconcile
    // pass files it; this fixture inserts the row directly and never runs one.
    assert.equal(stateOf(report, '+15125550004'), 'adoptable');
    assert.equal(stateOf(report, '+15125550005'), 'mismatched');
    // And the one that is fine is reported as fine rather than left out, so
    // the totals on the screen add up to what the carrier actually holds.
    assert.equal(stateOf(report, '+15125550006'), 'matched');
    assert.equal(stateOf(report, '+15125550007'), 'unassignable');
    assert.equal(stateOf(report, '+15125550008'), 'importable');
    assert.equal(report.carrier, 8);
  });

  test('a number on another account’s trunk is the worst case, and is called out', async () => {
    // The portal has it under Beta; the carrier has it on Acme's trunk. A call
    // lands in Acme's context on the switch while every screen here says Beta.
    // Both look healthy, which is why this is the one worth the loudest state.
    const row = rowFor((await api('/dids/carrier', { token: superToken })).body.data, '+15125550005');
    assert.equal(row.tenant_name, 'Beta');
    assert.equal(row.connection_tenant_id, 1);
  });

  test('a connection the carrier no longer has is shown as that, not as a blank', async () => {
    // Numbers outlive the trunk they were attached to. Rendering that as an
    // empty name would read as "no trunk", which is a different problem with a
    // different fix.
    const row = rowFor((await api('/dids/carrier', { token: superToken })).body.data, '+15125550002');
    assert.ok(row.connection.id, 'the id is still reported');
  });

  test('a number on a trunk made in the portal is not called a stranger’s', async () => {
    // The bug. A trunk created on the Trunks page is platform-owned, and the
    // owner map knew only reseller- and tenant-owned ones -- so a number
    // attached to it at the carrier looked exactly like one on a trunk
    // somebody made by hand in the console. It could not be attributed, so on
    // an install with more than one reseller the sweep dropped it: rented
    // monthly, on no page, with the trunk that owns it sitting right there in
    // the portal that created it.
    const row = rowFor((await api('/dids/carrier', { token: superToken })).body.data, '+15125550007');
    assert.equal(row.connection.known_to_portal, true, 'the portal did not recognise its own trunk');
    assert.equal(row.connection.owner_kind, 'platform');
    assert.equal(row.connection.trunk_name, 'Platform main');
    // And it is its own state, not "arrives in a few minutes" -- a platform
    // trunk names no reseller and no account, so nothing will file it.
    assert.equal(row.state, 'unassignable');
  });

  test('a number on a reseller’s own trunk does arrive on its own', async () => {
    // The difference that matters: this connection names somebody, so the
    // reconcile has somewhere to put it.
    const row = rowFor((await api('/dids/carrier', { token: superToken })).body.data, '+15125550008');
    assert.equal(row.connection.owner_kind, 'reseller');
    assert.equal(row.state, 'importable');
  });

  test('a reseller cannot read the carrier’s raw inventory', async () => {
    // There is one carrier account and it is the platform's. A reseller
    // reading it would be looking at numbers about to be attributed to
    // somebody else -- the exact confusion this screen exists to end.
    const r = await api('/dids/carrier', { token: resellerToken });
    assert.equal(r.status, 403);
  });

  test('claiming files one number under the owner somebody named', async () => {
    const r = await api('/dids/carrier/claim', {
      method: 'POST',
      token: superToken,
      body: { e164: '+15125550002', reseller_id: 1, tenant_id: 1 },
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));

    const dids = (await api('/dids', { token: superToken })).body.data;
    const claimed = dids.find((d) => d.e164 === '+15125550002');
    assert.ok(claimed, 'the number did not arrive in the inventory');
    assert.equal(claimed.tenant_id, 1);
    // Unrouted, always. Being given an owner says whose the number is, never
    // what it should ring -- a number that starts ringing somebody's desk
    // because of a reconcile is the failure this refuses to have.
    assert.equal(claimed.destination_type, 'unrouted');
  });

  test('and it stops being reported as missing', async () => {
    const report = (await api('/dids/carrier', { token: superToken })).body.data;
    assert.equal(stateOf(report, '+15125550002'), 'matched');
  });

  test('claiming the same number twice is refused, not duplicated', async () => {
    const r = await api('/dids/carrier/claim', {
      method: 'POST',
      token: superToken,
      body: { e164: '+15125550002', reseller_id: 1 },
    });
    assert.equal(r.status, 409);
  });

  test('a number cannot be filed under one reseller and given to another’s customer', async () => {
    // It would be billed to one and ring for the other.
    const r = await api('/dids/carrier/claim', {
      method: 'POST',
      token: superToken,
      body: { e164: '+15125550003', reseller_id: 2, tenant_id: 1 },
    });
    assert.equal(r.status, 422);
    assert.match(r.body.error, /does not belong to the reseller/);
  });

  test('claiming without an account holds it as spare stock', async () => {
    const r = await api('/dids/carrier/claim', {
      method: 'POST',
      token: superToken,
      body: { e164: '+15125550003', reseller_id: 1 },
    });
    assert.equal(r.status, 201);
    const report = (await api('/dids/carrier', { token: superToken })).body.data;
    // Reported as stock rather than as matched: it is in the inventory and
    // still invisible from inside any account, which is the fact somebody
    // looking for it needs.
    assert.equal(stateOf(report, '+15125550003'), 'stock');
  });
});

describe('the timed sweep, on an install with several resellers', () => {
  /**
   * The failure that started this. A number on a trunk the portal did not
   * create cannot be attributed, so the sweep counts it and moves on -- and
   * with more than one reseller there is nobody to hand it to. It stays at the
   * carrier, rented, on no page.
   *
   * That behaviour is correct and stays: guessing an owner would mean one
   * reseller silently receiving another's numbers and their monthly charge.
   * What was missing is anywhere to see it, which is what the reconciliation
   * above is for -- so this pins the count that feeds it.
   */
  let d;
  let db2;

  const sync = (resellerId) => {
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { syncOwnedNumbers } = await import('./src/services/number-sync.js');
         process.stdout.write('@@' + JSON.stringify(await syncOwnedNumbers({ resellerId: ${resellerId} })));`,
      ],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          DB_PATH: db2,
          NUMBER_PROVIDER: 'simulated',
          NUMBER_SIMULATED_OWNED: '+15125550001@conn-acme,+15125550002@conn-by-hand,+15125550003',
          NUMBER_SIMULATED_CONNECTIONS: CONNECTIONS,
        },
        stdio: 'pipe',
        encoding: 'utf8',
      },
    );
    return JSON.parse(out.slice(out.indexOf('@@') + 2));
  };

  before(() => {
    d = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-'));
    db2 = path.join(d, 'test.db');
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'Northwind','nw')").run();
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (2,'Beacon','bc')").run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,telnyx_connection_id)
                     VALUES (1,1,'Acme','acme','a.x','conn-acme')\`).run();`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: db2 }, stdio: 'pipe' },
    );
  });

  after(() => fs.rmSync(d, { recursive: true, force: true }));

  test('a number on a trunk the portal created is filed against that account', () => {
    // Not a guess: the portal created the connection for that account and
    // recorded the id, and an inbound call on it already lands in that
    // account's context on the switch.
    const res = sync(null);
    assert.equal(res.imported, 1);
    assert.equal(res.unattributed, 2);
  });

  test('the two it could not place are counted rather than handed to somebody', () => {
    // Counted, and now visible on the Phone numbers page. Silently filing them
    // under whichever reseller sorted first is the bug this preserves the fix
    // for.
    const res = sync(null);
    assert.equal(res.imported, 0, 'a second pass imported something it had already refused');
    assert.equal(res.unattributed, 2);
  });

  test('a person pressing Sync says who claims the leftovers', () => {
    const res = sync(1);
    assert.equal(res.imported, 2);
    assert.equal(res.unattributed, 0);
  });
});

describe('a portal that is not talking to a carrier at all', () => {
  // Its own database. The suite above deletes its temp directory in after(),
  // and borrowing dbPath from it meant these ran against a file that was no
  // longer there.
  let d3;
  let db3;

  before(() => {
    d3 = fs.mkdtempSync(path.join(os.tmpdir(), 'nocarrier-'));
    db3 = path.join(d3, 'test.db');
    execFileSync(
      process.execPath,
      ['--input-type=module', '-e', `const { migrate } = await import('./src/db/index.js'); migrate();`],
      { cwd: ROOT, env: { ...process.env, DB_PATH: db3 }, stdio: 'pipe' },
    );
  });

  after(() => fs.rmSync(d3, { recursive: true, force: true }));

  /**
   * NUMBER_PROVIDER defaults to `simulated`, so pasting a key into .env and
   * reading no further leaves a deployment where every symptom is an absence:
   * the five-minute reconcile returns "no carrier configured" and logs nothing,
   * numbers assigned in the carrier's console never appear, and numbers ordered
   * through the portal are invented.
   *
   * Nothing raised that anywhere. These pin the three places that now do.
   */
  test('preflight names the combination that causes it', async () => {
    const { preflight } = await import('../src/lib/preflight.js');
    const said = preflight({
      JWT_SECRET: 'x'.repeat(40),
      TELNYX_API_KEY: 'KEY123',
    }).incomplete.join('\n');
    assert.match(said, /not talking to Telnyx/);
    assert.match(said, /NUMBER_PROVIDER=telnyx/);
  });

  test('and says nothing once it is set correctly', async () => {
    const { preflight } = await import('../src/lib/preflight.js');
    const said = preflight({
      JWT_SECRET: 'x'.repeat(40),
      TELNYX_API_KEY: 'KEY123',
      NUMBER_PROVIDER: 'telnyx',
      TELNYX_OUTBOUND_VOICE_PROFILE_ID: 'p1',
    }).incomplete.join('\n');
    assert.ok(!/not talking to Telnyx/.test(said));
  });

  test('the reconciliation says who answered rather than passing off a stub', () => {
    // A screen headed "at the carrier" listing a stub's invented number looks
    // like an answer, which is worse than showing nothing -- it is the reason
    // three rounds of this went to the wrong place.
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { carrierInventory } = await import('./src/services/number-sync.js');
         const r = await carrierInventory();
         process.stdout.write('@@' + JSON.stringify({ provider: r.provider, live: r.live }));`,
      ],
      {
        cwd: ROOT,
        env: { ...process.env, DB_PATH: db3, NUMBER_PROVIDER: 'simulated' },
        stdio: 'pipe',
        encoding: 'utf8',
      },
    );
    const got = JSON.parse(out.slice(out.indexOf('@@') + 2));
    assert.equal(got.provider, 'simulated');
    assert.equal(got.live, false);
  });

  test('the timed sweep no longer skips in silence', () => {
    // It returned { skipped } and nothing wrote that down, so a reconcile that
    // never ran was indistinguishable from one that ran and found nothing.
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { sweepOwnedNumbers } = await import('./src/services/number-sync.js');
         const r = await sweepOwnedNumbers();
         process.stdout.write('@@' + JSON.stringify(r));`,
      ],
      {
        cwd: ROOT,
        env: { ...process.env, DB_PATH: db3, NUMBER_PROVIDER: '', TELNYX_API_KEY: 'KEY123' },
        stdio: 'pipe',
        encoding: 'utf8',
      },
    );
    // spawnSync, because execFileSync returns *stdout* and the warning goes to
    // stderr -- which is the whole point of it being a warning.
    const { stderr } = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { sweepOwnedNumbers } = await import('./src/services/number-sync.js');
         await sweepOwnedNumbers();`,
      ],
      {
        cwd: ROOT,
        env: { ...process.env, DB_PATH: db3, NUMBER_PROVIDER: '', TELNYX_API_KEY: 'KEY123' },
        encoding: 'utf8',
      },
    );
    assert.equal(JSON.parse(out.slice(out.indexOf('@@') + 2)).skipped, 'no carrier configured');
    assert.match(stderr, /never reconciled against a carrier/);
    // And it names the likely mistake rather than only the rule.
    assert.match(stderr, /did you mean NUMBER_PROVIDER=telnyx/);
  });
});

describe('a number already here, on a trunk that names an account', () => {
  /**
   * The reported bug, reproduced from a real deployment's own output.
   *
   * Both numbers were already in `dids`, filed as a reseller's spare stock with
   * no account -- and one of them sat on a connection the portal knew belonged
   * to a customer. The portal held the number, knew the connection, knew whose
   * account that connection was, and still showed the number as nobody's.
   *
   * Because the reconcile consulted the connection only when *inserting*. A
   * number imported before its connection was recognised stayed unassigned for
   * ever, and no screen or sweep ever revisited it.
   *
   * Which is not cosmetic: an inbound call on that connection already lands in
   * that account's context on the switch. The portal was saying "spare
   * inventory" about a number that was, to every caller, already theirs.
   */
  let d4;
  let db4;

  const run = (env = {}) => {
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db } = await import('./src/db/index.js');
         const { syncOwnedNumbers, carrierInventory } = await import('./src/services/number-sync.js');
         const result = await syncOwnedNumbers({ resellerId: 1 });
         const rows = db.prepare('SELECT e164, tenant_id FROM dids ORDER BY e164').all();
         const states = (await carrierInventory()).numbers.map((n) => [n.e164, n.state]);
         process.stdout.write('@@' + JSON.stringify({ result, rows, states }));`,
      ],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          DB_PATH: db4,
          NUMBER_PROVIDER: 'simulated',
          NUMBER_SIMULATED_OWNED: '+17409264713@conn-cust,+17402185776@conn-public',
          NUMBER_SIMULATED_CONNECTIONS: 'conn-cust=test customer (cloud),conn-public=Public',
          ...env,
        },
        stdio: 'pipe',
        encoding: 'utf8',
      },
    );
    return JSON.parse(out.slice(out.indexOf('@@') + 2));
  };

  before(() => {
    d4 = fs.mkdtempSync(path.join(os.tmpdir(), 'adopt-'));
    db4 = path.join(d4, 'test.db');
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'test','test')").run();
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (2,'other','other')").run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,telnyx_connection_id)
                     VALUES (1,1,'test customer','tc','t.x','conn-cust')\`).run();
         // Both already in the inventory as stock, which is the state the
         // deployment was actually in.
         db.prepare("INSERT INTO dids (reseller_id,tenant_id,e164) VALUES (1,NULL,'+17409264713')").run();
         db.prepare("INSERT INTO dids (reseller_id,tenant_id,e164) VALUES (1,NULL,'+17402185776')").run();`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: db4 }, stdio: 'pipe' },
    );
  });

  after(() => fs.rmSync(d4, { recursive: true, force: true }));

  test('the reconcile assigns it to that account', () => {
    const { result, rows, states } = run();
    assert.equal(result.adopted, 1);
    assert.equal(rows.find((r) => r.e164 === '+17409264713').tenant_id, 1);
    assert.deepEqual(
      states.find(([e]) => e === '+17409264713'),
      ['+17409264713', 'matched'],
    );
  });

  test('and the one on a trunk nobody knows is left alone', () => {
    // "Public" is a connection made outside the portal. Nothing can say whose
    // that number is, so it stays stock and waits for a person.
    const { rows, states } = run();
    assert.equal(rows.find((r) => r.e164 === '+17402185776').tenant_id, null);
    assert.deepEqual(
      states.find(([e]) => e === '+17402185776'),
      ['+17402185776', 'stock'],
    );
  });

  test('running it again adopts nothing further', () => {
    // Idempotent, which is the property that matters more than the adoption:
    // this runs every five minutes.
    assert.equal(run().result.adopted, 0);
  });

  test('a number already given to somebody is never re-pointed', () => {
    // That is `mismatched` -- a report, not an action. Moving a number between
    // accounts moves who is billed for it.
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db } = await import('./src/db/index.js');
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (9,1,'Elsewhere','el','e.x')").run();
         db.prepare("UPDATE dids SET tenant_id = 9 WHERE e164 = '+17409264713'").run();`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: db4 }, stdio: 'pipe' },
    );
    const { result, rows, states } = run();
    assert.equal(result.adopted, 0);
    assert.equal(rows.find((r) => r.e164 === '+17409264713').tenant_id, 9);
    assert.deepEqual(
      states.find(([e]) => e === '+17409264713'),
      ['+17409264713', 'mismatched'],
    );
  });

  test('and it will not move a number across resellers on its own', () => {
    // The connection names an account belonging to another reseller. Adopting
    // would move the monthly charge from one book to another, which is a
    // commercial decision a sweep must not make.
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db } = await import('./src/db/index.js');
         db.prepare("UPDATE dids SET tenant_id = NULL, reseller_id = 2 WHERE e164 = '+17409264713'").run();`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: db4 }, stdio: 'pipe' },
    );
    const { result, rows, states } = run();
    assert.equal(result.adopted, 0);
    assert.equal(rows.find((r) => r.e164 === '+17409264713').tenant_id, null);
    // Reported rather than left looking like ordinary stock, because the portal
    // has every fact it needs here and is deliberately not using them.
    assert.deepEqual(
      states.find(([e]) => e === '+17409264713'),
      ['+17409264713', 'adoptable'],
    );
  });
});
