import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { throttle } from '../middleware/throttle.js';
import { requireCustomerAdmin } from './extensions.js';
import {
  LIMITS, chatOn, chatSettings, chatFor, peopleOf, conversationsOf, conversationShown, peopleIn, openChannels, start, change,
  join, leave, addPeople, removePerson, setMine, messagesOf, messageShown, send, edit, remove, react, markRead, typing, syncFor,
} from '../services/chat.js';

export const router = Router();

/**
 * Team chat (services/chat.js).
 *
 * Two audiences, and they do not meet:
 *
 *   the people on the account   -- everything anybody wrote, in the
 *                                  conversations they are in and in no others;
 *   whoever looks after it      -- the switches, and how much is kept. The
 *                                  account's administrator, and the platform.
 *
 * The first refuses anybody of the platform's or a reseller's before anything
 * else is looked at. They are numbered in a table of their own, so member of
 * staff 12 would otherwise be taken for the customer's person 12.
 *
 * No route here takes an account from the address or the body, except the two
 * at the end for whoever looks after it.
 */

/** Whoever is signed in to the web page, on their own account. */
function ownPerson(req) {
  if (req.user.is_staff || !req.user.tenant_id || !['customer_admin', 'customer_user'].includes(req.user.role)) {
    throw new HttpError(403, 'Chat belongs to the people in this account. Support cannot open it.');
  }
  // The desktop and mobile apps have no chat, and an API key is not a person.
  if (req.tokenAudience !== 'portal') throw new HttpError(403, 'Chat is on the web page only.');
  return req.user;
}

/** And the account has chat, now. */
function requireChat(req) {
  const user = ownPerson(req);
  if (!chatOn(db.prepare('SELECT chat_allowed, chat_enabled FROM tenants WHERE id = ?').get(user.tenant_id))) {
    throw new HttpError(403, 'Chat is not turned on for this account.');
  }
  return user;
}

/**
 * Whatever is under these addresses is what people write to each other, so the
 * entry that is written for every change without one of its own is not written
 * here: it would hold their words. Said twice, here and in
 * middleware/audit-all.js, because forgetting it once would be enough.
 */
router.use(['/conversations', '/messages'], (req, _res, next) => {
  req.audited = true;
  next();
});

/** What an administrator would ask about later: who, which, and when. No name and no word. */
const record = (req, action, conversationId, detail = {}) =>
  audit(req, { action, entity: 'chat_conversation', entityId: conversationId, tenantId: req.user.tenant_id, detail });

const byPerson = (req) => `${req.user.is_staff ? 'staff' : 'user'}-${req.user.id}`;
const sending = throttle({ name: 'chat-send', limit: LIMITS.sends, windowMs: LIMITS.sendsMs, keyBy: byPerson });
const changing = throttle({ name: 'chat-change', limit: 120, windowMs: 60_000, keyBy: byPerson });

/** A number in an address. Anything else is no conversation at all. */
router.param('id', (req, _res, next, value) => next(/^\d{1,15}$/.test(value) ? undefined : new HttpError(404, 'There is no such conversation, or you are not in it.')));

const id = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const ids = z.array(id).max(LIMITS.people);
const words = z.object({
  text: z.string().max(LIMITS.text * 4),
  // One over the limit is let through to be refused in the words that say so.
  mentions: z.array(id).max(LIMITS.mentions + 1).optional().default([]),
  everyone: z.boolean().optional().default(false),
});

// ----------------------------------------------------------- where they stand ---

router.get('/me', wrap(async (req, res) => res.json({ data: chatFor(ownPerson(req)) })));

router.get('/people', wrap(async (req, res) => res.json({ data: peopleOf(requireChat(req).tenant_id) })));

router.get(
  '/sync',
  wrap(async (req, res) => {
    const user = requireChat(req);
    const { after } = parse(z.object({ after: z.coerce.number().int().min(0).optional() }), { after: req.query.after || undefined });
    // 0 is an account where nothing had happened yet, which is somewhere to ask from.
    res.json({ data: syncFor(user, req.query.after === '0' ? 0 : after) });
  }),
);

router.get('/channels', wrap(async (req, res) => res.json({ data: openChannels(requireChat(req)) })));

// ------------------------------------------------------------- conversations ---

