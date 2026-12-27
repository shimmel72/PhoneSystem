import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { databasePath, SERVER_DIR } from '../lib/db-path.js';

/**
 * New builds of the Android app, fetched here so that phones never need a
 * credential to get them.
 *
 * The app is installed from an APK, not from a store, and CI puts each build
 * on a release in the app's repository. That repository is private, so a
 * phone cannot download from it without a GitHub token, and a token baked
 * into an app is a token handed to everybody who has the APK. The portal is
 * the one thing every app already talks to with a session of its own, so the
 * portal fetches the build with a token kept in server/.env, checks it
 * against the size and SHA-256 the release states, keeps it on disk, and
 * hands it to signed-in apps (GET /api/mobile/app-update and .../apk, in
 * routes/mobile.js).
 *
 * The shape of what CI publishes and what the app is served is a contract
 * with the app's own repository: `update.json` beside the APK on the release
 * tagged APP_UPDATE_TAG, and the two answers described on the routes. Neither
 * side changes it alone.
 *
 * ---------------------------------------------------------------------------
 * What "holds a build" promises
 *
 * Only a file whose every byte has been checked is ever offered, and once one
 * is held, nothing that goes wrong afterwards takes it away: GitHub being
 * down, the token expiring, a release half way through being replaced, a bad
 * update.json, a download cut off. Each of those is recorded and logged once,
 * and the phones go on being offered the last good build. A phone that is
 * offered nothing is a phone that stays on an old build, which is safe; a
 * phone offered a damaged file is one that cannot install anything.
 *
 * So a download goes to a temporary file in APP_UPDATE_DIR, is hashed and
 * counted as it arrives, and is renamed into place only once it matches.
 * The record of which file is current (current.json) is replaced by a rename
 * as well, and that rename is the moment the new build becomes the one
 * served. The previous build stays on disk beside it -- a download that
 * started a moment before the switch still finds its file -- and anything
 * older is removed, so the directory never holds more than two.
 *
 * Every node fetches into its own directory, like the database beside it:
 * the APK is served from local disk, and a follower that waited for the
 * leader to share one would have nothing to serve.
 * ---------------------------------------------------------------------------
 */

/** No build of this app has come near this; anything larger is not one. */
export const MAX_APK_BYTES = 300 * 1024 * 1024;
/** update.json is a few hundred bytes. */
const MAX_MANIFEST_BYTES = 64 * 1024;
/** A release with an APK and update.json on it is a few kilobytes. */
const MAX_RELEASE_BYTES = 1024 * 1024;

const DEFAULT_TAG = 'apk-full-main';
const DEFAULT_POLL_MINUTES = 15;
const GITHUB_API = 'https://api.github.com';
const GITHUB_API_VERSION = '2022-11-28';
// GitHub refuses API requests that carry no User-Agent. A generic name: it
// says what is asking, and nothing about whose server it is.
const USER_AGENT = 'phonesystem-portal';

const LOOKUP_TIMEOUT_MS = 30_000;
// A 300 MB file on a slow link. A stalled transfer is cut off here and tried
// again at the next poll.
const DOWNLOAD_TIMEOUT_MS = 20 * 60_000;
const MAX_REDIRECTS = 5;

const VERSION_CODE_MAX = 2_147_483_647; // an Android versionCode is a Java int
const SHA256 = /^[0-9a-f]{64}$/;
// The build id goes into a Content-Disposition header and a file name, so it
// is held to characters that are safe in both.
const BUILD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const APK_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}\.apk$/;
const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const STATE_FILE = 'current.json';
// Every temporary name starts with this, so a sweep can tell them from
// anything else in the directory.
const TEMP_PREFIX = '.incoming-';

/**
 * The settings, read once. `configured` is whether updates are on at all;
 * `problem` says why not when somebody has plainly tried to turn them on.
 *
 * APP_UPDATE_GITHUB_API_URL is not part of the contract: it is GitHub's own
 * address unless something else stands in for it -- a GitHub Enterprise
 * server, or the tests' stand-in. Plain http is accepted only on this
 * machine, because the token goes to it.
 */
