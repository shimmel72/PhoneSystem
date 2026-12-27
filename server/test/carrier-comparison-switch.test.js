import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { sameNumbers, slugOf } from './helpers/same-numbers.js';
import { AMI_SECRET, NO_SWITCH, startSwitch, until } from './helpers/real-switch.js';
import { sdp, sipHandset } from './helpers/sip-handset.js';
import { header } from '../src/lib/sip-message.js';

/**
 * The comparison with the carrier, over calls a real switch made.
 *
 * The switch writes one call down several times and in its own way: a group
 * that rang two phones, a call forwarded outside, a call transferred to a
 * mobile. The pretend carrier here keeps its own record, one for each call
 * that crossed the wire, as a real one does. The two have to come out the
 * same, or every month would be reported as wrong.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carrier-switch-'));
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'spool', 'voicemail'),
  CDR_BACKFILL_FILE: 'off', MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'outbox'), SWITCH_TIMEZONE: '', AUDIT_LOG_FILE: 'off', TELNYX_API_KEY: 'KEY',
});
for (const name of ['AMI_HOST', 'OUTBOUND_DIAL_FORMAT', 'DIAL_988_AS', 'DIAL_711_AS']) delete process.env[name];

const T = 1;
const MAIN = '+12125551001';
const records = [];
const carrier = http.createServer((req, res) => {
  const q = new URL(req.url, 'http://x').searchParams;
  const all = req.url.startsWith('/v2/detail_records')
    ? records.filter((r) => r.started_at >= q.get('filter[started_at][gte]') && r.started_at < q.get('filter[started_at][lt]')) : [];
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ data: all, meta: { total_pages: 1, total_results: all.length } }));
});
await new Promise((r) => { carrier.listen(0, '127.0.0.1', r); });
process.env.TELNYX_API_URL = `http://127.0.0.1:${carrier.address().port}/v2`;

const { db, migrate } = await import('../src/db/index.js');
const render = await import('../src/services/asterisk.js');
const { renderQueuesConf } = await import('../src/services/queue-config.js');
const c = await import('../src/services/carrier-comparison.js');
migrate();
const ids = sameNumbers(db, { accounts: [T], trunkHost: () => '127.0.0.71' })[T];
db.prepare("UPDATE trunks SET provider = 'Telnyx'").run();
for (const table of ['business_hours', 'holidays']) db.prepare(`DELETE FROM ${table}`).run();
// A number of its own for the group, and for the line that forwards outside.
const did = db.prepare("INSERT INTO dids (reseller_id,tenant_id,e164,destination_type,destination_id,status) VALUES (1,?,?,?,?,'active')");
did.run(T, '+12125552001', 'ring_group', ids.group);
did.run(T, '+12125552002', 'extension', ids.line[1008]);

after(() => { carrier.close(); fs.rmSync(dir, { recursive: true, force: true }); });

describe('on a real switch', { skip: NO_SWITCH }, () => {
  let pbx;
  let portal;
  let far;
  let outside;
  const legs = new Map();
  const uri = (m) => decodeURIComponent(m.uri.replace(/^sip:/, '').replace(/@.*/, ''));
  const quiet = () => until('the calls to end', () => pbx.cli('core show channels concise').trim() === '');
  const wait = (s) => new Promise((r) => { setTimeout(r, s * 1000); });
  const write = ({ at, from, to, direction, answered, ended }) => {
    const seconds = answered ? Math.max(1, Math.round((ended - answered) / 1000)) : 0;
    records.push({
      record_type: 'sip-trunking', direction, cli: from, cld: to, started_at: new Date(at).toISOString(), finished_at: new Date(ended).toISOString(),
      call_sec: seconds, billed_sec: Math.ceil(seconds / 60) * 60, cost: '0.0001', rate: '0.0001', currency: 'USD',
    });
  };
  /** An outside caller, whose call the carrier writes down as inbound. */
  const callIn = async (to, seconds) => {
    const at = Date.now();
    const { status, call } = await outside.dial(to);
    const answered = Date.now();
    assert.equal(status, 200, `the call to ${to}`);
    await wait(seconds);
    return { call, done: () => write({ at, from: '+13105550100', to, direction: 'inbound', answered, ended: Date.now() }) };
  };

  before(async () => {
    far = await sipHandset({
      port: 0, address: '127.0.0.71',
      reply: (m) => {
        const busy = uri(m).endsWith('5550199');
        // The switch asks again inside a call when who is on it changes.
        if (!legs.has(header(m, 'call-id'))) legs.set(header(m, 'call-id'), { at: Date.now(), from: /sip:([^@>]+)@/.exec(header(m, 'from'))[1], to: uri(m), direction: 'outbound', answered: busy ? null : Date.now() });
        return busy ? { status: 486, reason: 'Busy Here' } : { status: 200, reason: 'OK', body: sdp('127.0.0.71') };
      },
    });
    db.prepare("UPDATE trunks SET port = ? WHERE owner_type = 'tenant'").run(far.port);
    pbx = await startSwitch({
      dir,
      write: (put, { transport }) => {
        put('pjsip.conf', [transport, render.renderPjsipConf(T), render.renderTrunks()].join('\n').replaceAll('transport-wss', 'transport-udp'));
        put('extensions.conf', [render.renderDialplan(T), render.renderOutbound(), render.renderFromPstn()].join('\n').replaceAll('TrySystem(', 'NoOp('));
        put('queues.conf', renderQueuesConf());
        put('voicemail.conf', render.renderVoicemailConf());
        for (const name of ['cdr.conf', 'cdr_manager.conf']) put(name, fs.readFileSync(path.join(import.meta.dirname, '../../deploy/asterisk', name), 'utf8'));
      },
    });
    portal = new render.AmiDriver({ host: '127.0.0.1', port: pbx.amiPort, username: 'portal', password: AMI_SECRET });
    await portal.ready;
    outside = await sipHandset({ port: pbx.port, address: '127.0.0.71', user: '+13105550100' });
  });
  after(async () => {
    portal?.client.close();
    await pbx?.stop();
    far?.close();
    outside?.close();
  });

  test('every kind of call that crossed the wire pairs up, and nothing is left over', async () => {
    const answer = (name) => pbx.phone({ user: `${slugOf(T)}-${name}`, password: 'scratch-Secret-1', domain: `${slugOf(T)}.example.com`, reply: () => ({ status: 200, reason: 'OK', body: sdp('127.0.0.1') }) });
    const ignore = (name) => pbx.phone({ user: `${slugOf(T)}-${name}`, password: 'scratch-Secret-1', domain: `${slugOf(T)}.example.com`, reply: () => ({ status: 180, reason: 'Ringing' }) });
    const one = await ignore('p1001');
    const two = await answer('p1002');

    // Out, answered and busy, dialled three ways.
    for (const dialled of ['3105550111', '13105550112', '+13105550113']) {
      const { status, call } = await two.dial(dialled);
      assert.equal(status, 200, dialled);
      await wait(1.2);
      await call.bye();
      await quiet();
    }
    const engaged = await two.dial('3105550199');
    await until('the busy number to be rung', () => [...legs.values()].some((l) => /5550199$/.test(l.to)));
    if (engaged.call && !engaged.call.ended) await engaged.call.bye();
    await quiet();
    // In, to a group that rings two phones and is answered by one.
    let k = await callIn('+12125552001', 1.5);
    await k.call.bye();
    k.done();
    await quiet();
    // In, to a line that forwards to a mobile: two calls at the carrier.
    k = await callIn('+12125552002', 1.5);
    await k.call.bye();
    k.done();
    await quiet();
    // In, and passed on to a mobile by whoever answered.
    db.prepare("UPDATE dids SET destination_type = 'extension', destination_id = ? WHERE e164 = ?").run(ids.line[1002], '+12125552001');
    pbx.put('extensions.conf', [render.renderDialplan(T), render.renderOutbound(), render.renderFromPstn()].join('\n').replaceAll('TrySystem(', 'NoOp('));
    pbx.cli('dialplan reload');
    const { status, call } = await two.dial('3105550114');
    assert.equal(status, 200);
    // Answered is not yet joined, and only a joined call can be transferred.
    await until('the call to be joined', () => pbx.cli('core show channels concise').split('\n').some((l) => l.startsWith(`PJSIP/${slugOf(T)}-p1002-`) && l.split('!').at(-2)));
    assert.ok([200, 202].includes(await call.transfer('3105550115')), 'the transfer was refused');
    await until('the transfer to reach the carrier', () => [...legs.values()].some((l) => /5550115$/.test(l.to)));
    await wait(1.2);
    assert.equal(one.rung.length > 0, true, 'the other phone in the group did not ring');
    // Whoever is left hangs up.
    for (const line of pbx.cli('core show channels concise').trim().split('\n')) if (line) pbx.cli(`channel request hangup ${line.split('!')[0]}`);
    await quiet();
    await wait(1);

    for (const [id, leg] of legs) write({ ...leg, ended: far.hungUp.find((h) => h.id === id)?.at ?? Date.now() });
    const rows = db.prepare("SELECT direction, src, dst, disposition, billsec FROM cdrs WHERE direction != 'internal'").all();
    const now = new Date(Date.now() + 86_400_000);
    const { report, listed } = await c.compareMonth(new Date().toISOString().slice(0, 7), { now });
    const said = `${JSON.stringify(rows, null, 1)}\n${JSON.stringify(records.map((r) => [r.direction, r.cli, r.cld, r.call_sec]), null, 1)}\n${JSON.stringify(listed, null, 1)}`;
    assert.equal(legs.size, 7, said);
    assert.deepEqual(report.findings, [], said);
    assert.equal(report.counts.matched, 9, said);
    assert.equal(report.totals.ours.calls, report.totals.carrier.calls, said);
    assert.equal(report.totals.carrier.calls, 8);
  });
});
