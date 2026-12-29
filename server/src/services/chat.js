import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { openWords as open, sealWords as seal } from '../lib/chat-words.js';
import { directory } from '../lib/directory.js';
import { personalPortalSql } from '../lib/personal-portal.js';
import { publish, openStreams } from '../lib/live-stream.js';
import { clusterEnabled } from '../lib/cluster.js';
import {
  FILE_LIMITS, beginFile, bytesOf, fileBytes, fileShown, filesInWords, filesOn, idsOn, putOn, takeOffDisk, toBeSent,
} from './chat-files.js';
import { keepVersion, letGo } from './chat-retention.js';
import { pushSoon } from './chat-push.js';
import { onDnd, presenceOn } from './presence.js';

/**
 * Team chat: messages between the people on one account.
 *
 * What has to hold, and where it is held:
 *
 *   A conversation is read by the people in it and by nobody else. Not by an
 *   administrator of the account who is not in it, not by a reseller, not by
 *   the platform's staff. Everything that answers with a word somebody wrote,
 *   a file they sent, or with who is talking to whom, comes through
 *   conversationFor() or messageFor() below, and both begin with a live row in
 *   chat_members. So does looking for a word (services/chat-search.js).
 *
 *   No word of a message leaves this file except in the answer to somebody who
 *   may read it. Not in the activity log, an error, the server's log, a
 *   webhook, a notice, nor the live connection, which carries ids alone.
 *
 *   What was written is encrypted where it is kept. That is against a stolen
 *   database, and is not end-to-end: this server can open it, and has to.
 *
 *   It does not touch the telephones, and cannot reach 911. Every page that
 *   shows a place to type says so.
 *
 * Off for every account. The platform makes it available to one
 * (tenants.chat_allowed), and then that account's administrator turns it on
 * (tenants.chat_enabled).
 */

export const LIMITS = {
  text: 8000,
  name: 80,
  topic: 250,
  people: 500,
  channels: 200,
  mentions: 20,
  /** A channel bigger than this is called to attention by the people who run it. */
  everyone: 50,
  /** Messages by one person, and how long a time that is counted over. */
  sends: 30,
  sendsMs: 10_000,
  page: 100,
  /** An unread count stops here, and the page says "99+". */
  unread: 100,
  /** More to catch up on than this, and the page is told to begin again. */
  sync: 200,
};

/** Fixed, so that what is kept is one of these words and never something typed. */
export const REACTIONS = ['thumbs_up', 'heart', 'laugh', 'tada', 'eyes', 'check', 'thanks', 'sad'];

/** How long what happened is kept for a page that was away. After that it begins again. */
export const EVENT_DAYS = 7;

const SOMEBODY = 'Somebody who has left';

// ------------------------------------------------------------- the switches ---

const tenantRow = (id) => db.prepare('SELECT * FROM tenants WHERE id = ?').get(Number(id));

export const chatOn = (tenant) => Boolean(tenant?.chat_allowed && tenant?.chat_enabled);

/** What an account's switches are, for whoever may see them. Counts nothing anybody wrote. */
export function chatSettings(tenantId) {
  const t = tenantRow(tenantId);
  return {
    allowed: Boolean(t.chat_allowed),
    enabled: Boolean(t.chat_enabled),
    on: chatOn(t),
    edit_minutes: t.chat_edit_minutes,
    user_delete: Boolean(t.chat_user_delete),
    who_creates: t.chat_who_creates,
    bytes: db.prepare('SELECT coalesce(sum(length(body)), 0) AS n FROM chat_messages WHERE tenant_id = ?').get(t.id).n,
    phone_notices: Boolean(t.chat_phone_notices),
    files: Boolean(t.chat_send_files),
    file_bytes: fileBytes(t.id),
    storage_mb: t.chat_storage_mb,
    retention_days: t.chat_retention_days,
    retention_set_at: t.chat_retention_set_at,
  };
}

/**
 * Whether somebody can be written to: an active login on the account that can
 * sign in to the portal. Everybody else has the phone app alone, and the app
 * has no chat, so a message would wait where nobody sees it.
 */
const CAN_CHAT = `u.status = 'active' AND (
  (u.role != 'customer_user' AND coalesce(u.account_kind, 'portal') != 'phone') OR ${personalPortalSql('u', 't')})`;

/** Everybody on the account, for choosing who to write to. */
export function peopleOf(tenantId) {
  const lines = new Map(directory(tenantId).map((p) => [p.id, p.extensions[0] ?? '']));
  return db
    .prepare(
      `SELECT u.id, u.name, u.job_title, (${CAN_CHAT}) AS can_chat
         FROM users u JOIN tenants t ON t.id = u.tenant_id
        WHERE u.tenant_id = ? AND u.status = 'active' ORDER BY u.name COLLATE NOCASE, u.id`,
    )
    .all(tenantId)
    .map((p) => ({ ...p, extension: lines.get(p.id) ?? '', can_chat: Boolean(p.can_chat) }));
}

/** These people, if every one of them is on the account and can use chat. */
function whoCanChat(tenantId, ids) {
  const wanted = [...new Set(ids.map(Number))];
  const find = db.prepare(
    `SELECT u.id, u.name, (${CAN_CHAT}) AS can_chat FROM users u JOIN tenants t ON t.id = u.tenant_id
      WHERE u.id = ? AND u.tenant_id = ?`,
  );
  return wanted.map((id) => {
    const person = find.get(id, tenantId);
    // The same answer for another account's person as for nobody at all.
    if (!person) throw new HttpError(422, 'One of those people is not on this account.');
    if (!person.can_chat) throw new HttpError(422, `${person.name} uses the phone app only, and would not see a message here.`);
    return person;
  });
}

// ------------------------------------------------------------ who may read ---

const noSuch = () => new HttpError(404, 'There is no such conversation, or you are not in it.');

/**
 * The conversation, if this person is in it now. By id, account and membership
 * together, and one answer for all three being wrong: whether a conversation
 * exists is not said to somebody outside it.
 */
export function conversationFor(user, id) {
  const row = db
    .prepare(
      `SELECT c.*, m.role AS my_role, m.from_message_id, m.last_read_id, m.notify, m.hidden
         FROM chat_conversations c
         JOIN chat_members m ON m.conversation_id = c.id AND m.tenant_id = c.tenant_id
        WHERE c.id = ? AND c.tenant_id = ? AND m.user_id = ? AND m.left_at IS NULL`,
    )
    .get(Number(id), user.tenant_id, user.id);
  if (!row) throw noSuch();
  return row;
}

