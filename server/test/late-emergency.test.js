import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { sameNumbers, slugOf } from './helpers/same-numbers.js';
import { AMI_SECRET, NO_SWITCH, startSwitch, until } from './helpers/real-switch.js';
import { sdp, sipHandset } from './helpers/sip-handset.js';
import { FIELDS } from '../src/services/cdr-backfill.js';

/**
 * A 911 call placed while the portal was not listening.
 *
 * The notice starts with one event, sent once. Nobody heard it, so the call
 * was never on the Emergency page and nobody was told, though the switch had
 * a record of it that the portal read back a minute later. Every 911 here goes
 * to a pretend emergency carrier on this machine.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'late-emergency-'));
const outbox = path.join(dir, 'outbox');
const csv = path.join(dir, 'log', 'cdr-custom', 'phonesystem.csv');
fs.mkdirSync(path.dirname(csv), { recursive: true });
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), CDR_BACKFILL_FILE: csv,
  MAIL_DRIVER: 'file', MAIL_OUTBOX: outbox, ALERT_EMAIL: 'platform@skyway.example', SWITCH_TIMEZONE: '',
});
for (const name of ['AMI_HOST', 'OUTBOUND_DIAL_FORMAT', 'ASTERISK_ETC', 'CDR_BACKFILL_DAYS']) delete process.env[name];

const T = 11;
let db;
let render;
let recent;
let late;

before(async () => {
  let migrate;
  ({ db, migrate } = await import('../src/db/index.js'));
  render = await import('../src/services/asterisk.js');
  ({ recentEmergencyCalls: recent } = await import('../src/services/emergency-notice.js'));
  late = await import('../src/services/late-emergency.js');
  migrate();
  sameNumbers(db, { accounts: [1, T], trunkHost: () => '127.0.0.61', trunkPort: () => 5060 });
  db.prepare("UPDATE tenants SET emergency_notify = 'frontdesk@acme.example' WHERE id = ?").run(T);
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));
beforeEach(() => {
  db.prepare('DELETE FROM emergency_calls').run();
  db.prepare('DELETE FROM cdrs').run();
  fs.rmSync(csv, { force: true });
  fs.rmSync(outbox, { recursive: true, force: true });
});

const rows = () => db.prepare('SELECT * FROM emergency_calls ORDER BY at, id').all();
const mail = () =>
  (fs.existsSync(outbox) ? fs.readdirSync(outbox, { recursive: true }) : [])
    .map((f) => path.join(outbox, String(f)))
    .filter((f) => fs.statSync(f).isFile())
    .map((f) => fs.readFileSync(f, 'utf8'));

/** The switch's clock, `minutes` ago. */
const ago = (minutes) => {
  const d = new Date(Date.now() - minutes * 60_000);
  const two = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
};
const utc = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString().slice(0, 16).replace('T', ' ');

/** A record of a 911 call, as Asterisk 22.8.2 wrote one. */
const record = (more = {}) => ({
  AccountCode: `tenant-${T}`, Source: `from-${T}`, Destination: '911', DestinationContext: `tenant-${T}`,
  CallerID: `"Front Desk" <from-${T}>`, Channel: `PJSIP/${slugOf(T)}-desk-00000004`, DestinationChannel: 'PJSIP/telnyx-emergency-00000005',
  LastApplication: 'Dial', StartTime: ago(90), AnswerTime: ago(90), EndTime: ago(87), Duration: '185', BillableSeconds: '185',
  Disposition: 'ANSWERED', UniqueID: 'ps1-1798269031.6', UserField: '', CallDirection: '', DialedNumber: '', ...more,
});
const line = (r) => ['ps1', ...FIELDS.map((f) => r[f] ?? '')].map((v) => `"${String(v).replaceAll('"', '""')}"`).join(',');
const note = async (...records) => {
  for (const r of records) late.noteEmergencyRecord(r);
  return late.recordLateEmergencies();
};

