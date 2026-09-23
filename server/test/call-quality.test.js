import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * What the audio was actually like.
 *
 * Two halves, and the second is the one that decides whether the page is worth
 * having. Collecting the figures is straightforward -- Asterisk has kept them
 * all along. Not lying with them is not:
 *
 *   a leg that carried no audio is not a perfect call, it is no call. Storing
 *   zeros would put unanswered calls at the top of a "best quality" list and
 *   drag every average down.
 *
 *   a MOS the switch reported and a MOS this derived are different claims.
 *   Somebody may quote one at their carrier, so which it is has to travel with
 *   the number.
 *
 *   quality is per leg. A call has two ends on two different networks, and one
 *   figure for the pair averages away the only thing worth knowing.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let proc;
let BASE;
let token;

const api = async (p, { method = 'GET', body } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

describe('call quality', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-'));
    const dbPath = path.join(dir, 'test.db');

    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO users (email,name,password_hash,role)
                     VALUES ('s@x.com','S',?,'super_admin')\`)
           .run(bcrypt.hashSync('test-password-1234', 4));
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain)
                     VALUES (1,1,'Acme','acme','acme.example.com')\`).run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain)
                     VALUES (2,1,'Other','other','other.example.com')\`).run();
         db.prepare(\`INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id)
                     VALUES ('o@x.com','O',?,'customer_admin',1,2)\`)
           .run(bcrypt.hashSync('test-password-1234', 4));
         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (11,1,'1001','Reception')").run();
         db.prepare(\`INSERT INTO devices (tenant_id,extension_id,sip_username,sip_password,label,kind,
                                          codecs,transport,max_contacts,status)
                     VALUES (1,11,'acme-1001','x','Desk phone','sip','ulaw','transport-udp',1,'active')\`).run();

         const { recordQuality } = await import('./src/services/call-quality.js');
         // A good leg and a bad one on the same phone, plus a trunk leg.
         recordQuality({ tenantId: 1, uniqueid: 'a1', channel: 'PJSIP/acme-1001-1',
           endpoint: 'acme-1001', direction: 'inbound',
           qos: 'ssrc=1 lp=0 rxjitter=0.002 rxcount=1500 txjitter=0.002 txcount=1500 rlp=0 rtt=0.030' });
         recordQuality({ tenantId: 1, uniqueid: 'a2', channel: 'PJSIP/acme-1001-2',
           endpoint: 'acme-1001', direction: 'outbound',
           qos: 'ssrc=2 lp=180 rxjitter=0.090 rxcount=1200 txjitter=0.080 txcount=1200 rlp=150 rtt=0.400' });
         recordQuality({ tenantId: 1, uniqueid: 'a3', channel: 'PJSIP/trunk-1-3',
           endpoint: 'trunk-1', direction: 'inbound',
           qos: 'ssrc=3 lp=2 rxjitter=0.005 rxcount=2000 txjitter=0.005 txcount=2000 rlp=1 rtt=0.050' });
         // A call that never carried audio.
         recordQuality({ tenantId: 1, uniqueid: 'a4', channel: 'PJSIP/acme-1001-4',
           endpoint: 'acme-1001', direction: 'inbound', qos: 'ssrc=4 lp=0 rxcount=0 txcount=0' });
         // A switch that reports its own MOS. Asterisk 18 and later do.
         recordQuality({ tenantId: 1, uniqueid: 'a5', channel: 'PJSIP/acme-1001-5',
           endpoint: 'acme-1001', direction: 'inbound',
           qos: 'ssrc=5 lp=0 rxjitter=0.001 rxcount=900 txcount=900 rlp=0 rtt=0.010 rxmos=3.11' });

         // Three pages to the phone, oldest first. Behind NAT and sending
         // nothing; flowing both ways; and one where the switch sent nothing.
         db.prepare(\`INSERT INTO paging_groups (id,tenant_id,name,number,members)
                     VALUES (5,1,'All phones','600','["1001"]')\`).run();
         recordQuality({ tenantId: 1, uniqueid: 'p1', channel: 'PJSIP/acme-1001-6', endpoint: 'acme-1001',
           direction: 'page', group: '5', rtpDest: '192.168.1.50:10000', sipRemote: '203.0.113.9:5060', secure: '0',
           qos: 'ssrc=6 lp=0 rxcount=0 txcount=400' });
         recordQuality({ tenantId: 1, uniqueid: 'p2', channel: 'PJSIP/acme-1001-7', endpoint: 'acme-1001',
           direction: 'page', group: '5', rtpDest: '203.0.113.9:40000', sipRemote: '203.0.113.9:5060', secure: '1',
           qos: 'ssrc=7 lp=0 rxjitter=0.002 rxcount=350 txcount=400 rlp=0 rtt=0.030' });
         recordQuality({ tenantId: 1, uniqueid: 'p3', channel: 'PJSIP/acme-1001-8', endpoint: 'acme-1001',
           direction: 'page', group: '5', rtpDest: '203.0.113.9:40002', sipRemote: '203.0.113.9:5060', secure: '',
           qos: 'ssrc=8 lp=0 rxcount=0 txcount=0' });`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );

    proc = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        // Not a test about the second factor. Enrolment is required platform-wide
        // by default now, and it would hold every sign-in below at the enrol
        // step -- see mfaRequirement() in middleware/auth.js.
        MFA_REQUIRED: 'false',
      },
    });
    BASE = proc.base;

    token = (
      await api('/auth/login', { method: 'POST', body: { email: 's@x.com', password: 'test-password-1234' } })
    ).body.token;
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a leg that carried no audio is not recorded at all', async () => {
    // It is not a perfect call, it is no call. Stored as zeros it would sit at
    // the top of a "best quality" list and drag every average down.
    const r = await api('/system/quality?tenantId=1&days=7');
    assert.equal(r.status, 200);
    assert.equal(r.body.data.overall.legs, 4, 'the silent leg was recorded');
  });

  test('a bad leg scores badly and a good one does not', async () => {
    const r = await api('/system/quality?tenantId=1&days=7');
    const worst = r.body.data.worst;

    // 15% loss, 90ms jitter, 400ms round trip. Nobody would call that usable.
    assert.ok(worst[0].mos < 3, `worst leg scored ${worst[0].mos}, which is too generous`);
    // Clean leg: no loss, 2ms jitter, 30ms round trip.
    const best = worst[worst.length - 1];
    assert.ok(best.mos > 4, `best leg scored ${best.mos}, which is too harsh`);
  });

  test('jitter and round trip are reported in milliseconds', async () => {
    // Asterisk reports seconds. Storing them raw gives a jitter figure of
    // 0.002, which reads as excellent on any scale somebody recognises and is
    // meaningless on all of them.
    const r = await api('/system/quality?tenantId=1&days=7');
    const clean = r.body.data.worst.find((w) => w.uniqueid === 'a1');
    assert.equal(clean.rx_jitter, 2);
    assert.equal(clean.rtt, 30);
  });

  test('a derived score says that it is derived', async () => {
    // This Asterisk reported no MOS of its own, so every score here is ours.
    // Somebody may quote one at their carrier, so which it is has to travel
    // with the number.
    const r = await api('/system/quality?tenantId=1&days=7');
    // Every leg whose switch reported nothing carries the flag; the one that
    // did report is the next test.
    const ours = r.body.data.worst.filter((w) => w.uniqueid !== 'a5');
    assert.ok(ours.length > 0);
    assert.ok(ours.every((w) => w.mos_derived === 1), 'a score of ours is not marked as ours');
  });

  test("the switch's own score is preferred when it reports one", async () => {
    // Clean figures -- no loss, 1ms jitter, 10ms round trip -- that this
    // would have scored above 4. The switch said 3.11, and the switch wins:
    // it measured the call and this only models it.
    const r = await api('/system/quality?tenantId=1&days=7');
    const reported = r.body.data.worst.find((w) => w.uniqueid === 'a5');
    assert.ok(reported, 'the reported-MOS leg was not recorded');
    assert.equal(reported.mos, 3.11);
    assert.equal(reported.mos_derived, 0, "the switch's own figure was marked as ours");
  });

  test('phones are grouped, so one bad handset is visible as one bad handset', async () => {
    // The whole reason this is grouped by endpoint: one phone on bad wifi
    // drags the account average down and looks like a platform fault.
    const r = await api('/system/quality?tenantId=1&days=7');
    const rows = r.body.data.by_endpoint;
    const phone = rows.find((x) => x.endpoint === 'acme-1001');
    const trunk = rows.find((x) => x.endpoint === 'trunk-1');

    assert.equal(phone.legs, 3, 'every measured leg on the phone should be counted');
    // Two: the badly degraded leg, and the one the switch itself scored 3.11.
    // Both are below the threshold and both are somebody's bad call.
    assert.equal(phone.poor, 2, 'a leg below the threshold was not counted as poor');
    assert.ok(trunk.mos > phone.mos, 'the trunk was fine and should not be dragged down by the phone');

    // And it is named as a phone somebody recognises, not a SIP username.
    assert.equal(phone.extension, '1001');
    assert.equal(phone.device_label, 'Desk phone');
  });

  test('worst first, because that is the only order anybody reads', async () => {
    const r = await api('/system/quality?tenantId=1&days=7');
    const scores = r.body.data.by_endpoint.map((x) => x.mos);
    assert.deepEqual(scores, [...scores].sort((a, b) => a - b));
  });

  test('the dialplan measures both ends of a call', async () => {
    const res = await fetch(`${BASE}/system/config/dialplan?tenantId=1`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const dp = await res.text();

    // The handler, and the two places it gets attached.
    assert.match(dp, /\[qos-1\]/);
    assert.match(dp, /Set\(QOS=\$\{CHANNEL\(rtpqos,audio,all\)\}\)/);
    assert.match(dp, /UserEvent\(CallQuality,/);

    // b() on Dial is the only hook that reaches the handset's own leg, and
    // that leg is the one that answers "which phone is bad".
    assert.match(dp, /b\(qospre-1\^s\^1\)/, 'the device leg is never measured');
    assert.match(dp, /\[qospre-1\]/);
    assert.match(dp, /Set\(CHANNEL\(hangup_handler_push\)=qos-1,s,1\)/);
  });

  test('a call that was never answered reports nothing', async () => {
    // ExecIf returns before raising the event, so an unanswered call does not
    // produce a row full of zeros.
    const res = await fetch(`${BASE}/system/config/dialplan?tenantId=1`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const dp = await res.text();
    const ctx = dp.split('[qos-1]')[1]?.split('\n[')[0] ?? '';
    const guard = ctx.indexOf('ExecIf($["${QOS}" = ""]?Return())');
    const event = ctx.indexOf('UserEvent(');
    assert.ok(guard >= 0 && guard < event, 'the empty-stats guard must come before the event');
  });

  test('a customer only sees their own', async () => {
    // The report is scoped like everything else. Asking for another account
    // is refused rather than answered.
    const other = await api('/system/quality?tenantId=999');
    assert.equal(other.status, 404);
  });

  test('a paged phone that exchanged nothing is kept, and pages stay out of the quality report', async () => {
    // The one exception to "no packets, no row": a paged phone that answered
    // and exchanged nothing is the evidence a silent page leaves. It is
    // recorded, and the report of call quality does not count it -- or any
    // page, which is one-way and seconds long -- so the four measured calls
    // above are still the whole report.
    const r = await api('/system/quality?tenantId=1&days=7');
    assert.equal(r.body.data.overall.legs, 4, 'a page leg leaked into the quality report');
    assert.equal(r.body.data.by_endpoint.find((x) => x.endpoint === 'acme-1001').legs, 3);
    const pages = await api('/routing/paging-groups/5/pages?tenantId=1');
    assert.equal(pages.status, 200, JSON.stringify(pages.body));
    assert.equal(pages.body.data.length, 3, 'every page leg, the empty one included');
  });

  test('each paged leg carries a verdict somebody can act on', async () => {
    // Newest first, because the last page is the one being chased.
    const { data } = (await api('/routing/paging-groups/5/pages?tenantId=1')).body;
    assert.deepEqual(data.map((x) => x.uniqueid), ['p3', 'p2', 'p1']);
    const [nothing, flowed, nat] = data;

    // The switch sent nothing: the page never reached the point of audio.
    assert.equal(nothing.verdict.state, 'critical');
    assert.match(nothing.verdict.summary, /No audio was sent/);

    // Both ways: the switch did its job, and a silent page from here is the
    // phone not playing what it received.
    assert.equal(flowed.verdict.state, 'good');
    assert.match(flowed.verdict.detail, /sent 400 packets to 203\.0\.113\.9:40000 and received 350/);
    assert.match(flowed.verdict.detail, /encrypted/);
    assert.equal(flowed.secure, 1);

    // The phone sent nothing and its audio was being sent to a LAN address
    // while its SIP came from the internet: NAT, and the switch never learned
    // the way back. Named as such, with both addresses, so the reader knows
    // which network the audio went into.
    assert.equal(nat.verdict.state, 'critical');
    assert.match(nat.verdict.summary, /LAN address/);
    assert.match(nat.verdict.detail, /192\.168\.1\.50:10000, a private address/);
    assert.match(nat.verdict.detail, /SIP came from 203\.0\.113\.9:5060/);
    assert.match(nat.verdict.detail, /VAD/);
    // And it is named as a phone somebody recognises.
    assert.equal(nat.device_label, 'Desk phone');
    assert.equal(nat.extension, '1001');
  });

  test('the verdict tells a phone on the internet from one behind a router', async () => {
    const { isPrivateAddress, pageVerdict } = await import('../src/services/call-quality.js');
    for (const a of ['10.0.0.5:8000', '192.168.0.1:9000', '172.16.4.4:7000', '172.31.255.1:7000', '[fe80::1]:5060', '[fd12::9]:5060', '127.0.0.1:5060']) {
      assert.ok(isPrivateAddress(a), `${a} is private`);
    }
    for (const a of ['172.32.0.1:5060', '203.0.113.9:5060', '[2001:db8::1]:5060', '']) {
      assert.ok(!isPrivateAddress(a), `${a} is not private`);
    }
    // No packets back and a private destination, but the SIP came from a
    // private address too: the phone is on the switch's own network, and the
    // audio going to a private address is not the fault. Warned, not damned.
    const lan = pageVerdict({ tx_count: 300, rx_count: 0, rtp_dest: '10.0.0.5:8000', sip_remote: '10.0.0.5:5060' });
    assert.equal(lan.state, 'warning');
    assert.match(lan.summary, /sent no audio back/);
  });

  test('pages are read through the group, so an account sees only its own', async () => {
    // The group is looked up and then checked against the caller's account,
    // like every resource under Call routing. Another account's admin asking
    // for it is refused, and gets no rows.
    const login = await api('/auth/login', { method: 'POST', body: { email: 'o@x.com', password: 'test-password-1234' } });
    const res = await fetch(`${BASE}/routing/paging-groups/5/pages`, {
      headers: { authorization: `Bearer ${login.body.token}` },
    });
    const body = await res.json().catch(() => ({}));
    assert.ok(res.status === 403 || res.status === 404, `expected a refusal, got ${res.status}`);
    assert.equal(body.data ?? null, null);
  });
});
