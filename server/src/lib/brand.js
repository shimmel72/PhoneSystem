import fs from 'node:fs';
import path from 'node:path';
import { DB_PATH } from '../db/index.js';
import { platformSetting } from './platform-settings.js';
import { useChosenPlatformName } from './email-layout.js';

/**
 * What the platform is called, in one place.
 *
 * Before this there were two names: the portal said "Skyway" (hard-coded in
 * the web app, the tab title and the authenticator-app label) while the
 * emails said PLATFORM_NAME, "Cloud Pathway" by default. Now the operator
 * sets one name under Settings → Branding and every surface uses it: the
 * portal, the tab, the sign-in page, the authenticator label and the emails.
 *
 * Until it is set, each surface keeps exactly what it said before -- the
 * portal "Skyway", the emails PLATFORM_NAME or "Cloud Pathway", the
 * authenticator MFA_ISSUER or "Skyway" -- so an update changes no name on a
 * server whose owner has not chosen one.
 */

export const LEGACY_PORTAL_NAME = 'Skyway';

/** The name set in the portal, or '' when nobody has set one. */
export const chosenName = () => String(platformSetting('brand_name') ?? '').trim().slice(0, 60);

// The emails take the chosen name too, ahead of PLATFORM_NAME.
useChosenPlatformName(chosenName);

/** The name the portal shows. */
export const portalName = () => chosenName() || LEGACY_PORTAL_NAME;

/** The label an authenticator app files the sign-in code under. */
export const mfaIssuer = () => String(process.env.MFA_ISSUER ?? '').trim() || chosenName() || LEGACY_PORTAL_NAME;

/** Only a hex colour is ever stored or sent back. */
export const hexColor = (value) => {
  const v = String(value ?? '').trim();
  return /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : '';
};

export const brandColor = () => hexColor(platformSetting('brand_color'));

// ------------------------------------------------------------------ images ---

/**
 * Pictures people upload for the brand: a favicon for the platform, a logo
 * for each reseller.
 *
 * Raster only, told by the file's first bytes and never by its name or the
 * type the browser claimed. No SVG: an SVG is a document that can carry
 * script, and one served from the portal's own address would run with the
 * portal's privileges in the browser of anybody who opened it.
 */
const KINDS = [
  { type: 'image/png', test: (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { type: 'image/jpeg', test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { type: 'image/x-icon', test: (b) => b.length > 4 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0 },
];

export const imageKind = (buffer) => KINDS.find((k) => k.test(buffer))?.type ?? '';

/** Where uploaded brand images live: beside the database, in brand/. */
export const brandDir = () => path.join(path.dirname(path.resolve(DB_PATH)), 'brand');

export const imagePath = (name) => path.join(brandDir(), name.replace(/[^a-z0-9-]/gi, ''));

export function saveImage(name, buffer) {
  fs.mkdirSync(brandDir(), { recursive: true });
  const target = imagePath(name);
  const temp = `${target}.tmp-${process.pid}`;
  fs.writeFileSync(temp, buffer, { mode: 0o640 });
  fs.renameSync(temp, target);
}

export function removeImage(name) {
  fs.rmSync(imagePath(name), { force: true });
}

/** A hostname as a browser sends it in Host, or '' when it is not one. */
export function hostname(value) {
  const host = String(value ?? '').trim().toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
  if (host.length > 253) return '';
  return /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host) ? host : '';
}
