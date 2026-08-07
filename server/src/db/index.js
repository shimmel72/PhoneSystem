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
  // Subscriptions moved from the account to the person holding it.
  ['users', 'plan_id', 'INTEGER REFERENCES plans(id) ON DELETE SET NULL'],
  // What the reseller pays the platform for one user on this plan.
  ['plans', 'wholesale_price_cents', 'INTEGER NOT NULL DEFAULT 0'],
  // Which earning model the reseller is on.
  ['resellers', 'reseller_plan_id', 'INTEGER REFERENCES reseller_plans(id) ON DELETE SET NULL'],
  // Kari's Law: who on site is told when someone dials 911.
  ['tenants', 'emergency_notify', "TEXT NOT NULL DEFAULT ''"],
];

/**
 * Columns a table has stopped carrying. Same problem in reverse: editing the
 * CREATE TABLE removes them for new databases only.
 *
 * These four priced a subscription per-extension, per-DID and per-minute. A
 * plan is now one all-inclusive price per user, so nothing reads them and
 * leaving them would invite code that starts to again.
 */
const REMOVED_COLUMNS = [
  ['plans', 'extension_price_cents'],
  ['plans', 'did_price_cents'],
  ['plans', 'included_minutes'],
  ['plans', 'overage_cents_per_min'],
];

/** Apply schema.sql, then any post-hoc column changes. Idempotent. */
export function migrate() {
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  db.exec(sql);

  const added = new Set();
  for (const [table, column, definition] of ADDED_COLUMNS) {
    if (hasColumn(table, column)) continue;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    added.add(`${table}.${column}`);
    console.log(`[db] added ${table}.${column}`);
  }

  // Subscriptions used to sit on the account. Moving them to the person means
  // an existing install would otherwise wake up with nobody subscribed and
  // nothing to invoice, so carry each account's plan onto its logins once, at
  // the moment the column appears.
  if (added.has('users.plan_id')) {
    const { changes } = db
      .prepare(
        `UPDATE users
            SET plan_id = (SELECT t.plan_id FROM tenants t WHERE t.id = users.tenant_id)
          WHERE tenant_id IS NOT NULL AND plan_id IS NULL`,
      )
      .run();
    if (changes) console.log(`[db] subscribed ${changes} existing user(s) to their account's plan`);
  }

  for (const [table, column] of REMOVED_COLUMNS) {
    if (!hasColumn(table, column)) continue;
    db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    console.log(`[db] dropped ${table}.${column}`);
  }

  // Indexes on late-added columns; must run after the ALTERs above, which is
  // why they are not in schema.sql.
  db.exec('CREATE INDEX IF NOT EXISTS idx_ext_user ON extensions(user_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_users_plan ON users(plan_id)');
}

function hasColumn(table, column) {
  return (
    db.prepare(`SELECT count(*) AS n FROM pragma_table_info(?) WHERE name = ?`).get(table, column).n >
    0
  );
}

export function isEmpty() {
  const row = db
    .prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='users'`)
    .get();
  if (!row.n) return true;
  return db.prepare('SELECT count(*) AS n FROM users').get().n === 0;
}

export { DB_PATH };
