import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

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
           qos: 'ssrc=5 lp=0 rxjitter=0.001 rxcount=900 txcount=900 rlp=0 rtt=0.010 rxmos=3.11' });`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );

    const port = await new Promise((resolve) => {
      const s = net.createServer();
      s.listen(0, () => {
        const { port: p } = s.address();
        s.close(() => resolve(p));
      });
    });
    BASE = `http://127.0.0.1:${port}/api`;
    proc = spawn(process.execPath, ['src/index.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        PORT: String(port),
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        // Not a test about the second factor. Enrolment is required platform-wide
        // by default now, and it would hold every sign-in below at the enrol
        // step -- see mfaRequirement() in middleware/auth.js.
        MFA_REQUIRED: 'false',
      },
      stdio: 'ignore',
    });

    for (let i = 0; i < 60; i++) {
      try {
        await fetch(`${BASE}/health`);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    token = (
      await api('/auth/login', { method: 'POST', body: { email: 's@x.com', password: 'test-password-1234' } })
    ).body.token;
  });

  after(() => {
    proc?.kill();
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
});