router.get('/conversations', wrap(async (req, res) => res.json({ data: conversationsOf(requireChat(req)) })));

router.post(
  '/conversations',
  changing,
  wrap(async (req, res) => {
    const user = requireChat(req);
    const body = parse(
      z.object({
        kind: z.enum(['dm', 'group', 'channel']),
        user_ids: ids.optional().default([]),
        name: z.string().trim().max(LIMITS.name).optional().default(''),
        topic: z.string().trim().max(LIMITS.topic).optional().default(''),
        is_private: z.boolean().optional().default(true),
      }),
      req.body,
    );
    const made = start(user, body);
    if (body.kind === 'channel') record(req, 'chat.channel_created', made.id, { private: made.is_private, people: made.member_count });
    res.status(201).json({ data: made });
  }),
);

router.get('/conversations/:id', wrap(async (req, res) => res.json({ data: conversationShown(requireChat(req), req.params.id) })));

router.patch(
  '/conversations/:id',
  changing,
  wrap(async (req, res) => {
    const user = requireChat(req);
    const body = parse(
      z.object({
        name: z.string().trim().max(LIMITS.name).optional(),
        topic: z.string().trim().max(LIMITS.topic).optional(),
        archived: z.boolean().optional(),
      }),
      req.body,
    );
    const { before, conversation } = change(user, req.params.id, body);
    if (conversation.kind === 'channel') {
      const action = conversation.archived === Boolean(before.archived_at) ? 'chat.channel_changed' : conversation.archived ? 'chat.channel_archived' : 'chat.channel_reopened';
      record(req, action, conversation.id, { changed: Object.keys(body) });
    }
    res.json({ data: conversation });
  }),
);

router.patch(
  '/conversations/:id/me',
  changing,
  wrap(async (req, res) => {
    const user = requireChat(req);
    const body = parse(z.object({ notify: z.enum(['all', 'mentions', 'none']).optional(), hidden: z.boolean().optional() }), req.body);
    res.json({ data: setMine(user, req.params.id, body) });
  }),
);

router.post('/conversations/:id/join', changing, wrap(async (req, res) => res.json({ data: join(requireChat(req), req.params.id) })));

router.post(
  '/conversations/:id/leave',
  changing,
  wrap(async (req, res) => {
    leave(requireChat(req), req.params.id);
    res.json({ data: { ok: true } });
  }),
);

router.get('/conversations/:id/members', wrap(async (req, res) => res.json({ data: peopleIn(requireChat(req), req.params.id) })));

router.post(
  '/conversations/:id/members',
  changing,
  wrap(async (req, res) => {
    const user = requireChat(req);
    const body = parse(z.object({ user_ids: ids.min(1) }), req.body);
    const { conversation, added } = addPeople(user, req.params.id, body.user_ids);
    if (conversation.kind === 'channel' && added.length) record(req, 'chat.people_added', conversation.id, { user_ids: added });
    res.json({ data: peopleIn(user, conversation.id) });
  }),
);

router.delete(
  '/conversations/:id/members/:userId',
  changing,
  wrap(async (req, res) => {
    const user = requireChat(req);
    const conversation = removePerson(user, req.params.id, req.params.userId);
    if (conversation.kind === 'channel') record(req, 'chat.person_removed', conversation.id, { user_id: Number(req.params.userId) });
    res.json({ data: peopleIn(user, conversation.id) });
  }),
);

// ------------------------------------------------------------------ messages ---

router.get(
  '/conversations/:id/messages',
  wrap(async (req, res) => {
    const user = requireChat(req);
    const asked = Object.fromEntries(['before', 'after', 'around', 'limit'].filter((k) => req.query[k]).map((k) => [k, req.query[k]]));
    const page = parse(z.object({ before: id.optional(), after: id.optional(), around: id.optional(), limit: id.optional() }), asked);
    res.json({ data: messagesOf(user, req.params.id, page) });
  }),
);

router.post(
  '/conversations/:id/messages',
  sending,
  wrap(async (req, res) => {
    const user = requireChat(req);
    const body = parse(
      words.extend({ client_key: z.string().regex(/^[\w-]{0,64}$/).optional().default(''), reply_to: id.nullable().optional().default(null) }),
      req.body,
    );
    const { created, message } = send(user, req.params.id, body);
    res.status(created ? 201 : 200).json({ data: message });
  }),
);

