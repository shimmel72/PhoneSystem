import fs from 'node:fs';
import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { assertTenantServed } from '../lib/service.js';
import { requireCustomerAdmin } from './extensions.js';
import { AudioError, hasFfmpeg, secondsOf, toAsteriskWavAsync } from '../services/audio.js';
import { configurationTouched } from '../services/auto-apply.js';
import {
  KINDS, NAME, MAX_SECONDS, MAX_UPLOAD_BYTES, slug, findMedia, listMedia, mediaPath, mediaPresent,
  referencesTo, writeMedia, removeMediaFile, ACCOUNT_MEDIA, assertMediaRefs, brokenRefs,
} from '../services/media.js';

export const router = Router();

/**
 * An account's hold music and recorded prompts.
 *
 * Anyone on the account may list and play them -- they are what callers
 * hear. Uploading and deleting are an administrator's. Every row is looked
 * up within the caller's own account, so an id from another account is
 * "not found", whatever the role.
 */

router.get(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    res.json({
      data: listMedia(tenant.id),
      limits: { max_upload_bytes: MAX_UPLOAD_BYTES, max_seconds: MAX_SECONDS, can_convert_compressed: hasFfmpeg() },
    });
  }),
);

const uploadSchema = z.object({
  kind: z.enum(Object.keys(KINDS), { message: 'Choose hold music or a prompt' }),
  name: z.string().min(1, 'Give it a name').max(60),
  // The recording, base64, like a voicemail greeting.
  data: z.string().min(1, 'Choose a file to upload'),
  filename: z.string().max(200).optional(),
  // Replacing a file keeps every queue and menu that uses it pointing at it.
  // Strict: z.coerce.boolean() reads the string "false" as true.
  replace: z.preprocess((v) => (v === 'true' || v === '1' ? true : v === 'false' || v === '0' || v === '' ? false : v), z.boolean()).optional(),
  tenant_id: z.coerce.number().optional(),
});

router.post(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    assertTenantServed(tenant, 'upload hold music or prompts');
    requireCustomerAdmin(req);
    const body = parse(uploadSchema, req.body);
    const name = slug(body.name);
    if (!NAME.test(name)) throw new HttpError(422, 'Use a name made of letters and numbers, like "main-greeting".');

    // Size before decoding, so a huge body is refused without holding it twice.
    if (body.data.length > Math.ceil((MAX_UPLOAD_BYTES * 4) / 3) + 4) {
      throw new HttpError(413, `That file is larger than ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB. Shorten it or save it at a lower quality, then upload it again.`);
    }
    const raw = Buffer.from(body.data, 'base64');
    if (!raw.length) throw new HttpError(422, 'That file is empty.');

    const existing = findMedia(tenant.id, body.kind, name);
    if (existing && !body.replace) {
      throw new HttpError(409, `There is already ${KINDS[body.kind].toLowerCase()} called "${name}". Pick another name, or choose to replace it.`);
    }

    let wav;
    try {
      // Converted here, once, to the 8 kHz mono WAV Asterisk plays. Anything
      // that is not audio -- a renamed document, a playlist that names other
      // files -- is refused by the converter, which chooses its decoder from
      // the bytes and never from the name.
      // Off the request's own thread for a compressed file, and stopped at
      // the length limit; see toAsteriskWavAsync.
      wav = await toAsteriskWavAsync(raw, body.filename ?? '', { maxSeconds: MAX_SECONDS[body.kind] });
    } catch (err) {
      if (err instanceof AudioError) throw new HttpError(422, err.message);
      throw err;
    }
    const seconds = secondsOf(wav);
    if (seconds > MAX_SECONDS[body.kind]) {
      throw new HttpError(422, `${KINDS[body.kind]} can be at most ${MAX_SECONDS[body.kind] / 60} minutes long; that file is ${Math.ceil(seconds / 60)}.`);
    }

    writeMedia(tenant.id, body.kind, name, wav);
    if (existing) {
      db.prepare('UPDATE media_files SET original_name = ?, seconds = ?, bytes = ?, created_by = ?, created_at = datetime(\'now\') WHERE id = ?')
        .run(String(body.filename ?? '').slice(0, 200), seconds, wav.length, req.user.email ?? '', existing.id);
    } else {
      db.prepare('INSERT INTO media_files (tenant_id, kind, name, original_name, seconds, bytes, created_by) VALUES (?,?,?,?,?,?,?)')
        .run(tenant.id, body.kind, name, String(body.filename ?? '').slice(0, 200), seconds, wav.length, req.user.email ?? '');
    }
    const row = findMedia(tenant.id, body.kind, name);
    audit(req, {
      action: existing ? 'media.replaced' : 'media.uploaded',
      entity: 'media',
      entityId: row.id,
      tenantId: tenant.id,
      detail: { kind: body.kind, name, seconds: Math.round(seconds), file: body.filename ?? '' },
    });
    // A new class of hold music has to reach the switch's music-on-hold file.
    configurationTouched();
    res.status(existing ? 200 : 201).json({ data: { ...row, present: true, used_by: referencesTo(tenant.id, row.kind, row.name) } });
  }),
);

