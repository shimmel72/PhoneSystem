import { after, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sameNumbers } from './helpers/same-numbers.js';

/**
 * The daily limit on every call an account makes outside: what is counted and
 * at what price, where the figure comes from, who is told, and when it stops
 * anybody. spend-guard-switch.test.js makes the calls; toll-guard.test.js has
 * the addresses it is set at, and who may.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spend-guard-'));
const outbox = path.join(dir, 'outbox');
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'rec'), MAIL_DRIVER: 'file', MAIL_OUTBOX: outbox, ALERT_EMAIL: 'alerts@platform.example',
  AUTO_APPLY: 'off', ASTERISK_SOUNDS_DIR: path.join(dir, 'no-sounds'),
});
for (const name of ['SPEND_AUTO_BLOCK', 'SPEND_DAILY_LIMIT_DOLLARS', 'SPEND_DAILY_LIMIT_MINUTES', 'TOLL_ALERT_PERCENT', 'OUTBOUND_DIAL_FORMAT']) delete process.env[name];

const { db, migrate } = await import('../src/db/index.js');
const guard = await import('../src/services/spend-guard.js');
const { usageToday } = await import('../src/services/toll-guard.js');
const { renderDialplan, renderFromPstn, renderOutbound, renderPjsipConf } = await import('../src/services/asterisk.js');
const { rerateTenant, wholesaleDeck } = await import('../src/services/rating.js');
const { setPlatformSetting } = await import('../src/lib/platform-settings.js');
const { dialRefusal } = await import('../src/lib/dial-permissions.js');
const { callbackState, callbackNumbers } = await import('../src/services/e911.js');

migrate();
sameNumbers(db, { accounts: [1, 11] });
db.prepare("UPDATE resellers SET support_email = 'support@r1.example'").run();
const rate = db.prepare('INSERT INTO rates (deck_id, prefix, millicents_per_min, increment_sec) VALUES (?, ?, ?, 60)');
for (const [prefix, price] of [['1', 1000], ['61', 9000], ['44', 5000], ['1876', 30000]]) rate.run(wholesaleDeck().id, prefix, price);
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const account = (t = 1) => db.prepare('SELECT * FROM tenants WHERE id = ?').get(t);
let n = 0;
const call = ({ t = 1, at = "datetime('now')", to = '+12125550123', minutes = 1, cents = 1, direction = 'outbound', how = 'ANSWERED', sent = '', leg = 0 } = {}) =>
  db.prepare(`INSERT INTO cdrs (tenant_id, uniqueid, calldate, src, dst, direction, disposition, billsec, cost_cents, sent_out, sent_out_cents) VALUES (?, ?, ${at}, '1001', ?, ?, ?, ?, ?, ?, ?)`)
    .run(t, `c-${n++}`, to, direction, how, minutes * 60, cents, sent, leg);
const mails = () => (fs.existsSync(outbox) ? fs.readdirSync(outbox).map((f) => fs.readFileSync(path.join(outbox, f), 'utf8')) : []);
const settle = () => new Promise((r) => setTimeout(r, 100));

beforeEach(() => {
  for (const table of ['cdrs', 'toll_alerts', 'audit_log']) db.prepare(`DELETE FROM ${table}`).run();
  db.prepare("UPDATE tenants SET timezone = 'UTC', spend_limit_cents = NULL, spend_limit_minutes = NULL, spend_auto_block = NULL, spend_blocked_at = NULL, spend_unblocked_on = ''").run();
  for (const key of ['spend_limit_dollars', 'spend_limit_minutes', 'spend_auto_block']) setPlatformSetting(key, '', 'test');
  fs.rmSync(outbox, { recursive: true, force: true });
  guard.forgetStartingFigure();
});

describe('what counts', () => {
  test('an outside number does; an extension, a public service and a toll-free number do not', () => {
    for (const to of ['+12125550123', '12125550123', '2125550123', '+442071234567', '011442071234567', '+18765551212', '5551234', '+12125550123;ext=1']) assert.equal(guard.countsAsOutside(to), true, to);
    for (const to of ['1001', '911', '+911', '+1911', '933', '988', '+1988', '711', '211', '9911', '*97', '8005550123', '18885550123', '+18335550123', 's', 'intl', 'spend', '', null]) assert.equal(guard.countsAsOutside(to), false, String(to));
  });

  test('the calls that got through today, in the account’s own day, and the callers it sent on outside', () => {
    call({ minutes: 3, cents: 4 });
    call({ to: '+13035551000', direction: 'inbound', minutes: 2, cents: 0, sent: '+12125550111', leg: 5 });
    call({ to: '+12125550199', minutes: 0, how: 'FAILED', cents: 0 }); // refused, or nobody took it
    call({ to: '1002', direction: 'internal', minutes: 60, cents: 0 });
    call({ to: '+13035551000', direction: 'inbound', minutes: 60, cents: 0 });
    call({ to: '+18005550123', minutes: 60, cents: 0 });
    call({ t: 11, minutes: 500, cents: 500 });
    call({ at: "datetime('now', '-26 hours')", minutes: 90 });
    const { calls, sent_on, minutes, cost_cents } = guard.totalToday(account());
    assert.deepEqual({ calls, sent_on, minutes, cost_cents }, { calls: 2, sent_on: 1, minutes: 5, cost_cents: 9 });
    // Half past four in the morning in London is still yesterday in New York.
    const at = new Date('2026-07-10T03:30:00Z');
    db.prepare('DELETE FROM cdrs').run();
    call({ at: "'2026-07-10 02:00:00'", minutes: 7 });
    db.prepare("UPDATE tenants SET timezone = 'America/New_York' WHERE id = 1").run();
    assert.deepEqual([guard.totalToday(account(), at).day, guard.totalToday(account(), at).minutes], ['2026-07-09', 7]);
  });

  test('a number is priced as the number that was rung, however it was dialled', () => {
    // Columbus, Ohio, dialled as people dial it. The deck was asked for
    // "6145550123" and answered with Australia, or with nothing at all.
    call({ to: '6145550123', minutes: 10, cents: 90 });
    call({ to: '011442071234567', minutes: 2, cents: 0 });
    assert.equal(guard.totalToday(account()).cost_cents, 10 + 10);
    // The same for the limit on international calls, which never saw what 011 cost.
    call({ to: '8765551212', minutes: 1, cents: 0 });
    assert.equal(usageToday(account()).cost_cents, 10 + 30);
    // And the record, which some accounts are billed from, is as it was.
    assert.deepEqual(db.prepare('SELECT cost_cents AS c FROM cdrs ORDER BY id').all().map((r) => r.c), [90, 0, 0]);
  });

  test('re-rating an account brings the leg of a caller sent on with it', () => {
    call({ to: '+13035551000', direction: 'inbound', minutes: 2, cents: 0, sent: '+442071234567', leg: 1 });
    rerateTenant(1);
    assert.deepEqual({ ...db.prepare('SELECT cost_cents, sent_out_cents FROM cdrs').get() }, { cost_cents: 0, sent_out_cents: 10 });
  });
});

describe('the figure it starts from', () => {
  test('three times the busiest day in sixty, never under the least, without today and without a day that was over', () => {
    const least = guard.startingFigure();
    assert.deepEqual([least.limit_cents, least.limit_minutes, least.busiest.minutes], [5000, 1000, null]);
    call({ t: 11, at: "datetime('now', '-3 days')", minutes: 400, cents: 2100 });
    call({ at: "datetime('now', '-5 days')", minutes: 700, cents: 10 });
    call({ minutes: 5000, cents: 9000 }); // today
    call({ at: "datetime('now', '-70 days')", minutes: 5000, cents: 9000 });
    const stolen = db.prepare("SELECT date('now', '-9 days') AS d").get().d;
    call({ at: "datetime('now', '-9 days')", minutes: 8000, cents: 99000 });
    db.prepare("INSERT INTO toll_alerts (tenant_id, day, level) VALUES (1, ?, 'total-limit')").run(stolen);
    assert.equal(guard.startingFigure().limit_minutes, 1000, 'remembered');
    guard.forgetStartingFigure();
    const { limit_cents, limit_minutes, busiest } = guard.startingFigure();
    assert.deepEqual([limit_cents, limit_minutes, busiest.minutes.tenant_id, busiest.cost.tenant_id], [7000, 2100, 1, 11]);
  });

  test('a value in the settings file comes before one saved in the portal, and a typo in it is not one', () => {
    setPlatformSetting('spend_limit_minutes', '300', 'test');
    setPlatformSetting('spend_auto_block', 'on', 'test');
    const at = (env) => guard.platformTotal(env);
    assert.deepEqual([at({}).limit_minutes, at({}).auto_block, at({}).chosen], [300, true, { cents: false, minutes: true }]);
    assert.deepEqual([at({ SPEND_DAILY_LIMIT_MINUTES: '40', SPEND_AUTO_BLOCK: 'off' }).limit_minutes, at({ SPEND_AUTO_BLOCK: 'off' }).auto_block], [40, false]);
    assert.deepEqual([at({ SPEND_DAILY_LIMIT_MINUTES: 'lots', SPEND_AUTO_BLOCK: 'maybe' }).limit_minutes, at({ SPEND_AUTO_BLOCK: 'maybe' }).auto_block], [300, true]);
  });
});

describe('past the limit', () => {
  test('as it comes, it emails the provider once at each step and stops nobody', async () => {
    call({ minutes: 850 });
    assert.deepEqual([(await guard.checkTotalUsage(1)).level, mails().length], ['total-threshold', 1]);
    await guard.checkTotalUsage(1);
    assert.equal(mails().length, 1);
    call({ minutes: 850 });
    const over = await guard.checkTotalUsage(1);
    assert.deepEqual([over.level, over.blocked, mails().length], ['total-limit', false, 2]);
    await guard.checkTotalUsage(1);
    await settle();
    assert.equal(mails().length, 2);
    const said = mails().find((m) => /past its daily limit/i.test(m));
    for (const words of [/support@r1\.example/, /alerts@platform\.example/, /Nothing has been stopped/, /starting figure/]) assert.match(said.replace(/=\r?\n/g, ''), words);
    assert.ok(mails().every((m) => !m.includes('boss@')), 'the customer was written to');
    assert.equal(account().spend_blocked_at, null);
  });

  test('blocking turned on does nothing at a figure nobody chose', async () => {
    setPlatformSetting('spend_auto_block', 'on', 'test');
    call({ minutes: 5000 });
    assert.equal((await guard.checkTotalUsage(1)).blocked, false);
    // Nor for passing the one nobody chose while under the one somebody did.
    db.prepare('UPDATE tenants SET spend_limit_cents = 100000 WHERE id = 1').run();
    assert.equal((await guard.checkTotalUsage(1)).blocked, false);
    assert.equal(account().spend_blocked_at, null);
  });

  test('at one that was chosen it stops the account, tells both sides, and the account is not told the cost', async () => {
    db.prepare('UPDATE tenants SET spend_limit_minutes = 60, spend_auto_block = 1 WHERE id = 1').run();
    call({ minutes: 61, cents: 1234 });
    call({ t: 11, minutes: 61, cents: 1234 });
    assert.equal((await guard.checkTotalUsage(1)).blocked, true);
    assert.equal((await guard.checkTotalUsage(11)).blocked, false);
    await settle();
    assert.ok(account().spend_blocked_at && !account(11).spend_blocked_at);
    assert.equal(db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'outside_calls.blocked' AND tenant_id = 1").get().n, 1);
    const theirs = mails().filter((m) => m.includes('boss@same-1.example.com'));
    assert.equal(theirs.length, 1);
    assert.match(theirs[0], /911, 933, 988 and 711 still connect/);
    assert.doesNotMatch(theirs[0], /12\.34|\$/);
    assert.equal(mails().filter((m) => m.includes('support@r1.example') && m.includes('12.34')).length, 1);
    // Every call that ends after that finds it done.
    await guard.checkTotalUsage(1);
    await settle();
    assert.equal(mails().length, 2);
    // A fax does not go through the switch, so it is asked here.
    assert.deepEqual(['+12125550123', '+18005550123'].map((to) => dialRefusal(account(), to)), ['spend', null]);
    // Let go on for the day.
    db.prepare('UPDATE tenants SET spend_blocked_at = NULL, spend_unblocked_on = ? WHERE id = 1').run(guard.totalToday(account()).day);
    assert.equal((await guard.checkTotalUsage(1)).blocked, false);
  });

  test('a limit of nought is none, and an account that is not there is nobody', async () => {
    setPlatformSetting('spend_limit_minutes', '1', 'test');
    setPlatformSetting('spend_auto_block', 'on', 'test');
    db.prepare('UPDATE tenants SET spend_limit_minutes = 0, spend_limit_cents = 0 WHERE id = 1').run();
    call({ minutes: 9000, cents: 90000 });
    assert.equal((await guard.checkTotalUsage(1)).level, null);
    assert.deepEqual(await guard.checkTotalUsage(999), { checked: false });
  });
});

describe('the files the switch is given', () => {
  const files = () => Object.fromEntries([1, 11].flatMap((t) => [[`plan ${t}`, renderDialplan(t)], [`phones ${t}`, renderPjsipConf(t)]]).concat([['out', renderOutbound()], ['in', renderFromPstn()]])
    .map(([name, text]) => [name, text.split('\n').filter((l) => !/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(l))]));

  test('stopping one account changes its own outbound rules and its forwards, and no line about 911, 933, 988 or 711', () => {
    db.prepare('UPDATE tenants SET spend_limit_minutes = 5, spend_auto_block = 1 WHERE id = 1').run();
    const before = files();
    db.prepare("UPDATE tenants SET spend_blocked_at = datetime('now') WHERE id = 1").run();
    const now = files();
    for (const name of ['plan 11', 'phones 1', 'phones 11', 'in']) assert.deepEqual(now[name], before[name], name);
    const sectionOf = (lines, title) => lines.join('\n').split(/^(?=\[)/m).find((s) => s.startsWith(title));
    assert.equal(sectionOf(now.out, '[outbound-tenant-11]'), sectionOf(before.out, '[outbound-tenant-11]'));
    assert.match(sectionOf(now.out, '[outbound-tenant-1]'), /\?spend,1\)/);
    // The whole body of each never-checked number, from both files.
    const bodies = (lines) => lines.join('\n').split(/^(?=exten =>|\[)/m).filter((b) => /^exten => (\+1?|9)?(911|933|988|711),/.test(b));
    for (const name of ['plan 1', 'out']) {
      assert.ok(bodies(now[name]).length >= 8, name);
      assert.deepEqual(bodies(now[name]), bodies(before[name]), name);
    }
  });

  test('a line that is only an outside number takes a message, and the number 911 is shown does not change', () => {
    const add = (table, row) => Number(db.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row)).lastInsertRowid);
    const line = add('extensions', { tenant_id: 1, number: '1190', display_name: 'Owner', assigned_type: 'external', assigned_value: '+12125550190' });
    add('voicemail_boxes', { tenant_id: 1, extension_id: line, mailbox: '1190', name: 'Owner', pin: '80515', status: 'active' });
    add('dids', { reseller_id: 1, tenant_id: 1, e164: '+12165559190', destination_type: 'extension', destination_id: line });
    db.prepare("UPDATE tenants SET default_outbound_cid = '+12165559190' WHERE id = 1").run();
    const block = () => /^exten => 1190,1,[\s\S]*?(?=^exten =>)/m.exec(renderDialplan(1))[0];
    const about911 = () => files()['plan 1'].filter((l) => /e911|933|988|711|CALLERID/i.test(l));
    const sees = () => callbackState(account(), null, null, { numbers: callbackNumbers(1) });
    const [was, seen] = [about911(), sees()];
    assert.match(block(), /Goto\(outbound,\+12125550190,1\)/);
    assert.equal(seen.calls_back, '+12165559190');
    assert.doesNotMatch(seen.callback_warning, /stopped/);
    for (const [field, value] of [['spend_blocked_at', '2026-12-27 00:00:00'], ['calling_restricted', 1]]) {
      db.prepare(`UPDATE tenants SET ${field} = ? WHERE id = 1`).run(value);
      assert.match(block(), /VoiceMail\(1190@tenant-1,u\)/, field);
      assert.doesNotMatch(block(), /Goto\(outbound/, field);
      assert.equal(sees().calls_back, seen.calls_back, field);
      assert.match(sees().callback_warning, /outside numbers are stopped/, field);
      if (field === 'spend_blocked_at') assert.deepEqual(about911(), was);
      db.prepare(`UPDATE tenants SET ${field} = ? WHERE id = 1`).run(field === 'calling_restricted' ? 0 : null);
    }
    // One that leads to a toll-free number goes on as it was.
    db.prepare("UPDATE extensions SET assigned_value = '+18005550190' WHERE id = ?").run(line);
    db.prepare("UPDATE tenants SET spend_blocked_at = '2026-12-27 00:00:00' WHERE id = 1").run();
    assert.match(block(), /Goto\(outbound,\+18005550190,1\)/);
    // So does one that leads to 911 or another public service. The form refuses
    // those, so this is a row from somewhere else; [outbound] connects them
    // whatever the account owes, and a mailbox must not take the call instead.
    const outside = () => /^\[outbound-tenant-1\][\s\S]*?(?=^\[)/m.exec(renderOutbound())[0];
    for (const field of ['spend_blocked_at', 'calling_restricted']) {
      db.prepare("UPDATE tenants SET spend_blocked_at = NULL, calling_restricted = 0 WHERE id = 1").run();
      db.prepare(`UPDATE tenants SET ${field} = ? WHERE id = 1`).run(field === 'calling_restricted' ? 1 : '2026-12-27 00:00:00');
      for (const number of ['911', '+911', '+1911', '933', '988', '+1988', '711', '211', '311', '511', '811']) {
        db.prepare('UPDATE extensions SET assigned_value = ? WHERE id = ?').run(number, line);
        assert.ok(block().includes(`Goto(outbound,${number},1)`), `${field} ${number}`);
        assert.doesNotMatch(block(), /VoiceMail\(/, `${field} ${number}`);
        assert.ok(outside().includes(`\nexten => ${number},1,`), `${field}: nothing takes ${number}`);
      }
      for (const number of ['1911', '411', '+211', '+12125550190']) {
        db.prepare('UPDATE extensions SET assigned_value = ? WHERE id = ?').run(number, line);
        assert.match(block(), /VoiceMail\(1190@tenant-1,u\)/, `${field} ${number}`);
      }
    }
    db.prepare('UPDATE tenants SET calling_restricted = 0 WHERE id = 1').run();
  });
});
