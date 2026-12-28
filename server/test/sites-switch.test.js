import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sameNumbers, slugOf } from './helpers/same-numbers.js';
import { NO_SWITCH, startSwitch, until } from './helpers/real-switch.js';
import { sdp, sipHandset } from './helpers/sip-handset.js';
import { header, headersNamed } from '../src/lib/sip-message.js';

/**
 * The number a site's calls show, and that a 911 call shows none of it.
 *
 * What the carrier is sent decides both, so both are read off the wire: the
 * line's own number, else its site's, else the account's -- and, from the same
 * phone on the same site, 911 and 933 exactly as they were before the account
 * had a site at all.
 *
 * Every call that leaves goes to a pretend carrier on this machine, 911's too.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sites-switch-'));
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'spool', 'voicemail'), FAX_DIR: path.join(dir, 'fax'),
  CDR_BACKFILL_FILE: 'off', MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'outbox'), SWITCH_TIMEZONE: '',
});
for (const name of ['AMI_HOST', 'OUTBOUND_DIAL_FORMAT', 'DIAL_988_AS', 'DIAL_711_AS', 'RECORDING_TOUCH_CODE']) delete process.env[name];

const { db, migrate } = await import('../src/db/index.js');
const render = await import('../src/services/asterisk.js');
const { presentedBy } = await import('../src/services/caller-id.js');
const { presentableSet } = await import('../src/services/voice-billing.js');
const { emergencyCallback } = await import('../src/services/e911.js');
const { shellEscapes } = await import('../src/lib/config-tripwire.js');

const [T, OTHER] = [1, 11];
const [ACCOUNT, AKRON, TOLEDO, OWN] = ['+12125551001', '+13305550100', '+14195550100', '+16145550100'];
migrate();
const ids = sameNumbers(db, { accounts: [T, OTHER], trunkHost: () => '127.0.0.84' });
for (const table of ['business_hours', 'holidays', 'spam_settings', 'call_blocks']) db.prepare(`DELETE FROM ${table}`).run();
db.prepare("UPDATE recording_settings SET mode = 'off', announcement = 0").run();
for (const n of [AKRON, TOLEDO, OWN]) db.prepare("INSERT INTO dids (reseller_id, tenant_id, e164, destination_type) VALUES (1, ?, ?, 'unrouted')").run(T, n);
// A phone the carrier holds an address for, on somebody's line.
db.prepare(
  `INSERT INTO e911_locations (tenant_id, device_id, caller_name, street, city, state, postal_code, status, provider, provider_address_id, provider_endpoint_id, sip_from_id, sip_geolocation_id)
   VALUES (?, ?, 'Same Name', '1 Main St', 'Columbus', 'OH', '43215', 'verified', 'telnyx', 'addr-2', 'ep-2', 'from-1002', 'geo-1002')`,
).run(T, ids[T].phone[1002]);

const site = (t, name, callerId = '') => Number(db.prepare('INSERT INTO sites (tenant_id, name, caller_id) VALUES (?, ?, ?)').run(t, name, callerId).lastInsertRowid);
const person = (n) => db.prepare('SELECT user_id FROM extensions WHERE id = ?').get(ids[T].line[n]).user_id;
const putPerson = (n, id) => db.prepare('UPDATE users SET site_id = ? WHERE id = ?').run(id, person(n));
const putPhone = (n, id) => db.prepare('UPDATE devices SET site_id = ? WHERE id = ?').run(id, ids[T].phone[n]);
const tenant = () => db.prepare('SELECT * FROM tenants WHERE id = ?').get(T);
const shows = (n) => presentedBy(db.prepare('SELECT * FROM extensions WHERE id = ?').get(ids[T].line[n]), tenant());
const plain = (text) => text.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '');
const files = () => [T, OTHER].flatMap((t) => [render.renderDialplan(t), render.renderPjsipConf(t)]).concat(render.renderOutbound(), render.renderFromPstn()).map(plain);

const nobodyOnASite = () => {
  db.prepare('UPDATE users SET site_id = NULL').run();
  db.prepare('UPDATE devices SET site_id = NULL').run();
  db.prepare("UPDATE extensions SET outbound_cid = ''").run();
  db.prepare('DELETE FROM sites').run();
};
const untouched = files();

after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('which number a line shows', () => {
  afterEach(nobodyOnASite);

  test('its own, then its site’s, then the account’s', () => {
    assert.deepEqual(shows(1002), { e164: ACCOUNT, source: 'account', warning: null });
    putPerson(1002, site(T, 'Akron', AKRON));
    assert.deepEqual(shows(1002), { e164: AKRON, source: 'site', site: 'Akron', warning: null });
    db.prepare('UPDATE extensions SET outbound_cid = ? WHERE id = ?').run(OWN, ids[T].line[1002]);
    assert.equal(shows(1002).e164, OWN);
    // One the account has lost: the site's next, and it is said.
    db.prepare("UPDATE extensions SET outbound_cid = '+12025550111' WHERE id = ?").run(ids[T].line[1002]);
    assert.equal(shows(1002).e164, AKRON);
    assert.match(shows(1002).warning, /\+12025550111 is no longer/);
  });

  test('a site with none changes nothing at all, in any file the switch is given', () => {
    const bare = site(T, 'Bare');
    putPerson(1002, bare);
    putPhone(1004, bare);
    putPhone('desk', bare);
    assert.deepEqual(files(), untouched);
  });

  test('the person’s site counts before their phone’s; a line nobody holds is where its phones are', () => {
    const [akron, toledo] = [site(T, 'Akron', AKRON), site(T, 'Toledo', TOLEDO)];
    putPhone(1002, toledo);
    assert.equal(shows(1002).site, 'Toledo');
    putPerson(1002, akron);
    assert.equal(shows(1002).site, 'Akron');
    putPhone('desk', toledo);
    assert.equal(shows(1004).site, 'Toledo');
    // Phones on two sites, and nobody to say which.
    db.prepare("INSERT INTO devices (tenant_id, extension_id, label, sip_username, sip_password, site_id) VALUES (?, ?, 'second', 'same-1-second', 'x', ?)").run(T, ids[T].line[1004], akron);
    assert.equal(shows(1004).e164, ACCOUNT);
    assert.match(shows(1004).warning, /more than one site \(Akron, Toledo\)/);
    db.prepare("DELETE FROM devices WHERE label = 'second'").run();
  });

  test('never a number the account does not hold, nor another account’s site', () => {
    putPerson(1002, site(T, 'Akron', '+12125551011'));
    assert.equal(shows(1002).e164, ACCOUNT);
    assert.match(shows(1002).warning, /\+12125551011, the caller ID of the site Akron, is no longer/);
    putPerson(1002, site(OTHER, 'Theirs', AKRON));
    assert.deepEqual(shows(1002), { e164: ACCOUNT, source: 'account', warning: null });
  });

  test('a site’s number, and what a line off the site falls back to, take calls out from the start', () => {
    assert.ok(!presentableSet(T).has(AKRON));
    db.prepare("UPDATE tenants SET default_outbound_cid = '' WHERE id = ?").run(T);
    const before = presentableSet(T);
    site(T, 'Akron', AKRON); // nobody on it yet
    assert.deepEqual([...presentableSet(T)].sort(), [...before, AKRON].sort());
    // Every line on the site: the account's first number is still wanted the day one leaves.
    db.prepare('UPDATE users SET site_id = (SELECT id FROM sites WHERE tenant_id = ?) WHERE tenant_id = ?').run(T, T);
    db.prepare('UPDATE devices SET site_id = (SELECT id FROM sites WHERE tenant_id = ?) WHERE tenant_id = ?').run(T, T);
    assert.ok(presentableSet(T).has(ACCOUNT));
    db.prepare('UPDATE tenants SET default_outbound_cid = ? WHERE id = ?').run(ACCOUNT, T);
  });

  /** Everybody and every phone put on a site, and what that changed in the files: the caller ID section alone. */
  const onlyTheCallerIdChanges = (before) => {
    const [akron, toledo] = [site(T, 'Akron; Ohio (main)', AKRON), site(T, 'Toledo', TOLEDO)];
    db.prepare('UPDATE users SET site_id = ? WHERE tenant_id = ?').run(akron, T);
    db.prepare('UPDATE devices SET site_id = ? WHERE tenant_id = ?').run(toledo, T);
    const sections = (text) => new Map(text.split(/^(?=\[)/m).map((s) => [/^\[[^\]]+\]/.exec(s)?.[0] ?? '', s]));
    const now = files();
    assert.notDeepEqual(now, before);
    now.forEach((text, i) => {
      const [was, is] = [sections(before[i]), sections(text)];
      assert.deepEqual([...is.keys()], [...was.keys()]);
      for (const [name, body] of is) if (name !== `[cid-${T}]`) assert.equal(body, was.get(name), name);
    });
  };

  test('nor with a mobile that has to press 1 and the key that pauses a recording', () => {
    const line = ids[T].line[1002];
    const was = db.prepare('SELECT * FROM extensions WHERE id = ?').get(line);
    const kept = db.prepare('SELECT * FROM recording_settings WHERE tenant_id = ?').get(T);
    db.prepare("UPDATE extensions SET simring_to = '+13105550177', followme_to = '+13105550177', forward_confirm = 1 WHERE id = ?").run(line);
    db.prepare("UPDATE recording_settings SET mode = 'all', pause_allowed = 1, pause_code = '*7' WHERE tenant_id = ?").run(T);
    try {
      const before = files();
      assert.match(before.join('\n'), /fwdask-1/);
      assert.match(before.join('\n'), /recpause/);
      onlyTheCallerIdChanges(before);
      assert.deepEqual(files().flatMap(shellEscapes), []);
    } finally {
      db.prepare('UPDATE extensions SET simring_to = ?, followme_to = ?, forward_confirm = ? WHERE id = ?').run(was.simring_to, was.followme_to, was.forward_confirm, line);
      db.prepare('UPDATE recording_settings SET mode = ?, pause_allowed = ?, pause_code = ? WHERE tenant_id = ?').run(kept.mode, kept.pause_allowed, kept.pause_code, T);
    }
  });

  test('only the caller ID section of the account changes; nothing that places a 911 call does', () => {
    onlyTheCallerIdChanges(untouched);
    // The number a dispatcher rings back is still chosen by who answers it.
    for (const n of [1002, 'desk']) {
      const device = db.prepare('SELECT * FROM devices WHERE id = ?').get(ids[T].phone[n]);
      assert.ok(![AKRON, TOLEDO].includes(emergencyCallback(tenant(), device).e164));
    }
  });
});

