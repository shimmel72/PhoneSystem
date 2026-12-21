import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { demoPortal, ADMIN } from './helpers/demo.js';

/**
 * Conference rooms.
 *
 * What has to hold: an administrator makes a room on a free number; its
 * PINs are stored encrypted, shown to administrators and to nobody else;
 * the dialplan puts callers into the room's own bridge, asks for the PIN
 * only where there is one and tells the host apart; a phone number can ring
 * a room; another account cannot see or change it; and an account without a
 * room has no conference lines at all.
 */

let portal;
before(async () => {
  portal = await demoPortal({ prefix: 'conferences-' });
});
after(() => portal?.stop());
const as = async (email, p, opts = {}) => portal.call(p, { ...opts, token: await portal.login(email) });
const dialplan = (tenantId) =>
  portal.inDb(`const a = await import('./src/services/asterisk.js');
    const t = db.prepare('SELECT * FROM tenants WHERE id = ${tenantId}').get();
    return a.renderConferences(t).join('\\n');`);

describe('conference rooms', () => {
  let roomId;

  test('an administrator makes one on a free number; the PINs are stored encrypted', async () => {
    const ext = (await as(ADMIN, '/extensions')).body.data[0].number;
    assert.equal((await as(ADMIN, '/conferences', { method: 'POST', body: { number: ext, name: 'Clash' } })).status, 409);
    assert.equal((await as(ADMIN, '/conferences', { method: 'POST', body: { number: '911', name: 'No' } })).status, 422);
    const same = await as(ADMIN, '/conferences', { method: 'POST', body: { number: '8800', name: 'Same', pin: '1234', host_pin: '1234' } });
    assert.equal(same.status, 422);
    const res = await as(ADMIN, '/conferences', { method: 'POST', body: { number: '8800', name: 'Weekly sales', pin: '2468', host_pin: '97531', wait_for_host: true } });
    assert.equal(res.status, 201, res.text);
    roomId = res.body.data.id;
    assert.equal(res.body.data.pin, '2468');
    const stored = portal.inDb(`return db.prepare('SELECT pin, host_pin FROM conference_rooms WHERE id = ${roomId}').get()`);
    assert.match(stored.pin, /^enc:v1:/);
    assert.match(stored.host_pin, /^enc:v1:/);
    const log = portal.inDb(`return db.prepare("SELECT detail FROM audit_log WHERE action = 'conference.created'").get().detail`);
    assert.ok(!log.includes('2468') && !log.includes('97531'), log);
    // The room's number is now taken for anything else.
    assert.equal((await as(ADMIN, '/conferences', { method: 'POST', body: { number: '8800', name: 'Again' } })).status, 409);
  });

  test('the dialplan: its own bridge, the PIN asked for, the host told apart', () => {
    const plan = dialplan(1);
    assert.match(plan, /^exten => 8800,1,NoOp\(Conference room Weekly sales\)/m);
    assert.match(plan, new RegExp(`ConfBridge\\(t1-conf-${roomId}\\)`));
    assert.match(plan, /GotoIf\(\$\["\$\{CONF_PIN\}" = "97531"\]\?host\)/);
    assert.match(plan, /GotoIf\(\$\["\$\{CONF_PIN\}" = "2468"\]\?guest\)/);
    assert.match(plan, /Set\(CONFBRIDGE\(user,marked\)=yes\)/);
    assert.match(plan, /Set\(CONFBRIDGE\(user,wait_marked\)=yes\)/);
    assert.equal(dialplan(2), '', 'an account without a room has no conference lines');
  });

  test('an open room asks for nothing; a switched-off room says so', async () => {
    const open = await as(ADMIN, '/conferences', { method: 'POST', body: { number: '8801', name: 'Open room' } });
    assert.equal(open.status, 201);
    const plan = dialplan(1);
    const block = plan.slice(plan.indexOf('exten => 8801,1'));
    assert.ok(!block.slice(0, block.indexOf('ConfBridge')).includes('Read(CONF_PIN'), block);
    await as(ADMIN, `/conferences/${open.body.data.id}`, { method: 'PUT', body: { enabled: false } });
    assert.match(dialplan(1), /exten => 8801,1,NoOp\(Conference room Open room is switched off\)/);
  });

  test('a name with dialplan characters cannot reach the switch as anything but text', async () => {
    // A line break is refused at the door.
    assert.equal((await as(ADMIN, '/conferences', { method: 'POST', body: { number: '8802', name: 'x)\nexten => 1,1,System(id' } })).status, 422);
    const res = await as(ADMIN, '/conferences', { method: 'POST', body: { number: '8802', name: 'x);Set(A=1)' } });
    assert.equal(res.status, 201, res.text);
    const line = dialplan(1).split('\n').find((l) => l.startsWith('exten => 8802,1'));
    assert.ok(!line.includes(';') && !/\)\s*;/.test(line), line);
  });

  test('a phone number can ring a room, and the room cannot then be removed', async () => {
    const did = portal.inDb(`return db.prepare("SELECT id FROM dids WHERE tenant_id = 1 AND status = 'active' LIMIT 1").get().id`);
    const put = await as(ADMIN, `/dids/${did}`, { method: 'PATCH', body: { destination_type: 'conference', destination_id: roomId } });
    assert.equal(put.status, 200, put.text + JSON.stringify(put.body));
    assert.equal((await as(ADMIN, `/conferences/${roomId}`, { method: 'DELETE' })).status, 409);
    const fromPstn = portal.inDb(`const a = await import('./src/services/asterisk.js'); return String(a.renderDialplan())`);
    if (fromPstn) assert.match(fromPstn, /Goto\(tenant-1,8800,1\)/);
  });

  test('a PIN that cannot be read closes the room rather than opening it', async () => {
    const made = await as(ADMIN, '/conferences', { method: 'POST', body: { number: '8803', name: 'Damaged', pin: '1357' } });
    portal.inDb(`db.prepare("UPDATE conference_rooms SET pin = 'enc:v1:AAAA:BBBB:CCCC' WHERE id = ${made.body.data.id}").run(); return 1`);
    const plan = dialplan(1);
    const block = plan.slice(plan.indexOf('exten => 8803,1'));
    assert.match(block.split('\n')[0], /cannot be read -- room closed/);
    assert.ok(!block.slice(0, block.indexOf('\n\n')).includes('ConfBridge'), block);
    const listed = (await as(ADMIN, '/conferences')).body.data.find((r) => r.number === '8803');
    assert.equal(listed.pin_unreadable, true);
    assert.equal(listed.pin, null);
  });

  test('a plain user sees the room but not its PINs; another account sees nothing', async () => {
    portal.inDb(`const b = (await import('bcryptjs')).default;
      db.prepare("INSERT INTO users (email, name, password_hash, role, tenant_id, reseller_id) VALUES ('plain.conf@acme.demo.com', 'Plain', ?, 'customer_user', 1, 1)").run(b.hashSync('demo1234', 4)); return 1;`);
    const plain = await as('plain.conf@acme.demo.com', '/conferences');
    assert.equal(plain.status, 200);
    assert.ok(plain.body.data.some((r) => r.number === '8800'));
    assert.ok(!plain.text.includes('2468') && !plain.text.includes('97531'));
    assert.equal((await as('plain.conf@acme.demo.com', '/conferences', { method: 'POST', body: { number: '8899', name: 'x' } })).status, 403);
    const other = await as('admin@sunrise.demo.com', '/conferences');
    assert.ok(!other.body.data.some((r) => r.id === roomId));
    assert.equal((await as('admin@sunrise.demo.com', `/conferences/${roomId}`, { method: 'PUT', body: { name: 'Mine' } })).status, 404);
  });

  // Last: it drops the table.
  test('the switch configuration is written from a database not yet migrated to have rooms', async () => {
    portal.inDb(`db.prepare("UPDATE dids SET destination_type = 'unrouted', destination_id = NULL WHERE destination_type = 'conference'").run();
      db.exec('DROP TABLE conference_rooms'); return 1;`);
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { execFileSync } = await import('node:child_process');
    const etc = fs.mkdtempSync(path.join(os.tmpdir(), 'conf-unmigrated-'));
    try {
      const env = { ...process.env, DB_PATH: portal.dbPath, ASTERISK_ETC: etc };
      delete env.NODE_PATH;
      execFileSync(process.execPath, ['scripts/sync-asterisk.mjs', '--no-reload'], { cwd: path.join(import.meta.dirname, '..', '..'), env, stdio: 'pipe' });
      assert.ok(fs.existsSync(path.join(etc, 'extensions.d', 'tenant-1.conf')));
    } finally {
      fs.rmSync(etc, { recursive: true, force: true });
    }
  });
});
