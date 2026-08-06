import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DB_PATH = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : path.join(__dirname, '..', '..', 'data', 'phonesystem.db');

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

export const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

/**
 * Columns added to a table after it first shipped.
 *
 * schema.sql is all CREATE TABLE IF NOT EXISTS, which is a no-op on a
 * database that already has the table -- so editing a CREATE TABLE does
 * nothing for existing installs. Each later column needs an explicit ALTER.
 */
const ADDED_COLUMNS = [
  // Ownership of a line. Before this, extensions carried a person's name but
  // nothing recorded which login they belonged to.
  ['extensions', 'user_id', 'INTEGER REFERENCES users(id) ON DELETE SET NULL'],
];

/** Apply schema.sql, then any post-hoc column additions. Idempotent. */
export function migrate() {
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  db.exec(sql);

  for (const [table, column, definition] of ADDED_COLUMNS) {
    const exists = db
      .prepare(`SELECT count(*) AS n FROM pragma_table_info(?) WHERE name = ?`)
      .get(table, column).n;
    if (!exists) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      console.log(`[db] added ${table}.${column}`);
    }
  }

  // Indexes on late-added columns; must run after the ALTERs above, which is
  // why they are not in schema.sql.
  db.exec('CREATE INDEX IF NOT EXISTS idx_ext_user ON extensions(user_id)');
}

export function isEmpty() {
  const row = db
    .prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='users'`)
    .get();
  if (!row.n) return true;
  return db.prepare('SELECT count(*) AS n FROM users').get().n === 0;
}

export { DB_PATH };