/** A message this person may read, and its conversation. */
export function messageFor(user, id) {
  const message = db.prepare('SELECT * FROM chat_messages WHERE id = ? AND tenant_id = ?').get(Number(id), user.tenant_id);
  const missing = new HttpError(404, 'There is no such message, or you are not in its conversation.');
  if (!message) throw missing;
  let conversation;
  try {
    conversation = conversationFor(user, message.conversation_id);
  } catch (err) {
    if (err instanceof HttpError) throw missing;
    throw err;
  }
  // Written before they were added.
  if (message.id <= conversation.from_message_id) throw missing;
  return { message, conversation };
}

const membersOf = (conversationId) =>
  db
    .prepare(
      `SELECT m.user_id AS id, u.name, u.job_title, m.role, m.joined_at, (${CAN_CHAT}) AS can_chat
         FROM chat_members m JOIN users u ON u.id = m.user_id JOIN tenants t ON t.id = m.tenant_id
        WHERE m.conversation_id = ? AND m.left_at IS NULL ORDER BY u.name COLLATE NOCASE, u.id`,
    )
    .all(conversationId)
    .map((p) => ({ ...p, can_chat: Boolean(p.can_chat) }));

const memberCount = (conversationId) =>
  db.prepare('SELECT count(*) AS n FROM chat_members WHERE conversation_id = ? AND left_at IS NULL').get(conversationId).n;

/**
 * Whether this person runs the conversation: who made it, and an administrator
 * of the account who is in it. Where whoever ran it has left, it is whoever has
 * been there longest, so that no channel is ever without somebody.
 */
function runs(user, conversation) {
  if (conversation.kind === 'dm') return false;
  if (conversation.my_role === 'manager' || user.role === 'customer_admin') return true;
  const first = db
    .prepare(
      `SELECT user_id FROM chat_members WHERE conversation_id = ? AND left_at IS NULL
        ORDER BY role = 'manager' DESC, joined_at, id LIMIT 1`,
    )
    .get(conversation.id);
  return first?.user_id === user.id && !db.prepare("SELECT 1 FROM chat_members WHERE conversation_id = ? AND left_at IS NULL AND role = 'manager'").get(conversation.id);
}

function assertRuns(user, conversation) {
  if (!runs(user, conversation)) {
    throw new HttpError(403, `Only whoever runs this ${conversation.kind === 'channel' ? 'channel' : 'group'}, or an administrator who is in it, can do that.`);
  }
}

// ---------------------------------------------------------------- the words ---

const short = (text) => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > 140 ? `${line.slice(0, 139)}…` : line;
};

/** A message in a line, for the list and a quotation: its words, or else what it carries. */
const inALine = (m) => (m.deleted_at ? 'This message was deleted' : short(open(m.body)) || filesInWords(filesOn([m.id]).get(m.id)));

/** When a time of the database's own was. They are UTC, without saying so. */
const when = (stamp) => Date.parse(`${stamp.replace(' ', 'T')}Z`);

/** Whether it may still be changed by whoever wrote it. */
const editable = (user, message, conversation, tenant) =>
  message.kind === 'text' && !message.deleted_at && message.user_id === user.id && !conversation.archived_at &&
  tenant.chat_edit_minutes > 0 && Date.now() - when(message.created_at) < tenant.chat_edit_minutes * 60_000;

/** Whether this person may take it back: their own where the account lets them, and anybody's where they run it. */
const deletable = (user, message, conversation, tenant) =>
  message.kind === 'text' && !message.deleted_at &&
  ((message.user_id === user.id && Boolean(tenant.chat_user_delete)) || runs(user, conversation));

/** Messages as the page draws them, for somebody already found to be in the conversation. */
function shown(user, conversation, rows) {
  if (!rows.length) return [];
  const tenant = tenantRow(user.tenant_id);
  const inRunning = runs(user, conversation);
  const marks = rows.map(() => '?').join(',');
  const ids = rows.map((r) => r.id);
  const names = new Map(db.prepare(`SELECT id, name FROM users WHERE tenant_id = ? AND id IN (SELECT user_id FROM chat_messages WHERE id IN (${marks}))`).all(tenant.id, ...ids).map((u) => [u.id, u.name]));
  const mentions = db.prepare(`SELECT message_id, user_id FROM chat_mentions WHERE message_id IN (${marks})`).all(...ids);
  const reactions = db
    .prepare(
      `SELECT r.message_id, r.reaction, r.user_id, u.name FROM chat_reactions r JOIN users u ON u.id = r.user_id
        WHERE r.message_id IN (${marks}) ORDER BY r.id`,
    )
    .all(...ids);
  const quoted = db.prepare('SELECT * FROM chat_messages WHERE id = ? AND conversation_id = ?');
  const files = filesOn(ids);

  return rows.map((m) => {
    const mine = m.user_id === user.id;
    const here = mentions.filter((x) => x.message_id === m.id).map((x) => x.user_id);
    const marksOn = new Map();
    for (const r of reactions) {
      if (r.message_id !== m.id) continue;
      const one = marksOn.get(r.reaction) ?? { reaction: r.reaction, count: 0, mine: false, names: [] };
      one.count += 1;
      if (r.user_id === user.id) one.mine = true;
      if (one.names.length < 20) one.names.push(r.name);
      marksOn.set(r.reaction, one);
    }
    let reply = null;
    if (m.reply_to) {
      const to = quoted.get(m.reply_to, conversation.id);
      // Somebody added later must not read in a quotation what they were
      // not shown in the conversation.
      const hidden = !to || to.id <= conversation.from_message_id;
      reply = hidden
        ? { id: null, author: '', text: 'An earlier message' }
        : { id: to.id, author: to.author_name, text: inALine(to) };
    }
    return {
      id: m.id,
      conversation_id: m.conversation_id,
      user_id: m.user_id,
      author: names.get(m.user_id) ?? (m.author_name || SOMEBODY),
      mine,
      kind: m.kind,
      text: m.deleted_at ? '' : open(m.body),
      files: m.deleted_at ? [] : files.get(m.id) ?? [],
      reply_to: reply,
      mentions: here.filter(Boolean),
      everyone: here.includes(0),
      mentions_me: !mine && (here.includes(user.id) || here.includes(0)),
      reactions: [...marksOn.values()],
      edited: Boolean(m.edited_at),
      deleted: Boolean(m.deleted_at),
      created_at: m.created_at,
      client_key: mine ? m.client_key : '',
      can_edit: editable(user, m, conversation, tenant),
      can_delete: m.kind === 'text' && !m.deleted_at && ((mine && Boolean(tenant.chat_user_delete)) || inRunning),
    };
  });
}

