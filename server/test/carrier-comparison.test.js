import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { allMail } from './helpers/mail.js';

/**
 * A month of our calls held against Telnyx's.
 *
 * The stand-in for Telnyx refuses what its reference says the real one
 * refuses: a page over 50, a filter on a field these records do not have, a
 * usage report over 31 days or for a figure the options did not offer.
 */

const MONTH = '2026-11';
const NOW = new Date('2026-12-03T12:00:00Z');

let db;
let c;
let outbox;
let telnyx;
let records = [];
let requests = [];
let usage;
let trouble = [];
let short = '';

const at = (iso) => iso.replace(' ', 'T') + 'Z';
const theirs = (o) => {
  const { when, ...rest } = o;
  records.push({
    record_type: 'sip-trunking', direction: 'outbound', cli: '+12165550100', cld: '+13035550111', started_at: at(when), finished_at: at(when),
    call_sec: 60, billed_sec: 60, cost: '0.0050', rate: '0.005', currency: 'USD', ...rest,
  });
};
let uid = 0;
const ours = (o) => {
  const { when, ...rest } = o;
  uid += 1;
  const r = { tenant_id: 1, uniqueid: `u${uid}`, src: '+12165550100', dst: '3035550111', direction: 'outbound', disposition: 'ANSWERED', billsec: 60, cost_cents: 0.5, ...rest };
  db.prepare(
    `INSERT INTO cdrs (tenant_id,uniqueid,calldate,src,dst,direction,disposition,duration,billsec,cost_cents) VALUES (?,?,?,?,?,?,?,?,?,?)`,
  ).run(r.tenant_id, r.uniqueid, when, r.src, r.dst, r.direction, r.disposition, r.billsec, r.billsec, r.cost_cents);
};
const run = async (o = {}) => {
  const r = c.startComparison(MONTH, { now: NOW, ...o });
  const end = await r.done;
  return { ...end, row: c.readComparison(r.id) };
};
const keys = (r) => r.row.report.findings.map((f) => f.key);

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carrier-comparison-'));
  outbox = path.join(dir, 'outbox');
  telnyx = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const q = url.searchParams;
    requests.push(url);
    const send = (status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
    if (req.method !== 'GET' || req.headers.authorization !== 'Bearer KEY') return send(401, { errors: [{ detail: 'no' }] });
    if (trouble.length) { const t = trouble.shift(); return send(t, { errors: [{ detail: `trouble ${t}` }] }); }
    if (url.pathname === '/v2/detail_records') {
      const size = Number(q.get('page[size]') ?? 20);
      const page = Number(q.get('page[number]') ?? 1);
      if (size > 50) return send(400, { errors: [{ detail: 'page size' }] });
      for (const k of q.keys()) {
        const f = /^filter\[(\w+)\]/.exec(k)?.[1];
        if (f && !['record_type', 'started_at'].includes(f)) return send(400, { errors: [{ detail: `no field ${f}` }] });
      }
      if (q.get('filter[record_type]') !== 'sip-trunking' || q.get('sort') !== 'started_at') return send(400, { errors: [{ detail: 'bad query' }] });
      const day = q.get('filter[started_at][gte]');
      const all = records.filter((r) => r.started_at >= day && r.started_at < q.get('filter[started_at][lt]')).sort((a, b) => (a.started_at < b.started_at ? -1 : 1));
      const data = all.slice((page - 1) * size, page * size);
      return send(200, {
        data: short === day ? data.slice(1) : data,
        meta: { total_pages: Math.ceil(all.length / size), total_results: all.length, page_number: page, page_size: size },
      });
    }
    if (url.pathname === '/v2/usage_reports/options') {
      return send(200, { data: [{ product: 'sip-trunking', product_dimensions: ['date', 'currency', 'direction'], product_metrics: ['connected', 'cost', 'attempted', 'call_sec', 'completed', 'billed_sec'], record_types: null }] });
    }
    if (url.pathname === '/v2/usage_reports') {
      const span = Date.parse(q.get('end_date')) - Date.parse(q.get('start_date'));
      if (!(span > 0 && span <= 31 * 86_400_000)) return send(400, { errors: [{ detail: 'range' }] });
      const inside = records.filter((r) => r.started_at >= q.get('start_date') && r.started_at < q.get('end_date'));
      const sum = (k) => inside.reduce((n, r) => n + Number(r[k]), 0);
      return send(200, { data: [{ product: 'sip-trunking', direction: 'outbound', currency: 'USD', connected: inside.length, call_sec: sum('call_sec'), billed_sec: sum('billed_sec'), cost: usage ?? sum('cost') }], meta: { total_pages: 1 } });
    }
    return send(404, { errors: [{ detail: 'nothing here' }] });
  });
  await new Promise((r) => { telnyx.listen(0, '127.0.0.1', r); });
  Object.assign(process.env, {
    DB_PATH: path.join(dir, 'test.db'), MAIL_DRIVER: 'file', MAIL_OUTBOX: outbox, AUDIT_LOG_FILE: 'off', AUTO_APPLY: 'off',
    ALERT_EMAIL: 'ops@platform.example', PUBLIC_BASE_URL: 'https://portal.test',
    TELNYX_API_KEY: 'KEY', TELNYX_API_URL: `http://127.0.0.1:${telnyx.address().port}/v2`, CARRIER_COMPARISON_RETRY_MS: '1',
  });
  const dbmod = await import('../src/db/index.js');
  db = dbmod.db;
  dbmod.migrate();
  c = await import('../src/services/carrier-comparison.js');
  const plan = db.prepare("SELECT id FROM reseller_plans WHERE model='revshare'").get().id;
  db.prepare("INSERT INTO resellers (id,name,slug,reseller_plan_id) VALUES (1,'R','r',?)").run(plan);
  for (const [id, name] of [[1, 'Acme'], [2, 'Bistro'], [3, 'Elsewhere Ltd']]) {
    db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,timezone) VALUES (?,1,?,?,?,'UTC')").run(id, name, `t${id}`, `t${id}.x`);
  }
  const trunk = db.prepare("INSERT INTO trunks (owner_type,owner_id,name,provider,host) VALUES ('tenant',?,?,?,?)");
  trunk.run(1, 'a', 'Telnyx', 'sip.telnyx.com');
  trunk.run(2, 'b', 'Telnyx', 'sip.telnyx.com');
  trunk.run(3, 'c', 'Other', 'sip.other.example');
  for (const [t, n] of [[1, '+12165550100'], [2, '+12165550200'], [3, '+12165550300']]) {
    db.prepare("INSERT INTO dids (reseller_id,tenant_id,e164,status) VALUES (1,?,?,'active')").run(t, n);
  }
});
after(() => telnyx.close());
beforeEach(() => {
  records = []; requests = []; usage = undefined; trouble = []; short = '';
  db.exec('DELETE FROM cdrs; DELETE FROM carrier_comparisons; DELETE FROM platform_settings;');
});

