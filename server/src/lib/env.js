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
    return { readable: err.code === 'ENOENT', lost: [], culprit: null, odd: [], shadowed: [] };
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
  const lines = String(raw).split(/\r?\n/);
  const KEY = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;
  // A setting, as people actually write them: upper snake case with something
  // after the `=`. Used only for lines *inside* a quoted value, where the
  // question is "did this eat a real setting" and the permissive form gives
  // the wrong answer -- a base64 continuation line like `d29ybGQ=` matches
  // KEY perfectly and is not a setting at all.
  const SETTING = /^\s*[A-Z][A-Z0-9_]*\s*=\s*\S/;

  const inFile = new Set();
  const swallowed = [];
  let culprit = null;

  // Walked with an eye on quotes, rather than line by line. A quoted value may
  // legitimately span lines -- a private key, a certificate -- and every line
  // of it must not be mistaken for a setting. What distinguishes the fault
  // from the feature is not the newline, it is whether a *setting* is inside.
  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) {
      i++;
      continue;
    }
    const m = KEY.exec(line);
    if (!m) {
      i++;
      continue;
    }
    inFile.add(m[1]);

    const value = line.slice(line.indexOf('=') + 1).trimStart();
    const quote = '"\'`'.includes(value[0]) ? value[0] : null;
    if (!quote || value.slice(1).includes(quote)) {
      i++;
      continue;
    }

    // Open quote. Consume to its close, or to the end of the file, noting any
    // real setting that disappears on the way.
    for (i++; i < lines.length && !lines[i].includes(quote); i++) {
      if (SETTING.test(lines[i])) {
        swallowed.push(lines[i].trim().split('=')[0].trim());
        culprit = m[1];
      }
    }
    if (i < lines.length && SETTING.test(lines[i]) && !lines[i].trimStart().startsWith(quote)) {
      swallowed.push(lines[i].trim().split('=')[0].trim());
      culprit = m[1];
    }
    i++;
  }

  const lost = [...new Set([...swallowed, ...[...inFile].filter((key) => !(key in parsed))])];

  /**
   * Lines that mean to be a setting and are not one.
   *
   * The check above only sees a key it can recognise, so a line whose *name*
   * is malformed is invisible to it -- it is not "lost", it was never a
   * setting at all. That happens for one reason in practice: a character that
   * does not show up. A non-breaking space or a zero-width space, picked up
   * pasting from a browser or a chat window, makes `SIP_REGISTRAR_HOST=x`
   * look exactly right in an editor and parse as nothing at all.
   *
   * Restricted to lines carrying a character outside printable ASCII, so an
   * ordinary continuation line inside a deliberate multiline value -- a
   * base64 key, a certificate -- is never mistaken for one of these.
   */
  const odd = [];
  lines.forEach((line, i) => {
    if (!line.trim() || /^\s*#/.test(line) || KEY.test(line)) return;
    if (!line.includes('=')) return;
    // eslint-disable-next-line no-control-regex
    if (!/[^\x20-\x7e\t]/.test(line)) return;
    odd.push({
      line: i + 1,
      // Named, not printed: the whole problem is that printing it shows
      // nothing. U+00A0 is the one people actually hit.
      characters: [...new Set([...line].filter((c) => /[^\x20-\x7e\t]/.test(c)))]
        .map((c) => `U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`)
        .join(' '),
    });
  });

  /**
   * A setting written twice, where the later line wins and says something
   * different.
   *
   * dotenv keeps the last assignment, and `server/.env.example` ships every
   * key with an empty placeholder -- so the documented way to switch a
   * transport, adding `MAIL_DRIVER=telnyx`, silently does nothing when the
   * line lands above the placeholder `MAIL_DRIVER=` that was already there.
   * The portal then carries on with the previous transport and every screen
   * says the file is fine, because it is: the setting is plainly in it.
   *
   * Only differing values are reported. Two identical lines are untidy and
   * harmless, and flagging them would teach people to ignore this.
   */
  const seen = new Map();
  const shadowed = [];
  lines.forEach((line, i) => {
    const m = KEY.exec(line);
    if (!m || /^\s*#/.test(line)) return;
    const value = line.slice(line.indexOf('=') + 1).trim();
    const earlier = seen.get(m[1]);
    if (earlier && earlier.value !== value) {
      shadowed.push({ key: m[1], ignored: earlier.line, ignoredValue: earlier.value, wins: i + 1, value });
    }
    seen.set(m[1], { line: i + 1, value });
  });

  return { lost, culprit, odd, shadowed };
}