export const messageShown = (user, id) => {
  const { message, conversation } = messageFor(user, id);
  return shown(user, conversation, [message])[0];
};

/** One page of a conversation, oldest first. */
export function messagesOf(user, conversationId, { before, after, around, limit = 50 } = {}) {
  const conversation = conversationFor(user, conversationId);
  const most = Math.min(LIMITS.page, Math.max(1, Math.floor(Number(limit)) || 50));
  const older = (id, n) =>
    db.prepare('SELECT * FROM chat_messages WHERE conversation_id = ? AND id > ? AND id < ? ORDER BY id DESC LIMIT ?')
      .all(conversation.id, conversation.from_message_id, id, n).reverse();
  const newer = (id, n) =>
    db.prepare('SELECT * FROM chat_messages WHERE conversation_id = ? AND id > ? ORDER BY id LIMIT ?')
      .all(conversation.id, Math.max(id, conversation.from_message_id), n);

  let rows;
  if (around) {
    const half = Math.max(1, Math.floor(most / 2));
    rows = [...older(around, half), ...newer(around - 1, most - half)];
  } else if (after !== undefined) {
    rows = newer(after, most);
  } else {
    rows = older(before ?? Number.MAX_SAFE_INTEGER, most);
  }
  const first = rows[0]?.id;
  const last = rows[rows.length - 1]?.id;
  return {
    messages: shown(user, conversation, rows),
    more_before: first ? older(first, 1).length > 0 : false,
    more_after: last ? newer(last, 1).length > 0 : false,
    last_read_id: conversation.last_read_id,
  };
}

// --------------------------------------------------------------------- files ---

/** A file this person may have: on a message they may read, or their own and not sent yet. */
export function fileFor(user, id) {
  const missing = new HttpError(404, 'There is no such file, or you are not in its conversation.');
  const file = db.prepare("SELECT * FROM chat_files WHERE id = ? AND tenant_id = ? AND status = 'stored'").get(Number(id), user.tenant_id);
  if (!file) throw missing;
  if (!file.message_id) {
    if (file.user_id !== user.id) throw missing;
    conversationFor(user, file.conversation_id);
  } else {
    try {
      if (messageFor(user, file.message_id).message.deleted_at) throw missing;
    } catch (err) {
      throw err instanceof HttpError ? missing : err;
    }
  }
  return { file, shown: fileShown(file), bytes: () => bytesOf(file) };
}

/** Makes room for a file somebody is about to send here. */
export function startFile(user, conversationId, body) {
  const conversation = conversationFor(user, conversationId);
  assertWritable(conversation);
  return beginFile(user, conversation, tenantRow(user.tenant_id), body);
}

/** The files in a conversation, newest first. */
export function filesIn(user, conversationId, { before, limit = 50 } = {}) {
  const conversation = conversationFor(user, conversationId);
  const rows = db
    .prepare(
      `SELECT f.*, x.created_at AS sent_at, coalesce(u.name, x.author_name) AS author
         FROM chat_files f JOIN chat_messages x ON x.id = f.message_id LEFT JOIN users u ON u.id = x.user_id
        WHERE f.conversation_id = ? AND f.status = 'stored' AND f.id < ? AND x.id > ? AND x.deleted_at IS NULL
        ORDER BY f.id DESC LIMIT ?`,
    )
    .all(conversation.id, before ?? Number.MAX_SAFE_INTEGER, conversation.from_message_id, limit + 1);
  return {
    files: rows.slice(0, limit).map((f) => ({ ...fileShown(f), message_id: f.message_id, author: f.author || SOMEBODY, sent_at: f.sent_at })),
    more: rows.length > limit,
  };
}

// ------------------------------------------------------- the list, and unread ---

const UNREAD = `(SELECT count(*) FROM (
  SELECT 1 FROM chat_messages x WHERE x.conversation_id = m.conversation_id
     AND x.id > max(m.last_read_id, m.from_message_id) AND x.kind = 'text' AND x.deleted_at IS NULL
     AND x.user_id IS NOT m.user_id LIMIT ${LIMITS.unread}))`;
const CALLED = `EXISTS (
  SELECT 1 FROM chat_mentions n JOIN chat_messages x ON x.id = n.message_id
   WHERE n.conversation_id = m.conversation_id AND n.user_id IN (m.user_id, 0)
     AND n.message_id > max(m.last_read_id, m.from_message_id) AND x.user_id IS NOT m.user_id)`;

/** How many there are to read, over everything this person has not silenced. */
export function unreadTotal(user) {
  const { n } = db
    .prepare(
      `SELECT coalesce(sum(${UNREAD}), 0) AS n FROM chat_members m
        WHERE m.user_id = ? AND m.tenant_id = ? AND m.left_at IS NULL AND m.notify != 'none'`,
    )
    .get(user.id, user.tenant_id);
  return Math.min(n, LIMITS.unread);
}