export function appUpdateConfig(env = process.env) {
  const read = (name) => String(env[name] ?? '').trim();
  const repo = read('APP_UPDATE_GITHUB_REPO');
  const token = read('APP_UPDATE_GITHUB_TOKEN');
  const tag = read('APP_UPDATE_TAG') || DEFAULT_TAG;
  const dirSetting = read('APP_UPDATE_DIR');
  // Beside the database unless told otherwise: that is the directory the
  // unit lets the portal write (ReadWritePaths=/opt/phonesystem/data). A
  // relative setting is measured from the server directory, as DB_PATH is.
  const dir = dirSetting
    ? path.resolve(SERVER_DIR, dirSetting)
    : path.join(path.dirname(databasePath(env)), 'app-updates');
  const minutes = Number(read('APP_UPDATE_POLL_MINUTES') || DEFAULT_POLL_MINUTES);
  const pollMinutes = Number.isFinite(minutes) && minutes > 0 ? Math.max(1, minutes) : DEFAULT_POLL_MINUTES;
  const apiSetting = read('APP_UPDATE_GITHUB_API_URL') || GITHUB_API;

  const off = (problem) => ({ configured: false, problem, repo, tag, dir, pollMinutes });
  if (!repo && !token) return off(null);
  if (!repo) return off('APP_UPDATE_GITHUB_TOKEN is set and APP_UPDATE_GITHUB_REPO is not, so app updates are off.');
  if (!token) return off('APP_UPDATE_GITHUB_REPO is set and APP_UPDATE_GITHUB_TOKEN is not, so app updates are off.');
  if (!REPO.test(repo)) {
    return off(`APP_UPDATE_GITHUB_REPO is "${repo}", which is not owner/name, so app updates are off.`);
  }
  let api;
  try {
    api = new URL(apiSetting);
  } catch {
    return off(`APP_UPDATE_GITHUB_API_URL is "${apiSetting}", which is not an address, so app updates are off.`);
  }
  if (!safeScheme(api)) {
    return off('APP_UPDATE_GITHUB_API_URL must start with https:// (the token is sent to it), so app updates are off.');
  }
  const [owner, name] = repo.split('/');
  return {
    configured: true,
    problem: null,
    repo,
    owner,
    name,
    token,
    tag,
    dir,
    pollMinutes,
    api: api.href.replace(/\/+$/, ''),
  };
}

/** https anywhere; http only to this machine, which nothing else can listen on. */
function safeScheme(url) {
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
}

/**
 * A failure, in a sentence that is safe to show a phone: it names GitHub,
 * the tag and what went wrong, never the repository or the token. The log
 * line adds the repository, for the operator.
 */
export class UpdateError extends Error {}

/**
 * The fields of update.json this portal relies on, checked one by one.
 *
 * Strict about everything that decides what is downloaded and what is
 * served -- the version code, the file it names, its size and hash, the build
 * id that goes into a header. Fields nothing here reads are passed over: a
 * build must not be refused for a cosmetic reason.
 */
