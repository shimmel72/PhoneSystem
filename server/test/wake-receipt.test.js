import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

const SERVER = path.join(import.meta.dirname, '..');

/**
 * A handset's account of a call wake, and the one door it comes through.
 *
 * It has to work with no session: the wake path runs headless, restoring the
 * session is one of the things it can fail at, and a receipt that needed one
 * would go missing in exactly the case it exists to describe. So the wake's
 * own call_id is the credential -- minted per wake, stamped on the token the
 * push went to, known to nothing but the handset that received it. These
 * tests are about that door: it opens for that id, for that install, for
 * the latest wake, and for nothing else.
 */
describe('the wake receipt', () => {
  let dir;
  let dbPath;
  let server;

  const inDb = (source) =>
    execFileSync(
      process.execPath,
      ['--input-type=module', '-e', `const { db, migrate } = await import('./src/db/index.js');\n${source}`],
      { cwd: SERVER, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe', encoding: 'utf8' },
    );
  const token = () =>
    JSON.parse(
      inDb(
        `process.stdout.write(JSON.stringify(db.prepare(
           "SELECT last_wake_id, last_wake_report, last_wake_reported_at FROM push_tokens WHERE id = 1").get()));`,
      ),
    );
  const receipt = (body) =>
    fetch(`${server.base}/mobile/wake-receipt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-receipt-'));
    dbPath = path.join(dir, 'test.db');
    inDb(`
      migrate();
      db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
      db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','acme.example.com')").run();
      db.prepare("INSERT INTO users (id,email,name,password_hash,role) VALUES (1,'d@acme.test','Dana','x','user')").run();
      db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (1,1,'1001','Dana')").run();
      db.prepare(\`INSERT INTO devices (id,tenant_id,extension_id,label,kind,sip_username,sip_password,transport,codecs,install_id)
                  VALUES (1,1,1,'app','mobile','acme-app-dana','x','transport-udp','opus','i-1')\`).run();
      db.prepare(\`INSERT INTO push_tokens (id,tenant_id,user_id,device_id,platform,token,token_hash,status,last_wake_id,last_wake_at)
                  VALUES (1,1,1,1,'android','ciphertext','hash','active','wake-abc',datetime('now'))\`).run();
    `);
    server = await startServer({
      cwd: SERVER,
      env: { DB_PATH: dbPath, ASTERISK_DRIVER: 'mock', PUSH_PROVIDER: 'simulated', SIP_REGISTRAR_HOST: 'pbx.example.com' },
    });
  });

  after(() => {
    server?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the handset that was woken can say what it did, with no session', async () => {
    const report = { build: 'abc1234', ms: 2100, outcome: 'ceiling', steps: [{ at: 0, what: 'restored' }] };
    const res = await receipt({ install_id: 'i-1', call_id: 'wake-abc', report });
    assert.equal(res.status, 200);
    const row = token();
    assert.deepEqual(JSON.parse(row.last_wake_report), report);
    assert.ok(row.last_wake_reported_at, 'the time it was reported was not recorded');
  });

  test('a receipt for a wake that was never sent is refused, and changes nothing', async () => {
    const before = token();
    const res = await receipt({ install_id: 'i-1', call_id: 'not-this-one', report: { outcome: 'arrived' } });
    assert.equal(res.status, 404);
    assert.deepEqual(token(), before);
  });

  test('a receipt from an install that was not woken is refused', async () => {
    const res = await receipt({ install_id: 'somebody-else', call_id: 'wake-abc', report: {} });
    assert.equal(res.status, 404);
  });

  test('a report is kept to a size the doctor can print', async () => {
    const res = await receipt({ install_id: 'i-1', call_id: 'wake-abc', report: { pad: 'x'.repeat(10_000) } });
    assert.equal(res.status, 200);
    assert.ok(token().last_wake_report.length <= 4000, 'the report was stored uncapped');
  });

  test('a receipt naming no wake is rejected before any lookup', async () => {
    const res = await receipt({ install_id: 'i-1', report: {} });
    assert.ok([400, 422].includes(res.status), `expected a validation status, got ${res.status}`);
  });

  const attempt = () =>
    JSON.parse(
      inDb(
        `process.stdout.write(JSON.stringify(db.prepare(
           "SELECT last_receipt_attempt_at, last_receipt_attempt_error FROM push_tokens WHERE id = 1").get()));`,
      ),
    );

  test('a refused receipt is recorded against the install, so a trying build is told from a silent one', async () => {
    const res = await receipt({ install_id: 'i-1', call_id: 'not-this-one', report: {} });
    assert.equal(res.status, 404);
    const a = attempt();
    assert.ok(a.last_receipt_attempt_at, 'the attempt was not recorded');
    assert.match(a.last_receipt_attempt_error, /did not match the last wake/);
  });

  test('an accepted receipt clears the recorded refusal', async () => {
    const res = await receipt({ install_id: 'i-1', call_id: 'wake-abc', report: { outcome: 'ceiling' } });
    assert.equal(res.status, 200);
    assert.equal(attempt().last_receipt_attempt_error, '');
  });

});