/** Every conversation this person is in, or the one that was asked for. */
export function conversationsOf(user, onlyId = null) {
  const rows = db
    .prepare(
      `SELECT c.*, m.role AS my_role, m.from_message_id, m.last_read_id, m.notify, m.hidden,
              ${UNREAD} AS unread, ${CALLED} AS called
         FROM chat_members m JOIN chat_conversations c ON c.id = m.conversation_id AND c.tenant_id = m.tenant_id
        WHERE m.user_id = ? AND m.tenant_id = ? AND m.left_at IS NULL ${onlyId ? 'AND c.id = ?' : ''}
        ORDER BY coalesce(c.last_message_at, c.created_at) DESC, c.id DESC`,
    )
    .all(...[user.id, user.tenant_id, ...(onlyId ? [Number(onlyId)] : [])]);
  const latest = db.prepare('SELECT * FROM chat_messages WHERE conversation_id = ? AND id > ? ORDER BY id DESC LIMIT 1');
  // Only its name is wanted, of somebody whose login is gone from a
  // conversation between two.
  const wasThere = db.prepare(
    "SELECT author_name FROM chat_messages WHERE conversation_id = ? AND user_id IS NULL AND author_name <> '' ORDER BY id DESC LIMIT 1",
  );
  return rows.map((c) => {
    // A channel can have hundreds, and is known by its name.
    const members = c.kind === 'channel' ? [] : membersOf(c.id);
    const others = members.filter((p) => p.id !== user.id);
    const last = latest.get(c.id, c.from_message_id);
    const gone = c.kind === 'dm' && !others.length;
    return {
      id: c.id,
      kind: c.kind,
      name: c.name,
      title:
        c.name ||
        (gone ? wasThere.get(c.id)?.author_name || SOMEBODY : others.map((p) => p.name).join(', ')) ||
        'Only you',
      topic: c.topic,
      is_private: Boolean(c.is_private),
      archived: Boolean(c.archived_at),
      member_count: c.kind === 'channel' ? memberCount(c.id) : members.length,
      others: others.slice(0, 10).map(({ id, name, can_chat }) => ({ id, name, can_chat })),
      notify: c.notify,
      hidden: Boolean(c.hidden),
      runs: runs(user, c),
      unread: c.unread,
      mentioned: Boolean(c.called),
      last_read_id: c.last_read_id,
      last_activity: c.last_message_at ?? c.created_at,
      last_message: last
        ? {
            id: last.id,
            author: last.author_name,
            mine: last.user_id === user.id,
            kind: last.kind,
            text: inALine(last),
            created_at: last.created_at,
          }
        : null,
      ...writable(c, others),
    };
  });
}

/** Whether anything can be written here, and what should be said about it. */
function writable(conversation, others) {
  if (conversation.archived_at) return { can_write: false, notice: 'This channel is archived. It can be read and not written to.' };
  if (conversation.kind !== 'dm') return { can_write: true, notice: '' };
  if (!others.length) return { can_write: false, notice: 'This person is no longer on the account.' };
  if (!others[0].can_chat) return { can_write: true, notice: `${others[0].name} cannot sign in to this page at the moment, and sees what you write only once they can.` };
  return { can_write: true, notice: '' };
}

export const conversationShown = (user, id) => {
  conversationFor(user, id);
  return conversationsOf(user, id)[0];
};

/** Who is in it, for somebody who is. */
export function peopleIn(user, conversationId) {
  const conversation = conversationFor(user, conversationId);
  return membersOf(conversation.id);
}

/** Channels anybody on the account may join. A private one is not hinted at. */
export function openChannels(user) {
  return db
    .prepare(
      `SELECT c.id, c.name, c.topic, c.last_message_at,
              (SELECT count(*) FROM chat_members m WHERE m.conversation_id = c.id AND m.left_at IS NULL) AS member_count,
              EXISTS (SELECT 1 FROM chat_members m WHERE m.conversation_id = c.id AND m.user_id = ? AND m.left_at IS NULL) AS joined
         FROM chat_conversations c
        WHERE c.tenant_id = ? AND c.kind = 'channel' AND c.is_private = 0 AND c.archived_at IS NULL
        ORDER BY c.name COLLATE NOCASE`,
    )
    .all(user.id, user.tenant_id)
    .map((c) => ({ ...c, joined: Boolean(c.joined) }));
}

// ------------------------------------------------------ telling the open pages ---

/**
 * What happened, by number alone: which conversation, which message, what kind
 * of thing. Written with the change itself, so that a page that was away can
 * ask what it missed (syncFor), and told to the open pages once it is saved.
 */
function note(tenantId, conversationId, kind, { ref = 0, userId = null } = {}) {
  const { lastInsertRowid } = db
    .prepare('INSERT INTO chat_events (tenant_id, conversation_id, user_id, kind, ref_id) VALUES (?, ?, ?, ?, ?)')
    .run(tenantId, conversationId, userId, kind, ref);
  return Number(lastInsertRowid);
}

/** Does the work in one go, and then tells of whatever it noted. */
export function inOneGo(work) {
  const noted = [];
  const answer = db.transaction(() => work((...args) => noted.push(note(...args))))();
  // Several servers: each reads the table and tells its own pages (watchOthers).
  if (!clusterEnabled()) for (const id of noted) tell(db.prepare('SELECT * FROM chat_events WHERE id = ?').get(id));
  return answer;
}

/** The kinds that are about one message, which somebody added later was never shown. */
const ABOUT_A_MESSAGE = new Set(['message', 'edited', 'deleted', 'reaction']);

function tell(event) {
  if (!event || !openStreams()) return;
  const data = { id: event.id, kind: event.kind, conversation_id: event.conversation_id, message_id: event.ref_id };
  if (event.user_id) {
    publish({ tenantId: event.tenant_id, userIds: [event.user_id], event: 'chat', data });
    return;
  }
  const conversation = db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(event.conversation_id);
  if (!conversation) return;
  const members = db
    .prepare('SELECT user_id, from_message_id FROM chat_members WHERE conversation_id = ? AND left_at IS NULL')
    .all(conversation.id)
    .filter((m) => !ABOUT_A_MESSAGE.has(event.kind) || m.from_message_id < event.ref_id);
  if (event.kind !== 'message') {
    publish({ tenantId: event.tenant_id, userIds: members.map((m) => m.user_id), event: 'chat', data });
    return;
  }
  // Who is to be told aloud, as well as shown it.
  const message = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(event.ref_id);
  const quiet = quietOn(event.tenant_id);
  const aloud = new Set((message ? whoHears(conversation, message) : []).map((m) => m.user_id).filter((id) => !quiet.has(id)));
  for (const alert of [true, false]) {
    const userIds = members.filter((m) => aloud.has(m.user_id) === alert).map((m) => m.user_id);
    if (userIds.length) publish({ tenantId: event.tenant_id, userIds, event: 'chat', data: { ...data, alert } });
  }
}

/**
 * Whom a message is said to aloud: everybody in a conversation between people,
 * whoever is called by name in a channel, and nobody who asked not to be.
 */
export function whoHears(conversation, message) {
  if (message.kind !== 'text') return [];
  return db
    .prepare(
      `SELECT m.user_id, m.notify, m.last_read_id, (${CAN_CHAT}) AS can_chat,
              EXISTS (SELECT 1 FROM chat_mentions n WHERE n.message_id = @id AND n.user_id = m.user_id) AS by_name,
              EXISTS (SELECT 1 FROM chat_mentions n WHERE n.message_id = @id AND n.user_id = 0) AS everyone
         FROM chat_members m JOIN users u ON u.id = m.user_id JOIN tenants t ON t.id = m.tenant_id
        WHERE m.conversation_id = @conversation AND m.left_at IS NULL AND m.from_message_id < @id
          AND m.user_id IS NOT @author AND m.notify != 'none'`,
    )
    .all({ id: message.id, conversation: conversation.id, author: message.user_id })
    .filter((m) => m.by_name || m.everyone || (m.notify === 'all' && conversation.kind !== 'channel'));
}

