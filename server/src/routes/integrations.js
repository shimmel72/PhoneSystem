import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { account, isOwnAdministrator, mayLeave, unchecked } from '../lib/integration-access.js';
import { carriesPhi } from '../lib/phi.js';
import { encrypt } from '../lib/secrets.js';
import { AREAS, createKey, keysFor, revokeKey } from '../services/api-keys.js';
import {
  DEFAULT_EVENTS,
  EVENTS,
  EVENT_HINTS,
  createEndpoint,
  deliverOne,
  deliveriesFor,
  dropWords,
  endpointFor,
  endpointsFor,
  newSecret,
  queueTest,
  shownEndpoint,
  switchOff,
  urlProblem,
} from '../services/webhooks.js';

/**
 * An account's API keys and webhooks, under Settings → Integrations.
 *
 * Neither is reachable with an API key (api-keys.js keeps keys out of
 * here), so a key can never make another key or move where events go.
 *
 * Not offered to an account that carries health information: call records
 * and voicemail details are part of a patient's record, and neither a key
 * nor a webhook receiver is covered by the account's agreement with us.
 */
export const router = Router();

const assertAllowed = (tenant) => mayLeave(tenant, 'API keys and webhooks');

router.get(
  '/',
  wrap(async (req, res) => {
    const tenant = account(req);
    res.json({
      data: {
        available: !carriesPhi(tenant.id),
        checked: !unchecked(tenant),
        // Only one of the account's own administrators can make a key: a key
        // acts as the person who made it, and staff act across accounts.
        can_make_keys: isOwnAdministrator(req, tenant),
        // The same people alone may have the words of texts sent anywhere.
        can_include_words: isOwnAdministrator(req, tenant),
        keys: keysFor(tenant.id),
        webhooks: endpointsFor(tenant.id),
        events: Object.entries(EVENTS).map(([key, label]) => ({ key, label, hint: EVENT_HINTS[key] ?? '', usual: DEFAULT_EVENTS.includes(key) })),
        areas: AREAS.map((a) => ({ path: a.path, write: a.write })),
      },
    });
  }),
);

// ------------------------------------------------------------- API keys ---

const keySchema = z.object({
  name: z.string().trim().min(1, 'A name, so you know what it is for').max(80),
  access: z.enum(['read', 'write']),
  expires_days: z.number().int().min(1).max(730).nullable().optional(),
});

router.post(
  '/keys',
  wrap(async (req, res) => {
    const tenant = account(req);
    assertAllowed(tenant);
    if (!isOwnAdministrator(req, tenant)) {
      throw new HttpError(403, "Only one of the account's own administrators can make an API key. It acts as them.");
    }
    const body = parse(keySchema, req.body ?? {});
    const made = createKey({ tenantId: tenant.id, user: req.user, name: body.name, access: body.access, expiresDays: body.expires_days ?? null });
    audit(req, { action: 'api_key.created', entity: 'api_key', entityId: made.id, tenantId: tenant.id, detail: { name: made.name, prefix: made.prefix, access: made.access, expires_at: made.expires_at } });
    res.status(201).json({ data: made });
  }),
);

router.delete(
  '/keys/:id',
  wrap(async (req, res) => {
    const tenant = account(req);
    const k = revokeKey(tenant.id, Number(req.params.id), req.user.email);
    audit(req, { action: 'api_key.revoked', entity: 'api_key', entityId: k.id, tenantId: tenant.id, detail: { name: k.name, prefix: `psk_${k.prefix}` } });
    res.json({ data: keysFor(tenant.id) });
  }),
);

// ------------------------------------------------------------- webhooks ---

const eventList = z.array(z.enum(Object.keys(EVENTS))).min(1, 'Choose at least one event');
const url = z.string().trim().max(500).superRefine((v, ctx) => {
  const problem = urlProblem(v);
  if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
});

/**
 * Staff see how an account's texts are set up and never what is in them
 * (routes/texting.js). So they cannot have the words sent anywhere, nor move
 * or take over a webhook that carries them. They can switch it off, remove it,
 * or take the words out of it.
 */
function assertNotTheirWords(req, tenant, e, body = {}) {
  if (isOwnAdministrator(req, tenant)) return;
  if (body.include_words) throw new HttpError(403, "Only one of the account's own administrators can include the words of texts.");
  if (e?.include_words && body.include_words === undefined) {
    throw new HttpError(403, "This webhook carries the words of the account's texts, so only one of its own administrators can change this.");
  }
}

