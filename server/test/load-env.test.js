import { test, describe, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadEnv } from '../../scripts/lib/load-env.mjs';

/**
 * The .env reader the standalone scripts use.
 *
 * It has to agree with dotenv, which is what the server reads the same file
 * with. When it did not, the symptom was a key that the portal was happily
 * using and `telnyx:smoke` insisted was unset -- because `.env.example` ships
 * every key with an empty placeholder, and appending a line (the documented
 * way to add one) left two entries with the first winning here and the last
 * winning in the server.
 */

const KEY = 'TELNYX_API_KEY';
let dir;

const write = (body) => {
  const file = path.join(dir, `${Math.random().toString(36).slice(2)}.env`);
  fs.writeFileSync(file, body);
  return file;
};

describe('reading server/.env from a script', () => {
  beforeEach(() => {
    dir ??= fs.mkdtempSync(path.join(os.tmpdir(), 'env-test-'));
    delete process.env[KEY];
    delete process.env.OTHER_VALUE;
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('a key appended below the template placeholder is the one that counts', () => {
    // Exactly what `cp .env.example .env` followed by `echo KEY=... >> .env`
    // produces -- and what the script's own usage text tells you to do.
    loadEnv(write(`${KEY}=\nSMTP_HOST=\n${KEY}=KEYreal123\n`));
    assert.equal(process.env[KEY], 'KEYreal123');
  });

  test('a later line wins, matching dotenv', () => {
    loadEnv(write(`${KEY}=first\n${KEY}=second\n`));
    assert.equal(process.env[KEY], 'second');
  });

  test('an exported value still overrides the file', () => {
    process.env[KEY] = 'from-the-shell';
    loadEnv(write(`${KEY}=from-the-file\n`));
    assert.equal(process.env[KEY], 'from-the-shell');
  });

  test('an exported blank does not shadow the file', () => {
    // Nobody exports an empty key deliberately, and letting it win is the
    // same silent failure wearing a different hat.
    process.env[KEY] = '';
    loadEnv(write(`${KEY}=from-the-file\n`));
    assert.equal(process.env[KEY], 'from-the-file');
  });

  test('comments, blank lines and quotes are handled', () => {
    loadEnv(write(`# ${KEY}=commented-out\n\n${KEY}="quoted-value"\n`));
    assert.equal(process.env[KEY], 'quoted-value');
  });

  test('a file edited on Windows does not leave a carriage return on the value', () => {
    // A trailing \r travels into an Authorization header and the far end
    // rejects it with something that has nothing to do with the real problem.
    loadEnv(write(`${KEY}=KEYcrlf\r\nOTHER_VALUE=x\r\n`));
    assert.equal(process.env[KEY], 'KEYcrlf');
  });

  test('a missing file is not an error', () => {
    assert.deepEqual(loadEnv(path.join(dir, 'nope.env')), {});
  });
});
