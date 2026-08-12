import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Configuration must not depend on where the process was started.
 *
 * `import 'dotenv/config'` reads `.env` from the working directory, which
 * silently made the launch command part of the configuration. Started from
 * `server/` the portal was configured; started from the repository root --
 * which is exactly what `WorkingDirectory=/opt/phonesystem/app` with
 * `ExecStart=node server/src/index.js` does -- it found no file, loaded
 * nothing, and ran on defaults.
 *
 * That failure is invisible. The database falls back to a second file, so
 * migrations run and seed into a database nobody is looking at while the real
 * one appears frozen; mail is absent; every provider reads simulated; and the
 * production refusal to boot names a JWT_SECRET that is plainly set in the
 * file.
 */

const SERVER = path.join(import.meta.dirname, '..');

/** Starts the server from `cwd` and returns which database it opened. */
function databaseOpenedFrom(cwd, env) {
  const out = execFileSync(
    process.execPath,
    ['--input-type=module', '-e', `await import(${JSON.stringify(path.join(SERVER, 'src/lib/env.js'))});
      const { DB_PATH } = await import(${JSON.stringify(path.join(SERVER, 'src/db/index.js'))});
      console.log(JSON.stringify({ db: DB_PATH, secret: process.env.JWT_SECRET ?? null }));`],
    { cwd, env: { ...env }, encoding: 'utf8' },
  );
  return JSON.parse(out.trim().split('\n').pop());
}

describe('finding server/.env', () => {
  test('the same file is read from any working directory', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-cwd-'));
    const envFile = path.join(SERVER, '.env');
    const saved = fs.existsSync(envFile) ? fs.readFileSync(envFile) : null;
    try {
      fs.writeFileSync(envFile, `DB_PATH=${path.join(dir, 'chosen.db')}\nJWT_SECRET=${'z'.repeat(48)}\n`);

      // The three that matter: the repository root (systemd), server/ (a
      // shell), and somewhere unrelated (a cron entry with no cwd of its own).
      const clean = { PATH: process.env.PATH, HOME: process.env.HOME };
      const results = [
        databaseOpenedFrom(path.join(SERVER, '..'), clean),
        databaseOpenedFrom(SERVER, clean),
        databaseOpenedFrom(os.tmpdir(), clean),
      ];

      for (const r of results) {
        assert.equal(r.db, path.join(dir, 'chosen.db'), 'a different database, depending on the directory');
        assert.equal(r.secret, 'z'.repeat(48), '.env was not read from this directory');
      }
    } finally {
      if (saved) fs.writeFileSync(envFile, saved);
      else fs.rmSync(envFile, { force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a relative DB_PATH means one file, not one per caller', () => {
    const envFile = path.join(SERVER, '.env');
    const saved = fs.existsSync(envFile) ? fs.readFileSync(envFile) : null;
    try {
      fs.writeFileSync(envFile, 'DB_PATH=./data/relative-check.db\n');
      const clean = { PATH: process.env.PATH, HOME: process.env.HOME };
      const fromRoot = databaseOpenedFrom(path.join(SERVER, '..'), clean).db;
      const fromServer = databaseOpenedFrom(SERVER, clean).db;
      assert.equal(fromRoot, fromServer);
      // And it is under server/, which is what `./data` reads as next to the
      // file that names it.
      assert.equal(fromRoot, path.join(SERVER, 'data', 'relative-check.db'));
    } finally {
      if (saved) fs.writeFileSync(envFile, saved);
      else fs.rmSync(envFile, { force: true });
      fs.rmSync(path.join(SERVER, 'data', 'relative-check.db'), { force: true });
    }
  });
});
