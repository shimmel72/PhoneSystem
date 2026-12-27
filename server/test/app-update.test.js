import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { appUpdateConfig, createAppUpdates, MAX_APK_BYTES } from '../src/services/app-update.js';
import { fakeApk, fakeGitHub, sha256 } from './helpers/fake-github.js';

/**
 * The portal fetching builds of the app from a private repository's release,
 * so that phones can be offered them without a credential of their own.
 *
 * What has to hold, against a stand-in for GitHub:
 *
 *   the token goes to GitHub's API and nowhere else -- in particular not to
 *   the storage an asset download is redirected to.
 *
 *   nothing is offered that has not been checked byte for byte, and nothing
 *   half-downloaded is ever left in the directory.
 *
 *   once a build is held, nothing that goes wrong takes it away: a bad
 *   update.json, a wrong hash, a cut-off download, GitHub down, a restart.
 *
 *   an unchanged release costs one conditional request, and a failure is
 *   said once, not every poll.
 */

let gh;
let root;
let dirCount = 0;

const freshDir = () => {
  const dir = path.join(root, `updates-${++dirCount}`);
  return dir;
};

/** An instance against the stand-in, with what it logs kept. */
function updater(dir = freshDir(), env = {}) {
  const lines = { log: [], warn: [] };
  const config = appUpdateConfig({
    APP_UPDATE_GITHUB_REPO: 'acme/app',
    APP_UPDATE_GITHUB_TOKEN: 'test-token',
    APP_UPDATE_GITHUB_API_URL: gh.apiOrigin,
    APP_UPDATE_DIR: dir,
    ...env,
  });
  const u = createAppUpdates(config, {
    log: { log: (l) => lines.log.push(l), warn: (l) => lines.warn.push(l) },
  });
  return Object.assign(u, { dir, lines });
}

const files = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);
const apks = (dir) => files(dir).filter((n) => n.endsWith('.apk'));
const leftovers = (dir) => files(dir).filter((n) => n.startsWith('.'));
const stateOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'current.json'), 'utf8'));

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'app-update-'));
  gh = await fakeGitHub();
});
after(() => {
  gh.close();
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  gh.intercept(null);
  gh.redirect((id) => `${gh.storageOrigin}/blob/${id}?signature=abc`);
  gh.requests.api.length = 0;
  gh.requests.storage.length = 0;
});

