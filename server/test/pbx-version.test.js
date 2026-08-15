import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';

import { AmiDriver, shortVersion } from '../src/services/asterisk.js';

/**
 * What the portal reports about the switch it is driving.
 *
 * The version was asked of the wrong AMI action. `CoreStatus` returns when
 * Asterisk started, when it last reloaded and how many calls are up -- and
 * nothing else. `AsteriskVersion` comes from `CoreSettings`, a different
 * action, so the portal read "unknown" on a switch that was answering
 * perfectly: indistinguishable, on screen, from one it could not reach.
 *
 * The fake below answers exactly what a real Asterisk 20.6 answered when
 * asked over AMI, field for field, including the Debian version string with
 * its punctuation -- because a version that survives the trip is the whole
 * point and a tidied-up fixture would not have caught this.
 */

const RESPONSES = {
  CoreStatus: [
    'Response: Success',
    'CoreStartupDate: 2026-08-15',
    'CoreStartupTime: 22:58:12',
    'CoreReloadDate: 2026-08-15',
    'CoreReloadTime: 23:01:44',
    'CoreCurrentCalls: 0',
  ],
  CoreSettings: [
    'Response: Success',
    'AMIversion: 9.0.0',
    'AsteriskVersion: 20.6.0~dfsg+~cs6.13.40431414-2build5',
    'SystemName: ',
    'CoreMaxCalls: 0',
    'CoreRealTimeEnabled: No',
    'CoreCDRenabled: Yes',
    'CoreHTTPenabled: No',
  ],
};

/** A switch that answers, on a port of its own. */
function fakeSwitch({ deny = [] } = {}) {
  const server = net.createServer((sock) => {
    sock.write('Asterisk Call Manager/9.0.0\r\n');
    let buf = '';
    sock.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\r\n\r\n')) !== -1) {
        const raw = buf.slice(0, i);
        buf = buf.slice(i + 4);
        const fields = Object.fromEntries(
          raw.split('\r\n').map((l) => {
            const at = l.indexOf(':');
            return [l.slice(0, at).trim(), l.slice(at + 1).trim()];
          }),
        );
        const id = fields.ActionID;
        const reply = (lines) => sock.write([...lines, `ActionID: ${id}`, '', ''].join('\r\n'));

        if (fields.Action === 'Login') {
          reply(['Response: Success', 'Message: Authentication accepted']);
        } else if (deny.includes(fields.Action)) {
          // Word for word what Asterisk sends a manager account that lacks
          // the read permission an action needs.
          reply(['Response: Error', 'Message: Permission denied']);
        } else if (fields.Action === 'CoreShowChannels') {
          sock.write(
            ['Response: Success', 'EventList: start', `ActionID: ${id}`, '', ''].join('\r\n') +
              ['Event: CoreShowChannelsComplete', `ActionID: ${id}`, 'ListItems: 0', '', ''].join('\r\n'),
          );
        } else if (RESPONSES[fields.Action]) {
          reply(RESPONSES[fields.Action]);
        } else {
          reply(['Response: Error', `Message: unknown action ${fields.Action}`]);
        }
      }
    });
  });
  return server;
}

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

