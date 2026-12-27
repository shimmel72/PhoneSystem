import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The addresses this phone system sends sound from, as phones outside are told
 * them. The switch's own settings say it when it is behind address
 * translation; otherwise it is the machine's own.
 */
export function mediaAddresses({ etc = process.env.ASTERISK_ETC || '/etc/asterisk', interfaces = os.networkInterfaces() } = {}) {
  const told = new Set();
  const dirs = [etc, path.join(etc, 'pjsip.d')];
  for (const dir of dirs) {
    let names = [];
    try {
      names = fs.readdirSync(dir).filter((n) => /^pjsip.*\.conf$/.test(n) || (dir !== etc && n.endsWith('.conf')));
    } catch {
      continue;
    }
    for (const name of names) {
      try {
        const text = fs.readFileSync(path.join(dir, name), 'utf8');
        for (const m of text.matchAll(/^\s*external_media_address\s*=\s*(\d+\.\d+\.\d+\.\d+)\b/gm)) told.add(m[1]);
      } catch {
        // Not readable by whoever is asking; the machine's own addresses are used.
      }
    }
  }
  if (told.size) return [...told];
  return Object.values(interfaces).flat().filter((n) => n && !n.internal && n.family === 'IPv4').map((n) => n.address);
}
