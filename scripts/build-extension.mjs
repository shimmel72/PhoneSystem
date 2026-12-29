#!/usr/bin/env node
/**
 * The browser extension as one file, for the Chrome Web Store or Edge Add-ons,
 * or to hand out. docs/browser-extension.md.
 *
 *   npm run build:extension -- --name "Skyway" --address https://portal.example.com
 *
 * The portal gives out the same file by itself, with its own name and address,
 * at /api/click/extension.zip. This is for whoever wants another name or puts
 * it in a store. Without --address each person types it when they connect.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { extensionZip } from '../server/src/lib/browser-extension.js';

const USE = 'node scripts/build-extension.mjs [--name "Your company"] [--address https://portal.example.com] [--out file.zip]';

let given;
try {
  given = parseArgs({ options: { name: { type: 'string', default: '' }, address: { type: 'string', default: '' }, out: { type: 'string' } } }).values;
} catch (err) {
  console.error(`${err.message}\n${USE}`);
  process.exit(1);
}

let address = '';
if (given.address) {
  const url = URL.parse(given.address);
  const here = url && ['localhost', '127.0.0.1'].includes(url.hostname);
  if (!url || !(url.protocol === 'https:' || (url.protocol === 'http:' && here))) {
    console.error('The address has to start with https://. The extension does not talk to a portal that others on the way could read.');
    process.exit(1);
  }
  address = url.origin;
}
const file = extensionZip({ name: given.name, address });
if (!file) {
  console.error('There is no extension/ folder here. Run this from a full copy of the project.');
  process.exit(1);
}
const out = path.resolve(given.out ?? file.name);
fs.writeFileSync(out, file.data);
console.log(`${out}  ${Math.round(file.data.length / 1024)} KB`);
console.log('To try it: unpack it into a folder, open chrome://extensions, switch on Developer mode, press "Load unpacked".');
