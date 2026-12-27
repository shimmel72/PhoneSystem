import { after, afterEach, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sameNumbers, slugOf } from './helpers/same-numbers.js';
import { AMI_SECRET, NO_SWITCH, startSwitch, until } from './helpers/real-switch.js';
import { sdp, sipHandset } from './helpers/sip-handset.js';

/**
 * What an account is charged for its AI receptionist: the time a caller talked
 * to it, and not the menu they sat in first, a queue afterwards, or an agent
 * that was busy.
 *
 * On a real switch, because the figure that was wrong was the switch's own. Its
 * record of a call starts when the account answers, and it says so for a leg
 * that was refused as readily as for one that talked.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-'));
const records = path.join(dir, 'log', 'cdr-custom', 'phonesystem.csv');
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'spool', 'voicemail'),
  FAX_DIR: path.join(dir, 'fax'), CDR_BACKFILL_FILE: records, MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'outbox'), AUTO_APPLY: 'off',
  ASTERISK_SOUNDS_DIR: path.join(dir, 'no-sounds'), AI_PROVIDER: 'sip', AI_SIP_HOST: '127.0.0.9', AI_ASSISTANT_ID: 'bot',
});
for (const name of ['AMI_HOST', 'SWITCH_TIMEZONE', 'AI_SIP_USERNAME']) delete process.env[name];

const { db, migrate } = await import('../src/db/index.js');
const render = await import('../src/services/asterisk.js');
const { renderQueuesConf } = await import('../src/services/queue-config.js');
const { usageFor } = await import('../src/services/account-billing.js');
const usage = await import('../src/services/ai-usage.js');

const [OURS, NEXT] = [1, 11];
const ACCOUNTS = [OURS, NEXT];
migrate();
fs.mkdirSync(path.dirname(records), { recursive: true });
sameNumbers(db, { accounts: ACCOUNTS });
for (const table of ['business_hours', 'holidays', 'schedule_hours', 'schedule_holidays', 'recording_settings', 'call_blocks', 'spam_settings']) db.prepare(`DELETE FROM ${table}`).run();
const put = (table, row) => Number(db.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row)).lastInsertRowid);
for (const t of ACCOUNTS) {
  // A key at the menu for the receptionist, so that a caller waits before they reach it.
  const bot = db.prepare("SELECT id FROM ai_receptionists WHERE tenant_id = ? AND number = '740'").get(t).id;
  const menu = db.prepare("SELECT * FROM ivrs WHERE tenant_id = ? AND number = '700'").get(t);
  db.prepare('UPDATE ivrs SET options = ? WHERE id = ?').run(JSON.stringify([{ digit: '4', label: 'Robot', dest_type: 'ai_receptionist', dest_id: bot }]), menu.id);
  // Its option is one phone, which answers.
  const id = db.prepare("SELECT id FROM extensions WHERE tenant_id = ? AND number = '1003'").get(t).id;
  db.prepare('UPDATE ai_receptionists SET options = ? WHERE id = ?').run(JSON.stringify([{ intent: 'sales', digit: '1', label: 'Sales', dest_type: 'extension', dest_id: id }]), bot);
}
const plan = put('plans', { name: 'Metered', usage_billed: 1, ai_minute_cents: 10 });
db.prepare('UPDATE tenants SET plan_id = ? WHERE id = ?').run(plan, OURS);

const events = (t = OURS) => db.prepare("SELECT * FROM usage_events WHERE tenant_id = ? AND kind = 'ai_receptionist' ORDER BY id").all(t);
const clear = () => {
  db.exec('DELETE FROM usage_events; DELETE FROM cdrs');
  fs.rmSync(records, { force: true }); // or the calls before this are read back out of it
};

after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('receptionist minutes, on a real switch', { skip: NO_SWITCH }, () => {
  let pbx;
  let portal;
  let agent;
  let phone;
  let colleague;
  let answering = true;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const quiet = () => until('the calls to end', () => !pbx.cli('core show channels concise').trim());
  const connect = async () => {
    portal = new render.AmiDriver({ host: '127.0.0.1', port: pbx.amiPort, username: 'portal', password: AMI_SECRET });
    await portal.ready;
  };
  const plans = (edit = (text) => text) => edit([...ACCOUNTS.map((t) => render.renderDialplan(t)), render.renderOutbound(), render.renderFromPstn()].join('\n'));
  const notes = () => pbx.cli('database show ai-leg').split('\n').filter((l) => l.startsWith('/ai-leg/'));
  /** Rings the menu, waits in it, and asks for the receptionist. */
  const viaMenu = async (seconds = 4) => {
    const { status, call } = await phone.dial('700');
    assert.equal(status, 200);
    await wait(seconds * 1000);
    await call.press('4');
    return call;
  };
  const reached = (n) => until('the agent to be rung', () => agent.invites.length > n, 8_000);
  const filed = () => until('the call record', () => db.prepare("SELECT * FROM cdrs WHERE channel LIKE 'PJSIP/same-1-p1002%' ORDER BY id").all().length, 8_000);

  before(async () => {
    agent = await sipHandset({ port: 0, address: '127.0.0.9', user: 'bot', reply: () => (answering ? { status: 200, reason: 'OK', body: sdp('127.0.0.9') } : { status: 486, reason: 'Busy Here' }) });
    pbx = await startSwitch({
      dir,
      write: (file, { transport }) => {
        file('pjsip.conf', [transport, ...ACCOUNTS.map((t) => render.renderPjsipConf(t)), render.renderTrunks()].join('\n')
          .replaceAll('transport-wss', 'transport-udp').replace('contact=sip:127.0.0.9', `contact=sip:127.0.0.9:${agent.port}`));
        file('extensions.conf', plans());
        file('features.conf', render.renderFeatures());
        file('queues.conf', renderQueuesConf());
        file('voicemail.conf', render.renderVoicemailConf());
        for (const name of ['cdr.conf', 'cdr_manager.conf', 'cdr_custom.conf']) file(name, fs.readFileSync(path.join(import.meta.dirname, '../../deploy/asterisk', name), 'utf8'));
      },
    });
    agent.serve(pbx.port);
    const reply = () => ({ status: 200, reason: 'OK', body: sdp('127.0.0.1') });
    phone = await pbx.phone({ user: 'same-1-p1002', password: 'scratch-Secret-1', domain: 'same-1.example.com' });
    colleague = await pbx.phone({ user: 'same-1-p1003', password: 'scratch-Secret-1', domain: 'same-1.example.com', reply });
    await connect();
  });
  afterEach(async () => {
    pbx.cli('channel request hangup all');
    await quiet();
    await wait(300);
    clear();
    answering = true;
  });
  after(async () => {
    portal?.client.close();
    agent?.close();
    await pbx?.stop();
  });

  test('a caller who sat in a menu is charged for the conversation and not for the menu', async () => {
    const n = agent.invites.length;
    const call = await viaMenu();
    await reached(n);
    await wait(3_000);
    await call.bye();
    await quiet();
    await filed();
    await until('the conversation', () => events().some((e) => e.ref.startsWith('ai:')), 5_000);
    const [one, ...more] = events();
    assert.deepEqual(more, [], 'the record of the call is not charged as well');
    assert.ok(one.seconds >= 2 && one.seconds <= 4, `${one.seconds} seconds charged for three`);
    const record = db.prepare("SELECT max(billsec) AS s FROM cdrs WHERE tenant_id = ?").get(OURS);
    assert.ok(record.s >= 7, `the record says ${record.s}, and that is what used to be charged`);
    assert.equal(one.call_id, db.prepare("SELECT uniqueid FROM cdrs WHERE channel LIKE '%p1002%' ORDER BY id").get().uniqueid);
    assert.ok(Math.abs(Date.parse(`${one.occurred_at.replace(' ', 'T')}Z`) - Date.now()) < 60_000, one.occurred_at);
    assert.deepEqual(events(NEXT), []);
    // Dealt with, so the switch need not keep it.
    await until('the note to go', () => notes().length === 0, 3_000);
    const next = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const { lines } = usageFor(db.prepare('SELECT * FROM tenants WHERE id = ?').get(OURS), next);
    assert.deepEqual(lines.filter((l) => /receptionist/.test(l.description)).map((l) => [l.quantity, l.unit_cents]), [[1, 10]]);
  });

  test('a receptionist that is busy costs nothing', async () => {
    answering = false;
    const n = agent.invites.length;
    const call = await viaMenu();
    await reached(n);
    await wait(1_500);
    if (!call.ended) await call.bye();
    await quiet();
    await filed();
    await wait(500);
    assert.deepEqual(events(), []);
    assert.deepEqual(notes(), []);
  });

  test('a caller it puts through is charged up to that moment, and still gets there', async () => {
    const n = agent.invites.length;
    const call = await viaMenu(2);
    await reached(n);
    await wait(2_000);
    await agent.on(agent.invites.at(-1)).transfer('sales');
    await until('the colleague to answer', () => /p1003/.test(pbx.cli('core show channels concise')), 5_000);
    // On the phone with the colleague, and the conversation is filed already.
    await until('the conversation', () => events().length, 3_000);
    await wait(3_000);
    await call.bye();
    await quiet();
    await wait(800);
    assert.equal(events().length, 1);
    assert.ok(events()[0].seconds >= 1 && events()[0].seconds <= 3, `${events()[0].seconds} seconds charged for two`);
  });

  test('a caller who presses a key to get away from it, the same', async () => {
    const n = agent.invites.length;
    const call = await viaMenu(2);
    await reached(n);
    await wait(2_000);
    await call.press('1');
    await until('the colleague to answer', () => /p1003/.test(pbx.cli('core show channels concise')), 5_000);
    await wait(3_000);
    await call.bye();
    await quiet();
    await wait(800);
    assert.equal(events().length, 1);
    assert.ok(events()[0].seconds >= 1 && events()[0].seconds <= 4, `${events()[0].seconds} seconds`);
  });

  // The caller's own record names the agent too then, under a call the leg has
  // never heard of, and everything after the transfer was charged twice.
  test('a caller a colleague brings to it is charged once, for the whole of its conversation', async () => {
    const [n, rung] = [agent.invites.length, colleague.invites.length];
    const { call } = await phone.dial('1003');
    await until('the colleague to be rung', () => colleague.invites.length > rung);
    const { status, call: second } = await colleague.dial('740');
    assert.equal(status, 200);
    await reached(n);
    await wait(3_000);
    assert.equal(await colleague.on(colleague.invites.at(-1)).handTo(second), 202);
    await wait(5_000);
    assert.equal(call.ended, false, 'the caller is talking to the receptionist');
    await call.bye();
    await quiet();
    await until('the caller’s record that names the agent', () => fs.existsSync(records) && fs.readFileSync(records, 'utf8').split('\n').some((l) => /"PJSIP\/same-1-p1002-[^"]*","PJSIP\/ai-agent-/.test(l)), 5_000);
    await wait(800);
    assert.deepEqual(events().map((e) => e.ref.slice(0, 3)), ['ai:'], JSON.stringify(events()));
    assert.ok(events()[0].seconds >= 7 && events()[0].seconds <= 10, `${events()[0].seconds} seconds charged for eight`);
  });

  test('a conversation while the portal was down is found when it is back, and counted once', async () => {
    portal.client.close();
    const n = agent.invites.length;
    const call = await viaMenu();
    await reached(n);
    await wait(2_000);
    await call.bye();
    await quiet();
    await wait(500);
    assert.equal(notes().length, 1);
    assert.deepEqual(events(), []);
    await connect();
    // The missed record is read back too, and must not be charged beside it.
    await filed();
    await wait(500);
    assert.deepEqual(events().map((e) => e.ref.slice(0, 3)), ['ai:']);
    assert.ok(events()[0].seconds <= 3, `${events()[0].seconds} seconds charged for two`);
    await until('the note to go', () => notes().length === 0, 3_000);
  });

  test('a dialplan from before this still charges from the record, and not for a busy one', async () => {
    pbx.put('extensions.conf', plans((text) => text.replace(/^.*hangup_handler_push\)=ai-done.*\n/gm, '').replace(/^.*__AI_CALL.*\n/gm, '')));
    pbx.cli('dialplan reload');
    let n = agent.invites.length;
    let call = await viaMenu(2);
    await reached(n);
    await wait(1_000);
    await call.bye();
    await quiet();
    await until('the charge', () => events().length, 5_000);
    assert.match(events()[0].ref, /^cdr:/);
    clear();
    answering = false;
    n = agent.invites.length;
    call = await viaMenu(2);
    await reached(n);
    await wait(1_000);
    if (!call.ended) await call.bye();
    await quiet();
    await filed();
    await wait(300);
    assert.deepEqual(events(), []);
  });

  test('and the switch could read every line it was given', () => {
    const wrong = /Malformed input|regular expression|No such label|No closing parenthesis|Error in extension logic|trailing parenthesis|Function .* not registered/;
    assert.deepEqual(pbx.log().split('\n').filter((l) => wrong.test(l)), []);
  });
});