describe('one number, however it is written', () => {
  test('is the same number, and an address is not one', () => {
    for (const n of ['2165550100', '12165550100', '+12165550100', '1 (216) 555-0100', 'sip:+12165550100@sip.telnyx.com']) assert.equal(c.plain(n), '12165550100', n);
    assert.equal(c.plain('011442071234567'), '442071234567');
    assert.equal(c.plain('+442071234567'), '442071234567');
    // Ten digits after a + are a whole foreign number, not a US one.
    assert.equal(c.plain('+4512345678'), '4512345678');
    for (const n of ['911', '+911', '1911', '+1911']) assert.equal(c.plain(n), '911', n);
    assert.equal(c.plain('+1933'), '933');
    for (const n of ['assistant-1234', '', null, 'anonymous', 's', 'intl']) assert.equal(c.plain(n), null, String(n));
  });
});

describe('a month that matches', () => {
  test('finds nothing, across several pages, rings and midnights', async () => {
    for (let i = 0; i < 120; i += 1) {
      const when = `2026-11-10 ${String(8 + Math.floor(i / 12)).padStart(2, '0')}:${String((i % 12) * 5).padStart(2, '0')}:00`;
      ours({ when, dst: `303555${String(1000 + i)}` });
      theirs({ when, cld: `+1303555${String(1000 + i)}` });
    }
    // One inbound call that rang three phones is three records here.
    for (const [ext, sec, disposition] of [['1', 0, 'NO ANSWER'], ['2', 0, 'NO ANSWER'], ['3', 61, 'ANSWERED']]) {
      ours({ when: '2026-11-11 10:00:00', uniqueid: 'ring', direction: 'inbound', src: '+13035550199', dst: '+12165550100', billsec: sec, disposition, cost_cents: 0, ext });
    }
    theirs({ when: '2026-11-11 10:00:01', direction: 'inbound', cli: '+13035550199', cld: '+12165550100', call_sec: 61, billed_sec: 120, cost: '0.007' });
    // Across midnight between days, and across the end of the month.
    ours({ when: '2026-11-11 23:59:59', dst: '3035550777' });
    theirs({ when: '2026-11-12 00:00:02', cld: '+13035550777' });
    ours({ when: '2026-10-31 23:59:58', dst: '3035550888' });
    theirs({ when: '2026-11-01 00:00:01', cld: '+13035550888' });
    ours({ when: '2026-12-01 00:00:01', dst: '3035550999' });
    theirs({ when: '2026-11-30 23:59:59', cld: '+13035550999' });
    // A withheld caller, and a call nobody answered, on either side.
    ours({ when: '2026-11-13 09:00:00', direction: 'inbound', src: 'anonymous', dst: '+12165550200', tenant_id: 2, cost_cents: 0 });
    theirs({ when: '2026-11-13 09:00:00', direction: 'inbound', cli: '+13035550123', cld: '+12165550200' });
    ours({ when: '2026-11-13 10:00:00', dst: '3035550001', billsec: 0, disposition: 'NO ANSWER', cost_cents: 0 });
    theirs({ when: '2026-11-14 10:00:00', cld: '+13035550002', call_sec: 0, billed_sec: 0, cost: '0' });
    // Between two colleagues, and a refusal: neither went to the carrier.
    ours({ when: '2026-11-13 11:00:00', direction: 'internal', src: '1001', dst: '1002' });
    ours({ when: '2026-11-13 11:00:00', dst: 'intl', billsec: 9 });

    const r = await run();
    assert.equal(r.status, 'done', r.error);
    assert.deepEqual(r.findings, []);
    const { report } = r.row;
    assert.equal(report.counts.matched, 125);
    assert.equal(report.totals.ours.calls, report.totals.carrier.calls);
    assert.equal(report.totals.carrier.billed, 125 * 60 + 60);
    for (const d of report.days) assert.equal(d.ours.calls, d.carrier.calls, d.day);
    assert.equal(report.numbers.find((n) => n.number === '+12165550200').account, 'Bistro');
    assert.equal(report.usage.connected, 126);
    // Three pages for the busy day, and every day asked for.
    assert.equal(requests.filter((u) => u.searchParams.get('filter[started_at][gte]') === '2026-11-10').length, 3);
  });
});

