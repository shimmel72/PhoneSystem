import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, SUPER, demoPortal } from './helpers/demo.js';

/**
 * What a site brings with it: a caller ID its lines show, and an address that
 * is offered for the phones put there.
 *
 * Offered is the whole of it. The rule is one 911 address for each phone, given
 * to that phone by a person, so most of this is about what must NOT happen: a
 * phone put on a site, moved to another, or left on one whose address is
 * corrected keeps exactly the address and the registration it had, and is
 * listed until somebody has answered for it. What the switch then does with the
 * caller ID, and with 911, is in sites-switch.test.js.
 */

const THEIRS = 'admin@sunrise.demo.com';
const PLAIN = 'user@acme.demo.com';
const AKRON = { street: '50 S Main St', unit: '', city: 'Akron', state: 'OH', postal_code: '44308' };
const TOLEDO = { street: '1 Seagate', unit: 'Suite 900', city: 'Toledo', state: 'OH', postal_code: '43604' };

let portal;
let desks;
before(async () => {
  portal = await demoPortal({ prefix: 'sites-' });
  desks = rows("SELECT id FROM devices WHERE tenant_id = 1 AND kind = 'desk_phone' AND status = 'active' ORDER BY id LIMIT 6").map((d) => d.id);
  assert.equal(desks.length, 6);
  run('DELETE FROM e911_locations WHERE tenant_id = 1');
});
after(() => portal?.stop());

const as = async (email, p, body, method = body === undefined ? 'GET' : 'POST') => portal.call(p, { token: await portal.login(email), method, body });
const ok = async (...args) => {
  const res = await as(...args);
  assert.ok(res.status < 300, `${res.status} ${res.text}`);
  return res.body.data;
};
const rows = (sql, ...args) => portal.inDb(`return db.prepare(${JSON.stringify(sql)}).all(...${JSON.stringify(args)})`);
const run = (sql, ...args) => portal.inDb(`db.prepare(${JSON.stringify(sql)}).run(...${JSON.stringify(args)}); return 1;`);
const site = (id) => rows('SELECT * FROM sites WHERE id = ?', id)[0];
const e911 = (id) => rows('SELECT * FROM e911_locations WHERE device_id = ?', id)[0];
const asked = async () => (await ok(ADMIN, '/e911/coverage')).site_checks;
const audited = (action) => rows('SELECT * FROM audit_log WHERE action = ? ORDER BY id DESC', action)[0];