describe('fetching a build from the release', () => {
  test('downloads it, checks it and offers it, sending the token to GitHub only', async () => {
    const apk = fakeApk('one');
    const { manifest, apkId } = gh.publish({ versionCode: 1000000001, apk, buildId: 'cacd3ad' });
    const u = updater();
    assert.deepEqual(u.status().reason, 'not_fetched_yet');

    await u.refresh();

    const { publishedAt, ...offered } = u.status();
    assert.deepEqual(offered, {
      available: true,
      versionCode: 1000000001,
      versionName: '1.2.0',
      buildId: 'cacd3ad',
      size: apk.length,
      sha256: sha256(apk),
      notes: 'Build 1000000001',
      minSdk: 24,
      download: '/api/mobile/app-update/apk?v=1000000001',
    });
    // When the APK was put on the release, as the release says.
    assert.match(publishedAt, /^2026-12-27T02:\d\d:00Z$/);
    assert.ok(gh.downloadsOf(apkId) === 1);

    // On disk: the record, and the file under its own name.
    assert.deepEqual(files(u.dir), [`1000000001-${manifest.sha256}.apk`, 'current.json']);
    assert.deepEqual(fs.readFileSync(path.join(u.dir, apks(u.dir)[0])), apk);
    const held = u.heldBuild();
    assert.equal(held.file, `1000000001-${manifest.sha256}.apk`);
    assert.equal(held.dir, u.dir);

    // The API was asked as GitHub documents it, with the token.
    const [lookup, ...assets] = gh.requests.api;
    assert.equal(lookup.url, '/repos/acme/app/releases/tags/apk-full-main');
    assert.equal(lookup.headers.authorization, 'Bearer test-token');
    assert.equal(lookup.headers.accept, 'application/vnd.github+json');
    assert.equal(lookup.headers['x-github-api-version'], '2022-11-28');
    assert.ok(lookup.headers['user-agent'], 'GitHub refuses a request with no User-Agent');
    assert.equal(assets.length, 2, 'update.json and the APK');
    for (const a of assets) {
      assert.match(a.url, /^\/repos\/acme\/app\/releases\/assets\/\d+$/);
      assert.equal(a.headers.accept, 'application/octet-stream');
      assert.equal(a.headers.authorization, 'Bearer test-token');
    }

    // And storage, on the other origin, never saw it.
    assert.equal(gh.requests.storage.length, 2);
    for (const s of gh.requests.storage) {
      assert.equal(s.headers.authorization, undefined, 'the token followed the redirect to storage');
      assert.equal(s.headers['x-github-api-version'], undefined);
    }
    assert.deepEqual(u.lines.warn, []);
    assert.match(u.lines.log.join('\n'), /now offering 1\.2\.0 \(1000000001, build cacd3ad\)/);
  });

  test('an unchanged release is one conditional request, and nothing is downloaded again', async () => {
    const { apkId, docId } = gh.publish({ versionCode: 1000000002, apk: fakeApk('two') });
    const u = updater();
    await u.refresh();
    const etagAsked = gh.requests.api.length;

    await u.refresh();
    await u.refresh();

    const again = gh.requests.api.slice(etagAsked);
    assert.equal(again.length, 2, 'only the release was asked for');
    for (const r of again) assert.match(r.headers['if-none-match'] ?? '', /^W\/"/);
    assert.equal(gh.downloadsOf(apkId), 1);
    assert.equal(gh.downloadsOf(docId), 1);
    assert.equal(u.status().versionCode, 1000000002);
  });

  test('a rebuilt release naming the version it holds reads update.json and downloads no APK', async () => {
    const apk = fakeApk('three');
    const first = gh.publish({ versionCode: 1000000003, apk });
    const u = updater();
    await u.refresh();

    // The same build put on the release again: new asset ids.
    const second = gh.publish({ versionCode: 1000000003, apk });
    await u.refresh();
    assert.equal(gh.downloadsOf(second.docId), 1, 'the new update.json was read');
    assert.equal(gh.downloadsOf(second.apkId), 0, 'an APK it already holds was downloaded again');
    assert.equal(gh.downloadsOf(first.apkId), 1);
    assert.deepEqual(u.lines.warn, []);
  });

  test('the same versionCode as a different file is kept out, and said once', async () => {
    const u = updater();
    gh.publish({ versionCode: 1000000004, apk: fakeApk('four') });
    await u.refresh();
    const impostor = gh.publish({ versionCode: 1000000004, apk: fakeApk('four, rebuilt') });
    await u.refresh();
    await u.refresh();

    assert.equal(gh.downloadsOf(impostor.apkId), 0);
    assert.equal(u.status().sha256, sha256(fakeApk('four')));
    assert.equal(u.lines.warn.length, 1);
    assert.match(u.lines.warn[0], /versionCode 1000000004 again, as a different file/);
  });

  test('a newer build replaces it, and the one before stays until the next', async () => {
    const u = updater();
    const v1 = gh.publish({ versionCode: 1000000011, apk: fakeApk('v1') });
    await u.refresh();
    const v2 = gh.publish({ versionCode: 1000000012, apk: fakeApk('v2') });
    await u.refresh();

    assert.equal(u.status().versionCode, 1000000012);
    assert.deepEqual(apks(u.dir), [`1000000011-${v1.manifest.sha256}.apk`, `1000000012-${v2.manifest.sha256}.apk`]);
    assert.equal(stateOf(u.dir).previous.versionCode, 1000000011);

    const v3 = gh.publish({ versionCode: 1000000013, apk: fakeApk('v3') });
    await u.refresh();
    assert.equal(u.status().versionCode, 1000000013);
    assert.deepEqual(apks(u.dir), [`1000000012-${v2.manifest.sha256}.apk`, `1000000013-${v3.manifest.sha256}.apk`]);
    assert.equal(stateOf(u.dir).current.versionCode, 1000000013);
    assert.equal(stateOf(u.dir).previous.versionCode, 1000000012);
    assert.deepEqual(leftovers(u.dir), []);
  });

  test('a release put back to an earlier build is followed: that is how a bad one is withdrawn', async () => {
    const u = updater();
    gh.publish({ versionCode: 1000000021, apk: fakeApk('good') });
    await u.refresh();
    gh.publish({ versionCode: 1000000022, apk: fakeApk('bad') });
    await u.refresh();
    gh.publish({ versionCode: 1000000021, apk: fakeApk('good') });
    await u.refresh();
    assert.equal(u.status().versionCode, 1000000021);
    assert.equal(apks(u.dir).length, 2);
  });
});

describe('what is refused', () => {
  test('a wrong SHA-256: nothing kept, and with nothing held the route says why', async () => {
    const u = updater();
    gh.publish({ versionCode: 1000000031, apk: fakeApk('x'), manifest: { sha256: 'a'.repeat(64) } });
    await u.refresh();

    const s = u.status();
    assert.equal(s.available, false);
    assert.equal(s.reason, 'fetch_failed');
    assert.match(s.detail, /does not match the SHA-256 in update\.json/);
    assert.doesNotMatch(s.detail, /acme\/app/, 'a phone is told the repository name');
    assert.equal(u.heldBuild(), null);
    assert.deepEqual(files(u.dir), [], 'something was left behind');
  });

  test('a wrong SHA-256 for a newer build leaves the held one offered', async () => {
    const u = updater();
    const good = gh.publish({ versionCode: 1000000032, apk: fakeApk('held') });
    await u.refresh();
    gh.publish({ versionCode: 1000000033, apk: fakeApk('tampered'), manifest: { sha256: sha256(fakeApk('other')) } });
    await u.refresh();
    await u.refresh();

    assert.equal(u.status().available, true);
    assert.equal(u.status().versionCode, 1000000032);
    assert.deepEqual(apks(u.dir), [`1000000032-${good.manifest.sha256}.apk`]);
    assert.deepEqual(leftovers(u.dir), []);
    assert.equal(u.lines.warn.length, 1, 'said on every poll');
    assert.match(u.lines.warn[0], /SHA-256.*Phones go on being offered 1\.2\.0 \(1000000032\)/);
  });

  for (const [serve, said] of [
    ['short', /arrived as \d+ bytes, and update\.json says \d+: the download was cut short/],
    ['cut', /download of .* was cut off part way/],
    ['long', /longer than update\.json says/],
  ]) {
    test(`a download that is ${serve === 'long' ? 'too long' : serve === 'cut' ? 'dropped part way' : 'cut short'} is not kept`, async () => {
      const u = updater();
      gh.publish({ versionCode: 1000000041, apk: fakeApk('held') });
      await u.refresh();
      gh.publish({ versionCode: 1000000042, apk: fakeApk(serve), serve });
      await u.refresh();

      assert.equal(u.status().versionCode, 1000000041);
      assert.equal(u.lines.warn.length, 1);
      assert.match(u.lines.warn[0], said);
      assert.equal(apks(u.dir).length, 1);
      assert.deepEqual(leftovers(u.dir), [], 'a partial file was left');
    });
  }

  test('an update.json that is not usable is refused, each for its own reason, and the build held stays', async () => {
    const u = updater();
    gh.publish({ versionCode: 1000000051, apk: fakeApk('held') });
    await u.refresh();
    const apk = fakeApk('next');

    // In an order where no two in a row fail for the same reason: the same
    // reason twice running is, rightly, said only once.
    for (const [change, said] of [
      [{ manifestText: '{not json' }, /it is not JSON/],
      [{ manifestText: '[1,2]' }, /not a JSON object/],
      [{ manifest: { schema: 2 } }, /schema is 2/],
      [{ manifest: { versionCode: 1000000052.5 } }, /versionCode is not a whole number/],
      [{ manifest: { sha256: 'abc' } }, /sha256 is not 64 lowercase hex/],
      [{ manifest: { versionCode: '1000000052' } }, /versionCode is not a whole number/],
      [{ manifest: { apk: 'skyway-full-elsewhere.apk' } }, /names skyway-full-elsewhere\.apk, which is not on the release/],
      [{ manifest: { sha256: sha256(apk).toUpperCase() } }, /sha256 is not 64 lowercase hex/],
      [{ manifest: { apk: '../../etc/passwd' } }, /apk does not name an \.apk file/],
      [{ manifest: { size: MAX_APK_BYTES + 1 }, apkAssetSize: MAX_APK_BYTES + 1 }, /more than the \d+ this portal will fetch/],
      [{ apkAssetSize: apk.length + 1 }, /GitHub says/],
      [{ manifest: { buildId: 'a"; x=y' } }, /buildId is missing or has characters/],
      [{ manifest: { minSdk: 'twenty-four' } }, /minSdk is not an Android API level/],
      [{ manifest: { versionName: 'line\nbreak' } }, /versionName is missing, too long or not plain text/],
      [{ withManifest: false }, /has no update\.json/],
    ]) {
      const before = u.lines.warn.length;
      const { apkId } = gh.publish({ versionCode: 1000000052, apk, ...change });
      await u.refresh();
      assert.equal(u.lines.warn.length, before + 1, `nothing was said about ${JSON.stringify(change)}`);
      assert.match(u.lines.warn.at(-1), said);
      assert.equal(gh.downloadsOf(apkId), 0, `the APK was downloaded for ${JSON.stringify(change)}`);
      assert.equal(u.status().versionCode, 1000000051);
    }
    assert.equal(apks(u.dir).length, 1);
    assert.deepEqual(leftovers(u.dir), []);
  });

  test('a bad update.json is read once, not again every poll', async () => {
    const u = updater();
    const { docId } = gh.publish({ versionCode: 1000000053, apk: fakeApk('y'), manifest: { schema: 3 } });
    await u.refresh();
    await u.refresh();
    assert.equal(gh.downloadsOf(docId), 1);
    assert.equal(u.status().reason, 'fetch_failed');
  });

  test('GitHub refusing the token, or knowing no such release, is said in so many words', async () => {
    const wrong = updater(freshDir(), { APP_UPDATE_GITHUB_TOKEN: 'not-the-token' });
    gh.publish({ versionCode: 1000000061, apk: fakeApk('z') });
    await wrong.refresh();
    assert.equal(wrong.status().reason, 'fetch_failed');
    assert.match(wrong.status().detail, /GitHub refused the token \(401\)/);

    const elsewhere = updater(freshDir(), { APP_UPDATE_TAG: 'apk-full-nothing' });
    await elsewhere.refresh();
    assert.match(elsewhere.status().detail, /no release tagged apk-full-nothing/);

    gh.intercept((req, res) => {
      res.writeHead(403, { 'x-ratelimit-remaining': '0' });
      res.end('{}');
      return true;
    });
    const limited = updater();
    await limited.refresh();
    assert.match(limited.status().detail, /rate limit/);
  });

  test('a build that cannot be recorded is not kept either', async () => {
    const dir = freshDir();
    // current.json cannot be replaced while a directory stands at its name.
    fs.mkdirSync(path.join(dir, 'current.json'), { recursive: true });
    gh.publish({ versionCode: 1000000034, apk: fakeApk('unrecorded') });
    const u = updater(dir);
    await u.refresh();

    assert.equal(u.status().reason, 'fetch_failed');
    assert.match(u.status().detail, /^The build could not be kept on the portal's disk \(E[A-Z]+\)\.$/);
    assert.doesNotMatch(u.status().detail, new RegExp(dir), 'a phone is told where the portal keeps its files');
    assert.deepEqual(apks(dir), []);
    assert.deepEqual(leftovers(dir), []);
  });

  test('GitHub out of reach is a failure like any other', async () => {
    // A port nothing listens on: drawn, then closed.
    const port = await new Promise((resolve) => {
      const s = net.createServer().listen(0, '127.0.0.1', () => {
        const { port: p } = s.address();
        s.close(() => resolve(p));
      });
    });
    const u = updater(freshDir(), { APP_UPDATE_GITHUB_API_URL: `http://127.0.0.1:${port}` });
    await u.refresh();
    assert.equal(u.status().reason, 'fetch_failed');
    assert.match(u.status().detail, /Could not reach GitHub \(ECONNREFUSED\)/);
  });
});

describe('redirects', () => {
  test('one to anything but https is not followed', async () => {
    gh.redirect(() => 'http://downloads.example.com/blob');
    const u = updater();
    gh.publish({ versionCode: 1000000071, apk: fakeApk('r') });
    await u.refresh();
    assert.match(u.status().detail, /not https, which was not followed/);
    assert.equal(gh.requests.storage.length, 0);
  });

  test('one within the API keeps the token, as a renamed repository answers', async () => {
    gh.publish({ versionCode: 1000000072, apk: fakeApk('renamed') });
    gh.intercept((req, res, url) => {
      if (!url.pathname.startsWith('/repos/acme/old-name/')) return false;
      res.writeHead(301, { location: url.pathname.replace('/old-name/', '/app/') });
      res.end();
      return true;
    });
    const u = updater(freshDir(), { APP_UPDATE_GITHUB_REPO: 'acme/old-name' });
    await u.refresh();
    assert.equal(u.status().versionCode, 1000000072, JSON.stringify(u.status()));
    const moved = gh.requests.api.find((r) => r.url.startsWith('/repos/acme/app/releases/tags/'));
    assert.equal(moved.headers.authorization, 'Bearer test-token');
  });
});

describe('what is said, and when', () => {
  test('each failure once, a different one once more, and recovery once', async () => {
    const u = updater();
    gh.publish({ versionCode: 1000000081, apk: fakeApk('logged') });
    await u.refresh();

    gh.intercept((req, res) => {
      res.writeHead(502);
      res.end();
      return true;
    });
    await u.refresh();
    await u.refresh();
    await u.refresh();
    assert.equal(u.lines.warn.length, 1);
    assert.match(u.lines.warn[0], /^\[app-update\] acme\/app apk-full-main: GitHub answered 502/);

    gh.intercept(null);
    gh.unpublish();
    await u.refresh();
    await u.refresh();
    assert.equal(u.lines.warn.length, 2);
    assert.match(u.lines.warn[1], /no release tagged apk-full-main/);
    assert.equal(u.status().available, true, 'a failure took away the build held');

    gh.publish({ versionCode: 1000000081, apk: fakeApk('logged') });
    await u.refresh();
    await u.refresh();
    assert.equal(u.lines.log.filter((l) => /fetching works again/.test(l)).length, 1);
  });
});

describe('across a restart', () => {
  test('the build on disk is offered before GitHub answers, and kept when it does not', async () => {
    const first = updater();
    gh.publish({ versionCode: 1000000091, apk: fakeApk('kept') });
    await first.refresh();

    gh.intercept((req, res) => {
      res.writeHead(500);
      res.end();
      return true;
    });
    const second = updater(first.dir);
    await second.refresh();
    assert.equal(second.status().available, true);
    assert.equal(second.status().versionCode, 1000000091);
    assert.match(second.lines.log.join('\n'), /serving 1\.2\.0 \(1000000091, build b1000000091\) from disk/);
  });

  test('a file on disk that no longer matches is not offered', async () => {
    const first = updater();
    gh.publish({ versionCode: 1000000092, apk: fakeApk('altered') });
    await first.refresh();
    const file = path.join(first.dir, apks(first.dir)[0]);
    const bytes = fs.readFileSync(file);
    bytes[1000] ^= 0xff;
    fs.writeFileSync(file, bytes);

    gh.intercept((req, res) => {
      res.writeHead(500);
      res.end();
      return true;
    });
    const second = updater(first.dir);
    await second.refresh();
    assert.equal(second.status().available, false);
    assert.equal(second.heldBuild(), null);
    assert.match(second.lines.warn.join('\n'), /the build on disk is not served \(its contents have changed/);

    // And fetched again once GitHub answers.
    gh.intercept(null);
    await second.refresh();
    assert.equal(second.status().versionCode, 1000000092);
    assert.equal(sha256(fs.readFileSync(file)), second.status().sha256);
  });

  test('a build from another tag is not offered as this one', async () => {
    const first = updater();
    gh.publish({ versionCode: 1000000093, apk: fakeApk('main') });
    await first.refresh();
    gh.intercept((req, res) => {
      res.writeHead(500);
      res.end();
      return true;
    });
    const second = updater(first.dir, { APP_UPDATE_TAG: 'apk-full-beta' });
    await second.refresh();
    assert.equal(second.status().available, false);
  });

  test('temporary files a crash left behind are removed, and nothing else', async () => {
    const dir = freshDir();
    fs.mkdirSync(dir, { recursive: true });
    const old = Date.now() / 1000 - 3600;
    for (const name of ['.incoming-99999-abc.part', '.current.json.99999-ab.tmp']) {
      fs.writeFileSync(path.join(dir, name), 'partial');
      fs.utimesSync(path.join(dir, name), old, old);
    }
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'the operator\u2019s own');
    gh.publish({ versionCode: 1000000094, apk: fakeApk('swept') });
    const u = updater(dir);
    await u.refresh();
    assert.deepEqual(leftovers(dir), []);
    assert.ok(files(dir).includes('notes.txt'));
  });
});

describe('stopping', () => {
  test('a download in flight is abandoned and leaves no partial file', async () => {
    const u = updater();
    const { apkId } = gh.publish({ versionCode: 1000000101, apk: fakeApk('stalled', 512 * 1024), serve: 'stall' });
    const pass = u.refresh();
    const deadline = Date.now() + 5000;
    while (!gh.blob(apkId).stalled && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    while (!leftovers(u.dir).length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    assert.equal(leftovers(u.dir).length, 1, 'the download never started');

    u.stop();
    await pass;
    assert.deepEqual(leftovers(u.dir), []);
    assert.deepEqual(apks(u.dir), []);
    assert.deepEqual(u.lines.warn, [], 'stopping on purpose was reported as a failure');
  });
});

describe('the settings', () => {
  test('off unless both the repository and the token are set, and said when only one is', () => {
    assert.deepEqual(
      [appUpdateConfig({}).configured, appUpdateConfig({}).problem],
      [false, null],
    );
    assert.match(appUpdateConfig({ APP_UPDATE_GITHUB_REPO: 'acme/app' }).problem, /APP_UPDATE_GITHUB_TOKEN is not/);
    assert.match(appUpdateConfig({ APP_UPDATE_GITHUB_TOKEN: 't' }).problem, /APP_UPDATE_GITHUB_REPO is not/);
    assert.match(
      appUpdateConfig({ APP_UPDATE_GITHUB_REPO: 'https://github.com/acme/app', APP_UPDATE_GITHUB_TOKEN: 't' }).problem,
      /not owner\/name/,
    );
    assert.match(
      appUpdateConfig({ APP_UPDATE_GITHUB_REPO: 'acme/app', APP_UPDATE_GITHUB_TOKEN: 't', APP_UPDATE_GITHUB_API_URL: 'http://github.example' })
        .problem,
      /must start with https/,
    );
  });

  test('defaults: the full build of main, every 15 minutes, beside the database', () => {
    const c = appUpdateConfig({ APP_UPDATE_GITHUB_REPO: 'acme/app', APP_UPDATE_GITHUB_TOKEN: 't', DB_PATH: '/srv/pbx/data/phonesystem.db' });
    assert.equal(c.configured, true);
    assert.equal(c.tag, 'apk-full-main');
    assert.equal(c.pollMinutes, 15);
    assert.equal(c.dir, '/srv/pbx/data/app-updates');
    assert.equal(c.api, 'https://api.github.com');
    assert.equal(c.owner, 'acme');
    assert.equal(c.name, 'app');
  });

  test('a poll interval that is not a number of minutes is the default, and never under one', () => {
    const at = (v) => appUpdateConfig({ APP_UPDATE_POLL_MINUTES: v }).pollMinutes;
    assert.equal(at('5'), 5);
    assert.equal(at('0.1'), 1);
    assert.equal(at('0'), 15);
    assert.equal(at('-3'), 15);
    assert.equal(at('soon'), 15);
    assert.equal(at(''), 15);
  });

  test('set half way, it is named at boot; not set at all, nothing is said', async () => {
    // preflight opens the database at import; this keeps it out of server/data.
    process.env.DB_PATH = path.join(root, 'preflight.db');
    const { preflight } = await import('../src/lib/preflight.js');
    const said = (env) => preflight(env).incomplete.filter((l) => /APP_UPDATE/.test(l));
    assert.deepEqual(said({}), []);
    assert.deepEqual(said({ APP_UPDATE_GITHUB_REPO: 'acme/app', APP_UPDATE_GITHUB_TOKEN: 't' }), []);
    const [line] = said({ APP_UPDATE_GITHUB_REPO: 'acme/app' });
    assert.match(line, /APP_UPDATE_GITHUB_TOKEN is not, so app updates are off\. See "App updates" in docs\/deploy-centos10\.md/);
  });

  test('the route says not_configured, and holds nothing, when updates are off', () => {
    const u = createAppUpdates(appUpdateConfig({}));
    assert.equal(u.status().available, false);
    assert.equal(u.status().reason, 'not_configured');
    assert.equal(u.heldBuild(), null);
  });
});