describe('what does not match', () => {
  test('each difference is named, listed with its account, and counted once', async () => {
    theirs({ when: '2026-11-05 10:00:00', cli: '+12165550200', cld: '+13035550401', call_sec: 130, billed_sec: 180, cost: '0.0150' });
    theirs({ when: '2026-11-05 11:00:00', cli: '+19995550000', cld: '+13035550402' });
    ours({ when: '2026-11-06 10:00:00', dst: '3035550403', billsec: 45 });
    ours({ when: '2026-11-07 10:00:00', dst: '3035550404', billsec: 30 });
    theirs({ when: '2026-11-07 10:00:02', cld: '+13035550404', call_sec: 300, billed_sec: 300, cost: '0.03' });
    // Nothing of an account whose trunk is somebody else's.
    ours({ when: '2026-11-08 10:00:00', tenant_id: 3, src: '+12165550300', dst: '3035550405' });
    const r = await run();
    assert.deepEqual(keys(r), ['carrier_only', 'strangers', 'ours_only', 'length']);
    assert.match(r.findings[0].text, /1 call \(3 minutes, \$0\.0[12]\) that is in no customer/);
    assert.match(r.findings[1].text, /1 call .* on 1 number not on this system/);
    const list = r.row.calls.map((x) => [x.kind, x.account, x.to_number]).sort((a, b) => (a.join() < b.join() ? -1 : 1));
    assert.deepEqual(list, [
      ['carrier_only', null, '+13035550402'], ['carrier_only', 'Bistro', '+13035550401'],
      ['length', 'Acme', '+13035550404'], ['ours_only', 'Acme', '+13035550403'],
    ]);
    assert.match(r.row.report.notes.join(' '), /Elsewhere Ltd/);
    const csv = c.comparisonCsv(r.id);
    assert.equal(csv.trim().split('\r\n').length, 5);
    assert.ok(!/Elsewhere/.test(csv));
  });

  test('a call too far apart in time is not the same call', async () => {
    ours({ when: '2026-11-05 10:00:00' });
    theirs({ when: '2026-11-05 10:05:00' });
    assert.deepEqual(keys(await run()), ['carrier_only', 'ours_only']);
  });

  test('two calls to one number a minute apart are paired the right way round', async () => {
    ours({ when: '2026-11-05 10:00:00', billsec: 0, disposition: 'BUSY', cost_cents: 0 });
    ours({ when: '2026-11-05 10:00:40', billsec: 200, cost_cents: 2 });
    theirs({ when: '2026-11-05 10:00:01', call_sec: 0, billed_sec: 0, cost: '0' });
    theirs({ when: '2026-11-05 10:00:41', call_sec: 201, billed_sec: 240, cost: '0.02' });
    assert.deepEqual(keys(await run()), []);
  });

  test('a rate that has moved, and a total that does not add up', async () => {
    for (let i = 0; i < 30; i += 1) {
      const when = `2026-11-06 10:${String(i).padStart(2, '0')}:00`;
      ours({ when, dst: `303555${2000 + i}`, cost_cents: 5 });
      theirs({ when, cld: `+1303555${2000 + i}`, cost: '0.2' });
    }
    usage = 9;
    const r = await run();
    assert.deepEqual(keys(r), ['rates', 'usage']);
    assert.match(r.findings[0].text, /\$6\.00 at Telnyx; .* \$1\.50\. The rates on the Wholesale rates page are too low/);
  });

  test('no call and no bill is changed by it', async () => {
    ours({ when: '2026-11-06 10:00:00' });
    theirs({ when: '2026-11-07 10:00:00' });
    const all = () => JSON.stringify([db.prepare('SELECT * FROM cdrs').all(), db.prepare('SELECT * FROM rates').all(), db.prepare('SELECT * FROM invoices').all()]);
    const was = all();
    await run();
    assert.equal(all(), was);
    assert.ok(requests.length > 30);
  });
});

