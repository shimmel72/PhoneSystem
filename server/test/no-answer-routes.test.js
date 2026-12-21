import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Where a caller goes when nobody answers, and what they hear when the
 * place chosen in the portal has since been deleted.
 *
 * The portal refuses to save a route to a thing that is not there; what it
 * cannot prevent is the thing being deleted afterwards. Every such case used
 * to end in Hangup() with a warning in the log and nothing said to the
 * caller -- who had just waited out a queue or a ring group, and to whom
 * silence reads as their own phone failing. The rule now is the one a broken
 * menu option already followed: say the not-in-service prompt, then hang up.
 */

let dir;
let db;
let render;

const ctx = (plan, name) => {
  const at = plan.indexOf(`[${name}]`);
  if (at < 0) return '';
  const end = plan.indexOf('\n[', at + 1);
  return plan.slice(at, end < 0 ? undefined : end);
};
const block = (plan, number, what) => {
  const at = plan.indexOf(`exten => ${number},1,NoOp(${what}`);
  if (at < 0) return '';
  const end = plan.indexOf('\nexten => ', at + 1);
  return plan.slice(at, end < 0 ? undefined : end);
};

describe('no answer lands where the portal said, or says why it cannot', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'noanswer-'));
    process.env.DB_PATH = path.join(dir, 'd.db');
    process.env.VOICEMAIL_DIR = path.join(dir, 'spool');
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    ({ renderDialplan: render } = await import('../src/services/asterisk.js'));

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
    db.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')",
    ).run();
    db.prepare(
      "INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (1,1,'1001','Line 1001')",
    ).run();
    db.prepare(
      `INSERT INTO devices (tenant_id,extension_id,label,sip_username,sip_password,status)
       VALUES (1,1,'Desk','acme-1001','x','active')`,
    ).run();
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const queue = (id, number, overflowType, overflowId) => {
    db.prepare(
      `INSERT OR REPLACE INTO queues (id,tenant_id,name,number,overflow_type,overflow_id)
       VALUES (?,1,?,?,?,?)`,
    ).run(id, `Queue ${number}`, number, overflowType, overflowId);
  };

  test('a queue overflows to the extension chosen in the portal', () => {
    queue(1, '800', 'extension', 1);
    const b = block(render(1), '800', 'Queue');
    assert.match(b, /Queue\(acme-800,/);
    assert.match(b, /did not answer[^\n]*\n same => n,UserEvent\(QueueResult,[^\n]*\n same => n,Goto\(tenant-1,1001,1\)/);
    assert.doesNotMatch(b, /ss-noservice/);
  });

  test('a queue whose overflow target was deleted tells the caller before hanging up', () => {
    // The row is gone; the queue still names it. The caller has just waited
    // out the queue, and used to be hung up on without a word.
    queue(2, '801', 'extension', 999999);
    const b = block(render(1), '801', 'Queue');
    assert.match(b, /NoOp\(WARNING queue 801 overflows to a extension that no longer exists\)\n same => n,Playback\(ss-noservice\)\n same => n,Hangup\(\)/);
    assert.doesNotMatch(b, /Goto\(tenant-1,/);
  });

  test('a queue with no overflow at all says goodbye rather than dropping the call', () => {
    queue(3, '802', 'extension', null);
    const b = block(render(1), '802', 'Queue');
    assert.match(b, /WARNING no overflow set for queue 802[^\n]*\n same => n,Playback\(vm-goodbye\)\n same => n,Hangup\(\)/);
  });
});
