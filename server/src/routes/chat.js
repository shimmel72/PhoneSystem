import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse, signInPassword } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { throttle } from '../middleware/throttle.js';
import { requireCustomerAdmin } from './extensions.js';
import {
  LIMITS, chatOn, chatSettings, chatFor, peopleOf, conversationsOf, conversationShown, peopleIn, openChannels, start, change,
  join, leave, addPeople, removePerson, setMine, messagesOf, messageShown, send, edit, remove, react, markRead, typing, syncFor, unreadTotal,
  startFile, fileFor, filesIn,
} from '../services/chat.js';
import { FILE_LIMITS, addPart, cancelFile, finishFile } from '../services/chat-files.js';
import { searchFor } from '../services/chat-search.js';
import { LEAST_DAYS, wouldGo } from '../services/chat-retention.js';
import { assertScope, conversationsOfRecord, eraseWords, holdsOf, peopleOfRecord, personOfRecord, placeHold, releaseHold, writtenBy } from '../services/chat-records.js';
import { presenceChanged } from '../services/presence.js';
import { beginExport, buildExport, dropExport, exportPart, exportsOf, exportShown } from '../services/chat-export.js';
import { noticeOfChatCopy } from '../services/account-notices.js';

export const router = Router();

/**
 * Team chat (services/chat.js).
 *
 * Two audiences, and they do not meet:
 *
 *   the people on the account   -- everything anybody wrote, in the
 *                                  conversations they are in and in no others;
 *   whoever looks after it      -- the switches, how long it is kept, and
 *                                  keeping, copying and erasing it. The
 *                                  account's administrator, and for some of
 *                                  it the platform.
 *
 * The first refuses anybody of the platform's or a reseller's before anything
 * else is looked at. They are numbered in a table of their own, so member of
 * staff 12 would otherwise be taken for the customer's person 12.
 *
 * No route here takes an account from the address or the body, except those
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
router.use(['/conversations', '/messages', '/files', '/search'], (req, _res, next) => {
  req.audited = true;
  next();
});

/**
 * What an administrator would ask about later: who, which, and when. No name
 * and no word. Of an open channel only, which anybody on the account can see
 * for themselves: of a private one, as of a group, the entry alone would say
 * that it exists and who is in it.
 */
const record = (req, action, conversation, detail = {}) => {
  if (conversation.kind !== 'channel' || conversation.is_private) return;
  audit(req, { action, entity: 'chat_conversation', entityId: conversation.id, tenantId: req.user.tenant_id, detail });
};

const byPerson = (req) => `${req.user.is_staff ? 'staff' : 'user'}-${req.user.id}`;
const sending = throttle({ name: 'chat-send', limit: LIMITS.sends, windowMs: LIMITS.sendsMs, keyBy: byPerson });
const changing = throttle({ name: 'chat-change', limit: 120, windowMs: 60_000, keyBy: byPerson });
/** Ten files of the largest size are 290 parts. */
const uploading = throttle({ name: 'chat-upload', limit: 600, windowMs: 60_000, keyBy: byPerson });
const searching = throttle({ name: 'chat-search', limit: 40, windowMs: 60_000, keyBy: byPerson });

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
    record(req, 'chat.channel_created', made, { people: made.member_count });
    res.status(201).json({ data: made });
  }),
);

/** With the count over all of them, so that a page told of a message asks once and not twice. */
router.get(
  '/conversations/:id',
  wrap(async (req, res) => {
    const user = requireChat(req);
    res.json({ data: { ...conversationShown(user, req.params.id), unread_total: unreadTotal(user) } });
  }),
);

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
    const action = conversation.archived === Boolean(before.archived_at) ? 'chat.channel_changed' : conversation.archived ? 'chat.channel_archived' : 'chat.channel_reopened';
    record(req, action, conversation, { changed: Object.keys(body) });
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
    if (added.length) record(req, 'chat.people_added', conversation, { user_ids: added });
    res.json({ data: peopleIn(user, conversation.id) });
  }),
);

