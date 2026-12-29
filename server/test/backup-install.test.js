import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ENCRYPTED_COLUMNS,
  STALE_AFTER_MS,
  backupChecks,
  backupSettings,
  fits,
  freeFloor,
  readStatus,
  retentionPlan,
} from '../../scripts/lib/backup.mjs';
import { parseEnv } from '../../scripts/lib/load-env.mjs';

/**
 * How the nightly backup gets onto a server, and what the doctor says of it.
 *
 * server/test/backup.test.js runs the backup and the restore themselves.
 * This is the rest: the timer scripts/update.sh installs, which has to be
 * put in once, left alone afterwards and never be why an update stopped; the
 * doctor's Backups section, which is the only way the owner learns that
 * nothing has been backed up for a week; the rule for which copies are kept,
 * where a mistake deletes the only one; and the settings, none of which may
 * have to be set.
 */

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const text = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let dir;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-backup-install-'));
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
/**
 * Where a command really is. Looked for in the system's own directories and
 * not on PATH: the machine running the tests may have put a wrapper of its
 * own ahead of one of these, which would not work on a PATH of one directory.
 */
const real = (cmd) => ['/usr/bin', '/bin', '/usr/local/bin'].map((d) => path.join(d, cmd)).find((file) => fs.existsSync(file)) ?? '';

describe('the settings', () => {
  const serverDir = '/opt/phonesystem/app/server';

  test('none has to be set: every one has the default the documents give', () => {
    const s = backupSettings({ env: {}, serverDir });
    assert.deepEqual(s.problems, []);
    assert.equal(s.dataDir, '/var/backups/phonesystem');
    assert.equal(s.keyDir, '/root/phonesystem-keys');
    assert.equal(s.mediaDir, '', 'recordings go nowhere until the owner says where');
    assert.equal(s.keepDaily, 14);
    assert.equal(s.keepWeekly, 8);
    assert.equal(s.minFreeBytes, null);
    assert.deepEqual(s.offsite, { rsync: '', rclone: '' });
    assert.deepEqual(s.keysOffsite, { rsync: '', rclone: '' });
    assert.equal(s.statusFile, '/var/lib/phonesystem/backup-status.json');
    // What is backed up is found where the server keeps it.
    assert.equal(s.dbPath, `${serverDir}/data/phonesystem.db`);
    assert.equal(s.keyFile, `${serverDir}/data/secret.key`);
    assert.equal(s.auditLog, `${serverDir}/data/audit.log`);
    assert.equal(s.asteriskEtc, '/etc/asterisk');
  });

  test('the database, its key and the media are where server/.env says they are', () => {
    const s = backupSettings({
      env: {
        DB_PATH: '/opt/phonesystem/data/phonesystem.db',
        RECORDINGS_DIR: '/var/spool/asterisk/monitor',
        VOICEMAIL_DIR: '/var/spool/asterisk/voicemail',
        FAX_DIR: '/var/spool/asterisk/fax',
        BACKUP_MEDIA_DIR: '/mnt/backup/media',
      },
      serverDir,
    });
    assert.equal(s.dbPath, '/opt/phonesystem/data/phonesystem.db');
    assert.equal(s.keyFile, '/opt/phonesystem/data/secret.key');
    assert.equal(s.auditLog, '/opt/phonesystem/data/audit.log');
    assert.equal(s.media.recordings, '/var/spool/asterisk/monitor');
    assert.equal(s.media['recordings-archive'], '/var/spool/asterisk/recordings-archive');
    assert.equal(s.media.voicemail, '/var/spool/asterisk/voicemail');
    assert.equal(s.media.fax, '/var/spool/asterisk/fax');
    assert.equal(s.media['reseller-forms'], '/opt/phonesystem/data/reseller-forms');
    assert.equal(s.media.chat, '/opt/phonesystem/data/chat');
    assert.equal(backupSettings({ env: { CHAT_MEDIA_DIR: '/mnt/chat' }, serverDir }).media.chat, '/mnt/chat');
    assert.equal(s.mediaDir, '/mnt/backup/media');
  });

  test('a value that cannot be used is said, and the default is used: never "keep nothing"', () => {
    const s = backupSettings({
      env: { BACKUP_KEEP_DAILY: '0', BACKUP_KEEP_WEEKLY: 'eight', BACKUP_MIN_FREE_MB: '2GB', BACKUP_OFFSITE_RCLONE: '--config=/tmp/x remote:' },
      serverDir,
    });
    assert.equal(s.keepDaily, 14);
    assert.equal(s.keepWeekly, 8);
    assert.equal(s.minFreeBytes, null);
    assert.equal(s.offsite.rclone, '');
    assert.equal(s.problems.length, 4);
    // Keeping no weekly copies is a choice somebody may make.
    assert.equal(backupSettings({ env: { BACKUP_KEEP_WEEKLY: '0' }, serverDir }).keepWeekly, 0);
  });

  test('server/.env.example documents every one of them, commented out', () => {
    const example = text('server/.env.example');
    for (const name of [
      'BACKUP_DIR', 'BACKUP_KEY_DIR', 'BACKUP_KEEP_DAILY', 'BACKUP_KEEP_WEEKLY', 'BACKUP_MIN_FREE_MB', 'BACKUP_MEDIA_DIR',
      'BACKUP_OFFSITE_RSYNC', 'BACKUP_OFFSITE_RCLONE', 'BACKUP_KEYS_OFFSITE_RSYNC', 'BACKUP_KEYS_OFFSITE_RCLONE', 'BACKUP_STATUS_FILE',
    ]) {
      assert.match(example, new RegExp(`^#${name}=`, 'm'), `${name} is in server/.env.example`);
      assert.doesNotMatch(example, new RegExp(`^${name}=`, 'm'), `${name} is not set by copying the example`);
    }
    // And the example, read as a server/.env, still gives the defaults.
    const env = parseEnv(example);
    const s = backupSettings({ env, serverDir });
    assert.equal(s.dataDir, '/var/backups/phonesystem');
    assert.equal(s.keyDir, '/root/phonesystem-keys');
    assert.deepEqual(s.problems, []);
  });

  test('the columns the key is proved against are the ones the server encrypts', () => {
    // The list is the server's, in encryptStoredSecrets. A column added there
    // and not here would be a credential the restore never tries its key on.
    const source = text('server/src/db/index.js');
    const body = source.slice(source.indexOf('function encryptStoredSecrets'));
    const list = body.slice(body.indexOf('const COLUMNS = ['), body.indexOf('];'));
    const columns = [...list.matchAll(/^\s*\['(\w+)', '(\w+)'\],/gm)].map((m) => [m[1], m[2]]);
    assert.ok(columns.length >= 9);
    assert.deepEqual(ENCRYPTED_COLUMNS, columns);
  });
});

