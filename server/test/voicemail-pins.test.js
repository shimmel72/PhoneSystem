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

/**
 * Run `body` with the mailbox directory reporting a different owner.
 *
 * The real case is a spool owned by asterisk and a portal that is not root.
 * Standing that up for real needs root -- only root can give a directory
 * away -- and these tests did exactly that, so they passed on a dev container
 * running as uid 0 and failed on CI with EPERM before reaching anything they
 * assert. A test that only runs as root is a test that does not run.
 *
 * So the ownership is reported rather than performed. writeSpoolPin learns
 * who Asterisk is from a single stat of the mailbox directory, so that is the
 * only call that has to lie; every other stat -- including the one on the
 * file whose readability is the actual subject -- goes through untouched.
 */
function ownedBySomeoneElse(dirPath, { uid, gid }, body) {
  const realStat = fs.statSync;
  fs.statSync = (target, ...rest) => {
    const real = realStat(target, ...rest);
    if (path.resolve(String(target)) !== path.resolve(dirPath)) return real;
    // Prototype preserved: callers may still ask it isDirectory().
    return Object.assign(Object.create(Object.getPrototypeOf(real)), real, { uid, gid });
  };
  try {
    return body();
  } finally {
    fs.statSync = realStat;
  }
}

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
    assert.equal(vm.writeSpoolPin(box(), 'letters').ok, false);
    assert.equal(fs.readFileSync(secret('1001'), 'utf8'), before);
  });

  // --------------------------------------------- when the write is refused ---

  test('each way the spool refuses a write names its own repair', () => {
    // "Could not be written to the spool" is true of a read-only systemd
    // sandbox, a missing group membership and a full disk alike, and sends
    // somebody to look at none of them. The first two actually happen, and
    // they are repaired in completely different places.
    //
    // Checked as a mapping rather than by provoking the real errno: these
    // tests run as root, and root ignores permission bits entirely.
    const sandbox = vm.cannotWrite('/var/spool/asterisk/voicemail/x', { code: 'EROFS' });
    assert.match(sandbox, /read-only/i);
    assert.match(sandbox, /ReadWritePaths/, 'the systemd fix is the one that applies to EROFS');
    assert.doesNotMatch(sandbox, /chmod/, 'no chmod will move a read-only mount');
    // And it names the process that was refused. The sync pushes PINs under a
    // sandbox of its own, and on the host where this was found the portal's
    // unit was already right -- the sentence sent somebody to re-check it
    // while the sync's unit, the one actually refused, stayed as it was.
    assert.match(sandbox, /phonesystem unit/, 'nothing said, it is the portal');
    assert.match(sandbox, /phonesystem\.service/);
    assert.doesNotMatch(sandbox, /install-sync/);
    process.env.PHONESYSTEM_UNIT = 'phonesystem-sync';
    try {
      const fromSync = vm.cannotWrite('/var/spool/asterisk/voicemail/x', { code: 'EROFS' });
      assert.match(fromSync, /phonesystem-sync unit/);
      assert.match(fromSync, /install-sync\.sh/, 'the installer is what writes that unit');
      assert.doesNotMatch(fromSync, /phonesystem\.service/, 'not the portal’s unit');
      // The path it names is the spool this process actually uses, which is
      // what the unit has to be told -- not a stock path that may be wrong.
      assert.match(fromSync, new RegExp(`ReadWritePaths=${vm.storageRoot().replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}`));
    } finally {
      delete process.env.PHONESYSTEM_UNIT;
    }

    const perms = vm.cannotWrite('/var/spool/asterisk/voicemail/x', { code: 'EACCES' });
    assert.match(perms, /not allowed to write/i);
    assert.match(perms, /usermod -aG asterisk/, 'the unix fix is group membership');

    // Anything else carries the system's own words rather than a guess.
    const other = vm.cannotWrite('/x', { code: 'ENOSPC', message: 'no space left on device' });
    assert.match(other, /no space left on device/);
  });

  test('the reason travels all the way to the screen', () => {
    // A directory where the file goes: a write even root cannot make.
    fs.rmSync(secret('1001'), { force: true });
    fs.mkdirSync(secret('1001'), { recursive: true });
    try {
      const out = vm.setMailboxPin(box(), '357911');
      // Saved either way -- the database is not the thing that failed, and a
      // PIN the portal has and the switch does not is still worth keeping.
      assert.equal(portalPin(), '357911');
      assert.ok(out.warning, 'a failed spool write was reported as a clean save');
      assert.match(out.warning, /EISDIR|illegal operation|could not be written/i);
      // And what happens next, because something does: the sync runs as root.
      assert.match(out.warning, /phonesystem-sync/);
    } finally {
      fs.rmSync(secret('1001'), { recursive: true, force: true });
    }
  });

  test('the sync reports one reason rather than one per mailbox', () => {
    fs.rmSync(secret('1001'), { force: true });
    fs.mkdirSync(secret('1001'), { recursive: true });
    try {
      setPortalPin('112358', new Date().toISOString());
      const out = vm.reconcilePins();
      assert.equal(out.pushed, 0);
      assert.ok(out.failure, 'the sync had nothing to say about why nothing was pushed');
    } finally {
      fs.rmSync(secret('1001'), { recursive: true, force: true });
    }
  });

  test('a secret.conf Asterisk could not read is removed rather than left', () => {
    // The failure that is worse than not writing at all. With no secret.conf
    // app_voicemail falls back to the PIN in voicemail.conf and the mailbox
    // still opens; with one it cannot read, nobody can get in.
    //
    // The real case is a spool owned by asterisk and a portal that is not
    // root, so both halves of that are stood up here: a directory belonging
    // to somebody else, and a process that cannot chown.
    const dirOf = path.dirname(secret('1001'));
    fs.rmSync(secret('1001'), { force: true });
    const realGetuid = process.getuid;
    const realChown = fs.chownSync;
    try {
      process.getuid = () => 12345;
      fs.chownSync = () => {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      };

      const out = ownedBySomeoneElse(dirOf, { uid: 1, gid: 1 }, () =>
        vm.writeSpoolPin(box(), '778899'),
      );
      assert.equal(out.ok, false);
      assert.match(out.reason, /readable by Asterisk/i);
      assert.equal(
        fs.existsSync(secret('1001')),
        false,
        'a file the switch cannot read is a mailbox nobody can enter -- it should have been removed',
      );
    } finally {
      process.getuid = realGetuid;
      fs.chownSync = realChown;
    }
  });

  test('a file the switch could not open is not left behind as a locked mailbox', () => {
    // The chown and the chmod can both succeed and still produce a file
    // Asterisk cannot read: setting the file's group to the mailbox
    // directory's only helps if Asterisk is in that group, and when the
    // portal created the directory itself it is not. Nothing errors, the
    // portal reports a saved PIN, and the mailbox is shut.
    //
    // So the outcome is checked rather than the calls, and a file that fails
    // the check goes -- with no secret.conf the PIN in voicemail.conf applies
    // and the mailbox still opens.
    //
    // Two stubs, standing in for a root process the test does not need to be:
    // giving the file away is the working path and is what root alone can do,
    // and what is under test is the fallback a portal running as itself takes.
    const dirOf = path.dirname(secret('1001'));
    fs.rmSync(secret('1001'), { force: true });
    const realGetuid = process.getuid;
    const realChown = fs.chownSync;
    try {
      process.getuid = () => 0;
      fs.chownSync = (target, uid) => {
        // Handing it to Asterisk fails, as it does for a portal that is not
        // root. The weaker fallback -- keep it, give it Asterisk's group --
        // is allowed to succeed without touching anything, because what
        // decides the outcome is the readability check afterwards, and the
        // file really is left unreadable by uid 1 either way.
        if (uid !== 0) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      };

      // A directory owned by "Asterisk" (uid 1), group 0, which uid 1 is not in.
      const out = ownedBySomeoneElse(dirOf, { uid: 1, gid: 0 }, () =>
        vm.writeSpoolPin(box(), '778899'),
      );
      assert.equal(out.ok, false, 'a file uid 1 cannot read was accepted');
      assert.match(out.reason, /readable by Asterisk/i);
      assert.equal(fs.existsSync(secret('1001')), false, 'the locked file was left behind');
    } finally {
      process.getuid = realGetuid;
      fs.chownSync = realChown;
    }
  });

  test('readableBy answers for another user, since we cannot become them', () => {
    // The portal cannot setuid to test this, and the question is about the
    // user Asterisk runs as. Owner, group and other, each checked.
    //
    // Against stat-shaped objects rather than real files. readableBy reads
    // uid, gid and mode and nothing else, while building these cases on disk
    // means chowning files to users we are not -- which needs root, and made
    // this pass only on a root dev container. It also reaches the group arm,
    // which the file-backed version never could.
    const statOf = (uid, gid, mode) => ({ uid, gid, mode });

    assert.equal(vm.readableBy(0, statOf(0, 0, 0o600)), true, 'the owner can read its own 0600');
    assert.equal(vm.readableBy(1, statOf(0, 0, 0o600)), false, 'nobody else can');
    assert.equal(vm.readableBy(1, statOf(0, 0, 0o604)), true, 'world-readable is readable by anyone');
    assert.equal(vm.readableBy(1, statOf(0, 0, 0o640)), false, 'uid 1 is not in group 0 here');
    // root really is in group 0, so the group bit is what answers here.
    assert.equal(vm.readableBy(0, statOf(1, 0, 0o040)), true, 'a uid in the file group may read it');
    // No uid to check against is not a reason to call a file unreadable --
    // that is the platform-without-getuid case handOverToAsterisk relies on.
    assert.equal(vm.readableBy(null, statOf(0, 0, 0o000)), true, 'no uid means no objection');
  });

  // ------------------------------------ telling the switch to read it back ---

  test('the switch is told to re-read the file it only reads once', async () => {
    // The step that makes all the others matter, and the one nothing shows.
    // app_voicemail reads secret.conf in append_mailbox(), while it is
    // loading voicemail.conf, and keeps the PIN in memory from then on --
    // every login is compared against that copy. So a secret.conf written
    // perfectly, owned correctly and readable by Asterisk still changes
    // nothing until the module re-reads it: the file says one number, the
    // switch holds another, and the caller is told the password is incorrect.
    //
    // A PIN changed from a handset does not need it -- app_voicemail writes
    // the file and updates its own copy -- which is exactly why this went
    // unnoticed for so long.
    const { asterisk } = await import('../src/services/asterisk.js');
    const driver = asterisk();
    const asked = [];
    const real = driver.reloadModule.bind(driver);
    driver.reloadModule = async (name) => {
      asked.push(name);
      return real(name);
    };
    try {
      const out = await vm.applyMailboxPin(box(), '283746');
      assert.equal(out.warning, null);
      assert.deepEqual(asked, ['app_voicemail.so'], 'the module was never asked to re-read the PIN');
      assert.equal(vm.spoolPin(box()).pin, '283746');
    } finally {
      driver.reloadModule = real;
    }
  });

  test('a switch that refuses the reload says so rather than reporting success', async () => {
    // "No such command" is what Asterisk answers a CLI command it does not
    // have, and this portal has reported success on top of that answer before.
    // Here the consequence is exact: the PIN is on disk and the phone still
    // wants the old one, which is worth a sentence rather than a green tick.
    const { asterisk } = await import('../src/services/asterisk.js');
    const driver = asterisk();
    const real = driver.reloadModule.bind(driver);
    driver.reloadModule = async () => ({ success: false, message: "No such command 'module reload'" });
    try {
      const out = await vm.applyMailboxPin(box(), '918273');
      assert.match(out.warning, /No such command/);
      assert.match(out.warning, /module reload app_voicemail\.so/);
      // Saved and written even so: the sync reloads it, so this is a delay
      // rather than a PIN that never lands.
      assert.equal(portalPin(), '918273');
      assert.equal(vm.spoolPin(box()).pin, '918273');
    } finally {
      driver.reloadModule = real;
    }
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