/**
 * The account's own choices: hold music for calls put on hold from its
 * phones, and an announcement played before after-hours routing. Each is an
 * upload of this account's or empty (the switch's default / nothing).
 */
router.get(
  '/settings',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    res.json({
      data: {
        moh_class: tenant.moh_class ?? '',
        after_hours_prompt: tenant.after_hours_prompt ?? '',
        media_problems: brokenRefs(tenant.id, ACCOUNT_MEDIA, tenant),
      },
    });
  }),
);

router.put(
  '/settings',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    assertTenantServed(tenant, 'change hold music or announcements');
    requireCustomerAdmin(req);
    const body = parse(
      z.object({
        moh_class: z.string().trim().max(60).optional(),
        after_hours_prompt: z.string().trim().max(60).optional(),
        tenant_id: z.coerce.number().optional(),
      }),
      req.body,
    );
    // Only this account's own uploads, or nothing.
    for (const field of ['moh_class', 'after_hours_prompt']) {
      const v = body[field];
      if (v && !v.startsWith(`${ACCOUNT_MEDIA[field].kind}:`)) {
        throw new HttpError(422, `${ACCOUNT_MEDIA[field].label}: pick one of the files uploaded to this account, or none.`);
      }
    }
    assertMediaRefs(tenant.id, ACCOUNT_MEDIA, body, tenant);
    const sets = [];
    const params = [];
    for (const field of ['moh_class', 'after_hours_prompt']) {
      if (body[field] === undefined) continue;
      sets.push(`${field} = ?`);
      params.push(body[field]);
    }
    if (!sets.length) throw new HttpError(400, 'Nothing to change');
    db.prepare(`UPDATE tenants SET ${sets.join(', ')} WHERE id = ?`).run(...params, tenant.id);
    audit(req, { action: 'media.account_settings', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: body });
    configurationTouched();
    const after = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenant.id);
    res.json({ data: { moh_class: after.moh_class, after_hours_prompt: after.after_hours_prompt, media_problems: brokenRefs(tenant.id, ACCOUNT_MEDIA, after) } });
  }),
);

function loadMedia(req) {
  const row = db.prepare('SELECT * FROM media_files WHERE id = ?').get(Number(req.params.id));
  if (!row) throw new HttpError(404, 'File not found');
  req.scope.assertTenant(row.tenant_id);
  return row;
}

/** The converted recording, for the player. */
router.get(
  '/:id/audio',
  wrap(async (req, res) => {
    const row = loadMedia(req);
    const file = mediaPath(row.tenant_id, row.kind, row.name);
    if (!file || !mediaPresent(row)) throw new HttpError(404, 'The file is missing from the server. Upload it again.');
    // Read whole (at most a few tens of megabytes) rather than streamed: a
    // stream that fails -- the file deleted between the check and the open --
    // raised an error nothing was listening for, and that ends the process.
    let audio;
    try {
      audio = await fs.promises.readFile(file);
    } catch {
      throw new HttpError(404, 'The file is missing from the server. Upload it again.');
    }
    res.setHeader('content-type', 'audio/wav');
    res.setHeader('cache-control', 'private, no-store');
    res.send(audio);
  }),
);

/**
 * Deleting a file that something uses is allowed -- it is how somebody
 * replaces a greeting with silence -- and what used it is named in the
 * answer and shows as broken until it is pointed elsewhere. Calls carry on
 * without it.
 */
router.delete(
  '/:id',
  wrap(async (req, res) => {
    const row = loadMedia(req);
    requireCustomerAdmin(req);
    const usedBy = referencesTo(row.tenant_id, row.kind, row.name);
    removeMediaFile(row);
    db.prepare('DELETE FROM media_files WHERE id = ?').run(row.id);
    audit(req, {
      action: 'media.deleted',
      entity: 'media',
      entityId: row.id,
      tenantId: row.tenant_id,
      detail: { kind: row.kind, name: row.name, used_by: usedBy.map((u) => u.label) },
    });
    configurationTouched();
    res.json({ ok: true, now_broken: usedBy });
  }),
);
