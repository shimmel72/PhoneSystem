import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { finished } from './helpers/connect-finish.js';
import { demoPortal, ADMIN, SUPER, USER } from './helpers/demo.js';
import { slackStandIn } from './helpers/slack-stand-in.js';

/**
 * Connecting a service, over the portal's own address as each kind of login.
 *
 * What has to hold. Nobody sees a service the owner has not set up. Only the
 * account's own administrator connects one, and only for the account they were
 * signed in to when they pressed the button: the way back from the service
 * works once, for ten minutes, in the browser it was started in, and only while
 * that browser is signed in here as the same person, who may still do it, in the
 * window they pressed it in. Neither the client secret nor the address of a
 * channel is in any answer, log or export. And an account that may not send
 * its calls elsewhere cannot start to.
 */

const slack = await slackStandIn();
const AT = 'https://portal.example.com';
let portal;
const as = {};
const call = (who, method, url, body) => portal.call(url, { token: as[who], method, body });
const inDb = (sql, ...args) => portal.inDb(`const s = db.prepare(${JSON.stringify(sql)}); const a = ${JSON.stringify(args)}; return s.reader ? s.all(...a) : s.run(...a);`);
const ID = {};

before(async () => {
  portal = await demoPortal({ prefix: 'connectors-', env: { ...slack.env, PUBLIC_BASE_URL: AT, LOGIN_ACCOUNT_RATE_LIMIT: '100', WEB_DIST_DIR: '/nonexistent' } });
  const extra = portal.inDb(`
    const acme = db.prepare("SELECT * FROM users WHERE email = '${ADMIN}'").get();
    const boss = db.prepare("SELECT * FROM users WHERE role = 'customer_admin' AND status = 'active' AND tenant_id != ? ORDER BY id").get(acme.tenant_id);
    // Somebody on the staff with the same number as the account's administrator.
    const staff = db.prepare("SELECT * FROM staff WHERE role = 'super_admin'").get();
    db.prepare("UPDATE staff SET id = id + 1000 WHERE id = ? AND id != ?").run(acme.id, staff.id);
    const cols = Object.keys(staff).filter((k) => k !== 'id' && k !== 'email' && k !== 'role');
    const had = db.prepare('SELECT 1 FROM staff WHERE id = ?').get(acme.id);
    if (!had) db.prepare('INSERT INTO staff (id, email, role, ' + cols.join(',') + ') SELECT ?, ?, ?, ' + cols.join(',') + ' FROM staff WHERE id = ?').run(acme.id, 'same-id@platform.demo.com', 'support', staff.id);
    return { acme: acme.tenant_id, admin: acme.id, other: boss.tenant_id, boss: boss.email, sameId: !had, reseller: db.prepare("SELECT u.email FROM staff u WHERE u.role = 'reseller_admin' ORDER BY id").get()?.email };`);
  Object.assign(ID, extra);
  for (const [name, email] of [['super', SUPER], ['admin', ADMIN], ['user', USER], ['boss', extra.boss], ['reseller', extra.reseller], ...(extra.sameId ? [['support', 'same-id@platform.demo.com']] : [])]) as[name] = await portal.login(email);
});
after(() => {
  portal.stop();
  slack.close();
});
beforeEach(() => {
  slack.got.length = 0;
  slack.next.length = 0;
  slack.channel = { id: 'C1', name: '#front-desk', team: 'T0001', company: 'Acme Inc' };
});

/** The way there and back, as a browser goes it. Every address is this portal's own, wherever it says it is. */
async function walk(who = 'admin', { cookie, before: meanwhile, url, secret, open = false } = {}) {
  let to = url;
  if (!to) {
    const started = await call(who, 'POST', '/connectors/slack/start');
    assert.equal(started.status, 200, started.text);
    to = started.body.data.url;
    secret = started.body.data.window_secret;
  }
  assert.ok(to.startsWith(`${AT}/api/connectors/go?ticket=`));
  const hop = (address, headers = {}) => fetch(address.replace(AT, portal.origin), { redirect: 'manual', headers });
  const first = await hop(to);
  const set = first.headers.get('set-cookie') ?? '';
  const approve = first.headers.get('location');
  if (!approve.startsWith(slack.env.CONNECTOR_BASE_FOR_TESTS)) return { end: approve, set };
  const back = (await hop(approve)).headers.get('location');
  await meanwhile?.();
  const last = await hop(back, { cookie: cookie ?? `a=b; ${set.split(';')[0]}` });
  const at = last.headers.get('location');
  return { end: open ? at : await finished(at, (path, body) => call(who, 'POST', path, body), secret), secret, set, approve, back, cookie: set.split(';')[0], hop };
}
const list = async (who = 'admin', q = '') => (await call(who, 'GET', `/connectors${q}`)).body.data;
const clear = () => inDb('DELETE FROM connections');
const address = (id) => slack.hook({ id, team: 'T0001' });

