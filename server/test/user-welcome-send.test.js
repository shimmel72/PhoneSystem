import { test, describe, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Whether the welcome email actually went, and what is written down when it
 * did not.
 *
 * The recording is the part that matters, and the part that would be easy to
 * leave out. An administrator who creates twenty logins against a mail server
 * that is refusing them gets twenty accounts and twenty people who were never
 * told -- and unless the outcome is on the row, nothing distinguishes those
 * from twenty people who were told and have not signed in yet.
 *
 * Its own file rather than the integration suite, because it has to move the
 * mail driver between tests and that is a process-wide setting.
 */
describe('sending the welcome email', () => {
  let db;
  let sendWelcome;
  let outbox;

  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'welcome-'));
    outbox = path.join(dir, 'outbox');
    process.env.DB_PATH = path.join(dir, 'w.db');
    process.env.MAIL_OUTBOX = outbox;
    process.env.MAIL_DRIVER = 'file';

    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    ({ sendWelcome } = await import('../src/services/user-welcome.js'));

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
    db.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')",
    ).run();
  });

  beforeEach(() => {
    process.env.MAIL_DRIVER = 'file';
  });

  let n = 0;
  const addUser = () => {
    n += 1;
    return Number(
      db
        .prepare(
          `INSERT INTO users (email, name, password_hash, role, tenant_id) VALUES (?,?,?,?,1)`,
        )
        .run(`dana${n}@acme.example`, `Dana ${n}`, 'x', 'customer_user').lastInsertRowid,
    );
  };

  const rowFor = (id) =>
    db.prepare('SELECT welcome_status, welcome_error, welcome_at FROM users WHERE id = ?').get(id);

  test('a message written to the outbox is recorded as filed, not sent', async () => {
    // `filed` is not `sent`. The file driver wrote a message to disk and
    // nothing carried it anywhere; saying otherwise makes a demo
    // indistinguishable from a working mail server.
    const id = addUser();
    const result = await sendWelcome(id, { tenant: { id: 1, name: 'Acme' }, invitedBy: 'Sam' });
    assert.equal(result.status, 'filed');

    const row = rowFor(id);
    assert.equal(row.welcome_status, 'filed');
    assert.ok(row.welcome_at, 'when it happened has to be on the row too');
    assert.ok(fs.readdirSync(outbox).length, 'something should have been written');
  });

  test('no mail transport is recorded as skipped, not failed', async () => {
    // A different thing to do about it: nothing was tried, and nothing is
    // wrong with this account. It is the platform that has no mail.
    process.env.MAIL_DRIVER = 'none';
    const id = addUser();
    const result = await sendWelcome(id);
    assert.equal(result.status, 'skipped');
    assert.match(result.error, /No mail transport/);
    assert.equal(rowFor(id).welcome_status, 'skipped');
  });

  test('a refused message is recorded as failed, with what came back', async () => {
    // SMTP pointed at a port nothing is listening on: a real transport error
    // rather than a stubbed one, which is the shape this has to survive.
    process.env.MAIL_DRIVER = 'smtp';
    process.env.SMTP_HOST = '127.0.0.1';
    process.env.SMTP_PORT = '1';
    try {
      const id = addUser();
      const result = await sendWelcome(id);
      assert.equal(result.status, 'failed');
      assert.ok(result.error.length, 'the reason has to survive to whoever reads it');
      assert.equal(rowFor(id).welcome_status, 'failed');
    } finally {
      delete process.env.SMTP_HOST;
      delete process.env.SMTP_PORT;
    }
  });

  test('a resend after the mail server comes back moves the row on', async () => {
    // The case the resend exists for: a batch created while mail was down,
    // and after the fix somebody needs to actually tell those people without
    // deleting and recreating them.
    process.env.MAIL_DRIVER = 'none';
    const id = addUser();
    await sendWelcome(id);
    assert.equal(rowFor(id).welcome_status, 'skipped');

    process.env.MAIL_DRIVER = 'file';
    const again = await sendWelcome(id, { tenant: { id: 1, name: 'Acme' } });
    assert.equal(again.status, 'filed');
    assert.equal(rowFor(id).welcome_status, 'filed');
    assert.equal(rowFor(id).welcome_error, '', 'the old reason must not linger on a row that succeeded');
  });

  test('an account that has since been deleted does not throw', async () => {
    // The creation has already been committed by the time this runs, and a
    // mail courtesy must never be what fails a request.
    const result = await sendWelcome(999_999);
    assert.equal(result.status, 'failed');
    assert.match(result.error, /no longer exists/);
  });
});
