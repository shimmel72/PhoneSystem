import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The recordings, voicemail and faxes, encrypted where they sit.
 *
 * Two things make this worth testing carefully rather than trusting.
 *
 * The first is that it is the only feature in this repository that can destroy
 * a customer's audio. Sealing writes a second file, flushes it, and *then*
 * removes the first; get that order wrong, or skip the fsync, and a power cut
 * between the two steps loses a recording that somebody may be legally
 * required to hold. So the round trip is checked byte for byte, and the
 * failure modes -- a changed key, an altered file -- are checked to fail
 * loudly rather than to return plausible rubbish.
 *
 * The second is that the portal does not write these files. Asterisk does, and
 * the seal happens afterwards, so every read path in the system has to cope
 * with a file being in either form -- and an estate mid-sweep genuinely has
 * some of each. A reader that trusted the setting rather than the disk would
 * fail on exactly the files that were half-migrated.
 *
 * Note what is deliberately *not* claimed anywhere: there is a window between
 * the switch closing the file and the seal in which the plaintext is on disk.
 * Closing it needs full-disk encryption under Asterisk, which is a deployment
 * decision. Pretending otherwise would be the worst kind of security feature.
 */

const require = createRequire(import.meta.url);
const ROOT = path.join(import.meta.dirname, '..');
let dir;
let store;

const KEY = 'a'.repeat(64);
const env = (extra = {}) => ({ ...process.env, SECRET_KEY: KEY, ...extra });

/** A file with recognisable bytes in it, so a leak is visible in a grep. */
const write = (name, body = 'the patient said their name and their date of birth') => {
  const full = path.join(store, name);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body);
  return full;
};