router.delete(
  '/conversations/:id/members/:userId',
  changing,
  wrap(async (req, res) => {
    const user = requireChat(req);
    const conversation = removePerson(user, req.params.id, req.params.userId);
    record(req, 'chat.person_removed', conversation, { user_id: Number(req.params.userId) });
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
      words.extend({
        client_key: z.string().regex(/^[\w-]{0,64}$/).optional().default(''),
        reply_to: id.nullable().optional().default(null),
        file_ids: z.array(id).max(FILE_LIMITS.perMessage + 1).optional().default([]),
      }),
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
    const read = markRead(user, req.params.id, parse(z.object({ message_id: id }), req.body).message_id);
    // As the list shows it now, for the page not to ask for the list again.
    res.json({ data: { ...read, conversation: { ...conversationShown(user, req.params.id), unread_total: read.unread_total } } });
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
    // Only in an open channel: two people each deleting a message in the same
    // conversation would otherwise say in the log that they write to each other.
    if (!already && conversation.kind === 'channel' && !conversation.is_private) {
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

// --------------------------------------------------------- files, and looking ---

router.post(
  '/conversations/:id/files',
  uploading,
  wrap(async (req, res) => {
    const user = requireChat(req);
    // A file can be called anything, a line break included; what is kept of it is cleanName()'s.
    const body = parse(z.object({ name: z.string().max(1000), bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) }), req.body, { verbatim: ['name'] });
    res.status(201).json({ data: startFile(user, req.params.id, body) });
  }),
);

/** The bytes are read ahead of the general parser, in index.js: a part, and never more. */
router.put(
  '/files/:id/parts/:n',
  uploading,
  wrap(async (req, res) => {
    addPart(requireChat(req), req.params.id, /^\d{1,4}$/.test(req.params.n) ? Number(req.params.n) : -1, req.body);
    res.json({ data: { ok: true } });
  }),
);

router.post('/files/:id/done', uploading, wrap(async (req, res) => res.json({ data: finishFile(requireChat(req), req.params.id) })));

router.delete(
  '/files/:id',
  uploading,
  wrap(async (req, res) => {
    cancelFile(requireChat(req), req.params.id);
    res.json({ data: { ok: true } });
  }),
);

/**
 * The file itself. A page asks for it as it asks for anything else, with who
 * it is, so there is no address that opens one without being signed in and in
 * the conversation. And whatever it is, a picture too, it is handed out as a
 * download that may do nothing: opened on its own it is saved and not shown,
 * and a page that made a browser show it would show it with no script, no
 * form and none of the portal's session.
 */
router.get(
  '/files/:id',
  wrap(async (req, res) => {
    const { file, shown, bytes } = fileFor(requireChat(req), req.params.id);
    const whole = bytes();
    res.set({
      'content-type': file.content_type || 'application/octet-stream',
      'content-disposition': `attachment; filename="file"; filename*=UTF-8''${encodeURIComponent(shown.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`,
      'content-security-policy': "default-src 'none'; sandbox",
      'cross-origin-resource-policy': 'same-origin',
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
    });
    res.end(whole);
  }),
);

router.get(
  '/conversations/:id/files',
  wrap(async (req, res) => {
    const user = requireChat(req);
    const { before } = parse(z.object({ before: id.optional() }), { before: req.query.before || undefined });
    res.json({ data: filesIn(user, req.params.id, { before }) });
  }),
);

/** In the body and not the address, because an address is written into the web server's log. */
router.post(
  '/search',
  searching,
  wrap(async (req, res) => {
    const user = requireChat(req);
    const body = parse(z.object({ q: z.string().trim().min(1, 'Type a word to look for').max(200), conversation_id: id.optional(), before: id.optional() }), req.body);
    res.json({ data: await searchFor(user, body) });
  }),
);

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
        files: z.boolean().optional(),
        phone_notices: z.boolean().optional(),
        // How many days messages are kept. 0: until somebody deletes them.
        retention_days: z.coerce.number().int().min(0).max(36_500).refine((n) => !n || n >= LEAST_DAYS, `At least ${LEAST_DAYS} days, or 0 to keep them`).optional(),
        /** What would go was shown, and is to go. */
        delete_older: z.boolean().optional(),
      }),
      req.body,
    );
    const { delete_older: agreed, ...set } = body;
    const days = body.retention_days ?? tenant.chat_retention_days;
    const shorter = days > 0 && (!tenant.chat_retention_days || days < tenant.chat_retention_days);
    if (shorter && !agreed) {
      const { messages, files } = wouldGo(tenant.id, days);
      if (messages) {
        throw new HttpError(
          409,
          `${messages.toLocaleString('en-US')} ${messages === 1 ? 'message is' : 'messages are'} older than ${days} days and would be deleted for good${files ? `, with ${files.toLocaleString('en-US')} ${files === 1 ? 'file' : 'files'}` : ''}.`,
          { messages: String(messages), files: String(files) },
        );
      }
    }
    if (body.enabled && !tenant.chat_allowed) throw new HttpError(409, 'Chat is not available on this account yet. Ask your phone company to make it available.');
    db.prepare(
      `UPDATE tenants SET chat_enabled = coalesce(?, chat_enabled), chat_edit_minutes = coalesce(?, chat_edit_minutes),
              chat_user_delete = coalesce(?, chat_user_delete), chat_who_creates = coalesce(?, chat_who_creates),
              chat_send_files = coalesce(?, chat_send_files), chat_phone_notices = coalesce(?, chat_phone_notices), chat_retention_days = ?,
              chat_retention_set_at = CASE WHEN ? THEN datetime('now') ELSE coalesce(chat_retention_set_at, datetime('now')) END WHERE id = ?`,
    ).run(
      body.enabled === undefined ? null : Number(body.enabled), body.edit_minutes ?? null,
      body.user_delete === undefined ? null : Number(body.user_delete), body.who_creates ?? null,
      body.files === undefined ? null : Number(body.files), body.phone_notices === undefined ? null : Number(body.phone_notices), days, Number(shorter), tenant.id,
    );
    audit(req, {
      action: body.enabled === undefined || body.enabled === Boolean(tenant.chat_enabled) ? 'chat.settings_changed' : body.enabled ? 'chat.enabled' : 'chat.disabled',
      entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: set,
    });
    // Until an administrator says otherwise, who is available is shown where there is chat.
    if (body.enabled !== undefined) presenceChanged(tenant.id);
    res.json({ data: chatSettings(tenant.id) });
  }),
);

