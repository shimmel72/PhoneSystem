import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { challengeFor } from '../src/lib/oidc.js';
import { microsoftStandIn } from './helpers/microsoft-stand-in.js';
import { sameNumbers } from './helpers/same-numbers.js';

/**
 * Somebody the account's staff directory switches off loses what they
 * connected of their own with their sessions: their calendar, for "In a
 * meeting", is let go, and "In a call" in Teams is taken away at once rather
 * than at the next look (services/directory.js switchOff). Nobody else's is
 * touched, on the account or on another one, and somebody switched off in the
 * portal keeps their calendar for their return, as before, until the
 * directory too says they are off or deletes them -- also when an
 * administrator switches off, from the waiting list, somebody held there, and
 * when the hourly sweep finds a held last administrator already switched off.
 *
 * A login made at somebody's first single sign-on starts with neither.
 *
 * Every request goes to a stand-in for Microsoft on this machine.
 */

const ms = await microsoftStandIn();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'directory-leaver-services-'));
const AT = 'https://portal.example.com';
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'voicemail'), FAX_DIR: path.join(dir, 'fax'),
  JWT_SECRET: 'a-secret-for-this-test-only-0123456789', CDR_BACKFILL_FILE: 'off', ASTERISK_DRIVER: 'mock', PUBLIC_BASE_URL: AT, MAIL_DRIVER: 'file',
  MAIL_OUTBOX: path.join(dir, 'mail'), AUTO_APPLY: 'off', AUDIT_LOG_FILE: 'off', ...ms.env,
});
const { db, migrate } = await import('../src/db/index.js');
const { encrypt } = await import('../src/lib/secrets.js');
const services = await import('../src/services/connectors/index.js');
const presence = await import('../src/services/connectors/microsoft.js');
const directory = await import('../src/services/directory.js');
const { readOperations } = await import('../src/lib/scim-filter.js');
const microsoft = services.PROVIDERS.microsoft;

const [OURS, NEXT] = [1, 11];
const ORG = ms.tenant;
migrate();
sameNumbers(db, { accounts: [OURS, NEXT] });
const owner = db.prepare("INSERT INTO users (email, name, password_hash, role) VALUES ('owner@platform.example.com', 'Owner', 'x', 'super_admin')").run().lastInsertRowid;
services.saveApp('microsoft', { enabled: true, client_id: ms.clientId, client_secret: ms.clientSecret }, owner);
const holder = (tenant, n) => db.prepare('SELECT u.* FROM users u JOIN extensions e ON e.user_id = u.id WHERE e.tenant_id = ? AND e.number = ?').get(tenant, String(n));
const [dana, lee] = [holder(OURS, 1002), holder(OURS, 1003)];
const theirs = holder(NEXT, 1002);
const msOf = { [dana.id]: '11111111-1111-4111-8111-111111111111', [lee.id]: '22222222-2222-4222-8222-222222222222' };
ms.people(ORG, [
  { id: msOf[dana.id], displayName: 'Dana', mail: dana.email },
  { id: msOf[lee.id], displayName: 'Lee', mail: lee.email },
]);
after(() => {
  ms.close?.();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** What the switch says, as call-watch would. */
const watch = {
  people: new Map(),
  listeners: new Set(),
  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); },
  stateOf(id) { const p = this.people.get(Number(id)); return { tenantId: p?.tenantId ?? null, onCall: Boolean(p), ringing: [] }; },
  onQuietCall: () => false,
  peopleBusy() { return [...this.people.keys()]; },
  call(person) { this.people.set(person.id, { tenantId: person.tenant_id }); },
};
const shown = (person) => ms.shownFor(ORG, msOf[person.id]);

