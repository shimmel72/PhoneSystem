import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { startServer } from './helpers/server.js';

/**
 * Hold music and prompts an account uploads.
 *
 * What these pin: an upload is converted to what Asterisk plays and kept
 * under that account only; anything that is not audio, too big or too long
 * is refused with a sentence saying what to do; no account can play,
 * delete or refer to another's file; a name that does not exist is refused
 * when a queue, menu or account setting is saved; and a file that disappears
 * shows as broken on the screen while calls carry on without it.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-'));
const env = {
  ...process.env,
  DB_PATH: path.join(dir, 'd.db'),
  VOICEMAIL_DIR: path.join(dir, 'voicemail'),
  JWT_SECRET: 'media-test-secret-0123456789abcdefghijklmnopqrs',
  MFA_REQUIRED: 'false',
  ASTERISK_DRIVER: 'mock',
  AUTH_RATE_LIMIT: '500',
  API_RATE_LIMIT: '1000',
  AUDIT_LOG_FILE: path.join(dir, 'audit.log'),
  APPLY_SPOOL: '/dev/null/apply',
  NUMBER_SWEEP_MINUTES: '0',
  DEMO_MODE: 'false',
};
delete env.NODE_PATH;
fs.mkdirSync(env.VOICEMAIL_DIR, { recursive: true });

let server;
const tokens = {};
async function call(pathname, { token, method = 'GET', body } = {}) {
  const res = await fetch(server.base + pathname, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const buf = Buffer.from(await res.arrayBuffer());
  let json = null;
  try {
    json = JSON.parse(buf.toString());
  } catch {}
  return { status: res.status, body: json, text: buf.toString().slice(0, 400), buf, type: res.headers.get('content-type') };
}

/** A real PCM WAV a laptop would make: 44.1 kHz, stereo, 16-bit, a tone. */
function laptopWav(seconds = 1) {
  const rate = 44100;
  const n = Math.floor(rate * seconds);
  const data = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) {
    const v = Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000);
    data.writeInt16LE(v, i * 4);
    data.writeInt16LE(v, i * 4 + 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 4, 28); h.writeUInt16LE(4, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}
const b64 = (buf) => buf.toString('base64');