/** Whether the account may have it at all, and how much of the disk its files may take. Turning it off keeps what was written. */
router.put(
  '/platform',
  wrap(async (req, res) => {
    if (!req.scope.isSuper) throw new HttpError(403, 'Only the platform can do this');
    const tenant = req.scope.resolveTenant(req);
    const body = parse(z.object({ allowed: z.boolean().optional(), storage_mb: z.coerce.number().int().min(0).max(10_000_000).optional() }), req.body);
    db.prepare('UPDATE tenants SET chat_allowed = coalesce(?, chat_allowed), chat_storage_mb = coalesce(?, chat_storage_mb) WHERE id = ?').run(
      body.allowed === undefined ? null : Number(body.allowed), body.storage_mb ?? null, tenant.id,
    );
    audit(req, {
      action: body.allowed === undefined ? 'chat.storage_changed' : body.allowed ? 'chat.allowed' : 'chat.not_allowed',
      entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: body,
    });
    if (body.allowed !== undefined) presenceChanged(tenant.id);
    res.json({ data: chatSettings(tenant.id) });
  }),
);

// ------------------------------------------------- keeping, copying, erasing ---

/** The account's administrator. Its reseller has no part in it. */
function administrator(req) {
  if (ownPerson(req).role !== 'customer_admin') throw new HttpError(403, 'Only an administrator of the account can do this.');
  return req.user;
}

/** Them, or the platform, which may have been told by a court to keep something, and has accounts that nobody can sign in to any more. */
function administratorOrPlatform(req) {
  if (!req.scope.isSuper) administrator(req);
  return req.scope.resolveTenant(req);
}

/**
 * The password once more, for what lets an administrator read what is not
 * theirs or cannot be undone: a page left open is not enough, nor a stolen
 * session. 422 and not 401, which the page takes for a session that is over.
 */
const askedAgain = throttle({ name: 'password-again', limit: 20, windowMs: 60 * 60_000, keyBy: byPerson });
function assertPassword(req, password, action) {
  if (bcrypt.compareSync(password, req.user.password_hash || '')) return;
  audit(req, { action, entity: 'tenant', entityId: req.scope.resolveTenant(req).id, tenantId: req.scope.resolveTenant(req).id, detail: { refused: 'wrong password' } });
  throw new HttpError(422, 'That password is not right.', { password: 'That password is not right' });
}

const why = z.string().trim().min(1, 'Say why').max(500);

router.get(
  '/records',
  wrap(async (req, res) => {
    const tenant = administratorOrPlatform(req);
    res.json({
      data: {
        holds: holdsOf(tenant.id, req.user),
        people: peopleOfRecord(tenant.id),
        conversations: conversationsOfRecord(tenant.id, req.user),
        exports: req.scope.isSuper ? [] : exportsOf(tenant.id, req.user),
      },
    });
  }),
);

router.post(
  '/holds',
  changing,
  wrap(async (req, res) => {
    const tenant = administratorOrPlatform(req);
    const body = parse(z.object({ scope: z.enum(['account', 'person', 'conversation']), ref_id: id.nullable().optional(), reason: why }), req.body);
    const hold = placeHold(tenant.id, req.user, body);
    audit(req, { action: 'chat.hold_placed', entity: 'chat_hold', entityId: hold, tenantId: tenant.id, detail: { scope: body.scope, ref_id: body.ref_id ?? null, ...(req.user.is_staff ? {} : { reason: body.reason }) } });
    res.status(201).json({ data: holdsOf(tenant.id, req.user).find((h) => h.id === hold) });
  }),
);