async function connectTeams() {
  const verifier = 'v'.repeat(48);
  const url = new URL(microsoft.authorizeUrl({ clientId: ms.clientId, redirectUri: `${AT}/api/connectors/callback`, state: 's', challenge: challengeFor(verifier) }));
  const query = Object.fromEntries(new URL((await fetch(url, { redirect: 'manual' })).headers.get('location')).searchParams);
  const place = await microsoft.redeem({ ...services.appFor('microsoft'), redirectUri: `${AT}/api/connectors/callback`, query, code: query.code, verifier });
  const { connection: c } = services.connect({ tenantId: OURS, provider: 'microsoft', ...place, by: 'boss' });
  db.prepare('UPDATE connections SET settings = ? WHERE id = ?').run(JSON.stringify({ events: [], lines: null, presence: true }), c.id);
}

/** A calendar of their own, busy now. The service is not offered here, so letting it go asks nobody outside. */
function calendarOf(person) {
  const id = db.prepare("INSERT INTO calendar_connections (tenant_id, user_id, provider, name, credential) VALUES (?, ?, 'microsoft_calendar', ?, ?)")
    .run(person.tenant_id, person.id, person.email, encrypt(JSON.stringify({ refresh: `r-${person.id}` }))).lastInsertRowid;
  db.prepare('INSERT INTO calendar_busy (user_id, connection_id, starts_at, ends_at) VALUES (?, ?, ?, ?)').run(person.id, id, Date.now() - 60_000, Date.now() + 3_600_000);
  return id;
}
const calendarsOf = (person) => db.prepare('SELECT count(*) AS n FROM calendar_connections WHERE user_id = ?').get(person.id).n;
const busyOf = (person) => db.prepare('SELECT count(*) AS n FROM calendar_busy WHERE user_id = ?').get(person.id).n;

db.prepare('INSERT INTO scim_settings (tenant_id, enabled) VALUES (?, 1)').run(OURS);
directory.ensureListed(OURS);
async function directorySwitchesOff(person) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(OURS);
  const ctx = directory.contextFor({ tenant, settings: directory.settingsFor(OURS), token: { id: 0, name: 'Entra' } });
  const { public_id: publicId } = db.prepare("SELECT public_id FROM scim_people WHERE user_id = ? AND state != 'removed'").get(person.id);
  await directory.patchPerson(ctx, directory.personById(OURS, publicId), readOperations({ Operations: [{ op: 'Replace', path: 'active', value: 'False' }] }));
}
const until = async (what, fn) => {
  for (let i = 0; i < 100; i += 1) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`${what} did not happen`);
};

