import { execFileSync, spawn } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parseEnv } from './load-env.mjs';
import { mayRing, percentile, readSound, readTimes, readTotals, rounds, shortfalls, soundBetween, speeds } from './sip-load.mjs';

/**
 * The load test's own switch, and SIPp pretending to be its phones and its
 * carrier. Everything is on this machine's own 127 addresses, in a folder of
 * its own that is deleted afterwards. The real switch's files, database and
 * settings are not read.
 */

const ROOT = path.join(import.meta.dirname, '..', '..');
const SCENARIOS = path.join(ROOT, 'deploy', 'sipp');
/** The pretend carrier. Not 127.0.0.1: the switch tells the carrier from a phone by its address. */
const CARRIER = '127.0.0.2';
const HERE = '127.0.0.1';
const OUR_NUMBERS = 100;
const CALLS_EACH = 80;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const find = (name, places) => [...(process.env.PATH ?? '').split(':').map((d) => path.join(d, name)), ...places].find((f) => fs.existsSync(f));
export const findAsterisk = () => (process.env.ASTERISK_BIN && fs.existsSync(process.env.ASTERISK_BIN) ? process.env.ASTERISK_BIN : find('asterisk', ['/usr/sbin/asterisk', '/usr/local/sbin/asterisk']));
export const findSipp = () => find('sipp', ['/usr/bin/sipp', '/usr/local/bin/sipp']);

/** The libraries an Asterisk was built with, where they lie beside it. A machine with two of them can hand one the other's. */
export const switchEnv = (bin) => {
  const beside = ['lib/x86_64-linux-gnu', 'lib/aarch64-linux-gnu', 'lib64', 'lib'].map((d) => path.join(path.dirname(bin), '..', d)).filter((d) => fs.existsSync(d) && !d.startsWith('/usr/'));
  return { ...process.env, ...(beside.length ? { LD_LIBRARY_PATH: beside.join(':') } : {}) };
};

// Handed out in turn, and well below both the range calls' sound is played from
// and the one the system picks from by itself: a port that was free a moment
// ago is often another round's by the time SIPp asks for it.
const [FIRST_PORT, LAST_PORT] = [6100, 9900];
let nextPort = FIRST_PORT + Math.floor(Math.random() * 200) * 10;
async function freePort(host) {
  for (let tries = 0; tries < (LAST_PORT - FIRST_PORT) / 10; tries++) {
    const port = nextPort;
    nextPort = nextPort + 20 > LAST_PORT ? FIRST_PORT : nextPort + 10;
    const s = dgram.createSocket(net.isIPv6(host) ? 'udp6' : 'udp4');
    const free = await new Promise((resolve) => {
      s.once('error', () => resolve(false));
      s.bind(port, host, () => resolve(true));
    });
    await new Promise((r) => (free ? s.close(r) : r()));
    if (free) return port;
  }
  throw new Error(`No free port was found on ${host}.`);
}

/** Which of this machine's addresses reaches that one. */
export async function sourceFor(host, port) {
  const s = dgram.createSocket(net.isIPv6(host) ? 'udp6' : 'udp4');
  try {
    // Connecting a UDP socket sends nothing; it only picks the way there.
    await new Promise((resolve, reject) => {
      s.once('error', reject);
      s.connect(port, host, resolve);
    });
    return s.address().address;
  } finally {
    s.close();
  }
}

/**
 * This version's own dial plan for one invented account: that many phones on
 * that many extensions, a hundred outside numbers, and a carrier that is this
 * machine. Returns { files, phones, ours }.
 *
 * The database is made in the test's folder. Every setting in server/.env is
 * blanked first: the code that writes the dial plan reads that file, and a
 * load test has no business with the real server's keys or addresses.
 */