/** Who on the account is on do not disturb, where that is shown to people and so is something they know of. */
const quietOn = (tenantId) => (presenceOn(tenantRow(tenantId)) ? onDnd(tenantId) : new Set());

let heardUpTo = null;
/**
 * With more than one server a message arrives at one and is wanted on them all,
 * so each looks for what is new. Never runs on a single server, and does not
 * read anything while nobody has a page open.
 */
export function watchOthers() {
  if (!clusterEnabled()) return;
  const newest = () => db.prepare('SELECT coalesce(max(id), 0) AS id FROM chat_events').get().id;
  if (heardUpTo === null || !openStreams()) {
    heardUpTo = newest();
    return;
  }
  const rows = db.prepare('SELECT * FROM chat_events WHERE id > ? ORDER BY id LIMIT 500').all(heardUpTo);
  for (const row of rows) {
    heardUpTo = row.id;
    tell(row);
  }
}

/** The newest thing that happened on the account, for a page to ask from later. */
const newestEvent = (tenantId) =>
  db.prepare('SELECT coalesce(max(id), 0) AS id FROM chat_events WHERE tenant_id = ?').get(tenantId).id;

/** What this person missed since `after`. `reset` says to begin again, there being no telling. */
export function syncFor(user, after) {
  const last = newestEvent(user.tenant_id);
  const base = { last, reset: false, events: [], unread_total: unreadTotal(user) };
  if (after === undefined || after === last) return base;
  // The one they heard last is gone, and what followed it may be too.
  if (!db.prepare('SELECT 1 FROM chat_events WHERE id = ? AND tenant_id = ?').get(after, user.tenant_id)) return { ...base, reset: true };
  const rows = db
    .prepare(
      `SELECT e.id, e.kind, e.conversation_id, e.ref_id AS message_id,
              -- The same question tell() answers for a page that was there.
              (e.kind = 'message' AND x.kind = 'text' AND x.user_id IS NOT m.user_id AND m.notify != 'none'
                AND ((m.notify = 'all' AND c.kind != 'channel')
                     OR EXISTS (SELECT 1 FROM chat_mentions n WHERE n.message_id = x.id AND n.user_id IN (m.user_id, 0)))) AS alert
         FROM chat_events e
         LEFT JOIN chat_members m ON m.conversation_id = e.conversation_id AND m.user_id = ? AND m.left_at IS NULL
         LEFT JOIN chat_conversations c ON c.id = e.conversation_id
         LEFT JOIN chat_messages x ON x.id = e.ref_id AND e.kind = 'message'
        WHERE e.tenant_id = ? AND e.id > ?
          AND (e.user_id = ? OR (e.user_id IS NULL AND m.id IS NOT NULL
               AND (e.kind NOT IN ('message', 'edited', 'deleted', 'reaction') OR e.ref_id > m.from_message_id)))
        ORDER BY e.id LIMIT ?`,
    )
    .all(user.id, user.tenant_id, after, user.id, LIMITS.sync + 1);
  if (rows.length > LIMITS.sync) return { ...base, reset: true };
  const quiet = quietOn(user.tenant_id).has(user.id);
  return { ...base, events: rows.map((e) => ({ ...e, alert: Boolean(e.alert) && !quiet })) };
}

/** Takes away what no page will ask for any more. */
export const pruneChatEvents = () =>
  db.prepare("DELETE FROM chat_events WHERE created_at < datetime('now', ?)").run(`-${EVENT_DAYS} days`).changes;

const typed = new Map();
/** Tells the others that somebody is writing. Kept nowhere, and passed on once in three seconds. */
export function typing(user, conversationId) {
  const conversation = conversationFor(user, conversationId);
  if (conversation.archived_at) return;
  const key = `${user.id}:${conversation.id}`;
  const now = Date.now();
  if (now - (typed.get(key) ?? 0) < 3000) return;
  if (typed.size > 5000) typed.clear();
  typed.set(key, now);
  const others = db
    .prepare('SELECT user_id FROM chat_members WHERE conversation_id = ? AND left_at IS NULL AND user_id != ?')
    .all(conversation.id, user.id)
    .map((r) => r.user_id);
  publish({ tenantId: user.tenant_id, userIds: others, event: 'chat.typing', data: { conversation_id: conversation.id, user_id: user.id } });
}

// ------------------------------------------------------------- writing ---

const INSERT_MESSAGE = `INSERT INTO chat_messages (tenant_id, conversation_id, user_id, author_id, author_name, kind, body, reply_to, client_key)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`;

function addMessage(tellOf, user, conversationId, { text, kind = 'text', replyTo = null, clientKey = '' }) {
  const id = Number(
    db.prepare(INSERT_MESSAGE).run(user.tenant_id, conversationId, user.id, user.id, user.name, kind, seal(text), replyTo, clientKey).lastInsertRowid,
  );
  db.prepare("UPDATE chat_conversations SET last_message_id = ?, last_message_at = datetime('now') WHERE id = ?").run(id, conversationId);
  tellOf(user.tenant_id, conversationId, 'message', { ref: id });
  return id;
}

/** Said by the page itself in the conversation: who came, who left, what it is called now. */
const say = (tellOf, user, conversationId, text) => addMessage(tellOf, user, conversationId, { text, kind: 'system' });

/** Whom a message calls, out of the people the page says it does. */
function calledIn(user, conversation, { text, mentions = [], everyone = false }) {
  const wanted = [...new Set(mentions.map(Number))];
  if (wanted.length > LIMITS.mentions) throw new HttpError(422, `A message can call ${LIMITS.mentions} people by name at most.`);
  const find = db.prepare(
    `SELECT u.name FROM chat_members m JOIN users u ON u.id = m.user_id
      WHERE m.conversation_id = ? AND m.user_id = ? AND m.left_at IS NULL`,
  );
  // Somebody not in it, or whose name is not in the text after all, is left
  // out and not refused: the name was typed over, or they have just left.
  const called = wanted.filter((id) => {
    const person = id === user.id ? null : find.get(conversation.id, id);
    return Boolean(person?.name) && text.includes(`@${person.name}`);
  });
  if (everyone && conversation.kind !== 'dm' && /@everyone\b/i.test(text)) {
    if (conversation.kind === 'channel' && memberCount(conversation.id) > LIMITS.everyone && !runs(user, conversation)) {
      throw new HttpError(403, `In a channel of more than ${LIMITS.everyone} people, only whoever runs it can call @everyone.`);
    }
    called.push(0);
  }
  return called;
}

