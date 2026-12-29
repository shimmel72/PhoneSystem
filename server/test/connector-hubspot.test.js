import { after, before, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { everyCrm } from './helpers/every-crm.js';
import { hubspotStandIn } from './helpers/hubspot-stand-in.js';
import { sameNumbers } from './helpers/same-numbers.js';

/**
 * What HubSpot is told, and the key that opens it.
 *
 * What has to hold. Each call with somebody outside is written there once, also
 * where the answer to the first try was lost, beside the contact who has that
 * number; and only calls of the account and of the lines that were chosen.
 * 911, 933, 988, 711 and a dispatcher ringing back are neither written nor
 * looked up. A connection is not lost when two need a new key at once, when the
 * portal stops in the middle, or when HubSpot does not answer; and when the
 * approval really is over, what happens waits for a new one.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'connector-hubspot-'));
const hub = await hubspotStandIn();
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'voicemail'), FAX_DIR: path.join(dir, 'fax'),
  JWT_SECRET: 'a-secret-for-this-test-only-0123456789', CDR_BACKFILL_FILE: 'off', ASTERISK_DRIVER: 'mock', PUBLIC_BASE_URL: 'https://portal.example.com', MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'mail'), ...hub.env,
});
const { db, migrate } = await import('../src/db/index.js');
const hooks = await import('../src/services/webhooks.js');
const services = await import('../src/services/connectors/index.js');
const jobs = await import('../src/services/connectors/jobs.js');
const { keyFor, sealKeys } = await import('../src/services/connectors/tokens.js');
const { peopleWith, lookable } = await import('../src/services/connectors/contacts.js');
const { decrypt } = await import('../src/lib/secrets.js');
const { noticesSettled } = await import('../src/services/account-notices.js');
const hubspot = services.PROVIDERS.hubspot;

const [OURS, NEXT] = [1, 11];
migrate();
sameNumbers(db, { accounts: [OURS, NEXT] });
const MAIN = '+12165550100';
const CALLER = '+13105550100';
const run = (sql, ...a) => db.prepare(sql).run(...a);
const one = (sql, ...a) => db.prepare(sql).get(...a);
const stamp = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

let serial = 100;
/** Connects as the way back from HubSpot does it: with keys it really gave. */
async function connect(tenantId = OURS, settings = {}, hubId = 4401) {
  hub.hub = hubId;
  const url = new URL(hubspot.authorizeUrl({ clientId: hub.clientId, redirectUri: 'https://portal.example.com/api/connectors/callback', state: 's' }));
  const code = new URL((await fetch(url, { redirect: 'manual' })).headers.get('location')).searchParams.get('code');
  const place = await hubspot.redeem({ clientId: hub.clientId, clientSecret: hub.clientSecret, redirectUri: 'https://portal.example.com/api/connectors/callback', code });
  const { connection: c } = services.connect({ tenantId, provider: 'hubspot', ...place, by: 'boss' });
  if (settings) {
    run("UPDATE connections SET settings = ?, told_since = datetime('now', '-1 day') WHERE id = ?",
      JSON.stringify({ events: services.kindsOf('hubspot'), lines: null, crm: { unknown: 'skip' }, ...settings }), c.id);
  }
  return c.id;
}
const phone = (n) => `PJSIP/same-1-p${n}-00000001`;
/** A call as the switch writes it down: a record for each phone and one for the whole. */
function call({ tenant = OURS, other = CALLER, ours = MAIN, inbound = true, clid = '', answered = '', lines = [typeof answered === 'string' && answered ? answered : '1001'], talked = 15, at = Date.now() - 120_000 } = {}) {
  const key = `1798489.${(serial += 1)}`;
  const put = (disposition, line, seconds, billsec, reached) =>
    run(
      'INSERT INTO cdrs (tenant_id, uniqueid, linkedid, calldate, src, dst, direction, disposition, line_extension, duration, billsec, clid, cdr_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      tenant, key, key, stamp(at), inbound ? other : ours, inbound ? ours : other, inbound ? 'inbound' : 'outbound', disposition, line, seconds, billsec, clid, `${key}|${stamp(at)}|${line}|${reached}`,
    );
  if (!inbound) {
    put(answered ? 'ANSWERED' : 'NO ANSWER', lines[0], 20, answered ? talked : 0, answered ? 'PJSIP/carrier-00000009' : '');
    return key;
  }
  for (const l of lines) put(answered === l ? 'ANSWERED' : 'NO ANSWER', l, 20, answered === l ? talked : 0, phone(l));
  put('ANSWERED', '', 0, 0, '');
  return key;
}
const text = ({ tenant = OURS, direction = 'in', user = null } = {}) =>
  run("INSERT INTO sms_messages (tenant_id, purpose, to_number, from_number, body, direction, peer_number, status, user_id) VALUES (?, 'texting', ?, ?, 'my <b>private</b> words', ?, ?, 'received', ?)",
    tenant, direction === 'in' ? MAIN : CALLER, direction === 'in' ? CALLER : MAIN, direction, CALLER, user);

function find() {
  hooks.collect();
  mock.timers.enable({ apis: ['Date'], now: Date.now() + 100_000 });
  try {
    hooks.collect();
  } finally {
    mock.timers.reset();
  }
}
const send = async () => {
  run('UPDATE connections SET blocked_until = 0');
  await jobs.sendDue();
};
const tell = async () => { find(); await send(); };
const row = (id) => one('SELECT * FROM connections WHERE id = ?', id);
const keysOf = (id) => JSON.parse(decrypt(row(id).credential));
const jobsOf = (id) => db.prepare('SELECT * FROM connector_jobs WHERE connection_id = ? ORDER BY id').all(id);
const mails = () => (fs.existsSync(process.env.MAIL_OUTBOX) ? fs.readdirSync(process.env.MAIL_OUTBOX).map((f) => fs.readFileSync(path.join(process.env.MAIL_OUTBOX, f), 'utf8')) : []);
const asked = (re) => hub.got.filter((g) => re.test(g.path));

before(() => {
  hubspot.gapMs = 0;
  services.saveApp('hubspot', { enabled: true, client_id: hub.clientId, client_secret: hub.clientSecret }, 'owner');
  run("INSERT INTO dids (reseller_id, tenant_id, e164, label, status) VALUES (1, 1, ?, 'Main line', 'active')", MAIN);
});
after(() => {
  hub.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  await noticesSettled();
  fs.rmSync(process.env.MAIL_OUTBOX, { recursive: true, force: true });
  for (const t of ['connections', 'connector_jobs', 'connector_calls', 'emergency_calls', 'cdrs', 'voicemail_messages', 'sms_messages']) run(`DELETE FROM ${t}`);
  run("DELETE FROM platform_settings WHERE key LIKE 'webhook_cursor%' OR key LIKE 'connector_cursor%'");
  run("UPDATE tenants SET phi_mode = 0, status = 'active'");
  hooks.collect();
  hub.removeApp();
  for (const k of ['got', 'next', 'contacts', 'calls', 'notes']) hub[k].length = 0;
  Object.assign(hub, { rotate: false, renewed: 0, slowSearch: false });
});

describe('what is written there', () => {
  test('answered, missed, voicemail and made: once each, beside the contact, and never the words', async () => {
    const id = await connect();
    const dana = hub.contact({ firstname: 'Dana', phone: '(310) 555-0100' });
    const keys = [call({ lines: ['1001', '1002'], answered: '1002', talked: 65 }), call({ lines: ['1001', '1002'] }), call({ inbound: false, answered: true })];
    await tell();
    await tell();
    assert.equal(hub.calls.length, 3, JSON.stringify(jobsOf(id)));
    const [took, lost, made] = keys.map((k) => hub.calls.find((c) => c.properties.hs_call_body.includes(`PS-1-${k}<`)));
    assert.deepEqual(hub.calls.map((c) => c.to), [[dana.id], [dana.id], [dana.id]]);
    const { hs_timestamp: at, ...p } = took.properties;
    assert.ok(Math.abs(Date.parse(at) - Date.now()) < 300_000);
    assert.deepEqual(p, {
      hs_call_title: 'Call from (310) 555-0100',
      hs_call_body: `<p>To (216) 555-0100, Main line.</p><p>Answered by 1002 Line 1002.</p><p>Ref PS-1-${keys[0]}</p>`,
      hs_call_direction: 'INBOUND', hs_call_status: 'COMPLETED', hs_call_duration: '65000', hs_call_from_number: CALLER, hs_call_to_number: MAIN,
    });
    assert.deepEqual([lost.properties.hs_call_title, lost.properties.hs_call_status, lost.properties.hs_call_duration], ['Missed call from (310) 555-0100', 'NO_ANSWER', '0']);
    assert.match(lost.properties.hs_call_body, /Rang 1001 Line 1001, 1002 Line 1002\./);
    assert.deepEqual([made.properties.hs_call_title, made.properties.hs_call_direction], ['Call to (310) 555-0100', 'OUTBOUND']);
    assert.ok(!('hs_call_recording_url' in made.properties));
    assert.ok(jobsOf(id).every((j) => j.status === 'done' && j.data === ''));
  });

  test('a voicemail is said to be there, and not told', async () => {
    const id = await connect();
    hub.contact({ firstname: 'Dana', mobilephone: '+13105550100' });
    call();
    const box = one("SELECT id FROM voicemail_boxes WHERE tenant_id = 1 AND mailbox = '1001'").id;
    run(`INSERT INTO voicemail_messages (tenant_id, box_id, folder, caller_id_num, called_number, duration, transcript, path, received_at, created_at) VALUES (1, ?, 'INBOX', '3105550100', ?, 42, 'my private words', 'v1', ?, ?)`,
      box, MAIN, new Date(Date.now() - 110_000).toISOString(), stamp(Date.now() - 45_000));
    await tell();
    assert.equal(hub.calls.length, 1, JSON.stringify(jobsOf(id)));
    assert.match(hub.calls[0].properties.hs_call_body, /They left a voicemail\./);
    assert.ok(!JSON.stringify(hub.got).includes('private'));
  });

  test('somebody nobody there knows: left out, written alone, or made a contact, as was chosen', async () => {
    const id = await connect();
    hub.contact({ firstname: 'Somebody else', phone: '310 555 01001' });
    call({ clid: '"Dana <i>Reeves" <+13105550100>' });
    await tell();
    assert.deepEqual([hub.calls.length, jobsOf(id).map((j) => [j.status, j.reason, j.data])], [0, [['skipped', 'no_contact', '']]]);

    run("UPDATE connections SET settings = json_set(settings, '$.crm.unknown', 'log')");
    call({ clid: '"Dana <i>Reeves" <+13105550100>' });
    call({ other: 'anonymous' });
    await tell();
    assert.deepEqual(hub.calls.map((c) => c.to), [[], []]);
    assert.match(hub.calls[0].properties.hs_call_body, /Caller’s name as it was sent: Dana &lt;i&gt;Reeves\./);
    assert.equal(hub.calls[1].properties.hs_call_title, 'Missed call from a hidden number');

    run("UPDATE connections SET settings = json_set(settings, '$.crm.unknown', 'create')");
    // Two at once from the same new number, while HubSpot's search does not know the first yet.
    hub.slowSearch = true;
    call({ other: '+13105550122', clid: '"NEW PERSON" <+13105550122>' });
    call({ other: '+13105550122', clid: '"NEW PERSON" <+13105550122>' });
    call({ other: 'anonymous' });
    call({ other: '+13105550133', clid: '"13105550133" <+13105550133>' });
    await tell();
    const made = hub.contacts.filter((c) => c.properties.phone === '+13105550122');
    assert.deepEqual(made.map((c) => c.properties.firstname), ['NEW PERSON']);
    assert.deepEqual(hub.calls.slice(2).map((c) => c.to), [[made[0].id], [made[0].id], [], [hub.contacts.at(-1).id]]);
    assert.equal(hub.contacts.at(-1).properties.firstname, '(310) 555-0133');
    assert.ok(!/name as it was sent/.test(hub.calls.at(-1).properties.hs_call_body), 'the number again is no name');
  });

  test('several with that number get it all, five at most', async () => {
    await connect();
    for (let i = 0; i < 7; i += 1) hub.contact({ firstname: `P${i}`, phone: '+1 310-555-0100' });
    call();
    await tell();
    assert.equal(hub.calls[0].to.length, 5);
  });

  test('a contact who was made in HubSpot a moment ago is found, and one taken out there is not in the way', async () => {
    const id = await connect();
    call();
    await tell();
    assert.equal(hub.calls.length, 0);
    const dana = hub.contact({ firstname: 'Dana', phone: CALLER });
    call();
    await tell();
    assert.deepEqual(hub.calls.map((c) => c.to), [[dana.id]]);
    hub.contacts.length = 0;
    const other = hub.contact({ firstname: 'Dana again', phone: CALLER });
    call();
    await tell();
    assert.deepEqual(hub.calls[1].to, [other.id]);
    assert.equal(jobsOf(id).at(-1).status, 'done');
  });

  test('only the calls of the account, and of the numbers and lines that were chosen', async () => {
    const lineOf = (n) => one('SELECT id FROM extensions WHERE tenant_id = 1 AND number = ?', n).id;
    await connect(OURS, { lines: { dids: [], extensions: [lineOf('1002')] } });
    await connect(NEXT, {}, 4402);
    hub.contact({ firstname: 'Dana', phone: CALLER });
    const wanted = [call({ lines: ['1002'] }), call({ inbound: false, lines: ['1002'], ours: '+12165550199' }), call({ lines: ['1001', '1002'], answered: '1001' })];
    call({ lines: ['1001'] });
    call({ inbound: false, lines: ['1001'] });
    const theirs = call({ tenant: NEXT, ours: '+12165550177', lines: ['1002'] });
    await tell();
    const refs = hub.calls.map((c) => /PS-([\w.-]+)</.exec(c.properties.hs_call_body)[1]).sort();
    assert.deepEqual(refs, [...wanted.map((k) => `1-${k}`), `11-${theirs}`].sort());
  });

  test('only the kinds that were ticked', async () => {
    const id = await connect(OURS, { events: ['outbound'] });
    hub.contact({ firstname: 'Dana', phone: CALLER });
    call();
    call({ answered: '1001' });
    call({ inbound: false });
    text();
    await tell();
    assert.deepEqual(jobsOf(id).map((j) => j.kind), ['outbound']);
    assert.equal(hub.calls[0].properties.hs_call_title, 'Call to (310) 555-0100, no answer');
  });

  test('911, 933, 988, 711 and a dispatcher ringing back are not written and not looked up', async () => {
    const id = await connect(OURS, { crm: { unknown: 'create' } });
    for (const other of ['911', '933', '988', '711', '+1911']) {
      call({ other, inbound: false, answered: true });
      call({ other });
    }
    run("INSERT INTO emergency_calls (tenant_id, uniqueid, extension, callback_number, at) VALUES (1, 'e1', '1001', '+12165550100', datetime('now', '-10 minutes'))");
    call({ answered: '1001' });
    hub.got.length = 0;
    await tell();
    assert.deepEqual([jobsOf(id), hub.got, hub.calls, hub.contacts], [[], [], [], []]);
    for (const n of ['911', '933', '988', '711', '', 'anonymous', '1001', MAIN]) assert.equal(lookable(OURS, n), '', n);
  });

  test('texts as notes: that one came or went, and the words only where that was ticked', async () => {
    const id = await connect();
    const dana = hub.contact({ firstname: 'Dana', phone: CALLER });
    text();
    text({ direction: 'out' });
    await tell();
    assert.deepEqual(hub.notes.map((n) => n.properties.hs_note_body.replace(/<p>Ref.*/, '')), [
      '<p>Text from (310) 555-0100, to (216) 555-0100, Main line.</p>', '<p>Text to (310) 555-0100, from (216) 555-0100, Main line.</p>',
    ]);
    assert.deepEqual(hub.notes[0].to, [dana.id]);
    run("UPDATE connections SET settings = json_set(settings, '$.crm.words', json('true'))");
    text();
    find();
    assert.ok(!decrypt(jobsOf(id).at(-1).data).includes('private'), 'the words are not kept with what waits');
    await send();
    assert.match(hub.notes[2].properties.hs_note_body, /<p>my &lt;b&gt;private&lt;\/b&gt; words<\/p>/);
  });

  test('a link to the recording only where that was ticked', async () => {
    await connect();
    hub.contact({ firstname: 'Dana', phone: CALLER });
    const recorded = (answered = '1001') => {
      const key = call({ answered });
      run("INSERT INTO recordings (tenant_id, uniqueid, status, duration, started_at, path) VALUES (1, ?, 'stored', 12, datetime('now'), ?)", key, `${key}.wav`);
      return key;
    };
    recorded();
    await tell();
    assert.ok(!/Recording/.test(hub.calls[0].properties.hs_call_body));
    run("UPDATE connections SET settings = json_set(settings, '$.crm.recording_link', json('true'))");
    recorded();
    await tell();
    assert.match(hub.calls[1].properties.hs_call_body, /https:\/\/portal\.example\.com\/recordings\?id=\d+</);
    // A line that says it records has one of a call nobody took, with the ringing on it.
    recorded('');
    await tell();
    assert.match(hub.calls[2].properties.hs_call_title, /^Missed call/);
    assert.ok(!/Recording/.test(hub.calls[2].properties.hs_call_body));
  });
});

everyCrm({
  name: 'hubspot', connect, run, jobsOf, tell, send, keysOf, sealKeys, call, standIn: hub,
  person: (firstname) => hub.contact({ firstname, phone: CALLER }),
  entries: () => hub.calls.map((c) => c.properties.hs_call_body),
  people: () => hub.contacts.map((c) => c.properties.firstname),
  on: { find: /contacts\/search$/, add: /2026-09\/calls$/, has: /calls\/search$/, token: /token$/ },
});

describe('whose call it was', () => {
  test('by email, or as an administrator chose, also where somebody has left there since', async () => {
    const id = await connect();
    hub.contact({ firstname: 'Dana', phone: CALLER });
    hub.owners = [{ id: '901', email: 'Line-1001@Same.Example', firstName: 'A' }, { id: '902', email: 'x@same.example', firstName: 'B' }, { id: '903', email: 'gone@same.example', archived: true }];
    const users = ['1001', '1002'].map((n) => {
      const user = run("INSERT INTO users (tenant_id, name, email, password_hash, role, status) VALUES (1, ?, ?, 'x', 'user', 'active')", n, `line-${n}@same.example`).lastInsertRowid;
      run('UPDATE extensions SET user_id = ? WHERE tenant_id = 1 AND number = ?', user, n);
      return user;
    });
    const owner = async (o) => {
      call(o);
      await tell();
      return hub.calls.at(-1).properties.hubspot_owner_id;
    };
    assert.equal(await owner({ answered: '1001' }), '901');
    assert.equal(await owner({ answered: '1002' }), undefined);
    assert.equal(await owner({ lines: ['1001'] }), '901', 'missed by one line');
    assert.equal(await owner({ lines: ['1001', '1002'] }), undefined, 'missed by a group');
    const choose = (user, o) => run('INSERT OR REPLACE INTO connection_people (connection_id, user_id, owner_id) VALUES (?, ?, ?)', id, user, o);
    choose(users[1], '902');
    choose(users[0], 'none');
    assert.equal(await owner({ answered: '1002' }), '902');
    assert.equal(await owner({ answered: '1001' }), undefined);
    // Out of HubSpot since our list was read: written all the same.
    hub.owners = hub.owners.filter((o) => o.id !== '902');
    assert.equal(await owner({ answered: '1002' }), undefined);
    assert.equal(hub.calls.length, 7);
    assert.ok(jobsOf(id).every((j) => j.status === 'done'));
  });
});

describe('once, whatever happens to the answer', () => {
  test('it was written and the answer was lost: looked for, and not written twice', async () => {
    const id = await connect();
    hub.contact({ firstname: 'Dana', phone: CALLER });
    call();
    hub.next.push({ on: /2026-09\/calls$/, lost: true });
    await tell();
    assert.deepEqual([hub.calls.length, jobsOf(id)[0].status], [1, 'pending']);
    await send();
    assert.deepEqual([hub.calls.length, jobsOf(id)[0].status], [1, 'done']);
  });

  test('also after it was given up and somebody pressed Try again; and one that did not arrive is written then', async () => {
    const id = await connect();
    hub.contact({ firstname: 'Dana', phone: CALLER });
    call();
    call();
    hub.next.push({ on: /2026-09\/calls$/, lost: true });
    find();
    run('UPDATE connector_jobs SET attempts = 8 WHERE id = ?', jobsOf(id)[0].id);
    await send();
    assert.deepEqual([hub.calls.length, jobsOf(id)[0].status], [1, 'failed']);
    assert.equal(jobs.retryJob(id, jobsOf(id)[0].id).status, 'pending');
    hub.next.push({ on: /2026-09\/calls$/, silent: true });
    await send();
    await send();
    await send();
    assert.deepEqual([hub.calls.length, jobsOf(id).map((j) => j.status)], [2, ['done', 'done']]);
  });

  test('the portal stopped while it was being written', async () => {
    const id = await connect();
    hub.contact({ firstname: 'Dana', phone: CALLER });
    call();
    await tell();
    // As it is left when the process dies before the answer is written down.
    run("UPDATE connector_jobs SET status = 'sending', started_at = ?, data = (SELECT data FROM connector_jobs LIMIT 1), finished_at = NULL", Date.now() - 200_000);
    assert.equal(jobsOf(id)[0].unsure, 1);
    const notice = services.PROVIDERS.hubspot;
    assert.equal(await notice.has(row(id), 'calls', { at: Date.parse(hub.calls[0].properties.hs_timestamp), ref: /Ref (.*)<\/p>/.exec(hub.calls[0].properties.hs_call_body)[1] }), true);
    assert.equal(await notice.has(row(id), 'calls', { at: Date.parse(hub.calls[0].properties.hs_timestamp), ref: 'PS-1-1798489.1' }), false, 'the beginning of another reference');
  });
});

describe('the key', () => {
  test('one for everybody who needs it at once, and the new refresh token is kept', async () => {
    const id = await connect();
    hub.rotate = true;
    const { refresh } = keysOf(id);
    hub.expire();
    run('UPDATE connections SET credential = ?', sealKeys({ ...keysOf(id), until: 0 }));
    hub.next.push({ on: /token$/, wait: 100 });
    const keys = await Promise.all(Array.from({ length: 5 }, () => keyFor(id)));
    assert.equal(new Set(keys).size, 1);
    assert.equal(hub.renewed, 1);
    assert.notEqual(keysOf(id).refresh, refresh);
    assert.equal(row(id).lease_until, 0);
  });

  test('two processes at once: one renews, and the other uses what it got', async () => {
    const id = await connect();
    hub.rotate = true;
    hub.expire();
    run('UPDATE connections SET credential = ?', sealKeys({ ...keysOf(id), until: 0 }));
    hub.next.push({ on: /token$/, wait: 1500 });
    const file = path.join(dir, 'other.mjs');
    fs.writeFileSync(file, `const { keyFor } = await import(${JSON.stringify(new URL('../src/services/connectors/tokens.js', import.meta.url).href)}); console.log('KEY ' + await keyFor(${id})); process.exit(0);`);
    const others = [0, 1].map(() => new Promise((done, fail) => {
      const child = spawn(process.execPath, [file], { env: process.env });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('exit', () => { const key = /KEY (\S+)/.exec(out)?.[1]; key ? done(key) : fail(new Error(err)); });
    }));
    const keys = await Promise.all([...others, new Promise((r) => setTimeout(r, 400)).then(() => keyFor(id))]);
    assert.equal(new Set(keys).size, 1, keys.join(' '));
    assert.equal(hub.renewed, 1);
    assert.ok(hub.refresh.has(keysOf(id).refresh));
  });

  test('stopped half way: the lease runs out, and the refresh token that was there still works', async () => {
    const id = await connect();
    hub.expire();
    run("UPDATE connections SET credential = ?, lease_until = ?, lease_by = 'one that died'", sealKeys({ ...keysOf(id), until: 0 }), Date.now() + 700);
    assert.ok(await keyFor(id));
    assert.equal(row(id).lease_by, '');
  });

  test('no answer, a fault and a wrong secret of ours are not the end of it', async () => {
    const id = await connect();
    hub.contact({ firstname: 'Dana', phone: CALLER });
    hub.expire();
    run('UPDATE connections SET credential = ?', sealKeys({ ...keysOf(id), until: 0 }));
    const { refresh } = keysOf(id);
    call();
    for (const said of [{ silent: true }, { status: 500 }, { status: 502, body: '<html>' }, { status: 200, body: 'nonsense' }, { status: 429 }, { status: 400, body: { error: 'invalid_client', status: 'BAD_CLIENT_SECRET' } }, { lost: true }]) {
      hub.next.push({ on: /token$/, ...said });
      await tell();
      assert.deepEqual([row(id).status, keysOf(id).refresh, jobsOf(id)[0].status], ['ok', refresh, 'pending'], JSON.stringify(said));
    }
    await send();
    assert.equal(hub.calls.length, 1);
    assert.equal(mails().length, 0);
  });

  test('turned down once is not believed; again minutes later it is, somebody is told, and what happens waits', async () => {
    const id = await connect();
    hub.contact({ firstname: 'Dana', phone: CALLER });
    hub.removeApp();
    call();
    await tell();
    assert.equal(row(id).status, 'ok');
    await send();
    assert.equal(row(id).status, 'ok', 'a minute later');
    const keys = keysOf(id);
    run('UPDATE connections SET credential = ?', sealKeys({ ...keys, refusedAt: keys.refusedAt - 200_000 }));
    await send();
    assert.deepEqual([row(id).status, row(id).status_reason, jobsOf(id)[0].status], ['reconnect', 'signed_out', 'pending']);
    await noticesSettled();
    assert.equal(mails().length, 1);
    assert.match(mails()[0], /Connect HubSpot again/);
    // What happens meanwhile waits, and nothing is asked of HubSpot.
    call({ answered: '1001' });
    hub.got.length = 0;
    await tell();
    assert.deepEqual([hub.got.length, jobsOf(id).map((j) => j.status)], [0, ['pending', 'pending']]);
    // The same one again goes on where it was.
    assert.equal(await connect(OURS, null), id);
    assert.equal(row(id).status, 'ok');
    await send();
    assert.equal(hub.calls.length, 2);
    await noticesSettled();
    assert.equal(mails().length, 1);
  });

  test('nobody connects it again for three days: it stops, and says so', async () => {
    const id = await connect();
    call();
    find();
    services.askAgain(id);
    jobs.sweepConnectors();
    assert.equal(row(id).status, 'reconnect');
    run("UPDATE connections SET status_at = datetime('now', '-73 hours')");
    jobs.sweepConnectors();
    assert.deepEqual([row(id).status, jobsOf(id).map((j) => [j.status, j.reason])], ['stopped', [['failed', 'stopped']]]);
  });

  test('connected again while the old key was being turned down', async () => {
    const id = await connect();
    const old = keysOf(id);
    hub.removeApp();
    run('UPDATE connections SET credential = ?', sealKeys({ ...old, until: 0, refusedAt: Date.now() - 600_000 }));
    hub.next.push({ on: /token$/, wait: 300, status: 400, body: { error: 'invalid_grant', status: 'BAD_REFRESH_TOKEN' } });
    const asking = keyFor(id).catch((err) => err);
    await new Promise((r) => setTimeout(r, 100));
    await connect(OURS, null);
    assert.equal((await asking).meaning, 'later');
    assert.ok(hub.refresh.has(keysOf(id).refresh), 'the new one is not written over');
    assert.ok(await keyFor(id));
  });

  test('a key that is turned down before its time is renewed once, and the call goes out', async () => {
    const id = await connect();
    hub.contact({ firstname: 'Dana', phone: CALLER });
    hub.expire();
    call();
    await tell();
    assert.deepEqual([hub.calls.length, hub.renewed, jobsOf(id)[0].attempts], [1, 1, 1]);
  });
});

describe('the queue', () => {
  test('a limit is waited for, a day’s limit an hour, and neither is an attempt', async () => {
    const id = await connect();
    hub.contact({ firstname: 'Dana', phone: CALLER });
    call();
    const wait = async (said) => {
      hub.next.push({ on: /contacts\/search$/, ...said });
      await tell();
      assert.deepEqual([jobsOf(id)[0].status, jobsOf(id)[0].attempts, row(id).failures], ['pending', 0, 0]);
      return Math.round((row(id).blocked_until - Date.now()) / 1000);
    };
    assert.ok(Math.abs((await wait({ status: 429, body: { policyName: 'TEN_SECONDLY_ROLLING' } })) - 10) <= 1);
    assert.ok(Math.abs((await wait({ status: 429, body: { policyName: 'DAILY' } })) - 3600) <= 2);
    assert.ok(Math.abs((await wait({ status: 477, headers: { 'retry-after': '40' } })) - 40) <= 1);
    await send();
    assert.equal(hub.calls.length, 1);
  });

  test('without a permission it says so, and twenty in a row stop it', async () => {
    const id = await connect();
    hub.contact({ firstname: 'Dana', phone: CALLER });
    for (let i = 0; i < 20; i += 1) call();
    for (let i = 0; i < 20; i += 1) hub.next.push({ on: /2026-09\/calls$/, status: 403, body: { category: 'MISSING_SCOPES' } });
    await tell();
    assert.deepEqual([row(id).status, row(id).status_reason, jobsOf(id)[0].reason], ['stopped', 'no_permission', 'no_permission']);
    await noticesSettled();
    assert.match(mails()[0], /Calls are no longer written to HubSpot/);
  });

  test('a test reads and writes nothing; one that is let in again goes on', async () => {
    const id = await connect();
    hub.got.length = 0;
    assert.equal((await jobs.sendTest(row(id))).status, 'done');
    assert.deepEqual(hub.got.map((g) => `${g.method} ${g.path}`), ['GET /crm/owners/2026-09']);
    services.askAgain(id);
    assert.equal((await jobs.sendTest(row(id))).status, 'done');
    assert.equal(row(id).status, 'ok');
    hub.removeApp();
    assert.deepEqual((({ status, reason }) => [status, reason])(await jobs.sendTest(row(id))), ['failed', 'signed_out']);
  });

  test('an account that began to hold health information: nothing more, not even what waited', async () => {
    const id = await connect();
    hub.contact({ firstname: 'Dana', phone: CALLER });
    call();
    find();
    run('UPDATE tenants SET phi_mode = 1 WHERE id = 1');
    hub.got.length = 0;
    await tell();
    assert.deepEqual([hub.got.length, jobsOf(id).map((j) => j.reason)], [0, ['health']]);
  });

  test('disconnected: the approval is given back, unless another account here uses the same', async () => {
    const [ours, theirs] = [await connect(), await connect(NEXT)];
    const { refresh } = keysOf(theirs);
    services.disconnect(row(ours));
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(hub.refresh.has(refresh));
    services.disconnect(row(theirs));
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(!hub.refresh.has(refresh));
    assert.equal(asked(/refresh-tokens/).length, 1);
  });
});

test('who a number is: remembered for a while, nobody as well for whoever is in a hurry', async () => {
  const c = row(await connect());
  const dana = hub.contact({ firstname: 'Dana', lastname: 'Reeves', company: 'Acme', phone: '1 (310) 555-0100 ' });
  hub.contact({ firstname: 'Longer', phone: '+443105550100' });
  const expected = [{ id: dana.id, name: 'Dana Reeves', company: 'Acme', link: `https://app.hubspot.com/contacts/4401/record/0-1/${dana.id}` }];
  assert.deepEqual(await peopleWith(c, lookable(OURS, CALLER)), expected);
  assert.deepEqual(await peopleWith(c, '3105550100', { quick: true }), expected);
  assert.equal(asked(/contacts\/search/).length, 1);
  assert.deepEqual(await peopleWith(c, '2125550111', { quick: true }), []);
  assert.deepEqual(await peopleWith(c, '2125550111', { quick: true }), []);
  assert.equal(asked(/contacts\/search/).length, 2);
  await peopleWith(c, '2125550111');
  assert.equal(asked(/contacts\/search/).length, 3);
  const abroad = hub.contact({ firstname: 'Lena', phone: '+4930123456789' });
  assert.deepEqual((await peopleWith(c, lookable(OURS, '+49 30 123456789'))).map((p) => p.id), [abroad.id]);
});
