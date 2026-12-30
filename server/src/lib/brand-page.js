import fs from 'node:fs';
import { brandColor, chosenName, imagePath, portalName } from './brand.js';
import { platformSetting } from './platform-settings.js';
import { escapeHtml } from './email-layout.js';
import { providerBrand, resellerAt } from '../services/branding.js';

/**
 * The parts of the web app a browser reads before any of its code runs: the
 * page's title and the file that names an installed app.
 *
 * Both were fixed files, so a portal called something else installed itself
 * on people's phones and desktops as "Skyway", with Skyway's picture. Where
 * nobody has chosen a name they are still those files, byte for byte.
 */

/** Whose this address is, or null when it is the platform's and the platform has chosen no name. */
export function pageBrand(req) {
  const reseller = resellerAt(req.headers.host);
  if (reseller) return providerBrand({ reseller_id: reseller.id });
  if (!chosenName()) return null;
  return { platform: true, name: portalName(), color: brandColor(), logo_url: null };
}

/**
 * Where this portal is, for something handed out to be filled in with: the
 * browser extension, the Teams app. A provider's own address where it was asked
 * for there; otherwise the one the server was told, and without that the one it
 * was asked at.
 */
export function addressOf(req) {
  const asked = `${req.protocol}://${req.headers.host}`;
  const told = String(process.env.PUBLIC_BASE_URL ?? '').replace(/\/+$/, '');
  if (told && !resellerAt(req.headers.host)) return told;
  return /^https?:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(asked) ? asked : '';
}

/** How big a PNG says it is, or 0. A browser will not install an app whose picture is too small. */
function pngSide(name, type) {
  if (type !== 'image/png') return 0;
  try {
    const b = fs.readFileSync(imagePath(name));
    return Math.min(b.readUInt32BE(16), b.readUInt32BE(20));
  } catch {
    return 0;
  }
}

/** A square in the brand's colour with its initial: the picture for a brand that has uploaded none. */
export function initialIcon(brand) {
  const letter = escapeHtml([...String(brand?.name ?? '').trim()][0]?.toUpperCase() ?? '');
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">' +
    `<rect width="512" height="512" rx="96" fill="${brand?.color || '#3b82f6'}"/>` +
    '<text x="256" y="256" dy=".35em" text-anchor="middle" font-family="system-ui,-apple-system,Segoe UI,Roboto,sans-serif" ' +
    `font-size="300" font-weight="600" fill="#ffffff">${letter}</text></svg>`
  );
}

export function manifestFor(req) {
  const brand = pageBrand(req);
  if (!brand) return null;
  const icons = [];
  const reseller = resellerAt(req.headers.host);
  const picture = reseller
    ? { url: brand.logo_url, side: pngSide(`reseller-${reseller.id}`, reseller.logo_type) }
    : {
        url: `/api/brand/favicon?v=${encodeURIComponent(platformSetting('favicon_updated_at') ?? '')}`,
        side: pngSide('favicon', platformSetting('favicon_type')),
      };
  if (picture.url && picture.side >= 144) {
    icons.push({ src: picture.url, sizes: `${picture.side}x${picture.side}`, type: 'image/png' });
  }
  icons.push({ src: '/api/brand/icon.svg', sizes: 'any', type: 'image/svg+xml' });
  return {
    name: `${brand.name} — Cloud PBX Portal`,
    short_name: brand.name,
    description: 'Your cloud phone system.',
    start_url: '/',
    display: 'standalone',
    background_color: '#ffffff',
    theme_color: brand.color || '#3b82f6',
    icons,
  };
}

/** The app's page with the brand's name in its title, or null to send it as it is. */
export function shellFor(req, html) {
  const brand = pageBrand(req);
  if (!brand) return null;
  return html.replace(/<title>[^<]*<\/title>/, () => `<title>${escapeHtml(brand.name)} — Cloud PBX Portal</title>`);
}
