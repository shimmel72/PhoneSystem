import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The demo tells the same story on any date.
 *
 * Recordings are drawn from a few days of generated call history. That window
 * used to be measured from the wall clock, and a weekend generates about a
 * tenth of a weekday's traffic -- so a window ending on a Sunday held few
 * eligible calls, and whether a given person appeared among them was luck. A
 * plain user had recordings on a Wednesday and none on a Thursday, which made
 * the demo inconsistent and failed the tests for what a plain user may see on
 * dates when nobody had changed anything. A suite that goes red by the
 * calendar is one people learn to ignore.
 *
 * The window is anchored to the newest call instead, every line that records
 * gets covered before extras are added, and a line with nothing in the window
 * reaches further back for one call. This checks the property across dates
 * rather than trusting the one the suite happens to run on.
 */

const SERVER = path.join(import.meta.dirname, '..');
let dir;

/** Seeds with the clock frozen at `date`, and returns what it produced. */
function seedAt(date) {
  const dbPath = path.join(dir, `${date}.db`);
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const target = new Date(${JSON.stringify(date)}).getTime();
       const RealDate = Date;
       globalThis.Date = class extends RealDate {
         constructor(...a) { return a.length ? new RealDate(...a) : new RealDate(target); }
         static now() { return target; }
       };
       globalThis.Date.UTC = RealDate.UTC;
       globalThis.Date.parse = RealDate.parse;
       await import(${JSON.stringify(path.join(SERVER, 'src/db/seed.js'))});`,
    ],
    { cwd: SERVER, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
  );

  const out = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const { db } = await import(${JSON.stringify(path.join(SERVER, 'src/db/index.js'))});
       const u = db.prepare("SELECT id, tenant_id FROM users WHERE email='user@acme.demo.com'").get();
       const mine = db.prepare('SELECT count(*) c FROM recordings WHERE user_id = ?').get(u.id).c;
       const lines = db.prepare(\`SELECT count(*) c FROM extensions e
           WHERE e.tenant_id = ? AND e.status = 'active' AND e.user_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM recordings r
               WHERE r.tenant_id = e.tenant_id AND r.extension_number = e.number)\`).get(u.tenant_id).c;
       console.log(JSON.stringify({ mine, uncovered: lines }));`,
    ],
    { cwd: SERVER, env: { ...process.env, DB_PATH: dbPath }, encoding: 'utf8' },
  );
  return JSON.parse(out.trim().split('\n').pop());
}

describe('the demo seed does not depend on the calendar', () => {
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-dates-'));
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // A full week, so every day-of-week shape is covered, plus the dates most
  // likely to be odd.
  const DATES = [
    '2026-08-09', // Sunday -- the window is almost all weekend
    '2026-08-13', // Thursday -- the one this used to fail on
    '2026-08-15', // Saturday
    '2026-12-25',
    '2027-01-01',
    '2028-02-29', // leap day
  ];

  for (const date of DATES) {
    test(`a plain user has recordings when seeded on ${date}`, () => {
      const { mine } = seedAt(date);
      assert.ok(mine > 0, `no recordings for the plain demo user when seeded on ${date}`);
    });
  }

  test('every line held by a person gets at least one recording', () => {
    // The property the tests above depend on, stated directly: a demo where
    // some people have recordings and others do not by accident is one where
    // "what can this person see" has a different answer every day.
    for (const date of ['2026-08-13', '2026-08-09']) {
      const { uncovered } = seedAt(date);
      assert.equal(uncovered, 0, `${uncovered} line(s) with an owner had no recording, seeded on ${date}`);
    }
  });
});
