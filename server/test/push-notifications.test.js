import { test, describe, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Everything the switch has to say, reaching a phone that is closed.
 *
 * ---------------------------------------------------------------------------
 * The two mistakes this is guarding
 *
 * A call push and every other push are different things to both operating
 * systems, and one flag apart in the code.
 *
 * On iOS a VoIP push is a promise: the app is woken with elevated privileges
 * and must report a call to CallKit almost at once, or the system kills it --
 * and repeated offences stop VoIP pushes reaching that app at all. A voicemail
 * sent on <bundle>.voip would do exactly that, so the topic and push type have
 * to follow the kind of thing being sent, not the token's registration.
 *
 * And the lifetimes are opposite. A call push that arrives late announces a
 * phone that stopped ringing two minutes ago, so it expires in thirty seconds.
 * A voicemail left while somebody was in a lift is still worth having when
 * they come out.
 * ---------------------------------------------------------------------------
 */

let db;
let push;
let tenantId;
let extensionId;
let userId;
let sent;

const uniq = () => Math.random().toString(36).slice(2, 10);

before(async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-push-'));
  process.env.DB_PATH = path.join(home, 'test.db');
  // The simulated driver logs rather than sending; the assertions below are on
  // what it was handed, captured by replacing its send.
  process.env.PUSH_PROVIDER = 'simulated';
  const dbModule = await import('../src/db/index.js');
  db = dbModule.db;
  dbModule.migrate();
  push = await import('../src/services/push-provider.js');
});

beforeEach(() => {
  sent = [];
  const resellerId = Number(
    db.prepare('INSERT INTO resellers (name, slug) VALUES (?,?)').run('R', `r-${uniq()}`)
      .lastInsertRowid,
  );
  tenantId = Number(
    db
      .prepare('INSERT INTO tenants (reseller_id, name, slug, sip_domain) VALUES (?,?,?,?)')
      .run(resellerId, 'Acme', `acme-${uniq()}`, 'sip.example').lastInsertRowid,
  );
  userId = Number(
    db
      .prepare('INSERT INTO users (email, name, password_hash, role, tenant_id) VALUES (?,?,?,?,?)')
      .run(`dana-${uniq()}@example.com`, 'Dana', 'x', 'customer_user', tenantId).lastInsertRowid,
  );
  extensionId = Number(
    db
      .prepare('INSERT INTO extensions (tenant_id, user_id, number, display_name) VALUES (?,?,?,?)')
      .run(tenantId, userId, '1001', 'Dana').lastInsertRowid,
  );
});

/** An install with a push token registered for VoIP, as an iOS one would be. */
const addInstall = ({ platform = 'ios', voip = 1 } = {}) => {
  const deviceId = Number(
    db
      .prepare(
        `INSERT INTO devices (tenant_id, extension_id, label, kind, sip_username, sip_password)
         VALUES (?,?,?,'mobile',?,?)`,
      )
      .run(tenantId, extensionId, 'phone', `u-${uniq()}`, 'x').lastInsertRowid,
  );
  db.prepare(
    `INSERT INTO push_tokens (tenant_id, user_id, device_id, token, token_hash, platform,
                              bundle_id, voip, status)
     VALUES (?,?,?,?,?,?,?,?,'active')`,
  ).run(tenantId, userId, deviceId, 'enc', `h-${uniq()}`, platform, 'org.cloudpathway.skyway', voip);
  return deviceId;
};

/**
 * Captures what the driver was asked to send, without stopping it.
 *
 * Wrapped once and only once. pushDrivers() memoises, so calling this per test
 * wraps the same object again each time and one send is recorded 2, 4, 8...
 * times -- which reads as "the push went to every install twice" rather than
 * as a broken harness.
 */
let captured = false;
const capture = () => {
  if (captured) return;
  captured = true;
  const drivers = push.pushDrivers();
  // By object, not by key. With PUSH_PROVIDER=simulated both 'ios' and
  // 'android' resolve to the *same* instance, so wrapping per key wraps it
  // twice and every send is recorded double -- which reads as "the push went
  // to each install twice" rather than as a broken harness.
  const wrapped = new Set();
  for (const driver of Object.values(drivers)) {
    if (!driver || wrapped.has(driver)) continue;
    wrapped.add(driver);
    const real = driver.send.bind(driver);
    driver.send = async (args) => {
      sent.push({ ...args });
      return real(args);
    };
  }
};

