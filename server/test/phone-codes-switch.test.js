import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sameNumbers, slugOf } from './helpers/same-numbers.js';
import { AMI_SECRET, NO_SWITCH, startSwitch, until } from './helpers/real-switch.js';

/**
 * The codes a person dials on their phone, dialled on a real switch with the
 * portal listening: what is changed, and what they are told.
 *
 * *72, *73, *78 and *79 said "activated" and changed nothing, on every phone
 * there is, for as long as the switch took the hyphen out of the phone's name
 * on its way to the portal. So each is dialled here, and both ends looked at.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-codes-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.RECORDINGS_DIR = path.join(dir, 'recordings');
process.env.VOICEMAIL_DIR = path.join(dir, 'spool', 'voicemail');
for (const name of ['AMI_HOST', 'OUTBOUND_DIAL_FORMAT', 'ASTERISK_ETC']) delete process.env[name];

const { db, migrate } = await import('../src/db/index.js');
const { AmiDriver, renderDialplan, renderFromPstn, renderOutbound, renderPjsipConf, renderTrunks, renderVoicemailConf } = await import('../src/services/asterisk.js');
const { renderQueuesConf } = await import('../src/services/queue-config.js');
const { STAR_CODES } = await import('../src/services/forward-dialplan.js');

migrate();
const ACCOUNTS = [1, 11];
sameNumbers(db, { accounts: ACCOUNTS });
const T = 11;
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const line = (number, t = T) => db.prepare('SELECT * FROM extensions WHERE tenant_id = ? AND number = ?').get(t, number);
const logged = (action, t = T) => db.prepare('SELECT * FROM audit_log WHERE tenant_id = ? AND action = ? ORDER BY id').all(t, action);

describe('the forwarding and do-not-disturb codes as they are written', () => {
  test('nothing says it worked before the portal has said so', () => {
    const plan = renderDialplan(T);
    for (const c of STAR_CODES) {
      const block = plan.split(`exten => ${c.pattern ? `_${c.code}X.` : c.code},1,`)[1].split('\nexten =>')[0].split('\n');
      const at = (part) => block.findIndex((l) => l.includes(part));
      assert.ok(at('UserEvent(FeatureCode,') > 0);
      assert.ok(at('UserEvent(FeatureCode,') < at('n(wait),Wait('));
      assert.equal(block.filter((l) => l.includes(`Playback(${c.reply})`)).length, 1);
      // The one road to it is the answer with this call's own id in it.
      assert.match(block[at(`Playback(${c.reply})`) - 1], /n\(done\)/);
      assert.deepEqual(block.filter((l) => /done\)$/.test(l)), [' same => n,GotoIf($["${FC_SAID}" = "ok.${FC_ID}"]?done)']);
    }
  });
});

describe('on a real switch', { skip: NO_SWITCH }, () => {
  let pbx;
  let portal;
  const listen = async () => {
    portal = new AmiDriver({ host: '127.0.0.1', port: pbx.amiPort, username: 'portal', password: AMI_SECRET });
    await portal.ready;
    await until('the portal to connect', () => portal.connected);
  };

  before(async () => {
    pbx = await startSwitch({
      dir,
      write: (put, { transport }) => {
        put('pjsip.conf', [transport, ...ACCOUNTS.map((t) => renderPjsipConf(t)), renderTrunks().replaceAll('carrier.invalid', '127.0.0.99')].join('\n').replaceAll('transport-wss', 'transport-udp'));
        put('extensions.conf', [...ACCOUNTS.map((t) => renderDialplan(t)), renderOutbound(), renderFromPstn()].join('\n'));
        put('voicemail.conf', renderVoicemailConf());
        put('queues.conf', renderQueuesConf());
      },
    });
    await listen();
  });
  after(async () => {
    portal?.client.close();
    await pbx?.stop();
  });

  /** Dials it on line 1002's phone and waits to be hung up on. What was played, in order. */
  const dial = async (code, { who = 'p1002', t = T } = {}) => {
    const from = pbx.log().length;
    const phone = await pbx.phone({ user: `${slugOf(t)}-${who}`, password: 'scratch-Secret-1', domain: `${slugOf(t)}.example.com` });
    const { call } = await phone.dial(code);
    if (call) await until(`${code} to end`, () => call.ended, 25_000);
    return [...pbx.log().slice(from).matchAll(/Playing '([^'.]+)/g)].map((m) => m[1]);
  };

  test('each changes the line of the phone it was dialled on, and then says so', async () => {
    assert.deepEqual(await dial('*722125550177'), ['call-fwd-unconditional', 'activated']);
    assert.equal(line('1002').call_forward, '+12125550177');
    assert.deepEqual(await dial('*73'), ['call-fwd-unconditional', 'de-activated']);
    assert.equal(line('1002').call_forward, '');
    assert.deepEqual(await dial('*78'), ['do-not-disturb', 'activated']);
    assert.equal(line('1002').dnd, 1);
    assert.deepEqual(await dial('*79'), ['do-not-disturb', 'de-activated']);
    assert.equal(line('1002').dnd, 0);
    assert.deepEqual([logged('extension.forward_set').length, logged('extension.dnd_on').length], [1, 1]);
    // The other account has a 1002 too.
    assert.deepEqual([line('1002', 1).call_forward, line('1002', 1).dnd, logged('extension.dnd_on', 1).length], ['', 0, 0]);
    // And nothing is left behind in the switch's database.
    assert.match(pbx.cli(`database show feature`), /^0 results found/m);
  });

  test('a number it may not forward to is refused aloud, and nothing is changed', async () => {
    // Jamaica, with international calling off.
    db.prepare('UPDATE tenants SET international_enabled = 0 WHERE id = ?').run(T);
    assert.deepEqual(await dial('*728765550177'), ['beeperr', 'privacy-incorrect']);
    assert.equal(line('1002').call_forward, '');
    assert.equal(logged('extension.forward_refused').length, 1);
  });

  test('an account that has just turned the codes off is told no', async () => {
    db.prepare('UPDATE tenants SET star_codes_enabled = 0 WHERE id = ?').run(T);
    try {
      assert.deepEqual(await dial('*78'), ['beeperr', 'im-sorry', 'feature-not-avail-line']);
      assert.equal(line('1002').dnd, 0);
    } finally {
      db.prepare('UPDATE tenants SET star_codes_enabled = 1 WHERE id = ?').run(T);
    }
  });

  test('with the portal not there, the caller hears that it did not work', async () => {
    portal.client.close();
    try {
      assert.deepEqual(await dial('*78'), ['beeperr', 'im-sorry', 'please-try-again']);
      assert.equal(line('1002').dnd, 0);
    } finally {
      await listen();
    }
    // Not taken for the answer to the next one, either way round.
    assert.deepEqual(await dial('*79'), ['do-not-disturb', 'de-activated']);
  });

  test('listening in by phone code is in the activity log, by the supervisor who did it', async () => {
    // 1001 is the supervisor's line; nobody is on a call, so it ends at once.
    db.prepare("UPDATE users SET role = 'customer_admin' WHERE id = ?").run(line('1001').user_id);
    await dial('*511002', { who: 'p1001' });
    await until('the entry', () => logged('queue.monitoring_started').length === 1);
    const entry = logged('queue.monitoring_started')[0];
    assert.deepEqual([JSON.parse(entry.detail).from, JSON.parse(entry.detail).mode, entry.entity_id], ['1001', 'listen', '1002']);
    assert.equal(logged('queue.monitoring_started', 1).length, 0);
  });

  test('the break and queue keys say what the queue says', async () => {
    const plan = renderDialplan(T);
    assert.match(plan, /exten => \*46\*1001,/);
    assert.deepEqual(await dial('*46', { who: 'p1001' }), ['agent-loggedoff']);
    assert.match(pbx.cli(`queue show ${slugOf(T)}-710`), /same-11-p1001.*paused/i);
    assert.deepEqual(await dial('*46', { who: 'p1001' }), ['agent-loginok']);
    assert.doesNotMatch(pbx.cli(`queue show ${slugOf(T)}-710`), /same-11-p1001.*paused:/i);
  });
});