function setCalled(user, conversationId, messageId, called) {
  db.prepare('DELETE FROM chat_mentions WHERE message_id = ?').run(messageId);
  const add = db.prepare('INSERT INTO chat_mentions (tenant_id, conversation_id, message_id, user_id) VALUES (?, ?, ?, ?)');
  for (const id of called) add.run(user.tenant_id, conversationId, messageId, id);
}

function assertWords(text, files = 0) {
  if (!text.trim() && !files) throw new HttpError(422, 'Write something first.');
  if (text.length > LIMITS.text) throw new HttpError(422, `A message can be ${LIMITS.text.toLocaleString('en-US')} characters at most. This one is ${text.length.toLocaleString('en-US')}.`);
}

function assertWritable(conversation) {
  if (conversation.archived_at) throw new HttpError(409, 'This channel is archived. It can be read and not written to.');
  if (conversation.kind === 'dm' && memberCount(conversation.id) < 2) throw new HttpError(409, 'This person is no longer on the account.');
}

/** Sends, and answers the message. The same `client_key` again answers the one there is. */
export function send(user, conversationId, { text, client_key: clientKey = '', reply_to: replyTo = null, mentions = [], everyone = false, file_ids: fileIds = [] }) {
  const conversation = conversationFor(user, conversationId);
  if (clientKey) {
    const already = db
      .prepare('SELECT * FROM chat_messages WHERE conversation_id = ? AND user_id = ? AND client_key = ?')
      .get(conversation.id, user.id, clientKey);
    if (already) return { created: false, message: shown(user, conversation, [already])[0] };
  }
  assertWritable(conversation);
  const files = toBeSent(user, conversation, fileIds);
  assertWords(text, files.length);
  if (replyTo) {
    const { message } = messageFor(user, replyTo);
    if (message.conversation_id !== conversation.id || message.kind !== 'text') throw new HttpError(422, 'That message is not in this conversation.');
  }
  const called = calledIn(user, conversation, { text, mentions, everyone });
  const id = inOneGo((tellOf) => {
    const made = addMessage(tellOf, user, conversation.id, { text, replyTo, clientKey });
    setCalled(user, conversation.id, made, called);
    putOn(made, files);
    // Whoever put it out of sight wanted the quiet, not to miss what comes next.
    db.prepare('UPDATE chat_members SET hidden = 0 WHERE conversation_id = ? AND hidden = 1').run(conversation.id);
    // Somebody writing has read what is above.
    db.prepare('UPDATE chat_members SET last_read_id = max(last_read_id, ?) WHERE conversation_id = ? AND user_id = ?').run(made, conversation.id, user.id);
    tellOf(user.tenant_id, conversation.id, 'read', { ref: made, userId: user.id });
    return made;
  });
  pushSoon(id);
  return { created: true, message: messageShown(user, id) };
}

export function edit(user, messageId, { text, mentions = [], everyone = false }) {
  const { message, conversation } = messageFor(user, messageId);
  const tenant = tenantRow(user.tenant_id);
  if (message.user_id !== user.id || message.kind !== 'text') throw new HttpError(403, 'Only whoever wrote a message can change it.');
  if (message.deleted_at) throw new HttpError(409, 'This message was deleted.');
  if (conversation.archived_at) throw new HttpError(409, 'This channel is archived. It can be read and not written to.');
  if (!editable(user, message, conversation, tenant)) {
    throw new HttpError(409, tenant.chat_edit_minutes ? 'It is too late to change this message.' : 'This account does not let a message be changed once it is sent.');
  }
  assertWords(text, idsOn([message.id]).length);
  if (text === open(message.body)) return messageShown(user, message.id);
  const called = calledIn(user, conversation, { text, mentions, everyone });
  inOneGo((tellOf) => {
    keepVersion(message, 'edited', user.id);
    db.prepare("UPDATE chat_messages SET body = ?, edited_at = datetime('now') WHERE id = ?").run(seal(text), message.id);
    setCalled(user, conversation.id, message.id, called);
    tellOf(user.tenant_id, conversation.id, 'edited', { ref: message.id });
  });
  return messageShown(user, message.id);
}

/** Takes the words away for everybody. That there was a message stays. */
export function remove(user, messageId) {
  const { message, conversation } = messageFor(user, messageId);
  if (message.deleted_at) return { message, conversation, already: true };
  if (!deletable(user, message, conversation, tenantRow(user.tenant_id))) {
    throw new HttpError(
      403,
      message.user_id === user.id && message.kind === 'text' ? 'This account does not let people delete their messages.' : 'You can only delete a message of your own.',
    );
  }
  let files = [];
  inOneGo((tellOf) => {
    files = letGo(message.id, keepVersion(message, 'deleted', user.id));
    db.prepare("UPDATE chat_messages SET body = '', deleted_at = datetime('now'), deleted_by = ? WHERE id = ?").run(user.id, message.id);
    db.prepare('DELETE FROM chat_mentions WHERE message_id = ?').run(message.id);
    db.prepare('DELETE FROM chat_reactions WHERE message_id = ?').run(message.id);
    tellOf(user.tenant_id, conversation.id, 'deleted', { ref: message.id });
  });
  takeOffDisk(files);
  return { message, conversation, already: false };
}

export function react(user, messageId, reaction, on) {
  const { message, conversation } = messageFor(user, messageId);
  if (!REACTIONS.includes(reaction)) throw new HttpError(422, 'That is not one of the reactions.');
  if (message.deleted_at || message.kind !== 'text') throw new HttpError(409, 'Nothing can be added to this message.');
  if (conversation.archived_at) throw new HttpError(409, 'This channel is archived. It can be read and not written to.');
  inOneGo((tellOf) => {
    const { changes } = on
      ? db.prepare('INSERT OR IGNORE INTO chat_reactions (tenant_id, message_id, user_id, reaction) VALUES (?, ?, ?, ?)').run(user.tenant_id, message.id, user.id, reaction)
      : db.prepare('DELETE FROM chat_reactions WHERE message_id = ? AND user_id = ? AND reaction = ?').run(message.id, user.id, reaction);
    if (changes) tellOf(user.tenant_id, conversation.id, 'reaction', { ref: message.id });
  });
  return messageShown(user, message.id);
}