router.post(
  '/holds/:id/release',
  changing,
  wrap(async (req, res) => {
    const tenant = administratorOrPlatform(req);
    const hold = releaseHold(tenant.id, req.user, req.params.id);
    audit(req, { action: 'chat.hold_released', entity: 'chat_hold', entityId: hold.id, tenantId: tenant.id, detail: { scope: hold.scope, ref_id: hold.ref_id || null } });
    res.json({ data: holdsOf(tenant.id, req.user).find((h) => h.id === hold.id) });
  }),
);

const aDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'A date').refine((d) => !Number.isNaN(Date.parse(d)), 'There is no such day').or(z.literal('')).optional().default('');

router.post(
  '/exports',
  askedAgain,
  wrap(async (req, res) => {
    const user = administrator(req);
    const { password, ...body } = parse(
      z.object({
        password: z.string().min(1, 'Your password'), reason: why, scope: z.enum(['account', 'people', 'conversation']),
        ref_ids: z.array(id).max(100).optional().default([]), from: aDay, to: aDay,
      }),
      req.body,
      signInPassword,
    );
    assertPassword(req, password, 'chat.exported');
    if (body.from && body.to && body.from > body.to) throw new HttpError(422, 'The first day is after the last one.');
    body.ref_ids = assertScope(user.tenant_id, user, body.scope, body.ref_ids);
    const { export: made, size } = beginExport(user, body);
    // The other administrators are told at once, whoever asked: it is the way
    // to read conversations one is not in, and an administrator's login may be
    // one a reseller or the platform made for itself.
    const told = noticeOfChatCopy({ tenantId: user.tenant_id, actor: req.user, scope: body.scope });
    // Written down before anything is made, whether or not it is ever fetched.
    audit(req, { action: 'chat.exported', entity: 'chat_export', entityId: made.id, tenantId: user.tenant_id, detail: { ...body, messages: size.messages, files: size.files, administrators_emailed: told } });
    void buildExport(made.id);
    res.status(202).json({ data: exportShown(made, user) });
  }),
);

router.get(
  '/exports/:id/parts/:n',
  wrap(async (req, res) => {
    const user = administrator(req);
    const n = /^\d{1,4}$/.test(req.params.n) ? Number(req.params.n) : 0;
    const { e, count, data } = exportPart(user, req.params.id, n);
    audit(req, { action: 'chat.export_downloaded', entity: 'chat_export', entityId: e.id, tenantId: user.tenant_id, detail: { part: n, of: count } });
    res.set({
      'content-type': 'application/zip',
      'content-disposition': `attachment; filename="chat-${e.created_at.slice(0, 10)}-${e.id}${count > 1 ? `-part-${n}-of-${count}` : ''}.zip"`,
      'cache-control': 'private, no-store',
    });
    res.end(data);
  }),
);

router.delete(
  '/exports/:id',
  wrap(async (req, res) => {
    const user = administrator(req);
    const e = dropExport(user.tenant_id, req.params.id);
    audit(req, { action: 'chat.export_deleted', entity: 'chat_export', entityId: e.id, tenantId: user.tenant_id });
    res.json({ data: { ok: true } });
  }),
);

/** How much somebody wrote, for asking before it is erased. */
router.get(
  '/records/people/:id',
  wrap(async (req, res) => {
    const tenant = administratorOrPlatform(req);
    res.json({ data: { ...personOfRecord(tenant.id, req.params.id), ...writtenBy(tenant.id, req.params.id) } });
  }),
);

router.post(
  '/records/people/:id/erase',
  askedAgain,
  wrap(async (req, res) => {
    const tenant = administratorOrPlatform(req);
    const { password, confirm } = parse(z.object({ password: z.string().min(1, 'Your password'), confirm: z.string().min(1, 'Type their name') }), req.body, signInPassword);
    const { name } = personOfRecord(tenant.id, req.params.id);
    if (confirm.trim() !== name.trim()) throw new HttpError(422, `Type “${name}” to confirm.`, { confirm: `Type “${name}”` });
    assertPassword(req, password, 'chat.person_erased');
    const { person, ...done } = eraseWords(tenant.id, req.params.id, req.user.is_staff ? null : req.user.id);
    // Whose, by number alone: the name is what was to go.
    audit(req, { action: 'chat.person_erased', entity: 'user', entityId: person.id, tenantId: tenant.id, detail: done });
    res.json({ data: done });
  }),
);