async function inventAccount({ dir, count, carrierPort, record }) {
  const env = path.join(ROOT, 'server', '.env');
  let live = {};
  try {
    live = fs.existsSync(env) ? parseEnv(fs.readFileSync(env, 'utf8')) : {};
  } catch { /* not readable by this person, so not by the code either */ }
  for (const name of Object.keys(live)) process.env[name] = '';
  Object.assign(process.env, {
    DB_PATH: path.join(dir, 'load.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'spool', 'voicemail'), FAX_DIR: path.join(dir, 'fax'),
    ASTERISK_ETC: path.join(dir, 'etc'), AUTO_APPLY: 'off', CDR_BACKFILL_FILE: 'off', MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'outbox'), SECRET_KEY: '',
  });
  const { db, migrate } = await import('../../server/src/db/index.js');
  if (path.resolve(db.name) !== path.join(dir, 'load.db')) throw new Error('The load test did not get a database of its own, so it stopped.');
  const render = await import('../../server/src/services/asterisk.js');
  const { renderQueuesConf } = await import('../../server/src/services/queue-config.js');
  // What a fresh database says about itself is no news here.
  const { log } = console;
  console.log = () => {};
  try {
    migrate();
  } finally {
    console.log = log;
  }
  const put = (table, row) => Number(db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row)).lastInsertRowid);
  const password = `load-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
  const phones = [];
  const ours = [];
  db.transaction(() => {
    put('resellers', { id: 1, name: 'Load test', slug: 'load' });
    put('tenants', { id: 1, reseller_id: 1, name: 'Load test', slug: 'load', sip_domain: 'load.invalid', max_channels: 100_000 });
    const lines = [];
    for (let i = 0; i < count; i++) {
      const number = String(20_000 + i);
      lines.push(put('extensions', { tenant_id: 1, number, display_name: `Phone ${i + 1}` }));
      put('devices', { tenant_id: 1, extension_id: lines[i], label: `Phone ${i + 1}`, kind: 'desk_phone', sip_username: `load-${number}`, sip_password: password, transport: 'transport-udp', status: 'active' });
      phones.push({ user: `load-${number}`, password, number });
    }
    // Rung from outside: the second half of the phones, the ones that answer.
    for (let i = 0; i < OUR_NUMBERS; i++) {
      const e164 = `+121255501${String(i).padStart(2, '0')}`;
      put('dids', { reseller_id: 1, tenant_id: 1, e164, destination_type: 'extension', destination_id: lines[count / 2 + (i % (count / 2))] });
      ours.push(e164);
    }
    put('trunks', { owner_type: 'tenant', owner_id: 1, name: 'Pretend carrier', provider: 'custom', host: CARRIER, port: carrierPort, transport: 'transport-udp', registration: 0, status: 'registered', max_channels: 100_000 });
    db.prepare('UPDATE tenants SET default_outbound_cid = ? WHERE id = 1').run(ours[0]);
    // A fresh database arrives with rules of its own for these.
    for (const table of ['business_hours', 'holidays', 'spam_settings', 'recording_settings']) db.prepare(`DELETE FROM ${table} WHERE tenant_id = 1`).run();
    if (record) put('recording_settings', { tenant_id: 1, mode: 'all' });
  })();
  const files = {
    'pjsip-account.conf': `${render.renderPjsipConf(1)}\n${render.renderTrunks()}`,
    'extensions.conf': [render.renderDialplan(1), render.renderOutbound(), render.renderFromPstn()].join('\n'),
    'features.conf': render.renderFeatures(), 'res_parking.conf': render.renderParkingConf(), 'voicemail.conf': render.renderVoicemailConf(), 'queues.conf': renderQueuesConf(),
  };
  db.close();
  return { files, phones, ours };
}

const NOT_NEEDED = ['chan_iax2', 'chan_unistim', 'chan_dahdi', 'chan_sip', 'chan_mobile', 'pbx_dundi', 'pbx_ael', 'pbx_lua', 'res_hep', 'res_phoneprov', 'res_odbc', 'res_config_odbc', 'cdr_odbc', 'cdr_adaptive_odbc', 'cel_odbc', 'cdr_csv', 'app_voicemail_imap', 'app_voicemail_odbc', 'res_snmp', 'res_xmpp'];

/** Starts it. `count` phones, an even number: the first half ring, the second half are rung. */
export async function startLoadSwitch({ bin, dir, count, record = false }) {
  const etc = path.join(dir, 'etc');
  for (const d of ['etc', 'run', 'log', 'log/cdr-custom', 'spool', 'db', 'data', 'recordings']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  const [port, carrierPort] = [await freePort(HERE), await freePort(CARRIER)];
  const { files, phones, ours } = await inventAccount({ dir, count, carrierPort, record });
  const put = (name, text) => fs.writeFileSync(path.join(etc, name), text, { mode: 0o600 });
  for (const [name, text] of Object.entries(files)) put(name, text);
  for (const name of ['cdr.conf', 'cdr_custom.conf', 'confbridge.conf', 'indications.conf']) fs.copyFileSync(path.join(ROOT, 'deploy', 'asterisk', name), path.join(etc, name));
  // Its sounds, and none of the scripts the dial plan can start.
  const data = path.join(dir, 'data');
  // Distributions keep them in different places, and some in two.
  for (const own of [path.join(path.dirname(bin), '..', 'var/lib/asterisk'), '/usr/share/asterisk', '/var/lib/asterisk']) {
    for (const name of ['documentation', 'sounds', 'moh']) {
      if (fs.existsSync(path.join(own, name)) && !fs.existsSync(path.join(data, name))) fs.symlinkSync(path.join(own, name), path.join(data, name));
    }
  }

  put('asterisk.conf', `[directories]\nastetcdir => ${etc}\nastrundir => ${dir}/run\nastlogdir => ${dir}/log\nastspooldir => ${dir}/spool\nastdbdir => ${dir}/db\nastkeydir => ${dir}/db\nastdatadir => ${data}\n[options]\nverbose = 0\nmaxfiles = 65536\n`);
  put('modules.conf', `[modules]\nautoload=yes\n${NOT_NEEDED.map((m) => `noload => ${m}.so\n`).join('')}`);
  put('logger.conf', '[logfiles]\nmessages => notice,warning,error\n');
  put('rtp.conf', '[general]\nrtpstart=20002\nrtpend=31998\n');
  put('pjsip.conf', `[transport-udp]\ntype=transport\nprotocol=udp\nbind=${HERE}:${port}\n#include "pjsip-account.conf"\n`);

  const env = switchEnv(bin);
  const conf = path.join(etc, 'asterisk.conf');
  const said = path.join(dir, 'log', 'started');
  const out = fs.openSync(said, 'w');
  const child = spawn(bin, ['-C', conf, '-f', '-q'], { env, stdio: ['ignore', out, out] });
  fs.closeSync(out);
  const cli = (command) => execFileSync(bin, ['-C', conf, '-rx', command], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20_000, maxBuffer: 64 * 1024 * 1024 });
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode) return;
    const gone = new Promise((r) => child.once('exit', r));
    child.kill('SIGKILL');
    await gone;
  };
  for (const end = Date.now() + 60_000; ;) {
    try {
      if (/fully booted/i.test(cli('core waitfullybooted'))) break;
    } catch { /* not up yet */ }
    if (child.exitCode !== null || Date.now() > end) {
      await stop();
      const why = fs.readFileSync(said, 'utf8').split('\n').find((l) => /fail|error|exiting/i.test(l));
      throw new Error(`The test switch did not start${why ? `: ${why.replace(/\x1b\[[\d;]*m/g, '').trim()}` : ''}. Add --keep to keep its folder, and look in log.`);
    }
    await wait(300);
  }
  return { host: HERE, port, pid: child.pid, cli, stop, phones, ours, carrierPort, version: cli('core show version').split(' ')[1] };
}

