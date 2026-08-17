import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

/**
 * Loads server/.env, wherever the process happens to have been started from.
 *
 * `import 'dotenv/config'` reads `.env` out of the current working directory,
 * which quietly makes the launch command part of the configuration. Start the
 * server from `server/` and it is configured; start it from the repository
 * root -- which is what `WorkingDirectory=/opt/phonesystem/app` with
 * `ExecStart=node server/src/index.js` does -- and it finds no file, loads
 * nothing, and carries on with defaults.
 *
 * Nothing about that failure looks like a missing file. The database falls
 * back to server/data/phonesystem.db, so migrations run and seed correctly
 * into a database nobody is looking at; the real one appears frozen. The mail
 * transport is absent, every carrier provider reads as simulated, and
 * JWT_SECRET is unset, which in production is a refusal to boot with a
 * message about a secret that is plainly set in the file.
 *
 * Resolved from this module instead, so the answer is the same from any
 * directory. Imported for its side effect, and it must be the first import in
 * any entry point: ESM evaluates imports before statements, so a dotenv call
 * placed in the body runs after `db/index.js` has already read DB_PATH.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(here, '..', '..', '.env') });

/** Where that file is, for anything that needs to say so out loud. */
export const ENV_FILE = path.join(here, '..', '..', '.env');

/**
 * Settings that are in the file and did not survive being read.
 *
 * A `.env` is not a format that fails loudly. One unterminated quote turns
 * every line after it into part of that value -- dotenv is doing exactly what
 * the syntax says -- and the result is a portal that starts cleanly with half
 * its configuration silently absent. Everything downstream then behaves as
 * though somebody had chosen the defaults on purpose: no registrar host, so
 * handsets are told to use a name with no DNS; no SECRET_KEY, so a fresh
 * encryption key is generated beside the database and the stored credentials
 * cannot be read; no carrier key, so every provider quietly reads as
 * simulated.
 *
 * Found by comparing the keys that *look* like assignments in the text
 * against the keys that came back from the parser. A line swallowed into a
 * multiline value still looks like an assignment in the file and is not one
 * afterwards, which is precisely the difference this needs to see.
 *
 * Costs one read of a small file, and only when something asks.
 */
export function envFileProblems() {
  let raw;
  try {
    raw = fs.readFileSync(ENV_FILE, 'utf8');
  } catch (err) {
    // Absent is not a problem this reports: a deployment configured entirely
    // through the environment is legitimate, and preflight already says what
    // is missing regardless of where it should have come from.
    return { readable: err.code !== 'ENOENT' ? false : true, lost: [], culprit: null };
  }

  return { readable: true, ...analyzeEnvText(raw) };
}

/**
 * The same question asked of a string, so it can be tested without a file.
 *
 * Kept separate deliberately: the tests must not write server/.env, because
 * `node --test` runs files in parallel and for the moment that file existed
 * it would be the configuration every other suite's spawned server read.
 */
export function analyzeEnvText(raw) {
  const parsed = dotenv.parse(raw);
  const inFile = new Set();
  for (const line of String(raw).split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue;
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (m) inFile.add(m[1]);
  }

  const lost = [...inFile].filter((key) => !(key in parsed));
  // The value that ate them: the only way a whole line disappears is by
  // becoming part of one, so a parsed value containing a newline names the
  // line to go and look at.
  const culprit = lost.length
    ? (Object.entries(parsed).find(([, v]) => String(v).includes('\n'))?.[0] ?? null)
    : null;

  return { lost, culprit };
}