describe('on a real switch', { skip: NO_SWITCH }, () => {
  let pbx;
  let carrier;
  let rescue;
  const sets = {};
  const phone = (name) => (sets[name] ??= pbx.phone({ user: `${slugOf(T)}-${name}`, password: 'scratch-Secret-1', domain: `${slugOf(T)}.example.com` }));
  const plans = () => [render.renderDialplan(T), render.renderDialplan(OTHER), render.renderOutbound(), render.renderFromPstn()].join('\n').replaceAll('TrySystem(', 'NoOp(');
  const phones = () => {
    const trunks = render.renderTrunks();
    const named = `[telnyx-emergency]\ntype=aor\ncontact=sip:127.0.0.85:${rescue.port}\n\n[telnyx-emergency]\ntype=endpoint\ncontext=from-pstn\naors=telnyx-emergency\nallow=ulaw\ntransport=transport-udp\n`;
    return [phones.transport, render.renderPjsipConf(T), render.renderPjsipConf(OTHER), trunks, trunks.includes('[telnyx-emergency]') ? '' : named].join('\n').replaceAll('transport-wss', 'transport-udp');
  };
  const sync = () => {
    pbx.put('extensions.conf', plans());
    pbx.put('pjsip.conf', phones());
    pbx.cli('dialplan reload');
    pbx.cli('module reload res_pjsip.so');
  };
  /** What a carrier was sent for a number dialled on a phone. */
  const sent = async (number, from) => {
    const was = [carrier, rescue].map((c) => c.invites.length);
    await (await phone(from)).dial(number);
    const m = await until(`${number} to reach a carrier`, () => [carrier, rescue].map((c, i) => c.invites[was[i]]).find(Boolean));
    const shape = Object.fromEntries(['from', 'to', 'p-asserted-identity', 'privacy', 'geolocation', 'geolocation-routing', 'contact']
      .map((h) => [h, headersNamed(m, h).map((v) => v.replace(/;tag=[^;>]+/, '').replace(/:\d+/g, ''))]));
    pbx.cli('channel request hangup all');
    await until('everything to end', () => /^0 active channels/m.test(pbx.cli('core show channels')));
    return { shape, uri: m.uri.replace(/:\d+/g, ''), from: /<sip:([^@]+)@/.exec(header(m, 'from'))?.[1], pai: headersNamed(m, 'p-asserted-identity').map((h) => /sip:([^@]+)@/.exec(h)?.[1]) };
  };

  before(async () => {
    const yes = (address) => () => ({ status: 200, reason: 'OK', body: sdp(address) });
    carrier = await sipHandset({ port: 0, address: '127.0.0.84', reply: yes('127.0.0.84') });
    rescue = await sipHandset({ port: 0, address: '127.0.0.85', reply: yes('127.0.0.85') });
    db.prepare('UPDATE trunks SET port = ?').run(carrier.port);
    pbx = await startSwitch({
      dir,
      write: (put, { transport }) => {
        phones.transport = transport;
        put('extensions.conf', plans());
        put('pjsip.conf', phones());
        put('features.conf', render.renderFeatures());
        put('voicemail.conf', render.renderVoicemailConf());
        put('res_parking.conf', render.renderParkingConf());
      },
    });
    for (const c of [carrier, rescue]) c.serve(pbx.port);
  });
  after(async () => {
    await pbx?.stop();
    for (const c of [carrier, rescue]) c?.close();
  });
  beforeEach(nobodyOnASite);

  test('the called person sees the site’s number, and the line’s own before it', async () => {
    assert.equal((await sent('3105550100', 'p1002')).from, ACCOUNT);
    putPerson(1002, site(T, 'Akron', AKRON));
    putPhone('desk', site(T, 'Toledo', TOLEDO));
    db.prepare('UPDATE extensions SET outbound_cid = ? WHERE id = ?').run(OWN, ids[T].line[1003]);
    putPerson(1003, site(T, 'Third', TOLEDO));
    sync();
    assert.equal((await sent('3105550100', 'p1002')).from, AKRON);
    assert.equal((await sent('3105550100', 'desk')).from, TOLEDO, 'a line nobody holds: where its phone is');
    assert.equal((await sent('3105550100', 'p1003')).from, OWN);
    assert.equal((await sent('3105550100', 'p1001')).from, ACCOUNT, 'somebody on no site');
  });

  test('*67 hides it, and the carrier alone is told which it was', async () => {
    putPerson(1002, site(T, 'Akron', AKRON));
    sync();
    const call = await sent('*673105550100', 'p1002');
    assert.match(call.from, /anonymous/i);
    assert.deepEqual(call.pai, [AKRON]);
    assert.deepEqual(call.shape.privacy, ['id']);
  });

  test('a forwarded call shows what the line it was forwarded from shows', async () => {
    putPhone(1008, site(T, 'Akron', AKRON));
    sync();
    assert.equal((await sent('1008', 'p1002')).from, AKRON);
  });

  test('at a shared desk the number goes with the person, and the address stays with the desk', async () => {
    const before = await sent('911', 'desk');
    putPerson(1002, site(T, 'Akron', AKRON));
    putPhone('desk', site(T, 'Toledo', TOLEDO));
    db.prepare('UPDATE devices SET hotdesk_extension_id = ? WHERE id = ?').run(ids[T].line[1002], ids[T].phone.desk);
    sync();
    try {
      assert.equal((await sent('3105550100', 'desk')).from, AKRON);
      const now = await sent('911', 'desk');
      assert.deepEqual(now.pai, before.pai);
      assert.deepEqual(now.shape.geolocation, before.shape.geolocation);
    } finally {
      db.prepare('UPDATE devices SET hotdesk_extension_id = NULL WHERE id = ?').run(ids[T].phone.desk);
    }
  });

  test('911 and 933 are the call they were, header for header, whatever site the phone and its person are on', async () => {
    sync();
    const calls = async () => {
      const out = {};
      // One with a registered address, one with none, one kept for emergencies.
      for (const p of ['p1002', 'desk', 'p1001', 'p1003']) for (const n of ['911', '933', '*67911']) out[`${p} ${n}`] = (({ shape, uri }) => ({ shape, uri }))(await sent(n, p));
      return out;
    };
    db.prepare("UPDATE devices SET status = 'emergency_only' WHERE id = ?").run(ids[T].phone[1003]);
    sync();
    const before = await calls();
    assert.match(JSON.stringify(before['p1002 911']), /from-1002/, 'the registered phone goes out as registered');
    const akron = site(T, 'Akron', AKRON);
    db.prepare('UPDATE users SET site_id = ? WHERE tenant_id = ?').run(akron, T);
    db.prepare('UPDATE devices SET site_id = ? WHERE tenant_id = ?').run(akron, T);
    sync();
    assert.equal((await sent('3105550100', 'p1002')).from, AKRON);
    assert.deepEqual(await calls(), before);
    db.prepare("UPDATE devices SET status = 'active' WHERE id = ?").run(ids[T].phone[1003]);
  });
});