describe('sealing a file', () => {
  let vault;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-'));
    store = path.join(dir, 'media');
    fs.mkdirSync(store, { recursive: true });
    process.env.SECRET_KEY = KEY;
    process.env.MEDIA_ENCRYPTION = 'all';
    vault = await import('../src/lib/media-vault.js');
  });

  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.MEDIA_ENCRYPTION;
  });

  test('it comes back exactly as it went in', () => {
    const body = crypto.randomBytes(64 * 1024);
    const full = write('round-trip.wav', body);
    const before = crypto.createHash('sha256').update(body).digest('hex');

    const sealed = vault.sealFile(full);
    assert.equal(sealed.sha256, before);
    assert.equal(sealed.bytes, body.length);

    // The plaintext is gone and the sealed form is beside it, which is the
    // order that makes a crash lose nothing.
    assert.equal(fs.existsSync(full), false);
    assert.ok(fs.existsSync(`${full}.enc`));

    assert.deepEqual(vault.readMedia(full), body);
  });

  test('the sealed file does not contain the plaintext', () => {
    // The check somebody would actually do with a hex editor, so it is the
    // one worth automating.
    const full = write('secret.wav', 'DATE OF BIRTH 1961-04-02');
    vault.sealFile(full);
    const raw = fs.readFileSync(`${full}.enc`);
    assert.ok(!raw.includes('DATE OF BIRTH'), 'the plaintext survived in the sealed file');
    assert.equal(raw.subarray(0, 5).toString(), 'PSMV1');
  });

  test('an altered file will not open, rather than opening as noise', () => {
    // GCM rather than CTR precisely for this. A truncated or edited recording
    // that plays as plausible audio is worse than one that refuses.
    const full = write('altered.wav');
    vault.sealFile(full);
    const raw = fs.readFileSync(`${full}.enc`);
    raw[raw.length - 5] ^= 0xff;
    fs.writeFileSync(`${full}.enc`, raw);

    assert.throws(() => vault.readMedia(full), /altered/);
  });

  test('a file sealed under another key will not open', () => {
    // A restore with the wrong SECRET_KEY and a tampered file are identical to
    // the cipher and send somebody to completely different places, so the
    // message names both. Read in a separate process, because the key is
    // cached for the life of one and changing the variable in place would
    // prove nothing.
    const full = write('key.wav', 'sealed under one key');
    vault.sealFile(full);

    const { execFileSync } = require('node:child_process');
    const out = execFileSync(
      process.execPath,
      ['--input-type=module', '-e',
        `const { readMedia } = await import('./src/lib/media-vault.js');
         try { readMedia(${JSON.stringify(full)}); process.stdout.write('@@opened'); }
         catch (err) { process.stdout.write('@@' + err.message); }`],
      { cwd: ROOT, env: { ...process.env, SECRET_KEY: 'b'.repeat(64) }, encoding: 'utf8' },
    );
    const message = out.slice(out.indexOf('@@') + 2);
    assert.ok(!message.includes('opened'), 'the wrong key opened the file');
    assert.match(message, /SECRET_KEY has changed or the file has been altered/);
  });

  test('the length it reports is the audio, not the envelope', () => {
    // A Content-Length taken from stat() on a sealed file leaves the browser
    // waiting for bytes that do not exist.
    const body = crypto.randomBytes(5000);
    const full = write('length.wav', body);
    vault.sealFile(full);

    assert.equal(vault.mediaBytes(full), 5000);
    assert.ok(fs.statSync(`${full}.enc`).size > 5000, 'the envelope should be larger');
  });

  test('a range comes back as the same bytes a plain file would give', async () => {
    const body = crypto.randomBytes(4096);
    const plain = write('plain.wav', body);
    const sealedSource = write('sealed.wav', body);
    vault.sealFile(sealedSource);

    const read = async (stream) => {
      const chunks = [];
      for await (const c of stream) chunks.push(c);
      return Buffer.concat(chunks);
    };

    const range = { start: 100, end: 199 };
    assert.deepEqual(
      await read(vault.streamMedia(sealedSource, range)),
      await read(vault.streamMedia(plain, range)),
    );
    assert.equal((await read(vault.streamMedia(sealedSource, range))).length, 100);
  });

  test('either form is found, and either form is removed', () => {
    // An estate mid-sweep has some of each, so every path has to cope with
    // both -- and a delete that only knows the plaintext name removes nothing
    // while reporting that the audio is gone.
    const plain = write('mixed-plain.wav');
    const sealed = write('mixed-sealed.wav');
    vault.sealFile(sealed);

    assert.equal(vault.locate(plain).sealed, false);
    assert.equal(vault.locate(sealed).sealed, true);
    assert.ok(vault.mediaExists(plain) && vault.mediaExists(sealed));

    vault.removeMedia(sealed);
    assert.equal(vault.mediaExists(sealed), false);
    assert.equal(fs.existsSync(`${sealed}.enc`), false);
  });

  test('a tool that can only take a path gets one, and it does not linger', () => {
    // ffmpeg, the TIFF reader and the transcription upload all want a file.
    // The copy is plaintext, so what matters is that it is gone afterwards --
    // including when whatever was handed it throws.
    const full = write('needs-a-path.wav', 'hello');
    vault.sealFile(full);

    let seen = '';
    const out = vault.withPlaintext(full, (p) => {
      seen = p;
      assert.equal(fs.readFileSync(p, 'utf8'), 'hello');
      return 'done';
    });
    assert.equal(out, 'done');
    assert.equal(fs.existsSync(seen), false, 'the temporary plaintext was left behind');

    let thrown = '';
    assert.throws(() => vault.withPlaintext(full, (p) => {
      thrown = p;
      throw new Error('boom');
    }), /boom/);
    assert.equal(fs.existsSync(thrown), false, 'a throw left the plaintext behind');
  });

  test('unsealing puts it back, for turning the feature off', () => {
    const full = write('reversible.wav', 'reversible');
    vault.sealFile(full);
    assert.equal(vault.unsealFile(full), true);
    assert.equal(fs.readFileSync(full, 'utf8'), 'reversible');
    assert.equal(fs.existsSync(`${full}.enc`), false);
  });
});

// ------------------------------------------------------------ in the store ---

const { execFileSync } = await import('node:child_process');

let dbDir;
let dbPath;

const run = (source, extra = {}) =>
  execFileSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: ROOT,
    env: { ...env(extra), DB_PATH: dbPath },
    stdio: 'pipe',
    encoding: 'utf8',
  });

const answer = (out) => out.slice(out.indexOf('@@') + 2);
const json = (source, extra) => JSON.parse(answer(run(source, extra)));