export function validateManifest(raw, assets) {
  const bad = (why) => new UpdateError(`update.json on the release is not usable: ${why}.`);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('it is not a JSON object');
  if (raw.schema !== 1) throw bad(`its schema is ${JSON.stringify(raw.schema)}, and this portal reads schema 1`);
  const { versionCode, size, sha256, apk, buildId, minSdk } = raw;
  if (!Number.isSafeInteger(versionCode) || versionCode < 1 || versionCode > VERSION_CODE_MAX) {
    throw bad('versionCode is not a whole number an Android build can have');
  }
  // Printable, because it is written into the log.
  if (typeof raw.versionName !== 'string' || !/^[\x20-\x7e]{1,64}$/.test(raw.versionName) || !raw.versionName.trim()) {
    throw bad('versionName is missing, too long or not plain text');
  }
  if (typeof buildId !== 'string' || !BUILD_ID.test(buildId)) throw bad('buildId is missing or has characters a file name cannot');
  if (typeof apk !== 'string' || !APK_NAME.test(apk)) throw bad('apk does not name an .apk file');
  if (!Number.isSafeInteger(size) || size < 1) throw bad('size is not a number of bytes');
  if (size > MAX_APK_BYTES) throw bad(`size is ${size} bytes, more than the ${MAX_APK_BYTES} this portal will fetch`);
  if (typeof sha256 !== 'string' || !SHA256.test(sha256)) throw bad('sha256 is not 64 lowercase hex digits');
  if (!Number.isSafeInteger(minSdk) || minSdk < 1 || minSdk > 1000) throw bad('minSdk is not an Android API level');
  if (raw.notes !== undefined && raw.notes !== null && typeof raw.notes !== 'string') throw bad('notes is not text');

  const asset = assets.find((a) => a.name === apk);
  if (!asset) throw bad(`it names ${apk}, which is not on the release`);
  if (asset.size !== size) {
    throw bad(`it says ${apk} is ${size} bytes, and GitHub says ${asset.size}`);
  }

  return {
    versionCode,
    versionName: raw.versionName.trim(),
    buildId,
    apk,
    size,
    sha256,
    minSdk,
    // A commit subject. Long ones are cut rather than refused.
    notes: String(raw.notes ?? '').slice(0, 500),
    commit: typeof raw.commit === 'string' ? raw.commit.slice(0, 64) : '',
    branch: typeof raw.branch === 'string' ? raw.branch.slice(0, 255) : '',
    builtAt: isoOrNull(raw.builtAt),
    publishedAt: isoOrNull(asset.updated_at) ?? isoOrNull(asset.created_at),
  };
}

function isoOrNull(value) {
  if (typeof value !== 'string') return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString().replace(/\.000Z$/, 'Z') : null;
}

/** The release's own assets, reduced to what is used and checked for shape. */
function releaseAssets(release) {
  if (!release || typeof release !== 'object' || !Array.isArray(release.assets)) {
    throw new UpdateError('GitHub answered with something that is not a release.');
  }
  return release.assets
    .filter((a) => a && Number.isSafeInteger(a.id) && typeof a.name === 'string' && Number.isSafeInteger(a.size))
    // An asset still being uploaded is listed with state "open".
    .filter((a) => a.state === undefined || a.state === 'uploaded')
    .map((a) => ({ id: a.id, name: a.name, size: a.size, created_at: a.created_at, updated_at: a.updated_at }));
}

/** The file name a verified build is kept under: its identity, and nothing a request chooses. */
const apkFileName = (build) => `${build.versionCode}-${build.sha256}.apk`;

/**
 * One portal's view of the updates: what it holds, what went wrong last, and
 * the polling that keeps it current.
 *
 * @param config  appUpdateConfig()'s answer
 * @param options.fetch  stands in for the global fetch in tests
 * @param options.log    console by default; anything with log and warn
 */