describe('a site’s caller ID', () => {
  let numbers;
  before(() => {
    numbers = rows("SELECT e164, tenant_id FROM dids WHERE status = 'active' AND tenant_id IN (1, 2) ORDER BY id");
  });
  const mine = () => numbers.filter((n) => n.tenant_id === 1).map((n) => n.e164);

  test('is one of the account’s own numbers, or it is refused', async () => {
    const theirs = numbers.find((n) => n.tenant_id === 2).e164;
    for (const caller_id of [theirs, '+15005550006', '911', '12']) {
      const res = await as(ADMIN, '/organisation/sites', { name: 'Akron', caller_id });
      assert.equal(res.status, 422, `${caller_id}: ${res.text}`);
    }
    const made = await ok(ADMIN, '/organisation/sites', { name: 'Akron', caller_id: mine()[1] });
    assert.equal(made.caller_id, mine()[1]);
    const moved = await as(ADMIN, `/organisation/sites/${made.id}`, { name: 'Akron', caller_id: theirs }, 'PUT');
    assert.equal(moved.status, 422);
    assert.equal(site(made.id).caller_id, mine()[1]);
  });

  test('is what its people’s lines show, and the lines page says from which site', async () => {
    const akron = rows("SELECT id FROM sites WHERE name = 'Akron' AND tenant_id = 1")[0].id;
    const line = (await ok(ADMIN, '/extensions')).find((l) => l.user_id && !l.outbound_cid);
    const before = line.presents_cid;
    assert.notEqual(before, mine()[1]);
    await ok(ADMIN, `/organisation/people/${line.user_id}`, { site_id: akron }, 'PUT');
    const after = (await ok(ADMIN, '/extensions')).find((l) => l.id === line.id);
    assert.deepEqual([after.presents_cid, after.cid_source, after.cid_site, after.cid_warning], [mine()[1], 'site', 'Akron', null]);
    assert.equal((await ok(ADMIN, '/caller-id')).lines.find((l) => l.extension_id === line.id).site, 'Akron');
    // Its own name on a site takes the number off nobody else.
    await ok(ADMIN, `/organisation/people/${line.user_id}`, { site_id: null }, 'PUT');
    assert.equal((await ok(ADMIN, '/extensions')).find((l) => l.id === line.id).presents_cid, before);
  });

  test('a page from before it could have one changes neither it nor the address', async () => {
    const made = await ok(ADMIN, '/organisation/sites', { name: 'Canton', caller_id: mine()[2], ...AKRON });
    await ok(ADMIN, `/organisation/sites/${made.id}`, { name: 'Canton office', address: 'typed long ago', main_number: '330 555 0100' }, 'PUT');
    const now = site(made.id);
    assert.deepEqual([now.name, now.caller_id, now.street, now.address], ['Canton office', mine()[2], AKRON.street, '50 S Main St, Akron, OH, 44308']);
    // One that has left the account since does not stop the rest being saved.
    run("UPDATE dids SET status = 'suspended' WHERE e164 = ?", mine()[2]);
    await ok(ADMIN, `/organisation/sites/${made.id}`, { name: 'Canton', caller_id: mine()[2] }, 'PUT');
    run("UPDATE dids SET status = 'active' WHERE e164 = ?", mine()[2]);
    await ok(ADMIN, `/organisation/sites/${made.id}`, undefined, 'DELETE');
  });

  test('its address is all there or not there', async () => {
    const half = await as(ADMIN, '/organisation/sites', { name: 'Half', street: '1 High St', city: 'Dayton' });
    assert.equal(half.status, 422);
    assert.match(half.body.error, /missing: state, ZIP code/);
    const text = await ok(ADMIN, '/organisation/sites', { name: 'Words only', address: 'Behind the mill' });
    assert.equal(text.address, 'Behind the mill');
    const full = await ok(ADMIN, `/organisation/sites/${text.id}`, { name: 'Words only', address: text.address, ...AKRON }, 'PUT');
    assert.equal(full.address, '50 S Main St, Akron, OH, 44308');
    const none = await ok(ADMIN, `/organisation/sites/${text.id}`, { name: 'Words only', address: full.address, street: '', unit: '', city: '', state: '', postal_code: '' }, 'PUT');
    assert.equal(none.address, '');
    await ok(ADMIN, `/organisation/sites/${text.id}`, undefined, 'DELETE');
  });
});

