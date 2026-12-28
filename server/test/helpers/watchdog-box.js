import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * A server in a directory, for running scripts/watchdog.mjs against.
 *
 * The watchdog asks systemd, Asterisk and fail2ban by running their commands,
 * and none of the three is on a machine that runs tests. So each is a
 * stand-in on a PATH of one directory, which answers with whatever the test
 * last put in a file: `scene('asterisk/pjsip-show-contacts', text)`. A
 * command the test removes (`without('asterisk')`) is a command that is not
 * installed. Everything the script would read or write under / is under
 * `root`, through PHONESYSTEM_HOST_ROOT, and its settings are a .env of the
 * box's own through PHONESYSTEM_ENV_FILE -- never a real one.
 */

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const WATCHDOG = path.join(ROOT, 'scripts', 'watchdog.mjs');
const ROOMY_DISK = new URL('./roomy-disk.js', import.meta.url).href;

// One script under three names. It is node and not a shell script so that
// the PATH can be this one directory: a stand-in that needed `cat` would
// need /usr/bin, where a real systemctl may be.
const STAND_IN = (scene) => `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const SCENE = ${JSON.stringify(scene)};
const name = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const read = (rel) => { try { return fs.readFileSync(path.join(SCENE, rel), 'utf8'); } catch { return null; } };
fs.appendFileSync(path.join(SCENE, 'calls.log'), name + ' ' + args.join(' ') + '\\n');
if (name === 'systemctl') {
  // A systemd that is not there to be asked, as in a container.
  if (read('systemctl/absent') !== null) { process.stderr.write('Failed to connect to bus: Host is down\\n'); process.exit(1); }
  if (args[0] !== 'show') process.exit(1);
  const unit = read('systemctl/' + args[1]);
  process.stdout.write(unit ?? 'LoadState=not-found\\nActiveState=inactive\\n');
} else if (name === 'asterisk') {
  if (read('asterisk/down') !== null) {
    process.stderr.write('Unable to connect to remote asterisk (does /var/run/asterisk/asterisk.ctl exist?)\\n');
    process.exit(1);
  }
  process.stdout.write(read('asterisk/' + String(args[1]).replace(/ /g, '-')) ?? '');
} else if (name === 'fail2ban-client') {
  const status = read('fail2ban/status');
  if (status === null) { process.stderr.write('ERROR Failed to access socket path: /var/run/fail2ban/fail2ban.sock. Is fail2ban running?\\n'); process.exit(255); }
  process.stdout.write(status);
}
`;

/** `pjsip show contacts`, as Asterisk prints it, for these { aor, uri, status }. */
export const contactsText = (contacts) => [
  '',
  '  Contact:  <Aor/ContactUri..............................> <Hash....> <Status> <RTT(ms)..>',
  '==========================================================================================',
  '',
  ...contacts.map((c) => `  Contact:  ${c.aor}/${c.uri ?? `sip:${c.aor}@203.0.113.9:5060`}  ${'a1b2c3d4e5'}  ${c.status ?? 'Avail'}  ${c.status === 'Unavail' ? 'nan' : '21.512'}`),
  '',
  `Objects found: ${contacts.length}`,
  '',
].join('\n');

/** `pjsip show registrations`, for these { name, status }. */
export const registrationsText = (registrations) => [
  '',
  ' <Registration/ServerURI..............................>  <Auth....................>  <Status.......>',
  '==========================================================================================',
  '',
  ...registrations.map((r) => ` ${r.name}/sip:sip.telnyx.com:5060   ${r.name.replace(/-reg$/, '')}-auth   ${r.status ?? 'Registered'}   (exp. 245s)`),
  '',
  `Objects found: ${registrations.length}`,
  '',
].join('\n');

/** Phones 1001.. registered, `n` of them. */
export const phones = (n) => Array.from({ length: n }, (_, i) => ({ aor: `t1-${1001 + i}` }));

const unix = (date) => Math.floor(date.getTime() / 1000);

