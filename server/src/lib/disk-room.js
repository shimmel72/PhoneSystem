import fs from 'node:fs';
import path from 'node:path';

/**
 * Whether there is room on the disk for something people send, as against
 * something the telephones need.
 *
 * A full disk stops the portal, voicemail and the phones' registrations, so
 * the line is drawn where the watchdog begins to warn (DISK in
 * scripts/lib/watchdog.mjs, and server/test/chat-files.test.js holds the two
 * together): nothing sent in chat takes the disk below it, and once anything
 * else has, nothing more is taken. CHAT_MIN_FREE_MB draws it somewhere else.
 */
const GB = 1024 ** 3;

export function leaveFree(total, env = process.env) {
  const set = String(env.CHAT_MIN_FREE_MB ?? '').trim();
  if (/^\d+$/.test(set)) return Number(set) * 1024 * 1024;
  return Math.max(GB, Math.min(total * 0.15, 100 * GB));
}

/** `statfs` answers what fs.statfsSync does; it is there for the tests. */
export function roomFor(bytes, dir, { statfs = fs.statfsSync, env = process.env } = {}) {
  let at = path.resolve(dir);
  for (;;) {
    try {
      const st = statfs(at);
      const size = Number(st.bsize);
      return Number(st.bavail) * size - bytes >= leaveFree(Number(st.blocks) * size, env);
    } catch {
      // Not made yet: the disk it will be made on.
      const up = path.dirname(at);
      // A filesystem that does not say is not a reason to refuse everything.
      if (up === at) return true;
      at = up;
    }
  }
}
