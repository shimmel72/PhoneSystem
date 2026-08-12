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
