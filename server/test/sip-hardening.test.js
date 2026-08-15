import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Moving handsets off 5060 so it can be closed to everybody but the carrier.
 *
 * The reason this is worth doing is that a switch on a public address is
 * scanned continuously, and the reason it is possible at all is that handsets
 * do not have to be on the same port as the carrier. What makes it *safe* is
 * that every part of it fails visibly: an encrypted transport that carries
 * plaintext audio, a transport an endpoint names but nothing defines, and a
 * firewall rule that would cut the trunk are each things that look fine from
 * the portal and are not.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let dbPath;

const seed = (script) =>
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    env: { ...process.env, DB_PATH: dbPath },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

describe('handsets on an encrypted transport', () => {
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'siphard-'));
    dbPath = path.join(dir, 'test.db');
    seed(`
      const { db, migrate } = await import('./src/db/index.js');
      migrate();
      db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
      db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
      const e = db.prepare("INSERT INTO extensions (tenant_id,number,display_name) VALUES (1,?,?)");
      const d = db.prepare("INSERT INTO devices (tenant_id,extension_id,label,kind,sip_username,sip_password,status,transport) VALUES (1,?,?,'desk_phone',?,'x','active',?)");
      d.run(e.run('1001','Dana').lastInsertRowid, 'tls phone', 'acme-1001', 'transport-tls');
      d.run(e.run('1002','Theo').lastInsertRowid, 'udp phone', 'acme-1002', 'transport-udp');
    `);
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const render = (env = {}) =>
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { renderPjsipConf } = await import('./src/services/asterisk.js');
         process.stdout.write(renderPjsipConf(1));`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );

  const block = (conf, name) => {
    const start = conf.indexOf(`[${name}]\ntype=endpoint`);
    assert.notEqual(start, -1, `no endpoint block for ${name}`);
    return conf.slice(start, conf.indexOf('\n\n', start));
  };

  test('the audio is encrypted too, not only the signalling', () => {
    // TLS covers the digest exchange, the numbers dialled and the caller id.
    // The audio is a separate stream, and without this it is in clear -- a
    // handset whose password is safe and whose conversation is not.
    const tls = block(render(), 'acme-1001');
    assert.match(tls, /^media_encryption=sdes$/m);
  });

  test('it is not offered on a transport that would carry the keys in the open', () => {
    // SDES puts the keys in the SDP. Inside TLS that is fine; on UDP it would
    // send the keys in plaintext beside the audio they are meant to protect,
    // which is worse than not encrypting, because it looks encrypted.
    const udp = block(render(), 'acme-1002');
    assert.doesNotMatch(udp, /media_encryption/);
  });

  test('falling back to plaintext has to be asked for', () => {
    // Optimistic encryption silently accepts an unencrypted call when the far
    // end does not offer SRTP. That is a setting that can quietly do nothing
    // while being believed, so it is off unless somebody turns it on.
    assert.doesNotMatch(block(render(), 'acme-1001'), /media_encryption_optimistic/);
    assert.match(
      block(render({ SIP_MEDIA_ENCRYPTION_OPTIMISTIC: 'true' }), 'acme-1001'),
      /^media_encryption_optimistic=yes$/m,
    );
  });
});

describe('the firewall script refuses to break the switch', () => {
  // The step that stops the scanning is also the step that takes every
  // inbound call down if the carrier range is wrong. Each guard is checked by
  // running the script, because a guard that has drifted from the script is
  // no guard at all.
  const script = path.join(ROOT, '..', 'scripts', 'sip-firewall.sh');
  // Its own database. Sharing the block above's meant running against one
  // that its after() hook had already deleted, and a device query against a
  // missing database returns nothing -- so the guard under test passed by
  // finding no handsets rather than by working.
  let ownDir;
  let ownDb;

  before(() => {
    ownDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sipfw-'));
    ownDb = path.join(ownDir, 'test.db');
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
         const e = db.prepare("INSERT INTO extensions (tenant_id,number,display_name) VALUES (1,?,?)");
         db.prepare("INSERT INTO devices (tenant_id,extension_id,label,kind,sip_username,sip_password,status,transport) VALUES (1,?,?,'desk_phone',?,'x','active','transport-udp')")
           .run(e.run('1002','Theo').lastInsertRowid, 'udp phone', 'acme-1002');`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: ownDb }, stdio: 'pipe' },
    );
  });

  after(() => fs.rmSync(ownDir, { recursive: true, force: true }));

  const run = (env = {}) => {
    try {
      return {
        code: 0,
        out: execFileSync('bash', [script, '--check'], {
          env: { ...process.env, DB_PATH: ownDb, CARRIER_SOURCES_FILE: '/nonexistent', PATH: process.env.PATH, ...env },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      };
    } catch (err) {
      return { code: err.status ?? 1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
    }
  };

  test('it is valid shell', () => {
    execFileSync('bash', ['-n', script], { stdio: 'ignore' });
  });

  test('an empty carrier list is refused, not applied', () => {
    // Closing the port with nothing allowed through is a switch with no
    // carrier, which is the outage this is supposed to prevent.
    const r = run({ CARRIER_SIP_SOURCES: '' });
    assert.equal(r.code, 1);
    assert.match(r.out, /no carrier sources/i);
  });

  test('a handset still on 5060 stops it', () => {
    // Those register from arbitrary addresses -- home broadband, a hotel, a
    // phone on 4G -- so closing the port locks the customer out of their own
    // phones, one at a time as each registration expires.
    const r = run({ CARRIER_SIP_SOURCES: '192.0.2.0/24' });
    assert.equal(r.code, 1);
    assert.match(r.out, /plaintext transport/i);
  });

  test('a source that resolves to nothing is refused', () => {
    // A typo in a hostname would otherwise become an empty rule set, which
    // fails the same way as case one and is harder to see.
    const r = run({ CARRIER_SIP_SOURCES: 'no-such-host.invalid' });
    assert.equal(r.code, 1);
    assert.match(r.out, /did not resolve/i);
  });
});
