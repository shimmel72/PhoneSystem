import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { demoPortal, ADMIN } from './helpers/demo.js';

/**
 * Transcripts of call recordings, on request.
 *
 * What has to hold: off until the account turns it on; only for somebody who
 * may play the recording; never for an account carrying health information
 * without an agreement with the provider; the words are kept on the
 * recording and never put in the activity log; and somebody who may not
 * play a recording does not get its transcript either.
 */

let portal;
let recId;
before(async () => {
  portal = await demoPortal({ prefix: 'rec-transcript-', env: { TRANSCRIPTION_PROVIDER: 'simulated' } });
  recId = portal.inDb(`
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { storageRoot } = await import('./src/services/recording.js');
    const rel = 'tenant-1/transcribe-me.wav';
    const full = path.join(storageRoot(), rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, Buffer.alloc(16000));
    return db.prepare(\`INSERT INTO recordings (tenant_id, uniqueid, direction, src, dst, started_at, duration, path, format, bytes, status)
      VALUES (1, 'tx-1', 'inbound', '+15550001234', '1001', datetime('now'), 42, ?, 'wav', 16000, 'stored')\`).run(rel).lastInsertRowid;`);
});
after(() => portal?.stop());
const as = async (email, p, opts = {}) => portal.call(p, { ...opts, token: await portal.login(email) });

describe('recording transcripts', () => {
  test('off until the account turns it on', async () => {
    const res = await as(ADMIN, `/recordings/${recId}/transcribe`, { method: 'POST' });
    assert.equal(res.status, 403);
    assert.match(res.body.error, /not turned on/);
  });

  test('once on, the words are kept on the recording and not in the log', async () => {
    assert.equal((await as(ADMIN, '/recordings/settings', { method: 'PUT', body: { transcription_allowed: true } })).status, 200);
    const res = await as(ADMIN, `/recordings/${recId}/transcribe`, { method: 'POST' });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.transcript_status, 'done');
    assert.ok(res.body.data.transcript.length > 0);
    const one = await as(ADMIN, `/recordings/${recId}`);
    assert.equal(one.body.data.transcript, res.body.data.transcript);
    const words = res.body.data.transcript.split(/\s+/).filter((w) => w.length > 5)[0];
    const log = portal.inDb(`return db.prepare("SELECT action, detail FROM audit_log WHERE entity = 'recording' AND entity_id = '${recId}'").all()`);
    assert.ok(log.some((l) => l.action === 'recording.transcribed'));
    if (words) assert.ok(!log.some((l) => l.detail.includes(words)), 'the transcript reached the activity log');
  });

  test('somebody who may not play it gets neither the transcript nor a new one', async () => {
    // Staff, on an account that has not let its provider listen.
    const staff = await as('super@platform.demo.com', `/recordings/${recId}?tenantId=1`);
    assert.equal(staff.status, 200, staff.text);
    assert.equal(staff.body.data.playable, false);
    assert.equal(staff.body.data.transcript, '');
    assert.equal((await as('super@platform.demo.com', `/recordings/${recId}/transcribe?tenantId=1`, { method: 'POST' })).status, 403);
    assert.equal((await as('admin@sunrise.demo.com', `/recordings/${recId}/transcribe`, { method: 'POST' })).status, 404);
  });

  test('once is enough, and staff cannot read it through the hold route or turn transcripts on', async () => {
    assert.equal((await as(ADMIN, `/recordings/${recId}/transcribe`, { method: 'POST' })).status, 409);
    const held = await as('super@platform.demo.com', `/recordings/${recId}/hold?tenantId=1`, { method: 'PUT', body: { legal_hold: false } });
    assert.equal(held.status, 200, held.text);
    assert.equal(held.body.data.transcript, '');
    assert.equal((await as('super@platform.demo.com', '/recordings/settings?tenantId=1', { method: 'PUT', body: { transcription_allowed: false } })).status, 403);
  });

  test('an account carrying health information is refused without an agreement', async () => {
    portal.inDb(`db.prepare('UPDATE tenants SET phi_mode = 1 WHERE id = 1').run(); return 1`);
    try {
      const res = await as(ADMIN, `/recordings/${recId}/transcribe`, { method: 'POST' });
      assert.equal(res.status, 403, res.text);
      assert.match(res.body.error, /health information/);
    } finally {
      portal.inDb(`db.prepare('UPDATE tenants SET phi_mode = 0 WHERE id = 1').run(); return 1`);
    }
  });
  test('deleting the recording deletes its words', async () => {
    assert.equal((await as(ADMIN, `/recordings/${recId}`, { method: 'DELETE' })).status, 200);
    const row = portal.inDb(`return db.prepare('SELECT status, transcript FROM recordings WHERE id = ${recId}').get()`);
    assert.equal(row.status, 'deleted');
    assert.equal(row.transcript, '');
  });

});