describe('server/.env, read without being run', () => {
  test('parseEnv reads what the loader reads, and changes nothing in the environment', () => {
    const before = { ...process.env };
    const values = parseEnv('# a comment\nDB_PATH=/data/x.db\nQUOTED="a b"\n\nEMPTY=\n');
    assert.equal(values.DB_PATH, '/data/x.db');
    assert.equal(values.QUOTED, 'a b');
    assert.deepEqual({ ...process.env }, before);
  });
});

describe('which copies are kept', () => {
  const at = (y, m, d, h = 3, min = 30) => new Date(y, m - 1, d, h, min);
  const item = (date) => ({ name: `phonesystem-data-${date.toISOString()}`, at: date });
  /** One a night for `n` nights, ending on the 9th of December 2026, a Wednesday. */
  const nightly = (n) => Array.from({ length: n }, (_, i) => item(at(2026, 12, 9 - i)));

  test('fourteen days and eight weeks: twenty-two copies of a hundred nights', () => {
    const { keep, prune } = retentionPlan(nightly(100));
    assert.equal(keep.length, 22);
    assert.equal(prune.length, 78);
    // The fourteen newest, a night apart.
    assert.deepEqual(keep.slice(0, 14).map((i) => i.at.getTime()), nightly(14).map((i) => i.at.getTime()));
    // Then one a week, each the last night of its week.
    const weekly = keep.slice(14);
    for (const w of weekly) assert.equal(w.at.getDay(), 0, 'a Sunday');
    for (let i = 1; i < weekly.length; i++) {
      assert.equal(Math.round((weekly[i - 1].at - weekly[i].at) / 86_400_000), 7);
    }
    // And the week the oldest daily copy is in is not kept twice.
    assert.ok(weekly[0].at < keep[13].at);
    assert.notEqual(weekly[0].at.getDate(), 29, 'the 29th of November is in a week a daily copy already stands for');
  });

  test('of two the same night, the later', () => {
    const early = item(at(2026, 12, 9, 1, 0));
    const late = item(at(2026, 12, 9, 3, 30));
    const { keep, prune } = retentionPlan([early, late]);
    assert.deepEqual(keep, [late]);
    assert.deepEqual(prune, [early]);
  });

  test('days that have a copy, not days on the calendar: old copies are not removed for being old', () => {
    // Backups stopped two months ago. What is there is still the last
    // fourteen, and nothing removes it.
    const old = Array.from({ length: 10 }, (_, i) => item(at(2026, 10, 9 - i)));
    assert.equal(retentionPlan(old).prune.length, 0);
    // And tonight's does not push them out either.
    assert.equal(retentionPlan([item(at(2026, 12, 9)), ...old]).prune.length, 0);
  });

  test('there is no setting that keeps none, and the one named as good is kept whatever the count', () => {
    const items = nightly(30);
    for (const options of [{ keepDaily: 0, keepWeekly: 0 }, { keepDaily: -5, keepWeekly: -5 }, { keepDaily: NaN, keepWeekly: NaN }]) {
      const { keep } = retentionPlan(items, options);
      assert.ok(keep.length >= 1, JSON.stringify(options));
      assert.equal(keep[0], items[0], 'the newest');
    }
    const good = items[29];
    const { keep, prune } = retentionPlan(items, { keepDaily: 1, keepWeekly: 0, protect: [good.name] });
    assert.deepEqual(keep, [items[0], good]);
    assert.ok(!prune.includes(good));
    assert.deepEqual(retentionPlan([]), { keep: [], prune: [] });
  });
});

