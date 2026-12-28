import { after, afterEach, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import bcrypt from 'bcryptjs';
import express from 'express';
import { makeCertificate } from './helpers/certificates.js';
import { AMI_SECRET, NO_SWITCH, startSwitch, until } from './helpers/real-switch.js';
import { sameNumbers, slugOf } from './helpers/same-numbers.js';
import { startServer } from './helpers/server.js';
import { sdp, sipHandset } from './helpers/sip-handset.js';

/**
 * Phones moved from a plain connection to an encrypted one, on a real switch
 * with a real certificate and a real address to fetch their files from.
 *
 * The phone here does what the maker's guide says one does: it reads its file,
 * signs in to its first server, goes to its second when the first does not
 * answer, restarts when it is told to, and encrypts as its file says. What is
 * asked at every step of every way it can go wrong is one thing: does 911 go
 * out from it.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transport-move-switch-'));
const NAME = 'sip.example.com';
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'spool', 'voicemail'), FAX_DIR: path.join(dir, 'fax'),
  CDR_BACKFILL_FILE: 'off', MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'outbox'), SWITCH_TIMEZONE: '', AUTO_APPLY: 'off', AUDIT_LOG_FILE: 'off',
  ASTERISK_DRIVER: 'ami', ASTERISK_SOUNDS_DIR: path.join(dir, 'no-sounds'), ASTERISK_ETC: path.join(dir, 'etc'), AMI_HOST: '127.0.0.1', AMI_USER: 'portal', AMI_PASSWORD: AMI_SECRET,
  SIP_REGISTRAR_HOST: NAME, VIRTUAL_PHONE_SWITCH: '127.0.0.1', PUBLIC_BASE_URL: 'https://portal.example.com', PROVISIONING_RATE_LIMIT: '100000',
});
for (const name of ['OUTBOUND_DIAL_FORMAT', 'DIAL_988_AS', 'DIAL_711_AS', 'E911_TRUNK_HOST', 'SRTP_REQUIRED', 'SIP_DEFAULT_TRANSPORT']) delete process.env[name];

const { db, migrate } = await import('../src/db/index.js');
const render = await import('../src/services/asterisk.js');
const { renderQueuesConf } = await import('../src/services/queue-config.js');
const { SipPhone } = await import('../src/services/sip-phone.js');
const { deviceAuthorization } = await import('../src/services/virtual-phone.js');
const { router: files } = await import('../src/routes/provisioning-public.js');
const moves = await import('../src/services/transport-move.js');

const [OURS, NEXT] = [1, 11];
const SECRET = 'scratch-Secret-1';
const TOKEN = 'ab'.repeat(16);
migrate();
sameNumbers(db, { accounts: [OURS, NEXT], trunkHost: (t) => `127.0.0.${40 + t}` });
db.prepare('UPDATE tenants SET provisioning_token = ? WHERE id = ?').run(TOKEN, OURS);
const MODEL = db.prepare("SELECT id FROM phone_models WHERE vendor = 'Yealink' AND model LIKE 'T4x%' AND reseller_id IS NULL").get().id;
const DECT = db.prepare("SELECT id FROM phone_models WHERE vendor = 'Yealink' AND model LIKE 'DECT%' AND reseller_id IS NULL").get().id;
const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(OURS);
const boss = { user: { ...db.prepare("SELECT * FROM users WHERE tenant_id = ? AND role = 'customer_admin'").get(OURS), is_staff: false }, ip: '' };
const LATER = 11 * 60_000;

after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('phones moved to encryption, on a real switch', { skip: NO_SWITCH }, () => {
  let pbx;
  let web;
  let base;
  let pem;
  let applied = '';
  let applying;
  const carriers = [];
  const phones = [];
  let sent = [];

  const write = (put) => {
    const text = [`[transport-tls]\ntype=transport\nprotocol=tls\nbind=127.0.0.1:${process.env.SIP_PORT_TLS}\ncert_file=${dir}/keys/fullchain.pem\npriv_key_file=${dir}/keys/privkey.pem\nmethod=tlsv1_2\n`,
      applied.transport, ...[OURS, NEXT].map((t) => render.renderPjsipConf(t)), render.renderTrunks()].join('\n').replaceAll('transport=transport-wss', 'transport=transport-udp');
    const same = text.replace(/^;.*$/gm, '') === applied.text;
    if (!same) put('pjsip.conf', text);
    applied.text = text.replace(/^;.*$/gm, '');
    return !same;
  };
  /** The stand-in for what puts the portal's files on the switch a moment after a change. */
  const apply = () => { if (write(pbx.put)) pbx.cli('module reload res_pjsip.so'); };

  /** A phone on a desk. */
  class Yealink {
    constructor(device, { model = 'SIP-T46U 108.86.0.118' } = {}) {
      Object.assign(this, { device, agent: `Yealink ${model} ${device.mac_address}`, blocked: false, restarts: 0, sip: null, on: false });
      phones.push(this);
    }

    async read() {
      const r = await fetch(`${base}/prov/${TOKEN}/${this.device.mac_address}.cfg`, { headers: { authorization: deviceAuthorization(this.device.id), 'user-agent': this.agent, 'x-forwarded-proto': 'https' } }).catch(() => ({ status: 0 }));
      if (r.status !== 200) return false;
      for (const line of (await r.text()).split('\n')) {
        const [, name, value] = /^([a-z][\w.]*)\s*=\s*(.*?)\s*$/.exec(line) ?? [];
        // What its file no longer mentions, a phone keeps.
        if (name) (this.settings ??= {})[name] = value;
      }
      return true;
    }

    /** Signed in to the first server, or to the second when there is one and the first does not answer. */
    async connect() {
      const s = this.settings;
      const servers = s['account.1.fallback.redundancy_type'] === '1' ? [1, 2] : [1];
      for (const n of servers) {
        const at = `account.1.sip_server.${n}`;
        const transport = { 0: 'udp', 1: 'tcp', 2: 'tls' }[s[`${at}.transport_type`]];
        const port = this.blocked && transport === 'tls' ? 1 : Number(s[`${at}.port`]);
        const sip = new SipPhone({
          account: {
            user: s['account.1.user_name'], auth_user: s['account.1.auth_name'], password: s['account.1.password'], display_name: 'Desk', server: s[`${at}.address`], port, transport,
            srtp: this.cannotEncrypt ? 'off' : { 0: 'off', 1: 'optional', 2: 'required' }[s['account.1.srtp_encryption']], codecs: ['ulaw'], expires: Number(s[`${at}.expires`]),
          },
          target: { host: '127.0.0.1', port, media: '127.0.0.1' }, ca: pem, timing: { giveUp: 1500 },
        });
        sip.on('log', (l) => { if (/fetch its file again/.test(l.text) && this.sip === sip) this.restart(); });
        if (await sip.start().catch(() => false)) {
          this.sip = sip;
          return transport;
        }
      }
      this.sip = null;
      return null;
    }

    async plugIn() {
      this.on = true;
      await this.read();
      return this.connect();
    }

    /** Out of the socket: the switch is told nothing. */
    unplug() {
      this.on = false;
      if (this.sip) {
        this.sip.over = true;
        for (const t of this.sip.timers) clearTimeout(t);
        this.sip.wire?.close?.();
      }
      this.sip = null;
    }

    async restart() {
      this.restarts += 1;
      this.unplug();
      if (this.dies) return;
      await this.plugIn();
    }

    get over() { return this.sip?.registered ? this.sip.account.transport : null; }

    /** Dials, waits for an answer and hangs up. */
    async call(number, { stay = false } = {}) {
      const before = sent.length;
      const last = this.sip.calls.get(await this.sip.dial(number));
      const out = { answered: last.state === 'answered', reason: last.reason, secure: last.secure, sent: sent.slice(before), last };
      if (stay || !out.answered) return out;
      // Voicemail is listened to for a moment: the portal asks the switch how
      // the call sounds, and one already hung up tells it nothing.
      await new Promise((r) => setTimeout(r, number === '*97' ? 2000 : 250));
      await this.sip.hangup(last.id);
      await until('the call to end', () => !pbx.cli('core show channels concise').trim());
      return out;
    }

    async rings() {
      const known = this.sip.calls.size;
      pbx.cli(`channel originate PJSIP/${this.device.sip_username} application Wait 3`);
      const ok = await until('it to ring', () => this.sip?.calls.size > known, 5000).then(() => true, () => false);
      const call = [...(this.sip?.calls.values() ?? [])].at(-1);
      if (ok) {
        await this.sip.answer(call.id);
        await until('it to be answered', () => call.state === 'answered');
        await this.sip.hangup(call.id);
      }
      await until('the call to end', () => !pbx.cli('core show channels concise').trim());
      return ok && { secure: call.secure };
    }
  }

  let nth = 0;
  const desk = async (more = {}, model = MODEL) => {
    nth += 1;
    const mac = `805ec0${String(nth).padStart(6, '0')}`;
    const line = db.prepare("SELECT id FROM extensions WHERE tenant_id = ? AND number = '1002'").get(OURS).id;
    const id = Number(db.prepare(
      `INSERT INTO devices (tenant_id, extension_id, label, kind, vendor, model, phone_model_id, mac_address, sip_username, sip_password, transport, status, max_contacts)
       VALUES (?, ?, ?, 'desk_phone', 'Yealink', 'T46U', ?, ?, ?, ?, 'transport-udp', 'active', 1)`,
    ).run(OURS, line, `Desk ${nth}`, model, mac, `same-1-desk${nth}`, SECRET).lastInsertRowid);
    db.prepare(
      `INSERT INTO e911_locations (tenant_id, device_id, caller_name, company_name, street, city, state, postal_code, status, callback_number, registered_callback, sip_from_id, sip_geolocation_id, provider, provider_endpoint_id)
       VALUES (?, ?, 'Desk', 'Same Name Ltd', '1 Main St', 'New York', 'NY', '10001', 'verified', '+12125562001', '+12125562001', ?, ?, 'telnyx', ?)`,
    ).run(OURS, id, `desk-${nth}`, `geo-${nth}`, `ep-${nth}`);
    apply();
    const phone = new Yealink(db.prepare('SELECT * FROM devices WHERE id = ?').get(id), more);
    assert.equal(await phone.plugIn(), 'udp');
    await until('the portal to have seen it', () => render.asterisk().contacts.get(phone.device.sip_username)?.reachable);
    return phone;
  };
  const row = (phone) => db.prepare('SELECT * FROM transport_moves WHERE device_id = ?').get(phone.device.id);
  const device = (phone) => db.prepare('SELECT * FROM devices WHERE id = ?').get(phone.device.id);
  const endpoint = (phone) => {
    const text = pbx.cli(`pjsip show endpoint ${phone.device.sip_username}`);
    return { transport: /^\s*transport\s*:\s*(\S+)/m.exec(text)?.[1], either: /media_encryption_optimistic\s*:\s*true/.test(text), encrypts: /media_encryption\s*:\s*sdes/.test(text) };
  };
  /** Passes until it is so. What the portal's timer does every fifteen seconds. */
  const reaches = (phone, status, now = 0) => until(`${phone.device.label} to be ${status}`, async () => {
    await moves.sweepMoves({ now: Date.now() + now });
    return row(phone)?.status === status;
  }, 20_000);
  /** Told, and perhaps signed in on the new connection already: it can take less than a pass. */
  const isTold = (phone) => until(`${phone.device.label} to have been told`, async () => {
    await moves.sweepMoves();
    return ['sent', 'checking'].includes(row(phone)?.status);
  }, 20_000);
  /** The portal hears of a call a moment after the phone does. */
  const isHeard = (phone) => until('the portal to have heard the call', () => render.asterisk().onThePhone(phone.device.sip_username));
  const settles = (phone) => until('the switch to have its last word', async () => {
    await moves.sweepMoves();
    return row(phone)?.open === 0;
  });
  /** 911 goes out from it now, with where it is. */
  const reaches911 = async (phone, when, { recorded = true } = {}) => {
    const { answered, reason, sent: got } = await phone.call('911');
    assert.ok(answered, `911 ${when}: ${reason}`);
    assert.equal(got.length, 1, when);
    assert.match(got[0].uri, /^sip:\+?1?911@/);
    // The hour in which nothing is touched is another test's.
    if (recorded) await until('the portal to have written the call down', () => db.prepare('SELECT 1 FROM emergency_calls').get());
    db.prepare('DELETE FROM emergency_calls').run();
  };
  /** It was told, and is signed in again. */
  const isBack = (phone) => until('it to sign in again', () => phone.restarts && phone.over);
  /** Reads its file again, once the hour after the last 911 call here is made to be over. */
  const readsAgain = (phone) => until('it to be given its last file', async () => {
    db.prepare('DELETE FROM emergency_calls').run();
    await phone.read();
    return row(phone).fetched_stage === 'one';
  });
  const start = (...them) => moves.startMoves(boss, tenant, them.map((p) => p.device.id));

  before(async () => {
    pem = makeCertificate(path.join(dir, 'keys'), { names: [NAME] });
    // As a public authority's is known to the portal and to phones.
    tls.setDefaultCACertificates([...tls.getCACertificates('default'), pem]);
    process.env.SIP_PORT_TLS = String(25_061 + Math.floor(Math.random() * 900));
    for (const t of [OURS, NEXT]) {
      const address = `127.0.0.${40 + t}`;
      const carrier = await sipHandset({ port: 0, address, reply: (m) => { sent.push(m); return { status: 200, reason: 'OK', body: sdp(address) }; } });
      carriers.push(carrier);
      db.prepare("UPDATE trunks SET port = ? WHERE owner_type = 'tenant' AND owner_id = ?").run(carrier.port, t);
    }
    pbx = await startSwitch({
      dir,
      write: (put, about) => {
        process.env.SIP_PORT_UDP = String(about.port);
        applied = { transport: about.transport, text: '' };
        write(put);
        put('extensions.conf', [...[OURS, NEXT].map((t) => render.renderDialplan(t)), render.renderOutbound(), render.renderFromPstn()].join('\n').replaceAll('TrySystem(', 'NoOp('));
        put('voicemail.conf', render.renderVoicemailConf());
        put('queues.conf', renderQueuesConf());
        put('pjsip_notify.conf', ';\n');
      },
    });
    process.env.AMI_PORT = String(pbx.amiPort);
    await render.asterisk().ready;
    const app = express();
    app.set('trust proxy', true);
    app.use('/prov', files);
    await new Promise((resolve) => { web = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${web.address().port}`;
    applying = setInterval(apply, 300);
  });
  afterEach(() => {
    phones.splice(0).forEach((p) => p.unplug());
    pbx.cli('channel request hangup all');
    db.exec("DELETE FROM transport_moves; DELETE FROM emergency_calls; UPDATE devices SET status = 'disabled' WHERE label LIKE 'Desk %'");
    sent = [];
  });
  after(async () => {
    clearInterval(applying);
    render.asterisk().client.close();
    web?.close();
    await pbx?.stop();
    carriers.forEach((c) => c.close());
  });

  /** On the encrypted connection, its call heard: finished. */
  const moved = async (phone) => {
    await start(phone);
    await isTold(phone);
    await isBack(phone);
    await reaches(phone, 'checking');
    await until('the switch to know', () => endpoint(phone).transport === 'transport-tls');
    assert.equal((await phone.call('*97')).secure, true);
    await reaches(phone, 'moved');
  };
  /** Rung again and again until it rings, as people would who call it. */
  const soonRings = async (phone, ms) => {
    const began = Date.now();
    while (!(await phone.rings())) assert.ok(Date.now() - began < ms, `it does not ring after ${Date.now() - began} ms`);
  };

  test('a phone that can: 911 goes out at every step, and at the end everything is encrypted', async () => {
    const phone = await desk();
    assert.deepEqual(await moves.checkCertificate(), { ok: true, reason: '' });
    await reaches911(phone, 'before');
    await start(phone);
    await reaches(phone, 'preparing');
    await until('the switch to take it either way', () => endpoint(phone).either);
    assert.equal(endpoint(phone).transport, 'transport-udp');
    await reaches911(phone, 'while the switch is being told');
    assert.equal(phone.restarts, 0);

    await isTold(phone);
    await isBack(phone);
    assert.equal(phone.over, 'tls');
    // Before the portal has looked, and before the switch has been told.
    await reaches911(phone, 'the moment it is back');
    await reaches(phone, 'checking');
    await until('the switch to know', () => endpoint(phone).transport === 'transport-tls');
    assert.equal(device(phone).transport, 'transport-tls');
    assert.equal(phone.settings['account.1.sip_server.2.transport_type'], '0', 'it still has its old connection to go to');
    assert.ok(await phone.rings());
    // The switch drops the old address after it takes the new one, which is not
    // the phone going: the portal used to show it as signed out for a minute.
    assert.ok(render.asterisk().contacts.get(phone.device.sip_username)?.registered);

    const { answered, secure } = await phone.call('*97');
    assert.deepEqual({ answered, secure }, { answered: true, secure: true });
    await reaches(phone, 'moved');
    await reaches911(phone, 'moved');
    db.prepare("DELETE FROM emergency_calls").run();
    const was = { ...phone.settings };
    phone.unplug();
    assert.equal(await phone.plugIn(), 'tls');
    assert.deepEqual(phone.settings, was, 'its old connection stays in its file, in reserve');
    for (let i = 0; i < 3; i++) await moves.sweepMoves();
    assert.deepEqual([row(phone).status, row(phone).open], ['moved', 1]);
    assert.deepEqual(endpoint(phone), { transport: 'transport-tls', either: true, encrypts: true });
    await reaches911(phone, 'at the end');
    assert.deepEqual(await phone.rings(), { secure: true });
    assert.equal(phone.restarts, 1);
  });

  test('a phone moved long ago whose encrypted connection is closed to it is on its old one, 911 included, and put back', async () => {
    const phone = await desk();
    await moved(phone);
    // A new firewall: it loses the connection, and goes to the other by itself.
    phone.blocked = true;
    phone.unplug();
    assert.equal(await phone.connect(), 'udp');
    await reaches911(phone, 'fallen back, before the portal has looked');
    // It reads its file as it does all day, before and after the portal knows.
    for (let i = 0; i < 2; i++) {
      phone.unplug();
      assert.equal(await phone.plugIn(), 'udp', 'its file has its old connection in it still');
      await reaches911(phone, 'its file read again');
      await reaches(phone, 'sent');
    }
    assert.equal(device(phone).transport, 'transport-udp', 'not counted as encrypted');
    // Open again: it is where it was, with nothing asked of anybody.
    phone.blocked = false;
    phone.unplug();
    assert.equal(await phone.connect(), 'tls');
    await reaches(phone, 'moved');
    assert.equal(device(phone).transport, 'transport-tls');
    // And closed for good.
    phone.blocked = true;
    phone.unplug();
    assert.equal(await phone.connect(), 'udp');
    await reaches(phone, 'sent');
    await reaches(phone, 'put_back', LATER);
    await readsAgain(phone);
    phone.unplug();
    assert.equal(await phone.connect(), 'udp');
    await settles(phone);
    await reaches911(phone, 'put back');
    await soonRings(phone, 10_000);
  });

  test('a moved phone switched off, and on again behind a firewall, reads its file first and still calls 911', async () => {
    const phone = await desk();
    await moved(phone);
    phone.unplug();
    phone.blocked = true;
    // The switch thinks it is where it was: nobody has told it otherwise.
    await moves.sweepMoves();
    assert.equal(row(phone).status, 'moved');
    assert.equal(await phone.plugIn(), 'udp');
    await reaches911(phone, 'on again');
    await reaches(phone, 'sent');
    await until('the switch to know', () => endpoint(phone).transport === 'transport-udp');
    await soonRings(phone, 20_000);
  });

  test('a moved phone whose template loses its room for two connections is never left without a file: 911 goes out, with a new password too', async () => {
    const template = db.prepare('SELECT template FROM phone_models WHERE id = ?').get(MODEL).template;
    const edits = [`${template}\naccount.2.enable = 1\n`, `${template}\naccount.1.outbound_proxy_enable = 1\n`, `${template}\naccount.1.sip_server.1.expires = 60\n`];
    try {
      for (const [i, edited] of edits.entries()) {
        const phone = await desk();
        await moved(phone);
        db.prepare('UPDATE phone_models SET template = ? WHERE id = ?').run(edited, MODEL);
        db.prepare('UPDATE devices SET sip_password = ? WHERE id = ?').run(`scratch-Secret-new-${i}`, phone.device.id);
        await until('the switch to have the new password', () => applied.text.includes(`scratch-Secret-new-${i}`));
        // Before the portal has looked, and as it comes out of a factory reset the second time.
        if (i === 1) phone.settings = undefined;
        phone.unplug();
        assert.equal(await phone.plugIn(), 'udp', `it has a file, and the old connection in it (${i})`);
        assert.equal(phone.settings['account.1.password'], `scratch-Secret-new-${i}`);
        await reaches911(phone, 'its file read, before the portal has looked');
        await reaches(phone, 'put_back');
        assert.match(row(phone).note, /template/);
        assert.equal(device(phone).transport, 'transport-udp', 'and is not counted as encrypted');
        const listed = (await moves.overview(tenant)).phones.find((p) => p.device_id === phone.device.id);
        assert.deepEqual([listed.status, listed.note], ['put_back', row(phone).note]);
        await settles(phone);
        await until('the switch to be as it was', () => !endpoint(phone).encrypts);
        await reaches911(phone, 'put back');
        await soonRings(phone, 20_000);
        phone.unplug();
        db.prepare('DELETE FROM transport_moves').run();
        db.prepare('UPDATE phone_models SET template = ? WHERE id = ?').run(template, MODEL);
      }
    } finally {
      db.prepare('UPDATE phone_models SET template = ? WHERE id = ?').run(template, MODEL);
    }
  });

  test('a moved phone given another template keeps its old connection in reserve: it calls 911 and rings when the encrypted one closes', async () => {
    const T8 = db.prepare("SELECT id FROM phone_models WHERE vendor = 'Yealink' AND model LIKE 'T8x%' AND reseller_id IS NULL").get().id;
    const phone = await desk();
    await moved(phone);
    db.prepare('UPDATE devices SET phone_model_id = ? WHERE id = ?').run(T8, phone.device.id);
    for (let i = 0; i < 3; i++) await moves.sweepMoves();
    assert.deepEqual([row(phone)?.status, row(phone)?.open], ['moved', 1]);
    phone.unplug();
    assert.equal(await phone.plugIn(), 'tls');
    assert.equal(phone.settings['account.1.sip_server.2.transport_type'], '0');
    await reaches911(phone, 'on its new template');
    phone.blocked = true;
    phone.unplug();
    assert.equal(await phone.connect(), 'udp');
    await reaches911(phone, 'fallen back');
    const timer = setInterval(() => moves.sweepMoves(), 5000);
    try {
      await soonRings(phone, 25_000);
    } finally {
      clearInterval(timer);
    }
    assert.equal(device(phone).transport, 'transport-udp');
    assert.equal((await moves.overview(tenant)).phones.find((p) => p.device_id === phone.device.id).status, 'sent');
  });

  test('a phone put back by a person rings again within seconds', async () => {
    const phone = await desk();
    await moved(phone);
    assert.ok(await phone.rings());
    moves.putBack(boss, tenant, phone.device.id);
    await readsAgain(phone);
    phone.unplug();
    assert.equal(await phone.connect(), 'udp');
    const timer = setInterval(() => moves.sweepMoves(), 5000);
    try {
      await soonRings(phone, 25_000);
      await until('the switch to have its last word', () => row(phone).open === 0);
      await soonRings(phone, 10_000);
    } finally {
      clearInterval(timer);
    }
    assert.equal(endpoint(phone).encrypts, false);
    await reaches911(phone, 'put back');
  });

  test('a phone the firewall stops: it is on its old connection within its restart, and put back', async () => {
    const phone = await desk();
    const rest = await desk();
    phone.blocked = true;
    await start(phone, rest);
    await reaches(phone, 'sent');
    await isBack(phone);
    assert.equal(phone.over, 'udp');
    assert.equal(row(rest).status, 'waiting', 'one of a model goes first');
    await reaches911(phone, 'on its second server');
    assert.ok(await phone.rings());
    // Not a moment before ten minutes, nor on a portal's first look after one.
    await moves.sweepMoves();
    assert.equal(row(phone).status, 'sent');
    await reaches(phone, 'put_back', LATER);
    assert.match(row(phone).note, /went back to its old one by itself/);
    assert.equal(device(phone).transport, 'transport-udp');
    assert.equal(row(rest), undefined, 'the others are not started');
    assert.equal(rest.restarts, 0);
    await reaches911(phone, 'put back, and not read yet');
    await readsAgain(phone);
    assert.equal(phone.settings['account.1.sip_server.1.transport_type'], '0');
    assert.equal(phone.settings['account.1.sip_server.2.transport_type'], '0');
    assert.equal(phone.settings['account.1.srtp_encryption'], '0');
    phone.unplug();
    await phone.connect();
    await settles(phone);
    await until('the switch to be as it was', () => !endpoint(phone).encrypts);
    await reaches911(phone, 'put back');
    assert.ok(await phone.rings());
  });

  test('a phone switched off half way is listed, and calls 911 when it is switched on again', async () => {
    const phone = await desk();
    phone.dies = true;
    await start(phone);
    await reaches(phone, 'sent');
    await until('it to go off', () => phone.restarts === 1);
    // The switch asks every phone once a minute whether it is there.
    pbx.cli(`pjsip qualify ${phone.device.sip_username}`);
    await until('the switch to have noticed', () => /Unavail/.test(pbx.cli(`pjsip show aor ${phone.device.sip_username}`)));
    await reaches(phone, 'put_back', LATER);
    assert.match(row(phone).note, /has not signed in since/);
    const listed = (await moves.overview(tenant)).phones.find((p) => p.device_id === phone.device.id);
    assert.equal(listed.status, 'put_back');
    phone.dies = false;
    // As it went off: before it had read anything, or after.
    assert.equal(await phone.plugIn(), 'udp');
    await reaches911(phone, 'back on');
    await settles(phone);
    await reaches911(phone, 'and settled');
  });

  test('a phone switched off after it read its file, then on, with the portal not looking', async () => {
    const phone = await desk();
    await start(phone);
    await isTold(phone);
    await isBack(phone);
    assert.equal(phone.over, 'tls');
    phone.unplug();
    assert.equal(await phone.plugIn(), 'tls');
    await reaches911(phone, 'back on');
    await reaches(phone, 'checking');
    // The encrypted port is closed to it the next day.
    phone.unplug();
    phone.blocked = true;
    await until('the switch to know', () => endpoint(phone).transport === 'transport-tls');
    assert.equal(await phone.plugIn(), 'udp');
    // Asked where the phone no longer is, it finds nobody. That is no answer.
    pbx.cli(`pjsip qualify ${phone.device.sip_username}`);
    await until('the switch to have found nobody', () => /Unavail/.test(pbx.cli(`pjsip show aor ${phone.device.sip_username}`)));
    await reaches911(phone, 'fallen back');
    await reaches(phone, 'sent');
    assert.equal(device(phone).transport, 'transport-udp');
    await until('the switch to know', () => endpoint(phone).transport === 'transport-udp');
    await until('the switch to have asked it again', async () => { await moves.sweepMoves(); return /Avail/.test(pbx.cli(`pjsip show aor ${phone.device.sip_username}`)); });
    assert.ok(await phone.rings());
  });

  test('a phone on a call is not told until it has hung up', async () => {
    const phone = await desk();
    const { last } = await phone.call('*97', { stay: true });
    await isHeard(phone);
    await start(phone);
    for (let i = 0; i < 3; i++) await moves.sweepMoves();
    assert.equal(row(phone).status, 'waiting');
    await phone.sip.hangup(last.id);
    await reaches(phone, 'preparing');
    // One that begins a call after the switch was told.
    const second = await phone.call('*97', { stay: true });
    await until('the switch to take it either way', () => endpoint(phone).either);
    for (let i = 0; i < 3; i++) await moves.sweepMoves();
    assert.equal(row(phone).status, 'preparing');
    assert.equal(second.last.state, 'answered', 'the switch being told did not end it');
    await phone.sip.hangup(second.last.id);
    await isTold(phone);
  });

  test('nothing is told, and no file changes, during a 911 call and in the hour after one', async () => {
    const phone = await desk();
    const other = await desk({ model: 'W70B 146.86.0.10' }, DECT);
    await start(phone, other);
    await isTold(phone);
    await isBack(phone);
    assert.equal(phone.over, 'tls');
    await reaches(phone, 'checking');
    const { last } = await phone.call('911', { stay: true });
    assert.equal(last.state, 'answered');
    const was = { ...phone.settings };
    const restarts = other.restarts;
    await until('its call to have been heard', async () => { await moves.sweepMoves(); return row(phone).status === 'moved'; });
    await phone.read();
    assert.deepEqual(phone.settings, was, 'its file is the one it has');
    await phone.sip.hangup(last.id);
    await until('the call to end', () => !pbx.cli('core show channels concise').trim());
    // The other phone may have been told before the call; not from now on.
    const told = row(other).status;
    for (let i = 0; i < 3; i++) await moves.sweepMoves();
    if (['waiting', 'preparing'].includes(told)) assert.equal(row(other).status, told);
    assert.equal(other.restarts, restarts);
    moves.putBack(boss, tenant, phone.device.id);
    await phone.read();
    assert.deepEqual(phone.settings, was, 'nor in the hour after it');
    db.prepare("UPDATE emergency_calls SET at = datetime('now', '-61 minutes')").run();
    await phone.read();
    assert.equal(phone.settings['account.1.srtp_encryption'], '0');
  });

  test('a phone that signs in and cannot encrypt is never insisted on', async () => {
    const phone = await desk();
    phone.cannotEncrypt = true;
    await start(phone);
    await isTold(phone);
    await reaches(phone, 'checking');
    const { answered, secure } = await phone.call('*97');
    assert.deepEqual({ answered, secure }, { answered: true, secure: false });
    await until('it to be said', () => /was not encrypted/.test(row(phone).note));
    await moves.sweepMoves();
    assert.equal(row(phone).status, 'checking');
    await reaches911(phone, 'without encryption');
    moves.putBack(boss, tenant, phone.device.id);
    await reaches911(phone, 'put back by a person');
    await readsAgain(phone);
    phone.unplug();
    assert.equal(await phone.connect(), 'udp');
    await settles(phone);
    await reaches911(phone, 'and settled');
  });

  test('a switch that cannot be asked decides nothing', async () => {
    const phone = await desk();
    phone.blocked = true;
    await start(phone);
    await reaches(phone, 'sent');
    await isBack(phone);
    const driver = { ...render.asterisk(), connected: true, onSignIn: () => {}, phoneConnections: async () => { throw new Error('gone'); } };
    await moves.sweepMoves({ driver, now: Date.now() + LATER });
    assert.equal(row(phone).status, 'sent');
    // Back again: the first answer is not acted on either, since the phone had
    // nowhere to sign in to while the switch was away.
    await moves.sweepMoves({ now: Date.now() + LATER });
    assert.equal(row(phone).status, 'sent');
    await reaches(phone, 'put_back', LATER + 4 * 60_000);
  });

  // Last: from here on it is the portal itself that looks, on its own clock.
  test('the portal, stopped in the middle and started again, goes on from where it was', async () => {
    const phone = await desk();
    moves.sweepWith(() => {});
    render.asterisk().client.close();
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync('demo1234', 4), boss.user.id);
    fs.writeFileSync(path.join(dir, 'ca.pem'), pem);
    let portal;
    const run = async () => {
      portal = await startServer({
        cwd: path.join(import.meta.dirname, '..'),
        env: {
          ...process.env, AMI_PORT: String(pbx.amiPort), NODE_EXTRA_CA_CERTS: path.join(dir, 'ca.pem'), MFA_REQUIRED: 'false', AUTH_RATE_LIMIT: '1000', API_RATE_LIMIT: '100000',
          JWT_SECRET: 'transport-move-test-secret-0123456789abcdef', APPLY_SPOOL: '/dev/null/apply', NUMBER_SWEEP_MINUTES: '0', TRUST_PROXY: '1',
        },
      });
      base = portal.origin;
    };
    const die = async () => {
      if (portal.proc.exitCode !== null || portal.proc.signalCode) return;
      const gone = new Promise((resolve) => { portal.proc.once('exit', resolve); });
      portal.proc.kill('SIGKILL');
      await gone;
    };
    try {
      await run();
      const post = async (where, body, token) => {
        const r = await fetch(portal.base + where, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
        return { status: r.status, body: await r.json() };
      };
      const { token } = (await post('/auth/login', { email: boss.user.email, password: 'demo1234' })).body;
      const began = await until('the portal to know the phone is there', async () => {
        const res = await post('/provisioning/transport-moves', { device_ids: [phone.device.id] }, token);
        assert.ok(res.status === 202 || /not signed in now/.test(res.body.error), JSON.stringify(res.body));
        return res.status === 202 && res.body;
      });
      assert.deepEqual(began.data, { started: 1, at_once: 5 });
      phone.dies = true;
      await until('it to have been told, and to go off', () => phone.restarts === 1, 40_000);
      await die();
      phone.dies = false;
      // Nobody is there to read its file from, or to see it come back.
      await phone.plugIn();
      assert.equal(phone.over, 'udp');
      await reaches911(phone, 'with no portal', { recorded: false });
      await run();
      // It is told nothing twice; it reads its file when it next would.
      await phone.restart();
      assert.equal(phone.over, 'tls');
      await reaches911(phone, 'with a new portal', { recorded: false });
      await until('the new portal to have seen it', () => row(phone).status === 'checking', 40_000);
      await until('the switch to know', () => endpoint(phone).transport === 'transport-tls');
      assert.equal((await phone.call('*97')).secure, true);
      await until('it to have heard the call', () => row(phone).status === 'moved', 40_000);
      await reaches911(phone, 'moved', { recorded: false });
    } finally {
      await die();
    }
  });
});