/** Read up to here. Never back, whatever order two tabs say it in. */
export function markRead(user, conversationId, messageId) {
  const conversation = conversationFor(user, conversationId);
  const newest = db.prepare('SELECT coalesce(max(id), 0) AS id FROM chat_messages WHERE conversation_id = ?').get(conversation.id).id;
  const upTo = Math.min(messageId, newest);
  if (upTo > conversation.last_read_id) {
    inOneGo((tellOf) => {
      db.prepare('UPDATE chat_members SET last_read_id = max(last_read_id, ?) WHERE conversation_id = ? AND user_id = ?').run(upTo, conversation.id, user.id);
      tellOf(user.tenant_id, conversation.id, 'read', { ref: upTo, userId: user.id });
    });
  }
  return { last_read_id: Math.max(conversation.last_read_id, upTo), unread_total: unreadTotal(user) };
}

export function setMine(user, conversationId, { notify, hidden }) {
  const conversation = conversationFor(user, conversationId);
  if (hidden && conversation.kind === 'channel') throw new HttpError(422, 'Leave a channel you do not want in your list.');
  inOneGo((tellOf) => {
    db.prepare('UPDATE chat_members SET notify = ?, hidden = ? WHERE conversation_id = ? AND user_id = ?').run(
      notify ?? conversation.notify, Number(hidden ?? conversation.hidden), conversation.id, user.id,
    );
    tellOf(user.tenant_id, conversation.id, 'conversation', { userId: user.id });
  });
  return conversationShown(user, conversation.id);
}

// ---------------------------------------------------- conversations themselves ---

const newestIn = (conversationId) =>
  db.prepare('SELECT coalesce(max(id), 0) AS id FROM chat_messages WHERE conversation_id = ?').get(conversationId).id;

/**
 * Puts somebody in, or back in. Added to a group, they see what is written from
 * then on: the others wrote the rest without them. In a channel they see all of
 * it, which is what a channel is, and the page says so before anybody is added.
 */
function putIn(user, conversation, personId, role = 'member') {
  const upTo = newestIn(conversation.id);
  const from = conversation.kind === 'group' ? upTo : 0;
  db.prepare(
    `INSERT INTO chat_members (tenant_id, conversation_id, user_id, role, from_message_id, last_read_id) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (conversation_id, user_id) DO UPDATE SET left_at = NULL, role = excluded.role, hidden = 0, notify = 'all',
       from_message_id = excluded.from_message_id, last_read_id = excluded.last_read_id, joined_at = datetime('now')`,
  ).run(user.tenant_id, conversation.id, personId, role, from, upTo);
}

/** A public channel of this name already. A private one is not mentioned: that would be telling. */
function assertNameFree(tenantId, name, exceptId = 0) {
  const taken = db
    .prepare(
      `SELECT 1 FROM chat_conversations WHERE tenant_id = ? AND kind = 'channel' AND is_private = 0 AND archived_at IS NULL
          AND id != ? AND lower(name) = lower(?)`,
    )
    .get(tenantId, exceptId, name);
  if (taken) throw new HttpError(409, 'There is a channel of that name already.');
}