describe('the room a backup must leave', () => {
  const GB = 1024 ** 3;
  test('the larger of 2 GB and a twentieth of the disk, unless a floor is set', () => {
    assert.equal(freeFloor({ total: 20 * GB, minFreeBytes: null }), 2 * GB);
    assert.equal(freeFloor({ total: 400 * GB, minFreeBytes: null }), 20 * GB);
    assert.equal(freeFloor({ total: 400 * GB, minFreeBytes: 500 * 1024 ** 2 }), 500 * 1024 ** 2);
  });

  test('a backup fits only when what it needs still leaves the floor', () => {
    const room = { total: 40 * GB, free: 5 * GB };
    assert.equal(fits({ need: 2 * GB, room, minFreeBytes: null }).ok, true);
    assert.equal(fits({ need: 4 * GB, room, minFreeBytes: null }).ok, false);
    assert.equal(fits({ need: 3 * GB, room, minFreeBytes: null }).ok, true, 'exactly the floor left is enough');
    // A filesystem that will not say how full it is: tried, not refused for
    // ever. One that has no room says so itself when the write fails, and
    // that is a backup that failed and said why.
    assert.equal(fits({ need: 1, room: null, minFreeBytes: null }).ok, true);
  });
});

describe('the units', () => {
  const timer = text('deploy/systemd/phonesystem-backup.timer');
  const service = text('deploy/systemd/phonesystem-backup.service');

  test('nightly, not on the dot, and a night the server was off for is made up', () => {
    assert.match(timer, /^OnCalendar=\*-\*-\* 03:15:00$/m);
    assert.match(timer, /^RandomizedDelaySec=45min$/m);
    assert.match(timer, /^Persistent=true$/m);
    assert.match(timer, /^WantedBy=timers\.target$/m);
    // The timer starts the service of the same name, which is why neither
    // names the other.
    assert.doesNotMatch(timer, /^Unit=/m);
  });

  test('the service runs the backup once, as root, behind everything else', () => {
    assert.match(service, /^Type=oneshot$/m);
    assert.match(service, /^WorkingDirectory=\/opt\/phonesystem\/app$/m);
    assert.match(service, /^ExecStart=\/usr\/bin\/node scripts\/backup\.mjs$/m);
    assert.doesNotMatch(service, /^User=/m, 'root: what it reads is root\'s, and the key bundle is to be');
    assert.match(service, /^Nice=10$/m);
    // It has to write where the owner says and reach another machine, so it
    // is not given the sandbox that would stop either; and no [Install]: it
    // is the timer that is enabled.
    assert.doesNotMatch(service, /^ProtectSystem=strict$/m);
    assert.doesNotMatch(service, /^(PrivateNetwork|ProtectHome)=/m);
    assert.doesNotMatch(service, /^\[Install\]/m);
    // No setting and no secret is passed in: the script reads server/.env itself.
    assert.doesNotMatch(service, /EnvironmentFile|SECRET|PASSWORD/);
  });
});