describe('what reaches a closed handset', () => {
  test('a call goes as a VoIP push with a short life', async () => {
    addInstall();
    capture();
    await push.wakeInstalls({ extensionId, tenantId, caller: { number: '12125551234' } });

    assert.equal(sent.length, 1);
    assert.equal(sent[0].voip, true, 'a call is what a VoIP token is for');
    assert.equal(sent[0].ttlSeconds, 30, 'a call that stopped ringing must not arrive late');
    assert.equal(sent[0].payload.type, 'incoming_call');
  });

  /**
   * The one that gets an iOS app killed if it is wrong.
   */
  test('a voicemail never goes as a VoIP push, even to a VoIP token', async () => {
    addInstall({ voip: 1 });
    capture();
    await push.notifyInstalls({
      extensionId,
      tenantId,
      notification: { type: 'voicemail', message_id: '7' },
    });

    assert.equal(sent.length, 1);
    assert.equal(sent[0].voip, false, 'anything but a call goes on the app’s own topic');
  });

  /**
   * The settings screen's "does push reach this phone" button.
   *
   * It used to send a *call* wake, which on iOS is a VoIP push, and an app
   * woken by one must report a call to CallKit within moments. There is no
   * call in a test, so it cannot, and Apple kills the app for it -- press the
   * button a few times and VoIP pushes stop reaching that install at all. A
   * button that breaks wake-ups is a poor way to find out whether wake-ups
   * work. See the note on POST /mobile/push-test.
   */
  test('the wake-up test is a notice, so it cannot cost the app its VoIP pushes', async () => {
    addInstall({ voip: 1 });
    capture();
    await push.notifyInstalls({
      deviceId: db.prepare('SELECT id FROM devices ORDER BY id DESC LIMIT 1').get().id,
      tenantId,
      notification: { type: 'push_test', title: 'Wake-up test', body: 'reached' },
    });

    assert.equal(sent.length, 1);
    assert.equal(sent[0].voip, false);
    assert.equal(sent[0].payload.type, 'push_test');
    // The fallback wording, for a build that has not heard of this type. The
    // handset composes its own when it has -- see noticePayload.ts.
    assert.equal(sent[0].payload.title, 'Wake-up test');
  });

  test('a voicemail is kept far longer than a call', async () => {
    addInstall();
    capture();
    await push.notifyInstalls({ extensionId, tenantId, notification: { type: 'voicemail' } });
    assert.ok(sent[0].ttlSeconds >= 600, `expected a long ttl, got ${sent[0].ttlSeconds}`);
  });

  test('carries the type the app routes on, and the account', async () => {
    addInstall({ platform: 'android', voip: 0 });
    capture();
    await push.notifyInstalls({
      extensionId,
      tenantId,
      notification: { type: 'missed_call', from_number: '12125551234' },
    });

    assert.equal(sent[0].payload.type, 'missed_call');
    assert.equal(sent[0].payload.from_number, '12125551234');
    assert.equal(sent[0].payload.account_id, String(tenantId));
    assert.ok(sent[0].payload.sent_at, 'so a stale push can be discarded');
  });

  test('reaches every install on the line', async () => {
    addInstall({ platform: 'android', voip: 0 });
    addInstall({ platform: 'android', voip: 0 });
    capture();
    const out = await push.notifyInstalls({ extensionId, tenantId, notification: { type: 'voicemail' } });
    assert.equal(out.tokens, 2);
    assert.equal(sent.length, 2);
  });

  test('a line with no installs is not an error', async () => {
    capture();
    const out = await push.notifyInstalls({ extensionId, tenantId, notification: { type: 'voicemail' } });
    assert.deepEqual(out, { woken: 0, failed: 0, tokens: 0 });
    assert.equal(sent.length, 0);
  });
});

/**
 * The keys Google will not carry.
 *
 * FCM refuses a data message whose keys include `from`, `to`, `notification`,
 * `message_type`, anything starting `google` or `gcm`, or a field name from
 * its legacy protocol. The refusal is the whole push, as an HTTP 400 that
 * reads in the log as one failed token -- and the call wake carried the
 * caller as `from` from the day it was written, so every call to every
 * Android handset was refused while the Settings screen's wake-up test, which
 * sends no caller, went through and said push was fine.
 *
 * So the check runs in deliver(), ahead of every driver including the
 * simulated one, and these are the tests that would have caught it.
 */
describe('the keys Google refuses', () => {
  test('the call wake names the caller under a key Google accepts', async () => {
    addInstall({ platform: 'android', voip: 0 });
    capture();
    const out = await push.wakeInstalls({
      extensionId,
      tenantId,
      caller: { number: '12125551234', name: 'Harbor Freight', extension: '1002' },
    });
    assert.equal(out.failed, 0, 'the wake was refused before it left');
    assert.equal(sent[0].payload.from_number, '12125551234');
    assert.equal(sent[0].payload.from_name, 'Harbor Freight');
    assert.equal(sent[0].payload.to_extension, '1002');
    assert.equal(push.fcmReservedKey(sent[0].payload), null);
  });

  test('a notice carrying a reserved key is refused before any driver sees it', async () => {
    const id = addInstall({ platform: 'android', voip: 0 });
    capture();
    const out = await push.notifyInstalls({
      extensionId,
      tenantId,
      notification: { type: 'missed_call', from: '12125551234' },
    });
    assert.deepEqual({ woken: out.woken, failed: out.failed }, { woken: 0, failed: 1 });
    assert.equal(sent.length, 0, 'the driver was handed a payload Google would refuse');
    // Recorded where the doctor and the Devices page look, naming the key
    // rather than blaming the token.
    const row = db.prepare('SELECT status, last_error FROM push_tokens WHERE id = ?').get(id);
    assert.match(row.last_error, /data key "from"/);
    assert.equal(row.status, 'active', 'a programming error must not retire a working token');
  });

  test('every spelling Google documents as reserved', () => {
    for (const key of ['from', 'to', 'notification', 'message_type', 'collapse_key', 'priority',
      'time_to_live', 'google.ttl', 'googleAnything', 'gcm.notification', 'GCM_X', 'FROM']) {
      assert.equal(push.fcmReservedKey({ ok: '1', [key]: 'x' }), key, key);
    }
    for (const key of ['from_number', 'from_name', 'to_extension', 'type', 'call_id', 'sent_at', 'seconds']) {
      assert.equal(push.fcmReservedKey({ [key]: 'x' }), null, key);
    }
  });
});