router.post(
  '/webhooks',
  wrap(async (req, res) => {
    const tenant = account(req);
    assertAllowed(tenant);
    const body = parse(z.object({ url, events: eventList, include_words: z.boolean().optional() }), req.body ?? {});
    assertNotTheirWords(req, tenant, null, body);
    const made = createEndpoint({ tenantId: tenant.id, url: body.url, events: [...new Set(body.events)], includeWords: Boolean(body.include_words), by: req.user.email });
    audit(req, { action: 'webhook.created', entity: 'webhook', entityId: made.id, tenantId: tenant.id, detail: { url: made.url, events: made.events, ...(made.include_words ? { include_words: true } : {}) } });
    res.status(201).json({ data: made });
  }),
);

router.put(
  '/webhooks/:id',
  wrap(async (req, res) => {
    const tenant = account(req);
    const e = endpointFor(tenant.id, req.params.id);
    const body = parse(z.object({ url: url.optional(), events: eventList.optional(), include_words: z.boolean().optional(), enabled: z.boolean().optional() }), req.body ?? {});
    if (body.enabled) assertAllowed(tenant);
    if (body.url !== undefined || body.events || body.include_words) assertNotTheirWords(req, tenant, e, body);
    if (body.enabled === false && e.enabled) switchOff(e.id, '');
    db.prepare(
      `UPDATE webhook_endpoints SET url = ?, events = ?, include_words = ?, enabled = ?, failures = CASE WHEN ? THEN 0 ELSE failures END,
         disabled_reason = CASE WHEN ? THEN '' ELSE disabled_reason END,
         last_success_at = CASE WHEN ? THEN datetime('now') ELSE last_success_at END, updated_at = datetime('now') WHERE id = ?`,
    ).run(
      body.url ?? e.url,
      body.events ? [...new Set(body.events)].join(',') : e.events,
      body.include_words === undefined ? e.include_words : body.include_words ? 1 : 0,
      body.enabled === undefined ? e.enabled : body.enabled ? 1 : 0,
      body.enabled ? 1 : 0,
      body.enabled ? 1 : 0,
      // Switching it back on starts the day's grace again.
      body.enabled ? 1 : 0,
      e.id,
    );
    if (e.include_words && body.include_words === false) dropWords(e.id);
    audit(req, { action: 'webhook.updated', entity: 'webhook', entityId: e.id, tenantId: tenant.id, detail: body });
    res.json({ data: shownEndpoint(endpointFor(tenant.id, e.id)) });
  }),
);

router.post(
  '/webhooks/:id/secret',
  wrap(async (req, res) => {
    const tenant = account(req);
    const e = endpointFor(tenant.id, req.params.id);
    assertNotTheirWords(req, tenant, e);
    const secret = newSecret();
    db.prepare("UPDATE webhook_endpoints SET secret = ?, updated_at = datetime('now') WHERE id = ?").run(encrypt(secret), e.id);
    audit(req, { action: 'webhook.secret_changed', entity: 'webhook', entityId: e.id, tenantId: tenant.id });
    res.json({ data: { ...shownEndpoint(endpointFor(tenant.id, e.id)), secret } });
  }),
);

router.post(
  '/webhooks/:id/test',
  wrap(async (req, res) => {
    const tenant = account(req);
    assertAllowed(tenant);
    const e = endpointFor(tenant.id, req.params.id);
    const recent = db.prepare("SELECT COUNT(*) AS n FROM webhook_deliveries WHERE endpoint_id = ? AND event = 'test' AND created_at > datetime('now', '-1 minute')").get(e.id).n;
    if (recent >= 5) throw new HttpError(429, 'Wait a minute before sending another test.');
    const id = queueTest(e);
    await deliverOne(id);
    audit(req, { action: 'webhook.tested', entity: 'webhook', entityId: e.id, tenantId: tenant.id });
    res.json({ data: db.prepare('SELECT id, event, status, attempts, response_code, error, delivered_at, created_at FROM webhook_deliveries WHERE id = ?').get(id) });
  }),
);

router.get(
  '/webhooks/:id/deliveries',
  wrap(async (req, res) => {
    const tenant = account(req);
    const e = endpointFor(tenant.id, req.params.id);
    res.json({ data: deliveriesFor(e.id) });
  }),
);

router.delete(
  '/webhooks/:id',
  wrap(async (req, res) => {
    const tenant = account(req);
    const e = endpointFor(tenant.id, req.params.id);
    db.prepare('DELETE FROM webhook_deliveries WHERE endpoint_id = ?').run(e.id);
    db.prepare('DELETE FROM webhook_endpoints WHERE id = ?').run(e.id);
    audit(req, { action: 'webhook.removed', entity: 'webhook', entityId: e.id, tenantId: tenant.id, detail: { url: e.url } });
    res.json({ data: endpointsFor(tenant.id) });
  }),
);
