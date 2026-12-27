import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { demoPortal, ADMIN } from './helpers/demo.js';

/**
 * Pausing a call recording part-way (for a card number, say).
 *
 * What has to hold: off until the account turns it on; only for a call that
 * is being recorded; only for people who may record that call; another
 * account's call is not found; every pause and resume is in the activity
 * log; and the live calls list says whether a recording is paused.
 */

let portal;
before(async () => {
  portal = await demoPortal({ prefix: 'rec-pause-' });
});
after(() => portal?.stop());
const as = async (email, p, opts = {}) => portal.call(p, { ...opts, token: await portal.login(email) });

async function liveCall() {
  // Somebody whose phone is connected: the others have nothing to ring.
  const on = new Set((await as(ADMIN, '/system/registrations')).body.data.filter((r) => r.registered).map((r) => r.extension));
  const line = (await as(ADMIN, '/extensions')).body.data.find((e) => e.status === 'active' && e.kind === 'user' && on.has(e.number));
  const res = await as(ADMIN, '/system/originate', { method: 'POST', body: { from: line.number, to: '15550001234' } });
  assert.equal(res.status, 200, res.text);
  return res.body.data.uniqueid;
}
const channel = async (uniqueid) => (await as(ADMIN, '/system/channels')).body.data.find((c) => c.uniqueid === uniqueid);

describe('pausing a recording', () => {
  let call;

  test('is off until the account turns it on', async () => {
    assert.equal((await as(ADMIN, '/recordings/settings', { method: 'PUT', body: { on_demand: 'on' } })).status, 200);
    call = await liveCall();
    assert.equal((await as(ADMIN, `/system/channels/${call}/record`, { method: 'POST' })).status, 200);
    const refused = await as(ADMIN, `/system/channels/${call}/record/pause`, { method: 'POST' });
    assert.equal(refused.status, 403);
    assert.match(refused.body.error ?? refused.text, /does not allow/);
  });

  test('pauses and resumes, says so on the live list, and logs both', async () => {
    const put = await as(ADMIN, '/recordings/settings', { method: 'PUT', body: { pause_allowed: true } });
    assert.equal(put.status, 200, put.text);
    assert.equal(put.body.data.pause_allowed, 1);
    const paused = await as(ADMIN, `/system/channels/${call}/record/pause`, { method: 'POST' });
    assert.equal(paused.status, 200, paused.text);
    assert.equal((await channel(call)).recording_paused, true);
    const resumed = await as(ADMIN, `/system/channels/${call}/record/resume`, { method: 'POST' });
    assert.equal(resumed.status, 200);
    assert.equal((await channel(call)).recording_paused, false);
    const log = portal.inDb(`return db.prepare("SELECT action FROM audit_log WHERE action LIKE 'recording.%' AND entity_id = '${call}' ORDER BY id").all().map(r => r.action)`);
    assert.deepEqual(log.filter((a) => /paused|resumed/.test(a)), ['recording.paused', 'recording.resumed']);
    // The account's settings change is logged too, with the new switch.
    const change = portal.inDb(`return db.prepare("SELECT detail FROM audit_log WHERE action = 'recording.settings_changed' ORDER BY id DESC").get().detail`);
    assert.match(change, /"pause_allowed":true/);
  });

  test('stopped while paused and started again, it is recording, not paused', async () => {
    assert.equal((await as(ADMIN, `/system/channels/${call}/record/pause`, { method: 'POST' })).status, 200);
    assert.equal((await as(ADMIN, `/system/channels/${call}/record/stop`, { method: 'POST' })).status, 200);
    const stopped = await channel(call);
    assert.equal(stopped.recording, false);
    assert.equal(stopped.recording_paused, false);
    assert.equal((await as(ADMIN, `/system/channels/${call}/record`, { method: 'POST' })).status, 200);
    const again = await channel(call);
    assert.equal(again.recording, true);
    assert.equal(again.recording_paused, false);
  });

  test('a call that is not being recorded cannot be paused', async () => {
    const other = await liveCall();
    assert.equal((await as(ADMIN, `/system/channels/${other}/record/pause`, { method: 'POST' })).status, 409);
  });

  test("another account's call is not found", async () => {
    portal.inDb(`db.prepare("UPDATE recording_settings SET pause_allowed = 1").run(); return 1`);
    assert.equal((await as('admin@sunrise.demo.com', `/system/channels/${call}/record/pause`, { method: 'POST' })).status, 404);
  });
});
