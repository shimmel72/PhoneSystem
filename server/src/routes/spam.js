import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse, optionalId } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { requireCustomerAdmin } from './extensions.js';
import { SPAM_ACTIONS, spamListFor, spamSettingsFor } from '../services/spam.js';

export const router = Router();

const settingsSchema = z.object({
  enabled: z.coerce.boolean().optional(),
  fraud_action: z.enum(SPAM_ACTIONS).optional(),
  fraud_action_id: optionalId(),
  spam_action: z.enum(SPAM_ACTIONS).optional(),
  spam_action_id: optionalId(),
  possible_action: z.enum(SPAM_ACTIONS).optional(),
  possible_action_id: optionalId(),
  // Short, because a handset shows 16-20 characters and a long prefix pushes
  // the caller's own number off the screen -- which defeats the label.
  fraud_label: z.string().max(12).optional(),
  spam_label: z.string().max(12).optional(),
  possible_label: z.string().max(12).optional(),
});

const numberSchema = z.object({
  e164: z.string().regex(/^\+?\d{7,15}$/, 'Enter a number in E.164 form'),
  level: z.enum(['spam', 'fraud', 'clean']).optional(),
  reason: z.string().max(200).optional(),
  // Platform staff can add to the list every account sees. A customer marking
  // a number only ever marks it for themselves.
  platform: z.coerce.boolean().optional(),
});

router.get(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const settings = spamSettingsFor(tenant.id);

    res.json({
      data: {
        settings,
        // What the account will actually act on, platform and own resolved
        // together -- rather than two lists somebody has to reconcile by eye.
        effective: spamListFor(tenant.id),
        numbers: db
          .prepare(
            `SELECT * FROM spam_numbers
              WHERE tenant_id = ?
              ORDER BY created_at DESC`,
          )
          .all(tenant.id),
        platform_numbers: db
          .prepare('SELECT * FROM spam_numbers WHERE tenant_id IS NULL ORDER BY created_at DESC LIMIT 200')
          .all(),
      },
    });
  }),
);

router.put(
  '/settings',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const body = parse(settingsSchema, req.body ?? {});

    const current = spamSettingsFor(tenant.id);

    // Merged key by key, skipping undefined.
    //
    // A plain spread does not do this: zod hands back the optional keys that
    // were absent from the request with the value `undefined`, so a patch
    // touching only `enabled` overwrote every other setting with nothing.
    // The symptom was that switching the filter off was refused, because the
    // mailbox chosen for spam calls had just been erased by the same request
    // that was being validated.
    const next = { ...current };
    for (const [k, v] of Object.entries(body)) if (v !== undefined) next[k] = v;

    // Only what will actually run. An account whose spam level is set to
    // voicemail and whose mailbox was later deleted must still be able to
    // switch the filter off -- refusing that leaves them with a filter they
    // cannot turn off and cannot fix in one step.
    if (next.enabled) assertActions(tenant.id, next);

    // Somebody has now chosen what a failed verification does, on a page that
    // says so, and from here it does it: see spamSettingsFor().
    db.prepare(
      `INSERT INTO spam_settings (tenant_id, enabled, fraud_action, fraud_action_id,
                                  spam_action, spam_action_id, possible_action, possible_action_id,
                                  fraud_label, spam_label, possible_label, verification_acts, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,1,datetime('now'))
       ON CONFLICT(tenant_id) DO UPDATE SET
         enabled=excluded.enabled,
         fraud_action=excluded.fraud_action, fraud_action_id=excluded.fraud_action_id,
         spam_action=excluded.spam_action, spam_action_id=excluded.spam_action_id,
         possible_action=excluded.possible_action, possible_action_id=excluded.possible_action_id,
         fraud_label=excluded.fraud_label, spam_label=excluded.spam_label,
         possible_label=excluded.possible_label, verification_acts=1, updated_at=datetime('now')`,
    ).run(
      tenant.id,
      next.enabled ? 1 : 0,
      next.fraud_action,
      next.fraud_action_id ?? null,
      next.spam_action,
      next.spam_action_id ?? null,
      next.possible_action,
      next.possible_action_id ?? null,
      next.fraud_label,
      next.spam_label,
      next.possible_label,
    );

    audit(req, {
      action: 'spam.settings',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: body,
    });
    res.json({ data: spamSettingsFor(tenant.id) });
  }),
);