// ------------------------------------------------------------------ SIPp ---

const ticks = (pid) => {
  try {
    const f = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1).split(' ');
    return Number(f[11]) + Number(f[12]);
  } catch {
    return 0;
  }
};
const machineTicks = () => {
  const f = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1, 9).map(Number);
  return { all: f.reduce((a, b) => a + b, 0), idle: f[3] + f[4] };
};
/** Reads what the switch and the machine use between now and when the answer is called. */
export function meter(pid) {
  const [t0, s0, m0] = [Date.now(), pid ? ticks(pid) : 0, machineTicks()];
  return () => {
    const m1 = machineTicks();
    return {
      // The kernel counts in hundredths of a second.
      switchCpu: pid ? Math.round(((ticks(pid) - s0) * 10 * 100) / Math.max(1, Date.now() - t0)) : null,
      machineCpu: Math.round((100 * (m1.all - m0.all - (m1.idle - m0.idle))) / Math.max(1, m1.all - m0.all)),
    };
  };
}

const auth = (p) => (p.password ? `[authentication username=${p.user} password=${p.password}]` : '');

export class Load {
  constructor({ sipp, dir, target, not = () => '', say = () => {} }) {
    Object.assign(this, { sipp, dir, target, not, say, running: new Set(), listening: [], n: 0 });
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const f of fs.readdirSync(SCENARIOS)) fs.copyFileSync(path.join(SCENARIOS, f), path.join(dir, f));
    // Eight seconds of a tone, in the telephone's own format.
    const ulaw = (x) => {
      const s = Math.min(32_635, Math.abs(x)) + 132;
      const e = Math.floor(Math.log2(s)) - 7;
      return ~((x < 0 ? 128 : 0) | (e << 4) | ((s >> (e + 3)) & 15)) & 255;
    };
    fs.writeFileSync(path.join(dir, 'audio.ulaw'), Buffer.from(Array.from({ length: 64_000 }, (_, i) => ulaw(Math.round(8000 * Math.sin((2 * Math.PI * 400 * i) / 8000))))));
  }

  #start(name, args) {
    // Its passwords are in files only this person can read, never on a command line.
    const child = spawn(this.sipp, [...args, '-nostdin', '-t', 'u1', '-trace_err', '-error_file', `${name}.err`, '-trace_stat', '-stf', `${name}.csv`, '-fd', '1'], { cwd: this.dir, stdio: 'ignore' });
    child.done = new Promise((r) => {
      child.once('error', (e) => r(e));
      child.once('exit', (code) => r(code));
    });
    this.running.add(child);
    child.done.then(() => this.running.delete(child));
    return child;
  }

  #people(name, rows) {
    fs.writeFileSync(path.join(this.dir, name), `SEQUENTIAL\n${rows.map((r) => r.join(';')).join('\n')}\n`, { mode: 0o600 });
    return name;
  }

  /** What was counted, from the files each SIPp of the round left. */
  #result(parts, scenario, size, started) {
    const read = (f) => {
      try {
        return fs.readFileSync(path.join(this.dir, f), 'utf8');
      } catch {
        return '';
      }
    };
    const all = parts.map(({ name, pid, tried, code }) => {
      // 0 and 1 are "all went well" and "some calls did not"; 97 and 99 are its
      // time limit; 253 is its own check of the sound that came back, which a
      // call a second long does not always pass. Anything else is SIPp giving up, which says nothing at all
      // about the switch.
      if (![0, 1, 97, 99, 253].includes(code)) throw new Error(`SIPp stopped by itself, so this round measured nothing: ${read(`${name}.err`).split('\n').at(-1).replace(/^.*?\d\.\d+: /, '').slice(0, 200) || code}`);
      const t = readTotals(read(`${name}.csv`));
      // One that was never made, or never finished, is a failure too.
      return { tried, failed: Math.max(t.failed, tried - t.ok), resent: t.resent, times: readTimes(read(`${scenario}_${pid}_rtt.csv`)) };
    });
    const sum = (k) => all.reduce((n, r) => n + r[k], 0);
    const times = all.flatMap((r) => r.times).sort((a, b) => a - b);
    return { size, tried: sum('tried'), failed: sum('failed'), resent: sum('resent'), p50: percentile(times, 50), p95: percentile(times, 95), worst: times.at(-1) ?? null, took: (Date.now() - started) / 1000 };
  }

  /** Somebody to be rung, at an address of this machine. */
  async listen(host, port) {
    const media = await freePort(host);
    const child = this.#start(`answer-${++this.n}`, ['-sf', 'answer.xml', '-i', host, '-p', String(port), '-mi', host, '-min_rtp_port', String(media), '-max_rtp_port', String(media + 3), '-rtp_echo', '-aa', this.#to()]);
    await wait(500);
    if (child.exitCode !== null) throw new Error(`SIPp could not listen on ${host}:${port}.`);
    this.listening.push(child);
    return child;
  }
  #to() {
    return `${this.target.host.includes(':') ? `[${this.target.host}]` : this.target.host}:${this.target.port}`;
  }

  async signIn(phones, { from, port, speed, times = phones.length }) {
    // Always said: SIPp's own choice is 5060, which is the real switch's.
    port ??= await freePort(from);
    const name = `register-${++this.n}`;
    const people = this.#people(`${name}.people`, phones.map((p) => [p.user, auth(p)]));
    const started = Date.now();
    const used = meter(this.target.pid);
    const child = this.#start(name, ['-sf', 'register.xml', '-inf', people, '-i', from, '-p', String(port), '-m', String(times), '-r', String(speed), '-aa', '-trace_rtt', '-rtt_freq', '1', '-recv_timeout', '8000', '-timeout', `${Math.ceil(times / speed) + 20}s`, this.#to()]);
    const code = await child.done;
    return { ...this.#result([{ name, pid: child.pid, tried: times, code }], 'register', speed, started), ...used(), speed };
  }

  /** `calls` calls started at `speed` a second and each held for `hold` seconds. `watch` is run when all are up. */
  async ring({ scenario = 'call', from, people, calls, speed, hold, size, watch }) {
    // One SIPp looks no further than a hundred ports for a call's sound, so it
    // plays to about that many calls. More are shared out between several.
    const together = Math.min(calls, Math.ceil(speed * (hold + 2)));
    const share = Math.ceil(together / CALLS_EACH);
    const started = Date.now();
    const parts = [];
    for (let i = 0; i < share; i++) {
      const name = `${scenario}-${++this.n}`;
      const tried = Math.floor(calls / share) + (i < calls % share ? 1 : 0);
      const file = this.#people(`${name}.people`, people.filter((_, k) => k % share === i));
      const rtp = 40_000 + i * 400;
      const child = this.#start(name, ['-sf', `${scenario}.xml`, '-inf', file, '-i', from, '-p', String(await freePort(from)), '-mi', from, '-min_rtp_port', String(rtp), '-max_rtp_port', String(rtp + 398), '-m', String(tried), '-l', String(tried), '-r', String(speed), '-rp', String(share * 1000), '-recv_timeout', String(hold * 1000), '-aa', '-trace_rtt', '-rtt_freq', '1', '-timeout', `${Math.ceil(calls / speed) + hold + 40}s`, this.#to()]);
      parts.push({ name, pid: child.pid, tried, done: child.done });
    }
    const done = Promise.all(parts.map(async (p) => (p.code = await p.done)));
    const seen = watch ? await watch(done) : {};
    await done;
    // With nobody left to answer, every call fails and the switch is not why.
    if (this.listening.some((c) => c.exitCode !== null || c.signalCode)) throw new Error('The SIPp that answers the calls stopped, so this round measured nothing.');
    return { ...this.#result(parts, scenario, size, started), ...seen };
  }

  stop() {
    for (const c of this.running) c.kill('SIGKILL');
    return Promise.all([...this.running].map((c) => c.done));
  }
}

/** Ends of calls and their sound can only be read off a switch that can be asked. */
const sound = (target) => (target.cli ? { ...readSound(target.cli('pjsip show channelstats')), at: Date.now() } : null);

/**
 * The whole test. `target` is { host, port, phones, [ours, carrierPort, cli,
 * pid] }; `not()` returns the reason to stop, and is asked before every round,
 * because a customer's phone can come back while this is running. What was
 * measured is put into `ladders` as it goes, so a test that is stopped half way
 * still has that half.
 */
export async function runLoad({ load, target, options, not = () => '', say = () => {}, ladders = [] }) {
  const from = target.from ?? HERE;
  const half = Math.floor(target.phones.length / 2);
  const [callers, called] = [target.phones.slice(0, half), target.phones.slice(half, half * 2)];
  const phonePort = await freePort(from);
  const quick = options.quick;
  let carrier;

  const climb = async (kind, sizes, one) => {
    const results = [];
    ladders.push({ kind, results });
    for (const size of sizes) {
      const stop = not();
      if (stop) throw new Error(`Stopped: ${stop}`);
      say(`${kind} ${size} ...`);
      const r = await one(size);
      r.why = shortfalls(r);
      results.push(r);
      if (r.why.length) break;
      await wait(1500);
    }
  };

  // The ones that will be rung sign in from the port they then answer on.
  const seated = await load.signIn(called, { from, port: phonePort, speed: 50 });
  if (seated.failed) throw new Error(`${seated.failed} of the ${called.length} phones could not sign in, so nothing was measured.`);
  await load.listen(from, phonePort);
  if (options.kinds.includes('out') && target.carrierPort) carrier = await load.listen(CARRIER, target.carrierPort);
  void carrier;

  // From the first half, so the ones being rung keep the address they have.
  const often = quick ? [10] : speeds(50, 1600);
  await climb('sign-ins', often, (speed) => load.signIn(callers, { from, speed, times: speed * (quick ? 1 : 10) }));

  const inside = (n) => Array.from({ length: n }, (_, i) => [callers[i % half].user, auth(callers[i % half]), mayRing(called[i % half].number)]);
  const people = {
    inside,
    out: (n) => Array.from({ length: n }, (_, i) => [callers[i % half].user, auth(callers[i % half]), mayRing(`1303555${String(100 + (i % 100)).padStart(4, '0')}`, 'outside')]),
    in: (n) => Array.from({ length: n }, (_, i) => [mayRing(`+1303555${String(100 + (i % 100)).padStart(4, '0')}`, 'outside'), '', mayRing(target.ours[i % target.ours.length], 'outside')]),
  };

  await climb('starts', quick ? [2] : speeds(5, 160), async (speed) => {
    const used = meter(target.pid);
    const r = await load.ring({ from, people: inside(Math.min(half, 500)), calls: speed * (quick ? 2 : 10), speed, hold: 1, size: speed });
    // The second they are held for is not part of how long starting them took.
    return { ...r, ...used(), speed, took: r.took - 1 };
  });

  for (const kind of options.kinds) {
    await climb(kind, rounds({ step: options.step, most: options['max-calls'] }), (size) => {
      const speed = Math.min(options['calls-a-second'], size);
      const start = Math.ceil(size / speed);
      return load.ring({
        scenario: kind === 'in' ? 'call-in' : 'call', from: kind === 'in' ? CARRIER : from, people: people[kind](size), calls: size, speed, hold: start + options.hold, size,
        watch: async (over) => {
          await wait((start + 2) * 1000);
          const first = sound(target);
          const used = meter(target.pid);
          await Promise.race([wait((options.hold - 4) * 1000), over]);
          const now = used();
          const last = sound(target);
          return { ...now, ...(last ? { ends: last.ends, endsWanted: size * 2, ...soundBetween(first, last) } : {}) };
        },
      });
    });
  }
  return ladders;
}

export function thisMachine({ asterisk, sipp }) {
  const cpus = os.cpus();
  return {
    when: new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC', cpu: cpus[0]?.model.trim() || os.arch(), cores: cpus.length, memoryGb: Math.round(os.totalmem() / 1024 ** 3),
    system: `${os.type()} ${os.release()}`, loadBefore: Math.round(os.loadavg()[0] * 100) / 100, asterisk, sipp,
  };
}
export const sippVersion = (bin) => {
  try {
    return /v(\d[\w.]*)/.exec(execFileSync(bin, ['-v'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))?.[1] ?? '?';
  } catch (err) {
    // Some versions print it and still exit with an error.
    return /v(\d[\w.]*)/.exec(String(err.stdout ?? ''))?.[1] ?? '?';
  }
};
