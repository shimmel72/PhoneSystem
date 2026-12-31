import fs from 'node:fs';
import path from 'node:path';
import { zipFiles } from './zip.js';

/**
 * The browser extension as one file: what is in `extension/`, with the name of
 * whoever's portal it is and its address written in. docs/browser-extension.md.
 *
 * Nothing is compiled and nothing is fetched, so that what a person installs is
 * what can be read here. Used by the portal, which gives it to whoever asks, and
 * by scripts/build-extension.mjs, for a store. Imports nothing of the server's
 * own data, so that the script needs no database.
 */

export const EXTENSION_DIR = path.resolve(import.meta.dirname, '../../../extension');
const FOLDER = EXTENSION_DIR;

/** A name that fits a browser's menu, without what would break the line. */
const oneLine = (s) => String(s ?? '').replace(/[\p{C}\p{Z}]+/gu, ' ').trim().slice(0, 40);

function filesIn(folder, below = '') {
  return fs.readdirSync(path.join(folder, below), { withFileTypes: true })
    .filter((f) => !f.name.startsWith('.'))
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((f) => (f.isDirectory() ? filesIn(folder, `${below}${f.name}/`) : f.isFile() ? [`${below}${f.name}`] : []));
}

/** `null` where this server was put together without it. */
export function extensionZip({ name = '', address = '', folder = FOLDER } = {}) {
  if (!fs.existsSync(path.join(folder, 'manifest.json'))) return null;
  const brand = oneLine(name);
  const data = filesIn(folder).map((file) => {
    const raw = fs.readFileSync(path.join(folder, file));
    if (file === 'manifest.json' && brand) {
      const manifest = JSON.parse(raw);
      manifest.name = `${brand} calling`;
      manifest.action.default_title = manifest.name;
      return { name: file, data: `${JSON.stringify(manifest, null, 2)}\n` };
    }
    if (file === 'portal.js') return { name: file, data: `${String(raw).split('\n// ---\n')[0]}\n// ---\nself.PORTAL = ${JSON.stringify({ name: brand, address: String(address) })};\n` };
    return { name: file, data: raw };
  });
  const word = brand.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return { name: `${word ? `${word}-` : ''}calling-extension.zip`, data: zipFiles(data) };
}
