import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

/**
 * Numbers handed back when the thing they rang is deleted.
 *
 * A DID's destination is polymorphic -- a type and an id, with no foreign key
 * that could cascade -- so every delete path has to release its numbers by
 * hand, and one that forgets leaves a number pointing at a row that is not
 * there. The caller hears the not-in-service prompt and the Phone numbers page
 * shows the number routed and healthy, so the one screen that could explain it
 * says everything is fine.
 *
 * Two paths were forgetting, and both are about a *second* thing going with
 * the first:
 *
 *   - deleting a line cascades its mailbox away (voicemail_boxes.extension_id
 *     is ON DELETE CASCADE), and a number pointed straight at that mailbox --
 *     a department box, an out-of-hours number -- was left dangling.
 *   - deleting a fax line unrouted the one number the line recorded as its
 *     own, and missed any other pointed at the same line.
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

const didFor = async (e164) => (await api('/dids')).body.data.find((d) => d.e164 === e164);

describe('numbers whose destination is deleted', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orphaned-numbers-'));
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
                     VALUES ('r@x.com','R',?,'reseller_admin',1)\`)
           .run(bcrypt.hashSync('test-password-1234', 4));
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain)
                     VALUES (1,1,'Acme','acme','acme.example.com')\`).run();

         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (11,1,'1001','Reception')").run();
         // Its mailbox, which the cascade will take when the line goes.
         db.prepare(\`INSERT INTO voicemail_boxes (id,tenant_id,extension_id,mailbox,name)
                     VALUES (30,1,11,'1001','Reception')\`).run();

         // The extension behind the fax adapter.
         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (12,1,'1002','Fax')").run();

         // Numbers before the fax line: fax_lines.did_id is a foreign key into
         // dids, so the line cannot name a number that does not exist yet.
         const did = db.prepare(\`INSERT INTO dids
             (id,reseller_id,tenant_id,e164,status,destination_type,destination_id)
             VALUES (?,1,1,?,'active',?,?)\`);
         did.run(1, '+13035550001', 'extension', 11);  // rings the line
         did.run(2, '+13035550002', 'voicemail', 30);  // rings its mailbox directly
         did.run(3, '+13035550003', 'fax', 40);        // the line's own number
         did.run(4, '+13035550004', 'fax', 40);        // a second number on the same line

         db.prepare(\`INSERT INTO fax_lines (id,tenant_id,extension_id,did_id,name,mode)
                     VALUES (40,1,12,3,'Front office fax','ata')\`).run();`,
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

  test('the fixture survives the boot sweep', async () => {
    // Everything here points at something that exists, so the sweep must leave
    // all of it alone. Without this the tests below could pass because the
    // sweep unrouted the lot, which would prove nothing about the delete paths.
    for (const e164 of ['+13035550001', '+13035550002', '+13035550003', '+13035550004']) {
      const d = await didFor(e164);
      assert.notEqual(d.destination_type, 'unrouted', `${e164} was swept at boot and should not have been`);
    }
  });

  test('deleting a line releases the number pointed at its mailbox', async () => {
    const gone = await api('/extensions/11', { method: 'DELETE' });
    assert.equal(gone.status, 200);

    // The obvious one, which always worked.
    const direct = await didFor('+13035550001');
    assert.equal(direct.destination_type, 'unrouted');
    assert.equal(direct.destination_id, null);

    // The one that did not. Nothing in this delete mentions mailboxes -- the
    // foreign key takes it -- so the number pointed at it was left ringing an
    // id that no longer existed.
    const toMailbox = await didFor('+13035550002');
    assert.equal(toMailbox.destination_type, 'unrouted', 'the mailbox went and its number was left dangling');
    assert.equal(toMailbox.destination_id, null);
  });

  test('deleting a fax line releases every number on it, not just its own', async () => {
    const gone = await api('/resources/fax/40', { method: 'DELETE' });
    assert.equal(gone.status, 200);

    const own = await didFor('+13035550003');
    assert.equal(own.destination_type, 'unrouted');

    // The second number was not in fax_lines.did_id, which is all the delete
    // used to look at.
    const second = await didFor('+13035550004');
    assert.equal(second.destination_type, 'unrouted', 'a second number on the same fax line was left dangling');
    assert.equal(second.destination_id, null);
  });

  test('a released number stays in inventory, on its account', async () => {
    // Released, never deleted. The number is an asset the account pays for and
    // may have advertised for years; what went is the thing that answered it.
    const all = (await api('/dids')).body.data;
    assert.equal(all.length, 4, 'a number was deleted along with its destination');
    for (const d of all) assert.equal(d.tenant_id, 1, 'a released number left its account');
  });
});