describe('before the owner has set it up', () => {
  test('nobody is offered it, and nobody but a super administrator can set it up', async () => {
    assert.deepEqual((await list()).services, []);
    assert.equal((await call('admin', 'POST', '/connectors/slack/start')).status, 404);
    assert.equal((await call('admin', 'POST', '/connectors/slack/address', { name: '#a', webhook_secret: address('C1') })).status, 404);
    for (const who of ['admin', 'user', 'reseller', 'support', 'boss']) {
      if (!as[who]) continue;
      assert.equal((await call(who, 'GET', '/platform/connectors')).status, 403, who);
      assert.equal((await call(who, 'PUT', '/platform/connectors/slack', { enabled: true, client_id: 'x' })).status, 403, who);
    }
    assert.equal((await portal.call('/platform/connectors')).status, 401);
    assert.equal((await portal.call('/connectors')).status, 401);
  });

  test('it cannot be switched on by halves, and the secret is never answered', async () => {
    const save = (body) => call('super', 'PUT', '/platform/connectors/slack', body);
    assert.equal((await save({ enabled: true, client_id: slack.clientId })).status, 422);
    assert.equal((await save({ enabled: true, client_id: 'a b', client_secret: 'x' })).status, 422);
    assert.equal((await call('super', 'PUT', '/platform/connectors/teams', { enabled: false, client_id: '' })).status, 404);
    const on = await save({ enabled: true, client_id: slack.clientId, client_secret: slack.clientSecret });
    assert.equal(on.status, 200, on.text);
    const { data } = on.body;
    assert.deepEqual([data.enabled, data.offered, data.has_secret, data.redirect_address], [true, true, true, `${AT}/api/connectors/callback`]);
    const kept = await save({ enabled: true, client_id: slack.clientId });
    assert.equal(kept.body.data.has_secret, true, 'left empty, it stays');
    assert.ok(!(on.text + kept.text + (await call('super', 'GET', '/platform/connectors')).text).includes(slack.clientSecret));
    assert.notEqual(inDb('SELECT client_secret FROM connector_apps')[0].client_secret, slack.clientSecret);
  });
});