describe('when Telnyx is not itself', () => {
  test('asked to slow down or briefly broken, it is asked again', async () => {
    ours({ when: '2026-11-06 10:00:00' });
    theirs({ when: '2026-11-06 10:00:00' });
    trouble = [429, 503];
    const r = await run();
    assert.equal(r.status, 'done', r.error);
    assert.deepEqual(r.findings, []);
  });

  test('a refusal, a short page or records without numbers compare nothing', async () => {
    ours({ when: '2026-11-06 10:00:00' });
    theirs({ when: '2026-11-06 10:00:00' });
    trouble = [403];
    let r = await run();
    assert.equal(r.status, 'failed');
    assert.match(r.error, /trouble 403/);
    short = '2026-11-06';
    r = await run();
    assert.equal(r.status, 'failed');
    assert.match(r.error, /1 call records for 2026-11-06 and gave 0/);
    short = '';
    delete records[0].cld;
    r = await run();
    assert.equal(r.status, 'failed');
    assert.match(r.error, /do not have the fields/);
    assert.equal(r.row.calls.length, 0);
  });

  test('one run at a time, and one cut off by a restart does not block the next', async () => {
    const first = c.startComparison(MONTH, { now: NOW });
    assert.equal(c.startComparison(MONTH, { now: NOW }).id, null);
    await first.done;
    db.prepare("INSERT INTO carrier_comparisons (month, progress_at) VALUES (?, datetime('now','-1 hour'))").run(MONTH);
    assert.equal((await run()).status, 'done');
    // The newest answer about a month is the only one kept.
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM carrier_comparisons').get().n, 1);
  });
});