export function makeBox(dir, settings = {}) {
  const box = {
    dir,
    bin: path.join(dir, 'bin'),
    root: path.join(dir, 'root'),
    sceneDir: path.join(dir, 'scene'),
    envFile: path.join(dir, 'env'),
    outbox: path.join(dir, 'outbox'),
    stateFile: path.join(dir, 'root', 'var', 'lib', 'phonesystem', 'watchdog-state.json'),
    fallbackFile: path.join(dir, 'root', 'run', 'phonesystem-watchdog', 'state.json'),
  };
  for (const d of [
    box.bin, box.sceneDir, box.outbox, path.join(dir, 'data'),
    path.join(box.root, 'etc/systemd/system'), path.join(box.root, 'etc/asterisk'), path.join(box.root, 'etc/fail2ban/jail.d'),
    path.join(box.root, 'var/log'), path.join(box.root, 'var/spool/asterisk'),
  ]) fs.mkdirSync(d, { recursive: true });

  box.scene = (rel, text) => {
    const file = path.join(box.sceneDir, rel);
    if (text === null) return fs.rmSync(file, { force: true });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  box.with = (name) => fs.writeFileSync(path.join(box.bin, name), STAND_IN(box.sceneDir), { mode: 0o755 });
  box.without = (name) => fs.rmSync(path.join(box.bin, name), { force: true });
  box.calls = () => {
    try {
      return fs.readFileSync(path.join(box.sceneDir, 'calls.log'), 'utf8').trim().split('\n');
    } catch {
      return [];
    }
  };

  /** The settings file. Later calls replace it whole. */
  box.settings = (values) => {
    const all = {
      PORT: String(box.port ?? 1),
      MAIL_DRIVER: 'file',
      MAIL_FROM: 'Phones <no-reply@phones.test>',
      MAIL_OUTBOX: box.outbox,
      ALERT_EMAIL: 'owner@phones.test',
      DB_PATH: path.join(dir, 'data', 'phonesystem.db'),
      ASTERISK_ETC: path.join(box.root, 'etc/asterisk'),
      BACKUP_STATUS_FILE: path.join(box.root, 'var/lib/phonesystem/backup-status.json'),
      PLATFORM_NAME: 'Skyway',
      ...values,
    };
    fs.writeFileSync(box.envFile, Object.entries(all).filter(([, v]) => v !== null).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
  };

  /** Everything working: what a healthy server answers to each question. */
  box.healthy = ({ phoneCount = 8, now = new Date() } = {}) => {
    for (const name of ['systemctl', 'asterisk', 'fail2ban-client']) box.with(name);
    box.scene('systemctl/absent', null);
    box.scene('asterisk/down', null);
    box.scene('systemctl/phonesystem.service', 'LoadState=loaded\nActiveState=active\nSubState=running\nResult=success\n');
    box.scene('systemctl/asterisk.service', 'LoadState=loaded\nActiveState=active\nResult=success\n');
    box.scene('systemctl/fail2ban.service', 'LoadState=loaded\nActiveState=active\nResult=success\n');
    box.scene('systemctl/phonesystem-sync.timer', `LoadState=loaded\nActiveState=active\nUnitFileState=enabled\nLastTriggerUSec=@${unix(now) - 30}\n`);
    box.scene('systemctl/phonesystem-sync.service', 'Result=success\nActiveState=inactive\n');
    box.scene('asterisk/core-show-uptime-seconds', 'System uptime: 86400\nLast reload: 120\n');
    box.scene('asterisk/pjsip-show-registrations', registrationsText([{ name: 'trunk-1-reg' }]));
    box.scene('asterisk/pjsip-show-contacts', contactsText([{ aor: 'trunk-1', uri: 'sip:sip.telnyx.com:5060' }, ...phones(phoneCount)]));
    box.scene('fail2ban/status', 'Status\n|- Number of jail:\t2\n`- Jail list:\tphonesystem-asterisk, sshd\n');
    fs.writeFileSync(path.join(box.root, 'etc/fail2ban/jail.d/phonesystem-asterisk.conf'), '[phonesystem-asterisk]\nenabled = true\n');
    box.backup({ now });
  };

  /** The backup's status file, and the timer that says a backup is installed. */
  box.backup = ({ now = new Date(), lastGoodAgoMs = 6 * 3600_000, ok = true, error = '' } = {}) => {
    fs.writeFileSync(path.join(box.root, 'etc/systemd/system/phonesystem-backup.timer'), '[Timer]\n');
    const file = path.join(box.root, 'var/lib/phonesystem/backup-status.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      ok,
      error,
      finishedAt: new Date(now.getTime() - (ok ? lastGoodAgoMs : 3600_000)).toISOString(),
      lastGood: { at: new Date(now.getTime() - lastGoodAgoMs).toISOString(), file: '/var/backups/phonesystem/data-x.tar.gz', bytes: 123456 },
    }));
  };

  /** A portal answering /api/health on a port of its own. `body` may be changed between runs. */
  box.startPortal = async (body = { ok: true, service: 'phonesystem-api', asterisk_driver: 'ami', asterisk_connected: true }) => {
    box.health = { body, status: 200 };
    box.portal = http.createServer((req, res) => {
      res.writeHead(box.health.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(box.health.body));
    });
    await new Promise((resolve) => box.portal.listen(0, '127.0.0.1', resolve));
    box.port = box.portal.address().port;
    return box.port;
  };
  box.stopPortal = () => new Promise((resolve) => {
    if (!box.portal) return resolve();
    box.portal.closeAllConnections?.();
    box.portal.close(() => resolve());
    box.portal = null;
  });

  /**
   * Runs the watchdog. Resolves with { code, stdout, stderr }; never rejects.
   *
   * Asynchronous on purpose: the portal and the webhook it talks to are
   * servers in this same process, which a synchronous spawn would stop from
   * answering.
   */
  box.run = (args = [], env = {}) => new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', ROOMY_DISK, WATCHDOG, ...args], {
      env: {
        PATH: box.bin,
        HOME: dir,
        PHONESYSTEM_ENV_FILE: box.envFile,
        PHONESYSTEM_HOST_ROOT: box.root,
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });

  box.state = () => JSON.parse(fs.readFileSync(box.stateFile, 'utf8'));
  /** Every message the mail module wrote, oldest first, as text. */
  box.mail = () => {
    const out = [];
    const walk = (d) => {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        const file = path.join(d, entry.name);
        if (entry.isDirectory()) walk(file);
        else out.push({ file, at: fs.statSync(file).mtimeMs, text: fs.readFileSync(file, 'utf8') });
      }
    };
    walk(box.outbox);
    return out.sort((a, b) => a.at - b.at || a.file.localeCompare(b.file)).map((m) => m.text);
  };

  box.settings(settings);
  return box;
}
