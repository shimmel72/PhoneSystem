import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Named opening-hours schedules (services/schedules.js).
 *
 *   - an account with no schedules renders exactly what it did before;
 *   - a number follows the most specific schedule: its own, then its menu's
 *     or queue's, then its department's, then its site's, then the account's;
 *   - a schedule is decided in its own time zone, its own button and then
 *     the account's are honoured, holidays beat the week;
 *   - its own closed destination is used, else the account's;
 *   - "who is open now" says what the switch will do;
 *   - only administrators change it, and only on their own account.
 */

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'schedules-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

let db;
let sch;
let pbx;

const N_MAIN = '+16145550100';
const N_SUPPORT = '+16145550200';
const N_DANA = '+16145550300';
const N_BOSTON = '+16175550400';
const N_PLAIN = '+16145550500';

before(async () => {
  process.env.DB_PATH = path.join(scratch, 's.db');
  process.env.ASTERISK_DRIVER = 'mock';
  process.env.AUTO_APPLY = 'off';
  const mod = await import('../src/db/index.js');
  mod.migrate();
  db = mod.db;
  sch = await import('../src/services/schedules.js');
  pbx = await import('../src/services/asterisk.js');

  db.prepare(`INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')`).run();
  db.prepare(`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,timezone,after_hours_type,after_hours_id) VALUES (1,1,'Acme','acme','a.x','America/New_York','extension',12)`).run();
  db.prepare(`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (2,1,'Birch','birch','b.x')`).run();
  db.prepare(`INSERT INTO sites (id,tenant_id,name,main_number) VALUES (1,1,'Boston',?)`).run(N_BOSTON);
  db.prepare(`INSERT INTO departments (id,tenant_id,name) VALUES (1,1,'Sales')`).run();
  db.prepare(`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,department_id,site_id) VALUES (1,'dana@acme.example','Dana','x','customer_user',1,1,1,1)`).run();
  const ext = db.prepare('INSERT INTO extensions (id,tenant_id,user_id,number,display_name) VALUES (?,?,?,?,?)');
  ext.run(10, 1, 1, '100', 'Dana');
  ext.run(11, 1, null, '101', 'Front desk');
  ext.run(12, 1, null, '199', 'Night line');
  db.prepare(`INSERT INTO ivrs (id,tenant_id,name,number) VALUES (50,1,'Main menu','500')`).run();
  db.prepare(`INSERT INTO queues (id,tenant_id,name,number) VALUES (70,1,'Support','700')`).run();
  const did = db.prepare(`INSERT INTO dids (id,reseller_id,tenant_id,e164,destination_type,destination_id,status) VALUES (?,1,1,?,?,?,'active')`);
  did.run(1, N_MAIN, 'ivr', 50);
  did.run(2, N_SUPPORT, 'queue', 70);
  did.run(3, N_DANA, 'extension', 10);
  did.run(4, N_BOSTON, 'extension', 11);
  did.run(5, N_PLAIN, 'extension', 11);
  // The account: weekdays nine to five, New York.
  const day = db.prepare(`INSERT INTO business_hours (tenant_id, weekday, open_time, close_time) VALUES (1,?,'09:00','17:00')`);
  for (const d of [1, 2, 3, 4, 5]) day.run(d);
});

const acme = () => db.prepare('SELECT * FROM tenants WHERE id = 1').get();
const plan = () => pbx.renderDialplan(1);
const stable = (t) => String(t).split('\n').filter((l) => !/^; (generated )?\d{4}-\d\d-\d\dT/.test(l)).join('\n');
function block(text, exten) {
  const at = `\n${text}`.indexOf(`\nexten => ${exten},1,`);
  assert.ok(at >= 0, `no ${exten}`);
  return text.slice(at, text.indexOf('\n\n', at));
}
function context(text, name) {
  const from = text.indexOf(`[${name}]`);
  assert.ok(from >= 0, `no [${name}]`);
  const next = text.indexOf('\n[', from + 1);
  return text.slice(from, next < 0 ? undefined : next);
}
function addSchedule(name, { timezone = '', closed_type = '', closed_id = null, days = [1, 2, 3, 4, 5], open = '09:00', close = '17:00' } = {}) {
  const id = db.prepare('INSERT INTO schedules (tenant_id, name, timezone, closed_type, closed_id) VALUES (1,?,?,?,?)').run(name, timezone, closed_type, closed_id).lastInsertRowid;
  for (const d of days) db.prepare('INSERT INTO schedule_hours (schedule_id, weekday, open_time, close_time) VALUES (?,?,?,?)').run(id, d, open, close);
  return Number(id);
}