const connected = async (driver) => {
  for (let i = 0; i < 100; i++) {
    if (driver.client.connected) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('the driver never connected to the fake switch');
};

describe('shortening the version for a badge', () => {
  test('a distribution packaging suffix goes, and only that', () => {
    // What Debian's Asterisk 20.6 actually calls itself. Accurate, useless at
    // a glance, and long enough to push the channel count off the end of the
    // banner it shares.
    assert.equal(shortVersion('20.6.0~dfsg+~cs6.13.40431414-2build5'), '20.6.0');
    assert.equal(shortVersion('18.20.0+deb12u1'), '18.20.0');
  });

  test('anything that is not packaging survives intact', () => {
    // The trim is worth having only while it cannot turn a version into
    // something that no longer says what is running. A certified build and a
    // source build are what they say they are.
    for (const v of ['20.7.0', 'certified/20.7-cert1', 'GIT-master-1a2b3c4', '22.0.0-rc1']) {
      assert.equal(shortVersion(v), v);
    }
  });

  test('nothing is reported as nothing, not as an empty badge', () => {
    assert.equal(shortVersion(null), null);
    assert.equal(shortVersion(''), null);
    // Not left as an empty string by the trim either.
    assert.equal(shortVersion('~weird'), '~weird');
  });
});

describe('what the portal reports about the switch', () => {
  let server;
  let driver;

  before(async () => {
    server = fakeSwitch();
    const port = await listen(server);
    driver = new AmiDriver({ host: '127.0.0.1', port, username: 'u', password: 'p' });
    await connected(driver);
  });

  after(() => {
    driver?.client.close();
    server?.close();
  });

  test('the version is read, and survives the trip intact', async () => {
    const s = await driver.status();
    assert.equal(s.connected, true);
    // Not shortened, not tidied. A version with a build suffix is the version.
    assert.equal(s.version, '20.6.0~dfsg+~cs6.13.40431414-2build5');
    assert.equal(s.version_error, null);
    assert.equal(s.ami_version, '9.0.0');
    // And a short form alongside it, for the dashboard banner -- the full
    // string is still what Settings shows.
    assert.equal(s.version_short, '20.6.0');
  });

  test('the switch settings the portal depends on are read', async () => {
    const s = await driver.status();
    // CDRs off means no call history and no invoice, however healthy every
    // other screen looks.
    assert.equal(s.cdr_enabled, true);
    // Realtime on means the switch reads config from somewhere other than
    // the files this portal generates.
    assert.equal(s.realtime_enabled, false);
  });

  test('uptime and the last reload come from the startup time', async () => {
    const s = await driver.status();
    assert.equal(s.started, '2026-08-15 22:58:12');
    // Reload is not startup: a switch up for a week that reloaded a minute
    // ago is the normal case, and conflating them hides whether the last
    // config push actually landed.
    assert.equal(s.reloaded, '2026-08-15 23:01:44');
    assert.ok(typeof s.uptime_seconds === 'number' || s.uptime_seconds === null);
  });

  test('the version is asked for once, not on every poll', async () => {
    // None of it can change without a restart, and a restart drops the
    // connection -- which is what clears the cache.
    let asked = 0;
    const spy = driver.client.action.bind(driver.client);
    driver.client.action = (fields, opts) => {
      if (fields.Action === 'CoreSettings') asked++;
      return spy(fields, opts);
    };
    await driver.status();
    await driver.status();
    await driver.status();
    driver.client.action = spy;
    assert.equal(asked, 0, 'the cached settings were re-fetched on every status poll');
  });
});

describe('a manager account that cannot read the version', () => {
  let server;
  let driver;

  before(async () => {
    server = fakeSwitch({ deny: ['CoreSettings'] });
    const port = await listen(server);
    driver = new AmiDriver({ host: '127.0.0.1', port, username: 'u', password: 'p' });
    await connected(driver);
  });

  after(() => {
    driver?.client.close();
    server?.close();
  });

  test('says what to grant, rather than reporting unknown', async () => {
    const s = await driver.status();
    // Still connected, still counting channels: a missing read permission
    // costs the version line and nothing else.
    assert.equal(s.connected, true);
    assert.equal(s.version, null);
    // The permission lives on the write= line, which reads like a mistake and
    // is not: AMI authorises actions against write= and uses read= only for
    // which events an account receives. Verified against Asterisk 20.6 --
    // read=system,reporting with write=call is refused; the reverse is not.
    // A remedy that names the wrong line is worse than none, because it gets
    // followed and then the thing still does not work.
    assert.match(s.version_error, /write= line/);
    assert.doesNotMatch(s.version_error, /read=/);
  });

  test('a permission granted later takes effect without a restart', async () => {
    // The failure is deliberately not cached. Somebody who fixes manager.conf
    // and reloads should see the version on the next look, not after
    // restarting the portal to clear a cached error.
    await driver.status();
    let asked = 0;
    const spy = driver.client.action.bind(driver.client);
    driver.client.action = (fields, opts) => {
      if (fields.Action === 'CoreSettings') asked++;
      return spy(fields, opts);
    };
    await driver.status();
    driver.client.action = spy;
    assert.equal(asked, 1, 'a refusal was cached, so granting the permission would look like nothing changed');
  });

  // Last, because it shuts the connection this block shares.
  test('closing really closes, rather than dialling back', async () => {
    // There were two close() methods on the client, and in JavaScript the
    // later definition silently replaces the earlier one. The one that ran
    // set reconnect=false and ended the socket -- but left `closed` false, so
    // a reconnect already scheduled fired anyway, called connect(), found
    // nothing marked as shut down, and re-opened a connection to the switch
    // that had just been closed. It also left `connected` reading true.
    const client = driver.client;
    client.close();
    assert.equal(client.closed, true);
    assert.equal(client.connected, false);
    assert.equal(client.timer, null);
    await assert.rejects(() => client.connect(), /shut down/);
  });
});