describe('a 911 call found in the switch’s own records', () => {
  test('is listed once, at the time it was placed, with one late notice to each', async () => {
    // Refused by one road and answered by the next: two records, one call.
    const refused = record({ Disposition: 'FAILED', AnswerTime: '', BillableSeconds: '0' });
    const answered = record({ DestinationChannel: 'PJSIP/trunk-1-e911-00000006', CallerID: '"Front Desk" <+12125551011>' });
    await note(refused, answered);
    await note(refused, answered);

    const [row, ...others] = rows();
    assert.equal(others.length, 0);
    assert.equal(row.at.slice(0, 16), utc(90));
    assert.ok(row.recorded_late_at);
    assert.equal(row.endpoint, `${slugOf(T)}-desk`);
    assert.equal(row.device_label, db.prepare('SELECT label FROM devices WHERE sip_username = ?').get(`${slugOf(T)}-desk`).label);
    assert.equal(row.caller_id, 'Front Desk');
    assert.equal(row.location, `${T} Main St, Floor 2, New York, NY, 10001`);
    assert.match(row.call_reason, /answered and lasted 3 min 5 s/);
    assert.equal(row.call_outcome, '', 'a record is not the switch reporting a failure');
    assert.equal(row.notify_target, 'frontdesk@acme.example');
    assert.ok(row.operator_alerted_at);

    const sent = mail();
    assert.equal(sent.length, 2, 'one to the front desk, one to the people who run the platform');
    for (const m of sent) {
      assert.match(m, /LATE NOTICE/);
      assert.match(m, /not happening now/);
      assert.doesNotMatch(m, /911 CALL PLACED/);
    }
    assert.ok(sent.some((m) => m.includes('frontdesk@acme.example')));
    assert.ok(sent.some((m) => m.includes('platform@skyway.example')));
  });

  test('says so when nobody is on record as answering', async () => {
    await note(record({ Disposition: 'NO ANSWER', AnswerTime: '', BillableSeconds: '0' }));
    assert.match(rows()[0].call_reason, /does not show anybody answering/);
  });

  test('a call that was announced is left alone, whichever dialplan announced it', async () => {
    // With its id, with the id a dialplan from before the hyphen was kept
    // sent, and with none.
    for (const id of ['ps1-1798269031.6', 'ps11798269031.6', '']) {
      db.prepare('DELETE FROM emergency_calls').run();
      db.prepare("INSERT INTO emergency_calls (tenant_id, kind, uniqueid, at) VALUES (?, '911', ?, datetime('now', '-90 minutes'))").run(T, id);
      await note(record());
      assert.equal(rows().length, 1, `listed twice beside "${id}"`);
      assert.equal(rows()[0].recorded_late_at, null);
    }
    assert.equal(mail().length, 0);
  });

  test('only a call to 911 or 933 by an account’s own phones counts', async () => {
    await note(
      record({ Destination: '9115551234' }),
      record({ DestinationContext: 'ivr-4' }), // 911 pressed in a menu
      record({ Destination: 'refused', DestinationContext: `testphone-${T}` }),
      record({ DestinationContext: `e911-alert-${T}` }),
      record({ UniqueID: '' }),
      record({ DestinationContext: 'tenant-999' }), // no such account
    );
    assert.deepEqual(rows(), []);
  });

  test('a 933 test is listed and nobody is told', async () => {
    await note(record({ Destination: '933' }));
    assert.equal(rows()[0].kind, '933');
    assert.equal(mail().length, 0);
    assert.equal(recent(T)[0].test, true);
  });

  test('several calls are one message to each, and the page has them in the order they were placed', async () => {
    db.prepare("INSERT INTO emergency_calls (tenant_id, kind, uniqueid, at) VALUES (?, '911', 'known', datetime('now', '-10 minutes'))").run(T);
    await note(record(), record({ UniqueID: 'ps1-2', StartTime: ago(600) }), record({ UniqueID: 'ps1-3', StartTime: ago(30) }));
    assert.equal(mail().length, 2);
    assert.match(mail()[0], /3 times/);
    assert.deepEqual(recent(T).map((c) => Boolean(c.recorded_late_at)), [false, true, true, true]);
    assert.deepEqual(recent(T).map((c) => c.at.slice(0, 16)), [10, 30, 90, 600].map(utc));
  });

  test('one that could not be sent is tried again, to those who did not get it', async () => {
    process.env.MAIL_DRIVER = 'none';
    try {
      await note(record());
    } finally {
      process.env.MAIL_DRIVER = 'file';
    }
    assert.match(rows()[0].notify_error, /could not be emailed/);
    assert.ok(rows()[0].operator_alert_error);
    await late.recordLateEmergencies();
    assert.equal(mail().length, 2);
    assert.equal(rows()[0].notify_error, '');
    await late.recordLateEmergencies();
    assert.equal(mail().length, 2, 'sent again');
  });

  test('an alert extension is not rung for it, and the platform is told', async () => {
    db.prepare("UPDATE tenants SET emergency_notify = '1001' WHERE id = ?").run(T);
    try {
      await note(record());
    } finally {
      db.prepare("UPDATE tenants SET emergency_notify = 'frontdesk@acme.example' WHERE id = ?").run(T);
    }
    assert.equal(rows()[0].notify_path, 'none');
    assert.match(rows()[0].notify_error, /was not listening/);
    assert.equal(mail().length, 1);
  });
});