describe('switched off by the staff directory', () => {
  test('their calendar is let go and "In a call" taken away at once; nobody else’s is touched', async () => {
    // A look every hour: whatever is taken away here is taken away by the switch-off, not by a look.
    const stop = presence.startTeamsPresence({ watch, every: 3_600_000 });
    try {
      await connectTeams();
      for (const p of [dana, lee]) watch.call(p);
      for (const p of [dana, lee, theirs]) calendarOf(p);
      await presence.lookAgain(watch);
      assert.ok(shown(dana) && shown(lee), 'both are shown in Teams before');

      await directorySwitchesOff(dana);
      assert.equal(db.prepare('SELECT status FROM users WHERE id = ?').get(dana.id).status, 'disabled');
      assert.equal(calendarsOf(dana), 0, 'her calendar is let go');
      assert.equal(busyOf(dana), 0, 'and when she was busy with it');
      await until('Teams told she is no longer in a call', () => !shown(dana));
      assert.ok(ms.asks(/clearPresence$/).length >= 1);

      assert.ok(shown(lee), 'a colleague still on a call is still shown');
      assert.equal(calendarsOf(lee), 1, 'a colleague’s calendar stays');
      assert.equal(calendarsOf(theirs), 1, 'another account’s stays');
      const logged = db.prepare("SELECT detail FROM audit_log WHERE action = 'directory.person_switched_off' AND entity_id = ? ORDER BY id DESC").get(String(dana.id));
      assert.equal(JSON.parse(logged.detail).calendars_let_go, 1);
    } finally {
      stop();
      watch.people.clear();
      await presence.lookAgain(watch);
    }
  });

  test('switched off in the portal instead, a calendar is kept for their return, as before', async () => {
    // The portal's own switch-off goes through the leaver path, not the directory's.
    const { suspendPerson } = await import('../src/lib/leaver.js');
    db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(lee.id);
    await suspendPerson(null, { ...lee, status: 'disabled' });
    assert.equal(calendarsOf(lee), 1);
  });

  test('switched off in the portal first, the calendar is let go once the directory says off, and once it deletes them', async () => {
    // Lee, off in the portal above, still has the calendar kept for a return.
    assert.equal(calendarsOf(lee), 1);
    await directorySwitchesOff(lee);
    assert.equal(calendarsOf(lee), 0, 'the directory saying off lets it go');
    assert.equal(busyOf(lee), 0);
    const logged = db.prepare("SELECT detail FROM audit_log WHERE action = 'directory.calendars_let_go' AND entity_id = ? ORDER BY id DESC").get(String(lee.id));
    assert.equal(JSON.parse(logged.detail).calendars_let_go, 1);
    assert.equal(db.prepare('SELECT status FROM users WHERE id = ?').get(lee.id).status, 'disabled', 'and the login stays off');

    // Another, off in the portal, deleted by the directory without an off first.
    const kim = holder(OURS, 1005);
    assert.ok(kim, 'a third person on the account');
    calendarOf(kim);
    db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(kim.id);
    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(OURS);
    const ctx = directory.contextFor({ tenant, settings: directory.settingsFor(OURS), token: { id: 0, name: 'Entra' } });
    const { public_id: publicId } = db.prepare("SELECT public_id FROM scim_people WHERE user_id = ? AND state != 'removed'").get(kim.id);
    await directory.removePerson(ctx, directory.personById(OURS, publicId));
    assert.equal(calendarsOf(kim), 0, 'deleting them lets it go');
    assert.equal(busyOf(kim), 0);
    assert.equal(calendarsOf(theirs), 1, 'another account’s still stays');
  });

  test('held because too many left this hour, switched off in the portal, then switched off from the waiting list: the calendar is let go', async () => {
    const patId = db.prepare("INSERT INTO users (email, name, password_hash, role, reseller_id, tenant_id) VALUES ('pat@same-1.example.com', 'Pat Same', 'x', 'customer_user', 1, ?)").run(OURS).lastInsertRowid;
    const pat = db.prepare('SELECT * FROM users WHERE id = ?').get(patId);
    directory.ensureListed(OURS);
    calendarOf(pat);
    // As many as may leave within the hour have already gone, so the next one is held.
    const fakes = [];
    for (let i = 0; i < 10; i += 1) {
      fakes.push(db.prepare("INSERT INTO scim_people (tenant_id, public_id, user_name, state, off_at) VALUES (?, ?, ?, 'managed', datetime('now'))")
        .run(OURS, `gone-${i}`, `gone-${i}@same-1.example.com`).lastInsertRowid);
    }
    try {
      await directorySwitchesOff(pat);
      const row = () => db.prepare("SELECT * FROM scim_people WHERE user_id = ? AND state != 'removed'").get(pat.id);
      assert.equal(row().pending, 'many_leaving', 'held for an administrator');
      assert.equal(row().wanted_active, 0);
      assert.equal(calendarsOf(pat), 1, 'nothing changes while held');

      // Switched off on the Users page meanwhile: the portal keeps the calendar.
      const { suspendPerson } = await import('../src/lib/leaver.js');
      db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(pat.id);
      await suspendPerson(null, { ...pat, status: 'disabled' });
      assert.equal(calendarsOf(pat), 1);

      const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(OURS);
      const req = { user: { id: owner, email: 'owner@platform.example.com', role: 'super_admin' }, ip: '' };
      await directory.answerWaiting({ tenant, settings: directory.settingsFor(OURS), token: null, req, ignored: new Set() }, row().id, 'switch_off');
      assert.ok(!row().pending, 'no longer waiting');
      assert.equal(db.prepare('SELECT status FROM users WHERE id = ?').get(pat.id).status, 'disabled');
      assert.equal(calendarsOf(pat), 0, 'the directory said off, so the calendar is let go');
      assert.equal(busyOf(pat), 0);
      const logged = db.prepare("SELECT detail FROM audit_log WHERE action = 'directory.calendars_let_go' AND entity_id = ? ORDER BY id DESC").get(String(pat.id));
      assert.equal(JSON.parse(logged.detail).calendars_let_go, 1);
      assert.equal(calendarsOf(theirs), 1, 'another account’s still stays');
    } finally {
      db.prepare(`DELETE FROM scim_people WHERE id IN (${fakes.map(() => '?').join(',')})`).run(...fakes);
    }
  });

  test('the last administrator, held, switched off in the portal, then the hourly sweep: the calendar is let go', async () => {
    const samId = db.prepare("INSERT INTO users (email, name, password_hash, role, reseller_id, tenant_id) VALUES ('sam@same-1.example.com', 'Sam Same', 'x', 'customer_admin', 1, ?)").run(OURS).lastInsertRowid;
    const sam = db.prepare('SELECT * FROM users WHERE id = ?').get(samId);
    directory.ensureListed(OURS);
    calendarOf(sam);
    // Sam is the only administrator, so the directory's off is held.
    const others = db.prepare("SELECT id FROM users WHERE tenant_id = ? AND role = 'customer_admin' AND id != ?").all(OURS, sam.id).map((r) => r.id);
    const roles = (role) => others.length && db.prepare(`UPDATE users SET role = ? WHERE id IN (${others.map(() => '?').join(',')})`).run(role, ...others);
    roles('customer_user');
    try {
      await assert.rejects(directorySwitchesOff(sam), /only administrator/);
      const row = () => db.prepare("SELECT * FROM scim_people WHERE user_id = ? AND state != 'removed'").get(sam.id);
      assert.deepEqual([row().pending, row().wanted_active], ['last_admin', 0], 'held, and the directory said off');
      assert.equal(db.prepare('SELECT status FROM users WHERE id = ?').get(sam.id).status, 'active', 'the login stays on while held');
      assert.equal(calendarsOf(sam), 1, 'and so does the calendar');

      // Another administrator again; before the sweep, Sam is switched off on the Users page, which keeps the calendar.
      roles('customer_admin');
      const { suspendPerson } = await import('../src/lib/leaver.js');
      db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(sam.id);
      await suspendPerson(null, { ...sam, status: 'disabled' });
      assert.equal(calendarsOf(sam), 1);

      await directory.runDirectorySweep();
      assert.ok(!row().pending, 'no longer waiting');
      assert.equal(db.prepare('SELECT status FROM users WHERE id = ?').get(sam.id).status, 'disabled');
      assert.equal(calendarsOf(sam), 0, 'the directory said off, so the calendar is let go');
      assert.equal(busyOf(sam), 0);
      const logged = db.prepare("SELECT detail FROM audit_log WHERE action = 'directory.calendars_let_go' AND entity_id = ? ORDER BY id DESC").get(String(sam.id));
      assert.equal(JSON.parse(logged.detail).calendars_let_go, 1);
      assert.equal(calendarsOf(theirs), 1, 'another account’s still stays');
    } finally {
      roles('customer_admin');
    }
  });

  test('a login made at somebody’s first single sign-on has no calendar and nothing shown in Teams', async () => {
    db.prepare('UPDATE tenants SET status = ? WHERE id = ?').run('active', OURS);
    const made = await directory.createAtSignIn({ tenantId: OURS, email: 'new.person@same-1.example.com', limit: 5 });
    assert.ok(made.user, JSON.stringify(made));
    assert.equal(calendarsOf(made.user), 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM connection_people WHERE user_id = ?').get(made.user.id).n, 0);
    assert.equal(presence.shownNow().some((s) => s.personId === made.user.id), false);
  });
});
