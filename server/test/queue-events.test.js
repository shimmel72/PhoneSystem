import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Queues on the switch, and the record of what happened in them.
 *
 * Before this, a queue saved in the portal existed nowhere on a file-based
 * switch (there was no queues.conf and realtime is not in use), and nothing
 * but the demo seed ever wrote queue_calls -- so every report was empty and
 * every caller went to the overflow. These pin: the generated queue file, the
 * history written from app_queue's events (and written once however often an
 * event arrives), the agent keys naming the queue the switch actually has,
 * and supervisor monitoring confined to its own account.
 */

let db;
let render;
let qconf;
let events;
let queues;

const ctx = (conf, name) => {
  const at = conf.indexOf(`[${name}]`);
  if (at < 0) return '';
  const after = conf.indexOf('\n[', at + 1);
  return conf.slice(at, after < 0 ? undefined : after);
};

describe('queues on the switch and their history', () => {
  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qev-'));
    process.env.DB_PATH = path.join(dir, 'd.db');
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    render = (await import('../src/services/asterisk.js')).renderDialplan;
    qconf = await import('../src/services/queue-config.js');
    events = await import('../src/services/queue-events.js');
    queues = await import('../src/services/queues.js');

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
    db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
    db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (2,1,'Globex','globex','g.x')").run();
    db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,status) VALUES (3,1,'Gone','gone','x.x','cancelled')").run();
    db.prepare("INSERT INTO users (id,email,name,password_hash,role,tenant_id) VALUES (1,'a@a.x','Ann Admin','x','customer_admin',1)").run();
    db.prepare("INSERT INTO users (id,email,name,password_hash,role,tenant_id) VALUES (2,'u@a.x','Uma User','x','customer_user',1)").run();
    db.prepare("INSERT INTO users (id,email,name,password_hash,role,tenant_id) VALUES (3,'g@g.x','Gil Globex','x','customer_admin',2)").run();
    const ext = db.prepare('INSERT INTO extensions (id,tenant_id,number,display_name,user_id) VALUES (?,?,?,?,?)');
    ext.run(11, 1, '1001', 'Ann', 1);
    ext.run(12, 1, '1002', 'Uma', 2);
    ext.run(21, 2, '1001', 'Gil', 3);
    ext.run(31, 3, '1001', 'Gone', null);
    const dev = db.prepare("INSERT INTO devices (tenant_id,extension_id,label,sip_username,sip_password,status) VALUES (?,?,?,?,'p','active')");
    dev.run(1, 11, 'Desk', 'acme-1001');
    dev.run(1, 12, 'Desk', 'acme-1002');
    dev.run(1, 12, 'Soft', 'acme-1002-soft');
    dev.run(2, 21, 'Desk', 'globex-1001');
    dev.run(3, 31, 'Desk', 'gone-1001');
    const q = db.prepare('INSERT INTO queues (id,tenant_id,name,number,max_wait,status) VALUES (?,?,?,?,?,?)');
    q.run(1, 1, 'Sales', '700', 300, 'active');
    q.run(2, 2, 'Sales', '700', 300, 'active');
    q.run(3, 1, 'Closed', '701', 300, 'disabled');
    q.run(4, 3, 'Old', '700', 300, 'active');
    const m = db.prepare('INSERT INTO queue_members (queue_id, extension_id, penalty, paused) VALUES (?,?,?,?)');
    m.run(1, 11, 0, 0);
    m.run(1, 12, 1, 1);
    m.run(2, 21, 0, 0);
    m.run(4, 31, 0, 0);
  });

  test('queues.conf names each account\'s queues and agents, one member per phone that rings', () => {
    const conf = qconf.renderQueuesConf();
    const acme = ctx(conf, 'acme-700');
    assert.match(acme, /^member => PJSIP\/acme-1001,0,1001,hint:1001@tenant-1,,,no$/m);
    // Both of Uma's phones, at her penalty, starting paused as the portal has her.
    assert.match(acme, /^member => PJSIP\/acme-1002,1,1002,hint:1002@tenant-1,,,yes$/m);
    // One person, however many phones: every one of Uma's members watches her line's hint,
    // so a call on her desk phone makes her busy for the queue on the softphone too.
    assert.match(acme, /^member => PJSIP\/acme-1002-soft,1,1002,hint:1002@tenant-1,/m);
    assert.match(acme, /^member => PJSIP\/acme-1002-soft,1,1002,/m);
    assert.doesNotMatch(acme, /globex/);
    assert.match(ctx(conf, 'globex-700'), /member => PJSIP\/globex-1001,/);
    // A disabled queue and a cancelled account's queue are not on the switch.
    assert.equal(ctx(conf, 'acme-701'), '');
    assert.equal(ctx(conf, 'gone-700'), '');
  });

  test('a hostile value in a queue cannot become a second line of queues.conf', () => {
    db.prepare("UPDATE queues SET strategy = ?, music_class = ?, periodic_announce = ? WHERE id = 1")
      .run('ringall\nmember => PJSIP/globex-1001', 'jazz\n[globex-700]', 'x\nmember => PJSIP/globex-1001');
    const acme = ctx(qconf.renderQueuesConf(), 'acme-700');
    assert.doesNotMatch(acme, /globex/);
    assert.match(acme, /^strategy = leastrecent$/m);
    assert.match(acme, /^musicclass = default$/m);
    db.prepare("UPDATE queues SET strategy = 'leastrecent', music_class = 'default', periodic_announce = '' WHERE id = 1").run();
  });

  test('only a queues.conf the portal wrote, or the stock sample, is replaced', () => {
    assert.equal(qconf.mayReplaceQueuesConf(null), true);
    assert.equal(qconf.mayReplaceQueuesConf(qconf.renderQueuesConf()), true);
    assert.equal(qconf.mayReplaceQueuesConf('[general]\npersistentmembers = yes\n;[sales]\n;member => x\n'), true);
    assert.equal(qconf.mayReplaceQueuesConf('[general]\n[myqueue]\nmember => PJSIP/x\n'), false);
    assert.equal(qconf.mayReplaceQueuesConf('[general]\n#include queues-custom.conf\n'), false);
  });

  test('a caller who joins, is answered and finishes is one answered row, however often the events arrive', () => {
    const join = { Event: 'QueueCallerJoin', Queue: 'acme-700', Uniqueid: '1700000000.1', CallerIDNum: '+12125550100', CallerIDName: 'Pat', Position: '1' };
    events.recordQueueEvent(join);
    events.recordQueueEvent(join);
    let rows = db.prepare("SELECT * FROM queue_calls WHERE uniqueid = '1700000000.1'").all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, 'waiting');
    assert.equal(rows[0].tenant_id, 1);

    const connect = { Event: 'AgentConnect', Queue: 'acme-700', Uniqueid: '1700000000.1', Interface: 'PJSIP/acme-1002-soft', MemberName: '1002', HoldTime: '14', RingTime: '3' };
    events.recordQueueEvent(connect);
    events.recordQueueEvent({ Event: 'AgentComplete', Queue: 'acme-700', Uniqueid: '1700000000.1', Interface: 'PJSIP/acme-1002-soft', MemberName: '1002', HoldTime: '14', TalkTime: '95' });
    // Seen again: changes nothing. (A join after the visit has ended is a
    // caller coming back -- see the next test -- and AMI does not replay old
    // events after a reconnect; the switch is asked who is waiting instead.)
    events.recordQueueEvent(connect);
    events.recordQueueEvent({ Event: 'AgentComplete', Queue: 'acme-700', Uniqueid: '1700000000.1', Interface: 'PJSIP/acme-1002-soft', MemberName: '1002', HoldTime: '14', TalkTime: '95' });
    rows = db.prepare("SELECT * FROM queue_calls WHERE uniqueid = '1700000000.1'").all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, 'answered');
    assert.equal(rows[0].wait_seconds, 14);
    assert.equal(rows[0].talk_seconds, 95);
    assert.equal(rows[0].extension_id, 12);
    assert.equal(rows[0].agent_number, '1002');
  });

  test('a caller who comes back into the same queue is a second visit, counted on its own', () => {
    const id = '1700000000.9';
    events.recordQueueEvent({ Event: 'QueueCallerJoin', Queue: 'acme-700', Uniqueid: id });
    events.recordQueueEvent({ Event: 'UserEvent', UserEvent: 'QueueResult', QTenant: '1', QQueue: '1', QId: id, QStatus: 'TIMEOUT' });
    events.recordQueueEvent({ Event: 'QueueCallerJoin', Queue: 'acme-700', Uniqueid: id });
    events.recordQueueEvent({ Event: 'QueueCallerJoin', Queue: 'acme-700', Uniqueid: id });
    events.recordQueueEvent({ Event: 'AgentConnect', Queue: 'acme-700', Uniqueid: id, Interface: 'PJSIP/acme-1001', MemberName: '1001', HoldTime: '5' });
    events.recordQueueEvent({ Event: 'AgentComplete', Queue: 'acme-700', Uniqueid: id, Interface: 'PJSIP/acme-1001', MemberName: '1001', HoldTime: '5', TalkTime: '30' });
    const rows = db.prepare('SELECT outcome, talk_seconds FROM queue_calls WHERE uniqueid = ? ORDER BY id').all(id);
    assert.deepEqual(rows.map((r) => r.outcome), ['timeout', 'answered']);
    assert.equal(rows[1].talk_seconds, 30);
    db.prepare('DELETE FROM queue_calls WHERE uniqueid = ?').run(id);
  });

  test('a caller who gives up is abandoned, and a late abandon does not rewrite an answered call', () => {
    events.recordQueueEvent({ Event: 'QueueCallerJoin', Queue: 'acme-700', Uniqueid: '1700000000.2', CallerIDNum: '<unknown>', Position: '2' });
    events.recordQueueEvent({ Event: 'QueueCallerAbandon', Queue: 'acme-700', Uniqueid: '1700000000.2', HoldTime: '40' });
    const row = db.prepare("SELECT * FROM queue_calls WHERE uniqueid = '1700000000.2'").get();
    assert.equal(row.outcome, 'abandoned');
    assert.equal(row.wait_seconds, 40);
    assert.equal(row.caller_num, '');
    events.recordQueueEvent({ Event: 'QueueCallerAbandon', Queue: 'acme-700', Uniqueid: '1700000000.1', HoldTime: '99' });
    assert.equal(db.prepare("SELECT outcome FROM queue_calls WHERE uniqueid = '1700000000.1'").get().outcome, 'answered');
  });

  test('a caller turned away at the door is still counted, from the dialplan\'s QueueResult', () => {
    events.recordQueueEvent({ Event: 'UserEvent', UserEvent: 'QueueResult', QTenant: '1', QQueue: '1', QId: '1700000000.3', QStatus: 'FULL', QNum: '2125550199' });
    const row = db.prepare("SELECT * FROM queue_calls WHERE uniqueid = '1700000000.3'").get();
    assert.equal(row.outcome, 'full');
    assert.equal(row.caller_num, '2125550199');
    // A timeout settles a waiting caller.
    events.recordQueueEvent({ Event: 'QueueCallerJoin', Queue: 'acme-700', Uniqueid: '1700000000.4' });
    events.recordQueueEvent({ Event: 'UserEvent', UserEvent: 'QueueResult', QTenant: '1', QQueue: '1', QId: '1700000000.4', QStatus: 'TIMEOUT' });
    assert.equal(db.prepare("SELECT outcome FROM queue_calls WHERE uniqueid = '1700000000.4'").get().outcome, 'timeout');
  });

  test('an event cannot write into another account\'s queue or name another account\'s phone', () => {
    // Tenant 2's QueueResult naming tenant 1's queue id: ignored.
    events.recordQueueEvent({ Event: 'UserEvent', UserEvent: 'QueueResult', QTenant: '2', QQueue: '1', QId: 'x.1', QStatus: 'FULL' });
    assert.equal(db.prepare("SELECT count(*) AS n FROM queue_calls WHERE uniqueid = 'x.1'").get().n, 0);
    // A globex phone answering in acme's queue is not attributed to anybody.
    assert.equal(events.agentLine(1, 'PJSIP/globex-1001', 'zzz'), null);
    assert.equal(events.agentLine(1, 'PJSIP/acme-1001', '').id, 11);
  });

  test('a pause on the switch is mirrored onto the agent in the portal', () => {
    events.recordQueueEvent({ Event: 'QueueMemberPause', Queue: 'acme-700', Interface: 'PJSIP/acme-1001', MemberName: '1001', Paused: '1', PausedReason: 'break' });
    let m = db.prepare('SELECT * FROM queue_members WHERE queue_id = 1 AND extension_id = 11').get();
    assert.equal(m.paused, 1);
    assert.equal(m.paused_reason, 'break');
    assert.ok(m.paused_at);
    events.recordQueueEvent({ Event: 'QueueMemberPause', Queue: 'acme-700', Interface: 'PJSIP/acme-1001', MemberName: '1001', Paused: '0' });
    m = db.prepare('SELECT * FROM queue_members WHERE queue_id = 1 AND extension_id = 11').get();
    assert.equal(m.paused, 0);
    assert.equal(m.paused_at, null);
  });

  test('the reports leave out callers still waiting and calls whose ending was never heard', () => {
    events.recordQueueEvent({ Event: 'QueueCallerJoin', Queue: 'acme-700', Uniqueid: '1700000000.5' });
    const s = queues.stats(1, { days: 1 });
    // .1 answered, .2 abandoned, .3 full, .4 timeout; .5 still waiting.
    assert.equal(s.offered, 4);
    assert.equal(s.answered, 1);
    assert.equal(s.abandoned, 1);
    // An old caller nobody heard the end of is settled, and still left out.
    db.prepare("UPDATE queue_calls SET entered_at = datetime('now','-2 days') WHERE uniqueid = '1700000000.5'").run();
    assert.equal(events.settleStaleQueueCalls(), 1);
    assert.equal(db.prepare("SELECT outcome FROM queue_calls WHERE uniqueid = '1700000000.5'").get().outcome, 'unknown');
    assert.equal(queues.stats(1, { days: 7 }).offered, 4);
  });

  test('the agent keys and the portal buttons name the queue the switch has', () => {
    const conf = render(1);
    assert.match(conf, /PauseQueueMember\(acme-700,PJSIP\/acme-1001,,logged-out\)/);
    assert.match(conf, /QUEUE_MEMBER\(acme-700,paused,PJSIP\/acme-1001\)/);
    assert.doesNotMatch(conf, /PauseQueueMember\(700,/);
    const qctl = ctx(conf, 'qctl-1');
    assert.match(qctl, /^exten => o700\*1001,1,/m);
    assert.match(qctl, /^exten => p700\*1001,1,/m);
    assert.match(qctl, /^exten => u700\*1001,1,/m);
    assert.match(qctl, /PauseQueueMember\(acme-700,PJSIP\/acme-1002-soft,,break\)/);
    assert.doesNotMatch(qctl, /globex/);
    // The break key, which remembers which queues it paused so that ending
    // the break does not log somebody back into a queue they had left.
    assert.match(conf, /^exten => \*46\*1001,1,/m);
    assert.match(conf, /Set\(DB\(qbreak\/1\/1001\/700\)=1\)/);
    assert.match(conf, /GotoIf\(\$\["\$\{DB\(qbreak\/1\/1001\/700\)\}" != "1"\]\?next700\)/);
    // And the report hears why Queue() came back.
    assert.match(conf, /UserEvent\(QueueResult,QTenant: 1,QQueue: 1,QId: \$\{UNIQUEID\},QStatus: \$\{QUEUESTATUS\}/);
  });

  test('supervisor monitoring is not on the switch until the account switches it on', () => {
    const off = render(1);
    assert.equal(ctx(off, 'spy-1'), '');
    assert.doesNotMatch(off, /\*51X/);

    db.prepare('UPDATE tenants SET monitoring_enabled = 1 WHERE id = 1').run();
    const on = render(1);
    const spy = ctx(on, 'spy-1');
    const auth = ctx(on, 'spyauth-1');
    // Ann is an administrator: her phone may. Uma is not, until she is a supervisor.
    assert.match(auth, /"acme-1001"/);
    assert.doesNotMatch(auth, /acme-1002/);
    // ChanSpy is given one exact channel of this account's own phones.
    assert.match(spy, /CHANNELS\(\^PJSIP\/acme-1002-soft-\[0-9a-f\]\{8\}\$\)/);
    assert.match(spy, /ChanSpy\(\$\{SPYCHAN\},qESbw\)/);
    assert.match(spy, /ChanSpy\(\$\{SPYCHAN\},qESbB\)/);
    // Never an emergency call: checked before every ChanSpy.
    const lines = spy.split('\n');
    lines.forEach((l, i) => {
      if (/ChanSpy\(/.test(l)) assert.match(lines[i - 1], /IMPORT\(\$\{SPYCHAN\},EXTEN\).*emerg\)$/);
    });
    assert.doesNotMatch(spy, /globex/);
    assert.doesNotMatch(spy, /,e\(/, 'enforced mode cuts names at the first hyphen and must not be used');
    assert.match(on, /^exten => _\*51X\.,1,/m);
    assert.match(on, /Gosub\(spyauth-1,s,1\)/);

    db.prepare('UPDATE users SET can_monitor = 1 WHERE id = 2').run();
    assert.match(ctx(render(1), 'spyauth-1'), /"acme-1002-soft"/);
    // Another account's file is untouched by any of it.
    assert.equal(ctx(render(2), 'spy-2'), '');
    db.prepare('UPDATE tenants SET monitoring_enabled = 0 WHERE id = 1').run();
    db.prepare('UPDATE users SET can_monitor = 0 WHERE id = 2').run();
  });

  test('911 is still the first thing in the account\'s context', () => {
    const conf = render(1);
    const first = conf.indexOf('exten => 911,');
    assert.ok(first > 0);
    assert.ok(first < conf.indexOf('exten => *46,'));
    assert.ok(first < conf.indexOf('exten => 700,'));
  });
});
