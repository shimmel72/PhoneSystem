import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sameNumbers, slugOf } from './helpers/same-numbers.js';
import { AMI_SECRET, NO_SWITCH, startSwitch, until } from './helpers/real-switch.js';

/**
 * What the wallboard says about people who cannot be rung, and whether the
 * two places that say "calls today" agree.
 *
 * Somebody whose line or login was switched off is left out of the switch's
 * queue, so the wallboard heard nothing about them, and it took hearing
 * nothing for being free.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallboard-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.RECORDINGS_DIR = path.join(dir, 'recordings');
for (const name of ['AMI_HOST', 'ASTERISK_ETC', 'ASTERISK_DRIVER']) delete process.env[name];

const T = 11;
let db;
let queue;
let live;
let render;
let stop = () => {};

before(async () => {
  let migrate;
  ({ db, migrate } = await import('../src/db/index.js'));
  migrate();
  const ids = sameNumbers(db, { accounts: [T] })[T];
  render = { ...(await import('../src/services/asterisk.js')), ...(await import('../src/services/queue-config.js')) };
  live = await import('../src/services/queue-live.js');
  const member = db.prepare('INSERT INTO queue_members (queue_id, extension_id) VALUES (?, ?)');
  // 1003 has a phone, and a login that is switched off. 1008's phone never
  // registers. 1012 has no phone. 1013 is switched off.
  for (const n of [1003, 1008, 1012, 1013]) member.run(ids.queue, ids.line[n]);
  db.prepare("UPDATE users SET status = 'disabled' WHERE email LIKE 'person1003@%'").run();
  queue = db.prepare('SELECT * FROM queues WHERE id = ?').get(ids.queue);
});
after(async () => {
  await stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

const board = () => live.wallboard({ user: { id: 0, role: 'customer_admin', tenant_id: T } }, queue);
const agent = (b, n) => b.agents.find((a) => a.number === String(n));

describe('people a queue cannot ring', () => {
  test('are not available, and it says why', async () => {
    const b = await board();
    assert.equal(b.live, true);
    assert.equal(agent(b, 1001).state, 'available');
    for (const [n, why] of [[1003, /login is switched off/], [1012, /no phone in service/], [1013, /extension is switched off/]]) {
      assert.equal(agent(b, n).state, 'unreachable', n);
      assert.match(agent(b, n).state_note, why);
    }
    assert.equal(b.counts.available + b.counts.unreachable, b.agents.length);
  });

  test('the list of queues counts the same people', async () => {
    const { readiness } = await import('../src/services/queues.js');
    assert.equal(readiness(queue.id).unreachable, 3);
  });

  test('not in the switch’s queue at all is not the same as free', () => {
    assert.equal(live.agentState([], { paused: 0 }).state, 'unreachable');
    assert.equal(live.agentState([], { paused: 1 }).state, 'paused');
    assert.equal(live.agentState([{ Status: '1' }], {}).state, 'available');
    assert.equal(live.agentState([{ Status: '5' }], {}).state, 'unreachable');
  });
});

describe('calls today', () => {
  test('is one number, from midnight where the account is', async () => {
    const zone = 'America/Los_Angeles';
    db.prepare('UPDATE tenants SET timezone = ? WHERE id = ?').run(zone, T);
    const midnight = live.startOfToday(zone);
    const add = db.prepare("INSERT INTO queue_calls (tenant_id, queue_id, uniqueid, entered_at, outcome) VALUES (?, ?, ?, datetime(?, ?), ?)");
    let n = 0;
    const call = (when, outcome) => add.run(T, queue.id, `u.${++n}`, midnight, when, outcome);
    call('+0 seconds', 'answered');
    call('+0 seconds', 'abandoned');
    call('+0 seconds', 'waiting');
    // Yesterday, and within the last twenty-four hours.
    call('-1 minutes', 'answered');
    assert.equal(live.offeredToday(queue.id, zone), 2);
    assert.equal((await board()).today.offered, 2);
    const route = fs.readFileSync(path.join(import.meta.dirname, '../src/routes/queues.js'), 'utf8');
    assert.match(route, /waiting_today: offeredToday\(/);
  });
});

describe('on a real switch', { skip: NO_SWITCH }, () => {
  test('one registered phone is one person available', async () => {
    const pbx = await startSwitch({
      dir: path.join(dir, 'pbx'),
      write: (put, { transport }) => {
        put('pjsip.conf', [transport, render.renderPjsipConf(T)].join('\n').replaceAll('transport-wss', 'transport-udp'));
        put('extensions.conf', [render.renderDialplan(T), render.renderOutbound(), render.renderFromPstn()].join('\n'));
        put('voicemail.conf', render.renderVoicemailConf());
        put('queues.conf', render.renderQueuesConf());
      },
    });
    stop = () => pbx.stop();
    const portal = new render.AmiDriver({ host: '127.0.0.1', port: pbx.amiPort, username: 'portal', password: AMI_SECRET });
    await portal.ready;
    try {
      await pbx.phone({ user: `${slugOf(T)}-p1002`, password: 'scratch-Secret-1', domain: `${slugOf(T)}.example.com` });
      const name = render.queueName(slugOf(T), queue.number);
      const state = async () => {
        const q = await portal.queueStatus(name);
        assert.equal(q.found, true);
        return Object.fromEntries(['1001', '1002', '1003', '1008', '1012', '1013'].map((n) => [n, live.agentState(q.members.filter((r) => String(r.Name ?? r.MemberName) === n), {}).state]));
      };
      const got = await until('the phone to show', async () => {
        const s = await state();
        return s['1002'] === 'available' && s;
      });
      assert.deepEqual(got, { 1001: 'unreachable', 1002: 'available', 1003: 'unreachable', 1008: 'unreachable', 1012: 'unreachable', 1013: 'unreachable' });
    } finally {
      portal.client.close();
    }
  });
});