describe('phones on a site, and 911', () => {
  let akron;
  let toledo;
  let bare;
  const place = (ids, id) => ok(ADMIN, '/organisation/devices', { device_ids: ids, site_id: id }, 'PUT');
  const answer = (id, body, who = ADMIN) => as(who, `/e911/${id}/site-address`, body);

  before(async () => {
    akron = (await ok(ADMIN, '/organisation/sites', { name: 'Akron two', ...AKRON })).id;
    toledo = (await ok(ADMIN, '/organisation/sites', { name: 'Toledo', ...TOLEDO })).id;
    bare = (await ok(ADMIN, '/organisation/sites', { name: 'Bare' })).id;
  });

  test('many at once: placed, offered the address, and given none', async () => {
    const done = await place(desks.slice(0, 3), akron);
    assert.equal(done.moved, 3);
    assert.deepEqual(done.site_checks.map((c) => c.device_id).sort(), desks.slice(0, 3).sort());
    assert.equal(done.site_checks[0].offers, '50 S Main St, Akron, OH, 44308');
    assert.equal(done.site_checks[0].may_keep, false);
    assert.equal(rows('SELECT COUNT(*) AS n FROM e911_locations WHERE tenant_id = 1')[0].n, 0, 'an address was put on a phone by placing it');
    assert.equal((await ok(ADMIN, '/organisation/sites')).find((s) => s.id === akron).phones, 3);
    // The page's own list has the site's parts, to fill the form in from.
    const row = (await ok(ADMIN, '/e911')).find((r) => r.device_id === desks[0]);
    assert.equal(row.site.address.street, AKRON.street);
    assert.equal(row.dispatchable, false);
    assert.equal(row.site_id, undefined);
  });

  test('yes is about the address that was read, one phone at a time', async () => {
    const stale = await answer(desks[0], { answer: 'here', address: '1 Other St, Akron, OH, 44308' });
    assert.equal(stale.status, 409);
    assert.match(stale.body.error, /is now 50 S Main St/);
    assert.equal((await answer(desks[0], { answer: 'here' })).status, 409);
    assert.equal(e911(desks[0]), undefined);

    const yes = await answer(desks[0], { answer: 'here', address: '50 S Main St, Akron, OH, 44308' });
    assert.equal(yes.status, 200, yes.text);
    assert.deepEqual([yes.body.data.dispatchable, yes.body.data.provisioned], [true, true]);
    const now = e911(desks[0]);
    assert.deepEqual([now.street, now.city, now.status], [AKRON.street, 'Akron', 'verified']);
    assert.ok(now.provider_endpoint_id && now.registered_callback);
    assert.equal(e911(desks[1]), undefined, 'its neighbour was given one too');
    assert.deepEqual((await asked()).map((c) => c.device_id).sort(), desks.slice(1, 3).sort());
    assert.equal(audited('e911.site_address_confirmed').entity_id, String(desks[0]));
  });

  test('moved to another site: the old address and its registration stay, and it is listed until answered', async () => {
    const before = e911(desks[0]);
    const { site_checks } = await ok(ADMIN, `/organisation/devices/${desks[0]}`, { site_id: toledo }, 'PUT');
    assert.equal(site_checks.length, 1);
    assert.match(site_checks[0].reason, /its 911 address is 50 S Main St, Akron, OH, 44308/);
    assert.equal(site_checks[0].may_keep, true);
    assert.deepEqual(e911(desks[0]), before);
    // Covered, and still listed: that is the case nothing used to show.
    const report = await ok(ADMIN, '/e911/coverage');
    assert.equal(report.devices.find((d) => d.device_id === desks[0]).dispatchable, true);
    assert.ok(report.site_checks.some((c) => c.device_id === desks[0]));

    // Saved again on the same site: nothing new to ask, and the question stands.
    await place([desks[0]], toledo);
    assert.ok((await asked()).some((c) => c.device_id === desks[0]));

    const kept = await answer(desks[0], { answer: 'keep' });
    assert.equal(kept.status, 200, kept.text);
    assert.deepEqual(e911(desks[0]), before);
    assert.ok(!(await asked()).some((c) => c.device_id === desks[0]));
    assert.match(audited('e911.site_address_kept').detail, /Toledo/);
  });

  test('a site that moves is asked about again, and moves nobody', async () => {
    const before = e911(desks[0]);
    await ok(ADMIN, `/organisation/sites/${toledo}`, { name: 'Toledo', ...TOLEDO, street: '2 Seagate' }, 'PUT');
    assert.deepEqual(e911(desks[0]), before);
    const [check] = (await asked()).filter((c) => c.device_id === desks[0]);
    assert.equal(check.offers, '2 Seagate, Suite 900, Toledo, OH, 43604');
    // A new name is not a new address.
    await answer(desks[0], { answer: 'keep' });
    await ok(ADMIN, `/organisation/sites/${toledo}`, { name: 'Toledo HQ' }, 'PUT');
    assert.ok(!(await asked()).some((c) => c.device_id === desks[0]));
  });

  test('saying yes for a registered phone replaces its registration, and keeps what was typed for it', async () => {
    run("UPDATE e911_locations SET caller_name = 'Loading dock', callback_number = '+12165550177', callback_source = 'typed', notes = 'by the gate' WHERE device_id = ?", desks[0]);
    await ok(ADMIN, `/organisation/devices/${desks[0]}`, { site_id: null }, 'PUT');
    assert.ok(!(await asked()).some((c) => c.device_id === desks[0]), 'on no site there is nothing to ask');
    await place([desks[0]], toledo);
    const was = e911(desks[0]).provider_endpoint_id;
    const yes = await answer(desks[0], { answer: 'here', address: '2 Seagate, Suite 900, Toledo, OH, 43604' });
    assert.equal(yes.status, 200, yes.text);
    const now = e911(desks[0]);
    assert.deepEqual([now.street, now.unit, now.caller_name, now.notes, now.registered_callback], ['2 Seagate', 'Suite 900', 'Loading dock', 'by the gate', '+12165550177']);
    assert.notEqual(now.provider_endpoint_id, was);
  });

  test('an address the carrier will not have costs a registered phone nothing', async () => {
    const wrong = await ok(ADMIN, '/organisation/sites', { name: 'Slip', ...AKRON, postal_code: '4430' });
    const before = e911(desks[0]);
    await place([desks[0], desks[3]], wrong.id);
    const res = await answer(desks[0], { answer: 'here', address: wrong.address });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /would not accept the address of Slip: ZIP code looks wrong\. This phone's 911 address and registration were not changed/);
    assert.deepEqual(e911(desks[0]), before);
    assert.ok((await asked()).some((c) => c.device_id === desks[0]));
    // One with nothing registered is tried, refused, and says it is not live.
    const other = await answer(desks[3], { answer: 'here', address: wrong.address });
    assert.equal(other.status, 422);
    assert.match(other.body.error, /is not registered yet: a 911 call from it carries no address/);
    assert.ok((await ok(ADMIN, '/e911/coverage')).gaps.some((g) => g.device_id === desks[3]));
    // Removing the site takes the question away and leaves the phones as they are.
    await ok(ADMIN, `/organisation/sites/${wrong.id}`, undefined, 'DELETE');
    assert.deepEqual(e911(desks[0]), before);
    assert.deepEqual(rows('SELECT site_id, site_check FROM devices WHERE id = ?', desks[0])[0], { site_id: null, site_check: '' });
  });

  test('an address that is saved and not registered is not said to be where responders go, nor kept', async () => {
    await ok(ADMIN, `/e911/${desks[4]}`, { ...AKRON, street: '1400 Carnegie Ave', city: 'Cleveland', postal_code: '44115' }, 'PUT');
    const [check] = (await place([desks[4]], toledo)).site_checks;
    assert.match(check.reason, /1400 Carnegie Ave.* is saved and not registered, so a 911 call from it carries no address/);
    assert.doesNotMatch(check.reason, /Responders/);
    assert.equal(check.may_keep, false);
    const kept = await answer(desks[4], { answer: 'keep' });
    assert.equal(kept.status, 409);
    assert.match(kept.body.error, /saved and not registered/);
    // Registered, there is something to keep.
    await ok(ADMIN, `/e911/${desks[4]}/register`, {});
    const [now] = (await asked()).filter((c) => c.device_id === desks[4]);
    assert.deepEqual([now.may_keep, /Responders would be sent there/.test(now.reason)], [true, true]);
    run('DELETE FROM e911_locations WHERE device_id = ?', desks[4]);
    await place([desks[4]], null);
  });

  test('a site with no address asks only about a phone that was put there with one', async () => {
    const { site_checks } = await place([desks[0], desks[4]], bare);
    assert.deepEqual(site_checks.map((c) => [c.device_id, c.offers]), [[desks[0], '']]);
    assert.equal((await answer(desks[0], { answer: 'here', address: '' })).status, 409);
    assert.equal((await answer(desks[4], { answer: 'keep' })).status, 409);
    assert.equal((await answer(desks[0], { answer: 'keep' })).status, 200);
    assert.deepEqual((await asked()).filter((c) => c.site === 'Bare'), []);
  });

  test('the same address in other words is the same address; another suite is not', async () => {
    const phone = desks[5];
    await ok(ADMIN, `/e911/${phone}`, { street: '2 SEAGATE.', unit: 'suite  900', city: 'toledo', state: 'oh', postal_code: '43604-1234' }, 'PUT');
    assert.deepEqual((await place([phone], toledo)).site_checks, []);
    await ok(ADMIN, `/e911/${phone}`, { street: '2 Seagate', unit: 'Suite 910', city: 'Toledo', state: 'OH', postal_code: '43604' }, 'PUT');
    assert.ok((await asked()).some((c) => c.device_id === phone));
    // A site with no suite of its own is matched by any in the building.
    await ok(ADMIN, `/organisation/sites/${toledo}`, { name: 'Toledo', unit: '' }, 'PUT');
    assert.ok(!(await asked()).some((c) => c.device_id === phone));
  });

  test('apps, phones that are switched off and test phones are not asked about', async () => {
    const app = rows("SELECT id FROM devices WHERE tenant_id = 1 AND kind IN ('softphone', 'mobile') LIMIT 1")[0].id;
    assert.deepEqual((await place([app], akron)).site_checks, []);
    run("UPDATE devices SET status = 'disabled' WHERE id = ?", desks[1]);
    assert.ok(!(await asked()).some((c) => c.device_id === desks[1]));
    run("UPDATE devices SET status = 'emergency_only' WHERE id = ?", desks[1]);
    assert.ok((await asked()).some((c) => c.device_id === desks[1]), 'calling 911 is all it is there for');
    run("UPDATE devices SET status = 'active' WHERE id = ?", desks[1]);
    const made = portal.inDb("return Number(db.prepare(\"INSERT INTO devices (tenant_id, label, kind, sip_username, sip_password) VALUES (1, 'T', 'test_phone', 'acme-test-x', 'x')\").run().lastInsertRowid)");
    assert.equal((await as(ADMIN, '/organisation/devices', { device_ids: [made], site_id: akron }, 'PUT')).status, 422);
  });
});

