import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Destroying what is past its date, and being able to say so afterwards.
 *
 * Retention on this platform was three quarters built: recordings expired,
 * voicemail expired, archived recordings expired -- and a fax sat in the store
 * for ever, because it was the one kind of stored media nobody had given a
 * clock. For an ordinary business that is untidy. For a medical practice it is
 * a filing cabinet of other people's test results that nobody remembers is
 * there, which is the shape most reported breaches actually take.
 *
 * The other half is the record. 45 CFR 164.310(d)(2)(i) wants disposal
 * written down, and a file that vanishes with no trace of who removed it or
 * when is indistinguishable from one that was never received. So the row
 * outlives the file and carries the date and the reason.
 *
 * The compliance report is the same facts pointed at a person instead of a
 * sweep. Its tests are mostly about it being *honest*: counting what is
 * actually on the disk rather than what the settings imply, and refusing to
 * describe anybody as compliant.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let dbPath;

const run = (source, env = {}) =>
  execFileSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: ROOT,
    env: { ...process.env, DB_PATH: dbPath, SECRET_KEY: 'c'.repeat(64), ...env },
    stdio: 'pipe',
    encoding: 'utf8',
  });

const answer = (out) => out.slice(out.indexOf('@@') + 2);
const json = (source, env) => JSON.parse(answer(run(source, env)));

describe('retention and disposal', () => {
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retention-'));
    dbPath = path.join(dir, 'test.db');
    run(`const { db, migrate } = await import('./src/db/index.js');
         migrate();
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         // One account that destroys faxes after 30 days, one that keeps them.
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,phi_mode,fax_retention_days)
                     VALUES (1,1,'Clinic','clinic','clinic.example.com',1,30),
                            (2,1,'Garage','garage','garage.example.com',0,0)\`).run();`);
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const seedFaxes = `
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { db } = await import('./src/db/index.js');
    const { faxRoot } = await import('./src/services/fax-store.js');
    const make = (tenant, name, ageDays) => {
      const rel = 'tenant-' + tenant + '/' + name;
      const full = path.join(faxRoot(), rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, 'a page of somebody else business');
      db.prepare(\`INSERT INTO fax_messages (tenant_id,direction,from_number,to_number,pages,status,
                                             path,bytes,created_at)
                  VALUES (?, 'inbound','1','2',1,'received',?,32, datetime('now', ?))\`)
        .run(tenant, rel, '-' + ageDays + ' days');
      return full;
    };`;

  test('a fax past the account s retention is destroyed', () => {
    const out = json(`${seedFaxes}
       const old = make(1, 'old.tif', 60);
       const fresh = make(1, 'fresh.tif', 2);
       const { sweepFaxRetention } = await import('./src/services/fax-store.js');
       const result = sweepFaxRetention();
       process.stdout.write('@@' + JSON.stringify({
         result,
         oldGone: !fs.existsSync(old),
         freshKept: fs.existsSync(fresh),
       }));`);

    assert.equal(out.result.removed, 1);
    assert.equal(out.oldGone, true, 'a fax past its date was still on disk');
    assert.equal(out.freshKept, true, 'a fax inside its retention was destroyed');
  });

  test('the row survives the file, saying when and why', () => {
    // The disposal record. Without it, a destroyed fax and a fax that never
    // arrived look the same, and the difference is the whole point of keeping
    // a record at all.
    const row = json(
      `const { db } = await import('./src/db/index.js');
       const r = db.prepare("SELECT deleted_at, deleted_by, bytes FROM fax_messages WHERE path LIKE '%old.tif'").get();
       process.stdout.write('@@' + JSON.stringify(r));`,
    );
    assert.ok(row.deleted_at);
    assert.equal(row.deleted_by, 'retention');
    assert.equal(row.bytes, 0);
  });

  test('an account that has set no retention keeps everything', () => {
    // Every deployment running today keeps faxes for ever, so this is the only
    // safe default -- a migration that started deleting them would be the
    // worst possible way to learn the feature shipped.
    const out = json(`${seedFaxes}
       const ancient = make(2, 'ancient.tif', 4000);
       const { sweepFaxRetention } = await import('./src/services/fax-store.js');
       sweepFaxRetention();
       process.stdout.write('@@' + JSON.stringify({ kept: fs.existsSync(ancient) }));`);
    assert.equal(out.kept, true);
  });

  test('a sealed fax is destroyed too, not just its plaintext name', () => {
    // The failure that would otherwise hide here: a sealed file lives under
    // another name, so an unlink of the plaintext path removes nothing while
    // the row records a disposal that did not happen.
    const out = json(`${seedFaxes}
       const full = make(1, 'sealed-old.tif', 90);
       const { sealFile, sealedPath } = await import('./src/lib/media-vault.js');
       sealFile(full);
       const { sweepFaxRetention } = await import('./src/services/fax-store.js');
       sweepFaxRetention();
       process.stdout.write('@@' + JSON.stringify({
         plaintextGone: !fs.existsSync(full),
         sealedGone: !fs.existsSync(sealedPath(full)),
       }));`);
    assert.equal(out.sealedGone, true, 'the sealed fax survived its own disposal');
    assert.equal(out.plaintextGone, true);
  });
});

