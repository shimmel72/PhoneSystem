import { after, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { BACK, CALLER, MAIN, NEXT, OURS, crmPortal } from './helpers/crm-calls.js';
import { everyCrm } from './helpers/every-crm.js';
import { salesforceStandIn } from './helpers/salesforce-stand-in.js';

/**
 * What Salesforce is told, and where it is asked. What holds for every CRM is in
 * connector-hubspot.test.js.
 *
 * What has to hold here. A call is one completed task beside the contact or
 * the lead who has the number. Salesforce names the customer's own address on
 * the way back, and nothing it names there, or that sits on the row, makes the
 * portal send a key or a secret anywhere but one of Salesforce's own hosts. The
 * code is of use only with the proof key the portal kept. And an organization's
 * own status for "done", and one without the fields for calls, still get a
 * call that is written once.
 */

const sf = await salesforceStandIn();
const p = await crmPortal('salesforce', sf);
const { services, call, text, tell, find, send, jobsOf, keysOf, row, run } = p;
const { keyFor, sealKeys } = await import('../src/services/connectors/tokens.js');
const { CrmLookup, peopleWith } = await import('../src/services/connectors/contacts.js');
const salesforce = services.PROVIDERS.salesforce;
const app = { clientId: sf.clientId, clientSecret: sf.clientSecret, redirectUri: BACK };
const proof = () => {
  const verifier = crypto.randomBytes(48).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
};

/** The code Salesforce sends the browser back with, from where they sign in. */
async function codeFrom(place, challenge) {
  const back = new URL((await fetch(salesforce.authorizeUrl({ ...app, state: 's', place, challenge }), { redirect: 'manual' })).headers.get('location'));
  return back.searchParams.get('code');
}
/** Connects as the way back from Salesforce does it: with keys it really gave. */
async function connect(tenantId = OURS, settings = {}, place = 'login.salesforce.com') {
  const { verifier, challenge } = proof();
  const code = await codeFrom(place, challenge);
  const { connection: c } = services.connect({ tenantId, provider: 'salesforce', ...(await salesforce.redeem({ ...app, code, place, verifier })), by: 'boss' });
  if (settings) p.choose(c.id, settings);
  return c.id;
}
const taskOf = (key) => sf.Task.find((t) => t.Description.endsWith(`Ref PS-1-${key}`));
const STATE = { instance: 'acme.my.salesforce.com', instanceUrl: null, myDomain: 'acme.my.salesforce.com', idOrg: null, renewed: 0, rotate: false, slowSearch: false, noCallFields: false };

after(() => p.close());
beforeEach(async () => {
  await p.reset();
  sf.removeApp();
  for (const k of ['got', 'next', 'strays', 'Contact', 'Lead', 'Task']) sf[k].length = 0;
  Object.assign(sf, STATE, {
    org: { Id: '00D5e000000AbCdEAK', Name: 'Acme Manufacturing', IsSandbox: false },
    statuses: [{ ApiName: 'Not Started', IsClosed: false, SortOrder: 1 }, { ApiName: 'Completed', IsClosed: true, SortOrder: 2 }],
    users: [{ Id: '0055e000001DanaAAA', Name: 'Dana Reeves', Email: 'dana@acme.example', IsActive: true, UserType: 'Standard' }],
  });
});

describe('where it asks', () => {
  test('where they sign in, as somebody types it or chooses it, and nothing else', () => {
    const at = {
      production: 'login.salesforce.com', ' Production ': 'login.salesforce.com', 'login.salesforce.com': 'login.salesforce.com', sandbox: 'test.salesforce.com', 'test.salesforce.com': 'test.salesforce.com',
      acme: 'acme.my.salesforce.com', 'acme.my.salesforce.com': 'acme.my.salesforce.com', 'https://acme.my.salesforce.com/lightning/page/home': 'acme.my.salesforce.com',
      'https://acme.lightning.force.com/lightning/r/Contact/003/view': 'acme.my.salesforce.com', 'acme--uat.sandbox.my.salesforce.com': 'acme--uat.sandbox.my.salesforce.com',
      'https://acme--uat.sandbox.lightning.force.com': 'acme--uat.sandbox.my.salesforce.com', 'acme-dev-ed.develop.my.salesforce.com': 'acme-dev-ed.develop.my.salesforce.com',
      // As a connection keeps it, for connecting it again.
      'test.salesforce.com|acme--uat.sandbox.my.salesforce.com': 'test.salesforce.com',
    };
    for (const [typed, place] of Object.entries(at)) assert.equal(salesforce.placeOf(typed), place, typed);
    for (const typed of [
      '', 'example.com', 'acme.my.salesforce.com.example.com', 'https://example.com/acme.my.salesforce.com', 'http://acme.my.salesforce.com', 'acme.salesforce.com', 'www.salesforce.com',
      'acme.my.salesforce.com:8443', 'user@acme.my.salesforce.com', 'acme.evil.my.salesforce.com', '-acme', 'a'.repeat(81), '127.0.0.1', 'acme#.my.salesforce.com', 'аcme', 'acme.my.site.com', null, undefined, {},
    ]) assert.equal(salesforce.placeOf(typed), '', JSON.stringify(typed));
  });

  test('production, a sandbox and a My Domain: signed in, renewed and given back there, and the data at their own address', async () => {
    for (const [place, instance] of [['login.salesforce.com', 'acme.my.salesforce.com'], ['test.salesforce.com', 'acme--uat.sandbox.my.salesforce.com'], ['acme.my.salesforce.com', 'acme.my.salesforce.com'], ['login.salesforce.com', 'na139.salesforce.com']]) {
      run('DELETE FROM connections');
      Object.assign(sf, { instance });
      sf.got.length = 0;
      sf.Contact.length = 0;
      const id = await connect(OURS, {}, place);
      assert.deepEqual([sf.asked.host, sf.asked.code_challenge_method], [place, 'S256']);
      assert.equal(row(id).place, `${place}|${instance}`);
      const dana = sf.contact({ Name: 'Dana Reeves', Phone: '(310) 555-0100' });
      sf.expire();
      run('UPDATE connections SET credential = ?', sealKeys({ ...keysOf(id), until: 0 }));
      const [seen] = await peopleWith(row(id), '3105550100', { fresh: true });
      assert.equal(seen.link, `https://${instance}/${dana.Id}`);
      services.disconnect(row(id));
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(sf.refresh.size, 0, 'given back');
      const hosts = (path) => [...new Set(sf.got.filter((g) => path.test(g.path)).map((g) => g.host))];
      assert.deepEqual([hosts(/oauth2/), hosts(/services\/data/), sf.strays], [[place], [instance], []], place);
    }
  });

  test('an address it names that is not one of its own: nothing is asked there, and the approval is given back', async () => {
    for (const named of [
      'https://evil.example.com', 'https://acme.my.salesforce.com.evil.example', 'http://acme.my.salesforce.com', 'https://acme.my.salesforce.com:8443', 'https://x@acme.my.salesforce.com',
      'https://acme.my.salesforce.com/services', 'https://acme.my.salesforce.com/?x=1', 'https://acme.my.salesforce.com#x', 'https://login.salesforce.com', 'https://www.salesforce.com', 'https://127.0.0.1',
      'https://169.254.169.254', 'https://acme.my.salesforce.com%2F@evil.example', 'https://acme.my.site.com', '', 'acme.my.salesforce.com', ['https://acme.my.salesforce.com'], { a: 1 },
    ]) {
      sf.instanceUrl = named;
      sf.got.length = 0;
      const { verifier, challenge } = proof();
      const code = await codeFrom('login.salesforce.com', challenge);
      await assert.rejects(salesforce.redeem({ ...app, code, place: 'login.salesforce.com', verifier }), { meaning: 'refused' }, JSON.stringify(named));
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual([[...new Set(sf.got.map((g) => g.host))], sf.got.map((g) => g.path), sf.strays, sf.refresh.size], [['login.salesforce.com'], ['/services/oauth2/token', '/services/oauth2/revoke'], [], 0], JSON.stringify(named));
    }
  });

  test('a code is of no use without the proof key that was kept, nor at another place to sign in', async () => {
    const { challenge } = proof();
    const code = await codeFrom('login.salesforce.com', challenge);
    await assert.rejects(salesforce.redeem({ ...app, code, place: 'login.salesforce.com', verifier: proof().verifier }), /invalid_grant/);
    const again = proof();
    const other = await codeFrom('login.salesforce.com', again.challenge);
    await assert.rejects(salesforce.redeem({ ...app, code: other, place: 'test.salesforce.com', verifier: again.verifier }));
    assert.equal(sf.refresh.size, 0);
  });

  test('whose it is is Salesforce’s word, asked with the key', async () => {
    sf.idOrg = '00D5e000000ZzZzEAK';
    await assert.rejects(connect(), /not whose it is/);
    sf.idOrg = null;
    sf.org = { Id: 'not-an-org', Name: 'X' };
    await assert.rejects(connect(), /not whose it is/);
    sf.org = { Id: '00D5e000000AbCdEAK', Name: 'Acme Sandbox', IsSandbox: true };
    const id = await connect();
    assert.deepEqual([row(id).external_id, row(id).name, row(id).external_name], ['00D5e000000AbCdEAK', 'Acme Sandbox', 'Organization 00D5e000000AbCdEAK, a sandbox']);
  });

  test('a place on the row that is none is asked nothing and told no key', async () => {
    const id = await connect();
    sf.got.length = 0;
    for (const place of ['', 'example.com', 'login.salesforce.com', 'login.salesforce.com|evil.example', 'evil.example|acme.my.salesforce.com', 'login.salesforce.com|acme.my.salesforce.com.evil.example', 'login.salesforce.com|127.0.0.1']) {
      run('UPDATE connections SET place = ?', place);
      await assert.rejects(peopleWith(row(id), '3105550100', { fresh: true }), { meaning: 'refused' }, place);
      if (!place.startsWith('login.salesforce.com')) {
        await assert.rejects(salesforce.renew({ ...app, refresh: 'x', place }));
        await assert.rejects(salesforce.revoke(JSON.stringify(keysOf(id)), { place }));
        assert.throws(() => salesforce.authorizeUrl({ ...app, state: 's', place, challenge: 'c' }));
      }
    }
    assert.deepEqual([sf.got, sf.strays], [[], []]);
  });
});

everyCrm({
  name: 'salesforce', connect, run, jobsOf, tell, send, keysOf, sealKeys, call, standIn: sf,
  person: (name) => sf.contact({ Name: name, Phone: CALLER }),
  entries: () => sf.Task.filter((t) => t.TaskSubtype === 'Call').map((t) => t.Description),
  people: () => sf.Contact.map((c) => c.Name ?? c.LastName),
  on: { find: /parameterizedSearch/, add: /sobjects\/Task$/, has: /CallObject/, token: /oauth2\/token$/ },
});

describe('what is written there', () => {
  test('each call once, a completed task beside the contact, as Salesforce has its calls', async () => {
    const id = await connect();
    const dana = sf.contact({ Name: 'Dana Reeves', Phone: '(310) 555-0100' });
    const keys = [call({ lines: ['1001', '1002'], answered: '1002', talked: 65 }), call({ lines: ['1001', '1002'] }), call({ inbound: false, answered: true, talked: 7 }), call({ inbound: false })];
    await tell();
    await tell();
    assert.equal(sf.Task.length, 4, JSON.stringify(jobsOf(id)));
    const [took, lost, made, nobody] = keys.map(taskOf);
    assert.deepEqual(
      [took.Subject, took.TaskSubtype, took.Status, took.CallType, took.CallDurationInSeconds, took.CallDisposition, took.CallObject, took.WhoId],
      ['Call from (310) 555-0100', 'Call', 'Completed', 'Inbound', 65, 'Answered', `PS-1-${keys[0]}`, dana.Id],
    );
    assert.match(took.Description, /^\w{3}, \w{3} \d+, \d+:\d\d [AP]M \w+, 1 min 5 s\.\nTo \(216\) 555-0100, Main line\.\nAnswered by 1002 Line 1002\.\nRef PS-1-/);
    assert.deepEqual([lost.CallType, lost.CallDurationInSeconds, lost.CallDisposition], ['Inbound', 0, 'Missed']);
    assert.match(lost.Description, /Rang 1001 Line 1001, 1002 Line 1002\./);
    assert.deepEqual([made.CallType, made.CallDurationInSeconds, made.CallDisposition, nobody.CallDisposition, nobody.Subject], ['Outbound', 7, 'Answered', 'No answer', 'Call to (310) 555-0100, no answer']);
    assert.ok(jobsOf(id).every((j) => j.status === 'done' && j.data === ''));
  });

  test('on the day it was where the account is, and with the organization’s own word for done', async () => {
    const id = await connect();
    sf.contact({ Name: 'Dana', Phone: CALLER });
    sf.statuses = [{ ApiName: 'Open', IsClosed: false, SortOrder: 1 }, { ApiName: 'Erledigt', IsClosed: true, SortOrder: 4 }, { ApiName: 'Closed', IsClosed: true, SortOrder: 9 }];
    run("UPDATE tenants SET timezone = 'Pacific/Kiritimati' WHERE id = 1");
    // Late in the evening in London is the next morning on Kiritimati.
    const at = Date.parse('2026-12-29T22:30:00Z');
    try {
      call({ answered: '1001', at });
      run("UPDATE connections SET told_since = datetime('2026-12-01') WHERE id = ?", id);
      await tell();
    } finally {
      run("UPDATE tenants SET timezone = 'America/New_York' WHERE id = 1");
    }
    assert.deepEqual([sf.Task[0].ActivityDate, sf.Task[0].Status], ['2026-12-30', 'Erledigt']);
  });

  test('beside a lead where there is no contact, and beside the contact where there are both; a converted lead is not asked for', async () => {
    const id = await connect();
    const lead = sf.lead({ Name: 'Lee Ad', Company: 'Roofing Ltd', MobilePhone: CALLER });
    sf.lead({ Name: 'Old Lead', Company: 'Gone Ltd', Phone: CALLER, IsConverted: true });
    call();
    await tell();
    assert.equal(sf.Task[0].WhoId, lead.Id);
    assert.deepEqual(await new CrmLookup().find(OURS, CALLER), [{ name: 'Lee Ad', company: 'Roofing Ltd', link: `https://acme.my.salesforce.com/${lead.Id}`, service: 'Salesforce' }]);
    const dana = sf.contact({ Name: 'Dana Reeves', Account: { Name: 'Acme' }, HomePhone: CALLER });
    const [first] = await peopleWith(row(id), '3105550100', { fresh: true });
    assert.deepEqual([first.name, first.company], ['Dana Reeves', 'Acme']);
    call();
    await tell();
    assert.equal(sf.Task[1].WhoId, dana.Id);
    assert.match(sf.Task[1].Description, /\nAlso with this number in Salesforce: Lee Ad\.\n/);
  });

  test('found in any field for a number, and never one that only holds it', async () => {
    const id = await connect();
    const found = async (n = '3105550100') => (await peopleWith(row(id), n, { fresh: true })).map((x) => x.name);
    sf.contact({ Name: 'Longer', Phone: '+44 3105550100' });
    sf.contact({ Name: 'Boss', Phone: '+12125550100', AssistantPhone: CALLER });
    sf.contact({ Name: 'Paper', Fax: CALLER });
    assert.deepEqual(await found(), []);
    sf.contact({ Name: 'Other', OtherPhone: '1-310-555-0100' });
    sf.contact({ Name: 'Mobile', MobilePhone: '+1 (310) 555-0100' });
    assert.deepEqual(await found(), ['Other', 'Mobile']);
    sf.contact({ Name: 'Abroad', Phone: '+49 30 1234567' });
    assert.deepEqual(await found('49301234567'), ['Abroad']);
    assert.ok(sf.got.filter((g) => /parameterizedSearch/.test(g.path)).every((g) => new URLSearchParams(g.query).get('in') === 'PHONE'));
  });

  test('nobody has the number: left out, a call beside nobody, or a new contact, as was chosen; a text only beside somebody', async () => {
    const id = await connect();
    p.choose(id, { crm: { unknown: 'log' } });
    call({ other: 'anonymous' });
    call({ clid: '"NEW PERSON" <+13105550100>' });
    text();
    await tell();
    assert.equal(sf.Task.length, 2);
    assert.ok(sf.Task.every((t) => !t.WhoId));
    assert.match(sf.Task[1].Description, /Caller’s name as it was sent: NEW PERSON\./);
    assert.equal(jobsOf(id).find((j) => j.kind === 'text').reason, 'no_contact');
    p.choose(id, { crm: { unknown: 'create' } });
    sf.slowSearch = true;
    for (let i = 0; i < 2; i += 1) call({ other: '+13105550122', clid: '"NEW PERSON" <+13105550122>' });
    await tell();
    assert.deepEqual(sf.Contact.map((c) => [c.LastName, c.Phone]), [['NEW PERSON', '+13105550122']]);
    assert.deepEqual(sf.Task.slice(2).map((t) => t.WhoId), [sf.Contact[0].Id, sf.Contact[0].Id]);
  });

  test('a text is a task beside them, without its words unless they were ticked, and once', async () => {
    const id = await connect();
    const lead = sf.lead({ Name: 'Lee', Phone: CALLER });
    text();
    await tell();
    const [t] = sf.Task;
    assert.deepEqual([t.Subject, t.TaskSubtype, t.WhoId, t.Status, 'CallType' in t, 'CallObject' in t], ['Text from (310) 555-0100', 'Task', lead.Id, 'Completed', false, false]);
    assert.ok(!/private/.test(JSON.stringify(sf.got)));
    p.choose(id, { crm: { unknown: 'skip', words: true } });
    text({ direction: 'out' });
    sf.next.push({ on: /sobjects\/Task$/, lost: true });
    await tell();
    await send();
    assert.equal(sf.Task.length, 2, 'looked for beside the lead, and not written again');
    assert.match(sf.Task[1].Description, /my <b>private<\/b> \{\{words\}\}/, 'plain text there, so as it was written');
  });

  test('it belongs to whoever has the same email there; one who left is not given it', async () => {
    const id = await connect();
    sf.contact({ Name: 'Dana', Phone: CALLER });
    p.holder('1001', 'DANA@acme.example');
    call({ answered: '1001' });
    await tell();
    assert.equal(sf.Task[0].OwnerId, '0055e000001DanaAAA');
    sf.users[0].IsActive = false;
    call({ answered: '1001' });
    await tell();
    assert.deepEqual([sf.Task.length, sf.Task[1].OwnerId], [2, undefined]);
    assert.ok(jobsOf(id).every((j) => j.status === 'done'));
  });

  test('more people than one page of them', async () => {
    const id = await connect();
    sf.users = Array.from({ length: 2001 }, (_, i) => ({ Id: `0055e${String(i).padStart(10, '0')}AAA`, Name: `P${i}`, Email: `p${i}@acme.example`, IsActive: true, UserType: 'Standard' }));
    sf.users.push({ Id: '0055e9999999999AAA', Name: 'Portal', Email: 'x@y', IsActive: true, UserType: 'PowerCustomerSuccess' });
    const list = await salesforce.owners(row(id), { fresh: true });
    assert.deepEqual([list.length, list.at(-1).id], [2001, '0055e0000002000AAA']);
  });

  test('an organization without the fields for calls: the call is there, once, and the words have it all', async () => {
    const id = await connect();
    sf.contact({ Name: 'Dana', Phone: CALLER });
    sf.noCallFields = true;
    call({ answered: '1001', talked: 65 });
    await tell();
    assert.deepEqual([sf.Task.length, 'CallType' in sf.Task[0], sf.Task[0].TaskSubtype, jobsOf(id)[0].status], [1, false, 'Call', 'done']);
    assert.match(sf.Task[0].Description, /, 1 min 5 s\.\n/);
  });

  test('911, 933, 988, 711 and a dispatcher ringing back are not written and not looked up', async () => {
    const id = await connect(OURS, { crm: { unknown: 'create' } });
    for (const other of ['911', '933', '988', '711', '+1911']) {
      call({ other, inbound: false, answered: true });
      call({ other });
    }
    run("INSERT INTO emergency_calls (tenant_id, uniqueid, extension, callback_number, at) VALUES (1, 'e1', '1001', ?, datetime('now', '-10 minutes'))", MAIN);
    call({ answered: '1001' });
    sf.got.length = 0;
    await tell();
    assert.deepEqual([jobsOf(id), sf.got, sf.Task, sf.Contact], [[], [], [], []]);
  });

  test('two accounts for one organization: each its own calls, and one that leaves takes only its own approval', async () => {
    await connect();
    const theirs = await connect(NEXT);
    sf.contact({ Name: 'Dana', Phone: CALLER });
    const [a, b] = [call(), call({ tenant: NEXT, ours: '+12165550177' })];
    await tell();
    assert.deepEqual(sf.Task.map((t) => t.CallObject).sort(), [`PS-1-${a}`, `PS-11-${b}`]);
    services.disconnect(row(theirs));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(sf.refresh.size, 1);
    call();
    await tell();
    assert.equal(sf.Task.length, 3);
  });
});

describe('once, and the key', () => {
  test('made and the answer lost: looked for by its reference, and not made twice', async () => {
    const id = await connect();
    sf.contact({ Name: 'Dana', Phone: CALLER });
    call();
    sf.next.push({ on: /sobjects\/Task$/, lost: true });
    await tell();
    assert.deepEqual([sf.Task.length, jobsOf(id).at(-1).status], [1, 'pending']);
    await send();
    assert.deepEqual([sf.Task.length, jobsOf(id).at(-1).status], [1, 'done']);
    call();
    sf.next.push({ on: /sobjects\/Task$/, silent: true });
    await tell();
    await send();
    assert.deepEqual([sf.Task.length, jobsOf(id).at(-1).status], [2, 'done']);
  });

  test('the day’s requests used up: an hour’s wait, not a failure; no permission is one', async () => {
    const id = await connect();
    sf.contact({ Name: 'Dana', Phone: CALLER });
    call();
    find();
    sf.next.push({ on: /parameterizedSearch/, status: 403, body: [{ message: 'TotalRequests Limit exceeded.', errorCode: 'REQUEST_LIMIT_EXCEEDED' }] });
    await send();
    assert.equal(jobsOf(id)[0].status, 'pending');
    assert.ok(Math.abs(row(id).blocked_until - Date.now() - 3_600_000) < 5000);
    await send();
    assert.deepEqual([jobsOf(id)[0].status, sf.Task.length], ['done', 1]);
    call();
    sf.next.push({ on: /sobjects\/Task$/, status: 403, body: [{ message: 'API is not enabled for this Organization or Partner', errorCode: 'API_DISABLED_FOR_ORG' }] });
    await tell();
    assert.deepEqual([jobsOf(id)[1].status, jobsOf(id)[1].reason, sf.renewed], ['failed', 'no_permission', 0]);
  });

  test('a key it turns down is fetched anew once; one key for everybody at once; the way to the next kept, or the new one taken', async () => {
    const id = await connect();
    sf.contact({ Name: 'Dana', Phone: CALLER });
    sf.expire();
    call();
    await tell();
    assert.deepEqual([sf.renewed, sf.Task.length], [1, 1], 'Salesforce does not say how long a key works, so a refusal is how it is known');
    const old = keysOf(id);
    sf.expire();
    run('UPDATE connections SET credential = ?', sealKeys({ ...old, until: 0 }));
    const keys = await Promise.all([1, 2, 3, 4].map(() => keyFor(id)));
    assert.deepEqual([new Set(keys).size, sf.renewed, keysOf(id).refresh], [1, 2, old.refresh]);
    sf.rotate = true;
    sf.expire();
    run('UPDATE connections SET credential = ?', sealKeys({ ...keysOf(id), until: 0 }));
    await keyFor(id);
    assert.notEqual(keysOf(id).refresh, old.refresh, 'an organization that rotates them gives a new one, and it is kept');
    assert.ok(sf.refresh.has(keysOf(id).refresh));
  });

  test('a secret of ours that is wrong is not an approval that is over; one taken back is, once it is sure', async () => {
    const id = await connect();
    const out = () => run('UPDATE connections SET credential = ?', sealKeys({ ...keysOf(id), access: 'x', until: 0, refusedAt: undefined }));
    for (const said of [{ status: 400, body: { error: 'invalid_client', error_description: 'invalid client credentials' } }, { status: 503, body: {} }, { status: 400, body: { error: 'unsupported_grant_type' } }]) {
      out();
      sf.next.push({ on: /token$/, ...said });
      await assert.rejects(keyFor(id), { meaning: 'later' });
      assert.equal(keysOf(id).refusedAt, undefined, JSON.stringify(said));
    }
    sf.removeApp();
    out();
    await assert.rejects(keyFor(id), { meaning: 'later' });
    assert.ok(keysOf(id).refusedAt, 'the first time it is only written down');
    run('UPDATE connections SET credential = ?', sealKeys({ ...keysOf(id), refusedAt: Date.now() - 3_600_000 }));
    call();
    sf.contact({ Name: 'Dana', Phone: CALLER });
    await tell();
    assert.equal(row(id).status, 'reconnect');
    await p.noticesSettled();
    assert.match(p.mails()[0], /Connect Salesforce again/);
    assert.equal(await connect(OURS, null), id);
    await send();
    assert.equal(sf.Task.length, 1, 'and what waited is written');
  });

  test('a quiet connection is kept alive, so that an organization’s rule for unused approvals does not end it', async () => {
    const id = await connect();
    const { keepConnected } = await import('../src/services/connectors/jobs.js');
    await keepConnected();
    assert.equal(sf.renewed, 0);
    run('UPDATE connections SET credential = ?', sealKeys({ ...keysOf(id), until: Date.now() - 6 * 86_400_000 }));
    await keepConnected();
    assert.equal(sf.renewed, 1);
  });
});