/**
 * Marking a number.
 *
 * Three levels and one of them is a negation: `clean` is how an account says
 * "not for us" about a number the platform lists. The exception has to live
 * somewhere, and deleting the platform's row for everybody is not it -- a debt
 * collector is spam to most people and a supplier to one of them.
 */
router.post(
  '/numbers',
  wrap(async (req, res) => {
    const body = parse(numberSchema, req.body);

    // The platform list is shared by every account on the box, so only the
    // platform may write it. A reseller adding to it would be deciding for
    // their competitors' customers.
    const platform = body.platform === true;
    if (platform && req.user.role !== 'super_admin') {
      throw new HttpError(403, 'Only the platform can add to the shared spam list');
    }

    // Resolved only for an account's own list. The shared list belongs to no
    // account, so demanding one would refuse the very write it is for -- and
    // the platform operator adding a robocaller has no particular customer in
    // mind.
    const tenant = platform ? null : req.scope.resolveTenant(req);
    if (!platform) requireCustomerAdmin(req);

    const e164 = body.e164.startsWith('+') ? body.e164 : `+${body.e164}`;
    const owner = platform ? null : tenant.id;

    const existing = platform
      ? db.prepare('SELECT id FROM spam_numbers WHERE tenant_id IS NULL AND e164 = ?').get(e164)
      : db.prepare('SELECT id FROM spam_numbers WHERE tenant_id = ? AND e164 = ?').get(tenant.id, e164);

    if (existing) {
      db.prepare('UPDATE spam_numbers SET level = ?, reason = ?, reported_by = ? WHERE id = ?').run(
        body.level ?? 'spam',
        body.reason ?? '',
        req.user.email ?? '',
        existing.id,
      );
    } else {
      db.prepare(
        `INSERT INTO spam_numbers (tenant_id, e164, level, reason, reported_by)
         VALUES (?,?,?,?,?)`,
      ).run(owner, e164, body.level ?? 'spam', body.reason ?? '', req.user.email ?? '');
    }

    audit(req, {
      action: 'spam.number_marked',
      entity: 'spam_number',
      entityId: e164,
      tenantId: platform ? null : tenant.id,
      detail: { e164, level: body.level ?? 'spam', platform },
    });

    res.status(201).json({
      data: platform
        ? db.prepare('SELECT * FROM spam_numbers WHERE tenant_id IS NULL AND e164 = ?').get(e164)
        : db.prepare('SELECT * FROM spam_numbers WHERE tenant_id = ? AND e164 = ?').get(tenant.id, e164),
    });
  }),
);

router.delete(
  '/numbers/:id',
  wrap(async (req, res) => {
    const row = db.prepare('SELECT * FROM spam_numbers WHERE id = ?').get(Number(req.params.id));
    if (!row) throw new HttpError(404, 'Not on the list');

    if (row.tenant_id === null) {
      if (req.user.role !== 'super_admin') {
        throw new HttpError(403, 'That is on the shared list. Mark it clean for your account instead.');
      }
    } else {
      req.scope.assertTenant(row.tenant_id);
      requireCustomerAdmin(req);
    }

    db.prepare('DELETE FROM spam_numbers WHERE id = ?').run(row.id);
    audit(req, {
      action: 'spam.number_removed',
      entity: 'spam_number',
      entityId: row.e164,
      tenantId: row.tenant_id,
      detail: { e164: row.e164, level: row.level },
    });
    res.json({ ok: true });
  }),
);

function assertActions(tenantId, s) {
  for (const level of ['fraud', 'spam', 'possible']) {
    if (s[`${level}_action`] !== 'voicemail') continue;
    const id = s[`${level}_action_id`];
    if (!id) throw new HttpError(422, `Choose the mailbox ${level} calls should reach`);
    const box = db
      .prepare('SELECT id, status FROM voicemail_boxes WHERE id = ? AND tenant_id = ?')
      .get(id, tenantId);
    if (!box) throw new HttpError(422, `That mailbox is not on this account`);
    if (box.status !== 'active') {
      throw new HttpError(422, `That mailbox is disabled, so a ${level} call sent there would reach nothing`);
    }
  }
}