describe('the update installs the timer', () => {
  const update = text('scripts/update.sh');
  const start = update.indexOf('# ---- a backup every night');
  const end = update.indexOf('# ---- push to the switch');

  test('before the configuration is pushed to the switch, so nothing after it can be skipped by it', () => {
    assert.ok(start > 0 && end > start);
  });
  const block = update.slice(start, end);

  /**
   * One update, on a server whose /etc/systemd/system is `units`. Returns
   * what it said, what systemctl was asked, and how it ended.
   */
  function runUpdate(name, { units, portal = true, systemctl = 'exit 0', install, app, node = true } = {}) {
    const t = path.join(dir, name);
    const etc = units ?? path.join(t, 'units');
    const appDir = app ?? path.join(ROOT);
    const bin = path.join(t, 'bin');
    fs.rmSync(bin, { recursive: true, force: true });
    fs.mkdirSync(bin, { recursive: true });
    fs.mkdirSync(etc, { recursive: true });
    const log = path.join(t, 'systemctl.log');
    const write = (cmd, body) => fs.writeFileSync(path.join(bin, cmd), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    write('systemctl', [
      `printf '%s\\n' "$*" >> ${q(log)}`,
      // Whether there is a portal on this machine at all.
      `if [ "$1" = list-unit-files ]; then exit ${portal ? 0 : 1}; fi`,
      systemctl,
    ].join('\n'));
    // install, without the -o and -g that only root can give.
    write('install', install ?? [
      'n=$#',
      'while [ "$n" -gt 0 ]; do',
      '  a=$1; shift; n=$((n - 1))',
      '  case $a in',
      '    -o|-g) shift; n=$((n - 1)) ;;',
      '    *) set -- "$@" "$a" ;;',
      '  esac',
      'done',
      `exec ${q(real('install'))} "$@"`,
    ].join('\n'));
    write('restorecon', `printf 'restorecon %s\\n' "$*" >> ${q(log)}`);
    // Everything else the block runs, and node only when this server has it.
    for (const cmd of ['sed', 'cmp', 'mktemp', 'rm', 'grep', 'dirname']) {
      assert.ok(real(cmd), `${cmd} is on this machine`);
      fs.symlinkSync(real(cmd), path.join(bin, cmd));
    }
    if (node) write('node', 'exit 0');

    assert.equal(block.split('\nBACKUP_UNITS=/etc/systemd/system\n').length, 2, 'the update no longer sets BACKUP_UNITS');
    const script = block.replace('\nBACKUP_UNITS=/etc/systemd/system\n', `\nBACKUP_UNITS=${q(etc)}\n`);
    const r = spawnSync(real('bash'), ['-c', [
      'set -euo pipefail',
      `say() { printf '%s\\n' "$*"; }`,
      `APP=${q(appDir)}`,
      `NPM=${q(path.join(t, 'nowhere', 'npm'))}`,
      script,
      'echo "the update carried on"',
    ].join('\n')], { encoding: 'utf8', env: { PATH: bin } });
    return {
      status: r.status,
      out: `${r.stdout}${r.stderr}`,
      calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [],
      etc,
      bin,
      unit: (file) => fs.readFileSync(path.join(etc, file), 'utf8'),
    };
  }

  /** What every run must be, whatever else happened: the update went on. */
  const carriedOn = (r) => {
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /the update carried on$/m);
  };

  test('the first time: both units, with where this checkout and node really are, and the timer switched on', () => {
    const r = runUpdate('first');
    carriedOn(r);
    assert.deepEqual(fs.readdirSync(r.etc).sort(), ['phonesystem-backup.service', 'phonesystem-backup.timer']);
    const service = r.unit('phonesystem-backup.service');
    assert.match(service, new RegExp(`^WorkingDirectory=${ROOT.replace(/[.]/g, '\\.')}$`, 'm'));
    assert.match(service, new RegExp(`^ExecStart=${path.join(r.bin, 'node').replace(/[.]/g, '\\.')} scripts/backup\\.mjs$`, 'm'));
    assert.doesNotMatch(service, /\/opt\/phonesystem\/app|\/usr\/bin\/node/, 'nothing still names the path it was written with');
    assert.equal(fs.statSync(path.join(r.etc, 'phonesystem-backup.timer')).mode & 0o777, 0o644);
    assert.equal(r.unit('phonesystem-backup.timer'), text('deploy/systemd/phonesystem-backup.timer').replaceAll('/opt/phonesystem/app', ROOT));

    assert.ok(r.calls.includes('daemon-reload'));
    assert.ok(r.calls.includes('enable --now phonesystem-backup.timer'));
    assert.ok(r.calls.indexOf('daemon-reload') < r.calls.indexOf('enable --now phonesystem-backup.timer'));
    assert.ok(r.calls.some((c) => c.startsWith('restorecon -F ')), 'SELinux\'s labels are put right on the new units');
    // The first backup is the timer's: the update takes none.
    assert.ok(!r.calls.some((c) => /^(start|restart) /.test(c)), r.calls.join(' | '));
    assert.match(r.out, /Installed a nightly backup \(phonesystem-backup\.timer\)\. The first one is taken tonight/);
    assert.match(r.out, /sudo systemctl start phonesystem-backup$/m);
    assert.match(r.out, /docs\/backup-restore\.md$/m);
  });

  test('every time after: nothing is written, nothing is reloaded, nothing is said', () => {
    const first = runUpdate('again');
    const before = fs.statSync(path.join(first.etc, 'phonesystem-backup.timer')).mtimeMs;
    const r = runUpdate('again', { units: first.etc });
    carriedOn(r);
    assert.equal(r.out.trim(), 'the update carried on');
    const calls = r.calls.slice(first.calls.length);
    assert.deepEqual(calls, ['list-unit-files phonesystem.service']);
    // The doctor counts two days from when the timer was installed, by this
    // file's date: an update that rewrote it would start the count again.
    assert.equal(fs.statSync(path.join(first.etc, 'phonesystem-backup.timer')).mtimeMs, before);
  });

  test('a timer somebody switched off stays off, and a unit that has drifted is put back without switching it on', () => {
    const first = runUpdate('drifted');
    fs.appendFileSync(path.join(first.etc, 'phonesystem-backup.service'), '# edited by hand\n');
    const r = runUpdate('drifted', { units: first.etc });
    carriedOn(r);
    const calls = r.calls.slice(first.calls.length);
    assert.doesNotMatch(r.unit('phonesystem-backup.service'), /edited by hand/);
    assert.ok(calls.includes('daemon-reload'));
    assert.ok(!calls.some((c) => c.startsWith('enable')), 'switching it on is done once, when it is first installed');
    assert.doesNotMatch(r.out, /Installed a nightly backup/);
  });

  test('a drop-in of the owner\'s own is never touched', () => {
    const first = runUpdate('dropin');
    const dropin = path.join(first.etc, 'phonesystem-backup.timer.d');
    fs.mkdirSync(dropin);
    fs.writeFileSync(path.join(dropin, 'override.conf'), '[Timer]\nOnCalendar=\nOnCalendar=*-*-* 01:00:00\n');
    carriedOn(runUpdate('dropin', { units: first.etc }));
    assert.equal(fs.readFileSync(path.join(dropin, 'override.conf'), 'utf8'), '[Timer]\nOnCalendar=\nOnCalendar=*-*-* 01:00:00\n');
  });

  test('a machine with no portal service -- a laptop, a build box -- gets no timer', () => {
    const r = runUpdate('no-portal', { portal: false });
    carriedOn(r);
    assert.deepEqual(fs.readdirSync(r.etc), []);
    assert.deepEqual(r.calls, ['list-unit-files phonesystem.service']);
  });

  test('a unit that cannot be written does not stop the update, and says nothing is backing the server up', () => {
    const r = runUpdate('cannot-write', { install: 'exit 1' });
    carriedOn(r);
    assert.match(r.out, /The nightly backup timer could NOT be installed, so nothing is backing this server up\./);
    assert.ok(!r.calls.some((c) => c.startsWith('enable')), 'a timer with no unit behind it is not switched on');
  });

  test('a timer that will not start does not stop the update, and says what to type', () => {
    const r = runUpdate('cannot-start', { systemctl: 'if [ "$1" = enable ]; then exit 1; fi\nexit 0' });
    carriedOn(r);
    assert.match(r.out, /the timer did not start\. Nothing is backing this server up until it does:/);
    assert.match(r.out, /sudo systemctl enable --now phonesystem-backup\.timer$/m);
  });

  test('no node to be found, or a checkout somewhere a unit file cannot name: not installed, and the update goes on', () => {
    const none = runUpdate('no-node', { node: false });
    carriedOn(none);
    assert.match(none.out, /could NOT be installed/);
    assert.deepEqual(fs.readdirSync(none.etc), []);

    // A path with a space in it would be two words to systemd and a
    // different command to sed.
    const odd = path.join(dir, 'odd path', 'app|x');
    fs.mkdirSync(path.join(odd, 'deploy'), { recursive: true });
    fs.mkdirSync(path.join(odd, 'scripts'));
    fs.cpSync(path.join(ROOT, 'deploy', 'systemd'), path.join(odd, 'deploy', 'systemd'), { recursive: true });
    fs.writeFileSync(path.join(odd, 'scripts', 'backup.mjs'), '');
    const r = runUpdate('odd-app', { app: odd });
    carriedOn(r);
    assert.match(r.out, /could NOT be installed/);
    assert.deepEqual(fs.readdirSync(r.etc), []);
  });

  test('the script still parses', () => {
    const r = spawnSync(real('bash'), ['-n', path.join(ROOT, 'scripts/update.sh')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  });
});

describe('the doctor: Backups', () => {
  const now = new Date('2026-12-09T15:00:00Z');
  const ago = (hours) => new Date(now - hours * 3_600_000).toISOString();
  const cmd = {
    backup: '/opt/phonesystem/app/scripts/backup.mjs',
    update: 'sudo /opt/phonesystem/app/scripts/update.sh',
    doc: '/opt/phonesystem/app/docs/backup-restore.md',
    doctor: 'sudo node /opt/phonesystem/app/scripts/asterisk-doctor.mjs',
  };
  const settings = (env = {}) => backupSettings({ env, serverDir: '/opt/phonesystem/app/server' });
  const running = { installed: true, active: true, state: 'active', since: ago(24 * 30) };

  /** A status file as a good run leaves it, `hours` ago, with anything changed. */
  const status = (hours = 11, change = {}) => ({
    version: 1,
    startedAt: ago(hours),
    finishedAt: ago(hours),
    ok: true,
    error: null,
    refused: false,
    lastGood: {
      at: ago(hours),
      file: '/var/backups/phonesystem/phonesystem-data-20261209T034100Z.tar.gz',
      bytes: 3_400_000,
      counts: { accounts: 3, lines: 41, numbers: 12, invoices: 7 },
    },
    keys: { state: 'written', proof: 'proved', keySource: 'file', sameDirectory: false, sameFilesystem: false, copiedOffServer: null },
    media: { state: 'not-configured' },
    offsite: { configured: false, ok: null, results: [], lastOkAt: null },
    skipped: [],
    warnings: [],
    ...change,
  });

  /** The doctor's lines for one state of the server, by name. */
  function lines({ timer = running, file = status(), read, present = true, env = {}, systemd = true } = {}) {
    const out = backupChecks({
      now,
      systemd,
      timer,
      read: read ?? (file ? { state: 'ok', status: file } : { state: 'missing' }),
      present,
      settings: settings(env),
      say: cmd,
    });
    for (const line of out) {
      assert.ok(['ok', 'warn', 'bad'].includes(line.level), line.name);
      // Every line that is not "fine" says what to do about it.
      if (line.level !== 'ok') assert.ok(line.fix && line.fix.length > 10, `${line.name} says what to type next`);
    }
    return Object.fromEntries(out.map((line) => [line.name, line]));
  }

  describe('the timer', () => {
    test('installed and running', () => {
      assert.equal(lines()['Backup timer'].level, 'ok');
    });

    test('not installed yet: something to know, with the command that installs it', () => {
      const line = lines({ timer: { installed: false }, file: null })['Backup timer'];
      assert.equal(line.level, 'warn');
      assert.match(line.fix, /sudo \/opt\/phonesystem\/app\/scripts\/update\.sh installs it/);
    });

    test('installed and switched off: a fault, because no backup will be taken tonight', () => {
      const line = lines({ timer: { ...running, active: false, state: 'switched off' } })['Backup timer'];
      assert.equal(line.level, 'bad');
      assert.match(line.detail, /installed but switched off -- no backup will be taken tonight/);
      assert.equal(line.fix, 'sudo systemctl enable --now phonesystem-backup.timer');
    });

    test('no systemd here at all: said, with the line for cron', () => {
      const line = lines({ systemd: false, timer: {}, file: null })['Backup timer'];
      assert.equal(line.level, 'warn');
      assert.match(line.fix, /15 3 \* \* \* root node \/opt\/phonesystem\/app\/scripts\/backup\.mjs/);
    });
  });

  describe('the last good backup', () => {
    test('last night\'s: fine, with how long ago and what is in it', () => {
      const line = lines()['Last backup'];
      assert.equal(line.level, 'ok');
      assert.match(line.detail, /^11 hours ago: phonesystem-data-20261209T034100Z\.tar\.gz \(3\.2 MB; 3 account\(s\), 41 line\(s\), 12 number\(s\), 7 invoice\(s\)\)$/);
    });

    test('never, before the timer is installed: a warning', () => {
      const line = lines({ timer: { installed: false }, file: null })['Last backup'];
      assert.equal(line.level, 'warn');
      assert.match(line.detail, /no backup has ever been taken/);
      assert.match(line.fix, /sudo node \/opt\/phonesystem\/app\/scripts\/backup\.mjs/);
    });

    test('never, the afternoon of the update that installed the timer: a warning, because the first is tonight\'s', () => {
      const line = lines({ timer: { ...running, since: ago(3) }, file: null })['Last backup'];
      assert.equal(line.level, 'warn');
      assert.match(line.detail, /the timer takes the first one tonight/);
    });

    test('never, two days after the timer was installed: a fault', () => {
      const line = lines({ timer: { ...running, since: ago(49) }, file: null })['Last backup'];
      assert.equal(line.level, 'bad');
      assert.match(line.detail, /no backup has ever been taken -- losing this server would lose every customer/);
      assert.match(line.fix, /^sudo systemctl start phonesystem-backup /);
    });

    test('never succeeded, and why the last attempt did not', () => {
      const line = lines({
        timer: { ...running, since: ago(72) },
        file: status(10, { ok: false, error: 'there is 1.1 GB free where /var/backups/phonesystem is', refused: true, lastGood: null }),
      })['Last backup'];
      assert.equal(line.level, 'bad');
      assert.match(line.detail, /no backup has ever succeeded -- the last attempt, 10 hours ago, failed: there is 1\.1 GB free/);
    });

    test('older than two days: a fault once the timer is installed, a warning before', () => {
      assert.equal(STALE_AFTER_MS, 2 * 24 * 3_600_000);
      const old = status(49);
      const installed = lines({ file: old })['Last backup'];
      assert.equal(installed.level, 'bad');
      assert.match(installed.detail, /the last good backup is 2 days old/);
      assert.equal(lines({ file: old, timer: { installed: false } })['Last backup'].level, 'warn');
      // And just inside two days it is still fine.
      assert.equal(lines({ file: status(47) })['Last backup'].level, 'ok');
    });

    test('old because every attempt since has failed: says why', () => {
      const line = lines({
        file: status(100, { ok: false, error: 'the copy of the database failed SQLite\'s integrity check', finishedAt: ago(11) }),
      })['Last backup'];
      assert.equal(line.level, 'bad');
      assert.match(line.detail, /4 days old .* -- the last attempt, 11 hours ago, failed: the copy of the database failed/);
    });

    test('last night\'s failed and the night before\'s is good: a warning that says so', () => {
      const line = lines({ file: status(35, { ok: false, error: 'no room', finishedAt: ago(11) }) })['Last backup'];
      assert.equal(line.level, 'warn');
      assert.match(line.detail, /failed: no room -- the newest good one is 35 hours old/);
    });

    test('the file it names is gone: a fault, however recent', () => {
      const line = lines({ present: false })['Last backup'];
      assert.equal(line.level, 'bad');
      assert.match(line.detail, /its file is gone: \/var\/backups\/phonesystem\/phonesystem-data-/);
      // Run as somebody who may not look in root's directory, it cannot tell,
      // and does not say the file is gone.
      assert.equal(lines({ present: null })['Last backup'].level, 'ok');
    });

    test('a status file that cannot be read is said, not taken for "never"', () => {
      for (const state of ['unreadable', 'invalid']) {
        const line = lines({ read: { state } })['Last backup'];
        assert.equal(line.level, 'warn', state);
        assert.match(line.detail, /backup-status\.json could not be read/);
      }
    });
  });

  describe('a second place', () => {
    const env = { BACKUP_OFFSITE_RSYNC: 'backup@backup.example.test:/srv/phonesystem' };
    const result = (ok, detail = '') => ({ tool: 'rsync', target: env.BACKUP_OFFSITE_RSYNC, ok, detail });

    test('none named: a warning that every copy is on this server', () => {
      const line = lines()['Backup offsite'];
      assert.equal(line.level, 'warn');
      assert.match(line.detail, /every copy is on this server \(\/var\/backups\/phonesystem\)/);
      assert.match(line.fix, /BACKUP_OFFSITE_RSYNC or BACKUP_OFFSITE_RCLONE/);
    });

    test('named and reached', () => {
      const line = lines({ env, file: status(11, { offsite: { configured: true, ok: true, results: [result(true)], lastOkAt: ago(11) } }) })['Backup offsite'];
      assert.equal(line.level, 'ok');
      assert.match(line.detail, /was sent to backup@backup\.example\.test:\/srv\/phonesystem/);
    });

    test('named and not reached: a warning with what the tool said and when it last worked', () => {
      const failed = { configured: true, ok: false, results: [result(false, 'Permission denied (publickey).')], lastOkAt: ago(59) };
      const line = lines({ env, file: status(11, { offsite: failed }) })['Backup offsite'];
      assert.equal(line.level, 'warn');
      assert.match(line.detail, /did not reach backup@backup\.example\.test:\/srv\/phonesystem \(Permission denied \(publickey\)\.\) -- the last one that did was 2 days ago/);
      assert.match(lines({ env, file: status(11, { offsite: { ...failed, lastOkAt: null } }) })['Backup offsite'].detail, /none ever has/);
    });

    test('named since the last backup: a warning that nothing has gone there yet', () => {
      const line = lines({ env })['Backup offsite'];
      assert.equal(line.level, 'warn');
      assert.match(line.detail, /nothing has been sent there yet/);
    });

    test('named without the colon: not taken for a second place, and the doctor says what is wrong with it', () => {
      // Each tool would take these for a directory on this server, copy every
      // bundle into it and report them sent.
      for (const [name, value, why] of [
        ['BACKUP_OFFSITE_RSYNC', 'backup@other-host', /names no other machine.*user@host:\/directory/],
        ['BACKUP_OFFSITE_RSYNC', '/mnt/usb/phonesystem', /names no other machine.*point BACKUP_DIR at it instead/],
        ['BACKUP_OFFSITE_RCLONE', 'offsite/my-bucket/phonesystem', /names no rclone remote.*remote:bucket\/directory/],
      ]) {
        const s = settings({ [name]: value });
        assert.equal(s.offsite.rsync, '');
        assert.equal(s.offsite.rclone, '');
        const line = lines({ env: { [name]: value } })['Backup offsite'];
        assert.equal(line.level, 'warn', value);
        assert.match(line.detail, why, value);
        assert.match(line.fix, /Correct it in server\/\.env/);
      }
      // And the forms each tool really takes for another machine are kept.
      for (const value of ['backup@other-host:/srv/phonesystem', 'other-host:', 'backup@[2001:db8::1]:/srv/x', 'rsync://other-host/module']) {
        assert.equal(settings({ BACKUP_OFFSITE_RSYNC: value }).offsite.rsync, value);
      }
      for (const value of ['offsite:my-bucket/phonesystem', 'b2:', 'my_remote-2:bucket']) {
        assert.equal(settings({ BACKUP_OFFSITE_RCLONE: value }).offsite.rclone, value);
      }
    });
  });

  describe('the key, apart from the data', () => {
    const keys = (change) => status(11, { keys: { ...status().keys, ...change } });

    test('in a different place on a different disk', () => {
      const line = lines()['Backup key'];
      assert.equal(line.level, 'ok');
      assert.match(line.detail, /kept apart from the data, in \/root\/phonesystem-keys/);
    });

    test('in the same directory as the data: a warning, whatever else is true', () => {
      for (const sample of [
        { file: keys({ sameDirectory: true, sameFilesystem: true }) },
        { env: { BACKUP_KEY_DIR: '/var/backups/phonesystem' } },
        { file: keys({ sameDirectory: true, copiedOffServer: { at: ago(5), how: 'by hand' } }) },
      ]) {
        const line = lines(sample)['Backup key'];
        assert.equal(line.level, 'warn');
        assert.match(line.detail, /kept with the data it unlocks/);
        assert.match(line.fix, /BACKUP_KEY_DIR/);
      }
    });

    test('on the same disk as the data, which is every server with one disk: a warning until it has been copied off', () => {
      const line = lines({ file: keys({ sameFilesystem: true }) })['Backup key'];
      assert.equal(line.level, 'warn');
      assert.match(line.detail, /on the same disk as the data bundles and has not been copied off this server/);
      assert.match(line.fix, /sudo node \/opt\/phonesystem\/app\/scripts\/backup\.mjs --keys-copied/);

      const copied = lines({ file: keys({ sameFilesystem: true, copiedOffServer: { at: ago(5), how: 'by hand' } }) })['Backup key'];
      assert.equal(copied.level, 'ok');
      assert.match(copied.detail, /copied off this server \(by hand, 5 hours ago\)/);
    });

    test('not written, or the wrong key: a fault', () => {
      const unwritten = lines({ file: keys({ state: 'failed', why: 'EACCES: permission denied' }) })['Backup key'];
      assert.equal(unwritten.level, 'bad');
      assert.match(unwritten.detail, /the key bundle was not written \(EACCES: permission denied\)/);

      const wrong = lines({ file: keys({ proof: 'wrong-key' }) })['Backup key'];
      assert.equal(wrong.level, 'bad');
      assert.match(wrong.detail, /does not open the credentials stored in the database/);

      const none = lines({ file: keys({ proof: 'wrong-key', keySource: 'none' }) })['Backup key'];
      assert.equal(none.level, 'bad');
      assert.match(none.detail, /no key for them was found/);
    });

    test('before any backup there is nothing to say about a key bundle', () => {
      assert.equal(lines({ file: null, timer: { installed: false } })['Backup key'], undefined);
    });
  });

  describe('recordings, voicemail and faxes', () => {
    const env = { BACKUP_MEDIA_DIR: '/mnt/backup/media' };
    const media = (change) => status(11, { media: { state: 'copied', files: 812, copied: 9, linked: 803, sameFilesystem: false, lastOkAt: ago(11), ...change } });

    test('no destination named: a warning that they are NOT backed up', () => {
      const line = lines()['Backup media'];
      assert.equal(line.level, 'warn');
      assert.match(line.detail, /call recordings, voicemail and faxes are NOT backed up: no destination is named for them/);
      assert.match(line.fix, /Set BACKUP_MEDIA_DIR in server\/\.env/);
    });

    test('named and copied', () => {
      const line = lines({ env, file: media() })['Backup media'];
      assert.equal(line.level, 'ok');
      assert.match(line.detail, /copied to \/mnt\/backup\/media \(812 file\(s\), 9 new last time\)/);
    });

    test('named, and on the disk they are already on: a warning', () => {
      const line = lines({ env, file: media({ sameFilesystem: true }) })['Backup media'];
      assert.equal(line.level, 'warn');
      assert.match(line.detail, /on the same disk they are on/);
    });

    test('named and not copied last time: a warning with why, and when they last were', () => {
      const line = lines({ env, file: media({ state: 'refused', why: 'there is 3.0 GB free where /mnt/backup/media is', lastOkAt: ago(35) }) })['Backup media'];
      assert.equal(line.level, 'warn');
      assert.match(line.detail, /were not copied last time: there is 3\.0 GB free .* -- the last copy was 35 hours ago/);
    });

    test('named since the last backup: a warning that nothing is there yet', () => {
      const line = lines({ env })['Backup media'];
      assert.equal(line.level, 'warn');
      assert.match(line.detail, /BACKUP_MEDIA_DIR is \/mnt\/backup\/media, and nothing has been copied there yet/);
    });
  });

  test('a server the update has just reached, with nothing set: warnings to read, and no fault', () => {
    // What the owner sees the afternoon of the update that brought all this:
    // nothing here may turn a doctor that passed yesterday into one that fails.
    const all = lines({ timer: { ...running, since: ago(2) }, file: null });
    assert.deepEqual(Object.keys(all), ['Backup timer', 'Last backup', 'Backup offsite', 'Backup media']);
    assert.ok(!Object.values(all).some((line) => line.level === 'bad'));
  });

  test('the morning after, with nothing set: the backup is there, and three things are the owner\'s to do', () => {
    const all = lines({ file: status(11, { keys: { ...status().keys, sameFilesystem: true } }) });
    assert.deepEqual(
      Object.entries(all).map(([name, line]) => [name, line.level]),
      [['Backup timer', 'ok'], ['Last backup', 'ok'], ['Backup offsite', 'warn'], ['Backup key', 'warn'], ['Backup media', 'warn']],
    );
  });

  test('the status file is read as it is found, and a missing one is "missing"', () => {
    const file = path.join(dir, 'status.json');
    assert.deepEqual(readStatus(file), { state: 'missing' });
    fs.writeFileSync(file, '{"version":1,"ok":true}');
    assert.deepEqual(readStatus(file), { state: 'ok', status: { version: 1, ok: true } });
    fs.writeFileSync(file, '{"version":1,');
    assert.deepEqual(readStatus(file), { state: 'invalid' });
    fs.writeFileSync(file, 'null');
    assert.deepEqual(readStatus(file), { state: 'invalid' });
  });

  test('the doctor has the section, reads the timer and the status file, and prints what is decided here', () => {
    const doctor = text('scripts/asterisk-doctor.mjs');
    const section = doctor.slice(doctor.indexOf('// Backups: whether there is a copy'));
    assert.ok(section.length > 100, 'the doctor has a Backups section');
    assert.match(section, /systemctl\('is-enabled', 'phonesystem-backup\.timer'\)/);
    assert.match(section, /systemctl\('is-active', 'phonesystem-backup\.timer'\)/);
    assert.match(section, /readStatus\(settings\.statusFile\)/);
    assert.match(section, /for \(const r of backupChecks\(/);
    assert.match(section, /say\[r\.level\]\(r\.name, r\.detail, r\.fix\)/);
  });
});

describe('the runbook', () => {
  const doc = text('docs/backup-restore.md');

  test('says what is backed up, what is not, where, for how long, and how much can be lost', () => {
    for (const heading of [
      '## What is backed up, and what is not',
      '### NOT backed up, and why',
      '## How much can be lost, and how long a rebuild takes',
      '## Check a backup every month',
      '## Putting the database back on the same server',
      '## Rebuilding on a blank server',
      '## Rehearse it once before you take customers',
    ]) assert.ok(doc.includes(`\n${heading}\n`), heading);
    assert.match(doc, /\/var\/backups\/phonesystem/);
    assert.match(doc, /\/root\/phonesystem-keys/);
    assert.match(doc, /14/);
    assert.match(doc, /BACKUP_MEDIA_DIR/);
  });

  test('every command it gives is one the scripts take', () => {
    for (const command of [
      'restore.mjs verify --latest',
      'backup.mjs --keys-copied',
      'sudo systemctl start phonesystem-backup',
      'sudo systemctl stop phonesystem.service phonesystem-sync.timer phonesystem-sync.service',
    ]) assert.ok(doc.includes(command), command);
    const restore = text('scripts/restore.mjs');
    for (const flag of doc.match(/--[a-z][a-z-]+/g).filter((f) => /^--(keys|latest|replace-env|switch-config|service-stopped|keys-copied)$/.test(f))) {
      assert.ok(restore.includes(`'${flag}'`) || text('scripts/backup.mjs').includes(`'${flag}'`), `${flag} is an option one of the scripts has`);
    }
  });

  test('is linked from the deploy guide, where the one line about backups was, and from the README', () => {
    const guide = text('docs/deploy-centos10.md');
    assert.match(guide, /\[backup-restore\.md\]\(backup-restore\.md\)/);
    assert.doesNotMatch(guide, /Back up `?\/opt\/phonesystem\/data/, 'the old line, which nothing carried out, is gone');
    assert.match(text('README.md'), /\[docs\/backup-restore\.md\]\(docs\/backup-restore\.md\)/);
  });
});
