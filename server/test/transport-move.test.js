import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { daysFromNow, makeCertificate } from './helpers/certificates.js';
import { ADMIN, SUPER, USER, demoPortal } from './helpers/demo.js';

/**
 * Who is moved to an encrypted connection, in what order, and who may ask.
 *
 * What a phone and the switch then do with it, and that 911 goes out at every
 * step, is in transport-move-switch.test.js, on a real switch. The switch here
 * is a stand-in that says what it is told to.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transport-move-'));
const NAME = 'sip.example.com';
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), AUDIT_LOG_FILE: 'off', AUTO_APPLY: 'off', ASTERISK_DRIVER: 'ami', AMI_HOST: '127.0.0.1', AMI_PORT: '1', ASTERISK_ETC: path.join(dir, 'etc'),
  SIP_REGISTRAR_HOST: NAME, VIRTUAL_PHONE_SWITCH: '127.0.0.1', PUBLIC_BASE_URL: 'https://portal.example.com',
});
for (const name of ['SRTP_REQUIRED', 'SIP_DEFAULT_TRANSPORT', 'SIP_PORT_UDP', 'SIP_PORT_TLS', 'SIP_PORT_UDP_ALT']) delete process.env[name];
fs.mkdirSync(process.env.ASTERISK_ETC);
const TRANSPORTS = path.join(process.env.ASTERISK_ETC, 'pjsip.conf');
fs.writeFileSync(TRANSPORTS, '[transport-tls]\ntype=transport\nprotocol=tls\n');

const { db, migrate } = await import('../src/db/index.js');
const { AmiDriver, asterisk, renderPjsipConf } = await import('../src/services/asterisk.js');
const { renderForDevice } = await import('../src/services/provisioning.js');
const { noteFetched, withStandby } = await import('../src/lib/transport-stage.js');
const moves = await import('../src/services/transport-move.js');

migrate();
db.exec(`
  INSERT INTO resellers (id, name, slug) VALUES (1, 'R', 'r');
  INSERT INTO tenants (id, reseller_id, name, slug, sip_domain, provisioning_token) VALUES (1, 1, 'Acme', 'acme', 'acme.example.com', '${'ab'.repeat(16)}'), (2, 1, 'Next', 'next', 'next.example.com', '${'cd'.repeat(16)}');
  INSERT INTO extensions (id, tenant_id, number, display_name) VALUES (1, 1, '1001', 'Dana Reyes'), (2, 2, '1001', 'Sam Oduya');
`);
const model = (like, vendor = 'Yealink') => db.prepare('SELECT id FROM phone_models WHERE vendor = ? AND model LIKE ? AND reseller_id IS NULL').get(vendor, like).id;
const T4 = model('T4x%');
const DECT = model('DECT%');
let nth = 0;
const add = (more = {}) => {
  nth += 1;
  const row = {
    tenant_id: 1, extension_id: 1, label: `Desk ${nth}`, kind: 'desk_phone', vendor: 'Yealink', model: 'T46U', phone_model_id: T4, mac_address: `805ec1${String(nth).padStart(6, '0')}`,
    sip_username: `acme-${nth}`, sip_password: 'scratch-Secret-1', transport: 'transport-udp', status: 'active', max_contacts: 1,
    provisioned_agent: 'Yealink SIP-T46U 108.86.0.118 80:5e:c1:00:00:01', ...more,
  };
  const id = Number(db.prepare(`INSERT INTO devices (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row)).lastInsertRowid);
  if (more.provisioned_at === undefined) db.prepare("UPDATE devices SET provisioned_at = datetime('now', '-3 hours') WHERE id = ?").run(id);
  return db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
};
const account = (id) => db.prepare('SELECT * FROM tenants WHERE id = ?').get(id);
const req = () => ({ user: { id: null, email: 'boss@acme.example.com', role: 'customer_admin' }, ip: '' });
const row = (d) => db.prepare('SELECT * FROM transport_moves WHERE device_id = ?').get(d.id);
const count = (status) => db.prepare('SELECT count(*) AS n FROM transport_moves WHERE status = ?').get(status).n;

/** A switch: where each phone is, whether it is on a call, and whether it hears. */
class Switch {
  constructor() {
    Object.assign(this, { name: 'ami', connected: true, phones: new Map(), contacts: new Map(), told: [], hears: true });
  }
  signIn(d, encrypted = false) {
    this.phones.set(d.sip_username, encrypted);
    this.contacts.set(d.sip_username, { registered: true, reachable: true });
  }
  signOut(d) { this.phones.delete(d.sip_username); this.contacts.delete(d.sip_username); }
  onThePhone(endpoint) { return this.busy === endpoint; }
  async phoneConnections(endpoint) {
    const d = db.prepare('SELECT * FROM devices WHERE sip_username = ?').get(endpoint);
    const text = renderPjsipConf(d.tenant_id).split(/^(?=\[)/m).find((s) => s.startsWith(`[${endpoint}]\ntype=endpoint`));
    const on = this.phones.get(endpoint);
    return {
      transport: /^transport=(.*)$/m.exec(text)[1], either_way: /^media_encryption_optimistic=yes$/m.test(text), idle: this.busy !== endpoint,
      contacts: on === undefined ? [] : [{ encrypted: on, answers: !this.silent, known: !this.silent }],
    };
  }
  async notifyEndpoint(endpoint, event) { this.told.push([endpoint, event]); return this.hears ? { success: true, message: '' } : { success: false, message: 'nobody there' }; }
  async soundEncrypted() { return true; }
}

let pbx;
const ready = { ok: true, reason: '' };
const pass = (more = {}) => moves.sweepMoves({ driver: pbx, ready, ...more });
const put = (...ds) => { for (const d of ds) db.prepare("INSERT INTO transport_moves (device_id, tenant_id, phone_model_id, mac_address, from_transport) VALUES (?, ?, ?, ?, ?)").run(d.id, d.tenant_id, d.phone_model_id, d.mac_address, d.transport); };
beforeEach(() => {
  db.exec('DELETE FROM transport_moves; DELETE FROM emergency_calls; DELETE FROM devices;');
  pbx = new Switch();
});
after(() => { asterisk().client.close(); fs.rmSync(dir, { recursive: true, force: true }); });

describe('which phones can be moved from here', () => {
  test('only one that goes back to its old connection by itself, and the rest are told why', () => {
    assert.equal(moves.whyNot({ ...add(), make: 'Yealink' }), null);
    const why = (more, make = 'Yealink') => moves.whyNot({ ...add(more), make });
    assert.match(why({ phone_model_id: model('%', 'Fanvil') }, 'Fanvil'), /not certain that a Fanvil would go back.*911 included/);
    assert.match(why({ provisioned_agent: 'Yealink SIP-T46G 28.80.0.95 80:5e:c1:00:00:01' }), /firmware is too old \(version 80/);
    assert.match(why({ provisioned_agent: 'Yealink T88W 185.86.0.5 80:5e:c1:00:00:01' }), /not certain that a Yealink T88W/);
    assert.match(why({ provisioned_agent: '' }), /has not said which model/);
    assert.match(why({ provisioned_at: null }), /has not fetched its settings/);
    assert.match(why({ provisioned_at: '2020-01-01 00:00:00' }), /has not fetched its settings/);
    assert.match(why({ phone_model_id: null }, null), /does not set it up/);
    assert.match(why({ mac_address: '' }), /does not set it up/);
    assert.match(why({ kind: 'softphone' }), /program on a computer/);
    assert.match(why({ kind: 'ata' }), /Only desk and conference/);
    assert.match(why({ status: 'emergency_only' }), /not in service/);
    assert.match(why({ max_contacts: 3 }), /More than one phone/);
  });

  test('a template of somebody’s own is left alone unless a second server can be put in it', () => {
    const { body } = renderForDevice(add().id);
    const facts = { stage: 'both', from: 'transport-udp', server: NAME };
    assert.ok(withStandby(body, facts));
    for (const line of ['account.1.sip_server.2.address = other.example.com', 'account.1.outbound_proxy_enable = 1', 'account.2.enable = 1', 'account.1.fallback.timeout = 5', 'account.1.srtp_encryption = 0']) {
      assert.equal(withStandby(`${body}\n${line}\n`, facts), null, line);
    }
    for (const name of ['account.1.sip_server.1.transport_type', 'account.1.srtp_encryption', 'static.auto_provision.repeat.minutes']) {
      assert.equal(withStandby(body.replace(new RegExp(`^${name}.*$`, 'gm'), ''), facts), null, name);
    }
    assert.equal(withStandby(body.replaceAll(NAME, 'other.example.com'), facts), null);
  });
});

describe('the files', () => {
  test('a phone nobody asked about gets what it always got, and so does the switch', () => {
    const [a, b] = [add(), add()];
    const said = (d) => renderForDevice(d.id).body;
    const conf = () => renderPjsipConf(1).replace(/^;.*$/gm, '');
    const before = [said(a), said(b), conf()];
    put(a);
    assert.deepEqual([said(a), said(b), conf()], before, 'waiting changes nothing');
    db.prepare("UPDATE transport_moves SET status = 'sent', open = 1").run();
    assert.equal(said(b), before[1]);
    const section = (text, d) => text.split(/^(?=\[)/m).filter((s) => s.startsWith(`[${d.sip_username}]`)).join('');
    assert.equal(section(conf(), b), section(before[2], b));
    assert.notEqual(section(conf(), a), section(before[2], a));
  });

  test('while it is moved, a phone has the encrypted connection first and its own second', () => {
    process.env.SIP_PORT_UDP_ALT = '5090';
    const d = add({ transport: 'transport-udp-alt' });
    put(d);
    db.prepare("UPDATE transport_moves SET status = 'sent', open = 1").run();
    const { body } = renderForDevice(d.id);
    delete process.env.SIP_PORT_UDP_ALT;
    const says = (name) => [...body.matchAll(new RegExp(`^${name.replaceAll('.', '\\.')} = (.*)$`, 'gm'))].map((m) => m[1]);
    assert.deepEqual(['address', 'port', 'transport_type', 'expires'].map((n) => says(`account.1.sip_server.1.${n}`)), [[NAME], ['5061'], ['2'], ['120']]);
    assert.deepEqual(['address', 'port', 'transport_type', 'expires'].map((n) => says(`account.1.sip_server.2.${n}`)), [[NAME], ['5090'], ['0'], ['120']]);
    assert.deepEqual([says('account.1.srtp_encryption'), says('account.1.fallback.redundancy_type')], [['1'], ['1']], 'offers encryption, and is on one at a time');
  });

  test('a phone swapped for another gets the ordinary file, and the ordinary line on the switch', async () => {
    const d = add();
    const before = [renderForDevice(d.id).body, renderPjsipConf(1).replace(/^;.*$/gm, '')];
    put(d);
    db.prepare("UPDATE transport_moves SET status = 'sent', open = 1").run();
    db.prepare("UPDATE devices SET mac_address = '805ec1ffffff' WHERE id = ?").run(d.id);
    const now = renderForDevice(d.id).body;
    assert.equal(now.replaceAll('805ec1ffffff', d.mac_address), before[0]);
    assert.equal(renderPjsipConf(1).replace(/^;.*$/gm, ''), before[1]);
    await pass();
    assert.equal(row(d), undefined);
  });
});

describe('the order', () => {
  const through = async (d) => {
    await pass();
    pbx.signIn(d, true);
    await pass();
    assert.equal(row(d).status, 'checking');
    await pbx.onAnswered(d.sip_username, 'PJSIP/x-1');
    await pass();
    assert.equal(row(d).status, 'moved');
  };

  test('one of each model goes all the way first, then five at a time', async () => {
    const eight = Array.from({ length: 8 }, () => add());
    const base = add({ phone_model_id: DECT, provisioned_agent: 'Yealink W70B 146.86.0.10 80:5e:c1:00:00:09' });
    for (const d of [...eight, base]) pbx.signIn(d);
    put(...eight, base);
    await pass();
    await pass();
    assert.deepEqual(pbx.told.map(([e]) => e).sort(), [eight[0].sip_username, base.sip_username].sort());
    assert.match(pbx.told[0][1], /^check-sync;reboot=true$/);
    await through(eight[0]);
    for (let i = 0; i < 4; i++) await pass();
    assert.equal(count('sent') + count('preparing'), 5, 'the base among them');
    assert.equal(count('waiting'), 3);
  });

  test('one that was moved keeps both connections, and is put back when it loses the encrypted one for ten minutes', async () => {
    const d = add();
    pbx.signIn(d);
    put(d);
    await pass();
    await through(d);
    const both = () => /^account\.1\.sip_server\.1\.transport_type = 2$/m.test(renderForDevice(d.id).body) && /^account\.1\.sip_server\.2\.transport_type = 0$/m.test(renderForDevice(d.id).body);
    noteFetched(d.id, renderForDevice(d.id).stage);
    assert.ok(both());
    // Every phone moved so far stays on the list. One that is where it should be is not asked about.
    pbx.contacts.set(d.sip_username, { registered: true, reachable: true, uri: `sip:${d.sip_username}@192.0.2.1:5061;transport=TLS` });
    const ask = pbx.phoneConnections;
    let asked = 0;
    pbx.phoneConnections = (e) => { asked += 1; return ask.call(pbx, e); };
    for (let i = 0; i < 5; i++) await pass({ now: Date.now() + i * 86_400_000 });
    assert.deepEqual([asked, row(d).status, row(d).open], [0, 'moved', 1]);

    pbx.signIn(d, false);
    await pass();
    assert.equal(row(d).status, 'sent');
    assert.equal(db.prepare('SELECT transport FROM devices WHERE id = ?').get(d.id).transport, 'transport-udp');
    assert.ok(both(), 'and it can still go back to it');
    pbx.signIn(d, true);
    await pass();
    await pass();
    assert.equal(row(d).status, 'moved', 'with no second call to make');
    pbx.signIn(d, false);
    await pass();
    await pass({ now: Date.now() + 11 * 60_000 });
    assert.equal(row(d).status, 'put_back');
    assert.ok(!both());
  });

  test('one whose template is changed keeps both, or is put back with the reason when the template cannot hold them', async () => {
    const [a, b] = [add(), add()];
    for (const d of [a, b]) { pbx.signIn(d); put(d); }
    await pass();
    await through(a);
    for (let i = 0; i < 3 && row(b).status !== 'sent'; i++) await pass();
    await through(b);
    const says = (d, name) => new RegExp(`^${name.replaceAll('.', '\\.')} = (.*)$`, 'm').exec(renderForDevice(d.id).body)?.[1];
    const either = (d) => renderPjsipConf(1).split(/^(?=\[)/m).some((s) => s.startsWith(`[${d.sip_username}]\ntype=endpoint`) && /^media_encryption_optimistic=yes$/m.test(s));
    db.prepare('UPDATE devices SET phone_model_id = ? WHERE id = ?').run(model('T8x%'), a.id);
    await pass();
    assert.deepEqual([row(a).status, says(a, 'account.1.sip_server.2.transport_type'), either(a)], ['moved', '0', true]);
    assert.equal((await moves.overview(account(1))).phones.find((p) => p.device_id === a.id).status, 'moved');

    // b was put back by a person, and has not read that when its template is changed.
    noteFetched(b.id, 'both');
    moves.putBack(req(), account(1), b.id);
    db.prepare('UPDATE devices SET phone_model_id = ? WHERE id = ?').run(model('T8x%'), b.id);
    await pass();
    assert.deepEqual([row(b)?.status, either(b)], ['put_back', true], 'the switch still takes it where it is');

    // No room for two: its old connection, at once, and never no file.
    const own = Number(db.prepare(`INSERT INTO phone_models (vendor, model, file_pattern, format, template, status)
      SELECT vendor, 'Two lines', file_pattern, format, template || char(10) || 'account.2.enable = 1', 'active' FROM phone_models WHERE id = ?`).run(T4).lastInsertRowid);
    db.prepare('UPDATE devices SET phone_model_id = ? WHERE id = ?').run(own, a.id);
    assert.equal(moves.takenBackBy(own), 1);
    noteFetched(a.id, 'both');
    for (const busy of [null, a.sip_username, null]) {
      // During a call as well, and after it, it is the same file.
      pbx.busy = busy;
      asterisk().onThePhone = () => Boolean(busy);
      const file = renderForDevice(a.id);
      assert.deepEqual([file.problems, says(a, 'account.1.sip_server.1.transport_type'), says(a, 'account.1.srtp_encryption')], [[], '0', '0']);
      noteFetched(a.id, file.stage);
    }
    delete asterisk().onThePhone;
    await pass();
    assert.deepEqual([row(a).status, row(a).open], ['put_back', 1]);
    assert.match(row(a).note, /template was changed/);
    assert.equal(db.prepare('SELECT transport FROM devices WHERE id = ?').get(a.id).transport, 'transport-udp');
    assert.equal(moves.takenBackBy(own), 0);
  });

  test('an account whose provisioning address is taken away has nothing put back for it', async () => {
    const d = add();
    pbx.signIn(d);
    put(d);
    await pass();
    await through(d);
    const { provisioning_token: token } = account(1);
    db.prepare("UPDATE tenants SET provisioning_token = '' WHERE id = 1").run();
    try {
      await pass();
      assert.equal(row(d).status, 'moved', 'its phones read nothing any more, and have both');
    } finally {
      db.prepare('UPDATE tenants SET provisioning_token = ? WHERE id = 1').run(token);
    }
  });

  test('one still being prepared when its template is changed is told nothing', async () => {
    const d = add();
    pbx.signIn(d);
    put(d);
    await pass();
    assert.equal(row(d).status, 'preparing');
    const was = db.prepare('SELECT template FROM phone_models WHERE id = ?').get(T4).template;
    db.prepare('UPDATE phone_models SET template = ? WHERE id = ?').run(`${was}\naccount.2.enable = 1\n`, T4);
    try {
      await pass();
      await pass();
    } finally {
      db.prepare('UPDATE phone_models SET template = ? WHERE id = ?').run(was, T4);
    }
    assert.deepEqual([pbx.told, row(d)], [[], undefined]);
  });

  test('a phone put back is followed until it has answered the switch where it is now', async () => {
    const d = add();
    pbx.signIn(d);
    put(d);
    await pass();
    await through(d);
    moves.putBack(req(), account(1), d.id);
    noteFetched(d.id, renderForDevice(d.id).stage);
    pbx.signIn(d, false);
    const asked = [];
    pbx.askIfThere = async (e) => { asked.push(e); };
    pbx.silent = true;
    for (let i = 0; i < 3; i++) await pass();
    assert.equal(row(d).open, 1);
    assert.ok(asked.length);
    pbx.silent = false;
    await pass();
    assert.equal(row(d).open, 0);
  });

  test('nothing is said to a phone before the switch takes it either way', async () => {
    const d = add();
    pbx.signIn(d);
    put(d);
    await pass();
    assert.equal(row(d).status, 'preparing');
    const honest = pbx.phoneConnections;
    pbx.phoneConnections = async (e) => ({ ...(await honest.call(pbx, e)), either_way: false });
    for (let i = 0; i < 3; i++) await pass();
    assert.deepEqual(pbx.told, []);
    // Ten minutes of that, and it lets the next one try, for as long.
    db.prepare("UPDATE transport_moves SET step_at = datetime('now', '-11 minutes')").run();
    for (let i = 0; i < 2; i++) await pass();
    assert.deepEqual([row(d).status, row(d).open], ['waiting', 0]);
    assert.match(row(d).note, /has not taken its new settings/);
    await pass({ now: Date.now() + 11 * 60_000 });
    assert.equal(row(d).status, 'preparing');
    assert.deepEqual(pbx.told, []);
  });

  test('one that cannot be told, or fails, is put back, and stops the rest of its account and no other', async () => {
    const [a, b] = [add(), add()];
    const other = add({ tenant_id: 2, extension_id: 2 });
    for (const d of [a, b, other]) pbx.signIn(d);
    put(a, b, other);
    await pass();
    pbx.hears = false;
    await pass();
    assert.equal(row(a).status, 'put_back');
    assert.match(row(a).note, /could not be told to restart: nobody there/);
    pbx.hears = true;
    db.prepare("UPDATE transport_moves SET status = 'sent', open = 1 WHERE device_id = ?").run(other.id);
    db.prepare("UPDATE transport_moves SET status = 'sent', open = 1 WHERE device_id = ?").run(a.id);
    noteFetched(a.id, 'both');
    db.prepare("UPDATE transport_moves SET status = 'waiting', open = 0 WHERE device_id = ?").run(b.id);
    pbx.signIn(other, true);
    await pass();
    await pass({ now: Date.now() + 11 * 60_000 });
    assert.equal(row(a).status, 'put_back');
    assert.match(row(a).note, /blocks port 5061/);
    assert.equal(row(b), undefined);
    assert.equal(row(other).status, 'checking');
    assert.equal(db.prepare('SELECT transport FROM devices WHERE id = ?').get(a.id).transport, 'transport-udp');
  });

  test('a phone on a call, and every phone for an hour after 911, is left alone; another account is not', async () => {
    const [a, other] = [add(), add({ tenant_id: 2, extension_id: 2 })];
    for (const d of [a, other]) pbx.signIn(d);
    put(a, other);
    db.prepare("INSERT INTO emergency_calls (tenant_id, device_id, endpoint, kind, uniqueid) VALUES (1, NULL, 'acme-x', '911', '1.1')").run();
    pbx.busy = other.sip_username;
    for (let i = 0; i < 3; i++) await pass();
    assert.deepEqual([row(a).status, row(other).status], ['waiting', 'waiting']);
    pbx.busy = null;
    for (let i = 0; i < 3; i++) await pass();
    assert.deepEqual([row(a).status, row(other).status], ['waiting', 'sent']);
    db.prepare("UPDATE emergency_calls SET at = datetime('now', '-59 minutes')").run();
    await pass();
    assert.equal(row(a).status, 'waiting');
    db.prepare("UPDATE emergency_calls SET at = datetime('now', '-61 minutes')").run();
    await pass();
    assert.equal(row(a).status, 'preparing');
  });

  test('a certificate that goes bad in the middle stops anybody else being told', async () => {
    const d = add();
    pbx.signIn(d);
    put(d);
    await pass();
    await pass({ ready: { ok: false, reason: 'expired' } });
    assert.deepEqual(pbx.told, []);
    await pass();
    assert.equal(pbx.told.length, 1);
  });

  test('a turn that does not come in a day is given up', async () => {
    const d = add();
    put(d);
    await pass({ now: Date.now() + 23 * 3_600_000 });
    assert.equal(row(d).status, 'waiting');
    await pass({ now: Date.now() + 25 * 3_600_000 });
    assert.equal(row(d), undefined);
  });
});

describe('the switch’s certificate', () => {
  let server;
  const serve = async (options) => {
    server?.close();
    const at = fs.mkdtempSync(path.join(dir, 'keys-'));
    const pem = makeCertificate(at, options);
    server = tls.createServer({ cert: fs.readFileSync(path.join(at, 'fullchain.pem')), key: fs.readFileSync(path.join(at, 'privkey.pem')) });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    process.env.SIP_PORT_TLS = String(server.address().port);
    return pem;
  };
  const known = tls.getCACertificates('default');
  after(() => { server?.close(); tls.setDefaultCACertificates(known); delete process.env.SIP_PORT_TLS; });

  test('has to be one phones trust, for the name they use, and good for a week yet', async () => {
    const own = await serve({ names: [NAME] });
    const unknown = await moves.checkCertificate();
    assert.equal(unknown.ok, false);
    assert.match(unknown.reason, /signed by itself/);
    tls.setDefaultCACertificates([...known, own]);
    assert.deepEqual(await moves.checkCertificate(), { ok: true, reason: '' });
    tls.setDefaultCACertificates([...known, await serve({ names: ['other.example.com'] })]);
    assert.match((await moves.checkCertificate()).reason, /is for other\.example\.com/);
    tls.setDefaultCACertificates([...known, await serve({ names: [NAME], until: daysFromNow(3.5) })]);
    assert.match((await moves.checkCertificate()).reason, /ends in 3 days/);
    server.close();
    server = null;
    assert.match((await moves.checkCertificate()).reason, /Nothing answers on the switch’s encrypted port/);
  });

  test('and nothing is moved with no TLS on the switch, no name, or no switch', async () => {
    const reason = async (name, value) => {
      const was = process.env[name];
      process.env[name] = value;
      try {
        const got = await moves.checkCertificate();
        assert.equal(got.ok, false);
        return got.reason;
      } finally {
        process.env[name] = was;
      }
    };
    assert.match(await reason('ASTERISK_DRIVER', 'mock'), /simulated switch/);
    assert.match(await reason('SIP_REGISTRAR_HOST', '192.0.2.7'), /A certificate is for a name/);
    assert.match(await reason('SIP_REGISTRAR_HOST', ''), /SIP_REGISTRAR_HOST has to be set/);
    const was = fs.readFileSync(TRANSPORTS);
    fs.writeFileSync(TRANSPORTS, '[transport-udp]\nprotocol=udp\n');
    assert.match((await moves.checkCertificate()).reason, /no encrypted \(TLS\) connection/);
    fs.writeFileSync(TRANSPORTS, was);
  });
});

describe('who may ask, on a running portal', () => {
  const BASE = '/provisioning/transport-moves';
  const THEIRS = 'admin@sunrise.demo.com';
  let portal;
  let desk;
  before(async () => {
    portal = await demoPortal({ prefix: 'transport-move-api-' });
    desk = portal.inDb(`const d = db.prepare("SELECT * FROM devices WHERE tenant_id = 1 AND kind = 'desk_phone' AND status = 'active' ORDER BY id").get();
      db.prepare("UPDATE devices SET transport = 'transport-udp' WHERE id = ?").run(d.id); return { ...d, transport: 'transport-udp' };`);
  });
  after(() => portal?.stop());
  const as = async (who, p, body, method = body === undefined ? 'GET' : 'POST') => portal.call(p, { token: await portal.login(who), method, body });
  const moving = (status) => portal.inDb(`const d = db.prepare('SELECT * FROM devices WHERE id = ${desk.id}').get();
    db.prepare("INSERT OR REPLACE INTO transport_moves (device_id, tenant_id, phone_model_id, mac_address, from_transport, status, open) VALUES (?, 1, ?, ?, 'transport-udp', '${status}', ?)").run(d.id, d.phone_model_id, d.mac_address, ${status === 'waiting' ? 0 : 1});`);
  const now = () => portal.inDb(`return db.prepare('SELECT * FROM transport_moves WHERE device_id = ${desk.id}').get() ?? null`);

  test('a plain user, and nobody at all, get nothing', async () => {
    for (const [p, body] of [['', undefined], ['', { device_ids: [desk.id] }], ['/stop', {}], [`/${desk.id}/put-back`, {}]]) {
      assert.equal((await as(USER, BASE + p, body)).status, 403, p);
      assert.equal((await portal.call(BASE + p, { method: body ? 'POST' : 'GET', body })).status, 401, p);
    }
  });

  test('an administrator sees their own phones, and nothing starts on a simulated switch', async () => {
    const mine = (await as(ADMIN, BASE)).body.data;
    assert.equal(mine.ready.ok, false);
    assert.ok(mine.phones.some((p) => p.device_id === desk.id));
    assert.ok(mine.phones.every((p) => p.status === ''), 'nothing is on its way that nobody asked for');
    const theirs = (await as(THEIRS, BASE)).body.data;
    assert.ok(!theirs.phones.some((p) => p.device_id === desk.id));
    const res = await as(ADMIN, BASE, { device_ids: [desk.id] });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /simulated switch/);
    assert.equal(now(), null);
    assert.equal((await as(ADMIN, BASE, { device_ids: [] })).status, 422);
  });

  test('another account can neither stop it nor put it back', async () => {
    moving('sent');
    assert.equal((await as(THEIRS, `${BASE}/${desk.id}/put-back`, {})).status, 404);
    moving('waiting');
    assert.equal((await as(THEIRS, `${BASE}/stop`, {})).body.data.stopped, 0);
    assert.equal(now().status, 'waiting');
    assert.equal((await as(ADMIN, `${BASE}/stop`, {})).body.data.stopped, 1);
    assert.equal(now(), null);
  });

  test('its connection, template and address cannot be changed under it, and the rest can', async () => {
    moving('checking');
    for (const body of [{ transport: 'transport-tcp' }, { mac_address: '805ec1abcdef' }, { max_contacts: 3 }]) {
      const res = await as(ADMIN, `/devices/${desk.id}`, body, 'PATCH');
      assert.equal(res.status, 409, JSON.stringify(body));
      assert.match(res.body.error, /being moved to an encrypted connection/);
    }
    // The edit form sends everything back.
    assert.equal((await as(ADMIN, `/devices/${desk.id}`, { label: 'Front desk', transport: 'transport-udp', max_contacts: 1 }, 'PATCH')).status, 200);
    assert.equal((await as(SUPER, `${BASE}/${desk.id}/put-back?tenantId=1`, {})).status, 200);
    assert.deepEqual([now().status, now().open], ['put_back', 1]);
    assert.match(now().note, /Put back by super@platform\.demo\.com/);
    assert.ok(portal.inDb(`return db.prepare("SELECT 1 FROM audit_log WHERE action = 'device.encryption_put_back' AND entity_id = '${desk.id}'").get()`));
    assert.equal((await as(ADMIN, `/devices/${desk.id}`, { transport: 'transport-udp', label: 'Front' }, 'PATCH')).status, 200);
    assert.equal((await as(ADMIN, `${BASE}/${desk.id}/put-back`, {})).status, 409);
  });
});

test('whoever saves a template that takes phones off their encrypted connection is told, and nobody else is', async () => {
  const portal = await demoPortal({ prefix: 'transport-move-template-' });
  try {
    const before = portal.inDb(`const m = db.prepare("SELECT * FROM phone_models WHERE vendor = 'Yealink' AND model LIKE 'T4x%' AND reseller_id IS NULL").get();
      const d = db.prepare("SELECT * FROM devices WHERE tenant_id = 1 AND kind = 'desk_phone' AND status = 'active' ORDER BY id").get();
      db.prepare("UPDATE tenants SET provisioning_token = ? WHERE id = 1").run('ef'.repeat(16));
      db.prepare("UPDATE devices SET transport = 'transport-tls', phone_model_id = ?, mac_address = '805ec1aaaaaa' WHERE id = ?").run(m.id, d.id);
      db.prepare("INSERT INTO transport_moves (device_id, tenant_id, phone_model_id, mac_address, from_transport, status, open, on_tls) VALUES (?, 1, ?, '805ec1aaaaaa', 'transport-udp', 'moved', 1, 1)").run(d.id, m.id); return { ...m, device: d.id };`);
    const token = await portal.login(SUPER);
    const save = async (template) => (await portal.call(`/provisioning/models/${before.id}`, { token, method: 'PATCH', body: { template } })).body.data;
    assert.equal('encryption_put_back' in await save(`${before.template}\n# a note`), false);
    assert.equal((await save(`${before.template}\naccount.2.enable = 1`)).encryption_put_back, 1);
    // A new password for it, and it has a file with that in it.
    assert.equal((await portal.call(`/devices/${before.device}/regenerate-secret`, { token: await portal.login(ADMIN), method: 'POST', body: {} })).status, 200);
    const file = await portal.call(`/provisioning/devices/${before.device}`, { token });
    assert.equal(file.status, 200, JSON.stringify(file.body));
    assert.match(file.body.data.body, /^account\.1\.sip_server\.1\.transport_type = 0$/m);
  } finally {
    await portal.stop();
  }
});

test('a switch that cannot say yet how a call sounds is asked again, and one that never says is not guessed for', async () => {
  const driver = new AmiDriver({ host: '127.0.0.1', port: 9, username: 'u', password: 'p', reconnect: false });
  for (const [says, answer] of [[['', '', '1'], true], [['', '0'], false], [['1'], true], [[], null]]) {
    let asked = 0;
    driver.client.action = async () => ({ Response: 'Success', Value: says[asked++] ?? '' });
    assert.equal(await driver.soundEncrypted('PJSIP/acme-1-00000001'), answer);
    assert.equal(asked, says.length || 5);
  }
});
