import { after, afterEach, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sameNumbers, slugOf } from './helpers/same-numbers.js';
import { NO_SWITCH, startSwitch, until } from './helpers/real-switch.js';
import { sdp, sipHandset } from './helpers/sip-handset.js';
import { header, headersNamed } from '../src/lib/sip-message.js';

/**
 * *67 in front of a number, for one call that does not show the caller's.
 *
 * What the carrier is sent is what decides it, so it is read off the wire: a
 * caller called anonymous, the real number where only the carrier reads it, and
 * the request not to pass it on. The rest of the call has to be the one that
 * would have been placed without it. And with 911, 933, 988 or 711 behind it,
 * the call placed is that number's own, down to the last header.
 *
 * Every call that leaves goes to a pretend carrier on this machine, 911's too.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'caller-id-block-'));
const EMERGENCY = '127.0.0.79';
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'spool', 'voicemail'), FAX_DIR: path.join(dir, 'fax'),
  CDR_BACKFILL_FILE: 'off', MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'outbox'), SWITCH_TIMEZONE: '',
});
for (const name of ['AMI_HOST', 'OUTBOUND_DIAL_FORMAT', 'DIAL_988_AS', 'DIAL_711_AS', 'RECORDING_TOUCH_CODE']) delete process.env[name];

const { db, migrate } = await import('../src/db/index.js');
const render = await import('../src/services/asterisk.js');
const { renderQueuesConf } = await import('../src/services/queue-config.js');
const { accountFeatureCodes } = await import('../src/services/forward-dialplan.js');
const { featureCodeList } = await import('../src/lib/feature-codes.js');
const { emergencyNumberIn, withoutHideCode } = await import('../src/lib/service-numbers.js');
const { shellEscapes } = await import('../src/lib/config-tripwire.js');

// May ring anywhere in the country; and on hold for an unpaid bill.
const [T, HELD] = [1, 13];
const NUMBERS = ['911', '933', '988', '711'];
migrate();
sameNumbers(db, { accounts: [T, HELD], trunkHost: (t) => `127.0.0.${75 + (t === T ? 1 : 2)}` });
for (const table of ['business_hours', 'holidays', 'spam_settings', 'call_blocks']) db.prepare(`DELETE FROM ${table}`).run();
db.prepare('UPDATE tenants SET international_enabled = 0, premium_enabled = 0 WHERE id = ?').run(T);
db.prepare('UPDATE tenants SET calling_restricted = 1 WHERE id = ?').run(HELD);
db.prepare("UPDATE recording_settings SET mode = 'off', announcement = 0").run();
// A phone kept for emergency calls.
db.prepare("UPDATE devices SET status = 'emergency_only' WHERE sip_username = ?").run(`${slugOf(T)}-p1003`);

const blocks = (text) => new Map(text.split(/\n(?=exten => |\[)/).map((b) => [/^exten => ([^,]+),1,/.exec(b)?.[1], b.trim()]).filter(([k]) => k));
// One phone with an address the carrier holds, and its ids for it.
db.prepare(
  `INSERT INTO e911_locations (tenant_id, device_id, caller_name, street, city, state, postal_code, status, provider, provider_address_id, provider_endpoint_id, sip_from_id, sip_geolocation_id)
   SELECT tenant_id, id, 'Same Name', '1 Main St', 'Columbus', 'OH', '43215', 'verified', 'telnyx', 'addr-1', 'ep-1', 'from-1', 'geo-1' FROM devices WHERE sip_username = ?`,
).run(`${slugOf(T)}-p1002`);

const plans = () => [render.renderDialplan(T), render.renderDialplan(HELD), render.renderOutbound(), render.renderFromPstn()].join('\n').replaceAll('TrySystem(', 'NoOp(');
const section = (t, name = `tenant-${t}`) => render.renderDialplan(t).split(/^(?=\[)/m).find((s) => s.startsWith(`[${name}]`)) ?? '';

after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('the files the switch is given', () => {
  test('in front of 911, 933, 988 and 711 it goes to that number’s own entry, on every account and every phone', () => {
    for (const t of [T, HELD]) {
      const own = blocks(section(t));
      for (const n of NUMBERS) {
        for (const form of [n, `+${n}`, `+1${n}`]) {
          for (const code of ['*67', '*67*67']) assert.equal(own.get(`${code}${form}`), `exten => ${code}${form},1,Goto(${n},1)`, `account ${t}`);
        }
      }
      assert.equal(own.get('*679911'), 'exten => *679911,1,Goto(911,1)');
    }
    const kept = blocks(section(T, `emergency-only-${T}`));
    for (const form of [...NUMBERS, '9911', '+911']) assert.equal(kept.get(`*67*67${form}`)?.replace(`*67*67${form}`, form), kept.get(form), form);
    for (const form of [...NUMBERS, '9911', '+911']) assert.equal(kept.get(`*67${form}`)?.replace(`*67${form}`, form), kept.get(form), form);
  });

  test('nothing about it is in an emergency entry, or in the paths every call out takes', () => {
    const own = blocks(section(T));
    for (const n of NUMBERS) assert.doesNotMatch(own.get(n), /cidhide|HIDDEN_NUMBER|prohib/);
    assert.doesNotMatch(render.renderOutbound() + render.renderFromPstn(), /cidhide|HIDDEN_NUMBER|\*67/);
    assert.deepEqual(shellEscapes(render.renderDialplan(T)), []);
  });

  test('the call is the ordinary one, line for line, and three more', () => {
    const own = blocks(section(T));
    for (const pattern of ['_NXXNXXXXXX', '_1NXXNXXXXXX', '_011.', '_+.', '311']) {
      const plain = own.get(pattern).split('\n').slice(1);
      const hidden = own.get(pattern.startsWith('_') ? `_*67${pattern.slice(1)}` : `*67${pattern}`).split('\n').slice(1);
      assert.deepEqual(hidden.filter((l) => !/HIDDEN_NUMBER|CALLERID\(pres\)|cidhide/.test(l)).map((l) => l.replace('${EXTEN:3}', '${EXTEN}')), plain, pattern);
      assert.equal(hidden.length, plain.length + 3);
    }
  });

  test('the code is nobody else’s, and people are told of it', () => {
    const others = featureCodeList().filter((c) => c.name !== 'hide_number').map((c) => c.code);
    assert.ok(others.every((c) => !c.startsWith('*67') && !'*67'.startsWith(c)), others.join(' '));
    const listed = accountFeatureCodes(db.prepare('SELECT * FROM tenants WHERE id = ?').get(T)).find((c) => c.code === '*67 + number');
    assert.equal(listed.available, true);
  });

  test('911 behind it is still 911 to whatever refuses to dial that for somebody', () => {
    for (const typed of ['*67911', '*67 911', '*67-9-1-1', '*67+1911', '*679911', '*67933']) assert.ok(emergencyNumberIn(typed), typed);
    for (const typed of ['*672125550123', '67911', '2125550123', '*78', '*47600']) assert.equal(emergencyNumberIn(typed), null, typed);
    assert.equal(withoutHideCode('*67 (212) 555-0123'), ' (212) 555-0123');
  });
});

describe('on a real switch', { skip: NO_SWITCH }, () => {
  let pbx;
  let carrier;
  let held;
  let rescue;
  const sets = {};
  const yes = (address) => () => ({ status: 200, reason: 'OK', body: sdp(address) });
  const phone = (name, t = T) => (sets[`${t}-${name}`] ??= pbx.phone({ user: `${slugOf(t)}-${name}`, password: 'scratch-Secret-1', domain: `${slugOf(t)}.example.com` }));
  const uri = (m) => decodeURIComponent(m.uri.replace(/^sip:/, '').replace(/@.*/, ''));
  /** What a carrier was sent for a number dialled on a phone. */
  const sent = async (number, { from = 'p1002', by = carrier, t = T } = {}) => {
    const n = by.invites.length;
    const set = await phone(from, t);
    const dialled = await set.dial(number);
    const m = await until(`${number} to reach the carrier`, () => by.invites[n]);
    if (process.env.SHOW) console.log(number, m);
    return { dialled, m, to: uri(m), from: header(m, 'from'), pai: headersNamed(m, 'p-asserted-identity'), privacy: headersNamed(m, 'privacy') };
  };
  /** An INVITE without what differs from one call to the next. */
  const shape = (m) => Object.fromEntries(['from', 'to', 'p-asserted-identity', 'privacy', 'geolocation', 'geolocation-routing', 'contact']
    .map((h) => [h, headersNamed(m, h).map((v) => v.replace(/;tag=[^;>]+/, '').replace(/:\d+/g, ''))]));

  before(async () => {
    carrier = await sipHandset({ port: 0, address: '127.0.0.76', reply: yes('127.0.0.76') });
    held = await sipHandset({ port: 0, address: '127.0.0.77', reply: yes('127.0.0.77') });
    rescue = await sipHandset({ port: 0, address: EMERGENCY, reply: yes(EMERGENCY) });
    db.prepare('UPDATE trunks SET port = ? WHERE host = ?').run(carrier.port, '127.0.0.76');
    db.prepare('UPDATE trunks SET port = ? WHERE host = ?').run(held.port, '127.0.0.77');
    pbx = await startSwitch({
      dir,
      write: (put, { transport }) => {
        put('extensions.conf', plans());
        const named = `[telnyx-emergency]\ntype=aor\ncontact=sip:${EMERGENCY}:${rescue.port}\n\n[telnyx-emergency]\ntype=endpoint\ncontext=from-pstn\naors=telnyx-emergency\nallow=ulaw\ntransport=transport-udp\n`;
        const trunks = render.renderTrunks();
        put('pjsip.conf', [transport, render.renderPjsipConf(T), render.renderPjsipConf(HELD), trunks, trunks.includes('[telnyx-emergency]') ? '' : named].join('\n').replaceAll('transport-wss', 'transport-udp'));
        put('features.conf', render.renderFeatures());
        put('queues.conf', renderQueuesConf());
        put('voicemail.conf', render.renderVoicemailConf());
        put('res_parking.conf', render.renderParkingConf());
      },
    });
    for (const c of [carrier, held, rescue]) c.serve(pbx.port);
  });
  after(async () => {
    await pbx?.stop();
    for (const c of [carrier, held, rescue]) c?.close();
  });
  afterEach(async () => {
    if (!pbx) return;
    pbx.cli('channel request hangup all');
    await until('everything to end', () => /^0 active channels/m.test(pbx.cli('core show channels')));
  });

  test('the carrier is told who is calling, and not to say so; nobody else is', async () => {
    const plain = await sent('3105550100');
    assert.match(plain.from, /<sip:\+1212555\d+@/);
    assert.equal(plain.privacy.length, 0);
    const number = /<sip:(\+\d+)@/.exec(plain.from)[1];
    for (const typed of ['*673105550100', '*6713105550100', '*67+13105550100']) {
      const call = await sent(typed);
      assert.equal(call.dialled.status, 200, typed);
      assert.equal(call.to, plain.to, typed);
      assert.match(call.from, /anonymous/i);
      assert.deepEqual(call.pai.map((h) => /sip:(\+\d+)@/.exec(h)?.[1]), [number], 'once, for the carrier');
      assert.deepEqual(call.privacy, ['id']);
      // The number, or the extension behind it, anywhere else in what is sent.
      const rest = Object.entries(shape(call.m)).filter(([h]) => h !== 'p-asserted-identity');
      assert.doesNotMatch(JSON.stringify(rest), new RegExp(`${number.slice(1)}|1002`));
    }
    // For that call only.
    const next = await sent('3105550100');
    assert.equal(next.from.replace(/;tag.*/, ''), plain.from.replace(/;tag.*/, ''));
    assert.deepEqual(next.privacy, []);
  });

  test('911, 933, 988 and 711 with *67 in front are the same call as without, from an ordinary phone', async () => {
    for (const n of NUMBERS) {
      const by = await reaches(n);
      const plain = await sent(n, { by });
      const hidden = await sent(`*67${n}`, { by });
      assert.equal(hidden.to, plain.to, n);
      assert.deepEqual(shape(hidden.m), shape(plain.m), n);
      assert.deepEqual(hidden.privacy, []);
      assert.doesNotMatch(hidden.from, /anonymous/i);
      // The carrier's own id for this phone and its address, which only 911 and its test go out as.
      if (n === '911' || n === '933') assert.match(hidden.from, /sip:from-1@/);
    }
  });
  /** Which of the two carriers a number goes to here. */
  const reaches = async (n) => {
    const was = [carrier, rescue].map((c) => c.invites.length);
    await (await phone('p1002')).dial(n);
    return until(`${n} to reach a carrier`, () => [carrier, rescue].find((c, i) => c.invites.length > was[i]));
  };

  test('from a phone kept for emergency calls too, which can hide nothing else because it can dial nothing else', async () => {
    const by = await reaches('911');
    const plain = await sent('911', { from: 'p1003', by });
    const hidden = await sent('*67911', { from: 'p1003', by });
    assert.deepEqual(shape(hidden.m), shape(plain.m));
    const n = carrier.invites.length;
    const other = await (await phone('p1003')).dial('*673105550100');
    assert.notEqual(other.status, 200);
    assert.equal(carrier.invites.length, n);
  });

  test('it is no way round what the account may not dial', async () => {
    const n = carrier.invites.length;
    for (const typed of ['*67011442071838750', '*6718765551212', '*67+18765551212', '*671002', '*67', '*6712345']) {
      // Some are answered, by the recording that says why not.
      await (await phone('p1002')).dial(typed);
    }
    assert.equal(carrier.invites.length, n, 'none of them left');
    const onHold = await (await phone('p1002', HELD)).dial('*673105550100');
    assert.equal(onHold.status, 403);
    assert.equal(held.invites.length, 0);
    // And 911 leaves an account on hold as it always does.
    const by = await reaches('911');
    const was = [held.invites.length, by.invites.length];
    await (await phone('p1002', HELD)).dial('*67911');
    await until('911 to leave', () => held.invites.length > was[0] || by.invites.length > was[1]);
  });

  test('a call that is recorded is recorded, and one that may be is still offered the key', async () => {
    const told = async (settings) => {
      db.prepare(`UPDATE recording_settings SET ${settings}`).run();
      pbx.put('extensions.conf', plans());
      pbx.cli('dialplan reload');
      const from = pbx.log().length;
      const call = await sent('*673105550100');
      assert.equal(call.dialled.status, 200);
      assert.deepEqual(call.privacy, ['id']);
      return pbx.log().slice(from);
    };
    assert.match(await told("mode = 'all'"), /MixMonitor\(/);
    // x: whoever dialled may start one part-way. b: what tells the carrier.
    assert.match(await told("mode = 'off', on_demand = 'on'"), /Dial\("[^"]*", "PJSIP\/\+13105550100@trunk-\d+,60,xb\(cidhide-1\^s\^1\)"/i);
  });
});
