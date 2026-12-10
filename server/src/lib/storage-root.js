import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Where call recordings live, worked out from the settings alone.
 *
 * services/recording.js is where this is used and where everything else
 * imports it from. It is here as well, with nothing imported but `path`,
 * for the one caller that must not open the database to learn a directory
 * name: the mail module. The watchdog (scripts/watchdog.mjs) sends its
 * alerts through that module on the day the portal is down, and a full disk
 * or a damaged database -- two of the things it alerts about -- would
 * otherwise stop the alert at the import.
 */
const here = path.dirname(fileURLToPath(import.meta.url));

export function recordingsRoot() {
  return path.resolve(
    process.env.RECORDINGS_DIR || path.join(here, '..', '..', 'data', 'recordings'),
  );
}
