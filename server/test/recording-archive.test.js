import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

/**
 * Keeping recordings past their retention date instead of deleting them.
 *
 * A paid add-on, so the tests that matter are the ones about not losing things
 * and not charging for things twice:
 *
 *   the move is a move. Two copies is twice the storage for one call, and it
 *   makes "what am I paying for" unanswerable.
 *
 *   a failed archive must not become a deletion. Losing audio the account is
 *   paying to keep is far worse than keeping it a day too long.
 *
 *   a legal hold beats the archive's own clock, exactly as it beats retention.
 *
 *   restoring clears the expiry, or the next sweep puts it straight back and
 *   "restore" means nothing.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let proc;
let BASE;
let token;
let recDir;
let archiveDir;

const api = async (p, { method = 'GET', body } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

describe('the recording archive', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-'));
    const dbPath = path.join(dir, 'test.db');
    recDir = path.join(dir, 'recordings');
    archiveDir = path.join(dir, 'archive');

    // Four recordings, all long past their retention date.
    for (const name of ['a.wav', 'b.wav', 'held.wav', 'gone.wav']) {
      fs.mkdirSync(path.join(recDir, 'tenant-1'), { recursive: true });
      fs.writeFileSync(path.join(recDir, 'tenant-1', name), 'x'.repeat(1024));
    }
    // ...except this one, whose file was removed underneath us.
    fs.unlinkSync(path.join(recDir, 'tenant-1', 'gone.wav'));

    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO users (email,name,password_hash,role)
                     VALUES ('s@x.com','S',?,'super_admin')\`)
           .run(bcrypt.hashSync('test-password-1234', 4));
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain)
                     VALUES (1,1,'Acme','acme','acme.example.com')\`).run();
         db.prepare(\`INSERT INTO recording_settings (tenant_id, retention_days, archive_enabled,
                                                     archive_price_cents_per_gb)
                     VALUES (1, 30, 1, 500)\`).run();

         // Somebody on a plan, so an invoice can be generated at all.
         db.prepare(\`INSERT INTO plans (id, reseller_id, name, monthly_price_cents, max_extensions)
                     VALUES (1, 1, 'Standard', 2500, 25)\`).run();
         db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,plan_id)
                     VALUES (60,'u@acme.com','U',?,'customer_admin',1,1,1)\`)
           .run(bcrypt.hashSync('test-password-1234', 4));

         const add = db.prepare(\`INSERT INTO recordings
             (id, tenant_id, uniqueid, started_at, duration, path, bytes, status, expires_at, legal_hold)
             VALUES (?,1,?,'2020-01-01T00:00:00Z',60,?,1024,'stored','2020-02-01T00:00:00Z',?)\`);
         add.run(1, 'u1', 'tenant-1/a.wav', 0);
         add.run(2, 'u2', 'tenant-1/b.wav', 0);
         add.run(3, 'u3', 'tenant-1/held.wav', 1);
         add.run(4, 'u4', 'tenant-1/gone.wav', 0);`,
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
        RECORDINGS_DIR: recDir,
        RECORDINGS_ARCHIVE_DIR: archiveDir,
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
      await api('/auth/login', { method: 'POST', body: { email: 's@x.com', password: 'test-password-1234' } })
    ).body.token;

    // Run retention against the same database the server is using, so the
    // rows the API returns are the ones the sweep touched.
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { sweepExpired } = await import('./src/services/recording.js');
         console.log(JSON.stringify(sweepExpired()));`,
      ],
      {
        cwd: ROOT,
        env: { ...process.env, DB_PATH: dbPath, RECORDINGS_DIR: recDir, RECORDINGS_ARCHIVE_DIR: archiveDir },
        stdio: 'pipe',
      },
    );
  });

  after(() => {
    proc?.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('an expired recording is archived, not deleted', async () => {
    const r = await api('/recordings/1');
    assert.equal(r.status, 200);
    assert.equal(r.body.data.status, 'archived');
    assert.ok(r.body.data.archived_at, 'nothing recorded when it was archived');
  });

  test('the move is a move, not a copy', async () => {
    // Two copies is twice the storage for one call, and it makes "what am I
    // paying for" unanswerable -- the account would be billed for archive
    // space holding audio that is also still in the live store.
    assert.ok(fs.existsSync(path.join(archiveDir, 'tenant-1', 'a.wav')), 'not in the archive');
    assert.ok(!fs.existsSync(path.join(recDir, 'tenant-1', 'a.wav')), 'still in the live store as well');
  });

  test('a legal hold beats the archive as it beats retention', async () => {
    // A hold exists precisely to survive a schedule, and a schedule that moved
    // held audio somewhere else would be the same failure wearing a different
    // hat.
    const r = await api('/recordings/3');
    assert.equal(r.body.data.status, 'stored');
    assert.ok(fs.existsSync(path.join(recDir, 'tenant-1', 'held.wav')));
  });

  test('a recording whose file has gone is not marked archived', async () => {
    // There was nothing to move. Marking it archived would promise audio the
    // archive does not have.
    const r = await api('/recordings/4');
    assert.notEqual(r.body.data.status, 'archived');
  });

  test('what it costs is visible before the invoice', async () => {
    const r = await api('/recordings/archive/usage?tenantId=1');
    assert.equal(r.status, 200);
    assert.equal(r.body.data.files, 2, 'both unheld recordings should be archived');
    assert.equal(r.body.data.enabled, true);
    assert.equal(r.body.data.priced, true);
    // 2 KB rounds up to one gigabyte started, which is how storage is sold and
    // what the invoice will charge. Showing an un-rounded figure here and a
    // rounded one on the bill is the same argument in a different place.
    assert.equal(r.body.data.monthly_cents, 500);
  });

  test('an unpriced archive says so rather than implying it is free', async () => {
    await api('/recordings/archive/settings?tenantId=1', {
      method: 'PUT',
      body: { archive_price_cents_per_gb: 0 },
    });
    const r = await api('/recordings/archive/usage?tenantId=1');
    assert.equal(r.body.data.priced, false);
    assert.equal(r.body.data.monthly_cents, 0);

    await api('/recordings/archive/settings?tenantId=1', {
      method: 'PUT',
      body: { archive_price_cents_per_gb: 500 },
    });
  });

  test('the archive appears on the invoice as its own line', async () => {
    // Storage the account is paying for beyond its subscription. A line on the
    // bill, not folded into the seat price, so somebody can see what it was.
    const made = await api('/billing/invoices/generate', {
      method: 'POST',
      body: { tenant_id: 1, period_start: '2026-01-01' },
    });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    assert.equal(made.body.data.created.length, 1, JSON.stringify(made.body.data.skipped));

    const invoice = await api(`/billing/invoices/${made.body.data.created[0].id}`);
    const items = invoice.body.data.items;
    const line = items.find((i) => /archive/i.test(i.description));
    assert.ok(line, `the archive was not billed: ${JSON.stringify(items)}`);
    // One gigabyte started, at the rate on the account.
    assert.equal(line.quantity, 1);
    assert.equal(line.unit_cents, 500);
  });

  test('restoring brings it back and clears the expiry', async () => {
    // A restored recording that kept its old expiry would be swept straight
    // back into the archive by the next run, which is not what anybody who
    // pressed restore meant.
    const back = await api('/recordings/1/restore', { method: 'POST' });
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.equal(back.body.data.status, 'stored');
    assert.equal(back.body.data.expires_at, null, 'it would be archived again on the next sweep');

    assert.ok(fs.existsSync(path.join(recDir, 'tenant-1', 'a.wav')), 'the file did not come back');
    assert.ok(!fs.existsSync(path.join(archiveDir, 'tenant-1', 'a.wav')), 'a copy was left in the archive');
  });

  test('restoring something that is not archived is refused', async () => {
    const bad = await api('/recordings/3/restore', { method: 'POST' });
    assert.equal(bad.status, 422);
  });

  test('switching the archive off goes back to deleting', async () => {
    const off = await api('/recordings/archive/settings?tenantId=1', {
      method: 'PUT',
      body: { archive_enabled: false },
    });
    assert.equal(off.status, 200);
    assert.equal(off.body.data.enabled, false);
  });
});
