import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Keeping the PIN the portal shows and the PIN the phone wants the same.
 *
 * voicemail.conf sets `passwordlocation=spooldir`, so app_voicemail reads the
 * PIN from secret.conf beside the mailbox and treats voicemail.conf as a
 * fallback for when that file does not exist. That is right for a PIN changed
 * from a handset: voicemail.conf is generated, so writing back into it would
 * mean the next sync silently reverted somebody's new PIN.
 *
 * It also broke the other direction completely, and this is the bug these
 * tests exist for. Nothing wrote secret.conf, and the sync copied it *back*
 * over whatever the portal held. So changing a PIN in the portal:
 *
 *   - saved, and showed correctly on screen
 *   - was overwritten by the older spool PIN at the next sync
 *   - never reached app_voicemail at all, which was reading secret.conf
 *
 * The mailbox went on wanting the old PIN while every screen showed the new
 * one. Nothing errored, and to the person holding the phone it is
 * indistinguishable from mistyping it.
 *
 * Neither side is the authority now. The most recent change is.
 */

let db;
let dir;
let vm;
let secrets;
let boxId;

const secret = (mailbox) =>
  path.join(process.env.VOICEMAIL_DIR, 'tenant-1', mailbox, 'secret.conf');

const writeSecret = (mailbox, pin, at) => {
  fs.mkdirSync(path.dirname(secret(mailbox)), { recursive: true });
  fs.writeFileSync(secret(mailbox), `[general]\npassword = ${pin}\n`);
  if (at) fs.utimesSync(secret(mailbox), at, at);
};

const portalPin = () =>
  secrets.decrypt(db.prepare('SELECT pin FROM voicemail_boxes WHERE id = ?').get(boxId).pin);

const setPortalPin = (pin, changedAt) => {
  db.prepare('UPDATE voicemail_boxes SET pin = ?, pin_changed_at = ? WHERE id = ?').run(
    secrets.encrypt(pin),
    changedAt,
    boxId,
  );
};

