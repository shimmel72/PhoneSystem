import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

/**
 * The demo loader must not be able to delete a real system.
 *
 * It used to empty the recordings, voicemail and fax folders named by the
 * settings whichever database it was pointed at, so building a practice
 * database on a real server would have deleted every customer's voicemail.
 */
const SERVER = path.resolve(import.meta.dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-safety-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

function rig(name, mediaRoot = path.join(dir, name)) {
  const home = path.join(dir, name);
  const env = {
    ...process.env,
    DB_PATH: path.join(home, 'demo.db'),
    JWT_SECRET: 's'.repeat(48),
    RECORDINGS_DIR: path.join(mediaRoot, 'recordings'),
    VOICEMAIL_DIR: path.join(mediaRoot, 'voicemail'),
    FAX_DIR: path.join(mediaRoot, 'faxes'),
  };
  fs.mkdirSync(home, { recursive: true });
  const kept = [];
  for (const d of [env.RECORDINGS_DIR, env.VOICEMAIL_DIR, env.FAX_DIR]) {
    fs.mkdirSync(d, { recursive: true });
    kept.push(path.join(d, 'a-customer.wav'));
    fs.writeFileSync(kept.at(-1), 'real');
  }
  const seed = (...args) =>
    spawnSync(process.execPath, ['src/db/seed.js', ...args], { cwd: SERVER, env, encoding: 'utf8' });
  return { env, kept, seed };
}

describe('the demo loader and real data', () => {
  test('a new practice database leaves the folders in the settings alone, and so does rebuilding it', () => {
    const r = rig('practice', path.join(dir, 'live-media'));
    for (const run of ['first', 'second']) {
      const out = r.seed('--force');
      assert.equal(out.status, 0, out.stderr);
      for (const f of r.kept) assert.equal(fs.readFileSync(f, 'utf8'), 'real', `${f} after the ${run} run`);
    }
  });

  test('nor does one put in the folder of the real database, or above it', () => {
    // The layout server/.env.example ships: the folders beside the database.
    for (const [name, inside] of [['side-by-side', ''], ['above', 'data']]) {
      const r = rig(name, path.join(dir, name, inside));
      const live = new Database(path.join(dir, name, inside, 'phonesystem.db'));
      live.exec('CREATE TABLE t (x)');
      live.close();
      for (const run of ['first', 'second']) {
        const out = r.seed('--force');
        assert.equal(out.status, 0, out.stderr);
        for (const f of r.kept) assert.equal(fs.existsSync(f), true, `${f} is gone after the ${run} run`);
      }
      assert.match(r.seed('--force').stdout, /left the voicemail in .* alone: they may belong to .*phonesystem\.db/);
    }
  });

  test('a demo rebuilt in place still clears the audio kept beside it, and refuses once a real person is in it', () => {
    const r = rig('own');
    assert.equal(r.seed('--force').status, 0);
    const again = r.seed('--force');
    assert.equal(again.status, 0, again.stderr);
    for (const f of r.kept) assert.equal(fs.existsSync(f), false, `${f} should have been cleared`);

    const db = new Database(r.env.DB_PATH);
    db.prepare("UPDATE users SET email = 'owner@example.com' WHERE email = 'super@platform.demo.com'").run();
    db.close();
    for (const d of [r.env.RECORDINGS_DIR, r.env.VOICEMAIL_DIR]) fs.writeFileSync(path.join(d, 'mine.wav'), 'real');
    const refused = r.seed('--force');
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /Nothing was changed/);
    assert.match(refused.stderr, /new, empty folder.*VOICEMAIL_DIR/s);
    const check = new Database(r.env.DB_PATH, { readonly: true });
    assert.equal(check.prepare("SELECT count(*) AS n FROM staff WHERE email = 'owner@example.com'").get().n, 1);
    assert.ok(check.prepare('SELECT count(*) AS n FROM users').get().n > 0, 'the accounts are still there');
    check.close();
    for (const d of [r.env.RECORDINGS_DIR, r.env.VOICEMAIL_DIR]) assert.ok(fs.existsSync(path.join(d, 'mine.wav')));
    assert.equal(r.seed('--force', '--delete-real-accounts').status, 0);
    // The owner's sign-in is gone with the rest, and the demo's is there once.
    const rebuilt = new Database(r.env.DB_PATH, { readonly: true });
    const all = rebuilt.prepare('SELECT email FROM users UNION ALL SELECT email FROM staff').all().map((u) => u.email);
    rebuilt.close();
    assert.equal(all.includes('owner@example.com'), false);
    assert.equal(all.filter((e) => e === 'super@platform.demo.com').length, 1);
  });

  test('a new server whose only sign-in is its administrator is not an empty database', () => {
    const r = rig('new-server');
    const made = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', "import('./src/db/index.js').then(({ migrate }) => migrate())"],
      { cwd: SERVER, env: r.env, encoding: 'utf8' },
    );
    assert.equal(made.status, 0, made.stderr);
    const db = new Database(r.env.DB_PATH);
    db.prepare("INSERT INTO staff (email, name, password_hash, role) VALUES ('owner@example.com', 'Owner', 'x', 'super_admin')").run();
    db.close();
    const plain = r.seed();
    assert.equal(plain.status, 0, plain.stderr);
    assert.match(plain.stdout, /already exist/);
    assert.equal(r.seed('--force').status, 1);
    const check = new Database(r.env.DB_PATH, { readonly: true });
    assert.equal(check.prepare('SELECT count(*) AS n FROM tenants').get().n, 0, 'no demo accounts were added');
    check.close();
  });
});
