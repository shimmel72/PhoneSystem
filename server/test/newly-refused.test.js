import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The international and premium switches used to stop nothing, so accounts
 * with them off have been ringing Canada for months. Those calls now fail,
 * and the owner is told whose they are before the customer finds out.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'newly-refused-'));
process.env.DB_PATH = path.join(dir, 'test.db');
const { db, migrate } = await import('../src/db/index.js');
const { newlyRefused, sayRefused } = await import('../src/services/newly-refused.js');
migrate();
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const ROOT = path.join(import.meta.dirname, '../..');
db.prepare("INSERT INTO resellers (id, name, slug) VALUES (1, 'R', 'r')").run();
const account = (id, more = {}) => {
  const row = { id, reseller_id: 1, name: `Account ${id}`, slug: `a${id}`, sip_domain: `a${id}.example.com`, international_enabled: 0, premium_enabled: 0, ...more };
  db.prepare(`INSERT INTO tenants (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
};
const call = (tenant, dst, { daysAgo = 3, direction = 'outbound', disposition = 'ANSWERED', billsec = 60 } = {}) =>
  db.prepare("INSERT INTO cdrs (tenant_id, uniqueid, calldate, src, dst, direction, disposition, billsec) VALUES (?, 'x', datetime('now', ?), '1001', ?, ?, ?, ?)")
    .run(tenant, `-${daysAgo} days`, dst, direction, disposition, billsec);
const run = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'scripts/newly-refused.mjs'), ...args], { env: process.env, encoding: 'utf8' });

describe('accounts whose calls the switches now stop', () => {
  test('nothing to say is said only to somebody who asks', () => {
    assert.deepEqual(newlyRefused(), []);
    assert.equal(run('--if-any').stdout, '');
    assert.match(run().stdout, /No account has lately/);
  });

  test('are listed with where they ring, how often, and what is off', () => {
    account(1);
    for (const n of ['4165550100', '14165550101', '+14165550102', '7875550100', '+16715550100', '8765550100', '011442071234567', '+442071234567', '19005550100', '+14165550103;ext=5']) call(1, n);
    const fax = db.prepare("INSERT INTO fax_messages (tenant_id, direction, to_number, status, path) VALUES (1, ?, '+16045550100', ?, lower(hex(randomblob(4))))");
    fax.run('outbound', 'delivered');
    fax.run('outbound', 'failed');
    fax.run('inbound', 'received');
    // Reached before and after alike: at home, toll-free, a colleague, 911.
    for (const n of ['2125550100', '+12125550100', '8005550100', '1002', '911', '3405550100', '+12125550123;ext=123', 'voicemail-outside']) call(1, n);
    // Never went through, was not theirs to place, or was long ago.
    call(1, '5145550100', { disposition: 'NO ANSWER', billsec: 0 });
    call(1, '5145550100', { direction: 'inbound' });
    call(1, '5145550100', { daysAgo: 200 });
    const [a, ...others] = newlyRefused();
    assert.deepEqual(others, []);
    const by = Object.fromEntries(a.reasons.map((r) => [r.reason, r]));
    // The most called first.
    assert.equal(by.intl.places[0].place, 'area code 416 (Canada)');
    assert.deepEqual(Object.fromEntries(by.intl.places.map((p) => [p.place, p.calls])), {
      'area code 416 (Canada)': 4,
      'numbers starting +442': 2,
      'area code 787 (Puerto Rico)': 1,
      'area code 671 (Guam)': 1,
      'area code 876 (Bermuda or the Caribbean)': 1,
      'area code 604 (Canada)': 1,
    });
    assert.equal(by.intl.calls, 10);
    assert.deepEqual(by.premium.places, [{ place: 'area code 900', calls: 1 }]);
  });

  test('are not listed when the call would go through, or when they are on hold', () => {
    account(2, { international_enabled: 1 });
    call(2, '4165550100');
    account(3, { calling_restricted: 1 });
    call(3, '4165550100');
    account(4, { international_enabled: 1 });
    call(4, '9005550100');
    account(5, { international_enabled: 1, premium_enabled: 1, toll_blocked_at: '2026-12-20 00:00:00' });
    call(5, '4165550100');
    const said = Object.fromEntries(newlyRefused().map((a) => [a.id, a.reasons.map((r) => r.why).join()]));
    assert.deepEqual(Object.keys(said).sort(), ['1', '4', '5']);
    assert.match(said[4], /premium/);
    assert.match(said[5], /daily limit/);
    db.prepare('UPDATE tenants SET international_enabled = 1 WHERE id = 1').run();
    assert.deepEqual(newlyRefused().find((a) => a.id === 1).reasons.map((r) => r.reason), ['premium']);
    db.prepare('UPDATE tenants SET international_enabled = 0 WHERE id = 1').run();
  });

  test('a menu, a group, a receptionist or an extension that sends callers there is listed, though nobody has rung', () => {
    account(6, { name: 'Pointed' });
    const out = (value, more = {}) => ({ dest_type: 'external', dest_value: value, ...more });
    const row = (table, more) => {
      const all = { tenant_id: 6, name: `Front ${table}`, ...more };
      db.prepare(`INSERT INTO ${table} (${Object.keys(all).join(', ')}) VALUES (${Object.keys(all).map(() => '?').join(', ')})`).run(...Object.values(all));
    };
    row('ivrs', {
      number: '700',
      options: JSON.stringify([out('+1 (416) 555-0101', { digit: '1', label: 'Toronto' }), out('+12125550100', { digit: '2' }), { digit: '3', dest_type: 'directory' }, null]),
      timeout_dest: JSON.stringify(out('+14165550103')), invalid_dest: JSON.stringify(out('+442071234567')),
    });
    row('ivrs', { number: '701', options: 'not a list', timeout_dest: '' });
    row('ring_groups', { number: '600', options: JSON.stringify([out('9005550100', { digit: '4' })]) });
    row('ai_receptionists', { number: '740', options: JSON.stringify([out('8765550100', { intent: 'island' })]), fallback_dest: JSON.stringify(out('8005550100')) });
    row('ai_receptionists', { number: '741', status: 'disabled', fallback_dest: JSON.stringify(out('+14165550103')) });
    const line = db.prepare("INSERT INTO extensions (tenant_id, number, display_name, assigned_type, assigned_value) VALUES (6, ?, ?, ?, ?)");
    line.run('150', 'Lab', 'external', '+14165550107');
    line.run('151', 'Person', 'user', '+14165550107');
    // Turned round here, or its callers were refused already.
    account(7, { international_enabled: 1, premium_enabled: 1 });
    db.prepare("INSERT INTO ivrs (tenant_id, name, number, timeout_dest) VALUES (7, 'M', '700', ?)").run(JSON.stringify(out('+14165550103')));

    const all = newlyRefused();
    assert.equal(all.some((a) => a.id === 7), false);
    assert.deepEqual(sayRefused(all.filter((a) => a.id === 6)), [
      'Pointed (account 6): menu 700 (Front ivrs) sends callers who choose 1 Toronto to 14165550101, area code 416 (Canada) - international calling is off',
      'Pointed (account 6): menu 700 (Front ivrs) sends callers who press nothing to 14165550103, area code 416 (Canada) - international calling is off',
      'Pointed (account 6): menu 700 (Front ivrs) sends callers who press a wrong key to 442071234567, numbers starting +442 - international calling is off',
      'Pointed (account 6): ring group 600 (Front ring_groups) sends callers who choose 4 to 9005550100, area code 900 - premium-rate calling is off',
      'Pointed (account 6): receptionist 740 (Front ai_receptionists) sends callers who choose island to 8765550100, area code 876 (Bermuda or the Caribbean) - international calling is off',
      'Pointed (account 6): extension 150 (Lab) sends everybody who rings it to +14165550107, area code 416 (Canada) - international calling is off',
    ]);
  });

  test('the script says the same as the doctor, and a name cannot move the cursor', () => {
    db.prepare("UPDATE tenants SET name = ? WHERE id = 1").run('Acme\u001b[2J Dental');
    const out = run('--if-any');
    assert.equal(out.status, 0, out.stderr);
    for (const line of sayRefused(newlyRefused())) assert.ok(out.stdout.includes(line));
    assert.ok(!out.stdout.includes('\u001b'));
    assert.match(out.stdout, /Where this account may call/);
    assert.match(out.stdout, /NANP_ALLOWED/);
    assert.match(fs.readFileSync(path.join(ROOT, 'scripts/asterisk-doctor.mjs'), 'utf8'), /sayRefused\(newlyRefused\(\)\)/);
  });

  test('an update says it before the configuration goes out, and cannot fail on it', () => {
    const update = fs.readFileSync(path.join(ROOT, 'scripts/update.sh'), 'utf8');
    const at = update.indexOf('# ---- who will notice');
    const push = update.indexOf('# ---- push to the switch');
    assert.ok(at > 0 && at < push);
    const step = update.slice(at, push);
    const go = (NODE, extra = '') => spawnSync('bash', ['-c', `set -euo pipefail\nsay() { printf '%s\\n' "$*"; }\nROLLBACK=""\nNODE="${NODE}"\nAPP="${ROOT}"\n${extra}\n${step}\necho reached`], { env: process.env, encoding: 'utf8' });
    const told = go(process.execPath);
    assert.match(told.stdout, /area code 416 \(Canada\)[\s\S]*reached\n$/);
    for (const quiet of [go('/bin/false'), go(''), go(process.execPath, 'ROLLBACK=1')]) {
      assert.equal(quiet.stdout, 'reached\n');
      assert.equal(quiet.status, 0);
    }
  });

  test('a database from before the update can be asked', () => {
    db.exec('ALTER TABLE tenants DROP COLUMN toll_blocked_at');
    db.exec('DROP TABLE fax_messages');
    db.exec('ALTER TABLE ivrs DROP COLUMN timeout_dest');
    const out = run();
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /area code 416 \(Canada\) x4/);
  });
});

/**
 * The commands the guide gives for reading the list before the update, as they
 * are written there, on an install made the way the deploy guide makes one:
 * the code belongs to a service account and git answers nobody else.
 */
describe('the commands in the guide', { skip: process.getuid?.() !== 0 ? 'needs root, to have files of another account' : false }, () => {
  const block = /\n\n((?: {4}.*\n)+ {4}sudo rm -r \/tmp\/ps-look\n)/.exec(fs.readFileSync(path.join(ROOT, 'docs/outbound-ceiling.md'), 'utf8'))[1].replace(/^ {4}/gm, '');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'look-'));
  after(() => fs.rmSync(home, { recursive: true, force: true }));
  const sh = (script, env = {}) => spawnSync('bash', ['-c', script], { env: { PATH: process.env.PATH, HOME: home, ...env }, encoding: 'utf8' });
  const app = path.join(home, 'app');

  // Stands in for sudo, which may not be here and may ask for a password.
  fs.mkdirSync(path.join(home, 'bin'));
  fs.writeFileSync(path.join(home, 'bin/sudo'), '#!/bin/sh\nif [ "$1" = -u ]; then u=$2; shift 3; exec setpriv --reuid "$u" --regid 65534 --clear-groups env HOME=/ "$@"; fi\nexec "$@"\n', { mode: 0o755 });
  fs.chmodSync(home, 0o755);
  const made = sh(`set -e
    git() { command git -c user.name=t -c user.email=t@example.com -c init.defaultBranch=main "$@"; }
    mkdir -p new/server && cd new && cp -r ${ROOT}/scripts . && cp -r ${ROOT}/server/src ${ROOT}/server/package.json server/
    git init -q . && git add -A && git commit -qm new && cd ..
    git clone -q new app
    for m in node_modules server/node_modules; do [ ! -e ${ROOT}/$m ] || ln -s ${ROOT}/$m app/$m; done
    mkdir -p app/server/data && chown -R nobody new app`.replace('mkdir', `cd ${home} && mkdir`));

  test('find the database, wherever server/.env says it is', () => {
    assert.equal(made.status, 0, made.stderr);
    db.pragma('wal_checkpoint(TRUNCATE)');
    for (const [setting, file] of [['', 'server/data/phonesystem.db'], ['DB_PATH=./data/other.db', 'server/data/other.db'], ['DB_PATH="data/quoted.db"', 'server/data/quoted.db'], [`DB_PATH=${home}/away.db`, '../away.db']]) {
      fs.copyFileSync(process.env.DB_PATH, path.join(app, file));
      fs.writeFileSync(path.join(app, 'server/.env'), `PORT=4000\n${setting}\n`);
      const out = sh(block.replaceAll('/opt/phonesystem/app', app).replaceAll('/tmp/ps-look', path.join(home, 'ps-look')), { PATH: `${home}/bin:${process.env.PATH}` });
      assert.match(out.stdout, /area code 416 \(Canada\) x4/, `${setting || 'nothing set'}: ${out.stderr}`);
      assert.equal(out.stderr.includes('dubious'), false);
      assert.equal(fs.existsSync(path.join(home, 'ps-look')), false);
      fs.rmSync(path.join(app, file));
    }
  });
});