describe('connecting', () => {
  test('there and back: the channel that was chosen, and the first test in it', async () => {
    const { end, set, approve } = await walk();
    assert.equal(end, `${AT}/settings?tab=integrations&connected=slack`);
    assert.match(set, /^connector_bind=[\w-]{20,}; Max-Age=600; Path=\/api\/connectors\/callback; Expires=[^;]+; HttpOnly; Secure; SameSite=Lax$/);
    assert.deepEqual(Object.keys(slack.asked).sort(), ['client_id', 'redirect_uri', 'scope', 'state']);
    assert.deepEqual([slack.asked.client_id, slack.asked.scope], [slack.clientId, 'incoming-webhook']);
    assert.ok(!approve.includes(slack.clientSecret));
    const data = await list();
    const [c] = data.connections;
    assert.deepEqual([c.name, c.company, c.status, c.events, c.lines, c.connected_by], ['#front-desk', 'Acme Inc', 'ok', ['missed', 'voicemail', 'fax'], null, ADMIN]);
    const sent = await call('admin', 'POST', `/connectors/${c.id}/test`);
    assert.equal(sent.body.data.status, 'done', sent.text);
    assert.equal(slack.got.length, 1);
    assert.match(slack.words(slack.got[0]), /test/i);
    // Neither the address nor the token of Slack is in any answer, and the token is nowhere at all.
    assert.ok(!JSON.stringify(data).includes('abcdefghijklmnop'));
    const row = JSON.stringify(inDb('SELECT * FROM connections'));
    assert.ok(!row.includes('abcdefghijklmnop') && !row.includes('xoxb'));
  });

  test('the same channel again is the same connection', async () => {
    const [was] = (await list()).connections;
    inDb("UPDATE connections SET status = 'stopped', status_reason = 'gone'");
    await walk();
    const { connections } = await list();
    assert.deepEqual(connections.map((c) => [c.id, c.status]), [[was.id, 'ok']]);
  });

  test('somebody on a reseller’s own address is brought back to it, and to no other name', async () => {
    const reseller = inDb('SELECT reseller_id AS id FROM tenants WHERE id = ?', ID.acme)[0].id;
    const [was] = inDb('SELECT custom_domain, house, reseller_plan_id FROM resellers WHERE id = ?', reseller);
    inDb("UPDATE resellers SET custom_domain = 'phones.reseller.example', house = 0, reseller_plan_id = NULL WHERE id = ?", reseller);
    const startAt = (host) => new Promise((resolve, reject) => {
      const req = http.request(`${portal.base}/connectors/slack/start`, { method: 'POST', headers: { host, authorization: `Bearer ${as.admin}` } }, (res) => {
        let text = '';
        res.on('data', (d) => { text += d; });
        res.on('end', () => resolve(JSON.parse(text).data));
      });
      req.on('error', reject).end();
    });
    // The page asks for it by where the window is brought back to: it keeps its secret there and nowhere else.
    const began = await startAt('phones.reseller.example');
    assert.equal(began.back_to, 'https://phones.reseller.example');
    assert.equal((await walk('admin', { url: began.url, secret: began.window_secret })).end, 'https://phones.reseller.example/settings?tab=integrations&connected=slack');
    const elsewhere = await startAt('evil.example');
    assert.equal(elsewhere.back_to, AT);
    assert.match((await walk('admin', { url: elsewhere.url, secret: elsewhere.window_secret })).end, /^https:\/\/portal\.example\.com\//);
    inDb('UPDATE resellers SET custom_domain = ?, house = ?, reseller_plan_id = ? WHERE id = ?', was.custom_domain, was.house, was.reseller_plan_id, reseller);
  });

  test('an address of either step works once', async () => {
    const started = (await call('admin', 'POST', '/connectors/slack/start')).body.data.url;
    const { back, cookie, hop } = await walk('admin', { url: started });
    const again = await hop(back, { cookie });
    assert.equal(again.headers.get('location'), '/settings?tab=integrations&connect_error=expired');
    assert.equal((await walk('admin', { url: started })).end, '/settings?tab=integrations&connect_error=expired');
  });

  test('a ticket is not a state, and nothing works late', async () => {
    const started = (await call('admin', 'POST', '/connectors/slack/start')).body.data.url;
    const ticket = new URL(started).searchParams.get('ticket');
    const swapped = await portal.call(`/connectors/callback?state=${ticket}&code=x`, { headers: { cookie: `connector_bind=${ticket}` }, raw: true }).catch((e) => e);
    assert.ok(!(await list()).connections.some((c) => c.name === 'x'), String(swapped));
    const late = (await call('admin', 'POST', '/connectors/slack/start')).body.data.url;
    inDb('UPDATE connector_logins SET expires_at = 1');
    assert.match((await walk('admin', { url: late })).end, /connect_error=expired/);
    clear();
    const slow = await walk('admin', { before: () => inDb('UPDATE connector_logins SET expires_at = 1') });
    assert.match(slow.end, /connect_error=expired/);
    assert.deepEqual((await list()).connections, []);
  });

  test('finished in another browser, it connects nothing: no account is tied to a stranger’s channel', async () => {
    clear();
    for (const cookie of ['', 'connector_bind=AAAAAAAAAAAAAAAAAAAAAAAAAAAA']) {
      const { end } = await walk('admin', { cookie });
      assert.equal(end, '/settings?tab=integrations&connect_error=other_browser');
    }
    assert.deepEqual((await list()).connections, []);
    assert.equal(slack.redeemed.length, inDb("SELECT COUNT(*) AS n FROM audit_log WHERE action IN ('connection.made', 'connection.reconnected')")[0].n, 'and the code was not used');
  });

  test('approved in a browser nobody is signed in to here, or somebody else is: nothing is connected, and nothing fetched', async () => {
    clear();
    const before = slack.redeemed.length;
    // The address of the way there was passed on. A stranger followed it, in one browser from end to end, and approved.
    const { end, secret } = await walk('admin', { open: true });
    assert.match(end, /^https:\/\/portal\.example\.com\/settings\?tab=integrations&connect_finish=[\w-]{20,}$/);
    assert.deepEqual([(await list()).connections, slack.redeemed.length], [[], before]);
    const finish = new URL(end).searchParams.get('connect_finish');
    const ask = (body, token) => portal.call('/connectors/finish', { method: 'POST', token, body: body && { window_secret: secret, ...body } });
    assert.equal((await ask({ finish })).status, 401);
    for (const who of ['user', 'super', 'reseller', 'support']) if (as[who]) assert.equal((await ask({ finish }, as[who])).status, who === 'user' ? 403 : (await call(who, 'POST', '/connectors/slack/start')).status, who);
    assert.deepEqual((await ask({ finish }, as.boss)).body.data, { connect_error: 'expired' }, 'the administrator of another account');
    // Another administrator of the same account did not begin it either.
    inDb('UPDATE connector_logins SET user_id = (SELECT id FROM users WHERE tenant_id = ? AND id != ? LIMIT 1)', ID.acme, ID.admin);
    assert.deepEqual((await ask({ finish }, as.admin)).body.data, { connect_error: 'expired' });
    inDb('UPDATE connector_logins SET user_id = ?', ID.admin);
    for (const bad of [undefined, {}, { finish: 5 }, { finish: 'x'.repeat(200) }, { finish, window_secret: 5 }, { finish, window_secret: 'x'.repeat(200) }]) assert.equal((await ask(bad, as.admin)).status, 422);
    assert.deepEqual([(await list()).connections, slack.redeemed.length], [[], before]);
    // It is no ticket and no state, and what the service said is not to be read in the database.
    assert.ok(!JSON.stringify(inDb('SELECT * FROM connector_logins')).includes('code-'));
    // Whoever began it: once, and then they are asked about the one Slack named.
    const asked = (await ask({ finish }, as.admin)).body.data;
    assert.deepEqual((await ask({ finish }, as.admin)).body.data, { connect_error: 'expired' });
    assert.deepEqual((await call('admin', 'POST', '/connectors/confirm', { confirm: asked.confirm, connect: true })).body.data, { connected: 'slack' });
    assert.equal((await list()).connections.length, 1);
    clear();
    const late = await walk('admin', { open: true });
    inDb('UPDATE connector_logins SET expires_at = 1');
    assert.deepEqual((await ask({ finish: new URL(late.end).searchParams.get('connect_finish') }, as.admin)).body.data, { connect_error: 'expired' });
    for (const [url, error] of [['/connectors/go?ticket=', 'expired'], ['/connectors/callback?state=', 'expired']]) {
      const { end: there } = await walk('admin', { open: true });
      const res = await fetch(`${portal.base}${url}${new URL(there).searchParams.get('connect_finish')}`, { redirect: 'manual' });
      assert.equal(res.headers.get('location'), `/settings?tab=integrations&connect_error=${error}`);
    }
    assert.deepEqual((await list()).connections, []);
  });

  test('approved by a stranger, and the address they ended at opened by whoever pressed Connect: still nothing', async () => {
    clear();
    const before = slack.redeemed.length;
    const other = (await call('admin', 'POST', '/connectors/slack/start')).body.data.window_secret;
    // Their own session, but not the window that was given the secret: none, one that was guessed, one of another attempt.
    for (const has of [undefined, '', 'A'.repeat(43), other]) {
      const { end, secret, approve, back } = await walk('admin', { open: true });
      for (const seen of [end, approve, back, JSON.stringify(inDb('SELECT * FROM connector_logins'))]) assert.ok(!seen.includes(secret), 'nobody who has an address has it');
      const finish = new URL(end).searchParams.get('connect_finish');
      const ask = (window_secret) => call('admin', 'POST', '/connectors/finish', { finish, window_secret });
      assert.deepEqual((await ask(has)).body.data, { connect_error: 'other_browser' }, String(has));
      assert.deepEqual((await ask(secret)).body.data, { connect_error: 'expired' }, 'and it was good once');
    }
    assert.deepEqual([(await list()).connections, slack.redeemed.length], [[], before]);
    // The page keeps it in its own window, sends it, and has the value out of the address before it asks.
    const page = fs.readFileSync(path.join(import.meta.dirname, '../../web/src/components/connected-services.tsx'), 'utf8');
    assert.match(page, /sessionStorage\.setItem\(SECRET, window_secret\)/);
    assert.ok(!/localStorage/.test(page));
    assert.match(page, /setAddress\(\{ tab: 'integrations' \}, \{ replace: true \}\);\s*setConnecting\(true\);[\s\S]*?post\('\/connectors\/finish', \{ finish, window_secret: takeSecret\(\) \}\)/);
  });

  test('approved by a stranger, and the address they ended at opened in the very window that pressed Connect: it names theirs, and connects only on yes', async () => {
    clear();
    // Nothing in the way back tells this from an approval made here: the same
    // state, the same cookie, the same window. So the page has to ask.
    slack.channel = { id: 'C9', name: '#their-desk', team: 'T0009', company: 'Stranger Ltd' };
    const { end, secret } = await walk('admin', { open: true });
    const finish = new URL(end).searchParams.get('connect_finish');
    const asked = await call('admin', 'POST', '/connectors/finish', { finish, window_secret: secret });
    assert.equal(asked.status, 200, asked.text);
    const { confirm, ...shown } = asked.body.data;
    assert.match(confirm, /^[\w-]{20,}$/);
    const [{ name: account }] = inDb('SELECT name FROM tenants WHERE id = ?', ID.acme);
    assert.deepEqual(shown, { service: 'Slack', name: '#their-desk', company: 'Stranger Ltd', account });
    assert.deepEqual((await list()).connections, [], 'nothing is connected by the way back alone');
    const theirs = slack.hook({ id: 'C9', team: 'T0009' });
    assert.ok(!asked.text.includes(theirs) && !JSON.stringify(inDb('SELECT * FROM connector_logins')).includes(theirs), 'nor is the address of the channel answered or kept readable');
    const answer = (body, who = 'admin') => call(who, 'POST', '/connectors/confirm', body);
    for (const bad of [{}, { confirm }, { confirm, connect: 'yes' }, { confirm: 'x'.repeat(200), connect: true }]) assert.equal((await answer(bad)).status, 422);
    // Only whoever asked, on that account; and a value of the step before is not it.
    assert.deepEqual((await answer({ confirm, connect: true }, 'boss')).body.data, { connect_error: 'expired' });
    for (const who of ['user', 'super', 'reseller', 'support']) if (as[who]) assert.equal((await answer({ confirm, connect: true }, who)).status, who === 'user' ? 403 : (await call(who, 'POST', '/connectors/slack/start')).status, who);
    assert.deepEqual((await answer({ confirm: finish, connect: true })).body.data, { connect_error: 'expired' });
    // No: nothing, and that one is used up.
    assert.deepEqual((await answer({ confirm, connect: false })).body.data, { connect_error: 'declined' });
    assert.deepEqual((await answer({ confirm, connect: true })).body.data, { connect_error: 'expired' });
    assert.deepEqual((await list()).connections, []);
    assert.equal(inDb("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'connection.not_made' AND detail LIKE '%declined%'")[0].n, 1);
    // Not answered within the ten minutes: nothing either.
    const late = await walk('admin', { open: true });
    const later = (await call('admin', 'POST', '/connectors/finish', { finish: new URL(late.end).searchParams.get('connect_finish'), window_secret: late.secret })).body.data;
    inDb('UPDATE connector_logins SET expires_at = 1');
    assert.deepEqual((await answer({ confirm: later.confirm, connect: true })).body.data, { connect_error: 'expired' });
    assert.deepEqual((await list()).connections, []);
    // The page shows what was named and asks, and connects only on the second press.
    const page = fs.readFileSync(path.join(import.meta.dirname, '../../web/src/components/connected-services.tsx'), 'utf8');
    assert.match(page, /if \(!\('confirm' in result\)\) return said\(result\);\s*setConnecting\(false\);\s*setAsking\(result as Asking\);/);
    assert.match(page, /post\('\/connectors\/confirm', \{ confirm: asking\.confirm, connect: yes \}\)/);
    assert.match(page, /onClick=\{\(\) => decide\(true\)\}>Connect</);
    assert.ok(!/post\('\/connectors\/confirm'[^\n]*connect: true/.test(page), 'never without the press');
  });

  test('turned down at the service, or a service that will not complete it', async () => {
    slack.next.push({ deny: true });
    assert.equal((await walk()).end, `${AT}/settings?tab=integrations&connect_error=refused`);
    slack.channel.url = 'https://evil.example/services/T1/B1/abcdefghijklmnopqrst';
    assert.equal((await walk()).end, `${AT}/settings?tab=integrations&connect_error=failed`, 'an address that is not Slack’s');
    assert.deepEqual((await list()).connections, []);
  });

  test('somebody who lost the right to while they were away', async () => {
    for (const [away, home] of [["role = 'customer_user'", "role = 'customer_admin'"], ["status = 'disabled'", "status = 'active'"]]) {
      const { end } = await walk('admin', { before: () => inDb(`UPDATE users SET ${away} WHERE id = ?`, ID.admin) });
      inDb(`UPDATE users SET ${home} WHERE id = ?`, ID.admin);
      assert.match(end, /connect_error=not_allowed/, away);
    }
    const { end } = await walk('admin', { before: () => inDb('UPDATE tenants SET phi_mode = 1 WHERE id = ?', ID.acme) });
    inDb('UPDATE tenants SET phi_mode = 0 WHERE id = ?', ID.acme);
    assert.match(end, /connect_error=not_allowed/);
    assert.deepEqual((await list()).connections, []);
  });

  test('an address that was pasted: only Slack’s own, and up to five', async () => {
    const paste = (webhook_secret, name = '#a') => call('admin', 'POST', '/connectors/slack/address', { name, webhook_secret });
    for (const bad of ['', 'http://hooks.slack.com/services/T1/B1/abcdefghijklmnopqrst', 'https://hooks.slack.com.evil.example/services/T1/B1/abcdefghijklmnopqrst', 'https://hooks.slack.com/', 'https://127.0.0.1/services/T1/B1/abcdefghijklmnopqrst', 'https://hooks.slack.com@evil.example/services/T1/B1/abcdefghijklmnopqrst']) {
      const res = await paste(bad);
      assert.equal(res.status, 422, bad);
      assert.ok(!/abcdefghijklmnop/.test(res.text));
    }
    assert.equal((await paste(address('C1'), '')).status, 422);
    for (let i = 1; i <= 5; i++) assert.equal((await paste(address(`C${i}`), `#c${i}`)).status, 201);
    assert.equal((await paste(address('C6'))).status, 409);
    assert.equal((await paste(address('C5'), '#renamed')).status, 201, 'one it has');
    assert.equal((await list()).connections.length, 5);
      clear();
  });
});

describe('who may', () => {
  test('others see it at most, and another account finds nothing there', async () => {
    const made = await call('admin', 'POST', '/connectors/slack/address', { name: '#front', webhook_secret: address('C1') });
    const { id } = made.body.data;
    const job = inDb("INSERT INTO connector_jobs (connection_id, tenant_id, kind, dedupe, status, data) VALUES (?, ?, 'fax', 'x', 'failed', 'x') RETURNING id", id, ID.acme)[0].id;
    const settings = { events: ['text'], lines: null };
    const all = [['PUT', `/connectors/${id}`, settings], ['POST', `/connectors/${id}/test`], ['GET', `/connectors/${id}/activity`], ['POST', `/connectors/${id}/activity/${job}/retry`]];
    for (const [method, url, body] of [...all, ['DELETE', `/connectors/${id}`]]) assert.equal((await call('boss', method, url, body)).status, 404, `boss ${method} ${url}`);
    for (const who of ['user', 'super', 'reseller', 'support']) {
      if (!as[who]) continue;
      const q = who === 'user' ? '' : `?tenantId=${ID.acme}`;
      for (const [method, url, body] of [...all, ['POST', '/connectors/slack/start'], ['POST', '/connectors/slack/address', { name: '#x', webhook_secret: address('C9') }]]) {
        const res = await call(who, method, url + q, body);
        assert.ok([403, 404].includes(res.status), `${who} ${method} ${url} ${res.status}`);
      }
    }
    assert.equal((await call('user', 'GET', '/connectors')).status, 403);
    assert.equal((await call('user', 'DELETE', `/connectors/${id}`)).status, 403);
    // The same check guards the keys and webhooks beside it.
    assert.equal((await call('user', 'GET', '/integrations')).status, 403);
    const seen = await list('super', `?tenantId=${ID.acme}`);
    assert.equal(seen.connections.length, 1);
    assert.equal(seen.can_connect, false);
    assert.deepEqual(seen.lines, { dids: [], extensions: [] });
    assert.equal((await list('boss')).connections.length, 0);
    // A key made for a program does not reach any of it.
    const key = await call('admin', 'POST', '/integrations/keys', { name: 'k', scopes: ['calls:read'] });
    if (key.status === 201 || key.status === 200) {
      const secret = /"(?:key|secret|token)":"([^"]+)"/.exec(key.text)[1];
      assert.ok([401, 403, 404].includes((await portal.call('/connectors', { token: secret })).status));
    }
    const gone = await call('super', 'DELETE', `/connectors/${id}?tenantId=${ID.acme}`);
    assert.equal(gone.status, 200, gone.text);
    assert.equal(inDb('SELECT COUNT(*) AS n FROM connector_jobs')[0].n, 0);
  });

  test('what it is told, for the account’s own numbers and lines only', async () => {
    const { id } = (await call('admin', 'POST', '/connectors/slack/address', { name: '#front', webhook_secret: address('C1') })).body.data;
    const { lines } = await list();
    const theirs = (await list('boss')).lines.extensions[0] ?? inDb('SELECT id FROM extensions WHERE tenant_id = ?', ID.other)[0];
    const put = (body) => call('admin', 'PUT', `/connectors/${id}`, body);
    assert.equal((await put({ events: ['text'], lines: { dids: [], extensions: [theirs.id] } })).status, 422);
    assert.equal((await put({ events: ['text'], lines: { dids: [], extensions: [] } })).status, 422);
    assert.equal((await put({ events: ['everything'], lines: null })).status, 422);
    const ok = await put({ events: ['text', 'missed'], lines: { dids: [], extensions: [lines.extensions[0].id] } });
    assert.deepEqual([ok.body.data.events, ok.body.data.lines], [['missed', 'text'], { dids: [], extensions: [lines.extensions[0].id] }]);
    clear();
  });

  test('an account that holds health information, is unchecked or is closed cannot, and can still disconnect', async () => {
    const { id } = (await call('admin', 'POST', '/connectors/slack/address', { name: '#front', webhook_secret: address('C1') })).body.data;
    const tries = async (why) => {
      for (const [url, body] of [['/connectors/slack/start'], ['/connectors/slack/address', { name: '#x', webhook_secret: address('C2') }], [`/connectors/${id}/test`]]) assert.equal((await call('admin', 'POST', url, body)).status, 403, `${why} ${url}`);
    };
    inDb('UPDATE tenants SET phi_mode = 1 WHERE id = ?', ID.acme);
    await tries('health');
    assert.equal((await list()).available, false);
    inDb("UPDATE tenants SET phi_mode = 0, calling_restricted = 1, restricted_by = 'signup' WHERE id = ?", ID.acme);
    await tries('unchecked');
    assert.equal(slack.got.length, 0);
    assert.equal((await call('admin', 'DELETE', `/connectors/${id}`)).status, 200);
    inDb("UPDATE tenants SET calling_restricted = 0, restricted_by = '' WHERE id = ?", ID.acme);
  });

  test('switched off by the owner: seen as off, and can be disconnected', async () => {
    const { id } = (await call('admin', 'POST', '/connectors/slack/address', { name: '#front', webhook_secret: address('C1') })).body.data;
    await call('super', 'PUT', '/platform/connectors/slack', { enabled: false, client_id: slack.clientId });
    const seen = await list();
    assert.deepEqual([seen.services, seen.connections[0].status], [[], 'off']);
    assert.equal((await call('admin', 'POST', `/connectors/${id}/test`)).status, 404);
    assert.equal((await call('admin', 'DELETE', `/connectors/${id}`)).status, 200);
    await call('super', 'PUT', '/platform/connectors/slack', { enabled: true, client_id: slack.clientId });
  });
});

test('nothing that opens a connection is in the activity log, or in the server’s log', async () => {
  await call('admin', 'POST', '/connectors/slack/address', { name: '#front', webhook_secret: address('C1') });
  await walk();
  const seen = JSON.stringify(inDb('SELECT * FROM audit_log')) + portal.output.join('') + fs.readFileSync(path.join(portal.dir, 'audit.log'), 'utf8');
  for (const word of [slack.clientSecret, 'abcdefghijklmnop', 'xoxb-never-kept', 'code-1']) assert.ok(!seen.includes(word), word);
  for (const action of ['connector.updated', 'connection.started', 'connection.made', 'connection.reconnected', 'connection.updated', 'connection.tested', 'connection.removed']) assert.ok(seen.includes(action), action);
});
