import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * An install from an earlier release has to start.
 *
 * Every other test builds its database fresh, and on a fresh database
 * schema.sql creates each table with every column it has today. A running
 * install is the other case: its tables already exist, so schema.sql's
 * CREATE TABLE IF NOT EXISTS does nothing, and a column added since arrives
 * only when migrate() reaches ADDED_COLUMNS -- after schema.sql has run.
 *
 * So an index in schema.sql that names an added column fails on every
 * existing install, before a single request is served. That shipped once,
 * on call_quality.group_id: the whole suite passed and the production portal
 * refused to start with "no such column: group_id".
 */

const ROOT = path.join(import.meta.dirname, '..');

const run = (script, dbPath) =>
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    env: { ...process.env, DB_PATH: dbPath },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

describe('upgrading an existing install', () => {
  test('no index in schema.sql names a column that a migration adds', () => {
    // The rule, checked on the text, so it fails here rather than on
    // somebody's server. An index on an added column belongs in migrate(),
    // after the ALTERs, beside the others that are already there.
    //
    // Read in a child with a throwaway database: importing the module opens
    // whatever DB_PATH names, and this test has no business near a real one.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-columns-'));
    let ADDED_COLUMNS;
    try {
      const out = run(
        `const { ADDED_COLUMNS } = await import('./src/db/index.js');
         process.stdout.write('@@' + JSON.stringify(ADDED_COLUMNS));`,
        path.join(dir, 'x.db'),
      );
      ADDED_COLUMNS = JSON.parse(out.slice(out.indexOf('@@') + 2));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    const sql = fs.readFileSync(path.join(ROOT, 'src/db/schema.sql'), 'utf8').replace(/--[^\n]*/g, '');
    const added = new Set(ADDED_COLUMNS.map(([table, column]) => `${table}.${column}`));

    const re = /CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+(\w+)\s+ON\s+(\w+)\s*\(([^)]*)\)(?:\s+WHERE\s+([^;]*))?/gi;
    const conflicts = [];
    let seen = 0;
    for (let m = re.exec(sql); m; m = re.exec(sql)) {
      seen++;
      const [, name, table, columns, where] = m;
      const used = [
        ...columns.split(',').map((c) => c.trim().split(/\s+/)[0]),
        ...(where ? where.match(/[a-z_]+/gi) : []),
      ];
      for (const column of used) {
        if (added.has(`${table}.${column}`)) conflicts.push(`${name} on ${table}.${column}`);
      }
    }
    assert.ok(seen > 20, `the pattern found only ${seen} indexes; it has stopped reading schema.sql`);
    assert.deepEqual(conflicts, [], 'move these into migrate(), after the ADDED_COLUMNS loop');
  });

  test('a call quality table from before the paging record migrates, keeps its rows, and gains the index', () => {
    // The exact shape the production database had when the portal would not
    // start: call_quality as it was one release ago, with a row in it.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-upgrade-'));
    const dbPath = path.join(dir, 'old.db');
    try {
      run(
        `const Database = (await import('better-sqlite3')).default;
         const db = new Database(process.env.DB_PATH);
         db.exec(\`CREATE TABLE call_quality (
           id          INTEGER PRIMARY KEY AUTOINCREMENT,
           tenant_id   INTEGER,
           uniqueid    TEXT    NOT NULL DEFAULT '',
           linkedid    TEXT    NOT NULL DEFAULT '',
           channel     TEXT    NOT NULL DEFAULT '',
           endpoint    TEXT    NOT NULL DEFAULT '',
           direction   TEXT    NOT NULL DEFAULT '',
           rx_jitter   REAL,
           tx_jitter   REAL,
           rx_lost     INTEGER,
           tx_lost     INTEGER,
           rx_count    INTEGER,
           tx_count    INTEGER,
           rtt         REAL,
           mos         REAL,
           mos_derived INTEGER NOT NULL DEFAULT 0,
           created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
         )\`);
         db.prepare("INSERT INTO call_quality (endpoint, direction, rx_count, tx_count, mos) VALUES ('acme-1001','inbound',100,100,4.2)").run();
         db.close();`,
        dbPath,
      );

      // Twice: the second start is every restart after the upgrade.
      const check = `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         migrate();
         const cols = db.prepare('PRAGMA table_info(call_quality)').all().map((c) => c.name);
         const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'call_quality'").all().map((r) => r.name);
         const rows = db.prepare('SELECT endpoint, mos, group_id, rtp_dest FROM call_quality').all();
         process.stdout.write('@@' + JSON.stringify({ cols, idx, rows }));`;
      let out;
      try {
        out = run(check, dbPath);
      } catch (err) {
        assert.fail(`an install from before the paging record did not start:\n${err.stderr || err.message}`);
      }
      const { cols, idx, rows } = JSON.parse(out.slice(out.indexOf('@@') + 2));

      for (const column of ['group_id', 'rtp_dest', 'sip_remote', 'secure']) {
        assert.ok(cols.includes(column), `${column} was not added`);
      }
      assert.ok(idx.includes('idx_call_quality_group'), 'the group index was not created after its column');
      // The row that was there is still there, with the new columns at their defaults.
      assert.deepEqual(rows, [{ endpoint: 'acme-1001', mos: 4.2, group_id: null, rtp_dest: '' }]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
