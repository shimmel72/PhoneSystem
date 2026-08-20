import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Who is allowed to transfer a call away.
 *
 * Asterisk's built-in blindxfer (#) and atxfer (*2) are live on any leg given
 * Dial()'s `T`, which lets the *calling* party transfer. Every extension was
 * dialled with `tT`, unconditionally -- so somebody who rang the company's
 * published number, reached any extension, and pressed # could send the call
 * anywhere in the world, out over the account's own trunk, presented as the
 * account and billed to it. No credential, no registration, nothing to guess.
 *
 * `t` stays: the person at the desk transferring a caller is the job.
 */
describe('who may transfer a call away', () => {
  let dir;
  let render;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xfer-'));
    process.env.DB_PATH = path.join(dir, 'd.db');
    const mod = await import('../src/db/index.js');
    mod.migrate();
    const db = mod.db;
    render = (await import('../src/services/asterisk.js')).renderDialplan;

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'NW','nw')").run();
    db.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')",
    ).run();
    const extId = db
      .prepare("INSERT INTO extensions (tenant_id,number,display_name) VALUES (1,'1001','Reception')")
      .run().lastInsertRowid;
    db.prepare(
      "INSERT INTO devices (tenant_id, extension_id, label, sip_username, sip_password, status) VALUES (1,?,'Desk','acme-1001','x','active')",
    ).run(extId);
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('an outside caller is not given the transfer key', () => {
    const conf = render(1);
    const dials = conf.split('\n').filter((l) => /Dial\(PJSIP\/acme-1001/.test(l));
    assert.ok(dials.length, 'the extension should be dialled somewhere');

    for (const line of dials) {
      // Either the options are inline or they come from DIALOPTS; both have to
      // make T conditional on the call not having come from outside.
      const opts = /Dial\([^,]*,\d+,(.*)\)/.exec(line)?.[1] ?? '';
      const source = opts.includes('${DIALOPTS}')
        ? conf.split('\n').find((l) => l.includes('Set(DIALOPTS='))
        : line;
      assert.match(
        source,
        /CALL_DIRECTION.*inbound.*\?t:tT/,
        `an inbound caller can transfer this call: ${line.trim()}`,
      );
      // And a bare tT must not survive anywhere on the dial.
      assert.doesNotMatch(source, /,tT\)/, `unconditional tT: ${source.trim()}`);
    }
  });

  test('the called party keeps the transfer key either way', () => {
    // Removing t as well would break the receptionist, which is the feature
    // this is protecting rather than removing.
    const conf = render(1);
    const set = conf.split('\n').find((l) => l.includes('Set(DIALOPTS='));
    const inline = conf.split('\n').find((l) => /Dial\(PJSIP\/acme-1001/.test(l));
    const source = set ?? inline;
    assert.match(source, /\?t:tT/, 'the called party must still be able to transfer');
  });
});
