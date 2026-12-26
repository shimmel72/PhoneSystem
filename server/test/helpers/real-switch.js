import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { sipHandset } from './sip-handset.js';

/**
 * A real Asterisk of a suite's own: its own folders, its own ports, only on
 * this machine, reading the files the suite writes.
 *
 * For what cannot be read off a rendered file. The generated text has been
 * right in every test and wrong on the switch more than once: a function that
 * treats a hyphen as something else, a jump into another account's section.
 *
 *   describe('...', { skip: NO_SWITCH }, () => {
 *     const pbx = await startSwitch({ dir, write: (put) => put('pjsip.conf', ...) });
 *     pbx.cli('core show channels'); pbx.log(); await pbx.phone({ user, password, domain });
 *     await pbx.stop();
 *
 * Set ASTERISK_BIN to use a particular one.
 */

export const ASTERISK = [process.env.ASTERISK_BIN, '/usr/sbin/asterisk', '/usr/local/sbin/asterisk'].find((f) => f && fs.existsSync(f));
export const NO_SWITCH = !ASTERISK ? 'Asterisk is not installed here' : process.platform !== 'linux' ? 'only Linux answers on all of 127/8' : false;

// The libraries it was built with. A machine with two versions on it can hand
// one the other's, and then it takes no calls at all.
const beside = (name) => path.join(path.dirname(ASTERISK ?? ''), '..', name);
const ENV = { ...process.env, LD_LIBRARY_PATH: ['lib/x86_64-linux-gnu', 'lib/aarch64-linux-gnu', 'lib64', 'lib'].map(beside).filter((d) => fs.existsSync(d)).join(':') };

const freeUdp = async () => {
  const s = dgram.createSocket('udp4');
  const port = await new Promise((resolve) => s.bind(0, '127.0.0.1', () => resolve(s.address().port)));
  await new Promise((resolve) => s.close(resolve));
  return port;
};
const freeTcp = async () => {
  const s = net.createServer();
  const port = await new Promise((resolve) => s.listen(0, '127.0.0.1', () => resolve(s.address().port)));
  await new Promise((resolve) => s.close(resolve));
  return port;
};

export const until = async (what, done, ms = 15_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const got = await done();
    if (got) return got;
    assert.ok(Date.now() < end, `gave up waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};

export const AMI_SECRET = 'scratch-manager-secret';

/**
 * `write(put, { port })` puts the suite's files in the switch's etc folder,
 * before it starts. pjsip.conf must be one of them and starts with the
 * transport given in `transport`. `options` is added to asterisk.conf.
 * `scripts` is { name: text } to put where the dialplan finds its scripts; it
 * keeps its own recordings.
 */
export async function startSwitch({ dir, write, options = '', noload = [], scripts = null }) {
  const etc = path.join(dir, 'etc');
  const port = await freeUdp();
  const amiPort = await freeTcp();
  for (const d of ['etc', 'run', 'log', 'spool', 'db']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  const put = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(etc, name)), { recursive: true });
    fs.writeFileSync(path.join(etc, name), text);
  };
  const conf = path.join(etc, 'asterisk.conf');
  let data = '';
  if (scripts) {
    data = path.join(dir, 'data');
    fs.mkdirSync(path.join(data, 'scripts'), { recursive: true });
    const own = [beside('var/lib/asterisk'), '/usr/share/asterisk', '/var/lib/asterisk'].find((d) => fs.existsSync(path.join(d, 'sounds')));
    for (const name of own ? fs.readdirSync(own) : []) if (name !== 'scripts') fs.symlinkSync(path.join(own, name), path.join(data, name));
    for (const [name, text] of Object.entries(scripts)) fs.writeFileSync(path.join(data, 'scripts', name), text, { mode: 0o755 });
  }
  const rtp = 20_000 + Math.floor(Math.random() * 400) * 100;
  put('asterisk.conf', `[directories]\nastetcdir => ${etc}\nastrundir => ${dir}/run\nastlogdir => ${dir}/log\nastspooldir => ${dir}/spool\nastdbdir => ${dir}/db\nastkeydir => ${dir}/db\n${data ? `astdatadir => ${data}\n` : ''}[options]\nverbose = 4\n${options}\n`);
  put('modules.conf', `[modules]\nautoload=yes\n${['chan_iax2', 'chan_unistim', 'chan_dahdi', 'chan_sip', 'pbx_dundi', 'pbx_ael', 'res_hep', 'cdr_csv', 'res_phoneprov', 'app_voicemail_imap', 'app_voicemail_odbc', ...noload].map((m) => `noload => ${m}.so\n`).join('')}`);
  put('rtp.conf', `[general]\nrtpstart=${rtp}\nrtpend=${rtp + 98}\n`);
  put('logger.conf', '[logfiles]\nfull => notice,warning,error,verbose(4)\n');
  // As deploy/asterisk/manager.conf gives the portal, permission for permission.
  put('manager.conf', `[general]\nenabled = yes\nport = ${amiPort}\nbindaddr = 127.0.0.1\n[portal]\nsecret = ${AMI_SECRET}\ndeny = 0.0.0.0/0.0.0.0\npermit = 127.0.0.1/255.255.255.255\nread = system,call,cdr,reporting,agent,user\nwrite = system,call,originate\n`);
  put('voicemail.conf', '[general]\nformat=wav\n');
  await write(put, { port, amiPort, etc, transport: `[transport-udp]\ntype=transport\nprotocol=udp\nbind=127.0.0.1:${port}\n` });

  const child = spawn(ASTERISK, ['-C', conf, '-f', '-q'], { env: ENV, stdio: 'ignore' });
  const cli = (command) => execFileSync(ASTERISK, ['-C', conf, '-rx', command], { env: ENV, encoding: 'utf8', stdio: 'pipe' });
  const end = Date.now() + 40_000;
  for (;;) {
    try {
      // Its command line answers before it has loaded everything, and before
      // that command itself is there to be asked.
      if (/fully booted/i.test(cli('core waitfullybooted'))) break;
    } catch { /* not up yet */ }
    if (child.exitCode !== null || Date.now() > end) {
      child.kill('SIGKILL');
      assert.fail('the scratch switch did not start');
    }
    await new Promise((r) => setTimeout(r, 300));
  }

  const handsets = [];
  return {
    etc, port, amiPort, cli, put,
    spool: path.join(dir, 'spool'),
    version: cli('core show version').split(' ')[1],
    log: () => fs.readFileSync(path.join(dir, 'log', 'full'), 'utf8'),
    /** A SIP program, not signed in. */
    async sip(more) {
      const h = await sipHandset({ port, ...more });
      handsets.push(h);
      return h;
    },
    /** A phone, signed in. */
    async phone(more) {
      const h = await this.sip(more);
      assert.equal(await h.register(), 200, `${more.user} could not sign in`);
      return h;
    },
    async stop() {
      handsets.forEach((h) => h.close());
      if (child.exitCode !== null) return;
      const gone = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGKILL');
      await gone;
    },
  };
}
