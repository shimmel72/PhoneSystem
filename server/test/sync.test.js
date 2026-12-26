import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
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

/** The same run, with stderr kept: the wake warning is written there. */
const syncBoth = (env = {}, ...extra) =>
  spawnSync(process.execPath, [SCRIPT, '--no-reload', ...extra], {
    cwd: ROOT,
    env: { ...process.env, DB_PATH: dbPath, ASTERISK_ETC: etc, ...env },
    encoding: 'utf8',
  });

/** Runs a script against the scratch database, in the server's own directory. */
const inDb = (source) =>
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const { db, migrate } = await import(${JSON.stringify(path.join(ROOT, 'server/src/db/index.js'))});\n${source}`,
    ],
    { cwd: path.join(ROOT, 'server'), env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
  );

/**
 * A fresh scratch /etc/asterisk and database, with two accounts, each with an
 * extension, a device and a number -- enough for every renderer to produce
 * something. Each describe below makes its own and removes it after, so none
 * of them depends on what another left behind.
 */
function freshScratch() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-test-'));
  etc = path.join(dir, 'etc');
  dbPath = path.join(dir, 'test.db');
  fs.mkdirSync(etc, { recursive: true });
  inDb(`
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
  `);
}

const removeScratch = () => fs.rmSync(dir, { recursive: true, force: true });

describe('pushing configuration to Asterisk', () => {
  before(freshScratch);
  after(removeScratch);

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

  test('a switch with no confbridge.conf is given the paging profiles, once, and the module is loaded', () => {
    // Page() is a conference. app_page gives up before dialling anything if
    // ConfBridge is not registered, and app_confbridge declines to load
    // without confbridge.conf -- so on a switch built without `make samples`
    // a page answered and hung up in the same second. The first run above
    // wrote the file; here a fresh /etc/asterisk shows the write and the
    // load, and the next run leaves both alone.
    const file = path.join(etc, 'confbridge.conf');
    assert.ok(fs.existsSync(file), 'the shipped file was not installed');
    const shipped = fs.readFileSync(path.join(ROOT, 'deploy/asterisk/confbridge.conf'), 'utf8');
    assert.equal(fs.readFileSync(file, 'utf8'), shipped);
    // The two profiles Page() names by default, and nothing a page must not have.
    assert.match(shipped, /^\[default_user\]\ntype=user/m);
    assert.match(shipped, /^\[default_bridge\]\ntype=bridge/m);
    assert.match(shipped, /^music_on_hold_when_empty=no/m);
    assert.match(shipped, /^announce_user_count=no/m);

    const etc2 = path.join(dir, 'etc-page');
    fs.mkdirSync(etc2, { recursive: true });
    const bin = path.join(dir, 'bin-page');
    fs.mkdirSync(bin, { recursive: true });
    const seen = path.join(dir, 'page-seen');
    fs.writeFileSync(path.join(bin, 'asterisk'), `#!/bin/sh\necho "$2" >> ${seen}\necho "Loaded $2"\n`, { mode: 0o755 });
    const run = () => execFileSync(process.execPath, [SCRIPT], {
      cwd: ROOT,
      env: { ...process.env, DB_PATH: dbPath, ASTERISK_ETC: etc2, PATH: `${bin}:${process.env.PATH}` },
      encoding: 'utf8',
    });
    const out = run();
    assert.match(out, /wrote\s+\S+confbridge\.conf/);
    assert.match(out, /reloaded\s+module load app_confbridge\.so/);
    // And app_page after it: it requires app_confbridge, so the loader
    // refused it at the same boot, and loading app_confbridge alone leaves
    // "No application 'Page'" exactly as it was.
    assert.match(out, /reloaded\s+module load app_page\.so/);
    const order = fs.readFileSync(seen, 'utf8');
    assert.match(order, /^module load app_confbridge\.so$/m);
    assert.ok(order.indexOf('module load app_confbridge.so') < order.indexOf('module load app_page.so'), 'the dependency first');
    // A file that exists is the switch's own: not rewritten, not reloaded.
    fs.writeFileSync(file, '[general]\n\n[default_user]\ntype=user\n\n[default_bridge]\ntype=bridge\nmax_members=5\n');
    const again = run();
    assert.doesNotMatch(again, /confbridge/);
    assert.match(fs.readFileSync(path.join(etc2, 'confbridge.conf'), 'utf8'), /Page\(\) needs/, 'etc2 keeps the copy it was given');
  });

  test('a module that turns out to be running already is reloaded rather than reported', () => {
    // `module load` on a module that is loaded answers "already loaded and
    // running" and "Unable to load module" -- on stdout, exit 0. That is not a
    // failure; it is a switch on which the file just written is not yet the
    // one in force, and a reload is what makes it so.
    const etc2 = path.join(dir, 'etc-page2');
    fs.mkdirSync(etc2, { recursive: true });
    const bin = path.join(dir, 'bin-page2');
    fs.mkdirSync(bin, { recursive: true });
    const seen = path.join(dir, 'page2-seen');
    fs.writeFileSync(
      path.join(bin, 'asterisk'),
      `#!/bin/sh\necho "$2" >> ${seen}\ncase "$2" in\n  "module load app_confbridge.so") echo "Module 'app_confbridge.so' already loaded and running."; echo "Unable to load module app_confbridge.so";;\n  "module load app_page.so") echo "Module 'app_page.so' already loaded and running."; echo "Unable to load module app_page.so";;\n  *) echo "Loaded $2";;\nesac\n`,
      { mode: 0o755 },
    );
    const out = execFileSync(process.execPath, [SCRIPT], {
      cwd: ROOT,
      env: { ...process.env, DB_PATH: dbPath, ASTERISK_ETC: etc2, PATH: `${bin}:${process.env.PATH}` },
      encoding: 'utf8',
    });
    const cmds = fs.readFileSync(seen, 'utf8');
    assert.match(cmds, /^module load app_confbridge\.so$/m);
    assert.match(cmds, /^module reload app_confbridge\.so$/m);
    assert.match(cmds, /^module reload app_page\.so$/m);
    assert.doesNotMatch(out, /FAILED|failed/);
  });

  test('a paging module that will not load at all is a failure, not a reload', () => {
    // "Unable to load module" with no "already loaded" beside it is a module
    // that was not built. The sync has to say so and exit non-zero, because
    // the file it just wrote is fine and the page still cannot be placed.
    const etc2 = path.join(dir, 'etc-page3');
    fs.mkdirSync(etc2, { recursive: true });
    const bin = path.join(dir, 'bin-page3');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(
      path.join(bin, 'asterisk'),
      `#!/bin/sh\ncase "$2" in\n  "module load app_page.so") echo "Unable to load module app_page.so";;\n  *) echo "Loaded $2";;\nesac\n`,
      { mode: 0o755 },
    );
    let out = '';
    let status = 0;
    try {
      out = execFileSync(process.execPath, [SCRIPT], {
        cwd: ROOT,
        env: { ...process.env, DB_PATH: dbPath, ASTERISK_ETC: etc2, PATH: `${bin}:${process.env.PATH}` },
        encoding: 'utf8',
        stdio: 'pipe',
      });
    } catch (err) {
      status = err.status;
      out = `${err.stdout}${err.stderr}`;
    }
    assert.equal(status, 1);
    assert.match(out, /FAILED\s+module load app_page\.so: app_page\.so could not be loaded -- was it built/);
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
    assert.match(out, /6 reload\(s\)/);

    const left = fs.readdirSync(spool).sort();
    assert.deepEqual(left, ['abcdef0123456789ab.res', 'notes.txt'], 'request consumed, stale result swept, stranger left alone');
    const answer = JSON.parse(fs.readFileSync(path.join(spool, 'abcdef0123456789ab.res'), 'utf8'));
    assert.equal(answer.ok, true);
    assert.equal(answer.wrote, 0);
    assert.equal(answer.reloads.length, 6);
    assert.ok(answer.reloads.every((r) => r.ok && /^dialplan reload|^module reload/.test(r.command)));
    assert.match(answer.at, /^\d{4}-\d{2}-\d{2}T/);
  });

  test('a request from a save says sync, and reloads only what changed -- here, nothing', () => {
    // The other kind of request: a save in the portal, debounced, asking for
    // the run the timer would have made, now. Nothing changed on disk, so
    // nothing is reloaded -- an estate where every click reloaded PJSIP
    // would be one where every click made every phone re-register. Consumed
    // and answered all the same, and read as `apply` when it says nothing
    // recognisable, which is what an older portal wrote.
    const spool = path.join(dir, 'apply-sync');
    fs.mkdirSync(spool, { recursive: true });
    fs.writeFileSync(path.join(spool, '0123456789abcdef01.req'), 'sync\n');
    const bin = path.join(dir, 'bin-sync');
    fs.mkdirSync(bin, { recursive: true });
    const seen = path.join(dir, 'sync-seen');
    fs.writeFileSync(path.join(bin, 'asterisk'), `#!/bin/sh\necho "$2" >> ${seen}\necho "Module reloaded."\n`, { mode: 0o755 });
    const run = () => execFileSync(process.execPath, [SCRIPT], {
      cwd: ROOT,
      env: { ...process.env, DB_PATH: dbPath, ASTERISK_ETC: etc, APPLY_SPOOL: spool, PATH: `${bin}:${process.env.PATH}` },
      encoding: 'utf8',
    });
    const out = run();
    assert.doesNotMatch(out, /reloaded\s+/, 'nothing changed, so a sync request reloads nothing');
    // No command that changes anything. What an unchanged run does send the
    // switch are questions it answers by reading -- which codecs it converts,
    // and whether 911 has a road off it -- asked every run because they are
    // facts about the switch and not about what this run wrote.
    const sent = fs.existsSync(seen) ? fs.readFileSync(seen, 'utf8').trim().split('\n') : [];
    assert.deepEqual(
      sent.filter((cmd) => !/^(?:pjsip (?:list endpoints|show endpoint telnyx-emergency)|core waitfullybooted|core show translation)$/.test(cmd)),
      [],
      'a CLI command that is not one of the questions',
    );
    assert.ok(!sent.some((cmd) => /reload|load/i.test(cmd)), 'nothing changed, and the switch was told to reload');
    assert.deepEqual(fs.readdirSync(spool).sort(), ['0123456789abcdef01.res'], 'consumed and answered');
    const answer = JSON.parse(fs.readFileSync(path.join(spool, '0123456789abcdef01.res'), 'utf8'));
    assert.equal(answer.ok, true);
    assert.equal(answer.reloads.length, 0);

    // An unrecognised body is the button.
    fs.unlinkSync(path.join(spool, '0123456789abcdef01.res'));
    fs.writeFileSync(path.join(spool, '0123456789abcdef02.req'), 'whatever\n');
    const forced = run();
    assert.match(forced, /6 reload\(s\)/);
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

/**
 * The wake step, and being told when it is missing.
 *
 * renderMobileWake() writes nothing when no push provider is configured in the
 * sync's environment -- correct for a switch with no apps, and a silent
 * disaster for one with apps: every call to a mobile line rings out, the
 * portal's own process still reports push as configured, and the only
 * evidence is the absence of a context in a generated file. So the sync says
 * so, in the journal the timer writes, and this is the test that it does.
 */
describe('warning when a dialplan cannot wake the apps on it', () => {
  const PEM = (edge) => `-----${edge} PRIVATE` + ' KEY-----';
  let keyFile;

  before(() => {
    freshScratch();
    // A mobile install on account 1, which is what makes the wake matter.
    inDb(`
      const ext = db.prepare('SELECT id FROM extensions WHERE tenant_id=1').get();
      // Beside the desk phone the account already has, it rings with it --
      // unless its own Do Not Disturb is on, see the last test in this block.
      const app = db.prepare(\`INSERT INTO devices (tenant_id,extension_id,label,kind,sip_username,sip_password,status)
                  VALUES (1,?,'Phone','mobile','alpha-app-1','s3cret','active')\`).run(ext.id);
      // A push token, as an app that has signed in has, and a desk phone
      // that has registered.
      db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,tenant_id)
                  VALUES (70,'phone@alpha.example','Phone',' ','customer_user',1)\`).run();
      db.prepare(\`INSERT INTO push_tokens (tenant_id,user_id,device_id,platform,token,token_hash,status)
                  VALUES (1,70,?,'android','tok-alpha','hash-alpha','active')\`).run(app.lastInsertRowid);
      db.prepare("UPDATE devices SET last_seen_at = datetime('now') WHERE sip_username = 'alpha-1001'").run();
    `);
    keyFile = path.join(dir, 'fcm.json');
    fs.writeFileSync(keyFile, JSON.stringify({
      type: 'service_account',
      project_id: 'p',
      client_email: 'push@p.iam.gserviceaccount.com',
      private_key: `${PEM('BEGIN')}\nx\n${PEM('END')}\n`,
    }));
  });

  after(removeScratch);

  test('says which account, how many installs, and why', () => {
    const run = syncBoth({ FCM_SERVICE_ACCOUNT: '', APNS_KEY: '', APNS_KEY_ID: '', APNS_TEAM_ID: '' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /WARNING\s+T1: 1 mobile app install\(s\) and no wake step/);
    assert.match(run.stderr, /no push provider is configured/);
    assert.match(run.stderr, /1 account\(s\) have mobile apps this dialplan cannot wake/);
    // And the file it wrote really has no wake in it -- the warning is about
    // the dialplan, not about the environment in the abstract.
    const dialplan = fs.readFileSync(path.join(etc, 'extensions.d', 'tenant-1.conf'), 'utf8');
    assert.doesNotMatch(dialplan, /\[mobwake-1\]/);
  });

  test('names the credential problem when there is one', () => {
    const run = syncBoth({ FCM_SERVICE_ACCOUNT: path.join(dir, 'nope.json') });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /FCM_SERVICE_ACCOUNT is .*nope\.json and there is no file there/);
  });

  test('is silent, and writes the wake, once push is configured', () => {
    const run = syncBoth({ FCM_SERVICE_ACCOUNT: keyFile, MOBILE_WAKE_SECONDS: '8' });
    assert.equal(run.status, 0, run.stderr);
    assert.doesNotMatch(run.stderr, /WARNING/);
    const dialplan = fs.readFileSync(path.join(etc, 'extensions.d', 'tenant-1.conf'), 'utf8');
    assert.match(dialplan, /\[mobwake-1\]/);
    assert.match(dialplan, /UserEvent\(PushWake/);
  });

  test('an account with no apps is never warned about', () => {
    const run = syncBoth({ FCM_SERVICE_ACCOUNT: '' });
    assert.doesNotMatch(run.stderr, /T2:/);
  });

  test('an app on Do Not Disturb is not an install to warn about', () => {
    // Not dialled, so not woken -- that is the app's Do Not Disturb working
    // rather than a wake step missing, and a warning would send somebody
    // looking for a push problem the account does not have.
    inDb(`db.prepare("UPDATE devices SET dnd = 1 WHERE sip_username = 'alpha-app-1'").run();`);
    try {
      const run = syncBoth({ FCM_SERVICE_ACCOUNT: '', APNS_KEY: '', APNS_KEY_ID: '', APNS_TEAM_ID: '' });
      assert.equal(run.status, 0, run.stderr);
      assert.doesNotMatch(run.stderr, /WARNING\s+T1:/);
      assert.doesNotMatch(run.stderr, /cannot wake/);
    } finally {
      inDb(`db.prepare("UPDATE devices SET dnd = 0 WHERE sip_username = 'alpha-app-1'").run();`);
    }
  });
});

/**
 * A checkout ahead of the portal that runs it.
 *
 * git pull hands the timer this generator the next minute; the portal's own
 * process, which is what migrates the database, keeps running the old code
 * until somebody restarts it. In between, every minute, new code meets a
 * database without the newest column the ring rule reads -- devices.dnd.
 */
describe('a database the portal has not migrated yet', () => {
  before(() => {
    freshScratch();
    inDb(`
      db.exec('DROP VIEW ast_queue_members');
      db.exec('ALTER TABLE devices DROP COLUMN dnd');
      db.exec(\`CREATE VIEW ast_queue_members AS
        SELECT m.id AS uniqueid, 'PJSIP/' || d.sip_username AS interface
          FROM queue_members m JOIN devices d ON d.extension_id = m.extension_id\`);
    `);
  });

  after(removeScratch);

  test('is rendered rather than failed every minute until the restart', () => {
    const run = syncBoth();
    assert.equal(run.status, 0, run.stderr);
    assert.doesNotMatch(run.stderr, /no such column/);
    const dialplan = fs.readFileSync(path.join(etc, 'extensions.d', 'tenant-1.conf'), 'utf8');
    assert.match(dialplan, /Dial\(PJSIP\/alpha-1001,/, 'the handset rings as it did');
  });

  test('and the restart adds the column, with the rule behind it', () => {
    const out = inDb(`
      migrate();
      console.log('COLUMN=' + db.prepare('PRAGMA table_info(devices)').all().some((c) => c.name === 'dnd'));
      console.log('VIEW=' + db.prepare("SELECT sql FROM sqlite_master WHERE name = 'ast_queue_members'").get().sql.includes('d.dnd'));
    `).toString();
    assert.match(out, /COLUMN=true/);
    assert.match(out, /VIEW=true/);
    const run = syncBoth();
    assert.equal(run.status, 0, run.stderr);
  });
});

/**
 * The AMI read class, which decides whether the portal is sent a UserEvent at
 * all.
 *
 * The manager.conf this platform shipped for years granted
 * system,call,cdr,reporting,agent and not `user`. Asterisk does not refuse a
 * login that lacks a class and there is no way to ask for an event and be told
 * no: it simply never arrives. So a switch set up from that file raised a
 * PushWake on every call to a mobile line and woke nothing, while the
 * provider, the token, the dialplan and the portal each checked out on their
 * own. Nothing else in the deployment ever rewrites manager.conf, so a switch
 * installed before the template was fixed stays broken forever.
 *
 * The file holds the AMI secret, so it is repaired a line at a time rather
 * than replaced with the shipped one.
 */
describe('repairing the AMI read class', () => {
  before(freshScratch);
  after(removeScratch);

  const conf = () => path.join(etc, 'manager.conf');
  const shipped = (read) =>
    '[general]\nenabled  = yes\nport     = 5038\nbindaddr = 127.0.0.1\n\n' +
    `[portal]\nsecret = hunter2\ndeny   = 0.0.0.0/0.0.0.0\nread   = ${read}\n` +
    'write  = system,call,originate\n';

  test('grants "user" to an account that shipped without it', () => {
    fs.writeFileSync(conf(), shipped('system,call,cdr,reporting,agent'));
    assert.match(sync(), /wrote\s+\S+manager\.conf/);
    const after = fs.readFileSync(conf(), 'utf8');
    assert.match(after, /^read   = system,call,cdr,reporting,agent,user$/m);
    // The secret is the operator's; the rest of the file is the switch's.
    assert.match(after, /^secret = hunter2$/m);
    assert.match(after, /^write  = system,call,originate$/m);
    assert.match(after, /^enabled  = yes$/m);
  });

  test('grants "agent" too, which carries the queue events the reports are made of', () => {
    fs.writeFileSync(conf(), shipped('system,call,cdr,reporting,user'));
    assert.match(sync(), /wrote\s+\S+manager\.conf/);
    assert.match(fs.readFileSync(conf(), 'utf8'), /^read   = system,call,cdr,reporting,user,agent$/m);
    fs.writeFileSync(conf(), shipped('system,call,cdr,reporting,agent,user'));
  });

  test('a second run leaves the repaired file alone', () => {
    assert.doesNotMatch(sync(), /manager\.conf/);
    assert.match(fs.readFileSync(conf(), 'utf8'), /^read   = \S*,user$/m);
  });

  test('an account granted "all" already hears everything', () => {
    fs.writeFileSync(conf(), shipped('all'));
    assert.doesNotMatch(sync(), /manager\.conf/);
    assert.match(fs.readFileSync(conf(), 'utf8'), /^read   = all$/m);
  });

  test('a comment on the read line survives being repaired', () => {
    fs.writeFileSync(conf(), '[portal]\nsecret = s\nread = system,call  ; what we hear\n');
    sync();
    assert.match(fs.readFileSync(conf(), 'utf8'), /^read = system,call,user,agent  ; what we hear$/m);
  });

  test('no other manager account is touched', () => {
    fs.writeFileSync(conf(), `${shipped('system,call')}\n[monitoring]\nsecret = other\nread   = system\n`);
    sync();
    const after = fs.readFileSync(conf(), 'utf8');
    assert.match(after, /^read   = system,call,user,agent$/m);
    assert.match(after, /\[monitoring\]\nsecret = other\nread   = system\n/);
  });

  test('the account the portal actually logs in as is the one repaired', () => {
    fs.writeFileSync(conf(), '[portal]\nread = system\n\n[pbx]\nsecret = s\nread = system,call\n');
    syncBoth({ AMI_USER: 'pbx' });
    const after = fs.readFileSync(conf(), 'utf8');
    assert.match(after, /\[pbx\]\nsecret = s\nread = system,call,user,agent\n/);
    assert.match(after, /\[portal\]\nread = system\n/);
  });

  test('a dry run says what it would do and writes nothing', () => {
    const before = shipped('system,call');
    fs.writeFileSync(conf(), before);
    assert.match(sync('--dry-run'), /would write\s+\S+manager\.conf/);
    assert.equal(fs.readFileSync(conf(), 'utf8'), before);
  });

  test('a switch with no manager.conf is left to the doctor', () => {
    fs.rmSync(conf());
    assert.doesNotMatch(sync(), /manager\.conf/);
    assert.ok(!fs.existsSync(conf()), 'a file was invented, secret and all');
  });

  /**
   * The stand-in switch, asked what it loaded. READ_PERM is what it answers
   * for the portal account, so one script serves a switch that is behind the
   * file and one that is not.
   */
  const staleSwitch = (readPerm, etcDir) => {
    const bin = path.join(dir, `bin-${path.basename(etcDir)}`);
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(
      path.join(bin, 'asterisk'),
      [
        '#!/bin/sh',
        'case "$2" in',
        '  "manager show user portal") printf "   username: portal\\n  read perm: %s\\n" "$READ_PERM" ;;',
        '  *) echo "Reloaded" ;;',
        'esac',
      ].join('\n'),
      { mode: 0o755 },
    );
    return execFileSync(process.execPath, [SCRIPT], {
      cwd: ROOT,
      env: { ...process.env, DB_PATH: dbPath, ASTERISK_ETC: etcDir, PATH: `${bin}:${process.env.PATH}`, READ_PERM: readPerm },
      encoding: 'utf8',
    });
  };

  test('a switch that has not read a correct file is made to', () => {
    // The file grants it and the running switch, asked, does not: the gap a
    // hand edit without a reload leaves, which the doctor could only report
    // and which stayed open for a week of somebody being told to run one
    // command. The file itself is right and must be left alone.
    const etc2 = path.join(dir, 'etc-stale');
    fs.mkdirSync(etc2, { recursive: true });
    fs.writeFileSync(path.join(etc2, 'manager.conf'), shipped('system,call,cdr,reporting,agent,user'));
    const out = staleSwitch('system,call,cdr,reporting,agent', etc2);
    assert.match(out, /stale\s+\S+manager\.conf/);
    assert.match(out, /reloaded\s+manager reload/);
    assert.doesNotMatch(out, /wrote\s+\S+manager\.conf/);
  });

  test('a switch that has read a correct file is not reloaded for it', () => {
    const etc2 = path.join(dir, 'etc-current');
    fs.mkdirSync(etc2, { recursive: true });
    fs.writeFileSync(path.join(etc2, 'manager.conf'), shipped('system,call,cdr,reporting,agent,user'));
    const out = staleSwitch('system,call,cdr,reporting,agent,user', etc2);
    assert.doesNotMatch(out, /stale/);
    assert.doesNotMatch(out, /manager reload/);
  });

  test('repairing it has the switch re-read its accounts', () => {
    // Without the reload the corrected line sits on disk while the portal
    // keeps the session it logged in on, with the permissions it held then.
    const etc2 = path.join(dir, 'etc-ami');
    fs.mkdirSync(etc2, { recursive: true });
    fs.writeFileSync(path.join(etc2, 'manager.conf'), shipped('system,call'));
    const bin = path.join(dir, 'bin-ami');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'asterisk'), '#!/bin/sh\necho "Reloaded $3"\n', { mode: 0o755 });
    const out = execFileSync(process.execPath, [SCRIPT], {
      cwd: ROOT,
      env: { ...process.env, DB_PATH: dbPath, ASTERISK_ETC: etc2, PATH: `${bin}:${process.env.PATH}` },
      encoding: 'utf8',
    });
    assert.match(out, /reloaded\s+manager reload/);
  });
});
