import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The configuration push, which is what makes a change in the portal real on
 * the switch.
 *
 * Three properties are worth a test, and each one is a fault somebody would
 * otherwise find in production:
 *
 *   - a second run with nothing changed must do nothing. The generated files
 *     carry a timestamp header, so the naive comparison rewrites every file
 *     and reloads the SIP stack every minute, forever.
 *   - a change must reload only what it touched. Adding an extension should
 *     not churn pjsip.
 *   - an account that goes away must lose its files. Left behind, its
 *     endpoints keep registering on a switch whose owner believes it is gone.
 */

const ROOT = path.join(import.meta.dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'sync-asterisk.mjs');

let dir;
let etc;
let dbPath;

/** Runs the sync against a scratch /etc/asterisk and returns its output. */
const sync = (...extra) =>
  execFileSync(process.execPath, [SCRIPT, '--no-reload', ...extra], {
    cwd: ROOT,
    env: { ...process.env, DB_PATH: dbPath, ASTERISK_ETC: etc },
    encoding: 'utf8',
  });

describe('pushing configuration to Asterisk', () => {
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-test-'));
    etc = path.join(dir, 'etc');
    dbPath = path.join(dir, 'test.db');
    fs.mkdirSync(etc, { recursive: true });

    // A database with two accounts, each with an extension, a device and a
    // number -- enough for every renderer to produce something.
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
        const { db, migrate } = await import(${JSON.stringify(path.join(ROOT, 'server/src/db/index.js'))});
        migrate();
        db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
        for (const [id, slug] of [[1,'alpha'],[2,'beta']]) {
          db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (?,1,?,?,?)")
            .run(id, 'T'+id, slug, slug+'.example.com');
          db.prepare("INSERT INTO extensions (tenant_id,number,display_name,status) VALUES (?,?,?,'active')")
            .run(id, 1000+id, 'Ext');
          const ext = db.prepare('SELECT id FROM extensions WHERE tenant_id=?').get(id);
          db.prepare(\`INSERT INTO devices (tenant_id,extension_id,label,sip_username,sip_password,status)
                      VALUES (?,?,'Desk',?,'s3cret','active')\`).run(id, ext.id, slug+'-'+(1000+id));
          db.prepare(\`INSERT INTO dids (reseller_id,tenant_id,e164,destination_type,destination_id,status)
                      VALUES (1,?,?,'extension',?, 'active')\`).run(id, '+1216555010'+id, 1000+id);
        }
        `,
      ],
      { cwd: path.join(ROOT, 'server'), env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('the first run writes a file per account, plus the switch-wide ones', () => {
    const out = sync();
    assert.match(out, /2 written|written/);
    for (const p of [
      'pjsip.d/tenant-1.conf',
      'pjsip.d/tenant-2.conf',
      'extensions.d/tenant-1.conf',
      'extensions.d/tenant-2.conf',
      'extensions.d/from-pstn.conf',
      'features.conf',
    ]) {
      assert.ok(fs.existsSync(path.join(etc, p)), `${p} was not written`);
    }
    // The account's own numbers reach its own context, and nobody else's --
    // and the call is stamped with whose it is on the way in, because the
    // context alone stops being the answer the moment the call leaves it.
    const pstn = fs.readFileSync(path.join(etc, 'extensions.d/from-pstn.conf'), 'utf8');
    assert.match(
      pstn,
      /^exten => \+12165550101,1,Set\(CHANNEL\(accountcode\)=tenant-1\)\n same => n,Goto\(tenant-1,/m,
    );
    assert.match(
      pstn,
      /^exten => \+12165550102,1,Set\(CHANNEL\(accountcode\)=tenant-2\)\n same => n,Goto\(tenant-2,/m,
    );
  });

  test('a switch with no tone zones is given the stock indications.conf, once', () => {
    // Without the file the switch starts with no zones -- one warning in the
    // boot log -- and a caller already answered by a menu hears silence instead
    // of ringing while the phones ring -- on a correct dialplan, with
    // nothing logged. The first run above wrote it.
    const file = path.join(etc, 'indications.conf');
    assert.ok(fs.existsSync(file), 'the stock file was not installed');
    const shipped = fs.readFileSync(path.join(ROOT, 'deploy/asterisk/indications.conf'), 'utf8');
    assert.equal(fs.readFileSync(file, 'utf8'), shipped);
    assert.match(shipped, /^country=us/m);
    assert.match(shipped, /^\[us\]/m);
    // A file that exists is the switch's own, whatever is in it: never
    // overwritten, not even with a better one.
    fs.writeFileSync(file, '[general]\ncountry=gb\n\n[gb]\ndescription = mine\nring = 400+450/400,0/200\n');
    const out = sync();
    assert.doesNotMatch(out, /indications\.conf/);
    assert.match(fs.readFileSync(file, 'utf8'), /country=gb/);
  });

  test('installing the tone zones has the switch read them', () => {
    // A fresh /etc/asterisk with no indications.conf, and a stand-in asterisk
    // CLI. Reloaded by the core module's name, which is what Asterisk 21 and
    // later have; the sync falls back to res_indications.so on older builds.
    const etc2 = path.join(dir, 'etc-zones');
    fs.mkdirSync(etc2, { recursive: true });
    const bin = path.join(dir, 'bin-zones');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'asterisk'), '#!/bin/sh\necho "Loaded $3"\n', { mode: 0o755 });
    const out = execFileSync(process.execPath, [SCRIPT], {
      cwd: ROOT,
      env: { ...process.env, DB_PATH: dbPath, ASTERISK_ETC: etc2, PATH: `${bin}:${process.env.PATH}` },
      encoding: 'utf8',
    });
    assert.match(out, /wrote\s+\S+indications\.conf/);
    assert.match(out, /reloaded\s+module reload indications/);
    // And not on the next run, when the file is there.
    const again = execFileSync(process.execPath, [SCRIPT], {
      cwd: ROOT,
      env: { ...process.env, DB_PATH: dbPath, ASTERISK_ETC: etc2, PATH: `${bin}:${process.env.PATH}` },
      encoding: 'utf8',
    });
    assert.doesNotMatch(again, /indications/);
  });

  test('on a switch older than 21 the tone zones are loaded through res_indications', () => {
    // No core module by that name there: "No such module". What that switch
    // has is res_indications.so, which declined at boot without the file and
    // can be loaded now that it exists.
    const etc3 = path.join(dir, 'etc-zones-old');
    fs.mkdirSync(etc3, { recursive: true });
    const bin = path.join(dir, 'bin-zones-old');
    fs.mkdirSync(bin, { recursive: true });
    const seen = path.join(dir, 'zones-old.log');
    fs.writeFileSync(
      path.join(bin, 'asterisk'),
      `#!/bin/sh\necho "$2" >> ${seen}\ncase "$2" in\n  "module reload indications") echo "No such module 'indications'";;\n  *) echo "Loaded $2";;\nesac\n`,
      { mode: 0o755 },
    );
    const out = execFileSync(process.execPath, [SCRIPT], {
      cwd: ROOT,
      env: { ...process.env, DB_PATH: dbPath, ASTERISK_ETC: etc3, PATH: `${bin}:${process.env.PATH}` },
      encoding: 'utf8',
    });
    const cmds = fs.readFileSync(seen, 'utf8').trim().split('\n');
    assert.ok(cmds.includes('module reload indications'), 'the modern spelling is tried first');
    assert.ok(cmds.includes('module load res_indications.so'), 'then the old module is loaded');
    assert.ok(!cmds.includes('module reload res_indications.so'), 'a load that worked needs no reload after it');
    assert.doesNotMatch(out, /FAILED/);
  });

  test('a second run with nothing changed does nothing at all', () => {
    // The generated files carry a timestamp. Comparing them naively means a
    // rewrite and a `module reload res_pjsip.so` every single run, forever.
    const out = sync();
    assert.match(out, /no changes/);
    assert.doesNotMatch(out, /wrote /);
  });

  test('adding an extension reloads the dialplan and leaves pjsip alone', () => {
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db } = await import(${JSON.stringify(path.join(ROOT, 'server/src/db/index.js'))});
         db.prepare("INSERT INTO extensions (tenant_id,number,display_name,status) VALUES (1,1099,'New','active')").run();`,
      ],
      { cwd: path.join(ROOT, 'server'), env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );

    const out = sync();
    assert.match(out, /extensions\.d\/tenant-1\.conf/);
    assert.match(out, /not reloading: dialplan reload/);
    // An extension with no device changes no endpoint, so churning the SIP
    // stack for it would drop registrations for nothing.
    assert.doesNotMatch(out, /module reload res_pjsip.so/);
    assert.doesNotMatch(out, /pjsip\.d/);
  });

  test('a cancelled account loses its files, so its handsets stop registering', () => {
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db } = await import(${JSON.stringify(path.join(ROOT, 'server/src/db/index.js'))});
         db.prepare("UPDATE tenants SET status='cancelled' WHERE id=2").run();`,
      ],
      { cwd: path.join(ROOT, 'server'), env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );

    const out = sync();
    assert.match(out, /removed/);
    assert.ok(!fs.existsSync(path.join(etc, 'pjsip.d/tenant-2.conf')), 'endpoints left behind');
    assert.ok(!fs.existsSync(path.join(etc, 'extensions.d/tenant-2.conf')), 'dialplan left behind');
    // And its number stops routing.
    const pstn = fs.readFileSync(path.join(etc, 'extensions.d/from-pstn.conf'), 'utf8');
    assert.doesNotMatch(pstn, /tenant-2/);
    // The account that is still active is untouched.
    assert.ok(fs.existsSync(path.join(etc, 'pjsip.d/tenant-1.conf')));
  });

  test('generated files are owned like the directory they live in', () => {
    // The sync runs as root and writes mode 0640. If the files come out
    // root:root while Asterisk runs as `asterisk`, the switch opens each one,
    // is refused, and loads nothing -- reporting no error anyone sees,
    // because an unreadable include is treated as an empty one. Files
    // present, current, correctly included, and a switch with no contexts.
    //
    // Ownership cannot be changed without root, so on an unprivileged test
    // run this asserts the weaker thing that is still true and still the
    // point: nothing the sync writes is owned differently from its directory.
    const dirs = ['extensions.d', 'pjsip.d'].map((d) => path.join(etc, d));
    for (const dir of dirs) {
      const want = fs.statSync(dir);
      for (const name of fs.readdirSync(dir)) {
        const got = fs.statSync(path.join(dir, name));
        assert.equal(got.uid, want.uid, `${name} has a different owner from ${dir}`);
        assert.equal(got.gid, want.gid, `${name} has a different group from ${dir}`);
        // 0640 is deliberate -- these carry SIP passwords -- so the group has
        // to be one Asterisk is in, which is what the ownership check above
        // is really protecting.
        assert.equal(got.mode & 0o777, 0o640, `${name} is not 0640`);
      }
    }
  });

  test('a dry run changes nothing on disk', () => {
    const before = fs.readdirSync(path.join(etc, 'extensions.d')).sort();
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db } = await import(${JSON.stringify(path.join(ROOT, 'server/src/db/index.js'))});
         db.prepare("INSERT INTO extensions (tenant_id,number,display_name,status) VALUES (1,1098,'Dry','active')").run();`,
      ],
      { cwd: path.join(ROOT, 'server'), env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );

    const out = execFileSync(process.execPath, [SCRIPT, '--dry-run'], {
      cwd: ROOT,
      env: { ...process.env, DB_PATH: dbPath, ASTERISK_ETC: etc },
      encoding: 'utf8',
    });
    assert.match(out, /would write/);
    assert.deepEqual(fs.readdirSync(path.join(etc, 'extensions.d')).sort(), before);
    // And the change is still pending afterwards, not silently consumed.
    assert.match(sync(), /wrote /);
  });

  test('a request from the portal’s Apply button is consumed, forces the reloads, and is answered', () => {
    /**
     * The portal cannot write /etc/asterisk, so its Apply button leaves a
     * request in a spool that a path unit watches, and this script answers
     * it. Nothing changed on disk here -- the run above wrote everything --
     * so without the request this would be "no changes"; with it, every
     * module is reloaded, because somebody pressed the button to make the
     * switch re-read now, and a reload is graceful either way.
     */
    const spool = path.join(dir, 'apply');
    fs.mkdirSync(spool, { recursive: true });
    fs.writeFileSync(path.join(spool, 'abcdef0123456789ab.req'), 'apply\n');
    // A stale result nobody collected, which the sync sweeps.
    const stale = path.join(spool, 'ffffffffffffffffff.res');
    fs.writeFileSync(stale, '{}');
    const old = new Date(Date.now() - 10 * 60_000);
    fs.utimesSync(stale, old, old);
    // Something that is not a request, which is left alone.
    fs.writeFileSync(path.join(spool, 'notes.txt'), 'x');

    // A stand-in for the asterisk CLI that accepts every reload.
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'asterisk'), '#!/bin/sh\necho "Module reloaded."\n', { mode: 0o755 });

    const out = execFileSync(process.execPath, [SCRIPT], {
      cwd: ROOT,
      env: { ...process.env, DB_PATH: dbPath, ASTERISK_ETC: etc, APPLY_SPOOL: spool, PATH: `${bin}:${process.env.PATH}` },
      encoding: 'utf8',
    });
    assert.match(out, /reloaded\s+dialplan reload/);
    assert.match(out, /reloaded\s+module reload res_pjsip\.so/);
    assert.match(out, /5 reload\(s\)/);

    const left = fs.readdirSync(spool).sort();
    assert.deepEqual(left, ['abcdef0123456789ab.res', 'notes.txt'], 'request consumed, stale result swept, stranger left alone');
    const answer = JSON.parse(fs.readFileSync(path.join(spool, 'abcdef0123456789ab.res'), 'utf8'));
    assert.equal(answer.ok, true);
    assert.equal(answer.wrote, 0);
    assert.equal(answer.reloads.length, 5);
    assert.ok(answer.reloads.every((r) => r.ok && /^dialplan reload|^module reload/.test(r.command)));
    assert.match(answer.at, /^\d{4}-\d{2}-\d{2}T/);
  });

  test('the sync names itself, so a refused spool write blames the right unit', () => {
    // The sync pushes PINs into the voicemail spool under a sandbox of its own.
    // When that sandbox refused it, the message blamed the portal's unit, and
    // on the host where this was found the portal's unit was already right.
    const src = fs.readFileSync(SCRIPT, 'utf8');
    assert.match(src, /process\.env\.PHONESYSTEM_UNIT \?\?= 'phonesystem-sync'/);
    // And the shipped unit lets it write there at all. The dash: a host whose
    // spool is elsewhere must not fail to start over a path it does not have.
    const unit = fs.readFileSync(path.join(ROOT, 'deploy/systemd/phonesystem-sync.service'), 'utf8');
    assert.match(unit, /^ReadWritePaths=-\/var\/spool\/asterisk\/voicemail$/m);
  });

  test('the installer writes the unit with the voicemail spool it was told about', (t) => {
    // install-sync.sh insists on root because on a real host it writes
    // /etc/systemd/system and /etc/asterisk; here every path is a scratch
    // directory and systemctl is a stand-in that accepts everything.
    if (typeof process.getuid !== 'function' || process.getuid() !== 0) {
      t.skip('install-sync.sh checks for root');
      return;
    }
    const units = path.join(dir, 'units');
    const astEtc = path.join(dir, 'ast-etc');
    const vmDir = path.join(dir, 'vm-spool');
    const bin = path.join(dir, 'bin-install');
    for (const d of [units, astEtc, vmDir, bin]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(astEtc, 'extensions.conf'), '[general]\n');
    fs.writeFileSync(path.join(astEtc, 'pjsip.conf'), '[global]\n');
    for (const tool of ['systemctl', 'journalctl']) {
      fs.writeFileSync(path.join(bin, tool), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    }
    // No `asterisk` on this PATH: the installer takes its "not installed"
    // branch rather than talking to a switch.
    const out = execFileSync('bash', [path.join(ROOT, 'scripts/install-sync.sh')], {
      cwd: ROOT,
      env: {
        ...process.env,
        SYSTEMD_UNIT_DIR: units,
        ASTERISK_ETC: astEtc,
        VOICEMAIL_DIR: vmDir,
        PATH: `${bin}:${process.env.PATH}`,
      },
      encoding: 'utf8',
    });
    const esc = (v) => v.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    assert.match(out, new RegExp(`voicemail: ${esc(vmDir)}`));

    const unit = fs.readFileSync(path.join(units, 'phonesystem-sync.service'), 'utf8');
    assert.match(unit, new RegExp(`^ReadWritePaths=-${esc(vmDir)}$`, 'm'),
      'the sync must be allowed to write the spool it pushes PINs into');
    // The apply directory exists only while the portal runs, so it is named
    // with the dash: without it a sync that fires while the portal is down
    // fails to start at all (226/NAMESPACE).
    assert.match(unit, /^ReadWritePaths=-\/run\/phonesystem$/m, 'and to answer the Apply button');
    assert.match(unit, new RegExp(`^ReadWritePaths=${esc(astEtc)}$`, 'm'));
    assert.match(unit, /^ProtectSystem=strict$/m);
    assert.ok(fs.existsSync(path.join(units, 'phonesystem-sync.timer')));
    // The include lines it added to the switch's own files.
    assert.match(fs.readFileSync(path.join(astEtc, 'extensions.conf'), 'utf8'), /#include "extensions\.d\/\*\.conf"/);
  });

  test('a dry run does not consume a request it will not act on', () => {
    const spool = path.join(dir, 'apply-dry');
    fs.mkdirSync(spool, { recursive: true });
    fs.writeFileSync(path.join(spool, 'abcdef0123456789ab.req'), 'apply\n');
    execFileSync(process.execPath, [SCRIPT, '--dry-run'], {
      cwd: ROOT,
      env: { ...process.env, DB_PATH: dbPath, ASTERISK_ETC: etc, APPLY_SPOOL: spool },
      encoding: 'utf8',
    });
    assert.deepEqual(fs.readdirSync(spool), ['abcdef0123456789ab.req']);
  });
});
