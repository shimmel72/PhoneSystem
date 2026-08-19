import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

/**
 * What a platform administrator may do to a rate deck.
 *
 * Nothing, until this. There were routes for the rates *inside* a deck and
 * none for the deck itself: no create, no rename, no delete. Every deck on
 * every deployment came from the seed, and the page offered "Add rate" on a
 * list of decks nobody could add to.
 *
 * The permission was never the problem -- a super admin passed every check
 * already -- so what is asserted here is mostly the guards on the two actions
 * that can silently make calls free:
 *
 *   putting an empty deck in effect, which matches no prefix, so rateCall()
 *   returns a cost of zero on live traffic; and
 *
 *   deleting the last deck that prices an account, which leaves
 *   defaultDeckFor() returning nothing at all -- not an exception, just no
 *   rate, discovered on an invoice.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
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

  test('a platform administrator can make a deck', async () => {
    const res = await api('/platform/rate-decks', { method: 'POST', body: { name: 'Wholesale 2027' } });
    assert.equal(res.status, 201);
    assert.equal(res.body.data.owner_type, 'platform');
  });

  test('a new deck is a draft, because it is created empty', async () => {
    // An empty deck in effect matches no prefix, so every call rates at zero.
    // The first sign of that is an invoice.
    assert.equal((await byName('Wholesale 2027')).active, 0);
    assert.equal((await byName('Wholesale')).active, 1, 'the deck in use was displaced');
  });

  test('an empty deck cannot be put in effect', async () => {
    const deck = await byName('Wholesale 2027');
    const res = await api(`/platform/rate-decks/${deck.id}/activate`, { method: 'POST' });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /no rates in it/);
    assert.match(res.body.error, /every call at zero/);
  });

  test('with rates in it, it takes over and the old one stands down', async () => {
    const deck = await byName('Wholesale 2027');
    await api(`/platform/rate-decks/${deck.id}/rates`, {
      method: 'POST',
      body: { prefix: '1', description: 'US/CA', millicents_per_min: 1200 },
    });
    const res = await api(`/platform/rate-decks/${deck.id}/activate`, { method: 'POST' });
    assert.equal(res.status, 200);
    // Exactly one deck per owner prices calls, so this is a swap.
    assert.equal((await byName('Wholesale 2027')).active, 1);
    assert.equal((await byName('Wholesale')).active, 0);
    assert.equal(res.body.data.accounts, 1, 'it should report whose prices it just changed');
  });

  test('a deck can be renamed without touching its rates', async () => {
    const deck = await byName('Wholesale 2027');
    const res = await api(`/platform/rate-decks/${deck.id}`, {
      method: 'PUT',
      body: { name: 'Wholesale US/CA 2027' },
    });
    assert.equal(res.status, 200);
    const after = await byName('Wholesale US/CA 2027');
    assert.equal(after.rate_count, deck.rate_count);
    assert.equal(after.active, 1);
  });

  test('the list says who owns each deck and how many accounts it prices', async () => {
    // A deck that exists and prices nobody looks identical to one in use
    // until this is on screen -- which is exactly the confusion that being
    // able to add a second deck creates.
    const deck = await byName('Wholesale US/CA 2027');
    assert.equal(deck.owner_name, 'Platform');
    assert.equal(deck.tenant_count, 1);
    assert.equal((await byName('Wholesale')).tenant_count, 0, 'a stood-down deck prices nobody');
  });

  test('a deck nobody is priced against is deleted without ceremony', async () => {
    const spare = await byName('Wholesale');
    const res = await api(`/platform/rate-decks/${spare.id}`, { method: 'DELETE' });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.repriced_accounts, 0);
    assert.equal(await byName('Wholesale'), undefined);
  });

  test('deleting the last deck pricing an account is refused', async () => {
    // Not a tidiness rule. Without it, defaultDeckFor() returns nothing for
    // Acme, rateCall() is never reached, and every call they place is billed
    // at zero -- silently, on live traffic.
    const deck = await byName('Wholesale US/CA 2027');
    const res = await api(`/platform/rate-decks/${deck.id}`, { method: 'DELETE' });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /nothing for them to fall back to/);
    assert.match(res.body.error, /billed at zero/);
    assert.ok(await byName('Wholesale US/CA 2027'), 'the deck was deleted anyway');
  });

  test("deleting a reseller's deck moves their customers onto wholesale, and says so", async () => {
    // Allowed, because the fallback is real and documented -- but it changes
    // what a customer is charged, so the count comes back for the screen to
    // have warned about first.
    const made = await api('/platform/rate-decks', {
      method: 'POST',
      body: { name: 'Northwind retail', owner_type: 'reseller', owner_id: 1 },
    });
    const id = made.body.data.id;
    await api(`/platform/rate-decks/${id}/rates`, {
      method: 'POST',
      body: { prefix: '1', millicents_per_min: 2000 },
    });
    await api(`/platform/rate-decks/${id}/activate`, { method: 'POST' });
    assert.equal((await byName('Northwind retail')).tenant_count, 1);

    const res = await api(`/platform/rate-decks/${id}`, { method: 'DELETE' });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.repriced_accounts, 1);
    // ...and they landed on the platform deck rather than nowhere.
    assert.equal((await byName('Wholesale US/CA 2027')).tenant_count, 1);
  });

  test('a deck aimed at a reseller that does not exist is refused', async () => {
    const res = await api('/platform/rate-decks', {
      method: 'POST',
      body: { name: 'Ghost', owner_type: 'reseller', owner_id: 999 },
    });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /No such reseller/);
  });

  test('a deck with no name is refused', async () => {
    const res = await api('/platform/rate-decks', { method: 'POST', body: { name: '' } });
    assert.equal(res.status, 422);
  });
});
