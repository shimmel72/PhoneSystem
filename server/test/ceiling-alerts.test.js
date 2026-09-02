import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Telling somebody the outbound ceiling turned a call away.
 *
 * The interesting property is not that an email goes out -- it is that a
 * *flood* does not. A compromised extension dialling flat out hits the ceiling
 * on every attempt, hundreds of times a minute, and emailing each one produces
 * a mailbox nobody can read. The reliable consequence of that is a filter
 * rule, after which the alert fires forever and is never seen again: the same
 * silent failure as having no alert, reached by a different route and harder
 * to notice.
 *
 * So the tests are mostly about the cooldown, about every refusal still being
 * *recorded* while only one is emailed, and about the message carrying the
 * count over the window -- because "412 refused in the last hour" is the fact
 * that separates fraud from a busy Tuesday, and no single refusal can say
 * which you have.
 */

let db;
let alerts;
let dir;

/** What the mailer was asked to send, without a mail server. */
let sent = [];

describe('the outbound ceiling alert', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ceiling-alerts-'));
    process.env.DB_PATH = path.join(dir, 'a.db');
    // The file driver writes a message to disk and carries it nowhere, which
    // is exactly what a test wants: the composing and the addressing are
    // exercised, and nothing leaves the machine.
    process.env.MAIL_DRIVER = 'file';
    process.env.MAIL_OUTBOX = path.join(dir, 'outbox');
    process.env.MAIL_FROM = 'alerts@skyway.example.com';
    process.env.ALERT_EMAIL = 'ops@skyway.example.com';
    process.env.CEILING_ALERT_COOLDOWN_MIN = '60';

    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    alerts = await import('../src/services/ceiling-alerts.js');

    db.prepare(
      `INSERT INTO resellers (id,name,slug,support_email) VALUES (1,'R','r','support@reseller.example.com')`,
    ).run();
    // A reseller with no support address, so the platform fallback is reached.
    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (2,'Quiet','q')").run();
    db.prepare(
      `INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,max_channels)
       VALUES (1,1,'Acme','acme','a.x',20)`,
    ).run();
    db.prepare(
      `INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,max_channels)
       VALUES (2,2,'Orphan','orphan','o.x',20)`,
    ).run();
    for (let i = 0; i < 10; i++) {
      db.prepare(
        `INSERT INTO extensions (tenant_id,number,display_name,status) VALUES (1,?,?,'active')`,
      ).run(String(1000 + i), `E${i}`);
    }
  });

  beforeEach(() => {
    // In beforeEach, not at the end of each test: state reset after the last
    // assertion never runs when an assertion fails, and one real failure then
    // reconfigures every test after it.
    sent = [];
    db.prepare('DELETE FROM outbound_ceiling_hits').run();
  });

  after(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.MAIL_DRIVER;
    delete process.env.MAIL_OUTBOX;
    delete process.env.ALERT_EMAIL;
    delete process.env.CEILING_ALERT_COOLDOWN_MIN;
  });

  const hit = (tenantId = 1, dialled = '+441900123456') =>
    alerts.recordCeilingHit({
      tenantId,
      ceiling: 20,
      dialled,
      callerId: '+12125550100',
      endpoint: 'ext-1001',
    });

  const hits = (tenantId = 1) =>
    db.prepare('SELECT * FROM outbound_ceiling_hits WHERE tenant_id = ? ORDER BY id').all(tenantId);

  test('the first refusal is recorded and alerted', async () => {
    const out = await hit();
    assert.equal(out.recorded, true);
    assert.equal(out.sent, true, JSON.stringify(out));
    assert.equal(hits().length, 1);
    assert.ok(hits()[0].alerted_at, 'the row was not marked as alerted');
  });

  test('a burst is recorded in full and emailed once', async () => {
    // The property the whole design exists for.
    for (let i = 0; i < 50; i++) await hit();
    const rows = hits();
    assert.equal(rows.length, 50, 'refusals were dropped rather than recorded');
    const emailed = rows.filter((r) => r.alerted_at);
    assert.equal(emailed.length, 1, `${emailed.length} emails for one burst`);
  });

  test('the ones inside the cooldown say so rather than failing quietly', async () => {
    await hit();
    const second = await hit();
    assert.equal(second.recorded, true);
    assert.equal(second.alerted, false);
    assert.match(second.reason, /cooldown/);
  });

  test('the cooldown expiring lets the next one through', async () => {
    await hit();
    // Push the alert back beyond the window rather than waiting an hour.
    db.prepare(`UPDATE outbound_ceiling_hits SET alerted_at = datetime('now', '-2 hours')`).run();
    const later = await hit();
    assert.equal(later.sent, true, JSON.stringify(later));
  });

  test('another account is not silenced by the first one being alerted', async () => {
    // The cooldown is per account. Sharing one across the platform would mean
    // the second customer to be defrauded in an hour is never mentioned.
    await hit(1);
    const other = await hit(2);
    assert.equal(other.sent, true, JSON.stringify(other));
  });

  // ------------------------------------------------------- the message ---

  test('the message counts the window, not the one call', async () => {
    for (let i = 0; i < 7; i++) await hit();
    const msg = alerts.composeCeilingAlert(1);
    assert.match(msg.subject, /7 outbound call\(s\) refused/);
    assert.match(msg.text, /Refused calls:\s+7 in the last 60 minutes/);
  });

  test('the message names what was dialled, which is what identifies fraud', async () => {
    await hit(1, '+441900111111');
    await hit(1, '+441900111111');
    await hit(1, '+12125550999');
    const msg = alerts.composeCeilingAlert(1);
    assert.match(msg.text, /\+441900111111/);
    assert.match(msg.text, /\+12125550999/);
  });

  test('the message gives both readings and does not assert one', async () => {
    await hit();
    const msg = alerts.composeCeilingAlert(1);
    // The same event is a theft or a capacity problem depending on facts the
    // portal cannot see, so a message that picks one is wrong half the time
    // -- and the expensive half is raising a ceiling during a fraud.
    assert.match(msg.text, /Fraud/);
    assert.match(msg.text, /ceiling set too low/i);
    assert.match(msg.text, /expensive mistake/);
  });

  test('the message says the ceiling and why it is that number', async () => {
    await hit();
    const msg = alerts.composeCeilingAlert(1);
    assert.match(msg.text, /Ceiling:\s+20 simultaneous outbound calls/);
    assert.match(msg.text, /Why that many:/);
  });

  // ----------------------------------------------------- who hears about it ---

  test('the reseller who sold the account hears, and so does the platform', async () => {
    const { to } = alerts.alertRecipients(1);
    assert.deepEqual(to, ['support@reseller.example.com', 'ops@skyway.example.com']);
  });

  test('a reseller with no support address still reaches the platform', async () => {
    const { to } = alerts.alertRecipients(2);
    assert.deepEqual(to, ['ops@skyway.example.com']);
  });

  test('the customer is never told', async () => {
    // They cannot act on either cause -- they do not set the ceiling, and if
    // this is fraud they may be the compromised party. Telling them first
    // turns an investigation into an argument.
    db.prepare("UPDATE tenants SET billing_email = 'owner@acme.example.com' WHERE id = 1").run();
    const { to } = alerts.alertRecipients(1);
    assert.ok(!to.includes('owner@acme.example.com'));
  });

  // ------------------------------------------------------------ robustness ---

  test('an event with no account is dropped rather than recorded against nobody', async () => {
    const out = await alerts.recordCeilingHit({ tenantId: NaN, ceiling: 20 });
    assert.equal(out.recorded, false);
    assert.equal(hits().length, 0);
  });

  test('recordCeilingHit never throws, because it runs on the AMI event loop', async () => {
    // An exception here takes down the handling of every other AMI event on
    // the connection -- registrations included. A failed alert must not cost
    // the portal its view of which handsets are up.
    //
    // Malformed arguments alone do not reach the catch -- they coerce to
    // harmless values and the insert succeeds -- so this breaks the thing the
    // function actually depends on. Removing the try/catch has to fail a
    // test, or the guarantee is only a comment.
    for (const bad of [{}, { tenantId: 'abc' }, { tenantId: 1, ceiling: 'x', dialled: null }]) {
      await assert.doesNotReject(() => alerts.recordCeilingHit(bad));
    }

    const ddl = db
      .prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='outbound_ceiling_hits'`)
      .get().sql;
    db.prepare('DROP TABLE outbound_ceiling_hits').run();
    try {
      const out = await alerts.recordCeilingHit({ tenantId: 1, ceiling: 20, dialled: '+15551234567' });
      assert.equal(out.recorded, false);
      assert.ok(out.error, 'the failure was swallowed without a reason');
    } finally {
      db.prepare(ddl).run();
    }
  });

  test('the window summary is what the portal screen reads', async () => {
    for (let i = 0; i < 3; i++) await hit();
    const window = alerts.recentHits(1, 60);
    assert.equal(window.hits, 3);
    assert.equal(window.numbers[0].n, 3);
  });
});