describe('the portal PIN and the switch PIN', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmpin-'));
    process.env.DB_PATH = path.join(dir, 'd.db');
    process.env.VOICEMAIL_DIR = path.join(dir, 'spool');
    fs.mkdirSync(process.env.VOICEMAIL_DIR, { recursive: true });

    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    vm = await import('../src/services/voicemail.js');
    secrets = await import('../src/lib/secrets.js');

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'NW','nw')").run();
    db.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')",
    ).run();
    boxId = db
      .prepare("INSERT INTO voicemail_boxes (tenant_id,mailbox,name,pin) VALUES (1,'1001','Reception',?)")
      .run(secrets.encrypt('1234')).lastInsertRowid;
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const box = () => db.prepare('SELECT * FROM voicemail_boxes WHERE id = ?').get(boxId);

  test('a mailbox the switch has never written gets its PIN seeded there', () => {
    // Without this the two agree only by coincidence: voicemail.conf carries
    // the PIN until the first time anybody uses the retrieval menu, and from
    // then on the file the portal never wrote is the one that counts.
    assert.equal(fs.existsSync(secret('1001')), false);
    const out = vm.reconcilePins();
    assert.equal(out.pushed, 1);
    assert.equal(vm.spoolPin(box()).pin, '1234');
  });

  test('a PIN changed in the portal reaches the switch', () => {
    // The bug, stated directly. This used to leave the spool on the old PIN
    // and then copy it back over the new one.
    writeSecret('1001', '1234', new Date(Date.now() - 60_000));
    setPortalPin('9876', new Date().toISOString());

    const out = vm.reconcilePins();
    assert.equal(out.pushed, 1);
    assert.equal(out.adopted, 0);
    assert.equal(vm.spoolPin(box()).pin, '9876', 'the phone should now want the new PIN');
    assert.equal(portalPin(), '9876', 'and the portal should not have been reverted');
  });

  test('a PIN changed from a handset still wins over an older portal PIN', () => {
    // The behaviour the spool-first rule was for, which must survive the fix.
    setPortalPin('9876', new Date(Date.now() - 60_000).toISOString());
    writeSecret('1001', '4321', new Date());

    const out = vm.reconcilePins();
    assert.equal(out.adopted, 1);
    assert.equal(out.pushed, 0);
    assert.equal(portalPin(), '4321');
  });

  test('a handset change beats a PIN nobody has ever changed in the portal', () => {
    // pin_changed_at is null for a mailbox whose PIN is the one it was created
    // with, so there is no timestamp to compare -- and the seeded PIN must not
    // outrank somebody who actually set one.
    db.prepare('UPDATE voicemail_boxes SET pin_changed_at = NULL WHERE id = ?').run(boxId);
    setPortalPin('1111', null);
    writeSecret('1001', '2222', new Date(Date.now() - 86_400_000));

    vm.reconcilePins();
    assert.equal(portalPin(), '2222');
  });

  test('editing a mailbox name does not make the portal PIN look newer', () => {
    // pin_changed_at is its own column for exactly this. On updated_at, saving
    // an email address would outrank a real handset change and hand somebody
    // back a PIN they had deliberately replaced.
    setPortalPin('5555', new Date(Date.now() - 60_000).toISOString());
    writeSecret('1001', '7777', new Date(Date.now() - 30_000));
    db.prepare("UPDATE voicemail_boxes SET name = 'Front desk', updated_at = datetime('now') WHERE id = ?")
      .run(boxId);

    vm.reconcilePins();
    assert.equal(portalPin(), '7777', 'the handset change should still win');
  });

  test('a secret.conf nobody can parse is left alone rather than acted on', () => {
    setPortalPin('8888', new Date().toISOString());
    fs.writeFileSync(secret('1001'), 'this is not a config file\n');
    assert.equal(vm.spoolPin(box()), null);

    // Unreadable means unknown, and the portal's PIN is written over it -- the
    // alternative is a mailbox stuck on a PIN nothing can read back.
    const out = vm.reconcilePins();
    assert.equal(out.pushed, 1);
    assert.equal(vm.spoolPin(box()).pin, '8888');
  });

  test('the file is written in the shape app_voicemail reads', () => {
    vm.writeSpoolPin(box(), '4242');
    const text = fs.readFileSync(secret('1001'), 'utf8');
    assert.match(text, /^\[general\]$/m);
    assert.match(text, /^password = 4242$/m);
    // A credential in a tree the portal also serves audio out of.
    assert.equal(fs.statSync(secret('1001')).mode & 0o777, 0o600);
  });

  test('a PIN that is not digits is refused rather than written', () => {
    const before = fs.readFileSync(secret('1001'), 'utf8');
    assert.equal(vm.writeSpoolPin(box(), 'letters'), false);
    assert.equal(fs.readFileSync(secret('1001'), 'utf8'), before);
  });

  // ------------------------------------------------- one store, not two ---

  test('setting a PIN moves the line and the spool with the mailbox', () => {
    // The seed on the extension is read once, when a mailbox is created, and
    // ignored ever after. Left behind here it becomes a second answer to
    // "what is this person's PIN" -- which is what the profile page was
    // reading back, and why a PIN set there appeared not to stick.
    const extId = db
      .prepare(
        `INSERT INTO extensions (tenant_id,number,display_name,voicemail_enabled,voicemail_pin)
         VALUES (1,'1500','Desk',1,?)`,
      )
      .run(secrets.encrypt('111213')).lastInsertRowid;
    const id = db
      .prepare('INSERT INTO voicemail_boxes (tenant_id,extension_id,mailbox,name,pin) VALUES (1,?,?,?,?)')
      .run(extId, '1500', 'Desk', secrets.encrypt('111213')).lastInsertRowid;

    const out = vm.setMailboxPin(vm.boxFor(id), '640288');
    assert.equal(out.warning, null);
    assert.equal(secrets.decrypt(vm.boxFor(id).pin), '640288');
    assert.equal(
      secrets.decrypt(db.prepare('SELECT voicemail_pin AS p FROM extensions WHERE id = ?').get(extId).p),
      '640288',
      'the seed on the line was left on the old number',
    );
    assert.equal(vm.spoolPin(vm.boxFor(id)).pin, '640288');
    // And it counts as a change, so the reconciliation knows how recent it is.
    assert.ok(vm.boxFor(id).pin_changed_at, 'pin_changed_at was not stamped');
  });

  test('a guessable PIN is refused by the one function that sets them', () => {
    const b = box();
    assert.throws(() => vm.setMailboxPin(b, '1234'), /anybody tries/i);
    assert.throws(() => vm.setMailboxPin(b, '1001'), /extension number/i);
    assert.throws(() => vm.setMailboxPin(b, '12'), /4 to 10 digits/i);
  });

  test('migrate() settles a line and mailbox that already disagree', async () => {
    // What an existing install looks like: a PIN somebody set on the profile
    // page months ago, sitting on the extension, that the phone has never
    // heard of. The mailbox is the one in use, so it is the one that wins --
    // copying it onto the line changes no PIN anybody can dial and leaves the
    // two agreeing about what was already happening.
    const extId = db
      .prepare(
        `INSERT INTO extensions (tenant_id,number,display_name,voicemail_enabled,voicemail_pin)
         VALUES (1,'1600','Drifted',1,?)`,
      )
      .run(secrets.encrypt('999888')).lastInsertRowid;
    db.prepare('INSERT INTO voicemail_boxes (tenant_id,extension_id,mailbox,name,pin) VALUES (1,?,?,?,?)')
      .run(extId, '1600', 'Drifted', secrets.encrypt('313373'));

    const { migrate } = await import('../src/db/index.js');
    migrate();

    assert.equal(
      secrets.decrypt(db.prepare('SELECT voicemail_pin AS p FROM extensions WHERE id = ?').get(extId).p),
      '313373',
      'the line should have been brought onto the PIN the phone actually wants',
    );
  });
});