describe('the portal connecting to a switch', () => {
  let ami;
  let portal;
  const sockets = new Set();
  let greet = () => {};
  before(async () => {
    ami = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      socket.write('Asterisk Call Manager/9.0.0\r\n');
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf('\r\n\r\n')) !== -1) {
          const said = buffer.slice(0, end);
          buffer = buffer.slice(end + 4);
          socket.write(`Response: Success\r\nActionID: ${/ActionID:\s*(\S+)/i.exec(said)?.[1] ?? ''}\r\nMessage: Authentication accepted\r\n\r\n`);
          if (/Action:\s*Login/i.test(said)) setTimeout(() => greet(socket), 50);
        }
      });
    });
    await new Promise((r) => ami.listen(0, '127.0.0.1', r));
  });
  after(() => {
    portal?.client.close();
    for (const s of sockets) s.destroy();
    ami.close();
  });

  test('reads back the call it missed, filed as a call already or not, and adds one it hears the end of', async () => {
    fs.writeFileSync(csv, `${line(record())}\n`);
    // Dialled just before the portal came back: its end is heard live.
    const ending = record({ UniqueID: 'ps1-9.9', StartTime: ago(1), EndTime: ago(0) });
    greet = (socket) => socket.write(`Event: Cdr\r\n${FIELDS.map((f) => `${f}: ${ending[f]}`).join('\r\n')}\r\n\r\n`);
    portal = new render.AmiDriver({ host: '127.0.0.1', port: ami.address().port, username: 'portal', password: 'x' });
    await until('both calls to be listed', () => rows().length === 2, 10_000);
    assert.deepEqual(rows().map((r) => r.uniqueid), ['ps1-1798269031.6', 'ps1-9.9']);

    // A portal from before this had filed the call and never listed it.
    await until('the notices', () => mail().length === 2);
    db.prepare("DELETE FROM emergency_calls WHERE uniqueid = 'ps1-1798269031.6'").run();
    assert.ok(db.prepare("SELECT 1 FROM cdrs WHERE uniqueid = 'ps1-1798269031.6'").get());
    greet = () => {};
    for (const s of sockets) s.destroy();
    await until('it to be listed on the next connection', () => rows().length === 2, 20_000);
  });
});

describe('on a real switch', { skip: NO_SWITCH }, () => {
  let pbx;
  let portal;
  let emergency;
  let carrier;
  let desk;
  const connect = async () => {
    portal = new render.AmiDriver({ host: '127.0.0.1', port: pbx.amiPort, username: 'portal', password: AMI_SECRET });
    await portal.ready;
  };
  before(async () => {
    const yes = (address) => () => ({ status: 200, reason: 'OK', body: sdp(address) });
    carrier = await sipHandset({ port: 0, address: '127.0.0.61', reply: yes('127.0.0.61') });
    emergency = await sipHandset({ port: 0, address: '127.0.0.62', reply: yes('127.0.0.62') });
    db.prepare('UPDATE trunks SET port = ?').run(carrier.port);
    pbx = await startSwitch({
      dir,
      write: (put, { transport }) => {
        put('pjsip.conf', [
          transport, render.renderPjsipConf(T), render.renderTrunks(),
          `[telnyx-emergency]\ntype=aor\ncontact=sip:127.0.0.62:${emergency.port}\n[telnyx-emergency]\ntype=endpoint\naors=telnyx-emergency\ndisallow=all\nallow=ulaw\ncontext=nowhere\n`,
        ].join('\n').replaceAll('transport-wss', 'transport-udp'));
        put('extensions.conf', [render.renderDialplan(T), render.renderOutbound(), render.renderFromPstn()].join('\n'));
        put('voicemail.conf', render.renderVoicemailConf());
        for (const name of ['cdr.conf', 'cdr_custom.conf', 'cdr_manager.conf']) {
          put(name, fs.readFileSync(path.join(import.meta.dirname, '../../deploy/asterisk', name), 'utf8'));
        }
      },
    });
    desk = await pbx.phone({ user: `${slugOf(T)}-desk`, password: 'scratch-Secret-1', domain: `${slugOf(T)}.example.com` });
  });
  after(async () => {
    portal?.client.close();
    await pbx?.stop();
    carrier?.close();
    emergency?.close();
  });
  const dial = async (number) => {
    const { status, call } = await desk.dial(number);
    assert.equal(status, 200);
    await call.bye();
  };

  test('dialled with the portal down, it is added late, once; dialled with it up, it is not late', async () => {
    fs.mkdirSync(path.dirname(csv), { recursive: true });
    await dial('911');
    await dial('2125550177');
    await until('the switch to write both records', () => fs.existsSync(csv) && fs.readFileSync(csv, 'utf8').trim().split('\n').length >= 2);

    await connect();
    await until('the call to be listed', () => rows().length, 10_000);
    const [first] = rows();
    assert.ok(first.recorded_late_at);
    assert.equal(first.endpoint, `${slugOf(T)}-desk`);
    assert.equal(first.caller_id, 'Front Desk');
    assert.match(first.call_reason, /was answered/);
    await until('the late notices', () => mail().length === 2);

    await dial('911');
    await until('the second call', () => rows().length === 2);
    // Its record arrives, and the portal reconnects and reads the file again.
    await until('its record', () => db.prepare("SELECT count(*) AS n FROM cdrs WHERE dst = '911'").get().n === 2);
    portal.client.close();
    await connect();
    await new Promise((r) => setTimeout(r, 3500));
    assert.equal(rows().length, 2);
    assert.equal(rows()[1].recorded_late_at, null);
    assert.equal(mail().filter((m) => /911 CALL PLACED/.test(m)).length, 1);
    assert.equal(mail().filter((m) => /LATE NOTICE/.test(m)).length, 2);
  });
});
