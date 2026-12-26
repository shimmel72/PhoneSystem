import path from 'node:path';

/**
 * Where the portal's database is: the one rule, for the server and for every
 * tool that has to find the same file.
 *
 * DB_PATH if it is set, and server/data/phonesystem.db if not. A relative
 * DB_PATH is measured from the server directory, not from wherever the
 * command was typed: systemd starts from the repository root and a shell
 * usually from server/, so the same setting named two different files.
 *
 * It is a file of its own, with nothing imported but `path`, because the
 * failover tools had a copy of the rule with the wrong file name in it. They
 * reported a healthy server's database as missing, and would have replicated
 * a file nothing writes to.
 */
export const SERVER_DIR = path.join(import.meta.dirname, '..', '..');

export function databasePath(env = process.env, serverDir = SERVER_DIR) {
  const set = String(env.DB_PATH ?? '').trim();
  return set ? path.resolve(serverDir, set) : path.join(serverDir, 'data', 'phonesystem.db');
}