describe('whose it is to do', () => {
  test('another account’s sites, phones and people do not exist here, and all of a list is refused for one of them', async () => {
    const [ours, theirs] = [rows('SELECT id FROM sites WHERE tenant_id = 1 LIMIT 1')[0].id, (await ok(THEIRS, '/organisation/sites', { name: 'Theirs', ...AKRON })).id];
    const foreign = rows('SELECT id FROM devices WHERE tenant_id = 2 LIMIT 1')[0].id;
    const stranger = rows('SELECT id FROM users WHERE tenant_id = 2 LIMIT 1')[0].id;
    const person = rows("SELECT id FROM users WHERE tenant_id = 1 AND site_id IS NULL AND status = 'active' LIMIT 1")[0].id;
    const free = desks[2];
    run('UPDATE devices SET site_id = NULL WHERE id = ?', free);
    for (const [p, body] of [
      ['/organisation/devices', { device_ids: [free, foreign], site_id: ours }],
      ['/organisation/devices', { device_ids: [free], site_id: theirs }],
      ['/organisation/people', { user_ids: [person, stranger], site_id: ours }],
      ['/organisation/people', { user_ids: [person], site_id: theirs }],
    ]) assert.equal((await as(ADMIN, p, body, 'PUT')).status, 404, p);
    assert.equal(rows('SELECT site_id FROM devices WHERE id = ?', free)[0].site_id, null);
    assert.equal(rows('SELECT site_id FROM users WHERE id = ?', person)[0].site_id, null);
    assert.ok([403, 404].includes((await as(ADMIN, `/e911/${foreign}/site-address`, { answer: 'keep' })).status));
    assert.ok((await ok(THEIRS, '/e911/coverage')).site_checks.length === 0);

    const done = await ok(ADMIN, '/organisation/people', { user_ids: [person, person], site_id: ours }, 'PUT');
    assert.equal(done.moved, 1);
    // Staff do it for an account they name.
    assert.equal((await ok(SUPER, '/organisation/people?tenantId=1', { user_ids: [person], site_id: null }, 'PUT')).moved, 1);
  });

  test('an ordinary user changes none of it, and is not told which phones are asked about', async () => {
    const own = rows("SELECT d.id FROM devices d JOIN users u ON u.id = d.user_id WHERE u.email = ? AND d.kind = 'desk_phone' LIMIT 1", PLAIN)[0]?.id ?? desks[0];
    for (const [p, body, method] of [
      ['/organisation/devices', { device_ids: [desks[0]], site_id: null }, 'PUT'],
      ['/organisation/people', { user_ids: [1], site_id: null }, 'PUT'],
      [`/e911/${own}/site-address`, { answer: 'keep' }, 'POST'],
    ]) assert.equal((await as(PLAIN, p, body, method)).status, 403, p);
    const report = await as(PLAIN, '/e911/coverage');
    assert.equal(report.status, 200);
    assert.equal(report.body.data.site_checks, undefined);
    for (const row of (await as(PLAIN, '/e911')).body.data) if (!row.is_mine) assert.equal(row.site, undefined);
  });
});