export function createAppUpdates(config, { fetch: fetchImpl = globalThis.fetch, log = console } = {}) {
  let held = null; // the verified build being served, with `file`
  let previous = null; // the one before it, kept on disk only
  let loaded = false;
  let attempted = false;
  let failure = null; // UpdateError of the last pass, if it failed
  let loggedFailure = null; // the message last logged, so it is said once
  let releaseCache = null; // { etag, release } from the last lookup that answered
  let manifestCache = null; // { key, raw }: the update.json last read, as parsed
  let running = null;
  let timer = null;
  let stopping = null; // AbortController for whatever is in flight
  let incoming = null; // the temporary file being written, if any

  const where = config.configured ? `${config.repo} ${config.tag}` : '';

  /** What GET /api/mobile/app-update answers. */
  function status() {
    if (!config.configured) {
      return {
        available: false,
        reason: 'not_configured',
        detail: config.problem
          ? 'App updates are only partly set up on this phone system.'
          : 'This phone system does not offer app updates.',
      };
    }
    if (held) {
      return {
        available: true,
        versionCode: held.versionCode,
        versionName: held.versionName,
        buildId: held.buildId,
        size: held.size,
        sha256: held.sha256,
        notes: held.notes,
        minSdk: held.minSdk,
        publishedAt: held.publishedAt,
        download: `/api/mobile/app-update/apk?v=${held.versionCode}`,
      };
    }
    if (attempted && failure) return { available: false, reason: 'fetch_failed', detail: failure.message };
    return { available: false, reason: 'not_fetched_yet', detail: 'The phone system has not fetched the app yet.' };
  }

  /** The build to stream: its file and the facts the headers are made from. */
  function heldBuild() {
    if (!config.configured || !held) return null;
    return {
      versionCode: held.versionCode,
      buildId: held.buildId,
      size: held.size,
      sha256: held.sha256,
      dir: config.dir,
      file: held.file,
    };
  }

  /** One pass, never more than one at a time, and it never throws. */
  function refresh() {
    if (!config.configured) return Promise.resolve();
    running ??= pass().finally(() => {
      running = null;
    });
    return running;
  }

  async function pass() {
    stopping = new AbortController();
    try {
      if (!loaded) {
        await loadHeld();
        loaded = true;
      }
      await sync(stopping.signal);
      failure = null;
      if (loggedFailure) log.log(`[app-update] ${where}: fetching works again`);
      loggedFailure = null;
    } catch (err) {
      if (stopping.signal.aborted) return; // stopped on purpose, by stop()
      failure = err instanceof UpdateError ? err : describe(err);
      if (failure.message !== loggedFailure) {
        // The underlying error as well, for the operator: the sentence above
        // is written for a phone and leaves the specifics out.
        const below = err instanceof UpdateError ? '' : ` [${err?.cause?.message || err?.message || err}]`;
        log.warn(
          `[app-update] ${where}: ${failure.message}${below}` +
            (held ? ` Phones go on being offered ${held.versionName} (${held.versionCode}).` : ''),
        );
        loggedFailure = failure.message;
      }
    } finally {
      attempted = true;
      stopping = null;
    }
  }

  /**
   * What this node already holds, from current.json, checked again byte for
   * byte before it is offered. A restart serves the last good build at once,
   * without waiting for GitHub -- and without trusting a file nobody has
   * looked at since it was written.
   */
  async function loadHeld() {
    await fsp.mkdir(config.dir, { recursive: true, mode: 0o750 });
    await sweepTemporaries();
    let state;
    try {
      state = JSON.parse(await fsp.readFile(path.join(config.dir, STATE_FILE), 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return;
      log.warn(`[app-update] ${where}: ${STATE_FILE} could not be read (${err.message}); fetching the build again.`);
      return;
    }
    previous = recordOrNull(state?.previous);
    const record = recordOrNull(state?.current);
    if (!record) return;
    // A build from another repository or tag is not the one now asked for.
    // It stays on disk as the previous build until the next one arrives.
    const source = state.current.source ?? {};
    if (String(source.repo).toLowerCase() !== config.repo.toLowerCase() || source.tag !== config.tag) {
      previous = record;
      return;
    }
    try {
      const file = path.join(config.dir, record.file);
      const { size, digest } = await hashFile(file);
      if (size !== record.size || digest !== record.sha256) throw new Error('its contents have changed since it was checked');
      held = record;
      log.log(`[app-update] ${where}: serving ${held.versionName} (${held.versionCode}, build ${held.buildId}) from disk`);
    } catch (err) {
      log.warn(`[app-update] ${where}: the build on disk is not served (${err.message}); fetching it again.`);
    }
  }

  async function sync(signal) {
    const release = await lookupRelease(signal);
    const assets = releaseAssets(release);
    const manifestAsset = assets.find((a) => a.name === 'update.json');
    if (!manifestAsset) {
      throw new UpdateError(
        `The release tagged ${config.tag} has no update.json, so there is no build to fetch. ` +
          'A build that is replacing the release right now adds it within a few minutes.',
      );
    }
    const manifest = await readManifest(manifestAsset, assets, signal);

    if (held && held.versionCode === manifest.versionCode) {
      if (held.sha256 !== manifest.sha256) {
        throw new UpdateError(
          `The release offers versionCode ${manifest.versionCode} again, as a different file. ` +
            'A phone that has that version would never take it, so the build already held is kept; ' +
            'each build needs a versionCode of its own.',
        );
      }
      return;
    }

    // Not compared as newer or older: the portal holds what the release
    // offers, and each phone decides by its own versionCode. A release put
    // back to an earlier build is how a bad one is withdrawn.
    const apkAsset = assets.find((a) => a.name === manifest.apk);
    const file = apkFileName(manifest);
    await download(apkAsset, manifest, file, signal);
    const verifiedAt = isoOrNull(new Date().toISOString());
    try {
      await commit({
        ...manifest,
        // When the APK was put on the release; the release's own date, or the
        // build's, for an asset that does not say.
        publishedAt: manifest.publishedAt ?? isoOrNull(release.published_at) ?? manifest.builtAt ?? verifiedAt,
        file,
        source: { repo: config.repo, tag: config.tag },
        verifiedAt,
      });
    } catch (err) {
      // Not recorded, so not kept: a file current.json does not name is one
      // nothing would ever serve or remove until the next build.
      if (file !== held?.file && file !== previous?.file) await fsp.rm(path.join(config.dir, file), { force: true });
      throw err;
    }
    log.log(
      `[app-update] ${where}: now offering ${held.versionName} (${held.versionCode}, build ${held.buildId}), ` +
        `${held.size} bytes, SHA-256 checked`,
    );
  }

  /**
   * The release, asked for conditionally: an unchanged release answers 304,
   * which GitHub does not count against the token's rate limit. The answer
   * kept from last time is reused whatever happened after it, so a download
   * that failed is retried at the next poll even though the release did not
   * change.
   */
  async function lookupRelease(signal) {
    const url = `${config.api}/repos/${config.owner}/${config.name}/releases/tags/${encodeURIComponent(config.tag)}`;
    const headers = { accept: 'application/vnd.github+json' };
    if (releaseCache?.etag) headers['if-none-match'] = releaseCache.etag;
    const res = await github(url, headers, withTimeout(signal, LOOKUP_TIMEOUT_MS));
    if (res.status === 304 && releaseCache) {
      await discard(res);
      return releaseCache.release;
    }
    if (!res.ok) {
      await discard(res);
      throw refusal(res, 'the release');
    }
    let release;
    try {
      release = JSON.parse((await readLimited(res, MAX_RELEASE_BYTES, 'The release')).toString('utf8'));
    } catch (err) {
      if (err instanceof UpdateError) throw err;
      throw new UpdateError('GitHub answered with something that is not a release.');
    }
    releaseAssets(release); // the shape, before it is kept
    releaseCache = { etag: res.headers.get('etag'), release };
    return release;
  }

  async function readManifest(asset, assets, signal) {
    // The asset is replaced, not edited, by each build: a new id or a new
    // upload time is a new update.json.
    const key = `${asset.id}:${asset.updated_at}:${asset.size}`;
    if (manifestCache?.key !== key) {
      if (asset.size > MAX_MANIFEST_BYTES) throw new UpdateError('update.json on the release is too large to be one.');
      const res = await github(assetUrl(asset), { accept: 'application/octet-stream' }, withTimeout(signal, LOOKUP_TIMEOUT_MS));
      if (!res.ok) {
        await discard(res);
        throw refusal(res, 'update.json');
      }
      const bytes = await readLimited(res, MAX_MANIFEST_BYTES, 'update.json');
      let raw;
      try {
        raw = JSON.parse(bytes.toString('utf8'));
      } catch {
        throw new UpdateError('update.json on the release is not usable: it is not JSON.');
      }
      // Kept before it is checked against the release, so a bad one is not
      // downloaded again every poll -- only once it has been replaced.
      manifestCache = { key, raw };
    }
    return validateManifest(manifestCache.raw, assets);
  }

  /**
   * The APK, into a temporary file, counted and hashed on the way in. Renamed
   * to its own name only when both match update.json; removed otherwise.
   */
  async function download(asset, manifest, file, signal) {
    const final = path.join(config.dir, file);
    const tmp = path.join(config.dir, `${TEMP_PREFIX}${process.pid}-${crypto.randomBytes(6).toString('hex')}.part`);
    incoming = tmp;
    try {
      const res = await github(assetUrl(asset), { accept: 'application/octet-stream' }, withTimeout(signal, DOWNLOAD_TIMEOUT_MS));
      if (!res.ok) {
        await discard(res);
        throw refusal(res, manifest.apk);
      }
      const declared = res.headers.get('content-length');
      if (declared !== null && Number(declared) !== manifest.size) {
        await discard(res);
        throw new UpdateError(
          `GitHub is sending ${manifest.apk} as ${declared} bytes, and update.json says ${manifest.size}. It was not kept.`,
        );
      }
      if (!res.body) throw new UpdateError(`GitHub sent ${manifest.apk} with nothing in it. It was not kept.`);

      const hash = crypto.createHash('sha256');
      let bytes = 0;
      const check = new Transform({
        transform(chunk, _enc, done) {
          bytes += chunk.length;
          if (bytes > manifest.size) {
            done(new UpdateError(`${manifest.apk} is longer than update.json says (${manifest.size} bytes). It was not kept.`));
            return;
          }
          hash.update(chunk);
          done(null, chunk);
        },
      });
      try {
        await pipeline(Readable.fromWeb(res.body), check, fs.createWriteStream(tmp, { flags: 'wx', mode: 0o640, flush: true }));
      } catch (err) {
        if (err instanceof UpdateError || signal.aborted || onDisk(err)) throw err;
        throw describe(err, `The download of ${manifest.apk} was cut off part way`);
      }
      if (bytes !== manifest.size) {
        throw new UpdateError(
          `${manifest.apk} arrived as ${bytes} bytes, and update.json says ${manifest.size}: the download was cut short. It was not kept.`,
        );
      }
      const digest = hash.digest('hex');
      if (digest !== manifest.sha256) {
        throw new UpdateError(
          `${manifest.apk} does not match the SHA-256 in update.json. It was not kept, and nothing was offered from it.`,
        );
      }
      await fsp.rename(tmp, final);
    } finally {
      incoming = null;
      await fsp.rm(tmp, { force: true });
    }
  }

  /**
   * The new build becomes the one served: current.json is replaced in one
   * rename, naming it and the build it replaces. Then everything else goes.
   */
  async function commit(record) {
    const replaced = held ?? previous;
    const state = { schema: 1, current: record, previous: replaced && replaced.file !== record.file ? replaced : null };
    await writeAtomic(path.join(config.dir, STATE_FILE), `${JSON.stringify(state, null, 2)}\n`);
    held = record;
    previous = state.previous;
    await prune([held.file, previous?.file].filter(Boolean));
  }

  /** Every APK but the ones named, and any temporary file a crash left. */
  async function prune(keep) {
    let names;
    try {
      names = await fsp.readdir(config.dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (name.endsWith('.apk') && !keep.includes(name)) {
        await fsp.rm(path.join(config.dir, name), { force: true }).catch(() => {});
      }
    }
    await sweepTemporaries();
  }

  /**
   * Temporary files nothing is writing. A download in progress writes every
   * few seconds and a stalled one is cut off by its timeout, so one that has
   * not changed for longer than that belongs to a process that has gone.
   */
  async function sweepTemporaries() {
    let names;
    try {
      names = await fsp.readdir(config.dir);
    } catch {
      return;
    }
    const cutoff = Date.now() - 2 * 60_000;
    for (const name of names) {
      if (!name.startsWith(TEMP_PREFIX) && !name.startsWith(`.${STATE_FILE}.`)) continue;
      const full = path.join(config.dir, name);
      if (full === incoming) continue;
      try {
        const st = await fsp.lstat(full);
        if (st.mtimeMs < cutoff || name.includes(`-${process.pid}-`)) await fsp.rm(full, { force: true });
      } catch {
        // Gone already.
      }
    }
  }

  /**
   * Written beside the real one and renamed over it, so a reader sees the old
   * record or the new and never part of either. 'wx' so nothing already at the
   * temporary name -- a symlink, say -- is written through.
   */
  async function writeAtomic(file, body) {
    const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
    try {
      const fh = await fsp.open(tmp, 'wx', 0o640);
      try {
        await fh.writeFile(body);
        await fh.sync();
      } finally {
        await fh.close();
      }
      await fsp.rename(tmp, file);
    } finally {
      await fsp.rm(tmp, { force: true });
    }
    // The rename itself, on disk before anything it replaced is removed.
    try {
      const d = await fsp.open(path.dirname(file), 'r');
      await d.sync().finally(() => d.close());
    } catch {
      // Not every filesystem lets a directory be synced; the rename stands.
    }
  }

  const assetUrl = (asset) => `${config.api}/repos/${config.owner}/${config.name}/releases/assets/${asset.id}`;

  /**
   * A request to GitHub, following its redirects by hand.
   *
   * An asset download answers with a redirect to a signed address on
   * GitHub's storage, on another host. The token must not go there: it is
   * GitHub's credential, and that address needs none. Node's fetch drops
   * Authorization on a redirect to another origin (checked on Node 22, as
   * the Fetch standard requires), but that is the runtime's promise rather
   * than this code's -- so redirects are followed here, the token is sent
   * only to the API's own origin, and nothing but https is followed.
   */
  async function github(url, headers, signal) {
    const apiOrigin = new URL(config.api).origin;
    let current = new URL(url);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const own = current.origin === apiOrigin;
      const res = await fetchImpl(current, {
        headers: own
          ? {
              ...headers,
              authorization: `Bearer ${config.token}`,
              'x-github-api-version': GITHUB_API_VERSION,
              'user-agent': USER_AGENT,
            }
          : { 'user-agent': USER_AGENT },
        redirect: 'manual',
        signal,
      });
      if (![301, 302, 303, 307, 308].includes(res.status)) return res;
      const location = res.headers.get('location');
      await discard(res);
      if (!location) throw new UpdateError(`GitHub answered ${res.status} with no address to go to.`);
      const next = new URL(location, current);
      if (!safeScheme(next)) throw new UpdateError('GitHub sent the download to an address that is not https, which was not followed.');
      current = next;
    }
    throw new UpdateError('GitHub redirected the request too many times.');
  }

  function refusal(res, what) {
    if (res.status === 401) {
      return new UpdateError('GitHub refused the token (401): it is wrong, has expired or has been revoked.');
    }
    if ((res.status === 403 || res.status === 429) && res.headers.get('x-ratelimit-remaining') === '0') {
      return new UpdateError("GitHub's rate limit for the token is used up. It resets within the hour.");
    }
    if (res.status === 403) {
      return new UpdateError(`GitHub refused to give ${what} to the token (403): it may not read this repository's contents.`);
    }
    if (res.status === 404 && what === 'the release') {
      return new UpdateError(
        `GitHub has no release tagged ${config.tag} that the token can see. The tag may be wrong, the token may ` +
          'not be allowed this repository, or a build may be replacing the release at this moment.',
      );
    }
    return new UpdateError(`GitHub answered ${res.status} when asked for ${what}.`);
  }

  /** Read a body, refusing one larger than `max`. */
  async function readLimited(res, max, what) {
    const declared = Number(res.headers.get('content-length'));
    if (declared > max) {
      await discard(res);
      throw new UpdateError(`${what} from GitHub is larger than it can be (${declared} bytes).`);
    }
    const chunks = [];
    let total = 0;
    for await (const chunk of res.body ?? []) {
      total += chunk.length;
      if (total > max) throw new UpdateError(`${what} from GitHub is larger than it can be.`);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  /**
   * Start now and every APP_UPDATE_POLL_MINUTES after. The timer is
   * unreferenced, so it never holds the process open by itself.
   */
  function start() {
    if (!config.configured || timer) return timer;
    log.log(
      `[app-update] following the release tagged ${config.tag} of ${config.repo} every ` +
        `${config.pollMinutes} minute(s), keeping builds in ${config.dir}`,
    );
    refresh();
    timer = setInterval(refresh, config.pollMinutes * 60_000);
    timer.unref?.();
    return timer;
  }

  /** Stop polling and abandon whatever is in flight, leaving no partial file. */
  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    stopping?.abort();
    if (incoming) fs.rmSync(incoming, { force: true });
  }

  return { status, heldBuild, refresh, start, stop, config };
}

/**
 * A failure from below this module, in words a person can act on. The code
 * and not the message: a filesystem error's message carries the path, and
 * this sentence is shown on phones.
 */
function describe(err, prefix = 'Could not reach GitHub') {
  if (onDisk(err)) return new UpdateError(`The build could not be kept on the portal's disk (${err.code}).`);
  if (err?.name === 'TimeoutError' || err?.cause?.name === 'TimeoutError') {
    return new UpdateError(`${prefix}: GitHub did not answer in time.`);
  }
  const code = err?.cause?.code || err?.code;
  return new UpdateError(`${prefix}${code ? ` (${code})` : ''}.`);
}

/** Errors from the filesystem name the file; fetch's carry a cause instead. */
const onDisk = (err) => typeof err?.syscall === 'string' && 'path' in err;

/** The caller's signal, with a deadline of its own. */
function withTimeout(signal, ms) {
  return AbortSignal.any([signal, AbortSignal.timeout(ms)]);
}

/** A body nobody is going to read, released so the connection can be reused. */
async function discard(res) {
  try {
    await res.body?.cancel();
  } catch {
    // Already closed.
  }
}

/** A record from current.json, or null if it is not one this code wrote. */
function recordOrNull(r) {
  if (!r || typeof r !== 'object') return null;
  if (!Number.isSafeInteger(r.versionCode) || typeof r.sha256 !== 'string' || !SHA256.test(r.sha256)) return null;
  if (!Number.isSafeInteger(r.size) || typeof r.buildId !== 'string' || !BUILD_ID.test(r.buildId)) return null;
  if (typeof r.versionName !== 'string' || !Number.isSafeInteger(r.minSdk)) return null;
  // The name is derived, never read: whatever current.json says, only the
  // file that a verified build of this code and hash is kept under is used.
  if (r.file !== apkFileName(r)) return null;
  return r;
}

/** Size and SHA-256 of a file on disk. */
async function hashFile(file) {
  const hash = crypto.createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(file)) {
    size += chunk.length;
    hash.update(chunk);
  }
  return { size, digest: hash.digest('hex') };
}

// ------------------------------------------------------------ the portal's ---
//
// One instance for the process, from server/.env. Made on first use rather
// than at import, so importing this (the routes, preflight) starts nothing.

let shared = null;

export function appUpdates() {
  shared ??= createAppUpdates(appUpdateConfig());
  return shared;
}

/** Called once at boot, on every node. Returns the timer, or null when updates are off. */
export function startAppUpdates() {
  return appUpdates().start();
}

export function stopAppUpdates() {
  shared?.stop();
}
