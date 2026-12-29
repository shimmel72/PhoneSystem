import { after, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { BACK, CALLER, MAIN, NEXT, OURS, crmPortal } from './helpers/crm-calls.js';
import { everyCrm } from './helpers/every-crm.js';
import { zohoStandIn } from './helpers/zoho-stand-in.js';

/**
 * What Zoho CRM is told, and where it is asked. What holds for every CRM is in
 * connector-hubspot.test.js.
 *
 * What has to hold here. A call is one entry beside the contact or the lead
 * who has the number. Zoho's customers live in data centres with addresses of
 * their own, and the portal asks the right one of them and never an address
 * that somebody wrote on the way back. And a refusal is seen for one, although
 * Zoho sends some with a 200.
 */

const zoho = await zohoStandIn();
const p = await crmPortal('zoho', zoho);
const { services, jobs, call, text, tell, find, send, jobsOf, keysOf, row, run } = p;
const { keyFor, sealKeys } = await import('../src/services/connectors/tokens.js');
const { CrmLookup, peopleWith } = await import('../src/services/connectors/contacts.js');
const provider = services.PROVIDERS.zoho;
const app = { clientId: zoho.clientId, clientSecret: zoho.clientSecret, redirectUri: BACK };

/** Connects as the way back from Zoho does it: with keys it really gave. */
async function connect(tenantId = OURS, settings = {}) {
  const back = new URL((await fetch(provider.authorizeUrl({ ...app, state: 's' }), { redirect: 'manual' })).headers.get('location'));
  const query = Object.fromEntries(back.searchParams);
  const { connection: c } = services.connect({ tenantId, provider: 'zoho', ...(await provider.redeem({ ...app, code: query.code, query, place: '' })), by: 'boss' });
  if (settings) p.choose(c.id, settings);
  return c.id;
}
const callOf = (key) => zoho.Calls.find((c) => c.Description.endsWith(`Ref PS-1-${key}`));

after(() => p.close());
beforeEach(async () => {
  await p.reset();
  zoho.removeApp();
  for (const k of ['got', 'next', 'strays', 'Contacts', 'Leads', 'Calls', 'Notes']) zoho[k].length = 0;
  Object.assign(zoho, { place: 'us', renewed: 0, slowSearch: false, asWritten: false, noLeads: false, minutes: /^\d{2,}:[0-5]\d$/, users: [{ id: '554023000000235011', full_name: 'Dana Reeves', email: 'dana@acme.example' }] });
});

describe('where it asks', () => {
  test('in the customer’s own data centre, for keys, for everything else and in the link', async () => {
    for (const [place, accounts, api, link] of [['us', 'accounts.zoho.com', 'www.zohoapis.com', 'crm.zoho.com'], ['eu', 'accounts.zoho.eu', 'www.zohoapis.eu', 'crm.zoho.eu'], ['ca', 'accounts.zohocloud.ca', 'www.zohoapis.ca', 'crm.zohocloud.ca'], ['au', 'accounts.zoho.com.au', 'www.zohoapis.com.au', 'crm.zoho.com.au']]) {
      run('DELETE FROM connections');
      zoho.got.length = 0;
      zoho.Contacts.length = 0;
      zoho.place = place;
      const id = await connect();
      const dana = zoho.contact({ Full_Name: 'Dana Reeves', Phone: CALLER });
      zoho.expire();
      run('UPDATE connections SET credential = ?', sealKeys({ ...keysOf(id), until: 0 }));
      const [seen] = await peopleWith(row(id), '3105550100', { fresh: true });
      assert.equal(seen.link, `https://${link}/crm/org808232144/tab/Contacts/${dana.id}`);
      assert.deepEqual([row(id).place, new Set(zoho.got.map((g) => g.host)), zoho.strays], [place, new Set([accounts, api]), []], place);
    }
  });

  test('an address or a name nobody knows on the way back: nothing is asked and no secret leaves', async () => {
    for (const query of [{ location: 'evil' }, { location: 'example.com' }, { location: '__proto__' }, { location: 'constructor' }, { location: ['us', 'eu'] }, { location: { a: 1 } }, { location: 'cn', 'accounts-server': 'https://accounts.zoho.com.cn' }]) {
      await assert.rejects(provider.redeem({ ...app, code: 'x', query }), { meaning: 'refused' }, JSON.stringify(query));
    }
    assert.deepEqual([zoho.got, zoho.strays], [[], []]);
    // Only an address without a name: one of Zoho's says which it is, and any other is not asked.
    for (const server of ['https://accounts.zoho.com.evil.example', 'https://evil.example/accounts.zoho.eu', ['https://accounts.zoho.eu'], undefined]) await assert.rejects(provider.redeem({ ...app, code: 'x', query: { 'accounts-server': server } }));
    assert.deepEqual([new Set(zoho.got.map((g) => g.host)), zoho.strays], [new Set(['accounts.zoho.com']), []]);
    await assert.rejects(provider.redeem({ ...app, code: 'x', query: { 'accounts-server': 'https://accounts.zoho.eu' } }));
    assert.deepEqual(zoho.strays, ['accounts.zoho.eu']);
  });

  test('a place on the row that is none is asked nothing and told no key', async () => {
    const id = await connect();
    zoho.got.length = 0;
    for (const place of ['', 'example.com', 'US', 'constructor']) {
      run('UPDATE connections SET place = ?', place);
      await assert.rejects(peopleWith(row(id), '3105550100', { fresh: true }), { meaning: 'refused' }, place);
      await assert.rejects(provider.renew({ ...app, refresh: 'x', place }));
      await assert.rejects(provider.revoke(JSON.stringify(keysOf(id)), { place }));
    }
    assert.deepEqual([zoho.got, zoho.strays], [[], []]);
  });
});

everyCrm({
  name: 'zoho', connect, run, jobsOf, tell, send, keysOf, sealKeys, call, standIn: zoho,
  person: (name) => zoho.contact({ Full_Name: name, Phone: CALLER }),
  entries: () => zoho.Calls.map((c) => c.Description),
  people: () => zoho.Contacts.map((c) => c.Full_Name ?? c.Last_Name),
  on: { find: /\/search$/, add: /\/Calls$/, has: /coql$/, token: /v2\/token$/ },
});

describe('what is written there', () => {
  test('each call once, beside the contact, as Zoho has its calls', async () => {
    const id = await connect();
    const dana = zoho.contact({ First_Name: 'Dana', Last_Name: 'Reeves', Phone: '(310) 555-0100' });
    const keys = [call({ lines: ['1001', '1002'], answered: '1002', talked: 65 }), call({ lines: ['1001', '1002'] }), call({ inbound: false, answered: true, talked: 7 }), call({ inbound: false }), call({ answered: '1001', talked: 7265 })];
    await tell();
    await tell();
    assert.equal(zoho.Calls.length, 5, JSON.stringify(jobsOf(id)));
    const [took, lost, made, nobody, long] = keys.map(callOf);
    assert.deepEqual([took.Subject, took.Call_Type, took.Call_Duration, took.Who_Id], ['Call from (310) 555-0100', 'Inbound', '01:05', { id: dana.id }]);
    assert.ok(Math.abs(Date.parse(took.Call_Start_Time) - Date.now() + 120_000) < 10_000);
    assert.equal(took.Description, `Talked for 1 min 5 s.\nTo (216) 555-0100, Main line.\nAnswered by 1002 Line 1002.\nRef PS-1-${keys[0]}`);
    assert.deepEqual([lost.Call_Type, 'Call_Duration' in lost, 'What_Id' in lost], ['Missed', false, false]);
    assert.match(lost.Description, /Rang 1001 Line 1001, 1002 Line 1002\./);
    assert.deepEqual([made.Call_Type, made.Call_Duration, made.Outbound_Call_Status], ['Outbound', '00:07', 'Completed']);
    assert.deepEqual([nobody.Subject, nobody.Call_Duration], ['Call to (310) 555-0100, no answer', '00:01']);
    assert.ok(!/Talked/.test(nobody.Description), 'Zoho takes no call of no length, and the words do not claim one');
    assert.equal(long.Call_Duration, '121:05');
    assert.ok(jobsOf(id).every((j) => j.status === 'done' && j.data === ''));
  });

  test('beside a lead where there is no contact, and beside the contact where there are both', async () => {
    await connect();
    const lead = zoho.lead({ Full_Name: 'Lee Ad', Company: 'Roofing Ltd', Mobile: CALLER });
    call();
    await tell();
    assert.deepEqual([zoho.Calls[0].What_Id, zoho.Calls[0].$se_module, 'Who_Id' in zoho.Calls[0]], [{ id: lead.id }, 'Leads', false]);
    assert.deepEqual(await new CrmLookup().find(OURS, CALLER), [{ name: 'Lee Ad', company: 'Roofing Ltd', link: `https://crm.zoho.com/crm/org808232144/tab/Leads/${lead.id}`, service: 'Zoho CRM' }]);
    const dana = zoho.contact({ Full_Name: 'Dana Reeves', Account_Name: { name: 'Acme', id: '1' }, Phone: CALLER });
    const [first] = await peopleWith(row(p.one('SELECT id FROM connections').id), '3105550100', { fresh: true });
    assert.deepEqual([first.name, first.company], ['Dana Reeves', 'Acme']);
    call();
    await tell();
    assert.deepEqual(zoho.Calls[1].Who_Id, { id: dana.id });
    assert.match(zoho.Calls[1].Description, /^Also with this number in Zoho CRM: Lee Ad\.\n/);
  });

  test('found however it is written, in any field for a number, and never one that only holds it', async () => {
    const id = await connect();
    const found = async (n = '3105550100') => (await peopleWith(row(id), n, { fresh: true })).map((x) => x.name);
    zoho.contact({ Full_Name: 'Longer', Phone: '+443105550100' });
    zoho.contact({ Full_Name: 'Boss', Phone: '+12125550100', Asst_Phone: CALLER });
    zoho.contact({ Full_Name: 'Paper', Fax: CALLER });
    assert.deepEqual(await found(), []);
    zoho.contact({ Full_Name: 'Other', Other_Phone: '1-310-555-0100' });
    assert.deepEqual(await found(), ['Other']);
    // Where the search for a telephone number knows only what is written.
    zoho.asWritten = true;
    for (const written of ['3105550100', '+13105550100', '(310) 555-0100', '310-555-0100', '+1 310-555-0100']) {
      zoho.Contacts.length = 0;
      zoho.contact({ Full_Name: written, Mobile: written });
      assert.deepEqual(await found(), [written]);
    }
    zoho.contact({ Full_Name: 'Abroad', Phone: '+49301234567' });
    assert.deepEqual(await found('49301234567'), ['Abroad']);
  });

  test('a company without leads, or without a field, is found all the same', async () => {
    const id = await connect();
    zoho.noLeads = true;
    call();
    await tell();
    assert.deepEqual(jobsOf(id).map((j) => [j.status, j.reason]), [['skipped', 'no_contact']]);
    zoho.contact({ Full_Name: 'Dana', Phone: CALLER });
    call();
    await tell();
    assert.equal(zoho.Calls.length, 1);
    zoho.Contacts.length = 0;
    zoho.next.push({ on: /Contacts\/search/, status: 204 }, { on: /Contacts\/search/, status: 400, body: { code: 'INVALID_QUERY', details: {}, status: 'error' } });
    assert.deepEqual(await peopleWith(row(id), '3105550100', { fresh: true }), []);
  });

  test('nobody has the number: left out, a call beside nobody, or a new contact, as was chosen', async () => {
    const id = await connect();
    p.choose(id, { crm: { unknown: 'log' } });
    call({ other: 'anonymous' });
    call({ clid: '"NEW PERSON" <+13105550100>' });
    text();
    await tell();
    assert.equal(zoho.Calls.length, 2);
    assert.ok(zoho.Calls.every((c) => !c.Who_Id && !c.What_Id));
    assert.match(zoho.Calls[1].Description, /Caller’s name as it was sent: NEW PERSON\./);
    assert.deepEqual([zoho.Notes, jobsOf(id).find((j) => j.kind === 'text').reason], [[], 'no_contact'], 'a note cannot be beside nobody');
    p.choose(id, { crm: { unknown: 'create' } });
    zoho.slowSearch = true;
    for (let i = 0; i < 2; i += 1) call({ other: '+13105550122', clid: '"NEW PERSON" <+13105550122>' });
    await tell();
    assert.deepEqual(zoho.Contacts.map((c) => [c.Last_Name, c.Phone]), [['NEW PERSON', '+13105550122']]);
    assert.deepEqual(zoho.Calls.slice(2).map((c) => c.Who_Id.id), [zoho.Contacts[0].id, zoho.Contacts[0].id]);
  });

  test('a text is a note beside them, without its words unless they were ticked', async () => {
    const id = await connect();
    const lead = zoho.lead({ Full_Name: 'Lee', Phone: CALLER });
    text();
    await tell();
    const [n] = zoho.Notes;
    assert.deepEqual([n.Note_Title, n.Parent_Id], ['Text from (310) 555-0100', { module: { api_name: 'Leads' }, id: lead.id }]);
    assert.ok(!/private/.test(JSON.stringify(zoho.got)));
    p.choose(id, { crm: { unknown: 'skip', words: true } });
    text({ direction: 'out' });
    await tell();
    assert.match(zoho.Notes[1].Note_Content, /my <b>private<\/b> \{\{words\}\}/, 'plain text there, so as it was written');
  });

  test('it belongs to whoever has the same email there, and to whoever connected it rather than nobody', async () => {
    const id = await connect();
    zoho.contact({ Full_Name: 'Dana', Phone: CALLER });
    p.holder('1001', 'DANA@acme.example');
    call({ answered: '1001' });
    await tell();
    assert.deepEqual(zoho.Calls[0].Owner, { id: '554023000000235011' });
    // Gone there since: turned down with them, and written without.
    zoho.users = [{ id: '554023000000235099', full_name: 'Ed', email: 'ed@acme.example' }];
    call({ answered: '1001' });
    await tell();
    assert.deepEqual([zoho.Calls.length, zoho.Calls[1].Owner], [2, undefined]);
    assert.ok(jobsOf(id).every((j) => j.status === 'done'));
  });

  test('more people than one page of them', async () => {
    const id = await connect();
    zoho.users = Array.from({ length: 201 }, (_, i) => ({ id: String(554023000000300000n + BigInt(i)), full_name: `P${i}`, email: `p${i}@acme.example` }));
    const list = await provider.owners(row(id), { fresh: true });
    assert.deepEqual([list.length, list.at(-1).id], [201, '554023000000300200']);
  });

  test('a length Zoho does not take: the call is there, once, and the words have it right', async () => {
    const id = await connect();
    zoho.contact({ Full_Name: 'Dana', Phone: CALLER });
    zoho.minutes = /^0\d:[0-5]\d$/;
    call({ answered: '1001', talked: 7265 });
    await tell();
    assert.deepEqual([zoho.Calls.length, zoho.Calls[0].Call_Duration, jobsOf(id)[0].status], [1, '00:01', 'done']);
    assert.match(zoho.Calls[0].Description, /^Talked for 121 min 5 s\./);
  });

  test('911, 933, 988, 711 and a dispatcher ringing back are not written and not looked up', async () => {
    const id = await connect(OURS, { crm: { unknown: 'create' } });
    for (const other of ['911', '933', '988', '711', '+1911']) {
      call({ other, inbound: false, answered: true });
      call({ other });
    }
    run("INSERT INTO emergency_calls (tenant_id, uniqueid, extension, callback_number, at) VALUES (1, 'e1', '1001', ?, datetime('now', '-10 minutes'))", MAIN);
    call({ answered: '1001' });
    zoho.got.length = 0;
    await tell();
    assert.deepEqual([jobsOf(id), zoho.got, zoho.Calls, zoho.Contacts], [[], [], [], []]);
  });

  test('two accounts for one Zoho: each its own calls, and one that leaves takes only its own approval', async () => {
    await connect();
    const theirs = await connect(NEXT);
    zoho.contact({ Full_Name: 'Dana', Phone: CALLER });
    const [a, b] = [call(), call({ tenant: NEXT, ours: '+12165550177' })];
    await tell();
    assert.deepEqual(zoho.Calls.map((c) => c.Description.split('Ref ')[1]).sort(), [`PS-1-${a}`, `PS-11-${b}`]);
    services.disconnect(row(theirs));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(zoho.refresh.size, 1);
    call();
    await tell();
    assert.equal(zoho.Calls.length, 3);
  });
});

describe('once, and the key', () => {
  test('made and the answer lost: looked for, and not made twice', async () => {
    const id = await connect();
    zoho.contact({ Full_Name: 'Dana', Phone: CALLER });
    for (const [make, on, list] of [[call, /\/Calls$/, zoho.Calls], [text, /\/Notes$/, zoho.Notes]]) {
      make();
      zoho.next.push({ on, lost: true });
      await tell();
      assert.deepEqual([list.length, jobsOf(id).at(-1).status], [1, 'pending']);
      await send();
      assert.deepEqual([list.length, jobsOf(id).at(-1).status], [1, 'done']);
    }
    // And one that did not arrive is written after all.
    for (const [make, on, list] of [[call, /\/Calls$/, zoho.Calls], [text, /\/Notes$/, zoho.Notes]]) {
      make();
      zoho.next.push({ on, silent: true });
      await tell();
      await send();
      assert.deepEqual([list.length, jobsOf(id).at(-1).status], [2, 'done']);
    }
  });

  test('no permission is said with a 401 too, and is not taken for a key that ran out', async () => {
    const id = await connect();
    zoho.contact({ Full_Name: 'Dana', Phone: CALLER });
    for (const said of [{ status: 401, body: { code: 'OAUTH_SCOPE_MISMATCH', details: {}, status: 'error' } }, { status: 403, body: { data: [{ code: 'NO_PERMISSION', details: {}, status: 'error' }] } }, { status: 200, body: { data: [{ code: 'NO_PERMISSION', details: {}, status: 'error' }] } }]) {
      call();
      zoho.next.push({ on: /\/Calls$/, ...said });
      await tell();
      assert.deepEqual([jobsOf(id).at(-1).status, jobsOf(id).at(-1).reason, zoho.renewed], ['failed', 'no_permission', 0], JSON.stringify(said));
    }
    assert.equal(zoho.Calls.length, 0);
  });

  test('a refusal that comes with a 200 is one, and no answer at all is none', async () => {
    const id = await connect();
    zoho.contact({ Full_Name: 'Dana', Phone: CALLER });
    call();
    const no = { on: /\/Calls$/, status: 200, body: { data: [{ code: 'MANDATORY_NOT_FOUND', details: { api_name: 'Branch' }, status: 'error' }] } };
    // As remembered, asked anew, and on nobody's name.
    zoho.next.push(no, no, no);
    await tell();
    assert.deepEqual([jobsOf(id)[0].status, jobsOf(id)[0].reason], ['failed', 'refused']);
    call();
    zoho.next.push({ on: /\/Calls$/, status: 200, body: {} });
    await tell();
    assert.deepEqual([jobsOf(id)[1].status, jobsOf(id)[1].unsure], ['pending', 1]);
    await send();
    assert.equal(zoho.Calls.length, 1);
  });

  test('too much waits a minute; a key that was turned down is fetched anew once', async () => {
    const id = await connect();
    zoho.contact({ Full_Name: 'Dana', Phone: CALLER });
    call();
    find();
    zoho.next.push({ on: /search$/, status: 429, body: { code: 'TOO_MANY_REQUESTS', details: {}, status: 'error' } });
    await send();
    assert.equal(jobsOf(id)[0].status, 'pending');
    assert.ok(Math.abs(row(id).blocked_until - Date.now() - 60_000) < 3000);
    zoho.expire();
    await send();
    assert.deepEqual([jobsOf(id)[0].status, zoho.renewed, zoho.Calls.length], ['done', 1, 1]);
  });

  test('one key for everybody at once, and the way to the next is kept, for Zoho does not say it again', async () => {
    const id = await connect();
    const old = keysOf(id);
    zoho.expire();
    run('UPDATE connections SET credential = ?', sealKeys({ ...old, until: 0 }));
    const keys = await Promise.all([1, 2, 3, 4].map(() => keyFor(id)));
    assert.deepEqual([new Set(keys).size, zoho.renewed, keysOf(id).refresh], [1, 1, old.refresh]);
  });

  test('too many keys asked for, or a secret of ours that is wrong, is not taken for an approval that is over', async () => {
    const id = await connect();
    const out = () => run('UPDATE connections SET credential = ?', sealKeys({ ...keysOf(id), access: 'x', until: 0, refusedAt: undefined }));
    for (const body of [{ error: 'Access Denied', error_description: 'You have made too many requests continuously.' }, { error: 'invalid_client' }, {}]) {
      out();
      zoho.next.push({ on: /token$/, status: 200, body });
      await assert.rejects(keyFor(id), { meaning: 'later' });
      assert.equal(keysOf(id).refusedAt, undefined);
    }
    zoho.removeApp();
    out();
    await assert.rejects(keyFor(id), { meaning: 'later' });
    assert.ok(keysOf(id).refusedAt, 'the first time it is only written down');
    run('UPDATE connections SET credential = ?', sealKeys({ ...keysOf(id), refusedAt: Date.now() - 3_600_000 }));
    call();
    zoho.contact({ Full_Name: 'Dana', Phone: CALLER });
    await tell();
    assert.equal(row(id).status, 'reconnect');
    await p.noticesSettled();
    assert.match(p.mails()[0], /Connect Zoho CRM again/);
    const again = await connect(OURS, null);
    assert.equal(again, id);
    await send();
    assert.equal(zoho.Calls.length, 1, 'and what waited is written');
  });

  test('disconnected: the approval is given back at the data centre that gave it', async () => {
    zoho.place = 'eu';
    const id = await connect();
    services.disconnect(row(id));
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual([zoho.refresh.size, zoho.got.at(-1).host, zoho.strays], [0, 'accounts.zoho.eu', []]);
  });
});
