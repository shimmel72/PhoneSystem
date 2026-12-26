import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sameNumbers, slugOf } from './helpers/same-numbers.js';
import { AMI_SECRET, NO_SWITCH, startSwitch, until } from './helpers/real-switch.js';
import { sdp, sipHandset } from './helpers/sip-handset.js';
import { header } from '../src/lib/sip-message.js';

/**
 * Hot desking the way it is used: a real switch, a phone, the keypad, and the
 * portal at the other end of the manager interface. Every call goes to a
 * pretend carrier on this machine, 911 included.
 *
 * Signing in turned everybody away for as long as it had existed, and every
 * test of it passed: each half did what it said, and the name of the phone lost
 * its hyphen in between.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotdesk-switch-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.RECORDINGS_DIR = path.join(dir, 'recordings');
process.env.VOICEMAIL_DIR = path.join(dir, 'spool', 'voicemail');
process.env.MAIL_DRIVER = 'file';
process.env.MAIL_OUTBOX = path.join(dir, 'outbox');
for (const name of ['AMI_HOST', 'OUTBOUND_DIAL_FORMAT', 'ASTERISK_ETC']) delete process.env[name];

after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('signing in to a shared desk phone, on a real switch', { skip: NO_SWITCH }, () => {
  const T = 11;
  const ACCOUNTS = [1, T];
  const DESK = `${slugOf(T)}-desk`;
  const DESK_NUMBER = `+1212555${1000 + T}`;
  const OWN_NUMBER = '+12125552002';
  let db;
  let pbx;
  let portal;
  let carrier;
  let emergency;
  let desk;
  let refusing = false;
  let render;

  before(async () => {
    let migrate;
    ({ db, migrate } = await import('../src/db/index.js'));
    render = { ...(await import('../src/services/asterisk.js')), ...(await import('../src/services/queue-config.js')) };
    migrate();
    const yes = (address) => () => ({ status: 200, reason: 'OK', body: sdp(address) });
    carrier = await sipHandset({ port: 0, address: '127.0.0.31', reply: yes('127.0.0.31') });
    emergency = await sipHandset({ port: 0, address: '127.0.0.32', reply: () => (refusing ? { status: 503, reason: 'Service Unavailable' } : yes('127.0.0.32')()) });
    const ids = sameNumbers(db, { accounts: ACCOUNTS, trunkHost: () => '127.0.0.31', trunkPort: () => carrier.port });
    db.prepare("INSERT INTO dids (reseller_id, tenant_id, e164, destination_type, destination_id) VALUES (1, ?, ?, 'extension', ?)").run(T, OWN_NUMBER, ids[T].line[1002]);
    db.prepare('UPDATE extensions SET outbound_cid = ? WHERE id = ?').run(OWN_NUMBER, ids[T].line[1002]);
    pbx = await startSwitch({
      dir,
      write: (put, { transport }) => {
        configure.put = put;
        configure.transport = transport;
        configure();
      },
    });
    portal = new render.AmiDriver({ host: '127.0.0.1', port: pbx.amiPort, username: 'portal', password: AMI_SECRET });
    await portal.ready;
    desk = await pbx.phone({ user: DESK, password: 'scratch-Secret-1', domain: `${slugOf(T)}.example.com`, reply: () => ({ status: 486, reason: 'Busy Here' }) });
  });
  after(async () => {
    portal?.client.close();
    await pbx?.stop();
    carrier?.close();
    emergency?.close();
  });

  /** The files the sync writes, from what the portal's records say now. */
  function configure() {
    const { put, transport } = configure;
    put('pjsip.conf', [
      transport, ...ACCOUNTS.map((t) => render.renderPjsipConf(t)), render.renderTrunks(),
      `[telnyx-emergency]\ntype=aor\ncontact=sip:127.0.0.32:${emergency.port}\n[telnyx-emergency]\ntype=endpoint\naors=telnyx-emergency\ndisallow=all\nallow=ulaw\ncontext=nowhere\n`,
    ].join('\n').replaceAll('transport-wss', 'transport-udp'));
    put('extensions.conf', [...ACCOUNTS.map((t) => render.renderDialplan(t)), render.renderOutbound(), render.renderFromPstn()].join('\n'));
    put('voicemail.conf', render.renderVoicemailConf());
    put('queues.conf', render.renderQueuesConf());
  }
  const sync = () => {
    configure();
    pbx.cli('module reload res_pjsip.so');
    pbx.cli('dialplan reload');
  };
  const signedIn = () =>
    db.prepare('SELECT e.number FROM devices d LEFT JOIN extensions e ON e.id = d.hotdesk_extension_id WHERE d.sip_username = ?').get(DESK).number;
  const since = (from) => [...pbx.log().slice(from).matchAll(/Playing '([^'.]+)/g)].map((m) => m[1]);
  const waitFor = (from, prompt) => until(`"${prompt}"`, () => since(from).includes(prompt), 20_000);

  /** *60, an extension, a PIN. What was heard. */
  const signIn = async (number, pin) => {
    const from = pbx.log().length;
    const { call } = await desk.dial('*60');
    await waitFor(from, 'vm-extension');
    await call.press(`${number}#`);
    if (pin) {
      await waitFor(from, 'vm-password');
      await call.press(`${pin}#`);
    }
    await until('the call to end', () => call.ended, 30_000);
    return since(from);
  };
  /** Dials out, is answered, hangs up. What the carrier was sent. */
  const ring = async (number, by) => {
    const had = by.invites.length;
    const { status, call } = await desk.dial(number);
    assert.equal(status, 200);
    // Answered here for the recording notice, before the carrier is rung.
    await until('the carrier to be rung', () => by.invites.length > had);
    await call.bye();
    return by.invites[had];
  };

  test('nobody signed in: it calls as itself', async () => {
    assert.equal(signedIn(), null);
    assert.match(header(await ring('2125550177', carrier), 'from'), new RegExp(`${DESK_NUMBER.replace('+', '\\+?')}@`));
  });

  test('*60, an extension and its PIN signs its person in, and says so only then', async () => {
    const heard = await signIn('1002', '4827');
    assert.deepEqual([heard[0], heard.at(-1)], ['vm-extension', 'agent-loginok'], heard.join(' '));
    assert.equal(signedIn(), '1002');
    assert.equal(db.prepare("SELECT count(*) AS n FROM audit_log WHERE tenant_id = ? AND action = 'hotdesk.signed_in'").get(T).n, 1);
    // The other account's desk phone, on the same number, is as it was.
    assert.equal(db.prepare('SELECT hotdesk_extension_id AS id FROM devices WHERE sip_username = ?').get(`${slugOf(1)}-desk`).id, null);
  });

  test('it calls out as that person, and their calls ring it', async () => {
    sync();
    assert.match(header(await ring('2125550177', carrier), 'from'), new RegExp(`${OWN_NUMBER.replace('+', '\\+?')}@`));
    const had = desk.rung.length;
    const colleague = await pbx.phone({ user: `${slugOf(T)}-p1001`, password: 'scratch-Secret-1', domain: `${slugOf(T)}.example.com` });
    const call = colleague.dial('1002').catch(() => null);
    await until('the desk to ring', () => desk.rung.length > had);
    await (await call)?.call?.bye();
  });

  test('911 gives where the phone is and the phone’s own number, not the person’s', async () => {
    const sent = await ring('911', emergency);
    const all = sent.headers.map(([k, v]) => `${k}: ${v}`).join('\n');
    // The id the carrier holds this phone's address and callback number under,
    // and the name registered with them.
    assert.match(header(sent, 'from'), new RegExp(`^"Front Desk" <sip:from-${T}@`));
    assert.ok(!all.includes(OWN_NUMBER.slice(1)), all);
    // And the people on site are told the phone's address.
    const row = await until('the notice', () => db.prepare("SELECT * FROM emergency_calls WHERE tenant_id = ? AND kind = '911'").get(T));
    assert.equal(row.endpoint, DESK);
    assert.equal(row.location, `${T} Main St, Floor 2, New York, NY, 10001`);
    assert.equal(emergency.rung.length, 1);
    assert.ok(!carrier.rung.some((u) => u.includes('911@')));

    // By the second road, the account's own trunk: the same phone, by the
    // number and the address filed for it.
    refusing = true;
    try {
      const again = await ring('911', carrier);
      const said = again.headers.map(([k, v]) => `${k}: ${v}`).join('\n');
      assert.ok(again.uri.includes('911@'), again.uri);
      assert.match(said, new RegExp(`geo-${T}\\b`), said);
      assert.ok(header(again, 'from').includes(DESK_NUMBER.slice(1)), said);
      assert.ok(!said.includes(OWN_NUMBER.slice(1)), said);
    } finally {
      refusing = false;
    }
  });

  test('*61 signs out, and says so only when it is so', async () => {
    portal.client.close();
    let from = pbx.log().length;
    let { call } = await desk.dial('*61');
    await until('the call to end', () => call.ended, 20_000);
    assert.deepEqual(since(from), ['beeperr', 'im-sorry', 'please-try-again']);
    assert.equal(signedIn(), '1002');

    portal = new render.AmiDriver({ host: '127.0.0.1', port: pbx.amiPort, username: 'portal', password: AMI_SECRET });
    await portal.ready;
    from = pbx.log().length;
    ({ call } = await desk.dial('*61'));
    await until('the call to end', () => call.ended, 20_000);
    assert.deepEqual(since(from), ['agent-loggedoff']);
    assert.equal(signedIn(), null);
    sync();
    assert.match(header(await ring('2125550177', carrier), 'from'), new RegExp(`${DESK_NUMBER.replace('+', '\\+?')}@`));
  });

  test('a wrong PIN, an extension that is not there, and a phone that is not a hot desk sign nobody in', async () => {
    const from = pbx.log().length;
    const { call } = await desk.dial('*60');
    await waitFor(from, 'vm-extension');
    await call.press('1002#');
    await waitFor(from, 'vm-password');
    for (let i = 0; i < 3 && !call.ended; i++) {
      await call.press('1111#').catch(() => {});
      await new Promise((r) => setTimeout(r, 1500));
    }
    await until('the call to end', () => call.ended, 30_000);
    assert.ok(!since(from).includes('agent-loginok'));
    assert.equal(signedIn(), null);

    const other = await pbx.phone({ user: `${slugOf(T)}-p1001`, password: 'scratch-Secret-1', domain: `${slugOf(T)}.example.com` });
    const at = pbx.log().length;
    const refused = await other.dial('*60');
    await until('the call to end', () => refused.call.ended, 20_000);
    assert.deepEqual(since(at), ['pbx-invalid']);
  });
});
