import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

/**
 * The wholesale deck over HTTP.
 *
 * There is one deck and every account is priced from it, so the routes that
 * created, deleted and swapped decks are gone -- along with the two ways they
 * silently made calls free: an empty deck put in effect matches no prefix and
 * costs every call zero, and deleting the last deck pricing an account left
 * defaultDeckFor() returning nothing at all. Neither was an exception. Both
 * were discovered on an invoice.
 *
 * What is asserted here is what replaced them: the deck is always there, it is
 * the same deck for every account, a retired deck cannot be edited into
 * looking live again, and the per-state tax that now separates two accounts is
 * reported rather than left to be found.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let DB_PATH;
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

const decks = async () => (await api('/platform/rate-decks')).body.data;
const byName = async (name) => (await decks()).find((d) => d.name === name);

describe('managing rate decks', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-routes-'));
    const dbPath = path.join(dir, 'd.db');
    DB_PATH = dbPath;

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
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'Northwind','nw')").run();
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
         const deck = db.prepare("INSERT INTO rate_decks (owner_type,owner_id,name,active) VALUES ('platform',NULL,'Wholesale',1)").run();
         db.prepare("INSERT INTO rates (deck_id,prefix,millicents_per_min) VALUES (?, '1', 900)").run(deck.lastInsertRowid);`,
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
        // Blank rather than 'false': 'false' marks this a production
        // deployment, and preflight then refuses to boot over settings that
        // have nothing to do with rate decks.
        DEMO_MODE: '',
        SKIP_WEB_BUILD: '1',
        // Not a test about the second factor. Enrolment is required platform-wide
        // by default now, and it would hold every sign-in below at the enrol
        // step -- see mfaRequirement() in middleware/auth.js.
        MFA_REQUIRED: 'false',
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
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('there is one deck, and it is the same deck for every account', async () => {
    const res = await api('/platform/rate-decks');
    assert.equal(res.status, 200);
    assert.equal(res.body.data.name, 'Wholesale');
    assert.equal(res.body.data.wholesale, true);
    assert.equal(res.body.data.editable, true);
    // Every account on the platform, because that is what the deck is now.
    assert.equal(res.body.data.tenant_count, 1);
    assert.deepEqual(res.body.retired, []);
  });

  test('a deck cannot be created, and there is nothing to put in effect', async () => {
    // The routes are gone rather than guarded. A guard is something somebody
    // argues their way past; a missing route is not.
    assert.equal((await api('/platform/rate-decks', { method: 'POST', body: { name: 'Second' } })).status, 404);
    const deck = (await api('/platform/rate-decks')).body.data;
    assert.equal((await api(`/platform/rate-decks/${deck.id}/activate`, { method: 'POST' })).status, 404);
    assert.equal((await api(`/platform/rate-decks/${deck.id}`, { method: 'DELETE' })).status, 404);
  });

  test('rates go in and come back out', async () => {
    const deck = (await api('/platform/rate-decks')).body.data;
    const res = await api(`/platform/rate-decks/${deck.id}/rates`, {
      method: 'POST',
      body: { prefix: '44', description: 'United Kingdom', millicents_per_min: 1400 },
    });
    assert.equal(res.status, 201);
    const rates = (await api(`/platform/rate-decks/${deck.id}/rates`)).body.data;
    assert.deepEqual(rates.map((r) => r.prefix).sort(), ['1', '44']);
    assert.equal((await api('/platform/rate-decks')).body.data.rate_count, 2);
  });

  test('the deck can be renamed without touching its rates', async () => {
    const deck = (await api('/platform/rate-decks')).body.data;
    const res = await api(`/platform/rate-decks/${deck.id}`, {
      method: 'PUT',
      body: { name: 'Wholesale US/CA 2027' },
    });
    assert.equal(res.status, 200);
    const after = (await api('/platform/rate-decks')).body.data;
    assert.equal(after.name, 'Wholesale US/CA 2027');
    assert.equal(after.rate_count, deck.rate_count);
  });

  test('a retired deck is listed as retired, and refuses edits', async () => {
    // A deployment upgraded from the per-owner arrangement still has these
    // rows. Editing rates that price nobody is work that quietly does
    // nothing, which is the failure this whole change is about.
    const id = await addRetiredDeck();
    const listed = (await api('/platform/rate-decks')).body;
    assert.deepEqual(listed.retired.map((d) => d.name), ['Northwind retail']);
    assert.equal(listed.retired[0].tenant_count, 0);
    assert.equal(listed.retired[0].editable, false);

    const res = await api(`/platform/rate-decks/${id}/rates`, {
      method: 'POST',
      body: { prefix: '1', millicents_per_min: 2000 },
    });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /retired deck/);
    assert.match(res.body.error, /prices no accounts/);
  });

  test('the tax riding on wholesale is reported by state, including the accounts with none', async () => {
    // Acme has no billing state, so its calls carry no state tax at all --
    // understated, and indistinguishable from a correct number anywhere else
    // in the portal unless something says so.
    const res = await api('/platform/call-tax');
    assert.equal(res.status, 200);
    const none = res.body.data.find((r) => !r.state);
    assert.ok(none, 'an account with no billing state should be reported');
    assert.equal(none.accounts, 1);
    assert.equal(none.tax_pct, 0);
    assert.equal(none.known, false);
  });

  test('setting the billing state resolves the rate onto the account', async () => {
    const res = await api('/tenants/1', { method: 'PATCH', body: { billing_state: 'OH' } });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.billing_state, 'OH');
    assert.equal(res.body.tax.state, 'OH');
    assert.equal(res.body.tax.known, true);
    assert.ok(res.body.tax.tax_pct > 0);
    // And the snapshot is on the row, not looked up each time a call lands.
    assert.equal(res.body.data.tax_state, 'OH');
    assert.equal(res.body.data.tax_pct, res.body.tax.tax_pct);

    const tax = (await api('/platform/call-tax')).body.data;
    assert.deepEqual(tax.map((r) => r.state), ['OH']);
    assert.equal(tax[0].accounts, 1);
  });
});

/** A deck from the per-owner arrangement, inserted the way an upgrade leaves one. */
async function addRetiredDeck() {
  const res = await api('/platform/rate-decks');
  const wholesaleId = res.body.data.id;
  // Written straight to the database: the portal has no route that makes one
  // any more, which is the point.
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const { db } = await import('./src/db/index.js');
       db.prepare("INSERT INTO rate_decks (owner_type,owner_id,name,active) VALUES ('reseller',1,'Northwind retail',0)").run();`,
    ],
    { cwd: ROOT, env: { ...process.env, DB_PATH: DB_PATH }, stdio: 'pipe' },
  );
  const after = (await api('/platform/rate-decks')).body;
  assert.equal(after.data.id, wholesaleId, 'the wholesale deck should not have moved');
  return after.retired[0].id;
}
