import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The two ways a reseller earns, which every install has and nobody creates.
 *
 * They are seeded by the migration rather than maintained on a screen: a
 * fourth model changes what the platform pays out on every existing account,
 * which belongs in a deploy beside the arithmetic that implements it. It also
 * means the agreement list is never empty -- which is what made the first
 * reseller on a fresh install fail on a foreign key.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let dbPath;

/** Runs a snippet against a scratch database and returns its stdout. */
const run = (src) =>
  execFileSync(process.execPath, ['--input-type=module', '-e', src], {
    cwd: ROOT,
    env: { ...process.env, DB_PATH: dbPath },
    encoding: 'utf8',
  }).trim();

describe('the reseller agreements', () => {
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agreement-test-'));
    dbPath = path.join(dir, 'test.db');
    run(`const { migrate } = await import('./src/db/index.js'); migrate();`);
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('a fresh database has exactly the three offered models', () => {
    const rows = JSON.parse(
      run(
        `const { db } = await import('./src/db/index.js');
         console.log(JSON.stringify(db.prepare('SELECT model, rate FROM reseller_plans ORDER BY model').all()));`,
      ),
    );
    assert.deepEqual(
      rows.map((r) => r.model),
      ['coop', 'markup', 'revshare'],
    );
    // Co-Op carries no rate: the reseller's price and the plan's buy price
    // are the terms, and the pay is the difference.
    assert.equal(rows.find((r) => r.model === 'coop').rate, 0);
    // The commission the platform offers. A rate that drifted here would
    // change what every revenue-share reseller is paid.
    assert.equal(rows.find((r) => r.model === 'revshare').rate, 3);
  });

  test('migrating again does not add them twice', () => {
    // migrate() runs on every boot, so a seed that appended each time would
    // fill the dropdown with duplicates a restart at a time.
    run(`const { migrate } = await import('./src/db/index.js'); migrate();`);
    const n = run(
      `const { db } = await import('./src/db/index.js');
       console.log(db.prepare('SELECT count(*) AS n FROM reseller_plans').get().n);`,
    );
    assert.equal(n, '3');
  });

  test('a withdrawn agreement nobody is on is removed', () => {
    // Flat margin was offered and is not any more.
    const n = run(
      `const { db } = await import('./src/db/index.js');
       console.log(db.prepare("SELECT count(*) AS n FROM reseller_plans WHERE model='fixed_margin'").get().n);`,
    );
    assert.equal(n, '0');
  });

  test('a withdrawn agreement somebody is still on is left alone', () => {
    // ON DELETE SET NULL means removing it under them would not error -- it
    // would silently drop them onto the legacy discount fallback and change
    // what they are paid. Their terms were agreed with them; moving them is a
    // decision for a person.
    const out = run(
      `const { db, migrate } = await import('./src/db/index.js');
       db.prepare("INSERT INTO reseller_plans (name,model,description,rate,status) VALUES ('Flat margin','fixed_margin','',0,'active')").run();
       const plan = db.prepare("SELECT id FROM reseller_plans WHERE model='fixed_margin'").get();
       db.prepare("INSERT INTO resellers (name,slug,reseller_plan_id,margin_cents) VALUES ('Legacy','legacy',?,450)").run(plan.id);
       migrate();
       const still = db.prepare("SELECT count(*) AS n FROM reseller_plans WHERE model='fixed_margin'").get().n;
       const { resellerAgreement, earningsOn } = await import('./src/services/billing.js');
       const r = db.prepare("SELECT * FROM resellers WHERE slug='legacy'").get();
       const ag = resellerAgreement(r);
       console.log(JSON.stringify({ still, pay: earningsOn(ag, { seats: 20 }) }));`,
    );
    // Still there, and still paying them what was agreed.
    assert.deepEqual(JSON.parse(out), { still: 1, pay: 9000 });
  });

  test('a reseller on no agreement still earns, on their old discount', () => {
    // `discount` is no longer offered, but it is what every reseller predating
    // reseller_plans was on. The fallback is why nobody's earnings drop to
    // zero on upgrade, so it stays covered even though no screen can pick it.
    const out = JSON.parse(
      run(
        `const { resellerAgreement, earningsOn } = await import('./src/services/billing.js');
         const ag = resellerAgreement({ reseller_plan_id: null, wholesale_discount_pct: 35 });
         console.log(JSON.stringify({ model: ag.model, rate: ag.rate, pay: earningsOn(ag, { retailCents: 100000 }) }));`,
      ),
    );
    assert.deepEqual(out, { model: 'discount', rate: 35, pay: 35000 });
  });

  test('each model pays what its name says', () => {
    const out = JSON.parse(
      run(
        `const { db } = await import('./src/db/index.js');
         const { resellerAgreement, earningsOn } = await import('./src/services/billing.js');
         const book = { retailCents: 100000, wholesaleCents: 70000, seats: 20, collectedCents: 90000 };
         const out = {};
         for (const p of db.prepare('SELECT * FROM reseller_plans').all()) {
           out[p.model] = earningsOn(resellerAgreement({ reseller_plan_id: p.id, margin_cents: 450 }), book);
         }
         console.log(JSON.stringify(out));`,
      ),
    );
    assert.equal(out.revshare, 2700, '3% of what was collected, not of what was billed');
    assert.equal(out.markup, 30000, 'retail minus wholesale');
  });
});
