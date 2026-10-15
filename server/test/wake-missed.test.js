import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The switch woke a phone and nothing came back. The one fact about a missed
 * call that the phone cannot record itself, because the app never ran.
 */
describe('a wake the app never answered', () => {
  let dir;
  let db;
  let markWakeMissed;
  let appConfig;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-missed-'));
    process.env.DB_PATH = path.join(dir, 'd.db');
    process.env.SIP_REGISTRAR_HOST = 'pbx.example.com';
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    ({ markWakeMissed } = await import('../src/services/push-provider.js'));
    ({ appConfig } = await import('../src/lib/mobile.js'));

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
    db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
    db.prepare(`INSERT INTO users (id,email,name,password_hash,role,tenant_id,account_kind)
                VALUES (10,'dana@acme.com','Dana','x','customer_user',1,'phone')`).run();
    db.prepare("INSERT INTO extensions (id,tenant_id,user_id,number,display_name) VALUES (1,1,10,'1001','Dana')").run();
    db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (2,1,'1002','Sam')").run();
    for (const [id, ext, sip, install] of [[1, 1, 'acme-app-dana', 'i-dana'], [2, 2, 'acme-app-sam', 'i-sam']]) {
      db.prepare(`INSERT INTO devices (id,tenant_id,user_id,extension_id,label,kind,sip_username,sip_password,transport,codecs,install_id)
                  VALUES (?,1,10,?,'app','mobile',?,'x','transport-udp','opus',?)`).run(id, ext, sip, install);
      db.prepare(`INSERT INTO push_tokens (id,tenant_id,user_id,device_id,platform,token,token_hash,status)
                  VALUES (?,1,10,?,'android',?,?,'active')`).run(id, id, `t${id}`, `h${id}`);
    }
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('is stamped on every active token of the line, and no other line', () => {
    const { marked } = markWakeMissed({ extensionId: 1 });
    assert.equal(marked, 1);
    const rows = db.prepare('SELECT id, last_wake_missed_at FROM push_tokens ORDER BY id').all();
    assert.ok(rows[0].last_wake_missed_at, 'the line that was woken');
    assert.equal(rows[1].last_wake_missed_at, null, 'a line that was not');
  });

  test('a retired token is left alone', () => {
    db.prepare("UPDATE push_tokens SET status = 'dead' WHERE id = 2").run();
    assert.equal(markWakeMissed({ extensionId: 2 }).marked, 0);
  });

  test('nothing to mark is not an error', () => {
    assert.equal(markWakeMissed({ extensionId: null }).marked, 0);
    assert.equal(markWakeMissed({ extensionId: 999 }).marked, 0);
  });

  test('an app on Do Not Disturb is neither woken nor said to have missed a wake', async () => {
    // A second app on Dana's line, with its own Do Not Disturb on. The line
    // does not ring it, so a wake for the line must not light it up, and a
    // wake nobody answered was not its to answer.
    db.prepare(`INSERT INTO devices (id,tenant_id,user_id,extension_id,label,kind,sip_username,sip_password,transport,codecs,install_id,dnd)
                VALUES (3,1,10,1,'tablet','mobile','acme-app-tab','x','transport-udp','opus','i-tab',1)`).run();
    db.prepare(`INSERT INTO push_tokens (id,tenant_id,user_id,device_id,platform,token,token_hash,status)
                VALUES (3,1,10,3,'android','t3','h3','active')`).run();
    const { wakeInstalls, notifyInstalls } = await import('../src/services/push-provider.js');
    const prior = process.env.PUSH_PROVIDER;
    process.env.PUSH_PROVIDER = 'simulated';
    try {
      db.prepare('UPDATE push_tokens SET last_wake_missed_at = NULL').run();
      assert.equal(markWakeMissed({ extensionId: 1 }).marked, 1, 'Dana\'s phone, not the tablet');
      assert.equal(db.prepare('SELECT last_wake_missed_at FROM push_tokens WHERE id = 3').get().last_wake_missed_at, null);
      // The token is decrypted on the way out, so give it one that is.
      const { encrypt } = await import('../src/lib/secrets.js');
      db.prepare('UPDATE push_tokens SET token = ? WHERE id IN (1, 3)').run(encrypt('fcm-token-xxxxxxxx'));
      const woken = await wakeInstalls({ extensionId: 1, tenantId: 1 });
      assert.equal(woken.tokens, 1, 'only the app the line rings is woken');
      // A voicemail is still worth knowing about on a phone that is not ringing.
      const told = await notifyInstalls({ extensionId: 1, tenantId: 1, notification: { type: 'voicemail', title: 'x', body: 'y' } });
      assert.equal(told.tokens, 2);
      // And the test button names its install, whatever its Do Not Disturb.
      assert.equal((await wakeInstalls({ deviceId: 3, tenantId: 1 })).tokens, 1);
    } finally {
      if (prior === undefined) delete process.env.PUSH_PROVIDER;
      else process.env.PUSH_PROVIDER = prior;
      db.prepare('DELETE FROM push_tokens WHERE id = 3').run();
      db.prepare('DELETE FROM devices WHERE id = 3').run();
      // The wake above stamped Dana's token; the next test reads it fresh.
      db.prepare("UPDATE push_tokens SET last_wake_at = NULL, last_push_at = NULL, last_wake_id = '' WHERE id = 1").run();
    }
  });

  test('the app is told, with the switch\'s own timestamps', () => {
    const user = db.prepare('SELECT * FROM users WHERE id = 10').get();
    const device = db.prepare('SELECT * FROM devices WHERE id = 1').get();
    const { features } = appConfig(user, device);
    assert.ok(features.push_last_wake_missed_at, 'the missed wake');
    assert.equal(features.push_last_wake_reported_at, null, 'never reported back');
    assert.equal(features.push_last_wake_at, null, 'the wake itself is stamped by the sender');
  });
});