describe('by itself, once a month', () => {
  const mail = () => allMail(outbox).filter((m) => /Telnyx/.test(m.headers.subject));

  test('from the 3rd, once, and an email only when something differs', async () => {
    ours({ when: '2026-11-06 10:00:00' });
    theirs({ when: '2026-11-06 10:00:00' });
    for (const day of ['2026-12-01', '2026-12-02', '2026-12-11', '2026-12-27']) {
      assert.equal((await c.runMonthlyComparison({ now: new Date(`${day}T12:00:00Z`) })).ran, null, day);
    }
    assert.equal((await c.runMonthlyComparison({ now: NOW })).ran.status, 'done');
    assert.equal(mail().length, 0);
    assert.equal((await c.runMonthlyComparison({ now: NOW })).ran, null);

    db.exec('DELETE FROM carrier_comparisons');
    theirs({ when: '2026-11-08 10:00:00' });
    await c.runMonthlyComparison({ now: NOW });
    await c.runMonthlyComparison({ now: NOW });
    assert.equal(mail().length, 1);
    assert.equal(mail()[0].headers.to, 'ops@platform.example');
    // Counts, never a number somebody called.
    assert.ok(!/3035550111/.test(JSON.stringify(mail()[0])));
  });

  test('switched off it does nothing; a failure is told after three tries', async () => {
    const before = mail().length;
    db.prepare("INSERT INTO platform_settings (key,value) VALUES ('carrier_comparison','0')").run();
    assert.equal((await c.runMonthlyComparison({ now: NOW })).ran, null);
    db.exec('DELETE FROM platform_settings');
    for (let k = 0; k < 5; k += 1) {
      trouble = [403];
      db.exec("UPDATE carrier_comparisons SET started_at = datetime(started_at, '-60 days')");
      await c.runMonthlyComparison({ now: NOW });
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM carrier_comparisons').get().n, 3);
    assert.equal(mail().length, before + 1);
    assert.match(mail().at(-1).headers.subject, /not compared/);
  });
});

describe('what is kept', () => {
  test('goes with the account, and with the age limit on call records', async () => {
    theirs({ when: '2026-11-05 10:00:00', cli: '+12165550200' });
    theirs({ when: '2026-11-06 10:00:00' });
    const r = await run();
    assert.equal(r.row.calls.length, 2);
    db.transaction(() => {
      db.prepare('DELETE FROM tenants WHERE id = 2').run();
      assert.equal(c.readComparison(r.id).calls.length, 1);
    })();
    const { pruneCallRecords } = await import('../src/services/cdr-retention.js');
    pruneCallRecords({ env: { CDR_RETENTION_YEARS: '1' }, now: new Date('2036-01-01T00:00:00Z'), force: true });
    assert.equal(c.readComparison(r.id).calls.length, 0);
  });
});

describe('who may see it', () => {
  test('the operator only; a run is started, read and downloaded through the portal', async () => {
    const { demoPortal, SUPER, ADMIN } = await import('./helpers/demo.js');
    // A portal of its own: only the pretend Telnyx is shared.
    const portal = await demoPortal({
      prefix: 'carrier-api-', env: { TELNYX_API_KEY: 'KEY', TELNYX_API_URL: process.env.TELNYX_API_URL, CARRIER_COMPARISON_RETRY_MS: '1' },
    });
    try {
      const at = '/platform/carrier-comparisons';
      for (const who of [ADMIN, 'admin@northwind.demo.com', 'user@acme.demo.com']) {
        const token = await portal.login(who).catch(() => 'none');
        for (const [path, opts] of [[at, {}], [at, { method: 'POST', body: { month: '2026-11' } }], [`${at}/automatic`, { method: 'PUT', body: { on: false } }], [`${at}/1`, {}], [`${at}/1/calls.csv`, {}]]) {
          assert.ok([401, 403].includes((await portal.call(path, { ...opts, token })).status), `${who} ${path}`);
        }
      }
      const token = await portal.login(SUPER);
      const first = (await portal.call(at, { token })).body.data;
      assert.equal(first.ready, true, first.why_not);
      assert.equal(first.automatic, true);
      assert.deepEqual(first.runs, []);
      for (const month of ['2019-01', '2026-13', 'x']) assert.equal((await portal.call(at, { token, method: 'POST', body: { month } })).status, 422, month);
      const started = await portal.call(at, { token, method: 'POST', body: { month: first.suggested } });
      assert.equal(started.status, 202, started.text);
      let runs;
      for (let k = 0; k < 100; k += 1) {
        runs = (await portal.call(at, { token })).body.data.runs;
        if (runs[0].status !== 'running') break;
        await new Promise((r) => { setTimeout(r, 100); });
      }
      assert.equal(runs[0].status, 'done', runs[0].error);
      const one = await portal.call(`${at}/${runs[0].id}`, { token });
      assert.equal(one.body.data.report.month, first.suggested);
      const csv = await portal.call(`${at}/${runs[0].id}/calls.csv`, { token });
      assert.match(csv.text, /^Difference,Account,Direction/);
      assert.equal((await portal.call(`${at}/999`, { token })).status, 404);
      assert.equal((await portal.call(`${at}/automatic`, { token, method: 'PUT', body: { on: false } })).status, 200);
      assert.equal((await portal.call(at, { token })).body.data.automatic, false);
    } finally {
      portal.stop();
    }
  });
});