describe('hold music and prompts', () => {
  before(async () => {
    await new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [new URL('../src/db/seed.js', import.meta.url).pathname, '--force'], { env, stdio: 'ignore' });
      p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`seed exited ${code}`))));
    });
    server = await startServer({ cwd: path.join(import.meta.dirname, '..'), env });
    const login = async (email) => (await call('/auth/login', { method: 'POST', body: { email, password: 'demo1234' } })).body.token;
    tokens.admin = await login('admin@acme.demo.com');
    tokens.other = await login('admin@sunrise.demo.com');
    tokens.user = (await call('/auth/app/login', { method: 'POST', body: { email: 'user@acme.demo.com', password: 'demo1234' } })).body.token;
  });
  after(() => server?.stop());

  let promptId;
  let mohId;

  test('an upload is converted to 8 kHz mono and kept under its own account', async () => {
    let res = await call('/media', { token: tokens.admin, method: 'POST', body: { kind: 'prompt', name: 'Main Greeting!', filename: 'greeting.wav', data: b64(laptopWav(1)) } });
    assert.equal(res.status, 201, res.text);
    assert.equal(res.body.data.name, 'main-greeting');
    promptId = res.body.data.id;
    const file = path.join(env.VOICEMAIL_DIR, 'portal-media', 'tenant-1', 'prompts', 'main-greeting.wav');
    const wav = fs.readFileSync(file);
    assert.equal(wav.readUInt16LE(22), 1, 'mono');
    assert.equal(wav.readUInt32LE(24), 8000, '8 kHz');
    res = await call('/media', { token: tokens.admin, method: 'POST', body: { kind: 'moh', name: 'jazz', filename: 'jazz.wav', data: b64(laptopWav(2)) } });
    assert.equal(res.status, 201, res.text);
    mohId = res.body.data.id;
    assert.ok(fs.existsSync(path.join(env.VOICEMAIL_DIR, 'portal-media', 'tenant-1', 'moh', 'jazz', 'jazz.wav')));
  });

  test('anything that is not audio, too large, or a duplicate is refused with what to do', async () => {
    let res = await call('/media', { token: tokens.admin, method: 'POST', body: { kind: 'prompt', name: 'doc', filename: 'notes.wav', data: b64(Buffer.from('this is a renamed text document, not audio at all')) } });
    assert.equal(res.status, 422);
    res = await call('/media', { token: tokens.admin, method: 'POST', body: { kind: 'prompt', name: 'list', filename: 'x.m3u8', data: b64(Buffer.from('#EXTM3U\n#EXTINF:1,\nfile:///etc/passwd\n')) } });
    assert.equal(res.status, 422);
    res = await call('/media', { token: tokens.admin, method: 'POST', body: { kind: 'prompt', name: 'big', data: 'A'.repeat(17 * 1024 * 1024) } });
    assert.ok(res.status === 413, `expected 413, got ${res.status}`);
    res = await call('/media', { token: tokens.admin, method: 'POST', body: { kind: 'prompt', name: 'main-greeting', data: b64(laptopWav(1)) } });
    assert.equal(res.status, 409);
    res = await call('/media', { token: tokens.admin, method: 'POST', body: { kind: 'prompt', name: '../../etc', data: b64(laptopWav(1)) } });
    assert.equal(res.status, 201, res.text);
    assert.equal(res.body.data.name, 'etc');
    assert.ok(!fs.existsSync(path.join(dir, 'etc.wav')));
    res = await call('/media', { token: tokens.admin, method: 'POST', body: { kind: 'prompt', name: '!!!', data: b64(laptopWav(1)) } });
    assert.equal(res.status, 422);
  });

  test('a WAV that lies about its rate is refused, and the server is still answering', async () => {
    const lie = laptopWav(1);
    lie.writeUInt32LE(1, 24); // one sample a second
    let res = await call('/media', { token: tokens.admin, method: 'POST', body: { kind: 'prompt', name: 'liar', data: b64(lie) } });
    assert.equal(res.status, 422);
    lie.writeUInt32LE(0, 24);
    res = await call('/media', { token: tokens.admin, method: 'POST', body: { kind: 'prompt', name: 'liar', data: b64(lie) } });
    assert.equal(res.status, 422);
    assert.equal((await call('/health')).status, 200);
    // "false" means false: an existing name is not overwritten.
    res = await call('/media', { token: tokens.admin, method: 'POST', body: { kind: 'prompt', name: 'main-greeting', replace: 'false', data: b64(laptopWav(1)) } });
    assert.equal(res.status, 409);
  });

  test('only an administrator uploads or deletes; nobody reaches another account\'s file', async () => {
    assert.equal((await call('/media', { token: tokens.user, method: 'POST', body: { kind: 'prompt', name: 'x', data: b64(laptopWav(1)) } })).status, 403);
    // Played by anyone on the account, as audio.
    const play = await call(`/media/${promptId}/audio`, { token: tokens.user });
    assert.equal(play.status, 200);
    assert.equal(play.type, 'audio/wav');
    // Not by another account, which also does not see it listed.
    assert.equal((await call(`/media/${promptId}/audio`, { token: tokens.other })).status, 404);
    assert.equal((await call(`/media/${promptId}`, { token: tokens.other, method: 'DELETE' })).status, 404);
    assert.equal((await call('/media', { token: tokens.other })).body.data.length, 0);
  });

  test('a name is checked when a queue, a menu or the account names it', async () => {
    let res = await call('/queues/1', { token: tokens.admin, method: 'PATCH', body: { music_class: 'moh:jaz' } });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /No hold music called "jaz"/);
    res = await call('/queues/1', { token: tokens.admin, method: 'PATCH', body: { music_class: 'prompt:main-greeting' } });
    assert.equal(res.status, 422);
    res = await call('/queues/1', { token: tokens.admin, method: 'PATCH', body: { music_class: 'moh:jazz', periodic_announce: 'prompt:main-greeting' } });
    assert.equal(res.status, 200, res.text);
    // Sunrise has uploaded nothing: Acme's name means nothing on its account.
    res = await call('/queues/3', { token: tokens.other, method: 'PATCH', body: { music_class: 'moh:jazz' } });
    assert.equal(res.status, 422);
    res = await call('/media/settings', { token: tokens.other, method: 'PUT', body: { moh_class: 'moh:jazz' } });
    assert.equal(res.status, 422);
    res = await call('/media/settings', { token: tokens.admin, method: 'PUT', body: { moh_class: 'moh:jazz', after_hours_prompt: 'prompt:main-greeting' } });
    assert.equal(res.status, 200, res.text);
    res = await call('/media/settings', { token: tokens.admin, method: 'PUT', body: { after_hours_prompt: '/etc/passwd' } });
    assert.equal(res.status, 422);
    // Another account's uploaded class, by the name the switch knows it by.
    res = await call('/queues/1', { token: tokens.admin, method: 'PATCH', body: { music_class: 't2-anything' } });
    assert.equal(res.status, 422);
    // Stored trimmed, so "used by" finds it.
    res = await call('/queues/2', { token: tokens.admin, method: 'PATCH', body: { music_class: 'moh:jazz ' } });
    assert.equal(res.status, 200, res.text);
    const jazz = (await call('/media', { token: tokens.admin })).body.data.find((m) => m.name === 'jazz');
    assert.ok(jazz.used_by.some((u) => u.label.includes('701')), JSON.stringify(jazz.used_by));
    const ivrs = (await call('/routing/ivrs', { token: tokens.admin })).body.data;
    if (ivrs.length) {
      res = await call(`/routing/ivrs/${ivrs[0].id}`, { token: tokens.admin, method: 'PATCH', body: { greeting: 'prompt:nope' } });
      assert.equal(res.status, 422);
    }
  });

  test('the switch plays the account\'s own files, and only its own', async () => {
    process.env.DB_PATH = env.DB_PATH;
    process.env.VOICEMAIL_DIR = env.VOICEMAIL_DIR;
    const ast = await import('../src/services/asterisk.js');
    const { renderQueuesConf } = await import('../src/services/queue-config.js');
    const { renderMusicOnHold, musicOnHoldWithInclude } = await import('../src/services/media.js');
    const q = renderQueuesConf();
    const acme = q.slice(q.indexOf('[acme-700]'), q.indexOf('\n[', q.indexOf('[acme-700]') + 1));
    assert.match(acme, /^musicclass = t1-jazz$/m);
    assert.match(acme, new RegExp(`^periodic-announce = ${env.VOICEMAIL_DIR.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/portal-media/tenant-1/prompts/main-greeting$`, 'm'));
    const moh = renderMusicOnHold();
    assert.match(moh, /^\[t1-jazz\]\nmode=files\ndirectory=.*\/portal-media\/tenant-1\/moh\/jazz$/m);
    assert.match(ast.renderPjsipConf(1), /^moh_suggest=t1-jazz$/m);
    // The queue's own channel names the class the switch has, not moh:jazz.
    assert.match(ast.renderDialplan(1), /Set\(CHANNEL\(musicclass\)=t1-jazz\)/);
    assert.doesNotMatch(ast.renderDialplan(1), /musicclass\)=moh:/);
    assert.doesNotMatch(ast.renderPjsipConf(2), /moh_suggest/);
    // The include is added once, and the rest of the switch's file kept.
    const stock = '[default]\nmode=files\ndirectory=moh\n';
    const once = musicOnHoldWithInclude(stock);
    assert.ok(once.startsWith(stock));
    assert.equal(musicOnHoldWithInclude(once), null);
    assert.equal(musicOnHoldWithInclude('[default]\n#include musiconhold_portal.conf\n'), null);
  });

  test('a file that disappears shows as broken, and calls carry on without it', async () => {
    fs.rmSync(path.join(env.VOICEMAIL_DIR, 'portal-media', 'tenant-1', 'prompts', 'main-greeting.wav'));
    const queue = (await call('/queues/1', { token: tokens.admin })).body.data;
    assert.ok(queue.media_problems.some((p) => p.field === 'periodic_announce' && /missing/.test(p.problem)), JSON.stringify(queue.media_problems));
    const list = (await call('/media', { token: tokens.admin })).body.data;
    assert.equal(list.find((m) => m.id === promptId).present, false);
    const { renderQueuesConf } = await import('../src/services/queue-config.js');
    assert.doesNotMatch(renderQueuesConf(), /main-greeting/);

    // Deleting one that is used says what it was used by.
    const res = await call(`/media/${mohId}`, { token: tokens.admin, method: 'DELETE' });
    assert.equal(res.status, 200);
    assert.ok(res.body.now_broken.some((u) => u.type === 'queue'));
    const ast = await import('../src/services/asterisk.js');
    assert.doesNotMatch(ast.renderPjsipConf(1), /moh_suggest/);
  });
});