describe('what gets sealed, and what does not', () => {
  before(() => {
    dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultdb-'));
    dbPath = path.join(dbDir, 'test.db');
    run(`const { db, migrate } = await import('./src/db/index.js');
         migrate();
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,phi_mode,fax_retention_days)
                     VALUES (1,1,'Clinic','clinic','clinic.example.com',1,30),
                            (2,1,'Garage','garage','garage.example.com',0,0)\`).run();`);
  });

  after(() => fs.rmSync(dbDir, { recursive: true, force: true }));

  test('a PHI account seals; an ordinary one does not', () => {
    // Per account, so a switch with one medical practice and forty ordinary
    // businesses does not encrypt everything on the strength of one customer.
    const out = json(
      `const fs = await import('node:fs');
       const os = await import('node:os');
       const path = await import('node:path');
       const { sealIfWanted, locate } = await import('./src/lib/media-vault.js');
       const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seal-'));
       const answer = {};
       for (const [tenant, name] of [[1,'phi.wav'],[2,'ordinary.wav']]) {
         const p = path.join(dir, name);
         fs.writeFileSync(p, 'audio');
         const r = sealIfWanted(tenant, p);
         answer[name] = { sealed: r.sealed, sha: r.sha256, bytes: r.bytes, onDisk: locate(p).sealed };
       }
       fs.rmSync(dir, { recursive: true, force: true });
       process.stdout.write('@@' + JSON.stringify(answer));`,
    );
    assert.equal(out['phi.wav'].sealed, true);
    assert.equal(out['phi.wav'].onDisk, true);
    assert.equal(out['ordinary.wav'].sealed, false);

    // The hash is of the audio either way, so it means the same thing on both
    // rows and an integrity check can compare them.
    assert.equal(out['phi.wav'].sha, out['ordinary.wav'].sha);
    assert.equal(out['phi.wav'].bytes, 5);
  });

  test('MEDIA_ENCRYPTION=off leaves everything alone', () => {
    const out = json(
      `const fs = await import('node:fs');
       const os = await import('node:os');
       const path = await import('node:path');
       const { sealIfWanted } = await import('./src/lib/media-vault.js');
       const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seal-'));
       const p = path.join(dir, 'x.wav');
       fs.writeFileSync(p, 'audio');
       const r = sealIfWanted(1, p);
       fs.rmSync(dir, { recursive: true, force: true });
       process.stdout.write('@@' + JSON.stringify(r));`,
      { MEDIA_ENCRYPTION: 'off' },
    );
    assert.equal(out.sealed, false);
  });

  test('the integrity check finds a file that changed underneath it', () => {
    // The smoke detector: a bad restore, a truncated copy, a careless hand.
    // Not a defence against somebody who can also rewrite the row -- and the
    // report says so rather than implying more than it has.
    const out = json(
      `const fs = await import('node:fs');
       const { db } = await import('./src/db/index.js');
       const { storageRoot } = await import('./src/services/recording.js');
       const { verifyEstate } = await import('./src/services/media-custody.js');
       const path = await import('node:path');

       const rel = 'tenant-2/good.wav';
       const full = path.join(storageRoot(), rel);
       fs.mkdirSync(path.dirname(full), { recursive: true });
       fs.writeFileSync(full, 'the original audio');
       const crypto = await import('node:crypto');
       const sha = crypto.createHash('sha256').update('the original audio').digest('hex');
       db.prepare(\`INSERT INTO recordings (tenant_id,uniqueid,direction,src,dst,started_at,duration,
                                            path,format,bytes,sha256,status)
                   VALUES (2,'u1','inbound','1','2',datetime('now'),1,?, 'wav',18,?, 'stored')\`)
         .run(rel, sha);

       const clean = verifyEstate({ tenantId: 2 });
       fs.writeFileSync(full, 'somebody edited this');
       const dirty = verifyEstate({ tenantId: 2 });
       process.stdout.write('@@' + JSON.stringify({ clean, dirty }));`,
    );
    assert.equal(out.clean.ok, 1);
    assert.equal(out.clean.failed, 0);
    assert.equal(out.dirty.failed, 1);
    assert.equal(out.dirty.failures[0].reason, 'changed');
  });
});