router.post(
  '/conversations/:id/read',
  wrap(async (req, res) => {
    const user = requireChat(req);
    res.json({ data: markRead(user, req.params.id, parse(z.object({ message_id: id }), req.body).message_id) });
  }),
);

router.post(
  '/conversations/:id/typing',
  wrap(async (req, res) => {
    typing(requireChat(req), req.params.id);
    res.json({ data: { ok: true } });
  }),
);

router.get('/messages/:id', wrap(async (req, res) => res.json({ data: messageShown(requireChat(req), req.params.id) })));

router.patch(
  '/messages/:id',
  changing,
  wrap(async (req, res) => res.json({ data: edit(requireChat(req), req.params.id, parse(words, req.body)) })),
);

router.delete(
  '/messages/:id',
  changing,
  wrap(async (req, res) => {
    const user = requireChat(req);
    const { message, conversation, already } = remove(user, req.params.id);
    if (!already) {
      audit(req, {
        action: 'chat.message_deleted', entity: 'chat_message', entityId: message.id, tenantId: user.tenant_id,
        detail: { conversation_id: conversation.id, own: message.user_id === user.id },
      });
    }
    res.json({ data: messageShown(user, message.id) });
  }),
);

router.put('/messages/:id/reactions/:reaction', changing, wrap(async (req, res) => res.json({ data: react(requireChat(req), req.params.id, req.params.reaction, true) })));
router.delete('/messages/:id/reactions/:reaction', changing, wrap(async (req, res) => res.json({ data: react(requireChat(req), req.params.id, req.params.reaction, false) })));

// -------------------------------------------------------- whoever looks after it ---

router.get(
  '/settings',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    res.json({ data: chatSettings(tenant.id) });
  }),
);

router.put(
  '/settings',
  wrap(async (req, res) => {
    // Whether people here write to each other, and what becomes of it, is the
    // account's to say. Whoever looks after the account sees how it is set.
    if (req.user.is_staff || req.user.role !== 'customer_admin') throw new HttpError(403, 'Only an administrator of the account can change this.');
    const tenant = req.scope.resolveTenant(req);
    const body = parse(
      z.object({
        enabled: z.boolean().optional(),
        edit_minutes: z.coerce.number().int().min(0).max(525_600).optional(),
        user_delete: z.boolean().optional(),
        who_creates: z.enum(['everyone', 'admins']).optional(),
      }),
      req.body,
    );
    if (body.enabled && !tenant.chat_allowed) throw new HttpError(409, 'Chat is not available on this account yet. Ask your phone company to make it available.');
    db.prepare(
      `UPDATE tenants SET chat_enabled = coalesce(?, chat_enabled), chat_edit_minutes = coalesce(?, chat_edit_minutes),
              chat_user_delete = coalesce(?, chat_user_delete), chat_who_creates = coalesce(?, chat_who_creates) WHERE id = ?`,
    ).run(
      body.enabled === undefined ? null : Number(body.enabled), body.edit_minutes ?? null,
      body.user_delete === undefined ? null : Number(body.user_delete), body.who_creates ?? null, tenant.id,
    );
    audit(req, {
      action: body.enabled === undefined || body.enabled === Boolean(tenant.chat_enabled) ? 'chat.settings_changed' : body.enabled ? 'chat.enabled' : 'chat.disabled',
      entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: body,
    });
    res.json({ data: chatSettings(tenant.id) });
  }),
);

/** Whether the account may have it at all. Turning it off keeps what was written. */
router.put(
  '/platform',
  wrap(async (req, res) => {
    if (!req.scope.isSuper) throw new HttpError(403, 'Only the platform can do this');
    const tenant = req.scope.resolveTenant(req);
    const { allowed } = parse(z.object({ allowed: z.boolean() }), req.body);
    db.prepare('UPDATE tenants SET chat_allowed = ? WHERE id = ?').run(Number(allowed), tenant.id);
    audit(req, { action: allowed ? 'chat.allowed' : 'chat.not_allowed', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: { allowed } });
    res.json({ data: chatSettings(tenant.id) });
  }),
);
