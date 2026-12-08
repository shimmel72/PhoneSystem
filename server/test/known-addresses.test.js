import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/**
 * Where our own phones are, written down for the SIP jail.
 *
 * A handset whose credentials the switch does not have fails exactly the way
 * a scanner does, and the jail banned the office it sat in for it. So the
 * portal lists the addresses it has seen its phones on, and the jail's
 * helper (deploy/bin/phonesystem-f2b-ignore) leaves those out of its count.
 *
 * Three halves here: the addresses as they are recorded (a contact URI, the
 * app's request), which of them are listed and for how long, and the file
 * the helper reads -- which a root process trusts, so it has to be written
 * whole and never through something already standing at its name.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-known-'));
process.env.DB_PATH = path.join(dir, 'known.db');

const dbModule = await import('../src/db/index.js');
dbModule.migrate();
const { db } = dbModule;
const {
  knownAddresses, devicesByAddress, addressLiteral, contactAddress, REASONS,
  REGISTERED_WINDOW_MS, APP_WINDOW_MS, PROVISIONED_WINDOW_MS,
} = await import('../src/lib/known-addresses.js');
const { writeKnownAddresses, formatKnownAddresses, refreshKnownAddresses } = await import(
  '../src/lib/known-addresses-file.js'
);
const { AmiDriver } = await import('../src/services/asterisk.js');

db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();

after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** SQLite's own timestamp format, `ms` before `now`. */
const ago = (now, ms) => new Date(now.getTime() - ms).toISOString().slice(0, 19).replace('T', ' ');

