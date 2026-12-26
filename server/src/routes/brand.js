import fs from 'node:fs';
import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { logoUrl, providerBrand, resellerAt } from '../services/branding.js';
import { initialIcon, pageBrand } from '../lib/brand-page.js';
import { requireRole } from '../middleware/auth.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { platformSetting, setPlatformSetting } from '../lib/platform-settings.js';
import {
  brandColor, chosenName, hexColor, hostname, imageKind, imagePath, portalName, removeImage, saveImage,
} from '../lib/brand.js';

/**
 * The platform's name, colour and favicon, and each reseller's logo and
 * sign-in address.
 *
 * `publicRouter` answers without a session, because the sign-in page needs
 * to know whose it is before anybody has signed in. It says only what that
 * page shows: a name, a colour and where the pictures are.
 *
 * `router` is for the people who set them: the platform operator for the
 * platform's own, and for which address a reseller is reached at (that needs
 * a DNS record and a certificate on the server, which only the operator can
 * arrange); a reseller administrator for their own logo.
 */

export const publicRouter = Router();
export const router = Router();

const FAVICON = 'favicon';
const logoName = (id) => `reseller-${Number(id)}`;
const MAX_FAVICON = 256 * 1024;
const MAX_LOGO = 512 * 1024;

publicRouter.get(
  '/',
  wrap(async (req, res) => {
    const favicon = platformSetting('favicon_type') ? platformSetting('favicon_updated_at') : '';
    const r = resellerAt(req.headers.host);
    const theirs = r ? providerBrand({ reseller_id: r.id }) : null;
    res.set('Cache-Control', 'no-cache');
    res.json({
      data: {
        name: portalName(),
        // Whether the operator has chosen a name. Until then the portal
        // shows its own mark, exactly as before.
        custom: Boolean(chosenName()),
        color: brandColor() || null,
        favicon_url: favicon ? `/api/brand/favicon?v=${encodeURIComponent(favicon)}` : null,
        reseller: theirs && !theirs.platform
          ? { id: r.id, name: theirs.name, color: theirs.color || null, logo_url: theirs.logo_url }
          : null,
      },
    });
  }),
);

function sendImage(res, name, type) {
  const file = imagePath(name);
  if (!type || !fs.existsSync(file)) throw new HttpError(404, 'No picture has been uploaded');
  res.set({
    'Content-Type': type,
    'Cache-Control': 'public, max-age=300',
    // A picture and nothing else, whatever the bytes turn out to be.
    'Content-Security-Policy': "default-src 'none'",
    'Content-Disposition': 'inline',
  });
  res.send(fs.readFileSync(file));
}

publicRouter.get(
  '/favicon',
  wrap(async (_req, res) => sendImage(res, FAVICON, platformSetting('favicon_type'))),
);

/** The initial in a square, for a brand with no picture of its own. */
publicRouter.get(
  '/icon.svg',
  wrap(async (req, res) => {
    const brand = pageBrand(req);
    if (!brand) return res.redirect(302, '/favicon.svg');
    res.set({ 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-cache', 'Content-Security-Policy': "default-src 'none'" });
    res.send(initialIcon(brand));
  }),
);

publicRouter.get(
  '/reseller-logo/:id',
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const r = Number.isInteger(id) ? db.prepare('SELECT id, logo_type FROM resellers WHERE id = ?').get(id) : null;
    sendImage(res, logoName(id), r?.logo_type);
  }),
);

// ---------------------------------------------------------------- setting ---

/** A picture sent as base64 in JSON, checked by its bytes. */
function decodeImage(body, limit, kinds) {
  // Generous on the text, strict on the bytes: a data: prefix and line breaks
  // every 76 characters are both ordinary ways to send base64, and the size
  // that matters is that of the picture once decoded.
  const parsed = parse(z.object({ data: z.string().min(1).max(limit * 2) }), body ?? {});
  const buffer = Buffer.from(parsed.data.replace(/^data:[^,]*,/, '').replace(/\s+/g, ''), 'base64');
  if (!buffer.length) throw new HttpError(422, 'That file is empty.');
  if (buffer.length > limit) throw new HttpError(413, `That picture is over ${Math.round(limit / 1024)} KB. Use a smaller one.`);
  const type = imageKind(buffer);
  if (!kinds.includes(type)) {
    throw new HttpError(422, `That file is not a ${kinds.map((k) => k.split('/')[1].replace('x-icon', 'ICO').toUpperCase()).join(' or ')} picture.`);
  }
  return { buffer, type };
}