export function start(user, { kind, user_ids: ids = [], name = '', topic = '', is_private: isPrivate = true }) {
  const tenant = tenantRow(user.tenant_id);
  const others = whoCanChat(tenant.id, ids.filter((id) => Number(id) !== user.id));
  if (others.length + 1 > LIMITS.people) throw new HttpError(422, `A conversation can have ${LIMITS.people} people at most.`);
  const make = db.prepare(
    'INSERT INTO chat_conversations (tenant_id, kind, dm_key, name, topic, is_private, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );

  if (kind === 'dm') {
    if (others.length !== 1) throw new HttpError(422, 'Choose one other person.');
    const key = [user.id, others[0].id].sort((a, b) => a - b).join(':');
    const id = inOneGo((tellOf) => {
      const there = db.prepare('SELECT id FROM chat_conversations WHERE tenant_id = ? AND dm_key = ?').get(tenant.id, key);
      if (there) {
        db.prepare('UPDATE chat_members SET hidden = 0 WHERE conversation_id = ? AND user_id = ?').run(there.id, user.id);
        tellOf(tenant.id, there.id, 'conversation', { userId: user.id });
        return there.id;
      }
      const made = Number(make.run(tenant.id, 'dm', key, '', '', 1, user.id).lastInsertRowid);
      for (const id of [user.id, others[0].id]) putIn(user, { id: made, kind: 'dm' }, id);
      // The other is told when there is something to read. An empty
      // conversation in somebody's list says only that they were looked up.
      db.prepare('UPDATE chat_members SET hidden = 1 WHERE conversation_id = ? AND user_id = ?').run(made, others[0].id);
      tellOf(tenant.id, made, 'conversation', { userId: user.id });
      return made;
    });
    return conversationShown(user, id);
  }

  if (kind === 'group') {
    if (others.length < 2) throw new HttpError(422, 'Choose at least two other people for a group.');
  } else {
    if (tenant.chat_who_creates === 'admins' && user.role !== 'customer_admin') {
      throw new HttpError(403, 'On this account only an administrator starts a channel.');
    }
    if (!name) throw new HttpError(422, 'Give the channel a name.');
    if (!isPrivate) assertNameFree(tenant.id, name);
    const { n } = db.prepare("SELECT count(*) AS n FROM chat_conversations WHERE tenant_id = ? AND kind = 'channel' AND archived_at IS NULL").get(tenant.id);
    if (n >= LIMITS.channels) throw new HttpError(422, `An account can have ${LIMITS.channels} channels at most. Archive one that is not used.`);
  }
  const id = inOneGo((tellOf) => {
    const made = Number(make.run(tenant.id, kind, '', name, topic, kind === 'channel' && !isPrivate ? 0 : 1, user.id).lastInsertRowid);
    putIn(user, { id: made, kind }, user.id, 'manager');
    for (const p of others) putIn(user, { id: made, kind }, p.id);
    say(tellOf, user, made, `${user.name} started this ${kind}`);
    tellOf(tenant.id, made, 'conversation');
    return made;
  });
  return conversationShown(user, id);
}

export function change(user, conversationId, { name, topic, archived }) {
  const conversation = conversationFor(user, conversationId);
  if (conversation.kind === 'dm') throw new HttpError(422, 'A conversation between two people has no name of its own.');
  assertRuns(user, conversation);
  if (archived !== undefined && conversation.kind !== 'channel') throw new HttpError(422, 'Only a channel can be archived.');
  if (name === '' && conversation.kind === 'channel') throw new HttpError(422, 'Give the channel a name.');
  const next = { name: name ?? conversation.name, topic: topic ?? conversation.topic, archived: archived ?? Boolean(conversation.archived_at) };
  if (!conversation.is_private && !next.archived && (next.name !== conversation.name || conversation.archived_at)) assertNameFree(user.tenant_id, next.name, conversation.id);
  inOneGo((tellOf) => {
    db.prepare("UPDATE chat_conversations SET name = ?, topic = ?, archived_at = CASE WHEN ? THEN coalesce(archived_at, datetime('now')) END WHERE id = ?").run(
      next.name, next.topic, Number(next.archived), conversation.id,
    );
    if (next.name !== conversation.name) say(tellOf, user, conversation.id, next.name ? `${user.name} named it “${next.name}”` : `${user.name} took its name off`);
    if (next.topic !== conversation.topic) say(tellOf, user, conversation.id, next.topic ? `${user.name} set the topic: ${next.topic}` : `${user.name} took the topic off`);
    if (next.archived !== Boolean(conversation.archived_at)) say(tellOf, user, conversation.id, `${user.name} ${next.archived ? 'archived this channel' : 'opened this channel again'}`);
    tellOf(user.tenant_id, conversation.id, 'conversation');
  });
  return { before: conversation, conversation: conversationShown(user, conversation.id) };
}

export function join(user, conversationId) {
  const channel = db
    .prepare("SELECT * FROM chat_conversations WHERE id = ? AND tenant_id = ? AND kind = 'channel' AND is_private = 0 AND archived_at IS NULL")
    .get(Number(conversationId), user.tenant_id);
  // A private one answers as one that does not exist.
  if (!channel) throw new HttpError(404, 'There is no such channel to join.');
  const there = db.prepare('SELECT 1 FROM chat_members WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL').get(channel.id, user.id);
  if (!there) {
    if (memberCount(channel.id) >= LIMITS.people) throw new HttpError(422, `A channel can have ${LIMITS.people} people at most.`);
    inOneGo((tellOf) => {
      putIn(user, channel, user.id);
      say(tellOf, user, channel.id, `${user.name} joined`);
      tellOf(user.tenant_id, channel.id, 'conversation');
    });
  }
  return conversationShown(user, channel.id);
}

/** Takes somebody out, themselves or another, and says so to those who stay. */
function takeOut(user, conversation, person) {
  inOneGo((tellOf) => {
    say(tellOf, user, conversation.id, person.id === user.id ? `${user.name} left` : `${user.name} removed ${person.name}`);
    db.prepare("UPDATE chat_members SET left_at = datetime('now'), role = 'member' WHERE conversation_id = ? AND user_id = ?").run(conversation.id, person.id);
    tellOf(user.tenant_id, conversation.id, 'conversation');
    // Only to them, and by number: their page takes it out of the list.
    tellOf(user.tenant_id, conversation.id, 'removed', { userId: person.id });
  });
}

export function leave(user, conversationId) {
  const conversation = conversationFor(user, conversationId);
  if (conversation.kind === 'dm') throw new HttpError(422, 'A conversation between two people cannot be left. Hide it instead.');
  takeOut(user, conversation, user);
  return conversation;
}

export function addPeople(user, conversationId, ids) {
  const conversation = conversationFor(user, conversationId);
  if (conversation.kind === 'dm') throw new HttpError(422, 'Start a group to talk with more people. This conversation stays between the two of you.');
  assertRuns(user, conversation);
  assertWritable(conversation);
  const here = new Set(membersOf(conversation.id).map((m) => m.id));
  const added = whoCanChat(user.tenant_id, ids).filter((p) => !here.has(p.id));
  if (here.size + added.length > LIMITS.people) throw new HttpError(422, `A conversation can have ${LIMITS.people} people at most.`);
  if (added.length) {
    inOneGo((tellOf) => {
      for (const p of added) putIn(user, conversation, p.id);
      const names = added.map((p) => p.name);
      say(tellOf, user, conversation.id, `${user.name} added ${names.length > 10 ? `${names.slice(0, 10).join(', ')} and ${names.length - 10} more` : names.join(', ')}`);
      tellOf(user.tenant_id, conversation.id, 'conversation');
    });
  }
  return { conversation, added: added.map((p) => p.id) };
}

export function removePerson(user, conversationId, personId) {
  const conversation = conversationFor(user, conversationId);
  if (conversation.kind === 'dm') throw new HttpError(422, 'Nobody can be taken out of a conversation between two people.');
  if (Number(personId) === user.id) throw new HttpError(422, 'To take yourself out, leave it.');
  assertRuns(user, conversation);
  const person = membersOf(conversation.id).find((m) => m.id === Number(personId));
  if (!person) throw new HttpError(404, 'That person is not in this conversation.');
  takeOut(user, conversation, person);
  return conversation;
}

/** Where a page begins: what the account allows, and where to ask on from. */
export function chatFor(user) {
  const tenant = tenantRow(user.tenant_id);
  const on = chatOn(tenant);
  const admin = user.role === 'customer_admin';
  return {
    allowed: Boolean(tenant.chat_allowed),
    enabled: on,
    can_set_up: admin,
    user_id: user.id,
    can_create_channels: on && (admin || tenant.chat_who_creates !== 'admins'),
    limits: {
      text: LIMITS.text, people: LIMITS.people, mentions: LIMITS.mentions, name: LIMITS.name, topic: LIMITS.topic,
      file_bytes: FILE_LIMITS.bytes, files: FILE_LIMITS.perMessage,
    },
    can_send_files: on && Boolean(tenant.chat_send_files),
    /** Whether a message is said on the phone app as well, to whoever is not at a page. */
    phone_notices: on && Boolean(tenant.chat_phone_notices),
    /** How many days what is written is kept, or 0: said to everybody it is about. */
    retention_days: tenant.chat_retention_days,
    reactions: REACTIONS,
    unread_total: on ? unreadTotal(user) : 0,
    last_event: on ? newestEvent(tenant.id) : 0,
  };
}
