import crypto from 'node:crypto';
import http from 'node:http';

/**
 * A stand-in for the part of GitHub's REST API that app updates use.
 *
 * Two servers, because GitHub is two places: the API, which wants the token,
 * and the storage an asset download is redirected to, which must never see
 * it. They are on different origins here as they are there (127.0.0.1 and
 * localhost, on different ports), so a token that follows the redirect is a
 * token that arrives at the second server, where every request is recorded.
 *
 * Answers as GitHub does as far as the portal can tell: a private
 * repository is a 404 without the token and a wrong token is a 401; the
 * release is answered with an ETag and a matching If-None-Match with a 304;
 * an asset asked for as application/octet-stream is a 302 to storage, and
 * asked for any other way is its JSON description. What is published, and
 * how each file is served, is the test's to set.
 */

export const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

/** Bytes that stand for an APK: not a real one, but the right size to stream. */
export function fakeApk(seed, size = 256 * 1024) {
  const out = Buffer.alloc(size);
  let x = 0;
  for (const c of String(seed)) x = (x * 31 + c.charCodeAt(0)) >>> 0;
  for (let i = 0; i < size; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

export async function fakeGitHub({ owner = 'acme', repo = 'app', tag = 'apk-full-main', token = 'test-token' } = {}) {
  const requests = { api: [], storage: [] };
  const blobs = new Map();
  let release = null;
  let nextId = 100;
  let gate = null;
  let openGate = null;
  // (req, res, url) => true when it answered: a status the test wants instead.
  let interceptor = null;
  // Where an asset download is sent, by asset id.
  let redirectFor = (id) => `${storageOrigin}/blob/${id}?signature=abc`;

  const storage = http.createServer((req, res) => {
    requests.storage.push({ url: req.url, headers: req.headers });
    const id = Number(new URL(req.url, 'http://x').pathname.split('/').pop());
    const blob = blobs.get(id);
    if (!blob) {
      res.writeHead(404);
      res.end();
      return;
    }
    const { bytes, serve } = blob;
    if (serve === 'short') {
      // No length said, and the connection ends cleanly before the end.
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(bytes.subarray(0, bytes.length - 1000));
    } else if (serve === 'long') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(Buffer.concat([bytes, Buffer.alloc(4096)]));
    } else if (serve === 'cut') {
      // The full length promised, half sent, then the connection dropped.
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytes.length });
      res.write(bytes.subarray(0, bytes.length / 2), () => setTimeout(() => res.destroy(), 20));
    } else if (serve === 'stall') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytes.length });
      res.write(bytes.subarray(0, 4096));
      blob.stalled = res;
    } else {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytes.length });
      res.end(bytes);
    }
  });

  const api = http.createServer(async (req, res) => {
    requests.api.push({ method: req.method, url: req.url, headers: req.headers });
    if (gate) await gate;
    const url = new URL(req.url, 'http://x');
    if (interceptor?.(req, res, url)) return;

    const json = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    if (!req.headers.authorization) return json(404, { message: 'Not Found' });
    if (req.headers.authorization !== `Bearer ${token}`) return json(401, { message: 'Bad credentials' });

    if (url.pathname === `/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}`) {
      if (!release) return json(404, { message: 'Not Found' });
      const body = JSON.stringify(release);
      const etag = `W/"${sha256(body).slice(0, 32)}"`;
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { etag });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', etag });
      res.end(body);
      return;
    }
    const asset = url.pathname.match(new RegExp(`^/repos/${owner}/${repo}/releases/assets/(\\d+)$`));
    if (asset) {
      const id = Number(asset[1]);
      const described = release?.assets.find((a) => a.id === id);
      if (!described) return json(404, { message: 'Not Found' });
      if (req.headers.accept !== 'application/octet-stream') return json(200, described);
      res.writeHead(302, { location: redirectFor(id) });
      res.end();
      return;
    }
    json(404, { message: 'Not Found' });
  });

  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  await new Promise((r) => storage.listen(0, '127.0.0.1', r));
  const apiOrigin = `http://127.0.0.1:${api.address().port}`;
  const storageOrigin = `http://localhost:${storage.address().port}`;

  let stamp = Date.parse('2026-12-27T02:05:00Z');
  const asset = (id, name, size) => {
    stamp += 60_000;
    const at = new Date(stamp).toISOString().replace(/\.000Z$/, 'Z');
    return {
      url: `${apiOrigin}/repos/${owner}/${repo}/releases/assets/${id}`,
      id,
      name,
      label: '',
      content_type: name.endsWith('.json') ? 'application/json' : 'application/vnd.android.package-archive',
      state: 'uploaded',
      size,
      download_count: 0,
      created_at: at,
      updated_at: at,
      browser_download_url: `https://github.example/${owner}/${repo}/releases/download/${tag}/${name}`,
    };
  };

  return {
    apiOrigin,
    storageOrigin,
    requests,

    /**
     * Replace the release with a build, as CI does: new assets, new ids.
     * `manifest` overrides fields of update.json; `manifestText` replaces it
     * whole; `serve` says how the APK is sent; `apkAssetSize` is what the
     * release says the APK's size is.
     */
    publish({ versionCode, apk, buildId = `b${versionCode}`, manifest = {}, manifestText, serve, apkAssetSize, withManifest = true }) {
      const name = `skyway-full-${buildId}.apk`;
      const doc = {
        schema: 1,
        versionCode,
        versionName: '1.2.0',
        buildId,
        commit: 'c'.repeat(40),
        branch: 'main',
        apk: name,
        size: apk.length,
        sha256: sha256(apk),
        minSdk: 24,
        builtAt: '2026-12-27T02:00:00Z',
        notes: `Build ${versionCode}`,
        ...manifest,
      };
      const docBytes = Buffer.from(manifestText ?? JSON.stringify(doc));
      const apkId = nextId++;
      const docId = nextId++;
      blobs.set(apkId, { bytes: apk, serve });
      blobs.set(docId, { bytes: docBytes });
      release = {
        id: 1,
        tag_name: tag,
        name: `Test APK: main (${buildId})`,
        draft: false,
        prerelease: true,
        published_at: '2026-12-27T02:04:00Z',
        assets: [asset(apkId, name, apkAssetSize ?? apk.length), ...(withManifest ? [asset(docId, 'update.json', docBytes.length)] : [])],
      };
      return { manifest: doc, apkId, docId, name };
    },

    /** No release under the tag, as while CI deletes and recreates it. */
    unpublish() {
      release = null;
    },

    /** Requests to the storage for one asset: how often it was downloaded. */
    downloadsOf(id) {
      return requests.storage.filter((r) => r.url.startsWith(`/blob/${id}?`)).length;
    },

    blob(id) {
      return blobs.get(id);
    },

    /** Hold every API request until open() is called. */
    hold() {
      gate = new Promise((r) => {
        openGate = r;
      });
    },
    open() {
      openGate?.();
      gate = null;
    },

    intercept(fn) {
      interceptor = fn;
    },
    redirect(fn) {
      redirectFor = fn;
    },

    close() {
      openGate?.();
      for (const b of blobs.values()) b.stalled?.destroy();
      api.closeAllConnections?.();
      storage.closeAllConnections?.();
      api.close();
      storage.close();
    },
  };
}
