import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { ENCRYPTED_COLUMNS, proveKey } from '../../scripts/lib/backup.mjs';
import { sameNumbers } from './helpers/same-numbers.js';

/**
 * What the staff directory keeps of a person beyond their name and address,
 * and what it put aside for their return, are encrypted at rest. Their only
 * writer encrypts them; the start-up sweep encrypts one left in the clear all
 * the same, the directory reads it back either way, and a restore proves its
 * key on them when they are all a database has that is encrypted.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'directory-at-rest-'));
const KEY = crypto.randomBytes(32);
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'voicemail'), FAX_DIR: path.join(dir, 'fax'),
  SECRET_KEY: KEY.toString('hex'), CDR_BACKFILL_FILE: 'off', ASTERISK_DRIVER: 'mock', AUDIT_LOG_FILE: 'off', MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'mail'),
});
const { db, migrate } = await import('../src/db/index.js');
const directory = await import('../src/services/directory.js');
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('a person’s attributes and what was put aside are encrypted at start-up, read back, and prove a restore’s key', () => {
  migrate();
  sameNumbers(db, { accounts: [1] });
  // Written in the clear, as a writer that forgot would.
  db.prepare(
    `INSERT INTO scim_people (tenant_id, public_id, user_name, attributes, held, state)
     VALUES (1, 'p-at-rest', 'kim@same-1.example.com', ?, ?, 'listed')`,
  ).run(JSON.stringify({ employeeNumber: 'E-4417', department: 'Night desk' }), JSON.stringify({ plan_id: 3, lines: [7] }));
  migrate();
  const row = db.prepare("SELECT * FROM scim_people WHERE public_id = 'p-at-rest'").get();
  assert.match(row.attributes, /^enc:v1:/);
  assert.match(row.held, /^enc:v1:/);
  assert.doesNotMatch(row.attributes + row.held, /E-4417|Night desk|plan_id/);
  const shown = directory.personResource({ ...row, email: row.user_name }, 'https://portal.example.com/scim/v2');
  assert.equal(shown['urn:ietf:params:scim:schemas:extension:enterprise:2.0:User']?.employeeNumber, 'E-4417');

  // A copy where nothing else is encrypted: the restore proves its key on these.
  const copy = path.join(dir, 'copy.db');
  db.prepare('VACUUM INTO ?').run(copy);
  const restored = new Database(copy);
  try {
    for (const [table, column] of ENCRYPTED_COLUMNS.filter(([t]) => t !== 'scim_people')) {
      try {
        restored.prepare(`UPDATE ${table} SET ${column} = ''`).run();
      } catch {
        // Not a column this database has.
      }
    }
    assert.deepEqual(proveKey(restored, KEY), { state: 'proved', where: 'scim_people.attributes' });
    assert.equal(proveKey(restored, Buffer.alloc(32)).state, 'wrong-key');
  } finally {
    restored.close();
  }
});
