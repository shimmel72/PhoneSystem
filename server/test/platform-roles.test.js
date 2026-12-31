import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { demoPortal, SUPER, ADMIN, USER } from './helpers/demo.js';
import {
  FIELDS, FILES, HIDDEN, OUTSIDE_THE_GATE, PLATFORM_ROLES, POLICY, VALUES, decisionFor, isSecretKey, withoutSecrets,
} from '../src/lib/platform-policy.js';

/**
 * Support, Billing and Read-only: platform staff who may do part of what a
 * full administrator may.
 *
 * The first test is the one that keeps the rest true. It walks the routes the
 * running server really has and fails when one is missing from
 * lib/platform-policy.js. If that is why you are reading this: decide who may
 * use the route you added (the rules are at the top of that file, and "F",
 * a full administrator only, is always a safe answer), and add its line.
 */

const ROOT = path.join(import.meta.dirname, '..');
const ROLES = Object.keys(PLATFORM_ROLES);
const REFUSED = /Your role cannot do this/;

/** Every route there is, as `METHOD /path`: the ones behind the gate, and the ones that are not. */
function walk() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-'));
  const script = `
    const { app, secured } = await import('./src/index.js');
    const { mountPath } = await import('./src/middleware/platform-gate.js');
    const { routeName } = await import('./src/lib/platform-policy.js');
    const inside = [], outside = [];
    const look = (stack, base, list) => {
      for (const layer of stack) {
        if (layer.route) for (const m of Object.keys(layer.route.methods)) list.push(routeName(m === '_all' ? 'ALL' : m.toUpperCase(), base + layer.route.path));
        else if (layer.handle?.stack) look(layer.handle.stack, base + mountPath(layer), layer.handle === secured ? inside : list);
      }
    };
    look(app._router.stack, '', outside);
    process.stdout.write('@@' + JSON.stringify({ inside, outside }) + '@@', () => process.exit(0));`;
  try {
    const { NODE_PATH, ...env } = process.env;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: ROOT,
      env: { ...env, DB_PATH: path.join(dir, 'walk.db'), PORT: '0', KNOWN_ADDRESSES_FILE: '/dev/null/x', ASTERISK_DRIVER: 'mock', APPLY_SPOOL: '/dev/null/apply', JWT_SECRET: 'walk-0123456789abcdefghijklmnopqrstuv' },
      encoding: 'utf8',
      stdio: 'pipe',
    });
    return JSON.parse(out.split('@@')[1]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('the table names every route', () => {
  let routes;
  before(() => {
    routes = walk();
  });

  test('every signed-in route has a decision, and every decision has a route', () => {
    const there = new Set(routes.inside);
    assert.ok(there.size > 500, `only ${there.size} routes were found, so the walk is broken`);
    assert.deepEqual([...there].filter((r) => !Object.hasOwn(POLICY, r)), [], 'add these to lib/platform-policy.js');
    assert.deepEqual(Object.keys(POLICY).filter((r) => !there.has(r)), [], 'these are in lib/platform-policy.js and nowhere else');
  });

  test('every route that is not behind the gate is one somebody looked at', () => {
    // The page itself, for a browser, exists only where the web app is built.
    const there = new Set(routes.outside);
    assert.deepEqual([...there].filter((r) => !OUTSIDE_THE_GATE.has(r)), []);
    assert.deepEqual([...OUTSIDE_THE_GATE].filter((r) => !there.has(r) && !r.includes('^') && r !== 'GET /site.webmanifest'), []);
  });

  test('the pages ask about routes and fields that exist', () => {
    // A button whose `needs` names a route that is not in the table is a
    // button nobody with one of these roles is ever shown, and a page that
    // asks for one is a page they cannot open. Neither looks broken.
    const src = path.join(ROOT, '..', 'web', 'src');
    const asked = new Set();
    for (const entry of fs.readdirSync(src, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.tsx?$/.test(entry.name)) continue;
      const text = fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8');
      for (const [, name] of text.matchAll(/['"`]((?:GET|POST|PUT|PATCH|DELETE) \/api\/[^'"`\s]+)['"`]/g)) asked.add(name);
    }
    assert.ok(asked.size > 100, `only ${asked.size} found: has the way of asking changed?`);
    for (const name of asked) {
      const [route, field] = name.split('#');
      assert.ok(POLICY[route], `${name} is asked about in web/src and is not in the table`);
      // `may()` says yes to every field of a route that has no list.
      if (field) assert.ok(FIELDS[route] || POLICY[route] === 'F', `${name}: that route takes every field, so asking about one says nothing`);
    }
  });

  test('a decision reads one way only', () => {
    for (const [name, line] of Object.entries(POLICY)) {
      assert.match(line, /^(F|S?B?R?!?\+?)$/, name);
      if (!line.includes('+')) {
        assert.ok(!FIELDS[name], `${name} names fields without a +`);
        continue;
      }
      for (const letter of line.replace(/[^SBR]/g, '')) assert.ok(FIELDS[name]?.[letter]?.length, `${name} names no fields for ${letter}`);
    }
    for (const list of [FIELDS, VALUES, HIDDEN]) for (const name of Object.keys(list)) assert.ok(POLICY[name] && POLICY[name] !== 'F', name);
    for (const name of FILES) assert.ok(POLICY[name] && POLICY[name] !== 'F', name);
  });

  test('Read-only has nothing but reads, and one acknowledgement of its own', () => {
    const changes = Object.keys(POLICY).filter((name) => POLICY[name].includes('R') && !name.startsWith('GET '));
    assert.deepEqual(changes, ['POST /api/legal/accept']);
  });

  test('nobody limited deletes an account, a person, a line, a phone, a number or a mailbox', () => {
    for (const name of ['tenants/:id', 'users/:id', 'extensions/:id', 'devices/:id', 'dids/:id', 'voicemail/boxes/:id', 'resellers/:id', 'staff/:id']) {
      assert.equal(POLICY[`DELETE /api/${name}`], 'F', name);
    }
    for (const name of Object.keys(POLICY).filter((n) => /\/api\/(staff(\/|$)|recordings\/:id|mobile|app|softphone\/start)/.test(n))) assert.equal(POLICY[name], 'F', name);
  });
});

/** The path of a route with real ids in it, on the account every plant below is on. */
const IDS = {};
function addressOf(name) {
  const route = name.slice(name.indexOf('/api') + 4);
  const own = (kind) => IDS[kind] ?? 1;
  const kindOf = (param) => {
    if (param !== 'id') return param;
    const hit = Object.keys(IDS).filter((k) => k.startsWith('/') && route.startsWith(`${k}/`)).sort((a, b) => b.length - a.length)[0];
    return hit ?? 'id';
  };
  const filled = route
    .replace(':format(csv|pdf)', 'csv')
    .replace(/:(\w+)(\([^)]*\))?/g, (_all, param) => own(kindOf(param)));
  return `${filled}?tenantId=${IDS['/tenants']}&reseller=1&resellerId=1&from=2020-01-01&to=2099-01-01&number=2165550100&period=2026-01&year=2026`;
}

const SECRET = 'PLANTSECRET';
const PRIVATE = 'PLANTPRIVATE';
const CALLER = '6145550177';
const CONTACT = 'PLANTCONTACT';

/** Something to find in every place a limited role must not be shown. */
const plant = (portal) =>
  portal.inDb(`
    const { encrypt } = await import('./src/lib/secrets.js');
    const S = (n) => encrypt('${SECRET}' + n);
    const t = db.prepare("SELECT id, reseller_id FROM tenants WHERE name LIKE 'Acme%'").get();
    const one = (sql, ...a) => db.prepare(sql).get(...a)?.id ?? 1;
    const run = (sql, ...a) => Number(db.prepare(sql).run(...a).lastInsertRowid);
    const box = one("SELECT box_id AS id FROM voicemail_messages WHERE tenant_id = ?", t.id);
    db.prepare('UPDATE devices SET sip_password = ?, web_password = ?, provisioning_password = ?').run(S('sip'), S('web'), S('prov'));
    db.prepare('UPDATE extensions SET voicemail_pin = ?').run(S('pin'));
    db.prepare('UPDATE voicemail_boxes SET pin = ?').run(S('pin'));
    db.prepare("UPDATE tenants SET provisioning_token = '${SECRET}token' || id, provisioning_password = ?").run(S('acct'));
    db.prepare('UPDATE trunks SET password = ?').run(S('trunk'));
    db.prepare("UPDATE users SET temp_password = ?, mfa_secret = ?, mfa_backup_codes = json_array('${SECRET}code')").run(S('temp'), S('totp'));
    db.prepare('UPDATE port_orders SET account_number = ?, account_pin = ?').run('${SECRET}acct', S('portpin'));
    db.prepare("UPDATE quotes SET accept_token = '${SECRET}quote' || id").run();
    db.prepare("UPDATE recordings SET transcript = '${PRIVATE}rec', transcript_status = 'done'").run();
    db.prepare("UPDATE voicemail_messages SET transcript = '${PRIVATE}vm', transcript_status = 'done', caller_id_num = '+1${CALLER}'").run();
    db.prepare("UPDATE cdrs SET src = '+1${CALLER}', clid = '${CALLER}' WHERE direction = 'inbound'").run();
    db.prepare("UPDATE cdrs SET dst = '+1${CALLER}' WHERE direction = 'outbound'").run();
    db.prepare("INSERT INTO phone_models (vendor, model, file_pattern, template) VALUES ('Yealink', 'T99', 'x.cfg', 'admin_password = ${SECRET}tpl')").run();
    run("INSERT INTO redirect_accounts (vendor, access_key_id, access_key) VALUES ('yealink', '${SECRET}ak', ?)", S('rps'));
    for (const v of ['polycom', 'grandstream']) run("INSERT INTO redirect_accounts (vendor, access_key_id, access_key, login_name, login_secret, base_url) VALUES (?, '${SECRET}id', ?, '${SECRET}login', ?, 'https://127.0.0.1:9/${SECRET}base')", v, S('zt'), S('ztp'));
    db.prepare("UPDATE tenants SET poly_profile = '${SECRET}profile', poly_profile_login = '${SECRET}profile-login'").run();
    const did = one("SELECT id FROM dids WHERE tenant_id = ? AND status = 'active'", t.id);
    run("INSERT INTO sms_tollfree_forms (did_id, tenant_id, details, sent_details) VALUES (?, ?, ?, ?)", did, t.id,
      ...['now', 'sent'].map((w) => JSON.stringify({ registration_type: 'EIN', registration_number: '${SECRET}' + w, use_case_summary: '${SECRET}words' })));
    db.prepare("UPDATE dids SET e164 = '+18005550188', sms_enabled = 1 WHERE id = ?").run(did);
    const site = run("INSERT INTO sites (tenant_id, name, address, street, city, state, postal_code, country) VALUES (?, 'Akron', '1 Main St, Akron, OH 44308', '1 Main St', 'Akron', 'OH', '44308', 'US')", t.id);
    run("INSERT INTO sms_messages (tenant_id, to_number, body, direction, did_id, peer_number) VALUES (?, '+1${CALLER}', '${PRIVATE}sms', 'inbound', ?, '+1${CALLER}')", t.id, did);
    run("INSERT INTO account_contacts (tenant_id, name, phone, notes) VALUES (?, '${CONTACT}', '+12165550188', '${CONTACT}')", t.id);
    run("INSERT INTO shared_contacts (tenant_id, name, number) VALUES (?, '${CONTACT}', '+12165550188')", t.id);
    run("INSERT INTO webhook_endpoints (tenant_id, url, secret, events) VALUES (?, 'https://hooks.example/${SECRET}url', ?, '[]')", t.id, S('hook'));
    const slack = run("INSERT INTO connections (tenant_id, provider, name, credential) VALUES (?, 'slack', '#front-desk', ?)", t.id, S('slack'));
    // A CRM, the platform's registration there, one being connected, and a browser that places a person's calls.
    run("INSERT INTO connector_apps (provider, client_id, client_secret, enabled) VALUES ('hubspot', 'c', ?, 1)", S('app'));
    const crm = run("INSERT INTO connections (tenant_id, provider, external_id, external_name, name, credential, place) VALUES (?, 'hubspot', '77', 'Acme', 'Acme', ?, 'acme')", t.id, S('hubspot'));
    const person = one("SELECT id FROM users WHERE tenant_id = ? AND role = 'customer_user' ORDER BY id", t.id);
    const admin = one("SELECT id FROM users WHERE tenant_id = ? AND role = 'customer_admin' ORDER BY id", t.id);
    run("INSERT INTO connection_people (connection_id, user_id, owner_id) VALUES (?, ?, '901')", crm, person);
    run("INSERT INTO connector_logins (key_hash, provider, tenant_id, user_id, expires_at, answer) VALUES ('${SECRET}login', 'hubspot', ?, ?, ?, ?)", t.id, admin, Date.now() + 600000, S('answer'));
    db.prepare('UPDATE tenants SET browser_calling = 1 WHERE id = ?').run(t.id);
    // As lib/calling-browsers.js marks one, or it is not connected any more.
    const mark = (await import('node:crypto')).createHash('sha256').update('calling-browser ' + db.prepare('SELECT password_hash FROM users WHERE id = ?').get(person).password_hash).digest('hex');
    const browser = run("INSERT INTO calling_browsers (tenant_id, user_id, name, token_hash, password_mark, made_by) VALUES (?, ?, 'Chrome', '${SECRET}browser', ?, 'admin@acme.demo.com')", t.id, person, mark);
    run("INSERT INTO calling_browser_codes (tenant_id, user_id, code_hash, password_mark, expires_at) VALUES (?, ?, '${SECRET}code', ?, datetime('now', '+10 minutes'))", t.id, person, mark);
    run("INSERT INTO sms_brands (tenant_id, company_name, ein) VALUES (?, 'Acme', '${SECRET}ein')", t.id);
    run("INSERT INTO reseller_payout_details (reseller_id, method, account_name, routing_number, account_number, account_last4, contact_email) VALUES (1, 'ach', 'Payee', '${SECRET}rtn', ?, '1234', 'pay@example.com')", S('bank'));
    run("INSERT INTO tenant_kyc (tenant_id, id_type, id_value, id_last4) VALUES (?, 'ein', ?, '6789')", t.id, S('kyc'));
    run("INSERT INTO tenant_sso (tenant_id, client_id, client_secret) VALUES (?, 'c', ?)", t.id, S('sso'));
    const room = run("INSERT INTO conference_rooms (tenant_id, number, name, pin, host_pin) VALUES (?, '8811', 'Room', ?, ?)", t.id, S('room'), S('host'));
    run("INSERT INTO emergency_calls (tenant_id, caller_id, uniqueid) VALUES (?, '+1${CALLER}', 'e1')", t.id);
    const request = run("INSERT INTO support_requests (tenant_id, subject) VALUES (?, 'Help')", t.id);
    run("INSERT INTO support_messages (request_id, body) VALUES (?, 'my door code is ${PRIVATE}')", request);
    const at = (table, where = 'tenant_id = ?') => one('SELECT id FROM ' + table + ' WHERE ' + where + ' ORDER BY id', ...(where.includes('?') ? [t.id] : []));
    return {
      '/tenants': t.id, tenantId: t.id, resellerId: 1, id: 1,
      '/users': at('users'), '/people': at('users', "tenant_id = ? AND role = 'customer_user'"), '/extensions': at('extensions'), '/devices': at('devices'), '/e911': at('devices'),
      deviceId: at('devices', "tenant_id = ? AND kind = 'desk_phone'"), '/dids': did, didId: did, '/queues': at('queues'), '/voicemail/boxes': box, '/recordings': at('recordings'),
      '/conferences': room, '/support/requests': request, '/billing/invoices': at('invoices'), '/billing/payments': at('payments'), '/billing/payouts/statements': at('reseller_statements', '1=1'),
      '/porting': at('port_orders'), '/quotes': at('quotes', '1=1'), '/resellers': 1, resource: 'ring-groups', '/routing/ring-groups': at('ring_groups'), '/routing/ivrs': at('ivrs'),
      '/routing/paging-groups': at('paging_groups'), slug: 'master-service-agreement', '/provisioning/devices': at('devices', "tenant_id = ? AND kind = 'desk_phone'"), '/voicemail': 1, userId: at('users'), extensionId: at('extensions'), kind: 'unavailable',
      '/organisation/sites': site, '/texting/numbers': did, '/texting/platform/numbers': did,
      '/connectors': slack, provider: 'slack', '/platform/rate-decks': at('rate_decks', '1=1'),
      crm, '/calling-browsers/account': browser, '/calling-browsers': browser, browserOf: person,
    };`);

describe('what counts as a secret', () => {
  test('is found by its name at any depth, and a flag about one is left', () => {
    const { value, removed } = withoutSecrets({
      data: [{ sip_password: 'x', pin: '1234', has_pin: true, name: 'n', deep: { client_secret: 's', provisioning_token: 't' } }],
      url: 'https://portal.example/prov/abcdefghijkl/001565aabbcc.cfg',
      tenant: { poly_profile: 'p', poly_profile_login: 'l', registration_number: '12-3456789', access_key_id: 'k', login_name: 'me' },
    });
    assert.equal(removed, true);
    assert.deepEqual(value, { data: [{ has_pin: true, name: 'n', deep: {} }], url: 'https://portal.example/prov/(hidden)/001565aabbcc.cfg', tenant: {} });
    assert.equal(withoutSecrets({ pin: '' }).removed, false);
    for (const key of ['spinner', 'tokens_used', 'pinned', 'password_changed_at']) assert.equal(isSecretKey(key), false, key);
  });
});

describe('on a running portal', () => {
  let portal;
  const token = {};
  let operator;

  before(async () => {
    portal = await demoPortal({ prefix: 'platform-roles-' });
    Object.assign(IDS, plant(portal));
    operator = await portal.login(SUPER);
    for (const role of ROLES) {
      const made = await portal.call('/staff', { token: operator, method: 'POST', body: { email: `${role}@platform.demo.com`, name: role, password: 'violet harbour kettle 9', role } });
      assert.equal(made.status, 201, made.text);
      assert.equal(made.body.data.reseller_id, null);
      const signed = await portal.call('/auth/login', { method: 'POST', body: { email: `${role}@platform.demo.com`, password: 'violet harbour kettle 9' } });
      assert.equal(signed.status, 200, signed.text);
      token[role] = signed.body.token;
    }
  });
  after(() => portal?.stop());

  const as = (role, pathname, options = {}) => portal.call(pathname, { token: token[role], ...options });
  const auditRows = (where) => portal.inDb(`return db.prepare("SELECT actor_id, actor_email, actor_role, action, tenant_id, detail FROM audit_log WHERE ${where} ORDER BY id").all();`);

  test('everything not listed for a role is refused, and nothing happens', async () => {
    const counts = () => portal.inDb(`return Object.fromEntries(['tenants','users','extensions','devices','dids','staff','plans','resellers','recordings','trunks'].map((t) => [t, db.prepare('SELECT count(*) AS n FROM ' + t).get().n]));`);
    const before = counts();
    for (const role of ROLES) {
      const closed = Object.keys(POLICY).filter((name) => !decisionFor(name, role));
      assert.ok(closed.length > 200);
      const wrong = [];
      for (const name of closed) {
        const method = name.split(' ')[0];
        const r = await as(role, addressOf(name), { method, ...(method === 'GET' ? {} : { body: {} }) });
        if (r.status !== 403 || !REFUSED.test(r.body?.error ?? '')) wrong.push(`${name} ${r.status}`);
      }
      assert.deepEqual(wrong, [], role);
    }
    assert.deepEqual(counts(), before);
    assert.deepEqual(auditRows("actor_role LIKE 'platform_%' AND action != 'login'").filter((r) => !/^(auth|session)/.test(r.action)), []);
  });

  test('nothing private is in any page a role may open', async () => {
    const found = [];
    for (const role of ROLES) {
      const kept = [SECRET, `${PRIVATE}rec`, `${PRIVATE}vm`, `${PRIVATE}sms`];
      if (role === 'platform_readonly') kept.push(CALLER, PRIVATE);
      if (role !== 'platform_support') kept.push(CONTACT);
      for (const name of Object.keys(POLICY).filter((n) => n.startsWith('GET ') && decisionFor(n, role))) {
        const r = await as(role, addressOf(name));
        if (r.status === 403 || (r.status >= 500 && r.status !== 503)) found.push(`${role} ${name} ${r.status} ${r.text.slice(0, 120)}`);
        // The letter that moves a customer's numbers has to carry the account number at their old carrier.
        const allowed = name === 'GET /api/porting/:id/loa' ? ['acct'] : [];
        for (const word of kept) {
          const at = r.text.indexOf(word);
          if (at >= 0 && !allowed.some((a) => r.text.startsWith(word + a, at))) found.push(`${role} ${name}: ${r.text.slice(Math.max(0, at - 60), at + 40)}`);
        }
      }
    }
    assert.deepEqual(found, []);
  });

  test("a maker's phones are listed without whose account they are in", async () => {
    for (const vendor of ['grandstream', 'polycom', 'yealink']) for (const role of ['platform_support', 'platform_readonly']) {
      const r = await as(role, `/provisioning/vendor-console?vendor=${vendor}`);
      assert.equal(r.status, 200, r.text);
      assert.equal(r.body.accounts.length, 1);
      assert.doesNotMatch(r.text, new RegExp(SECRET));
    }
  });

  test('an answer that had a secret in it says so, and a full administrator still gets the whole of it', async () => {
    const held = await as('platform_support', '/platform/trunks');
    assert.equal(held.body.redacted, true);
    const whole = await portal.call('/platform/trunks', { token: operator });
    assert.equal('redacted' in whole.body, false);
    assert.ok(whole.text.includes('password'));
  });

  test("the activity log leaves out a webhook's address, in the page, in the file and in a search", async () => {
    const customer = await portal.login(ADMIN);
    const send = (method, p, body) => portal.call(`/integrations/webhooks${p}`, { token: customer, method, body });
    const { id } = (await send('POST', '', { url: 'https://hooks.example.com/catch/PATHKEY1', events: ['call.completed'] })).body.data;
    assert.equal((await send('PUT', `/${id}`, { url: 'https://hooks.example.com/catch/PATHKEY2' })).status, 200);
    assert.equal((await send('DELETE', `/${id}`)).status, 200);
    // Rows of the kind that are not JSON, and one with a phone's address in it.
    portal.inDb(`const put = db.prepare("INSERT INTO audit_log (actor_email, tenant_id, action, entity, detail) VALUES ('old', 1, ?, ?, ?)");
      put.run('webhook.created', 'webhook', 'https://hooks.example.com/catch/PATHKEY3');
      put.run('device.noted', 'device', JSON.stringify({ at: 'https://portal.example/prov/abcdefghijkl/x.cfg', deep: { pin: '4471' }, left: 'as it was' })); return 1;`);
    for (const query of ['action=webhook.', 'action=webhook.&format=csv']) {
      const [held, whole] = [await as('platform_support', `/system/audit?${query}`), await portal.call(`/system/audit?${query}`, { token: operator })];
      assert.equal(held.status, 200);
      for (const action of ['webhook.created', 'webhook.updated', 'webhook.removed']) assert.ok(held.text.includes(action), `${query} ${action}`);
      assert.doesNotMatch(held.text, /PATHKEY|hooks\.example/);
      assert.ok(['PATHKEY1', 'PATHKEY2', 'PATHKEY3'].every((k) => whole.text.includes(k)));
    }
    for (const query of ['action=device.noted', 'action=device.noted&format=csv']) {
      const { text } = await as('platform_support', `/system/audit?${query}`);
      assert.doesNotMatch(text, /abcdefghijkl|4471/);
      assert.match(text, /as it was/);
    }
    assert.equal((await as('platform_support', '/system/audit?q=PATHKEY')).body.total, 0);
    assert.equal((await portal.call('/system/audit?q=PATHKEY', { token: operator })).body.total, 4);
    assert.ok((await as('platform_support', '/system/audit?q=as+it+was')).body.total >= 1);
  });

  test("the activity log leaves out what a customer's Poly profile is called", async () => {
    assert.equal((await portal.call(`/provisioning/account-credentials?tenantId=${IDS['/tenants']}`, { token: operator, method: 'POST', body: {} })).status < 300, true);
    const saved = await portal.call(`/provisioning/poly-profile?tenantId=${IDS['/tenants']}`, { token: operator, method: 'PUT', body: { name: 'OPERATORSNAME' } });
    assert.equal(saved.status, 200, saved.text);
    for (const query of ['action=provisioning.poly', 'action=provisioning.poly&format=csv']) {
      const [held, whole] = [await as('platform_support', `/system/audit?${query}`), await portal.call(`/system/audit?${query}`, { token: operator })];
      assert.ok(held.text.includes('provisioning.poly_profile_saved'), query);
      assert.doesNotMatch(held.text, /OPERATORSNAME/);
      assert.match(whole.text, /OPERATORSNAME/);
    }
    assert.equal((await as('platform_support', '/system/audit?q=OPERATORSNAME')).body.total, 0);
    assert.equal((await portal.call('/system/audit?q=OPERATORSNAME', { token: operator })).body.total, 1);
    // A search still finds what else is written about an account.
    portal.inDb(`db.prepare("INSERT INTO audit_log (actor_email, tenant_id, action, entity, detail) VALUES ('old', 1, 'tenant.updated', 'tenant', '{\\"profile\\":\\"PLAINWORDS\\"}')").run();`);
    assert.equal((await as('platform_support', '/system/audit?q=PLAINWORDS')).body.total, 1);
  });

  test("Support runs a customer's sites, and Read-only sees them", async () => {
    const at = `?tenantId=${IDS['/tenants']}`;
    const [site, device] = [IDS['/organisation/sites'], IDS.deviceId];
    const send = (role, method, p, body) => as(role, `${p}${at}`, { method, body });
    for (const role of ['platform_billing', 'platform_readonly']) {
      assert.equal((await send(role, 'PUT', '/organisation/devices', { device_ids: [device], site_id: site })).status, 403);
      assert.equal((await send(role, 'POST', `/e911/${device}/site-address`, { answer: 'here', address: 'x' })).status, 403);
    }
    const put = await send('platform_support', 'PUT', '/organisation/devices', { device_ids: [device], site_id: site });
    assert.equal(put.status, 200, put.text);
    const [check] = put.body.data.site_checks;
    assert.equal(check.device_id, device);
    assert.equal((await send('platform_support', 'PUT', '/organisation/people', { user_ids: [IDS['/people']], site_id: site })).status, 200);
    const sites = await as('platform_readonly', `/organisation/sites${at}`);
    assert.equal(sites.body.data.find((s) => s.id === site).phones, 1);
    const waiting = await as('platform_readonly', `/e911/coverage${at}`);
    assert.ok(waiting.body.data.site_checks.some((c) => c.device_id === device), 'and which phones nobody has answered for');
    const answered = await send('platform_support', 'POST', `/e911/${device}/site-address`, { answer: 'here', address: check.offers });
    assert.ok(answered.status < 300, answered.text);
    assert.equal((await send('platform_support', 'PUT', `/organisation/sites/${site}`, { name: 'Akron', caller_id: '' })).status, 200);
    assert.equal((await send('platform_support', 'DELETE', `/organisation/sites/${site}`)).status, 403);
  });

  test("a customer's connected services and browsers: Support can end one, and nobody limited connects one", async () => {
    // What docs/platform-roles.md says, and nothing more: anything else here is a full administrator's.
    const decided = Object.fromEntries(Object.entries(POLICY).filter(([n, line]) => /\/api\/(connectors|calling-browsers)/.test(n) && line !== 'F'));
    assert.deepEqual(decided, {
      'GET /api/connectors': 'SR', 'DELETE /api/connectors/:id': 'S', 'GET /api/calling-browsers/account': 'SR', 'DELETE /api/calling-browsers/account/:id': 'S',
      // The Teams app, which holds no key and connects nothing: staff can fetch it for a customer (docs/teams.md).
      'GET /api/connectors/teams': 'SR', 'GET /api/connectors/teams-app.zip': 'SR',
    });
    const at = `?tenantId=${IDS['/tenants']}`;
    const send = (role, method, p, body) => as(role, `${p}${at}`, { method, body });
    const left = () => portal.inDb(`return {
      on: db.prepare('SELECT browser_calling AS v FROM tenants WHERE id = ${IDS['/tenants']}').get().v,
      browsers: db.prepare('SELECT count(*) AS n FROM calling_browsers').get().n,
      codes: db.prepare('SELECT count(*) AS n FROM calling_browser_codes').get().n,
      crm: db.prepare("SELECT count(*) AS n FROM connections WHERE provider = 'hubspot'").get().n,
      logins: db.prepare('SELECT count(*) AS n FROM connector_logins').get().n,
    };`);
    const before = left();
    assert.deepEqual(before, { on: 1, browsers: 1, codes: 1, crm: 1, logins: 1 });
    for (const role of ROLES) {
      for (const [method, p, body] of [
        ['POST', '/connectors/hubspot/start', { place: 'acme' }],
        ['POST', '/connectors/finish', { finish: 'x', window_secret: 'y' }],
        ['POST', '/connectors/confirm', { confirm: 'x', connect: true }],
        ['PUT', `/connectors/${IDS.crm}`, { events: [], lines: null, crm: { unknown: 'log', recording_link: true, words: true } }],
        ['GET', `/connectors/${IDS.crm}/people`],
        ['PUT', `/connectors/${IDS.crm}/people`, { people: [] }],
        ['GET', `/connectors/${IDS.crm}/activity`],
        ['PUT', '/calling-browsers/account', { on: false }],
        ['PUT', '/calling-browsers/account', { on: true }],
        ['POST', '/calling-browsers/account/code', { user_id: IDS.browserOf }],
        ['POST', '/calling-browsers/code'],
        ['GET', '/my/ring-notice'],
      ]) {
        const r = await send(role, method, p, body);
        assert.equal(r.status, 403, `${role} ${method} ${p} ${r.text}`);
        assert.match(r.body.error, REFUSED);
      }
      const seen = await send(role, 'GET', '/calling-browsers/account');
      if (role === 'platform_billing') {
        assert.equal(seen.status, 403);
        continue;
      }
      assert.equal(seen.status, 200, seen.text);
      assert.equal(seen.body.data.browsers.length, 1);
      assert.doesNotMatch(seen.text, new RegExp(SECRET));
      const services = await send(role, 'GET', '/connectors');
      assert.ok(services.body.data.connections.some((c) => c.provider === 'hubspot'));
      assert.equal(services.body.data.can_connect, false);
      assert.doesNotMatch(services.text, new RegExp(SECRET));
    }
    for (const role of ['platform_billing', 'platform_readonly']) {
      assert.equal((await send(role, 'DELETE', `/calling-browsers/account/${IDS['/calling-browsers/account']}`)).status, 403);
      assert.equal((await send(role, 'DELETE', `/connectors/${IDS.crm}`)).status, 403);
    }
    assert.deepEqual(left(), before, 'nothing was changed by any of that');

    const ended = await send('platform_support', 'DELETE', `/calling-browsers/account/${IDS['/calling-browsers/account']}`);
    assert.equal(ended.status, 200, ended.text);
    assert.deepEqual(ended.body.data.browsers, []);
    const gone = await send('platform_support', 'DELETE', `/connectors/${IDS.crm}`);
    assert.equal(gone.status, 200, gone.text);
    assert.deepEqual({ ...left(), logins: 1 }, { on: 1, browsers: 0, codes: 1, crm: 0, logins: 1 }, 'one browser and one service, and the account switched on still');
    const logged = auditRows("actor_role = 'platform_support' AND action IN ('calling_browser.disconnected', 'connection.removed')").map((r) => r.action);
    assert.deepEqual(logged, ['calling_browser.disconnected', 'connection.removed']);
  });

  test("nobody limited reaches a toll-free form or what the platform has at a phone maker", () => {
    for (const name of Object.keys(POLICY).filter((n) => /tollfree|poly-profile|redirect-account/.test(n))) assert.equal(POLICY[name], 'F', name);
  });

  test('odd spellings of an address reach the same decision', async () => {
    for (const address of ['/Staff', '/staff/', '/STAFF/1', '/staff//', '/platform/../staff', '/tenants/1/export.zip/', '/Recordings/1/download', '/system/config/PJSIP', '/%73taff', '/tenants/1/../../staff']) {
      const r = await as('platform_readonly', address);
      assert.ok([403, 404].includes(r.status), `${address} ${r.status}`);
      assert.equal(r.text.includes('@'), false, address);
    }
    const head = await as('platform_readonly', `/staff`, { method: 'HEAD' });
    assert.equal(head.status, 403);
    assert.equal((await as('platform_readonly', '/tenants', { method: 'HEAD' })).status, 200);
    assert.equal((await as('platform_readonly', '/no-such-page')).status, 404);
  });

  test('a role sends only the fields it has', async () => {
    const ext = `/extensions/${IDS['/extensions']}`;
    for (const body of [{ voicemail_pin: '4826' }, { email: 'me@example.com' }, { vm_to_email: true }, { call_recording: 'off' }, { user_id: 3 }, { display_name: 'A', recording_notify_email: 'me@example.com' }]) {
      const r = await as('platform_support', ext, { method: 'PATCH', body });
      assert.equal(r.status, 403, JSON.stringify(body));
      assert.match(r.body.error, /Your role cannot set "/);
      assert.equal(Object.keys(r.body.details ?? r.body.fields ?? {}).length, 1);
    }
    assert.equal((await as('platform_support', ext, { method: 'PATCH', body: { display_name: 'Front desk' } })).status, 200);

    const tenant = `/tenants/${IDS['/tenants']}`;
    assert.equal((await as('platform_support', tenant, { method: 'PATCH', body: { billing_email: 'x@example.com' } })).status, 403);
    assert.equal((await as('platform_billing', tenant, { method: 'PATCH', body: { billing_email: 'x@example.com' } })).status, 200);
    assert.equal((await as('platform_billing', tenant, { method: 'PATCH', body: { status: 'suspended' } })).status, 403);
    assert.equal((await as('platform_support', tenant, { method: 'PATCH', body: { voicemail_retention_days: 1 } })).status, 403);
    assert.equal((await as('platform_support', tenant, { method: 'PATCH', body: { reseller_id: 2 } })).status, 403);

    // Naming a customer on a change is moving the thing to them, which for a
    // phone number is where its calls go.
    const did = `/dids/${IDS['/dids']}`;
    assert.equal((await as('platform_support', did, { method: 'PATCH', body: { tenant_id: 2 } })).status, 403);
    assert.equal((await as('platform_support', did, { method: 'PATCH', body: { label: 'Main', tenant_id: IDS['/tenants'] } })).status, 403);
    assert.equal((await as('platform_support', did, { method: 'PATCH', body: { label: 'Main' } })).status, 200);

    const box = `/voicemail/boxes/${IDS['/voicemail/boxes']}`;
    for (const body of [{ pin: '4826' }, { email: 'me@example.com' }, { sms_notify: '+16145550100' }, { retention_days: 1 }, { transcribe: 'on' }]) assert.equal((await as('platform_support', box, { method: 'PUT', body })).status, 403);
    assert.equal((await as('platform_support', `/texting/numbers/${IDS['/dids']}?tenantId=${IDS['/tenants']}`, { method: 'PUT', body: { people: [1] } })).status, 403);
    assert.equal((await as('platform_billing', '/billing/charges', { method: 'POST', body: { tenant_id: IDS['/tenants'], description: 'Setup', unit_cents: 100, wholesale_cents: 1 } })).status, 403);
    assert.equal((await as('platform_support', ext, { method: 'PATCH', body: [{ email: 'x@example.com' }] })).status, 403);
  });

  test('Support adds a person without ever holding their password', async () => {
    const body = { name: 'New Starter', email: 'new.starter@example.com', role: 'customer_user', tenant_id: IDS['/tenants'] };
    assert.equal((await as('platform_support', '/users', { method: 'POST', body: { ...body, role: 'customer_admin' } })).status, 403);
    assert.equal((await as('platform_support', '/users', { method: 'POST', body: { ...body, password: 'violet harbour kettle 9' } })).status, 403);
    const made = await as('platform_support', '/users', { method: 'POST', body });
    assert.equal(made.status, 201, made.text);
    assert.equal(/password/.test(made.text), false);
    const id = made.body.data.id;
    for (const change of [{ email: 'me@example.com' }, { role: 'customer_admin' }, { can_monitor: true }]) assert.equal((await as('platform_support', `/users/${id}`, { method: 'PATCH', body: change })).status, 403);
    assert.equal((await as('platform_support', `/users/${id}`, { method: 'PATCH', body: { name: 'New Person' } })).status, 200);
    assert.equal((await as('platform_support', `/users/${id}/reset-password`, { method: 'POST', body: { password: 'violet harbour kettle 9' } })).status, 403);
  });

  test('a phone Support adds comes back without its password', async () => {
    const made = await as('platform_support', `/devices?tenantId=${IDS['/tenants']}`, { method: 'POST', body: { label: 'Spare desk phone', kind: 'desk_phone', user_id: IDS['/people'] } });
    assert.equal(made.status, 201, made.text);
    assert.equal(/"(sip_password|password)"/.test(made.text), false);
    const id = made.body.data?.id ?? made.body.data?.device?.id;
    assert.equal((await as('platform_support', `/devices/${id}/credentials`)).status, 403);
    assert.equal((await as('platform_support', `/provisioning/devices/${id}`)).status, 403);
  });

  test("Support cannot record a person's own greeting", async () => {
    const person = portal.inDb(`return db.prepare("SELECT id FROM voicemail_boxes WHERE tenant_id = ? AND extension_id IS NOT NULL").get(${IDS['/tenants']}).id;`);
    const audio = `data:audio/wav;base64,${Buffer.alloc(2000).toString('base64')}`;
    const r = await as('platform_support', `/voicemail/boxes/${person}/greetings/unavail`, { method: 'POST', body: { audio } });
    assert.equal(r.status, 403, r.text);
  });

  test('the log says who it was, in their own role, and which private page they opened', async () => {
    const calls = await as('platform_support', `/cdrs?tenantId=${IDS['/tenants']}&q=${CALLER}`);
    assert.equal(calls.status, 200);
    await as('platform_support', `/organisation/sites?tenantId=${IDS['/tenants']}`, { method: 'POST', body: { name: 'Depot' } });
    const rows = auditRows("actor_email = 'platform_support@platform.demo.com'");
    assert.ok(rows.length > 2);
    assert.deepEqual([...new Set(rows.map((r) => r.actor_role))], ['platform_support']);
    const seen = rows.filter((r) => r.action === 'private.viewed').at(-1);
    assert.deepEqual(JSON.parse(seen.detail), { page: '/api/cdrs', tenantId: String(IDS['/tenants']), q: CALLER });
    // The customer's own administrator is shown what changed, not that anybody looked.
    const theirs = await portal.call('/system/audit?limit=500', { token: await portal.login(ADMIN) });
    assert.equal(theirs.text.includes('private.viewed'), false);
  });

  test('the doors that are not behind the gate stay shut', async () => {
    const rec = `/recordings/${IDS['/recordings']}`;
    for (const role of ROLES) {
      assert.ok((await as(role, `/sso/config?tenantId=${IDS['/tenants']}`)).status >= 400);
      assert.equal((await as(role, `${rec}/playback-token`, { method: 'POST', body: {} })).status, 403);
      const sid = portal.inDb(`return db.prepare("SELECT id FROM staff WHERE email = '${role}@platform.demo.com'").get().id;`);
      // A link made for them by somebody who should not have.
      const link = portal.inDb(`process.env.JWT_SECRET = 'demo-portal-test-secret-0123456789abcdefghijkl';
        const m = await import('./src/lib/media-token.js');
        const { withinTenancy, mediaViewer } = await import('./src/middleware/auth.js');
        return withinTenancy(mediaViewer({ staff: true, userId: ${sid} }), ${IDS['/tenants']});`);
      assert.equal(link, false);
      for (const door of ['/auth/app/login', '/auth/mobile/login']) {
        const r = await portal.call(door, { method: 'POST', body: { email: `${role}@platform.demo.com`, password: 'violet harbour kettle 9' } });
        assert.notEqual(r.status, 200, door);
      }
      assert.equal((await as(role, '/mobile/config')).status, 403);
      assert.equal((await as(role, `/integrations/keys?tenantId=${IDS['/tenants']}`, { method: 'POST', body: { name: 'k', access: 'write' } })).status, 403);
    }
  });

  test('without the gate the role is nobody at all, as it is to an older server', async () => {
    portal.inDb(`db.prepare("INSERT INTO staff (email, name, password_hash, role) SELECT 'old@platform.demo.com', 'Old', password_hash, 'platform_unheard_of' FROM staff WHERE email = 'platform_support@platform.demo.com'").run();`);
    const signed = await portal.call('/auth/login', { method: 'POST', body: { email: 'old@platform.demo.com', password: 'violet harbour kettle 9' } });
    for (const p of ['/tenants', '/users', '/cdrs', '/recordings', '/billing/invoices', '/resellers', `/tenants/${IDS['/tenants']}`, `/extensions?tenantId=${IDS['/tenants']}`, '/platform/trunks', '/staff']) {
      const r = await portal.call(p, { token: signed.body?.token });
      assert.ok(r.status >= 400 || r.body?.data?.length === 0, `${p} ${r.status} ${r.text.slice(0, 200)}`);
    }
    // Being on no reseller's book is not a kinship with a full administrator, who is on none either.
    for (const [method, p, body] of [['POST', '/staff', { email: 'boss@example.com', name: 'Boss', password: 'violet harbour kettle 9', role: 'super_admin' }], ['POST', '/staff/1/reset-password', { password: 'violet harbour kettle 9' }], ['PATCH', '/staff/1', { status: 'disabled' }]]) {
      assert.equal((await portal.call(p, { token: signed.body?.token, method, body })).status, 403, `${method} ${p}`);
    }
    // An older server has that hole, so it must not let these people in at
    // all: it knows one word for a login that is on, and this is not it.
    const kept = portal.inDb(`return db.prepare("SELECT status FROM staff WHERE role IN ('platform_support', 'platform_billing', 'platform_readonly')").all().map((r) => r.status);`);
    assert.ok(kept.length >= 3);
    assert.equal(kept.includes('active'), false);
    const listed = await portal.call('/staff', { token: operator });
    assert.ok(listed.body.data.filter((s) => s.role.startsWith('platform_')).every((s) => s.status === 'active'));
  });

  test('Billing works with the money', async () => {
    const id = IDS['/tenants'];
    const charge = await as('platform_billing', '/billing/charges', { method: 'POST', body: { tenant_id: id, description: 'Site visit', unit_cents: 5000 } });
    assert.equal(charge.status, 201, charge.text);
    const credit = await as('platform_billing', '/billing/credits', { method: 'POST', body: { tenant_id: id, amount_cents: 500, reason: 'Goodwill' } });
    assert.ok(credit.status < 300, credit.text);
    assert.equal((await as('platform_support', '/billing/credits', { method: 'POST', body: { tenant_id: id, amount_cents: 500, reason: 'Goodwill' } })).status, 403);
    const pdf = await as('platform_billing', `/billing/invoices/${IDS['/billing/invoices']}/pdf`);
    assert.match(pdf.headers.get('content-type'), /application\/pdf/);
  });

  test('only a full administrator gives these roles, and they are never on a reseller', async () => {
    const reseller = await portal.login('admin@northwind.demo.com');
    for (const role of ROLES) {
      const r = await portal.call('/staff', { token: reseller, method: 'POST', body: { email: `x-${role}@example.com`, name: 'X', password: 'violet harbour kettle 9', role } });
      assert.equal(r.status, 403);
    }
    const mine = portal.inDb(`return db.prepare("SELECT id FROM staff WHERE email = 'admin@northwind.demo.com'").get().id;`);
    assert.equal((await portal.call(`/staff/${mine}`, { token: reseller, method: 'PATCH', body: { role: 'platform_readonly' } })).status, 403);
    // Given one, a reseller's administrator leaves the reseller behind and is signed out.
    assert.equal((await portal.call(`/staff/${mine}`, { token: operator, method: 'PATCH', body: { role: 'platform_readonly' } })).body.data.reseller_id, null);
    assert.equal((await portal.call('/tenants', { token: reseller })).status, 401);
    // And going back takes naming one.
    assert.equal((await portal.call(`/staff/${mine}`, { token: operator, method: 'PATCH', body: { role: 'reseller_admin' } })).status, 400);
    const back = await portal.call(`/staff/${mine}`, { token: operator, method: 'PATCH', body: { role: 'reseller_admin', reseller_id: 1 } });
    assert.equal(back.body.data.reseller_id, 1);
  });

  test('a limited login in the database with a reseller on it is refused everything', async () => {
    portal.inDb(`db.prepare("UPDATE staff SET reseller_id = 1 WHERE email = 'platform_support@platform.demo.com'").run();`);
    assert.equal((await as('platform_support', '/tenants')).status, 403);
    portal.inDb(`db.prepare("UPDATE staff SET reseller_id = NULL WHERE email = 'platform_support@platform.demo.com'").run();`);
    assert.equal((await as('platform_support', '/tenants')).status, 200);
  });

  test('the only full administrator cannot be limited, switched off or removed, whoever else is there', async () => {
    const all = portal.inDb(`db.prepare("UPDATE staff SET status = 'disabled' WHERE role = 'super_admin' AND email != '${SUPER}'").run(); return db.prepare("SELECT id FROM staff WHERE email = '${SUPER}'").get().id;`);
    for (const role of ROLES) assert.equal((await portal.call(`/staff/${all}`, { token: operator, method: 'PATCH', body: { role } })).status, 409);
    assert.equal((await portal.call(`/staff/${all}`, { token: operator, method: 'PATCH', body: { status: 'disabled' } })).status, 409);
    assert.equal((await portal.call('/tenants', { token: operator })).status, 200);
  });

  test('one switched off is off, and switched on again is on', async () => {
    const id = portal.inDb(`return db.prepare("SELECT id FROM staff WHERE email = 'platform_billing@platform.demo.com'").get().id;`);
    const status = (value) => portal.call(`/staff/${id}`, { token: operator, method: 'PATCH', body: { status: value } });
    assert.equal((await status('disabled')).body.data.status, 'disabled');
    assert.equal((await as('platform_billing', '/tenants')).status, 403);
    assert.equal((await portal.call('/auth/login', { method: 'POST', body: { email: 'platform_billing@platform.demo.com', password: 'violet harbour kettle 9' } })).status, 403);
    assert.equal((await status('active')).body.data.status, 'active');
    assert.equal((await as('platform_billing', '/tenants')).status, 200);
    // And the link in a welcome or a forgotten-password email works for them.
    const link = portal.inDb(`process.env.JWT_SECRET = 'demo-portal-test-secret-0123456789abcdefghijkl';
      const { setupToken } = await import('./src/lib/setup-token.js');
      return setupToken('staff', ${id});`);
    assert.equal((await portal.call(`/auth/set-password/${link}`)).status, 200);
  });

  test('a changed role ends the sessions that were open under the old one', async () => {
    const id = portal.inDb(`return db.prepare("SELECT id FROM staff WHERE email = 'platform_readonly@platform.demo.com'").get().id;`);
    // The form sends the role back on every save, and that is not a change.
    assert.equal((await portal.call(`/staff/${id}`, { token: operator, method: 'PATCH', body: { name: 'Reader', role: 'platform_readonly' } })).status, 200);
    assert.equal((await as('platform_readonly', '/tenants')).status, 200);
    assert.equal((await portal.call(`/staff/${id}`, { token: operator, method: 'PATCH', body: { role: 'platform_billing' } })).status, 200);
    assert.equal((await as('platform_readonly', '/tenants')).status, 401);
  });

  test('the sign-in answer names what a limited role may use, and is unchanged for everybody else', async () => {
    const me = await as('platform_support', '/auth/me');
    const user = me.body.user ?? me.body.data ?? me.body;
    assert.equal(user.role, 'platform_support');
    assert.equal(user.platform.label, 'Support');
    assert.ok(user.platform.may.includes('PATCH /api/extensions/:id'));
    assert.equal(user.platform.may.includes('GET /api/staff'), false);
    assert.deepEqual(user.platform.fields['PATCH /api/users/:id'], ['name', 'status']);
    for (const email of [SUPER, ADMIN, USER]) {
      const other = await portal.call('/auth/me', { token: email === SUPER ? operator : await portal.login(email) });
      assert.equal(other.status, 200);
      assert.equal('platform' in (other.body.user ?? other.body), false, email);
      assert.equal(other.text.includes('platform_role'), false, email);
    }
  });
});