describe('the compliance report', () => {
  before(() => {
    // Its own database: the retention suite above deliberately leaves deleted
    // rows behind, and a report is easier to read against a known estate.
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'report-'));
    dbPath = path.join(dir, 'test.db');
    run(`const fs = await import('node:fs');
         const path = await import('node:path');
         const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,phi_mode)
                     VALUES (1,1,'Clinic','clinic','clinic.example.com',1)\`).run();
         const hash = bcrypt.hashSync('x', 4);
         db.prepare(\`INSERT INTO users (id,tenant_id,name,email,password_hash,role,status,mfa_enabled)
                     VALUES (1,1,'With','with@example.com',?,'customer_admin','active',1),
                            (2,1,'Without','without@example.com',?,'customer_user','active',0)\`)
           .run(hash, hash);

         // One recording on disk, sealed, and one voicemail that is not.
         const { storageRoot } = await import('./src/services/recording.js');
         const { storageRoot: vmRoot } = await import('./src/services/voicemail.js');
         const { sealIfWanted } = await import('./src/lib/media-vault.js');

         const rec = path.join(storageRoot(), 'tenant-1/a.wav');
         fs.mkdirSync(path.dirname(rec), { recursive: true });
         fs.writeFileSync(rec, 'recorded audio');
         const sealed = sealIfWanted(1, rec);
         db.prepare(\`INSERT INTO recordings (tenant_id,uniqueid,direction,src,dst,started_at,duration,
                                              path,format,bytes,sha256,status)
                     VALUES (1,'u','inbound','1','2',datetime('now'),1,'tenant-1/a.wav','wav',?,?,'stored')\`)
           .run(sealed.bytes, sealed.sha256);

         db.prepare(\`INSERT INTO voicemail_boxes (id,tenant_id,mailbox,name,pin,email,status)
                     VALUES (1,1,'1001','Front desk','1234','desk@example.com','active')\`).run();

         // Somebody listened to something, which is what the access review is.
         db.prepare(\`INSERT INTO audit_log (actor_email,actor_role,tenant_id,action,entity,entity_id,created_at)
                     VALUES ('with@example.com','customer_admin',1,'recording.played','recording',1,datetime('now'))\`)
           .run();`);
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const report = (env) =>
    json(
      `const { complianceReport } = await import('./src/services/compliance.js');
       process.stdout.write('@@' + JSON.stringify(complianceReport(1, { deep: true })));`,
      env,
    );

  test('it counts what is on the disk, not what the settings imply', () => {
    // The distinction the whole report turns on. A settings page can say
    // "encryption: on" while half the estate is in the clear because the sweep
    // has not reached it, and the useful report is the one that goes and looks.
    const r = report();
    assert.equal(r.media.per.recording.sealed, 1);
    assert.equal(r.media.per.recording.clear, 0);
    assert.equal(r.media.sealing, true);
  });

  test('it says who has opened something, by name', () => {
    const r = report();
    assert.equal(r.access.total, 1);
    assert.deepEqual(r.access.people, [{ email: 'with@example.com', count: 1 }]);
  });

  test('it names the people without a second factor', () => {
    // "Three people without one" is a fact nobody can act on. "Without" is a
    // conversation.
    const r = report();
    assert.equal(r.people.total, 2);
    assert.equal(r.people.with_mfa, 1);
    assert.deepEqual(r.people.without_mfa.map((p) => p.email), ['without@example.com']);
  });

  test('the deep check confirms the file is the one that was recorded', () => {
    const r = report();
    assert.equal(r.media.integrity.ok, 1);
    assert.equal(r.media.integrity.failed, 0);
  });

  test('it reports which ways out are closed, and which are open', () => {
    const r = report({ TRANSCRIPTION_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-x', BAA_PROVIDERS: '' });
    assert.equal(r.disclosures.voicemail_to_sms.blocked, true);
    assert.equal(r.disclosures.voicemail_to_email.content_stripped, true);
    assert.equal(r.disclosures.transcription.allowed, false);

    const withBaa = report({ TRANSCRIPTION_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-x', BAA_PROVIDERS: 'openai' });
    assert.equal(withBaa.disclosures.transcription.allowed, true);
    assert.deepEqual(withBaa.disclosures.baa_providers, ['openai']);
  });

  test('it does not tell anybody they are compliant', () => {
    // The one thing a report generated by the system being audited must never
    // do. There is no score, and the payload says so as well as the screen --
    // a JSON export ends up in a folder with the context stripped off it.
    const r = report();
    const text = JSON.stringify(r);
    assert.match(r.disclaimer, /not a statement of compliance/);
    assert.match(r.disclaimer, /No software can be HIPAA compliant/);
    assert.ok(!('score' in r), 'a score would be quoted back as though it meant something');
    assert.ok(text.includes('docs/hipaa.md'));
  });
});
