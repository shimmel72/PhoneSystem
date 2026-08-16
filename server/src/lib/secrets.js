import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Encryption at rest for the credentials that cannot be hashed.
 *
 * A password we *verify* gets hashed -- that is every human login here, and
 * bcrypt handles those. These are different: a SIP password, a voicemail PIN,
 * a trunk password and a carrier account PIN are secrets the switch has to
 * *present*, so something has to be able to read them back. A hash is one-way
 * on purpose, which is exactly what makes it the wrong tool.
 *
 * So: AES-256-GCM, key outside the database. That protects the threat that
 * actually applies -- a stolen database file, a leaked backup, a dump pasted
 * into a ticket -- and keeps registration and voicemail working.
 *
 * GCM rather than CBC because it authenticates: a modified ciphertext fails
 * to decrypt rather than yielding plausible rubbish that ends up in a
 * generated pjsip.conf.
 *
 * The stored form carries its own version and nonce:
 *
 *   enc:v1:<iv-b64>:<tag-b64>:<ciphertext-b64>
 *
 * which does two things. Encrypted and plaintext values are told apart by
 * looking, so decrypting a row written before this shipped returns it
 * unchanged instead of throwing -- an upgrade does not need a flag day. And
 * the version means a future key rotation or algorithm change can read what
 * came before it.
 */

const PREFIX = 'enc:v1:';

/**
 * The key, from the environment or a file beside the database.
 *
 * SECRET_KEY is the one to use in production: put it somewhere the database
 * backup does not go, and a stolen dump is useless.
 *
 * Without it, a key is generated once into data/secret.key at 0600. That is
 * weaker -- anyone taking the whole directory takes both halves -- but it is
 * meaningfully better than plaintext columns, and it means an existing
 * install upgrades and keeps working rather than refusing to start over a
 * variable nobody knew to set. The doctor says which of the two is in use.
 */
let cached = null;

export function secretKey() {
  if (cached) return cached;

  const fromEnv = process.env.SECRET_KEY;
  if (fromEnv) {
    // Accept a hex or base64 key of the right length, or any passphrase --
    // hashed to 32 bytes so a short one is still a valid AES key rather than
    // a startup crash.
    cached =
      /^[0-9a-f]{64}$/i.test(fromEnv)
        ? Buffer.from(fromEnv, 'hex')
        : crypto.createHash('sha256').update(fromEnv).digest();
    return cached;
  }

  const file = path.join(keyDir(), 'secret.key');
  try {
    cached = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
    if (cached.length === 32) return cached;
  } catch {
    // Falls through to generating one.
  }
  const made = crypto.randomBytes(32);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, made.toString('hex'), { mode: 0o600 });
  console.log(
    `[secrets] generated an encryption key at ${file}. Back it up: without it, ` +
      'stored SIP passwords and PINs cannot be read back. Set SECRET_KEY in the ' +
      'environment to keep it away from the database instead.',
  );
  cached = made;
  return cached;
}

/**
 * Where the key file lives: beside the database, always.
 *
 * Resolved against the server directory exactly as db/index.js resolves
 * DB_PATH, and for the same reason it says there -- resolving a relative path
 * against the current directory makes the launch command part of the answer.
 * systemd starts from one place and a shell from another, so `DB_PATH=./data/
 * phonesystem.db` would have put the key in one directory and the database it
 * belongs to in a different one, each looking fine on its own.
 *
 * That is exactly the bug the database comment warns about, reintroduced here
 * a few hundred lines away. Same expression now, so the two cannot diverge.
 */
function keyDir() {
  const SERVER_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const dbPath = process.env.DB_PATH;
  return dbPath
    ? path.dirname(path.resolve(SERVER_ROOT, dbPath))
    : path.join(SERVER_ROOT, 'data');
}

/** Whether a stored value is already encrypted. */
export const isEncrypted = (value) => typeof value === 'string' && value.startsWith(PREFIX);

/**
 * Encrypts a secret for storage. Idempotent: something already encrypted is
 * returned untouched, so a migration that runs twice does not double-wrap.
 */
export function encrypt(plain) {
  if (plain === null || plain === undefined || plain === '') return plain ?? '';
  if (isEncrypted(plain)) return plain;

  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', secretKey(), iv);
  const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return (
    PREFIX +
    [iv.toString('base64'), cipher.getAuthTag().toString('base64'), ct.toString('base64')].join(':')
  );
}

/**
 * Reads a secret back.
 *
 * A value with no prefix is returned as-is: that is a row written before this
 * shipped, and treating it as an error would take a working phone system down
 * on upgrade rather than migrating it.
 */
export function decrypt(stored) {
  if (!isEncrypted(stored)) return stored ?? '';
  const [ivB64, tagB64, ctB64] = stored.slice(PREFIX.length).split(':');
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', secretKey(), Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    // Wrong key, or a tampered row. Returning empty would generate a config
    // with a blank password and look like a working deployment, so this is
    // loud instead -- a phone that cannot register is easier to diagnose than
    // one that registers as nobody.
    throw new Error(
      'Could not decrypt a stored credential. SECRET_KEY does not match the one ' +
        'that wrote it, or data/secret.key has been replaced.',
    );
  }
}