let nextId = 1;
/** A device row with only what these tests care about. */
function device(fields = {}) {
  const id = nextId++;
  const row = {
    id, tenant_id: 1, label: `d${id}`, kind: 'desk_phone', sip_username: `acme-t${id}`,
    sip_password: 'x', status: 'active', ...fields,
  };
  const cols = Object.keys(row);
  db.prepare(`INSERT INTO devices (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
    .run(...cols.map((c) => row[c]));
  return id;
}

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

describe('addresses as fail2ban spells them', () => {
  test('the host of a contact URI, IPv4 and bracketed IPv6', () => {
    assert.equal(contactAddress('sip:acme-app-x@203.0.113.7:51234;transport=ws'), '203.0.113.7');
    assert.equal(contactAddress('sip:acme-1001@[2001:db8::1]:5060'), '2001:db8::1');
    assert.equal(contactAddress('sips:acme-1001@198.51.100.4;transport=tls'), '198.51.100.4');
    assert.equal(contactAddress('<sip:acme-1001@198.51.100.4:5060>'), '198.51.100.4');
    assert.equal(contactAddress('sip:198.51.100.9:5080'), '198.51.100.9', 'a contact with no user part');
  });

  test('anything that is not an IP literal is ignored, not guessed at', () => {
    for (const uri of [
      'sip:acme-1001@phone.example.com:5060',
      'sip:acme-app-x@df7jal23ls0d.invalid;transport=ws',
      'sip:acme-1001@999.1.1.1:5060',
      'sip:acme-1001@[2001:db8::zz]:5060',
      'sip:acme-1001@2001:db8::1',
      'http://203.0.113.7/',
      '',
      null,
      undefined,
    ]) {
      assert.equal(contactAddress(uri), '', String(uri));
    }
  });

  test('IPv6 compressed and in lower case, mapped IPv4 as IPv4, as fail2ban writes them', () => {
    // fail2ban compares the address it was handed with the listed one as
    // text, so a different spelling of the same address is not a match.
    assert.equal(addressLiteral('2001:DB8:0:0:0:0:0:1'), '2001:db8::1');
    assert.equal(addressLiteral('[2001:0db8::0001]'), '2001:db8::1');
    assert.equal(addressLiteral('2001:0:0:1:0:0:0:1'), '2001:0:0:1::1');
    assert.equal(addressLiteral('::ffff:203.0.113.7'), '203.0.113.7', 'how Express reports IPv4 on a dual-stack socket');
    assert.equal(addressLiteral('::FFFF:CB00:7107'), '203.0.113.7');
    assert.equal(addressLiteral('203.0.113.7'), '203.0.113.7');
  });

  test('refuses what fail2ban never bans or cannot match', () => {
    for (const raw of ['fe80::1%eth0', '01.2.3.4', '1.2.3', '203.0.113.7:5060', 'localhost', '', ' ']) {
      assert.equal(addressLiteral(raw), '', raw);
    }
  });
});

describe('a registration records where the phone is', () => {
  test('a registered contact writes its address; a removed one leaves it alone', async () => {
    const id = device({ sip_username: 'acme-reg1' });
    const driver = new AmiDriver({ host: '127.0.0.1', port: await freePort(), username: 'u', password: 'p', reconnect: false });
    try {
      const contact = (status, uri) =>
        driver.client.emit('event', { Event: 'ContactStatus', AOR: 'acme-reg1', ContactStatus: status, URI: uri });
      const row = () => db.prepare('SELECT contact_ip, last_seen_at FROM devices WHERE id = ?').get(id);

      contact('Reachable', 'sip:acme-reg1@203.0.113.7:51234;transport=ws');
      assert.equal(row().contact_ip, '203.0.113.7');
      assert.ok(row().last_seen_at);

      // The same answer from PJSIPShowContacts, which spells it differently.
      driver.client.emit('event', {
        Event: 'ContactStatusDetail', Endpoint: 'acme-reg1', Status: 'Reachable', Uri: 'sip:acme-reg1@[2001:DB8::7]:5060',
      });
      assert.equal(row().contact_ip, '2001:db8::7');

      // A host name says nothing about where the packets came from.
      contact('Updated', 'sip:acme-reg1@phone.example.com:5060');
      assert.equal(row().contact_ip, '2001:db8::7');

      // Gone is gone, but the last address stays for its window.
      contact('Removed', 'sip:acme-reg1@198.51.100.1:5060');
      assert.equal(row().contact_ip, '2001:db8::7');
    } finally {
      driver.client.close();
    }
  });
});

describe('which addresses are listed', () => {
  const now = new Date('2026-12-08T12:00:00Z');
  const HOUR = 3600_000;

  test('the windows are a day for registrations and app requests, a week for provisioning', () => {
    assert.equal(REGISTERED_WINDOW_MS, 24 * HOUR);
    assert.equal(APP_WINDOW_MS, 24 * HOUR);
    assert.equal(PROVISIONED_WINDOW_MS, 7 * 24 * HOUR);
    assert.deepEqual(REASONS, ['registered', 'app', 'provisioned']);
  });

  test('in their window, out of it, switched off, and not an address at all', () => {
    db.prepare('DELETE FROM devices').run();
    // Registered an hour ago, and a day and an hour ago.
    device({ contact_ip: '203.0.113.10', last_seen_at: ago(now, HOUR) });
    device({ contact_ip: '203.0.113.11', last_seen_at: ago(now, 25 * HOUR) });
    // The app, both sides of its day -- and a desk phone's app_seen_ip,
    // which is not an app's and does not count.
    device({ kind: 'mobile', app_seen_ip: '203.0.113.20', app_seen_at: ago(now, 23 * HOUR) });
    device({ kind: 'mobile', app_seen_ip: '203.0.113.21', app_seen_at: ago(now, 25 * HOUR) });
    device({ kind: 'desk_phone', app_seen_ip: '203.0.113.22', app_seen_at: ago(now, HOUR) });
    // Provisioned six days ago, and eight; one written by Express as a
    // mapped IPv4 address before any of this existed.
    device({ provisioned_ip: '203.0.113.30', provisioned_at: ago(now, 6 * 24 * HOUR) });
    device({ provisioned_ip: '203.0.113.31', provisioned_at: ago(now, 8 * 24 * HOUR) });
    device({ provisioned_ip: '::ffff:203.0.113.32', provisioned_at: ago(now, HOUR) });
    // Switched off: somebody decided it should not be on the switch.
    device({ status: 'disabled', contact_ip: '203.0.113.40', last_seen_at: ago(now, HOUR) });
    device({ status: 'disabled', kind: 'mobile', app_seen_ip: '203.0.113.41', app_seen_at: ago(now, HOUR) });
    // Rubbish and loopback, whatever wrote them.
    device({ contact_ip: 'not-an-ip', last_seen_at: ago(now, HOUR) });
    device({ contact_ip: '127.0.0.1', last_seen_at: ago(now, HOUR) });
    device({ kind: 'mobile', app_seen_ip: '::1', app_seen_at: ago(now, HOUR) });
    // A timestamp written in ISO form compares as the time it is.
    device({ contact_ip: '203.0.113.50', last_seen_at: '2026-12-07T11:00:00.000Z' });

    assert.deepEqual(knownAddresses(now), [
      { ip: '203.0.113.10', reasons: ['registered'] },
      { ip: '203.0.113.20', reasons: ['app'] },
      { ip: '203.0.113.30', reasons: ['provisioned'] },
      { ip: '203.0.113.32', reasons: ['provisioned'] },
    ]);
  });

  test('one entry per address, with every reason it qualifies for', () => {
    db.prepare('DELETE FROM devices').run();
    device({ contact_ip: '198.51.100.5', last_seen_at: ago(now, HOUR), provisioned_ip: '198.51.100.5', provisioned_at: ago(now, 2 * HOUR) });
    device({ kind: 'mobile', app_seen_ip: '198.51.100.5', app_seen_at: ago(now, HOUR) });
    device({ kind: 'mobile', contact_ip: '2001:db8::5', last_seen_at: ago(now, HOUR), app_seen_ip: '2001:DB8:0::5', app_seen_at: ago(now, HOUR) });
    assert.deepEqual(knownAddresses(now), [
      { ip: '198.51.100.5', reasons: ['registered', 'app', 'provisioned'] },
      { ip: '2001:db8::5', reasons: ['registered', 'app'] },
    ]);
  });

  test('nobody seen, nobody listed', () => {
    db.prepare('DELETE FROM devices').run();
    device({});
    assert.deepEqual(knownAddresses(now), []);
  });
});

describe('the phones behind an address', () => {
  const now = new Date('2026-12-08T12:00:00Z');
  const DAY = 24 * 3600_000;
  const named = (map) => Object.fromEntries([...map].map(([ip, ds]) => [ip, ds.map((d) => d.sip_username)]));

  test('every switched-on device seen there, however long ago, each once', () => {
    db.prepare('DELETE FROM devices').run();
    // An office whose phones went quiet months ago -- what a ban does --
    // still has them named.
    device({ sip_username: 'acme-1001', label: 'Reception', contact_ip: '198.51.100.5', last_seen_at: ago(now, 200 * DAY),
      provisioned_ip: '::ffff:198.51.100.5', provisioned_at: ago(now, 200 * DAY) });
    device({ sip_username: 'acme-app-a', kind: 'mobile', app_seen_ip: '198.51.100.5', app_seen_at: ago(now, 90 * DAY) });
    device({ sip_username: 'acme-1002', provisioned_ip: '2001:DB8::5', provisioned_at: ago(now, 30 * DAY) });
    device({ sip_username: 'acme-1004', contact_ip: 'phone.example.com' });

    const byIp = devicesByAddress();
    assert.deepEqual(named(byIp), { '198.51.100.5': ['acme-1001', 'acme-app-a'], '2001:db8::5': ['acme-1002'] });
    assert.deepEqual(byIp.get('198.51.100.5')[0], { sip_username: 'acme-1001', label: 'Reception', tenant: 'Acme' });
  });

  test('a switched-off device names nothing: its address is the jail\'s to ban', () => {
    db.prepare('DELETE FROM devices').run();
    // A lost phone switched off in the portal, still trying its old
    // credentials from home. Banning that address is the jail working, so
    // it is not an address of ours, and the doctor must not offer to lift it.
    device({ sip_username: 'acme-1003', kind: 'mobile', status: 'disabled',
      app_seen_ip: '192.0.2.50', app_seen_at: ago(now, 210 * DAY) });
    // At an office it shared with a phone that is still on, only that one
    // is named.
    device({ sip_username: 'acme-1005', status: 'disabled', contact_ip: '198.51.100.7', last_seen_at: ago(now, DAY) });
    device({ sip_username: 'acme-1006', contact_ip: '198.51.100.7', last_seen_at: ago(now, DAY) });

    const byIp = devicesByAddress();
    assert.equal(byIp.has('192.0.2.50'), false);
    assert.deepEqual(named(byIp), { '198.51.100.7': ['acme-1006'] });
  });
});

describe('the file the helper reads', () => {
  const list = [
    { ip: '198.51.100.5', reasons: ['registered', 'app'] },
    { ip: '2001:db8::5', reasons: ['provisioned'] },
  ];
  const now = new Date('2026-12-08T12:00:00Z');

  test('a header with the time, then one address and its reasons per line, tab between', () => {
    assert.equal(
      formatKnownAddresses(list, now),
      '# phonesystem known addresses, written 2026-12-08T12:00:00.000Z\n' +
        '198.51.100.5\tregistered,app\n' +
        '2001:db8::5\tprovisioned\n',
    );
  });

  test('written whole, readable by root and the doctor, with nothing left beside it', () => {
    const where = fs.mkdtempSync(path.join(dir, 'run-'));
    const file = path.join(where, 'known-addresses');
    fs.writeFileSync(file, 'the old list\n');
    const before = fs.statSync(file).ino;
    const old = process.umask(0o077);
    try {
      writeKnownAddresses({ file, now, list });
    } finally {
      process.umask(old);
    }
    assert.equal(fs.readFileSync(file, 'utf8'), formatKnownAddresses(list, now));
    assert.equal(fs.statSync(file).mode & 0o777, 0o644, 'whatever the umask');
    // Renamed into place rather than rewritten, so a reader mid-read keeps the
    // old file and never sees half of the new one.
    assert.notEqual(fs.statSync(file).ino, before);
    assert.deepEqual(fs.readdirSync(where), ['known-addresses']);
  });

  test('a symlink at the temporary name is removed, not written through', () => {
    const where = fs.mkdtempSync(path.join(dir, 'run-'));
    const file = path.join(where, 'known-addresses');
    const victim = path.join(dir, 'victim');
    fs.writeFileSync(victim, 'not yours\n');
    fs.symlinkSync(victim, path.join(where, `.known-addresses.${process.pid}.tmp`));

    writeKnownAddresses({ file, now, list });

    assert.equal(fs.readFileSync(victim, 'utf8'), 'not yours\n');
    assert.equal(fs.readFileSync(file, 'utf8'), formatKnownAddresses(list, now));
    assert.ok(!fs.lstatSync(file).isSymbolicLink());
    assert.deepEqual(fs.readdirSync(where), ['known-addresses']);
  });

  test('a symlink at the file\'s own name is replaced, not followed', () => {
    const where = fs.mkdtempSync(path.join(dir, 'run-'));
    const file = path.join(where, 'known-addresses');
    const victim = path.join(dir, 'victim2');
    fs.writeFileSync(victim, 'not yours either\n');
    fs.symlinkSync(victim, file);

    writeKnownAddresses({ file, now, list });

    assert.equal(fs.readFileSync(victim, 'utf8'), 'not yours either\n');
    assert.ok(fs.lstatSync(file).isFile());
  });

  test('from the database by default, in the directory it makes if it can', () => {
    db.prepare('DELETE FROM devices').run();
    device({ contact_ip: '192.0.2.44', last_seen_at: ago(new Date(), 60_000) });
    const file = path.join(dir, 'made', 'here', 'known-addresses');
    writeKnownAddresses({ file });
    assert.match(fs.readFileSync(file, 'utf8'), /^# phonesystem known addresses, written .*\n192\.0\.2\.44\tregistered\n$/);
  });

  test('a failure is said once, and never thrown at the portal', (t) => {
    const blocker = path.join(dir, 'a-file-not-a-directory');
    fs.writeFileSync(blocker, '');
    const file = path.join(blocker, 'known-addresses');
    const warned = [];
    t.mock.method(console, 'warn', (m) => warned.push(m));
    t.mock.method(console, 'log', () => {});
    assert.equal(refreshKnownAddresses(file), false);
    assert.equal(refreshKnownAddresses(file), false);
    assert.equal(warned.length, 1, 'said once, not every minute');
    assert.match(warned[0], /SIP jail exempts no phone/);
    assert.equal(refreshKnownAddresses(path.join(dir, 'known-ok')), true);
  });
});