router.get(
  '/',
  requireRole('super_admin'),
  wrap(async (_req, res) => {
    res.json({
      data: {
        name: chosenName(),
        shown_as: portalName(),
        color: brandColor(),
        favicon: Boolean(platformSetting('favicon_type')),
        mfa_issuer_env: Boolean(String(process.env.MFA_ISSUER ?? '').trim()),
        platform_name_env: String(process.env.PLATFORM_NAME ?? '').trim(),
      },
    });
  }),
);

router.put(
  '/',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const body = parse(
      z.object({ name: z.string().max(60).optional(), color: z.string().max(7).optional() }),
      req.body ?? {},
    );
    if (body.color && !hexColor(body.color)) {
      throw new HttpError(422, 'Validation failed', { color: 'Use a colour like #1d4ed8' });
    }
    if (body.name?.trim()) {
      // A reseller's emails that carry the platform's own name are taken to
      // be the platform's, and lose the reseller's support address and
      // colour -- so the platform cannot take a name a reseller trades under.
      const clash = db
        .prepare("SELECT id FROM resellers WHERE lower(trim(brand_name)) = lower(?) AND trim(brand_name) != ''")
        .get(body.name.trim());
      if (clash) {
        throw new HttpError(409, 'A reseller already trades under that name. Choose a different name for the platform.');
      }
    }
    if (body.name !== undefined) setPlatformSetting('brand_name', body.name.trim(), req.user.email);
    if (body.color !== undefined) setPlatformSetting('brand_color', hexColor(body.color), req.user.email);
    audit(req, { action: 'brand.updated', entity: 'platform', detail: { name: body.name, color: body.color } });
    res.json({ data: { name: chosenName(), shown_as: portalName(), color: brandColor() } });
  }),
);

router.put(
  '/favicon',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const { buffer, type } = decodeImage(req.body, MAX_FAVICON, ['image/png', 'image/x-icon']);
    saveImage(FAVICON, buffer);
    setPlatformSetting('favicon_type', type, req.user.email);
    setPlatformSetting('favicon_updated_at', new Date().toISOString(), req.user.email);
    audit(req, { action: 'brand.favicon_uploaded', entity: 'platform', detail: { type, bytes: buffer.length } });
    res.json({ data: { favicon: true } });
  }),
);

router.delete(
  '/favicon',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    removeImage(FAVICON);
    setPlatformSetting('favicon_type', '', req.user.email);
    audit(req, { action: 'brand.favicon_removed', entity: 'platform' });
    res.json({ data: { favicon: false } });
  }),
);

router.put(
  '/resellers/:id/logo',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const reseller = req.scope.assertReseller(req.params.id);
    const { buffer, type } = decodeImage(req.body, MAX_LOGO, ['image/png', 'image/jpeg']);
    saveImage(logoName(reseller.id), buffer);
    db.prepare("UPDATE resellers SET logo_type = ?, logo_updated_at = datetime('now') WHERE id = ?").run(type, reseller.id);
    audit(req, { action: 'reseller.logo_uploaded', entity: 'reseller', entityId: reseller.id, detail: { type, bytes: buffer.length } });
    res.json({ data: { logo_url: logoUrl(db.prepare('SELECT * FROM resellers WHERE id = ?').get(reseller.id)) } });
  }),
);

router.delete(
  '/resellers/:id/logo',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const reseller = req.scope.assertReseller(req.params.id);
    removeImage(logoName(reseller.id));
    db.prepare("UPDATE resellers SET logo_type = '', logo_updated_at = NULL WHERE id = ?").run(reseller.id);
    audit(req, { action: 'reseller.logo_removed', entity: 'reseller', entityId: reseller.id });
    res.json({ data: { logo_url: null } });
  }),
);

router.get(
  '/resellers/:id',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const r = req.scope.assertReseller(req.params.id);
    res.json({ data: { id: r.id, logo_url: logoUrl(r), custom_domain: r.custom_domain || '' } });
  }),
);

router.put(
  '/resellers/:id/domain',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const reseller = req.scope.assertReseller(req.params.id);
    const body = parse(z.object({ domain: z.string().max(253) }), req.body ?? {});
    const domain = body.domain.trim() ? hostname(body.domain) : '';
    if (body.domain.trim() && !domain) {
      throw new HttpError(422, 'Validation failed', { domain: 'Enter a web address like portal.example.com, with no https:// or path' });
    }
    if (domain) {
      const taken = db.prepare('SELECT id FROM resellers WHERE custom_domain = ? AND id != ?').get(domain, reseller.id);
      if (taken) throw new HttpError(409, 'Another reseller already signs in at that address.');
    }
    db.prepare('UPDATE resellers SET custom_domain = ? WHERE id = ?').run(domain, reseller.id);
    audit(req, { action: 'reseller.domain_set', entity: 'reseller', entityId: reseller.id, detail: { domain } });
    res.json({ data: { custom_domain: domain } });
  }),
);
