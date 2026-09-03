import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

/**
 * Closing an account, on the carrier's side of the line.
 *
 * The portal's half of a close is a delete and is hard to get wrong. The
 * carrier's half has an order the carrier enforces, and getting it wrong is
 * silent: the account disappears from the portal and something is left running
 * at Telnyx that nobody is looking at any more.
 *
 * Two things have to come off before a connection can go, and they are not the
 * same operation:
 *
 *   released  -- given back to Telnyx. Billing stops. Irreversible.
 *   detached  -- taken off the connection and still owned. Billing continues.
 *
 * Every number wants releasing. A carrier will refuse to release one that is
 * mid-port or inside a bundle -- and a refused number is still attached, so it
 * blocks the connection delete. Detaching is what unblocks it: the number
 * survives on the bill, which somebody has to deal with, but the account's
 * route into the switch closes on schedule instead of never.
 *
 * NUMBER_SIMULATED_UNRELEASABLE is what makes that reachable here. Without it
 * the path is only exercised at a real carrier on a bad day.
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

describe('closing an account at the carrier', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'close-carrier-'));
    const dbPath = path.join(dir, 'test.db');

    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO users (email,name,password_hash,role,reseller_id)
                     VALUES ('r@x.com','R',?,'reseller_admin',1)\`).run(bcrypt.hashSync('test-password-1234', 4));

         // Two accounts, each on its own carrier connection, each holding two
         // numbers. One of Stuck Co's numbers is one the carrier will not give
         // back -- that is the case this file exists for.
         for (const [id, name, slug, conn] of [
           [1,'Clean Co','clean','conn-clean'],
           [2,'Stuck Co','stuck','conn-stuck'],
         ]) {
           db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,telnyx_connection_id)
                       VALUES (?,1,?,?,?,?)\`).run(id, name, slug, slug + '.example.com', conn);
         }
         const did = db.prepare("INSERT INTO dids (reseller_id,tenant_id,e164,status) VALUES (1,?,?,'active')");
         did.run(1, '+13035550100');
         did.run(1, '+13035550101');
         did.run(2, '+13035550200');
         did.run(2, '+13035557777');`,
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
        // The carrier will not release this one, the way it will not release a
        // number that is mid-port.
        NUMBER_SIMULATED_UNRELEASABLE: '5557777',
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
    token = (
      await api('/auth/login', { method: 'POST', body: { email: 'r@x.com', password: 'test-password-1234' } })
    ).body.token;
  });

  after(() => {
    proc?.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('numbers come off the connection before the connection goes', async () => {
    const gone = await api('/tenants/1', { method: 'DELETE', body: { confirm: 'Clean Co' } });
    assert.equal(gone.status, 200);

    assert.deepEqual(
      gone.body.numbers_released.sort(),
      ['+13035550100', '+13035550101'],
      'both numbers should have gone back to the carrier',
    );
    assert.deepEqual(gone.body.numbers_kept, []);
    // Nothing needed detaching: releasing took them off the connection, which
    // is why the connection could then go.
    assert.deepEqual(gone.body.numbers_detached, []);
    assert.deepEqual(gone.body.connections_removed, ['conn-clean']);
    assert.equal(gone.body.connection_deleted, true);
    assert.equal(gone.body.connection_error, null);
  });

  test('a number the carrier will not release is detached, and the connection still goes', async () => {
    // The case that used to leave a connection standing forever. The refusal
    // is real and cannot be argued with; what changed is that it no longer
    // takes the connection down with it.
    const gone = await api('/tenants/2', { method: 'DELETE', body: { confirm: 'Stuck Co' } });
    assert.equal(gone.status, 200);

    assert.deepEqual(gone.body.numbers_released, ['+13035550200']);
    assert.deepEqual(
      gone.body.numbers_kept.map((n) => n.e164),
      ['+13035557777'],
      'the refusal must be reported, not swallowed',
    );

    // The refused number was taken off the connection instead.
    assert.deepEqual(
      gone.body.numbers_detached,
      ['+13035557777'],
      'the number the carrier kept was left attached to the connection',
    );
    assert.deepEqual(gone.body.numbers_stuck, []);

    assert.deepEqual(
      gone.body.connections_removed,
      ['conn-stuck'],
      'the connection was held hostage by a number that could not be released',
    );
    assert.equal(gone.body.connection_deleted, true);
  });

  test('a number kept by the carrier stays in inventory, unrouted', async () => {
    // It is still owned and still being invoiced every month. A row somebody
    // can see is the only thing standing between that and paying for it
    // silently forever.
    const all = (await api('/dids')).body.data;
    const kept = all.find((d) => d.e164 === '+13035557777');
    assert.ok(kept, 'the number the carrier refused to release was deleted from inventory anyway');
    assert.equal(kept.tenant_id, null, 'it should be back in the reseller stock, not on a deleted account');
    assert.equal(kept.destination_type, 'unrouted');

    // Everything released is gone from inventory: a row for a number we have
    // given up can be handed to somebody whose calls will never arrive.
    for (const e164 of ['+13035550100', '+13035550101', '+13035550200']) {
      assert.ok(!all.some((d) => d.e164 === e164), `${e164} was released at the carrier and kept here`);
    }
  });
});
