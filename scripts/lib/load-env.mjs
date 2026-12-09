import fs from 'node:fs';

/**
 * Minimal .env reader for the standalone scripts.
 *
 * Deliberately not the dotenv package: a script here has to be runnable from
 * a fresh checkout, before the workspaces are installed. But it has to agree
 * with dotenv, because the server reads the same file with it -- and a loader
 * that disagrees produces the worst kind of bug, where a setting works for
 * one half of the system and is invisible to the other.
 *
 * That is not hypothetical. The earlier version took the *first* occurrence
 * of a key while dotenv takes the last, and `server/.env.example` ships every
 * key with an empty placeholder. So the documented way to add a key --
 * appending a line -- left the empty placeholder winning here and the real
 * value winning in the server. The script reported the key as unset while the
 * portal was using it.
 */
export function loadEnv(file) {
  if (!fs.existsSync(file)) return {};

  const parsed = parseEnv(fs.readFileSync(file, 'utf8'));

  for (const [key, value] of Object.entries(parsed)) {
    // A real value already exported wins, so `KEY=... node script.mjs` still
    // overrides the file. An *empty* one does not: nobody exports a blank
    // deliberately, and letting it shadow the file is the same silent failure
    // in a different costume.
    if (!process.env[key]) process.env[key] = value;
  }
  return parsed;
}

/**
 * What a .env holds, and nothing done with it.
 *
 * For the script that reads a server/.env which is not this server's -- the
 * copy inside a backup -- and must not have that file's DB_PATH become its
 * own.
 */
export function parseEnv(text) {
  const parsed = {};
  // Split on either ending. Splitting on "\n" alone leaves a "\r" on every
  // line of a file edited on Windows, and that is not the cosmetic problem it
  // sounds like: "." does not match "\r" in a JavaScript regex and "$"
  // without /m matches only the end of the string, so the pattern below fails
  // on every single line and the entire file is silently ignored. A key that
  // is plainly there reads as unset.
  for (const line of String(text).split(/\r?\n/)) {
    if (line.trimStart().startsWith('#')) continue;
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    // Later lines win, matching dotenv.
    parsed[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return parsed;
}
