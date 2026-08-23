import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse, optionalId } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { requireCustomerAdmin } from './extensions.js';
import { BLOCK_ACTIONS, BLOCK_KINDS, blockPatterns, describeBlock } from '../lib/call-blocks.js';

export const router = Router();

const blockSchema = z.object({
  kind: z.enum(BLOCK_KINDS),
  value: z.string().max(40).optional(),
  action: z.enum(BLOCK_ACTIONS).optional(),
  action_id: optionalId(),
  prompt: z.string().max(120).optional(),
  // Why. Not decoration: a block list is edited over years by people who were
  // not there when a rule was added, and one nobody dares remove is one that
  // keeps blocking a customer forever.
  note: z.string().max(200).optional(),
});

router.get(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const rows = db
      .prepare('SELECT * FROM call_blocks WHERE tenant_id = ? ORDER BY hits DESC, id')
      .all(tenant.id);

    res.json({
      data: rows.map((r) => ({
        ...r,
        label: describeBlock(r),
        // What Asterisk will actually match on, shown because the expansion is
        // not obvious: somebody who typed one number and sees three patterns
        // learns why their block works whichever way the carrier presents it.
        patterns: safePatterns(r),
      })),
    });
  }),
);

router.post(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const body = parse(blockSchema, req.body);
    assertBlockShape(tenant.id, body);

    // Built before the insert, so a rule that cannot be matched is refused
    // here rather than saved and silently skipped at render time. An account
    // believing a caller is blocked when nothing matches is the failure this
    // whole feature is meant to prevent.
    if (body.kind !== 'anonymous') blockPatterns(body);

    const existing = db
      .prepare('SELECT id FROM call_blocks WHERE tenant_id = ? AND kind = ? AND value = ?')
      .get(tenant.id, body.kind, body.value ?? '');
    if (existing) throw new HttpError(409, 'That caller is already on the list');

    const info = db
      .prepare(
        `INSERT INTO call_blocks (tenant_id, kind, value, action, action_id, prompt, note)
         VALUES (?,?,?,?,?,?,?)`,
      )
      .run(
        tenant.id,
        body.kind,
        body.value ?? '',
        body.action ?? 'hangup',
        body.action_id ?? null,
        body.prompt ?? '',
        body.note ?? '',
      );

    audit(req, {
      action: 'call_block.added',
      entity: 'call_block',
      entityId: info.lastInsertRowid,
      tenantId: tenant.id,
      detail: { kind: body.kind, value: body.value, action: body.action ?? 'hangup' },
    });
    const row = db.prepare('SELECT * FROM call_blocks WHERE id = ?').get(info.lastInsertRowid);
    res.status(201).json({ data: { ...row, label: describeBlock(row), patterns: safePatterns(row) } });
  }),
);

router.patch(
  '/:id',
  wrap(async (req, res) => {
    const row = load(req);
    requireCustomerAdmin(req);
    const body = parse(blockSchema.partial(), req.body);
    const merged = { ...row, ...body };
    assertBlockShape(row.tenant_id, merged);
    if (merged.kind !== 'anonymous') blockPatterns(merged);

    const sets = [];
    const params = [];
    for (const key of ['kind', 'value', 'action', 'action_id', 'prompt', 'note']) {
      if (body[key] === undefined) continue;
      sets.push(`${key} = ?`);
      params.push(body[key]);
    }
    if (!sets.length) throw new HttpError(400, 'No updatable fields were provided');
    params.push(row.id);
    db.prepare(`UPDATE call_blocks SET ${sets.join(', ')} WHERE id = ?`).run(...params);

    audit(req, {
      action: 'call_block.updated',
      entity: 'call_block',
      entityId: row.id,
      tenantId: row.tenant_id,
      detail: body,
    });
    const next = db.prepare('SELECT * FROM call_blocks WHERE id = ?').get(row.id);
    res.json({ data: { ...next, label: describeBlock(next), patterns: safePatterns(next) } });
  }),
);

router.delete(
  '/:id',
  wrap(async (req, res) => {
    const row = load(req);
    requireCustomerAdmin(req);
    db.prepare('DELETE FROM call_blocks WHERE id = ?').run(row.id);
    audit(req, {
      action: 'call_block.removed',
      entity: 'call_block',
      entityId: row.id,
      tenantId: row.tenant_id,
      detail: { kind: row.kind, value: row.value, hits: row.hits },
    });
    res.json({ ok: true });
  }),
);

function load(req) {
  const row = db.prepare('SELECT * FROM call_blocks WHERE id = ?').get(Number(req.params.id));
  if (!row) throw new HttpError(404, 'Block rule not found');
  req.scope.assertTenant(row.tenant_id);
  return row;
}

/**
 * For the list, where one bad rule must not fail the whole page.
 *
 * A rule saved by an older version, or one whose kind changed under it, can be
 * unmatchable. Showing it with no patterns says exactly that -- and it is the
 * only way somebody finds out a rule they added is not doing anything.
 */
function safePatterns(rule) {
  if (rule.kind === 'anonymous') return ['(no caller ID)'];
  try {
    return blockPatterns(rule);
  } catch {
    return [];
  }
}

function assertBlockShape(tenantId, body) {
  if (body.kind === 'anonymous') {
    // Nothing to match on, and a value would imply otherwise.
    if (body.value) throw new HttpError(422, 'Blocking anonymous callers takes no number');
  } else if (!body.value) {
    throw new HttpError(422, 'Enter what to block');
  }

  if (body.action === 'voicemail') {
    if (!body.action_id) throw new HttpError(422, 'Choose the mailbox a blocked caller should reach');
    const box = db
      .prepare("SELECT id, status FROM voicemail_boxes WHERE id = ? AND tenant_id = ?")
      .get(body.action_id, tenantId);
    if (!box) throw new HttpError(422, 'That mailbox is not on this account');
    if (box.status !== 'active') {
      throw new HttpError(422, 'That mailbox is disabled, so a blocked caller sent there would reach nothing');
    }
  }

  if (body.action === 'message' && body.prompt && !/^[\w/\-.]+$/.test(body.prompt)) {
    throw new HttpError(422, 'A prompt is a sound file name, like custom/blocked');
  }
}
