import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sameNumbers } from './helpers/same-numbers.js';
import { ASTERISK, NO_SWITCH } from './helpers/real-switch.js';

/**
 * Every recording the generated files name is one Asterisk comes with.
 *
 * A name that is not there is not an error anybody sees: the switch writes a
 * line in its log and the caller hears nothing, or half a sentence. Several
 * had been written from memory, and some were in the "extra" sounds that a
 * plain install does not have.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sounds-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.RECORDINGS_DIR = path.join(dir, 'recordings');
process.env.ASTERISK_SOUNDS_DIR = path.join(dir, 'sounds');
for (const name of ['AMI_HOST', 'ASTERISK_ETC']) delete process.env[name];

const SRC = path.join(import.meta.dirname, '..', 'src');
const CORE = new Set(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'core-sounds-en.txt'), 'utf8').split('\n').filter((l) => l && !l.startsWith('#')));

/** The recordings named in dialplan text, or in the code that writes it. */
function soundsIn(text) {
  const found = new Set();
  const add = (list) => {
    for (const name of String(list).split('&').map((s) => s.trim())) {
      // Uploads are whole paths, and the operator's own are under custom/.
      if (/^[a-z0-9][a-z0-9/_-]*$/i.test(name) && !name.startsWith('custom/')) found.add(name);
    }
  };
  for (const line of text.split('\n')) {
    if (/^\s*(\*|\/\/|;)/.test(line)) continue;
    for (const m of line.matchAll(/\b(?:Playback|Background|BackGround|ControlPlayback)\(([^,)`']*)/g)) add(m[1]);
    for (const m of line.matchAll(/\bRead\(\w+,([^,)`']*)/g)) add(m[1]);
    for (const m of line.matchAll(/\b(?:Dial|Page)\(.*?\bA\(([^)$]*)\)/g)) add(m[1]);
    for (const m of line.matchAll(/\bSet\(\w*ANNOUNCE\w*=([^)`'$]*)/g)) add(m[1]);
    for (const m of line.matchAll(/^(?:announce|periodic-announce|queue-[a-z-]+|sound_\w+|courtesytone) *= *(.*)$/g)) add(m[1]);
  }
  return found;
}

let render;
let db;
before(async () => {
  let migrate;
  ({ db, migrate } = await import('../src/db/index.js'));
  migrate();
  sameNumbers(db);
  render = {
    ...(await import('../src/services/asterisk.js')), ...(await import('../src/services/queue-config.js')),
  };
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const everything = () => [
  ...db.prepare('SELECT id FROM tenants').all().map((t) => render.renderDialplan(t.id)),
  render.renderOutbound(), render.renderFromPstn(), render.renderQueuesConf(), render.renderVoicemailConf(), render.renderParkingConf(), render.renderFeatures(),
].join('\n');

const missing = (names) => [...names].filter((n) => !CORE.has(n));

describe('the recordings the switch is told to play', () => {
  test('in the files as written, for accounts with everything switched on', () => {
    const named = soundsIn(everything());
    assert.ok(named.size > 20, [...named].join(' '));
    assert.deepEqual(missing(named), []);
    // An account that may not call out hears a reason, and it is there too.
    db.prepare("UPDATE tenants SET status = 'suspended' WHERE id = 1").run();
    assert.deepEqual(missing(soundsIn(everything())), []);
    db.prepare("UPDATE tenants SET status = 'active' WHERE id = 1").run();
  });

  test('in every line of code that writes one, whether or not an account uses it', () => {
    const wrong = [];
    for (const f of fs.readdirSync(path.join(SRC, 'services')).filter((n) => n.endsWith('.js'))) {
      const text = fs.readFileSync(path.join(SRC, 'services', f), 'utf8');
      for (const name of missing(soundsIn(text))) wrong.push(`${f}: ${name}`);
      // The phone codes' replies are in a table of their own.
      for (const m of text.matchAll(/\breply: '([^']+)'/g)) for (const name of m[1].split('&')) if (!CORE.has(name)) wrong.push(`${f}: ${name}`);
    }
    assert.deepEqual(wrong, []);
    for (const list of [render.STOCK_LOGIN_PROMPT, render.STOCK_RESTRICTED_PROMPT, render.REFUSED_PROMPT]) {
      assert.deepEqual(missing(list.split('&')), []);
    }
  });

  test('a mailbox login says "please enter your" only where that is installed', () => {
    assert.equal(render.mailboxLoginPrompt(), 'vm-extension&vm-then-pound');
    fs.mkdirSync(path.join(dir, 'sounds', 'en', 'custom'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'sounds', 'en', 'please-enter-your.gsm'), '');
    assert.equal(render.mailboxLoginPrompt(), 'please-enter-your&vm-extension&vm-then-pound');
    fs.writeFileSync(path.join(dir, 'sounds', 'en', 'custom', 'vm-welcome.wav'), '');
    assert.equal(render.mailboxLoginPrompt(), 'custom/vm-welcome');
    fs.rmSync(path.join(dir, 'sounds'), { recursive: true });
  });

  test('and this Asterisk has them', { skip: NO_SWITCH }, (t) => {
    const roots = [path.join(path.dirname(ASTERISK), '..', 'var/lib/asterisk/sounds'), '/usr/share/asterisk/sounds', '/var/lib/asterisk/sounds'];
    const folder = roots.flatMap((r) => ['en', 'en_US_f_Allison'].map((l) => path.join(r, l))).find((d) => fs.existsSync(path.join(d, 'letters')));
    if (!folder) return t.skip('its recordings are not installed');
    const here = (name) => {
      const at = path.join(folder, path.dirname(name));
      return fs.existsSync(at) && fs.readdirSync(at).some((f) => f.replace(/\.\w+$/, '') === path.basename(name));
    };
    assert.deepEqual([...soundsIn(everything())].filter((n) => !here(n)), []);
  });
});
