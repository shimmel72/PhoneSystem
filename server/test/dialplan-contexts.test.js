import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Which context each extension is written into.
 *
 * ---------------------------------------------------------------------------
 * The fault this is for
 *
 * renderDialplan builds a flat list of lines, so a `[context]` header emitted
 * halfway through captures every `exten =>` after it. Seven helper renderers
 * were called from the middle of the function and the last of them opened
 * `[hours-N]` -- so the inbound DID routing and all four outbound patterns,
 * pushed afterwards, were written into the office-hours context.
 *
 * What made it expensive is that nothing looked wrong. The file was generated,
 * current, owned correctly, included and loaded. `dialplan show` listed the
 * outbound patterns. The sync reported no changes; the doctor passed every
 * check it has. Internal extensions, feature codes and 911 all worked, because
 * they are written before the helpers run.
 *
 * Only two things failed, and both from the far side of the switch: every
 * outbound call was refused with 404 Not Found, and every inbound call to a
 * DID went nowhere -- from-pstn does `Goto(tenant-N,<did>,1)` and the DID was
 * no longer there.
 *
 * A reader cannot catch this. The renderers are hundreds of lines apart and
 * the header is inside the one that moved. So the file is parsed instead, and
 * every extension is checked against the context it is supposed to be in.
 * ---------------------------------------------------------------------------
 */

const ROOT = path.join(import.meta.dirname, '..');

let dir;
let render;

/** Every `exten =>` in the file, tagged with the context header above it. */
function extensionsByContext(text) {
  const found = [];
  let context = null;

  for (const line of text.split('\n')) {
    const header = /^\[([^\]]+)\]/.exec(line);
    if (header) {
      context = header[1];
      continue;
    }
    const exten = /^exten\s*=>\s*([^,]+),/.exec(line);
    if (exten) found.push({ context, exten: exten[1].trim() });
  }
  return found;
}

describe('where the dialplan puts each extension', () => {
  let placed;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dialplan-ctx-'));
    const dbPath = path.join(dir, 'test.db');

    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain)
                     VALUES (4,1,'Acme','acme','acme.example.com')\`).run();
         db.prepare(\`INSERT INTO extensions (id,tenant_id,number,display_name)
                     VALUES (1,4,'1001','Dana Reyes')\`).run();
         db.prepare(\`INSERT INTO devices (tenant_id,extension_id,label,kind,sip_username,
                                          sip_password,transport,status)
                     VALUES (4,1,'App','mobile','acme-app-x1','s3cret','transport-wss','active')\`).run();
         db.prepare(\`INSERT INTO dids (id,reseller_id,tenant_id,e164,label,status,
                                       destination_type,destination_id)
                     VALUES (1,1,4,'+12125550100','Main','active','extension',1)\`).run();`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );

    process.env.DB_PATH = dbPath;
    render = await import('../src/services/asterisk.js');
    placed = extensionsByContext(render.renderDialplan(4));
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const contextOf = (exten) => placed.find((p) => p.exten === exten)?.context;

  /**
   * The one that was broken. An endpoint carries `context=tenant-N`, so a
   * pattern anywhere else is a number the switch will not dial -- and answers
   * 404, which reads as a fault in whatever placed the call.
   */
  test('every outbound pattern is in the context endpoints dial from', () => {
    for (const pattern of ['_NXXNXXXXXX', '_1NXXNXXXXXX', '_011.', '_+.']) {
      assert.equal(contextOf(pattern), 'tenant-4', `${pattern} is in ${contextOf(pattern)}`);
    }
  });

  /** from-pstn sends inbound calls with `Goto(tenant-N,<did>,1)` and nothing else. */
  test('the inbound number is where from-pstn sends it', () => {
    assert.equal(contextOf('+12125550100'), 'tenant-4');
  });

  test('internal extensions and feature codes are there too', () => {
    for (const exten of ['1001', '*97', '911']) {
      assert.equal(contextOf(exten), 'tenant-4', `${exten} is in ${contextOf(exten)}`);
    }
  });

  /**
   * The general rule, rather than a list of the extensions that were broken
   * this time. A helper added tomorrow that opens a context in the middle
   * fails here whatever it happens to swallow.
   */
  test('nothing dialable ends up in a helper context', () => {
    const helpers = /^(hops|qos|qospre|hours|afterhours|screen|screenmatch|spam|spamlist|mobwake)-/;
    const stranded = placed.filter(
      (p) => helpers.test(p.context ?? '') && !['s', 'limit', 'match'].includes(p.exten),
    );
    assert.deepEqual(stranded, [], `stranded: ${JSON.stringify(stranded)}`);
  });

  /**
   * The tenant context written once and finished with, rather than reopened
   * around the helpers. Asterisk merges a repeated header, so this would work
   * either way -- but a file that is contiguous is one a person can check by
   * reading, which is how the fault above survived.
   */
  test('the tenant context is one block, not several', () => {
    const order = placed.map((p) => p.context);
    const first = order.indexOf('tenant-4');
    const last = order.lastIndexOf('tenant-4');
    assert.deepEqual(
      [...new Set(order.slice(first, last + 1))],
      ['tenant-4'],
      'something else is written between the tenant context and the end of it',
    );
  });
});
