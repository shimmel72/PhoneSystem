import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { applyConfiguration, GRACEFUL_RELOADS } from '../src/services/apply-config.js';

/**
 * "Apply changes to the switch", for whoever just made the change.
 *
 * Two ways it can happen, and the answer has to say which. Through the sync
 * -- a request in the spool, the root unit writes the files and reloads what
 * changed, a result comes back -- or, when nothing answers, a graceful reload
 * over AMI of the files the timer last wrote, which is an older answer and
 * is said to be.
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A stand-in for the sync unit: answers every request in the spool with `result`. */
function fakeSync(spool, result, { delayMs = 50 } = {}) {
  let stopped = false;
  const seen = [];
  (async () => {
    while (!stopped) {
      let names = [];
      try {
        names = fs.readdirSync(spool).filter((n) => n.endsWith('.req'));
      } catch {
        // Not made yet.
      }
      for (const name of names) {
        const file = path.join(spool, name);
        seen.push(fs.readFileSync(file, 'utf8'));
        fs.unlinkSync(file);
        await sleep(delayMs);
        const res = path.join(spool, name.replace(/\.req$/, '.res'));
        fs.writeFileSync(`${res}.tmp`, JSON.stringify(typeof result === 'function' ? result() : result));
        fs.renameSync(`${res}.tmp`, res);
      }
      await sleep(20);
    }
  })();
  return { seen, stop: () => { stopped = true; } };
}

const driver = () => {
  const calls = [];
  return {
    calls,
    async reload() {
      calls.push('reload');
      return {
        success: true,
        reloads: GRACEFUL_RELOADS.map((command) => ({ command, ok: true, detail: 'ok' })),
        message: `${GRACEFUL_RELOADS.length} modules reloaded gracefully`,
      };
    },
  };
};

describe('applying configuration', () => {
  let dir;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-'));
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('through the sync: one request in, one result out, and the result is what is reported', async () => {
    const spool = path.join(dir, 'spool-a');
    const sync = fakeSync(spool, {
      ok: true,
      wrote: 2,
      removed: 0,
      reloads: [
        { command: 'dialplan reload', ok: true, detail: 'Dialplan reloaded.' },
        { command: 'module reload res_pjsip.so', ok: true, detail: 'Module reloaded.' },
      ],
    });
    const d = driver();
    try {
      const out = await applyConfiguration({ driver: d, spool, timeoutMs: 5000, pollMs: 20 });
      assert.equal(out.via, 'sync');
      assert.equal(out.ok, true);
      assert.equal(out.written, 2);
      assert.equal(out.reloads.length, 2);
      assert.match(out.message, /2 file\(s\) written/);
      assert.match(out.message, /2 module reload\(s\)/);
      assert.match(out.message, /Calls in progress were not touched/);
      assert.deepEqual(sync.seen, ['apply\n'], 'the request says what it is and nothing else');
      assert.deepEqual(d.calls, [], 'the switch is not also reloaded over AMI');
      // Consumed both ways: nothing left for the next run to act on.
      assert.deepEqual(fs.readdirSync(spool), []);
      // And the spool is the portal's alone.
      assert.equal((fs.statSync(spool).mode & 0o777).toString(8), '700');
    } finally {
      sync.stop();
    }
  });

  test('a reload the switch refused is reported as a refusal, naming the module', async () => {
    const spool = path.join(dir, 'spool-b');
    // The sync's own verdict says ok -- it wrote what it meant to -- and one
    // reload in its list was refused. The refusal is what the person needs
    // to hear, whatever the sync's exit status said.
    const sync = fakeSync(spool, {
      ok: true,
      wrote: 1,
      removed: 0,
      reloads: [
        { command: 'dialplan reload', ok: true, detail: 'Dialplan reloaded.' },
        { command: 'module reload res_parking.so', ok: false, detail: "The module 'res_parking.so' reported a reload failure" },
      ],
    });
    try {
      const out = await applyConfiguration({ driver: driver(), spool, timeoutMs: 5000, pollMs: 20 });
      assert.equal(out.via, 'sync');
      assert.equal(out.ok, false);
      assert.match(out.message, /refused 1: module reload res_parking\.so -- .*reload failure/);
    } finally {
      sync.stop();
    }
  });

  test('with no spool to write to, the switch is reloaded gracefully and the answer says the files may be a minute old', async () => {
    const d = driver();
    const out = await applyConfiguration({ driver: d, spool: '/dev/null/apply', timeoutMs: 5000, pollMs: 20 });
    assert.equal(out.via, 'switch');
    assert.equal(out.ok, true);
    assert.deepEqual(d.calls, ['reload']);
    assert.equal(out.reloads.length, GRACEFUL_RELOADS.length);
    assert.match(out.message, /without dropping calls/);
    assert.match(out.message, /up to a minute ago/);
    assert.match(out.note, /phonesystem-apply\.path/);
  });

  test('when nobody answers, the request is taken back and the switch is reloaded instead', async () => {
    const spool = path.join(dir, 'spool-c');
    const d = driver();
    const started = Date.now();
    const out = await applyConfiguration({ driver: d, spool, timeoutMs: 300, pollMs: 20 });
    assert.ok(Date.now() - started >= 300, 'it waited for the sync');
    assert.equal(out.via, 'switch');
    assert.deepEqual(d.calls, ['reload']);
    // Nothing left behind for a sync that starts an hour later to force a
    // reload nobody is waiting for.
    assert.deepEqual(fs.readdirSync(spool), []);
  });

  test('a refused AMI reload is a failure, not a reload that "was issued"', async () => {
    const d = {
      async reload() {
        return {
          success: false,
          reloads: [{ command: 'dialplan reload', ok: false, detail: 'No such command' }],
          message: '1 reload(s) refused',
        };
      },
    };
    const out = await applyConfiguration({ driver: d, spool: '/dev/null/apply' });
    assert.equal(out.ok, false);
    assert.match(out.message, /refused 1 reload\(s\): dialplan reload -- No such command/);
  });

  test('the graceful set is one reload per generated file, and never a restart', () => {
    assert.deepEqual(GRACEFUL_RELOADS, [
      'dialplan reload',
      'module reload res_pjsip.so',
      'module reload features',
      'module reload app_voicemail.so',
      'module reload res_parking.so',
    ]);
    for (const c of GRACEFUL_RELOADS) assert.doesNotMatch(c, /restart|core reload/);
  });
});
