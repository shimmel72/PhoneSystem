import { after, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { BACK, CALLER, MAIN, NEXT, OURS, crmPortal } from './helpers/crm-calls.js';
import { everyCrm } from './helpers/every-crm.js';
import { zendeskStandIn } from './helpers/zendesk-stand-in.js';

/**
 * What Zendesk is told, and where it is asked. What holds for every CRM is in
 * connector-hubspot.test.js.
 *
 * What has to hold here. A call is one ticket, for the customer who has the
 * number, and that customer is never written to. Nothing that was typed or sent
 * back makes the portal ask any address but one of Zendesk's. Its refresh token
 * works once, so none may be lost; and one nobody uses is forgotten there, so
 * it is used.
 */

const zen = await zendeskStandIn();
const p = await crmPortal('zendesk', zen);
const { services, jobs, call, text, tell, find, send, jobsOf, keysOf, row, run } = p;
const { keyFor, sealKeys } = await import('../src/services/connectors/tokens.js');
const { CrmLookup, peopleWith } = await import('../src/services/connectors/contacts.js');
const zendesk = services.PROVIDERS.zendesk;
const app = { clientId: zen.clientId, clientSecret: zen.clientSecret, redirectUri: BACK };

/** Connects as the way back from Zendesk does it: with keys it really gave. */
async function connect(tenantId = OURS, settings = {}) {
  const url = zendesk.authorizeUrl({ ...app, state: 's', place: 'acme' });
  const code = new URL((await fetch(url, { redirect: 'manual' })).headers.get('location')).searchParams.get('code');
  const { connection: c } = services.connect({ tenantId, provider: 'zendesk', ...(await zendesk.redeem({ ...app, code, place: 'acme' })), by: 'boss' });
  if (settings) p.choose(c.id, settings);
  return c.id;
}
const ticketOf = (key) => zen.tickets.find((t) => t.external_id === `PS-1-${key}`);

after(() => p.close());
beforeEach(async () => {
  await p.reset();
  zen.removeApp();
  for (const k of ['got', 'next', 'users', 'identities', 'tickets', 'strays']) zen[k].length = 0;
  Object.assign(zen, { renewed: 0, slowSearch: false, agents: [{ id: 901, name: 'Dana', email: 'dana@acme.example', role: 'agent', role_type: 0, active: true }] });
});

describe('where it asks', () => {
  test('the name of a Zendesk, as somebody types it, and nothing else', () => {
    for (const typed of ['acme', ' Acme ', 'acme.zendesk.com', 'https://acme.zendesk.com', 'https://acme.zendesk.com/agent/dashboard?x=1']) assert.equal(zendesk.placeOf(typed), 'acme', typed);
    for (const typed of [
      '', 'www', 'www.zendesk.com', '-acme', 'a'.repeat(64), 'acme.example.com', 'acme.zendesk.com.example.com', 'https://example.com/acme.zendesk.com', 'https://example.com/.zendesk.com', 'acme/../x', 'acme#.zendesk.com',
      'acme?.zendesk.com', 'user@acme', 'acme:443', 'http://acme.zendesk.com', '127.0.0.1', 'localhost/', 'https://127.0.0.1/.zendesk.com/', 'acme.zendesk.com:8080', 'acme.zendesk.com\n.example.com', 'acme\\x', 'аcme', 'a%2eb', null, undefined, {},
    ]) assert.equal(zendesk.placeOf(typed), '', JSON.stringify(typed));
  });

  test('a place on the row that is not a name is asked nothing and told no key', async () => {
    const id = await connect();
    zen.customer({ name: 'Dana', phone: CALLER });
    for (const place of ['example.com/', 'acme.example.com', 'x@example.com', '', '169.254.169.254', '../../x', 'ACME']) {
      run('UPDATE connections SET place = ?', place);
      zen.got.length = 0;
      await assert.rejects(peopleWith(row(id), '3105550100', { fresh: true }), { meaning: 'refused' }, place);
      assert.throws(() => zendesk.authorizeUrl({ ...app, state: 's', place }));
      await assert.rejects(zendesk.redeem({ ...app, code: 'x', place }));
      await assert.rejects(zendesk.renew({ ...app, refresh: 'x', place }));
      await assert.rejects(zendesk.revoke(JSON.stringify(keysOf(id)), { place, app: () => app }));
      assert.deepEqual([zen.got, zen.strays], [[], []], place);
    }
  });

  test('a customer of theirs who approves it connects nothing', async () => {
    const was = zen.me;
    zen.me = { id: 77, role: 'end-user' };
    await assert.rejects(connect(), /no agent/);
    zen.me = was;
  });
});

describe('what is written there', () => {
  test('a ticket for each call, for the customer, and only as an internal note', async () => {
    const id = await connect();
    const dana = zen.customer({ name: 'Dana', phone: '(310) 555-0100' });
    const keys = [call({ lines: ['1001', '1002'], answered: '1002', talked: 65 }), call({ lines: ['1001', '1002'] }), call({ inbound: false, answered: true, talked: 7 })];
    await tell();
    await tell();
    assert.equal(zen.tickets.length, 3, JSON.stringify(jobsOf(id)));
    const [took, lost, made] = keys.map(ticketOf);
    assert.deepEqual([took.subject, took.requester_id, took.tags], ['Call from (310) 555-0100', dana.id, ['phone', 'answered_call']]);
    assert.match(took.comment.html_body, new RegExp(`^<p>\\w{3}, \\w{3} \\d+, \\d+:\\d\\d [AP]M \\w+, 1 min 5 s\\.</p><p>To \\(216\\) 555-0100, Main line\\.</p><p>Answered by 1002 Line 1002\\.</p><p>Ref PS-1-${keys[0]}</p>$`));
    assert.deepEqual([lost.subject, lost.tags[1]], ['Missed call from (310) 555-0100', 'missed_call']);
    assert.match(lost.comment.html_body, /Rang 1001 Line 1001, 1002 Line 1002\./);
    assert.deepEqual([made.subject, made.tags[1]], ['Call to (310) 555-0100', 'outgoing_call']);
    assert.match(made.comment.html_body, /, 7 s\./);
    assert.ok(zen.tickets.every((t) => t.comment.public === false), 'a public note is sent to the customer by email');
    assert.ok(jobsOf(id).every((j) => j.status === 'done' && j.data === ''));
  });

  test('missed calls and voicemail until somebody chooses otherwise', async () => {
    const id = await connect(OURS, null);
    run("UPDATE connections SET told_since = datetime('now', '-1 day')");
    zen.customer({ name: 'Dana', phone: CALLER });
    call({ answered: '1001' });
    call({ inbound: false, answered: true });
    call();
    text();
    await tell();
    assert.deepEqual(jobsOf(id).map((j) => j.kind), ['missed']);
    const box = p.one("SELECT id FROM voicemail_boxes WHERE tenant_id = 1 AND mailbox = '1001'").id;
    call();
    run("INSERT INTO voicemail_messages (tenant_id, box_id, folder, caller_id_num, called_number, duration, transcript, path, received_at, created_at) VALUES (1, ?, 'INBOX', '3105550100', ?, 42, 'my private words', 'v1', ?, datetime('now', '-45 seconds'))",
      box, MAIN, new Date(Date.now() - 110_000).toISOString());
    await tell();
    assert.deepEqual([zen.tickets.at(-1).subject, zen.tickets.at(-1).tags[1]], ['Voicemail from (310) 555-0100', 'voicemail']);
    assert.match(zen.tickets.at(-1).comment.html_body, /They left a voicemail\./);
    assert.ok(!JSON.stringify(zen.got).includes('private'));
  });

  test('what a caller calls themselves is words: no markup, and nothing Zendesk would fill in', async () => {
    await connect(OURS, { crm: { unknown: 'create', words: true } });
    call({ clid: '"{{ticket.requester.email}} {{{x}}} {%y%} <b>" <+13105550100>' });
    await tell();
    text();
    await tell();
    assert.equal(zen.tickets.length, 2);
    const seen = JSON.stringify([zen.users, zen.tickets]);
    assert.ok(!/\{[{%]/.test(seen), seen);
    assert.ok(!zen.tickets.some((t) => /<b>/.test(t.comment.html_body)));
    assert.match(zen.tickets[1].comment.html_body, /my &lt;b&gt;private&lt;\/b&gt; \{ \{words\}\}/);
  });

  test('found by a second number, however written; and never a number that only holds it, an agent, or somebody deleted', async () => {
    await connect();
    zen.customer({ name: 'Longer', phone: '+443105550100' });
    zen.customer({ name: 'Gone', phone: CALLER, active: false });
    zen.customer({ name: 'Colleague', phone: CALLER, role: 'agent' });
    const dana = zen.customer({ name: 'Dana', phone: '+1 212 555 0100' }, '1-310-555-0100');
    call();
    await tell();
    assert.deepEqual(zen.tickets.map((t) => t.requester_id), [dana.id]);
    const [seen] = await new CrmLookup().find(OURS, CALLER);
    assert.deepEqual(seen, { name: 'Dana', company: '', link: `https://acme.zendesk.com/agent/users/${dana.id}`, service: 'Zendesk' });
  });

  test('beside a CRM that comes first and does not answer: the name comes from here all the same', async () => {
    p.services.saveApp('hubspot', { enabled: true, client_id: 'h', client_secret: 'h' }, 'owner');
    run("INSERT INTO connections (tenant_id, provider, external_id, name, credential) VALUES (1, 'hubspot', '4401', 'acme', ?)", sealKeys({ access: 'k', refresh: 'r', until: Date.now() + 3_600_000 }));
    await connect();
    zen.customer({ name: 'Dana', phone: CALLER });
    const crm = new CrmLookup();
    assert.equal(crm.settled(OURS, CALLER), false);
    assert.deepEqual((await crm.find(OURS, CALLER)).map((x) => [x.name, x.service]), [['Dana', 'Zendesk']]);
    assert.deepEqual([crm.known(OURS, CALLER).length, crm.settled(OURS, CALLER), zen.strays], [1, false, ['api.hubapi.com']], 'and HubSpot is asked again with the next call');
    assert.deepEqual([crm.settled(NEXT, CALLER), crm.known(NEXT, CALLER)], [true, []]);
  });

  test('several with that number: the first, and who else', async () => {
    await connect();
    const [a] = [zen.customer({ name: 'Dana', phone: CALLER }), zen.customer({ name: 'Ed', phone: CALLER }), zen.customer({ name: '', phone: CALLER })];
    call();
    await tell();
    assert.equal(zen.tickets[0].requester_id, a.id);
    assert.match(zen.tickets[0].comment.html_body, /<p>Also with this number in Zendesk: Ed, somebody without a name\.<\/p>/);
  });

  test('nobody has the number: left out, a ticket all the same, or a new customer, as was chosen', async () => {
    const id = await connect();
    call();
    await tell();
    assert.deepEqual([zen.tickets.length, jobsOf(id).map((j) => [j.status, j.reason])], [0, [['skipped', 'no_contact']]]);
    p.choose(id, { crm: { unknown: 'log' } });
    call({ other: 'anonymous' });
    await tell();
    assert.ok(!('requester_id' in zen.tickets[0]));
    p.choose(id, { crm: { unknown: 'create' } });
    zen.slowSearch = true;
    call({ other: '+13105550122', clid: '"NEW PERSON" <+13105550122>' });
    call({ other: '+13105550122', clid: '"NEW PERSON" <+13105550122>' });
    await tell();
    assert.deepEqual(zen.users.map((u) => [u.name, u.phone, u.role, u.skip_verify_email]), [['NEW PERSON', '+13105550122', 'end-user', true]]);
    assert.deepEqual(zen.tickets.slice(1).map((t) => t.requester_id), [zen.users[0].id, zen.users[0].id]);
  });

  test('assigned to the agent with the same email, and left unassigned rather than lost', async () => {
    const id = await connect();
    zen.customer({ name: 'Dana', phone: CALLER });
    p.holder('1001', 'dana@acme.example');
    p.holder('1002', 'light@acme.example');
    zen.agents.push({ id: 902, name: 'Light', email: 'light@acme.example', role: 'agent', role_type: 1, active: true });
    const assignee = async (o) => { call(o); await tell(); return zen.tickets.at(-1).assignee_id; };
    assert.equal(await assignee({ answered: '1001' }), 901);
    assert.equal(await assignee({ answered: '1002' }), undefined, 'a light agent is given no tickets');
    // Still in their list, and turned down for another reason.
    zen.next.push(...[1, 2].map(() => ({ on: /tickets$/, status: 422, body: { error: 'RecordInvalid' } })));
    assert.equal(await assignee({ answered: '1001' }), undefined);
    assert.equal(zen.tickets.length, 3);
    assert.ok(jobsOf(id).every((j) => j.status === 'done'));
  });

  test('911, 933, 988, 711 and a dispatcher ringing back are not written and not looked up', async () => {
    const id = await connect(OURS, { crm: { unknown: 'create' } });
    for (const other of ['911', '933', '988', '711', '+1911']) {
      call({ other, inbound: false, answered: true });
      call({ other });
    }
    run("INSERT INTO emergency_calls (tenant_id, uniqueid, extension, callback_number, at) VALUES (1, 'e1', '1001', ?, datetime('now', '-10 minutes'))", MAIN);
    call({ answered: '1001' });
    zen.got.length = 0;
    await tell();
    assert.deepEqual([jobsOf(id), zen.got, zen.tickets, zen.users], [[], [], [], []]);
  });

  test('two accounts for one Zendesk: each its own calls, and one that leaves takes only its own approval', async () => {
    await connect();
    const theirs = await connect(NEXT);
    zen.customer({ name: 'Dana', phone: CALLER });
    const [a, b] = [call(), call({ tenant: NEXT, ours: '+12165550177' })];
    await tell();
    assert.deepEqual(zen.tickets.map((t) => t.external_id).sort(), [`PS-1-${a}`, `PS-11-${b}`]);
    services.disconnect(row(theirs));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(zen.refresh.size, 1);
    call();
    await tell();
    assert.equal(zen.tickets.length, 3);
  });
});

everyCrm({
  name: 'zendesk', connect, run, jobsOf, tell, send, keysOf, sealKeys, call, standIn: zen,
  person: (name) => zen.customer({ name, phone: CALLER }),
  entries: () => zen.tickets.map((t) => t.comment.html_body),
  people: () => zen.users.map((u) => u.name),
  on: { find: /users\/search$/, add: /tickets$/, has: /tickets$/, token: /oauth\/tokens$/ },
});

describe('once, and the key', () => {
  test('made and the answer lost: looked for by its reference, and not made twice', async () => {
    const id = await connect();
    zen.customer({ name: 'Dana', phone: CALLER });
    call();
    zen.next.push({ on: /tickets$/, lost: true });
    await tell();
    assert.deepEqual([zen.tickets.length, jobsOf(id)[0].status], [1, 'pending']);
    await send();
    assert.deepEqual([zen.tickets.length, jobsOf(id)[0].status], [1, 'done']);
  });

  test('too much at once, a conflict and a fault wait; no permission does not', async () => {
    const id = await connect();
    zen.customer({ name: 'Dana', phone: CALLER });
    call();
    find();
    for (const [said, wait] of [[{ status: 429, headers: { 'retry-after': '93' } }, 93], [{ status: 409, body: { error: { title: 'Conflict' } } }, 60], [{ status: 503 }, 300]]) {
      zen.next.push({ on: /search$/, ...said });
      await send();
      assert.equal(jobsOf(id)[0].status, 'pending');
      assert.ok(Math.abs(row(id).blocked_until - Date.now() - wait * 1000) < 3000, `${said.status}: ${row(id).blocked_until - Date.now()}`);
    }
    zen.next.push({ on: /tickets$/, status: 403, body: { error: 'Forbidden' } });
    await send();
    assert.deepEqual([jobsOf(id)[0].status, jobsOf(id)[0].reason], ['failed', 'no_permission']);
  });

  test('the new refresh token is kept before the key is used, and one for everybody at once', async () => {
    const id = await connect();
    zen.expire();
    run('UPDATE connections SET credential = ?', sealKeys({ ...keysOf(id), until: 0 }));
    const old = keysOf(id).refresh;
    const keys = await Promise.all([1, 2, 3, 4].map(() => keyFor(id)));
    assert.deepEqual([new Set(keys).size, zen.renewed], [1, 1]);
    assert.notEqual(keysOf(id).refresh, old);
    assert.ok(zen.refresh.has(keysOf(id).refresh));
  });

  test('used before it is forgotten: only what has been quiet for days, and an approval that is over is said so', async () => {
    const id = await connect();
    await jobs.keepConnected();
    assert.equal(zen.renewed, 0);
    const quiet = (days) => run('UPDATE connections SET credential = ?', sealKeys({ ...keysOf(id), until: Date.now() - days * 86_400_000 }));
    quiet(4);
    await jobs.keepConnected();
    assert.equal(zen.renewed, 0);
    quiet(6);
    await jobs.keepConnected();
    assert.equal(zen.renewed, 1);
    assert.ok(keysOf(id).until > Date.now());
    // For an account that nothing may leave, nothing is asked at all.
    quiet(6);
    run('UPDATE tenants SET phi_mode = 1');
    await jobs.keepConnected();
    assert.equal(zen.renewed, 1);
    run('UPDATE tenants SET phi_mode = 0');
    zen.removeApp();
    await jobs.keepConnected();
    assert.equal(row(id).status, 'ok', 'said once');
    run('UPDATE connections SET credential = ?', sealKeys({ ...keysOf(id), refusedAt: Date.now() - 3_600_000 }));
    await jobs.keepConnected();
    assert.equal(row(id).status, 'reconnect');
    await p.noticesSettled();
    assert.match(p.mails()[0], /Connect Zendesk again/);
  });

  test('disconnected: the approval is given back, also with a key that has run out', async () => {
    let id = await connect();
    services.disconnect(row(id));
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual([zen.refresh.size, zen.access.size], [0, 0]);
    id = await connect();
    zen.expire();
    run('UPDATE connections SET credential = ?', sealKeys({ ...keysOf(id), until: 0 }));
    services.disconnect(row(id));
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual([zen.refresh.size, zen.access.size], [0, 0]);
  });
});