/**
 * A missed call told from the call records alone: the portal was restarting
 * while it rang, so there is nothing but one record for each phone.
 *
 * What the switch wrote for each, in the order it wrote them. The ordinary
 * case, where the portal heard the call, is in call-watch-switch.test.js.
 */
describe('a missed call, from the records of a call nobody here heard', () => {
  let driver;
  let serial = 0;
  let at;

  /** Another line of the account, with the app on it; answers the names of its phones. */
  const phonesOf = (number, n) => {
    const line = number === '1001' ? extensionId : Number(db.prepare('INSERT INTO extensions (tenant_id, number, display_name) VALUES (?,?,?)').run(tenantId, number, number).lastInsertRowid);
    return Array.from({ length: n }, () => {
      const device = addInstall({ platform: 'android', voip: 0 });
      db.prepare('UPDATE devices SET extension_id = ? WHERE id = ?').run(line, device);
      return db.prepare('SELECT sip_username FROM devices WHERE id = ?').get(device).sip_username;
    });
  };
  const files = (id, rows) => rows.forEach(([phone, Disposition, from, to]) => driver.client.emit('event', {
    Event: 'Cdr', AccountCode: `tenant-${tenantId}`, UniqueID: id, StartTime: at(from), EndTime: at(to), Source: '+13305550199', CallerID: '"Pat" <+13305550199>',
    Channel: 'PJSIP/trunk-1-0000000a', DestinationChannel: phone && `PJSIP/${phone}-0000000b`, Destination: '600', DialedNumber: '+12125551001', CallDirection: 'inbound', Disposition, BillableSeconds: '3', Duration: '3',
  }));
  const settle = async (t) => {
    assert.deepEqual(sent, [], 'not before the rest of the records had time to come');
    t.mock.timers.tick(5_000);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  };

  beforeEach(async () => {
    const { AmiDriver } = await import('../src/services/asterisk.js');
    capture();
    driver ??= new AmiDriver({ host: '127.0.0.1', port: 9, username: 'u', password: 'p', reconnect: false });
    serial += 1;
    const base = Date.now() - 60_000;
    at = (s) => new Date(base + s * 1000).toISOString().replace('T', ' ').slice(0, 19);
  });

  test('one phone of two answers: nobody missed it', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const [desk, app] = phonesOf('1001', 2);
    files(`r.${serial}`, [[app, 'NO ANSWER', 0, 3], [desk, 'ANSWERED', 0, 9], ['', 'ANSWERED', 9, 9]]);
    await settle(t);
    assert.deepEqual(sent, []);
  });

  test('a group nobody answers: every phone once, though each line has two', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const all = [...phonesOf('1001', 2), ...phonesOf('1002', 2)];
    files(`r.${serial}`, [...all.map((p) => [p, 'NO ANSWER', 0, 20]), ['', 'ANSWERED', 20, 40]]);
    await settle(t);
    assert.equal(sent.length, 4);
    assert.deepEqual({ ...sent[0].payload, sent_at: '' }, { type: 'missed_call', from_number: '+13305550199', from_name: 'Pat', at: at(0), account_id: String(tenantId), sent_at: '' });
  });

  test('answered by one, passed on to another who did not: only that one', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const [first] = phonesOf('1001', 1);
    const [second] = phonesOf('1002', 1);
    files(`r.${serial}`, [[first, 'ANSWERED', 0, 9], [second, 'NO ANSWER', 10, 30], ['ai-agent', 'ANSWERED', 31, 40]]);
    await settle(t);
    assert.equal(sent.length, 1);
  });

  test('an outgoing call that was busy is nothing to be told of', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const [phone] = phonesOf('1001', 1);
    driver.client.emit('event', { Event: 'Cdr', AccountCode: `tenant-${tenantId}`, UniqueID: `o.${serial}`, StartTime: at(0), EndTime: at(5), Source: '1001', Channel: `PJSIP/${phone}-0000000b`, DestinationChannel: 'PJSIP/trunk-1-0000000a', Destination: '+12125550123', CallDirection: 'outbound', Disposition: 'BUSY' });
    await settle(t);
    assert.deepEqual(sent, []);
  });
});
