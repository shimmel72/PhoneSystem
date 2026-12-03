import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * The platform operator inside one reseller's business.
 *
 * The operator has no customers; their resellers do. Opening a reseller in
 * the console used to hand three links a `?reseller=` filter and nothing
 * else knew about it: the sidebar, the staff home and every other list fell
 * back to the whole platform, so a page headed with one reseller's name
 * carried every reseller's figures. Now the portal sends the reseller on
 * every request while the operator is inside, and the server narrows the
 * scope itself -- to exactly what that reseller's own administrator sees.
 *
 * Two things this must not do: honour the header from anybody but the
 * operator, and take the operator's own tools away while they are inside.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let proc;
let BASE;
const tokens = {};

const api = async (p, { token, reseller, method = 'GET', body } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(reseller ? { 'x-reseller': String(reseller) } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed = {};
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = {};
  }
  return { status: res.status, body: parsed, text };
};

describe('the operator inside a reseller', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inside-reseller-'));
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
         db.prepare("INSERT INTO resellers (id,name,slug,support_email) VALUES (1,'Northwind','nw','ops@nw.example')").run();
         db.prepare("INSERT INTO resellers (id,name,slug,support_email) VALUES (2,'Beacon','bc','ops@bc.example')").run();
         const t = db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (?,?,?,?,?)");
         t.run(1,1,'Acme','acme','acme.x'); t.run(2,1,'Vertex','vertex','vertex.x'); t.run(3,2,'Orion','orion','orion.x');
         const mk = db.prepare('INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id) VALUES (?,?,?,?,?,?)');
         mk.run('s@x.com','S',pw,'super_admin',null,null);
         mk.run('r@x.com','R',pw,'reseller_admin',1,null);
         const st = db.prepare('INSERT INTO staff (email,name,password_hash,role,reseller_id) VALUES (?,?,?,?,?)');
         st.run('nw1@x.com','NW one',pw,'reseller_admin',1); st.run('bc1@x.com','BC one',pw,'reseller_admin',2);
         db.prepare("INSERT INTO plans (reseller_id,name,monthly_price_cents,wholesale_price_cents) VALUES (NULL,'Shelf',1000,500)").run();
         db.prepare("INSERT INTO plans (reseller_id,name,monthly_price_cents,wholesale_price_cents) VALUES (2,'Beacon only',1200,500)").run();
         db.prepare("INSERT INTO dids (reseller_id,tenant_id,e164,status) VALUES (1,1,'+12165550001','active')").run();
         db.prepare("INSERT INTO dids (reseller_id,tenant_id,e164,status) VALUES (2,3,'+12165550002','active')").run();
         // Trunks: the platform's, one of Beacon's own, and one per customer
         // -- Acme's (Northwind's book) and Orion's (Beacon's).
         const trunk = db.prepare(\`INSERT INTO trunks (owner_type,owner_id,name,provider,host,port,username,password,max_channels,status)
                                   VALUES (?,?,?,?,?,?,?,?,?,?)\`);
         trunk.run('platform', null, 'Platform main', 'Telnyx', 'sip.telnyx.example', 5060, 'plat', 'x', 100, 'registered');
         trunk.run('reseller', 2, 'Beacon BYO', 'Level3', 'sbc.beacon.example', 5060, 'bc', 'x', 50, 'registered');
         trunk.run('tenant', 1, 'Acme (acme)', 'Telnyx', 'sip.telnyx.example', 5060, 'acme', 'x', 10, 'registered');
         trunk.run('tenant', 3, 'Orion (orion)', 'Telnyx', 'sip.telnyx.example', 5060, 'orion', 'x', 10, 'registered');`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );
    proc = await startServer({
      cwd: ROOT,
      env: { ...process.env, DB_PATH: dbPath, JWT_SECRET: 'a'.repeat(48), DEMO_MODE: 'false', SKIP_WEB_BUILD: '1', MFA_REQUIRED: 'false' },
    });
    BASE = proc.base;
    for (const [who, email] of [['super', 's@x.com'], ['reseller', 'r@x.com']]) {
      const res = await fetch(`${BASE}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password: 'test-password-1234' }),
      });
      tokens[who] = (await res.json()).token;
    }
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('outside any reseller, the operator sees the platform', async () => {
    const r = await api('/tenants', { token: tokens.super });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.body.data.map((t) => t.name).sort(), ['Acme', 'Orion', 'Vertex']);
    const d = await api('/dashboard', { token: tokens.super });
    assert.equal(d.body.data.scope, 'platform');
  });

  test('inside one, every list is that reseller’s book', async () => {
    const inside = { token: tokens.super, reseller: 1 };
    const tenants = await api('/tenants', inside);
    assert.deepEqual(tenants.body.data.map((t) => t.name).sort(), ['Acme', 'Vertex']);

    const dashboard = await api('/dashboard', inside);
    assert.equal(dashboard.body.data.scope, 'reseller');
    assert.equal(dashboard.body.data.totals.tenants, 2);

    // r@x.com is here too: a reseller admin written to users is moved to
    // staff on start, which is where it belongs.
    const staff = await api('/staff', inside);
    assert.deepEqual(staff.body.data.map((s) => s.email).sort(), ['nw1@x.com', 'r@x.com']);

    const dids = await api('/dids', inside);
    assert.deepEqual(dids.body.data.map((d) => d.e164), ['+12165550001']);

    const plans = await api('/billing/plans', inside);
    assert.deepEqual(plans.body.data.map((p) => p.name).sort(), ['Shelf']);

    const resellers = await api('/resellers', inside);
    assert.deepEqual(resellers.body.data.map((r) => r.name), ['Northwind']);
  });

  test('and matches what that reseller’s own administrator sees', async () => {
    for (const p of ['/tenants', '/staff', '/dids', '/billing/plans']) {
      const theirs = await api(p, { token: tokens.reseller });
      const operators = await api(p, { token: tokens.super, reseller: 1 });
      assert.equal(operators.status, 200, `${p}: ${operators.text}`);
      const ids = (r) => r.body.data.map((x) => x.id).sort();
      assert.deepEqual(ids(operators), ids(theirs), p);
    }
  });

  test('another reseller’s customer is out of reach from inside', async () => {
    const r = await api('/tenants/3', { token: tokens.super, reseller: 1 });
    assert.equal(r.status, 404, r.text);
    // Still theirs to open from the platform.
    assert.equal((await api('/tenants/3', { token: tokens.super })).status, 200);
  });

  test('a customer created from inside belongs to that reseller without being told', async () => {
    const r = await api('/tenants', {
      token: tokens.super,
      reseller: 2,
      method: 'POST',
      body: { name: 'Made Inside', status: 'active' },
    });
    assert.equal(r.status, 201, r.text);
    assert.equal(r.body.data.reseller_id, 2);
  });

  test("inside a reseller, the trunks are the platform's, theirs, and their customers'", async () => {
    // A customer's trunk is part of that customer's phone system, and the
    // book's trunks are what carry the book's calls. Before this, the list
    // inside a reseller left every per-customer trunk out and read "no
    // trunks configured" with the account's own trunk in the table.
    // Includes and excludes rather than the exact list: a customer created
    // earlier in this file brought a trunk of its own with it.
    const names = (r) => r.body.data.map((t) => t.name);
    const has = (r, ...want) => want.forEach((n) => assert.ok(names(r).includes(n), `${n} missing from ${names(r)}`));
    const lacks = (r, ...want) => want.forEach((n) => assert.ok(!names(r).includes(n), `${n} should not be in ${names(r)}`));

    const everything = await api('/platform/trunks', { token: tokens.super });
    has(everything, 'Acme (acme)', 'Beacon BYO', 'Orion (orion)', 'Platform main');

    const northwind = await api('/platform/trunks', { token: tokens.super, reseller: 1 });
    has(northwind, 'Acme (acme)', 'Platform main');
    lacks(northwind, 'Beacon BYO', 'Orion (orion)');

    const beacon = await api('/platform/trunks', { token: tokens.super, reseller: 2 });
    has(beacon, 'Beacon BYO', 'Orion (orion)', 'Platform main');
    lacks(beacon, 'Acme (acme)');
  });

  test("inside a customer, the trunks are the ones that carry that customer's calls", async () => {
    // Its own first, then the shared ones that stand in when it has none.
    const orion = await api('/platform/trunks?tenantId=3', { token: tokens.super });
    assert.equal(orion.status, 200, orion.text);
    assert.deepEqual(orion.body.data.map((t) => t.name), ['Orion (orion)', 'Beacon BYO', 'Platform main']);
    // Another reseller's customer is out of reach from inside the first.
    const reach = await api('/platform/trunks?tenantId=3', { token: tokens.super, reseller: 1 });
    assert.equal(reach.status, 404, reach.text);
  });

  test('the operator keeps the platform’s own tools while inside', async () => {
    const inside = { token: tokens.super, reseller: 1 };
    assert.equal((await api('/platform/agreements', inside)).status, 200);
    assert.equal((await api('/resellers/2', inside)).status, 200);
  });

  test('the header means nothing from anyone but the operator', async () => {
    // A reseller admin naming another reseller gets their own book, as always.
    const r = await api('/tenants', { token: tokens.reseller, reseller: 2 });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.data.map((t) => t.name).sort(), ['Acme', 'Vertex']);
  });

  test('a reseller that no longer exists is no selection at all', async () => {
    const r = await api('/tenants', { token: tokens.super, reseller: 999 });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.length, 4);
  });
});

/**
 * The way back out, from the customers list.
 *
 * "Show all resellers" linked to the customers page without its filter. The
 * operator who pressed it was still inside the reseller, so the server went
 * on narrowing the list to it and the page that came back was the one they
 * were on: a button that did nothing anybody could see.
 */
describe('leaving a reseller from its customers list', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const page = readFileSync(join(import.meta.dirname, '..', '..', 'web', 'src', 'pages', 'Customers.tsx'), 'utf8');
  // The whole opening tag, on its line: its click handler has a ">" in it.
  const button = /<Link ([^\n]*)>\s*<Button>Show all resellers<\/Button>/.exec(page);

  test('the button goes to the list of resellers, and leaves the one it was in', () => {
    assert.ok(button, 'the button is gone, or no longer a link');
    assert.match(button[1], /to="\/resellers"/);
    assert.match(button[1], /onClick=\{\(\) => viewing\.leave\(\)\}/);
    // Not back to the page it is on.
    assert.doesNotMatch(button[1], /to="\/customers"/);
  });

  test('it is offered whenever the operator is inside a reseller, however they got to the page', () => {
    // From the sidebar there is no filter in the address at all.
    assert.match(page, /isSuper && \(resellerFilter !== null \|\| viewing\.viewing\) && \(\s*<Link to="\/resellers"/);
  });

  test('and the page says whose accounts it is showing', () => {
    // "Every account on the platform" over one reseller's list was the same
    // mistake from the other side.
    assert.match(page, /resellerFilter === null\s*\? \(viewing\.current\?\.name \?\? null\)/);
  });
});

describe('a reseller\'s own page counts its own plans', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const { join } = await import('node:path');
  const pages = join(import.meta.dirname, '..', '..', 'web', 'src', 'pages');

  test('plans are asked for where the server keeps them', () => {
    // The page asked /plans, which is the address of a screen and not of the
    // API: a 404 every time, read as "no plans", so every reseller's card
    // said "sells platform plans only" whatever they sold.
    for (const file of readdirSync(pages).filter((f) => f.endsWith('.tsx'))) {
      const text = readFileSync(join(pages, file), 'utf8');
      assert.doesNotMatch(text, /api(<[^>]*>)?\(\s*['"`]\/plans['"`?]/, `${file} fetches /plans, which is not an API route`);
    }
    assert.match(readFileSync(join(pages, 'ResellerHome.tsx'), 'utf8'), /queryKey: \['plans'\], queryFn: \(\) => api<any\[\]>\('\/billing\/plans'\)/);
  });
});


describe('entering a reseller does not keep a list fetched from outside it', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const source = readFileSync(join(import.meta.dirname, '..', '..', 'web', 'src', 'lib', 'reseller.tsx'), 'utf8');

  test('requests still on their way are thrown away before everything is asked again', () => {
    // A reseller's page asks for the accounts as it appears and enters the
    // reseller a moment later. Asking again does not replace a first request
    // that has not come back: the cache waits for it, and keeps what it
    // brings -- every reseller's accounts, shown inside one reseller under
    // its name, for as long as the answer counted as fresh. Seen as an
    // Accounts list of eight inside a reseller with three, and "Tenant not
    // found" on saving any of the other five.
    assert.match(source, /queryClient\.cancelQueries\(\)\.then\(\(\) => queryClient\.invalidateQueries\(\)\)/);
    // And both the way in and the way out go through it.
    const body = source.slice(source.indexOf('const enter ='), source.indexOf('const value ='));
    assert.equal(body.split('refetchAll();').length - 1, 2);
    assert.doesNotMatch(source, /const refetchAll = \(\) => queryClient\.invalidateQueries\(\);/);
  });
});