describe('which of the two figures counts', () => {
  const record = (cdrId, callId, more = {}) => usage.chargeFromRecord({ tenantId: OURS, cdrId, callId, answered: true, seconds: 19, at: '2027-03-01 10:00:00', ...more });
  const leg = (id, call, more = {}) => usage.recordLeg({ tenantId: OURS, id, call, from: 1_800_000_000, to: 1_800_000_010, ...more });

  test('the conversation, whichever is told first', () => {
    clear();
    record(1, 'c.1');
    leg('a.1', 'c.1');
    leg('a.2', 'c.2');
    record(2, 'c.2');
    assert.deepEqual(events().map((e) => [e.ref, e.seconds]), [['ai:a.1', 10], ['ai:a.2', 10]]);
    // Told again, by the note as well as the event.
    assert.equal(leg('a.1', 'c.1'), true);
    assert.equal(events().length, 2);
  });

  test('a record under another call that names the agent’s channel is the same conversation, whichever is told first', () => {
    const channel = 'PJSIP/ai-agent-00000007';
    clear();
    const at = '2027-01-15 08:00:03'; // three seconds into the leg
    record(5, 'c.caller', { channel, at });
    leg('a.10', 'c.colleague', { channel });
    record(6, 'c.other', { channel, at });
    assert.deepEqual(events().map((e) => e.ref), ['ai:a.10']);
    // The switch was restarted and counts its channels from the start, or it is somebody else's.
    record(7, 'c.days', { channel, at: '2027-01-18 08:00:00' });
    record(8, 'c.next', { channel, at, tenantId: NEXT });
    assert.deepEqual([...events(), ...events(NEXT)].map((e) => e.ref), ['ai:a.10', 'cdr:7', 'cdr:8']);
    // Two parts of one conversation on a dialplan from before the leg spoke are both charged, as they were.
    clear();
    record(9, 'c.colleague', { channel, at });
    record(10, 'c.caller', { channel, at });
    assert.deepEqual(events().map((e) => e.ref), ['cdr:9', 'cdr:10']);
  });

  test('a note the switch wrote before it named the channel is still read', async () => {
    clear();
    const gone = [];
    const driver = { aiLegs: async () => [{ key: 'a.11', value: `${OURS}:c.11:1800000000:1800000010` }, { key: 'a.12', value: `${OURS}:c.12:1800000000:1800000010:PJSIP/ai-agent-00000009` }], forgetAiLeg: async (key) => gone.push(key) };
    assert.equal(await usage.collectAiLegs(driver), 2);
    assert.deepEqual(events().map((e) => [e.ref, e.seconds, e.channel]), [['ai:a.11', 10, ''], ['ai:a.12', 10, 'PJSIP/ai-agent-00000009']]);
    assert.deepEqual(gone, ['a.11', 'a.12']);
  });

  test('the same call number on another account is another call', () => {
    clear();
    record(3, 'c.3', { tenantId: NEXT });
    leg('a.3', 'c.3');
    assert.equal(events(NEXT).length, 1);
    assert.equal(events(OURS).length, 1);
  });

  test('a customer who has been billed for a call from its record is not billed for it again', () => {
    clear();
    record(4, 'c.4');
    const made = db.prepare("INSERT INTO invoices (reseller_id, tenant_id, number, period_start, period_end, due_date, status) VALUES (1, ?, 'T-1', '2027-03-01', '2027-04-01', '2027-03-15', 'open')").run(OURS).lastInsertRowid;
    db.prepare("INSERT INTO invoice_usage (invoice_id, kind, ref, seconds, amount_cents) VALUES (?, 'ai_receptionist', ?, 19, 3.2)").run(made, `usage:${events()[0].id}`);
    assert.equal(leg('a.4', 'c.4'), true);
    assert.deepEqual(events().map((e) => e.ref), ['cdr:4']);
    const told = () => usage.billedFromRecords().map((b) => [b.id, b.invoices, b.seconds, b.cents, b.never_answered]);
    assert.deepEqual(told(), [[OURS, 1, 19, 3.2, 0]]);
    put('cdrs', { id: 4, tenant_id: OURS, uniqueid: 'c.4', calldate: '2027-03-01 10:00:00', src: '1', dst: '2', disposition: 'BUSY' });
    assert.deepEqual(told(), [[OURS, 1, 19, 3.2, 3.2]]);
    db.prepare("UPDATE invoices SET status = 'void' WHERE id = ?").run(made);
    assert.deepEqual(told(), []);
  });

  test('nothing for an account that is gone, a clock that went backwards, or a day-long conversation', () => {
    clear();
    assert.equal(leg('a.5', '', { tenantId: 999 }), true);
    assert.equal(leg('a.6', '', { to: 1_799_999_990 }), true);
    assert.equal(leg('a.7', '', { to: 1_800_200_000 }), true);
    assert.deepEqual(db.prepare('SELECT * FROM usage_events').all(), []);
  });

  test('on the update, a call it never answered is dropped, unless it is on a bill', () => {
    clear();
    const cdr = (disposition) => put('cdrs', { tenant_id: OURS, uniqueid: 'x', calldate: '2027-03-01 10:00:00', src: '1', dst: '2', disposition });
    const ids = ['ANSWERED', 'BUSY', 'NO ANSWER'].map(cdr);
    for (const id of ids) put('usage_events', { tenant_id: OURS, kind: 'ai_receptionist', seconds: 9, ref: `cdr:${id}` });
    put('usage_events', { tenant_id: OURS, kind: 'transcription', seconds: 9, ref: 'voicemail:1' });
    const billed = events()[2];
    const invoice = put('invoices', { reseller_id: 1, tenant_id: OURS, number: 'T-2', period_start: '2027-03-01', period_end: '2027-04-01', due_date: '2027-03-15', status: 'paid' });
    put('invoice_usage', { invoice_id: invoice, kind: 'ai_receptionist', ref: `usage:${billed.id}`, seconds: 9, amount_cents: 1.5 });
    db.exec('DROP INDEX idx_usage_events_call; ALTER TABLE usage_events DROP COLUMN call_id');
    migrate();
    assert.deepEqual(events().map((e) => e.ref), [`cdr:${ids[0]}`, `cdr:${ids[2]}`]);
    assert.equal(db.prepare("SELECT count(*) AS n FROM usage_events WHERE kind = 'transcription'").get().n, 1);
    migrate();
    assert.equal(events().length, 2);
  });
});