describe('opening-hours schedules', () => {
  let original;
  let boston;
  let support;
  let sales;

  test('an account with no schedules renders exactly what it did, and every number follows the account’s hours', () => {
    original = stable(plan()) + stable(pbx.renderDialplan(2));
    assert.match(block(plan(), N_MAIN), /Gosub\(hours-1,s,1\)/);
    assert.doesNotMatch(plan(), /hours-1-s|afterhours-1-s/);
    for (const id of [1, 2, 3, 4, 5]) assert.equal(sch.scheduleFor(acme(), 'did', id).via, 'account');
  });

  test('a schedule given to nothing changes no number', () => {
    boston = addSchedule('Boston office', { timezone: 'America/Chicago', open: '08:00', close: '16:00' });
    for (const n of [N_MAIN, N_SUPPORT, N_DANA, N_BOSTON, N_PLAIN]) assert.match(block(plan(), n), /Gosub\(hours-1,s,1\)/);
    assert.ok(original.endsWith(stable(pbx.renderDialplan(2))), 'another account is untouched');
  });

  test('the most specific schedule wins: number, then menu or queue, then department, then site', () => {
    support = addSchedule('Support line', { days: [0, 1, 2, 3, 4, 5, 6], open: '07:00', close: '22:00' });
    sales = addSchedule('Sales team', { open: '10:00', close: '18:00' });
    sch.assign(1, 'site', 1, boston);
    sch.assign(1, 'department', 1, sales);
    sch.assign(1, 'queue', 70, support);

    const via = (id) => {
      const r = sch.scheduleFor(acme(), 'did', id);
      return `${r.schedule?.name ?? 'account'} / ${r.via}`;
    };
    assert.equal(via(2), 'Support line / queue');
    assert.equal(via(3), 'Sales team / department', 'Dana is in Sales and at Boston: the department is more specific');
    assert.equal(via(4), 'Boston office / site', 'Boston’s main number');
    assert.equal(via(5), 'account / account');
    assert.equal(via(1), 'account / account');

    // The number's own beats everything.
    sch.assign(1, 'did', 3, support);
    assert.equal(via(3), 'Support line / own');
    sch.assign(1, 'did', 3, null);
    // A department's main number beats the person's.
    db.prepare('UPDATE departments SET main_number = ? WHERE id = 1').run(N_BOSTON);
    assert.equal(via(4), 'Sales team / department');
    db.prepare("UPDATE departments SET main_number = '' WHERE id = 1").run();

    const text = plan();
    assert.match(block(text, N_SUPPORT), new RegExp(`Gosub\\(hours-1-s${support},s,1\\)`));
    assert.match(block(text, N_SUPPORT), new RegExp(`afterhours-1-s${support},s,1`));
    assert.match(block(text, N_DANA), new RegExp(`Gosub\\(hours-1-s${sales},s,1\\)`));
    assert.match(block(text, N_BOSTON), new RegExp(`Gosub\\(hours-1-s${boston},s,1\\)`));
    assert.match(block(text, N_PLAIN), /Gosub\(hours-1,s,1\)/);
  });

  test('a schedule is decided in its own zone, its own button first, then the account’s', () => {
    const ctx = context(plan(), `hours-1-s${boston}`);
    assert.match(ctx, /GotoIfTime\(08:00-16:00,mon,\*,\*,America\/Chicago\?open,1\)/);
    const lines = ctx.split('\n');
    const own = lines.findIndex((l) => l.includes(`DB(nightmode/schedule-${boston})`));
    const account = lines.findIndex((l) => l.includes('DB(nightmode/tenant-1)'));
    const week = lines.findIndex((l) => l.includes('GotoIfTime'));
    assert.ok(own > 0 && account > own && week > account);
    // The account's own hours context is untouched.
    assert.match(context(plan(), 'hours-1'), /GotoIfTime\(09:00-17:00,mon,\*,\*,America\/New_York\?open,1\)/);
  });

  test('closed: its own destination if it has one, else the account’s', () => {
    db.prepare("UPDATE schedules SET closed_type = 'extension', closed_id = 11 WHERE id = ?").run(sales);
    const text = plan();
    assert.match(context(text, `afterhours-1-s${sales}`), /Goto\(tenant-1,101,1\)/);
    assert.match(context(text, `afterhours-1-s${boston}`), /Goto\(tenant-1,199,1\)/);
    assert.match(context(text, 'afterhours-1'), /Goto\(tenant-1,199,1\)/);
  });

  test('holidays and special days beat the week, and a holiday’s own destination is used', () => {
    db.prepare(
      `INSERT INTO schedule_holidays (schedule_id, name, on_date, recurring, closed, open_time, close_time, dest_type, dest_id)
       VALUES (?, 'Christmas', '12-25', 1, 1, '', '', 'extension', 11), (?, 'Christmas Eve', '12-24', 1, 0, '09:00', '12:00', '', NULL)`,
    ).run(boston, boston);
    const ctx = context(plan(), `hours-1-s${boston}`);
    const lines = ctx.split('\n');
    const eve = lines.findIndex((l) => l.includes('GotoIfTime(09:00-12:00,*,24,dec,America/Chicago?open,1)'));
    const xmas = lines.findIndex((l) => /GotoIfTime\(\*,\*,25,dec,America\/Chicago\?holiday-\d+,1\)/.test(l));
    const week = lines.findIndex((l) => l.includes('GotoIfTime(08:00-16:00,mon'));
    assert.ok(eve > 0 && xmas > 0 && week > xmas && week > eve, ctx);
    assert.match(ctx, /Set\(__NIGHT_DEST=101\)/);
  });

  test('who is open now says what the switch would do', () => {
    const at = (iso) => new Date(iso);
    const s = (id) => db.prepare('SELECT * FROM schedules WHERE id = ?').get(id);
    // Monday 22 December 2026, 8:30 in Chicago (9:30 New York): Boston (8-16 Chicago) open, Sales (10-18 NY) not yet.
    const monday = at('2026-12-21T14:30:00Z');
    assert.equal(sch.openAt(acme(), s(boston), monday).open, true);
    assert.equal(sch.openAt(acme(), s(sales), monday).open, false);
    assert.equal(sch.openAt(acme(), null, monday).open, true);
    // Christmas Day: Boston closed, saying why; Christmas Eve at 11 Chicago open, at 13 closed.
    const xmas = sch.openAt(acme(), s(boston), at('2026-12-25T16:00:00Z'));
    assert.deepEqual([xmas.open, /Christmas: closed all day/.test(xmas.reason)], [false, true]);
    assert.equal(sch.openAt(acme(), s(boston), at('2026-12-24T17:00:00Z')).open, true);
    assert.equal(sch.openAt(acme(), s(boston), at('2026-12-24T19:00:00Z')).open, false);
    // Its own button, then the account's.
    db.prepare("UPDATE schedules SET override = 'closed' WHERE id = ?").run(boston);
    assert.match(sch.openAt(acme(), s(boston), monday).reason, /this schedule’s button/);
    db.prepare("UPDATE schedules SET override = 'auto' WHERE id = ?").run(boston);
    db.prepare("UPDATE tenants SET night_mode = 'closed' WHERE id = 1").run();
    assert.equal(sch.openAt(acme(), s(boston), monday).open, false);
    db.prepare("UPDATE tenants SET night_mode = 'auto' WHERE id = 1").run();

    const board = sch.whoIsOpen(acme(), monday);
    assert.deepEqual(board.sites.map((x) => [x.name, x.schedule, x.open]), [['Boston', 'Boston office', true]]);
    assert.deepEqual(board.departments.map((x) => [x.name, x.schedule, x.open]), [['Sales', 'Sales team', false]]);
    assert.equal(board.schedules.length, 3);
  });

  test('a schedule that sends nobody anywhere while closed changes nothing for its numbers', () => {
    db.prepare("UPDATE tenants SET after_hours_type = '', after_hours_id = NULL WHERE id = 1").run();
    const text = plan();
    assert.doesNotMatch(block(text, N_SUPPORT), /Gosub\(hours/, 'Support line has no closed destination');
    assert.match(block(text, N_DANA), new RegExp(`Gosub\\(hours-1-s${sales},s,1\\)`), 'Sales has its own');
    db.prepare("UPDATE tenants SET after_hours_type = 'extension', after_hours_id = 12 WHERE id = 1").run();
  });

  test('a schedule with nowhere to send closed callers leaves the number on the account’s hours, holidays and all', () => {
    db.prepare("UPDATE tenants SET after_hours_type = '', after_hours_id = NULL WHERE id = 1").run();
    const hol = db.prepare("INSERT INTO holidays (tenant_id, name, on_date, recurring, dest_type, dest_id) VALUES (1, 'Inventory', '07-01', 1, 'extension', 11)").run().lastInsertRowid;
    assert.match(block(plan(), N_SUPPORT), /Gosub\(hours-1,s,1\)/);
    assert.equal(sch.closedRoutes(acme(), db.prepare('SELECT * FROM schedules WHERE id = ?').get(support)), false);
    db.prepare('DELETE FROM holidays WHERE id = ?').run(hol);
    db.prepare("UPDATE tenants SET after_hours_type = 'extension', after_hours_id = 12 WHERE id = 1").run();
  });

  test('time zones are kept as the switch spells them; offsets and wrong case are not zones', () => {
    assert.equal(sch.canonicalZone('america/chicago'), 'America/Chicago');
    assert.equal(sch.canonicalZone('+05:00'), null);
    assert.equal(sch.canonicalZone('-0530'), null);
    assert.equal(sch.canonicalZone('Mars/Olympus'), null);
    // A value written straight to the database is still never emitted as typed.
    db.prepare("UPDATE schedules SET timezone = 'america/chicago' WHERE id = ?").run(boston);
    assert.match(context(plan(), `hours-1-s${boston}`), /America\/Chicago\?open/);
    db.prepare("UPDATE schedules SET timezone = '+05:00' WHERE id = ?").run(boston);
    assert.match(context(plan(), `hours-1-s${boston}`), /America\/New_York\?open/);
    db.prepare("UPDATE schedules SET timezone = 'America/Chicago' WHERE id = ?").run(boston);
  });

  test('the closing minute is open, as the switch’s GotoIfTime has it', () => {
    const s = db.prepare('SELECT * FROM schedules WHERE id = ?').get(boston);
    // Monday 21 December 2026, 16:00 and 16:01 in Chicago.
    assert.equal(sch.openAt(acme(), s, new Date('2026-12-21T22:00:30Z')).open, true);
    assert.equal(sch.openAt(acme(), s, new Date('2026-12-21T22:01:00Z')).open, false);
  });

  test('a main number is found however it was typed', () => {
    db.prepare("UPDATE sites SET main_number = '(617) 555-0400' WHERE id = 1").run();
    assert.equal(sch.scheduleFor(acme(), 'did', 4).via, 'site');
    db.prepare('UPDATE sites SET main_number = ? WHERE id = 1').run(N_BOSTON);
  });

  test('times written straight to the database never reach the dialplan unchecked', () => {
    db.prepare("INSERT INTO schedule_hours (schedule_id, weekday, open_time, close_time) VALUES (?, 6, '09:00,*,*', '17:00')").run(boston);
    assert.doesNotMatch(plan(), /09:00,\*,\*/);
    db.prepare('DELETE FROM schedule_hours WHERE schedule_id = ? AND weekday = 6').run(boston);
  });

  test('a mailbox a schedule sends closed callers to is listed before it is removed', async () => {
    const vm = await import('../src/services/voicemail.js');
    const box = db.prepare("INSERT INTO voicemail_boxes (tenant_id, mailbox, name) VALUES (1, '900', 'Closed box')").run().lastInsertRowid;
    db.prepare("UPDATE schedules SET closed_type = 'voicemail', closed_id = ? WHERE id = ?").run(box, sales);
    const use = vm.mailboxUse(db.prepare('SELECT * FROM voicemail_boxes WHERE id = ?').get(box));
    assert.ok(JSON.stringify(use).includes('Sales team'), JSON.stringify(use));
    db.prepare("UPDATE schedules SET closed_type = 'extension', closed_id = 11 WHERE id = ?").run(sales);
    db.prepare('DELETE FROM voicemail_boxes WHERE id = ?').run(box);
  });

  test('typed names cannot break out of a comment or a context', () => {
    db.prepare('UPDATE schedules SET name = ? WHERE id = ?').run('Evil\n[tenant-2]\nexten => _X.,1,Dial(PJSIP/x)', support);
    const text = plan();
    assert.doesNotMatch(text, /^\[tenant-2\]$/m);
    assert.doesNotMatch(text, /^exten => _X\.,1,Dial\(PJSIP\/x\)/m);
    db.prepare("UPDATE schedules SET name = 'Support line' WHERE id = ?").run(support);
  });

  test('removed, everything is back on the account’s hours and the configuration is what it was', () => {
    for (const t of ['sites', 'departments', 'dids', 'ivrs', 'queues']) db.prepare(`UPDATE ${t} SET schedule_id = NULL`).run();
    db.prepare('DELETE FROM schedules').run();
    assert.equal(db.prepare('SELECT count(*) AS n FROM schedule_hours').get().n, 0);
    assert.equal(stable(plan()) + stable(pbx.renderDialplan(2)), original);
  });

  test('deleting a schedule row lets go of what used it', () => {
    const id = addSchedule('Temp');
    sch.assign(1, 'ivr', 50, id);
    db.prepare('DELETE FROM schedules WHERE id = ?').run(id);
    assert.equal(db.prepare('SELECT schedule_id FROM ivrs WHERE id = 50').get().schedule_id, null);
  });
});

describe('the opening hours page', () => {
  let portal;
  let as;
  before(async () => {
    const { demoPortal, ADMIN, SUPER } = await import('./helpers/demo.js');
    portal = await demoPortal({ prefix: 'schedules-' });
    as = async (who, p, opts = {}) => portal.call(p, { ...opts, token: await portal.login({ ADMIN, SUPER }[who] ?? who) });
  });
  after(() => portal?.stop());

  test('administrators make, change and give schedules, each recorded; other accounts cannot reach them', async () => {
    const made = await as('ADMIN', '/schedules', { method: 'POST', body: { name: 'Boston office', timezone: 'America/Chicago' } });
    assert.equal(made.status, 201, made.text);
    const s = made.body.data;
    assert.equal(s.zone, 'America/Chicago');
    // Starts from the account's week.
    const accountDays = portal.inDb('return db.prepare("SELECT count(*) AS n FROM business_hours WHERE tenant_id = 1").get().n');
    assert.equal(s.days.length, accountDays || 5, 'the account’s week, or weekdays when it has none');

    assert.equal((await as('ADMIN', '/schedules', { method: 'POST', body: { name: 'boston OFFICE' } })).status, 409);
    assert.equal((await as('ADMIN', '/schedules', { method: 'POST', body: { name: 'X', timezone: 'Mars/Olympus' } })).status, 422);
    assert.equal((await as('ADMIN', '/schedules', { method: 'POST', body: { name: 'X', timezone: '+05:00' } })).status, 422);
    const lower = await as('ADMIN', '/schedules', { method: 'POST', body: { name: 'Lower', timezone: 'america/chicago' } });
    assert.equal(lower.body.data.timezone, 'America/Chicago');
    await as('ADMIN', `/schedules/${lower.body.data.id}`, { method: 'DELETE' });
    const week = await as('ADMIN', `/schedules/${s.id}/hours`, { method: 'PUT', body: { days: [{ weekday: 1, open_time: '08:00', close_time: '16:00' }] } });
    assert.equal(week.status, 200, week.text);
    assert.equal((await as('ADMIN', `/schedules/${s.id}/hours`, { method: 'PUT', body: { days: [{ weekday: 1, open_time: '18:00', close_time: '08:00' }] } })).status, 422);
    const hol = await as('ADMIN', `/schedules/${s.id}/holidays`, { method: 'POST', body: { name: 'Christmas', on_date: '12-25', recurring: true } });
    assert.equal(hol.status, 201, hol.text);
    // "false" as text is false.
    const half = await as('ADMIN', `/schedules/${s.id}/holidays`, { method: 'POST', body: { name: 'Eve', on_date: '12-24', closed: 'false', open_time: '09:00', close_time: '12:00' } });
    assert.equal(half.status, 201, half.text);
    assert.equal(half.body.data.holidays.find((h) => h.name === 'Eve').closed, 0);
    assert.equal((await as('ADMIN', `/schedules/${s.id}/holidays`, { method: 'POST', body: { name: 'Again', on_date: '2027-12-25' } })).status, 409);

    const did = portal.inDb('return db.prepare("SELECT id FROM dids WHERE tenant_id = 1 ORDER BY id LIMIT 1").get().id');
    const given = await as('ADMIN', '/schedules/assign', { method: 'PUT', body: { type: 'did', id: did, schedule_id: s.id } });
    assert.equal(given.status, 200, given.text);
    assert.deepEqual([given.body.data.name, given.body.data.via], ['Boston office', 'own']);
    const applies = await as('ADMIN', '/schedules/applies');
    assert.equal(applies.body.data.did[did].name, 'Boston office');

    const held = await as('ADMIN', `/schedules/${s.id}/override`, { method: 'POST', body: { mode: 'closed' } });
    assert.equal(held.status, 200);
    assert.equal(held.body.pushed, true);
    assert.equal(held.body.data.open_now, false);

    const now = await as('ADMIN', '/schedules/now');
    assert.equal(now.status, 200);
    assert.ok(now.body.data.schedules.some((x) => x.name === 'Boston office' && x.open === false));

    // Another account's administrator.
    assert.equal((await as('admin@sunrise.demo.com', `/schedules/${s.id}/hours`, { method: 'PUT', body: { days: [] } })).status, 404);
    assert.equal((await as('admin@sunrise.demo.com', '/schedules/assign', { method: 'PUT', body: { type: 'did', id: did, schedule_id: null } })).status, 404);

    // Staff inside the account.
    assert.equal((await as('SUPER', '/schedules?tenantId=1')).body.data.schedules.length, 1);

    // A number moved to another account leaves its schedule behind.
    const other = portal.inDb('return db.prepare("SELECT id FROM dids WHERE tenant_id = 1 ORDER BY id DESC LIMIT 1").get().id');
    await as('ADMIN', '/schedules/assign', { method: 'PUT', body: { type: 'did', id: other, schedule_id: s.id } });
    const moved = await as('SUPER', `/dids/${other}`, { method: 'PATCH', body: { tenant_id: 2 } });
    assert.equal(moved.status, 200, moved.text);
    assert.equal(portal.inDb(`return db.prepare("SELECT schedule_id FROM dids WHERE id = ${Number(other)}").get().schedule_id`), null);

    const removed = await as('ADMIN', `/schedules/${s.id}`, { method: 'DELETE' });
    assert.equal(removed.status, 200);
    assert.equal(portal.inDb(`return db.prepare("SELECT schedule_id FROM dids WHERE id = ${Number(did)}").get().schedule_id`), null);

    const actions = portal.inDb(`return db.prepare("SELECT action FROM audit_log WHERE action LIKE 'schedule.%' ORDER BY id").all().map((r) => r.action)`);
    assert.deepEqual(actions, ['schedule.created', 'schedule.created', 'schedule.removed', 'schedule.hours_set', 'schedule.holiday_added', 'schedule.holiday_added', 'schedule.assigned', 'schedule.override', 'schedule.assigned', 'schedule.removed']);
  });
});
